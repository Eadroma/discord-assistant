import { describe, expect, it } from 'vitest';
import { NO_GITHUB_ACTIVITY } from '../../src/format/github.js';
import { GitHubRecap, LAST_SENT_KEY } from '../../src/modules/GitHubRecap.js';
import { DailyCounters } from '../../src/services/DailyCounters.js';
import { GitHubError, type GitHubEvent } from '../../src/services/GitHubClient.js';
import type { ClosedPullRequest } from '../../src/services/PullRequestClient.js';
import { FakeGitHubClient } from '../doubles/FakeGitHubClient.js';
import { FakeRepoActivityClient } from '../doubles/FakeRepoActivityClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

const NOW = new Date('2026-12-25T20:00:00Z');

function setup() {
  const github = new FakeGitHubClient();
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const recap = new GitHubRecap({
    github,
    messenger,
    config: { cron: '0 21 * * *' },
    logger,
    now: () => NOW,
  });
  return { github, messenger, logger, recap };
}

describe('GitHubRecap', () => {
  it('déclare la tâche daily-recap avec le cron de la config', () => {
    const { recap } = setup();
    expect(recap.tasks.map((t) => [t.name, t.cron])).toEqual([['daily-recap', '0 21 * * *']]);
  });

  it('envoie le récap des dernières 24 h en DM', async () => {
    const { github, messenger, recap } = setup();
    github.events = [
      {
        kind: 'issue',
        repo: 'octo/alpha',
        createdAt: NOW,
        action: 'opened',
        number: 1,
        title: 'Premier',
        url: 'https://github.com/octo/alpha/issues/1',
      },
    ];
    await recap.tasks[0]?.run();
    expect(github.calls).toEqual([new Date('2026-12-24T20:00:00Z')]);
    // Un seul message : le résumé et l'embed, aucun texte simple en plus.
    expect(messenger.sent).toEqual([]);
    expect(messenger.embeds).toHaveLength(1);
    expect(messenger.embeds[0]?.content).toBe('Récap GitHub : activité sur 1 dépôt');
    expect(messenger.embeds[0]?.embed.fields.map((f) => f.name)).toEqual(['octo/alpha']);
  });

  it('journée vide : message court', async () => {
    const { messenger, recap } = setup();
    await recap.sendRecap();
    expect(messenger.sent).toEqual([NO_GITHUB_ACTIVITY]);
  });

  it('erreur du client : DM d’indisponibilité et une ligne de journal', async () => {
    const { github, messenger, logger, recap } = setup();
    github.error = new GitHubError('403');
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (403)']);
    expect(logger.byLevel('error')).toEqual([
      expect.objectContaining({ message: 'récap GitHub indisponible', context: { code: '403' } }),
    ]);
  });

  it('erreur inattendue : code générique, message d’origine ni journalisé ni envoyé', async () => {
    const { github, messenger, logger, recap } = setup();
    github.error = new Error('détail interne');
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (erreur)']);
    expect(JSON.stringify(logger.entries)).not.toContain('détail interne');
  });
});

describe('GitHubRecap : activité des autres', () => {
  function setupWithActivity() {
    const github = new FakeGitHubClient();
    const activity = new FakeRepoActivityClient();
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const recap = new GitHubRecap({
      github,
      activity,
      messenger,
      config: { cron: '0 21 * * *' },
      logger,
      now: () => NOW,
    });
    return { github, activity, messenger, logger, recap };
  }

  it('ajoute la section avec la même fenêtre de 24 h', async () => {
    const { activity, messenger, recap } = setupWithActivity();
    activity.activity = {
      issues: [],
      stars: [{ repo: 'octo/demo', user: 'etoile', at: NOW }],
      forks: [],
    };
    await recap.sendRecap();
    expect(activity.calls).toEqual([new Date('2026-12-24T20:00:00Z')]);
    expect(messenger.embeds).toHaveLength(1);
    expect(messenger.embeds[0]?.embed.fields).toEqual([
      { name: 'Étoiles et forks', value: '- octo/demo : 1 étoile' },
    ]);
  });

  it('erreur de cette partie : le récap part sans la section, le journal ne garde que le code', async () => {
    const { github, activity, messenger, logger, recap } = setupWithActivity();
    github.events = [
      { kind: 'create', repo: 'octo/alpha', createdAt: NOW, refType: 'repository', ref: undefined },
    ];
    activity.error = Object.assign(new Error('https://api.github.com/repos/octo/prive'), {
      code: '502',
    });
    await recap.sendRecap();
    expect(messenger.embeds).toHaveLength(1);
    expect(messenger.embeds[0]?.embed.fields.map((f) => f.name)).toEqual(['octo/alpha']);
    expect(logger.byLevel('warn')).toEqual([expect.objectContaining({ context: { code: '502' } })]);
    expect(JSON.stringify(logger.entries)).not.toContain('prive');
  });

  it('embed refusé par Discord : une ligne de texte, le journal ne garde que le code', async () => {
    const { github, messenger, logger, recap } = setup();
    github.events = [
      { kind: 'create', repo: 'octo/prive', createdAt: NOW, refType: 'repository', ref: undefined },
    ];
    messenger.sendEmbed = () =>
      Promise.reject(Object.assign(new Error('Invalid Form Body octo/prive'), { code: 50035 }));
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (embed)']);
    expect(logger.byLevel('error')).toEqual([
      expect.objectContaining({ message: 'récap GitHub non envoyé', context: { code: '50035' } }),
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain('prive');
  });

  it('sans client : le récap reste celui d’avant', async () => {
    const { messenger, recap } = setup();
    await recap.sendRecap();
    expect(messenger.sent).toEqual([NO_GITHUB_ACTIVITY]);
  });
});

describe('GitHubRecap : compteurs du bilan de la semaine', () => {
  function counted(now: Date, activity?: FakeRepoActivityClient) {
    const github = new FakeGitHubClient();
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const state = new InMemoryStateStore();
    const counters = new DailyCounters(state);
    const recap = new GitHubRecap({
      github,
      activity,
      messenger,
      config: { cron: '0 21 * * *' },
      logger,
      now: () => now,
      weekly: { counters, timezone: 'Europe/Paris' },
    });
    return { github, messenger, logger, state, counters, recap };
  }

  const events: GitHubEvent[] = [
    {
      kind: 'push',
      repo: 'octo/prive',
      createdAt: NOW,
      branch: 'main',
      commits: { count: 3, messages: ['message secret'] },
    },
    { kind: 'push', repo: 'octo/autre', createdAt: NOW, branch: 'main', commits: undefined },
    {
      kind: 'pull_request',
      repo: 'octo/prive',
      createdAt: NOW,
      action: 'merged',
      number: 4,
      title: 'Titre secret',
      url: 'https://github.com/octo/prive/pull/4',
    },
    {
      kind: 'pull_request',
      repo: 'octo/prive',
      createdAt: NOW,
      action: 'opened',
      number: 5,
      title: 'Autre titre',
      url: 'https://github.com/octo/prive/pull/5',
    },
  ];

  it('enregistre les nouvelles étoiles de la section « Sur tes dépôts », sans les comptes', async () => {
    const activity = new FakeRepoActivityClient();
    activity.activity = {
      issues: [],
      stars: [
        { repo: 'octo/demo', user: 'etoile-un', at: NOW },
        { repo: 'octo/demo', user: 'etoile-deux', at: NOW },
        { repo: 'octo/autre', user: 'etoile-trois', at: NOW },
      ],
      forks: [{ repo: 'octo/demo', user: 'fourche', at: NOW }],
    };
    const { state, counters, recap, logger } = counted(NOW, activity);
    await recap.sendRecap();
    expect(await counters.sum(['2026-12-25'], 'stars')).toEqual({ stars: 3 });
    expect([...state.values.values()].join(' ')).not.toMatch(/etoile|fourche/);
    expect(JSON.stringify(logger.entries)).not.toMatch(/etoile|octo\//);
  });

  it('section « Sur tes dépôts » en échec ou absente : aucune étoile comptée, le reste oui', async () => {
    const activity = new FakeRepoActivityClient();
    activity.error = Object.assign(new Error('échec'), { code: '502' });
    const failing = counted(NOW, activity);
    failing.github.events = events;
    await failing.recap.sendRecap();
    const without = counted(NOW);
    without.github.events = events;
    await without.recap.sendRecap();
    for (const { counters } of [failing, without]) {
      const totals = await counters.sum(['2026-12-25'], '');
      expect(totals.stars).toBeUndefined();
      expect(totals.commits).toBe(3);
    }
  });

  it('enregistre commits, PR fusionnées et commits par dépôt, sous le jour de Paris', async () => {
    // 23:30 UTC le 25 = 00:30 le 26 à Paris.
    const { github, state, counters, recap, logger } = counted(new Date('2026-12-25T23:30:00Z'));
    github.events = events;
    await recap.sendRecap();
    expect(await counters.sum(['2026-12-26'], '')).toEqual({
      commits: 3,
      mergedPrs: 1,
      'repo:octo/prive': 3,
    });
    expect(state.values.has('weekly:2026-12-25')).toBe(false);
    const stored = [...state.values.values()].join(' ');
    expect(stored).not.toMatch(/secret|titre/i);
    expect(JSON.stringify(logger.entries)).not.toContain('octo/');
  });

  it('récap en erreur : rien n’est compté', async () => {
    const { github, state, recap } = counted(NOW);
    github.error = new GitHubError('503');
    await recap.sendRecap();
    expect(state.writes).toEqual([]);
  });

  it('compteurs en échec : le récap part quand même, avertissement avec le code', async () => {
    const github = new FakeGitHubClient();
    github.events = events;
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const state = new InMemoryStateStore();
    const recap = new GitHubRecap({
      github,
      messenger,
      config: { cron: '0 21 * * *' },
      logger,
      now: () => NOW,
      weekly: {
        counters: new DailyCounters({
          get: () => Promise.reject(Object.assign(new Error('disque'), { code: 'EIO' })),
          set: (k, v) => state.set(k, v),
          delete: (k) => state.delete(k),
          keys: (p) => state.keys(p),
        }),
        timezone: 'Europe/Paris',
      },
    });
    await recap.sendRecap();
    expect(messenger.embeds).toHaveLength(1);
    expect(messenger.embeds[0]?.embed.fields.map((f) => f.name)).toContain('octo/prive');
    expect(logger.byLevel('warn')[0]?.context).toEqual({ code: 'EIO' });
  });
});

describe('GitHubRecap : changelogs des PR fusionnées', () => {
  function pr(number: number, fields: Partial<ClosedPullRequest> = {}): ClosedPullRequest {
    return {
      repo: 'octo/alpha',
      number,
      title: `Titre ${String(number)}`,
      url: `https://github.com/octo/alpha/pull/${String(number)}`,
      author: 'octo',
      merged: true,
      createdAt: NOW,
      closedAt: NOW,
      body: `## Changelog\nPhrase ${String(number)}.`,
      commitsAfterFirstReview: undefined,
      commitsAfterOpen: undefined,
      ...fields,
    };
  }

  const DAY_MS = 24 * 60 * 60 * 1000;

  function setupWithPrs({
    last,
    withClient = true,
  }: { last?: string | undefined; withClient?: boolean } = {}) {
    const github = new FakeGitHubClient();
    github.events = [
      {
        kind: 'push',
        repo: 'octo/alpha',
        createdAt: NOW,
        branch: 'main',
        commits: {
          count: 1,
          messages: ['fix: un'],
          pullRequests: { outside: [], outsideCount: 0, open: [] },
        },
      },
      {
        kind: 'pull_request',
        repo: 'octo/alpha',
        createdAt: new Date('2026-12-25T19:00:00Z'),
        action: 'merged',
        number: 2,
        title: 'Titre 2',
        url: 'https://github.com/octo/alpha/pull/2',
      },
    ];
    const pullRequests = new FakePullRequestClient();
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const state = new InMemoryStateStore(last === undefined ? {} : { [LAST_SENT_KEY]: last });
    const counters = new DailyCounters(new InMemoryStateStore());
    const clock = { now: NOW };
    const recap = new GitHubRecap({
      github,
      messenger,
      config: { cron: '0 21 * * *' },
      logger,
      now: () => clock.now,
      weekly: { counters, timezone: 'Europe/Paris' },
      changelog: withClient ? { pullRequests, state } : undefined,
    });
    // `[]` sans embed : le récap était « Aucune activité ».
    const sentText = (i: number): string => JSON.stringify(messenger.embeds[i]?.embed.fields ?? []);
    return { github, pullRequests, messenger, logger, state, counters, clock, recap, sentText };
  }

  it('garde les PR fusionnées, dans l’ordre des fusions ; compteurs de la semaine inchangés', async () => {
    const { pullRequests, messenger, counters, recap } = setupWithPrs();
    pullRequests.closed = {
      pullRequests: [
        pr(2, { closedAt: new Date('2026-12-25T19:00:00Z') }),
        pr(3, { merged: false, closedAt: new Date('2026-12-25T18:00:00Z') }),
        pr(1, { closedAt: new Date('2026-12-25T08:00:00Z') }),
      ],
      truncated: false,
    };
    await recap.sendRecap();
    expect(messenger.embeds[0]?.embed.fields).toEqual([
      {
        name: 'octo/alpha',
        value: [
          '- Phrase 1. ([\\#1](https://github.com/octo/alpha/pull/1))',
          '- Phrase 2. ([\\#2](https://github.com/octo/alpha/pull/2))',
          '- 1 commit',
        ].join('\n'),
      },
    ]);
    expect(messenger.embeds[0]?.content).toBe(
      'Récap GitHub : 1 commit, 2 PR fusionnées sur 1 dépôt',
    );
    // Bilan de la semaine : les événements des 24 h, comme avant.
    expect(await counters.sum(['2026-12-25'], '')).toEqual({
      commits: 1,
      mergedPrs: 1,
      'repo:octo/alpha': 1,
    });
  });

  it('pas de date enregistrée ou date inutilisable : 24 h, sans lire le détail des PR', async () => {
    for (const last of [
      undefined,
      'pas une date',
      '5',
      '1766692800000',
      '2027-01-01T00:00:00.000Z',
      NOW.toISOString(),
    ]) {
      const { pullRequests, state, recap } = setupWithPrs({ last });
      await recap.sendRecap();
      expect(pullRequests.calls).toEqual([
        'closed:2026-12-24T20:00:00.000Z..2026-12-25T19:50:00.000Z:sans-détail',
      ]);
      // Une date seulement.
      expect(state.writes).toEqual([[LAST_SENT_KEY, '2026-12-25T19:50:00.000Z']]);
    }
  });

  it('PR fusionnée à 22 h : au récap suivant, et une seule fois', async () => {
    const { github, pullRequests, clock, recap, sentText } = setupWithPrs();
    pullRequests.closed = {
      pullRequests: [pr(9, { closedAt: new Date('2026-12-25T21:00:00Z') })], // 22 h à Paris
      truncated: false,
    };
    await recap.sendRecap();
    // Au troisième récap, l'événement est encore dans les 24 h (récap avancé) mais déjà raconté.
    github.events = [
      ...github.events.slice(0, 1),
      {
        kind: 'pull_request',
        repo: 'octo/alpha',
        createdAt: new Date('2026-12-25T21:00:00Z'),
        action: 'merged',
        number: 9,
        title: 'Titre 9',
        url: 'https://github.com/octo/alpha/pull/9',
      },
    ];
    clock.now = new Date(NOW.getTime() + DAY_MS);
    await recap.sendRecap();
    clock.now = new Date(NOW.getTime() + DAY_MS + 30 * 60_000);
    await recap.sendRecap();
    expect([0, 1, 2].map((i) => sentText(i).match(/#9/g)?.length ?? 0)).toEqual([0, 1, 0]);
    expect(sentText(1)).toContain('Phrase 9.');
  });

  it('PR fusionnée 5 min avant le récap, pas encore dans la recherche : au suivant, une seule fois', async () => {
    const { github, pullRequests, clock, recap, sentText } = setupWithPrs();
    const closedAt = new Date(NOW.getTime() - 5 * 60_000);
    const mergeEvent: GitHubEvent = {
      kind: 'pull_request',
      repo: 'octo/alpha',
      createdAt: closedAt,
      action: 'merged',
      number: 9,
      title: 'Titre 9',
      url: 'https://github.com/octo/alpha/pull/9',
    };
    github.events = [...github.events.slice(0, 1), mergeEvent];
    await recap.sendRecap();
    pullRequests.closed = { pullRequests: [pr(9, { closedAt })], truncated: false };
    for (const day of [1, 2]) {
      clock.now = new Date(NOW.getTime() + day * DAY_MS);
      await recap.sendRecap();
    }
    expect([0, 1, 2].map((i) => sentText(i).match(/#9/g)?.length ?? 0)).toEqual([0, 1, 0]);
    expect(sentText(1)).toContain('Phrase 9.');
  });

  it('même PR absente de la recherche (dépôt d’un autre) : sa ligne arrive au suivant, une seule fois', async () => {
    const { github, clock, counters, recap, sentText } = setupWithPrs();
    const all: GitHubEvent[] = [
      ...github.events.slice(0, 1),
      {
        kind: 'pull_request',
        repo: 'autre/projet',
        createdAt: new Date(NOW.getTime() - 5 * 60_000),
        action: 'merged',
        number: 9,
        title: 'Titre 9',
        url: 'https://github.com/autre/projet/pull/9',
      },
    ];
    // Comme le vrai client : seulement les événements depuis la date demandée.
    github.listEventsSince = (since) => Promise.resolve(all.filter((e) => e.createdAt >= since));
    for (const day of [0, 1, 2]) {
      clock.now = new Date(NOW.getTime() + day * DAY_MS);
      all.push(...github.events.slice(0, 1).map((e) => ({ ...e, createdAt: clock.now })));
      await recap.sendRecap();
    }
    expect([0, 1, 2].map((i) => sentText(i).match(/#9/g)?.length ?? 0)).toEqual([0, 1, 0]);
    // Le bilan de la semaine la compte une fois, le jour de la fusion.
    expect(await counters.sum(['2026-12-25', '2026-12-26', '2026-12-27'], 'mergedPrs')).toEqual({
      mergedPrs: 1,
    });
  });

  it('fenêtre de 3 jours, aucun événement, 3 PR fusionnées : résumé et encadré d’accord', async () => {
    const { github, pullRequests, messenger, recap } = setupWithPrs({
      last: '2026-12-22T20:00:00.000Z',
    });
    github.events = [];
    pullRequests.closed = {
      pullRequests: [23, 24, 25].map((day) =>
        pr(day, { closedAt: new Date(`2026-12-${String(day)}T12:00:00Z`) }),
      ),
      truncated: false,
    };
    await recap.sendRecap();
    expect(messenger.embeds[0]?.content).toBe('Récap GitHub : 3 PR fusionnées sur 1 dépôt');
    expect(messenger.embeds[0]?.embed.fields[0]?.value.split('\n')).toHaveLength(3);
  });

  it('écriture de la date en échec : le récap part, l’avertissement ne contient que le code', async () => {
    const { state, messenger, logger, recap } = setupWithPrs();
    state.set = () =>
      Promise.reject(Object.assign(new Error('/chemin/secret'), { code: 'ENOSPC' }));
    await recap.sendRecap();
    expect(messenger.embeds).toHaveLength(1);
    expect(messenger.sent).toEqual([]);
    expect(logger.byLevel('warn')).toEqual([
      expect.objectContaining({
        message: 'date du récap non enregistrée',
        context: { code: 'ENOSPC' },
      }),
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain('chemin');
  });

  it('deux récaps manqués : le suivant couvre toute la période', async () => {
    const { pullRequests, messenger, recap, sentText } = setupWithPrs({
      last: '2026-12-22T20:00:00.000Z',
    });
    pullRequests.closed = {
      pullRequests: [
        pr(6, { closedAt: new Date('2026-12-22T19:59:59Z') }),
        pr(7, { closedAt: new Date('2026-12-22T20:00:00Z') }),
        pr(8, { closedAt: new Date('2026-12-24T12:00:00Z') }),
      ],
      truncated: false,
    };
    await recap.sendRecap();
    expect(sentText(0)).toMatch(/Phrase 7\..*Phrase 8\./);
    expect(sentText(0)).not.toContain('Phrase 6.');
    expect(pullRequests.calls).toHaveLength(3); // une recherche par jour
    expect(messenger.embeds[0]?.embed.title).toBe('Récap GitHub depuis le dernier récap');
  });

  it('plafond de 7 jours', async () => {
    const { pullRequests, recap, sentText } = setupWithPrs({ last: '2026-11-01T20:00:00.000Z' });
    pullRequests.closed = {
      pullRequests: [
        pr(6, { closedAt: new Date('2026-12-18T19:59:59Z') }),
        pr(7, { closedAt: new Date('2026-12-18T20:00:00Z') }),
      ],
      truncated: false,
    };
    await recap.sendRecap();
    expect(pullRequests.calls).toHaveLength(7);
    expect(pullRequests.calls[0]).toContain('closed:2026-12-18T20:00:00.000Z..');
    expect(sentText(0)).toContain('Phrase 7.');
    expect(sentText(0)).not.toContain('Phrase 6.');
  });

  it('envoi raté : la date n’avance pas', async () => {
    const last = '2026-12-24T20:00:00.000Z';
    // Embed refusé, texte d'erreur envoyé.
    const refused = setupWithPrs({ last });
    refused.messenger.sendEmbed = () => Promise.reject(new Error('refusé'));
    await refused.recap.sendRecap();
    // API GitHub indisponible.
    const down = setupWithPrs({ last });
    down.github.error = new GitHubError('503');
    await down.recap.sendRecap();
    // DM impossible, journée vide.
    const closed = setupWithPrs({ last });
    closed.github.events = [];
    closed.messenger.send = () => Promise.reject(new Error('DM fermés'));
    await expect(closed.recap.sendRecap()).rejects.toThrow('DM fermés');
    for (const { state } of [refused, down, closed]) {
      expect(state.writes).toEqual([]);
      expect(state.values.get(LAST_SENT_KEY)).toBe(last);
    }
  });

  it('journée vide envoyée : la date avance', async () => {
    const { github, messenger, state, recap } = setupWithPrs();
    github.events = [];
    await recap.sendRecap();
    expect(messenger.sent).toEqual([NO_GITHUB_ACTIVITY]);
    expect(state.values.get(LAST_SENT_KEY)).toBe('2026-12-25T19:50:00.000Z');
  });

  it('état illisible ou non inscriptible : le récap part, codes seuls au journal', async () => {
    const { state, messenger, logger, recap } = setupWithPrs();
    const failure = () => Promise.reject(Object.assign(new Error('/chemin'), { code: 'EIO' }));
    state.get = failure;
    state.set = failure;
    await recap.sendRecap();
    expect(messenger.embeds).toHaveLength(1);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { code: 'EIO' },
      { code: 'EIO' },
    ]);
  });

  it('recherche incomplète : le récap le dit', async () => {
    const { pullRequests, recap, sentText } = setupWithPrs();
    pullRequests.closed = { pullRequests: [], truncated: true };
    await recap.sendRecap();
    expect(sentText(0)).toContain('Liste incomplète');
  });

  it('lecture des PR en échec : récap des commits seul, la date n’avance pas', async () => {
    const failing = setupWithPrs();
    failing.pullRequests.error = Object.assign(new Error('octo/prive'), { code: '403' });
    await failing.recap.sendRecap();
    const without = setupWithPrs({ withClient: false });
    await without.recap.sendRecap();
    expect(failing.messenger.embeds).toHaveLength(1);
    expect(failing.messenger.embeds).toEqual(without.messenger.embeds);
    expect(failing.messenger.sent).toEqual([]);
    expect(failing.state.writes).toEqual([]);
    expect(failing.logger.byLevel('warn')).toEqual([
      expect.objectContaining({ message: 'changelogs des PR omis', context: { code: '403' } }),
    ]);
    expect(JSON.stringify(failing.logger.entries)).not.toContain('prive');
  });

  it('doublon accepté : PR illisibles un soir, la PR revient en phrase au récap suivant', async () => {
    const last = '2026-12-24T20:00:00.000Z';
    const { github, pullRequests, state, clock, recap, sentText } = setupWithPrs({ last });
    pullRequests.closed = {
      pullRequests: [pr(2, { closedAt: new Date('2026-12-25T19:00:00Z') })],
      truncated: false,
    };
    pullRequests.error = new GitHubError('503');
    await recap.sendRecap();
    expect(sentText(0)).toContain('PR fusionnée : ');
    expect(sentText(0)).not.toContain('Phrase 2.');
    expect(state.values.get(LAST_SENT_KEY)).toBe(last);

    pullRequests.error = undefined;
    github.events = github.events.slice(0, 1);
    clock.now = new Date(NOW.getTime() + DAY_MS);
    await recap.sendRecap();
    expect(sentText(1)).toContain('Phrase 2.');
    expect(state.values.get(LAST_SENT_KEY)).toBe('2026-12-26T19:50:00.000Z');
  });
});
