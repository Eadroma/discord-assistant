import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DependabotAlerts,
  LAST_ERROR_KEY,
  PERMISSION_CODE,
  SEEN_ALERTS_KEY,
} from '../../src/modules/DependabotAlerts.js';
import { GitHubError } from '../../src/services/GitHubHttp.js';
import { JsonFileStateStore } from '../../src/services/StateStore.js';
import { FakeDependabotClient, fakeAlert } from '../doubles/FakeDependabotClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { InMemoryStateStore } from '../doubles/InMemoryStateStore.js';

/** Paquets et dépôt factices, cherchés ensuite dans les journaux. */
const HIGH = fakeAlert({ number: 1, severity: 'high', package: 'paquethaut', repo: 'octo/prive' });
const CRITICAL = fakeAlert({
  number: 2,
  severity: 'critical',
  package: 'paquetcritique',
  repo: 'octo/prive',
});
const LOW = fakeAlert({ number: 3, severity: 'low', package: 'paquetbas', repo: 'octo/prive' });

function setup(initial: Record<string, string> = {}) {
  const dependabot = new FakeDependabotClient();
  const messenger = new FakeMessenger();
  const state = new InMemoryStateStore(initial);
  const logger = new FakeLogger();
  const module = new DependabotAlerts({
    dependabot,
    messenger,
    state,
    config: { cron: '0 9 * * *' },
    logger,
  });
  return { dependabot, messenger, state, logger, module };
}

function expectNoDetailsLogged(logger: FakeLogger): void {
  const logged = JSON.stringify(logger.entries);
  for (const secret of ['paquet', 'octo', 'prive', 'Faille']) expect(logged).not.toContain(secret);
}

describe('DependabotAlerts', () => {
  it('déclare la tâche daily-alerts avec le cron de la config', () => {
    const { module } = setup();
    expect(module.tasks.map((t) => [t.name, t.cron])).toEqual([['daily-alerts', '0 9 * * *']]);
  });

  it('deux nouvelles alertes : 1 DM, critique en premier ; le lendemain : rien ; une de plus : elle seule', async () => {
    const { dependabot, messenger, state, logger, module } = setup();
    dependabot.alerts = [HIGH, CRITICAL];

    await module.tasks[0]?.run();
    expect(messenger.sent).toHaveLength(1);
    const first = messenger.sent[0] ?? '';
    expect(first.indexOf('paquetcritique')).toBeGreaterThan(-1);
    expect(first.indexOf('paquetcritique')).toBeLessThan(first.indexOf('paquethaut'));
    expect(JSON.parse(state.values.get(SEEN_ALERTS_KEY) ?? '')).toEqual([
      'octo/prive#1',
      'octo/prive#2',
    ]);

    await module.check();
    expect(messenger.sent).toHaveLength(1);

    dependabot.alerts = [HIGH, CRITICAL, LOW];
    await module.check();
    expect(messenger.sent).toHaveLength(2);
    expect(messenger.sent[1]).toContain('paquetbas');
    expect(messenger.sent[1]).not.toContain('paquethaut');
    expect(messenger.sent[1]).not.toContain('paquetcritique');

    expectNoDetailsLogged(logger);
  });

  it('aucune alerte ouverte : aucun DM, aucune écriture', async () => {
    const { messenger, state, module } = setup();
    await module.check();
    expect(messenger.sent).toEqual([]);
    expect(state.writes).toEqual([]);
  });

  it("une alerte fermée puis rouverte (même numéro) n'est pas signalée à nouveau", async () => {
    const { dependabot, messenger, module } = setup();
    dependabot.alerts = [HIGH];
    await module.check();
    dependabot.alerts = [];
    await module.check();
    dependabot.alerts = [HIGH];
    await module.check();
    expect(messenger.sent).toHaveLength(1);
  });

  it('état impossible à écrire : pas de second DM au passage suivant, dans le même processus', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dependabot-test-'));
    try {
      // Le dossier d'état est un fichier : aucune écriture possible, même pour root.
      const dir = join(root, 'fichier');
      await writeFile(dir, '');
      const state = new JsonFileStateStore({ dir, logger: new FakeLogger() });
      const dependabot = new FakeDependabotClient();
      const messenger = new FakeMessenger();
      const module = new DependabotAlerts({
        dependabot,
        messenger,
        state,
        config: { cron: '0 9 * * *' },
        logger: new FakeLogger(),
      });
      dependabot.alerts = [HIGH, CRITICAL];
      await state.checkWritable();
      await module.check();
      await module.check();
      expect(state.issue()).toBeDefined();
      expect(messenger.sent).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('distingue le même numéro dans deux dépôts', async () => {
    const { dependabot, messenger, module } = setup({
      [SEEN_ALERTS_KEY]: JSON.stringify(['octo/prive#1']),
    });
    dependabot.alerts = [HIGH, { ...HIGH, repo: 'octo/autre' }];
    await module.check();
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('octo/autre');
  });

  it('état illisible : avertissement sans contenu, tout est considéré comme nouveau', async () => {
    const { dependabot, messenger, logger, module } = setup({ [SEEN_ALERTS_KEY]: '{octo/prive' });
    dependabot.alerts = [HIGH];
    await module.check();
    expect(messenger.sent).toHaveLength(1);
    expect(logger.byLevel('warn')).toHaveLength(1);
    expectNoDetailsLogged(logger);
  });

  it('un dépôt en 403 sur trois : les alertes des deux autres partent, le nombre est journalisé', async () => {
    const { dependabot, messenger, logger, module } = setup();
    dependabot.repos = 3;
    dependabot.forbidden = 1;
    dependabot.alerts = [HIGH];
    await module.check();
    expect(messenger.sent).toHaveLength(1);
    expect(logger.entries.find((e) => e.context?.forbidden === 1)).toBeDefined();
  });

  it('erreur du client à l’exécution : DM court avec le code, aucune alerte mémorisée', async () => {
    const { dependabot, messenger, state, logger, module } = setup();
    dependabot.error = new GitHubError('502');
    await module.check();
    expect(messenger.sent).toEqual(['Alertes Dependabot indisponibles (502)']);
    expect(state.writes).toEqual([[LAST_ERROR_KEY, '502']]);
    expect(logger.byLevel('error')[0]?.context).toEqual({ code: '502' });
  });

  it('même erreur deux jours de suite : un seul DM ; un autre code : un nouveau DM', async () => {
    const { dependabot, messenger, logger, module } = setup();
    dependabot.error = new GitHubError('502');
    await module.check();
    await module.check();
    expect(messenger.sent).toEqual(['Alertes Dependabot indisponibles (502)']);
    expect(logger.byLevel('error')).toHaveLength(2);

    dependabot.error = new GitHubError('401');
    await module.check();
    expect(messenger.sent).toEqual([
      'Alertes Dependabot indisponibles (502)',
      'Alertes Dependabot indisponibles (401)',
    ]);
  });

  it('après un passage réussi, la même erreur est de nouveau signalée', async () => {
    const { dependabot, messenger, state, module } = setup();
    dependabot.error = new GitHubError('502');
    await module.check();
    dependabot.error = undefined;
    await module.check();
    expect(state.values.get(LAST_ERROR_KEY)).toBe('');
    dependabot.error = new GitHubError('502');
    await module.check();
    expect(messenger.sent).toEqual([
      'Alertes Dependabot indisponibles (502)',
      'Alertes Dependabot indisponibles (502)',
    ]);
  });

  it('journalise le nombre de listes coupées à la limite de pages', async () => {
    const { dependabot, logger, module } = setup();
    dependabot.truncated = 2;
    await module.check();
    expect(logger.byLevel('warn')[0]?.context).toEqual({ truncated: 2 });
  });

  it("n'écrit pas l'état si le DM échoue (retenté le lendemain)", async () => {
    const { dependabot, messenger, state, module } = setup();
    dependabot.alerts = [HIGH];
    messenger.send = () => Promise.reject(new Error('DM'));
    await expect(module.check()).rejects.toThrow('DM');
    expect(state.writes).toEqual([]);
  });

  describe('start()', () => {
    it('tous les dépôts en 403 : lève permission-dependabot', async () => {
      const { dependabot, module } = setup();
      dependabot.repos = 2;
      dependabot.forbidden = 2;
      await expect(module.start()).rejects.toMatchObject({
        name: 'GitHubError',
        code: PERMISSION_CODE,
      });
    });

    it('une partie en 403 : démarre et journalise le nombre', async () => {
      const { dependabot, messenger, logger, module } = setup();
      dependabot.forbidden = 1;
      dependabot.alerts = [HIGH];
      await module.start();
      expect(logger.byLevel('info')[0]?.context).toEqual({ forbidden: 1 });
      expect(messenger.sent).toEqual([]);
    });

    it('aucun dépôt : démarre', async () => {
      const { dependabot, module } = setup();
      dependabot.repos = 0;
      await expect(module.start()).resolves.toBeUndefined();
    });

    it('erreur passagère : démarre et avertit avec le code', async () => {
      const { dependabot, logger, module } = setup();
      dependabot.error = new GitHubError('timeout');
      await module.start();
      expect(logger.byLevel('warn')[0]?.context).toEqual({ code: 'timeout' });
    });

    it('429 (limite de débit) : passager, démarre et avertit avec le code', async () => {
      const { dependabot, logger, module } = setup();
      dependabot.error = new GitHubError('429');
      await expect(module.start()).resolves.toBeUndefined();
      expect(logger.byLevel('warn')[0]?.context).toEqual({ code: '429' });
    });

    it('autre erreur (401) : propagée, le Bot désactive le module', async () => {
      const { dependabot, module } = setup();
      dependabot.error = new GitHubError('401');
      await expect(module.start()).rejects.toMatchObject({ code: '401' });
    });
  });
});
