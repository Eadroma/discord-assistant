import { Client, GatewayIntentBits } from 'discord.js';
import { loadConfig, type Config, type Env } from './config.js';
import { Bot } from './core/Bot.js';
import { ConsoleLogger, describeError, type Logger } from './core/Logger.js';
import { BotHealth } from './modules/BotHealth.js';
import { CalendarRecap } from './modules/CalendarRecap.js';
import { ContactNotifier, type ContactHistory } from './modules/ContactNotifier.js';
import { GitHubRecap } from './modules/GitHubRecap.js';
import { GoogleCalendarClient } from './services/CalendarClient.js';
import { GitHubRestClient } from './services/GitHubClient.js';
import { DiscordOwnerMessenger, type OwnerMessenger } from './services/OwnerMessenger.js';
import { CronScheduler } from './services/Scheduler.js';
import { JsonFileStateStore } from './services/StateStore.js';

/**
 * Intents Discord du client : le strict nécessaire pour les modules actifs. Guilds toujours ;
 * GuildMessages et MessageContent (privilégié, donne le texte de tous les salons visibles)
 * seulement si le module contact est configuré.
 */
export function intentsFor(config: Pick<Config, 'contact'>): GatewayIntentBits[] {
  const intents = [GatewayIntentBits.Guilds];
  if (config.contact) {
    intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  }
  return intents;
}

/** Ce que l'historique du salon de contact utilise du client discord.js (que `Client` satisfait). */
export type ChannelsClient = Pick<Client, 'channels'>;

/** Module contact si sa section de config existe, sinon `undefined` (module non enregistré). */
export function contactModule(
  config: Pick<Config, 'contact' | 'timezone' | 'stateDir'>,
  messenger: OwnerMessenger,
  logger: Logger,
  client: ChannelsClient,
): ContactNotifier | undefined {
  if (!config.contact) return undefined;
  return new ContactNotifier({
    messenger,
    config: config.contact,
    timezone: config.timezone,
    logger: logger.child('contact'),
    state: new JsonFileStateStore({ dir: config.stateDir, logger: logger.child('state') }),
    history: channelHistory(client, config.contact.channelId),
  });
}

/** Module récap GitHub si sa section de config existe, sinon `undefined` (module non enregistré). */
export function githubModule(
  config: Pick<Config, 'github'>,
  messenger: OwnerMessenger,
  logger: Logger,
): GitHubRecap | undefined {
  if (!config.github) return undefined;
  return new GitHubRecap({
    github: new GitHubRestClient({
      username: config.github.username,
      token: config.github.token,
      logger: logger.child('github'),
    }),
    messenger,
    config: config.github,
    logger: logger.child('github-recap'),
  });
}

/** Module agenda si sa section de config existe. Ne lit pas la clé : elle est lue à chaque récap. */
export function calendarModule(
  config: Pick<Config, 'calendar' | 'timezone'>,
  messenger: OwnerMessenger,
  logger: Logger,
): CalendarRecap | undefined {
  if (!config.calendar) return undefined;
  return new CalendarRecap({
    calendar: GoogleCalendarClient.fromServiceAccount(config.calendar),
    messenger,
    config: { cron: config.calendar.cron, timezone: config.timezone },
    logger: logger.child('calendar'),
  });
}

/** Historique du seul salon `channelId` : aucun autre salon n'est relu. */
export function channelHistory(client: ChannelsClient, channelId: string): ContactHistory {
  return {
    fetch: async ({ after, limit }) => {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased()) {
        throw Object.assign(new Error('salon de contact introuvable ou non textuel'), {
          code: 'salon-invalide',
        });
      }
      const messages = await channel.messages.fetch(
        after === undefined ? { limit } : { after, limit },
      );
      return [...messages.values()];
    },
  };
}

/**
 * Racine de composition : config → services → Bot → modules → start().
 * Seul fichier qui instancie des implémentations concrètes de services.
 */
export async function main(env: Env, logger: Logger = new ConsoleLogger()): Promise<Bot> {
  const config = loadConfig(env, logger.child('config'));

  const client = new Client({
    intents: intentsFor(config),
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

  // Modules : une ligne par fonctionnalité active (enregistrée seulement si configurée).
  const messenger = new DiscordOwnerMessenger({ client, ownerUserId: config.ownerUserId });
  const contact = contactModule(config, messenger, logger, client);
  if (contact) bot.register(contact);
  const github = githubModule(config, messenger, logger);
  if (github) bot.register(github);
  const calendar = calendarModule(config, messenger, logger);
  if (calendar) bot.register(calendar);
  bot.register(
    new BotHealth({
      messenger,
      disabledModules: () => bot.disabledModules(),
      incomplete: config.incomplete,
      logger: logger.child('health'),
    }),
  );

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
