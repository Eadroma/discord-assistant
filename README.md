# discord-assistant

[![CI](https://github.com/Eadroma/discord-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/Eadroma/discord-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A small personal Discord bot that sends its owner direct messages: contact-form messages as they arrive, an evening recap of their GitHub activity, the day's Google Calendar events every morning, new Dependabot alerts, website outages, incidents on GitHub, Discord and Vercel, and weekly reports. It can also post CI and pull-request alerts to a private channel, and answers two owner-only slash commands, `/pr` and `/today`.

It is a single-user bot: anyone can run their own copy with their own configuration. Each feature is optional and turns itself off when its variables are empty.

## Features

- **Contact relay.** Your website's contact form posts to a Discord channel through a webhook. The bot forwards every message from that webhook (and only that webhook) to you as a DM, with the date and a link to the original message. After a restart it catches up on the messages posted while it was offline (up to 100, oldest first). If more than 100 messages were missed, it relays the 100 oldest, then sends a single DM with a link to the channel instead of relaying the rest. A message without text arrives as a short DM with its link; a message that cannot be delivered triggers a single alert DM, without content, and is retried on the next message or restart.
- **Evening GitHub recap.** Every day at 21:00 (configurable), a summary of the account's activity: pushes with their commit messages, pull requests, issues, new and deleted branches, grouped by repository. For each pull request merged since the last recap that was sent (7 days at most, 24 hours if there is no saved date), it shows the text of the `## Changelog` section of its description, or its title marked "(sans changelog)" if there is none; those that say "Aucun changement visible", and those opened by Dependabot, are only counted. That part, and the number of merged pull requests in the summary line, follow the last recap and stop 10 minutes before the current one, because GitHub's search index lags: a pull request merged later appears in the next recap. Commits cover the last 24 hours, and so do the counters of the weekly report, recorded under the local day (`TZ`). Commit messages are shown only for commits outside any pull request (or only in one closed without merging); commits on a pull request that is still open are only counted, on the repository's commits line. When a recap was missed, its title says "depuis le dernier récap" instead of "des dernières 24 h". An "On your repositories" section adds what other accounts did on your public repositories: issues and pull requests they opened, new stars and forks (bots excluded).
- **Dependabot alerts.** Every day at 09:00 (configurable), one DM with the open Dependabot alerts never reported before, most severe first. Nothing on days without a new alert.
- **Website monitoring.** Every 5 minutes (configurable), the bot reads the list of sites from your website's status route (`STATUS_URL`) and checks each one. A DM when a site has been down for two checks in a row, another when it is back, with the outage duration. The same goes for the list itself: one DM after three unreadable checks in a row, one when it is back. Optionally, every check and every finished outage is also written to an Upstash Redis database (`UPSTASH_REDIS_REST_*`), from which the website shows a 30-day uptime history; a write failure is logged with its code and changes nothing else.
- **Service incidents.** Every 15 minutes (configurable), the public status pages of GitHub, Discord and Vercel: a DM when an incident touches a tracked component, another when it is resolved. Always on, no setting needed.
- **Weekly report.** Every Sunday at 20:00 (configurable), one DM covering the previous Sunday to Saturday: commits, merged pull requests, the 3 most active repositories, contact messages received, new stars, and each website's availability. The report day itself is left out because at 20:00 on Sunday, the 21:00 GitHub recap has not been recorded yet; it counts in the next report. Availability is successful checks over checks for the week, rounded down to 0.1 % (like eadroma-dev's `/api/history`), so "100,0 %" means no failed check at all. Empty sections are left out; a week with nothing at all is a single line, "Semaine calme". It runs when the contact relay, the GitHub features or website monitoring is configured. See [Known limits](#known-limits).
- **CI and pull-request alerts.** Every minute (configurable), for 1 to 10 repositories, the bot keeps one embed per day (in `TZ`) up to date in a dedicated **private** channel, newest first, 5 alerts per page with owner-only buttons: each failed run on `main` ("🔴 CI en échec"), each pull-request head whose CI is green with no change requested on GitHub ("🟢 CI verte"), and `main` back to green ("✅ CI rétablie"). Only a workflow of `main` going from green to red posts a separate message, which names it, so only that notifies. Workflows of one repository that go red in the same pass share one message (three names, then "+ N"); if Discord refuses it, the next pass retries it together with any workflow that went red in the meantime. Each workflow has its own state, so one that stays red hides no other; `main` is back to green once none is red. The next day, the old embed keeps its content and loses its buttons. The first pass only takes a baseline, without alerts.
- **`/pr`.** A slash command, reserved to the owner, that lists the open pull requests of the owner's repositories with their CI, reviews and age. The reply is ephemeral: only the owner sees it.
- **Agents' weekly pull requests.** Every Monday at 09:00 (configurable), one DM about the previous week's pull requests signed by a coding agent (recognized by a text in their description, `AGENT_PR_MARKER`): merged, closed, fixed after opening, median time to merge, per repository.
- **Bot health.** At startup, one DM listing the features that are turned off because of incomplete or invalid settings, or because they failed to start. With the GitHub features, a daily check of the token's expiry date: a DM 7 days before, the day before, once it has expired, and once if GitHub rejects the token (401).
- **Daily briefing and `/today`.** At 09:00 in `TZ`, the owner gets a DM with open PR and draft counts, successful site checks vs total checks since midnight, contacts received since midnight and today's ongoing and upcoming events. Only configured sources appear. At least one is required. Long agendas are shortened and failed sections are marked unavailable. The separate morning agenda stays enabled. Use `/today` for a fresh, ephemeral briefing without another DM.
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
        B3[registers slash commands on DISCORD_GUILD_ID · owner only]
    end
    Bot --> CN[ContactNotifier]
    Bot --> GR[GitHubRecap]
    Bot --> CR[CalendarRecap]
    Bot --> DA[DependabotAlerts]
    Bot --> SM[SiteMonitor]
    Bot --> SI[ServiceIncidents]
    Bot --> CI[CiPrAlerts]
    Bot --> DB["DailyBriefing (/today)"]
    Bot --> PP["PendingPrs (/pr)"]
    Bot --> AW[AgentsWeeklyReport]
    Bot --> WR[WeeklyReport]
    Bot --> BH[BotHealth]
    CN & GR & SM -. DailyCounters .-> WR
    CN & DA & SM & SI & CI & BH -. StateStore .-> ST[STATE_DIR/state.json]
    WR -. DailyCounters .-> ST
    GR & DA & CI & PP & AW & BH -. GitHub clients .-> GH[GitHub API, read-only]
    CR -. CalendarClient .-> GC[Google Calendar, read-only]
    SM -. StatusClient .-> WEB[your websites' status route]
    SI -. StatusPageClient .-> SP[GitHub, Discord, Vercel status pages]
    CN & GR & CR & DA & SM & SI & AW & WR & BH -. OwnerMessenger .-> DM[DM to the owner]
    CI -. ChannelMessenger .-> CH[private alerts channel]
    PP -. ephemeral reply .-> OW[the owner only]
```

- `src/core/Bot.ts` owns the discord.js client. It starts each module, schedules its tasks and dispatches Discord events to it. A module whose `start()` fails is disabled; the others keep running. It registers the modules' slash commands on the `DISCORD_GUILD_ID` server and only runs them for `OWNER_USER_ID`.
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
| `OWNER_USER_ID` | always | | Your Discord user id (17 to 20 digits): the DM recipient, and the only user allowed to run slash commands. |
| `DISCORD_GUILD_ID` | `/pr`, `/today` | | Id (17 to 20 digits) of the server where slash commands are registered. Required as soon as a feature has a command: without it, only scheduled and event-driven features run. The bot must be invited with the `applications.commands` scope. |
| `TZ` | — | `Europe/Paris` | Time zone of the scheduled recaps. |
| `STATE_DIR` | — | `./state` | Folder of the bot's state file (`state.json`): the id of the last contact message handled, the Dependabot alerts and incidents already reported (as `owner/repo#number` and status-page ids), the sites' up/down state, the token-expiry reminders already sent, the CI runs and pull-request heads already alerted, the workflows red on `main` (ids, 50 per repository at most, and the workflow's name until its notification is sent), the current day's CI and PR alerts (repository, run or pull-request number, title, workflow, short SHA; 200 at most, erased when the day changes), and the daily counters of the weekly report (numbers, repository names and site ids, kept 14 days). Each module uses its own key prefix. Never any message content. If the folder is not writable, the state is kept in memory until the bot stops, and the startup health DM says so. |
| `CONTACT_CHANNEL_ID` | contact relay | | Id of the channel the contact form posts to. |
| `CONTACT_WEBHOOK_ID` | contact relay | | Id of the contact form's webhook: only its messages are forwarded. It is the number after `/webhooks/` in the webhook URL; never copy what follows (the webhook token, a secret). |
| `GITHUB_USERNAME` | GitHub features | | Account whose activity is summarized. |
| `GITHUB_TOKEN` | GitHub features | | Fine-grained, read-only token (see [Security](#security)). **Secret.** |
| `GITHUB_RECAP_CRON` | — | `0 21 * * *` | When the GitHub recap is sent (cron, in `TZ`). Keep one recap a day: with two, the day's commits and stars count twice in the weekly report. |
| `DEPENDABOT_CRON` | — | `0 9 * * *` | When new Dependabot alerts are sent (cron, in `TZ`). |
| `HEALTH_CRON` | — | `0 9 * * *` | When the GitHub token's expiry date is checked (cron, in `TZ`). |
| `AGENTS_REPORT_CRON` | — | `0 9 * * 1` | When the agents' weekly pull-request report is sent (cron, in `TZ`). |
| `AGENT_PR_MARKER` | — | `Generated with [Claude Code]` | Text that marks an agent's pull request in its description. Empty means the default, like any other variable. A value set to fewer than 8 characters stops the bot at startup, since it would match almost every pull request. Anyone can copy it into a public pull request, which only skews the report. |
| `ALERTS_CHANNEL_ID` | CI and PR alerts | | Id of the alerts channel. It must be **private** (only you and the bot can see it). The bot needs View Channel, Send Messages and Embed Links there. |
| `ALERTS_REPOS` | CI and PR alerts | | 1 to 10 `owner/name` repositories, comma-separated (spaces, a trailing comma and duplicates, case-insensitive, are ignored). Put private repositories here only if the alerts channel is private. Also needs `GITHUB_USERNAME` and `GITHUB_TOKEN`. |
| `ALERTS_POLL_CRON` | — | `* * * * *` | How often GitHub is polled for the alerts (cron, in `TZ`). |
| `GOOGLE_CALENDAR_ID` | agenda | | Id of the calendar shared with the service account. |
| `GOOGLE_APPLICATION_CREDENTIALS` | agenda | | Path to the service account's JSON key file. **Secret.** |
| `BRIEFING_CRON` | — | `0 9 * * *` | Daily briefing schedule in `TZ`. |
| `AGENDA_CRON` | — | `30 7 * * *` | When the agenda is sent (cron, in `TZ`). |
| `STATUS_URL` | website monitoring | | Your website's status route, in https, without credentials or port. For the author's site: exactly `https://eadroma.dev/api/status`. The bot follows no redirect: with a URL that redirects (`www.` answers 307), the site list is never read and nothing is monitored (the log shows code 307). |
| `SITES_CRON` | — | `*/5 * * * *` | How often the sites are checked (cron, in `TZ`). |
| `UPSTASH_REDIS_REST_URL` | uptime history | | REST URL of an Upstash Redis database, in https, without credentials or port. With website monitoring, every check is also written there (per site and UTC day), with each finished outage, for eadroma.dev's 30-day history. Only the owner creates the database and sets these values, on the server. |
| `UPSTASH_REDIS_REST_TOKEN` | uptime history | | Upstash REST token with write access (the read-only one goes to the website, not here). **Secret.** |
| `WEEKLY_CRON` | — | `0 20 * * 0` | When the weekly report is sent (cron, in `TZ`). It covers the 7 days before the report day. The report is on when the contact relay, the GitHub features or website monitoring is configured. |
| `INCIDENTS_CRON` | — | `*/15 * * * *` | How often the GitHub, Discord and Vercel status pages are read (cron, in `TZ`). |

A feature whose variables are all empty is skipped with an info line; a partly filled one is skipped with a warning naming the missing variables. An invalid `STATUS_URL` turns website monitoring off the same way, and so do the alert variables without the GitHub ones. The health DM lists both at startup. An invalid value (a malformed id, cron expression, time zone, repository list or agent marker, for example) stops the bot at startup with a message naming the variable, never its value.

### Known limits

- **One GitHub recap a day.** The weekly report adds up what each recap recorded: a second recap on the same day counts its commits and stars twice.
- **A contact can count twice.** If writing the state file fails after a message is relayed, the message is relayed and counted again on the next restart.
- **Late messages.** A contact message caught up after a long outage counts on the day it was posted; if that week's report has already been sent, it is in no report.
- **Stars.** If the "On your repositories" section fails, that day counts 0 stars.
- **Redirecting `STATUS_URL`.** A status route that answers 307 (`www.` for example) is never read: no site is monitored and no DM is sent, only `code="307"` in the log.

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

- **Read-only everywhere.** On Discord the bot needs View Channels and Read Message History on the contact channel, and View Channel, Send Messages and Embed Links on the alerts channel only; it writes nothing else but DMs to its owner and ephemeral replies to `/pr`. It is invited with the `bot` and `applications.commands` scopes. The GitHub token is read-only and the calendar is shared read-only, with the `calendar.readonly` scope as the only one requested.
- **Private alerts channel.** CI and PR alerts quote repository names, pull-request titles and commit messages. `ALERTS_CHANNEL_ID` must be a private channel that only you and the bot can see; put private repositories in `ALERTS_REPOS` only in that case.
- **Owner-only commands and buttons.** Buttons only turn the pages of the day's alerts, for `OWNER_USER_ID` alone. Slash commands are registered on one server (`DISCORD_GUILD_ID`) and run only for `OWNER_USER_ID`; anyone else gets a short refusal. Replies are ephemeral and resolve no mention.
- **Fine-grained GitHub token.** Read-only, limited to the repositories you choose, with an expiry date: Metadata, Contents, Pull requests, Checks, Commit statuses, Actions and Dependabot alerts on repositories, plus Events on the account for private activity. No write permission at all. Never a classic token with the `repo` scope.
- **Secrets out of the repository.** Tokens and the Google key live only in environment variables, on the server in `/etc/discord-assistant/` (readable by root and the service only). `.env` is git-ignored, every value in `.env.example` and in the tests is fake, and the CI runs without any secret.
- **Upstash token.** The write token only travels in the `Authorization` header of a `POST` to the database's REST URL (https, no credentials, port or query): never in a URL or a log. Errors keep a short code only. The database holds numbers per site and day and outage start and end times, nothing else.
- **No content in logs.** Logs carry a short message and flat scalar fields (module, task, error code). The content of messages, recaps and calendar events is never logged, and errors are logged as a name and its message (never a token, request or headers).
- **Minimal intents.** `Guilds` always; `GuildMessages` and the privileged `MessageContent` only when the contact relay is configured. The INSTALL guide limits the bot's role to the contact channel.
- **Markdown escaping.** Text coming from GitHub and Google Calendar (titles, commit messages, places, branch names) is escaped before it is sent, so it cannot inject links, mentions or formatting. Mentions are disabled on every message the bot sends, and `@everyone` / `@here` in forwarded contact messages are neutralized.

## Contributing

Every pull request needs a `## Changelog` section in its description: one or two sentences in French (300 characters at most) on what changes for the owner, or « Aucun changement visible ». The CI fails without it. Pull requests opened by Dependabot are exempt.

After the merge, the `changelog-update.yml` workflow adds that text to [CHANGELOG.md](CHANGELOG.md), under « Ajouté » (`feat`), « Corrigé » (`fix`) or « Modifié » (any other title type). Never edit that file in a pull request.

## License

[MIT](LICENSE)
