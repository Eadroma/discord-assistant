import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Message,
  SlashCommandBuilder,
} from 'discord.js';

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

/**
 * Boutons d'un module, réservés au propriétaire : le Bot vérifie l'auteur du clic avant d'appeler
 * `handle`, et répond lui-même en cas d'erreur.
 */
export interface ModuleButtons {
  /**
   * Début du `customId` de chaque bouton du module, qui s'écrit `<prefix>:<suite>`. Unique sur
   * tout le bot : minuscules, chiffres et tirets, 32 caractères au plus. Il est journalisé, la
   * suite ne l'est jamais : c'est au module de la valider.
   */
  readonly prefix: string;
  /**
   * Doit appeler `interaction.deferUpdate()` avant toute lecture : Discord n'attend que 3 s. Le Bot
   * ne le fait pas à sa place et ne pose pas de délai. Passé 3 s, Discord affiche un échec au
   * propriétaire et refuse toute réponse (code 10062) : l'erreur est journalisée, le bot continue.
   */
  handle(interaction: ButtonInteraction): Promise<void>;
}

/** Une fonctionnalité du bot. Ses dépendances (interfaces de services) arrivent par son constructeur. */
export interface Module {
  readonly name: string;
  readonly events?: Partial<ModuleEvents>;
  readonly tasks?: readonly ScheduledTask[];
  readonly commands?: readonly SlashCommand[];
  readonly buttons?: ModuleButtons;
  start?(): Promise<void>;
  stop?(): Promise<void>;
}
