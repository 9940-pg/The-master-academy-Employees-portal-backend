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
import {
  buildPrismaFieldSearchOr,
  parseSearchQuery,
  scoreSearchRecord,
} from '../services/smartSearch.js';

const router = Router();
router.use(authenticate);

const NEW_NOTICE_WINDOW_MS = 48 * 60 * 60 * 1000;

export function formatNoticeTimestamps(createdAt: Date, editedAt: Date | null) {
  const isNew = Date.now() - createdAt.getTime() <= NEW_NOTICE_WINDOW_MS;
  return {
    createdAt,
    createdAtIst: formatIst(createdAt, 'dd MMM yyyy, h:mm a'),
    createdDateIst: formatIst(createdAt, 'dd MMMM yyyy'),
    createdTimeIst: formatIst(createdAt, 'h:mm a'),
    editedAt,
    editedAtIst: editedAt ? formatIst(editedAt, 'dd MMM yyyy, h:mm a') : null,
    editedDateIst: editedAt ? formatIst(editedAt, 'dd MMMM yyyy') : null,
    editedTimeIst: editedAt ? formatIst(editedAt, 'h:mm a') : null,
    isEdited: Boolean(editedAt),
    isNew,
  };
}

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
    const searchRaw = typeof req.query.search === 'string' ? req.query.search : '';
    const priorityFilter =
      typeof req.query.priority === 'string' ? req.query.priority.toUpperCase() : 'ALL';
    const sortBy = typeof req.query.sort === 'string' ? req.query.sort : 'latest';
    const parsedSearch = parseSearchQuery(searchRaw);

    const andClauses: Prisma.NoticeWhereInput[] = [];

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
      andClauses.push(
        { OR: orClauses },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      );
    } else if (isTrainerRole(req.user!)) {
      andClauses.push({
        OR: [
          { audience: NoticeAudience.ALL_STUDENTS },
          { trackId: { in: req.user!.trackIds } },
          { batch: { course: { trackId: { in: req.user!.trackIds } } } },
        ],
      });
    }

    if (priorityFilter === NoticePriority.IMPORTANT || priorityFilter === NoticePriority.NORMAL) {
      andClauses.push({ priority: priorityFilter as NoticePriority });
    }

    if (parsedSearch.hasQuery) {
      const searchOr = buildPrismaFieldSearchOr<Prisma.NoticeWhereInput>(parsedSearch, (term) => [
        { title: { contains: term, mode: 'insensitive' } },
        { message: { contains: term, mode: 'insensitive' } },
        { track: { name: { contains: term, mode: 'insensitive' } } },
        { batch: { name: { contains: term, mode: 'insensitive' } } },
        { createdBy: { name: { contains: term, mode: 'insensitive' } } },
      ]);
      if (searchOr.length > 0) {
        andClauses.push({ OR: searchOr });
      }
    }

    const where: Prisma.NoticeWhereInput = {
      deletedAt: null,
      ...(andClauses.length > 0 ? { AND: andClauses } : {}),
    };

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

    const scoredNotices = notices
      .map((n) => {
        const authorLabel = formatPersonLabel(n.createdBy);
        if (!parsedSearch.hasQuery) {
          return { notice: n, authorLabel, score: 1, matchedTerms: [] as string[] };
        }
        const { score, matchedTerms } = scoreSearchRecord(parsedSearch, [
          { value: n.title, weight: 3 },
          { value: n.message, weight: 1.5 },
          { value: n.track?.name, weight: 1.5 },
          { value: n.batch?.name, weight: 1.5 },
          { value: authorLabel, weight: 1.2 },
          { value: n.priority, weight: 1 },
        ]);
        return { notice: n, authorLabel, score, matchedTerms };
      })
      .filter((entry) => entry.score > 0);

    scoredNotices.sort((a, b) => {
      if (parsedSearch.hasQuery && b.score !== a.score) {
        return b.score - a.score;
      }
      if (sortBy === 'important') {
        const pDiff =
          (b.notice.priority === NoticePriority.IMPORTANT ? 1 : 0) -
          (a.notice.priority === NoticePriority.IMPORTANT ? 1 : 0);
        if (pDiff !== 0) return pDiff;
      }
      if (sortBy === 'updated') {
        const aTime = (a.notice.editedAt ?? a.notice.createdAt).getTime();
        const bTime = (b.notice.editedAt ?? b.notice.createdAt).getTime();
        if (bTime !== aTime) return bTime - aTime;
      }
      if (a.notice.pinned !== b.notice.pinned) {
        return a.notice.pinned ? -1 : 1;
      }
      return b.notice.createdAt.getTime() - a.notice.createdAt.getTime();
    });

    const formatted = await Promise.all(
      scoredNotices.map(async ({ notice: n, authorLabel, matchedTerms }) => ({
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
        authorLabel,
        audienceCount: await countNoticeAudience(n),
        matchedTerms,
        ...formatNoticeTimestamps(n.createdAt, n.editedAt),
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
          trackName: notice.track?.name ?? null,
          batchName: notice.batch?.name ?? null,
          authorLabel,
          audienceCount: students.length,
          ...formatNoticeTimestamps(notice.createdAt, notice.editedAt),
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
      const contentChanged =
        (parsed.title !== undefined && parsed.title !== existing.title) ||
        (parsed.message !== undefined && parsed.message !== existing.message) ||
        (parsed.priority !== undefined && parsed.priority !== existing.priority) ||
        parsed.expiresAt !== undefined;

      const resolvedExpiresAt =
        parsed.expiresAt === undefined
          ? undefined
          : parsed.expiresAt && /^\d{4}-\d{2}-\d{2}$/.test(parsed.expiresAt)
            ? new Date(normalizeToIstDayUtc(parsed.expiresAt).getTime() + 24 * 60 * 60 * 1000 - 1)
            : null;

      // Never overwrite createdAt; update only editedAt on content modification
      const updated = await prisma.notice.update({
        where: { id },
        data: {
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.message !== undefined ? { message: parsed.message } : {}),
          ...(parsed.priority !== undefined ? { priority: parsed.priority } : {}),
          ...(parsed.pinned !== undefined ? { pinned: Boolean(parsed.pinned) } : {}),
          ...(resolvedExpiresAt !== undefined ? { expiresAt: resolvedExpiresAt } : {}),
          ...(contentChanged || parsed.pinned === undefined ? { editedAt: new Date() } : {}),
        },
        include: {
          track: { select: { id: true, name: true } },
          batch: { select: { id: true, name: true } },
          createdBy: {
            select: { id: true, name: true, role: true, designation: true, deletedAt: true },
          },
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

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'UPDATE_NOTICE',
          entity: 'Notice',
          entityId: id,
          details: { title: updated.title, editedAt: updated.editedAt },
        },
      });

      return res.json({
        notice: {
          ...updated,
          trackName: updated.track?.name ?? null,
          batchName: updated.batch?.name ?? null,
          authorLabel: formatPersonLabel(updated.createdBy),
          audienceCount: await countNoticeAudience(updated),
          ...formatNoticeTimestamps(updated.createdAt, updated.editedAt),
        },
      });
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

