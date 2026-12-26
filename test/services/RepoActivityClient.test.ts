import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../../src/services/GitHubHttp.js';
import {
  lastPage,
  MANY_REPOS,
  MAX_STAR_PAGES,
  RepoActivityRestClient,
} from '../../src/services/RepoActivityClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';

/** Faux jeton et comptes inventés. */
const TOKEN = 'github_pat_FAUXFAUXFAUXFAUXFAUX_0000000000';
const USER = 'octo-user';
const API = 'https://api.github.com';
const SINCE = new Date('2026-12-24T20:00:00Z');
const YESTERDAY = '2026-12-25T10:00:00Z';
const BEFORE = '2026-12-23T10:00:00Z';

const SEARCH =
  `${API}/search/issues?q=` +
  encodeURIComponent(`user:${USER} is:public created:>=2026-12-24T20:00:00Z -author:${USER}`) +
  '&per_page=100';
const repos = (page = 1) =>
  `${API}/users/${USER}/repos?type=owner&per_page=100&page=${String(page)}`;
const stars = (repo: string, page?: number) =>
  `${API}/repos/${USER}/${repo}/stargazers?per_page=100${page === undefined ? '' : `&page=${String(page)}`}`;
const forks = (repo: string) => `${API}/repos/${USER}/${repo}/forks?sort=newest&per_page=100`;

type Reply = Response | (() => Response);

/** Faux fetch : une réponse par URL exacte ; sinon une liste vide. */
function client(routes: Record<string, Reply>, username = USER) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    const reply = routes[url] ?? Response.json(url.includes('/search/') ? { items: [] } : []);
    return Promise.resolve(typeof reply === 'function' ? reply() : reply.clone());
  };
  const logger = new FakeLogger();
  const activity = new RepoActivityRestClient({ username, token: TOKEN, logger, fetch });
  return { activity, calls, logger };
}

const account = (login: string, type = 'User') => ({ login, type });

function issue(number: number, login: string, fields: Record<string, unknown> = {}) {
  return {
    number,
    title: `Titre ${String(number)}`,
    user: account(login),
    created_at: YESTERDAY,
    repository_url: `${API}/repos/${USER}/demo`,
    html_url: `https://github.com/${USER}/demo/issues/${String(number)}`,
    ...fields,
  };
}

describe('RepoActivityRestClient', () => {
  it('une issue et une PR d’autres comptes, avec lien ; propriétaire, dependabot et Bot exclus', async () => {
    const { activity, calls } = client({
      [SEARCH]: Response.json({
        items: [
          issue(1, 'visiteuse'),
          issue(2, 'contributeur', {
            pull_request: {},
            html_url: `https://github.com/${USER}/demo/pull/2`,
          }),
          issue(3, 'Octo-User'),
          { ...issue(4, 'dependabot[bot]'), user: account('dependabot[bot]', 'Bot') },
          { ...issue(5, 'robot'), user: account('robot', 'Bot') },
          issue(6, 'ancien', { created_at: BEFORE }),
        ],
      }),
    });

    const result = await activity.listOthersActivitySince(SINCE);

    expect(calls[0]?.url).toBe(SEARCH);
    expect(calls.filter((c) => c.url.includes('/search/'))).toHaveLength(1);
    expect(result.issues).toEqual([
      {
        kind: 'issue',
        repo: `${USER}/demo`,
        number: 1,
        title: 'Titre 1',
        author: 'visiteuse',
        url: `https://github.com/${USER}/demo/issues/1`,
        createdAt: new Date(YESTERDAY),
      },
      expect.objectContaining({ kind: 'pull_request', number: 2, author: 'contributeur' }),
    ]);
    for (const call of calls) expect(call.url).not.toContain(TOKEN);
  });

  it('exclut un login en [bot] même sans type Bot', async () => {
    const { activity } = client({
      [SEARCH]: Response.json({
        items: [issue(1, 'renovate[bot]'), issue(2, 'humaine')],
      }),
      [repos()]: Response.json([{ name: 'demo', fork: false }]),
      [stars('demo')]: Response.json([{ starred_at: YESTERDAY, user: account('outil[bot]') }]),
      [forks('demo')]: Response.json([{ created_at: YESTERDAY, owner: account('copie[bot]') }]),
    });
    const result = await activity.listOthersActivitySince(SINCE);
    expect(result.issues.map((i) => i.author)).toEqual(['humaine']);
    expect(result.stars).toEqual([]);
    expect(result.forks).toEqual([]);
  });

  it('recherche tronquée (total_count > items) : journalise les compteurs seulement', async () => {
    const { activity, logger } = client({
      [SEARCH]: Response.json({ total_count: 140, items: [issue(1, 'visiteuse')] }),
    });
    await activity.listOthersActivitySince(SINCE);
    expect(logger.byLevel('warn')).toEqual([
      expect.objectContaining({
        message: 'recherche GitHub tronquée',
        context: { total: 140, read: 1 },
      }),
    ]);
    expect(JSON.stringify(logger.entries)).not.toMatch(/visiteuse|Titre|octo/);
  });

  it('recherche complète : aucun avertissement', async () => {
    const { activity, logger } = client({
      [SEARCH]: Response.json({ total_count: 1, items: [issue(1, 'visiteuse')] }),
    });
    await activity.listOthersActivitySince(SINCE);
    expect(logger.byLevel('warn')).toEqual([]);
  });

  it('reconstruit un lien non sûr, ignore un dépôt invalide', async () => {
    const { activity } = client({
      [SEARCH]: Response.json({
        items: [
          issue(1, 'a', { html_url: 'https://evil.example/x' }),
          issue(2, 'b', { repository_url: `${API}/repos/${USER}/..` }),
          issue(3, 'c', { repository_url: 'https://evil.example/repos/x/y' }),
        ],
      }),
    });
    const { issues } = await activity.listOthersActivitySince(SINCE);
    expect(issues.map((i) => i.url)).toEqual([`https://github.com/${USER}/demo/issues/1`]);
  });

  it('étoiles : celle d’hier, pas celle d’avant-hier ; accept star+json ; propriétaire exclu', async () => {
    const { activity, calls } = client({
      [repos()]: Response.json([{ name: 'demo', fork: false, private: false }]),
      [stars('demo')]: Response.json([
        { starred_at: BEFORE, user: account('ancienne') },
        { starred_at: YESTERDAY, user: account('nouvelle') },
        { starred_at: YESTERDAY, user: account(USER) },
      ]),
    });

    const result = await activity.listOthersActivitySince(SINCE);

    expect(result.stars).toEqual([
      { repo: `${USER}/demo`, user: 'nouvelle', at: new Date(YESTERDAY) },
    ]);
    const starCall = calls.find((c) => c.url === stars('demo'));
    expect((starCall?.init.headers as Record<string, string>).Accept).toBe(
      'application/vnd.github.star+json',
    );
  });

  it('étoiles sur plusieurs pages : si la dernière sort déjà de la fenêtre, aucune autre page n’est lue', async () => {
    const { activity, calls } = client({
      [repos()]: Response.json([{ name: 'demo', fork: false }]),
      [stars('demo')]: Response.json([{ starred_at: BEFORE, user: account('p1') }], {
        headers: { link: `<${stars('demo', 5)}>; rel="last"` },
      }),
      [stars('demo', 5)]: Response.json([
        { starred_at: BEFORE, user: account('p5-ancien') },
        { starred_at: YESTERDAY, user: account('p5') },
      ]),
    });

    const result = await activity.listOthersActivitySince(SINCE);

    expect(result.stars.map((s) => s.user)).toEqual(['p5']);
    expect(calls.map((c) => c.url).filter((u) => u.includes('stargazers'))).toEqual([
      stars('demo'),
      stars('demo', 5),
    ]);
  });

  it('étoiles sur plusieurs pages : lit la dernière (rel="last") puis remonte tant que dans la fenêtre', async () => {
    const { activity, calls } = client({
      [repos()]: Response.json([{ name: 'demo', fork: false }]),
      [stars('demo')]: Response.json([{ starred_at: BEFORE, user: account('p1') }], {
        headers: {
          link: `<${stars('demo', 2)}>; rel="next", <${stars('demo', 7)}>; rel="last"`,
        },
      }),
      [stars('demo', 7)]: Response.json([{ starred_at: YESTERDAY, user: account('p7') }]),
      [stars('demo', 6)]: Response.json([
        { starred_at: BEFORE, user: account('p6-ancien') },
        { starred_at: YESTERDAY, user: account('p6') },
      ]),
    });

    const result = await activity.listOthersActivitySince(SINCE);

    expect(result.stars.map((s) => s.user).sort()).toEqual(['p6', 'p7']);
    expect(calls.map((c) => c.url).filter((u) => u.includes('stargazers'))).toEqual([
      stars('demo'),
      stars('demo', 7),
      stars('demo', 6),
    ]);
  });

  it(`étoiles : ${String(MAX_STAR_PAGES)} pages au plus depuis la fin`, async () => {
    const recent = () => Response.json([{ starred_at: YESTERDAY, user: account('x') }]);
    const routes: Record<string, Reply> = {
      [repos()]: Response.json([{ name: 'demo', fork: false }]),
      [stars('demo')]: Response.json([], {
        headers: { link: `<${stars('demo', 50)}>; rel="last"` },
      }),
    };
    for (let page = 2; page <= 50; page++) routes[stars('demo', page)] = recent;
    const { activity, calls } = client(routes);
    await activity.listOthersActivitySince(SINCE);
    expect(calls.filter((c) => c.url.includes('stargazers'))).toHaveLength(1 + MAX_STAR_PAGES);
  });

  it('forks récents d’autres comptes, sur les dépôts publics non forkés seulement', async () => {
    const { activity, calls } = client({
      [repos()]: Response.json([
        { name: 'demo', fork: false, private: false },
        { name: 'copie', fork: true },
        { name: 'secret', fork: false, private: true },
        { name: '..', fork: false },
      ]),
      [forks('demo')]: Response.json([
        { created_at: YESTERDAY, owner: account('fourchette') },
        { created_at: YESTERDAY, owner: account('bot-x', 'Bot') },
        { created_at: BEFORE, owner: account('vieux') },
      ]),
    });

    const result = await activity.listOthersActivitySince(SINCE);

    expect(result.forks).toEqual([
      { repo: `${USER}/demo`, user: 'fourchette', at: new Date(YESTERDAY) },
    ]);
    const urls = calls.map((c) => c.url);
    expect(urls.some((u) => u.includes('/copie/') || u.includes('/secret/'))).toBe(false);
    expect(urls.some((u) => u.includes('/../'))).toBe(false);
  });

  it(`au-delà de ${String(MANY_REPOS)} dépôts, journalise leur nombre seulement`, async () => {
    const list = Array.from({ length: MANY_REPOS + 1 }, (_, i) => ({
      name: `depot${String(i)}`,
      fork: false,
    }));
    const { activity, logger } = client({ [repos()]: Response.json(list) });
    await activity.listOthersActivitySince(SINCE);
    expect(logger.byLevel('warn')[0]?.context).toEqual({ repos: MANY_REPOS + 1 });
    expect(JSON.stringify(logger.entries)).not.toContain('depot');
  });

  it('pagine la liste des dépôts tant que la page est pleine', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ name: `d${String(i)}`, fork: false }));
    const { activity, calls } = client({
      [repos(1)]: Response.json(full),
      [repos(2)]: Response.json([{ name: 'fin', fork: false }]),
    });
    await activity.listOthersActivitySince(SINCE);
    expect(calls.some((c) => c.url === repos(2))).toBe(true);
    expect(calls.some((c) => c.url === repos(3))).toBe(false);
  });

  it('une erreur remonte en GitHubError, sans URL ni jeton', async () => {
    const { activity } = client({ [SEARCH]: new Response('{}', { status: 422 }) });
    const error: unknown = await activity.listOthersActivitySince(SINCE).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'GitHubError', code: '422' });
    expect((error as Error).message).not.toMatch(/octo|api\.github|github_pat/);
  });

  it('refuse un nom de compte invalide avant tout appel', async () => {
    const { activity, calls } = client({}, '../x');
    await expect(activity.listOthersActivitySince(SINCE)).rejects.toMatchObject({
      code: 'invalid-username',
    });
    expect(calls).toEqual([]);
  });

  it('lastPage : seul un numéro valide de rel="last" sur api.github.com compte', () => {
    expect(lastPage(null)).toBe(1);
    expect(lastPage(`<${API}/x?page=4>; rel="last"`)).toBe(4);
    expect(lastPage(`<${API}/x?page=4>; rel="next"`)).toBe(1);
    expect(lastPage('<https://evil.example/x?page=4>; rel="last"')).toBe(1);
    expect(lastPage(`<${API}/x?page=-2>; rel="last"`)).toBe(1);
    expect(lastPage(`<${API}/x?page=abc>; rel="last"`)).toBe(1);
  });

  it('lastPage : chiffres seulement (refuse 1e3, 0x10, +4, 4.0)', () => {
    for (const page of ['1e3', '0x10', '+4', '4.0', '%204']) {
      expect(lastPage(`<${API}/x?page=${page}>; rel="last"`)).toBe(1);
    }
    expect(lastPage(`<${API}/x?page=12>; rel="last"`)).toBe(12);
  });
});
