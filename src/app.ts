import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import authRoutes from './routes/auth.js';
import trackRoutes from './routes/tracks.js';
import employeeRoutes from './routes/employees.js';
import studentRoutes from './routes/students.js';
import profileRoutes from './routes/profile.js';
import courseRoutes from './routes/courses.js';
import batchRoutes from './routes/batches.js';
import scheduleRoutes from './routes/schedule.js';
import sessionRoutes from './routes/sessions.js';
import noticeRoutes from './routes/notices.js';
import materialRoutes from './routes/materials.js';
import notificationRoutes from './routes/notifications.js';
import uploadRoutes from './routes/uploads.js';
import dashboardRoutes from './routes/dashboard.js';
import adminRoutes from './routes/admin.js';
import settingsRoutes from './routes/settings.js';
import auditRoutes from './routes/audit.js';
import { AppError, errorHandler } from './utils/errors.js';
import { verifyPostgresConnection } from './lib/prisma.js';
import { getAllowedOrigins, isOriginAllowed } from './services/socket.js';
import { runCronTick } from './services/cron.js';

export function createApp() {
  const app = express();
  const allowedOrigins = getAllowedOrigins();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  app.use(
    cors({
      origin: (origin, cb) => {
        if (isOriginAllowed(origin, allowedOrigins)) return cb(null, true);
        return cb(new AppError(403, 'CORS_FORBIDDEN', 'Origin not allowed by CORS'));
      },
      credentials: true,
    }),
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  app.get('/api/health', async (_req, res) => {
    try {
      await verifyPostgresConnection();
      return res.json({ status: 'ok', timezone: 'Asia/Kolkata', db: 'connected', engine: 'postgresql' });
    } catch {
      return res.status(503).json({ status: 'waking', timezone: 'Asia/Kolkata', db: 'connecting', engine: 'postgresql' });
    }
  });

  // External scheduler hook for sleeping free-tier instances (e.g., cron-job.org every minute)
  app.post('/api/internal/cron/tick', async (req, res, next) => {
    try {
      const secret = process.env.CRON_SECRET;
      if (!secret) {
        return res.status(503).json({ error: { code: 'CRON_SECRET_UNCONFIGURED', message: 'CRON_SECRET is not set' } });
      }
      const headerSecret =
        (typeof req.headers['x-cron-secret'] === 'string' && req.headers['x-cron-secret']) ||
        (typeof req.headers.authorization === 'string' && req.headers.authorization.replace(/^Bearer\s+/i, ''));
      if (headerSecret !== secret) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid cron secret' } });
      }
      const result = await runCronTick();
      return res.json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/tracks', trackRoutes);
  app.use('/api/employees', employeeRoutes);
  app.use('/api/users', employeeRoutes);
  app.use('/api/students', studentRoutes);
  app.use('/api/profile', profileRoutes);
  app.use('/api', courseRoutes);
  app.use('/api/batches', batchRoutes);
  app.use('/api/schedule', scheduleRoutes);
  app.use('/api/sessions', sessionRoutes);
  app.use('/api/notices', noticeRoutes);
  app.use('/api/materials', materialRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api', dashboardRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/audit-logs', auditRoutes);

  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Endpoint not found',
      },
    });
  });

  app.use(errorHandler);

  return app;
}
