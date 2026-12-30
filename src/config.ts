import cron from 'node-cron';
import type { Logger } from './core/Logger.js';
import { REPO } from './services/githubPatterns.js';
import { isSafeStatusUrl } from './services/StatusClient.js';
import { isSafeUpstashUrl } from './services/UptimeStore.js';

export type Env = Readonly<Record<string, string | undefined>>;

export interface ContactConfig {
  readonly channelId: string;
  /** Id du webhook du formulaire : seuls ses messages sont transférés. */
  readonly webhookId: string;
}

export interface GitHubConfig {
  readonly username: string;
  readonly token: string;
  /** Récap du soir (`GITHUB_RECAP_CRON`). */
  readonly cron: string;
  /** Alertes Dependabot (`DEPENDABOT_CRON`). */
  readonly dependabotCron: string;
  /** Contrôle de l'expiration du jeton par BotHealth (`HEALTH_CRON`). */
  readonly healthCron: string;
  /** Bilan hebdomadaire des PR des agents (`AGENTS_REPORT_CRON`). */
  readonly agentsCron: string;
  /** Texte qui signe une PR d'agent dans sa description (`AGENT_PR_MARKER`). */
  readonly agentMarker: string;
}

export interface AlertsConfig {
  /** Salon des alertes CI et PR (`ALERTS_CHANNEL_ID`) : doit être privé. */
  readonly channelId: string;
  /** Dépôts surveillés, `propriétaire/nom` (`ALERTS_REPOS`), 1 à {@link MAX_ALERT_REPOS}. */
  readonly repos: readonly string[];
  /** Fréquence d'interrogation (`ALERTS_POLL_CRON`). */
  readonly cron: string;
}

export interface SitesConfig {
  /** Route de statut du portfolio (`STATUS_URL`), en https. */
  readonly url: string;
  readonly cron: string;
}

/** Historique de disponibilité dans Upstash Redis, lu par eadroma-dev. */
export interface UptimeConfig {
  /** `UPSTASH_REDIS_REST_URL`, en https, sans identifiants, port, requête ni fragment. */
  readonly url: string;
  /** `UPSTASH_REDIS_REST_TOKEN`, jeton d'écriture. Secret. */
  readonly token: string;
}

export interface IncidentsConfig {
  readonly cron: string;
}

export interface WeeklyConfig {
  readonly cron: string;
}

export interface CalendarConfig {
  readonly calendarId: string;
  readonly credentialsPath: string;
  readonly cron: string;
}

/**
 * Section commencée mais incomplète : son module est désactivé. `missing` ne contient que des noms
 * de variables, jamais de valeur.
 */
export interface IncompleteSection {
  readonly module: string;
  readonly missing: readonly string[];
}

/** Configuration typée. Une section `undefined` = module désactivé. */
export interface Config {
  readonly discordToken: string;
  readonly ownerUserId: string;
  /** Serveur des commandes slash (`DISCORD_GUILD_ID`) ; absent = aucune commande (pas de `/pr`). */
  readonly guildId: string | undefined;
  readonly timezone: string;
  readonly stateDir: string;
  readonly contact: ContactConfig | undefined;
  readonly github: GitHubConfig | undefined;
  readonly calendar: CalendarConfig | undefined;
  readonly sites: SitesConfig | undefined;
  /** Historique Upstash : utilisé seulement si la section sites est active. */
  readonly uptime: UptimeConfig | undefined;
  /** Alertes CI et PR dans un salon : il faut aussi la section github (même jeton). */
  readonly alerts: AlertsConfig | undefined;
  /** Incidents GitHub, Discord et Vercel : toujours actif (pages de statut publiques). */
  readonly incidents: IncidentsConfig;
  /** Briefing du matin (`BRIEFING_CRON`) : enregistré si calendar, github, contact ou sites est configuré. */
  readonly briefingCron: string;
  /** Bilan de la semaine (`WEEKLY_CRON`) : enregistré si github, contact ou sites est configuré. */
  readonly weekly: WeeklyConfig;
  /** Sections incomplètes (pas les sections vides, volontairement non configurées). */
  readonly incomplete: readonly IncompleteSection[];
}

export const DEFAULTS = {
  TZ: 'Europe/Paris',
  STATE_DIR: './state',
  GITHUB_RECAP_CRON: '0 21 * * *',
  AGENDA_CRON: '30 7 * * *',
  SITES_CRON: '*/5 * * * *',
  HEALTH_CRON: '0 9 * * *',
  DEPENDABOT_CRON: '0 9 * * *',
  INCIDENTS_CRON: '*/15 * * * *',
  BRIEFING_CRON: '0 9 * * *',
  WEEKLY_CRON: '0 20 * * 0',
  ALERTS_POLL_CRON: '* * * * *',
  AGENTS_REPORT_CRON: '0 9 * * 1',
} as const;

/** Marqueur par défaut d'une PR d'agent : la ligne d'attribution de Claude Code. */
export const DEFAULT_AGENT_PR_MARKER = 'Generated with [Claude Code]';
/**
 * Longueur minimale de `AGENT_PR_MARKER` : un marqueur vide ou trop court ferait compter presque
 * toutes les PR fermées (`body.includes('')` vaut toujours vrai).
 */
export const MIN_AGENT_MARKER_LENGTH = 8;
/** Dépôts au plus dans `ALERTS_REPOS` (même plafond que CiPrAlerts, qui le revérifie). */
export const MAX_ALERT_REPOS = 10;

/**
 * Erreur de configuration : le message nomme la variable, jamais sa valeur. `code` est le nom de
 * la variable : c'est lui que `describeError` journalise (« ConfigError [OWNER_USER_ID] »).
 */
export class ConfigError extends Error {
  public override readonly name = 'ConfigError';
  public readonly code: string;

  public constructor(variable: string, message: string) {
    super(message);
    this.code = variable;
  }
}

const SNOWFLAKE = /^\d{17,20}$/;

/**
 * Lit et valide la configuration depuis `env` (en pratique `process.env`).
 * Lève `ConfigError` si une variable obligatoire manque ou si une valeur est invalide.
 * Une section facultative incomplète désactive son module avec un avertissement.
 */
export function loadConfig(env: Env, logger: Logger): Config {
  const read = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const required = (name: string): string => {
    const value = read(name);
    if (value === undefined)
      throw new ConfigError(name, `Variable d'environnement manquante : ${name}`);
    return value;
  };
  const snowflake = (name: string, value: string): string => {
    if (!SNOWFLAKE.test(value)) {
      throw new ConfigError(name, `${name} doit être un id Discord (17 à 20 chiffres)`);
    }
    return value;
  };
  const cronExpression = (name: keyof typeof DEFAULTS): string => {
    const value = read(name) ?? DEFAULTS[name];
    if (!cron.validate(value))
      throw new ConfigError(name, `${name} n'est pas une expression cron valide`);
    return value;
  };
  /**
   * Valeurs d'une section, ou `undefined` si elle est vide (journalisé en info : module non configuré)
   * ou incomplète (avertissement avec les variables manquantes, ajoutée à `incomplete`).
   */
  const incomplete: IncompleteSection[] = [];
  const section = <K extends string>(
    module: string,
    names: readonly K[],
  ): Record<K, string> | undefined => {
    const values = names.map((name) => [name, read(name)] as const);
    const missing = values.filter(([, value]) => value === undefined).map(([name]) => name);
    if (missing.length === names.length) {
      logger.info('module désactivé (non configuré)', { module });
      return undefined;
    }
    if (missing.length > 0) {
      logger.warn('module désactivé : configuration incomplète', {
        module,
        missing: missing.join(','),
      });
      incomplete.push({ module, missing });
      return undefined;
    }
    return Object.fromEntries(values) as Record<K, string>;
  };

  const discordToken = required('DISCORD_TOKEN');
  const ownerUserId = snowflake('OWNER_USER_ID', required('OWNER_USER_ID'));
  const guildValue = read('DISCORD_GUILD_ID');
  const guildId = guildValue === undefined ? undefined : snowflake('DISCORD_GUILD_ID', guildValue);

  const timezone = read('TZ') ?? DEFAULTS.TZ;
  if (!isValidTimezone(timezone))
    throw new ConfigError('TZ', "TZ n'est pas un fuseau horaire IANA valide");
  const stateDir = read('STATE_DIR') ?? DEFAULTS.STATE_DIR;

  const contactVars = section('contact', ['CONTACT_CHANNEL_ID', 'CONTACT_WEBHOOK_ID']);
  const contact: ContactConfig | undefined = contactVars && {
    channelId: snowflake('CONTACT_CHANNEL_ID', contactVars.CONTACT_CHANNEL_ID),
    webhookId: snowflake('CONTACT_WEBHOOK_ID', contactVars.CONTACT_WEBHOOK_ID),
  };

  // Validé même sans section github : une valeur posée mais inutilisable est une erreur.
  const marker = agentMarker(read('AGENT_PR_MARKER'));
  const githubVars = section('github', ['GITHUB_USERNAME', 'GITHUB_TOKEN']);
  const github: GitHubConfig | undefined = githubVars && {
    username: githubVars.GITHUB_USERNAME,
    token: githubVars.GITHUB_TOKEN,
    cron: cronExpression('GITHUB_RECAP_CRON'),
    dependabotCron: cronExpression('DEPENDABOT_CRON'),
    healthCron: cronExpression('HEALTH_CRON'),
    agentsCron: cronExpression('AGENTS_REPORT_CRON'),
    agentMarker: marker,
  };

  const calendarVars = section('calendar', [
    'GOOGLE_CALENDAR_ID',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ]);
  const calendar: CalendarConfig | undefined = calendarVars && {
    calendarId: calendarVars.GOOGLE_CALENDAR_ID,
    credentialsPath: calendarVars.GOOGLE_APPLICATION_CREDENTIALS,
    cron: cronExpression('AGENDA_CRON'),
  };

  // STATUS_URL invalide (pas https, identifiants ou port) : section incomplète, comme une variable
  // manquante. BotHealth la signale ; la valeur n'est jamais journalisée.
  const sitesVars = section('sites', ['STATUS_URL']);
  let sites: SitesConfig | undefined;
  if (sitesVars !== undefined) {
    if (isSafeStatusUrl(sitesVars.STATUS_URL)) {
      sites = { url: sitesVars.STATUS_URL, cron: cronExpression('SITES_CRON') };
    } else {
      logger.warn('module désactivé : configuration invalide', {
        module: 'sites',
        invalid: 'STATUS_URL',
      });
      incomplete.push({ module: 'sites', missing: ['STATUS_URL'] });
    }
  }

  // Historique Upstash : URL invalide = section incomplète, comme STATUS_URL ; ni l'URL ni le
  // jeton ne sont journalisés. Sans les deux variables, rien n'est écrit.
  const uptimeVars = section('uptime', ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']);
  let uptime: UptimeConfig | undefined;
  if (uptimeVars !== undefined) {
    if (isSafeUpstashUrl(uptimeVars.UPSTASH_REDIS_REST_URL)) {
      uptime = {
        url: uptimeVars.UPSTASH_REDIS_REST_URL,
        token: uptimeVars.UPSTASH_REDIS_REST_TOKEN,
      };
    } else {
      logger.warn('module désactivé : configuration invalide', {
        module: 'uptime',
        invalid: 'UPSTASH_REDIS_REST_URL',
      });
      incomplete.push({ module: 'uptime', missing: ['UPSTASH_REDIS_REST_URL'] });
    }
  }

  if (uptime !== undefined && sites === undefined) {
    // Rien à écrire sans surveillance des sites : pas une erreur, seulement une information.
    logger.info('historique Upstash inutilisé sans STATUS_URL', { module: 'uptime' });
  }

  // Alertes : la section a besoin du jeton GitHub. Sans section github complète, elle est
  // incomplète (variables GitHub manquantes), pas en erreur.
  const alertsVars = section('alerts', ['ALERTS_CHANNEL_ID', 'ALERTS_REPOS']);
  let alerts: AlertsConfig | undefined;
  if (alertsVars !== undefined) {
    const channelId = snowflake('ALERTS_CHANNEL_ID', alertsVars.ALERTS_CHANNEL_ID);
    const repos = alertRepos(alertsVars.ALERTS_REPOS);
    const cronValue = cronExpression('ALERTS_POLL_CRON');
    if (github === undefined) {
      const missing = ['GITHUB_USERNAME', 'GITHUB_TOKEN'].filter(
        (name) => read(name) === undefined,
      );
      logger.warn('module désactivé : configuration incomplète', {
        module: 'alerts',
        missing: missing.join(','),
      });
      incomplete.push({ module: 'alerts', missing });
    } else {
      alerts = { channelId, repos, cron: cronValue };
    }
  }

  const incidents: IncidentsConfig = { cron: cronExpression('INCIDENTS_CRON') };
  const weekly: WeeklyConfig = { cron: cronExpression('WEEKLY_CRON') };

  return {
    discordToken,
    ownerUserId,
    guildId,
    timezone,
    stateDir,
    contact,
    github,
    calendar,
    sites,
    uptime,
    alerts,
    incidents,
    briefingCron: cronExpression('BRIEFING_CRON'),
    weekly,
    incomplete,
  };
}

/**
 * `AGENT_PR_MARKER`, déjà lu par `read()` (espaces retirés) : absent, vide ou fait d'espaces =
 * {@link DEFAULT_AGENT_PR_MARKER}, comme toute autre variable. Non vide mais plus court que
 * {@link MIN_AGENT_MARKER_LENGTH} : `ConfigError`, la valeur n'est pas citée. Le marqueur effectif
 * n'est donc jamais vide.
 */
function agentMarker(marker: string | undefined): string {
  if (marker === undefined) return DEFAULT_AGENT_PR_MARKER;
  if (marker.length < MIN_AGENT_MARKER_LENGTH) {
    throw new ConfigError(
      'AGENT_PR_MARKER',
      `AGENT_PR_MARKER doit faire au moins ${String(MIN_AGENT_MARKER_LENGTH)} caractères`,
    );
  }
  return marker;
}

/**
 * `ALERTS_REPOS` : 1 à {@link MAX_ALERT_REPOS} dépôts `propriétaire/nom`, séparés par des virgules.
 * Espaces et éléments vides (virgule finale) ignorés ; un doublon est retiré, sans tenir compte de
 * la casse (GitHub ne la distingue pas), et le premier est gardé. Le plafond compte après ce tri.
 */
function alertRepos(raw: string): string[] {
  const seen = new Set<string>();
  const repos = raw
    .split(',')
    .map((repo) => repo.trim())
    .filter((repo) => {
      const key = repo.toLowerCase();
      if (repo === '' || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (repos.length === 0 || repos.length > MAX_ALERT_REPOS || !repos.every((r) => REPO.test(r))) {
    throw new ConfigError(
      'ALERTS_REPOS',
      `ALERTS_REPOS : 1 à ${String(MAX_ALERT_REPOS)} dépôts propriétaire/nom, séparés par des virgules`,
    );
  }
  return repos;
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
