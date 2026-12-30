import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayIntentBits, type Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config, type Env } from '../src/config.js';
import {
  agentsModule,
  alertsModule,
  buildBotDeps,
  buildModules,
  calendarModule,
  channelHistory,
  contactModule,
  githubModule,
  intentsFor,
  pendingPrsModule,
  pullRequestClient,
  type ChannelsClient,
} from '../src/main.js';
import { AgentsWeeklyReport } from '../src/modules/AgentsWeeklyReport.js';
import { BotHealth } from '../src/modules/BotHealth.js';
import { CalendarRecap } from '../src/modules/CalendarRecap.js';
import { CiPrAlerts } from '../src/modules/CiPrAlerts.js';
import { ContactNotifier } from '../src/modules/ContactNotifier.js';
import { GitHubRecap } from '../src/modules/GitHubRecap.js';
import { PendingPrs } from '../src/modules/PendingPrs.js';
import { DiscordChannelMessenger } from '../src/services/ChannelMessenger.js';
import { JsonFileStateStore } from '../src/services/StateStore.js';
import { UpstashUptimeStore } from '../src/services/UptimeStore.js';
import { DailyCounters } from '../src/services/DailyCounters.js';
import { RepoActivityRestClient } from '../src/services/RepoActivityClient.js';
import { Bot } from '../src/core/Bot.js';
import { FakeClient } from './doubles/FakeClient.js';
import { FakeLogger } from './doubles/FakeLogger.js';
import { FakeScheduler } from './doubles/FakeScheduler.js';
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
      agentsCron: '0 9 * * 1',
      agentMarker: 'Generated with [Claude Code]',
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
  alerts: { ALERTS_CHANNEL_ID: '600000000000000006', ALERTS_REPOS: 'octo-user/demo-a' },
  guild: { DISCORD_GUILD_ID: '400000000000000004' },
  uptime: {
    UPSTASH_REDIS_REST_URL: 'https://base-factice.upstash.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'jeton-upstash-factice',
  },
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

/** Toutes les combinaisons des six sections facultatives (64). */
const SECTION_NAMES = Object.keys(SECTIONS) as SectionName[];
const COMBINATIONS: SectionName[][] = Array.from({ length: 2 ** SECTION_NAMES.length }, (_, mask) =>
  SECTION_NAMES.filter((_, bit) => (mask >> bit) & 1),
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
        ...(has('github') && has('alerts') ? ['ci-pr-alerts'] : []),
        ...(has('github') && has('guild') ? ['pending-prs'] : []),
        ...(has('github') ? ['agents-weekly-report'] : []),
        ...(has('github') || has('contact') || has('sites') ? ['weekly-report'] : []),
        ...(has('github') || has('calendar') || has('sites') || has('contact')
          ? ['daily-briefing']
          : []),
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
    expect(messenger.sent[0]).toContain('- `sites` : configuration invalide (`STATUS_URL`)');
    expect(messenger.sent[0]).not.toContain('manque');
    expect(messenger.sent[0]).not.toContain('status.example');
  });

  it('STATE_DIR non inscriptible : l’état marche en mémoire et BotHealth le signale en DM', async () => {
    const root = await mkdtemp(join(tmpdir(), 'main-test-'));
    try {
      // Le dossier d'état est un fichier : aucune écriture possible, même pour root.
      const dir = join(root, 'fichier');
      await writeFile(dir, '');
      const state = new JsonFileStateStore({ dir, logger: new FakeLogger() });
      await state.checkWritable();
      const messenger = new FakeMessenger();
      const logger = new FakeLogger();
      const modules = buildModules(configWith([]), {
        messenger,
        logger,
        client: NO_CLIENT,
        state,
        disabledModules: () => [],
      });
      await modules.at(-1)?.events?.ready?.();
      expect(messenger.sent).toEqual([expect.stringContaining('`STATE_DIR`')]);
      expect(messenger.sent[0]).toContain(state.issue());
      expect(messenger.sent[0]).not.toContain(root);
      expect(logger.byLevel('warn').at(-1)?.context).toMatchObject({ state: state.issue() });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
    // Le récap lit les changelogs avec le même client de PR que le bilan des agents.
    expect((field('github-recap', 'changelog') as { pullRequests: unknown }).pullRequests).toBe(
      field('agents-weekly-report', 'pullRequests'),
    );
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

describe('buildModules : STATUS_URL seul, sans github', () => {
  it('sites, bilan de la semaine, incidents et santé ; aucun module GitHub', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const modules = modulesFor(configWith(['sites']));
    expect(modules.map((m) => m.name)).toEqual([
      'sites',
      'weekly-report',
      'daily-briefing',
      'service-incidents',
      'bot-health',
    ]);
    expect(modules.at(-1)?.tasks).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('buildModules : PR, alertes et agents (#10, #12, #13, #14)', () => {
  const field = (modules: { name: string }[], name: string, key: string): unknown =>
    (modules.find((m) => m.name === name) as unknown as Record<string, unknown>)[key];

  it('un seul PullRequestClient pour /pr, les alertes et le bilan des agents', () => {
    const modules = modulesFor(configWith(['github', 'alerts', 'guild']));
    const shared = field(modules, 'pending-prs', 'github');
    expect(shared).toBeDefined();
    expect(field(modules, 'ci-pr-alerts', 'pullRequests')).toBe(shared);
    expect(field(modules, 'agents-weekly-report', 'pullRequests')).toBe(shared);
  });

  it('CiPrAlerts : salon, dépôts et ALERTS_POLL_CRON ; StateStore partagé ; ChannelMessenger', () => {
    const state = new InMemoryStateStore();
    const modules = buildModules(
      configWith(['github', 'alerts'], {
        ALERTS_REPOS: 'octo-user/demo-a, octo-user/demo-b',
        ALERTS_POLL_CRON: '*/2 * * * *',
      }),
      {
        messenger: new FakeMessenger(),
        logger: new FakeLogger(),
        client: NO_CLIENT,
        state,
        disabledModules: () => [],
      },
    );
    const alerts = modules.find((m) => m.name === 'ci-pr-alerts');
    expect(alerts).toBeInstanceOf(CiPrAlerts);
    expect(alerts?.tasks?.map((t) => [t.name, t.cron])).toEqual([['poll', '*/2 * * * *']]);
    expect(field(modules, 'ci-pr-alerts', 'channelId')).toBe('600000000000000006');
    expect(field(modules, 'ci-pr-alerts', 'repos')).toEqual([
      'octo-user/demo-a',
      'octo-user/demo-b',
    ]);
    expect(field(modules, 'ci-pr-alerts', 'state')).toBe(state);
    expect(field(modules, 'ci-pr-alerts', 'channel')).toBeInstanceOf(DiscordChannelMessenger);
  });

  it('de bout en bout : salon illisible, CiPrAlerts reste inactif et BotHealth le signale', async () => {
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const client = new FakeClient();
    const scheduler = new FakeScheduler();
    const bot = new Bot({
      client,
      scheduler,
      logger,
      token: 'fake-discord-token',
      ownerUserId: '100000000000000001',
    });
    const unreadable = {
      user: null,
      channels: {
        fetch: () => Promise.reject(Object.assign(new Error('refusé'), { code: 50001 })),
      },
    } as unknown as ChannelsClient;
    const modules = buildModules(configWith(['github', 'alerts']), {
      messenger,
      logger,
      client: unreadable,
      state: new InMemoryStateStore(),
      disabledModules: () => bot.disabledModules(),
    }).filter((m) => m.name === 'ci-pr-alerts' || m.name === 'bot-health');
    for (const module of modules) bot.register(module);
    await bot.start();
    client.emitReady();
    await vi.waitFor(() => {
      expect(messenger.sent).toHaveLength(1);
    });
    expect(messenger.sent[0]).toContain("permissions du salon d'alertes illisibles");
    // Aucun appel à GitHub : le passage s'arrête avant.
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      await scheduler.trigger('ci-pr-alerts:poll');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
    const logs = JSON.stringify(logger.entries);
    expect(logs).not.toContain('600000000000000006');
    expect(logs).not.toContain('octo-user');
  });

  it('alertes sans github : pas de CiPrAlerts, et BotHealth signale la section en DM', async () => {
    const messenger = new FakeMessenger();
    const modules = buildModules(configWith(['alerts']), {
      messenger,
      logger: new FakeLogger(),
      client: NO_CLIENT,
      state: new InMemoryStateStore(),
      disabledModules: () => [],
    });
    expect(modules.map((m) => m.name)).not.toContain('ci-pr-alerts');
    await modules.at(-1)?.events?.ready?.();
    expect(messenger.sent[0]).toContain('`alerts`');
    expect(messenger.sent[0]).toContain('`GITHUB_TOKEN`');
    expect(messenger.sent[0]).not.toContain('octo-user');
  });

  it('AgentsWeeklyReport : AGENTS_REPORT_CRON, AGENT_PR_MARKER et TZ', () => {
    const modules = modulesFor(
      configWith(['github'], {
        AGENTS_REPORT_CRON: '0 8 * * 1',
        AGENT_PR_MARKER: '<!-- agent-factice -->',
        TZ: 'UTC',
      }),
    );
    const agents = modules.find((m) => m.name === 'agents-weekly-report');
    expect(agents).toBeInstanceOf(AgentsWeeklyReport);
    expect(agents?.tasks?.map((t) => t.cron)).toEqual(['0 8 * * 1']);
    expect(field(modules, 'agents-weekly-report', 'config')).toEqual({
      cron: '0 8 * * 1',
      marker: '<!-- agent-factice -->',
      timezone: 'UTC',
    });
  });

  it('/pr : seulement avec github et DISCORD_GUILD_ID ; sinon un journal info, sans valeur', () => {
    const withGuild = modulesFor(configWith(['github', 'guild']));
    const pending = withGuild.find((m) => m.name === 'pending-prs');
    expect(pending).toBeInstanceOf(PendingPrs);
    expect(pending?.commands?.map((c) => c.data.name)).toEqual(['pr']);

    const logger = new FakeLogger();
    const config = configWith(['github']);
    expect(pendingPrsModule(config, pullRequestClient(config, logger), logger)).toBeUndefined();
    expect(logger.byLevel('info').map((e) => e.context)).toEqual([
      { module: 'pending-prs', missing: 'DISCORD_GUILD_ID' },
    ]);
    expect(pendingPrsModule(configWith(['guild']), undefined, logger)).toBeUndefined();
  });

  it('sans github : ni client des PR, ni alertes, ni agents', () => {
    const config = configWith(['alerts', 'guild']);
    const logger = new FakeLogger();
    expect(pullRequestClient(config, logger)).toBeUndefined();
    expect(
      alertsModule(config, undefined, NO_CLIENT, logger, new InMemoryStateStore()),
    ).toBeUndefined();
    expect(agentsModule(config, undefined, new FakeMessenger(), logger)).toBeUndefined();
  });
});

describe('buildBotDeps (ce que main() passe au Bot)', () => {
  function runtime() {
    return { client: new FakeClient(), scheduler: new FakeScheduler(), logger: new FakeLogger() };
  }

  it('passe le jeton, OWNER_USER_ID, et DISCORD_GUILD_ID s’il est posé', () => {
    const deps = runtime();
    expect(buildBotDeps(configWith([]), deps)).toEqual({
      ...deps,
      token: 'fake-discord-token-value',
      ownerUserId: '100000000000000001',
    });
    expect(buildBotDeps(configWith(['guild']), deps)).toEqual({
      ...deps,
      token: 'fake-discord-token-value',
      ownerUserId: '100000000000000001',
      guildId: '400000000000000004',
    });
  });

  it('de bout en bout : /pr est enregistrée sur DISCORD_GUILD_ID et réservée à OWNER_USER_ID', async () => {
    const config = configWith(['github', 'guild']);
    const deps = runtime();
    const bot = new Bot(buildBotDeps(config, deps));
    const logger = new FakeLogger();
    const pending = pendingPrsModule(config, pullRequestClient(config, logger), logger);
    if (pending === undefined) throw new Error('pending-prs attendu');
    bot.register(pending);
    await bot.start();
    deps.client.emitReady();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(deps.client.application?.setCalls.map((c) => c.guildId)).toEqual(['400000000000000004']);
    expect(deps.client.loginToken).toBe('fake-discord-token-value');
    expect((bot as unknown as { ownerUserId: unknown }).ownerUserId).toBe('100000000000000001');
    await bot.stop();
  });

  it('sans guildId, le Bot refuse de démarrer un module à commande (d’où le branchement)', async () => {
    const config = configWith(['github', 'guild']);
    const deps = runtime();
    const bot = new Bot(buildBotDeps({ ...config, guildId: undefined }, deps));
    const logger = new FakeLogger();
    const pending = pendingPrsModule(config, pullRequestClient(config, logger), logger);
    if (pending === undefined) throw new Error('pending-prs attendu');
    bot.register(pending);
    await expect(bot.start()).rejects.toMatchObject({ code: 'DISCORD_GUILD_ID' });
  });
});

describe('buildModules : historique Upstash (#40)', () => {
  const field = (modules: { name: string }[], key: string): unknown =>
    (modules.find((m) => m.name === 'sites') as unknown as Record<string, unknown>)[key];

  it('avec sites et uptime : SiteMonitor reçoit un UpstashUptimeStore, sans appel réseau', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const modules = modulesFor(configWith(['sites', 'uptime']));
    expect(field(modules, 'uptime')).toBeInstanceOf(UpstashUptimeStore);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('sans uptime : SiteMonitor n’écrit rien ; sans sites : aucun module de plus', () => {
    expect(field(modulesFor(configWith(['sites'])), 'uptime')).toBeUndefined();
    expect(modulesFor(configWith(['uptime'])).map((m) => m.name)).toEqual([
      'service-incidents',
      'bot-health',
    ]);
  });
});

describe('buildModules : briefing', () => {
  it('planifie le DM à 9 h sans serveur et expose /today sans dépendre de GitHub', () => {
    const daily = modulesFor(configWith(['calendar'])).find((m) => m.name === 'daily-briefing');
    expect(daily?.tasks?.map((t) => t.cron)).toEqual(['0 9 * * *']);
    expect(daily?.commands).toEqual([]);
    const custom = modulesFor(
      configWith(['contact', 'guild'], { BRIEFING_CRON: '30 8 * * *' }),
    ).find((m) => m.name === 'daily-briefing');
    expect(custom?.tasks?.map((t) => t.cron)).toEqual(['30 8 * * *']);
    expect(custom?.commands?.map((c) => c.data.name)).toEqual(['today']);
  });
});
