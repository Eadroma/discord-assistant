import cron from 'node-cron';
import type { Logger } from './core/Logger.js';

export type Env = Readonly<Record<string, string | undefined>>;

export interface ContactConfig {
  readonly channelId: string;
  /** Id du webhook du formulaire : seuls ses messages sont transférés. */
  readonly webhookId: string;
}

export interface GitHubConfig {
  readonly username: string;
  readonly token: string;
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
  readonly timezone: string;
  readonly stateDir: string;
  readonly contact: ContactConfig | undefined;
  readonly github: GitHubConfig | undefined;
  readonly calendar: CalendarConfig | undefined;
  /** Sections incomplètes (pas les sections vides, volontairement non configurées). */
  readonly incomplete: readonly IncompleteSection[];
}

export const DEFAULTS = {
  TZ: 'Europe/Paris',
  STATE_DIR: './state',
  GITHUB_RECAP_CRON: '0 21 * * *',
  AGENDA_CRON: '30 7 * * *',
} as const;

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

  const timezone = read('TZ') ?? DEFAULTS.TZ;
  if (!isValidTimezone(timezone))
    throw new ConfigError('TZ', "TZ n'est pas un fuseau horaire IANA valide");
  const stateDir = read('STATE_DIR') ?? DEFAULTS.STATE_DIR;

  const contactVars = section('contact', ['CONTACT_CHANNEL_ID', 'CONTACT_WEBHOOK_ID']);
  const contact: ContactConfig | undefined = contactVars && {
    channelId: snowflake('CONTACT_CHANNEL_ID', contactVars.CONTACT_CHANNEL_ID),
    webhookId: snowflake('CONTACT_WEBHOOK_ID', contactVars.CONTACT_WEBHOOK_ID),
  };

  const githubVars = section('github', ['GITHUB_USERNAME', 'GITHUB_TOKEN']);
  const github: GitHubConfig | undefined = githubVars && {
    username: githubVars.GITHUB_USERNAME,
    token: githubVars.GITHUB_TOKEN,
    cron: cronExpression('GITHUB_RECAP_CRON'),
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

  return {
    discordToken,
    ownerUserId,
    timezone,
    stateDir,
    contact,
    github,
    calendar,
    incomplete,
  };
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
