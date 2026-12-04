import { Router } from 'express';
import { Role } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { STORAGE_PROVIDER } from '../services/storage.js';
import { formatIst } from '../utils/time.js';

const router = Router();
router.use(authenticate, requireRoles(Role.ADMIN));

router.get('/usage', async (_req, res, next) => {
  try {
    const todayKey = formatIst(new Date(), 'yyyy-MM-dd');
    const [
      usersCount,
      studentsCount,
      batchesCount,
      materialsAgg,
      emailsToday,
    ] = await Promise.all([
      prisma.user.count({ where: { deletedAt: null } }),
      prisma.user.count({ where: { deletedAt: null, role: Role.STUDENT } }),
      prisma.batch.count(),
      prisma.studyMaterial.aggregate({
        where: { deletedAt: null },
        _count: { id: true },
        _sum: { fileSize: true },
      }),
      prisma.emailDispatchLog.count({ where: { dateKey: todayKey, status: 'SENT' } }),
    ]);

    let dbSizeMb: number | null = null;
    try {
      const rows = await prisma.$queryRaw<Array<{ mb: number | string | null }>>`
        SELECT ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS mb
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
      `;
      if (rows?.[0]?.mb !== undefined && rows[0].mb !== null) {
        dbSizeMb = Number(rows[0].mb);
      }
    } catch {
      dbSizeMb = null;
    }

    const emailDailyLimit = Number(process.env.EMAIL_DAILY_LIMIT || 100);
    return res.json({
      usersCount,
      studentsCount,
      batchesCount,
      uploadsCount: materialsAgg._count.id,
      totalUploadMb: Number((((materialsAgg._sum.fileSize || 0) as number) / (1024 * 1024)).toFixed(2)),
      emailsToday,
      emailDailyLimit,
      emailCapRemaining: Math.max(0, emailDailyLimit - emailsToday),
      dbSizeMb,
      storageProvider: STORAGE_PROVIDER,
      demoMode: process.env.DEMO_MODE !== 'false' && process.env.NODE_ENV !== 'production',
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/demo-data', async (req, res, next) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const auditLogs = await tx.auditLog.deleteMany({ where: { isDemo: true } });
      const notifications = await tx.notification.deleteMany({ where: { isDemo: true } });
      const materials = await tx.studyMaterial.deleteMany({ where: { isDemo: true } });
      const notices = await tx.notice.deleteMany({ where: { isDemo: true } });
      const progress = await tx.batchTopicProgress.deleteMany({
        where: { OR: [{ batch: { isDemo: true } }, { session: { isDemo: true } }] },
      });
      const screenshots = await tx.sessionScreenshot.deleteMany({
        where: { session: { isDemo: true } },
      });
      const sessions = await tx.session.deleteMany({ where: { isDemo: true } });
      const scheduledClasses = await tx.scheduledClass.deleteMany({ where: { isDemo: true } });
      const students = await tx.studentProfile.deleteMany({ where: { isDemo: true } });
      const trainerHistory = await tx.batchTrainerHistory.deleteMany({
        where: { batch: { isDemo: true } },
      });
      const schedules = await tx.batchSchedule.deleteMany({
        where: { batch: { isDemo: true } },
      });
      const batches = await tx.batch.deleteMany({ where: { isDemo: true } });
      const topics = await tx.topic.deleteMany({ where: { isDemo: true } });
      const modules = await tx.module.deleteMany({ where: { isDemo: true } });
      const courses = await tx.course.deleteMany({ where: { isDemo: true } });
      const userTracks = await tx.userTrack.deleteMany({
        where: { user: { isDemo: true, id: { not: req.user!.id } } },
      });
      const deletedUsers = await tx.user.deleteMany({
        where: { isDemo: true, id: { not: req.user!.id } },
      });
      const tracks = await tx.track.deleteMany({
        where: { isDemo: true, courses: { none: {} }, userTracks: { none: {} } },
      });

      return {
        auditLogs: auditLogs.count,
        notifications: notifications.count,
        materials: materials.count,
        notices: notices.count,
        progress: progress.count,
        screenshots: screenshots.count,
        sessions: sessions.count,
        scheduledClasses: scheduledClasses.count,
        students: students.count,
        trainerHistory: trainerHistory.count,
        schedules: schedules.count,
        batches: batches.count,
        topics: topics.count,
        modules: modules.count,
        courses: courses.count,
        userTracks: userTracks.count,
        tracks: tracks.count,
        users: deletedUsers.count,
      };
    });

    return res.json({
      message: 'All demo records (other than your active session user) have been removed.',
      deleted: result,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
