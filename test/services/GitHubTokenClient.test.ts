import { describe, expect, it } from 'vitest';
import { GitHubError, GitHubHttp, type FetchLike } from '../../src/services/GitHubHttp.js';
import { GitHubTokenClient, parseTokenExpiration } from '../../src/services/GitHubTokenClient.js';

const TOKEN = 'github_pat_FAUXFAUXFAUXFAUXFAUX_0000000000';

function client(headers: Record<string, string>) {
  const urls: string[] = [];
  const fetch: FetchLike = (url) => {
    urls.push(url);
    return Promise.resolve(Response.json({ resources: {} }, { headers }));
  };
  return { tokens: new GitHubTokenClient(new GitHubHttp({ token: TOKEN, fetch })), urls };
}

describe('parseTokenExpiration', () => {
  it.each([
    ['2027-03-01 12:00:00 UTC', '2027-03-01T12:00:00.000Z'],
    ['2027-03-01 12:00:00 +0100', '2027-03-01T11:00:00.000Z'],
    ['2027-03-01 12:00:00 -08:00', '2027-03-01T20:00:00.000Z'],
    ['  2027-03-01 12:00:00 UTC  ', '2027-03-01T12:00:00.000Z'],
  ])('%s', (value, iso) => {
    expect(parseTokenExpiration(value)?.toISOString()).toBe(iso);
  });

  it('en-tête absent : null (jeton sans expiration)', () => {
    expect(parseTokenExpiration(null)).toBeNull();
  });

  it.each(['', 'demain', '2027-03-01', '2027-13-45 99:00:00 UTC', `2027-03-01 12:00:00 ${TOKEN}`])(
    'illisible : %s',
    (value) => {
      expect(parseTokenExpiration(value)).toBeUndefined();
    },
  );
});

describe('GitHubTokenClient', () => {
  it('lit l’en-tête de GET /rate_limit', async () => {
    const { tokens, urls } = client({
      'github-authentication-token-expiration': '2027-03-01 12:00:00 UTC',
    });
    await expect(tokens.tokenExpiration()).resolves.toEqual(new Date('2027-03-01T12:00:00Z'));
    expect(urls).toEqual(['https://api.github.com/rate_limit']);
  });

  it('304 : l’expiration portée par le 304 remplace celle du 200 gardé', async () => {
    const reply = (status: number, expiration: string) =>
      new Response(status === 304 ? null : '{}', {
        status,
        headers: { etag: '"a"', 'github-authentication-token-expiration': expiration },
      });
    const replies = [reply(200, '2027-03-01 12:00:00 UTC'), reply(304, '2027-06-01 12:00:00 UTC')];
    const conditional: (string | undefined)[] = [];
    const fetch: FetchLike = (_url, init) => {
      conditional.push((init.headers as Record<string, string>)['If-None-Match']);
      const next = replies.shift();
      return next ? Promise.resolve(next) : Promise.reject(new Error('requête en trop'));
    };
    const tokens = new GitHubTokenClient(new GitHubHttp({ token: TOKEN, fetch }));
    await expect(tokens.tokenExpiration()).resolves.toEqual(new Date('2027-03-01T12:00:00Z'));
    await expect(tokens.tokenExpiration()).resolves.toEqual(new Date('2027-06-01T12:00:00Z'));
    expect(conditional).toEqual([undefined, '"a"']);
  });

  it('sans en-tête : null', async () => {
    await expect(client({}).tokens.tokenExpiration()).resolves.toBeNull();
  });

  it('en-tête illisible : GitHubError(invalid-expiration), sans la valeur', async () => {
    const { tokens } = client({ 'github-authentication-token-expiration': 'bientôt' });
    const error = await tokens.tokenExpiration().catch((e: unknown) => e);
    expect(error).toEqual(new GitHubError('invalid-expiration'));
    expect((error as Error).message).not.toContain('bientôt');
  });
});
