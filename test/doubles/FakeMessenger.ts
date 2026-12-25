import type { OwnerMessenger } from '../../src/services/OwnerMessenger.js';

/** Garde les messages « envoyés » au propriétaire. */
export class FakeMessenger implements OwnerMessenger {
  public readonly sent: string[] = [];

  public send(text: string): Promise<void> {
    this.sent.push(text);
    return Promise.resolve();
  }
}
