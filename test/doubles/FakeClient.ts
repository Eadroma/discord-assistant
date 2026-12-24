import type { Message } from 'discord.js';
import type { BotClient } from '../../src/core/Bot.js';

/** Double du client discord.js : enregistre les abonnements et permet d'émettre des événements. */
export class FakeClient implements BotClient {
  public readonly messageListeners: ((message: Message) => void)[] = [];
  public readonly readyListeners: (() => void)[] = [];
  public readonly calls: string[] = [];
  public loginToken: string | undefined;
  public loginError: Error | undefined;

  public on(event: 'messageCreate', listener: (message: Message) => void): this {
    this.calls.push(`on:${event}`);
    this.messageListeners.push(listener);
    return this;
  }

  public once(event: 'clientReady', listener: () => void): this {
    this.calls.push(`once:${event}`);
    this.readyListeners.push(listener);
    return this;
  }

  public login(token: string): Promise<string> {
    this.calls.push('login');
    this.loginToken = token;
    return this.loginError ? Promise.reject(this.loginError) : Promise.resolve(token);
  }

  public destroy(): Promise<void> {
    this.calls.push('destroy');
    return Promise.resolve();
  }

  public emitMessage(message: Message): void {
    for (const listener of this.messageListeners) listener(message);
  }

  public emitReady(): void {
    for (const listener of this.readyListeners) listener();
  }
}

/** Faux message : seules les propriétés lues par les tests existent. */
export function fakeMessage(fields: { id: string; content?: string }): Message {
  return { content: '', ...fields } as unknown as Message;
}
