import {
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type Channel,
} from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  DiscordChannelMessenger,
  InvalidChannelError,
  InvalidMessageError,
  InvalidPayloadError,
  PublicChannelError,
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

describe('DiscordChannelMessenger.isPublic (#61)', () => {
  // Ids factices. Le rôle @everyone a l'id du serveur.
  const GUILD_ID = '400000000000000004';
  const BOT_ROLE_ID = '500000000000000005';
  const { Administrator } = PermissionFlagsBits;

  interface Overwrite {
    readonly id: string;
    readonly allow?: bigint;
    readonly deny?: bigint;
  }

  const DENY_EVERYONE: Overwrite = { id: GUILD_ID, deny: ViewChannel };
  const ALLOW_BOT: Overwrite = { id: BOT_ROLE_ID, allow: ViewChannel | SendMessages };

  /**
   * Vrai `Client` discord.js, sans connexion : le serveur est mis en cache comme à la réception de
   * GUILD_CREATE. Le calcul des permissions testé est donc celui de discord.js.
   */
  function guildSetup(options: {
    readonly base: bigint;
    readonly overwrites?: readonly Overwrite[];
    readonly everyoneRole?: boolean;
    /** `false` : le bot est absent du cache des membres du serveur. */
    readonly botMember?: boolean;
    readonly thread?: boolean;
  }) {
    const client = new Client({ intents: [] });
    const role = (id: string, permissions: bigint) => ({
      id,
      name: 'role',
      permissions: String(permissions),
      position: 0,
    });
    const bot = { id: BOT_USER.id, username: 'bot', discriminator: '0', avatar: null, bot: true };
    const parentId = options.thread ? '700000000000000007' : CHANNEL_ID;
    (client.guilds as unknown as { _add(data: unknown): void })._add({
      id: GUILD_ID,
      name: 'serveur',
      owner_id: '100000000000000001',
      roles: [
        ...((options.everyoneRole ?? true) ? [role(GUILD_ID, options.base)] : []),
        role(BOT_ROLE_ID, 0n),
      ],
      members: (options.botMember ?? true) ? [{ user: bot, roles: [BOT_ROLE_ID] }] : [],
      channels: [
        {
          id: parentId,
          type: ChannelType.GuildText,
          name: 'alertes',
          permission_overwrites: (options.overwrites ?? []).map((o) => ({
            id: o.id,
            type: OverwriteType.Role,
            allow: String(o.allow ?? 0n),
            deny: String(o.deny ?? 0n),
          })),
        },
      ],
      threads: options.thread
        ? [{ id: CHANNEL_ID, type: ChannelType.PublicThread, name: 'fil', parent_id: parentId }]
        : [],
    });
    const users = client.users as unknown as { _add(data: unknown): Client['user'] };
    client.user = users._add(bot);
    return new DiscordChannelMessenger({ client });
  }

  it.each([
    ['@everyone refusé dans le salon', ViewChannel, [DENY_EVERYONE, ALLOW_BOT]],
    ['@everyone sans droit de base ni overwrite', 0n, [ALLOW_BOT]],
  ] as const)('privé : %s', async (_label, base, overwrites) => {
    await expect(guildSetup({ base, overwrites }).isPublic(CHANNEL_ID)).resolves.toBe(false);
  });

  it.each([
    ['overwrite qui autorise @everyone', 0n, [{ id: GUILD_ID, allow: ViewChannel }, ALLOW_BOT]],
    ['permissions de base, sans overwrite', ViewChannel, []],
    [
      'permissions de base, overwrite sur un autre droit',
      ViewChannel,
      [{ id: GUILD_ID, deny: SendMessages }, ALLOW_BOT],
    ],
    ['@everyone administrateur, sans overwrite', Administrator, []],
    ['@everyone administrateur, malgré un refus', Administrator, [DENY_EVERYONE, ALLOW_BOT]],
  ] as const)('public : %s', async (_label, base, overwrites) => {
    await expect(guildSetup({ base, overwrites }).isPublic(CHANNEL_ID)).resolves.toBe(true);
  });

  it('un fil suit les permissions de son salon parent', async () => {
    const open = guildSetup({ base: ViewChannel, thread: true });
    await expect(open.isPublic(CHANNEL_ID)).resolves.toBe(true);
    const closed = guildSetup({
      base: ViewChannel,
      overwrites: [DENY_EVERYONE, ALLOW_BOT],
      thread: true,
    });
    await expect(closed.isPublic(CHANNEL_ID)).resolves.toBe(false);
  });

  it.each([
    ['rôle @everyone absent du cache', { base: 0n, everyoneRole: false, overwrites: [ALLOW_BOT] }],
    [
      'bot absent du cache des membres',
      { base: ViewChannel, botMember: false, overwrites: [DENY_EVERYONE, ALLOW_BOT] },
    ],
    ['bot sans Voir le salon', { base: ViewChannel, overwrites: [DENY_EVERYONE] }],
  ] as const)('illisible : %s', async (_label, options) => {
    await expect(guildSetup(options).isPublic(CHANNEL_ID)).rejects.toBeInstanceOf(
      InvalidChannelError,
    );
  });

  it.each([
    ['introuvable', null],
    ['hors d’un serveur', fakeChannel({ dm: true }).channel],
  ])('illisible : salon %s', async (_label, channel) => {
    await expect(withChannel(channel).messenger.isPublic(CHANNEL_ID)).rejects.toBeInstanceOf(
      InvalidChannelError,
    );
  });

  it.each([10003, 50001])('illisible : erreur Discord %i, sans son message', async (code) => {
    const { messenger } = setup(() => Promise.reject(discordError(code)));
    const error = await messenger.isPublic(CHANNEL_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidChannelError);
    expect((error as Error).message).toBe('salon invalide');
  });

  it('illisible : une erreur réseau est propagée, jamais « privé »', async () => {
    const network = Object.assign(new Error('réseau'), { code: 'ECONNRESET' });
    const { messenger } = setup(() => Promise.reject(network));
    await expect(messenger.isPublic(CHANNEL_ID)).rejects.toBe(network);
  });

  it('refuse un id mal formé sans appeler Discord', async () => {
    const { client, messenger } = withChannel(fakeChannel().channel);
    await expect(messenger.isPublic('../autre')).rejects.toBeInstanceOf(InvalidChannelError);
    expect(client.fetchedChannels).toEqual([]);
  });
});

describe('DiscordChannelMessenger : post et edit (#86)', () => {
  const MESSAGE_ID = '800000000000000008';
  const GUILD_ID = '400000000000000004';
  const { EmbedLinks } = PermissionFlagsBits;
  const NO_MENTION = { parse: [] };

  interface Payload {
    readonly content?: string;
    readonly embeds: readonly EmbedBuilder[];
    readonly components: readonly { toJSON(): unknown }[];
    readonly allowedMentions: unknown;
  }

  /** Salon de serveur qui garde ses messages : `edit` fusionne, comme le PATCH de Discord. */
  function embedChannel(
    options: {
      readonly everyone?: readonly bigint[];
      readonly everyoneRole?: boolean;
      readonly granted?: readonly bigint[];
      readonly error?: Error;
    } = {},
  ) {
    const messages = new Map<string, Payload>();
    const calls: string[] = [];
    const everyone = { id: GUILD_ID };
    const roles = (options.everyoneRole ?? true) ? [[GUILD_ID, everyone] as const] : [];
    const channel = {
      isTextBased: () => true,
      isSendable: () => true,
      isDMBased: () => false,
      isThread: () => false,
      guild: { id: GUILD_ID, roles: { cache: new Map(roles) } },
      permissionsFor: (target: unknown) =>
        new PermissionsBitField(
          target === everyone
            ? [...(options.everyone ?? [])]
            : [...(options.granted ?? [ViewChannel, SendMessages, EmbedLinks])],
        ),
      send: (payload: Payload) => {
        calls.push('send');
        if (options.error) return Promise.reject(options.error);
        messages.set(MESSAGE_ID, payload);
        return Promise.resolve({ id: MESSAGE_ID });
      },
      messages: {
        edit: (id: string, payload: Payload) => {
          calls.push('edit');
          if (options.error) return Promise.reject(options.error);
          const current = messages.get(id);
          if (!current) return Promise.reject(discordError(10008));
          messages.set(id, { ...current, ...payload });
          return Promise.resolve({ id });
        },
      },
    };
    const read = () => {
      const message = messages.get(MESSAGE_ID);
      return {
        content: message?.content,
        titles: message?.embeds.map((embed) => embed.data.title),
        components: message?.components.map((row) => row.toJSON()),
        allowedMentions: message?.allowedMentions,
      };
    };
    return { ...withChannel(channel), messages, calls, read };
  }

  const embed = (title: string) => new EmbedBuilder().setTitle(title);
  const button = (customId: string) =>
    new ButtonBuilder().setCustomId(customId).setLabel(customId).setStyle(ButtonStyle.Secondary);
  const row = (...ids: string[]) =>
    expect.objectContaining({
      components: ids.map((id) => expect.objectContaining({ custom_id: id }) as unknown),
    }) as unknown;

  it('poste, puis modifie le même message : encadré remplacé, boutons remplacés puis retirés', async () => {
    const { messenger, messages, read } = embedChannel();

    const id = await messenger.post(CHANNEL_ID, {
      content: '@everyone texte',
      embed: embed('un'),
      buttons: [button('jour:1'), button('jour:2')],
    });
    expect(id).toBe(MESSAGE_ID);
    expect(read()).toEqual({
      content: '@everyone texte',
      titles: ['un'],
      components: [row('jour:1', 'jour:2')],
      allowedMentions: NO_MENTION,
    });

    await messenger.edit(CHANNEL_ID, id, { embed: embed('deux'), buttons: [button('jour:3')] });
    expect(read()).toMatchObject({ titles: ['deux'], components: [row('jour:3')] });

    await messenger.edit(CHANNEL_ID, id, { embed: embed('trois'), buttons: [] });
    expect(read()).toEqual({
      content: '@everyone texte',
      titles: ['trois'],
      components: [],
      allowedMentions: NO_MENTION,
    });
    expect(messages.size).toBe(1);
  });

  it('neutralise les mentions dans chaque appel, post comme edit', async () => {
    const { messenger, messages } = embedChannel();
    const id = await messenger.post(CHANNEL_ID, { embed: embed('un'), buttons: [] });
    expect(messages.get(id)?.allowedMentions).toEqual(NO_MENTION);
    expect(messages.get(id)).not.toHaveProperty('content');
    // Remplacé pour prouver que edit renvoie bien le réglage lui-même.
    messages.set(id, { embeds: [], components: [], allowedMentions: undefined });
    await messenger.edit(CHANNEL_ID, id, { embed: embed('deux'), buttons: [] });
    expect(messages.get(id)?.allowedMentions).toEqual(NO_MENTION);
  });

  const actions = [
    [
      'post',
      (m: DiscordChannelMessenger, channelId: string) =>
        m.post(channelId, { embed: embed('x'), buttons: [] }),
    ],
    [
      'edit',
      (m: DiscordChannelMessenger, channelId: string) =>
        m.edit(channelId, MESSAGE_ID, { embed: embed('x'), buttons: [] }),
    ],
  ] as const;

  describe.each(actions)('%s', (_name, act) => {
    it('refuse un salon visible par @everyone, sans rien envoyer', async () => {
      const { messenger, calls } = embedChannel({ everyone: [ViewChannel] });
      const error = await act(messenger, CHANNEL_ID).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PublicChannelError);
      expect(error).toMatchObject({ code: 'salon-public', message: 'salon public' });
      expect(calls).toEqual([]);
    });

    it.each([
      ['visibilité illisible', { everyoneRole: false }],
      ['sans Voir le salon', { granted: [SendMessages, EmbedLinks] }],
      ['sans Envoyer des messages', { granted: [ViewChannel, EmbedLinks] }],
      ['sans Intégrer des liens', { granted: [ViewChannel, SendMessages] }],
    ] as const)('refuse un salon : %s', async (_label, options) => {
      const { messenger, calls } = embedChannel(options);
      await expect(act(messenger, CHANNEL_ID)).rejects.toBeInstanceOf(InvalidChannelError);
      expect(calls).toEqual([]);
    });

    it('refuse un salon introuvable, hors d’un serveur, ou un id mal formé', async () => {
      for (const channel of [null, fakeChannel({ dm: true }).channel]) {
        const { messenger } = withChannel(channel);
        await expect(act(messenger, CHANNEL_ID)).rejects.toBeInstanceOf(InvalidChannelError);
      }
      const { client, messenger } = embedChannel();
      await expect(act(messenger, '../autre')).rejects.toBeInstanceOf(InvalidChannelError);
      expect(client.fetchedChannels).toEqual([]);
    });

    it('traduit une erreur de droits de Discord, propage les autres', async () => {
      const denied = embedChannel({ error: discordError(50013) });
      await expect(act(denied.messenger, CHANNEL_ID)).rejects.toBeInstanceOf(InvalidChannelError);
      const network = Object.assign(new Error('réseau'), { code: 'ECONNRESET' });
      const down = embedChannel({ error: network });
      await expect(act(down.messenger, CHANNEL_ID)).rejects.toBe(network);
    });
  });

  it('limites de Discord : refus clair avant tout appel, pour post et edit', async () => {
    const long = (length: number) => embed('t').setDescription('x'.repeat(length));
    const big = long(4096).addFields(
      { name: 'a', value: 'x'.repeat(1000) },
      { name: 'b', value: 'x'.repeat(1000) },
    );
    const six = Array.from({ length: 6 }, (_, i) => button(`jour:${String(i)}`));
    const cases = [
      [{ embed: embed('x'), buttons: six }, 'trop-de-boutons'],
      // `EmbedBuilder` refuse déjà plus de 4096 : un encadré construit autrement passe par ici.
      [
        { embed: new EmbedBuilder({ description: 'x'.repeat(4097) }), buttons: [] },
        'encadre-trop-long',
      ],
      [{ embed: big, buttons: [] }, 'encadre-trop-long'],
    ] as const;
    const { client, messenger, calls } = embedChannel();
    for (const [message, code] of cases) {
      for (const sent of [
        messenger.post(CHANNEL_ID, message),
        messenger.edit(CHANNEL_ID, MESSAGE_ID, message),
      ]) {
        const error = await sent.catch((e: unknown) => e);
        expect(error).toBeInstanceOf(InvalidPayloadError);
        expect(error).toMatchObject({ code });
      }
    }
    await expect(
      messenger.post(CHANNEL_ID, { content: 'x'.repeat(2001), buttons: [] }),
    ).rejects.toMatchObject({ code: 'texte-trop-long' });
    expect(client.fetchedChannels).toEqual([]);
    expect(calls).toEqual([]);

    // Aux limites exactes, le message part.
    await messenger.post(CHANNEL_ID, {
      content: 'x'.repeat(2000),
      embed: long(4096),
      buttons: six.slice(1),
    });
    expect(calls).toEqual(['send']);
  });

  it('sans encadré : post envoie le texte seul, edit garde l’encadré et retire les boutons', async () => {
    const { messenger, messages, read } = embedChannel();
    await messenger.post(CHANNEL_ID, { content: 'texte', buttons: [] });
    expect(messages.get(MESSAGE_ID)).toEqual({
      content: 'texte',
      components: [],
      allowedMentions: NO_MENTION,
    });
    await messenger.post(CHANNEL_ID, { embed: embed('un'), buttons: [button('jour:1')] });
    await messenger.edit(CHANNEL_ID, MESSAGE_ID, { buttons: [] });
    expect(read()).toMatchObject({ titles: ['un'], components: [], allowedMentions: NO_MENTION });
  });

  it('messageUrl : lien avec le serveur du salon ; refuse un id mal formé ou un DM', async () => {
    const { messenger } = embedChannel();
    await expect(messenger.messageUrl(CHANNEL_ID, MESSAGE_ID)).resolves.toBe(
      `https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}/${MESSAGE_ID}`,
    );
    await expect(messenger.messageUrl(CHANNEL_ID, 'x')).rejects.toBeInstanceOf(InvalidMessageError);
    const dm = withChannel(fakeChannel({ dm: true }).channel).messenger;
    await expect(dm.messageUrl(CHANNEL_ID, MESSAGE_ID)).rejects.toBeInstanceOf(InvalidChannelError);
  });

  it('edit : message supprimé ou id mal formé donne message-invalide, sans id', async () => {
    const { client, messenger, calls } = embedChannel();
    const message = { embed: embed('x'), buttons: [] };
    await expect(messenger.edit(CHANNEL_ID, '../autre', message)).rejects.toBeInstanceOf(
      InvalidMessageError,
    );
    expect(client.fetchedChannels).toEqual([]);

    const error = await messenger.edit(CHANNEL_ID, MESSAGE_ID, message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidMessageError);
    expect(error).toMatchObject({ code: 'message-invalide', message: 'message invalide' });
    expect(calls).toEqual(['edit']);
  });

  it.each([10008, 50005])('edit : le code Discord %i donne message-invalide', async (code) => {
    const { messenger, calls } = embedChannel({ error: discordError(code) });
    await expect(
      messenger.edit(CHANNEL_ID, MESSAGE_ID, { embed: embed('x'), buttons: [] }),
    ).rejects.toBeInstanceOf(InvalidMessageError);
    expect(calls).toEqual(['edit']);
  });

  it('edit : un autre code Discord remonte tel quel', async () => {
    const error = discordError(50035);
    const { messenger } = embedChannel({ error });
    await expect(
      messenger.edit(CHANNEL_ID, MESSAGE_ID, { embed: embed('x'), buttons: [] }),
    ).rejects.toBe(error);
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
