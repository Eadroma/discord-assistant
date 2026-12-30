import { describe, expect, it } from 'vitest';
import {
  AgentsWeeklyReport,
  buildReport,
  previousWeek,
} from '../../src/modules/AgentsWeeklyReport.js';
import { GitHubError } from '../../src/services/GitHubHttp.js';
import type {
  ClosedPullRequest,
  ClosedPullRequests,
} from '../../src/services/PullRequestClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';

const MARKER = '<!-- agent -->';
const TZ = 'Europe/Paris';

function pr(overrides: Partial<ClosedPullRequest> = {}): ClosedPullRequest {
  return {
    repo: 'octo/prive',
    number: 1,
    title: 'Titre secret',
    url: 'https://github.com/octo/prive/pull/1',
    author: 'octo',
    merged: true,
    createdAt: new Date('2026-12-15T10:00:00Z'),
    closedAt: new Date('2026-12-15T12:00:00Z'),
    body: `Fait par un agent ${MARKER}`,
    commitsAfterFirstReview: 0,
    commitsAfterOpen: 0,
    ...overrides,
  };
}

function setup(pages: ClosedPullRequests[] | Error, now = new Date('2026-12-21T08:00:00Z')) {
  const calls: [Date, Date][] = [];
  const pullRequests = {
    listPullRequestsClosedBetween(from: Date, to: Date): Promise<ClosedPullRequests> {
      calls.push([from, to]);
      if (pages instanceof Error) return Promise.reject(pages);
      return Promise.resolve(pages[calls.length - 1] ?? { pullRequests: [], truncated: false });
    },
  };
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const module = new AgentsWeeklyReport({
    pullRequests,
    messenger,
    logger,
    config: { cron: '0 9 * * 1', marker: MARKER, timezone: TZ },
    now: () => now,
  });
  return { module, messenger, logger, calls };
}

describe('previousWeek', () => {
  it('donne la semaine complète précédente, du lundi au lundi, à minuit à Paris', () => {
    const { start, days } = previousWeek(new Date('2026-12-21T08:00:00Z'), TZ);
    expect(start).toBe('2026-12-14');
    expect(days).toHaveLength(8);
    expect(days[0]).toEqual(new Date('2026-12-13T23:00:00Z'));
    expect(days[7]).toEqual(new Date('2026-12-20T23:00:00Z'));
  });

  it('un dimanche, prend toujours la semaine d’avant la semaine en cours', () => {
    expect(previousWeek(new Date('2026-12-27T11:00:00Z'), TZ).start).toBe('2026-12-14');
  });

  it('reste juste au passage à l’heure d’hiver', () => {
    // Semaine du 19 octobre 2026 : heure d'été le lundi, heure d'hiver dès le dimanche 25.
    const { start, days } = previousWeek(new Date('2026-10-26T08:00:00Z'), TZ);
    expect(start).toBe('2026-10-19');
    expect(days[0]).toEqual(new Date('2026-10-18T22:00:00Z'));
    expect(days[6]).toEqual(new Date('2026-10-24T22:00:00Z'));
    expect(days[7]).toEqual(new Date('2026-10-25T23:00:00Z'));
  });

  it('reste juste au passage à l’heure d’été', () => {
    const { days } = previousWeek(new Date('2026-03-30T08:00:00Z'), TZ);
    expect(days[6]).toEqual(new Date('2026-03-28T23:00:00Z'));
    expect(days[7]).toEqual(new Date('2026-03-29T22:00:00Z'));
  });
});

describe('buildReport', () => {
  it('compte fusionnées, fermées, corrigées et mesurées, par dépôt', () => {
    const report = buildReport(
      '2026-12-14',
      [
        pr({ number: 1, commitsAfterOpen: 2 }),
        pr({ number: 2, merged: false, commitsAfterOpen: 0 }),
        pr({ number: 3, repo: 'octo/autre', commitsAfterOpen: undefined }),
      ],
      false,
    );
    expect(report.total).toEqual({ merged: 2, closedUnmerged: 1, rewritten: 1, measured: 2 });
    expect(report.byRepo.map((r) => r.repo)).toEqual(['octo/prive', 'octo/autre']);
    expect(report.medianMergeMs).toBe(2 * 60 * 60 * 1000);
  });
});

describe('AgentsWeeklyReport', () => {
  it('déclare la tâche weekly-report avec le cron de la config', () => {
    const { module } = setup([]);
    expect(module.tasks.map((t) => [t.name, t.cron])).toEqual([['weekly-report', '0 9 * * 1']]);
  });

  it('interroge GitHub jour par jour sur la semaine précédente', async () => {
    const { module, calls } = setup([]);
    await module.sendReport();
    expect(calls).toHaveLength(7);
    expect(calls[0]?.[0]).toEqual(new Date('2026-12-13T23:00:00Z'));
    expect(calls[6]?.[1]).toEqual(new Date('2026-12-20T23:00:00Z'));
    for (let i = 1; i < calls.length; i++) expect(calls[i]?.[0]).toEqual(calls[i - 1]?.[1]);
  });

  it('ne garde que les PR qui portent le marqueur', async () => {
    const { module, messenger } = setup([
      {
        pullRequests: [pr({ number: 1 }), pr({ number: 2, body: 'PR écrite à la main' })],
        truncated: false,
      },
    ]);
    await module.sendReport();
    expect(messenger.sent[0]).toContain('Fusionnées : 1');
  });

  it('envoie une semaine vide sans erreur', async () => {
    const { module, messenger } = setup([]);
    await module.sendReport();
    expect(messenger.sent).toEqual([
      "**PR des agents, semaine du 2026-12-14**\nAucune PR d'agent cette semaine.",
    ]);
  });

  it('signale une recherche incomplète', async () => {
    const { module, messenger } = setup([{ pullRequests: [pr()], truncated: true }]);
    await module.sendReport();
    expect(messenger.sent[0]).toContain('chiffres minorés');
  });

  it('ne journalise ni dépôt, ni titre, ni description', async () => {
    const { module, logger } = setup([{ pullRequests: [pr()], truncated: false }]);
    await module.sendReport();
    const logged = JSON.stringify(logger.entries);
    for (const secret of ['octo', 'prive', 'secret', 'agent -->']) {
      expect(logged).not.toContain(secret);
    }
    expect(logger.byLevel('info')[0]?.context).toEqual({ prs: 1, repos: 1 });
  });

  it('en cas d’erreur GitHub, journalise le code seulement et prévient le propriétaire', async () => {
    const { module, messenger, logger } = setup(new GitHubError('503'));
    await module.sendReport();
    expect(logger.byLevel('error')[0]?.context).toEqual({ code: '503' });
    expect(messenger.sent[0]).toContain('Bilan indisponible');
  });
});
