import { splitMessage } from '../format/split.js';

export interface OwnerMessenger {
  /** Envoie `text` en DM au propriétaire, en plusieurs messages s'il dépasse 2000 caractères. */
  send(text: string): Promise<void>;
}

/** Ce que DiscordOwnerMessenger utilise du client discord.js (que `Client` satisfait). */
export interface DmCapableClient {
  readonly users: {
    fetch(id: string): Promise<{
      send(options: { content: string; allowedMentions: { parse: [] } }): Promise<unknown>;
    }>;
  };
}

export interface DiscordOwnerMessengerDeps {
  readonly client: DmCapableClient;
  readonly ownerUserId: string;
}

/** DM au propriétaire. Aucune mention n'est résolue (`allowedMentions: { parse: [] }`). */
export class DiscordOwnerMessenger implements OwnerMessenger {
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
}
