import { describe, expect, it } from 'vitest';
import { GitHubError, type FetchLike } from '../../src/services/GitHubHttp.js';
import {
  GitHubPullRequestClient,
  MAX_DETAILED,
  type PullRequestStatus,
} from '../../src/services/PullRequestClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';

// Valeurs factices.
const TOKEN = 'fake-github-token-0123456789';
const USER = 'octo-user';
const REPO = 'octo-user/projet';
const SHA = 'c'.repeat(40);
const API = 'https://api.github.com';

type Handler = (url: URL) => Response | undefined;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** `fetch` simulé : `handler` répond selon l'URL ; une URL non prévue donne un 404. */
function client(handler: Handler, username = USER) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(handler(new URL(url)) ?? json({ message: 'Not Found' }, 404));
  };
  const logger = new FakeLogger();
  const prs = new GitHubPullRequestClient({ username, token: TOKEN, logger, fetch });
  const searches = () => calls.filter((c) => new URL(c.url).pathname === '/search/issues');
  return { prs, calls, logger, searches };
}

function item(number: number, fields: Record<string, unknown> = {}, repo = REPO) {
  return {
    number,
    title: `PR ${String(number)}`,
    html_url: `https://github.com/${repo}/pull/${String(number)}`,
    repository_url: `${API}/repos/${repo}`,
    created_at: '2026-01-01T10:00:00Z',
    draft: false,
    pull_request: { merged_at: null },
    body: null,
    ...fields,
  };
}

function pages<T>(all: T[], url: URL): T[] {
  const page = Number(url.searchParams.get('page') ?? '1');
  const perPage = Number(url.searchParams.get('per_page') ?? '30');
  return all.slice((page - 1) * perPage, page * perPage);
}

describe('listOpenPullRequests', () => {
  it('fait une seule recherche is:pr is:open user:<login> et rend les PR', async () => {
    const { prs, calls } = client((url) =>
      url.pathname === '/search/issues'
        ? json({ total_count: 2, items: [item(1), item(2, { draft: true })] })
        : undefined,
    );
    const result = await prs.listOpenPullRequests();

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? '');
    expect(url.searchParams.get('q')).toBe(`is:pr is:open user:${USER}`);
    expect(url.searchParams.get('per_page')).toBe('100');
    expect(result).toEqual({
      pullRequests: [
        {
          repo: REPO,
          number: 1,
          title: 'PR 1',
          url: `https://github.com/${REPO}/pull/1`,
          draft: false,
          createdAt: new Date('2026-01-01T10:00:00Z'),
        },
        expect.objectContaining({ number: 2, draft: true }),
      ],
      truncated: false,
    });
  });

  it('ne lit jamais une seconde page de recherche : signale la coupe', async () => {
    const items = Array.from({ length: 100 }, (_, i) => item(i + 1));
    const { prs, searches } = client((url) =>
      url.pathname === '/search/issues' ? json({ total_count: 150, items }) : undefined,
    );
    const result = await prs.listOpenPullRequests();
    expect(searches()).toHaveLength(1);
    expect(result.pullRequests).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it('écarte un dépôt invalide venu de l’API, sans l’appeler', async () => {
    const { prs, calls } = client(() =>
      json({
        total_count: 4,
        items: [
          item(1, { repository_url: `${API}/repos/octo-user/..` }),
          item(2, { repository_url: `${API}/repos/../x` }),
          item(3, { repository_url: 'https://evil.test/repos/a/b' }),
          item(4, { repository_url: `${API}/repos/a/b/c` }),
          item(5, { html_url: 'https://evil.test/pull/5' }),
        ],
      }),
    );
    expect((await prs.listOpenPullRequests()).pullRequests).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('refuse un login qui ajouterait un qualificatif, sans appeler GitHub', async () => {
    const { prs, calls } = client(() => json({ items: [] }), 'octo user:autre');
    await expect(prs.listOpenPullRequests()).rejects.toMatchObject({ code: 'invalid-username' });
    expect(calls).toEqual([]);
  });

  it('lève une GitHubError avec le statut HTTP, sans URL ni jeton', async () => {
    const { prs } = client(() => json({ message: 'rate limited' }, 403));
    const error = await prs.listOpenPullRequests().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as GitHubError).code).toBe('403');
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as Error).message).not.toContain('search');
  });

  it("n'envoie le jeton que dans Authorization, avec l'Accept constant", async () => {
    const { prs, calls } = client(() => json({ total_count: 0, items: [] }));
    await prs.listOpenPullRequests();
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(calls[0]?.init.headers).toMatchObject({
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${TOKEN}`,
    });
  });
});

describe('getPullRequestStatus', () => {
  const pull = { head: { sha: SHA }, created_at: '2026-01-02T09:00:00Z' };
  const base = `/repos/${REPO}`;

  function status(options: {
    runs?: unknown[];
    combined?: unknown;
    reviews?: unknown[];
    pullBody?: unknown;
  }) {
    return client((url) => {
      if (url.pathname === `${base}/pulls/7`) return json(options.pullBody ?? pull);
      if (url.pathname === `${base}/commits/${SHA}/check-runs`) {
        const runs = options.runs ?? [];
        return json({ total_count: runs.length, check_runs: pages(runs, url) });
      }
      if (url.pathname === `${base}/commits/${SHA}/status`) {
        return json(options.combined ?? { state: 'pending', total_count: 0, statuses: [] });
      }
      if (url.pathname === `${base}/pulls/7/reviews`)
        return json(pages(options.reviews ?? [], url));
      return undefined;
    });
  }

  const run = (status: string, conclusion: string | null = null) => ({ status, conclusion });
  const review = (login: string, state: string, at = '2026-01-02T12:00:00Z') => ({
    user: { login },
    state,
    submitted_at: at,
  });

  it('cas nominal : CI verte, aucune relecture', async () => {
    const { prs } = status({ runs: [run('completed', 'success'), run('completed', 'skipped')] });
    expect(await prs.getPullRequestStatus(REPO, 7)).toEqual<PullRequestStatus>({
      repo: REPO,
      number: 7,
      headSha: SHA,
      ci: 'success',
      changesRequested: false,
      reviewed: false,
      openedAt: new Date('2026-01-02T09:00:00Z'),
    });
  });

  it.each([
    ['aucune CI', [], undefined, 'none'],
    [
      'un check-run en cours',
      [run('completed', 'success'), run('in_progress')],
      undefined,
      'pending',
    ],
    [
      'un check-run en échec',
      [run('in_progress'), run('completed', 'failure')],
      undefined,
      'failure',
    ],
    ['un check-run expiré', [run('completed', 'timed_out')], undefined, 'failure'],
    [
      'un statut en erreur',
      [run('completed', 'success')],
      { state: 'error', total_count: 1 },
      'failure',
    ],
    ['un statut en attente', [], { state: 'pending', total_count: 1 }, 'pending'],
    ['un statut vert seul', [], { state: 'success', total_count: 1 }, 'success'],
  ] as const)('combine check-runs et statuts : %s → %s', async (_label, runs, combined, ci) => {
    const { prs } = status({ runs: [...runs], combined });
    expect((await prs.getPullRequestStatus(REPO, 7)).ci).toBe(ci);
  });

  it('lit toutes les pages de check-runs (pagination)', async () => {
    const runs = [
      ...Array.from({ length: 100 }, () => run('completed', 'success')),
      run('completed', 'failure'),
    ];
    const { prs, calls } = status({ runs });
    expect((await prs.getPullRequestStatus(REPO, 7)).ci).toBe('failure');
    const pagesRead = calls.filter((c) => c.url.includes('/check-runs'));
    expect(pagesRead.map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2']);
  });

  it('garde le dernier verdict de chaque relecteur ; un commentaire ne compte pas', async () => {
    const changes = status({
      reviews: [
        review('a', 'APPROVED'),
        review('b', 'CHANGES_REQUESTED'),
        review('b', 'COMMENTED'),
      ],
    });
    expect(await changes.prs.getPullRequestStatus(REPO, 7)).toMatchObject({
      changesRequested: true,
      reviewed: true,
    });
    const fixed = status({ reviews: [review('b', 'CHANGES_REQUESTED'), review('b', 'APPROVED')] });
    expect(await fixed.prs.getPullRequestStatus(REPO, 7)).toMatchObject({
      changesRequested: false,
      reviewed: true,
    });
    const comments = status({ reviews: [review('c', 'COMMENTED')] });
    expect(await comments.prs.getPullRequestStatus(REPO, 7)).toMatchObject({ reviewed: false });
    const dismissed = status({
      reviews: [review('d', 'CHANGES_REQUESTED'), review('d', 'DISMISSED')],
    });
    const approvedThenDismissed = status({
      reviews: [review('e', 'APPROVED'), review('e', 'DISMISSED')],
    });
    expect(await approvedThenDismissed.prs.getPullRequestStatus(REPO, 7)).toMatchObject({
      changesRequested: false,
      reviewed: false,
    });
    expect(await dismissed.prs.getPullRequestStatus(REPO, 7)).toMatchObject({
      changesRequested: false,
    });
  });

  it('lit les relectures sur plusieurs pages', async () => {
    const reviews = [
      ...Array.from({ length: 100 }, (_, i) => review(`r${String(i)}`, 'APPROVED')),
      review('z', 'CHANGES_REQUESTED'),
    ];
    const { prs } = status({ reviews });
    expect((await prs.getPullRequestStatus(REPO, 7)).changesRequested).toBe(true);
  });

  it.each(['../x', 'a/..', './b', 'a/b/c', 'a', 'a b/c', 'a/b?x=1', 'a/b#c', ''])(
    'refuse le dépôt %j sans appeler GitHub',
    async (repo) => {
      const { prs, calls } = status({});
      await expect(prs.getPullRequestStatus(repo, 7)).rejects.toMatchObject({
        code: 'invalid-repo',
      });
      expect(calls).toEqual([]);
    },
  );

  it.each([0, -1, 1.5, Number.NaN])('refuse le numéro %s', async (number) => {
    const { prs, calls } = status({});
    await expect(prs.getPullRequestStatus(REPO, number)).rejects.toMatchObject({
      code: 'invalid-number',
    });
    expect(calls).toEqual([]);
  });

  it('refuse un SHA de tête invalide avant de le mettre dans une URL', async () => {
    const { prs, calls } = status({
      pullBody: { head: { sha: '../../x' }, created_at: pull.created_at },
    });
    await expect(prs.getPullRequestStatus(REPO, 7)).rejects.toMatchObject({
      code: 'invalid-response',
    });
    expect(calls).toHaveLength(1);
  });

  it('propage une erreur HTTP en GitHubError', async () => {
    const { prs } = client(() => json({}, 500));
    await expect(prs.getPullRequestStatus(REPO, 7)).rejects.toMatchObject({ code: '500' });
  });
});

describe('listPullRequestsClosedBetween', () => {
  const FROM = new Date('2026-01-01T00:00:00Z');
  const TO = new Date('2026-01-02T00:00:00Z');

  function closed(items: unknown[], details: Handler = () => undefined, total?: number) {
    return client((url) =>
      url.pathname === '/search/issues'
        ? json({ total_count: total ?? items.length, items })
        : details(url),
    );
  }

  it('cas nominal : une recherche sur la période, fusion, description et commits après relecture', async () => {
    const merged = item(1, {
      closed_at: '2026-01-01T15:00:00Z',
      pull_request: { merged_at: '2026-01-01T15:00:00Z' },
      body: 'Généré par un agent <!-- agent -->',
      user: { login: 'dependabot[bot]' },
    });
    const rejected = item(2, { closed_at: '2026-01-01T16:00:00Z' });
    const { prs, searches } = closed([merged, rejected], (url) => {
      if (url.pathname === `/repos/${REPO}/pulls/1/reviews`) {
        return json([
          { state: 'COMMENTED', submitted_at: '2026-01-01T12:00:00Z', user: { login: 'r' } },
          { state: 'APPROVED', submitted_at: '2026-01-01T14:00:00Z', user: { login: 'r' } },
        ]);
      }
      if (url.pathname === `/repos/${REPO}/pulls/1/commits`) {
        return json(
          ['2026-01-01T11:00:00Z', '2026-01-01T13:00:00Z', '2026-01-01T14:30:00Z'].map((d) => ({
            commit: { committer: { date: d } },
          })),
        );
      }
      if (url.pathname === `/repos/${REPO}/pulls/2/reviews`) return json([]);
      if (url.pathname === `/repos/${REPO}/pulls/2/commits`) return json([]);
      return undefined;
    });

    const result = await prs.listPullRequestsClosedBetween(FROM, TO);
    expect(searches()).toHaveLength(1);
    expect(new URL(searches()[0]?.url ?? '').searchParams.get('q')).toBe(
      `is:pr user:${USER} closed:2026-01-01T00:00:00Z..2026-01-02T00:00:00Z`,
    );
    expect(result.truncated).toBe(false);
    expect(result.pullRequests).toEqual([
      {
        repo: REPO,
        number: 1,
        title: 'PR 1',
        url: `https://github.com/${REPO}/pull/1`,
        author: 'dependabot[bot]',
        merged: true,
        createdAt: new Date('2026-01-01T10:00:00Z'),
        closedAt: new Date('2026-01-01T15:00:00Z'),
        body: 'Généré par un agent <!-- agent -->',
        // Le commentaire de 12:00 ne compte pas : première relecture à 14:00, un seul commit après.
        commitsAfterFirstReview: 1,
        // Ouverte à 10:00 : les trois commits sont postérieurs.
        commitsAfterOpen: 3,
      },
      expect.objectContaining({
        number: 2,
        author: undefined,
        merged: false,
        body: '',
        commitsAfterFirstReview: 0,
      }),
    ]);
  });

  it('details: false : une seule requête, la recherche', async () => {
    const at = '2026-01-01T15:00:00Z';
    const { prs, calls } = closed([item(1, { closed_at: at, pull_request: { merged_at: at } })]);
    const result = await prs.listPullRequestsClosedBetween(FROM, TO, { details: false });
    expect(calls).toHaveLength(1);
    expect(result.pullRequests).toEqual([
      expect.objectContaining({
        number: 1,
        merged: true,
        commitsAfterFirstReview: undefined,
        commitsAfterOpen: undefined,
      }),
    ]);
  });

  it('un simple commentaire n’est pas une première relecture', async () => {
    const { prs } = closed([item(1, { closed_at: '2026-01-01T15:00:00Z' })], (url) => {
      if (url.pathname.endsWith('/reviews')) {
        return json([
          { state: 'COMMENTED', submitted_at: '2026-01-01T10:00:00Z', user: { login: 'r' } },
          { state: 'PENDING', submitted_at: '2026-01-01T10:30:00Z', user: { login: 'r' } },
        ]);
      }
      if (url.pathname.endsWith('/commits')) {
        return json([{ commit: { committer: { date: '2026-01-01T11:00:00Z' } } }]);
      }
      return undefined;
    });
    const [pr] = (await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests;
    expect(pr?.commitsAfterFirstReview).toBe(0);
  });

  it.each([
    ['suivie d’une approbation : la première relecture est l’approbation', true, 1],
    ['seule : aucune relecture', false, 0],
  ])('relecture DISMISSED %s', async (_case, approved, expected) => {
    const { prs } = closed([item(1, { closed_at: '2026-01-01T15:00:00Z' })], (url) => {
      if (url.pathname.endsWith('/reviews')) {
        return json([
          { state: 'DISMISSED', submitted_at: '2026-01-01T10:30:00Z', user: { login: 'r' } },
          ...(approved
            ? [{ state: 'APPROVED', submitted_at: '2026-01-01T12:00:00Z', user: { login: 'r' } }]
            : []),
        ]);
      }
      if (url.pathname.endsWith('/commits')) {
        return json(
          ['2026-01-01T11:00:00Z', '2026-01-01T13:00:00Z'].map((d) => ({
            commit: { committer: { date: d } },
          })),
        );
      }
      return undefined;
    });
    const [pr] = (await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests;
    expect(pr?.commitsAfterFirstReview).toBe(expected);
  });

  it('bornes avec millisecondes : recherche élargie à la seconde, filtre exact sur [from, to[', async () => {
    const from = new Date('2026-01-01T00:00:00.500Z');
    const to = new Date('2026-01-01T12:00:00.500Z');
    const { prs, searches } = closed(
      [
        item(1, { closed_at: '2026-01-01T00:00:00.200Z' }),
        item(2, { closed_at: '2026-01-01T00:00:00.700Z' }),
        item(3, { closed_at: '2026-01-01T12:00:00.300Z' }),
        item(4, { closed_at: '2026-01-01T12:00:00.500Z' }),
      ],
      (url) => (url.pathname.endsWith('/reviews') ? json([]) : undefined),
    );
    const result = await prs.listPullRequestsClosedBetween(from, to);
    expect(new URL(searches()[0]?.url ?? '').searchParams.get('q')).toBe(
      `is:pr user:${USER} closed:2026-01-01T00:00:00Z..2026-01-01T12:00:01Z`,
    );
    expect(result.pullRequests.map((p) => p.number)).toEqual([2, 3]);
  });

  it(`30 PR fermées : ${String(MAX_DETAILED)} détaillées, au plus ${String(MAX_DETAILED)} requêtes simultanées`, async () => {
    const items = Array.from({ length: 30 }, (_, i) =>
      item(i + 1, { closed_at: '2026-01-01T12:00:00Z' }),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: string[] = [];
    const fetch: FetchLike = async (url) => {
      calls.push(url);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      inFlight--;
      const path = new URL(url).pathname;
      if (path === '/search/issues') return json({ total_count: 30, items });
      if (path.endsWith('/reviews')) {
        return json([{ state: 'APPROVED', submitted_at: '2026-01-01T11:00:00Z' }]);
      }
      if (path.endsWith('/commits')) return json([]);
      return json({}, 404);
    };
    const prs = new GitHubPullRequestClient({
      username: USER,
      token: TOKEN,
      logger: new FakeLogger(),
      fetch,
    });
    const result = await prs.listPullRequestsClosedBetween(FROM, TO);

    expect(result.pullRequests).toHaveLength(30);
    const detailed = result.pullRequests.filter((p) => p.commitsAfterFirstReview !== undefined);
    expect(detailed.map((p) => p.number)).toEqual(
      Array.from({ length: MAX_DETAILED }, (_, i) => i + 1),
    );
    expect(calls.filter((u) => u.includes('/search/issues'))).toHaveLength(1);
    expect(calls.filter((u) => u.includes('/reviews'))).toHaveLength(MAX_DETAILED);
    expect(calls.filter((u) => u.includes('/commits'))).toHaveLength(MAX_DETAILED);
    expect(maxInFlight).toBeLessThanOrEqual(MAX_DETAILED);
  });

  it('compte les commits poussés après l’ouverture, même sans relecture sur GitHub', async () => {
    const { prs } = closed(
      [item(1, { closed_at: '2026-01-01T15:00:00Z', created_at: '2026-01-01T10:00:00Z' })],
      (url) => {
        if (url.pathname.endsWith('/reviews')) return json([]);
        if (url.pathname.endsWith('/commits')) {
          return json(
            ['2026-01-01T09:55:00Z', '2026-01-01T10:00:00Z', '2026-01-01T12:00:00Z'].map((d) => ({
              commit: { committer: { date: d } },
            })),
          );
        }
        return undefined;
      },
    );
    const [pr] = (await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests;
    expect(pr?.commitsAfterFirstReview).toBe(0);
    expect(pr?.commitsAfterOpen).toBe(1);
  });

  it('ne compte ni le commit d’ouverture seul, ni un commit de fusion ajouté après', async () => {
    const commitsFor = (n: number) =>
      n === 1
        ? [{ commit: { committer: { date: '2026-01-01T10:00:00Z' } }, parents: [{}] }]
        : [
            { commit: { committer: { date: '2026-01-01T09:00:00Z' } }, parents: [{}] },
            { commit: { committer: { date: '2026-01-01T12:00:00Z' } }, parents: [{}, {}] },
          ];
    const { prs } = closed(
      [1, 2].map((n) =>
        item(n, { closed_at: '2026-01-01T15:00:00Z', created_at: '2026-01-01T10:00:00Z' }),
      ),
      (url) => {
        if (url.pathname.endsWith('/reviews')) return json([]);
        const match = /\/pulls\/(\d+)\/commits$/.exec(url.pathname);
        return match ? json(commitsFor(Number(match[1]))) : undefined;
      },
    );
    const result = (await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests;
    expect(result.map((pr) => pr.commitsAfterOpen)).toEqual([0, 0]);
  });

  it('lit les commits sur plusieurs pages', async () => {
    const commits = Array.from({ length: 150 }, () => ({
      commit: { committer: { date: '2026-01-01T14:00:00Z' } },
    }));
    const { prs, calls } = closed([item(1, { closed_at: '2026-01-01T15:00:00Z' })], (url) => {
      if (url.pathname.endsWith('/reviews')) {
        return json([{ state: 'APPROVED', submitted_at: '2026-01-01T12:00:00Z' }]);
      }
      if (url.pathname.endsWith('/commits')) return json(pages(commits, url));
      return undefined;
    });
    const [pr] = (await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests;
    expect(pr?.commitsAfterFirstReview).toBe(150);
    expect(calls.filter((c) => c.url.includes('/commits')).length).toBe(2);
  });

  it('écarte une PR hors période ou dont le dépôt est invalide', async () => {
    const { prs, calls } = closed([
      item(1, { closed_at: '2025-12-31T23:59:59Z' }),
      item(2, { closed_at: '2026-01-02T00:00:00Z' }),
      item(3, { closed_at: '2026-01-01T12:00:00Z', repository_url: `${API}/repos/a/..` }),
    ]);
    expect((await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it(`ne lit le détail que de ${String(MAX_DETAILED)} PR, et signale une recherche coupée`, async () => {
    const items = Array.from({ length: MAX_DETAILED + 2 }, (_, i) =>
      item(i + 1, { closed_at: '2026-01-01T12:00:00Z' }),
    );
    const { prs, calls } = closed(
      items,
      (url) =>
        url.pathname.endsWith('/reviews') || url.pathname.endsWith('/commits')
          ? json([])
          : undefined,
      500,
    );
    const result = await prs.listPullRequestsClosedBetween(FROM, TO);
    expect(result.truncated).toBe(true);
    expect(
      result.pullRequests.map((p) => p.commitsAfterFirstReview).filter((n) => n === undefined),
    ).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes('/reviews'))).toHaveLength(MAX_DETAILED);
  });

  it('garde la PR sans détail si sa lecture échoue, et ne journalise que le code', async () => {
    const { prs, logger } = closed([item(1, { closed_at: '2026-01-01T12:00:00Z' })], () =>
      json({ message: `secret ${TOKEN}` }, 502),
    );
    const [pr] = (await prs.listPullRequestsClosedBetween(FROM, TO)).pullRequests;
    expect(pr?.commitsAfterFirstReview).toBeUndefined();
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { call: 'pull-detail', code: '502' },
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain(REPO);
    expect(JSON.stringify(logger.entries)).not.toContain(TOKEN);
  });

  it('propage une erreur HTTP de la recherche', async () => {
    const { prs } = client(() => json({}, 422));
    await expect(prs.listPullRequestsClosedBetween(FROM, TO)).rejects.toMatchObject({
      code: '422',
    });
  });

  it('refuse une période vide ou inversée sans appeler GitHub', async () => {
    const { prs, calls } = closed([]);
    await expect(prs.listPullRequestsClosedBetween(TO, FROM)).rejects.toMatchObject({
      code: 'invalid-range',
    });
    await expect(
      prs.listPullRequestsClosedBetween(FROM, new Date(Number.NaN)),
    ).rejects.toMatchObject({
      code: 'invalid-range',
    });
    expect(calls).toEqual([]);
  });
});

describe('FakePullRequestClient', () => {
  it('rend les valeurs posées et garde les appels', async () => {
    const fake = new FakePullRequestClient();
    expect(await fake.listOpenPullRequests()).toEqual({ pullRequests: [], truncated: false });
    await expect(fake.getPullRequestStatus(REPO, 1)).rejects.toThrow('statut non prévu');
    fake.error = new GitHubError('500');
    await expect(fake.listOpenPullRequests()).rejects.toMatchObject({ code: '500' });
    expect(fake.calls).toEqual(['open', `status:${REPO}#1`, 'open']);
  });
});
