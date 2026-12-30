import type {
  ChannelMessenger,
  EmbedMessage,
  PostedMessage,
} from '../../src/services/ChannelMessenger.js';

/** Garde les messages « envoyés », par salon ; `error` fait échouer chaque envoi et modification. */
export class FakeChannelMessenger implements ChannelMessenger {
  public readonly sent: { readonly channelId: string; readonly text: string }[] = [];
  /** Encadrés postés ; leur id (factice) est renvoyé par `post`. */
  public readonly posted: {
    readonly channelId: string;
    readonly messageId: string;
    readonly message: PostedMessage;
  }[] = [];
  public readonly edited: {
    readonly channelId: string;
    readonly messageId: string;
    readonly message: EmbedMessage;
  }[] = [];
  public error: Error | undefined;
  /** Réponse de `isPublic` : salon privé par défaut ; une erreur simule une permission illisible. */
  public visibility: boolean | Error = false;
  public readonly visibilityChecks: string[] = [];

  public send(channelId: string, text: string): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    this.sent.push({ channelId, text });
    return Promise.resolve();
  }

  public post(channelId: string, message: PostedMessage): Promise<string> {
    if (this.error) return Promise.reject(this.error);
    const messageId = String(900000000000000001n + BigInt(this.posted.length));
    this.posted.push({ channelId, messageId, message });
    return Promise.resolve(messageId);
  }

  public edit(channelId: string, messageId: string, message: EmbedMessage): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    this.edited.push({ channelId, messageId, message });
    return Promise.resolve();
  }

  public messageUrl(channelId: string, messageId: string): Promise<string> {
    return Promise.resolve(
      `https://discord.com/channels/400000000000000004/${channelId}/${messageId}`,
    );
  }

  public isPublic(channelId: string): Promise<boolean> {
    this.visibilityChecks.push(channelId);
    return this.visibility instanceof Error
      ? Promise.reject(this.visibility)
      : Promise.resolve(this.visibility);
  }
}
