import 'dotenv/config';
import http from 'http';
import { createApp } from './app.js';
import { initSocket } from './services/socket.js';
import { startReminderCron } from './services/cron.js';
import { assertStorageReadyForProd } from './services/storage.js';
import { closeDbConnections } from './lib/prisma.js';
import { logger } from './utils/logger.js';

process.setMaxListeners(20);
assertStorageReadyForProd();

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';

const app = createApp();
const server = http.createServer(app);

initSocket(server);
const cronTask = startReminderCron();

server.listen(PORT, HOST, () => {
  logger.info({ port: PORT, host: HOST }, 'Master Academy Portal API listening');
});

async function shutdown(signal: string) {
  logger.info({ signal }, 'Graceful shutdown initiated');
  cronTask.stop();
  server.close(async () => {
    await closeDbConnections();
    process.exit(0);
  });
  setTimeout(async () => {
    await closeDbConnections().catch(() => {});
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
