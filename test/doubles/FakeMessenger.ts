import type {
  EmbedMessenger,
  OwnerEmbed,
  OwnerMessenger,
} from '../../src/services/OwnerMessenger.js';

/** Garde les messages « envoyés » au propriétaire : textes dans `sent`, embeds dans `embeds`. */
export class FakeMessenger implements OwnerMessenger, EmbedMessenger {
  public readonly sent: string[] = [];
  public readonly embeds: { content: string; embed: OwnerEmbed }[] = [];

  public send(text: string): Promise<void> {
    this.sent.push(text);
    return Promise.resolve();
  }

  public sendEmbed(content: string, embed: OwnerEmbed): Promise<void> {
    this.embeds.push({ content, embed });
    return Promise.resolve();
  }
}
