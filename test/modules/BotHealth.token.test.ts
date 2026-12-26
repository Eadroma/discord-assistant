import { describe, expect, it } from 'vitest';
import { BotHealth } from '../../src/modules/BotHealth.js';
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
    expect(messenger.sent[0]).toContain('dans 7 jours ou moins');
    expect(messenger.sent[0]).toContain('10 mars 2027');

    at(6);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(1);

    at(1);
    await health.checkToken();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toContain('dans moins de 24 h');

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
    expect(messenger.sent).toEqual([expect.stringContaining('dans moins de 24 h')]);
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
});
