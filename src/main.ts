import { Client, GatewayIntentBits } from 'discord.js';
import { loadConfig, type Env } from './config.js';
import { Bot } from './core/Bot.js';
import { ConsoleLogger, describeError, type Logger } from './core/Logger.js';
import { ContactNotifier } from './modules/ContactNotifier.js';
import { DiscordOwnerMessenger } from './services/OwnerMessenger.js';
import { CronScheduler } from './services/Scheduler.js';

/**
 * Racine de composition : config → services → Bot → modules → start().
 * Seul fichier qui instancie des implémentations concrètes de services.
 */
export async function main(env: Env, logger: Logger = new ConsoleLogger()): Promise<Bot> {
  const config = loadConfig(env, logger.child('config'));

  const client = new Client({
    // Le strict nécessaire : serveurs, messages des salons, et leur contenu (intent privilégié).
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { parse: [] },
  });
  const scheduler = new CronScheduler({
    timezone: config.timezone,
    logger: logger.child('scheduler'),
  });
  const bot = new Bot({
    client,
    scheduler,
    logger: logger.child('bot'),
    token: config.discordToken,
  });

  // Modules : une ligne par fonctionnalité active, par exemple
  //   const messenger = new DiscordOwnerMessenger({ client, ownerUserId: config.ownerUserId });
  //   if (config.github) bot.register(new GitHubRecap({ config: config.github, messenger, ... }));
  const messenger = new DiscordOwnerMessenger({ client, ownerUserId: config.ownerUserId });
  if (config.contact) {
    bot.register(
      new ContactNotifier({
        messenger,
        config: config.contact,
        timezone: config.timezone,
        logger: logger.child('contact'),
      }),
    );
  }

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    logger.info('arrêt demandé', { signal });
    bot.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error("échec de l'arrêt", { error: describeError(error) });
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  try {
    await bot.start();
  } catch (error) {
    await bot.stop();
    throw error;
  }
  return bot;
}
