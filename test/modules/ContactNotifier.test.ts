import type { Message } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { ContactNotifier } from '../../src/modules/ContactNotifier.js';
import {
  DiscordOwnerMessenger,
  type DmCapableClient,
  type OwnerMessenger,
} from '../../src/services/OwnerMessenger.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';

// Ids factices.
const CHANNEL_ID = '200000000000000002';
const WEBHOOK_ID = '300000000000000003';
const BOT_ID = '600000000000000006';
const SECRET_CONTENT = 'Personne Exemple, personne@example.com, 0600000000';

interface Fields {
  id?: string;
  channelId?: string;
  webhookId?: string | null;
  authorId?: string;
  content?: string;
}

function contactMessage(fields: Fields = {}): Message {
  return {
    id: fields.id ?? '500000000000000005',
    channelId: fields.channelId ?? CHANNEL_ID,
    webhookId: fields.webhookId === undefined ? WEBHOOK_ID : fields.webhookId,
    author: { id: fields.authorId ?? fields.webhookId ?? WEBHOOK_ID },
    client: { user: { id: BOT_ID } },
    content: fields.content ?? SECRET_CONTENT,
    embeds: [],
    url: 'https://discord.com/channels/400000000000000004/200000000000000002/500000000000000005',
    createdAt: new Date('2026-12-25T13:05:00Z'),
  } as unknown as Message;
}

function setup(messenger: OwnerMessenger = new FakeMessenger()) {
  const logger = new FakeLogger();
  const notifier = new ContactNotifier({
    messenger,
    config: { channelId: CHANNEL_ID, webhookId: WEBHOOK_ID },
    timezone: 'Europe/Paris',
    logger,
  });
  return { notifier, logger };
}

/** Aucune entrée de journal ne contient le contenu du message. */
function expectNoContentLogged(logger: FakeLogger): void {
  expect(JSON.stringify(logger.entries)).not.toContain('example.com');
}

describe('ContactNotifier', () => {
  it('transfère en DM un message du webhook attendu', async () => {
    const messenger = new FakeMessenger();
    const { notifier, logger } = setup(messenger);
    await notifier.events.messageCreate?.(contactMessage());
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('Nouveau message de contact');
    expect(messenger.sent[0]).toContain(SECRET_CONTENT);
    expect(messenger.sent[0]).toContain('/500000000000000005');
    expect(logger.entries).toEqual([]);
  });

  it('renvoie true quand relay() a transféré le message', async () => {
    const { notifier } = setup();
    expect(await notifier.relay(contactMessage())).toBe(true);
  });

  it.each([
    ['un autre salon', { channelId: '200000000000000099' }],
    ['un message d’utilisateur', { webhookId: null, authorId: '700000000000000007' }],
    ['le message du bot lui-même', { webhookId: null, authorId: BOT_ID }],
  ] satisfies [string, Fields][])('ignore %s sans journaliser', async (_label, fields) => {
    const messenger = new FakeMessenger();
    const { notifier, logger } = setup(messenger);
    expect(await notifier.relay(contactMessage(fields))).toBe(false);
    expect(messenger.sent).toEqual([]);
    expect(logger.entries).toEqual([]);
  });

  it('ignore un autre webhook et avertit une seule fois, avec l’id du message seulement', async () => {
    const messenger = new FakeMessenger();
    const { notifier, logger } = setup(messenger);
    const other = '300000000000000099';
    expect(
      await notifier.relay(contactMessage({ id: '500000000000000020', webhookId: other })),
    ).toBe(false);
    expect(
      await notifier.relay(contactMessage({ id: '500000000000000021', webhookId: other })),
    ).toBe(false);
    expect(messenger.sent).toEqual([]);
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        scope: undefined,
        message: "message d'un webhook inattendu dans le salon de contact",
        context: { messageId: '500000000000000020' },
      },
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain(other);
    expectNoContentLogged(logger);
  });

  it('n’avertit pas pour un autre salon ni pour un message d’utilisateur', async () => {
    const { notifier, logger } = setup();
    await notifier.relay(
      contactMessage({ channelId: '200000000000000099', webhookId: '300000000000000099' }),
    );
    await notifier.relay(contactMessage({ webhookId: null, authorId: '700000000000000007' }));
    expect(logger.entries).toEqual([]);
  });

  it('ignore un message du bot même s’il porte l’id du webhook', async () => {
    const messenger = new FakeMessenger();
    const { notifier } = setup(messenger);
    await notifier.relay(contactMessage({ authorId: BOT_ID }));
    expect(messenger.sent).toEqual([]);
  });

  it('n’envoie pas de DM vide et avertit une seule fois, avec l’id seulement', async () => {
    const messenger = new FakeMessenger();
    const { notifier, logger } = setup(messenger);
    await notifier.relay(contactMessage({ id: '500000000000000010', content: '' }));
    await notifier.relay(contactMessage({ id: '500000000000000011', content: '' }));
    expect(messenger.sent).toEqual([]);
    expect(logger.entries).toHaveLength(1);
    expect(logger.entries[0]?.level).toBe('warn');
    expect(logger.entries[0]?.context).toEqual({ messageId: '500000000000000010' });
  });

  it('journalise seulement l’id et le code quand le DM échoue', async () => {
    const failing: OwnerMessenger = {
      send: () =>
        Promise.reject(
          Object.assign(new Error(`Cannot send messages to this user: ${SECRET_CONTENT}`), {
            code: 50007,
          }),
        ),
    };
    const { notifier, logger } = setup(failing);
    expect(await notifier.relay(contactMessage())).toBe(false);
    expect(logger.entries).toHaveLength(1);
    expect(logger.entries[0]?.level).toBe('error');
    expect(logger.entries[0]?.context).toEqual({
      messageId: '500000000000000005',
      code: '50007',
    });
    expectNoContentLogged(logger);
  });

  it('journalise « inconnu » pour une erreur sans code', async () => {
    const { notifier, logger } = setup({ send: () => Promise.reject(new Error(SECRET_CONTENT)) });
    await notifier.relay(contactMessage());
    expect(logger.entries[0]?.context).toEqual({
      messageId: '500000000000000005',
      code: 'inconnu',
    });
    expectNoContentLogged(logger);
  });
});

describe('ContactNotifier avec DiscordOwnerMessenger (client simulé)', () => {
  const OWNER_ID = '100000000000000001';

  /** Client dont le DM échoue à l'envoi n° `failAt` (1 = premier), s'il est donné. */
  function dmClient(failAt?: number) {
    const sent: { content: string; allowedMentions: { parse: [] } }[] = [];
    const client: DmCapableClient = {
      users: {
        fetch: () =>
          Promise.resolve({
            send: (options) => {
              if (sent.length + 1 === failAt) {
                return Promise.reject(
                  Object.assign(new Error(`échec : ${options.content}`), { code: 50007 }),
                );
              }
              sent.push(options);
              return Promise.resolve();
            },
          }),
      },
    };
    return { client, sent };
  }

  // Exactement 2000 caractères, plus l'en-tête et le lien : le DM dépasse la limite.
  const LONG = ('personne@example.com ' + 'mot '.repeat(500)).slice(0, 2000);

  it('découpe un DM de plus de 2000 caractères en morceaux ≤ 2000, mentions neutralisées sur chacun', async () => {
    const { client, sent } = dmClient();
    const { notifier, logger } = setup(
      new DiscordOwnerMessenger({ client, ownerUserId: OWNER_ID }),
    );
    expect(LONG).toHaveLength(2000);
    expect(await notifier.relay(contactMessage({ content: LONG }))).toBe(true);
    // splitMessage coupe au dernier retour à la ligne : en-tête, contenu entier, lien.
    expect(sent.map((chunk) => chunk.content.length)).toEqual([expect.any(Number), 2000, 86]);
    expect(sent[1]?.content).toBe(LONG);
    for (const chunk of sent) {
      expect(chunk.content.length).toBeLessThanOrEqual(2000);
      expect(chunk.allowedMentions).toEqual({ parse: [] });
    }
    expect(logger.entries).toEqual([]);
  });

  it('renvoie false si le 2e morceau échoue, et ne journalise que l’id et le code', async () => {
    const { client, sent } = dmClient(2);
    const { notifier, logger } = setup(
      new DiscordOwnerMessenger({ client, ownerUserId: OWNER_ID }),
    );
    expect(await notifier.relay(contactMessage({ content: LONG }))).toBe(false);
    expect(sent).toHaveLength(1);
    expect(logger.entries).toHaveLength(1);
    expect(logger.entries[0]?.context).toEqual({
      messageId: '500000000000000005',
      code: '50007',
    });
    expectNoContentLogged(logger);
  });
});
