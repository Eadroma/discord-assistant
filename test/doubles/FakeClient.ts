import type {
  ButtonInteraction,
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

/** Partie commune aux fausses interactions : garde les réponses et suit `replied`/`deferred`. */
interface FakeInteraction {
  readonly user: { readonly id: string };
  replied: boolean;
  deferred: boolean;
  readonly replies: InteractionReplyOptions[];
  readonly followUps: InteractionReplyOptions[];
  /** Fait échouer `reply`, et `deferUpdate` d'un bouton. */
  replyError: Error | undefined;
  isChatInputCommand(): boolean;
  isButton(): boolean;
  reply(options: InteractionReplyOptions): Promise<void>;
  followUp(options: InteractionReplyOptions): Promise<void>;
}

/** Fausse commande slash. */
export interface FakeCommandInteraction extends FakeInteraction {
  readonly commandName: string;
  deferReply(): Promise<void>;
}

/** Faux clic de bouton. */
export interface FakeButtonInteraction extends FakeInteraction {
  readonly customId: string;
  deferUpdate(): Promise<void>;
}

function fakeInteraction(userId: string, kind: 'command' | 'button' | 'other'): FakeInteraction {
  const interaction: FakeInteraction = {
    user: { id: userId },
    replied: false,
    deferred: false,
    replies: [],
    followUps: [],
    replyError: undefined,
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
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
  };
  return interaction;
}

export function fakeCommandInteraction(fields: {
  commandName: string;
  userId: string;
  chatInput?: boolean;
}): FakeCommandInteraction {
  const base = fakeInteraction(fields.userId, (fields.chatInput ?? true) ? 'command' : 'other');
  return Object.assign(base, {
    commandName: fields.commandName,
    deferReply: () => {
      base.deferred = true;
      return Promise.resolve();
    },
  });
}

export function fakeButtonInteraction(fields: {
  customId: string;
  userId: string;
}): FakeButtonInteraction {
  const base = fakeInteraction(fields.userId, 'button');
  return Object.assign(base, {
    customId: fields.customId,
    deferUpdate: () => {
      if (base.replyError) return Promise.reject(base.replyError);
      base.deferred = true;
      return Promise.resolve();
    },
  });
}

/** Le double vu comme une interaction discord.js (seules les propriétés lues existent). */
export function asInteraction(interaction: FakeCommandInteraction): ChatInputCommandInteraction {
  return interaction as unknown as ChatInputCommandInteraction;
}

export function asButton(interaction: FakeButtonInteraction): ButtonInteraction {
  return interaction as unknown as ButtonInteraction;
}

/** Faux message : seules les propriétés lues par les tests existent. */
export function fakeMessage(fields: { id: string; content?: string }): Message {
  return { content: '', ...fields } as unknown as Message;
}
