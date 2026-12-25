import { GatewayIntentBits, type Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  calendarModule,
  channelHistory,
  contactModule,
  githubModule,
  intentsFor,
  type ChannelsClient,
} from '../src/main.js';
import { CalendarRecap } from '../src/modules/CalendarRecap.js';
import { ContactNotifier } from '../src/modules/ContactNotifier.js';
import { GitHubRecap } from '../src/modules/GitHubRecap.js';
import { FakeLogger } from './doubles/FakeLogger.js';
import { FakeMessenger } from './doubles/FakeMessenger.js';

describe('intentsFor', () => {
  it('se limite à Guilds sans module contact', () => {
    expect(intentsFor({ contact: undefined })).toEqual([GatewayIntentBits.Guilds]);
  });

  it('ajoute GuildMessages et MessageContent avec le module contact', () => {
    // Ids factices.
    const contact = { channelId: '200000000000000002', webhookId: '300000000000000003' };
    expect(intentsFor({ contact })).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ]);
  });
});

// Le module ne lit l'historique qu'à `ready` : un client vide suffit ici.
const NO_CLIENT = {} as ChannelsClient;

describe('contactModule', () => {
  it('ne crée pas de module sans section contact', () => {
    expect(
      contactModule(
        { contact: undefined, timezone: 'UTC', stateDir: './state' },
        new FakeMessenger(),
        new FakeLogger(),
        NO_CLIENT,
      ),
    ).toBeUndefined();
  });

  it('crée le ContactNotifier avec la section contact', () => {
    // Ids factices.
    const contact = { channelId: '200000000000000002', webhookId: '300000000000000003' };
    const module = contactModule(
      { contact, timezone: 'UTC', stateDir: './state' },
      new FakeMessenger(),
      new FakeLogger(),
      NO_CLIENT,
    );
    expect(module).toBeInstanceOf(ContactNotifier);
    expect(module?.name).toBe('contact');
  });
});

describe('githubModule', () => {
  it('ne crée pas de module sans section github', () => {
    expect(
      githubModule({ github: undefined }, new FakeMessenger(), new FakeLogger()),
    ).toBeUndefined();
  });

  it('crée le GitHubRecap avec la section github, sans appel réseau', () => {
    // Valeurs factices ; construire le client ne fait aucun appel.
    const github = { username: 'octo-user', token: 'fake-github-token', cron: '0 21 * * *' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const module = githubModule({ github }, new FakeMessenger(), new FakeLogger());
    expect(module).toBeInstanceOf(GitHubRecap);
    expect(module?.name).toBe('github-recap');
    expect(module?.tasks.map((t) => [t.name, t.cron])).toEqual([['daily-recap', '0 21 * * *']]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('calendarModule', () => {
  it('ne crée pas de module sans section calendar', () => {
    expect(
      calendarModule(
        { calendar: undefined, timezone: 'UTC' },
        new FakeMessenger(),
        new FakeLogger(),
      ),
    ).toBeUndefined();
  });

  it('crée le CalendarRecap avec la section calendar, sans lire la clé ni appeler Google', () => {
    // Valeurs factices ; le fichier de clé n'existe pas et n'est pas lu à la construction.
    const calendar = {
      calendarId: 'agenda-factice@example.invalid',
      credentialsPath: '/chemin/factice/cle.json',
      cron: '30 7 * * *',
    };
    const logger = new FakeLogger();
    const module = calendarModule({ calendar, timezone: 'UTC' }, new FakeMessenger(), logger);
    expect(module).toBeInstanceOf(CalendarRecap);
    expect(module?.name).toBe('calendar');
    expect(module?.tasks.map((t) => [t.name, t.cron])).toEqual([['morning-agenda', '30 7 * * *']]);
    expect(logger.entries).toEqual([]);
  });
});

describe('channelHistory', () => {
  // Ids factices.
  const CHANNEL_ID = '200000000000000002';

  function client(channel: unknown) {
    const fetchedChannels: string[] = [];
    const fake = {
      channels: {
        fetch: (id: string) => {
          fetchedChannels.push(id);
          return Promise.resolve(channel);
        },
      },
    } as unknown as ChannelsClient;
    return { fake, fetchedChannels };
  }

  it('ne relit que le salon de contact et transmet after et limit', async () => {
    const options: unknown[] = [];
    const message = { id: '500000000000000005' } as unknown as Message;
    const { fake, fetchedChannels } = client({
      isTextBased: () => true,
      messages: {
        fetch: (o: unknown) => {
          options.push(o);
          return Promise.resolve(new Map([[message.id, message]]));
        },
      },
    });
    const history = channelHistory(fake, CHANNEL_ID);
    expect(await history.fetch({ after: '500000000000000001', limit: 100 })).toEqual([message]);
    await history.fetch({ limit: 1 });
    expect(fetchedChannels).toEqual([CHANNEL_ID, CHANNEL_ID]);
    expect(options).toEqual([{ after: '500000000000000001', limit: 100 }, { limit: 1 }]);
  });

  it.each([
    ['introuvable', null],
    ['non textuel', { isTextBased: () => false }],
  ])('rejette un salon %s', async (_label, channel) => {
    const history = channelHistory(client(channel).fake, CHANNEL_ID);
    await expect(history.fetch({ limit: 1 })).rejects.toMatchObject({ code: 'salon-invalide' });
  });
});
