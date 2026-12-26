import type { Message } from 'discord.js';
import { describeError, errorCode, type Logger } from './Logger.js';
import type { Module, ModuleEventName } from './Module.js';
import type { ScheduledJob, Scheduler } from '../services/Scheduler.js';

/** Ce que le Bot utilise du client discord.js (que `Client` satisfait) : un double suffit en test. */
export interface BotClient {
  on(event: 'messageCreate', listener: (message: Message) => void): unknown;
  once(event: 'clientReady', listener: () => void): unknown;
  login(token: string): Promise<string>;
  destroy(): Promise<void>;
}

export interface BotDeps {
  readonly client: BotClient;
  readonly scheduler: Scheduler;
  readonly logger: Logger;
  readonly token: string;
}

/**
 * Module dont `start()` a échoué : son nom et le code de l'erreur (forme `SAFE_CODE` de
 * `errorCode`, sinon `erreur`). Jamais l'erreur elle-même : son message peut citer un jeton.
 */
export interface DisabledModule {
  readonly name: string;
  readonly code: string;
}

type BotState = 'idle' | 'started' | 'stopped';

/** Cycle de vie du bot : enregistre les modules, leur répartit les événements, planifie leurs tâches. */
export class Bot {
  private readonly client: BotClient;
  private readonly scheduler: Scheduler;
  private readonly logger: Logger;
  private readonly token: string;
  private readonly modules: Module[] = [];
  /** Modules dont start() a réussi : seuls eux reçoivent événements et tâches, et sont arrêtés. */
  private readonly active: Module[] = [];
  private readonly disabled: DisabledModule[] = [];
  private readonly jobs: ScheduledJob[] = [];
  private state: BotState = 'idle';

  public constructor(deps: BotDeps) {
    this.client = deps.client;
    this.scheduler = deps.scheduler;
    this.logger = deps.logger;
    this.token = deps.token;
  }

  public register(module: Module): void {
    if (this.state !== 'idle') throw new Error('register() doit être appelé avant start()');
    if (this.modules.some((m) => m.name === module.name)) {
      throw new Error(`Module déjà enregistré : ${module.name}`);
    }
    this.modules.push(module);
  }

  public async start(): Promise<void> {
    if (this.state !== 'idle') throw new Error('Bot déjà démarré');
    this.state = 'started';

    // Chaque module démarre d'abord : s'il échoue, il est désactivé (ni tâches, ni événements, ni stop()).
    for (const module of this.modules) {
      try {
        await module.start?.();
      } catch (error) {
        this.logger.error(`module ${module.name} désactivé`, {
          module: module.name,
          error: describeError(error),
        });
        this.disabled.push({ name: module.name, code: errorCode(error) ?? 'erreur' });
        continue;
      }
      this.scheduleTasks(module);
      this.active.push(module);
    }

    if (this.listening('messageCreate')) {
      this.client.on('messageCreate', (message) => {
        void this.dispatch('messageCreate', (events) => events.messageCreate?.(message));
      });
    }
    this.client.once('clientReady', () => {
      this.logger.info('prêt', { modules: this.active.length });
      void this.dispatch('ready', (events) => events.ready?.());
    });

    this.logger.info('connexion à Discord', { modules: this.active.length });
    await this.client.login(this.token);
  }

  /** Modules désactivés par l'échec de leur `start()`, dans l'ordre d'enregistrement (copie). */
  public disabledModules(): readonly DisabledModule[] {
    return [...this.disabled];
  }

  public async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopped';

    for (const job of this.jobs.splice(0)) {
      try {
        await job.stop();
      } catch (error) {
        this.logger.error("échec de l'arrêt d'une tâche", { error: describeError(error) });
      }
    }
    for (const module of [...this.active].reverse()) {
      try {
        await module.stop?.();
      } catch (error) {
        this.logger.error("échec de l'arrêt du module", {
          module: module.name,
          error: describeError(error),
        });
      }
    }
    await this.client.destroy();
    this.logger.info('arrêté');
  }

  private scheduleTasks(module: Module): void {
    for (const task of module.tasks ?? []) {
      const job = this.scheduler.schedule(`${module.name}:${task.name}`, task.cron, async () => {
        try {
          await task.run();
        } catch (error) {
          this.logger.error('échec de la tâche', {
            module: module.name,
            task: task.name,
            error: describeError(error),
          });
        }
      });
      this.jobs.push(job);
    }
  }

  private listening(event: ModuleEventName): boolean {
    return this.active.some((m) => m.events?.[event] !== undefined);
  }

  /** Appelle le gestionnaire de chaque module en parallèle ; une erreur est journalisée et isolée. */
  private async dispatch(
    event: ModuleEventName,
    call: (events: NonNullable<Module['events']>) => Promise<void> | undefined,
  ): Promise<void> {
    await Promise.all(
      this.active.map(async (module) => {
        if (module.events?.[event] === undefined) return;
        try {
          await call(module.events);
        } catch (error) {
          this.logger.error("échec du gestionnaire d'événement", {
            module: module.name,
            event,
            error: describeError(error),
          });
        }
      }),
    );
  }
}
