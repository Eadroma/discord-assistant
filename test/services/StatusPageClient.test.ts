import { describe, expect, it } from 'vitest';
import {
  HttpStatusPageClient,
  StatusPageError,
  type StatusService,
} from '../../src/services/StatusPageClient.js';
import {
  fakeStatusFetch,
  incident,
  summary,
  SUMMARY_URLS,
} from '../fixtures/statuspage/summary.js';

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(StatusPageError);
    return (error as StatusPageError).code;
  }
  return undefined;
}

describe('HttpStatusPageClient', () => {
  it.each<StatusService>(['github', 'discord', 'vercel'])(
    'lit le summary.json public de %s, sans authentification, avec un délai',
    async (service) => {
      const { fetch, calls } = fakeStatusFetch({});
      await new HttpStatusPageClient({ fetch }).listUnresolved(service);
      expect(calls.map((c) => c.url)).toEqual([SUMMARY_URLS[service]]);
      const init = calls[0]?.init;
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    },
  );

  it('rend les incidents non résolus avec les ids de leurs composants', async () => {
    const { fetch } = fakeStatusFetch({
      vercel: summary('vercel', [
        incident('aaaa1111', [{ id: 'b6cvk63t98ky', group_id: 'j7g76bfzc8hw' }]),
        incident('bbbb2222', [{ id: 'br0l2tvcx85d' }], { status: 'resolved' }),
        incident('cccc3333', [], { status: 'postmortem' }),
      ]),
    });
    const incidents = await new HttpStatusPageClient({ fetch }).listUnresolved('vercel');
    expect(incidents).toEqual([
      {
        id: 'aaaa1111',
        name: 'Incident aaaa1111',
        status: 'investigating',
        shortlink: 'https://stspg.io/aaaa1111',
        components: ['b6cvk63t98ky'],
      },
    ]);
  });

  it('ignore un incident mal formé et remplace un lien étranger par la page de l’incident', async () => {
    const { fetch } = fakeStatusFetch({
      github: summary('github', [
        'pas un objet',
        incident('../evil', [{ id: 'br0l2tvcx85d' }]),
        incident('dddd4444', [{ id: 'br0l2tvcx85d' }], { name: 42 }),
        incident('eeee5555', [{ id: 'br0l2tvcx85d' }], { shortlink: 'https://evil.example/x' }),
        incident('ffff6666', [{ id: 'br0l2tvcx85d' }], { shortlink: 'http://stspg.io/x' }),
        incident('gggg7777', [{ id: 'Bad Id' }, { id: 'br0l2tvcx85d' }], { components: 'x' }),
      ]),
    });
    const incidents = await new HttpStatusPageClient({ fetch }).listUnresolved('github');
    expect(incidents.map((i) => [i.id, i.shortlink, i.components])).toEqual([
      ['eeee5555', 'https://www.githubstatus.com/incidents/eeee5555', ['br0l2tvcx85d']],
      ['ffff6666', 'https://www.githubstatus.com/incidents/ffff6666', ['br0l2tvcx85d']],
      ['gggg7777', 'https://stspg.io/gggg7777', []],
    ]);
  });

  it('statut resolved ou postmortem reconnu sans tenir compte de la casse', async () => {
    const { fetch } = fakeStatusFetch({
      github: summary('github', [
        incident('aaaa1111', [{ id: 'br0l2tvcx85d' }], { status: 'Resolved' }),
        incident('bbbb2222', [{ id: 'br0l2tvcx85d' }], { status: 'RESOLVED' }),
        incident('cccc3333', [{ id: 'br0l2tvcx85d' }], { status: 'PostMortem' }),
        incident('dddd4444', [{ id: 'br0l2tvcx85d' }], { status: 'Monitoring' }),
      ]),
    });
    const incidents = await new HttpStatusPageClient({ fetch }).listUnresolved('github');
    expect(incidents.map((i) => i.id)).toEqual(['dddd4444']);
  });

  it.each([
    ['http', 'http://stspg.io/abcd'],
    ['sous-domaine piégé', 'https://stspg.io.evil.com/abcd'],
    ['sous-domaine de la page', 'https://evil.www.githubstatus.com/abcd'],
    ['port', 'https://stspg.io:8443/abcd'],
    ['port sur la page', 'https://www.githubstatus.com:444/incidents/abcd'],
    ['javascript:', 'javascript:alert(1)'],
    ['identifiants', 'https://user:pass@stspg.io/abcd'],
    ['pas une URL', 'stspg.io/abcd'],
  ])('lien refusé (%s) : remplacé par la page de l’incident', async (_cas, shortlink) => {
    const { fetch } = fakeStatusFetch({
      github: summary('github', [incident('abcd1234', [{ id: 'br0l2tvcx85d' }], { shortlink })]),
    });
    const [found] = await new HttpStatusPageClient({ fetch }).listUnresolved('github');
    expect(found?.shortlink).toBe('https://www.githubstatus.com/incidents/abcd1234');
  });

  it('« > » et « < » dans un lien accepté : encodés, le lien ne sort pas de <…> dans Discord', async () => {
    const { fetch } = fakeStatusFetch({
      github: summary('github', [
        incident('abcd1234', [{ id: 'br0l2tvcx85d' }], {
          shortlink: 'https://stspg.io/a>b<c?x=>#<y>',
        }),
      ]),
    });
    const [found] = await new HttpStatusPageClient({ fetch }).listUnresolved('github');
    expect(found?.shortlink).toMatch(/^https:\/\/stspg\.io\//);
    expect(found?.shortlink).not.toMatch(/[<>\s]/);
  });

  it('lien sur la page du service elle-même : gardé', async () => {
    const shortlink = 'https://www.githubstatus.com/incidents/abcd1234';
    const { fetch } = fakeStatusFetch({
      github: summary('github', [incident('abcd1234', [{ id: 'br0l2tvcx85d' }], { shortlink })]),
    });
    const [found] = await new HttpStatusPageClient({ fetch }).listUnresolved('github');
    expect(found?.shortlink).toBe(shortlink);
  });

  it('erreur HTTP : StatusPageError avec le code', async () => {
    const { fetch } = fakeStatusFetch({ discord: new Response('oups', { status: 500 }) });
    expect(await codeOf(new HttpStatusPageClient({ fetch }).listUnresolved('discord'))).toBe('500');
  });

  it('JSON invalide ou sans liste d’incidents : invalid-response', async () => {
    const bad = fakeStatusFetch({ github: new Response('<html>', { status: 200 }) });
    expect(await codeOf(new HttpStatusPageClient(bad).listUnresolved('github'))).toBe(
      'invalid-response',
    );
    const empty = fakeStatusFetch({ github: { page: {} } });
    expect(await codeOf(new HttpStatusPageClient(empty).listUnresolved('github'))).toBe(
      'invalid-response',
    );
  });

  it('délai dépassé : timeout ; réseau : network, sans le message d’origine', async () => {
    const timeout = new DOMException('délai', 'TimeoutError');
    const slow = fakeStatusFetch({ github: timeout });
    expect(await codeOf(new HttpStatusPageClient(slow).listUnresolved('github'))).toBe('timeout');

    const down = fakeStatusFetch({ github: new TypeError('fetch failed https://secret') });
    const promise = new HttpStatusPageClient(down).listUnresolved('github');
    await expect(promise).rejects.not.toHaveProperty('cause');
    expect(await codeOf(new HttpStatusPageClient(down).listUnresolved('github'))).toBe('network');
  });

  it('page qui ne répond pas : abandon au délai, code timeout', async () => {
    const client = new HttpStatusPageClient({
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    });
    expect(await codeOf(client.listUnresolved('github'))).toBe('timeout');
  });
});
