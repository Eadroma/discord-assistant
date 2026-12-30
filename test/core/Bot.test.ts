import { MessageFlags, SlashCommandBuilder, type Message } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config.js';
import {
  Bot,
  BUTTON_FAILED,
  BUTTON_FORBIDDEN,
  COMMAND_FAILED,
  COMMAND_FORBIDDEN,
  type BotDeps,
} from '../../src/core/Bot.js';
import type { Module, ModuleButtons, SlashCommand } from '../../src/core/Module.js';
import {
  asButton,
  asInteraction,
  FakeClient,
  fakeButtonInteraction,
  fakeCommandInteraction,
  fakeMessage,
} from '../doubles/FakeClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';
import { DailyBriefing } from '../../src/modules/DailyBriefing.js';
import { FakeScheduler } from '../doubles/FakeScheduler.js';

const TOKEN = 'fake-token-for-tests';

/** Ids factices (forme de snowflake), jamais des ids réels. */
const OWNER_ID = '100000000000000001';
const OTHER_ID = '100000000000000002';
const GUILD_ID = '200000000000000001';

function setup(extra: Pick<BotDeps, 'ownerUserId' | 'guildId'> = {}) {
  const client = new FakeClient();
  const scheduler = new FakeScheduler();
  const logger = new FakeLogger();
  const bot = new Bot({ client, scheduler, logger, token: TOKEN, ...extra });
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

/** Commande qui note ses appels dans `calls` (`<nom>:<id de l'auteur>`). */
function command(name: string, calls: string[], execute?: SlashCommand['execute']): SlashCommand {
  return {
    data: new SlashCommandBuilder().setName(name).setDescription(`commande ${name}`),
    execute:
      execute ??
      ((interaction) => {
        calls.push(`${name}:${interaction.user.id}`);
        return Promise.resolve();
      }),
  };
}

const withCommands = () => setup({ ownerUserId: OWNER_ID, guildId: GUILD_ID });

const ephemeral = (content: string) => ({
  content,
  flags: MessageFlags.Ephemeral,
  allowedMentions: { parse: [] },
});

describe('Bot : commandes slash', () => {
  it('route la commande du propriétaire vers le bon module', async () => {
    const { client, bot } = withCommands();
    const calls: string[] = [];
    bot.register({ name: 'a', commands: [command('pr', calls)] });
    bot.register({ name: 'b', commands: [command('agenda', calls)] });
    await bot.start();

    expect(client.interactionListeners).toHaveLength(1);
    const interaction = fakeCommandInteraction({ commandName: 'agenda', userId: OWNER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(calls).toEqual([`agenda:${OWNER_ID}`]);
  });

  it('répond « Commande réservée » à un autre utilisateur, sans appeler le module', async () => {
    const { client, bot, logger } = withCommands();
    const calls: string[] = [];
    bot.register({ name: 'a', commands: [command('pr', calls)] });
    await bot.start();

    const interaction = fakeCommandInteraction({ commandName: 'pr', userId: OTHER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(calls).toEqual([]);
    expect(interaction.replies).toEqual([ephemeral(COMMAND_FORBIDDEN)]);
    expect(COMMAND_FORBIDDEN).toBe('Commande réservée');
    expect(logger.byLevel('warn')[0]?.context).toEqual({ command: 'pr' });
    expect(JSON.stringify(logger.entries)).not.toContain(OTHER_ID);
  });

  it('refuse /today à un autre utilisateur sans lire aucune source du briefing', async () => {
    const { client, bot } = withCommands();
    const github = new FakePullRequestClient();
    const messenger = new FakeMessenger();
    bot.register(
      new DailyBriefing({
        calendar: undefined,
        github,
        messenger,
        counters: { sum: () => Promise.resolve({}) },
        sites: false,
        contacts: false,
        commandsEnabled: true,
        logger: new FakeLogger(),
        timezone: 'Europe/Paris',
        cron: '0 9 * * *',
      }),
    );
    await bot.start();

    const interaction = fakeCommandInteraction({ commandName: 'today', userId: OTHER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(github.calls).toEqual([]);
    expect(messenger.sent).toEqual([]);
    expect(interaction.replies).toEqual([ephemeral(COMMAND_FORBIDDEN)]);
  });

  it('répond par un message générique à une erreur, journalisée par module et code seulement', async () => {
    const { client, bot, logger } = withCommands();
    const failure = Object.assign(new Error('détail interne secret'), { code: 'E_TEST' });
    bot.register({ name: 'a', commands: [command('pr', [], () => Promise.reject(failure))] });
    await bot.start();

    const interaction = fakeCommandInteraction({ commandName: 'pr', userId: OWNER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(interaction.replies).toEqual([ephemeral(COMMAND_FAILED)]);
    expect(logger.byLevel('error')).toEqual([
      expect.objectContaining({
        message: 'échec de la commande',
        context: { module: 'a', command: 'pr', code: 'E_TEST' },
      }),
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain('détail interne');
    expect(JSON.stringify(interaction.replies)).not.toContain('détail interne');
  });

  it('isole une exception synchrone et une erreur sans code (« erreur »)', async () => {
    const { client, bot, logger } = withCommands();
    bot.register({
      name: 'a',
      commands: [
        command('pr', [], () => {
          throw new Error('sync');
        }),
      ],
    });
    await bot.start();

    const interaction = fakeCommandInteraction({ commandName: 'pr', userId: OWNER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(interaction.replies).toEqual([ephemeral(COMMAND_FAILED)]);
    expect(logger.byLevel('error')[0]?.context).toEqual({
      module: 'a',
      command: 'pr',
      code: 'erreur',
    });
  });

  it('répond par followUp si le module avait déjà différé sa réponse', async () => {
    const { client, bot } = withCommands();
    bot.register({
      name: 'a',
      commands: [
        command('pr', [], async (interaction) => {
          await interaction.deferReply();
          throw new Error('après defer');
        }),
      ],
    });
    await bot.start();

    const interaction = fakeCommandInteraction({ commandName: 'pr', userId: OWNER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(interaction.replies).toEqual([]);
    expect(interaction.followUps).toEqual([ephemeral(COMMAND_FAILED)]);
  });

  it("journalise l'échec de la réponse elle-même sans faire tomber le bot", async () => {
    const { client, bot, logger } = withCommands();
    bot.register({ name: 'a', commands: [command('pr', [])] });
    await bot.start();

    const interaction = fakeCommandInteraction({ commandName: 'pr', userId: OTHER_ID });
    interaction.replyError = new Error('Unknown interaction');
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(logger.byLevel('error')[0]).toMatchObject({
      message: 'échec de la réponse à une commande',
      context: { command: 'pr', error: 'Error' },
    });
  });

  it("ignore une interaction qui n'est pas une commande slash", async () => {
    const { client, bot } = withCommands();
    const calls: string[] = [];
    bot.register({ name: 'a', commands: [command('pr', calls)] });
    await bot.start();

    const interaction = fakeCommandInteraction({
      commandName: 'pr',
      userId: OTHER_ID,
      chatInput: false,
    });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(calls).toEqual([]);
    expect(interaction.replies).toEqual([]);
  });

  it('refuse au register une commande dont le nom existe déjà, dans un autre module ou le même', () => {
    const { bot } = withCommands();
    bot.register({ name: 'a', commands: [command('pr', [])] });

    expect(() => {
      bot.register({ name: 'b', commands: [command('pr', [])] });
    }).toThrow('Commande déjà enregistrée : pr');
    expect(() => {
      bot.register({ name: 'c', commands: [command('x', []), command('x', [])] });
    }).toThrow('Commande déjà enregistrée : x');
    // Les modules refusés ne sont pas gardés : leurs noms restent libres.
    bot.register({ name: 'b', commands: [command('x', [])] });
  });

  it('enregistre toutes les commandes en un seul appel, sur le serveur, après clientReady', async () => {
    const { client, bot, logger } = withCommands();
    bot.register({ name: 'a', commands: [command('pr', [])] });
    bot.register({ name: 'b', commands: [command('agenda', []), command('recap', [])] });
    await bot.start();

    expect(client.application?.setCalls).toEqual([]);
    client.emitReady();
    await flush();

    const calls = client.application?.setCalls ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.guildId).toBe(GUILD_ID);
    expect(calls[0]?.commands.map((c) => c.name)).toEqual(['pr', 'agenda', 'recap']);
    expect(calls[0]?.commands[0]).toMatchObject({ name: 'pr', description: 'commande pr' });
    expect(logger.byLevel('info').map((e) => e.message)).toContain('commandes enregistrées');
  });

  it("n'enregistre ni ne route les commandes d'un module dont start() a échoué", async () => {
    const { client, bot } = withCommands();
    const calls: string[] = [];
    bot.register({
      name: 'cassé',
      commands: [command('pr', calls)],
      start: () => Promise.reject(new Error('init')),
    });
    bot.register({ name: 'sain', commands: [command('agenda', calls)] });
    await bot.start();
    client.emitReady();

    const interaction = fakeCommandInteraction({ commandName: 'pr', userId: OWNER_ID });
    client.emitInteraction(asInteraction(interaction));
    await flush();

    expect(client.application?.setCalls[0]?.commands.map((c) => c.name)).toEqual(['agenda']);
    expect(calls).toEqual([]);
    expect(interaction.replies).toEqual([ephemeral(COMMAND_FAILED)]);
  });

  it("journalise l'échec de l'enregistrement et continue", async () => {
    const { client, bot, logger } = withCommands();
    let ready = 0;
    bot.register({
      name: 'a',
      commands: [command('pr', [])],
      events: {
        ready: () => {
          ready += 1;
          return Promise.resolve();
        },
      },
    });
    await bot.start();
    if (client.application) client.application.setError = new Error('Missing Access');
    client.emitReady();
    await flush();

    expect(ready).toBe(1);
    expect(logger.byLevel('error')[0]).toMatchObject({
      message: "échec de l'enregistrement des commandes",
      context: { error: 'Error' },
    });
  });

  it("journalise l'absence de client.application au ready", async () => {
    const { client, bot, logger } = withCommands();
    bot.register({ name: 'a', commands: [command('pr', [])] });
    await bot.start();
    client.application = null;
    client.emitReady();
    await flush();

    expect(logger.byLevel('error')[0]?.message).toBe("échec de l'enregistrement des commandes");
  });

  it('lève une ConfigError sans guildId si une commande existe, avant tout start() de module', async () => {
    const { client, bot } = setup({ ownerUserId: OWNER_ID });
    let started = false;
    bot.register({
      name: 'a',
      commands: [command('pr', [])],
      start: () => {
        started = true;
        return Promise.resolve();
      },
    });

    const error: unknown = await bot.start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect(error).toMatchObject({ code: 'DISCORD_GUILD_ID' });
    expect(started).toBe(false);
    expect(client.calls).toEqual([]);
  });

  it('lève une ConfigError sans ownerUserId si une commande existe', async () => {
    const { bot } = setup({ guildId: GUILD_ID });
    bot.register({ name: 'a', commands: [command('pr', [])] });
    await expect(bot.start()).rejects.toMatchObject({ code: 'OWNER_USER_ID' });
  });

  it("sans commande : ni guildId requis, ni écoute d'interactions, ni enregistrement", async () => {
    const { client, bot } = setup();
    bot.register({ name: 'a' });
    await bot.start();
    client.emitReady();
    await flush();

    expect(client.interactionListeners).toHaveLength(0);
    expect(client.application?.setCalls).toEqual([]);
  });
});

describe('Bot : boutons', () => {
  /** Suite du customId : ne doit jamais apparaître dans le journal. */
  const REST = '2025-12-31:suite-privee';

  /** Module à boutons ; par défaut, `handle` note le préfixe et le customId reçus. */
  function buttons(prefix: string, calls: string[], handle?: ModuleButtons['handle']): Module {
    return {
      name: `module-${prefix}`,
      buttons: {
        prefix,
        handle:
          handle ??
          (async (interaction) => {
            await interaction.deferUpdate();
            calls.push(`${prefix}<${interaction.customId}`);
          }),
      },
    };
  }

  async function click(client: FakeClient, customId: string, userId = OWNER_ID, error?: Error) {
    const interaction = fakeButtonInteraction({ customId, userId });
    interaction.replyError = error;
    client.emitInteraction(asButton(interaction));
    await flush();
    return interaction;
  }

  it('route le clic du propriétaire vers le module du préfixe, sans DISCORD_GUILD_ID', async () => {
    const { client, bot, logger } = setup({ ownerUserId: OWNER_ID });
    const calls: string[] = [];
    bot.register(buttons('jour', calls));
    // Un préfixe qui commence comme un autre ne prend pas ses clics.
    bot.register(buttons('jour-2', calls));
    await bot.start();
    expect(client.interactionListeners).toHaveLength(1);

    const interaction = await click(client, `jour-2:${REST}`);

    expect(calls).toEqual([`jour-2<jour-2:${REST}`]);
    expect(interaction.deferred).toBe(true);
    expect(interaction.replies).toEqual([]);
    expect(interaction.followUps).toEqual([]);
    expect(JSON.stringify(logger.entries)).not.toContain(REST);
  });

  it.each([`jour:${REST}`, `inconnu:${REST}`, REST])(
    'refuse le clic d’un autre utilisateur sans appeler le module (%s)',
    async (customId) => {
      const { client, bot, logger } = withCommands();
      const calls: string[] = [];
      bot.register(buttons('jour', calls));
      await bot.start();

      const interaction = await click(client, customId, OTHER_ID);

      expect(calls).toEqual([]);
      expect(interaction.replies).toEqual([ephemeral(BUTTON_FORBIDDEN)]);
      expect(BUTTON_FORBIDDEN).toBe('Réservé au propriétaire du bot.');
      expect(JSON.stringify(logger.entries)).not.toContain(OTHER_ID);
      expect(JSON.stringify(logger.entries)).not.toContain('suite-privee');
    },
  );

  it.each([
    ['préfixe inconnu', `inconnu:${REST}`, 'inconnu'],
    ['sans séparateur', 'jour', 'invalide'],
    ['préfixe mal formé', `Jour privé:${REST}`, 'invalide'],
    ['préfixe vide', `:${REST}`, 'invalide'],
  ])('répond par un message générique : %s', async (_label, customId, prefix) => {
    const { client, bot, logger } = withCommands();
    const calls: string[] = [];
    bot.register(buttons('jour', calls));
    await bot.start();

    const interaction = await click(client, customId);

    expect(calls).toEqual([]);
    expect(interaction.replies).toEqual([ephemeral(BUTTON_FAILED)]);
    expect(logger.byLevel('warn')).toEqual([
      expect.objectContaining({ message: 'bouton inconnu', context: { prefix } }),
    ]);
  });

  it('erreur du module : réponse générique, journal avec module et code seulement', async () => {
    const { client, bot, logger } = withCommands();
    const failure = Object.assign(new Error('détail interne secret'), { code: 'E_TEST' });
    bot.register(buttons('jour', [], () => Promise.reject(failure)));
    await bot.start();

    const interaction = await click(client, `jour:${REST}`);

    expect(interaction.replies).toEqual([ephemeral(BUTTON_FAILED)]);
    expect(logger.byLevel('error')).toEqual([
      expect.objectContaining({
        message: 'échec du bouton',
        context: { module: 'module-jour', code: 'E_TEST' },
      }),
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain('détail interne');
    expect(JSON.stringify(logger.entries)).not.toContain(REST);
  });

  it('erreur après deferUpdate : la réponse générique part en followUp', async () => {
    const { client, bot } = withCommands();
    bot.register(
      buttons('jour', [], async (interaction) => {
        await interaction.deferUpdate();
        throw new Error('après defer');
      }),
    );
    await bot.start();

    const interaction = await click(client, `jour:${REST}`);

    expect(interaction.replies).toEqual([]);
    expect(interaction.followUps).toEqual([ephemeral(BUTTON_FAILED)]);
  });

  it('deferUpdate trop tardif (plus de 3 s) : erreurs journalisées par code, le bot continue', async () => {
    const { client, bot, logger } = withCommands();
    const calls: string[] = [];
    const reading: { finish?: () => void } = {};
    const slowRead = new Promise<void>((resolve) => {
      reading.finish = resolve;
    });
    bot.register(
      buttons('lent', [], async (interaction) => {
        await slowRead;
        await interaction.deferUpdate();
      }),
    );
    bot.register(buttons('jour', calls));
    await bot.start();

    // Passé 3 s, Discord répond « Unknown interaction » à deferUpdate comme à reply.
    const expired = Object.assign(new Error('Unknown interaction'), { code: 10062 });
    const late = await click(client, `lent:${REST}`, OWNER_ID, expired);
    // Le Bot ne répond pas à la place du module, et le module lent ne bloque pas les autres clics.
    expect(late.deferred).toBe(false);
    await click(client, `jour:${REST}`);
    expect(calls).toHaveLength(1);
    expect(logger.byLevel('error')).toEqual([]);

    reading.finish?.();
    await flush();
    expect(late.replies).toEqual([]);
    expect(logger.byLevel('error')).toEqual([
      expect.objectContaining({
        message: 'échec du bouton',
        context: { module: 'module-lent', code: '10062' },
      }),
      expect.objectContaining({
        message: 'échec de la réponse à un clic',
        context: { prefix: 'lent', error: 'Error [10062]' },
      }),
    ]);

    await click(client, `jour:${REST}`);
    expect(calls).toHaveLength(2);
  });

  it('un module avec commande et boutons reçoit les deux', async () => {
    const { client, bot } = withCommands();
    const calls: string[] = [];
    bot.register({ ...buttons('jour', calls), commands: [command('pr', calls)] });
    await bot.start();

    const slash = fakeCommandInteraction({ commandName: 'pr', userId: OWNER_ID });
    client.emitInteraction(asInteraction(slash));
    await click(client, `jour:${REST}`);

    expect(calls).toEqual([`pr:${OWNER_ID}`, `jour<jour:${REST}`]);
  });

  it("ne route pas les boutons d'un module dont start() a échoué", async () => {
    const { client, bot } = withCommands();
    const calls: string[] = [];
    bot.register({ ...buttons('jour', calls), start: () => Promise.reject(new Error('non')) });
    bot.register(buttons('autre', calls));
    await bot.start();

    const interaction = await click(client, `jour:${REST}`);

    expect(calls).toEqual([]);
    expect(interaction.replies).toEqual([ephemeral(BUTTON_FAILED)]);
  });

  it('refuse au register un préfixe en double ou mal formé', () => {
    const { bot } = withCommands();
    bot.register(buttons('jour', []));
    expect(() => {
      bot.register({ ...buttons('jour', []), name: 'autre' });
    }).toThrow('Préfixe de bouton déjà enregistré : jour');
    for (const prefix of ['', 'a:b', 'Jour', 'a'.repeat(33)]) {
      expect(() => {
        bot.register(buttons(prefix, []));
      }).toThrow('Préfixe de bouton invalide');
    }
  });

  it('lève une ConfigError sans ownerUserId si un module a des boutons', async () => {
    const { bot } = setup();
    bot.register(buttons('jour', []));
    await expect(bot.start()).rejects.toMatchObject({ code: 'OWNER_USER_ID' });
  });
});
