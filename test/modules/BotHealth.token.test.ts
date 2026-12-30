import { describe, expect, it } from 'vitest';
import { BotHealth, calendarDaysBetween, TOKEN_REJECTED_DM } from '../../src/modules/BotHealth.js';
import { GitHubError } from '../../src/services/GitHubHttp.js';
import type { TokenExpirationSource } from '../../src/services/GitHubTokenClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

const DAY = 24 * 60 * 60 * 1000;
const EXPIRATION = new Date('2027-03-10T12:00:00Z');
const FAKE_SECRET = 'github_pat_FAUXFAUXFAUXFAUXFAUX_0000000000';

/** BotHealth avec un contrôle du jeton dont l'horloge et la source sont réglables. */
function setup(
  source: TokenExpirationSource = { tokenExpiration: () => Promise.resolve(EXPIRATION) },
) {
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const state = new InMemoryStateStore();
  let now = new Date(EXPIRATION.getTime() - 10 * DAY);
  const health = new BotHealth({
    messenger,
    disabledModules: () => [],
    incomplete: [],
    logger,
    token: { source, state, cron: '0 9 * * *', timezone: 'Europe/Paris', now: () => now },
  });
  const at = (daysBefore: number) => {
    now = new Date(EXPIRATION.getTime() - daysBefore * DAY);
  };
  return { health, messenger, logger, state, at };
}

describe('BotHealth : expiration du jeton GitHub', () => {
  it('une tâche quotidienne seulement si le contrôle est configuré', () => {
    expect(setup().health.tasks.map((t) => [t.name, t.cron])).toEqual([
      ['token-expiration', '0 9 * * *'],
    ]);
    const without = new BotHealth({
      messenger: new FakeMessenger(),
      disabledModules: () => [],
      incomplete: [],
      logger: new FakeLogger(),
    });
    expect(without.tasks).toEqual([]);
  });

  it('J-10 : rien ; J-7 : 1 DM ; J-6 : rien ; J-1 : 1 DM ; J-0,5 : rien', async () => {
    const { health, messenger, at } = setup();
    await health.checkToken();
    expect(messenger.sent).toHaveLength(0);

    at(7);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('expire dans 7 jours');
    expect(messenger.sent[0]).toContain('10 mars 2027');

    at(6);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(1);

    at(1);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toContain('expire demain');

    at(0.5);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
  });

  it('bot arrêté de J-8 à J-1 : un seul DM, celui de la veille', async () => {
    const { health, messenger, at } = setup();
    at(1);
    await health.checkToken();
    at(0.5);
    await health.checkToken();
    expect(messenger.sent).toEqual([expect.stringContaining('expire demain')]);
  });

  it('un nouveau jeton (nouvelle date) réarme les seuils', async () => {
    let expiration = EXPIRATION;
    const { health, messenger, at } = setup({ tokenExpiration: () => Promise.resolve(expiration) });
    at(7);
    await health.checkToken();
    expiration = new Date(EXPIRATION.getTime() + 3 * DAY);
    at(4);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
  });

  it('le seuil envoyé survit à un redémarrage (StateStore)', async () => {
    const first = setup();
    first.at(7);
    await first.health.checkToken();
    const second = new BotHealth({
      messenger: first.messenger,
      disabledModules: () => [],
      incomplete: [],
      logger: new FakeLogger(),
      token: {
        source: { tokenExpiration: () => Promise.resolve(EXPIRATION) },
        state: first.state,
        cron: '0 9 * * *',
        timezone: 'Europe/Paris',
        now: () => new Date(EXPIRATION.getTime() - 6 * DAY),
      },
    });
    await second.checkToken();
    expect(first.messenger.sent).toHaveLength(1);
  });

  it.each([
    ['vide', ''],
    ['faite d’espaces', ' '],
    ['illisible (NaN)', 'abc'],
    ['« 07 »', '07'],
    ['« 7.0 »', '7.0'],
  ])('valeur mémorisée %s : inconnue, un seul DM exact puis état réparé', async (_, stored) => {
    const { health, messenger, state, at } = setup();
    const key = `health:token-expiration:${EXPIRATION.toISOString()}`;
    await state.set(key, stored);
    // Hors seuil : une valeur inconnue ne déclenche rien.
    await health.checkToken();
    expect(messenger.sent).toEqual([]);

    at(7);
    await health.checkToken();
    await health.checkToken();
    expect(messenger.sent).toEqual([expect.stringContaining('expire dans 7 jours')]);
    expect(await state.get(key)).toBe('7');
  });

  it('jeton sans expiration : aucun DM', async () => {
    const { health, messenger } = setup({ tokenExpiration: () => Promise.resolve(null) });
    await health.checkToken();
    expect(messenger.sent).toEqual([]);
  });

  it('erreur GitHub : journal avec le code seul, aucun DM, jamais le jeton', async () => {
    const { health, messenger, logger } = setup({
      tokenExpiration: () => Promise.reject(new GitHubError('timeout')),
    });
    await health.checkToken();
    expect(messenger.sent).toEqual([]);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([{ code: 'timeout' }]);
  });

  it('erreur quelconque qui cite le jeton : code « erreur », le jeton ne sort pas', async () => {
    const { health, messenger, logger } = setup({
      tokenExpiration: () => Promise.reject(new Error(`Bearer ${FAKE_SECRET}`)),
    });
    await health.checkToken();
    expect(messenger.sent).toEqual([]);
    expect(JSON.stringify(logger.entries)).not.toContain(FAKE_SECRET);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([{ code: 'erreur' }]);
  });

  it('le DM ne contient que la date et le lien de renouvellement', async () => {
    const { health, messenger, at } = setup();
    at(1);
    await health.checkToken();
    expect(messenger.sent[0]).toContain('https://github.com/settings/personal-access-tokens');
    expect(messenger.sent[0]).not.toContain('github_pat_');
  });

  it('expiration 30 min après l’heure du contrôle : le DM de la veille part bien la veille', async () => {
    // Expiration le 1er mars 2027 à 09:30 (Paris), contrôle chaque jour à 09:00 (Paris).
    const expiration = new Date('2027-03-01T08:30:00Z');
    const { health, messenger, setNow } = setupAt(expiration);
    setNow('2027-02-21T08:00:00Z'); // 8 jours avant : rien
    await health.checkToken();
    expect(messenger.sent).toHaveLength(0);
    setNow('2027-02-22T08:00:00Z'); // 7 jours avant
    await health.checkToken();
    expect(messenger.sent).toEqual([expect.stringContaining('expire dans 7 jours')]);
    setNow('2027-02-28T08:00:00Z'); // la veille, à 24,5 h de l'échéance
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toContain('expire demain');
    setNow('2027-03-01T08:00:00Z'); // le jour même : déjà prévenu
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
  });

  it('expiration déjà passée : « a expiré le … »', async () => {
    const expiration = new Date('2027-03-01T08:30:00Z');
    const { health, messenger, setNow } = setupAt(expiration);
    setNow('2027-03-01T10:00:00Z');
    await health.checkToken();
    expect(messenger.sent[0]).toContain('a expiré');
    expect(messenger.sent[0]).toContain('Il a expiré le 1 mars 2027');
    expect(messenger.sent[0]).not.toContain('demain');
  });

  it('après le DM de la veille, l’échéance passée donne un seul DM « a expiré »', async () => {
    const expiration = new Date('2027-03-01T08:30:00Z');
    const { health, messenger, setNow } = setupAt(expiration);
    setNow('2027-02-28T08:00:00Z');
    await health.checkToken();
    setNow('2027-03-02T08:00:00Z');
    await health.checkToken();
    setNow('2027-03-03T08:00:00Z');
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[0]).toContain('expire demain');
    expect(messenger.sent[1]).toContain('a expiré');
  });

  it('401 (jeton expiré ou révoqué) : un seul DM « refusé » par démarrage', async () => {
    const source = { tokenExpiration: () => Promise.reject(new GitHubError('401')) };
    const { health, messenger, logger } = setup(source);
    await health.checkToken();
    await health.checkToken();
    expect(messenger.sent).toEqual([TOKEN_REJECTED_DM]);
    expect(TOKEN_REJECTED_DM).toContain('Jeton GitHub du bot refusé (401)');
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { code: '401' },
      undefined,
      { code: '401' },
    ]);
    // Nouveau démarrage (nouvelle instance) : le DM repart une fois.
    const restarted = setup(source);
    await restarted.health.checkToken();
    expect(restarted.messenger.sent).toEqual([TOKEN_REJECTED_DM]);
  });

  it('401 : un DM en échec est retenté au contrôle suivant', async () => {
    let fail = true;
    const messenger = {
      sent: [] as string[],
      send(text: string) {
        if (fail) return Promise.reject(Object.assign(new Error('x'), { code: 50007 }));
        this.sent.push(text);
        return Promise.resolve();
      },
    };
    const logger = new FakeLogger();
    const health = new BotHealth({
      messenger,
      disabledModules: () => [],
      incomplete: [],
      logger,
      token: {
        source: { tokenExpiration: () => Promise.reject(new GitHubError('401')) },
        state: new InMemoryStateStore(),
        cron: '0 9 * * *',
        timezone: 'Europe/Paris',
      },
    });
    await health.checkToken();
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([{ code: '50007' }]);
    fail = false;
    await health.checkToken();
    await health.checkToken();
    expect(messenger.sent).toEqual([TOKEN_REJECTED_DM]);
  });

  it('autre code (403, timeout) : aucun DM « refusé »', async () => {
    for (const code of ['403', 'timeout']) {
      const { health, messenger } = setup({
        tokenExpiration: () => Promise.reject(new GitHubError(code)),
      });
      await health.checkToken();
      expect(messenger.sent).toEqual([]);
    }
  });

  it('DM en échec : journal avec le code, seuil non mémorisé, renvoyé au contrôle suivant', async () => {
    let fail = true;
    const messenger = {
      sent: [] as string[],
      send(text: string) {
        if (fail) return Promise.reject(Object.assign(new Error(FAKE_SECRET), { code: 50007 }));
        this.sent.push(text);
        return Promise.resolve();
      },
    };
    const logger = new FakeLogger();
    const health = new BotHealth({
      messenger,
      disabledModules: () => [],
      incomplete: [],
      logger,
      token: {
        source: { tokenExpiration: () => Promise.resolve(EXPIRATION) },
        state: new InMemoryStateStore(),
        cron: '0 9 * * *',
        timezone: 'Europe/Paris',
        now: () => new Date(EXPIRATION.getTime() - 7 * DAY),
      },
    });
    await health.checkToken();
    expect(logger.byLevel('error').map((e) => e.context)).toEqual([{ code: '50007' }]);
    expect(JSON.stringify(logger.entries)).not.toContain(FAKE_SECRET);
    fail = false;
    await health.checkToken();
    expect(messenger.sent).toHaveLength(1);
  });
});

describe('calendarDaysBetween', () => {
  it.each([
    ['2027-03-01T08:00:00Z', '2027-03-01T22:30:00Z', 0],
    ['2027-03-01T08:00:00Z', '2027-03-01T23:30:00Z', 1], // 00:30 le 2 mars à Paris
    ['2027-02-28T08:00:00Z', '2027-03-01T08:30:00Z', 1],
    ['2027-03-27T08:00:00Z', '2027-03-29T08:00:00Z', 2], // passage à l'heure d'été
    ['2026-10-24T08:00:00Z', '2026-10-26T08:00:00Z', 2], // passage à l'heure d'hiver (25 oct.)
    ['2026-10-25T08:00:00Z', '2026-10-25T22:30:00Z', 0], // 23:30 à Paris, après le passage
    ['2026-10-25T08:00:00Z', '2026-10-25T23:30:00Z', 1], // 00:30 le 26 à Paris
    ['2026-12-31T22:30:00Z', '2026-12-31T23:30:00Z', 1], // réveillon : 23:30 → 00:30 le 1er janv.
    ['2026-12-31T08:00:00Z', '2027-01-01T08:00:00Z', 1], // changement d'année
    ['2027-01-01T08:00:00Z', '2026-12-31T08:00:00Z', -1], // date passée
  ])('%s → %s : %i', (from, to, days) => {
    expect(calendarDaysBetween(new Date(from), new Date(to), 'Europe/Paris')).toBe(days);
  });
});

function setupAt(expiration: Date) {
  const messenger = new FakeMessenger();
  let now = new Date(0);
  const health = new BotHealth({
    messenger,
    disabledModules: () => [],
    incomplete: [],
    logger: new FakeLogger(),
    token: {
      source: { tokenExpiration: () => Promise.resolve(expiration) },
      state: new InMemoryStateStore(),
      cron: '0 9 * * *',
      timezone: 'Europe/Paris',
      now: () => now,
    },
  });
  return {
    health,
    messenger,
    setNow: (iso: string) => {
      now = new Date(iso);
    },
  };
}
