# Discord Presence

Shows what OpenChamber is doing in Discord Rich Presence, over your local Discord desktop client.

- **Work Status → Discord**: connection state, what Discord shows now, and a switch to pause presence.
- **Rail panel**: Discord application ID, pause switch, session-title switch, and a "hide in the background" switch.
- **Session events**: `turn-started`, `turn-finished`, `turn-failed`, `permission-asked`, `question-asked`, `session-created`, `session-archived`, `session-deleted`.

## Setup

1. discord.com/developers → New Application → copy the **Application ID**.
2. Paste it in the extension panel and Save.
3. Keep the **Discord desktop app** running on the same machine.
4. Optional art: Rich Presence → Art Assets → upload an image keyed `openchamber` (512×512 PNG).

Discord shows `Working`, `Waiting for you`, `Needs your answer`, `Turn failed`, or `Idle`. The card never disappears on its own: a session quiet for ten minutes goes `Idle` instead of clearing.
Details line is the project folder; turn on "Show session title" to use the session title instead.

Presence is kept per session, so a chat going idle never wipes a card for a chat still working. What shows is the most urgent state across your sessions (`Needs your answer` > `Turn failed` > `Working` > `Waiting for you` > `Idle`).

## Background windows

Presence hides while no OpenChamber window has focus and returns when you come back, so the card is only up while you are actually in the app. The timer is not restarted: Discord recomputes it from the original turn start, so it shows the true elapsed time.

The service asks the OS which window is focused (Windows, every 500 ms) and matches its process name or title against OpenChamber, which covers the desktop app, a dev Electron run and a browser tab on the web app. Turn the switch off in the panel or in Work Status to keep presence up while OpenChamber sits in the background. If detection cannot run, presence stays visible.

OpenChamber's event wire has no focus event: presence follows the most recent session event, not the chat on screen. Switching to an old chat with no new event keeps showing the previous session's project until something happens there.

## Presence lines (templates)

Two inputs in the panel, each a template. `{{name}}` is replaced; an unknown name becomes empty.

| Variable | Value |
|---|---|
| `{{state}}` | `Idle`, `Working`, `Waiting for you`, `Needs your answer`, `Turn failed` |
| `{{project}}` | project folder name |
| `{{session}}` | session title |
| `{{directory}}` | full project path |
| `{{session_id}}` | OpenCode session id |
| `{{linked}}` | linked issue / PR identifiers, space separated |
| `{{elapsed}}` | time since the turn started, `M:SS` or `H:MM:SS` |
| `{{app}}` | `OpenChamber` |

Aliases: `{{sess_name}}`, `{{session_name}}`, `{{session_title}}`, `{{title}}` → session; `{{proj}}`, `{{project_name}}` → project; `{{dir}}`, `{{path}}` → directory; `{{sid}}` → session_id; `{{issues}}`, `{{links}}` → linked; `{{time}}`, `{{timer}}` → elapsed.

Defaults: first line `{{project}}`, second line `{{state}}`. Both are capped at 128 characters, and a line that resolves empty falls back to the default so Discord never rejects the activity.

## Build

```bash
bunx openchamber-guest-bundle panel/main.ts panel/main.js
bunx openchamber-guest-bundle --node service/main.ts service/main.js
bun check/ipc-check.ts   # fake Discord pipe: handshake, states, templates, switch, subagent filter
```

Config lives in `OPENCHAMBER_SERVICE_DATA_DIR/config.json`.
