# Action notifications

**English** · [Русский](https://github.com/dev-eber/dsh-action-notifications/blob/main/README.ru.md)

Desktop and in-app notifications for DeepSeek Harness actions that block a Session while they wait for a person, and for agent work that finishes in a Session.

## Installation

Install the npm package `dsh-action-notifications` as a bundle in DSH's Plugin Manager, then enable it if it is not enabled automatically. The package requires DeepSeek Harness `^0.3.0-rc.3` and supports Windows and Linux for native notifications.

## Screenshots

The screenshots show the plugin in DeepSeek Harness on Windows with sample session and question text.

### Notifications settings

**Settings → Notifications — switches**

![Notifications settings in DeepSeek Harness: general switches](docs/screenshots/settings-general-en.png)

**Settings → Notifications — timing and language**

![Notifications settings in DeepSeek Harness: timing and language](docs/screenshots/settings-timing-en.png)

### In-app toast

Shown when you are viewing another Session while an action needs your attention.

![In-app notification toast in DeepSeek Harness](docs/screenshots/toast-en.png)

### Windows system notification

Shown by DSH Desktop when no attended page is available. Windows attributes the notification to **DeepSeek Harness**; clicking it raises the app and opens the waiting Session.

![Windows notification from DeepSeek Harness](docs/screenshots/system-notification-en.png)

## What triggers a notification

The Host plugin prepends passive observers to two Host seams without claiming either request:

- `approval/request` — tool confirmations and other approval decisions;
- `user-questions/request` — `ask_user_question` prompts, approval-style questions, and plan review.

Each request is tracked until its waterfall settles or its abort signal fires. A request that resolves during the short grace delay (`delayMs`, 700 ms by default) is ignored, so auto-approved or immediately answered requests do not notify.

The Host also announces completed agent work. It tracks the durable `turn/end` reason from `session/event` and listens for `agent/status` `idle`, which means no driver remains scheduled or active. A running Session becoming idle produces one completion notification:

- normal completion (including a `max-tokens` stop) → “Agent finished”;
- a blocked turn → “Agent stopped”;
- an error turn → “Agent failed”, with the failure message as the detail.

Subagent Sessions (`origin: subagent`) are skipped, as are turns cancelled by the user or closed as `interrupted`/`forked`. Completion announcements are one-shot: they have no grace delay and are not replayed if you later leave the page. Blocking requests remain tracked until they resolve or are aborted.

## Where a notification goes

The browser reports whether its page is attended (visible and focused) and which Session it shows. A visible window that has lost focus counts as away, because an in-app toast could not be seen there.

| Situation when the request becomes ready | Result |
| --- | --- |
| An attended page shows the Session that needs the answer | No notification: the normal confirmation UI is already on screen. |
| An attended page shows another Session | In-app toast in the DSH UI; clicking it opens the waiting Session. |
| No attended page (hidden, minimized, unfocused, or closed) | Native Windows or Linux notification; clicking it opens the waiting Session. Windows notifications come from DSH Desktop and are attributed to DeepSeek Harness. |
| No attended page remains while an action is still pending | Native notification after a 1.5 s grace period, unless one was already sent. |

Agent completions follow the same Session and visibility rules: a toast when you are viewing another Session, a native notification when no page is attended, and nothing when the target Session is already on screen. Toasts and desktop notifications for blocking requests are removed when the request settles. Completion toasts are one-shot and simply auto-dismiss. In-app toasts stack up to four at a time, auto-dismiss after `toastTimeoutMs`, and can be dismissed explicitly.

## Desktop app vs browser

Each page reports whether it runs in the installed Electron shell (`desktop`) or an ordinary browser. The Host also remembers which connected client was attended most recently. A notification click therefore goes to the client the person was actually using:

- **Desktop was last used** — on Windows the desktop renderer creates the native notification, so Windows identifies the sender as DeepSeek Harness. Its click asks the Host to activate an authenticated, one-time open; the Host restores or raises the existing app window and sends an in-page `open` event. The target Session is already selected in the renderer when the window appears, and no browser tab is opened. Linux uses `notify-send` with the same click routing.
- **Browser was last used** — the click opens the tokenized loopback URL in the default browser as described below.
- **No history or no matching connected client** — if a desktop client is connected it is preferred; otherwise the browser fallback is used.

On KDE Plasma the Host restores and activates the existing app window directly through KWin's scripting API. This is needed because a plain relaunch cannot overcome focus-stealing prevention for a visible but background window. It also relaunches the Electron process (without `--hidden`) as a fallback for windows hidden to the system tray, and on other Linux desktops that relaunch is the only activation attempt. On Windows the Host restores and foregrounds the desktop process's main window through `user32`, then relaunches the parent executable as a fallback. If no activation path can be attempted, the browser URL is used rather than dropping the click.

Kernel requirements:

- **Linux** — `notify-send` from libnotify with `--action` support (libnotify 0.8 or newer), plus `xdg-open` to open the browser. On KDE Plasma, desktop activation uses KWin scripting through `qdbus6` or `qdbus`; on other desktops the relaunch fallback is subject to the compositor's focus policy.
- **Windows** — DSH Desktop with its Electron renderer connected. The renderer creates the native notification, so Windows attributes it to DeepSeek Harness, and clicking it raises the app through the Host. A browser-only DSH Host on Windows has no native notification channel and logs that the desktop window is unavailable.
- Other platforms get in-app toasts and page presence, but no native notification.

The Host uses the installed DSH runtime's `@deepseek-ai/schemastery` peer for its Config schema; it bundles no dependency copy. The browser half has no npm dependencies. All other Host code uses the installed server's Node built-ins.

## Click behaviour

The target URL prefers the listener's origin when DSH is bound to loopback, so a local browser does not depend on a development-only advertised hostname; otherwise it uses `webApp.getAdvertisedUrl()`. It asks the same `webserver/entry-url` providers that serve the startup browser handoff, which adds the process launch token when token authentication is mounted. That lets the default browser authenticate itself even without an existing DSH cookie.

The Session id travels as a `dsh_action_session=<sessionId>` query parameter. The Host's `webserver/request` hook runs before token authentication, moves that id into a 120-second first-party cookie, removes it from the URL, and redirects to the tokenized page. The token exchange can then redirect to `./` without losing the target Session.

When the page opens, the browser half reads the cookie (or the older query/fragment forms), waits for the initial Session restoration to settle, shows the requested Session through the workspace navigation, and clears the marker. Unknown-session attempts keep retrying for about 40 seconds while a freshly opened page builds its Session catalog. If the targeted Session is already on screen, the marker is simply cleared.

## Configuration

Open **Settings → Notifications**. All fields below are volatile Config fields, so saving a field updates the running plugin immediately; no restart is needed. The bundle patch inserts the plugin row with these defaults, and the row's `config` in the profile patch is still the persistent source.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch; when false, no new notifications are produced. |
| `inApp` | `true` | Send in-app toasts when an attended page is on another Session. |
| `native` | `true` | Send native notifications when no attended page exists: Windows through DSH Desktop's renderer, Linux through `notify-send`. The click raises the last-used desktop app or opens the browser. |
| `completion` | `true` | Announce agent work that finishes in a non-subagent Session. Set to false to keep completion notifications off while blocking actions still notify. |
| `delayMs` | `700` | Grace period before a request is announced (0–10000 ms). |
| `toastTimeoutMs` | `15000` | Auto-dismiss time for an in-app toast (3000–120000 ms). |
| `nativeTimeoutMs` | `20000` | Linux notification expiry and how long the DSH renderer keeps a Windows notification alive (3000–600000 ms). The desktop may dismiss a notification sooner. |
| `language` | `auto` | `en`, `ru`, or `auto`. Auto follows `LC_ALL`/`LC_MESSAGES`/`LANGUAGE`/`LANG`, then the runtime's default locale (the Windows system locale). Static in-app labels follow DSH's locale; question and reason copy follow the Host selection. |

The Settings page displays the three timing fields in seconds and stores the corresponding millisecond values in the same Config keys.

If both `inApp` and `native` are false, the page still keeps its presence stream open, but no notification is produced. Setting `enabled` to false suppresses new notifications while the settings page and presence endpoints remain available. Setting only `completion` to false leaves approvals, questions, and plan reviews working.

## HTTP surface

The stream, presence, and native-click routes require an authenticated owner Peer.

- `GET /action-notifications/events` — Server-Sent Events stream carrying `action`, `resolve`, `open`, and `native` events, plus comments as keep-alives. A `native` event asks the Windows desktop renderer to show a Notification and carries its title, body, lifetime, Session id, and one-time click code. Query: `clientId`, `visible=1|0`, optional `sessionId`, and `kind=desktop|browser`. `visible` means attended: visible and focused.
- `POST /action-notifications/presence` — JSON `{ clientId, visible, kind, sessionId }` updates which Session this page shows, whether it is attended, and the client kind.
- `webserver/request` hook — a `GET /` with `dsh_action_session` sets a 120-second first-party cookie and redirects to the same URL without that parameter, before token authentication runs.
- `GET /action-notifications/click` — anonymous one-time activation callback used when a Windows desktop notification is clicked; it raises the connected desktop shell and opens the notified Session, or falls back to the browser.

The page also sends presence on navigation, visibility, focus, and blur changes and refreshes it every 15 seconds. Presence disappears when the event stream closes or the Peer is revoked. A stream that sends no presence update for 90 seconds is closed as stale, so a half-open connection cannot keep suppressing native notifications forever.

Completion announcements are one-shot delivery events rather than pending user actions, so they do not participate in the native fallback timer or the page catch-up sync. A failing notification channel is logged and does not affect the Session.

## Limitations

- Native notifications appear on the machine running DSH. On Windows the toast is shown by the live DSH Desktop renderer and inherits the DeepSeek Harness app identity; a browser-only Host on Windows does not produce native notifications. Remote browser clients receive in-app toasts but not native notifications for their own desktop.
- A user may receive a toast on a new page and a native notification from an earlier moment for the same still-pending request; both refer to the same Session.
- Subagent completions are intentionally not announced; only the ordinary, side, and rewind Sessions you can interact with produce completion notifications.
- A completion notification is not persisted. If DSH restarts between the idle transition and delivery, that particular finish is not announced again.
- A timed `ask_user_question` that outlives its foreground wait becomes DSH's "continued" question: the blocking request is over, so this plugin stops notifying at that point. The question remains answerable in its Session, but it does not raise a new toast or desktop notification later.
- Windows native notifications require a live DeepSeek Harness Desktop window. Windows shows the app name, icon, and notification grouping of the installed DSH Desktop app; the plugin intentionally does not spawn a PowerShell NotifyIcon helper.
- Desktop activation relies on finding the shell from the Host's process ancestry, and on the desktop's focus policy. KDE uses KWin scripting, so a visible or minimized window is restored and raised; other Linux compositors may still refuse focus, in which case the browser fallback is used. If the Host was started independently of the desktop app, the app may not be detected. On Windows the `user32` restore/foreground and relaunch path is used; it was exercised with DSH Desktop 0.3.0-rc.3.
- If the token entry URL provider is unavailable (for example, a composition without token authentication), the click URL still carries the Session, but the default browser must have its own valid DSH login.

## License

[MIT](LICENSE) © 2026 dev-eber
