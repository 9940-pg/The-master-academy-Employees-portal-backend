import { Router } from 'express';
import { NotificationType, Prisma, Role, SessionStatus } from '@prisma/client';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { formatIst, istDateTimeToUtc, normalizeToIstDayUtc } from '../utils/time.js';
import { assertCanAccessBatch, isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';
import { saveUploadedFile, uploadScreenshotsMiddleware } from '../services/storage.js';
import { createNotification, notifyEvent } from '../services/notifications.js';
import {
  buildPrismaFieldSearchOr,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';

const router = Router();
router.use(authenticate, requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER));

const createSessionSchema = z.object({
  batchId: z.string().min(1, 'Batch is required'),
  date: z.string().min(1, 'Date is required'),
  studentsPresent: z.coerce.number().int().min(0, 'Must be 0 or greater').max(5000),
  topicId: z.string().min(1, 'Topic covered is required'),
  scheduledClassId: z.string().optional().nullable(),
  notes: z.string().trim().max(2000).optional(),
});

function buildSessionFilter(req: any): Prisma.SessionWhereInput {
  const { trainerId, batchId, month, trackId, status, search } = req.query;
  const where: Prisma.SessionWhereInput = {};

  const allowedTracks = resolveAllowedTrackFilter(
    req.user,
    typeof trackId === 'string' ? trackId : undefined,
  );
  if (allowedTracks) {
    where.batch = { course: { trackId: { in: allowedTracks } } };
  }

  if (req.user.role === Role.TRAINER) {
    where.trainerId = req.user.id;
  } else if (typeof trainerId === 'string' && trainerId && trainerId !== 'all') {
    where.trainerId = trainerId;
  }

  if (typeof batchId === 'string' && batchId && batchId !== 'all') {
    where.batchId = batchId;
  }

  if (typeof status === 'string' && status !== 'all' && Object.values(SessionStatus).includes(status as SessionStatus)) {
    where.status = status as SessionStatus;
  }

  if (typeof search === 'string' && search.trim()) {
    const parsed = parseSearchQuery(search);
    if (parsed.hasQuery) {
      const searchOr = buildPrismaFieldSearchOr<Prisma.SessionWhereInput>(parsed, (term) => [
        { batch: { name: { contains: term, mode: 'insensitive' } } },
        { batch: { course: { title: { contains: term, mode: 'insensitive' } } } },
        { topic: { title: { contains: term, mode: 'insensitive' } } },
        { trainer: { name: { contains: term, mode: 'insensitive' } } },
        { notes: { contains: term, mode: 'insensitive' } },
      ]);
      if (searchOr.length > 0) {
        where.OR = searchOr;
      }
    }
  }

  if (typeof month === 'string' && /^\d{4}-\d{2}$/.test(month)) {
    const [year, m] = month.split('-').map(Number);
    const startIst = `${year}-${String(m).padStart(2, '0')}-01`;
    const nextMonthYear = m === 12 ? year + 1 : year;
    const nextMonth = m === 12 ? 1 : m + 1;
    const endIst = `${nextMonthYear}-${String(nextMonth).padStart(2, '0')}-01`;
    where.date = {
      gte: istDateTimeToUtc(startIst, '00:00'),
      lt: istDateTimeToUtc(endIst, '00:00'),
    };
  }

  return where;
}

router.get('/', async (req, res, next) => {
  try {
    const where = buildSessionFilter(req);

    const sessions = await prisma.session.findMany({
      where,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      include: {
        trainer: {
          select: { id: true, name: true, email: true, role: true, designation: true, deletedAt: true },
        },
        verifiedBy: {
          select: { id: true, name: true, role: true, designation: true, deletedAt: true },
        },
        batch: {
          include: {
            course: { select: { id: true, title: true, shortName: true, trackId: true } },
          },
        },
        topic: { select: { id: true, title: true, durationMinutes: true } },
        screenshots: true,
      },
    });

    const nowMs = Date.now();
    const formatted = sessions.map((s) => {
      const within48h = nowMs - s.createdAt.getTime() <= 48 * 60 * 60 * 1000;
      const canEdit =
        req.user!.role === Role.ADMIN ||
        (s.trainerId === req.user!.id && s.status !== SessionStatus.VERIFIED && within48h);
      return {
        id: s.id,
        batchId: s.batchId,
        batchName: s.batch.name,
        courseId: s.batch.course.id,
        courseTitle: s.batch.course.title,
        courseShortName: s.batch.course.shortName,
        trackId: s.batch.course.trackId,
        trainerId: s.trainerId,
        trainerName: s.trainer.name,
        trainerLabel: formatPersonLabel(s.trainer),
        scheduledClassId: s.scheduledClassId,
        date: s.date,
        dateInput: formatIst(s.date, 'yyyy-MM-dd'),
        dateIst: formatIst(s.date, 'dd MMM yyyy'),
        shortDateIst: formatIst(s.date, 'dd MMM'),
        studentsPresent: s.studentsPresent,
        topicId: s.topicId,
        topicTitle: s.topic.title,
        notes: s.notes,
        status: s.status,
        canEdit,
        verifiedBy: s.verifiedBy ? formatPersonLabel(s.verifiedBy) : null,
        verifiedAt: s.verifiedAt,
        screenshots: s.screenshots,
        isDemo: s.isDemo,
        createdAt: s.createdAt,
      };
    });

    const parsedSearch = parseSearchQuery(typeof req.query.search === 'string' ? req.query.search : '');
    if (parsedSearch.hasQuery) {
      const ranked = rankSearchResults(formatted, parsedSearch, (s) => [
        { value: s.topicTitle, weight: 3 },
        { value: s.batchName, weight: 2.5 },
        { value: s.courseTitle, weight: 2 },
        { value: s.courseShortName, weight: 1.8 },
        { value: s.trainerName, weight: 1.8 },
        { value: s.notes, weight: 1.2 },
      ]);
      return res.json({
        sessions: ranked.map((r) => ({ ...r.item, matchedTerms: r.matchedTerms })),
      });
    }

    return res.json({ sessions: formatted });
  } catch (err) {
    next(err);
  }
});

router.get(
  '/export',
  requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER),
  async (req, res, next) => {
    try {
      const where = buildSessionFilter(req);
      const sessions = await prisma.session.findMany({
        where,
        orderBy: [{ date: 'desc' }],
        include: {
          trainer: { select: { name: true, role: true, designation: true, deletedAt: true } },
          batch: { include: { course: { select: { title: true } } } },
          topic: { select: { title: true } },
          verifiedBy: { select: { name: true, role: true, designation: true, deletedAt: true } },
        },
      });

      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Sessions');
      sheet.columns = [
        { header: 'Date (IST)', key: 'dateIst', width: 16 },
        { header: 'Trainer', key: 'trainer', width: 28 },
        { header: 'Course', key: 'course', width: 32 },
        { header: 'Batch', key: 'batch', width: 28 },
        { header: 'Topic Covered', key: 'topic', width: 32 },
        { header: 'Students Present', key: 'present', width: 18 },
        { header: 'Status', key: 'status', width: 14 },
        { header: 'Verified By', key: 'verifiedBy', width: 26 },
        { header: 'Notes', key: 'notes', width: 40 },
      ];

      for (const s of sessions) {
        sheet.addRow({
          dateIst: formatIst(s.date, 'dd MMM yyyy'),
          trainer: formatPersonLabel(s.trainer),
          course: s.batch.course.title,
          batch: s.batch.name,
          topic: s.topic.title,
          present: s.studentsPresent,
          status: s.status,
          verifiedBy: s.verifiedBy ? formatPersonLabel(s.verifiedBy) : '-',
          notes: s.notes || '',
        });
      }

      sheet.getRow(1).font = { bold: true };

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="master-academy-sessions-${formatIst(new Date(), 'yyyy-MM-dd')}.xlsx"`,
      );

      await workbook.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  uploadScreenshotsMiddleware.array('screenshots', 5),
  async (req, res, next) => {
    try {
      const parsed = createSessionSchema.parse(req.body);
      const files = (req.files as Express.Multer.File[]) || [];

      if (files.length === 0) {
        throw new AppError(
          400,
          'SCREENSHOT_REQUIRED',
          'Please upload at least one attendance screenshot (JPG, PNG, or WEBP, max 5 MB).',
        );
      }

      const batch = await prisma.batch.findUnique({
        where: { id: parsed.batchId },
        include: { course: true },
      });
      if (!batch) {
        throw new AppError(404, 'NOT_FOUND', 'Batch not found');
      }

      assertCanAccessBatch(req.user!, batch);
      if (isTrainerRole(req.user!) && batch.trainerId && batch.trainerId !== req.user!.id && req.user!.role === Role.TRAINER) {
        throw new AppError(403, 'FORBIDDEN', 'You can only add sessions for your assigned batches.');
      }

      const topic = await prisma.topic.findUnique({
        where: { id: parsed.topicId },
        include: { module: true },
      });
      if (!topic || topic.module.courseId !== batch.courseId) {
        throw new AppError(400, 'INVALID_TOPIC', 'Selected topic does not belong to this batch course.');
      }

      const normalizedDate = normalizeToIstDayUtc(parsed.date);

      const existing = await prisma.session.findUnique({
        where: {
          batchId_date: { batchId: batch.id, date: normalizedDate },
        },
      });
      if (existing) {
        throw new AppError(
          409,
          'DUPLICATE_SESSION',
          'A session has already been logged for this batch on this date.',
        );
      }

      const matchingClass = parsed.scheduledClassId
        ? await prisma.scheduledClass.findUnique({ where: { id: parsed.scheduledClassId } })
        : await prisma.scheduledClass.findFirst({
            where: { batchId: batch.id, date: normalizedDate, status: { not: 'CANCELLED' } },
          });

      const uploadedScreenshots = await Promise.all(
        files.map((file) => saveUploadedFile(file, 'screenshots')),
      );

      const session = await prisma.$transaction(async (tx) => {
        const created = await tx.session.create({
          data: {
            batchId: batch.id,
            trainerId: req.user!.role === Role.ADMIN && batch.trainerId ? batch.trainerId : req.user!.id,
            scheduledClassId: matchingClass?.id ?? null,
            date: normalizedDate,
            studentsPresent: parsed.studentsPresent,
            topicId: topic.id,
            notes: parsed.notes || null,
            status: SessionStatus.SUBMITTED,
            isDemo: batch.isDemo,
            screenshots: {
              create: uploadedScreenshots.map((u) => ({
                url: u.url,
                publicId: u.publicId,
                originalName: u.originalName,
              })),
            },
          },
          include: {
            screenshots: true,
            topic: true,
            batch: { include: { course: true } },
            trainer: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
          },
        });

        await tx.batchTopicProgress.upsert({
          where: { batchId_topicId: { batchId: batch.id, topicId: topic.id } },
          update: { coveredOn: normalizedDate, sessionId: created.id },
          create: { batchId: batch.id, topicId: topic.id, coveredOn: normalizedDate, sessionId: created.id },
        });

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'CREATE_SESSION',
            entity: 'Session',
            entityId: created.id,
            details: { batchId: batch.id, topicId: topic.id, studentsPresent: parsed.studentsPresent },
            isDemo: batch.isDemo,
          },
        });

        return created;
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.SESSION_ADDED,
        title: 'Session submitted',
        message: `${req.user!.displayName} submitted a session for ${session.batch.name} (${session.studentsPresent} present).`,
        link: '/sessions',
        groupKey: `session-added:${session.batchId}`,
        groupMessage: (c) => `${session.batch.name}: ${c} sessions submitted.`,
        includeTrackTrainers: true,
        trackIds: [batch.course.trackId],
        batchId: batch.id,
        metadata: {
          sessionId: session.id,
          courseShortName: session.batch.course.shortName,
          studentsPresent: session.studentsPresent,
        },
        isDemo: session.isDemo,
      });

      return res.status(201).json({ session });
    } catch (err) {
      next(err);
    }
  },
);

const editSessionSchema = z.object({
  date: z.string().min(1).optional(),
  studentsPresent: z.coerce.number().int().min(0).max(5000).optional(),
  topicId: z.string().min(1).optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
});

router.patch(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = editSessionSchema.parse(req.body);
      const existing = await prisma.session.findUnique({
        where: { id },
        include: { batch: { include: { course: true } } },
      });
      if (!existing) {
        throw new AppError(404, 'NOT_FOUND', 'Session not found');
      }

      assertCanAccessBatch(req.user!, existing.batch);

      const isAdmin = req.user!.role === Role.ADMIN;
      if (!isAdmin) {
        if (existing.trainerId !== req.user!.id) {
          throw new AppError(403, 'FORBIDDEN', 'You can only edit your own sessions.');
        }
        if (existing.status === SessionStatus.VERIFIED) {
          throw new AppError(403, 'SESSION_VERIFIED', 'Verified sessions can only be edited by an admin.');
        }
        const hoursSinceCreate = (Date.now() - existing.createdAt.getTime()) / (1000 * 60 * 60);
        if (hoursSinceCreate > 48) {
          throw new AppError(403, 'EDIT_WINDOW_EXPIRED', 'Trainers can edit sessions within 48 hours of submission.');
        }
      }

      let nextTopicId = existing.topicId;
      if (parsed.topicId && parsed.topicId !== existing.topicId) {
        const topic = await prisma.topic.findUnique({
          where: { id: parsed.topicId },
          include: { module: true },
        });
        if (!topic || topic.module.courseId !== existing.batch.courseId) {
          throw new AppError(400, 'INVALID_TOPIC', 'Selected topic does not belong to this batch course.');
        }
        nextTopicId = topic.id;
      }

      const nextDate = parsed.date ? normalizeToIstDayUtc(parsed.date) : existing.date;
      if (nextDate.getTime() !== existing.date.getTime()) {
        const dup = await prisma.session.findUnique({
          where: { batchId_date: { batchId: existing.batchId, date: nextDate } },
        });
        if (dup && dup.id !== existing.id) {
          throw new AppError(409, 'DUPLICATE_SESSION', 'A session already exists for this batch on that date.');
        }
      }

      const updated = await prisma.$transaction(async (tx) => {
        const s = await tx.session.update({
          where: { id },
          data: {
            date: nextDate,
            studentsPresent: parsed.studentsPresent ?? existing.studentsPresent,
            topicId: nextTopicId,
            notes: parsed.notes !== undefined ? parsed.notes : existing.notes,
          },
          include: {
            trainer: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
            batch: { include: { course: { select: { shortName: true } } } },
            topic: { select: { id: true, title: true } },
            screenshots: true,
          },
        });

        if (nextTopicId !== existing.topicId) {
          await tx.batchTopicProgress.deleteMany({
            where: { batchId: existing.batchId, sessionId: existing.id },
          });
          await tx.batchTopicProgress.upsert({
            where: { batchId_topicId: { batchId: existing.batchId, topicId: nextTopicId } },
            update: { coveredOn: nextDate, sessionId: s.id },
            create: { batchId: existing.batchId, topicId: nextTopicId, coveredOn: nextDate, sessionId: s.id },
          });
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'EDIT_SESSION',
            entity: 'Session',
            entityId: s.id,
            details: {
              before: {
                studentsPresent: existing.studentsPresent,
                topicId: existing.topicId,
                date: existing.date.toISOString(),
              },
              after: {
                studentsPresent: s.studentsPresent,
                topicId: s.topicId,
                date: s.date.toISOString(),
              },
            },
            isDemo: existing.isDemo,
          },
        });

        return s;
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.SESSION_EDITED,
        title: 'Session updated',
        message: `${req.user!.displayName} updated a session in ${updated.batch.course.shortName}.`,
        link: `/sessions?highlight=${updated.id}`,
        groupKey: `session-edited:${updated.id}`,
        includeTrackTrainers: true,
        trackIds: [existing.batch.course.trackId],
        batchId: existing.batchId,
        isDemo: existing.isDemo,
      });

      return res.json({ session: updated });
    } catch (err) {
      next(err);
    }
  },
);

router.patch('/:id/verify', requireRoles(Role.ADMIN), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.session.findUnique({
      where: { id },
      include: { batch: { include: { course: true } }, trainer: true },
    });
    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'Session not found');
    }

    const updated = await prisma.session.update({
      where: { id: existing.id },
      data: {
        status: SessionStatus.VERIFIED,
        verifiedById: req.user!.id,
        verifiedAt: new Date(),
      },
      include: {
        verifiedBy: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
      },
    });

    await createNotification({
      userId: existing.trainerId,
      type: NotificationType.SESSION_VERIFIED,
      title: 'Session verified',
      message: `${req.user!.displayName} verified ${formatPersonLabel(existing.trainer)}'s session (${existing.batch.course.shortName}).`,
      link: '/my-classes',
      metadata: { sessionId: existing.id },
      isDemo: existing.isDemo,
    });
    await notifyEvent({
      actorId: req.user!.id,
      type: NotificationType.SESSION_VERIFIED,
      title: 'Session verified',
      message: `${req.user!.displayName} verified a session by ${formatPersonLabel(existing.trainer)}.`,
      link: `/sessions?highlight=${existing.id}`,
      includeTrackTrainers: true,
      trackIds: [existing.batch.course.trackId],
      extraUserIds: [],
      isDemo: existing.isDemo,
    });

    return res.json({ session: updated });
  } catch (err) {
    next(err);
  }
});

export default router;
