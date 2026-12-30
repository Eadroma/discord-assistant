import { describe, expect, it } from 'vitest';
import {
  GitHubError,
  GitHubHttp,
  type FetchLike,
  type GitHubHttpDeps,
} from '../../src/services/GitHubHttp.js';

/** Faux jeton inventé, de la forme d'un jeton fine-grained. */
const TOKEN = 'github_pat_FAUXFAUXFAUXFAUXFAUX_0000000000';

function client(respond: (url: string, init: RequestInit) => Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { http: new GitHubHttp({ token: TOKEN, fetch, timeoutMs: 50 }), calls };
}

describe('GitHubHttp', () => {
  it('GET : rend le corps JSON, avec le jeton dans Authorization seulement', async () => {
    const { http, calls } = client(() => Promise.resolve(Response.json({ ok: true })));
    await expect(http.get('/rate_limit')).resolves.toEqual({ ok: true });
    expect(calls[0]?.url).toBe('https://api.github.com/rate_limit');
    expect(calls[0]?.url).not.toContain(TOKEN);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers.Accept).toBe('application/vnd.github+json');
  });

  it('getWithHeaders : rend les en-têtes, et accept remplace le type par défaut', async () => {
    const { http, calls } = client(() =>
      Promise.resolve(
        Response.json([], { headers: { 'github-authentication-token-expiration': 'x' } }),
      ),
    );
    const { body, headers } = await http.getWithHeaders(
      '/repos/a/b/stargazers',
      'application/vnd.github.star+json',
    );
    expect(body).toEqual([]);
    expect(headers.get('github-authentication-token-expiration')).toBe('x');
    expect((calls[0]?.init.headers as Record<string, string>).Accept).toBe(
      'application/vnd.github.star+json',
    );
  });

  it.each([403, 404, 500])('HTTP %i : GitHubError avec le seul code', async (status) => {
    const { http } = client(() => Promise.resolve(new Response('non', { status })));
    await expect(http.get('/x')).rejects.toEqual(new GitHubError(String(status)));
  });

  it('délai dépassé : GitHubError(timeout)', async () => {
    const { http } = client(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );
    await expect(http.get('/x')).rejects.toEqual(new GitHubError('timeout'));
  });

  it('JSON invalide : GitHubError(invalid-response)', async () => {
    const { http } = client(() => Promise.resolve(new Response('{pas du json')));
    await expect(http.get('/x')).rejects.toEqual(new GitHubError('invalid-response'));
  });

  it('erreur réseau qui cite la requête et le jeton : ni le message ni la cause ne le reprennent', async () => {
    const { http } = client(() =>
      Promise.reject(new TypeError(`fetch failed https://api.github.com/x Bearer ${TOKEN}`)),
    );
    const error = await http.get('/x').catch((e: unknown) => e);
    expect(error).toEqual(new GitHubError('network'));
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as Error).cause).toBeUndefined();
  });

  it.each(['@evil.example/x', 'x', '.evil.example/x'])(
    'chemin %s qui changerait l’hôte : GitHubError(invalid-path), aucune requête',
    async (path) => {
      const { http, calls } = client(() => Promise.resolve(Response.json({})));
      await expect(http.get(path)).rejects.toEqual(new GitHubError('invalid-path'));
      expect(calls).toHaveLength(0);
    },
  );
});

describe('GitHubHttp : requêtes conditionnelles', () => {
  type Reply = () => Response;
  const ok =
    (body: unknown, etag?: string, headers: Record<string, string> = {}): Reply =>
    () =>
      Response.json(body, { headers: { ...headers, ...(etag === undefined ? {} : { etag }) } });
  const notModified =
    (headers: Record<string, string> = {}): Reply =>
    () =>
      new Response(null, { status: 304, headers });
  const status =
    (code: number): Reply =>
    () =>
      new Response('non', { status: code });

  /** Répond dans l'ordre donné ; `sent(n)` : en-têtes de la n-ième requête. */
  function scripted(replies: Reply[], limits: Partial<GitHubHttpDeps> = {}) {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const queue = [...replies];
    const fetch: FetchLike = (url, init) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      const reply = queue.shift();
      return reply ? Promise.resolve(reply()) : Promise.reject(new Error('requête en trop'));
    };
    const http = new GitHubHttp({ token: TOKEN, fetch, ...limits });
    return { http, calls, etagSent: (n: number) => calls[n]?.headers['If-None-Match'] };
  }

  it('200 avec ETag, puis 304 : If-None-Match envoyé tel quel, corps gardé rendu', async () => {
    const { http, etagSent } = scripted([ok({ n: 1 }, 'W/"a"'), notModified(), notModified()]);
    await expect(http.get('/x')).resolves.toEqual({ n: 1 });
    await expect(http.get('/x')).resolves.toEqual({ n: 1 });
    await expect(http.get('/x')).resolves.toEqual({ n: 1 });
    expect([etagSent(0), etagSent(1), etagSent(2)]).toEqual([undefined, 'W/"a"', 'W/"a"']);
  });

  it('nouveau 200 : le corps et l’ETag gardés sont remplacés', async () => {
    const { http, etagSent } = scripted([ok(1, '"a"'), ok(2, '"b"'), notModified()]);
    await http.get('/x');
    await expect(http.get('/x')).resolves.toBe(2);
    await expect(http.get('/x')).resolves.toBe(2);
    expect(etagSent(2)).toBe('"b"');
  });

  it('sans ETag : rien n’est gardé, et une copie précédente est oubliée', async () => {
    const { http, etagSent } = scripted([ok(1), ok(2, '"a"'), ok(3), ok(4)]);
    for (const n of [1, 2, 3, 4]) await expect(http.get('/x')).resolves.toBe(n);
    expect([0, 1, 2, 3].map(etagSent)).toEqual([undefined, undefined, '"a"', undefined]);
  });

  it('un appelant qui modifie le corps ne modifie pas la copie gardée', async () => {
    const { http } = scripted([ok([1], '"a"'), notModified(), notModified()]);
    ((await http.get('/x')) as number[]).push(2);
    ((await http.get('/x')) as number[]).push(3);
    await expect(http.get('/x')).resolves.toEqual([1]);
  });

  it('304 : les en-têtes gardés (Link) restent, ceux du 304 priment', async () => {
    const link = '<https://api.github.com/x?page=2>; rel="next"';
    const { http } = scripted([
      ok([], '"a"', { link, 'x-ratelimit-used': '1' }),
      notModified({ 'x-ratelimit-used': '2' }),
    ]);
    await http.getWithHeaders('/x');
    const { headers } = await http.getWithHeaders('/x');
    expect(headers.get('link')).toBe(link);
    expect(headers.get('x-ratelimit-used')).toBe('2');
  });

  it('un autre chemin ou un autre accept n’utilise pas la copie', async () => {
    const { http, etagSent } = scripted([ok(1, '"a"'), ok(2, '"b"'), ok(3, '"c"')]);
    await http.get('/x');
    await http.get('/x?page=2');
    await http.getWithHeaders('/x', 'application/vnd.github.star+json');
    expect([etagSent(1), etagSent(2)]).toEqual([undefined, undefined]);
  });

  it('nombre d’entrées borné : la moins récemment lue sort, un 304 compte comme une lecture', async () => {
    const { http, etagSent } = scripted(
      [ok(1, '"a"'), ok(2, '"b"'), notModified(), ok(3, '"c"'), notModified(), ok(2, '"b"')],
      { maxCacheEntries: 2 },
    );
    for (const path of ['/a', '/b', '/a', '/c', '/a', '/b']) await http.get(path);
    expect([etagSent(4), etagSent(5)]).toEqual(['"a"', undefined]);
  });

  it('taille totale bornée : un remplacement ne compte qu’une fois, un corps trop gros n’est pas gardé', async () => {
    const { http, etagSent } = scripted(
      [
        ok('1234', '"a"'),
        ok('1234', '"a2"'),
        ok('12', '"b"'),
        notModified(),
        ok('123456789', '"c"'),
        ok('123456789', '"c"'),
      ],
      { maxCacheChars: 10 },
    );
    for (const path of ['/a', '/a', '/b', '/a', '/c', '/c']) await http.get(path);
    expect([etagSent(3), etagSent(5)]).toEqual(['"a2"', undefined]);
  });

  it.each([401, 403, 404, 500])(
    'HTTP %i après un 304 : erreur levée, jamais la copie ; elle resert au 304 suivant',
    async (code) => {
      const { http, etagSent } = scripted([
        ok(1, '"a"'),
        notModified(),
        status(code),
        notModified(),
      ]);
      await http.get('/x');
      await http.get('/x');
      await expect(http.get('/x')).rejects.toEqual(new GitHubError(String(code)));
      await expect(http.get('/x')).resolves.toBe(1);
      expect(etagSent(3)).toBe('"a"');
    },
  );

  it('réseau coupé ou JSON invalide après un 200 : erreur levée, jamais la copie', async () => {
    const { http } = scripted([
      ok(1, '"a"'),
      () => new Response('{pas du json', { headers: { etag: '"b"' } }),
    ]);
    await http.get('/x');
    await expect(http.get('/x')).rejects.toEqual(new GitHubError('invalid-response'));
    await expect(http.get('/x')).rejects.toEqual(new GitHubError('network'));
  });

  it('304 sans copie : GitHubError(304)', async () => {
    const { http } = scripted([notModified()]);
    await expect(http.get('/x')).rejects.toEqual(new GitHubError('304'));
  });

  it('requête conditionnelle : le jeton n’est que dans Authorization, et pas dans le cache', async () => {
    const { http, calls } = scripted([ok(1, '"a"'), notModified()]);
    await http.get('/x');
    await http.get('/x');
    const { Authorization, ...others } = calls[1]?.headers ?? {};
    expect(Authorization).toBe(`Bearer ${TOKEN}`);
    expect(others['If-None-Match']).toBe('"a"');
    expect(JSON.stringify(others)).not.toContain(TOKEN);
    expect(calls[1]?.url).not.toContain(TOKEN);
    const { cache } = http as unknown as { cache: Map<string, { headers: Headers }> };
    const kept = [...cache].map(([key, entry]) => [key, entry, [...entry.headers]]);
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain(TOKEN);
  });
});
