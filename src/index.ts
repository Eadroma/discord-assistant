import { describeError, ConsoleLogger } from './core/Logger.js';
import { main } from './main.js';

const logger = new ConsoleLogger();

process.on('unhandledRejection', (reason) => {
  logger.error('promesse rejetée non gérée', { error: describeError(reason) });
});

main(process.env, logger).catch((error: unknown) => {
  logger.error('démarrage impossible', { error: describeError(error) });
  process.exitCode = 1;
});
