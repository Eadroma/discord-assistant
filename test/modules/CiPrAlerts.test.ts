import { describe, expect, it } from 'vitest';
import {
  CiPrAlerts,
  MAX_PRS_PER_TICK,
  PRS_KEY,
  RUNS_KEY,
  type CiPrAlertsConfig,
} from '../../src/modules/CiPrAlerts.js';
import { GitHubError } from '../../src/services/GitHubHttp.js';
import type { OpenPullRequest, PullRequestStatus } from '../../src/services/PullRequestClient.js';
import { FakeChannelMessenger } from '../doubles/FakeChannelMessenger.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';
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

function setup(options: { state?: InMemoryStateStore; config?: CiPrAlertsConfig } = {}) {
  const github = new FakeGitHub();
  const pullRequests = new FakePullRequestClient();
  const channel = new FakeChannelMessenger();
  const state = options.state ?? new InMemoryStateStore();
  const logger = new FakeLogger();
  const alerts = new CiPrAlerts({
    pullRequests,
    github,
    channel,
    state,
    config: options.config ?? CONFIG,
    logger,
  });
  return { alerts, github, pullRequests, channel, state, logger };
}

const texts = (channel: FakeChannelMessenger) => channel.sent.map((m) => m.text);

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

  it('start() accepte une config valide', async () => {
    await expect(setup().alerts.start()).resolves.toBeUndefined();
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
    expect(channel.sent).toEqual([]);
    expect(JSON.parse(state.values.get(RUNS_KEY) ?? '{}')).toEqual({ [REPO]: [10] });
  });

  it('CI rouge : une seule alerte, dans le salon, puis rien au passage suivant', async () => {
    const { alerts, github, channel } = setup();
    await alerts.tick();
    github.runs.set(REPO, [run(11, 'failure'), run(10, 'success')]);
    await alerts.tick();
    await alerts.tick();
    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0]?.channelId).toBe(CHANNEL_ID);
    expect(channel.sent[0]?.text).toContain('**CI en échec sur `main`** · `octo-user/projet`');
    expect(channel.sent[0]?.text).toContain('Commit `1111111` : commit 11');
    expect(channel.sent[0]?.text).toContain('/actions/runs/11>');
  });

  it('même run revu après un redémarrage : aucune nouvelle alerte', async () => {
    const state = new InMemoryStateStore();
    const first = setup({ state });
    await first.alerts.tick();
    first.github.runs.set(REPO, [run(11, 'failure')]);
    await first.alerts.tick();
    expect(first.channel.sent).toHaveLength(1);

    const second = setup({ state });
    second.github.runs.set(REPO, [run(11, 'failure')]);
    await second.alerts.tick();
    expect(second.channel.sent).toEqual([]);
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
    expect(channel.sent).toEqual([]);
  });

  it('plusieurs nouveaux échecs : un message chacun, du plus ancien au plus récent', async () => {
    const { alerts, github, channel } = setup();
    await alerts.tick();
    github.runs.set(REPO, [run(31, 'timed_out'), run(30, 'failure')]);
    await alerts.tick();
    expect(texts(channel).map((t) => /runs\/(\d+)>/.exec(t)?.[1])).toEqual(['30', '31']);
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
    expect(channel.sent).toHaveLength(1);
  });
});

describe('CiPrAlerts : PR prêtes', () => {
  it('PR prête (CI verte, aucun changement demandé) : une alerte, une seule', async () => {
    const { alerts, pullRequests, channel } = setup();
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    await alerts.tick();
    expect(texts(channel)).toEqual([
      [
        '**PR prête** · `octo-user/projet` #7',
        'PR 7',
        '<https://github.com/octo-user/projet/pull/7>',
      ].join('\n'),
    ]);
  });

  it.each([
    ['CI rouge', { ci: 'failure' }],
    ['CI en cours', { ci: 'pending' }],
    ['sans CI', { ci: 'none' }],
    ['changements demandés', { changesRequested: true }],
  ] as const)('pas d’alerte : %s', async (_label, fields) => {
    const { alerts, pullRequests, channel } = setup();
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7, fields));
    await alerts.tick();
    expect(channel.sent).toEqual([]);
  });

  it('nouveau commit, puis à nouveau prête : une nouvelle alerte', async () => {
    const { alerts, pullRequests, channel } = setup();
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    pullRequests.statuses.set(`${REPO}#7`, status(7, { headSha: SHA_2, ci: 'pending' }));
    await alerts.tick();
    expect(channel.sent).toHaveLength(1);
    pullRequests.statuses.set(`${REPO}#7`, status(7, { headSha: SHA_2 }));
    await alerts.tick();
    await alerts.tick();
    expect(channel.sent).toHaveLength(2);
  });

  it('même tête, prête puis non prête puis prête : pas de second message', async () => {
    const { alerts, pullRequests, channel } = setup();
    pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    pullRequests.statuses.set(`${REPO}#7`, status(7, { changesRequested: true }));
    await alerts.tick();
    pullRequests.statuses.set(`${REPO}#7`, status(7));
    await alerts.tick();
    expect(channel.sent).toHaveLength(1);
  });

  it('redémarrage : une PR déjà signalée ne l’est pas à nouveau', async () => {
    const state = new InMemoryStateStore();
    const first = setup({ state });
    first.pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    first.pullRequests.statuses.set(`${REPO}#7`, status(7));
    await first.alerts.tick();
    const second = setup({ state });
    second.pullRequests.open = { pullRequests: [pr(7)], truncated: false };
    second.pullRequests.statuses.set(`${REPO}#7`, status(7));
    await second.alerts.tick();
    expect(first.channel.sent).toHaveLength(1);
    expect(second.channel.sent).toEqual([]);
  });

  it('ignore les brouillons et les dépôts hors ALERTS_REPOS, sans lire leur statut', async () => {
    const { alerts, pullRequests, channel } = setup();
    pullRequests.open = {
      pullRequests: [pr(1, { draft: true }), pr(2, { repo: 'octo-user/autre' })],
      truncated: false,
    };
    await alerts.tick();
    expect(pullRequests.calls).toEqual(['open']);
    expect(channel.sent).toEqual([]);
  });

  it('oublie une PR fermée, sauf si la liste est incomplète', async () => {
    const { alerts, pullRequests, state } = setup();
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
    const count = MAX_PRS_PER_TICK + 3;
    pullRequests.open = {
      pullRequests: Array.from({ length: count }, (_, i) => pr(i + 1)),
      truncated: false,
    };
    for (let n = 1; n <= count; n++) pullRequests.statuses.set(`${REPO}#${String(n)}`, status(n));
    await alerts.tick();
    expect(pullRequests.calls.filter((c) => c.startsWith('status'))).toHaveLength(MAX_PRS_PER_TICK);
    await alerts.tick();
    expect(channel.sent).toHaveLength(count);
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
    expect(channel.sent).toEqual([]);
  });
});
