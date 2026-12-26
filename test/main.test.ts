import { GatewayIntentBits, type Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config, type Env } from '../src/config.js';
import {
  buildModules,
  calendarModule,
  channelHistory,
  contactModule,
  githubModule,
  intentsFor,
  type ChannelsClient,
} from '../src/main.js';
import { BotHealth } from '../src/modules/BotHealth.js';
import { CalendarRecap } from '../src/modules/CalendarRecap.js';
import { ContactNotifier } from '../src/modules/ContactNotifier.js';
import { GitHubRecap } from '../src/modules/GitHubRecap.js';
import { DailyCounters } from '../src/services/DailyCounters.js';
import { RepoActivityRestClient } from '../src/services/RepoActivityClient.js';
import { FakeLogger } from './doubles/FakeLogger.js';
import { FakeMessenger } from './doubles/FakeMessenger.js';
import { InMemoryStateStore } from './doubles/InMemoryStateStore.js';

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
        { contact: undefined, timezone: 'UTC' },
        new FakeMessenger(),
        new FakeLogger(),
        NO_CLIENT,
        new InMemoryStateStore(),
      ),
    ).toBeUndefined();
  });

  it('crée le ContactNotifier avec la section contact', () => {
    // Ids factices.
    const contact = { channelId: '200000000000000002', webhookId: '300000000000000003' };
    const module = contactModule(
      { contact, timezone: 'UTC' },
      new FakeMessenger(),
      new FakeLogger(),
      NO_CLIENT,
      new InMemoryStateStore(),
    );
    expect(module).toBeInstanceOf(ContactNotifier);
    expect(module?.name).toBe('contact');
  });
});

describe('githubModule', () => {
  it('ne crée pas de module sans section github', () => {
    expect(
      githubModule({ github: undefined, timezone: 'UTC' }, new FakeMessenger(), new FakeLogger()),
    ).toBeUndefined();
  });

  it('crée le GitHubRecap avec la section github, sans appel réseau', () => {
    // Valeurs factices ; construire le client ne fait aucun appel.
    const github = {
      username: 'octo-user',
      token: 'fake-github-token',
      cron: '0 21 * * *',
      dependabotCron: '0 9 * * *',
      healthCron: '0 9 * * *',
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const module = githubModule({ github, timezone: 'UTC' }, new FakeMessenger(), new FakeLogger());
    expect(module).toBeInstanceOf(GitHubRecap);
    expect(module?.name).toBe('github-recap');
    expect(module?.tasks.map((t) => [t.name, t.cron])).toEqual([['daily-recap', '0 21 * * *']]);
    // Sans ce client, la section « Sur tes dépôts » (#29) n'apparaîtrait jamais.
    expect((module as unknown as { activity: unknown }).activity).toBeInstanceOf(
      RepoActivityRestClient,
    );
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

// Valeurs factices : aucun vrai jeton, id, compte ni site.
const BASE_ENV: Env = {
  DISCORD_TOKEN: 'fake-discord-token-value',
  OWNER_USER_ID: '100000000000000001',
};
const SECTIONS = {
  contact: { CONTACT_CHANNEL_ID: '200000000000000002', CONTACT_WEBHOOK_ID: '300000000000000003' },
  github: { GITHUB_USERNAME: 'octo-user', GITHUB_TOKEN: 'fake-github-token' },
  calendar: {
    GOOGLE_CALENDAR_ID: 'agenda-factice@example.invalid',
    GOOGLE_APPLICATION_CREDENTIALS: '/chemin/factice/cle.json',
  },
  sites: { STATUS_URL: 'https://status.example.invalid/api/status' },
} as const;
type SectionName = keyof typeof SECTIONS;

function configWith(sections: readonly SectionName[], extra: Env = {}): Config {
  const env: Env = {
    ...BASE_ENV,
    ...sections.reduce<Env>((acc, name) => ({ ...acc, ...SECTIONS[name] }), {}),
    ...extra,
  };
  return loadConfig(env, new FakeLogger());
}

function modulesFor(config: Config) {
  return buildModules(config, {
    messenger: new FakeMessenger(),
    logger: new FakeLogger(),
    client: NO_CLIENT,
    state: new InMemoryStateStore(),
    disabledModules: () => [],
  });
}

/** Toutes les combinaisons des quatre sections facultatives (16). */
const COMBINATIONS: SectionName[][] = Array.from({ length: 16 }, (_, mask) =>
  (['contact', 'github', 'calendar', 'sites'] as const).filter((_, bit) => (mask >> bit) & 1),
);

describe('buildModules', () => {
  it.each(COMBINATIONS.map((sections) => [sections.join('+') || 'aucune', sections] as const))(
    'sections %s : modules enregistrés',
    (_label, sections) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const names = modulesFor(configWith(sections)).map((m) => m.name);
      const has = (name: SectionName) => sections.includes(name);
      expect(names).toEqual([
        ...(has('contact') ? ['contact'] : []),
        ...(has('github') ? ['github-recap'] : []),
        ...(has('calendar') ? ['calendar'] : []),
        ...(has('sites') ? ['sites'] : []),
        ...(has('github') ? ['dependabot-alerts'] : []),
        ...(has('github') || has('contact') || has('sites') ? ['weekly-report'] : []),
        'service-incidents',
        'bot-health',
      ]);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    },
  );

  it('sans github : ni DependabotAlerts ni contrôle du jeton', () => {
    const modules = modulesFor(configWith(['contact', 'calendar', 'sites']));
    expect(modules.map((m) => m.name)).not.toContain('dependabot-alerts');
    expect(modules.at(-1)?.tasks).toEqual([]);
  });

  it('avec github : contrôle du jeton à HEALTH_CRON, alertes à DEPENDABOT_CRON', () => {
    const modules = modulesFor(
      configWith(['github'], { HEALTH_CRON: '15 9 * * *', DEPENDABOT_CRON: '45 9 * * *' }),
    );
    const health = modules.at(-1);
    expect(health).toBeInstanceOf(BotHealth);
    expect(health?.tasks?.map((t) => [t.name, t.cron])).toEqual([
      ['token-expiration', '15 9 * * *'],
    ]);
    const dependabot = modules.find((m) => m.name === 'dependabot-alerts');
    expect(dependabot?.tasks?.map((t) => [t.name, t.cron])).toEqual([
      ['daily-alerts', '45 9 * * *'],
    ]);
  });

  it('sans STATUS_URL : pas de SiteMonitor ; ServiceIncidents à INCIDENTS_CRON', () => {
    const modules = modulesFor(configWith([], { INCIDENTS_CRON: '*/20 * * * *' }));
    expect(modules.map((m) => m.name)).toEqual(['service-incidents', 'bot-health']);
    expect(modules[0]?.tasks?.map((t) => t.cron)).toEqual(['*/20 * * * *']);
  });

  it('SiteMonitor à SITES_CRON', () => {
    const modules = modulesFor(configWith(['sites'], { SITES_CRON: '*/7 * * * *' }));
    expect(modules.find((m) => m.name === 'sites')?.tasks?.map((t) => t.cron)).toEqual([
      '*/7 * * * *',
    ]);
  });

  it('STATUS_URL invalide : pas de SiteMonitor, et BotHealth le signale en DM', async () => {
    const messenger = new FakeMessenger();
    const config = configWith([], { STATUS_URL: 'http://status.example.invalid/api/status' });
    const modules = buildModules(config, {
      messenger,
      logger: new FakeLogger(),
      client: NO_CLIENT,
      state: new InMemoryStateStore(),
      disabledModules: () => [],
    });
    expect(modules.map((m) => m.name)).not.toContain('sites');
    await modules.at(-1)?.events?.ready?.();
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('`sites`');
    expect(messenger.sent[0]).toContain('`STATUS_URL`');
    expect(messenger.sent[0]).not.toContain('status.example');
  });

  it('BotHealth est toujours le dernier module', () => {
    for (const sections of COMBINATIONS) {
      expect(modulesFor(configWith(sections)).at(-1)).toBeInstanceOf(BotHealth);
    }
  });
});

describe('buildModules : bilan de la semaine', () => {
  it('une seule instance de DailyCounters, sur le StateStore partagé, pour les quatre modules', () => {
    const state = new InMemoryStateStore();
    const modules = buildModules(configWith(['contact', 'github', 'sites']), {
      messenger: new FakeMessenger(),
      logger: new FakeLogger(),
      client: NO_CLIENT,
      state,
      disabledModules: () => [],
    });
    const field = (name: string, key: string): unknown =>
      (modules.find((m) => m.name === name) as unknown as Record<string, unknown>)[key];
    const weekly = field('weekly-report', 'counters');
    expect(weekly).toBeInstanceOf(DailyCounters);
    expect(field('contact', 'counters')).toBe(weekly);
    expect((field('github-recap', 'weekly') as { counters: unknown }).counters).toBe(weekly);
    expect(field('sites', 'counters')).toBe(weekly);
    expect((weekly as { state: unknown }).state).toBe(state);
  });

  it('WEEKLY_CRON est utilisé ; sites seuls : bilan ; sans github, contact ni sites : pas de bilan', () => {
    const modules = modulesFor(configWith(['contact'], { WEEKLY_CRON: '0 19 * * 6' }));
    expect(modules.find((m) => m.name === 'weekly-report')?.tasks?.map((t) => t.cron)).toEqual([
      '0 19 * * 6',
    ]);
    expect(modulesFor(configWith(['sites'])).map((m) => m.name)).toContain('weekly-report');
    expect(modulesFor(configWith(['calendar'])).map((m) => m.name)).not.toContain('weekly-report');
  });
});
