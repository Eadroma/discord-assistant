import { describe, expect, it } from 'vitest';
import { LIST_KEY, SiteMonitor, STATE_KEY } from '../../src/modules/SiteMonitor.js';
import { DailyCounters } from '../../src/services/DailyCounters.js';
import { UpstashUptimeStore } from '../../src/services/UptimeStore.js';
import { FakeUpstash } from '../doubles/FakeUpstash.js';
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

  it('un DM « rétabli » raté est renvoyé au passage réussi suivant', async () => {
    const { messenger, logger, pass } = setup();
    await pass(500);
    await pass(500);
    expect(messenger.sent).toHaveLength(1);

    const realSend = messenger.send.bind(messenger);
    let failures = 1;
    messenger.send = (text: string) => {
      if (failures > 0) {
        failures--;
        return Promise.reject(Object.assign(new Error('x'), { code: 50007 }));
      }
      return realSend(text);
    };
    await pass(200);
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('error').at(-1)?.context).toEqual({ site: 'demo-a', code: '50007' });

    await pass(200);
    expect(messenger.sent).toHaveLength(2);
    // Premier échec à 08:00, DM raté à 08:10, envoyé au passage de 08:15.
    expect(messenger.sent[1]).toBe(
      '**Site rétabli** : Démo A (`demo-a.eadroma.dev`)\nDurée de la panne : 15 min',
    );
    await pass(200);
    expect(messenger.sent).toHaveLength(2);
  });

  it('un DM « rétabli » raté deux fois de suite repart au succès suivant, une seule fois', async () => {
    const { messenger, state, logger, pass } = setup();
    await pass(500); // 08:00
    await pass(500); // 08:05, DM « en panne »
    const realSend = messenger.send.bind(messenger);
    messenger.send = () => Promise.reject(Object.assign(new Error('x'), { code: 50007 }));
    await pass(200); // 08:10, raté
    await pass(200); // 08:15, raté encore
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([
      { site: 'demo-a', code: '50007' },
      { site: 'demo-a', code: '50007' },
    ]);
    // Le début de la panne signalée survit au second échec.
    expect(JSON.parse(state.values.get(STATE_KEY) ?? '{}')).toEqual({
      'demo-a': { failures: 0, alerted: false, recoveryPending: START.toISOString() },
    });

    messenger.send = realSend;
    await pass(200); // 08:20, envoyé
    await pass(200);
    expect(messenger.sent.slice(1)).toEqual([
      '**Site rétabli** : Démo A (`demo-a.eadroma.dev`)\nDurée de la panne : 20 min',
    ]);
  });

  it.each(['pas une date', '', 42, null, {}])(
    'recoveryPending illisible (%j) : ignoré, le reste de l’état est gardé',
    async (recoveryPending) => {
      const stored = { failures: 1, downSince: '2026-01-01T07:55:00.000Z', alerted: false };
      const state = new InMemoryStateStore({
        [STATE_KEY]: JSON.stringify({ 'demo-a': { ...stored, recoveryPending } }),
      });
      const { messenger, pass } = setup({ state });
      // L'échec mémorisé compte, et aucune alerte n'est crue ouverte : le DM « en panne » part.
      await pass(500);
      expect(messenger.sent).toHaveLength(1);
      expect(messenger.sent[0]).toContain('**Site en panne**');
      expect(JSON.parse(state.values.get(STATE_KEY) ?? '{}')).toEqual({
        'demo-a': { ...stored, failures: 2, alerted: true },
      });
    },
  );

  it('sonde quand même une liste fraîche qui ne peut pas être mémorisée', async () => {
    const state = new InMemoryStateStore();
    const realSet = state.set.bind(state);
    state.set = (key, value) =>
      key === LIST_KEY
        ? Promise.reject(Object.assign(new Error('/chemin/factice'), { code: 'ENOSPC' }))
        : realSet(key, value);
    const { fake, logger, pass } = setup({ state });
    await pass(200);

    expect(fake.calls.map((c) => c.url)).toEqual([`https://${SITE_A.host}/`]);
    expect(logger.byLevel('error').map((e) => [e.message, e.context])).toEqual([
      ["échec de l'écriture de la liste des sites", { code: 'ENOSPC' }],
    ]);
    expect(logger.entries.map((e) => e.message)).not.toContain(
      'liste des sites indisponible, dernière liste connue utilisée',
    );
    expect(JSON.stringify(logger.entries)).not.toContain('/chemin/factice');
    // L'état des sites est écrit malgré tout.
    expect(state.values.has(STATE_KEY)).toBe(true);
  });

  it('journalise une liste tronquée avec le code sites-truncated', async () => {
    const { status, logger, pass } = setup();
    status.truncated = true;
    await pass(200);
    expect(logger.byLevel('warn').map((e) => [e.message, e.context])).toContainEqual([
      'liste des sites tronquée',
      { code: 'sites-truncated', max: 50 },
    ]);
  });

  it('site en alerte retiré puis remis : état oublié, pas de « rétabli », nouvelle alerte après 2 échecs', async () => {
    const { status, messenger, pass } = setup();
    await pass(500);
    await pass(500);
    expect(messenger.sent).toHaveLength(1);

    status.sites = [];
    await pass(500);
    status.sites = [SITE_A];

    // Remis en panne : compteur reparti de zéro, nouvelle alerte au 2e échec.
    await pass(500);
    expect(messenger.sent).toHaveLength(1);
    await pass(500);
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toContain('**Site en panne** : Démo A');

    // Remis en état : DM « rétabli » de la nouvelle panne seulement.
    status.sites = [];
    await pass(200);
    status.sites = [SITE_A];
    await pass(200);
    expect(messenger.sent).toHaveLength(2);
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

describe('SiteMonitor : compteurs du bilan de la semaine', () => {
  /** SiteMonitor avec compteurs ; `answers` par hôte (200 par défaut). */
  function counted(
    options: { sites?: Site[]; state?: InMemoryStateStore; prober?: SiteProber } = {},
  ) {
    const answers = new Map<string, FakeAnswer>();
    const fake = fakeFetch((url) => answers.get(new URL(url).hostname) ?? 200);
    const status = new FakeStatusClient();
    status.sites = options.sites ?? [SITE_A, SITE_B];
    const state = options.state ?? new InMemoryStateStore();
    const counters = new DailyCounters(state);
    const logger = new FakeLogger();
    const messenger = new FakeMessenger();
    let now = START;
    const monitor = new SiteMonitor({
      status,
      prober: options.prober ?? new HttpSiteProber({ fetch: fake.fetch }),
      messenger,
      state,
      config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
      logger,
      now: () => now,
      counters,
    });
    const pass = async (answerA: FakeAnswer, answerB: FakeAnswer = 200) => {
      answers.set(SITE_A.host, answerA);
      answers.set(SITE_B.host, answerB);
      await monitor.tick();
      now = new Date(now.getTime() + FIVE_MIN);
    };
    const at = (date: Date) => {
      now = date;
    };
    return { monitor, status, state, counters, logger, messenger, pass, at };
  }

  it('une vérification par site sondé, un succès par réponse correcte', async () => {
    const { counters, pass } = counted();
    await pass(200);
    await pass(500);
    await pass('timeout', 404);
    await pass(200);
    expect(await counters.sum(['2026-01-01'], 'site')).toEqual({
      'siteChecks:demo-a': 4,
      'siteUp:demo-a': 2,
      'siteChecks:demo-b': 4,
      'siteUp:demo-b': 3,
    });
  });

  it('compte le jour du fuseau TZ : 23:30 UTC le 1er = le 2 à Paris', async () => {
    const { counters, pass, at } = counted({ sites: [SITE_A] });
    at(new Date('2026-01-01T23:30:00Z'));
    await pass(200);
    expect(await counters.sum(['2026-01-01'], '')).toEqual({});
    expect(await counters.sum(['2026-01-02'], '')).toEqual({
      'siteChecks:demo-a': 1,
      'siteUp:demo-a': 1,
    });
  });

  it('un passage ignoré (le précédent tourne encore) ne compte ni vérification ni succès', async () => {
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
    const { monitor, counters } = counted({ sites: [SITE_A], prober });
    const first = monitor.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await monitor.tick(); // ignoré
    release();
    await first;
    expect(await counters.sum(['2026-01-01'], '')).toEqual({
      'siteChecks:demo-a': 1,
      'siteUp:demo-a': 1,
    });
  });

  it('un hôte refusé n’est pas compté', async () => {
    const { counters, pass } = counted({
      sites: [SITE_A, { id: 'piege', name: 'Piège', host: '127.0.0.1' }],
    });
    await pass(200);
    expect(Object.keys(await counters.sum(['2026-01-01'], ''))).toEqual([
      'siteChecks:demo-a',
      'siteUp:demo-a',
    ]);
  });

  it('au milieu de la liste, un hôte refusé et un sondage sans résultat ne comptent pas ; les suivants oui', async () => {
    const SITE_X: Site = { id: 'demo-x', name: 'Démo X', host: 'demo-x.eadroma.dev' };
    // Sondage sans résultat pour demo-x (contrat rompu) : c'est la garde `result === undefined`.
    const prober: SiteProber = {
      probe: (host): Promise<ProbeResult> => {
        if (host === SITE_X.host) return Promise.resolve(undefined as unknown as ProbeResult);
        return Promise.resolve(host === SITE_B.host ? { ok: false, code: '500' } : { ok: true });
      },
    };
    const { counters, logger, pass } = counted({
      sites: [SITE_A, { id: 'piege', name: 'Piège', host: '127.0.0.1' }, SITE_X, SITE_B],
      prober,
    });
    await pass(200);
    expect(await counters.sum(['2026-01-01'], '')).toEqual({
      'siteChecks:demo-a': 1,
      'siteUp:demo-a': 1,
      'siteChecks:demo-b': 1,
    });
    expect(logger.byLevel('warn').map((e) => e.message)).toEqual(['hôte refusé, site ignoré']);
  });

  it('le store ne garde que des nombres sous l’id du site : ni hôte, ni nom', async () => {
    const { state, pass } = counted({ sites: [SITE_A] });
    await pass(500);
    const day = state.values.get('weekly:2026-01-01');
    expect(day).toBe(JSON.stringify({ 'siteChecks:demo-a': 1 }));
    expect(day).not.toMatch(/eadroma\.dev|Démo/);
  });

  it('compteur en échec : avertissement avec le code, la surveillance continue', async () => {
    const state = new InMemoryStateStore();
    const failing = new InMemoryStateStore();
    failing.get = (key) =>
      key.startsWith('weekly:')
        ? Promise.reject(Object.assign(new Error('disque'), { code: 'EIO' }))
        : state.get(key);
    failing.set = (key, value) => state.set(key, value);
    const { messenger, logger, pass } = counted({ sites: [SITE_A], state: failing });
    await pass(500);
    await pass(500);
    expect(messenger.sent).toHaveLength(1);
    expect(state.values.has(STATE_KEY)).toBe(true);
    const warnings = logger.byLevel('warn').filter((e) => e.message.startsWith('compteurs'));
    expect(warnings.map((e) => e.context)).toEqual([{ code: 'EIO' }, { code: 'EIO' }]);
  });
});

describe('SiteMonitor : historique Upstash (#40)', () => {
  // Valeurs factices : aucune vraie base ni aucun vrai jeton.
  const TOKEN = 'jeton-upstash-factice-0123456789';

  /** SiteMonitor avec UptimeStore sur un Upstash simulé, DailyCounters et un DM réglable. */
  function recorded(options: { sites?: Site[]; prober?: SiteProber } = {}) {
    const answers = new Map<string, FakeAnswer>();
    const fake = fakeFetch((url) => answers.get(new URL(url).hostname) ?? 200);
    const status = new FakeStatusClient();
    status.sites = options.sites ?? [SITE_A];
    const state = new InMemoryStateStore();
    const counters = new DailyCounters(state);
    const upstash = new FakeUpstash();
    const logger = new FakeLogger();
    const sent: string[] = [];
    let dmFails = false;
    let now = START;
    const monitor = new SiteMonitor({
      status,
      prober: options.prober ?? new HttpSiteProber({ fetch: fake.fetch }),
      messenger: {
        send: (text) => {
          if (dmFails) return Promise.reject(Object.assign(new Error('DM'), { code: 50007 }));
          sent.push(text);
          return Promise.resolve();
        },
      },
      state,
      config: { cron: '*/5 * * * *', timezone: 'Europe/Paris' },
      logger,
      now: () => now,
      counters,
      uptime: new UpstashUptimeStore({
        url: 'https://base-factice.upstash.invalid',
        token: TOKEN,
        fetch: upstash.fetch,
      }),
    });
    const pass = async (answer: FakeAnswer) => {
      answers.set(SITE_A.host, answer);
      await monitor.tick();
      now = new Date(now.getTime() + FIVE_MIN);
    };
    return {
      monitor,
      upstash,
      counters,
      logger,
      sent,
      pass,
      at: (date: Date) => {
        now = date;
      },
      failDm: (fails: boolean) => {
        dmFails = fails;
      },
    };
  }

  const outages = (upstash: FakeUpstash) =>
    (upstash.lists.get('outages:demo-a') ?? []).map((entry) => JSON.parse(entry) as unknown);

  it('passage OK puis échec : checks à chaque passage, ok seulement au succès', async () => {
    const { upstash, pass } = recorded();
    await pass(200);
    await pass(500);
    await pass(200);
    expect(upstash.hash('uptime:demo-a:2026-01-01')).toEqual({ checks: 3, ok: 2 });
    expect(upstash.requests).toHaveLength(3);
  });

  it('fin de panne : un LPUSH { start: premier échec, end: succès }, une seule fois', async () => {
    const { upstash, sent, pass } = recorded();
    await pass(500); // 08:00, premier échec
    await pass(500); // 08:05, DM « en panne »
    expect(outages(upstash)).toEqual([]); // panne en cours : rien d'écrit
    await pass(200); // 08:10, rétabli
    await pass(200);
    expect(sent).toHaveLength(2);
    expect(outages(upstash)).toEqual([
      { start: '2026-01-01T08:00:00.000Z', end: '2026-01-01T08:10:00.000Z' },
    ]);
    const commands = upstash.requests.flatMap((r) => r.commands.map((c) => c[0]));
    expect(commands.filter((c) => c === 'LPUSH')).toHaveLength(1);
    expect(commands.filter((c) => c === 'LTRIM')).toHaveLength(1);
  });

  it('un échec isolé n’est pas une panne : aucun LPUSH', async () => {
    const { upstash, pass } = recorded();
    await pass(500);
    await pass(200);
    expect(upstash.lists.size).toBe(0);
  });

  it('DM « en panne » raté : la panne est quand même écrite à sa fin', async () => {
    const { upstash, pass, failDm } = recorded();
    failDm(true);
    await pass(500);
    await pass(500);
    await pass(200);
    expect(outages(upstash)).toHaveLength(1);
  });

  it('DM « rétabli » raté : panne écrite au premier succès, pas une seconde fois au DM suivant', async () => {
    const { upstash, sent, pass, failDm } = recorded();
    await pass(500);
    await pass(500);
    failDm(true);
    await pass(200); // panne écrite, DM « rétabli » raté
    failDm(false);
    await pass(500); // l'alerte est toujours ouverte
    await pass(200); // DM « rétabli » envoyé
    expect(sent.filter((t) => t.startsWith('**Site rétabli**'))).toHaveLength(1);
    expect(outages(upstash)).toEqual([
      { start: '2026-01-01T08:00:00.000Z', end: '2026-01-01T08:10:00.000Z' },
    ]);
  });

  it('DM « rétabli » raté puis nouvelle panne avant le renvoi : deux pannes écrites (scénario QA)', async () => {
    const { upstash, sent, pass, at, failDm } = recorded();
    at(new Date('2026-01-01T10:00:00Z'));
    await pass(500); // 10:00
    await pass(500); // 10:05 : DM « en panne »
    failDm(true);
    await pass(200); // 10:10 : panne 10:00 → 10:10 écrite, DM « rétabli » raté
    failDm(false);
    await pass(500); // 10:15
    await pass(500); // 10:20 : pas de second DM « en panne », l'alerte est encore ouverte
    await pass(500); // 10:25
    await pass(200); // 10:30 : seconde panne écrite, DM « rétabli » enfin envoyé
    expect(outages(upstash)).toEqual([
      { start: '2026-01-01T10:15:00.000Z', end: '2026-01-01T10:30:00.000Z' },
      { start: '2026-01-01T10:00:00.000Z', end: '2026-01-01T10:10:00.000Z' },
    ]);
    expect(sent.filter((t) => t.startsWith('**Site en panne**'))).toHaveLength(1);
    const recovered = sent.filter((t) => t.startsWith('**Site rétabli**'));
    expect(recovered).toHaveLength(1);
    // Durée de l'alerte signalée : de 10:00 au DM effectif de 10:30.
    expect(recovered[0]).toContain('Durée de la panne : 30 min');
    // La série est close : un succès de plus n'écrit rien et n'envoie rien.
    await pass(200);
    expect(outages(upstash)).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });

  it('changement de jour UTC entre deux passages (23:50Z puis 00:00Z) : deux clés distinctes', async () => {
    const { upstash, pass, at } = recorded();
    at(new Date('2026-01-01T23:50:00Z'));
    await pass(200); // 23:50Z
    at(new Date('2026-01-02T00:00:00Z'));
    await pass(500); // 00:00Z le 2
    expect(upstash.hash('uptime:demo-a:2026-01-01')).toEqual({ checks: 1, ok: 1 });
    expect(upstash.hash('uptime:demo-a:2026-01-02')).toEqual({ checks: 1 });
  });

  it('Upstash en 500 : avertissement avec le code seul, l’alerte part, le passage suivant écrit', async () => {
    const { upstash, logger, sent, pass } = recorded();
    upstash.status = 500;
    await pass(500);
    await pass(500);
    expect(sent).toHaveLength(1); // DM « en panne » envoyé malgré Upstash
    const warnings = logger.byLevel('warn').filter((e) => e.message.startsWith('historique'));
    expect(warnings.map((e) => e.context)).toEqual([{ code: '500' }, { code: '500' }]);
    upstash.status = 200;
    await pass(200);
    expect(upstash.hash('uptime:demo-a:2026-01-01')).toEqual({ checks: 1, ok: 1 });
    expect(outages(upstash)).toHaveLength(1);
  });

  it('jeton et URL d’Upstash absents des journaux, même en échec', async () => {
    const { upstash, logger, pass } = recorded();
    upstash.failing = 'network';
    await pass(500);
    upstash.failing = undefined;
    upstash.status = 401;
    await pass(200);
    const logged = JSON.stringify(logger.entries);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('upstash.invalid');
    for (const request of upstash.requests) expect(request.url).not.toContain(TOKEN);
  });

  it('jour UTC autour de minuit à Paris ; DailyCounters garde le jour de Paris', async () => {
    const { upstash, counters, pass, at } = recorded();
    at(new Date('2026-01-01T23:30:00Z')); // 00:30 le 2 janvier à Paris
    await pass(200);
    expect(upstash.hash('uptime:demo-a:2026-01-01')).toEqual({ checks: 1, ok: 1 });
    expect(upstash.hashes.has('uptime:demo-a:2026-01-02')).toBe(false);
    expect(await counters.sum(['2026-01-02'], 'siteChecks:')).toEqual({
      'siteChecks:demo-a': 1,
    });
  });

  it('un passage ignoré (le précédent tourne encore) n’écrit rien ; un hôte refusé non plus', async () => {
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
    const { monitor, upstash } = recorded({
      sites: [SITE_A, { id: 'piege', name: 'Piège', host: '127.0.0.1' }],
      prober,
    });
    const first = monitor.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await monitor.tick(); // ignoré
    release();
    await first;
    expect(upstash.requests).toHaveLength(1);
    expect([...upstash.hashes.keys()]).toEqual(['uptime:demo-a:2026-01-01']);
    expect(upstash.hash('uptime:demo-a:2026-01-01')).toEqual({ checks: 1, ok: 1 });
  });
});
