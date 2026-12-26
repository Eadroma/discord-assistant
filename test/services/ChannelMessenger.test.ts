import { PermissionFlagsBits, PermissionsBitField, type Channel } from 'discord.js';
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

const BOT_USER = { id: '100000000000000009' };
const { ViewChannel, SendMessages, SendMessagesInThreads } = PermissionFlagsBits;

interface ChannelOptions {
  readonly textBased?: boolean;
  readonly sendable?: boolean;
  /** Salon privé : aucune permission de serveur à vérifier. */
  readonly dm?: boolean;
  readonly thread?: boolean;
  /** Droits du bot dans le salon (par défaut : voir et écrire, y compris dans les fils). */
  readonly granted?: readonly bigint[];
  /** Erreur levée par l'envoi du morceau n° `index` (à partir de 0). */
  readonly failAt?: { readonly index: number; readonly error: Error };
}

/** Salon simulé : salon de serveur textuel où le bot peut écrire, sauf indication contraire. */
function fakeChannel(options: ChannelOptions = {}) {
  const sent: SentMessage[] = [];
  const permissionChecks: unknown[] = [];
  let attempts = 0;
  const channel = {
    isTextBased: () => options.textBased ?? true,
    isSendable: () => options.sendable ?? true,
    isDMBased: () => options.dm ?? false,
    isThread: () => options.thread ?? false,
    permissionsFor: (user: unknown) => {
      permissionChecks.push(user);
      return new PermissionsBitField([
        ...(options.granted ?? [ViewChannel, SendMessages, SendMessagesInThreads]),
      ]);
    },
    send: (message: SentMessage) => {
      const index = attempts++;
      if (options.failAt?.index === index) return Promise.reject(options.failAt.error);
      sent.push(message);
      return Promise.resolve({});
    },
  };
  return { channel, sent, permissionChecks, attempts: () => attempts };
}

/** FakeClient du socle, complété par `channels.fetch` et `user` (ce que lit DiscordChannelMessenger). */
class ChannelFakeClient extends FakeClient {
  public readonly fetchedChannels: string[] = [];
  public readonly channels: ChannelsClient['channels'];
  public readonly user: ChannelsClient['user'];

  public constructor(answer: () => Promise<unknown>, user: unknown = BOT_USER) {
    super();
    this.user = user as ChannelsClient['user'];
    this.channels = {
      fetch: (id: string) => {
        this.fetchedChannels.push(id);
        return answer();
      },
    } as unknown as ChannelsClient['channels'];
  }
}

function setup(answer: () => Promise<unknown>, user?: unknown) {
  const client = new ChannelFakeClient(answer, user);
  return { client, messenger: new DiscordChannelMessenger({ client }) };
}

function withChannel(channel: unknown, user?: unknown) {
  return setup(() => Promise.resolve(channel as Channel), user);
}

const discordError = (code: number) =>
  Object.assign(new Error(`Discord ${String(code)} ${CHANNEL_ID}`), { code });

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

describe('DiscordChannelMessenger : droits et erreurs d’envoi', () => {
  it('vérifie les droits du bot (voir et écrire) avant d’envoyer', async () => {
    const { channel, sent, permissionChecks } = fakeChannel({
      granted: [ViewChannel, SendMessages],
    });
    const { messenger } = withChannel(channel);
    await messenger.send(CHANNEL_ID, 'x');
    expect(permissionChecks).toEqual([BOT_USER]);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['sans SendMessages', { granted: [ViewChannel] }],
    ['sans ViewChannel', { granted: [SendMessages] }],
    ['fil sans SendMessagesInThreads', { thread: true, granted: [ViewChannel, SendMessages] }],
  ] as const)('salon %s : InvalidChannelError, aucun appel à send', async (_label, options) => {
    const fake = fakeChannel(options);
    const { messenger } = withChannel(fake.channel);
    await expect(messenger.send(CHANNEL_ID, 'a'.repeat(4500))).rejects.toBeInstanceOf(
      InvalidChannelError,
    );
    expect(fake.attempts()).toBe(0);
  });

  it('accepte un fil avec SendMessagesInThreads, même sans SendMessages', async () => {
    const fake = fakeChannel({ thread: true, granted: [ViewChannel, SendMessagesInThreads] });
    await withChannel(fake.channel).messenger.send(CHANNEL_ID, 'x');
    expect(fake.sent).toHaveLength(1);
  });

  it('ne vérifie pas de permission de serveur dans un salon privé', async () => {
    const fake = fakeChannel({ dm: true, granted: [] });
    await withChannel(fake.channel).messenger.send(CHANNEL_ID, 'x');
    expect(fake.permissionChecks).toEqual([]);
    expect(fake.sent).toHaveLength(1);
  });

  it('refuse un salon de serveur si le client n’est pas connecté (user null)', async () => {
    const fake = fakeChannel();
    const { messenger } = withChannel(fake.channel, null);
    await expect(messenger.send(CHANNEL_ID, 'x')).rejects.toBeInstanceOf(InvalidChannelError);
    expect(fake.attempts()).toBe(0);
  });

  it.each([50013, 50001, 50083, 10003])(
    'traduit l’erreur %i levée par send en salon-invalide, sans son message',
    async (code) => {
      const fake = fakeChannel({ failAt: { index: 0, error: discordError(code) } });
      const error = await withChannel(fake.channel)
        .messenger.send(CHANNEL_ID, 'x')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidChannelError);
      expect((error as Error).message).toBe('salon invalide');
      expect((error as Error).cause).toBeUndefined();
    },
  );

  it('propage telle quelle une autre erreur de send (limite de débit)', async () => {
    const rateLimited = Object.assign(new Error('rate limited'), { code: 'RateLimited' });
    const fake = fakeChannel({ failAt: { index: 0, error: rateLimited } });
    await expect(withChannel(fake.channel).messenger.send(CHANNEL_ID, 'x')).rejects.toBe(
      rateLimited,
    );
  });

  it('message partiel : si le 2e morceau échoue, le 1er reste publié, le 3e ne part pas', async () => {
    const fake = fakeChannel({ failAt: { index: 1, error: discordError(50013) } });
    const text = 'a'.repeat(2000) + 'b'.repeat(2000) + 'c'.repeat(500);
    await expect(withChannel(fake.channel).messenger.send(CHANNEL_ID, text)).rejects.toBeInstanceOf(
      InvalidChannelError,
    );
    expect(fake.sent.map((m) => m.content[0])).toEqual(['a']);
    expect(fake.attempts()).toBe(2);
  });

  it('contrôle l’id avant de regarder si le texte est vide', async () => {
    const { client, messenger } = withChannel(fakeChannel().channel);
    await expect(messenger.send('pas-un-id', '')).rejects.toMatchObject({ code: 'salon-invalide' });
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
