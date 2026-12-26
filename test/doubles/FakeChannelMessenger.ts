import type { ChannelMessenger } from '../../src/services/ChannelMessenger.js';

/** Garde les messages « envoyés », par salon ; `error` fait échouer chaque envoi. */
export class FakeChannelMessenger implements ChannelMessenger {
  public readonly sent: { readonly channelId: string; readonly text: string }[] = [];
  public error: Error | undefined;

  public send(channelId: string, text: string): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    this.sent.push({ channelId, text });
    return Promise.resolve();
  }
}
