import type { ChannelMessenger } from '../../src/services/ChannelMessenger.js';

/** Garde les messages « envoyés », par salon ; `error` fait échouer chaque envoi. */
export class FakeChannelMessenger implements ChannelMessenger {
  public readonly sent: { readonly channelId: string; readonly text: string }[] = [];
  public error: Error | undefined;
  /** Réponse de `isPublic` : salon privé par défaut ; une erreur simule une permission illisible. */
  public visibility: boolean | Error = false;
  public readonly visibilityChecks: string[] = [];

  public send(channelId: string, text: string): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    this.sent.push({ channelId, text });
    return Promise.resolve();
  }

  public isPublic(channelId: string): Promise<boolean> {
    this.visibilityChecks.push(channelId);
    return this.visibility instanceof Error
      ? Promise.reject(this.visibility)
      : Promise.resolve(this.visibility);
  }
}
