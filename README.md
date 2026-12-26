# discord-assistant

[![CI](https://github.com/Eadroma/discord-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/Eadroma/discord-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A small personal Discord bot that sends its owner direct messages: contact-form messages as they arrive, an evening recap of their GitHub activity, the day's Google Calendar events every morning, new Dependabot alerts, website outages and incidents on GitHub, Discord and Vercel.

It is a single-user bot: anyone can run their own copy with their own configuration. Each feature is optional and turns itself off when its variables are empty.

## Features

- **Contact relay.** Your website's contact form posts to a Discord channel through a webhook. The bot forwards every message from that webhook (and only that webhook) to you as a DM, with the date and a link to the original message. After a restart it catches up on the messages posted while it was offline (up to 100, oldest first). If more than 100 messages were missed, it relays the 100 oldest, then sends a single DM with a link to the channel instead of relaying the rest. A message without text arrives as a short DM with its link; a message that cannot be delivered triggers a single alert DM, without content, and is retried on the next message or restart.
- **Evening GitHub recap.** Every day at 21:00 (configurable), a summary of the account's activity: pushes with their commit messages, pull requests, issues, new and deleted branches, grouped by repository. An "On your repositories" section adds what other accounts did on your public repositories: issues and pull requests they opened, new stars and forks (bots excluded).
- **Dependabot alerts.** Every day at 09:00 (configurable), one DM with the open Dependabot alerts never reported before, most severe first. Nothing on days without a new alert.
- **Website monitoring.** Every 5 minutes (configurable), the bot reads the list of sites from your website's status route (`STATUS_URL`) and checks each one. A DM when a site has been down for two checks in a row, another when it is back, with the outage duration.
- **Service incidents.** Every 15 minutes (configurable), the public status pages of GitHub, Discord and Vercel: a DM when an incident touches a tracked component, another when it is resolved. Always on, no setting needed.
- **Weekly report.** Every Sunday at 20:00 (configurable), one DM adding up the 7 days before: commits, merged pull requests, the 3 most active repositories and contact messages received. Empty sections are left out; a week with nothing at all is a single line, "Semaine calme". Each daily GitHub recap counts in exactly one weekly report.
- **Bot health.** At startup, one DM listing the features that are turned off because of incomplete or invalid settings, or because they failed to start. With the GitHub features, a daily check of the token's expiry date: a DM 7 days before, the day before, once it has expired, and once if GitHub rejects the token (401).
- **Morning agenda.** Every day at 07:30 (configurable), the events of the day from a Google Calendar shared read-only with a service account: all-day events first, then timed ones with their place.

The messages the bot sends, and its logs, are written in French. An example morning DM (made-up data):

> **Agenda du vendredi 25 décembre**
> - Journée entière : Jour férié
> - 09:30–10:00 Point d'équipe · Visio
> - 14:00–15:30 Relecture de la démo

## How it works

```mermaid
flowchart TD
    GW[Discord Gateway] --> Bot
    subgraph Bot["Bot (src/core/Bot.ts)"]
        direction LR
        B1[discord.js client · lifecycle · event dispatch]
        B2[schedules module tasks via Scheduler · isolates their errors]
    end
    Bot --> CN[ContactNotifier]
    Bot --> GR[GitHubRecap]
    Bot --> CR[CalendarRecap]
    CN -. OwnerMessenger .-> DM[DM to the owner]
    CN -. StateStore .-> ST[STATE_DIR/state.json]
    GR -. GitHubClient .-> GH[GitHub API, read-only]
    GR -. OwnerMessenger .-> DM
    CR -. CalendarClient .-> GC[Google Calendar, read-only]
    CR -. OwnerMessenger .-> DM
```

- `src/core/Bot.ts` owns the discord.js client. It starts each module, schedules its tasks and dispatches Discord events to it. A module whose `start()` fails is disabled; the others keep running.
- `src/modules/` holds one class per feature, each implementing the `Module` interface. A module only sees service **interfaces** (`src/services/`) passed to its constructor, so tests run it against fakes, without network.
- `src/format/` holds pure formatting functions (message text, Markdown escaping, splitting at Discord's 2,000-character limit).
- `src/main.ts` is the composition root: it loads the config, builds the services and registers the enabled modules. Adding a feature means one new module class, its config section and one `bot.register(...)` line.

## Stack

| Part | Choice |
|---|---|
| Language | TypeScript (strict), ES modules |
| Runtime | Node.js 22 |
| Discord | discord.js 14 |
| Scheduling | node-cron (with time zone) |
| GitHub | native `fetch` against the REST API |
| Google Calendar | `@googleapis/calendar` + `google-auth-library` (service account) |
| Tests | Vitest |
| Quality | ESLint (typescript-eslint `strictTypeChecked`), Prettier |
| CI | GitHub Actions: format check, lint, tests, build, no secrets |
| Hosting | any Linux machine with systemd (the author's runs on an Oracle Cloud Always Free VM) |

## Configuration

All settings are environment variables. [`.env.example`](.env.example) lists them with comments; copy it to `.env` to start.

| Variable | Needed for | Default | Description |
|---|---|---|---|
| `DISCORD_TOKEN` | always | | Bot token (Discord developer portal, Bot tab). **Secret.** |
| `OWNER_USER_ID` | always | | Your Discord user id (17 to 20 digits): the DM recipient. |
| `TZ` | — | `Europe/Paris` | Time zone of the scheduled recaps. |
| `STATE_DIR` | — | `./state` | Folder of the bot's state file (`state.json`): the id of the last contact message handled, the Dependabot alerts and incidents already reported (as `owner/repo#number` and status-page ids), the sites' up/down state, the token-expiry reminders already sent, and the daily counters of the weekly report (numbers and repository names, kept 14 days). Never any message content. |
| `CONTACT_CHANNEL_ID` | contact relay | | Id of the channel the contact form posts to. |
| `CONTACT_WEBHOOK_ID` | contact relay | | Id of the contact form's webhook: only its messages are forwarded. It is the number after `/webhooks/` in the webhook URL; never copy what follows (the webhook token, a secret). |
| `GITHUB_USERNAME` | GitHub features | | Account whose activity is summarized. |
| `GITHUB_TOKEN` | GitHub features | | Fine-grained, read-only token (see [Security](#security)). **Secret.** |
| `GITHUB_RECAP_CRON` | — | `0 21 * * *` | When the GitHub recap is sent (cron, in `TZ`). |
| `DEPENDABOT_CRON` | — | `0 9 * * *` | When new Dependabot alerts are sent (cron, in `TZ`). |
| `HEALTH_CRON` | — | `0 9 * * *` | When the GitHub token's expiry date is checked (cron, in `TZ`). |
| `GOOGLE_CALENDAR_ID` | agenda | | Id of the calendar shared with the service account. |
| `GOOGLE_APPLICATION_CREDENTIALS` | agenda | | Path to the service account's JSON key file. **Secret.** |
| `AGENDA_CRON` | — | `30 7 * * *` | When the agenda is sent (cron, in `TZ`). |
| `STATUS_URL` | website monitoring | | Your website's status route, in https, without credentials or port. For the author's site: exactly `https://eadroma.dev/api/status`. The bot follows no redirect: with a URL that redirects (`www.` answers 307), the site list is never read and nothing is monitored (the log shows code 307). |
| `SITES_CRON` | — | `*/5 * * * *` | How often the sites are checked (cron, in `TZ`). |
| `WEEKLY_CRON` | — | `0 20 * * 0` | When the weekly report is sent (cron, in `TZ`). The report is on when the contact relay or the GitHub features are configured. |
| `INCIDENTS_CRON` | — | `*/15 * * * *` | How often the GitHub, Discord and Vercel status pages are read (cron, in `TZ`). |

A feature whose variables are all empty is skipped with an info line; a partly filled one is skipped with a warning naming the missing variables. An invalid `STATUS_URL` turns website monitoring off the same way. The health DM lists both at startup. An invalid value (a malformed id or cron expression, for example) stops the bot at startup with a message naming the variable, never its value.

## Run it locally

Requires Node.js 22 and a Discord application with a bot user (steps 1 and 2 of [docs/INSTALL.md](docs/INSTALL.md)).

```sh
npm ci
cp .env.example .env   # then fill in at least DISCORD_TOKEN and OWNER_USER_ID
npm run dev            # builds, then runs node --env-file=.env dist/index.js
```

The bot can only DM you if it shares a server with you. For the contact relay, enable the **Message Content** intent in the developer portal.

Development commands:

| Command | What it does |
|---|---|
| `npm test` | tests (Vitest) |
| `npm run lint` | type check, then ESLint with `--max-warnings 0` |
| `npm run format` / `npm run format:check` | Prettier |
| `npm run build` | compile to `dist/` |

## Deploy

The bot holds a permanent Gateway connection, so it needs an always-on machine. The repository ships a hardened systemd unit ([`deploy/discord-assistant.service`](deploy/discord-assistant.service)) and an update script with rollback ([`deploy/update.sh`](deploy/update.sh)).

[docs/INSTALL.md](docs/INSTALL.md) walks through the whole setup, in French: Discord application and permissions, GitHub token, Google service account, Oracle Cloud VM, secrets, service, logs and troubleshooting.

## Security

- **Read-only everywhere.** The bot only needs the View Channels and Read Message History permissions on Discord and writes nothing but DMs to its owner. The GitHub token is read-only and the calendar is shared read-only, with the `calendar.readonly` scope as the only one requested.
- **Fine-grained GitHub token.** Read-only, limited to the repositories you choose, with an expiry date: Metadata, Contents, Pull requests and Dependabot alerts on repositories, plus Events on the account for private activity. No write permission at all. Never a classic token with the `repo` scope.
- **Secrets out of the repository.** Tokens and the Google key live only in environment variables, on the server in `/etc/discord-assistant/` (readable by root and the service only). `.env` is git-ignored, every value in `.env.example` and in the tests is fake, and the CI runs without any secret.
- **No content in logs.** Logs carry a short message and flat scalar fields (module, task, error code). The content of messages, recaps and calendar events is never logged, and errors are logged as a name and its message (never a token, request or headers).
- **Minimal intents.** `Guilds` always; `GuildMessages` and the privileged `MessageContent` only when the contact relay is configured. The INSTALL guide limits the bot's role to the contact channel.
- **Markdown escaping.** Text coming from GitHub and Google Calendar (titles, commit messages, places, branch names) is escaped before it is sent, so it cannot inject links, mentions or formatting. Mentions are disabled on every message the bot sends, and `@everyone` / `@here` in forwarded contact messages are neutralized.

## License

[MIT](LICENSE)
