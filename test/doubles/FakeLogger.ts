import type { LogContext, Logger, LogLevel } from '../../src/core/Logger.js';

export interface LogEntry {
  readonly level: LogLevel;
  readonly scope: string | undefined;
  readonly message: string;
  readonly context: LogContext | undefined;
}

/** Garde les entrées en mémoire ; les loggers enfants écrivent dans la même liste. */
export class FakeLogger implements Logger {
  public readonly entries: LogEntry[];
  private readonly scope: string | undefined;

  public constructor(scope?: string, entries: LogEntry[] = []) {
    this.scope = scope;
    this.entries = entries;
  }

  public info(message: string, context?: LogContext): void {
    this.entries.push({ level: 'info', scope: this.scope, message, context });
  }

  public warn(message: string, context?: LogContext): void {
    this.entries.push({ level: 'warn', scope: this.scope, message, context });
  }

  public error(message: string, context?: LogContext): void {
    this.entries.push({ level: 'error', scope: this.scope, message, context });
  }

  public child(scope: string): Logger {
    return new FakeLogger(
      this.scope === undefined ? scope : `${this.scope}:${scope}`,
      this.entries,
    );
  }

  public byLevel(level: LogLevel): LogEntry[] {
    return this.entries.filter((entry) => entry.level === level);
  }
}
