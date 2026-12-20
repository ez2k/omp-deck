# omp-deck — Self-hosted web dashboard for Oh My Pi

[한국어](README.ko.md) · [Quick start](#quick-start) · [Remote Macs](#remote-macs) · [Security](#security) · [MIT license](LICENSE)

**omp-deck** lets you manage [Oh My Pi (omp)](https://github.com/can1357/oh-my-pi) AI coding agents from a desktop browser or phone. Start a session in tmux, leave it running on a Linux server, and pick up the conversation on another device. You can see which agents need input, approve a plan, or switch between Claude and OpenAI Codex without opening an SSH terminal.

The dashboard includes its own collaboration relay and browser client. It opens in Korean for Korean browsers and English otherwise. Use **EN** or **한국어** on the sign-in page or dashboard to switch languages. Your choice stays on this device and does not change the language of your conversations. Screenshots use sample projects and accounts.

![Dark mode dashboard showing active and idle coding sessions, model names, and account usage](docs/screenshots/en/01-dashboard.png)

## Manage multiple coding sessions

- **Find a session.** Press `/` to search by title, directory, model, or account. Combine search with filters for running, idle, needs attention, disconnected, or remote sessions. Press `Esc` in the search box to reset.
- **Join or observe.** Use **Join** for control or the eye icon for read-only access. The **…** menu lets you rename a session, copy a link, folder path, or tmux command, and end a session.
- **Isolated local terminals.** Each newly started or resumed local session has a dedicated tmux server. Losing one server no longer disconnects the others. Use **… → Copy tmux command** to attach; plain `tmux ls` lists only the default server.
- **Switch without rejoining.** Use the dashboard button or Back to return to the list. Up to three tabs stay connected with their scroll positions and drafts intact. Control and read-only tabs are separate. A fourth tab replaces the least recently used tab without a draft, asking first if all three have drafts. Closing a tab does not stop the session. Reloading the page clears tabs and drafts.
- **Track usage.** Compare each account’s usage and time to reset at a glance, including on mobile.
- **Sign in again.** Accounts that fail to refresh remain visible in usage and account selection. Signed-out accounts stay hidden. On HTTPS or localhost, select **Sign in again** and approve with the same account within five minutes. Paste Claude's full authorization code (including anything after `#`) into the dialog. If `localhost` is unreachable, paste that tab's entire address instead. For Codex, enter the device code on the official sign-in page. Never share the return address or code.
- **Resume work.** Reopen a saved conversation with **Resume**. Card or list view and the system, light, or dark theme are saved in your browser.

| Desktop list view | Mobile dashboard |
| --- | --- |
| <img src="docs/screenshots/en/02-dashboard-light.png" width="760" alt="Light theme with a compact list of tmux sessions and account usage"> | <img src="docs/screenshots/en/11-mobile.png" width="250" alt="Phone view with session search, status filters, and join buttons"> |

### Start a session and choose a model

Select **New session**, choose the server or a connected Mac, browse to a project folder, and enter an optional first prompt. If the folder does not exist, the dashboard asks before creating it.

Click the model name to change the model, reasoning level, or provider account for the next request. The conversation stays intact. You can pin an account per project or session, or let omp choose based on usage. If a pinned account hits a limit, omp may temporarily use another account.

| New session | Model and account selection |
| --- | --- |
| ![Create an omp session with a project directory, model, and prompt](docs/screenshots/en/03-new-session.png) | ![Select a Claude model, reasoning level, and account for a running agent](docs/screenshots/en/04-model-account.png) |

### Model rules and per-model defaults

Open **Model rules → Per-model defaults**, choose a provider and model, then save reasoning and automatic parallelism. Creating a session or switching models loads that model’s defaults. To apply them to an existing session, click its model name → **Load defaults → Apply**. Older sessions need one restart for parallel settings. **Clear defaults → Save** removes only the selected model’s defaults.

- **Persistent** appears only for models that support it. Availability may differ by provider.
- **Auto-parallel subagents** uses omp, not Codex Ultra. **Suggest only** proposes parallel work. **Automatic** also encourages delegation. Automatic assessment requires a native judge and the task tool, and may increase usage. **Off** does not prohibit manual delegation. Chat and autonomous goals use the same settings.
- The role assignments, subagent overrides, and retry fallbacks below the editor are read-only. The scope selector includes project rules from the selected session’s computer; per-model defaults are shared across the dashboard.

### Review plans and control agent permissions

Open the sliders on a session card to set plan mode, fast mode, tool approvals, conversation compaction, automatic restarts, and notifications. When a plan is ready, review it in the browser, approve it, request changes, or save it. Fast mode, tool approval, and auto-compaction settings are reapplied after a restart.

<details>
<summary>Session settings screenshot</summary>

<img src="docs/screenshots/en/13-session-settings.png" width="640" alt="Session preferences for tool approvals, plan mode, automatic compaction, and alerts">

</details>

### Schedule autonomous coding goals

Open **Goals** on a session card, add an objective and acceptance criteria, then enable **Autonomous run**. It is off by default. Restart older sessions once to load `activity.ts`. Keep the server and the target session running. When the session is idle, it runs due goals one at a time in queue order, leaving manual `/goal` sessions alone.

- **Completed** means omp reported success. The dashboard does not independently verify the acceptance criteria. Denying a command blocks that call only. Use **Cancel** to stop the entire goal and its schedule.
- Hourly, daily and weekly schedules repeat after reported success and skip missed slots. Switching autonomy off pauses the current goal; turn it on and press **Resume** to continue.
- Use **History → Extend goal** after a limit, a failure, or a reported completion that still needs work. Set a one-time budget and optional instructions. The extension queues once in the same session and keeps the previous record and cumulative usage. Unused budget does not carry over. Future scheduled runs keep their original budgets.
- Up to three retries share the same token, active time and estimated USD limits. A turn can exceed a limit. Cost is an estimate based on reported usage, not a billing cap.
- Goals follow **Session settings → Tool approvals**. **Allow all tools** runs ordinary commands without prompting. Explicit per-tool prompts and denials still apply. Changes during a goal affect subsequent calls, not requests already awaiting a decision.
- Some requests must be answered in the session itself. With session notifications on, starts, progress, approval requests and results also go to a linked Telegram chat. Result summaries can contain project information.

### Browse files and upload assets

Open a file link in a dashboard chat to preview or download it from that session. Relative paths start in the project folder, and `local://` points to session files. Web links still open normally.

HTML and HTM files open as web pages. Switch to **Source** to inspect the original markup. The sandbox supports inline scripts and relative stylesheets, scripts, images and fonts. It cannot use dashboard credentials or fetch external dependencies, so pages that rely on a CDN or a running backend may look different.

Search project files and session plans, filter recent changes, preview Markdown with relative links and images, read source code, or browse media with the arrow keys. Drag files into the viewer to upload them to the session’s `uploads/` directory, including on a remote Mac. Copy the resulting path into your prompt.

Uploads support files up to 2 GB. Name collisions get a numeric suffix rather than overwriting an existing file. Add `uploads/` to the project’s `.gitignore` if these files should stay out of version control.

| Markdown preview | Image gallery |
| --- | --- |
| ![Rendered Markdown plan beside searchable project files](docs/screenshots/en/05-files-markdown.png) | ![Image preview with gallery navigation, download, and path copy controls](docs/screenshots/en/06-files-images.png) |

### Telegram bot and web push notifications

Ask the **Control bot** which sessions need attention, request a progress summary, or send instructions to an agent. Connect Telegram to continue the same conversation from your phone. The bot can also manage sessions and delegate screen tasks to a Mac.

| Dashboard chat | Mobile chat |
| --- | --- |
| <img src="docs/screenshots/en/07-control-bot.png" width="620" alt="Control bot summarizing progress across coding sessions"> | <img src="docs/screenshots/en/12-mobile-bot.png" width="240" alt="Mobile view of the same control bot conversation"> |

Get notified when an agent needs input, requests plan approval, or finishes work, including its background jobs. Open a notification to return to the session or review the plan. Web push requires HTTPS. On iPhone or iPad, add the dashboard to the Home Screen in Safari and open it from there.

<details>
<summary>Notification history screenshot</summary>

<img src="docs/screenshots/en/10-notifications.png" width="600" alt="Notification history with pending reviews and completed agent tasks">

</details>

## Quick start

You need a Linux server with [Bun](https://bun.sh/), Git, tmux, and [omp](https://github.com/can1357/oh-my-pi) installed. Sign in to your model providers in omp as the user that will run the dashboard.

```bash
git clone https://github.com/ez2k/omp-deck.git ~/omp-deck
cd ~/omp-deck
HOST=127.0.0.1 bun run start
```

1. Open `http://127.0.0.1:7470` on the server or through an SSH tunnel. Use the temporary login token printed at startup. Set `OMP_WEB_TOKEN` to a strong, private value for a persistent login.
2. Open **Updates**. On a fresh install, rebuild the `/join/` browser client for your installed omp version. If an omp update is offered instead, updating also rebuilds the client. The build needs Git and network access.
3. Register the session extensions below, then choose **New session**. For phone access, configure HTTPS before making the dashboard reachable outside the server.

### Session extensions

Add these entries to `~/.omp/agent/config.yml`, preserving any existing extensions. Replace `/home/alex/omp-deck` with the **absolute path** to your checkout. Start or restart the relevant omp sessions to load the extensions.

```yaml
extensions:
  - /home/alex/omp-deck/omp-extension/activity.ts
  - /home/alex/omp-deck/omp-extension/plan-review.ts
  - /home/alex/omp-deck/omp-extension/remote-computer.ts
```

These extensions report background work, apply model and account changes, forward plan reviews, and provide the `remote_computer` tool.

### Configuration and HTTPS

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `OMP_WEB_TOKEN` | Random at startup | Dashboard login token |
| `HOST` | `0.0.0.0` | Bind address; the quick start limits it to loopback |
| `PORT` | `7470` | HTTP and WebSocket port for the dashboard and relay |
| `OMP_WEB_DIRS_ROOT` | Home directory | Top directory in the new-session folder browser |
| `OMP_BIN` | `omp` on `PATH` | Path to the omp executable |
| `OMP_WEB_BROKER_PORT` | `7473` | Loopback port for the omp auth broker |

For a reverse proxy, forward HTTP and WebSocket upgrades to the dashboard and enter the public HTTPS URL under **Relay**. Alternatively, use the built-in Let's Encrypt flow with Cloudflare DNS. Port `7472` is reserved for local session traffic. Keep it and the auth broker on loopback; do not publish them. If you change `PORT`, also put the same `PORT=…` line in `data/env` so the extensions can find the server.

### Run as a systemd service

Edit [omp-web.service](omp-web.service) to match the service user, home directory, checkout, and Bun executable. The sample unit uses root and `/root/omp-web`; these are not required. Create `data/env` with restrictive permissions and set `OMP_WEB_TOKEN` before starting the service. Set `HOST=127.0.0.1` if the reverse proxy runs on the same machine.

```bash
mkdir -p data
(umask 077; touch data/env)
chmod 600 data/env
${EDITOR:-vi} data/env
sudo cp omp-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now omp-web
```

## Remote Macs

Open **Remote computers**, expand the setup instructions, and run the installation command on the Mac. Grant Screen Recording and Accessibility permissions for computer control. Select the connected Mac when creating a session.

- Manage Mac sessions alongside Linux sessions. Dashboard-launched Mac sessions use the server’s omp auth broker for Claude and Codex logins. The standalone `codex` CLI has its own login.
- Delegate screen tasks with `remote_computer`. Only one session controls the screen at a time. Other tasks wait in order, for up to 30 minutes. A session releases the screen at the end of its turn or after three minutes of inactivity.
- With macOS Screen Sharing enabled, unlock the Mac for 30 minutes to 8 hours, or lock it again early. The password is sent to the Mac for that unlock and is not saved. The display stays awake during the hold.

<img src="docs/screenshots/en/08-remote-computers.png" width="680" alt="Connected Macs with permissions, screen availability, and lock status">

## Updates

The dashboard checks for omp updates, shows release notes, and rebuilds the matching collaboration client. With automatic restarts enabled, old sessions resume their conversations after they and their subagents become idle. You can opt individual sessions out. The Mac agent updates itself and keeps its omp version aligned with the server.

<details>
<summary>Update and restart controls</summary>

<img src="docs/screenshots/en/09-update.png" width="650" alt="Installed and available omp versions, idle restart controls, and release notes">

</details>

## How it works

The dashboard server runs on Bun without npm runtime dependencies. The collaboration client is built separately from the matching upstream release.

```mermaid
flowchart LR
  Browser[Browser or phone] <-->|HTTPS and WebSocket| Deck[omp-deck]
  Telegram <--> Bot[Control bot via omp RPC]
  Bot <--> Deck
  Deck <-->|tmux and collab| Local[Linux omp sessions]
  Local -.->|Status and plan reviews| Deck
  Deck <-->|Mac agent| Remote[macOS omp sessions]
```

| Source | Responsibility |
| --- | --- |
| [server.ts](server.ts), [public/](public/) | Dashboard API, web interface, session management, and service worker |
| [relay.ts](relay.ts), [acme.ts](acme.ts) | Self-hosted collaboration relay, browser client, and TLS certificates |
| [bot.ts](bot.ts), [push.ts](push.ts) | Control bot, Telegram integration, and Web Push via VAPID |
| [nodes.ts](nodes.ts), [node-agent/](node-agent/), [broker.ts](broker.ts) | Remote Mac connections, launchd agent, and shared omp logins |
| [omp-extension/](omp-extension/), [update.ts](update.ts) | Session integrations, updates, and browser client builds |

## Security

Dashboard access allows control of coding agents and their workspaces. Treat the login token, control links, and Mac installation commands as secrets. Use HTTPS and restrict network access to trusted users. The dashboard, loopback extensions, and remote computers use separate credentials.

The file viewer limits access to the project and session directories. Dashboard settings, tokens, notification history, and bot conversations live in the Git-ignored `data/` directory. Keep this directory private.
