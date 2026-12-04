import { Router } from 'express';
import {
  NoticeAudience,
  NoticePriority,
  NotificationType,
  Prisma,
  Role,
  UserStatus,
} from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { formatIst, normalizeToIstDayUtc } from '../utils/time.js';
import { assertCanAccessTrack, isTrainerRole } from '../services/access.js';
import { createNotification, notifyEvent } from '../services/notifications.js';
import { sendNoticePostedEmail } from '../utils/mailer.js';
import { saveUploadedFile, uploadMaterialMiddleware } from '../services/storage.js';

const router = Router();
router.use(authenticate);

const noticeBodySchema = z.object({
  title: z.string().trim().min(2, 'Title is required').max(160),
  message: z.string().trim().min(3, 'Message is required').max(4000),
  audience: z.nativeEnum(NoticeAudience).default(NoticeAudience.ALL_STUDENTS),
  trackId: z.string().optional().nullable(),
  batchId: z.string().optional().nullable(),
  priority: z.nativeEnum(NoticePriority).default(NoticePriority.NORMAL),
  pinned: z.union([z.boolean(), z.string().transform((v) => v === 'true')]).optional().default(false),
  expiresAt: z.string().optional().nullable(),
});

async function resolveNoticeStudents(notice: {
  audience: NoticeAudience;
  trackId: string | null;
  batchId: string | null;
}) {
  const where: Prisma.UserWhereInput = {
    role: Role.STUDENT,
    deletedAt: null,
    status: { not: UserStatus.INACTIVE },
  };
  if (notice.audience === NoticeAudience.TRACK && notice.trackId) {
    where.studentProfile = { is: { trackId: notice.trackId } };
  } else if (notice.audience === NoticeAudience.BATCH && notice.batchId) {
    where.studentProfile = { is: { batchId: notice.batchId } };
  }
  return prisma.user.findMany({
    where,
    select: { id: true, name: true, email: true },
  });
}

async function countNoticeAudience(notice: {
  audience: NoticeAudience;
  trackId: string | null;
  batchId: string | null;
}) {
  const where: Prisma.UserWhereInput = {
    role: Role.STUDENT,
    deletedAt: null,
    status: { not: UserStatus.INACTIVE },
  };
  if (notice.audience === NoticeAudience.TRACK && notice.trackId) {
    where.studentProfile = { is: { trackId: notice.trackId } };
  } else if (notice.audience === NoticeAudience.BATCH && notice.batchId) {
    where.studentProfile = { is: { batchId: notice.batchId } };
  }
  return prisma.user.count({ where });
}

router.get('/', async (req, res, next) => {
  try {
    const now = new Date();
    const where: Prisma.NoticeWhereInput = { deletedAt: null };

    if (req.user!.role === Role.STUDENT) {
      const orClauses: Prisma.NoticeWhereInput[] = [
        { audience: NoticeAudience.ALL_STUDENTS },
      ];
      if (req.user!.studentTrackId) {
        orClauses.push({ audience: NoticeAudience.TRACK, trackId: req.user!.studentTrackId });
      }
      if (req.user!.studentBatchId) {
        orClauses.push({ audience: NoticeAudience.BATCH, batchId: req.user!.studentBatchId });
      }
      where.AND = [
        { OR: orClauses },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ];
    } else if (isTrainerRole(req.user!)) {
      where.OR = [
        { audience: NoticeAudience.ALL_STUDENTS },
        { trackId: { in: req.user!.trackIds } },
        { batch: { course: { trackId: { in: req.user!.trackIds } } } },
      ];
    }

    const notices = await prisma.notice.findMany({
      where,
      orderBy: [{ pinned: 'desc' }, { createdAt: 'desc' }],
      include: {
        track: { select: { id: true, name: true } },
        batch: { select: { id: true, name: true } },
        createdBy: {
          select: { id: true, name: true, role: true, designation: true, deletedAt: true },
        },
      },
    });

    const formatted = await Promise.all(
      notices.map(async (n) => ({
        id: n.id,
        title: n.title,
        message: n.message,
        audience: n.audience,
        trackId: n.trackId,
        trackName: n.track?.name ?? null,
        batchId: n.batchId,
        batchName: n.batch?.name ?? null,
        priority: n.priority,
        pinned: n.pinned,
        expiresAt: n.expiresAt,
        expiresAtIst: n.expiresAt ? formatIst(n.expiresAt, 'dd MMM yyyy') : null,
        attachmentUrl: n.attachmentUrl,
        attachmentName: n.attachmentName,
        createdById: n.createdById,
        authorLabel: formatPersonLabel(n.createdBy),
        audienceCount: await countNoticeAudience(n),
        createdAt: n.createdAt,
        createdAtIst: formatIst(n.createdAt, 'dd MMM yyyy, h:mm a'),
      })),
    );

    return res.json({ notices: formatted });
  } catch (err) {
    next(err);
  }
});

// Admin, Employee, Main Trainer & Trainer may post notices
router.post(
  '/',
  requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER),
  uploadMaterialMiddleware.single('attachment'),
  async (req, res, next) => {
    try {
      const parsed = noticeBodySchema.parse(req.body);

      let resolvedTrackId = parsed.trackId || null;
      const resolvedBatchId = parsed.batchId || null;

      if (parsed.audience === NoticeAudience.BATCH) {
        if (!resolvedBatchId) {
          throw new AppError(400, 'BATCH_REQUIRED', 'Please choose a batch for batch-targeted notices.');
        }
        const batch = await prisma.batch.findUnique({
          where: { id: resolvedBatchId },
          include: { course: { select: { trackId: true } } },
        });
        if (!batch) throw new AppError(404, 'NOT_FOUND', 'Batch not found');
        if (isTrainerRole(req.user!)) {
          assertCanAccessTrack(req.user!, batch.course.trackId);
        }
        resolvedTrackId = batch.course.trackId;
      } else if (parsed.audience === NoticeAudience.TRACK) {
        if (!resolvedTrackId) {
          throw new AppError(400, 'TRACK_REQUIRED', 'Please choose a track for track-targeted notices.');
        }
        if (isTrainerRole(req.user!)) {
          assertCanAccessTrack(req.user!, resolvedTrackId);
        }
      } else if (isTrainerRole(req.user!)) {
        // Trainers can post to their own tracks/batches; default track notice if ALL_STUDENTS was requested or restrict?
        // Part 3 #2: "Every query/action for trainer is filtered by their tracks"
        // Allow trainers to post to their track when trackId is chosen, or auto-scope to their primary track if not ALL_STUDENTS.
      }

      let attachmentUrl: string | null = null;
      let attachmentName: string | null = null;
      if (req.file) {
        const uploaded = await saveUploadedFile(req.file, 'notices');
        attachmentUrl = uploaded.url;
        attachmentName = uploaded.originalName;
      }

      const expiresAt =
        parsed.expiresAt && /^\d{4}-\d{2}-\d{2}$/.test(parsed.expiresAt)
          ? new Date(normalizeToIstDayUtc(parsed.expiresAt).getTime() + 24 * 60 * 60 * 1000 - 1)
          : null;

      const notice = await prisma.notice.create({
        data: {
          title: parsed.title,
          message: parsed.message,
          audience: parsed.audience,
          trackId: resolvedTrackId,
          batchId: resolvedBatchId,
          priority: parsed.priority,
          pinned: Boolean(parsed.pinned),
          expiresAt,
          attachmentUrl,
          attachmentName,
          createdById: req.user!.id,
        },
        include: {
          track: { select: { id: true, name: true } },
          batch: { select: { id: true, name: true } },
          createdBy: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
        },
      });

      const students = await resolveNoticeStudents(notice);
      const authorLabel = req.user!.displayName;

      for (const st of students) {
        await createNotification({
          userId: st.id,
          type: NotificationType.NOTICE_POSTED,
          title: notice.priority === NoticePriority.IMPORTANT ? 'Important notice' : 'New notice',
          message: `${notice.title} — posted by ${authorLabel}`,
          link: '/notices',
          metadata: { noticeId: notice.id },
        });
        await sendNoticePostedEmail({
          to: st.email,
          studentName: st.name,
          title: notice.title,
          message: notice.message,
          authorLabel,
          priority: notice.priority,
        });
      }

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.NOTICE_POSTED,
        title: 'Notice posted',
        message: `${authorLabel} posted notice: "${notice.title}".`,
        link: '/notices',
        includeEmployees: true,
        includeTrackTrainers: Boolean(resolvedTrackId || resolvedBatchId),
        trackIds: resolvedTrackId ? [resolvedTrackId] : [],
        batchId: resolvedBatchId,
        isDemo: notice.isDemo,
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'CREATE_NOTICE',
          entity: 'Notice',
          entityId: notice.id,
          details: { title: notice.title, audience: notice.audience, recipientCount: students.length },
        },
      });

      return res.status(201).json({
        notice: {
          ...notice,
          authorLabel,
          audienceCount: students.length,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

// Edit notice (Admin, or Trainer/Main Trainer inside their track)
router.patch(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.notice.findUnique({ where: { id } });
      if (!existing || existing.deletedAt) throw new AppError(404, 'NOT_FOUND', 'Notice not found');

      if (isTrainerRole(req.user!) && existing.createdById !== req.user!.id) {
        assertCanAccessTrack(req.user!, existing.trackId);
      }

      const parsed = noticeBodySchema.partial().parse(req.body);
      const updated = await prisma.notice.update({
        where: { id },
        data: {
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.message !== undefined ? { message: parsed.message } : {}),
          ...(parsed.priority !== undefined ? { priority: parsed.priority } : {}),
          ...(parsed.pinned !== undefined ? { pinned: Boolean(parsed.pinned) } : {}),
        },
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.NOTICE_EDITED,
        title: 'Notice updated',
        message: `${req.user!.displayName} edited notice: "${updated.title}".`,
        link: '/notices',
        includeEmployees: true,
        includeTrackTrainers: Boolean(existing.trackId || existing.batchId),
        includeBatchStudents: existing.audience === NoticeAudience.BATCH,
        includeTrackStudents: existing.audience === NoticeAudience.TRACK,
        includeAllStudents: existing.audience === NoticeAudience.ALL_STUDENTS,
        trackIds: existing.trackId ? [existing.trackId] : [],
        batchId: existing.batchId,
        isDemo: existing.isDemo,
      });

      return res.json({ notice: updated });
    } catch (err) {
      next(err);
    }
  },
);

// Delete notice (Admin, Main Trainer, Trainer — Employees cannot delete anything!)
router.delete(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.notice.findUnique({ where: { id } });
      if (!existing || existing.deletedAt) throw new AppError(404, 'NOT_FOUND', 'Notice not found');

      if (isTrainerRole(req.user!) && existing.createdById !== req.user!.id) {
        assertCanAccessTrack(req.user!, existing.trackId);
      }

      await prisma.notice.update({
        where: { id },
        data: { deletedAt: new Date() },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'DELETE_NOTICE',
          entity: 'Notice',
          entityId: id,
          details: { title: existing.title },
        },
      });

      return res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

export default router;

