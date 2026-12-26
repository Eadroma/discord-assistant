import type {
  ChatInputCommandInteraction,
  Interaction,
  InteractionReplyOptions,
  Message,
} from 'discord.js';
import type { BotApplication, BotClient } from '../../src/core/Bot.js';

type CommandData = Parameters<BotApplication['commands']['set']>[0];

/** Double de `client.application` : garde chaque appel de `commands.set`. */
export class FakeApplication implements BotApplication {
  public readonly setCalls: { commands: CommandData; guildId: string }[] = [];
  public setError: Error | undefined;
  public readonly commands = {
    set: (commands: CommandData, guildId: string): Promise<unknown> => {
      this.setCalls.push({ commands, guildId });
      return this.setError ? Promise.reject(this.setError) : Promise.resolve(commands);
    },
  };
}

/** Double du client discord.js : enregistre les abonnements et permet d'émettre des événements. */
export class FakeClient implements BotClient {
  public readonly messageListeners: ((message: Message) => void)[] = [];
  public readonly readyListeners: (() => void)[] = [];
  public readonly interactionListeners: ((interaction: Interaction) => void)[] = [];
  /** `null` simule un client pas encore prêt. */
  public application: FakeApplication | null = new FakeApplication();
  public readonly calls: string[] = [];
  public loginToken: string | undefined;
  public loginError: Error | undefined;

  public on(event: 'messageCreate', listener: (message: Message) => void): this;
  public on(event: 'interactionCreate', listener: (interaction: Interaction) => void): this;
  public on(
    event: 'messageCreate' | 'interactionCreate',
    listener: ((message: Message) => void) | ((interaction: Interaction) => void),
  ): this {
    this.calls.push(`on:${event}`);
    if (event === 'messageCreate') this.messageListeners.push(listener as (m: Message) => void);
    else this.interactionListeners.push(listener as (i: Interaction) => void);
    return this;
  }

  public once(event: 'clientReady', listener: () => void): this {
    this.calls.push(`once:${event}`);
    this.readyListeners.push(listener);
    return this;
  }

  public login(token: string): Promise<string> {
    this.calls.push('login');
    this.loginToken = token;
    return this.loginError ? Promise.reject(this.loginError) : Promise.resolve(token);
  }

  public destroy(): Promise<void> {
    this.calls.push('destroy');
    return Promise.resolve();
  }

  public emitMessage(message: Message): void {
    for (const listener of this.messageListeners) listener(message);
  }

  public emitReady(): void {
    for (const listener of this.readyListeners) listener();
  }

  public emitInteraction(interaction: Interaction): void {
    for (const listener of this.interactionListeners) listener(interaction);
  }
}

/** Fausse commande slash : garde ses réponses ; `replied`/`deferred` suivent `reply`/`deferReply`. */
export interface FakeCommandInteraction {
  readonly commandName: string;
  readonly user: { readonly id: string };
  replied: boolean;
  deferred: boolean;
  readonly replies: InteractionReplyOptions[];
  readonly followUps: InteractionReplyOptions[];
  replyError: Error | undefined;
  isChatInputCommand(): boolean;
  reply(options: InteractionReplyOptions): Promise<void>;
  followUp(options: InteractionReplyOptions): Promise<void>;
  deferReply(): Promise<void>;
}

export function fakeCommandInteraction(fields: {
  commandName: string;
  userId: string;
  chatInput?: boolean;
}): FakeCommandInteraction {
  const interaction: FakeCommandInteraction = {
    commandName: fields.commandName,
    user: { id: fields.userId },
    replied: false,
    deferred: false,
    replies: [],
    followUps: [],
    replyError: undefined,
    isChatInputCommand: () => fields.chatInput ?? true,
    reply: (options) => {
      if (interaction.replyError) return Promise.reject(interaction.replyError);
      interaction.replies.push(options);
      interaction.replied = true;
      return Promise.resolve();
    },
    followUp: (options) => {
      interaction.followUps.push(options);
      return Promise.resolve();
    },
    deferReply: () => {
      interaction.deferred = true;
      return Promise.resolve();
    },
  };
  return interaction;
}

/** Le double vu comme une interaction discord.js (seules les propriétés lues existent). */
export function asInteraction(interaction: FakeCommandInteraction): ChatInputCommandInteraction {
  return interaction as unknown as ChatInputCommandInteraction;
}

/** Faux message : seules les propriétés lues par les tests existent. */
export function fakeMessage(fields: { id: string; content?: string }): Message {
  return { content: '', ...fields } as unknown as Message;
}
