import { Client, GatewayIntentBits } from 'discord.js';
import { loadConfig, type Config, type Env } from './config.js';
import { Bot, type BotDeps, type DisabledModule } from './core/Bot.js';
import { ConsoleLogger, describeError, type Logger } from './core/Logger.js';
import type { Module } from './core/Module.js';
import { AgentsWeeklyReport } from './modules/AgentsWeeklyReport.js';
import { BotHealth } from './modules/BotHealth.js';
import { CalendarRecap } from './modules/CalendarRecap.js';
import { CiPrAlerts } from './modules/CiPrAlerts.js';
import { ContactNotifier, type ContactHistory } from './modules/ContactNotifier.js';
import { DependabotAlerts } from './modules/DependabotAlerts.js';
import { GitHubRecap, type GitHubRecapDeps } from './modules/GitHubRecap.js';
import { PendingPrs } from './modules/PendingPrs.js';
import { ServiceIncidents } from './modules/ServiceIncidents.js';
import { SiteMonitor } from './modules/SiteMonitor.js';
import { WeeklyReport } from './modules/WeeklyReport.js';
import { DailyBriefing } from './modules/DailyBriefing.js';
import { GoogleCalendarClient } from './services/CalendarClient.js';
import { DiscordChannelMessenger } from './services/ChannelMessenger.js';
import { DailyAlerts } from './services/DailyAlerts.js';
import { DailyCounters } from './services/DailyCounters.js';
import { DependabotRestClient } from './services/DependabotClient.js';
import { GitHubRestClient } from './services/GitHubClient.js';
import { GitHubHttp } from './services/GitHubHttp.js';
import { GitHubTokenClient } from './services/GitHubTokenClient.js';
import {
  DiscordOwnerMessenger,
  type EmbedMessenger,
  type OwnerMessenger,
} from './services/OwnerMessenger.js';
import { GitHubPullRequestClient, type PullRequestClient } from './services/PullRequestClient.js';
import { RepoActivityRestClient } from './services/RepoActivityClient.js';
import { CronScheduler } from './services/Scheduler.js';
import { JsonFileStateStore, type StateStore } from './services/StateStore.js';
import { HttpSiteProber, HttpStatusClient } from './services/StatusClient.js';
import { UpstashUptimeStore } from './services/UptimeStore.js';
import { HttpStatusPageClient } from './services/StatusPageClient.js';

/**
 * Intents Discord du client : le strict nécessaire pour les modules actifs. Guilds toujours (cache
 * des salons, utilisé par ChannelMessenger et le salon de contact) ; GuildMessages et
 * MessageContent (privilégié, donne le texte de tous les salons visibles) seulement si le module
 * contact est configuré.
 */
export function intentsFor(config: Pick<Config, 'contact'>): GatewayIntentBits[] {
  const intents = [GatewayIntentBits.Guilds];
  if (config.contact) {
    intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  }
  return intents;
}

/**
 * Ce que l'historique du salon de contact et le ChannelMessenger des alertes utilisent du client
 * discord.js (que `Client` satisfait).
 */
export type ChannelsClient = Pick<Client, 'channels' | 'user'>;

/** Module contact si sa section de config existe, sinon `undefined` (module non enregistré). */
export function contactModule(
  config: Pick<Config, 'contact' | 'timezone'>,
  messenger: OwnerMessenger,
  logger: Logger,
  client: ChannelsClient,
  state: StateStore,
  counters?: DailyCounters,
): ContactNotifier | undefined {
  if (!config.contact) return undefined;
  return new ContactNotifier({
    messenger,
    config: config.contact,
    timezone: config.timezone,
    logger: logger.child('contact'),
    state,
    history: channelHistory(client, config.contact.channelId),
    counters,
  });
}

/** Module récap GitHub si sa section de config existe, sinon `undefined` (module non enregistré). */
export function githubModule(
  config: Pick<Config, 'github' | 'timezone'>,
  messenger: OwnerMessenger & EmbedMessenger,
  logger: Logger,
  counters?: DailyCounters,
  changelog?: GitHubRecapDeps['changelog'],
): GitHubRecap | undefined {
  if (!config.github) return undefined;
  return new GitHubRecap({
    github: new GitHubRestClient({
      username: config.github.username,
      token: config.github.token,
      logger: logger.child('github'),
    }),
    // Section « Sur tes dépôts » (#29) : activité des autres sur les dépôts publics.
    activity: new RepoActivityRestClient({
      username: config.github.username,
      token: config.github.token,
      logger: logger.child('repo-activity'),
    }),
    messenger,
    config: config.github,
    logger: logger.child('github-recap'),
    weekly: counters && { counters, timezone: config.timezone },
    changelog,
  });
}

/** Module agenda si sa section de config existe. Ne lit pas la clé : elle est lue à chaque récap. */
export function calendarModule(
  config: Pick<Config, 'calendar' | 'timezone'>,
  messenger: OwnerMessenger,
  logger: Logger,
  calendar = config.calendar && GoogleCalendarClient.fromServiceAccount(config.calendar),
): CalendarRecap | undefined {
  if (!config.calendar || !calendar) return undefined;
  return new CalendarRecap({
    calendar,
    messenger,
    config: { cron: config.calendar.cron, timezone: config.timezone },
    logger: logger.child('calendar'),
  });
}

/**
 * Surveillance des sites si `STATUS_URL` est valide, sinon `undefined` (module non enregistré).
 * Avec la section uptime, chaque passage écrit aussi l'historique Upstash lu par eadroma-dev.
 */
export function sitesModule(
  config: Pick<Config, 'sites' | 'uptime' | 'timezone'>,
  messenger: OwnerMessenger,
  logger: Logger,
  state: StateStore,
  counters?: DailyCounters,
): SiteMonitor | undefined {
  if (!config.sites) return undefined;
  return new SiteMonitor({
    counters,
    uptime: config.uptime && new UpstashUptimeStore(config.uptime),
    status: new HttpStatusClient({ url: config.sites.url }),
    prober: new HttpSiteProber(),
    messenger,
    state,
    config: { cron: config.sites.cron, timezone: config.timezone },
    logger: logger.child('sites'),
  });
}

/** Alertes Dependabot si la section github existe (même jeton, en lecture seule). */
export function dependabotModule(
  config: Pick<Config, 'github'>,
  messenger: OwnerMessenger,
  logger: Logger,
  state: StateStore,
): DependabotAlerts | undefined {
  if (!config.github) return undefined;
  return new DependabotAlerts({
    dependabot: new DependabotRestClient({ token: config.github.token }),
    messenger,
    state,
    config: { cron: config.github.dependabotCron },
    logger: logger.child('dependabot'),
  });
}

/** Client des PR (lecture seule), partagé par le récap, le briefing, `/pr`, les alertes et le bilan des agents. */
export function pullRequestClient(
  config: Pick<Config, 'github'>,
  logger: Logger,
): PullRequestClient | undefined {
  if (!config.github) return undefined;
  return new GitHubPullRequestClient({
    username: config.github.username,
    token: config.github.token,
    logger: logger.child('pull-requests'),
  });
}

/**
 * `/pr` (PR ouvertes) si github est configuré et `DISCORD_GUILD_ID` posé : la commande est
 * enregistrée sur ce serveur et réservée à `OWNER_USER_ID` (contrôlé par le Bot).
 */
export function pendingPrsModule(
  config: Pick<Config, 'guildId'>,
  pullRequests: PullRequestClient | undefined,
  logger: Logger,
): PendingPrs | undefined {
  if (pullRequests === undefined) return undefined;
  if (config.guildId === undefined) {
    logger.info('module désactivé (non configuré)', {
      module: 'pending-prs',
      missing: 'DISCORD_GUILD_ID',
    });
    return undefined;
  }
  return new PendingPrs({ github: pullRequests, logger: logger.child('pending-prs') });
}

/** Alertes CI et PR dans le salon `ALERTS_CHANNEL_ID`, si la section alerts existe (avec github). */
export function alertsModule(
  config: Pick<Config, 'alerts' | 'github' | 'timezone'>,
  pullRequests: PullRequestClient | undefined,
  client: ChannelsClient,
  logger: Logger,
  state: StateStore,
): CiPrAlerts | undefined {
  if (!config.alerts || !config.github || pullRequests === undefined) return undefined;
  const channel = new DiscordChannelMessenger({ client });
  const alertsLogger = logger.child('ci-pr-alerts');
  return new CiPrAlerts({
    pullRequests,
    github: new GitHubHttp({ token: config.github.token }),
    channel,
    daily: new DailyAlerts({
      channel,
      channelId: config.alerts.channelId,
      state,
      timezone: config.timezone,
      logger: alertsLogger,
    }),
    state,
    config: config.alerts,
    logger: alertsLogger,
  });
}

/** Bilan hebdomadaire des PR des agents si github est configuré. */
export function agentsModule(
  config: Pick<Config, 'github' | 'timezone'>,
  pullRequests: PullRequestClient | undefined,
  messenger: OwnerMessenger,
  logger: Logger,
): AgentsWeeklyReport | undefined {
  if (!config.github || pullRequests === undefined) return undefined;
  return new AgentsWeeklyReport({
    pullRequests,
    messenger,
    config: {
      cron: config.github.agentsCron,
      marker: config.github.agentMarker,
      timezone: config.timezone,
    },
    logger: logger.child('agents-report'),
  });
}

/**
 * Bilan de la semaine si github, contact ou sites est configuré (sinon rien à compter). Reçoit la même
 * instance de `DailyCounters` que les modules qui comptent.
 */
export function weeklyModule(
  config: Pick<Config, 'github' | 'contact' | 'sites' | 'weekly' | 'timezone'>,
  messenger: OwnerMessenger,
  logger: Logger,
  counters: DailyCounters,
): WeeklyReport | undefined {
  if (!config.github && !config.contact && !config.sites) return undefined;
  return new WeeklyReport({
    counters,
    messenger,
    config: { cron: config.weekly.cron, timezone: config.timezone },
    logger: logger.child('weekly'),
  });
}

/** Incidents GitHub, Discord et Vercel : toujours actif (pages publiques, sans jeton). */
export function incidentsModule(
  config: Pick<Config, 'incidents'>,
  messenger: OwnerMessenger,
  logger: Logger,
  state: StateStore,
): ServiceIncidents {
  return new ServiceIncidents({
    statusPages: new HttpStatusPageClient(),
    messenger,
    state,
    config: config.incidents,
    logger: logger.child('incidents'),
  });
}

/**
 * Santé du bot : DM des modules désactivés (dont les alertes si leur salon n'est pas privé) et de
 * l'état gardé en mémoire (`stateIssue`), et
 * contrôle du jeton GitHub (expiration, 401) seulement si la section github existe. À enregistrer en dernier.
 */
export function healthModule(
  config: Pick<Config, 'github' | 'incomplete' | 'timezone'>,
  messenger: OwnerMessenger,
  logger: Logger,
  state: StateStore,
  disabledModules: () => readonly DisabledModule[],
  alerts?: Pick<CiPrAlerts, 'channelIssue'>,
  stateIssue?: () => string | undefined,
): BotHealth {
  const github = config.github;
  return new BotHealth({
    messenger,
    disabledModules,
    incomplete: config.incomplete,
    stateIssue,
    alertsChannel: alerts && (() => alerts.channelIssue()),
    logger: logger.child('health'),
    token: github && {
      source: new GitHubTokenClient(new GitHubHttp({ token: github.token })),
      state,
      cron: github.healthCron,
      timezone: config.timezone,
    },
  });
}

/**
 * Tout ce que reçoit le `Bot` : client, planificateur, journal, jeton, et qui peut lancer les
 * commandes slash (`OWNER_USER_ID`) sur quel serveur (`DISCORD_GUILD_ID`). Sans `guildId`, le Bot
 * refuserait de démarrer un module à commande : `main.ts` n'en enregistre donc aucun.
 */
export function buildBotDeps(
  config: Pick<Config, 'discordToken' | 'ownerUserId' | 'guildId'>,
  runtime: Pick<BotDeps, 'client' | 'scheduler' | 'logger'>,
): BotDeps {
  const deps: BotDeps = {
    ...runtime,
    token: config.discordToken,
    ownerUserId: config.ownerUserId,
  };
  return config.guildId === undefined ? deps : { ...deps, guildId: config.guildId };
}

export interface ModuleDeps {
  /** Le récap GitHub envoie un embed ; les autres modules, du texte. */
  readonly messenger: OwnerMessenger & EmbedMessenger;
  readonly logger: Logger;
  readonly client: ChannelsClient;
  /** `issue()` : code de l'erreur si l'état n'est gardé qu'en mémoire ; absent = jamais signalé. */
  readonly state: StateStore & { issue?(): string | undefined };
  readonly disabledModules: () => readonly DisabledModule[];
}

/**
 * Modules actifs selon la config, dans l'ordre d'enregistrement : chaque module configuré, puis
 * `ServiceIncidents` (toujours), puis `BotHealth` en dernier (tous les `start()` sont passés).
 * Construire les modules ne fait aucun appel réseau.
 */
export function buildModules(config: Config, deps: ModuleDeps): Module[] {
  const { messenger, logger, client, state, disabledModules } = deps;
  // Une seule instance, sur le StateStore partagé : ses increment passent l'un après l'autre.
  const counters = new DailyCounters(state);
  const pullRequests = pullRequestClient(config, logger);
  const alerts = alertsModule(config, pullRequests, client, logger, state);
  const calendar = config.calendar && GoogleCalendarClient.fromServiceAccount(config.calendar);
  const optional: (Module | undefined)[] = [
    contactModule(config, messenger, logger, client, state, counters),
    githubModule(config, messenger, logger, counters, pullRequests && { pullRequests, state }),
    calendarModule(config, messenger, logger, calendar),
    sitesModule(config, messenger, logger, state, counters),
    dependabotModule(config, messenger, logger, state),
    alerts,
    pendingPrsModule(config, pullRequests, logger),
    agentsModule(config, pullRequests, messenger, logger),
    weeklyModule(config, messenger, logger, counters),
    calendar || pullRequests || config.contact || config.sites
      ? new DailyBriefing({
          calendar,
          github: pullRequests,
          messenger,
          counters,
          sites: Boolean(config.sites),
          contacts: Boolean(config.contact),
          commandsEnabled: Boolean(config.guildId),
          timezone: config.timezone,
          cron: config.briefingCron,
          logger: logger.child('daily-briefing'),
        })
      : undefined,
  ];
  return [
    ...optional.filter((module): module is Module => module !== undefined),
    incidentsModule(config, messenger, logger, state),
    healthModule(config, messenger, logger, state, disabledModules, alerts, () => state.issue?.()),
  ];
}

/** Historique du seul salon `channelId` : aucun autre salon n'est relu. */
export function channelHistory(client: ChannelsClient, channelId: string): ContactHistory {
  return {
    fetch: async ({ after, limit }) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased()) {
        throw Object.assign(new Error('salon de contact introuvable ou non textuel'), {
          code: 'salon-invalide',
        });
      }
      const messages = await channel.messages.fetch(
        after === undefined ? { limit } : { after, limit },
      );
      return [...messages.values()];
    },
  };
}

/**
 * Racine de composition : config → services → Bot → modules → start().
 * Seul fichier qui instancie des implémentations concrètes de services.
 */
export async function main(env: Env, logger: Logger = new ConsoleLogger()): Promise<Bot> {
  const config = loadConfig(env, logger.child('config'));

  const client = new Client({
    intents: intentsFor(config),
    allowedMentions: { parse: [] },
  });
  const scheduler = new CronScheduler({
    timezone: config.timezone,
    logger: logger.child('scheduler'),
  });
  const bot = new Bot(buildBotDeps(config, { client, scheduler, logger: logger.child('bot') }));

  // Un seul StateStore : ses écritures passent l'une après l'autre, quel que soit le module.
  const state = new JsonFileStateStore({ dir: config.stateDir, logger: logger.child('state') });
  // Avant les modules : si STATE_DIR n'est pas inscriptible, l'état reste en mémoire et BotHealth le dit.
  await state.checkWritable();
  const messenger = new DiscordOwnerMessenger({ client, ownerUserId: config.ownerUserId });
  for (const module of buildModules(config, {
    messenger,
    logger,
    client,
    state,
    disabledModules: () => bot.disabledModules(),
  })) {
    bot.register(module);
  }

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    logger.info('arrêt demandé', { signal });
    bot.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error("échec de l'arrêt", { error: describeError(error) });
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  try {
    await bot.start();
  } catch (error) {
    await bot.stop();
    throw error;
  }
  return bot;
}
