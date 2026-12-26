import { SnowflakeUtil, type Message } from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  CATCH_UP_LIMIT,
  ContactNotifier,
  EMPTY_MESSAGE_TEXT,
  FAILED_MESSAGE_TEXT,
  LAST_CONTACT_MESSAGE_KEY,
  MORE_MESSAGES_TEXT,
  type ContactHistory,
} from '../../src/modules/ContactNotifier.js';
import { DailyCounters } from '../../src/services/DailyCounters.js';
import {
  DiscordOwnerMessenger,
  type DmCapableClient,
  type OwnerMessenger,
} from '../../src/services/OwnerMessenger.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

// Ids factices.
const CHANNEL_ID = '200000000000000002';
const WEBHOOK_ID = '300000000000000003';
const BOT_ID = '600000000000000006';
const GUILD_ID = '400000000000000004';
const SECRET_CONTENT = 'Personne Exemple, personne@example.com, 0600000000';

interface Fields {
  id?: string;
  channelId?: string;
  webhookId?: string | null;
  authorId?: string;
  content?: string;
  createdAt?: Date;
}

function contactMessage(fields: Fields = {}): Message {
  return {
    id: fields.id ?? '500000000000000005',
    channelId: fields.channelId ?? CHANNEL_ID,
    guildId: GUILD_ID,
    webhookId: fields.webhookId === undefined ? WEBHOOK_ID : fields.webhookId,
    author: { id: fields.authorId ?? fields.webhookId ?? WEBHOOK_ID },
    client: { user: { id: BOT_ID } },
    content: fields.content ?? SECRET_CONTENT,
    embeds: [],
    url: 'https://discord.com/channels/400000000000000004/200000000000000002/500000000000000005',
    createdAt: fields.createdAt ?? new Date('2026-12-25T13:05:00Z'),
  } as unknown as Message;
}

/** Historique simulé : `pages` donne la réponse à chaque appel, `calls` garde les options reçues. */
class FakeHistory implements ContactHistory {
  public readonly calls: { after?: string; limit: number }[] = [];
  public constructor(
    private readonly respond: (options: {
      readonly after?: string;
      readonly limit: number;
    }) => readonly Message[] | Promise<readonly Message[]> = () => [],
  ) {}

  public fetch(options: { readonly after?: string; readonly limit: number }) {
    this.calls.push({ ...options });
    return Promise.resolve(this.respond(options));
  }
}

function setup(
  messenger: OwnerMessenger = new FakeMessenger(),
  state = new InMemoryStateStore(),
  history: ContactHistory = new FakeHistory(),
) {
  const logger = new FakeLogger();
  const notifier = new ContactNotifier({
    messenger,
    config: { channelId: CHANNEL_ID, webhookId: WEBHOOK_ID },
    timezone: 'Europe/Paris',
    logger,
    state,
    history,
  });
  return { notifier, logger, state };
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

  it('message sans texte : DM court avec le lien, et avertit une seule fois, avec l’id seulement', async () => {
    const messenger = new FakeMessenger();
    const { notifier, logger } = setup(messenger);
    expect(await notifier.relay(contactMessage({ id: '500000000000000010', content: '' }))).toBe(
      true,
    );
    await notifier.relay(contactMessage({ id: '500000000000000011', content: '' }));
    const url = contactMessage().url;
    expect(messenger.sent).toEqual([
      `${EMPTY_MESSAGE_TEXT} : ${url}`,
      `${EMPTY_MESSAGE_TEXT} : ${url}`,
    ]);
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

  it('journalise « inconnu » pour un code refusé par le filtre de Logger', async () => {
    const fakeToken = `ghp_${'x'.repeat(36)}`;
    const { notifier, logger } = setup({
      send: () => Promise.reject(Object.assign(new Error('x'), { code: fakeToken })),
    });
    await notifier.relay(contactMessage());
    expect(logger.entries[0]?.context).toEqual({
      messageId: '500000000000000005',
      code: 'inconnu',
    });
    expect(JSON.stringify(logger.entries)).not.toContain(fakeToken);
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

/** Message de contact d'id `id`, dont le contenu porte l'id (pour vérifier l'ordre des DM). */
function numbered(id: string): Message {
  return contactMessage({ id, content: `${SECRET_CONTENT} n°${id}` });
}

/** Ids des messages transférés, dans l'ordre des DM. */
function relayedIds(messenger: FakeMessenger): string[] {
  return messenger.sent.flatMap((text) => /n°(\d+)/.exec(text)?.[1] ?? []);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const LAST_ID = '500000000000000100';

describe('ContactNotifier : état', () => {
  it('enregistre l’id après un transfert réussi en direct, pas après un message ignoré', async () => {
    const { notifier, state } = setup();
    await notifier.events.messageCreate?.(contactMessage({ id: '500000000000000101' }));
    await notifier.events.messageCreate?.(
      contactMessage({ id: '500000000000000102', webhookId: null, authorId: '700000000000000007' }),
    );
    await notifier.events.messageCreate?.(
      contactMessage({ id: '500000000000000103', channelId: '200000000000000099' }),
    );
    expect(state.writes).toEqual([[LAST_CONTACT_MESSAGE_KEY, '500000000000000101']]);
  });

  it('n’enregistre rien après un échec total du DM', async () => {
    const { notifier, state } = setup({ send: () => Promise.reject(new Error('échec')) });
    await notifier.events.messageCreate?.(contactMessage());
    expect(state.writes).toEqual([]);
  });

  it('ne garde dans l’état que l’id, jamais le contenu', async () => {
    const { notifier, state } = setup();
    await notifier.events.messageCreate?.(contactMessage());
    expect(JSON.stringify([...state.values])).not.toContain('example.com');
    expect([...state.values.keys()]).toEqual([LAST_CONTACT_MESSAGE_KEY]);
  });

  it('journalise seulement l’id et le code si l’état ne peut pas être écrit', async () => {
    const state = new InMemoryStateStore();
    state.set = () => Promise.reject(Object.assign(new Error('/chemin'), { code: 'EACCES' }));
    const messenger = new FakeMessenger();
    const { notifier, logger } = setup(messenger, state);
    await notifier.events.messageCreate?.(contactMessage());
    expect(messenger.sent).toHaveLength(1);
    expect(logger.entries.map((e) => e.context)).toEqual([
      { messageId: '500000000000000005', code: 'EACCES' },
    ]);
  });
});

describe('ContactNotifier : rattrapage', () => {
  it('transfère les messages manqués du plus ancien au plus récent (snowflakes en BigInt)', async () => {
    const messenger = new FakeMessenger();
    // 17 chiffres < 18 chiffres : l'ordre des chaînes serait faux.
    const after = '99999999999999990';
    const ids = ['100000000000000002', '99999999999999999', '100000000000000001'];
    const history = new FakeHistory(() => ids.map(numbered));
    const { notifier, state, logger } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: after }),
      history,
    );
    await notifier.events.ready?.();
    expect(history.calls).toEqual([{ after, limit: CATCH_UP_LIMIT }]);
    expect(relayedIds(messenger)).toEqual([
      '99999999999999999',
      '100000000000000001',
      '100000000000000002',
    ]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('100000000000000002');
    expect(logger.byLevel('info').at(-1)?.context).toEqual({ messages: 3 });
    expectNoContentLogged(logger);
  });

  it('ne transfère que le webhook attendu, et dépasse les messages ignorés', async () => {
    const messenger = new FakeMessenger();
    const history = new FakeHistory(() => [
      numbered('500000000000000101'),
      contactMessage({ id: '500000000000000102', webhookId: null, authorId: '700000000000000007' }),
    ]);
    const { notifier, state } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    await notifier.events.ready?.();
    expect(relayedIds(messenger)).toEqual(['500000000000000101']);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('500000000000000102');
  });

  it('premier démarrage : ne rattrape rien et enregistre le dernier message existant', async () => {
    const messenger = new FakeMessenger();
    const history = new FakeHistory(() => [numbered('500000000000000050')]);
    const { notifier, state, logger } = setup(messenger, new InMemoryStateStore(), history);
    await notifier.events.ready?.();
    expect(history.calls).toEqual([{ limit: 1 }]);
    expect(messenger.sent).toEqual([]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('500000000000000050');
    expectNoContentLogged(logger);
  });

  it('premier démarrage dans un salon vide : l’instant présent devient le point de départ', async () => {
    const before = Date.now();
    const { notifier, state } = setup(new FakeMessenger(), new InMemoryStateStore());
    await notifier.events.ready?.();
    const saved = state.values.get(LAST_CONTACT_MESSAGE_KEY) ?? '';
    expect(saved).toMatch(/^\d{17,20}$/);
    const at = SnowflakeUtil.timestampFrom(saved);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());

    // Un message posté pendant une coupure, avant le premier message du salon, est rattrapé.
    const missed = numbered(String(SnowflakeUtil.generate({ timestamp: at + 1000 })));
    const messenger = new FakeMessenger();
    const history = new FakeHistory(({ after }) => (after === saved ? [missed] : []));
    const restarted = setup(messenger, state, history);
    await restarted.notifier.events.ready?.();
    expect(relayedIds(messenger)).toEqual([missed.id]);
  });

  it.each([
    ['un id invalide', new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: '{corrompu' })],
    [
      'un état illisible',
      Object.assign(new InMemoryStateStore(), {
        get: () => Promise.reject(Object.assign(new Error('x'), { code: 'EISDIR' })),
      }),
    ],
  ])('%s : avertit puis se comporte comme au premier démarrage', async (_label, state) => {
    const messenger = new FakeMessenger();
    const history = new FakeHistory(() => [numbered('500000000000000050')]);
    const { notifier, logger } = setup(messenger, state, history);
    await notifier.events.ready?.();
    expect(logger.byLevel('warn')).toHaveLength(1);
    expect(history.calls).toEqual([{ limit: 1 }]);
    expect(messenger.sent).toEqual([]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('500000000000000050');
  });

  it('plus de 100 messages : transfère les 100 plus anciens puis signale les autres', async () => {
    const messenger = new FakeMessenger();
    const page = Array.from({ length: CATCH_UP_LIMIT }, (_, i) =>
      numbered(String(500000000000000101n + BigInt(i))),
    );
    const newest = page.at(-1)?.id ?? '';
    const history = new FakeHistory(({ after }) =>
      after === LAST_ID ? [...page].reverse() : [numbered('500000000000000999')],
    );
    const { notifier, state } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    await notifier.events.ready?.();
    expect(history.calls).toEqual([
      { after: LAST_ID, limit: CATCH_UP_LIMIT },
      { after: newest, limit: 1 },
    ]);
    expect(relayedIds(messenger)).toEqual(page.map((m) => m.id));
    expect(messenger.sent).toHaveLength(CATCH_UP_LIMIT + 1);
    expect(messenger.sent.at(-1)).toBe(
      `${MORE_MESSAGES_TEXT} : https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}`,
    );
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(newest);
  });

  it('exactement 100 messages : pas de DM « autres messages »', async () => {
    const messenger = new FakeMessenger();
    const page = Array.from({ length: CATCH_UP_LIMIT }, (_, i) =>
      numbered(String(500000000000000101n + BigInt(i))),
    );
    const history = new FakeHistory(({ after }) => (after === LAST_ID ? page : []));
    const { notifier } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    await notifier.events.ready?.();
    expect(messenger.sent).toHaveLength(CATCH_UP_LIMIT);
  });

  it('un message reçu en direct pendant le rattrapage n’est pas transféré deux fois', async () => {
    const messenger = new FakeMessenger();
    const page = deferred<readonly Message[]>();
    const history = new FakeHistory(() => page.promise);
    const { notifier, state } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    const ready = notifier.events.ready?.();
    // Arrivent pendant le fetch : le premier est aussi dans l'historique, le second non.
    const live1 = notifier.events.messageCreate?.(numbered('500000000000000102'));
    const live2 = notifier.events.messageCreate?.(numbered('500000000000000103'));
    page.resolve([numbered('500000000000000102'), numbered('500000000000000101')]);
    await Promise.all([ready, live1, live2]);
    expect(relayedIds(messenger)).toEqual([
      '500000000000000101',
      '500000000000000102',
      '500000000000000103',
    ]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('500000000000000103');
  });

  it('premier démarrage : un message reçu en direct pendant la lecture du point de départ est transféré', async () => {
    const messenger = new FakeMessenger();
    const page = deferred<readonly Message[]>();
    const { notifier, state } = setup(
      messenger,
      new InMemoryStateStore(),
      new FakeHistory(() => page.promise),
    );
    const ready = notifier.events.ready?.();
    const live = notifier.events.messageCreate?.(numbered('500000000000000102'));
    page.resolve([numbered('500000000000000102')]);
    await Promise.all([ready, live]);
    expect(relayedIds(messenger)).toEqual(['500000000000000102']);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('500000000000000102');
  });

  it('échec partiel : marqué traité ; échec total : rattrapage interrompu, message à renvoyer', async () => {
    const sent: string[] = [];
    let calls = 0;
    // 1er message : premier morceau parti, deuxième en échec. 2e message : échec total.
    const messenger: OwnerMessenger = {
      send: (text) => {
        calls++;
        if (calls >= 2) return Promise.reject(Object.assign(new Error(text), { code: 50007 }));
        sent.push(text);
        return Promise.resolve();
      },
    };
    const long = contactMessage({
      id: '500000000000000101',
      content: 'personne@example.com ' + 'mot '.repeat(600),
    });
    const history = new FakeHistory(() => [
      long,
      numbered('500000000000000102'),
      numbered('500000000000000103'),
    ]);
    const { notifier, state, logger } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    await notifier.events.ready?.();
    expect(sent).toHaveLength(1);
    // 2 morceaux du 1er message, le 2e message, puis le DM d'alerte (lui aussi en échec).
    expect(calls).toBe(4);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe('500000000000000101');
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { messageId: '500000000000000102' },
      { code: '50007' },
    ]);
    expectNoContentLogged(logger);
  });

  it('journalise seulement le code si l’historique ne peut pas être lu', async () => {
    const history = new FakeHistory(() =>
      Promise.reject(Object.assign(new Error(SECRET_CONTENT), { code: 50001 })),
    );
    const { notifier, logger } = setup(
      new FakeMessenger(),
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    await expect(notifier.events.ready?.()).resolves.toBeUndefined();
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([{ code: '50001' }]);
    expectNoContentLogged(logger);
  });

  it('s’arrête après stop()', async () => {
    const messenger = new FakeMessenger();
    const page = deferred<readonly Message[]>();
    const { notifier } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      new FakeHistory(() => page.promise),
    );
    const ready = notifier.events.ready?.();
    await notifier.stop();
    page.resolve([numbered('500000000000000101')]);
    await ready;
    expect(messenger.sent).toEqual([]);
  });
});

describe('ContactNotifier : trou après un échec total', () => {
  /** Messager dont l'envoi échoue pour les messages dont l'id est dans `failing`. */
  class FlakyMessenger implements OwnerMessenger {
    public readonly sent: string[] = [];
    public readonly failing = new Set<string>();

    public send(text: string): Promise<void> {
      const id = /n°(\d+)/.exec(text)?.[1];
      if (id !== undefined && this.failing.has(id)) {
        return Promise.reject(Object.assign(new Error(text), { code: 50007 }));
      }
      this.sent.push(text);
      return Promise.resolve();
    }
  }

  /** Salon simulé : `fetch` renvoie ses messages postérieurs à `after`, ou le plus récent. */
  function channel(messages: Message[]) {
    return new FakeHistory(({ after, limit }) =>
      after === undefined
        ? messages.slice(-limit)
        : messages.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, limit),
    );
  }

  const alerts = (messenger: FlakyMessenger) =>
    messenger.sent.filter((text) => text.startsWith(FAILED_MESSAGE_TEXT));
  const relayed = (messenger: FlakyMessenger) =>
    messenger.sent.flatMap((text) => /n°(\d+)/.exec(text)?.[1] ?? []);

  const M = numbered('500000000000000101');
  const N = numbered('500000000000000102');
  const O = numbered('500000000000000103');

  it('en direct : M en échec puis N, M repart avant N, une seule fois chacun', async () => {
    const messenger = new FlakyMessenger();
    const messages: Message[] = [];
    const history = channel(messages);
    const { notifier, state, logger } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      history,
    );
    await notifier.events.ready?.();

    messenger.failing.add(M.id);
    messages.push(M);
    await notifier.events.messageCreate?.(M);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(LAST_ID);
    expect(alerts(messenger)).toEqual([
      `${FAILED_MESSAGE_TEXT} : https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}`,
    ]);

    messenger.failing.clear();
    messages.push(N);
    await notifier.events.messageCreate?.(N);
    expect(relayed(messenger)).toEqual([M.id, N.id]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(N.id);

    // Trou refermé : O est livré seul, sans relire l'historique.
    const fetches = history.calls.length;
    messages.push(O);
    await notifier.events.messageCreate?.(O);
    expect(history.calls).toHaveLength(fetches);
    expect(relayed(messenger)).toEqual([M.id, N.id, O.id]);
    expect(alerts(messenger)).toHaveLength(1);
    expectNoContentLogged(logger);
  });

  it('rattrapage interrompu puis messages en direct : M puis N puis O, une seule alerte', async () => {
    const messenger = new FlakyMessenger();
    const messages: Message[] = [M];
    const { notifier, state, logger } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      channel(messages),
    );
    messenger.failing.add(M.id);
    await notifier.events.ready?.();
    expect(relayed(messenger)).toEqual([]);

    // M échoue encore : N n'est pas livré seul, et pas de deuxième alerte.
    messages.push(N);
    await notifier.events.messageCreate?.(N);
    expect(relayed(messenger)).toEqual([]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(LAST_ID);

    messenger.failing.clear();
    messages.push(O);
    await notifier.events.messageCreate?.(O);
    expect(relayed(messenger)).toEqual([M.id, N.id, O.id]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(O.id);
    expect(alerts(messenger)).toHaveLength(1);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([{ messageId: M.id }]);
    expectNoContentLogged(logger);
  });

  it('un message sans texte ne bloque pas : il part avec son lien, puis les suivants, dans l’ordre', async () => {
    const messenger = new FlakyMessenger();
    const E = contactMessage({ id: '500000000000000101', content: '' });
    const messages: Message[] = [E, numbered('500000000000000102')];
    const { notifier, state } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      channel(messages),
    );
    await notifier.events.ready?.();
    messages.push(O);
    await notifier.events.messageCreate?.(O);
    expect(messenger.sent).toEqual([
      `${EMPTY_MESSAGE_TEXT} : ${E.url}`,
      expect.stringContaining('n°500000000000000102'),
      expect.stringContaining(`n°${O.id}`),
    ]);
    expect(alerts(messenger)).toEqual([]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(O.id);
  });

  it('trou suivi de plus de 100 messages : le message déclencheur est transféré', async () => {
    const messenger = new FlakyMessenger();
    const messages: Message[] = [];
    const { notifier, state } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      channel(messages),
    );
    await notifier.events.ready?.();
    messenger.failing.add(M.id);
    messages.push(M);
    await notifier.events.messageCreate?.(M);
    messenger.failing.clear();

    // 100 messages arrivés sans événement (gateway coupée), puis le déclencheur.
    for (let i = 0; i < CATCH_UP_LIMIT; i++) {
      messages.push(numbered(String(500000000000000200n + BigInt(i))));
    }
    const trigger = numbered('500000000000000900');
    messages.push(trigger);
    await notifier.events.messageCreate?.(trigger);

    const ids = relayed(messenger);
    expect(ids).toHaveLength(CATCH_UP_LIMIT + 1);
    expect(ids.slice(0, 2)).toEqual([M.id, '500000000000000200']);
    expect(ids.at(-1)).toBe(trigger.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(messenger.sent.some((text) => text.startsWith(MORE_MESSAGES_TEXT))).toBe(true);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(trigger.id);
  });

  it('panne DM durable : une seule alerte et une seule tentative par message reçu', async () => {
    let attempts = 0;
    const messenger: OwnerMessenger = {
      send: () => {
        attempts++;
        return Promise.reject(Object.assign(new Error('panne'), { code: 50007 }));
      },
    };
    const messages: Message[] = [];
    const { notifier, state, logger } = setup(
      messenger,
      new InMemoryStateStore({ [LAST_CONTACT_MESSAGE_KEY]: LAST_ID }),
      channel(messages),
    );
    await notifier.events.ready?.();
    for (const message of [M, N, O]) {
      messages.push(message);
      await notifier.events.messageCreate?.(message);
    }
    // M (1) + alerte (1), puis pour N et O une seule nouvelle tentative chacun (M, toujours en tête).
    expect(attempts).toBe(4);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { messageId: M.id },
      { code: '50007' },
    ]);
    expect(state.values.get(LAST_CONTACT_MESSAGE_KEY)).toBe(LAST_ID);
    expectNoContentLogged(logger);
  });
});

describe('ContactNotifier : compteur du bilan de la semaine', () => {
  function counted(messenger: OwnerMessenger = new FakeMessenger()) {
    const state = new InMemoryStateStore();
    const counters = new DailyCounters(state);
    const logger = new FakeLogger();
    const notifier = new ContactNotifier({
      messenger,
      config: { channelId: CHANNEL_ID, webhookId: WEBHOOK_ID },
      timezone: 'Europe/Paris',
      logger,
      state,
      history: new FakeHistory(),
      counters,
    });
    return { notifier, counters, state, logger };
  }

  it('+1 par message transféré, le jour où il a été posté (fuseau TZ)', async () => {
    const { notifier, counters } = counted();
    await notifier.relay(contactMessage({ id: '500000000000000005' }));
    // 23:30 UTC le 25 = 00:30 le 26 à Paris.
    await notifier.relay(
      contactMessage({ id: '500000000000000006', createdAt: new Date('2026-12-25T23:30:00Z') }),
    );
    expect(await counters.sum(['2026-12-25'], 'contacts')).toEqual({ contacts: 1 });
    expect(await counters.sum(['2026-12-26'], 'contacts')).toEqual({ contacts: 1 });
  });

  it('message ignoré ou DM en échec total : rien n’est compté', async () => {
    const failing: OwnerMessenger = { send: () => Promise.reject(new Error('DM')) };
    const { notifier, counters } = counted(failing);
    await notifier.relay(contactMessage());
    const other = counted();
    await other.notifier.relay(contactMessage({ webhookId: '300000000000000009' }));
    expect(await counters.sum(['2026-12-25'], '')).toEqual({});
    expect(await other.counters.sum(['2026-12-25'], '')).toEqual({});
  });

  it('le store ne garde qu’un nombre : jamais le contenu du message', async () => {
    const { notifier, state, logger } = counted();
    await notifier.relay(contactMessage());
    expect(state.values.get('weekly:2026-12-25')).toBe(JSON.stringify({ contacts: 1 }));
    expect(JSON.stringify([...state.values.values()])).not.toContain('example.com');
    expectNoContentLogged(logger);
  });

  it('compteur en échec : avertissement avec le code, le message reste transféré', async () => {
    const messenger = new FakeMessenger();
    const state = new InMemoryStateStore();
    const broken = new DailyCounters({
      get: () => Promise.reject(Object.assign(new Error('disque'), { code: 'EIO' })),
      set: (key, value) => state.set(key, value),
      delete: (key) => state.delete(key),
      keys: (prefix) => state.keys(prefix),
    });
    const logger = new FakeLogger();
    const notifier = new ContactNotifier({
      messenger,
      config: { channelId: CHANNEL_ID, webhookId: WEBHOOK_ID },
      timezone: 'Europe/Paris',
      logger,
      state,
      history: new FakeHistory(),
      counters: broken,
    });
    expect(await notifier.relay(contactMessage())).toBe(true);
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('warn').map((e) => e.context)).toContainEqual({ code: 'EIO' });
  });
});
