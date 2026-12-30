import { PermissionFlagsBits, type Client } from 'discord.js';
import { errorCode } from '../core/Logger.js';
import { splitMessage } from '../format/split.js';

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

    const channel = await translate(() => this.client.channels.fetch(channelId));
    if (!channel?.isTextBased() || !channel.isSendable()) throw new InvalidChannelError();

    // Salon de serveur : droits du bot vérifiés avant tout envoi (isSendable ne les teste pas).
    if (!channel.isDMBased()) {
      const user = this.client.user;
      const writeFlag = channel.isThread()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages;
      const permissions = user === null ? null : channel.permissionsFor(user);
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, writeFlag])) {
        throw new InvalidChannelError();
      }
    }

    for (const content of chunks) {
      await translate(async () => {
        await channel.send({ content, allowedMentions: { parse: [] } });
      });
    }
  }

  public async isPublic(channelId: string): Promise<boolean> {
    if (!SNOWFLAKE.test(channelId)) throw new InvalidChannelError();
    const channel = await translate(() => this.client.channels.fetch(channelId));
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

/** Traduit une erreur Discord de {@link INVALID_CHANNEL_CODES} en {@link InvalidChannelError}. */
async function translate<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined && INVALID_CHANNEL_CODES.has(code)) throw new InvalidChannelError();
    throw error;
  }
}
