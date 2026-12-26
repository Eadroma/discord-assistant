import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  hostProblem,
  HttpSiteProber,
  HttpStatusClient,
  isSafeStatusUrl,
  parseStatus,
  MAX_BODY_BYTES,
  MAX_SITES,
  StatusError,
} from '../../src/services/StatusClient.js';
import { fakeFetch } from '../doubles/fakeFetch.js';

const STATUS_URL = 'https://status.example.test/api/status';
const fixture = readFileSync(new URL('../fixtures/status.json', import.meta.url), 'utf8');

function jsonFetch(status: number, body: string) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(body, { status }));
    },
  };
}

describe('HttpStatusClient', () => {
  it('contrat : lit la forme de /api/status (id, name, host, state) et écarte les sites soon', async () => {
    const { fetch, calls } = jsonFetch(200, fixture);
    const client = new HttpStatusClient({ url: STATUS_URL, fetch });

    expect(await client.listSites()).toEqual({
      sites: [
        { id: 'demo-a', name: 'Démo A', host: 'demo-a.eadroma.dev' },
        { id: 'demo-c', name: 'Démo C', host: 'pokemmo-box.pages.dev' },
        { id: 'demo-d', name: 'Démo D', host: 'demo-d.eadroma.dev' },
      ],
      truncated: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(STATUS_URL);
    expect(calls[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['500', () => Promise.resolve(new Response('', { status: 500 }))],
    ['302', () => Promise.resolve(new Response(null, { status: 302 }))],
    ['invalid-response', () => Promise.resolve(new Response('pas du json', { status: 200 }))],
    ['invalid-response', () => Promise.resolve(new Response('{"sites":3}', { status: 200 }))],
    ['timeout', () => Promise.reject(new DOMException('x', 'TimeoutError'))],
    ['network', () => Promise.reject(new TypeError(`fetch failed ${STATUS_URL}`))],
  ])('lève StatusError(%s) sans citer la requête', async (code, answer) => {
    const client = new HttpStatusClient({ url: STATUS_URL, fetch: answer });
    const error = await client.listSites().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StatusError);
    expect((error as StatusError).code).toBe(code);
    expect((error as StatusError).message).not.toContain(STATUS_URL);
  });

  it("refuse une URL de statut qui n'est pas https, ou avec identifiants ou port", async () => {
    for (const url of [
      'http://status.example.test/api/status',
      'https://user:motdepasse-factice@status.example.test/api/status',
      'https://status.example.test:8443/api/status',
      'pas une url',
    ]) {
      expect(isSafeStatusUrl(url)).toBe(false);
      const { fetch, calls } = jsonFetch(200, fixture);
      const error = await new HttpStatusClient({ url, fetch }).listSites().catch((e: unknown) => e);
      expect((error as StatusError).code).toBe('status-url-invalid');
      expect(calls).toHaveLength(0);
    }
    expect(isSafeStatusUrl(STATUS_URL)).toBe(true);
  });
});

describe('HttpStatusClient (taille du corps)', () => {
  const read = (response: Response) =>
    new HttpStatusClient({ url: STATUS_URL, fetch: () => Promise.resolve(response) })
      .listSites()
      .catch((e: unknown) => e);

  it('refuse un Content-Length au-delà de 256 Ko, sans lire le corps', async () => {
    let pulled = false;
    let cancelled = false;
    const body = new ReadableStream(
      {
        pull: () => {
          pulled = true;
        },
        cancel: () => {
          cancelled = true;
        },
      },
      // Aucune lecture d'avance : `pull` n'est appelé que si quelqu'un lit.
      { highWaterMark: 0 },
    );
    const response = new Response(body, {
      status: 200,
      headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) },
    });
    expect(await read(response)).toMatchObject({ code: 'too-large' });
    expect(cancelled).toBe(true);
    expect(pulled).toBe(false);
  });

  it('coupe la lecture dès que le corps dépasse 256 Ko, sans Content-Length', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent++;
        controller.enqueue(chunk);
      },
      cancel: () => {
        cancelled = true;
      },
    });
    expect(await read(new Response(body, { status: 200 }))).toMatchObject({ code: 'too-large' });
    expect(cancelled).toBe(true);
    // 5 morceaux de 64 Ko suffisent à dépasser 256 Ko : la lecture s'arrête là.
    expect(sent).toBeLessThanOrEqual(6);
  });

  it('accepte un corps de 256 Ko tout juste', async () => {
    const json = JSON.stringify({ sites: [] });
    const text = json + ' '.repeat(MAX_BODY_BYTES - json.length);
    expect(await read(new Response(text, { status: 200 }))).toEqual({
      sites: [],
      truncated: false,
    });
  });
});

describe('parseStatus', () => {
  it('écarte les entrées mal formées, les ids non sûrs et les doublons', () => {
    const sites = parseStatus({
      sites: [
        { id: 'ok', name: 'Ok', host: 'ok.eadroma.dev', state: 'up' },
        { id: 'ok', name: 'Doublon', host: 'autre.eadroma.dev', state: 'up' },
        { id: 'Majuscule', name: 'x', host: 'x.eadroma.dev', state: 'up' },
        { id: `sk-${'x'.repeat(20)}`, name: 'x', host: 'x.eadroma.dev', state: 'up' },
        { id: 'sans-hote', name: 'x', state: 'up' },
        { id: 'nom', name: 12, host: 'x.eadroma.dev', state: 'up' },
        null,
        'texte',
      ],
    });
    expect(sites).toEqual({
      sites: [{ id: 'ok', name: 'Ok', host: 'ok.eadroma.dev' }],
      truncated: false,
    });
  });

  it('nettoie les caractères de contrôle du nom et le limite à 80 caractères', () => {
    const sites = parseStatus({
      sites: [{ id: 'a', name: `A\nB${'x'.repeat(200)}`, host: 'a.eadroma.dev', state: 'up' }],
    });
    expect(sites?.sites[0]?.name).toMatch(/^A Bx+$/);
    expect(sites?.sites[0]?.name).toHaveLength(80);
  });

  it(`garde au plus ${String(MAX_SITES)} sites et signale la coupe`, () => {
    const entry = (i: number) => ({
      id: `s${String(i)}`,
      name: 'x',
      host: `s${String(i)}.eadroma.dev`,
      state: 'up',
    });
    const exact = parseStatus({ sites: Array.from({ length: MAX_SITES }, (_, i) => entry(i)) });
    expect(exact?.sites).toHaveLength(MAX_SITES);
    expect(exact?.truncated).toBe(false);
    const over = parseStatus({ sites: Array.from({ length: MAX_SITES + 1 }, (_, i) => entry(i)) });
    expect(over?.sites).toHaveLength(MAX_SITES);
    expect(over?.sites.at(-1)?.id).toBe(`s${String(MAX_SITES - 1)}`);
    expect(over?.truncated).toBe(true);
    // Les entrées écartées (soon, mal formées) ne comptent pas.
    const withSoon = parseStatus({
      sites: [
        { ...entry(999), state: 'soon' },
        ...Array.from({ length: MAX_SITES }, (_, i) => entry(i)),
      ],
    });
    expect(withSoon?.truncated).toBe(false);
  });

  it('renvoie undefined pour une forme invalide', () => {
    expect(parseStatus(null)).toBeUndefined();
    expect(parseStatus({})).toBeUndefined();
    expect(parseStatus({ sites: {} })).toBeUndefined();
  });
});

describe('hostProblem', () => {
  it.each(['portail.eadroma.dev', 'a.b.eadroma.dev', 'pokemmo-box.pages.dev'])(
    'accepte %s',
    (host) => {
      expect(hostProblem(host)).toBeUndefined();
    },
  );

  it.each([
    ['127.0.0.1', 'host-ip'],
    ['10.0.0.1', 'host-ip'],
    ['[::1]', 'host-ip'],
    ['localhost', 'host-ip'],
    ['a.dev:8080', 'host-invalid'],
    ['a.dev/x', 'host-invalid'],
    ['a.eadroma.dev:8443', 'host-invalid'],
    ['a.eadroma.dev/x', 'host-invalid'],
    ['user@a.eadroma.dev', 'host-invalid'],
    ['a.eadroma.dev?x=1', 'host-invalid'],
    ['a.eadroma.dev#x', 'host-invalid'],
    ['A.eadroma.dev', 'host-invalid'],
    ['PORTAIL.EADROMA.DEV', 'host-invalid'],
    ['a.eadroma.dev.', 'host-invalid'],
    ['a..eadroma.dev', 'host-invalid'],
    ['.a.eadroma.dev', 'host-invalid'],
    ['0x7f.0.0.1', 'host-invalid'],
    ['0x7f000001', 'host-invalid'],
    ['2130706433', 'host-invalid'],
    ['017700000001', 'host-invalid'],
    ['', 'host-invalid'],
    ['eadroma.dev', 'host-not-allowed'],
    ['evil-eadroma.dev', 'host-not-allowed'],
    ['eadroma.dev.evil.test', 'host-not-allowed'],
    ['a.dev', 'host-not-allowed'],
    ['autre.pages.dev', 'host-not-allowed'],
  ])('refuse %s (%s)', (host, code) => {
    expect(hostProblem(host)).toBe(code);
  });
});

describe('HttpSiteProber', () => {
  const HOST = 'demo-a.eadroma.dev';
  const probe = (answer: Parameters<typeof fakeFetch>[0]) => {
    const fake = fakeFetch(answer);
    return { fake, result: new HttpSiteProber({ fetch: fake.fetch }).probe(HOST) };
  };

  it('fait un HEAD sur https://<host>/ sans suivre de redirection, avec un délai', async () => {
    const { fake, result } = probe(() => 200);
    expect(await result).toEqual({ ok: true });
    expect(fake.calls).toEqual([
      { url: `https://${HOST}/`, method: 'HEAD', redirect: 'manual', hasSignal: true },
    ]);
  });

  it('compte un 301 comme un succès, sans le suivre', async () => {
    const { fake, result } = probe(() => 301);
    expect(await result).toEqual({ ok: true });
    expect(fake.calls).toHaveLength(1);
  });

  it('refait un GET après un 405, et annule son corps sans le lire', async () => {
    const { fake, result } = probe((_url, method) => (method === 'HEAD' ? 405 : 200));
    expect(await result).toEqual({ ok: true });
    expect(fake.calls.map((c) => c.method)).toEqual(['HEAD', 'GET']);
    expect(fake.calls[1]?.redirect).toBe('manual');
    expect(fake.cancelled).toEqual([`GET https://${HOST}/`]);
  });

  it.each([
    [404, '404'],
    [500, '500'],
    ['timeout', 'timeout'],
    ['network', 'network'],
  ] as const)('compte %s comme un échec', async (answer, code) => {
    const { result } = probe(() => answer);
    expect(await result).toEqual({ ok: false, code });
  });

  it('compte un 405 suivi d’un GET 500 comme un échec', async () => {
    const { result } = probe((_url, method) => (method === 'HEAD' ? 405 : 500));
    expect(await result).toEqual({ ok: false, code: '500' });
  });

  it("n'appelle jamais un hôte refusé", async () => {
    const fake = fakeFetch(() => 200);
    const prober = new HttpSiteProber({ fetch: fake.fetch });
    expect(await prober.probe('127.0.0.1')).toEqual({ ok: false, code: 'host-refused' });
    expect(fake.calls).toHaveLength(0);
  });
});
