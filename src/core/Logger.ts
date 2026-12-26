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

/**
 * Décrit une erreur inconnue en une chaîne courte : son nom, suivi de son code s'il existe
 * (`TypeError`, `Error [ECONNRESET]`). Jamais le message ni l'objet : le message d'une erreur
 * réseau ou d'API peut citer la requête, ses en-têtes ou un jeton. Une valeur qui n'est pas une
 * `Error` (chaîne comprise) donne `erreur non standard`, avec son code s'il existe. Un code n'est
 * gardé que s'il est court et sans espace (voir `errorCode`).
 */
export function describeError(error: unknown): string {
  const name = error instanceof Error ? error.name : 'erreur non standard';
  const code = errorCode(error);
  return code === undefined ? name : `${name} [${code}]`;
}

/** Forme d'un code journalisable : court, sans espace ni retour à la ligne. */
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * Code d'une erreur (`DiscordAPIError.code`, `errno` Node, nom de variable d'une `ConfigError`…),
 * s'il est un nombre ou une chaîne de forme {@link SAFE_CODE}. Sinon ignoré.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error;
  if (typeof code !== 'number' && typeof code !== 'string') return undefined;
  const text = String(code);
  return SAFE_CODE.test(text) ? text : undefined;
}
