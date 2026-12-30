/** Valeur autorisée dans un contexte de log : jamais d'objet (message Discord, erreur, etc.). */
export type LogValue = string | number | boolean | null | undefined;

/** Contexte plat : des paires clé → valeur scalaire, rien d'imbriqué. */
export type LogContext = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  /** Logger du même type, préfixé par `scope` (nom du module ou du service). */
  child(scope: string): Logger;
}

export type LogLevel = 'info' | 'warn' | 'error';

export interface ConsoleLoggerDeps {
  readonly scope?: string;
  readonly write?: (level: LogLevel, line: string) => void;
  readonly now?: () => Date;
}

const writeToStdio = (level: LogLevel, line: string): void => {
  // info → stdout, warn/error → stderr : journald les distingue.
  (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
};

/** Logger vers stdout/stderr (journald sous systemd) : `<heure ISO> <NIVEAU> [scope] message clé="valeur"`. */
export class ConsoleLogger implements Logger {
  private readonly scope: string | undefined;
  private readonly write: (level: LogLevel, line: string) => void;
  private readonly now: () => Date;

  public constructor(deps: ConsoleLoggerDeps = {}) {
    this.scope = deps.scope;
    this.write = deps.write ?? writeToStdio;
    this.now = deps.now ?? (() => new Date());
  }

  public info(message: string, context?: LogContext): void {
    this.log('info', message, context);
  }

  public warn(message: string, context?: LogContext): void {
    this.log('warn', message, context);
  }

  public error(message: string, context?: LogContext): void {
    this.log('error', message, context);
  }

  public child(scope: string): Logger {
    return new ConsoleLogger({
      scope: this.scope === undefined ? scope : `${this.scope}:${scope}`,
      write: this.write,
      now: this.now,
    });
  }

  private log(level: LogLevel, message: string, context?: LogContext): void {
    const parts = [this.now().toISOString(), level.toUpperCase()];
    if (this.scope !== undefined) parts.push(`[${this.scope}]`);
    // JSON.stringify échappe les retours à la ligne : une entrée = une ligne.
    parts.push(JSON.stringify(message).slice(1, -1));
    for (const [key, value] of Object.entries(context ?? {})) {
      if (value !== undefined) parts.push(`${key}=${JSON.stringify(value)}`);
    }
    this.write(level, parts.join(' '));
  }
}

/** Code numérique que discord.js ajoute au nom de ses erreurs d'API. */
const CODE_SUFFIX = /\[\d{1,6}\]$/;

/**
 * Décrit une erreur inconnue en une chaîne courte : son nom, suivi de son code s'il existe
 * (`TypeError`, `Error [ECONNRESET]`). Jamais le message ni l'objet : le message d'une erreur
 * réseau ou d'API peut citer la requête, ses en-têtes ou un jeton. Une valeur qui n'est pas une
 * `Error` (chaîne comprise) donne `erreur non standard`, avec son code s'il existe. Le nom et le
 * code passent le même contrôle (voir `isSafeCode`) : un nom refusé devient `Error`, un code
 * refusé est omis. Le suffixe `[n]` du nom est retiré (`DiscordAPIError[50007]`) : le code le dit déjà.
 */
export function describeError(error: unknown): string {
  let name = 'erreur non standard';
  if (error instanceof Error) {
    const bare = error.name.replace(CODE_SUFFIX, '');
    name = isSafeCode(bare) ? bare : 'Error';
  }
  const code = errorCode(error);
  return code === undefined ? name : `${name} [${code}]`;
}

/**
 * Liste blanche des formes journalisables : un nombre de 1 à 6 chiffres (codes de l'API Discord),
 * ou un identifiant de 1 à 32 caractères `[A-Za-z0-9_.-]` qui commence par une lettre
 * (`ECONNRESET`, `GITHUB_TOKEN`, `invalid-response`).
 */
const SAFE_CODE = /^(?:\d{1,6}|[A-Za-z][A-Za-z0-9_.-]{0,31})$/;

/**
 * Préfixes de jetons connus (GitHub, clé d'API Google, Slack, clés `sk-`), refusés même s'ils ont
 * la forme de {@link SAFE_CODE}. Comparés sans tenir compte de la casse.
 */
const TOKEN_PREFIXES = [
  'ghp_',
  'gho_',
  'ghs_',
  'ghu_',
  'ghr_',
  'github_pat_',
  'aiza',
  'xox',
  'sk-',
];

/** Vrai si `text` a une forme de {@link SAFE_CODE} et ne commence par aucun préfixe de jeton. */
function isSafeCode(text: string): boolean {
  if (!SAFE_CODE.test(text)) return false;
  const lower = text.toLowerCase();
  return !TOKEN_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Code d'une erreur (`DiscordAPIError.code`, `errno` Node, nom de variable d'une `ConfigError`…),
 * s'il est un nombre ou une chaîne qui passe {@link isSafeCode}. Sinon `undefined`.
 * Seul chemin par lequel un code d'erreur entre dans un journal ou un DM.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error;
  if (typeof code !== 'number' && typeof code !== 'string') return undefined;
  const text = String(code);
  return isSafeCode(text) ? text : undefined;
}
