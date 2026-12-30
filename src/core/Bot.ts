import {
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type InteractionReplyOptions,
  type Message,
} from 'discord.js';
import { ConfigError } from '../config.js';
import { describeError, errorCode, type LogContext, type Logger } from './Logger.js';
import type { Module, ModuleEventName, SlashCommand, SlashCommandData } from './Module.js';
import type { ScheduledJob, Scheduler } from '../services/Scheduler.js';

/** Ce que le Bot utilise du client discord.js (que `Client` satisfait) : un double suffit en test. */
export interface BotClient {
  on(event: 'messageCreate', listener: (message: Message) => void): unknown;
  on(event: 'interactionCreate', listener: (interaction: Interaction) => void): unknown;
  once(event: 'clientReady', listener: () => void): unknown;
  /** Application du bot : `null` avant `clientReady`. */
  readonly application: BotApplication | null;
  login(token: string): Promise<string>;
  destroy(): Promise<void>;
}

/** Ce que le Bot utilise de `client.application` : l'enregistrement des commandes d'un serveur. */
export interface BotApplication {
  readonly commands: {
    set(
      commands: readonly ReturnType<SlashCommandData['toJSON']>[],
      guildId: string,
    ): Promise<unknown>;
  };
}

export interface BotDeps {
  readonly client: BotClient;
  readonly scheduler: Scheduler;
  readonly logger: Logger;
  readonly token: string;
  /** Seul utilisateur autorisé (commandes slash, boutons). Obligatoire si l'un des deux existe. */
  readonly ownerUserId?: string;
  /** Serveur où les commandes slash sont enregistrées. Obligatoire si une commande existe. */
  readonly guildId?: string;
}

/** Réponse à un utilisateur autre que le propriétaire : le module n'est pas appelé. */
export const COMMAND_FORBIDDEN = 'Commande réservée';
/** Réponse générique à une commande en échec ou inconnue : aucun détail interne. */
export const COMMAND_FAILED = 'La commande a échoué.';
/** Mêmes réponses pour un clic de bouton : auteur refusé, puis bouton en échec ou inconnu. */
export const BUTTON_FORBIDDEN = 'Réservé au propriétaire du bot.';
export const BUTTON_FAILED = "L'action a échoué.";

/** Forme d'un préfixe de `customId` (voir `ModuleButtons.prefix`). */
const BUTTON_PREFIX = /^[a-z][a-z0-9-]{0,31}$/;

interface CommandRoute {
  readonly module: Module;
  readonly command: SlashCommand;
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
  private readonly ownerUserId: string | undefined;
  private readonly guildId: string | undefined;
  private readonly modules: Module[] = [];
  /** Modules dont start() a réussi : seuls eux reçoivent événements et tâches, et sont arrêtés. */
  private readonly active: Module[] = [];
  private readonly disabled: DisabledModule[] = [];
  private readonly jobs: ScheduledJob[] = [];
  /** Commandes des modules actifs, par nom. */
  private readonly routes = new Map<string, CommandRoute>();
  /** Modules actifs qui ont des boutons, par préfixe de `customId`. */
  private readonly buttonRoutes = new Map<string, Module>();
  private state: BotState = 'idle';

  public constructor(deps: BotDeps) {
    this.client = deps.client;
    this.scheduler = deps.scheduler;
    this.logger = deps.logger;
    this.token = deps.token;
    this.ownerUserId = deps.ownerUserId;
    this.guildId = deps.guildId;
  }

  public register(module: Module): void {
    if (this.state !== 'idle') throw new Error('register() doit être appelé avant start()');
    if (this.modules.some((m) => m.name === module.name)) {
      throw new Error(`Module déjà enregistré : ${module.name}`);
    }
    // Un nom de commande est unique sur tout le bot, y compris dans un même module.
    const taken = new Set(this.modules.flatMap((m) => (m.commands ?? []).map((c) => c.data.name)));
    for (const command of module.commands ?? []) {
      if (taken.has(command.data.name)) {
        throw new Error(`Commande déjà enregistrée : ${command.data.name}`);
      }
      taken.add(command.data.name);
    }
    if (module.buttons !== undefined) {
      const { prefix } = module.buttons;
      if (!BUTTON_PREFIX.test(prefix)) {
        throw new Error(`Préfixe de bouton invalide : module ${module.name}`);
      }
      if (this.modules.some((m) => m.buttons?.prefix === prefix)) {
        throw new Error(`Préfixe de bouton déjà enregistré : ${prefix}`);
      }
    }
    this.modules.push(module);
  }

  public async start(): Promise<void> {
    if (this.state !== 'idle') throw new Error('Bot déjà démarré');
    // Avant tout start() de module : rien n'est ouvert si la configuration manque.
    if (this.modules.some((m) => (m.commands?.length ?? 0) > 0)) {
      if (this.guildId === undefined) {
        throw new ConfigError(
          'DISCORD_GUILD_ID',
          'DISCORD_GUILD_ID est requis par les commandes slash',
        );
      }
      if (this.ownerUserId === undefined) {
        throw new ConfigError('OWNER_USER_ID', 'OWNER_USER_ID est requis par les commandes slash');
      }
    }
    if (this.ownerUserId === undefined && this.modules.some((m) => m.buttons !== undefined)) {
      throw new ConfigError('OWNER_USER_ID', 'OWNER_USER_ID est requis par les boutons');
    }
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
      for (const command of module.commands ?? []) {
        this.routes.set(command.data.name, { module, command });
      }
      if (module.buttons !== undefined) this.buttonRoutes.set(module.buttons.prefix, module);
      this.active.push(module);
    }

    if (this.listening('messageCreate')) {
      this.client.on('messageCreate', (message) => {
        void this.dispatch('messageCreate', (events) => events.messageCreate?.(message));
      });
    }
    if (this.routes.size > 0 || this.buttonRoutes.size > 0) {
      this.client.on('interactionCreate', (interaction) => {
        this.handleInteraction(interaction).catch((error: unknown) => {
          this.logger.error("échec du traitement d'une interaction", {
            error: describeError(error),
          });
        });
      });
    }
    this.client.once('clientReady', () => {
      this.logger.info('prêt', { modules: this.active.length });
      void this.registerCommands();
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

  /**
   * Enregistre les commandes des modules actifs sur le serveur `guildId`, en un seul appel (PUT
   * REST) qui remplace les commandes existantes du serveur. Sans commande active, la liste vide
   * efface celles d'un démarrage précédent. Un échec est journalisé, le bot continue.
   */
  private async registerCommands(): Promise<void> {
    if (this.guildId === undefined) return;
    try {
      const data = [...this.routes.values()].map((route) => route.command.data.toJSON());
      const application = this.client.application;
      if (application === null) throw new Error('application indisponible');
      await application.commands.set(data, this.guildId);
      this.logger.info('commandes enregistrées', { commands: data.length });
    } catch (error) {
      this.logger.error("échec de l'enregistrement des commandes", {
        error: describeError(error),
      });
    }
  }

  /** Seules les commandes slash et les clics de bouton sont traités ; le reste est ignoré. */
  private async handleInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isChatInputCommand()) await this.handleCommand(interaction);
    else if (interaction.isButton()) await this.handleButton(interaction);
  }

  private isOwner(interaction: Interaction): boolean {
    return this.ownerUserId !== undefined && interaction.user.id === this.ownerUserId;
  }

  /**
   * Route une commande slash vers son module. L'auteur est vérifié avant tout appel du module.
   * Une erreur reçoit une réponse générique et n'est journalisée que par son code.
   */
  private async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const command = interaction.commandName;
    const reply = (content: string) =>
      this.replyEphemeral(interaction, content, 'échec de la réponse à une commande', { command });
    if (!this.isOwner(interaction)) {
      this.logger.warn('commande refusée : auteur non autorisé', { command });
      await reply(COMMAND_FORBIDDEN);
      return;
    }
    const route = this.routes.get(command);
    if (route === undefined) {
      this.logger.warn('commande inconnue', { command });
      await reply(COMMAND_FAILED);
      return;
    }
    try {
      await route.command.execute(interaction);
    } catch (error) {
      this.logger.error('échec de la commande', {
        module: route.module.name,
        command,
        code: errorCode(error) ?? 'erreur',
      });
      await reply(COMMAND_FAILED);
    }
  }

  /**
   * Route un clic vers le module dont le préfixe ouvre le `customId`, avec le même contrôle de
   * l'auteur que les commandes. Le `customId` entier n'est jamais journalisé.
   */
  private async handleButton(interaction: ButtonInteraction): Promise<void> {
    const prefix = buttonPrefix(interaction.customId);
    const context = { prefix: prefix ?? 'invalide' };
    const reply = (content: string) =>
      this.replyEphemeral(interaction, content, 'échec de la réponse à un clic', context);
    if (!this.isOwner(interaction)) {
      this.logger.warn('clic refusé : auteur non autorisé', context);
      await reply(BUTTON_FORBIDDEN);
      return;
    }
    const module = prefix === undefined ? undefined : this.buttonRoutes.get(prefix);
    if (module?.buttons === undefined) {
      this.logger.warn('bouton inconnu', context);
      await reply(BUTTON_FAILED);
      return;
    }
    try {
      await module.buttons.handle(interaction);
    } catch (error) {
      this.logger.error('échec du bouton', {
        module: module.name,
        code: errorCode(error) ?? 'erreur',
      });
      await reply(BUTTON_FAILED);
    }
  }

  /**
   * Réponse éphémère sans mention ; `followUp` si le module a déjà répondu ou différé. Un échec est
   * journalisé avec `failure` et `context`, jamais levé.
   */
  private async replyEphemeral(
    interaction: ChatInputCommandInteraction | ButtonInteraction,
    content: string,
    failure: string,
    context: LogContext,
  ): Promise<void> {
    const options: InteractionReplyOptions = {
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    };
    try {
      if (interaction.replied || interaction.deferred) await interaction.followUp(options);
      else await interaction.reply(options);
    } catch (error) {
      this.logger.error(failure, { ...context, error: describeError(error) });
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

/**
 * Préfixe d'un `customId` de la forme `<préfixe>:<suite>`, `undefined` s'il n'a pas cette forme :
 * sans séparateur, le « préfixe » serait le `customId` entier, qui n'a pas sa place au journal.
 */
function buttonPrefix(customId: string): string | undefined {
  const end = customId.indexOf(':');
  const prefix = customId.slice(0, Math.max(end, 0));
  return BUTTON_PREFIX.test(prefix) ? prefix : undefined;
}
