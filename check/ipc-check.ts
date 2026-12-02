// Self-check: fake Discord IPC pipe + real service, assert handshake and ACTIVITY frames.
// Run: bun check/ipc-check.ts
import net from 'node:net';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { guestStatusViewSchema } from '@openchamber/sdk/schemas';

const PIPE = process.platform === 'win32' ? '\\\\.\\pipe\\oc-discord-selftest' : '/tmp/oc-discord-selftest';
const PORT = 4601;
const TOKEN = 'tok';

const frames: any[] = [];
let handshake: any = null;

const server = net.createServer((sock) => {  let buf = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 8) {
      const op = buf.readInt32LE(0);
      const len = buf.readInt32LE(4);
      if (buf.length < 8 + len) return;
      const payload = JSON.parse(buf.subarray(8, 8 + len).toString('utf8'));
      buf = buf.subarray(8 + len);
      if (op === 0) {
        handshake = payload;
        sock.write(frame(1, { cmd: 'DISPATCH', evt: 'READY', data: {} }));
      } else if (op === 1) {
        frames.push(payload);
      }
    }
  });
});

const frame = (op: number, payload: unknown) => {
  const body = Buffer.from(JSON.stringify(payload));
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};

const post = async (p: string, body: string) =>
  fetch(`http://127.0.0.1:${PORT}${p}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body,
  }).then((r) => r.json());

const event = (type: string, extra: Record<string, unknown>, session = 'ses_1', directory: string | null = '/home/me/app') =>
  JSON.stringify({
    v: 1,
    requestId: 'r',
    event: {
      id: 'e',
      type,
      at: 1730000000000,
      session: { id: session, parentId: null },
      project: { directory },
      linked: [],
    },
    content: { type, sessionTitle: 'Fix parser', ...extra },
  });

await new Promise<void>((done, fail) => {
  server.once('error', fail);
  server.listen(PIPE, done);
});

// start from defaults so a rerun does not inherit the previous run's saved config
fs.rmSync(path.join(import.meta.dir, '.tmp', 'config.json'), { force: true });

const service = spawn(process.execPath, [path.join(import.meta.dir, '..', 'service', 'main.js')], {
  env: {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(PORT),
    OPENCHAMBER_SERVICE_TOKEN: TOKEN,
    OPENCHAMBER_SERVICE_DATA_DIR: path.join(import.meta.dir, '.tmp'),
    OPENCHAMBER_SERVICE_SOCKETS: JSON.stringify({ 'discord-ipc': PIPE }),
    OPENCHAMBER_SERVICE_FOCUS: 'on',
  },
  stdio: 'inherit',
});

const waitFor = async (test: () => boolean | Promise<boolean>, label: string, ms = 8000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await test()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
};

try {
  // the service only dials Discord once it has an application id
  await waitFor(async () => {
    try {
      await fetch(`http://127.0.0.1:${PORT}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      return true;
    } catch {
      return false;
    }
  }, 'service health');
  await post('/config', JSON.stringify({ appId: '123' }));
  await waitFor(() => handshake !== null, 'handshake');
  console.log('ok handshake', JSON.stringify(handshake));
  await waitFor(() => frames.length > 0, 'activity after appId');
  const first = frames[0].args.activity;
  if (!first || first.state !== 'Idle') throw new Error('idle presence should still show, not clear');
  console.log('ok idle visible', JSON.stringify(first));
  await post('/session-events', event('turn-started', {}));
  await waitFor(() => frames.some((f) => f.args?.activity?.state === 'Working'), 'Working');
  const working = frames.filter((f) => f.args?.activity?.state === 'Working').at(-1);
  console.log('ok working', JSON.stringify(working.args.activity));
  if (working.args.activity.details !== 'app') throw new Error('details should be the project folder');
  if (!working.args.activity.timestamps?.start) throw new Error('timer missing on Working');

  await post('/session-events', event('turn-finished', {}));
  await waitFor(() => frames.some((f) => f.args?.activity?.state === 'Waiting for you'), 'Waiting');
  console.log('ok finished');

  await post('/session-events', event('permission-asked', { action: 'bash', resources: [], message: 'x' }));
  await waitFor(() => frames.some((f) => f.args?.activity?.state === 'Needs your answer'), 'Needs your answer');
  console.log('ok question');

  await post('/session-events', event('turn-started', {}));
  await post('/config', JSON.stringify({ detailsTemplate: '{{sess_name}} · {{elapsed}}' }));
  await waitFor(
    () => /^Fix parser · \d+:\d\d/.test(frames.at(-1)?.args?.activity?.details ?? ''),
    'template line 1',
  );
  console.log('ok template alias + elapsed', frames.at(-1).args.activity.details);

  await post('/config', JSON.stringify({ detailsTemplate: '{{project}} on {{app}}', stateTemplate: '{{state}} ({{linked}})' }));
  await waitFor(
    () => frames.at(-1)?.args?.activity?.details === 'app on OpenChamber'
      && frames.at(-1)?.args?.activity?.state === 'Working ()',
    'template line 2',
  );
  console.log('ok template project/app');

  await post('/config', JSON.stringify({ detailsTemplate: '{{nope}}x', stateTemplate: '{{state}}' }));
  await waitFor(() => frames.at(-1)?.args?.activity?.details === 'x', 'unknown variable removed');
  console.log('ok unknown variable dropped');

  await post('/config', JSON.stringify({ detailsTemplate: '{{project}}', stateTemplate: '{{state}}' }));

  await post('/status', JSON.stringify({ id: 'enabled', value: 'off' }));
  await waitFor(() => frames.at(-1)?.args?.activity === null, 'presence cleared');
  console.log('ok switch clears presence');

  await post('/session-events', event('turn-started', {}));
  const readStatus = async (): Promise<any> =>
    (await fetch(`http://127.0.0.1:${PORT}/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const checkStatus = (view: any, label: string) => {
    if (!view.rows?.length) throw new Error(`${label}: status rows missing`);
    const parsed = guestStatusViewSchema.safeParse(view);
    if (!parsed.success) throw new Error(`${label}: host rejects the status view: ${JSON.stringify(parsed.error.issues)}`);
  };
  const status = await readStatus();
  checkStatus(status, 'paused');
  console.log('ok status', status.rows[0].value);

  await post('/status', JSON.stringify({ id: 'enabled', value: 'on' }));
  checkStatus(await readStatus(), 'enabled');
  console.log('ok status while enabled');

  const subagent = JSON.stringify({
    v: 1, requestId: 'r2',
    event: { id: 'e2', type: 'turn-failed', at: 1, session: { id: 'ses_2', parentId: 'ses_1' }, project: { directory: '/home/me/app' }, linked: [] },
    content: { type: 'turn-failed', sessionTitle: 'sub', error: { type: 'x', message: 'y' } },
  });
  await post('/session-events', subagent);
  await Bun.sleep(200);
  if (frames.at(-1)?.args?.activity?.state === 'Turn failed') throw new Error('subagent event leaked into presence');
  console.log('ok subagent filtered');

  // a new chat must not wipe the card of the session the user is typing in
  await post('/session-events', event('session-deleted', {}, 'ses_1', '/home/me/app'));
  await post('/session-events', event('session-created', {}, 'ses_12', '/home/me/fresh'));
  await waitFor(
    () => frames.at(-1)?.args?.activity?.state === 'Idle' && frames.at(-1)?.args?.activity?.details === 'fresh',
    'new chat shows Idle',
  );
  console.log('ok new chat shows Idle + project', frames.at(-1).args.activity.details);

  const cleared = frames.filter((f) => f.args?.activity === null).length;
  await post('/session-events', event('turn-started', {}, 'ses_10', '/home/me/app'));
  await waitFor(() => frames.at(-1)?.args?.activity?.state === 'Working', 'working in ses_10');
  await post('/session-events', event('turn-finished', {}, 'ses_11', '/home/me/other'));
  await Bun.sleep(250);
  if (frames.at(-1)?.args?.activity?.state !== 'Working') throw new Error('another session cleared the working card');
  if (frames.filter((f) => f.args?.activity === null).length !== cleared) throw new Error('presence was cleared instead of kept');
  console.log('ok other session does not clear working card');

  await post('/session-events', event('session-deleted', {}, 'ses_10', '/home/me/app'));
  await waitFor(() => frames.at(-1)?.args?.activity?.state === 'Waiting for you', 'falls back to the other session');
  console.log('ok deleted session falls back', frames.at(-1).args.activity.state);

  await post('/session-events', event('session-deleted', {}, 'ses_11', '/home/me/other'));
  await waitFor(() => frames.at(-1)?.args?.activity?.state === 'Idle', 'Idle once the last one is gone');
  console.log('ok deleted sessions leave an Idle card', frames.at(-1).args.activity.details);

  await post('/session-events', event('session-deleted', {}, 'ses_12', '/home/me/fresh'));
  await Bun.sleep(250);
  if (frames.at(-1)?.args?.activity === null) throw new Error('emptying every session cleared the card');
  console.log('ok last session gone keeps an Idle card');

  // focus gate: the window loses focus, presence clears, and comes back when it returns
  const seen = frames.length;
  service.kill();
  await Bun.sleep(200);
  const FOCUS_PORT = PORT + 1;
  const focusData = path.join(import.meta.dir, '.tmp-focus');
  fs.rmSync(path.join(focusData, 'config.json'), { force: true });
  const focused = spawn(process.execPath, [path.join(import.meta.dir, '..', 'service', 'main.js')], {
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(FOCUS_PORT),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_SERVICE_DATA_DIR: focusData,
      OPENCHAMBER_SERVICE_SOCKETS: JSON.stringify({ 'discord-ipc': PIPE }),
      OPENCHAMBER_SERVICE_FOCUS: 'off',
    },
    stdio: 'inherit',
  });
  const focusCall = async (p: string, body?: string) =>
    fetch(`http://127.0.0.1:${FOCUS_PORT}${p}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    }).then((r) => r.json());
  try {
    await waitFor(async () => {
      try {
        await fetch(`http://127.0.0.1:${FOCUS_PORT}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
        return true;
      } catch {
        return false;
      }
    }, 'focus service health');
    await focusCall('/config', JSON.stringify({ appId: '123' }));
    await waitFor(() => frames.slice(seen).some((f) => f.args?.activity === null), 'card cleared while unfocused');
    console.log('ok unfocused window clears the card');

    const hidden = await focusCall('/status');
    checkStatus(hidden, 'unfocused');
    if (!/not focused/.test(hidden.rows[1]?.label ?? '')) throw new Error(`status hides the reason: ${JSON.stringify(hidden.rows)}`);
    console.log('ok status names the focus reason');

    await focusCall('/config', JSON.stringify({ pauseWhenUnfocused: false }));
    await waitFor(() => frames.slice(seen).at(-1)?.args?.activity?.state === 'Idle', 'card back with the gate off');
    console.log('ok gate off keeps presence while unfocused');

    // the same gate from the Work Status row, where the panel is not open
    await focusCall('/status', JSON.stringify({ id: 'pause-when-unfocused', value: 'on' }));
    await waitFor(() => frames.slice(seen).at(-1)?.args?.activity === null, 'status switch hides the card');
    const gated = await focusCall('/status');
    checkStatus(gated, 'status switch');
    if (gated.rows[1]?.actions?.[0]?.checked !== true) throw new Error('status switch does not read back as on');
    console.log('ok status switch turns the gate on');
  } finally {
    focused.kill();
  }

  console.log('\nall checks passed');
} finally {
  service.kill();
  server.close();
  await Bun.sleep(100);
}
