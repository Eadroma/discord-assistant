import { describe, expect, it } from 'vitest';
import { DependabotRestClient, MAX_PAGES, nextPath } from '../../src/services/DependabotClient.js';
import { GitHubError, type FetchLike } from '../../src/services/GitHubHttp.js';

/** Faux jeton inventé. */
const TOKEN = 'github_pat_FAUXFAUXFAUXFAUXFAUX_0000000000';
const API = 'https://api.github.com';
const REPOS = `${API}/user/repos?affiliation=owner&per_page=100`;
const alertsUrl = (repo: string) =>
  `${API}/repos/${repo}/dependabot/alerts?state=open&per_page=100`;

type Reply = Response | (() => Response);

/** Faux fetch : une réponse par URL exacte ; toute autre URL répond 404. */
function client(routes: Record<string, Reply>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    const reply = routes[url];
    if (reply === undefined) return Promise.resolve(new Response('{}', { status: 404 }));
    return Promise.resolve(typeof reply === 'function' ? reply() : reply.clone());
  };
  return { dependabot: new DependabotRestClient({ token: TOKEN, fetch }), calls };
}

const repo = (owner: string, name: string) => ({ name, owner: { login: owner } });

function alert(number: number, fields: Record<string, unknown> = {}) {
  return {
    number,
    state: 'open',
    html_url: `https://github.com/octo/a/security/dependabot/${String(number)}`,
    dependency: { package: { ecosystem: 'npm', name: `paquet-${String(number)}` } },
    security_advisory: { severity: 'high', summary: `Faille ${String(number)}` },
    ...fields,
  };
}

const forbidden = () =>
  new Response('{"message":"Dependabot alerts are disabled"}', { status: 403 });

describe('DependabotRestClient', () => {
  it('liste les dépôts du compte puis les alertes ouvertes de chacun', async () => {
    const { dependabot, calls } = client({
      [REPOS]: Response.json([repo('octo', 'a'), repo('octo', 'b')]),
      [alertsUrl('octo/a')]: Response.json([alert(1), alert(2)]),
      [alertsUrl('octo/b')]: Response.json([]),
    });

    const scan = await dependabot.listOpenAlerts();

    expect(calls.map((c) => c.url)).toEqual([REPOS, alertsUrl('octo/a'), alertsUrl('octo/b')]);
    expect(scan).toEqual({
      repos: 2,
      forbidden: 0,
      truncated: 0,
      alerts: [
        {
          repo: 'octo/a',
          number: 1,
          package: 'paquet-1',
          severity: 'high',
          summary: 'Faille 1',
          url: 'https://github.com/octo/a/security/dependabot/1',
        },
        expect.objectContaining({ number: 2 }),
      ],
    });
    for (const call of calls) {
      expect(call.url).not.toContain(TOKEN);
      expect((call.init.headers as Record<string, string>).Accept).toBe(
        'application/vnd.github+json',
      );
    }
  });

  it('ignore et compte un dépôt en 403, traite les autres', async () => {
    const { dependabot } = client({
      [REPOS]: Response.json([repo('octo', 'a'), repo('octo', 'b'), repo('octo', 'c')]),
      [alertsUrl('octo/a')]: Response.json([alert(1)]),
      [alertsUrl('octo/b')]: forbidden,
      [alertsUrl('octo/c')]: Response.json([alert(3)]),
    });

    const scan = await dependabot.listOpenAlerts();

    expect(scan.repos).toBe(3);
    expect(scan.forbidden).toBe(1);
    expect(scan.alerts.map((a) => `${a.repo}#${String(a.number)}`)).toEqual([
      'octo/a#1',
      'octo/c#3',
    ]);
  });

  it('propage une autre erreur (500) en GitHubError, sans URL ni jeton dans le message', async () => {
    const { dependabot } = client({
      [REPOS]: Response.json([repo('octo', 'a')]),
      [alertsUrl('octo/a')]: new Response('{}', { status: 500 }),
    });
    const error: unknown = await dependabot.listOpenAlerts().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect(error).toMatchObject({ code: '500' });
    expect((error as Error).message).not.toMatch(/octo|api\.github|github_pat/);
  });

  it('suit rel="next" de Link pour les dépôts et les alertes', async () => {
    const reposPage2 = `${API}/user/repos?affiliation=owner&per_page=100&page=2`;
    const alertsPage2 = `${alertsUrl('octo/a')}&after=Y3Vyc29y`;
    const { dependabot, calls } = client({
      [REPOS]: Response.json([repo('octo', 'a')], {
        headers: { link: `<${reposPage2}>; rel="next", <${reposPage2}>; rel="last"` },
      }),
      [reposPage2]: Response.json([repo('octo', 'b')]),
      [alertsUrl('octo/a')]: Response.json([alert(1)], {
        headers: { link: `<${alertsPage2}>; rel="next"` },
      }),
      [alertsPage2]: Response.json([alert(2)]),
      [alertsUrl('octo/b')]: Response.json([]),
    });

    const scan = await dependabot.listOpenAlerts();

    expect(calls.map((c) => c.url)).toEqual([
      REPOS,
      reposPage2,
      alertsUrl('octo/a'),
      alertsPage2,
      alertsUrl('octo/b'),
    ]);
    expect(scan.alerts.map((a) => a.number)).toEqual([1, 2]);
  });

  it(`s'arrête à ${String(MAX_PAGES)} pages même si Link continue, et compte la liste coupée`, async () => {
    const urls: string[] = [];
    const fetch: FetchLike = (url) => {
      urls.push(url);
      const page = urls.length + 1;
      return Promise.resolve(
        Response.json([repo('octo', `r${String(urls.length)}`)], {
          headers: { link: `<${REPOS}&page=${String(page)}>; rel="next"` },
        }),
      );
    };
    const scan = await new DependabotRestClient({ token: TOKEN, fetch }).listOpenAlerts();
    const repoCalls = urls.filter((u) => u.includes('/user/repos'));
    expect(repoCalls).toHaveLength(MAX_PAGES);
    expect(repoCalls.at(-1)).toBe(`${REPOS}&page=${String(MAX_PAGES)}`);
    // Seule la liste des dépôts est coupée : le Link des listes d'alertes vise un autre chemin.
    expect(scan.repos).toBe(MAX_PAGES);
    expect(scan.truncated).toBe(1);
  });

  it.each([
    ['une page de plus : liste coupée, alertes lues gardées', true, 1],
    ['pas de suite : liste complète', false, 0],
  ])(`${String(MAX_PAGES)} pages d'alertes, %s`, async (_case, more, truncated) => {
    let page = 0;
    const fetch: FetchLike = (url) => {
      if (url === REPOS) return Promise.resolve(Response.json([repo('octo', 'a')]));
      page++;
      const next = `<${alertsUrl('octo/a')}&page=${String(page + 1)}>; rel="next"`;
      return Promise.resolve(
        Response.json([alert(page)], {
          headers: page < MAX_PAGES || more ? { link: next } : {},
        }),
      );
    };
    const scan = await new DependabotRestClient({ token: TOKEN, fetch }).listOpenAlerts();
    expect(page).toBe(MAX_PAGES);
    expect(scan.truncated).toBe(truncated);
    expect(scan.alerts.map((a) => a.number)).toEqual(
      Array.from({ length: MAX_PAGES }, (_, i) => i + 1),
    );
  });

  it("truncated vaut 0 quand la dernière page n'a pas de suite", async () => {
    const { dependabot } = client({ [REPOS]: Response.json([]) });
    expect((await dependabot.listOpenAlerts()).truncated).toBe(0);
  });

  it('encode les segments et refuse . et .. comme propriétaire ou nom', async () => {
    const { dependabot, calls } = client({
      [REPOS]: Response.json([
        repo('octo', '..'),
        repo('.', 'a'),
        repo('octo', 'a/b'),
        repo('octo', 'ok.repo'),
        { name: 'sans-proprietaire' },
      ]),
      [alertsUrl('octo/ok.repo')]: Response.json([]),
    });

    const scan = await dependabot.listOpenAlerts();

    expect(scan.repos).toBe(1);
    expect(calls.map((c) => c.url)).toEqual([REPOS, alertsUrl('octo/ok.repo')]);
  });

  it('nextPath : ignore un lien vers un autre hôte, un autre chemin ou sans rel="next"', () => {
    const path = '/user/repos';
    expect(nextPath(null, path)).toBeUndefined();
    expect(nextPath('<https://evil.example/user/repos?page=2>; rel="next"', path)).toBeUndefined();
    expect(nextPath(`<${API}/repos/x/y?page=2>; rel="next"`, path)).toBeUndefined();
    expect(nextPath(`<http://api.github.com/user/repos?page=2>; rel="next"`, path)).toBeUndefined();
    expect(nextPath(`<${API}/user/repos?page=9>; rel="last"`, path)).toBeUndefined();
    expect(nextPath(`<${API}/user/repos?page=2>; rel="next"`, path)).toBe('/user/repos?page=2');
  });

  it('nextPath : rel="next" placé après rel="last", et rel="prev next"', () => {
    const path = '/user/repos';
    expect(
      nextPath(
        `<${API}/user/repos?page=9>; rel="last", <${API}/user/repos?page=3>; rel="next"`,
        path,
      ),
    ).toBe('/user/repos?page=3');
    expect(nextPath(`<${API}/user/repos?page=4>; rel="prev next"`, path)).toBe(
      '/user/repos?page=4',
    );
    expect(nextPath(`<${API}/user/repos?page=4>; rel="prev nextish"`, path)).toBeUndefined();
  });

  it('garde un lien GitHub sûr, sinon le reconstruit ; gravité inconnue ; alerte invalide ignorée', async () => {
    const { dependabot } = client({
      [REPOS]: Response.json([repo('octo', 'a')]),
      [alertsUrl('octo/a')]: Response.json([
        alert(1, { html_url: 'https://evil.example/x' }),
        alert(2, { html_url: 'https://github.com/octo/a/security/dependabot/2>[x](y)' }),
        alert(7, { html_url: 'https://github.com/octo/a/../../evil/7' }),
        alert(3, {
          security_advisory: { summary: 'S' },
          security_vulnerability: { severity: 'low' },
        }),
        alert(4, { security_advisory: { severity: 'extrême' } }),
        alert(5, { dependency: {} }),
        { number: 'six' },
        'pas un objet',
      ]),
    });

    const { alerts } = await dependabot.listOpenAlerts();

    expect(alerts.map((a) => [a.number, a.severity, a.url])).toEqual([
      [1, 'high', 'https://github.com/octo/a/security/dependabot/1'],
      [2, 'high', 'https://github.com/octo/a/security/dependabot/2'],
      [7, 'high', 'https://github.com/octo/a/security/dependabot/7'],
      [3, 'low', 'https://github.com/octo/a/security/dependabot/3'],
      [4, 'unknown', 'https://github.com/octo/a/security/dependabot/4'],
    ]);
    expect(alerts.find((a) => a.number === 4)?.summary).toBeUndefined();
  });

  it('rejette une réponse qui n’est pas une liste', async () => {
    const { dependabot } = client({ [REPOS]: Response.json({ message: 'x' }) });
    await expect(dependabot.listOpenAlerts()).rejects.toMatchObject({ code: 'invalid-response' });
  });
});
