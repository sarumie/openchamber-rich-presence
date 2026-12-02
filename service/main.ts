import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readSessionEventRequest, SESSION_EVENTS_PATH } from '@openchamber/sdk';
import { createFocusWatch } from './focus.ts';

type Config = {
  appId: string;
  enabled: boolean;
  pauseWhenUnfocused: boolean;
  detailsTemplate: string;
  stateTemplate: string;
  largeImage: string;
  largeText: string;
};

const DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR || os.tmpdir();
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const DEFAULTS: Config = {
  appId: '',
  enabled: true,
  pauseWhenUnfocused: true,
  detailsTemplate: '{{project}}',
  stateTemplate: '{{state}}',
  largeImage: 'openchamber',
  largeText: 'OpenChamber',
};

/** Variables a template may use; the panel lists the same names. */
const VARIABLES = ['state', 'project', 'session', 'directory', 'session_id', 'linked', 'elapsed', 'app'] as const;

const readConfig = (): Config => {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const merged: Config = { ...DEFAULTS, ...raw };
    // older builds had only a showTitle switch
    if (raw.showTitle === true && !raw.detailsTemplate) merged.detailsTemplate = '{{session}}';
    delete (merged as Record<string, unknown>).showTitle;
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
};

const writeConfig = (config: Config) => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  } catch {
    /* a read-only data dir leaves the defaults in memory */
  }
};

let config = readConfig();

type Presence = {
  kind: 'idle' | 'working' | 'waiting' | 'question' | 'failed';
  project: string | null;
  title: string | null;
  directory: string | null;
  sessionId: string | null;
  linked: string[];
  since: number | null;
};

const EMPTY_PRESENCE: Presence = {
  kind: 'idle',
  project: null,
  title: null,
  directory: null,
  sessionId: null,
  linked: [],
  since: null,
};

/** One entry per session; the card shows the most urgent one, latest wins a tie. */
const sessions = new Map<string, Presence>();
const RANK: Record<Presence['kind'], number> = { question: 5, failed: 4, working: 3, waiting: 2, idle: 1 };
let presence: Presence = EMPTY_PRESENCE;
let idleTimer: NodeJS.Timeout | null = null;

/** Recent focus of the app window; a change pushes the card again or clears it. */
const focus = createFocusWatch(() => pushActivity());

/** Any session going idle must not clear the card of the one still working. */
const refreshPresence = () => {
  let best = EMPTY_PRESENCE;
  for (const candidate of sessions.values()) if (RANK[candidate.kind] >= RANK[best.kind]) best = candidate;
  presence = best;
};

const STATE_TEXT: Record<Presence['kind'], string> = {
  idle: 'Idle',
  working: 'Working',
  waiting: 'Waiting for you',
  question: 'Needs your answer',
  failed: 'Turn failed',
};

const elapsedText = (since: number | null) => {
  if (!since) return '';
  const total = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
};

const templateVars = (): Record<string, string> => ({
  state: STATE_TEXT[presence.kind],
  project: presence.project ?? '',
  session: presence.title ?? '',
  directory: presence.directory ?? '',
  session_id: presence.sessionId ?? '',
  linked: presence.linked.join(' '),
  elapsed: elapsedText(presence.since),
  app: 'OpenChamber',
});

/** `{{name}}` is replaced; an unknown name becomes nothing. Discord allows 2-128 characters per line. */
const ALIASES: Record<string, string> = {
  sess_name: 'session',
  session_name: 'session',
  session_title: 'session',
  title: 'session',
  proj: 'project',
  project_name: 'project',
  dir: 'directory',
  path: 'directory',
  sid: 'session_id',
  sessionid: 'session_id',
  issues: 'linked',
  links: 'linked',
  time: 'elapsed',
  timer: 'elapsed',
};

const fillTemplate = (template: string, vars: Record<string, string>) => {
  const filled = template
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_match, key: string) => {
      const name = key.toLowerCase();
      return vars[name] ?? vars[ALIASES[name] ?? ''] ?? '';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return filled.slice(0, 128);
};

const projectName = (directory: string | null) => {
  if (!directory) return null;
  const base = directory.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return base && base.length > 0 ? base : null;
};

/* ---------- Discord IPC ---------- */

const ipcPaths = (): string[] => {
  const declared = process.env.OPENCHAMBER_SERVICE_SOCKETS;
  if (declared) {
    try {
      const parsed = JSON.parse(declared);
      const paths = Object.values(parsed).filter((value): value is string => typeof value === 'string');
      if (paths.length > 0) return paths;
    } catch {
      /* fall through to the platform list */
    }
  }
  const out: string[] = [];
  for (let i = 0; i < 10; i += 1) {
    if (process.platform === 'win32') out.push(`\\\\.\\pipe\\discord-ipc-${i}`);
    else {
      const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || '/tmp';
      out.push(path.join(base, `discord-ipc-${i}`));
    }
  }
  return out;
};

let socket: net.Socket | null = null;
let connected = false;
let connecting = false;
let buffer = Buffer.alloc(0);
let lastError: string | null = null;


const frame = (op: number, payload: unknown): Buffer => {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};

const send = (op: number, payload: unknown) => {
  if (!socket || socket.destroyed) return;
  try {
    socket.write(frame(op, payload));
  } catch {
    /* the close handler reconnects */
  }
};

const activityFor = () => {
  if (!config.enabled || !config.appId) return null;
  // no focused window: Discord shows nothing rather than a card nobody is looking at
  if (config.pauseWhenUnfocused && !focus.focused()) return null;
  const vars = templateVars();
  const details = fillTemplate(config.detailsTemplate, vars) || vars.project || vars.app;
  const state = fillTemplate(config.stateTemplate, vars) || STATE_TEXT[presence.kind];
  const activity: Record<string, unknown> = {
    details,
    state,
    assets: {
      large_image: config.largeImage || DEFAULTS.largeImage,
      large_text: (config.largeText || DEFAULTS.largeText).slice(0, 128),
    },
    instance: false,
  };
  if (presence.kind === 'working' && presence.since) activity.timestamps = { start: presence.since };
  return activity;
};

const pushActivity = () => {
  if (!connected) return;
  send(1, {
    cmd: 'SET_ACTIVITY',
    args: { pid: process.pid, activity: activityFor() },
    nonce: randomUUID(),
  });
};

const onMessage = (op: number, payload: any) => {
  if (op === 3) {
    send(4, payload);
    return;
  }
  if (op === 2) {
    socket?.destroy();
    return;
  }
  if (op === 1 && payload?.evt === 'READY') {
    connected = true;
    lastError = null;
    pushActivity();
  }
};

const onData = (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 8) {
    const op = buffer.readInt32LE(0);
    const length = buffer.readInt32LE(4);
    if (buffer.length < 8 + length) return;
    const body = buffer.subarray(8, 8 + length).toString('utf8');
    buffer = buffer.subarray(8 + length);
    try {
      onMessage(op, JSON.parse(body));
    } catch {
      /* a frame we cannot read is dropped; the next one still parses */
    }
  }
};

const disconnect = (reason: string) => {
  lastError = reason;
  connected = false;
  if (socket) {
    socket.removeAllListeners();
    socket.destroy();
  }
  socket = null;
  buffer = Buffer.alloc(0);
};

const tryConnect = (candidate: string): Promise<net.Socket | null> =>
  new Promise((resolve) => {
    const attempt = net.connect(candidate);
    const settle = (result: net.Socket | null) => {
      attempt.removeAllListeners();
      if (!result) attempt.destroy();
      resolve(result);
    };
    attempt.once('connect', () => settle(attempt));
    attempt.once('error', () => settle(null));
    attempt.setTimeout(600, () => settle(null));
  });

const ensureConnected = async () => {
  if (socket || connecting) return;
  if (!config.appId) {
    lastError = 'No application ID';
    return;
  }
  connecting = true;
  try {
    for (const candidate of ipcPaths()) {
      const found = await tryConnect(candidate);
      if (!found) continue;
      socket = found;
      socket.setNoDelay(true);
      socket.on('data', onData);
      socket.on('error', () => disconnect('Discord closed the connection'));
      socket.on('close', () => disconnect('Discord closed the connection'));
      socket.write(frame(0, { v: 1, client_id: config.appId }));
      lastError = null;
      return;
    }
    lastError = 'Discord is not running';
  } finally {
    connecting = false;
  }
};

/* ---------- Presence state ---------- */

const applyPresence = (next: Presence) => {
  if (next.sessionId) sessions.set(next.sessionId, next);
  refreshPresence();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    // a quiet session goes Idle; the card stays, so it never blinks out on a new chat
    for (const [id, entry] of sessions) sessions.set(id, { ...entry, kind: 'idle', since: null });
    refreshPresence();
    pushActivity();
  }, 10 * 60_000);
  idleTimer.unref();
  pushActivity();
};

const forgetSession = (sessionId: string) => {
  if (!sessions.delete(sessionId)) return;
  refreshPresence();
  pushActivity();
};

const onSessionEvent = (body: string): { status: number; payload: unknown } => {
  const request = readSessionEventRequest(body);
  if (!request) return { status: 400, payload: { ok: false, error: 'Not a session event' } };

  const { event } = request;
  if (event.session.parentId) return { status: 200, payload: { ok: true } };

  if (event.type === 'session-deleted' || event.type === 'session-archived') {
    forgetSession(event.session.id);
    return { status: 200, payload: { ok: true } };
  }

  const project = projectName(event.project.directory);
  const title = request.content && 'sessionTitle' in request.content ? request.content.sessionTitle : null;
  const base = {
    project,
    title,
    directory: event.project.directory,
    sessionId: event.session.id,
    linked: event.linked.map((item) => item.identifier || item.id).filter(Boolean),
  };

  switch (event.type) {
    case 'turn-started':
      applyPresence({ ...base, kind: 'working', since: event.at });
      break;
    case 'turn-finished':
      applyPresence({ ...base, kind: 'waiting', since: null });
      break;
    case 'turn-failed':
      applyPresence({ ...base, kind: 'failed', since: null });
      break;
    case 'permission-asked':
    case 'question-asked':
      applyPresence({ ...base, kind: 'question', since: null });
      break;
    case 'session-created':
      // a fresh chat has no turn yet, so it may only surface as Idle, never over a running turn
      if (!sessions.has(event.session.id)) applyPresence({ ...base, kind: 'idle', since: null });
      break;
    default:
      break;
  }
  return { status: 200, payload: { ok: true } };
};

/* ---------- Status section ---------- */

const statusView = () => {
  const rows: unknown[] = [];

  const focusSwitch = {
    kind: 'switch',
    id: 'pause-when-unfocused',
    label: 'Hide in background',
    checked: config.pauseWhenUnfocused,
  };

  const linkTone = !config.appId ? 'muted' : connected ? 'success' : 'error';
  const linkText = !config.appId ? 'No application ID' : connected ? 'Connected' : lastError || 'Not connected';
  rows.push({
    kind: 'line',
    id: 'link',
    label: 'Discord',
    dot: linkTone,
    value: linkText,
    actions: [{ kind: 'switch', id: 'enabled', label: 'Show presence', checked: config.enabled }],
  });

  if (!config.enabled) {
    rows.push({ kind: 'line', id: 'presence', label: 'Paused', dot: 'muted', actions: [focusSwitch] });
  } else if (config.pauseWhenUnfocused && !focus.focused()) {
    rows.push({
      kind: 'line',
      id: 'presence',
      label: 'Hidden — window not focused',
      dot: 'muted',
      actions: [focusSwitch],
    });
  } else {
    const vars = templateVars();
    const details = fillTemplate(config.detailsTemplate, vars) || vars.project || vars.app;
    const state = fillTemplate(config.stateTemplate, vars) || STATE_TEXT[presence.kind];
    rows.push({
      kind: 'line',
      id: 'presence',
      label: `${details} — ${state}`.slice(0, 60),
      dot: connected ? 'success' : 'muted',
      actions: [focusSwitch],
    });
  }

  if (!config.appId) {
    rows.push({
      kind: 'note',
      id: 'setup',
      text: 'Open the Discord Presence panel and paste your Discord application ID.',
      tone: 'info',
    });
  } else if (!connected) {
    rows.push({
      kind: 'note',
      id: 'offline',
      text: 'Discord desktop is not running on this machine. Presence returns when it starts.',
      tone: 'warning',
    });
  }

  return { rows };
};

const statusAction = (body: string) => {
  let parsed: { id?: string; value?: string };
  try {
    parsed = JSON.parse(body || '{}');
  } catch {
    return { status: 400, payload: { message: 'Bad request' } };
  }
  if (parsed.id === 'enabled') {
    config = { ...config, enabled: parsed.value !== 'off' };
    writeConfig(config);
    pushActivity();
    return { status: 200, payload: {} };
  }
  if (parsed.id === 'pause-when-unfocused') {
    config = { ...config, pauseWhenUnfocused: parsed.value !== 'off' };
    writeConfig(config);
    pushActivity();
    return { status: 200, payload: {} };
  }
  return { status: 400, payload: { message: 'Unknown control' } };
};

/* ---------- HTTP ---------- */

const token = process.env.OPENCHAMBER_SERVICE_TOKEN;

const routes: Record<string, (body: string) => { status: number; payload: unknown }> = {
  '/status': (body) => {
    if (body) return statusAction(body);
    return { status: 200, payload: statusView() };
  },
  '/config': (body) => {
    if (body) {
      try {
        const next = JSON.parse(body) as Partial<Config>;
        const previousAppId = config.appId;
        config = {
          ...config,
          ...(typeof next.appId === 'string' ? { appId: next.appId.trim() } : {}),
          ...(typeof next.enabled === 'boolean' ? { enabled: next.enabled } : {}),
          ...(typeof next.pauseWhenUnfocused === 'boolean' ? { pauseWhenUnfocused: next.pauseWhenUnfocused } : {}),
          ...(typeof next.detailsTemplate === 'string' ? { detailsTemplate: next.detailsTemplate.slice(0, 128) } : {}),
          ...(typeof next.stateTemplate === 'string' ? { stateTemplate: next.stateTemplate.slice(0, 128) } : {}),
        };
        writeConfig(config);
        if (!config.appId) disconnect('No application ID');
        else if (config.appId !== previousAppId) {
          disconnect('Application ID changed');
          void ensureConnected();
        } else if (socket) pushActivity();
        else void ensureConnected();
      } catch {
        return { status: 400, payload: { message: 'Bad request' } };
      }
    }
    return {
      status: 200,
      payload: {
        ...config,
        connected,
        lastError,
        focused: focus.focused(),
        variables: VARIABLES,
        preview: {
          details: fillTemplate(config.detailsTemplate, templateVars()),
          state: fillTemplate(config.stateTemplate, templateVars()),
        },
        presence: { ...presence, text: STATE_TEXT[presence.kind] },
      },
    };
  },
  [SESSION_EVENTS_PATH]: (body) => onSessionEvent(body),
};

http
  .createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    const route = routes[pathname];
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 200_000) req.destroy();
    });
    req.on('end', () => {
      try {
        const answer = route(body);
        res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer.payload));
      } catch {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end('{}');
      }
    });
  })
  .listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), '127.0.0.1');

const tick = setInterval(() => {
  void ensureConnected();
}, 15_000);
tick.unref();

void ensureConnected();

const shutdown = () => {
  focus.stop();
  if (connected) send(1, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: null }, nonce: randomUUID() });
  setTimeout(() => process.exit(0), 100);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
