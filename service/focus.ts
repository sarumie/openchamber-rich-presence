import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Whether an OpenChamber window has focus. The host sends guests no focus
 * event and the rail panel unmounts when closed, so the service asks the OS.
 *
 * A failure counts as focused: presence that disappears because detection
 * broke is worse than presence shown while the app sits in the background.
 *
 * ponytail: win32 only. darwin wants `lsappinfo front`, linux
 * `xdotool getactivewindow getwindowpid`; both stay fail-open until asked for.
 */

const POLL_MS = 500;
/** A quick alt-tab back must not clear and restore the card twice. */
const SETTLE_MS = 500;

const WINDOWS_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class OcFocus {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$last = ''
while ($true) {
  $id = 0
  [void][OcFocus]::GetWindowThreadProcessId([OcFocus]::GetForegroundWindow(), [ref]$id)
  if (("" + $id) -ne $last) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    $name = ''
    $title = ''
    if ($p) { $name = $p.ProcessName; $title = $p.MainWindowTitle }
    Write-Output ("" + $id + [char]9 + $name + [char]9 + $title)
    [Console]::Out.Flush()
    $last = "" + $id
  }
  Start-Sleep -Milliseconds ${POLL_MS}
}
`;

/** The packaged app, a dev Electron run, and a browser tab on the web app. */
const HOST_PROCESS = /^(openchamber|electron)/i;
const HOST_TITLE = /openchamber/i;

export type FocusWatch = {
  focused: () => boolean;
  stop: () => void;
};

/** `OPENCHAMBER_SERVICE_FOCUS=on|off` pins the answer, for checks and debugging. */
const pinned = (): boolean | null => {
  const raw = (process.env.OPENCHAMBER_SERVICE_FOCUS || '').toLowerCase();
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  return null;
};

export const createFocusWatch = (onChange: (focused: boolean) => void): FocusWatch => {
  const fixed = pinned();
  if (fixed !== null) return { focused: () => fixed, stop: () => {} };

  if (process.platform !== 'win32') return { focused: () => true, stop: () => {} };

  // the app's own window belongs to the process that spawned this service
  const hostPid = process.ppid;
  let current = true;
  let timer: NodeJS.Timeout | null = null;
  let child: ChildProcess | null = null;

  const settle = (next: boolean) => {
    if (next === current) return;
    current = next;
    onChange(next);
  };

  const observe = (pid: number, name: string, title: string) => {
    if (timer) clearTimeout(timer);
    const next = pid === hostPid || HOST_PROCESS.test(name) || HOST_TITLE.test(title);
    timer = setTimeout(() => settle(next), SETTLE_MS);
    timer.unref();
  };

  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { focused: () => true, stop: () => {} };
  }

  let rest = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    rest += chunk.toString('utf8');
    const lines = rest.split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const line of lines) {
      const [pid, name, title] = line.split('\t');
      if (pid) observe(Number(pid), name ?? '', title ?? '');
    }
  });

  // detection that dies leaves the last answer in place: a stale "focused" keeps presence
  child.on('error', () => {
    if (timer) clearTimeout(timer);
    settle(true);
  });
  child.on('exit', () => {
    if (timer) clearTimeout(timer);
    settle(true);
  });

  return {
    focused: () => current,
    stop: () => {
      if (timer) clearTimeout(timer);
      child?.removeAllListeners();
      child?.kill();
      child = null;
    },
  };
};
