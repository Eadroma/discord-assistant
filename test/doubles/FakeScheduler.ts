import type { ScheduledJob, Scheduler } from '../../src/services/Scheduler.js';

export interface FakeJob {
  readonly name: string;
  readonly cron: string;
  readonly run: () => Promise<void>;
  stopped: boolean;
}

/** Ne planifie rien : les tâches se déclenchent à la main avec `trigger(name)`. */
export class FakeScheduler implements Scheduler {
  public readonly jobs: FakeJob[] = [];

  public schedule(name: string, cron: string, run: () => Promise<void>): ScheduledJob {
    const job: FakeJob = { name, cron, run, stopped: false };
    this.jobs.push(job);
    return {
      stop: () => {
        job.stopped = true;
        return Promise.resolve();
      },
    };
  }

  public async trigger(name: string): Promise<void> {
    const job = this.jobs.find((j) => j.name === name);
    if (job === undefined) throw new Error(`Aucune tâche planifiée : ${name}`);
    if (job.stopped) throw new Error(`Tâche arrêtée : ${name}`);
    await job.run();
  }
}
