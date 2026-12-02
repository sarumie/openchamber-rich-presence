// service/main.ts
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = new WeakMap;
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== undefined)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1000));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;
// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);
// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_PATH = "/session-events";
var SESSION_EVENTS_WIRE_VERSION = 1;
var SESSION_EVENTS_IDLE_MS = 10 * 60000;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);
var isGuestSessionEventType = (value) => EVENT_TYPES.has(value);
var readSessionEventRequest = (body) => {
  let wire;
  try {
    const parsed = JSON.parse(body);
    if (Object(parsed) !== parsed || parsed === null)
      return null;
    wire = parsed;
  } catch {
    return null;
  }
  const { v, requestId, event, content } = wire;
  if (v !== SESSION_EVENTS_WIRE_VERSION)
    return null;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (Object(event) !== event || event === undefined)
    return null;
  const { id, type, at, session, project, linked, permission, question } = event;
  if (String(id) !== id || id.length === 0)
    return null;
  if (String(type) !== type || !isGuestSessionEventType(type))
    return null;
  if (!Number.isFinite(at))
    return null;
  if (Object(session) !== session || session === undefined)
    return null;
  const sessionId = session.id;
  if (String(sessionId) !== sessionId || sessionId.length === 0)
    return null;
  const parentId = session.parentId;
  if (parentId !== null && (String(parentId) !== parentId || parentId.length === 0))
    return null;
  if (Object(project) !== project || project === undefined)
    return null;
  const directory = project.directory;
  if (directory !== null && (String(directory) !== directory || directory.length === 0))
    return null;
  if (!Array.isArray(linked))
    return null;
  const request = {
    v: SESSION_EVENTS_WIRE_VERSION,
    requestId,
    event: { id, type, at: Number(at), session: { id: sessionId, parentId }, project: { directory }, linked }
  };
  if (permission !== undefined) {
    if (Object(permission) !== permission)
      return null;
    const permissionRequestId = permission.requestId;
    if (String(permissionRequestId) !== permissionRequestId || permissionRequestId.length === 0)
      return null;
    request.event.permission = { requestId: permissionRequestId };
  }
  if (question !== undefined) {
    if (Object(question) !== question)
      return null;
    const { kind, id: questionId } = question;
    if (kind !== "form" && kind !== "page")
      return null;
    if (String(questionId) !== questionId || questionId.length === 0)
      return null;
    request.event.question = { kind, id: questionId };
  }
  if (content !== undefined) {
    if (Object(content) !== content || content.type !== type)
      return null;
    request.content = content;
  }
  return request;
};
// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_SCHEDULE_IDLE_MS = 10 * 60000;
var MENTIONS_IDLE_MS = 10 * 60000;
// node_modules/@openchamber/sdk/dist/file-editor.js
var patternExpressions = new Map;
// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 60000;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);
var HOST_PUSH_TYPES = new Set([
  "workspace",
  "shells",
  "ready",
  "directory",
  "session",
  "connection",
  "settings",
  "session-lifecycle",
  "item",
  "resolve",
  "action",
  "service-event",
  "status-control-event",
  "popover-closed",
  "file-open",
  "file-snapshot",
  "file-saved",
  "generate-late"
]);
// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 60000;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 60000;
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 60000;
var TRACKER_PROVIDER_IDLE_MS = 10 * 60000;
var QUOTA_PROVIDER_IDLE_MS = 10 * 60000;
// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);
// service/focus.ts
import { spawn } from "node:child_process";
var POLL_MS = 500;
var SETTLE_MS = 500;
var WINDOWS_SCRIPT = `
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
var HOST_PROCESS = /^(openchamber|electron)/i;
var HOST_TITLE = /openchamber/i;
var pinned = () => {
  const raw = (process.env.OPENCHAMBER_SERVICE_FOCUS || "").toLowerCase();
  if (raw === "on")
    return true;
  if (raw === "off")
    return false;
  return null;
};
var createFocusWatch = (onChange) => {
  const fixed = pinned();
  if (fixed !== null)
    return { focused: () => fixed, stop: () => {} };
  if (process.platform !== "win32")
    return { focused: () => true, stop: () => {} };
  const hostPid = process.ppid;
  let current = true;
  let timer = null;
  let child = null;
  const settle = (next) => {
    if (next === current)
      return;
    current = next;
    onChange(next);
  };
  const observe = (pid, name, title) => {
    if (timer)
      clearTimeout(timer);
    const next = pid === hostPid || HOST_PROCESS.test(name) || HOST_TITLE.test(title);
    timer = setTimeout(() => settle(next), SETTLE_MS);
    timer.unref();
  };
  try {
    child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
  } catch {
    return { focused: () => true, stop: () => {} };
  }
  let rest = "";
  child.stdout?.on("data", (chunk) => {
    rest += chunk.toString("utf8");
    const lines = rest.split(/\r?\n/);
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const [pid, name, title] = line.split("\t");
      if (pid)
        observe(Number(pid), name ?? "", title ?? "");
    }
  });
  child.on("error", () => {
    if (timer)
      clearTimeout(timer);
    settle(true);
  });
  child.on("exit", () => {
    if (timer)
      clearTimeout(timer);
    settle(true);
  });
  return {
    focused: () => current,
    stop: () => {
      if (timer)
        clearTimeout(timer);
      child?.removeAllListeners();
      child?.kill();
      child = null;
    }
  };
};

// service/main.ts
var DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR || os.tmpdir();
var CONFIG_FILE = path.join(DATA_DIR, "config.json");
var DEFAULTS = {
  appId: "",
  enabled: true,
  pauseWhenUnfocused: true,
  detailsTemplate: "{{project}}",
  stateTemplate: "{{state}}",
  largeImage: "openchamber",
  largeText: "OpenChamber"
};
var VARIABLES = ["state", "project", "session", "directory", "session_id", "linked", "elapsed", "app"];
var readConfig = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    const merged = { ...DEFAULTS, ...raw };
    if (raw.showTitle === true && !raw.detailsTemplate)
      merged.detailsTemplate = "{{session}}";
    delete merged.showTitle;
    return merged;
  } catch {
    return { ...DEFAULTS };
  }
};
var writeConfig = (config) => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
  } catch {}
};
var config = readConfig();
var EMPTY_PRESENCE = {
  kind: "idle",
  project: null,
  title: null,
  directory: null,
  sessionId: null,
  linked: [],
  since: null
};
var sessions = new Map;
var RANK = { question: 5, failed: 4, working: 3, waiting: 2, idle: 1 };
var presence = EMPTY_PRESENCE;
var idleTimer = null;
var focus = createFocusWatch(() => pushActivity());
var refreshPresence = () => {
  let best = EMPTY_PRESENCE;
  for (const candidate of sessions.values())
    if (RANK[candidate.kind] >= RANK[best.kind])
      best = candidate;
  presence = best;
};
var STATE_TEXT = {
  idle: "Idle",
  working: "Working",
  waiting: "Waiting for you",
  question: "Needs your answer",
  failed: "Turn failed"
};
var elapsedText = (since) => {
  if (!since)
    return "";
  const total = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}` : `${minutes}:${String(seconds).padStart(2, "0")}`;
};
var templateVars = () => ({
  state: STATE_TEXT[presence.kind],
  project: presence.project ?? "",
  session: presence.title ?? "",
  directory: presence.directory ?? "",
  session_id: presence.sessionId ?? "",
  linked: presence.linked.join(" "),
  elapsed: elapsedText(presence.since),
  app: "OpenChamber"
});
var ALIASES = {
  sess_name: "session",
  session_name: "session",
  session_title: "session",
  title: "session",
  proj: "project",
  project_name: "project",
  dir: "directory",
  path: "directory",
  sid: "session_id",
  sessionid: "session_id",
  issues: "linked",
  links: "linked",
  time: "elapsed",
  timer: "elapsed"
};
var fillTemplate = (template, vars) => {
  const filled = template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_match, key) => {
    const name = key.toLowerCase();
    return vars[name] ?? vars[ALIASES[name] ?? ""] ?? "";
  }).replace(/\s+/g, " ").trim();
  return filled.slice(0, 128);
};
var projectName = (directory) => {
  if (!directory)
    return null;
  const base = directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return base && base.length > 0 ? base : null;
};
var ipcPaths = () => {
  const declared = process.env.OPENCHAMBER_SERVICE_SOCKETS;
  if (declared) {
    try {
      const parsed = JSON.parse(declared);
      const paths = Object.values(parsed).filter((value) => typeof value === "string");
      if (paths.length > 0)
        return paths;
    } catch {}
  }
  const out = [];
  for (let i = 0;i < 10; i += 1) {
    if (process.platform === "win32")
      out.push(`\\\\.\\pipe\\discord-ipc-${i}`);
    else {
      const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || "/tmp";
      out.push(path.join(base, `discord-ipc-${i}`));
    }
  }
  return out;
};
var socket = null;
var connected = false;
var connecting = false;
var buffer = Buffer.alloc(0);
var lastError = null;
var frame = (op, payload) => {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};
var send = (op, payload) => {
  if (!socket || socket.destroyed)
    return;
  try {
    socket.write(frame(op, payload));
  } catch {}
};
var activityFor = () => {
  if (!config.enabled || !config.appId)
    return null;
  if (config.pauseWhenUnfocused && !focus.focused())
    return null;
  const vars = templateVars();
  const details = fillTemplate(config.detailsTemplate, vars) || vars.project || vars.app;
  const state = fillTemplate(config.stateTemplate, vars) || STATE_TEXT[presence.kind];
  const activity = {
    details,
    state,
    assets: {
      large_image: config.largeImage || DEFAULTS.largeImage,
      large_text: (config.largeText || DEFAULTS.largeText).slice(0, 128)
    },
    instance: false
  };
  if (presence.kind === "working" && presence.since)
    activity.timestamps = { start: presence.since };
  return activity;
};
var pushActivity = () => {
  if (!connected)
    return;
  send(1, {
    cmd: "SET_ACTIVITY",
    args: { pid: process.pid, activity: activityFor() },
    nonce: randomUUID()
  });
};
var onMessage = (op, payload) => {
  if (op === 3) {
    send(4, payload);
    return;
  }
  if (op === 2) {
    socket?.destroy();
    return;
  }
  if (op === 1 && payload?.evt === "READY") {
    connected = true;
    lastError = null;
    pushActivity();
  }
};
var onData = (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 8) {
    const op = buffer.readInt32LE(0);
    const length = buffer.readInt32LE(4);
    if (buffer.length < 8 + length)
      return;
    const body = buffer.subarray(8, 8 + length).toString("utf8");
    buffer = buffer.subarray(8 + length);
    try {
      onMessage(op, JSON.parse(body));
    } catch {}
  }
};
var disconnect = (reason) => {
  lastError = reason;
  connected = false;
  if (socket) {
    socket.removeAllListeners();
    socket.destroy();
  }
  socket = null;
  buffer = Buffer.alloc(0);
};
var tryConnect = (candidate) => new Promise((resolve) => {
  const attempt = net.connect(candidate);
  const settle = (result) => {
    attempt.removeAllListeners();
    if (!result)
      attempt.destroy();
    resolve(result);
  };
  attempt.once("connect", () => settle(attempt));
  attempt.once("error", () => settle(null));
  attempt.setTimeout(600, () => settle(null));
});
var ensureConnected = async () => {
  if (socket || connecting)
    return;
  if (!config.appId) {
    lastError = "No application ID";
    return;
  }
  connecting = true;
  try {
    for (const candidate of ipcPaths()) {
      const found = await tryConnect(candidate);
      if (!found)
        continue;
      socket = found;
      socket.setNoDelay(true);
      socket.on("data", onData);
      socket.on("error", () => disconnect("Discord closed the connection"));
      socket.on("close", () => disconnect("Discord closed the connection"));
      socket.write(frame(0, { v: 1, client_id: config.appId }));
      lastError = null;
      return;
    }
    lastError = "Discord is not running";
  } finally {
    connecting = false;
  }
};
var applyPresence = (next) => {
  if (next.sessionId)
    sessions.set(next.sessionId, next);
  refreshPresence();
  if (idleTimer)
    clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    for (const [id, entry] of sessions)
      sessions.set(id, { ...entry, kind: "idle", since: null });
    refreshPresence();
    pushActivity();
  }, 10 * 60000);
  idleTimer.unref();
  pushActivity();
};
var forgetSession = (sessionId) => {
  if (!sessions.delete(sessionId))
    return;
  refreshPresence();
  pushActivity();
};
var onSessionEvent = (body) => {
  const request = readSessionEventRequest(body);
  if (!request)
    return { status: 400, payload: { ok: false, error: "Not a session event" } };
  const { event } = request;
  if (event.session.parentId)
    return { status: 200, payload: { ok: true } };
  if (event.type === "session-deleted" || event.type === "session-archived") {
    forgetSession(event.session.id);
    return { status: 200, payload: { ok: true } };
  }
  const project = projectName(event.project.directory);
  const title = request.content && "sessionTitle" in request.content ? request.content.sessionTitle : null;
  const base = {
    project,
    title,
    directory: event.project.directory,
    sessionId: event.session.id,
    linked: event.linked.map((item) => item.identifier || item.id).filter(Boolean)
  };
  switch (event.type) {
    case "turn-started":
      applyPresence({ ...base, kind: "working", since: event.at });
      break;
    case "turn-finished":
      applyPresence({ ...base, kind: "waiting", since: null });
      break;
    case "turn-failed":
      applyPresence({ ...base, kind: "failed", since: null });
      break;
    case "permission-asked":
    case "question-asked":
      applyPresence({ ...base, kind: "question", since: null });
      break;
    case "session-created":
      if (!sessions.has(event.session.id))
        applyPresence({ ...base, kind: "idle", since: null });
      break;
    default:
      break;
  }
  return { status: 200, payload: { ok: true } };
};
var statusView = () => {
  const rows = [];
  const focusSwitch = {
    kind: "switch",
    id: "pause-when-unfocused",
    label: "Hide in background",
    checked: config.pauseWhenUnfocused
  };
  const linkTone = !config.appId ? "muted" : connected ? "success" : "error";
  const linkText = !config.appId ? "No application ID" : connected ? "Connected" : lastError || "Not connected";
  rows.push({
    kind: "line",
    id: "link",
    label: "Discord",
    dot: linkTone,
    value: linkText,
    actions: [{ kind: "switch", id: "enabled", label: "Show presence", checked: config.enabled }]
  });
  if (!config.enabled) {
    rows.push({ kind: "line", id: "presence", label: "Paused", dot: "muted", actions: [focusSwitch] });
  } else if (config.pauseWhenUnfocused && !focus.focused()) {
    rows.push({
      kind: "line",
      id: "presence",
      label: "Hidden — window not focused",
      dot: "muted",
      actions: [focusSwitch]
    });
  } else {
    const vars = templateVars();
    const details = fillTemplate(config.detailsTemplate, vars) || vars.project || vars.app;
    const state = fillTemplate(config.stateTemplate, vars) || STATE_TEXT[presence.kind];
    rows.push({
      kind: "line",
      id: "presence",
      label: `${details} — ${state}`.slice(0, 60),
      dot: connected ? "success" : "muted",
      actions: [focusSwitch]
    });
  }
  if (!config.appId) {
    rows.push({
      kind: "note",
      id: "setup",
      text: "Open the Discord Presence panel and paste your Discord application ID.",
      tone: "info"
    });
  } else if (!connected) {
    rows.push({
      kind: "note",
      id: "offline",
      text: "Discord desktop is not running on this machine. Presence returns when it starts.",
      tone: "warning"
    });
  }
  return { rows };
};
var statusAction = (body) => {
  let parsed;
  try {
    parsed = JSON.parse(body || "{}");
  } catch {
    return { status: 400, payload: { message: "Bad request" } };
  }
  if (parsed.id === "enabled") {
    config = { ...config, enabled: parsed.value !== "off" };
    writeConfig(config);
    pushActivity();
    return { status: 200, payload: {} };
  }
  if (parsed.id === "pause-when-unfocused") {
    config = { ...config, pauseWhenUnfocused: parsed.value !== "off" };
    writeConfig(config);
    pushActivity();
    return { status: 200, payload: {} };
  }
  return { status: 400, payload: { message: "Unknown control" } };
};
var token = process.env.OPENCHAMBER_SERVICE_TOKEN;
var routes = {
  "/status": (body) => {
    if (body)
      return statusAction(body);
    return { status: 200, payload: statusView() };
  },
  "/config": (body) => {
    if (body) {
      try {
        const next = JSON.parse(body);
        const previousAppId = config.appId;
        config = {
          ...config,
          ...typeof next.appId === "string" ? { appId: next.appId.trim() } : {},
          ...typeof next.enabled === "boolean" ? { enabled: next.enabled } : {},
          ...typeof next.pauseWhenUnfocused === "boolean" ? { pauseWhenUnfocused: next.pauseWhenUnfocused } : {},
          ...typeof next.detailsTemplate === "string" ? { detailsTemplate: next.detailsTemplate.slice(0, 128) } : {},
          ...typeof next.stateTemplate === "string" ? { stateTemplate: next.stateTemplate.slice(0, 128) } : {}
        };
        writeConfig(config);
        if (!config.appId)
          disconnect("No application ID");
        else if (config.appId !== previousAppId) {
          disconnect("Application ID changed");
          ensureConnected();
        } else if (socket)
          pushActivity();
        else
          ensureConnected();
      } catch {
        return { status: 400, payload: { message: "Bad request" } };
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
          state: fillTemplate(config.stateTemplate, templateVars())
        },
        presence: { ...presence, text: STATE_TEXT[presence.kind] }
      }
    };
  },
  [SESSION_EVENTS_PATH]: (body) => onSessionEvent(body)
};
http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  const pathname = new URL(req.url ?? "/", "http://x").pathname;
  if (pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    return;
  }
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404, { "Content-Type": "application/json" }).end("{}");
    return;
  }
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 200000)
      req.destroy();
  });
  req.on("end", () => {
    try {
      const answer = route(body);
      res.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.payload));
    } catch {
      res.writeHead(500, { "Content-Type": "application/json" }).end("{}");
    }
  });
}).listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
var tick = setInterval(() => {
  ensureConnected();
}, 15000);
tick.unref();
ensureConnected();
var shutdown = () => {
  focus.stop();
  if (connected)
    send(1, { cmd: "SET_ACTIVITY", args: { pid: process.pid, activity: null }, nonce: randomUUID() });
  setTimeout(() => process.exit(0), 100);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
