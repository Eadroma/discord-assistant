import { describe, expect, it } from 'vitest';
import { GitHubRecap } from '../../src/modules/GitHubRecap.js';
import {
  GitHubError,
  GitHubRestClient,
  MAX_ENRICHED,
  type FetchLike,
} from '../../src/services/GitHubClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';

const TOKEN = 'fake-github-token-0123456789';
const USER = 'octo-user';
const NOW = new Date('2026-12-25T20:00:00Z');
const SINCE = new Date('2026-12-24T20:00:00Z');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

type Handler = (url: string) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function fakeFetch(handler: Handler) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url);
  };
  return { fetch, calls };
}

function client(handler: Handler) {
  const logger = new FakeLogger();
  const { fetch, calls } = fakeFetch(handler);
  const github = new GitHubRestClient({ username: USER, token: TOKEN, logger, fetch });
  return { github, calls, logger };
}

function event(type: string, createdAt: string, payload: Record<string, unknown>, repo = 'octo/a') {
  return { type, created_at: createdAt, repo: { name: repo }, payload };
}

function issue(createdAt: string, number = 1) {
  return event('IssuesEvent', createdAt, {
    action: 'opened',
    issue: {
      number,
      title: `Issue ${String(number)}`,
      html_url: `https://github.com/octo/a/issues/${String(number)}`,
    },
  });
}

const eventsPath = (page: number) =>
  `https://api.github.com/users/${USER}/events?per_page=100&page=${String(page)}`;

describe('GitHubRestClient', () => {
  it('envoie le jeton dans Authorization seulement, avec la version d’API et un délai', async () => {
    const { github, calls } = client(() => json([]));
    await github.listEventsSince(SINCE);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(eventsPath(1));
    expect(call?.url).not.toContain(TOKEN);
    expect(call?.init.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
    });
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('respecte la fenêtre de 24 h et s’arrête dès qu’une page en sort', async () => {
    const page1 = [
      ...Array.from({ length: 99 }, (_, i) => issue('2026-12-25T10:00:00Z', i + 1)),
      issue('2026-12-24T19:59:59Z', 500),
    ];
    const { github, calls } = client(() => json(page1));
    const events = await github.listEventsSince(SINCE);
    expect(events).toHaveLength(99);
    expect(events.some((e) => e.kind === 'issue' && e.number === 500)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('pagine tant que la page est pleine et dans la fenêtre, 3 pages au plus', async () => {
    const full = Array.from({ length: 100 }, (_, i) => issue('2026-12-25T10:00:00Z', i + 1));
    const { github, calls } = client(() => json(full));
    const events = await github.listEventsSince(SINCE);
    expect(calls.map((c) => c.url)).toEqual([eventsPath(1), eventsPath(2), eventsPath(3)]);
    expect(events).toHaveLength(300);
  });

  it('s’arrête sur une page incomplète', async () => {
    const { github, calls } = client((url) =>
      json(
        url === eventsPath(1)
          ? Array.from({ length: 100 }, () => issue('2026-12-25T10:00:00Z'))
          : [issue('2026-12-25T09:00:00Z')],
      ),
    );
    const events = await github.listEventsSince(SINCE);
    expect(calls).toHaveLength(2);
    expect(events).toHaveLength(101);
  });

  it('ignore les autres types d’événements et les actions non suivies', async () => {
    const { github } = client(() =>
      json([
        event('WatchEvent', '2026-12-25T10:00:00Z', { action: 'started' }),
        event('IssuesEvent', '2026-12-25T10:00:00Z', {
          action: 'labeled',
          issue: { number: 1, title: 'x' },
        }),
        event('CreateEvent', '2026-12-25T10:00:00Z', { ref_type: 'tag', ref: 'v1' }),
        event('CreateEvent', '2026-12-25T10:00:00Z', { ref_type: 'branch', ref: 'dev' }),
      ]),
    );
    expect(await github.listEventsSince(SINCE)).toEqual([
      {
        kind: 'create',
        repo: 'octo/a',
        createdAt: new Date('2026-12-25T10:00:00Z'),
        refType: 'branch',
        ref: 'dev',
      },
    ]);
  });

  it('complète un push (compare) et une PR (pulls) au format allégé de l’API Events', async () => {
    const { github, calls } = client((url) => {
      if (url === eventsPath(1)) {
        return json([
          event('PushEvent', '2026-12-25T10:00:00Z', {
            ref: 'refs/heads/main',
            before: SHA_A,
            head: SHA_B,
          }),
          event('PullRequestEvent', '2026-12-25T09:00:00Z', {
            action: 'merged',
            number: 4,
            pull_request: { number: 4, url: 'https://api.github.com/repos/octo/a/pulls/4' },
          }),
        ]);
      }
      if (url === `https://api.github.com/repos/octo/a/compare/${SHA_A}...${SHA_B}`) {
        return json({
          total_commits: 5,
          commits: ['c1', 'c2', 'c3', 'c4\n\ndétail', 'c5'].map((message) => ({
            commit: { message },
          })),
        });
      }
      if (url === 'https://api.github.com/repos/octo/a/pulls/4') {
        return json({ title: 'Ajoute le cache', merged_at: '2026-12-25T09:00:00Z' });
      }
      return json({}, 404);
    });
    const events = await github.listEventsSince(SINCE);
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'push',
        branch: 'main',
        // Sans SHA dans la réponse, l'appartenance à une PR est inconnue : titres gardés.
        commits: { count: 5, messages: ['c5', 'c4', 'c3'], outsidePr: ['c5', 'c4', 'c3'] },
      }),
      expect.objectContaining({
        kind: 'pull_request',
        action: 'merged',
        title: 'Ajoute le cache',
        url: 'https://github.com/octo/a/pull/4',
      }),
    ]);
    for (const call of calls) {
      expect(call.init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
      expect(call.url).not.toContain(TOKEN);
    }
  });

  it('commits/{sha}/pulls : sépare les commits hors PR, une lecture par commit, un échec garde le titre', async () => {
    const sha = (c: string): string => c.repeat(40);
    const push = (branch: string) =>
      event('PushEvent', '2026-12-25T10:00:00Z', {
        ref: `refs/heads/${branch}`,
        before: SHA_A,
        head: SHA_B,
      });
    const { github, calls, logger } = client((url) => {
      if (url === eventsPath(1)) return json([push('main'), push('feat')]);
      if (url.includes('/compare/')) {
        return json({
          total_commits: 3,
          commits: ['1', '2', '3'].map((c) => ({ sha: sha(c), commit: { message: `m${c}` } })),
        });
      }
      if (url.includes(`/commits/${sha('1')}/pulls`)) return json([]);
      if (url.includes(`/commits/${sha('2')}/pulls`)) return json([{ number: 7 }]);
      return json({}, 502);
    });
    const events = await github.listEventsSince(SINCE);
    for (const e of events) {
      expect(e).toMatchObject({
        commits: { count: 3, messages: ['m3', 'm2', 'm1'], outsidePr: ['m3', 'm1'] },
      });
    }
    expect(calls.filter((c) => c.url.includes('/commits/'))).toHaveLength(3);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { call: 'commit-pulls', code: '502' },
    ]);
  });

  it('repli : un enrichissement en échec garde la ligne courte et journalise un warn sans URL ni jeton', async () => {
    const { github, logger } = client((url) => {
      if (url === eventsPath(1)) {
        return json([
          event(
            'PushEvent',
            '2026-12-25T10:00:00Z',
            { ref: 'refs/heads/main', before: SHA_A, head: SHA_B },
            'octo/secret-repo',
          ),
          event(
            'PullRequestEvent',
            '2026-12-25T09:00:00Z',
            { action: 'opened', number: 4, pull_request: { number: 4 } },
            'octo/secret-repo',
          ),
        ]);
      }
      if (url.includes('/compare/')) return json({ message: 'Not Found' }, 404);
      throw new Error(`fetch failed ${url} Authorization: Bearer ${TOKEN}`);
    });
    const events = await github.listEventsSince(SINCE);
    expect(events).toEqual([
      expect.objectContaining({ kind: 'push', commits: undefined }),
      expect.objectContaining({
        kind: 'pull_request',
        title: undefined,
        url: 'https://github.com/octo/secret-repo/pull/4',
      }),
    ]);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { call: 'compare', code: '404' },
      { call: 'pull', code: 'network' },
    ]);
    const logged = JSON.stringify(logger.entries);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('secret-repo');
    expect(logged).not.toContain('https://');
  });

  it(`plafond : au plus ${String(MAX_ENRICHED)} compare et ${String(MAX_ENRICHED)} pulls par récap`, async () => {
    const pushes = Array.from({ length: 15 }, () =>
      event('PushEvent', '2026-12-25T10:00:00Z', {
        ref: 'refs/heads/main',
        before: SHA_A,
        head: SHA_B,
      }),
    );
    const prs = Array.from({ length: 15 }, (_, i) =>
      event('PullRequestEvent', '2026-12-25T10:00:00Z', {
        action: 'opened',
        number: i + 1,
        pull_request: { number: i + 1 },
      }),
    );
    const { github, calls } = client((url) => {
      if (url === eventsPath(1)) return json([...pushes, ...prs]);
      if (url.includes('/compare/'))
        return json({ total_commits: 1, commits: [{ commit: { message: 'm' } }] });
      return json({ title: 'PR' });
    });
    const events = await github.listEventsSince(SINCE);
    expect(calls.filter((c) => c.url.includes('/compare/'))).toHaveLength(MAX_ENRICHED);
    expect(calls.filter((c) => c.url.includes('/pulls/'))).toHaveLength(MAX_ENRICHED);
    expect(events.filter((e) => e.kind === 'push' && e.commits !== undefined)).toHaveLength(
      MAX_ENRICHED,
    );
    expect(events.filter((e) => e.kind === 'pull_request' && e.title !== undefined)).toHaveLength(
      MAX_ENRICHED,
    );
    expect(events).toHaveLength(30);
  });

  it('n’appelle pas compare pour une nouvelle branche (before nul) ni un dépôt au nom invalide', async () => {
    const { github, calls } = client(() =>
      json([
        event('PushEvent', '2026-12-25T10:00:00Z', {
          ref: 'refs/heads/dev',
          before: '0'.repeat(40),
          head: SHA_B,
        }),
        event(
          'PushEvent',
          '2026-12-25T10:00:00Z',
          { ref: 'refs/heads/dev', before: SHA_A, head: SHA_B },
          '../../x',
        ),
      ]),
    );
    const events = await github.listEventsSince(SINCE);
    expect(calls).toHaveLength(1);
    expect(events).toHaveLength(2);
  });

  it.each(['octo/..', 'octo/.', '../x', './x', '../..'])(
    'n’appelle ni compare ni pulls pour le dépôt %s (segment . ou ..)',
    async (repo) => {
      const { github, calls } = client(() =>
        json([
          event(
            'PushEvent',
            '2026-12-25T10:00:00Z',
            { ref: 'refs/heads/main', before: SHA_A, head: SHA_B },
            repo,
          ),
          event(
            'PullRequestEvent',
            '2026-12-25T10:00:00Z',
            { action: 'opened', number: 1, pull_request: { number: 1 } },
            repo,
          ),
        ]),
      );
      const events = await github.listEventsSince(SINCE);
      expect(calls).toHaveLength(1);
      expect(events).toHaveLength(2);
    },
  );

  it('garde un nom de dépôt avec des points (octo/mon.site, octo/.github)', async () => {
    const { github, calls } = client((url) =>
      url === eventsPath(1)
        ? json([
            event(
              'PullRequestEvent',
              '2026-12-25T10:00:00Z',
              { action: 'opened', number: 1, pull_request: { number: 1 } },
              'octo/mon.site',
            ),
            event(
              'PullRequestEvent',
              '2026-12-25T10:00:00Z',
              { action: 'opened', number: 2, pull_request: { number: 2 } },
              'octo/.github',
            ),
          ])
        : json({ title: 'PR' }),
    );
    await github.listEventsSince(SINCE);
    expect(calls.map((c) => c.url).slice(1)).toEqual([
      'https://api.github.com/repos/octo/mon.site/pulls/1',
      'https://api.github.com/repos/octo/.github/pulls/2',
    ]);
  });

  it('suppression de branche (head nul) : aucun appel compare, événement branch_deleted', async () => {
    const { github, calls } = client(() =>
      json([
        event('PushEvent', '2026-12-25T10:00:00Z', {
          ref: 'refs/heads/old-feature',
          before: SHA_A,
          head: '0'.repeat(40),
        }),
      ]),
    );
    const events = await github.listEventsSince(SINCE);
    expect(calls.filter((c) => c.url.includes('/compare/'))).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(events).toEqual([
      {
        kind: 'branch_deleted',
        repo: 'octo/a',
        createdAt: new Date('2026-12-25T10:00:00Z'),
        branch: 'old-feature',
      },
    ]);
  });

  it('un html_url hors de github.com donne le lien reconstruit', async () => {
    const { github } = client((url) =>
      url === eventsPath(1)
        ? json([
            event('IssuesEvent', '2026-12-25T10:00:00Z', {
              action: 'opened',
              issue: { number: 3, title: 'x', html_url: 'https://evil.example/octo/a/issues/3' },
            }),
            event('PullRequestEvent', '2026-12-25T10:00:00Z', {
              action: 'opened',
              number: 4,
              pull_request: { number: 4, title: 'y', html_url: 'http://github.com/octo/a/pull/4' },
            }),
          ])
        : json({}, 404),
    );
    const events = await github.listEventsSince(SINCE);
    expect(
      events.map((e) => (e.kind === 'issue' || e.kind === 'pull_request' ? e.url : '')),
    ).toEqual(['https://github.com/octo/a/issues/3', 'https://github.com/octo/a/pull/4']);
  });

  it('un html_url de github.com avec un caractère qui sortirait du lien donne le lien reconstruit', async () => {
    const { github } = client((url) =>
      url === eventsPath(1)
        ? json([
            event('IssuesEvent', '2026-12-25T10:00:00Z', {
              action: 'opened',
              issue: {
                number: 3,
                title: 'x',
                html_url: 'https://github.com/octo/a/issues/3>[x](https://evil.example)',
              },
            }),
            event('IssuesEvent', '2026-12-25T10:00:00Z', {
              action: 'opened',
              issue: { number: 5, title: 'z', html_url: 'https://github.com/octo/autre/issues/5' },
            }),
          ])
        : json({}, 404),
    );
    const events = await github.listEventsSince(SINCE);
    expect(events.map((e) => (e.kind === 'issue' ? e.url : ''))).toEqual([
      'https://github.com/octo/a/issues/3',
      // Lien sûr : gardé tel quel, pas reconstruit.
      'https://github.com/octo/autre/issues/5',
    ]);
  });

  it.each([
    [401, '401'],
    [403, '403'],
    [500, '500'],
  ])('HTTP %i sur /events : GitHubError(%s)', async (status, code) => {
    const { github } = client(() => json({ message: 'x' }, status));
    await expect(github.listEventsSince(SINCE)).rejects.toEqual(new GitHubError(code));
  });

  it('délai dépassé : GitHubError(timeout)', async () => {
    const { github } = client(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    await expect(github.listEventsSince(SINCE)).rejects.toEqual(new GitHubError('timeout'));
  });

  it('réponse qui n’est pas une liste : GitHubError(invalid-response)', async () => {
    const { github } = client(() => json({ not: 'a list' }));
    await expect(github.listEventsSince(SINCE)).rejects.toEqual(
      new GitHubError('invalid-response'),
    );
  });
});

describe('GitHubRestClient + GitHubRecap', () => {
  function recapWith(handler: Handler) {
    const logger = new FakeLogger();
    const messenger = new FakeMessenger();
    const { fetch } = fakeFetch(handler);
    const recap = new GitHubRecap({
      github: new GitHubRestClient({
        username: USER,
        token: TOKEN,
        logger: logger.child('github'),
        fetch,
      }),
      messenger,
      config: { cron: '0 21 * * *' },
      logger: logger.child('github-recap'),
      now: () => NOW,
    });
    return { recap, messenger, logger };
  }

  it.each([401, 403])('HTTP %i : DM d’indisponibilité', async (status) => {
    const { recap, messenger, logger } = recapWith(() =>
      json({ message: 'Bad credentials' }, status),
    );
    await recap.sendRecap();
    expect(messenger.sent).toEqual([`Récap GitHub indisponible (${String(status)})`]);
    expect(logger.byLevel('error')).toHaveLength(1);
  });

  it('fetch qui lève une erreur citant la requête : ni le journal ni le DM ne contiennent le jeton', async () => {
    const { recap, messenger, logger } = recapWith((url) => {
      const cause = new Error(`headers: { Authorization: 'Bearer ${TOKEN}' }`);
      throw new TypeError(`fetch failed for ${url} with token ${TOKEN}`, { cause });
    });
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (network)']);
    expect(messenger.sent.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(logger.entries)).not.toContain(TOKEN);
    expect(logger.byLevel('error')).toHaveLength(1);
  });

  it('délai dépassé : DM d’indisponibilité (timeout)', async () => {
    const { recap, messenger } = recapWith(() => {
      throw new DOMException(`aborted ${TOKEN}`, 'TimeoutError');
    });
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (timeout)']);
  });
});
