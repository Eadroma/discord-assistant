import {
  ActionRowBuilder,
  PermissionFlagsBits,
  type ButtonBuilder,
  type Channel,
  type Client,
  type EmbedBuilder,
  type SendableChannels,
} from 'discord.js';
import { errorCode } from '../core/Logger.js';
import { splitMessage } from '../format/split.js';

/** Message encadré, avec ses boutons sur une ligne : 5 au plus (limite de Discord), ou aucun. */
export interface EmbedMessage {
  readonly embed: EmbedBuilder;
  readonly buttons: readonly ButtonBuilder[];
}

export interface PostedMessage extends EmbedMessage {
  /** Texte au-dessus de l'encadré, 2000 caractères au plus (il n'est pas découpé). */
  readonly content?: string;
}

export interface ChannelMessenger {
  /**
   * Écrit `text` dans le salon `channelId`, en plusieurs messages s'il dépasse 2000 caractères,
   * dans l'ordre. Lève {@link InvalidChannelError} si le salon est introuvable, inaccessible, non
   * textuel ou si le bot n'a pas le droit d'y écrire.
   *
   * Message partiel possible : les droits sont vérifiés avant le premier envoi, mais si un morceau
   * échoue ensuite (droit retiré entre-temps, limite de débit, réseau), les morceaux déjà envoyés
   * restent publiés, les suivants ne partent pas, et l'erreur est levée. Pas de nouvel essai.
   */
  send(channelId: string, text: string): Promise<void>;

  /**
   * Poste un message encadré dans le salon `channelId` et renvoie son id, à garder pour
   * {@link edit}. Le salon doit être privé, ce qui est vérifié à chaque appel : lève
   * {@link PublicChannelError} si `@everyone` le voit, {@link InvalidChannelError} si on ne peut pas
   * le savoir ou si le bot ne peut pas y écrire d'encadré (Embed Links compris).
   */
  post(channelId: string, message: PostedMessage): Promise<string>;

  /**
   * Remplace l'encadré et les boutons du message `messageId`, posté par le bot ; `buttons` vide
   * retire les boutons. Le texte au-dessus de l'encadré ne change pas. Mêmes contrôles que
   * {@link post}, et {@link InvalidMessageError} si l'id est mal formé ou le message supprimé.
   */
  edit(channelId: string, messageId: string, message: EmbedMessage): Promise<void>;

  /**
   * Vrai si `@everyone` peut voir le salon `channelId` : permissions de base du rôle dans le
   * serveur, puis overwrites du salon pour ce rôle. Lève une erreur si on ne peut pas le savoir
   * ({@link InvalidChannelError} si le salon est introuvable, hors d'un serveur ou invisible pour le
   * bot) : l'appelant doit alors traiter le salon comme non sûr. À appeler une fois le client prêt.
   */
  isPublic(channelId: string): Promise<boolean>;
}

/** Pourquoi le salon d'alertes est refusé : visible par `@everyone`, ou permission illisible. */
export type ChannelIssue = 'salon-public' | 'salon-illisible';

/** Ce que DiscordChannelMessenger utilise du client discord.js (que `Client` satisfait). */
export type ChannelsClient = Pick<Client, 'channels' | 'user'>;

/** Salon introuvable, inaccessible ou où l'on ne peut pas écrire. Ni id, ni détail de Discord. */
export class InvalidChannelError extends Error {
  public override readonly name = 'InvalidChannelError';
  public readonly code = 'salon-invalide';

  public constructor() {
    super('salon invalide');
  }
}

/** Salon visible par `@everyone` : rien n'y est posté ni modifié. */
export class PublicChannelError extends Error {
  public override readonly name = 'PublicChannelError';
  public readonly code = 'salon-public' satisfies ChannelIssue;

  public constructor() {
    super('salon public');
  }
}

/** Message à modifier introuvable (supprimé) ou id mal formé. Ni id, ni détail de Discord. */
export class InvalidMessageError extends Error {
  public override readonly name = 'InvalidMessageError';
  public readonly code = 'message-invalide';

  public constructor() {
    super('message invalide');
  }
}

export interface DiscordChannelMessengerDeps {
  readonly client: ChannelsClient;
}

const SNOWFLAKE = /^\d{17,20}$/;
/**
 * Codes de l'API Discord qui veulent dire « ce salon n'est pas utilisable » : Unknown Channel,
 * Missing Access, Missing Permissions, fil archivé. Les autres erreurs (réseau, limite de débit…)
 * sont propagées telles quelles.
 */
const INVALID_CHANNEL_CODES = new Set(['10003', '50001', '50013', '50083']);

/** Unknown Message : le message à modifier a été supprimé. */
const UNKNOWN_MESSAGE_CODE = '10008';

/** Messages dans un salon. Aucune mention n'est résolue (`allowedMentions: { parse: [] }`). */
export class DiscordChannelMessenger implements ChannelMessenger {
  private readonly client: ChannelsClient;

  public constructor(deps: DiscordChannelMessengerDeps) {
    this.client = deps.client;
  }

  public async send(channelId: string, text: string): Promise<void> {
    if (!SNOWFLAKE.test(channelId)) throw new InvalidChannelError();
    const chunks = splitMessage(text);
    if (chunks.length === 0) return;

    const channel = this.writable(await this.fetch(channelId));
    for (const content of chunks) {
      await translate(async () => {
        await channel.send({ content, allowedMentions: { parse: [] } });
      });
    }
  }

  public async post(channelId: string, message: PostedMessage): Promise<string> {
    const channel = await this.privateChannel(channelId);
    const { content } = message;
    const sent = await translate(async (): Promise<{ readonly id: string }> =>
      channel.send({ ...(content === undefined ? {} : { content }), ...payload(message) }),
    );
    return sent.id;
  }

  public async edit(channelId: string, messageId: string, message: EmbedMessage): Promise<void> {
    if (!SNOWFLAKE.test(messageId)) throw new InvalidMessageError();
    const channel = await this.privateChannel(channelId);
    // Par l'id, sans lire le message : le bot n'a pas besoin de Read Message History.
    await translate(() => channel.messages.edit(messageId, payload(message)));
  }

  public async isPublic(channelId: string): Promise<boolean> {
    return this.isVisibleToEveryone(await this.fetch(channelId));
  }

  private fetch(channelId: string): Promise<Channel | null> {
    if (!SNOWFLAKE.test(channelId)) return Promise.reject(new InvalidChannelError());
    return translate(() => this.client.channels.fetch(channelId));
  }

  /** Salon privé où le bot peut écrire un encadré ; sinon une erreur, avant tout envoi. */
  private async privateChannel(channelId: string): Promise<SendableChannels> {
    const channel = await this.fetch(channelId);
    if (this.isVisibleToEveryone(channel)) throw new PublicChannelError();
    return this.writable(channel, PermissionFlagsBits.EmbedLinks);
  }

  /** Le salon, si le bot peut y écrire (et a les droits `extra`). */
  private writable(channel: Channel | null, ...extra: readonly bigint[]): SendableChannels {
    if (!channel?.isTextBased() || !channel.isSendable()) throw new InvalidChannelError();

    // Salon de serveur : droits du bot vérifiés avant tout envoi (isSendable ne les teste pas).
    if (!channel.isDMBased()) {
      const user = this.client.user;
      const writeFlag = channel.isThread()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages;
      const permissions = user === null ? null : channel.permissionsFor(user);
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, writeFlag, ...extra])) {
        throw new InvalidChannelError();
      }
    }
    return channel;
  }

  private isVisibleToEveryone(channel: Channel | null): boolean {
    if (!channel || channel.isDMBased()) throw new InvalidChannelError();

    // Rôle @everyone (id = id du serveur), absent du cache si le serveur est indisponible.
    // `permissionsFor` part de ses permissions de base, puis applique les overwrites du salon ;
    // un fil suit son salon parent. Administrateur donne tout.
    const everyone = channel.guild.roles.cache.get(channel.guild.id);
    const permissions = everyone === undefined ? null : channel.permissionsFor(everyone);
    if (!permissions) throw new InvalidChannelError();
    if (permissions.has(PermissionFlagsBits.ViewChannel)) return true;

    // Le bot doit voir le salon : sinon ce que contient le cache n'est pas fiable.
    const user = this.client.user;
    const own = user === null ? null : channel.permissionsFor(user);
    if (!own?.has(PermissionFlagsBits.ViewChannel)) throw new InvalidChannelError();
    return false;
  }
}

/** Partie commune à `post` et `edit`. `components: []` retire les boutons d'un message modifié. */
function payload({ embed, buttons }: EmbedMessage) {
  return {
    embeds: [embed],
    components:
      buttons.length === 0 ? [] : [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)],
    allowedMentions: { parse: [] },
  };
}

/**
 * Traduit une erreur Discord de {@link INVALID_CHANNEL_CODES} en {@link InvalidChannelError}, et
 * {@link UNKNOWN_MESSAGE_CODE} en {@link InvalidMessageError}.
 */
async function translate<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined && INVALID_CHANNEL_CODES.has(code)) throw new InvalidChannelError();
    if (code === UNKNOWN_MESSAGE_CODE) throw new InvalidMessageError();
    throw error;
  }
}
