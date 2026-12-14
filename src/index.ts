import { loadConfig, loadDotEnv } from './config.js';
import { Logger } from './logger.js';
import { Gateway } from './server/gateway.js';

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = new Logger(config.logLevel);
  const gateway = new Gateway(config, logger);

  await gateway.start();

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      logger.warn('second shutdown signal received, forcing exit', { signal });
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    shuttingDown = true;
    logger.info('shutdown signal received', { signal });

    try {
      await gateway.stop();
      process.exit(0);
    } catch (error) {
      logger.error('gateway shutdown failed', { errorName: errorName(error) });
      process.exit(1);
    }
  };

  process.on('SIGINT', (signal) => {
    void shutdown(signal);
  });
  process.on('SIGTERM', (signal) => {
    void shutdown(signal);
  });
}

void main().catch((error: unknown) => {
  const logger = new Logger('error');
  logger.error('gateway startup failed', { errorName: errorName(error) });
  process.exit(1);
});