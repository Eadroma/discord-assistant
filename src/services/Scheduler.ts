import cron from 'node-cron';
import { describeError, type Logger } from '../core/Logger.js';

export interface ScheduledJob {
  stop(): Promise<void>;
}

export interface Scheduler {
  /** Planifie `run` selon l'expression `cronExpression`. `run` ne doit pas rejeter : le Bot l'enveloppe. */
  schedule(name: string, cronExpression: string, run: () => Promise<void>): ScheduledJob;
}

export interface CronSchedulerDeps {
  readonly timezone: string;
  readonly logger: Logger;
}

/** Scheduler node-cron, dans le fuseau de la config (`TZ`). */
export class CronScheduler implements Scheduler {
  private readonly timezone: string;
  private readonly logger: Logger;

  public constructor(deps: CronSchedulerDeps) {
    this.timezone = deps.timezone;
    this.logger = deps.logger;
  }

  public schedule(name: string, cronExpression: string, run: () => Promise<void>): ScheduledJob {
    const task = cron.schedule(
      cronExpression,
      async () => {
        try {
          await run();
        } catch (error) {
          this.logger.error('échec de la tâche', { task: name, error: describeError(error) });
        }
      },
      { name, timezone: this.timezone, noOverlap: true },
    );
    return {
      stop: async () => {
        await task.destroy();
      },
    };
  }
}
