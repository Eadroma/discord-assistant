import { describe, expect, it } from 'vitest';
import { LIST_KEY, SiteMonitor, STATE_KEY } from '../../src/modules/SiteMonitor.js';
import {
  HttpSiteProber,
  StatusError,
  type ProbeResult,
  type Site,
  type SiteProber,
} from '../../src/services/StatusClient.js';
import { fakeFetch, type FakeAnswer } from '../doubles/fakeFetch.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { FakeStatusClient } from '../doubles/FakeStatusClient.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

const SITE_A: Site = { id: 'demo-a', name: 'Démo A', host: 'demo-a.eadroma.dev' };
const SITE_B: Site = { id: 'demo-b', name: 'Démo B', host: 'demo-b.eadroma.dev' };
const START = new Date('2026-01-01T08:00:00Z');
const FIVE_MIN = 5 * 60_000;

/** Monte un SiteMonitor avec un `fetch` simulé (réponse par hôte) et une horloge réglable. */
function setup(options: { state?: InMemoryStateStore; sites?: Site[] } = {}) {
  const answers = new Map<string, FakeAnswer>();
  const fake = fakeFetch((url) => answers.get(new URL(url).hostname) ?? 200);
  const status = new FakeStatusClient();
  status.sites = options.sites ?? [SITE_A];
  const messenger = new FakeMessenger();
  const state = options.state ?? new InMemoryStateStore();
  const logger = new FakeLogger();
  let now = START;
  const monitor = new SiteMonitor({
    status,
    prober: new HttpSiteProber({ fetch: fake.fetch }),
    messenger,
    state,
    config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
    logger,
    now: () => now,
  });
  /** Un passage `minutes` après le précédent, avec `answer` pour SITE_A. */
  const pass = async (answer: FakeAnswer, host = SITE_A.host) => {
    answers.set(host, answer);
    await monitor.tick();
    now = new Date(now.getTime() + FIVE_MIN);
  };
  return { monitor, status, messenger, state, logger, fake, answers, pass, at: () => now };
}

describe('SiteMonitor', () => {
  it('expose une tâche planifiée avec le cron reçu', () => {
    const { monitor } = setup();
    expect(monitor.name).toBe('sites');
    expect(monitor.tasks.map((t) => [t.name, t.cron])).toEqual([['check', '*/5 * * * *']]);
  });

  it('1 échec : aucun DM ; 2 échecs : 1 DM ; 3e échec : rien ; succès : 1 DM « rétabli » avec la durée', async () => {
    const { messenger, pass } = setup();

    await pass(500);
    expect(messenger.sent).toEqual([]);

    await pass(500);
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('**Site en panne** : Démo A');
    expect(messenger.sent[0]).toContain('Premier échec : 01/01/2026 09:00');

    await pass(500);
    expect(messenger.sent).toHaveLength(1);

    await pass(200);
    expect(messenger.sent).toHaveLength(2);
    // Premier échec à 08:00, succès à 08:15 : 15 min.
    expect(messenger.sent[1]).toBe(
      '**Site rétabli** : Démo A (`demo-a.eadroma.dev`)\nDurée de la panne : 15 min',
    );
  });

  it('un échec isolé ne produit aucun DM', async () => {
    const { messenger, pass } = setup();
    await pass(500);
    await pass(200);
    await pass(500);
    await pass(200);
    expect(messenger.sent).toEqual([]);
  });

  it.each([404, 500, 'timeout', 'network'] as const)('%s compte comme un échec', async (answer) => {
    const { messenger, pass } = setup();
    await pass(answer);
    await pass(answer);
    expect(messenger.sent).toHaveLength(1);
  });

  it('301, et 405 suivi d’un GET 200, comptent comme des succès', async () => {
    const { messenger, monitor, answers, fake } = setup();
    answers.set(SITE_A.host, 301);
    await monitor.tick();
    await monitor.tick();
    const fetch405 = fakeFetch((_url, method) => (method === 'HEAD' ? 405 : 200));
    const status = new FakeStatusClient();
    status.sites = [SITE_A];
    const other = new SiteMonitor({
      status,
      prober: new HttpSiteProber({ fetch: fetch405.fetch }),
      messenger,
      state: new InMemoryStateStore(),
      config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
      logger: new FakeLogger(),
    });
    await other.tick();
    await other.tick();
    expect(messenger.sent).toEqual([]);
    expect(fake.calls.every((c) => c.redirect === 'manual')).toBe(true);
    expect(fetch405.calls.map((c) => c.method)).toEqual(['HEAD', 'GET', 'HEAD', 'GET']);
  });

  it('route indisponible : dernière liste connue, journalisée, sans DM', async () => {
    const { status, messenger, logger, fake, pass } = setup();
    await pass(200);
    status.error = new StatusError('503');
    status.sites = [];

    await pass(500);
    await pass(500);

    expect(fake.calls.filter((c) => c.url === `https://${SITE_A.host}/`)).toHaveLength(3);
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('Site en panne');
    expect(logger.byLevel('warn').map((e) => [e.message, e.context])).toContainEqual([
      'liste des sites indisponible, dernière liste connue utilisée',
      { code: '503', sites: 1 },
    ]);
  });

  it('route indisponible au premier passage : aucune liste, aucun appel, aucun DM', async () => {
    const { status, messenger, fake, pass } = setup();
    status.error = new StatusError('timeout');
    await pass(500);
    expect(fake.calls).toEqual([]);
    expect(messenger.sent).toEqual([]);
  });

  it.each(['127.0.0.1', 'a.dev:8080', 'a.dev/x', 'evil.test', 'localhost'])(
    'refuse l’hôte %s : ni appel, ni valeur dans le journal',
    async (host) => {
      const { fake, logger, pass } = setup({ sites: [{ id: 'piege', name: 'Piège', host }] });
      await pass(200);
      expect(fake.calls).toEqual([]);
      const warning = logger.byLevel('warn')[0];
      expect(warning?.message).toBe('hôte refusé, site ignoré');
      expect(warning?.context).toMatchObject({ site: 'piege' });
      expect(JSON.stringify(logger.entries)).not.toContain(host);
    },
  );

  it('redémarrage pendant une panne : pas de second DM « en panne », puis « rétabli »', async () => {
    const state = new InMemoryStateStore();
    const first = setup({ state });
    await first.pass(500);
    await first.pass(500);
    expect(first.messenger.sent).toHaveLength(1);

    const second = setup({ state });
    await second.pass(500);
    await second.pass(500);
    expect(second.messenger.sent).toEqual([]);
    await second.pass(200);
    expect(second.messenger.sent).toEqual([
      expect.stringContaining('**Site rétabli** : Démo A') as string,
    ]);
  });

  it('un site qui disparaît de la liste perd son état, sans DM', async () => {
    const { status, messenger, state, pass } = setup({ sites: [SITE_A, SITE_B] });
    await pass(500);
    await pass(500);
    expect(messenger.sent).toHaveLength(1);

    status.sites = [SITE_B];
    await pass(200);
    expect(messenger.sent).toHaveLength(1);
    expect(Object.keys(JSON.parse(state.values.get(STATE_KEY) ?? '{}') as object)).toEqual([
      'demo-b',
    ]);
    expect(state.values.get(LIST_KEY)).toBe(JSON.stringify({ sites: [SITE_B] }));
  });

  it('sonde les sites en parallèle', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: (() => void)[] = [];
    const prober: SiteProber = {
      probe: () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<ProbeResult>((resolve) => {
          releases.push(() => {
            inFlight--;
            resolve({ ok: true });
          });
        });
      },
    };
    const status = new FakeStatusClient();
    status.sites = [SITE_A, SITE_B];
    const monitor = new SiteMonitor({
      status,
      prober,
      messenger: new FakeMessenger(),
      state: new InMemoryStateStore(),
      config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
      logger: new FakeLogger(),
    });
    const tick = monitor.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(maxInFlight).toBe(2);
    for (const release of releases) release();
    await tick;
  });

  it('ignore un passage tant que le précédent tourne', async () => {
    let release: () => void = () => undefined;
    let probes = 0;
    const prober: SiteProber = {
      probe: () => {
        probes++;
        if (probes > 1) return Promise.resolve({ ok: true });
        return new Promise<ProbeResult>((resolve) => {
          release = () => {
            resolve({ ok: true });
          };
        });
      },
    };
    const status = new FakeStatusClient();
    status.sites = [SITE_A];
    const logger = new FakeLogger();
    const monitor = new SiteMonitor({
      status,
      prober,
      messenger: new FakeMessenger(),
      state: new InMemoryStateStore(),
      config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
      logger,
    });
    const first = monitor.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await monitor.tick();
    expect(status.calls).toBe(1);
    expect(logger.byLevel('warn').map((e) => e.message)).toEqual([
      'passage précédent en cours, passage ignoré',
    ]);
    release();
    await first;
    expect(probes).toBe(1);
    await monitor.tick();
    expect(status.calls).toBe(2);
    expect(probes).toBe(2);
  });

  it('un DM « en panne » raté est retenté au passage suivant, avec un code filtré', async () => {
    const { messenger, logger, pass } = setup();
    const fakeToken = `ghp_${'x'.repeat(36)}`;
    let fail = true;
    messenger.send = (text: string) => {
      if (fail) return Promise.reject(Object.assign(new Error(fakeToken), { code: fakeToken }));
      messenger.sent.push(text);
      return Promise.resolve();
    };
    await pass(500);
    await pass(500);
    expect(messenger.sent).toEqual([]);
    expect(logger.byLevel('error')[0]?.context).toEqual({ site: 'demo-a', code: 'erreur' });
    expect(JSON.stringify(logger.entries)).not.toContain(fakeToken);
    fail = false;
    await pass(500);
    expect(messenger.sent).toHaveLength(1);
  });

  it('journalise les échecs avec le code, jamais l’URL ni le nom', async () => {
    const { logger, pass } = setup();
    await pass(503);
    expect(logger.byLevel('info')[0]?.context).toEqual({
      site: 'demo-a',
      code: '503',
      failures: 1,
    });
    expect(JSON.stringify(logger.entries)).not.toContain('https://');
  });

  it('repart de zéro si l’état stocké est illisible', async () => {
    const state = new InMemoryStateStore({ [STATE_KEY]: '{pas du json' });
    const { messenger, pass } = setup({ state });
    await pass(500);
    expect(messenger.sent).toEqual([]);
  });
});
