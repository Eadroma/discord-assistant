import { splitMessage } from '../format/split.js';

export interface OwnerMessenger {
  /** Envoie `text` en DM au propriétaire, en plusieurs messages s'il dépasse 2000 caractères. */
  send(text: string): Promise<void>;
}

export interface EmbedField {
  readonly name: string;
  readonly value: string;
}

/** Embed Discord réduit à ce qu'utilise le bot ; objet simple, sans discord.js. */
export interface OwnerEmbed {
  readonly title: string;
  readonly color: number;
  readonly fields: readonly EmbedField[];
}

/** DM avec un embed, à part d'OwnerMessenger : seul le récap GitHub en a besoin. */
export interface EmbedMessenger {
  /**
   * Un seul message : `content` (moins de 2000 caractères) et `embed`. L'appelant respecte les
   * limites Discord (25 champs, 1024 caractères par valeur, 6000 au total).
   */
  sendEmbed(content: string, embed: OwnerEmbed): Promise<void>;
}

/** Ce que DiscordOwnerMessenger utilise du client discord.js (que `Client` satisfait). */
export interface DmCapableClient {
  readonly users: {
    fetch(id: string): Promise<{
      send(options: {
        content: string;
        embeds?: { title: string; color: number; fields: EmbedField[] }[];
        allowedMentions: { parse: [] };
      }): Promise<unknown>;
    }>;
  };
}

export interface DiscordOwnerMessengerDeps {
  readonly client: DmCapableClient;
  readonly ownerUserId: string;
}

/** DM au propriétaire. Aucune mention n'est résolue (`allowedMentions: { parse: [] }`). */
export class DiscordOwnerMessenger implements OwnerMessenger, EmbedMessenger {
  private readonly client: DmCapableClient;
  private readonly ownerUserId: string;

  public constructor(deps: DiscordOwnerMessengerDeps) {
    this.client = deps.client;
    this.ownerUserId = deps.ownerUserId;
  }

  public async send(text: string): Promise<void> {
    const chunks = splitMessage(text);
    if (chunks.length === 0) return;
    const owner = await this.client.users.fetch(this.ownerUserId);
    for (const content of chunks) {
      await owner.send({ content, allowedMentions: { parse: [] } });
    }
  }

  public async sendEmbed(content: string, embed: OwnerEmbed): Promise<void> {
    const owner = await this.client.users.fetch(this.ownerUserId);
    await owner.send({
      content,
      embeds: [
        { title: embed.title, color: embed.color, fields: embed.fields.map((f) => ({ ...f })) },
      ],
      allowedMentions: { parse: [] },
    });
  }
}
