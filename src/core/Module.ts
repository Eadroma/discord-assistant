import type { Message } from 'discord.js';

/** Événements Discord qu'un module peut écouter. Le Bot s'abonne une seule fois à chacun. */
export interface ModuleEvents {
  messageCreate: (message: Message) => Promise<void>;
  /** Client connecté et prêt (événement discord.js `clientReady`). */
  ready: () => Promise<void>;
}

export type ModuleEventName = keyof ModuleEvents;

/** Tâche planifiée par le Bot via le Scheduler (cron dans le fuseau `TZ`). */
export interface ScheduledTask {
  readonly name: string;
  readonly cron: string;
  run(): Promise<void>;
}

/** Une fonctionnalité du bot. Ses dépendances (interfaces de services) arrivent par son constructeur. */
export interface Module {
  readonly name: string;
  readonly events?: Partial<ModuleEvents>;
  readonly tasks?: readonly ScheduledTask[];
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
