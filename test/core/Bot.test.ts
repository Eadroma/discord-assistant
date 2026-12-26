import type { Message } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { Bot } from '../../src/core/Bot.js';
import type { Module } from '../../src/core/Module.js';
import { FakeClient, fakeMessage } from '../doubles/FakeClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeScheduler } from '../doubles/FakeScheduler.js';

const TOKEN = 'fake-token-for-tests';

function setup() {
  const client = new FakeClient();
  const scheduler = new FakeScheduler();
  const logger = new FakeLogger();
  const bot = new Bot({ client, scheduler, logger, token: TOKEN });
  return { client, scheduler, logger, bot };
}

/** Laisse s'exécuter les gestionnaires lancés sans attente par le Bot. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function recorder(name: string, received: string[]): Module {
  return {
    name,
    events: {
      messageCreate: (message: Message) => {
        received.push(`${name}:${message.id}`);
        return Promise.resolve();
      },
    },
  };
}

describe('Bot', () => {
  it('répartit messageCreate au module enregistré', async () => {
    const { client, bot } = setup();
    const received: string[] = [];
    bot.register(recorder('a', received));
    await bot.start();

    client.emitMessage(fakeMessage({ id: '1' }));
    await flush();

    expect(received).toEqual(['a:1']);
  });

  it("s'abonne une seule fois à chaque événement et le donne à deux modules", async () => {
    const { client, bot } = setup();
    const received: string[] = [];
    bot.register(recorder('a', received));
    bot.register(recorder('b', received));
    await bot.start();

    expect(client.messageListeners).toHaveLength(1);
    client.emitMessage(fakeMessage({ id: '7' }));
    await flush();

    expect(received.sort()).toEqual(['a:7', 'b:7']);
  });

  it("n'écoute pas messageCreate si aucun module ne l'utilise", async () => {
    const { client, bot } = setup();
    bot.register({ name: 'silencieux' });
    await bot.start();
    expect(client.messageListeners).toHaveLength(0);
  });

  it("isole l'erreur d'un module : l'autre reçoit l'événement et l'erreur est journalisée", async () => {
    const { client, bot, logger } = setup();
    const received: string[] = [];
    bot.register({
      name: 'cassé',
      events: { messageCreate: () => Promise.reject(new Error('boom')) },
    });
    bot.register(recorder('sain', received));
    await bot.start();

    client.emitMessage(fakeMessage({ id: '3', content: 'contenu privé du visiteur' }));
    await flush();

    expect(received).toEqual(['sain:3']);
    const errors = logger.byLevel('error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.context).toMatchObject({
      module: 'cassé',
      event: 'messageCreate',
      error: 'Error',
    });
    expect(JSON.stringify(logger.entries)).not.toContain('contenu privé');
  });

  it("isole aussi une exception synchrone d'un gestionnaire", async () => {
    const { client, bot, logger } = setup();
    const received: string[] = [];
    bot.register({
      name: 'sync',
      events: {
        messageCreate: () => {
          throw new Error('sync boom');
        },
      },
    });
    bot.register(recorder('sain', received));
    await bot.start();

    client.emitMessage(fakeMessage({ id: '4' }));
    await flush();

    expect(received).toEqual(['sain:4']);
    expect(logger.byLevel('error')[0]?.context).toMatchObject({ module: 'sync' });
  });

  it('planifie les tâches, journalise leurs erreurs avec module et tâche, puis les arrête', async () => {
    const { scheduler, bot, logger } = setup();
    let runs = 0;
    bot.register({
      name: 'recap',
      tasks: [
        {
          name: 'quotidien',
          cron: '0 21 * * *',
          run: () => {
            runs += 1;
            return Promise.resolve();
          },
        },
        { name: 'cassée', cron: '30 7 * * *', run: () => Promise.reject(new Error('api')) },
      ],
    });
    await bot.start();

    expect(scheduler.jobs.map((j) => [j.name, j.cron])).toEqual([
      ['recap:quotidien', '0 21 * * *'],
      ['recap:cassée', '30 7 * * *'],
    ]);
    await scheduler.trigger('recap:quotidien');
    await scheduler.trigger('recap:cassée');
    expect(runs).toBe(1);
    expect(logger.byLevel('error')[0]?.context).toMatchObject({
      module: 'recap',
      task: 'cassée',
      error: 'Error',
    });

    await bot.stop();
    expect(scheduler.jobs.every((j) => j.stopped)).toBe(true);
  });

  it('démarre les modules avant login, les arrête en ordre inverse puis détruit le client', async () => {
    const { client, bot } = setup();
    const order: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      bot.register({
        name,
        start: () => {
          order.push(`start:${name}`);
          return Promise.resolve();
        },
        stop: () => {
          order.push(`stop:${name}`);
          return Promise.resolve();
        },
      });
    }

    await bot.start();
    expect(order).toEqual(['start:a', 'start:b', 'start:c']);
    expect(client.calls.at(-1)).toBe('login');
    expect(client.loginToken).toBe(TOKEN);

    await bot.stop();
    expect(order.slice(3)).toEqual(['stop:c', 'stop:b', 'stop:a']);
    expect(client.calls.at(-1)).toBe('destroy');
  });

  it("continue l'arrêt si le stop() d'un module échoue", async () => {
    const { client, bot, logger } = setup();
    const stopped: string[] = [];
    bot.register({
      name: 'a',
      stop: () => {
        stopped.push('a');
        return Promise.resolve();
      },
    });
    bot.register({ name: 'b', stop: () => Promise.reject(new Error('stop')) });

    await bot.start();
    await bot.stop();

    expect(stopped).toEqual(['a']);
    expect(client.calls).toContain('destroy');
    expect(logger.byLevel('error')[0]?.context).toMatchObject({ module: 'b' });
  });

  it('désactive un module dont start() échoue : ni événements, ni tâches, ni stop()', async () => {
    const { client, scheduler, logger, bot } = setup();
    const received: string[] = [];
    let stopped = false;
    bot.register({
      name: 'cassé',
      events: {
        messageCreate: (message: Message) => {
          received.push(`cassé:${message.id}`);
          return Promise.resolve();
        },
      },
      tasks: [{ name: 'quotidien', cron: '0 21 * * *', run: () => Promise.resolve() }],
      start: () => Promise.reject(new Error('init')),
      stop: () => {
        stopped = true;
        return Promise.resolve();
      },
    });
    bot.register({
      ...recorder('sain', received),
      tasks: [{ name: 'matin', cron: '30 7 * * *', run: () => Promise.resolve() }],
    });
    await bot.start();

    client.emitMessage(fakeMessage({ id: '5' }));
    await flush();

    expect(received).toEqual(['sain:5']);
    expect(scheduler.jobs.map((j) => j.name)).toEqual(['sain:matin']);
    expect(logger.byLevel('error')[0]).toMatchObject({
      message: 'module cassé désactivé',
      context: { module: 'cassé', error: 'Error' },
    });
    expect(client.calls.at(-1)).toBe('login');
    expect(bot.disabledModules()).toEqual([{ name: 'cassé', code: 'erreur' }]);

    await bot.stop();
    expect(stopped).toBe(false);
  });

  it('refuse un nom de module en double', () => {
    const { bot } = setup();
    bot.register({ name: 'contact' });
    expect(() => {
      bot.register({ name: 'contact' });
    }).toThrow('Module déjà enregistré : contact');
  });

  it('refuse register() après start()', async () => {
    const { bot } = setup();
    await bot.start();
    expect(() => {
      bot.register({ name: 'tard' });
    }).toThrow();
  });

  it('journalise « prêt » sans module, puis prévient les modules qui écoutent ready', async () => {
    const { client, bot, logger } = setup();
    let ready = 0;
    bot.register({
      name: 'a',
      events: {
        ready: () => {
          ready += 1;
          return Promise.resolve();
        },
      },
    });
    await bot.start();
    client.emitReady();
    await flush();

    expect(logger.byLevel('info').map((e) => e.message)).toContain('prêt');
    expect(ready).toBe(1);
  });

  it('propage une erreur de connexion', async () => {
    const { client, bot } = setup();
    client.loginError = new Error('An invalid token was provided.');
    await expect(bot.start()).rejects.toThrow('invalid token');
  });
});
