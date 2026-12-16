import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiConfig } from './config.js';
import { buildApp } from './server.js';

export * from './config.js';
export * from './context.js';
export * from './serialize.js';
export * from './server.js';
export * from './sse.js';

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const argvPath = realpathSync(path.resolve(process.argv[1]));
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    return argvPath === modulePath;
  } catch {
    return false;
  }
}

export async function startServer(): Promise<void> {
  const config = loadApiConfig();
  const app = await buildApp({
    config,
    runMigrationsOnStart: true,
    enablePoller: true,
    logger: true,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down FiberPay API server');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({
    host: config.host,
    port: config.port,
  });

  const assets = app.ctx.ckbPayoutClient.assetRegistry.list().map((a) => a.symbol);
  app.log.info(
    {
      host: config.host,
      port: config.port,
      network: config.ckbNetwork,
      currency: config.fiberCurrency,
      assets,
      offRampMode: app.ctx.offRampGateway.executionMode,
    },
    'FiberPay API server listening',
  );
}

if (isMainModule()) {
  startServer().catch((err) => {
    console.error('[api] fatal startup error:', err);
    process.exit(1);
  });
}
