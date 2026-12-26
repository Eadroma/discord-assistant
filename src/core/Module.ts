import type { ChatInputCommandInteraction, Message, SlashCommandBuilder } from 'discord.js';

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

/**
 * Définition d'une commande slash : un `SlashCommandBuilder`, avec ou sans options ni
 * sous-commandes (toutes ses variantes ont `name` et `toJSON`).
 */
export type SlashCommandData = Pick<SlashCommandBuilder, 'name' | 'toJSON'>;

/**
 * Commande slash d'un module, réservée au propriétaire : le Bot vérifie l'auteur avant d'appeler
 * `execute`, et répond lui-même en cas d'erreur.
 */
export interface SlashCommand {
  readonly data: SlashCommandData;
  execute(interaction: ChatInputCommandInteraction): Promise<void>;
}

/** Une fonctionnalité du bot. Ses dépendances (interfaces de services) arrivent par son constructeur. */
export interface Module {
  readonly name: string;
  readonly events?: Partial<ModuleEvents>;
  readonly tasks?: readonly ScheduledTask[];
  readonly commands?: readonly SlashCommand[];
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
