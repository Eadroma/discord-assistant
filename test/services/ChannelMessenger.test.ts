import type { Channel } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  DiscordChannelMessenger,
  InvalidChannelError,
  type ChannelsClient,
} from '../../src/services/ChannelMessenger.js';
import { FakeChannelMessenger } from '../doubles/FakeChannelMessenger.js';
import { FakeClient } from '../doubles/FakeClient.js';

// Ids factices.
const CHANNEL_ID = '200000000000000002';

interface SentMessage {
  readonly content: string;
  readonly allowedMentions: { readonly parse: readonly string[] };
}

/** Salon simulé : textuel et où l'on peut écrire, sauf indication contraire. */
function fakeChannel(options: { textBased?: boolean; sendable?: boolean } = {}) {
  const sent: SentMessage[] = [];
  const channel = {
    isTextBased: () => options.textBased ?? true,
    isSendable: () => options.sendable ?? true,
    send: (message: SentMessage) => {
      sent.push(message);
      return Promise.resolve({});
    },
  };
  return { channel, sent };
}

/** FakeClient du socle, complété par `channels.fetch` (ce que lit DiscordChannelMessenger). */
class ChannelFakeClient extends FakeClient {
  public readonly fetchedChannels: string[] = [];
  public readonly channels: ChannelsClient['channels'];

  public constructor(answer: () => Promise<unknown>) {
    super();
    this.channels = {
      fetch: (id: string) => {
        this.fetchedChannels.push(id);
        return answer();
      },
    } as unknown as ChannelsClient['channels'];
  }
}

function setup(answer: () => Promise<unknown>) {
  const client = new ChannelFakeClient(answer);
  return { client, messenger: new DiscordChannelMessenger({ client }) };
}

function withChannel(channel: unknown) {
  return setup(() => Promise.resolve(channel as Channel));
}

describe('DiscordChannelMessenger', () => {
  it('écrit dans le salon demandé', async () => {
    const { channel, sent } = fakeChannel();
    const { client, messenger } = withChannel(channel);
    await messenger.send(CHANNEL_ID, 'Bonjour');
    expect(client.fetchedChannels).toEqual([CHANNEL_ID]);
    expect(sent).toEqual([{ content: 'Bonjour', allowedMentions: { parse: [] } }]);
  });

  it('neutralise les mentions : aucune n’est résolue', async () => {
    const { channel, sent } = fakeChannel();
    const { messenger } = withChannel(channel);
    await messenger.send(
      CHANNEL_ID,
      '@everyone @here <@100000000000000001> <@&300000000000000003>',
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.allowedMentions).toEqual({ parse: [] });
  });

  it('découpe un texte de 4500 caractères en 3 messages, dans l’ordre', async () => {
    const { channel, sent } = fakeChannel();
    const { messenger } = withChannel(channel);
    const text = 'a'.repeat(2000) + 'b'.repeat(2000) + 'c'.repeat(500);
    await messenger.send(CHANNEL_ID, text);
    expect(sent.map((m) => m.content.length)).toEqual([2000, 2000, 500]);
    expect(sent.map((m) => m.content[0])).toEqual(['a', 'b', 'c']);
    expect(sent.every((m) => m.allowedMentions.parse.length === 0)).toBe(true);
  });

  it("n'appelle pas Discord pour un texte vide ou fait d'espaces", async () => {
    const { channel, sent } = fakeChannel();
    const { client, messenger } = withChannel(channel);
    await messenger.send(CHANNEL_ID, '');
    await messenger.send(CHANNEL_ID, '  \n ');
    expect(client.fetchedChannels).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    ['introuvable', null],
    ['non textuel', fakeChannel({ textBased: false }).channel],
    ['où l’on ne peut pas écrire', fakeChannel({ sendable: false }).channel],
  ])('rejette un salon %s avec le seul code salon-invalide', async (_label, channel) => {
    const { messenger } = withChannel(channel);
    const error = await messenger.send(CHANNEL_ID, 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidChannelError);
    expect(error).toMatchObject({ code: 'salon-invalide', message: 'salon invalide' });
    expect((error as Error).message).not.toContain(CHANNEL_ID);
    expect((error as Error).cause).toBeUndefined();
  });

  it.each([10003, 50001])(
    'traduit l’erreur Discord %i en salon-invalide, sans son message',
    async (code) => {
      const { messenger } = setup(() =>
        Promise.reject(Object.assign(new Error(`Unknown Channel ${CHANNEL_ID}`), { code })),
      );
      const error = await messenger.send(CHANNEL_ID, 'x').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidChannelError);
      expect((error as Error).message).toBe('salon invalide');
      expect((error as Error).cause).toBeUndefined();
    },
  );

  it('propage une autre erreur (réseau, limite de débit) telle quelle', async () => {
    const network = Object.assign(new Error('réseau'), { code: 'ECONNRESET' });
    const { messenger } = setup(() => Promise.reject(network));
    await expect(messenger.send(CHANNEL_ID, 'x')).rejects.toBe(network);
  });

  it('rejette un id de salon mal formé sans appeler Discord', async () => {
    const { client, messenger } = withChannel(fakeChannel().channel);
    await expect(messenger.send('../autre', 'x')).rejects.toMatchObject({ code: 'salon-invalide' });
    expect(client.fetchedChannels).toEqual([]);
  });
});

describe('FakeChannelMessenger', () => {
  it('garde les envois par salon, ou échoue avec error', async () => {
    const fake = new FakeChannelMessenger();
    await fake.send(CHANNEL_ID, 'a');
    expect(fake.sent).toEqual([{ channelId: CHANNEL_ID, text: 'a' }]);
    fake.error = new InvalidChannelError();
    await expect(fake.send(CHANNEL_ID, 'b')).rejects.toMatchObject({ code: 'salon-invalide' });
    expect(fake.sent).toHaveLength(1);
  });
});
