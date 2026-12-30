import { describe, expect, it } from 'vitest';
import {
  isSafeUpstashUrl,
  MAX_OUTAGE_ENTRY,
  outageEntry,
  UPTIME_TTL_SECONDS,
  uptimeCommands,
  uptimeKey,
  UpstashUptimeStore,
  UptimeStoreError,
} from '../../src/services/UptimeStore.js';
import { FakeUpstash } from '../doubles/FakeUpstash.js';

// Valeurs factices : aucune vraie base ni aucun vrai jeton.
const URL_OK = 'https://base-factice.upstash.invalid';
const TOKEN = 'jeton-upstash-factice-0123456789';
const AT = new Date('2026-12-26T10:00:00Z');

function store(upstash = new FakeUpstash(), url = URL_OK) {
  return new UpstashUptimeStore({ url, token: TOKEN, fetch: upstash.fetch });
}

describe('contrat des clés (lu par eadroma-dev)', () => {
  it('uptime:<site>:<jour UTC>, autour de minuit à Paris', () => {
    // 23:30 UTC le 26 = 00:30 le 27 à Paris : le jour écrit reste le 26 (UTC).
    expect(uptimeKey('portfolio', new Date('2026-12-26T23:30:00Z'))).toBe(
      'uptime:portfolio:2026-12-26',
    );
    // 00:30 UTC le 27 = 01:30 à Paris : le 27.
    expect(uptimeKey('portfolio', new Date('2026-12-27T00:30:00Z'))).toBe(
      'uptime:portfolio:2026-12-27',
    );
    // Heure d'été : 22:30 UTC le 30 juin = 00:30 le 1er juillet à Paris, mais le 30 en UTC.
    expect(uptimeKey('pokemmo', new Date('2026-06-30T22:30:00Z'))).toBe(
      'uptime:pokemmo:2026-06-30',
    );
  });

  it('commandes : HINCRBY checks (et ok si succès), EXPIRE 35 jours, puis LPUSH et LTRIM 0 99', () => {
    expect(UPTIME_TTL_SECONDS).toBe(3_024_000);
    const start = new Date('2026-12-26T09:00:00Z');
    expect(
      uptimeCommands(
        AT,
        [
          { siteId: 'portfolio', ok: true },
          { siteId: 'pokemmo', ok: false },
        ],
        [{ siteId: 'pokemmo', start, end: AT }],
      ),
    ).toEqual([
      ['HINCRBY', 'uptime:portfolio:2026-12-26', 'checks', '1'],
      ['HINCRBY', 'uptime:portfolio:2026-12-26', 'ok', '1'],
      ['EXPIRE', 'uptime:portfolio:2026-12-26', '3024000'],
      ['HINCRBY', 'uptime:pokemmo:2026-12-26', 'checks', '1'],
      ['EXPIRE', 'uptime:pokemmo:2026-12-26', '3024000'],
      [
        'LPUSH',
        'outages:pokemmo',
        '{"start":"2026-12-26T09:00:00.000Z","end":"2026-12-26T10:00:00.000Z"}',
      ],
      ['LTRIM', 'outages:pokemmo', '0', '99'],
    ]);
  });

  it('entrée de panne : JSON { start, end } en toISOString, 200 caractères au plus, fin ≥ début', () => {
    const entry = outageEntry({
      siteId: 'portfolio',
      start: new Date('2026-12-26T09:00:00+01:00'),
      end: AT,
    });
    expect(JSON.parse(entry ?? '')).toEqual({
      start: '2026-12-26T08:00:00.000Z',
      end: '2026-12-26T10:00:00.000Z',
    });
    expect(entry?.length).toBeLessThanOrEqual(MAX_OUTAGE_ENTRY);
    expect(outageEntry({ siteId: 'a', start: AT, end: new Date(AT.getTime() - 1) })).toBe(
      undefined,
    );
    expect(outageEntry({ siteId: 'a', start: new Date('x'), end: AT })).toBeUndefined();
  });
});

describe('UpstashUptimeStore', () => {
  it('passage OK : checks et ok incrémentés, EXPIRE posé, une seule requête POST /pipeline', async () => {
    const upstash = new FakeUpstash();
    await store(upstash).record(AT, [{ siteId: 'portfolio', ok: true }], []);
    await store(upstash).record(AT, [{ siteId: 'portfolio', ok: true }], []);
    expect(upstash.hash('uptime:portfolio:2026-12-26')).toEqual({ checks: 2, ok: 2 });
    expect(upstash.ttls.get('uptime:portfolio:2026-12-26')).toBe(UPTIME_TTL_SECONDS);
    expect(upstash.requests.map((r) => [r.url, r.init.method, r.init.redirect])).toEqual([
      [`${URL_OK}/pipeline`, 'POST', 'error'],
      [`${URL_OK}/pipeline`, 'POST', 'error'],
    ]);
  });

  it('échec : seul checks est incrémenté', async () => {
    const upstash = new FakeUpstash();
    await store(upstash).record(AT, [{ siteId: 'portfolio', ok: false }], []);
    expect(upstash.hash('uptime:portfolio:2026-12-26')).toEqual({ checks: 1 });
  });

  it('fin de panne : LPUSH en tête puis LTRIM à 100 entrées', async () => {
    const upstash = new FakeUpstash();
    const s = store(upstash);
    for (let i = 0; i < 105; i++) {
      const end = new Date(AT.getTime() + i * 60_000);
      await s.record(end, [], [{ siteId: 'portfolio', start: AT, end }]);
    }
    const list = upstash.lists.get('outages:portfolio') ?? [];
    expect(list).toHaveLength(100);
    // La plus récente en tête.
    expect(JSON.parse(list[0] ?? '')).toEqual({
      start: AT.toISOString(),
      end: new Date(AT.getTime() + 104 * 60_000).toISOString(),
    });
  });

  it('rien à écrire : aucune requête', async () => {
    const upstash = new FakeUpstash();
    await store(upstash).record(AT, [], []);
    expect(upstash.requests).toEqual([]);
  });

  it('le jeton ne passe que dans l’en-tête Authorization', async () => {
    const upstash = new FakeUpstash();
    await store(upstash).record(AT, [{ siteId: 'portfolio', ok: true }], []);
    const request = upstash.requests[0];
    expect(new Headers(request?.init.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(request?.url).not.toContain(TOKEN);
    expect(request?.body).not.toContain(TOKEN);
  });

  it.each<[string, (u: FakeUpstash) => void, string]>([
    ['Upstash en 500', (u) => (u.status = 500), '500'],
    ['Upstash en 401', (u) => (u.status = 401), '401'],
    ['délai dépassé', (u) => (u.failing = 'timeout'), 'timeout'],
    ['réseau', (u) => (u.failing = 'network'), 'network'],
    ['commande refusée', (u) => (u.commandError = 'EXPIRE'), 'command-failed'],
  ])('%s : UptimeStoreError avec un code seul, sans jeton ni URL', async (_label, set, code) => {
    const upstash = new FakeUpstash();
    set(upstash);
    let thrown: unknown;
    try {
      await store(upstash).record(AT, [{ siteId: 'portfolio', ok: true }], []);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UptimeStoreError);
    expect((thrown as UptimeStoreError).code).toBe(code);
    const text = `${(thrown as Error).message} ${JSON.stringify(thrown)}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('upstash.invalid');
    expect(text).not.toContain('détail interne');
    expect((thrown as Error).cause).toBeUndefined();
  });

  it('réponse illisible ou de mauvaise longueur : invalid-response', async () => {
    const wrong = new UpstashUptimeStore({
      url: URL_OK,
      token: TOKEN,
      fetch: () => Promise.resolve(new Response('[]', { status: 200 })),
    });
    await expect(wrong.record(AT, [{ siteId: 'a', ok: true }], [])).rejects.toMatchObject({
      code: 'invalid-response',
    });
    const garbage = new UpstashUptimeStore({
      url: URL_OK,
      token: TOKEN,
      fetch: () => Promise.resolve(new Response('pas du json', { status: 200 })),
    });
    await expect(garbage.record(AT, [{ siteId: 'a', ok: true }], [])).rejects.toMatchObject({
      code: 'invalid-response',
    });
  });

  it('URL avec un chemin et une barre finale : le point d’appel est <chemin>/pipeline', async () => {
    const upstash = new FakeUpstash();
    await store(upstash, `${URL_OK}/rest/v1/`).record(AT, [{ siteId: 'a', ok: true }], []);
    expect(upstash.requests[0]?.url).toBe(`${URL_OK}/rest/v1/pipeline`);
  });

  it('une barre finale de l’URL est retirée', async () => {
    const upstash = new FakeUpstash();
    await store(upstash, `${URL_OK}/`).record(AT, [{ siteId: 'a', ok: true }], []);
    expect(upstash.requests[0]?.url).toBe(`${URL_OK}/pipeline`);
  });

  it.each([
    'http://base-factice.upstash.invalid',
    'https://utilisateur:secret@base-factice.upstash.invalid',
    // Nom d'utilisateur seul, sans mot de passe.
    'https://tok@x.upstash.io',
    'https://base-factice.upstash.invalid:8443',
    'https://base-factice.upstash.invalid/?token=secret',
    'https://base-factice.upstash.invalid/#x',
    'pas une url',
    '',
  ])('URL invalide (%j) refusée, sans la citer', (url) => {
    expect(isSafeUpstashUrl(url)).toBe(false);
    let thrown: unknown;
    try {
      store(new FakeUpstash(), url);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as UptimeStoreError).code).toBe('invalid-url');
    if (url !== '') expect((thrown as Error).message).not.toContain(url);
  });

  it('URL valide : https, sans port (443 explicite accepté, il est implicite)', () => {
    expect(isSafeUpstashUrl(URL_OK)).toBe(true);
    expect(isSafeUpstashUrl(`${URL_OK}:443`)).toBe(true);
  });
});
