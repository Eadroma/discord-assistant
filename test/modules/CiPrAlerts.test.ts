import { MessageFlags, type ButtonInteraction, type Interaction } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { Bot } from '../../src/core/Bot.js';
import { parseAlertsCustomId } from '../../src/format/alerts.js';
import { BotHealth } from '../../src/modules/BotHealth.js';
import {
  ARCHIVED,
  CiPrAlerts,
  MAIN_KEY,
  MAX_PRS_PER_TICK,
  MAX_RED_WORKFLOWS,
  PRS_KEY,
  RUNS_KEY,
  type CiPrAlertsConfig,
} from '../../src/modules/CiPrAlerts.js';
import { DailyAlerts, DAY_KEY } from '../../src/services/DailyAlerts.js';
import { InvalidChannelError } from '../../src/services/ChannelMessenger.js';
import { GitHubError } from '../../src/services/GitHubHttp.js';
import type { OpenPullRequest, PullRequestStatus } from '../../src/services/PullRequestClient.js';
import { FakeChannelMessenger } from '../doubles/FakeChannelMessenger.js';
import { fakeButtonInteraction, FakeClient } from '../doubles/FakeClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';
import { FakeScheduler } from '../doubles/FakeScheduler.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

// Valeurs factices.
const CHANNEL_ID = '200000000000000002';
const REPO = 'octo-user/projet';
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const CONFIG: CiPrAlertsConfig = { channelId: CHANNEL_ID, repos: [REPO] };

function run(id: number, conclusion: string | null, status = 'completed', sha = SHA_1) {
  return {
    id,
    status,
    conclusion,
    head_sha: sha,
    name: 'CI',
    head_commit: { message: `commit ${String(id)}\n\ncorps` },
  };
}

/** Double de GitHubHttp : runs de `main` par dépôt, ou une erreur. */
class FakeGitHub {
  public runs = new Map<string, unknown[]>();
  public error: Error | undefined;
  public readonly paths: string[] = [];

  public get(path: string): Promise<unknown> {
    this.paths.push(path);
    if (this.error) return Promise.reject(this.error);
    const repo = /^\/repos\/([^/]+\/[^/]+)\/actions\/runs\?/.exec(path)?.[1] ?? '';
    return Promise.resolve({ workflow_runs: this.runs.get(decodeURIComponent(repo)) ?? [] });
  }
}

function pr(number: number, fields: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    repo: REPO,
    number,
    title: `PR ${String(number)}`,
    url: `https://github.com/${REPO}/pull/${String(number)}`,
    draft: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...fields,
  };
}

function status(number: number, fields: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    repo: REPO,
    number,
    headSha: SHA_1,
    ci: 'success',
    changesRequested: false,
    reviewed: false,
    openedAt: new Date('2026-01-01T00:00:00Z'),
    ...fields,
  };
}

interface SetupOptions {
  readonly state?: InMemoryStateStore;
  readonly config?: CiPrAlertsConfig;
  /** Réponse du contrôle du salon (privé par défaut). */
  readonly visibility?: boolean | Error;
  /** `false` : `ready` n'est pas encore arrivé. */
  readonly ready?: boolean;
}

/** Module connecté (`ready` émis) sur un salon privé, sauf indication contraire. */
function setup(options: SetupOptions = {}) {
  const github = new FakeGitHub();
  const pullRequests = new FakePullRequestClient();
  const channel = new FakeChannelMessenger();
  channel.visibility = options.visibility ?? false;
  const state = options.state ?? new InMemoryStateStore();
  const logger = new FakeLogger();
  const alerts = new CiPrAlerts({
    pullRequests,
    github,
    channel,
    daily: new DailyAlerts({
      channel,
      channelId: CHANNEL_ID,
      state,
      timezone: 'Europe/Paris',
      logger,
      now: () => new Date('2026-12-31T13:32:00Z'),
    }),
    state,
    config: options.config ?? CONFIG,
    logger,
  });
  if (options.ready ?? true) void alerts.events.ready?.();
  return { alerts, github, pullRequests, channel, state, logger };
}

/** Dernière version de l'encadré du jour. */
function description(channel: FakeChannelMessenger): string {
  const embeds = [...channel.posted, ...channel.edited].flatMap((m) => m.message.embed ?? []);
  return embeds.at(-1)?.data.description ?? '';
}

/** Nombre d'alertes du jour, lu dans le décompte de l'encadré. */
function total(channel: FakeChannelMessenger): number {
  const count = description(channel).split('\n')[0] ?? '';
  return [...count.matchAll(/\d+/g)].reduce((sum, [n]) => sum + Number(n), 0);
}

/** Ids de run et numéros de PR de la page 1, du plus ancien au plus récent. */
const ids = (channel: FakeChannelMessenger) =>
  [...description(channel).matchAll(/\/(?:runs|pull)\/(\d+)\)/g)].map((m) => m[1]).reverse();

/** Encadrés postés, puis notifications (texte seul). */
const embedsPosted = (channel: FakeChannelMessenger) =>
  channel.posted.filter((m) => m.message.embed !== undefined);
const notifications = (channel: FakeChannelMessenger) =>
  channel.posted.flatMap((m) => m.message.content ?? []);

describe('CiPrAlerts : configuration', () => {
  it('tâche planifiée chaque minute par défaut', () => {
    const { alerts } = setup();
    expect(alerts.tasks.map((t) => [t.name, t.cron])).toEqual([['poll', '* * * * *']]);
  });

  it.each([
    [{ channelId: CHANNEL_ID, repos: [] }, 'ALERTS_REPOS'],
    [{ channelId: CHANNEL_ID, repos: ['a/..'] }, 'ALERTS_REPOS'],
    [{ channelId: CHANNEL_ID, repos: ['../x'] }, 'ALERTS_REPOS'],
    [
      { channelId: CHANNEL_ID, repos: Array.from({ length: 11 }, (_, i) => `o/r${String(i)}`) },
      'ALERTS_REPOS',
    ],
    [{ channelId: 'salon', repos: [REPO] }, 'ALERTS_CHANNEL_ID'],
  ])('start() refuse une config invalide (%j)', async (config, code) => {
    await expect(setup({ config }).alerts.start()).rejects.toMatchObject({ code });
  });

  it('start() efface les alertes de la veille, avant toute connexion', async () => {
    const veille = {
      date: '2026-12-30',
      dirty: false,
      alerts: [],
      messageId: '900000000000000001',
    };
    const state = new InMemoryStateStore({ [DAY_KEY]: JSON.stringify(veille) });
    const { alerts, channel } = setup({ state, ready: false });
    await alerts.start();
    expect(JSON.parse(state.values.get(DAY_KEY) ?? '')).toEqual({
      date: '2026-12-31',
      alerts: [],
      dirty: false,
      archive: '900000000000000001',
    });
    expect([channel.posted, channel.edited]).toEqual([[], []]);
  });

  it('start() accepte une config valide', async () => {
    await expect(setup().alerts.start()).resolves.toBeUndefined();
  });
});

describe("CiPrAlerts : salon d'alertes privé (#61)", () => {
  /** Un échec de CI et une PR verte, tous deux à signaler, avec un état déjà pris comme base. */
  function withPendingAlerts(options: SetupOptions) {
    const state = new InMemoryStateStore({ [RUNS_KEY]: `{"${REPO}":[]}`, [PRS_KEY]: '{}' });
    const env = setup({ state, ...options });
    env.github.runs.set(REPO, [run(11, 'failure')]);
    env.pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    env.pullRequests.statuses.set(`${REPO}#7`, status(7));
    return { ...env, before: new Map(state.values) };
  }

  it('salon privé : le module est actif et envoie ses alertes', async () => {
    const { alerts, channel, logger } = withPendingAlerts({ visibility: false });
    await alerts.tick();
    expect(await alerts.channelIssue()).toBeUndefined();
    expect(channel.visibilityChecks).toEqual([CHANNEL_ID]);
    expect(total(channel)).toBe(2);
    expect(logger.byLevel('error')).toEqual([]);
  });

  it.each([
    ['public', true, 'salon-public', 'salon-public'],
    ['introuvable', new InvalidChannelError(), 'salon-illisible', 'salon-invalide'],
    [
      "illisible (erreur d'API)",
      Object.assign(new Error(`GET /channels/${CHANNEL_ID} ${REPO}`), { code: 'ECONNRESET' }),
      'salon-illisible',
      'ECONNRESET',
    ],
    ['illisible (erreur sans code)', new Error(CHANNEL_ID), 'salon-illisible', 'erreur'],
  ] as const)(
    'salon %s : ni lecture GitHub, ni état, ni envoi ; un seul journal, avec un code',
    async (_label, visibility, issue, code) => {
      const env = withPendingAlerts({ visibility });
      await env.alerts.tick();
      await env.alerts.tick();
      expect(await env.alerts.channelIssue()).toBe(issue);
      expect(env.channel.posted).toEqual([]);
      expect(env.github.paths).toEqual([]);
      expect(env.pullRequests.calls).toEqual([]);
      expect(env.state.values).toEqual(env.before);
      expect(env.logger.entries.map((e) => [e.level, e.context])).toEqual([['error', { code }]]);
      const logs = JSON.stringify(env.logger.entries);
      expect(logs).not.toContain(REPO);
      expect(logs).not.toContain(CHANNEL_ID);
    },
  );

  it('avant ready : aucun passage ni contrôle, puis actif', async () => {
    const { alerts, channel, github } = withPendingAlerts({ ready: false });
    await alerts.tick();
    expect(channel.visibilityChecks).toEqual([]);
    expect(github.paths).toEqual([]);
    await alerts.events.ready?.();
    await alerts.tick();
    expect(total(channel)).toBe(2);
  });

  it('un passage pendant le contrôle attend son résultat', async () => {
    const { alerts, channel, github } = withPendingAlerts({ ready: false });
    let answer: (isPublic: boolean) => void = () => undefined;
    channel.isPublic = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const ready = alerts.events.ready?.();
    const tick = alerts.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(github.paths).toEqual([]);
    answer(true);
    await Promise.all([ready, tick]);
    expect(github.paths).toEqual([]);
    expect(channel.posted).toEqual([]);
  });

  it('BotHealth.ready avant CiPrAlerts.ready : le DM signale quand même le salon public', async () => {
    const { alerts, channel } = setup({ visibility: true, ready: false });
    const messenger = new FakeMessenger();
    const health = new BotHealth({
      messenger,
      disabledModules: () => [],
      incomplete: [],
      alertsChannel: () => alerts.channelIssue(),
      logger: new FakeLogger(),
    });
    await health.events.ready?.();
    expect(messenger.sent).toEqual([expect.stringContaining("salon d'alertes public")]);
    await alerts.events.ready?.();
    expect(channel.visibilityChecks).toHaveLength(1);
    expect(messenger.sent).toHaveLength(1);
  });

  it('contrôle une seule fois, même si ready revient', async () => {
    const { alerts, channel } = setup({ visibility: true });
    await alerts.events.ready?.();
    await alerts.events.ready?.();
    expect(channel.visibilityChecks).toHaveLength(1);
  });
});

describe('CiPrAlerts : CI de main', () => {
  it('ne lit que les runs de main, avec le dépôt encodé', async () => {
    const { alerts, github } = setup();
    await alerts.tick();
    expect(github.paths).toEqual([
      `/repos/octo-user/projet/actions/runs?branch=main&exclude_pull_requests=true&per_page=10`,
    ]);
  });

  it('premier passage : les échecs déjà là servent de base, sans alerte', async () => {
    const { alerts, github, channel, state } = setup();
    github.runs.set(REPO, [run(10, 'failure')]);
    await alerts.tick();
    expect(channel.posted).toEqual([]);
    expect(JSON.parse(state.values.get(RUNS_KEY) ?? '{}')).toEqual({ [REPO]: ['10'] });
  });

  it('CI rouge : une seule alerte, dans le salon, puis rien au passage suivant', async () => {
    const { alerts, github, channel } = setup();
    await alerts.tick();
    github.runs.set(REPO, [run(11, 'failure'), run(10, 'success')]);
    await alerts.tick();
    await alerts.tick();
    expect(total(channel)).toBe(1);
    expect(channel.posted.every((m) => m.channelId === CHANNEL_ID)).toBe(true);
    expect(description(channel)).toBe(
      [
        '1 échec CI',
        '',
        '14:32 · 🔴 **CI en échec** · `projet`',
        'CI · `1111111` commit 11 · [Voir le run](https://github.com/octo-user/projet/actions/runs/11)',
      ].join('\n'),
    );
    expect(channel.sent).toEqual([]);
  });

  it('même run revu après un redémarrage : aucune nouvelle alerte', async () => {
    const state = new InMemoryStateStore();
    const first = setup({ state });
    await first.alerts.tick();
    first.github.runs.set(REPO, [run(11, 'failure')]);
    await first.alerts.tick();
    expect(total(first.channel)).toBe(1);

    const second = setup({ state });
    second.github.runs.set(REPO, [run(11, 'failure')]);
    await second.alerts.tick();
    expect(second.channel.posted).toEqual([]);
  });

  it('ignore les runs en cours, réussis, annulés ou mal formés', async () => {
    const { alerts, github, channel } = setup();
    await alerts.tick();
    github.runs.set(REPO, [
      run(20, null, 'in_progress'),
      run(21, 'success'),
      run(22, 'cancelled'),
      run(23, 'skipped'),
      { ...run(24, 'failure'), head_sha: '../../x' },
      { ...run(25, 'failure'), id: '25' },
    ]);
    await alerts.tick();
    expect(channel.posted).toEqual([]);
  });

  it('plusieurs nouveaux échecs : une alerte chacun, dans l’ordre', async () => {
    const { alerts, github, channel } = setup();
    await alerts.tick();
    github.runs.set(REPO, [run(31, 'timed_out'), run(30, 'failure')]);
    await alerts.tick();
    expect(ids(channel)).toEqual(['30', '31']);
  });

  it('runs indisponibles : journalise le code seulement, sans dépôt', async () => {
    const { alerts, github, logger } = setup();
    github.error = new GitHubError('503');
    await alerts.tick();
    expect(logger.byLevel('warn').map((e) => e.context)).toContainEqual({ code: '503' });
    expect(JSON.stringify(logger.entries)).not.toContain(REPO);
  });

  it('envoi raté : l’alerte reste à faire et repart au passage suivant', async () => {
    const { alerts, github, channel, logger } = setup();
    await alerts.tick();
    github.runs.set(REPO, [run(11, 'failure')]);
    channel.error = Object.assign(new Error(`refusé ${CHANNEL_ID}`), { code: 'salon-invalide' });
    await alerts.tick();
    await alerts.tick();
    // Erreur répétée : journalisée une seule fois, avec le code seulement.
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([{ code: 'salon-invalide' }]);
    channel.error = undefined;
    await alerts.tick();
    expect(total(channel)).toBe(1);
  });
});

describe('CiPrAlerts : PR à CI verte sans changement demandé', () => {
  it('CI verte et aucun changement demandé : une alerte, une seule', async () => {
    const { alerts, pullRequests, channel } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    await alerts.tick();
    expect(total(channel)).toBe(1);
    expect(description(channel)).toContain(
      '🟢 **CI verte** · `projet` #7\nPR 7 · [Voir la PR](https://github.com/octo-user/projet/pull/7)',
    );
  });

  it.each([
    ['CI rouge', { ci: 'failure' }],
    ['CI en cours', { ci: 'pending' }],
    ['sans CI', { ci: 'none' }],
    ['changements demandés', { changesRequested: true }],
  ] as const)('pas d’alerte : %s', async (_label, fields) => {
    const { alerts, pullRequests, channel } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7, fields));
    await alerts.tick();
    expect(channel.posted).toEqual([]);
  });

  it('nouveau commit, puis de nouveau verte : une nouvelle alerte', async () => {
    const { alerts, pullRequests, channel } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    pullRequests.statuses.set(`${REPO}#7`, status(7, { headSha: SHA_2, ci: 'pending' }));
    await alerts.tick();
    expect(total(channel)).toBe(1);
    pullRequests.statuses.set(`${REPO}#7`, status(7, { headSha: SHA_2 }));
    await alerts.tick();
    await alerts.tick();
    expect(total(channel)).toBe(2);
  });

  it('même tête, verte puis changements demandés puis verte : pas de seconde alerte', async () => {
    const { alerts, pullRequests, channel } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    pullRequests.statuses.set(`${REPO}#7`, status(7, { changesRequested: true }));
    await alerts.tick();
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    expect(total(channel)).toBe(1);
  });

  it('redémarrage : une PR déjà signalée ne l’est pas à nouveau', async () => {
    const state = new InMemoryStateStore();
    const first = setup({ state });
    await first.alerts.tick(); // premier passage sans PR : base vide
    first.pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    first.pullRequests.statuses.set(`${REPO}#7`, status(7));
    await first.alerts.tick();
    const second = setup({ state });
    second.pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    second.pullRequests.statuses.set(`${REPO}#7`, status(7));
    await second.alerts.tick();
    expect(total(first.channel)).toBe(1);
    expect(second.channel.posted).toEqual([]);
  });

  it('ignore les brouillons et les dépôts hors ALERTS_REPOS, sans lire leur statut', async () => {
    const { alerts, pullRequests, channel } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    pullRequests.open = {
      pullRequests: [pr(1, { draft: true }), pr(2, { repo: 'octo-user/autre' })],
      truncated: false,
    };
    await alerts.tick();
    expect(pullRequests.calls.filter((c) => c.startsWith('status'))).toEqual([]);
    expect(channel.posted).toEqual([]);
  });

  it('oublie une PR fermée, sauf si la liste est incomplète', async () => {
    const { alerts, pullRequests, state } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    expect(Object.keys(JSON.parse(state.values.get(PRS_KEY) ?? '{}') as object)).toEqual([
      `${REPO}#7`,
    ]);
    pullRequests.open = { pullRequests: [], truncated: true };
    await alerts.tick();
    expect(Object.keys(JSON.parse(state.values.get(PRS_KEY) ?? '{}') as object)).toEqual([
      `${REPO}#7`,
    ]);
    pullRequests.open = { pullRequests: [], truncated: false };
    await alerts.tick();
    expect(JSON.parse(state.values.get(PRS_KEY) ?? '{}')).toEqual({});
  });

  it(`lit au plus ${String(MAX_PRS_PER_TICK)} statuts par passage, à tour de rôle`, async () => {
    const { alerts, pullRequests, channel } = setup();
    await alerts.tick(); // premier passage sans PR : base vide
    const count = MAX_PRS_PER_TICK + 3;
    pullRequests.open = {
      pullRequests: Array.from({ length: count }, (_, i) => pr(i + 1)),
      truncated: false,
    };
    for (let n = 1; n <= count; n++) pullRequests.statuses.set(`${REPO}#${String(n)}`, status(n));
    await alerts.tick();
    expect(pullRequests.calls.filter((c) => c.startsWith('status'))).toHaveLength(MAX_PRS_PER_TICK);
    await alerts.tick();
    expect(total(channel)).toBe(count);
  });

  it('une seule recherche de PR par passage', async () => {
    const { alerts, pullRequests } = setup();
    await alerts.tick();
    expect(pullRequests.calls.filter((c) => c === 'open')).toHaveLength(1);
  });

  it('PR ou statut indisponible : code seulement dans le journal', async () => {
    const { alerts, pullRequests, logger } = setup();
    pullRequests.error = new GitHubError('403');
    await alerts.tick();
    expect(logger.byLevel('warn').map((e) => e.context)).toContainEqual({ code: '403' });
  });
});

describe('CiPrAlerts : base, Re-run, casse', () => {
  it('premier passage avec des PR déjà vertes : aucune alerte (base), puis seulement les nouvelles', async () => {
    const { alerts, pullRequests, channel, state } = setup();
    pullRequests.open = { pullRequests: [pr(1), pr(2)], truncated: false };
    pullRequests.statuses.set(`${REPO}#1`, status(1));
    pullRequests.statuses.set(`${REPO}#2`, status(2, { ci: 'pending' }));
    await alerts.tick();
    await alerts.tick();
    expect(channel.posted).toEqual([]);
    expect(JSON.parse(state.values.get(PRS_KEY) ?? '{}')).toEqual({
      [`${REPO}#1`]: SHA_1,
      [`${REPO}#2`]: '-',
    });

    // Une PR vue non verte dans la base, qui le devient : alerte.
    pullRequests.statuses.set(`${REPO}#2`, status(2));
    // Une PR ouverte après la base, déjà verte : alerte.
    pullRequests.open = { pullRequests: [pr(1), pr(2), pr(3)], truncated: false };
    pullRequests.statuses.set(`${REPO}#3`, status(3));
    await alerts.tick();
    expect(ids(channel)).toEqual(['2', '3']);
  });

  it('PR non lues au premier passage (au-delà du plafond) : base prise à leur première lecture', async () => {
    const { alerts, pullRequests, channel } = setup();
    const count = MAX_PRS_PER_TICK + 3;
    pullRequests.open = {
      pullRequests: Array.from({ length: count }, (_, i) => pr(i + 1)),
      truncated: false,
    };
    for (let n = 1; n <= count; n++) pullRequests.statuses.set(`${REPO}#${String(n)}`, status(n));
    await alerts.tick();
    await alerts.tick();
    await alerts.tick();
    expect(channel.posted).toEqual([]);
  });

  it('dépôt de PR dont la casse diffère de ALERTS_REPOS : surveillé, une seule alerte', async () => {
    const config = { channelId: CHANNEL_ID, repos: ['Octo-User/Projet'] };
    const { alerts, pullRequests, channel } = setup({ config });
    await alerts.tick();
    pullRequests.open = { pullRequests: [pr(7, { repo: REPO })], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    await alerts.tick();
    expect(total(channel)).toBe(1);
    expect(description(channel)).toContain('`projet` #7');
  });

  it('Re-run en échec : nouvelle alerte pour la nouvelle tentative, une seule', async () => {
    const { alerts, github, channel } = setup();
    await alerts.tick();
    github.runs.set(REPO, [{ ...run(11, 'failure'), run_attempt: 1 }]);
    await alerts.tick();
    github.runs.set(REPO, [{ ...run(11, 'failure'), run_attempt: 2 }]);
    await alerts.tick();
    await alerts.tick();
    expect(total(channel)).toBe(2);
    expect(ids(channel)).toEqual(['11', '11']);
  });

  it.each([undefined, '2', 1.5, -1, Number.MAX_SAFE_INTEGER + 1])(
    'run_attempt invalide (%s) : l’id seul sert de clé',
    async (attempt) => {
      const { alerts, github, channel } = setup();
      await alerts.tick();
      github.runs.set(REPO, [run(11, 'failure')]);
      await alerts.tick();
      github.runs.set(REPO, [{ ...run(11, 'failure'), run_attempt: attempt }]);
      await alerts.tick();
      expect(total(channel)).toBe(1);
    },
  );
});

describe('CiPrAlerts : état conservé', () => {
  it('liste des PR tronquée : l’état est gardé, et la PR revue ne donne pas de seconde alerte', async () => {
    const { alerts, pullRequests, channel, state } = setup();
    await alerts.tick();
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    expect(total(channel)).toBe(1);

    // La PR n'apparaît pas dans une liste tronquée : son état reste.
    pullRequests.open = { pullRequests: [pr(8, { repo: 'octo-user/autre' })], truncated: true };
    await alerts.tick();
    expect(JSON.parse(state.values.get(PRS_KEY) ?? '{}')).toEqual({ [`${REPO}#7`]: SHA_1 });

    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    await alerts.tick();
    expect(total(channel)).toBe(1);
  });

  it('une clé __proto__ dans state.json reste une donnée', async () => {
    const stored = `{"__proto__":["1"],"${REPO}":["10"]}`;
    const state = new InMemoryStateStore({ [RUNS_KEY]: stored });
    const { alerts, github, channel } = setup({ state });
    github.runs.set(REPO, [run(11, 'failure'), run(10, 'failure')]);
    await alerts.tick();
    expect(total(channel)).toBe(1);

    const written = JSON.parse(state.values.get(RUNS_KEY) ?? '{}') as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(written, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(written, '__proto__')?.value).toEqual(['1']);
    expect(written[REPO]).toEqual(['11', '10']);
  });
});

describe('CiPrAlerts : état non écrit', () => {
  function failingState() {
    const state = new InMemoryStateStore();
    state.set = () =>
      Promise.reject(Object.assign(new Error('/chemin/factice/state.json'), { code: 'EACCES' }));
    return state;
  }

  it('set() qui échoue toujours : une alerte par run et par tête au plus, une seule erreur par clé', async () => {
    const { alerts, github, pullRequests, channel, logger } = setup({ state: failingState() });
    await alerts.tick();
    github.runs.set(REPO, [run(11, 'failure')]);
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    for (let i = 0; i < 5; i++) await alerts.tick();

    expect(total(channel)).toBe(2);
    expect(logger.byLevel('error').map((e) => [e.message, e.context])).toEqual([
      ["échec de l'écriture de l'état des alertes", { code: 'EACCES' }],
      ["échec de l'écriture des alertes du jour", { code: 'EACCES' }],
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain('/chemin/factice');
  });

  it('set() qui échoue dès le premier passage : un nouvel échec de CI donne bien une alerte', async () => {
    const { alerts, github, channel } = setup({ state: failingState() });
    github.runs.set(REPO, [run(10, 'failure')]);
    await alerts.tick();
    expect(channel.posted).toEqual([]);
    github.runs.set(REPO, [run(11, 'failure'), run(10, 'failure')]);
    await alerts.tick();
    await alerts.tick();
    expect(ids(channel)).toEqual(['11']);
  });

  it('écriture rétablie : l’erreur suivante est de nouveau journalisée', async () => {
    const state = new InMemoryStateStore();
    const realSet = state.set.bind(state);
    let fail = true;
    state.set = (k, v) =>
      fail ? Promise.reject(Object.assign(new Error('x'), { code: 'ENOSPC' })) : realSet(k, v);
    const { alerts, github, logger } = setup({ state });
    await alerts.tick();
    fail = false;
    github.runs.set(REPO, [run(11, 'failure')]);
    await alerts.tick();
    fail = true;
    github.runs.set(REPO, [run(12, 'failure'), run(11, 'failure')]);
    await alerts.tick();
    const errors = logger.byLevel('error').filter((e) => e.message.includes("l'état des alertes"));
    expect(errors.map((e) => e.context)).toEqual([{ code: 'ENOSPC' }, { code: 'ENOSPC' }]);
  });
});

describe('CiPrAlerts : passages', () => {
  it('ignore un passage tant que le précédent tourne', async () => {
    const { alerts, github, logger } = setup();
    let release: () => void = () => undefined;
    github.get = (path: string) => {
      github.paths.push(path);
      return new Promise((resolve) => {
        release = () => {
          resolve({ workflow_runs: [] });
        };
      });
    };
    const first = alerts.tick();
    await alerts.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(github.paths).toHaveLength(1);
    expect(logger.byLevel('warn').map((e) => e.message)).toEqual([
      'passage précédent en cours, passage ignoré',
    ]);
    release();
    await first;
  });

  it('repart de zéro si l’état est illisible', async () => {
    const state = new InMemoryStateStore({ [RUNS_KEY]: '{pas du json', [PRS_KEY]: '[]' });
    const { alerts, github, channel } = setup({ state });
    github.runs.set(REPO, [run(11, 'failure')]);
    await alerts.tick();
    expect(channel.posted).toEqual([]);
  });
});

describe('CiPrAlerts : notification du passage de main au rouge (#87)', () => {
  const OTHER = 'octo-user/autre';
  const inWorkflow = (workflow: number, raw: ReturnType<typeof run>) => ({
    ...raw,
    workflow_id: workflow,
  });

  /** Module dont la base est prise ; `poll` : un passage avec ces runs, du plus récent au plus ancien. */
  async function started(options: SetupOptions = {}) {
    const env = setup(options);
    await env.alerts.tick();
    const poll = async (...runs: unknown[]) => {
      env.github.runs.set(REPO, runs);
      await env.alerts.tick();
    };
    return { ...env, poll };
  }

  it('rouge, vert, rouge : 2 notifications, avec le lien du même encadré', async () => {
    const { channel, poll } = await started();
    await poll(run(11, 'failure'));
    await poll(run(12, 'success'), run(11, 'failure'));
    expect(notifications(channel)).toHaveLength(1);
    expect(description(channel)).toContain('1 échec CI · 1 CI rétablie');
    expect(description(channel)).toContain(
      '✅ **CI rétablie** · `projet`\nCI · `1111111` commit 12',
    );
    await poll(run(13, 'failure'), run(12, 'success'), run(11, 'failure'));
    await poll(run(13, 'failure'), run(12, 'success'), run(11, 'failure'));
    const url = `https://discord.com/channels/400000000000000004/${CHANNEL_ID}/900000000000000001`;
    const text = `🔴 **CI en échec sur \`main\`** · \`projet\` · CI · [Voir les alertes du jour](${url})`;
    expect(notifications(channel)).toEqual([text, text]);
    expect(embedsPosted(channel)).toHaveLength(1);
    expect(ids(channel)).toEqual(['11', '12', '13']);
  });

  it('deux échecs sans vert : 1 notification, y compris après un run annulé ou un Re-run', async () => {
    const { channel, poll } = await started();
    await poll(run(11, 'failure'));
    await poll(run(12, 'cancelled'), run(11, 'failure'));
    await poll(run(13, 'failure'), run(12, 'cancelled'), run(11, 'failure'));
    await poll({ ...run(13, 'failure'), run_attempt: 2 }, run(11, 'failure'));
    expect(total(channel)).toBe(3);
    expect(notifications(channel)).toHaveLength(1);
  });

  it('Re-run réussi du même run : retour au vert, puis une nouvelle notification', async () => {
    const { channel, poll } = await started();
    await poll(run(11, 'failure'));
    await poll({ ...run(11, 'success'), run_attempt: 2 });
    await poll(run(12, 'failure'), { ...run(11, 'success'), run_attempt: 2 });
    expect(notifications(channel)).toHaveLength(2);
  });

  it('autre workflow : sa réussite ne rend pas main vert, son échec notifie (#94)', async () => {
    const { channel, poll } = await started();
    const red = inWorkflow(1, run(11, 'failure'));
    await poll(red);
    await poll(inWorkflow(2, run(12, 'success')), red);
    expect(total(channel)).toBe(1);
    await poll(inWorkflow(2, run(13, 'failure')), inWorkflow(2, run(12, 'success')), red);
    expect(total(channel)).toBe(2);
    expect(notifications(channel)).toHaveLength(2);
  });

  it('rouge puis vert entre deux passages : dans l’encadré, sans notification', async () => {
    const { channel, poll } = await started();
    await poll(run(12, 'success'), run(11, 'failure'));
    await poll(run(12, 'success'), run(11, 'failure'));
    expect(ids(channel)).toEqual(['11', '12']);
    expect(notifications(channel)).toEqual([]);
  });

  it('déjà rouge au premier passage : ni alerte, ni notification pour l’échec suivant', async () => {
    const { alerts, github, channel } = setup();
    github.runs.set(REPO, [run(10, 'failure')]);
    await alerts.tick();
    github.runs.set(REPO, [run(11, 'failure'), run(10, 'failure')]);
    await alerts.tick();
    expect(total(channel)).toBe(1);
    expect(notifications(channel)).toEqual([]);
  });

  it('chaque dépôt a son état', async () => {
    const config = { channelId: CHANNEL_ID, repos: [REPO, OTHER] };
    const { channel, github, poll } = await started({ config });
    await poll(run(11, 'failure'));
    github.runs.set(OTHER, [run(21, 'failure')]);
    await poll(run(11, 'failure'));
    expect(notifications(channel).map((t) => /`(projet|autre)`/.exec(t)?.[1])).toEqual([
      'projet',
      'autre',
    ]);
  });

  it('redémarrage : main toujours rouge ne notifie pas à nouveau', async () => {
    const state = new InMemoryStateStore();
    await (await started({ state })).poll(run(11, 'failure'));
    const second = await started({ state });
    await second.poll(run(12, 'failure'), run(11, 'failure'));
    expect(notifications(second.channel)).toEqual([]);
    expect(second.channel.edited).toHaveLength(1);
  });

  it('notification refusée par Discord : retentée au passage suivant, une seule fois envoyée', async () => {
    const { channel, logger, poll } = await started();
    const post = channel.post.bind(channel);
    channel.post = (id, message) =>
      message.embed ? post(id, message) : Promise.reject(new InvalidChannelError());
    await poll(run(11, 'failure'));
    expect(notifications(channel)).toEqual([]);
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([{ code: 'salon-invalide' }]);
    channel.post = post;
    await poll(run(11, 'failure'));
    await poll(run(11, 'failure'));
    expect(notifications(channel)).toHaveLength(1);
  });

  it('première ligne de commit et nom de workflow très longs : coupés à 120 dans l’état', async () => {
    const { state, poll } = await started();
    await poll({
      ...run(11, 'failure'),
      name: 'w'.repeat(50_000),
      head_commit: { message: `${'t'.repeat(50_000)}\n\ncorps` },
    });
    const stored = state.values.get(DAY_KEY) ?? '';
    expect(JSON.parse(stored)).toMatchObject({
      alerts: [{ title: `${'t'.repeat(119)}…`, workflow: `${'w'.repeat(119)}…` }],
    });
    expect(stored.length).toBeLessThan(600);
  });

  it('journal : ni titre, ni commit, ni workflow, ni dépôt ; des codes et des compteurs', async () => {
    const { channel, logger, pullRequests, poll } = await started();
    pullRequests.open = { pullRequests: [pr(7, { title: 'TITRE-SECRET' })], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    const secret = { name: 'WORKFLOW-SECRET', head_commit: { message: 'COMMIT-SECRET' } };
    await poll({ ...run(11, 'failure'), ...secret });
    channel.error = new InvalidChannelError();
    await poll({ ...run(12, 'success'), ...secret });
    expect(logger.entries.length).toBeGreaterThanOrEqual(5);
    for (const { context } of logger.entries) {
      expect(Object.keys(context ?? {}).every((key) => key === 'code')).toBe(true);
    }
    expect(JSON.stringify(logger.entries)).not.toMatch(/secret|octo-user/i);
  });

  it('PR à CI verte : modifie l’encadré, sans nouveau message', async () => {
    const { channel, pullRequests, poll } = await started();
    await poll(run(11, 'failure'));
    const before = channel.posted.length;
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await poll(run(11, 'failure'));
    expect(channel.posted).toHaveLength(before);
    expect(channel.edited).toHaveLength(1);
    expect(description(channel)).toContain('1 échec CI · 1 CI verte');
  });

  it.each(['{', '[]', '{"octo-user/projet":{"red":{"x":1,"5":"y"},"notify":true}}'])(
    'état de main abîmé (%s) : aucune notification inventée',
    async (stored) => {
      const state = new InMemoryStateStore({ [MAIN_KEY]: stored, [RUNS_KEY]: `{"${REPO}":[]}` });
      const { channel } = await started({ state });
      expect(channel.posted).toEqual([]);
    },
  );
});

describe('CiPrAlerts : rouge suivi par workflow (#94)', () => {
  /** Run du workflow `workflow`, nommé `W<workflow>` sauf indication contraire. */
  const wf = (workflow: number, id: number, conclusion: string, name = `W${String(workflow)}`) => ({
    ...run(id, conclusion),
    workflow_id: workflow,
    name,
  });

  /** Module dont la base des runs est prise, avec cet état de `main` ; `poll` comme ci-dessus. */
  function withMain(main?: unknown, known: readonly string[] = []) {
    const state = new InMemoryStateStore({ [RUNS_KEY]: JSON.stringify({ [REPO]: known }) });
    if (main !== undefined) state.values.set(MAIN_KEY, JSON.stringify({ [REPO]: main }));
    return restart(state);
  }

  function restart(state: InMemoryStateStore) {
    const env = setup({ state });
    const poll = async (...runs: unknown[]) => {
      env.github.runs.set(REPO, runs);
      await env.alerts.tick();
    };
    const stored = () =>
      (JSON.parse(state.values.get(MAIN_KEY) ?? '{}') as Record<string, unknown>)[REPO];
    return { ...env, poll, stored };
  }

  /** Refuse les notifications, pas l'encadré ; renvoie de quoi rétablir l'envoi. */
  function refuseNotifications(channel: FakeChannelMessenger): () => void {
    const post = channel.post.bind(channel);
    channel.post = (id, message) =>
      message.embed ? post(id, message) : Promise.reject(new InvalidChannelError());
    return () => {
      channel.post = post;
    };
  }

  /** Noms des workflows de chaque notification (`-` s'ils manquent). */
  const named = (channel: FakeChannelMessenger) =>
    notifications(channel).map(
      (text) => / · (W\d+(?:, W\d+)*(?: \+ \d+)?) · /.exec(text)?.[1] ?? '-',
    );

  it('A rouge puis de nouveau en échec : 1 notification', async () => {
    const { channel, poll } = withMain();
    await poll(wf(1, 11, 'failure'));
    await poll(wf(1, 12, 'failure'), wf(1, 11, 'failure'));
    expect(total(channel)).toBe(2);
    expect(named(channel)).toEqual(['W1']);
  });

  it('A reste rouge, puis B passe au rouge : 1 notification, qui nomme B', async () => {
    const { channel, poll } = withMain();
    const a = wf(1, 11, 'failure');
    await poll(a);
    await poll(wf(2, 12, 'failure'), a);
    await poll(wf(2, 12, 'failure'), a);
    expect(named(channel)).toEqual(['W1', 'W2']);
  });

  it('un seul commit fait échouer 2 workflows dans le même passage : 1 notification, qui les nomme (#96)', async () => {
    const { channel, poll } = withMain();
    const commit = { head_sha: SHA_2, head_commit: { message: 'fix: un seul commit' } };
    const runs = [
      { ...wf(2, 12, 'failure'), ...commit },
      { ...wf(1, 11, 'failure'), ...commit },
    ];
    await poll(...runs);
    await poll(...runs);
    expect(named(channel)).toEqual(['W1, W2']);
    expect(total(channel)).toBe(2);
  });

  it('retour au vert de A : B reste rouge, sans « CI rétablie », et ne notifie pas de nouveau', async () => {
    const { channel, poll, stored } = withMain();
    await poll(wf(2, 12, 'failure'), wf(1, 11, 'failure'));
    await poll(wf(1, 13, 'success'), wf(2, 12, 'failure'));
    expect(stored()).toEqual({ red: { '2': 12 }, notify: {} });
    expect(description(channel)).not.toContain('CI rétablie');
    await poll(wf(2, 14, 'failure'), wf(1, 13, 'success'), wf(2, 12, 'failure'));
    expect(named(channel)).toEqual(['W1, W2']);
    await poll(wf(2, 15, 'success'));
    expect(description(channel)).toContain('1 CI rétablie');
  });

  it('retour au vert de A : la notification de B encore à envoyer part, pas celle de A', async () => {
    const { channel, poll, stored } = withMain();
    const accept = refuseNotifications(channel);
    await poll(wf(2, 12, 'failure'), wf(1, 11, 'failure'));
    expect(stored()).toEqual({ red: { '1': 11, '2': 12 }, notify: { '1': 'W1', '2': 'W2' } });
    accept();
    await poll(wf(1, 13, 'success'), wf(2, 12, 'failure'), wf(1, 11, 'failure'));
    expect(named(channel)).toEqual(['W2']);
    expect(stored()).toEqual({ red: { '2': 12 }, notify: {} });
  });

  it('A rouge, vert, rouge pendant que B reste rouge : 2 notifications pour A', async () => {
    const { channel, poll } = withMain();
    const b = wf(2, 10, 'failure');
    await poll(b);
    await poll(wf(1, 11, 'failure'), b);
    await poll(wf(1, 12, 'success'), b);
    await poll(wf(1, 13, 'failure'), b);
    expect(named(channel)).toEqual(['W2', 'W1', 'W1']);
  });

  it('redémarrage avant l’envoi : la notification part ensuite, avec son nom, une seule fois', async () => {
    const first = withMain();
    refuseNotifications(first.channel);
    await first.poll(wf(1, 11, 'failure'));
    const second = restart(first.state);
    await second.poll(wf(1, 11, 'failure'));
    await second.poll(wf(1, 11, 'failure'));
    expect(named(second.channel)).toEqual(['W1']);
  });

  it('ancien état déjà notifié : ni notification, ni « CI rétablie » au premier passage', async () => {
    const { channel, poll, stored } = withMain({ red: { '1': 11, '2': 12 }, notify: false }, [
      '12',
      '11',
    ]);
    const old = [wf(2, 12, 'failure'), wf(1, 11, 'failure')];
    await poll(...old);
    expect(channel.posted).toEqual([]);
    await poll(wf(3, 13, 'failure'), ...old);
    expect(named(channel)).toEqual(['W3']);
    expect(stored()).toEqual({ red: { '1': 11, '2': 12, '3': 13 }, notify: {} });
  });

  it('ancien état vert : aucun message au premier passage', async () => {
    const { channel, poll } = withMain({ red: {}, notify: false }, ['11']);
    await poll(wf(1, 12, 'success'), wf(1, 11, 'failure'));
    expect(channel.posted).toEqual([]);
  });

  it('ancien état encore à notifier : 1 notification au texte d’avant, puis le nouveau format', async () => {
    const { channel, poll, stored } = withMain({ red: { '5': 9 }, notify: true }, ['9']);
    await poll(wf(5, 9, 'failure'));
    await poll(wf(5, 9, 'failure'));
    expect(notifications(channel)).toEqual(['🔴 **CI en échec sur `main`** · `projet`']);
    expect(stored()).toEqual({ red: { '5': 9 }, notify: {} });
  });

  it('ancien état encore à notifier, 2 workflows toujours rouges : 1 seule notification', async () => {
    const { channel, poll, stored } = withMain({ red: { '5': 9, '6': 10 }, notify: true }, [
      '10',
      '9',
    ]);
    await poll(wf(6, 10, 'failure'), wf(5, 9, 'failure'));
    await poll(wf(6, 10, 'failure'), wf(5, 9, 'failure'));
    expect(notifications(channel)).toEqual(['🔴 **CI en échec sur `main`** · `projet`']);
    expect(stored()).toEqual({ red: { '5': 9, '6': 10 }, notify: {} });
  });

  it('ancien état encore à notifier, 2 workflows rouges dont un repasse au vert : 1 notification', async () => {
    const { channel, poll } = withMain({ red: { '5': 9, '6': 10 }, notify: true }, ['10', '9']);
    await poll(wf(5, 11, 'success'), wf(6, 10, 'failure'), wf(5, 9, 'failure'));
    expect(named(channel)).toEqual(['-']);
    expect(description(channel)).not.toContain('CI rétablie');
  });

  it('état relu : ids inconnus ou mal formés ignorés, nom coupé et échappé, ou omis s’il est invalide', async () => {
    const { channel, poll } = withMain({
      red: { '1': 11, '2': 12, '3': 13, '01': 14, '1e3': 15, '9007199254740993': 16, '4': -1 },
      notify: { '1': `*\n@everyone ${'x'.repeat(5000)}`, '2': { a: 1 }, '4': 'W4', '7': 'W7' },
    });
    await poll();
    expect(notifications(channel)).toEqual([
      `🔴 **CI en échec sur \`main\`** · \`projet\` · \\* \\@everyone ${'x'.repeat(27)}…`,
    ]);
  });

  it.each([null, 'W1', 1, ['W1']])('notify mal formé (%j) : rien à envoyer', async (notify) => {
    const { channel, poll } = withMain({ red: { '1': 11 }, notify });
    await poll();
    expect(channel.posted).toEqual([]);
  });

  it('nom de workflow très long : coupé à 120 avant d’être stocké', async () => {
    const { channel, poll, stored } = withMain();
    refuseNotifications(channel);
    await poll(wf(1, 11, 'failure', 'w'.repeat(50_000)));
    expect(stored()).toEqual({ red: { '1': 11 }, notify: { '1': `${'w'.repeat(119)}…` } });
  });

  it(`${String(MAX_RED_WORKFLOWS)} workflows rouges au plus : l’échec le plus ancien est oublié`, async () => {
    const ids = Array.from({ length: MAX_RED_WORKFLOWS + 5 }, (_, i) => i + 1);
    const { poll, stored } = withMain({
      red: Object.fromEntries(ids.map((id) => [id, 1000 - id])),
      notify: {},
    });
    await poll(wf(900, 2000, 'failure'));
    const { red } = stored() as { red: Record<string, number> };
    expect(Object.keys(red)).toHaveLength(MAX_RED_WORKFLOWS);
    expect(Object.keys(red).slice(-2)).toEqual([String(MAX_RED_WORKFLOWS - 1), '900']);
  });

  it(`60 workflows rouges stockés, GitHub en erreur : 1 notification, ${String(MAX_RED_WORKFLOWS)} workflows au plus`, async () => {
    const ids = Array.from({ length: 60 }, (_, i) => i + 1);
    const { alerts, github, channel } = withMain({
      red: Object.fromEntries(ids.map((id) => [id, 1000 + id])),
      notify: Object.fromEntries(ids.map((id) => [id, `W${String(id)}`])),
    });
    github.error = new GitHubError('invalid-response');
    await alerts.tick();
    expect(notifications(channel)).toEqual([
      `🔴 **CI en échec sur \`main\`** · \`projet\` · W11, W12, W13 + ${String(MAX_RED_WORKFLOWS - 3)}`,
    ]);
  });

  it('3 workflows au rouge au même passage : 1 notification et 3 alertes, puis 1 pour le suivant (#96)', async () => {
    const { channel, poll } = withMain();
    const runs = [
      wf(3, 13, 'failure', 'lint'),
      wf(2, 12, 'failure', 'check'),
      wf(1, 11, 'failure', 'Deploy'),
    ];
    await poll(...runs);
    expect(notifications(channel)).toHaveLength(1);
    expect(notifications(channel)[0]).toMatch(
      /· `projet` · Deploy, check, lint · \[Voir les alertes du jour\]\(\S+\)$/,
    );
    expect(description(channel)).toContain('3 échecs CI');
    expect(ids(channel)).toEqual(['11', '12', '13']);
    await poll(wf(4, 14, 'failure'), ...runs);
    expect(notifications(channel)).toHaveLength(2);
    expect(named(channel)[1]).toBe('W4');
  });

  it('2 dépôts au même passage : 1 notification chacun ; un refus pour l’un ne bloque pas l’autre (#96)', async () => {
    const OTHER = 'octo-user/autre';
    const state = new InMemoryStateStore({
      [RUNS_KEY]: JSON.stringify({ [REPO]: [], [OTHER]: [] }),
    });
    const config = { channelId: CHANNEL_ID, repos: [REPO, OTHER] };
    const { alerts, channel, github } = setup({ state, config });
    const post = channel.post.bind(channel);
    let refused = 0;
    channel.post = (id, message) => {
      if (!message.content?.includes('`projet`') || refused > 0) return post(id, message);
      refused += 1;
      return Promise.reject(new InvalidChannelError());
    };
    github.runs.set(REPO, [wf(2, 12, 'failure'), wf(1, 11, 'failure')]);
    github.runs.set(OTHER, [wf(4, 22, 'failure'), wf(3, 21, 'failure')]);
    await alerts.tick();
    expect(named(channel)).toEqual(['W3, W4']);
    expect(JSON.parse(state.values.get(MAIN_KEY) ?? '{}')).toEqual({
      [REPO]: { red: { '1': 11, '2': 12 }, notify: { '1': 'W1', '2': 'W2' } },
      [OTHER]: { red: { '3': 21, '4': 22 }, notify: {} },
    });
    await alerts.tick();
    await alerts.tick();
    expect(named(channel)).toEqual(['W3, W4', 'W1, W2']);
  });

  it('envoi refusé, puis un autre workflow au rouge : les deux partent ensemble, une fois (#96)', async () => {
    const { channel, poll, stored } = withMain();
    const accept = refuseNotifications(channel);
    await poll(wf(1, 11, 'failure'));
    expect(stored()).toEqual({ red: { '1': 11 }, notify: { '1': 'W1' } });
    accept();
    const runs = [wf(2, 12, 'failure'), wf(1, 11, 'failure')];
    await poll(...runs);
    await poll(...runs);
    expect(named(channel)).toEqual(['W1, W2']);
    expect(stored()).toEqual({ red: { '1': 11, '2': 12 }, notify: {} });
  });

  it('état d’un dépôt qui n’est plus surveillé : oublié', async () => {
    const state = new InMemoryStateStore({
      [MAIN_KEY]:
        '{"__proto__":{"red":{"1":1},"notify":true},"o/ancien":{"red":{"1":1},"notify":true}}',
      [RUNS_KEY]: `{"${REPO}":[]}`,
    });
    const { channel, poll } = restart(state);
    await poll(wf(1, 11, 'failure'));
    expect(named(channel)).toEqual(['W1']);
    expect(Object.keys(JSON.parse(state.values.get(MAIN_KEY) ?? '{}') as object)).toEqual([REPO]);
  });
});

describe('CiPrAlerts : boutons (#87)', () => {
  const OWNER_ID = '100000000000000001';
  const MESSAGE_ID = '900000000000000001';
  const NO_MENTION = { parse: [] };

  /** Bot complet avec 6 alertes du jour : le clic passe par le contrôle du propriétaire. */
  async function withSixAlerts() {
    const state = new InMemoryStateStore({ [RUNS_KEY]: `{"${REPO}":[]}`, [PRS_KEY]: '{}' });
    const env = setup({ state });
    env.github.runs.set(
      REPO,
      Array.from({ length: 6 }, (_, i) => run(16 - i, 'failure')),
    );
    await env.alerts.tick();
    return { ...env, ...(await connect(env)) };
  }

  async function connect(env: ReturnType<typeof setup>) {
    const client = new FakeClient();
    const bot = new Bot({
      client,
      scheduler: new FakeScheduler(),
      logger: env.logger,
      token: 'fake-discord-token',
      ownerUserId: OWNER_ID,
    });
    bot.register(env.alerts);
    await bot.start();
    const click = async (customId: string, userId = OWNER_ID, messageId = MESSAGE_ID) => {
      const interaction = Object.assign(fakeButtonInteraction({ customId, userId }), {
        message: { id: messageId },
      });
      client.emitInteraction(interaction as unknown as Interaction);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return interaction;
    };
    return { click };
  }

  it('le propriétaire change de page ; rien d’autre ne change', async () => {
    const { channel, state, click } = await withSixAlerts();
    const before = new Map(state.values);
    const posted = channel.posted.length;
    const interaction = await click('ci-alerts:2026-12-31:2');
    expect(interaction.deferred).toBe(true);
    expect(interaction.followUps).toEqual([]);
    expect(channel.edited).toHaveLength(1);
    expect(channel.edited[0]?.messageId).toBe(MESSAGE_ID);
    expect(ids(channel)).toEqual(['11']);
    expect(channel.posted).toHaveLength(posted);
    expect(state.values).toEqual(before);
  });

  it('un autre utilisateur est refusé, la page ne change pas', async () => {
    const { channel, click } = await withSixAlerts();
    const interaction = await click('ci-alerts:2026-12-31:2', '100000000000000002');
    expect(interaction.replies.map((r) => r.content)).toEqual(['Réservé au propriétaire du bot.']);
    expect(channel.edited).toEqual([]);
  });

  it.each([
    'ci-alerts:',
    'ci-alerts:2026-12-31',
    'ci-alerts:2026-12-31:0',
    'ci-alerts:2026-12-31:41',
    'ci-alerts:2026-12-31:2:x',
    'ci-alerts:2026-12-31:2\n',
    'ci-alerts:2026-12-31: 2',
    'ci-alerts:26-12-31:2',
  ])(
    'customId refusé (%j) : échec générique, rien n’est modifié ni recopié au journal',
    async (customId) => {
      const { channel, logger, click } = await withSixAlerts();
      const interaction = await click(customId);
      expect(interaction.deferred).toBe(true);
      expect(interaction.followUps.map((r) => r.content)).toEqual(["L'action a échoué."]);
      expect(channel.edited).toEqual([]);
      expect(logger.byLevel('error').map((e) => e.context)).toEqual([
        { module: 'ci-pr-alerts', code: 'bouton-invalide' },
      ]);
    },
  );

  it('ancien encadré : « Ce récap est archivé. », en éphémère, sans mention', async () => {
    const { channel, click } = await withSixAlerts();
    for (const interaction of [
      await click('ci-alerts:2026-12-30:2'),
      await click('ci-alerts:2026-12-31:2', OWNER_ID, '900000000000000009'),
    ]) {
      expect(interaction.followUps).toEqual([
        { content: ARCHIVED, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTION },
      ]);
    }
    expect(channel.edited).toEqual([]);
  });

  it('date impossible (2026-13-45) : bien formée, donc « Ce récap est archivé. »', async () => {
    const customId = 'ci-alerts:2026-13-45:1';
    expect(parseAlertsCustomId(customId)).toEqual({ date: '2026-13-45', page: 1 });
    const { channel, logger, click } = await withSixAlerts();
    const interaction = await click(customId);
    expect(interaction.followUps.map((r) => r.content)).toEqual(['Ce récap est archivé.']);
    expect(channel.edited).toEqual([]);
    expect(logger.byLevel('error')).toEqual([]);
  });

  it('après un redémarrage, les boutons de l’encadré du jour marchent', async () => {
    const { state } = await withSixAlerts();
    const second = setup({ state });
    const { click } = await connect(second);
    const interaction = await click('ci-alerts:2026-12-31:2');
    expect(interaction.followUps).toEqual([]);
    expect(second.channel.edited).toHaveLength(1);
    expect(ids(second.channel)).toEqual(['11']);
  });

  it('deferUpdate passe avant toute lecture de l’état', async () => {
    const { state } = await withSixAlerts();
    const second = setup({ state });
    const { click } = await connect(second);
    const order: string[] = [];
    const edit = second.channel.edit.bind(second.channel);
    second.channel.edit = (...args) => {
      order.push('edit');
      return edit(...args);
    };
    const interaction = fakeButtonInteraction({ customId: 'x', userId: OWNER_ID });
    interaction.deferUpdate = () => {
      order.push('defer');
      return Promise.resolve();
    };
    await second.alerts.buttons.handle(
      Object.assign(interaction, {
        customId: 'ci-alerts:2026-12-31:2',
        message: { id: MESSAGE_ID },
      }) as unknown as ButtonInteraction,
    );
    await click('ci-alerts:2026-12-31:1');
    expect(order).toEqual(['defer', 'edit', 'edit']);
  });
});
