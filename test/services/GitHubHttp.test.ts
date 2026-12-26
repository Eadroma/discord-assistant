import { describe, expect, it } from 'vitest';
import { GitHubError, GitHubHttp, type FetchLike } from '../../src/services/GitHubHttp.js';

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
