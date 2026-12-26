import type { Client } from 'discord.js';
import { errorCode } from '../core/Logger.js';
import { splitMessage } from '../format/split.js';

export interface ChannelMessenger {
  /**
   * Écrit `text` dans le salon `channelId`, en plusieurs messages s'il dépasse 2000 caractères.
   * Lève {@link InvalidChannelError} si le salon est introuvable, inaccessible ou non textuel.
   */
  send(channelId: string, text: string): Promise<void>;
}

/** Ce que DiscordChannelMessenger utilise du client discord.js (que `Client` satisfait). */
export type ChannelsClient = Pick<Client, 'channels'>;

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
 * Missing Access. Les autres erreurs (réseau, limite de débit…) sont propagées telles quelles.
 */
const INVALID_CHANNEL_CODES = new Set(['10003', '50001']);

/** Messages dans un salon. Aucune mention n'est résolue (`allowedMentions: { parse: [] }`). */
export class DiscordChannelMessenger implements ChannelMessenger {
  private readonly client: ChannelsClient;

  public constructor(deps: DiscordChannelMessengerDeps) {
    this.client = deps.client;
  }

  public async send(channelId: string, text: string): Promise<void> {
    const chunks = splitMessage(text);
    if (chunks.length === 0) return;
    if (!SNOWFLAKE.test(channelId)) throw new InvalidChannelError();

    let channel;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch (error) {
      const code = errorCode(error);
      if (code !== undefined && INVALID_CHANNEL_CODES.has(code)) throw new InvalidChannelError();
      throw error;
    }
    if (!channel?.isTextBased() || !channel.isSendable()) throw new InvalidChannelError();

    for (const content of chunks) {
      await channel.send({ content, allowedMentions: { parse: [] } });
    }
  }
}
