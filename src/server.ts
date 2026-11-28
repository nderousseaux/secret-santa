import { loadConfig } from './config.js';
import { buildApp } from './app.js';

/**
 * Entry point: load (and validate) the environment, build the app, and listen.
 *
 * All fatal config errors are thrown here, before the server binds, so a bad
 * .env fails fast with a readable message instead of starting half-configured.
 */
async function main(): Promise<void> {
  const cfg = loadConfig();
  const app = await buildApp(cfg);

  await app.listen({ port: cfg.PORT, host: '0.0.0.0' });

  // Graceful shutdown on SIGINT/SIGTERM (Docker stop).
  const shutdown = (signal: string): void => {
    app.log.info(`reçu ${signal}, fermeture propre`);
    void app.close().then(() => process.exit(0)).catch((err) => {
      app.log.error({ err: err?.message }, 'erreur lors de la fermeture');
      process.exit(1);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  app.log.info(
    { dryRun: cfg.MAIL_DRY_RUN, locked: !!cfg.ACCESS_PASSWORD },
    'Secret Santa démarré',
  );
}

main().catch((err) => {
  // A thrown config error carries a helpful multi-line message.
  if (err instanceof Error) {
    console.error(err.message);
  } else {
    console.error(err);
  }
  process.exit(1);
});
