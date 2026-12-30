import { describe, expect, it } from 'vitest';
import { loadConfig, type Env } from '../../src/config.js';
import { Bot } from '../../src/core/Bot.js';
import type { Module } from '../../src/core/Module.js';
import { BotHealth } from '../../src/modules/BotHealth.js';
import { FakeClient } from '../doubles/FakeClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import type { OwnerMessenger } from '../../src/services/OwnerMessenger.js';
import { FakeScheduler } from '../doubles/FakeScheduler.js';

/** Faux jeton inventé : il ne doit apparaître ni dans le DM ni dans les journaux. */
const FAKE_SECRET = 'fake-secret-token-0000';

const BASE: Env = {
  DISCORD_TOKEN: 'fake-discord-token',
  OWNER_USER_ID: '100000000000000001',
};

/**
 * Démarre un Bot avec `modules`, puis BotHealth en dernier (comme main.ts), et émet `clientReady`
 * `readyCount` fois. Le DM part vers `sender` s'il est donné, sinon vers le `messenger` renvoyé.
 */
async function run(env: Env, modules: Module[] = [], readyCount = 1, sender?: OwnerMessenger) {
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const config = loadConfig(env, logger.child('config'));
  const client = new FakeClient();
  const bot = new Bot({
    client,
    scheduler: new FakeScheduler(),
    logger: logger.child('bot'),
    token: config.discordToken,
  });
  for (const module of modules) bot.register(module);
  bot.register(
    new BotHealth({
      messenger: sender ?? messenger,
      disabledModules: () => bot.disabledModules(),
      incomplete: config.incomplete,
      logger: logger.child('health'),
    }),
  );
  await bot.start();
  for (let i = 0; i < readyCount; i++) {
    client.emitReady();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { messenger, logger, bot };
}

function failing(name: string, error: unknown): Module {
  return { name, start: () => Promise.reject(error as Error) };
}

/** Tout ce que les journaux ont reçu, en une chaîne. */
function logText(logger: FakeLogger): string {
  return JSON.stringify(logger.entries);
}

describe('BotHealth', () => {
  it("nomme le module dont start() échoue et donne son code, jamais le message d'erreur", async () => {
    const error = Object.assign(new Error(`refusé : Authorization: Bearer ${FAKE_SECRET}`), {
      code: 'ECONNREFUSED',
    });
    const { messenger, logger, bot } = await run(BASE, [failing('cassé', error)]);

    expect(bot.disabledModules()).toEqual([{ name: 'cassé', code: 'ECONNREFUSED' }]);
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('`cassé` : échec du démarrage (`ECONNREFUSED`)');
    expect(messenger.sent[0]).not.toContain(FAKE_SECRET);
    expect(messenger.sent[0]).not.toContain('Bearer');
    expect(logText(logger)).not.toContain(FAKE_SECRET);
  });

  it('donne le code « erreur » si le code est absent ou rejeté par SAFE_CODE', async () => {
    const { messenger, bot } = await run(BASE, [
      failing('sans-code', new Error(FAKE_SECRET)),
      failing('code-suspect', Object.assign(new Error('x'), { code: `jeton ${FAKE_SECRET}` })),
      failing('pas-une-erreur', FAKE_SECRET),
    ]);

    expect(bot.disabledModules()).toEqual([
      { name: 'sans-code', code: 'erreur' },
      { name: 'code-suspect', code: 'erreur' },
      { name: 'pas-une-erreur', code: 'erreur' },
    ]);
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).not.toContain(FAKE_SECRET);
  });

  it('nomme le module à la config incomplète et la variable manquante, sans valeur', async () => {
    const { messenger, logger } = await run({ ...BASE, GITHUB_USERNAME: 'fake-user' });

    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain(
      '`github` : configuration incomplète, manque `GITHUB_TOKEN`',
    );
    expect(messenger.sent[0]).not.toContain('fake-user');
    expect(logText(logger)).not.toContain('fake-user');
  });

  it("n'envoie aucun DM pour une section vide (module volontairement non configuré)", async () => {
    const { messenger } = await run(BASE);
    expect(messenger.sent).toEqual([]);
  });

  it("n'envoie aucun DM si aucun module n'est désactivé", async () => {
    const healthy: Module = { name: 'sain', start: () => Promise.resolve() };
    const { messenger, bot } = await run(BASE, [healthy]);
    expect(bot.disabledModules()).toEqual([]);
    expect(messenger.sent).toEqual([]);
  });

  it("n'envoie qu'un DM par démarrage, même si clientReady est émis plusieurs fois", async () => {
    const messenger = new FakeMessenger();
    await run(BASE, [failing('cassé', new Error('x'))], 3, messenger);
    expect(messenger.sent).toHaveLength(1);
  });

  it('de bout en bout : un start() en échec puis deux clientReady donnent un seul DM', async () => {
    const messenger = new FakeMessenger();
    const error = Object.assign(new Error(FAKE_SECRET), { code: 'ECONNRESET' });
    await run(BASE, [failing('cassé', error)], 2, messenger);
    expect(messenger.sent).toEqual([
      expect.stringContaining('`cassé` : échec du démarrage (`ECONNRESET`)'),
    ]);
  });

  it("de bout en bout : un DM rejeté n'est pas renvoyé au clientReady suivant", async () => {
    let calls = 0;
    const rejecting: OwnerMessenger = {
      send: () => {
        calls++;
        return Promise.reject(Object.assign(new Error(FAKE_SECRET), { code: 50007 }));
      },
    };
    const { logger } = await run(BASE, [failing('cassé', new Error('x'))], 2, rejecting);
    expect(calls).toBe(1);
    expect(logger.byLevel('error').map((e) => e.context)).toContainEqual({
      module: 'bot-health',
      event: 'ready',
      error: 'Error [50007]',
    });
    expect(JSON.stringify(logger.entries)).not.toContain(FAKE_SECRET);
  });

  it('refuse un code en forme de jeton dans le DM : il devient « erreur »', async () => {
    const messenger = new FakeMessenger();
    const fakeToken = `ghp_${'x'.repeat(36)}`;
    const { bot } = await run(
      BASE,
      [failing('cassé', Object.assign(new Error('x'), { code: fakeToken }))],
      1,
      messenger,
    );
    expect(bot.disabledModules()).toEqual([{ name: 'cassé', code: 'erreur' }]);
    expect(messenger.sent[0]).not.toContain(fakeToken);
  });

  it.each([
    ['salon-public', "salon d'alertes public"],
    ['salon-illisible', "permissions du salon d'alertes illisibles"],
  ] as const)('attend le contrôle du salon d’alertes et signale %s', async (issue, label) => {
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    let answer: (value: typeof issue) => void = () => undefined;
    const health = new BotHealth({
      messenger,
      disabledModules: () => [],
      incomplete: [],
      alertsChannel: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      logger,
    });
    const report = health.report();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(messenger.sent).toEqual([]);
    answer(issue);
    await report;
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain(`\`ci-pr-alerts\` : ${label}`);
    expect(logger.byLevel('warn').map((e) => e.context)).toEqual([
      { incomplete: '', failed: '', alertsChannel: issue },
    ]);
  });

  it("n'envoie aucun DM si le salon d'alertes est privé", async () => {
    const messenger = new FakeMessenger();
    await new BotHealth({
      messenger,
      disabledModules: () => [],
      incomplete: [],
      alertsChannel: () => Promise.resolve(undefined),
      logger: new FakeLogger(),
    }).report();
    expect(messenger.sent).toEqual([]);
  });

  it('ne réessaie pas après un échec du DM', async () => {
    let calls = 0;
    const health = new BotHealth({
      messenger: {
        send: () => {
          calls++;
          return Promise.reject(new Error(FAKE_SECRET));
        },
      },
      disabledModules: () => [{ name: 'cassé', code: 'erreur' }],
      incomplete: [],
      logger: new FakeLogger(),
    });

    await expect(health.report()).rejects.toThrow();
    await health.report();
    expect(calls).toBe(1);
  });
});
