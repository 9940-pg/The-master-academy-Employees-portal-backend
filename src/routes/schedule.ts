import { Router } from 'express';
import {
  NotificationType,
  Prisma,
  Role,
  ScheduledClassStatus,
  UserStatus,
} from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { formatIst, normalizeToIstDayUtc, resolveIstScheduleWindow } from '../utils/time.js';
import { assertCanAccessBatch, isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';
import {
  buildPrismaFieldSearchOr,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';
import {
  acquireClassSlotLocks,
  buildClassIcs,
  findScheduleOverlap,
  releaseClassSlotLocks,
  runSerializableScheduleTx,
} from '../services/scheduler.js';
import { createNotification, notifyEvent } from '../services/notifications.js';
import { sendClassChangedEmail } from '../utils/mailer.js';

const router = Router();
router.use(authenticate);

const optionalClassLinkSchema = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  z.string().trim().url('Enter a valid URL (e.g. https://...)').max(1000).nullable().optional(),
);

const createClassSchema = z.object({
  batchId: z.string().min(1, 'Batch is required'),
  topicId: z.string().optional().nullable(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD format'),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:mm format'),
  endTime: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:mm format'),
  classLink: optionalClassLinkSchema,
});

const rescheduleSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD format'),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:mm format'),
  endTime: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:mm format'),
  reason: z.string().trim().max(500).optional(),
  classLink: optionalClassLinkSchema,
});

const cancelSchema = z.object({
  reason: z.string().trim().min(3, 'Please enter a cancellation reason').max(500),
});

function serializeClass(sc: any) {
  const startLabel = formatIst(sc.startAt, 'h:mm a');
  const endLabel = formatIst(sc.endAt, 'h:mm a');
  return {
    id: sc.id,
    batchId: sc.batchId,
    batchName: sc.batch.name,
    courseId: sc.batch.courseId,
    courseTitle: sc.batch.course.title,
    courseShortName: sc.batch.course.shortName,
    trackId: sc.batch.course.trackId,
    trackName: sc.batch.course.track?.name || '',
    trainerId: sc.batch.trainerId,
    trainerName: sc.batch.trainer?.name || 'Unassigned',
    trainerLabel: sc.batch.trainer ? formatPersonLabel(sc.batch.trainer) : 'Unassigned',
    trainerPhotoUrl: sc.batch.trainer?.profile?.photoUrl ?? null,
    provider: sc.batch.provider,
    classLink: sc.classLink || sc.batch.classLink || null,
    topicId: sc.topicId,
    topicTitle: sc.topic?.title || 'Curriculum Session',
    dateInput: formatIst(sc.startAt, 'yyyy-MM-dd'),
    dateIst: formatIst(sc.startAt, 'EEE, dd MMM yyyy'),
    startTime: formatIst(sc.startAt, 'HH:mm'),
    endTime: formatIst(sc.endAt, 'HH:mm'),
    timeRangeIst: `${startLabel} – ${endLabel} IST`,
    startAt: sc.startAt.toISOString(),
    endAt: sc.endAt.toISOString(),
    status: sc.status,
    cancelReason: sc.cancelReason,
    cancelledAt: sc.cancelledAt,
    cancelledAtIst: sc.cancelledAt ? formatIst(sc.cancelledAt, 'dd MMM yyyy, h:mm a') : null,
    cancelledByLabel: sc.cancelledBy ? formatPersonLabel(sc.cancelledBy) : null,
  };
}

const CLASS_INCLUDE = {
  topic: { select: { id: true, title: true } },
  cancelledBy: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
  batch: {
    include: {
      course: { include: { track: { select: { id: true, name: true } } } },
      trainer: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          designation: true,
          deletedAt: true,
          profile: { select: { photoUrl: true } },
        },
      },
    },
  },
} as const;

// List scheduled classes (role & track scoped)
router.get('/', async (req, res, next) => {
  try {
    const requestedTrackId =
      typeof req.query.trackId === 'string' ? req.query.trackId : undefined;
    const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
    const fromStr = typeof req.query.from === 'string' ? req.query.from : undefined;
    const toStr = typeof req.query.to === 'string' ? req.query.to : undefined;
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'ALL';
    const searchRaw = typeof req.query.search === 'string' ? req.query.search : '';
    const parsedSearch = parseSearchQuery(searchRaw);

    const where: Prisma.ScheduledClassWhereInput = {};
    if (req.user!.role === Role.STUDENT) {
      if (!req.user!.studentBatchId) {
        return res.json({ classes: [] });
      }
      where.batchId = req.user!.studentBatchId;
    } else {
      const allowedTracks = resolveAllowedTrackFilter(req.user!, requestedTrackId);
      if (allowedTracks) {
        where.batch = { course: { trackId: { in: allowedTracks } } };
      }
      if (batchId && batchId !== 'all') {
        where.batchId = batchId;
      }
    }

    if (
      statusFilter !== 'ALL' &&
      Object.values(ScheduledClassStatus).includes(statusFilter as ScheduledClassStatus)
    ) {
      where.status = statusFilter as ScheduledClassStatus;
    }

    if (parsedSearch.hasQuery) {
      const searchOr = buildPrismaFieldSearchOr<Prisma.ScheduledClassWhereInput>(parsedSearch, (term) => [
        { batch: { name: { contains: term, mode: 'insensitive' } } },
        { batch: { course: { title: { contains: term, mode: 'insensitive' } } } },
        { batch: { course: { shortName: { contains: term, mode: 'insensitive' } } } },
        { batch: { trainer: { name: { contains: term, mode: 'insensitive' } } } },
        { topic: { title: { contains: term, mode: 'insensitive' } } },
        { cancelReason: { contains: term, mode: 'insensitive' } },
      ]);
      if (searchOr.length > 0) {
        where.OR = searchOr;
      }
    }

    if (fromStr || toStr) {
      where.startAt = {
        ...(fromStr ? { gte: normalizeToIstDayUtc(fromStr) } : {}),
        ...(toStr ? { lte: new Date(normalizeToIstDayUtc(toStr).getTime() + 24 * 60 * 60 * 1000) } : {}),
      };
    }

    const classes = await prisma.scheduledClass.findMany({
      where,
      orderBy: { startAt: 'asc' },
      take: 120,
      include: CLASS_INCLUDE,
    });

    const portalSetting = await prisma.portalSetting.findUnique({ where: { id: 'singleton' } });
    const allowStudentLink = Boolean(portalSetting?.studentsCanSeeJoinLink);

    const serialized = classes.map((c) => {
      const s = serializeClass(c);
      if (req.user!.role === Role.STUDENT && !allowStudentLink) {
        s.classLink = null;
      }
      return s;
    });

    if (parsedSearch.hasQuery) {
      const ranked = rankSearchResults(serialized, parsedSearch, (s) => [
        { value: s.topicTitle, weight: 3 },
        { value: s.batchName, weight: 2.5 },
        { value: s.courseTitle, weight: 2 },
        { value: s.courseShortName, weight: 1.8 },
        { value: s.trainerName, weight: 1.6 },
        { value: s.status, weight: 1.2 },
        { value: s.cancelReason, weight: 1 },
      ]);
      return res.json({
        classes: ranked.map((r) => ({ ...r.item, matchedTerms: r.matchedTerms })),
      });
    }

    return res.json({ classes: serialized });
  } catch (err) {
    next(err);
  }
});

// Live inline overlap check before submit
router.get(
  '/check',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const dateStr = String(req.query.date || '');
      const startTime = String(req.query.startTime || '');
      const endTime = String(req.query.endTime || '');
      const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
      const excludeClassId =
        typeof req.query.excludeClassId === 'string' ? req.query.excludeClassId : undefined;
      const customLink =
        typeof req.query.classLink === 'string' && req.query.classLink.trim()
          ? req.query.classLink.trim()
          : undefined;

      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)) {
        return res.json({ available: true, conflict: null, nearestFreeSlots: [] });
      }

      const { startUtc, endUtc } = resolveIstScheduleWindow(dateStr, startTime, endTime);
      let trainerId: string | null | undefined;
      let classLink: string | null | undefined = customLink;
      if (batchId) {
        const batch = await prisma.batch.findUnique({
          where: { id: batchId },
          select: { trainerId: true, classLink: true },
        });
        trainerId = batch?.trainerId;
        classLink = customLink || batch?.classLink;
      }

      const check = await findScheduleOverlap(prisma, {
        startAt: startUtc,
        endAt: endUtc,
        batchId,
        trainerId,
        classLink,
        excludeClassId,
      });

      return res.json({
        available: !check.conflict,
        conflict: check.conflict,
        nearestFreeSlots: check.nearestFreeSlots,
        allowParallelClasses: check.allowParallelClasses,
      });
    } catch (err) {
      next(err);
    }
  },
);

// Schedule a single class inside a Serializable transaction
router.post(
  '/',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(createClassSchema),
  async (req, res, next) => {
    try {
      const { batchId, topicId, date, startTime, endTime, classLink } = req.body;
      const batch = await prisma.batch.findUnique({
        where: { id: batchId },
        include: { course: true },
      });
      if (!batch) throw new AppError(404, 'NOT_FOUND', 'Batch not found');
      assertCanAccessBatch(req.user!, batch);

      const resolvedLink = classLink || batch.classLink;
      const { startUtc, endUtc } = resolveIstScheduleWindow(date, startTime, endTime);
      const dayUtc = normalizeToIstDayUtc(date);

      const created = await runSerializableScheduleTx(
        async (tx) => {
          const check = await findScheduleOverlap(tx, {
            startAt: startUtc,
            endAt: endUtc,
            batchId: batch.id,
            trainerId: batch.trainerId,
            classLink: resolvedLink,
          });
          if (check.conflict) {
            throw new AppError(409, 'SCHEDULE_CONFLICT', 'This time slot is already booked', {
              conflict: check.conflict,
              nearestFreeSlots: check.nearestFreeSlots,
            });
          }

          const row = await tx.scheduledClass.create({
            data: {
              batchId: batch.id,
              topicId: topicId || null,
              classLink: classLink || null,
              date: dayUtc,
              startAt: startUtc,
              endAt: endUtc,
              status: ScheduledClassStatus.SCHEDULED,
              isDemo: batch.isDemo,
            },
            include: CLASS_INCLUDE,
          });

          await acquireClassSlotLocks(tx, {
            scheduledClassId: row.id,
            batchId: batch.id,
            startAt: startUtc,
            endAt: endUtc,
            allowParallelClasses: check.allowParallelClasses,
          });

          await tx.auditLog.create({
            data: {
              userId: req.user!.id,
              action: 'SCHEDULE_CLASS',
              entity: 'ScheduledClass',
              entityId: row.id,
              details: { batchId, date, startTime, endTime, classLink: classLink || null },
              isDemo: batch.isDemo,
            },
          });

          return row;
        },
        {
          startAt: startUtc,
          endAt: endUtc,
          batchId: batch.id,
          trainerId: batch.trainerId,
          classLink: resolvedLink,
        },
      );

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.CLASS_SCHEDULED,
        title: 'Class scheduled',
        message: `${req.user!.displayName} scheduled ${created.batch.name} for ${formatIst(created.startAt, 'dd MMM yyyy, h:mm a')} IST.`,
        link: '/schedule',
        groupKey: `class-scheduled:${created.batchId}`,
        groupMessage: (c) => `${req.user!.displayName} scheduled ${c} classes for ${created.batch.name}.`,
        includeEmployees: true,
        includeTrackTrainers: true,
        includeBatchStudents: true,
        trackIds: [created.batch.course.trackId],
        batchId: created.batchId,
        isDemo: created.isDemo,
      });

      return res.status(201).json({ scheduledClass: serializeClass(created) });
    } catch (err) {
      next(err);
    }
  },
);

// Cancel a scheduled class (Admin or Trainer of that track/class)
router.patch(
  '/:id/cancel',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(cancelSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const { reason } = req.body;

      const existing = await prisma.scheduledClass.findUnique({
        where: { id },
        include: CLASS_INCLUDE,
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Scheduled class not found');
      assertCanAccessBatch(req.user!, existing.batch);

      if (isTrainerRole(req.user!) && existing.batch.trainerId && existing.batch.trainerId !== req.user!.id && req.user!.role === Role.TRAINER) {
        throw new AppError(403, 'FORBIDDEN', 'Trainers can only cancel their own classes.');
      }

      if (existing.status === ScheduledClassStatus.CANCELLED) {
        throw new AppError(400, 'ALREADY_CANCELLED', 'This class is already cancelled.');
      }

      const updated = await prisma.$transaction(async (tx) => {
        const sc = await tx.scheduledClass.update({
          where: { id },
          data: {
            status: ScheduledClassStatus.CANCELLED,
            cancelReason: reason,
            cancelledById: req.user!.id,
            cancelledAt: new Date(),
          },
          include: CLASS_INCLUDE,
        });
        await releaseClassSlotLocks(tx, sc.id);

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'CANCEL_CLASS',
            entity: 'ScheduledClass',
            entityId: id,
            details: { reason, batchName: existing.batch.name },
            isDemo: existing.isDemo,
          },
        });

        return sc;
      });

      const dateIst = formatIst(updated.startAt, 'dd MMM yyyy');
      const timeRangeIst = `${formatIst(updated.startAt, 'h:mm a')} – ${formatIst(updated.endAt, 'h:mm a')} IST`;
      const actorLabel = req.user!.displayName;
      const msg = `${updated.batch.course.title} (${updated.batch.name}) on ${dateIst} (${timeRangeIst}) was cancelled by ${actorLabel}. Reason: ${reason}`;

      // Notify trainer if someone else cancelled
      if (updated.batch.trainer && updated.batch.trainer.id !== req.user!.id && !updated.batch.trainer.deletedAt) {
        await createNotification({
          userId: updated.batch.trainer.id,
          type: NotificationType.CLASS_CANCELLED,
          title: 'Class cancelled',
          message: msg,
          link: `/batches/${updated.batchId}`,
          isDemo: updated.isDemo,
        });
        await sendClassChangedEmail({
          to: updated.batch.trainer.email,
          recipientName: updated.batch.trainer.name,
          kind: 'CANCELLED',
          courseTitle: updated.batch.course.title,
          batchName: updated.batch.name,
          dateIst,
          timeRangeIst,
          reason,
          actorLabel,
        });
      }

      // Notify admins & employees (excluding actor)
      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.CLASS_CANCELLED,
        title: 'Class cancelled',
        message: msg,
        link: `/batches/${updated.batchId}`,
        includeEmployees: true,
        includeTrackTrainers: false,
        isDemo: updated.isDemo,
      });

      // Notify all active students of the batch
      const students = await prisma.user.findMany({
        where: {
          role: Role.STUDENT,
          deletedAt: null,
          status: { not: UserStatus.INACTIVE },
          studentProfile: { is: { batchId: updated.batchId } },
        },
        select: { id: true, name: true, email: true },
      });

      for (const st of students) {
        await createNotification({
          userId: st.id,
          type: NotificationType.CLASS_CANCELLED,
          title: 'Class cancelled',
          message: msg,
          link: '/my-classes',
          isDemo: updated.isDemo,
        });
        await sendClassChangedEmail({
          to: st.email,
          recipientName: st.name,
          kind: 'CANCELLED',
          courseTitle: updated.batch.course.title,
          batchName: updated.batch.name,
          dateIst,
          timeRangeIst,
          reason,
          actorLabel,
        });
      }

      return res.json({ scheduledClass: serializeClass(updated) });
    } catch (err) {
      next(err);
    }
  },
);

// Reschedule a class inside a Serializable transaction
router.patch(
  '/:id/reschedule',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(rescheduleSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const { date, startTime, endTime, reason, classLink } = req.body;

      const existing = await prisma.scheduledClass.findUnique({
        where: { id },
        include: CLASS_INCLUDE,
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Scheduled class not found');
      assertCanAccessBatch(req.user!, existing.batch);

      const resolvedLink =
        classLink !== undefined ? classLink || existing.batch.classLink : existing.classLink || existing.batch.classLink;
      const { startUtc, endUtc } = resolveIstScheduleWindow(date, startTime, endTime);
      const dayUtc = normalizeToIstDayUtc(date);

      const oldTimeIst = `${formatIst(existing.startAt, 'dd MMM yyyy, h:mm a')} – ${formatIst(existing.endAt, 'h:mm a')} IST`;

      const updated = await runSerializableScheduleTx(
        async (tx) => {
          const check = await findScheduleOverlap(tx, {
            startAt: startUtc,
            endAt: endUtc,
            batchId: existing.batchId,
            trainerId: existing.batch.trainerId,
            classLink: resolvedLink,
            excludeClassId: id,
          });
          if (check.conflict) {
            throw new AppError(409, 'SCHEDULE_CONFLICT', 'This time slot is already booked', {
              conflict: check.conflict,
              nearestFreeSlots: check.nearestFreeSlots,
            });
          }

          const sc = await tx.scheduledClass.update({
            where: { id },
            data: {
              date: dayUtc,
              startAt: startUtc,
              endAt: endUtc,
              ...(classLink !== undefined ? { classLink } : {}),
              status: ScheduledClassStatus.SCHEDULED,
              cancelReason: null,
              cancelledById: null,
              cancelledAt: null,
              reminder30minSent: false,
              reminder5minSent: false,
              reminderStartSent: false,
            },
            include: CLASS_INCLUDE,
          });

          await acquireClassSlotLocks(tx, {
            scheduledClassId: sc.id,
            batchId: sc.batchId,
            startAt: startUtc,
            endAt: endUtc,
            allowParallelClasses: check.allowParallelClasses,
          });

          await tx.auditLog.create({
            data: {
              userId: req.user!.id,
              action: 'RESCHEDULE_CLASS',
              entity: 'ScheduledClass',
              entityId: id,
              details: {
                oldTimeIst,
                newDate: date,
                startTime,
                endTime,
                reason: reason || null,
                ...(classLink !== undefined ? { classLink } : {}),
              },
              isDemo: existing.isDemo,
            },
          });

          return sc;
        },
        {
          startAt: startUtc,
          endAt: endUtc,
          batchId: existing.batchId,
          trainerId: existing.batch.trainerId,
          classLink: resolvedLink,
          excludeClassId: id,
        },
      );

      const dateIst = formatIst(updated.startAt, 'dd MMM yyyy');
      const timeRangeIst = `${formatIst(updated.startAt, 'h:mm a')} – ${formatIst(updated.endAt, 'h:mm a')} IST`;
      const actorLabel = req.user!.displayName;
      const msg = `${updated.batch.course.title} (${updated.batch.name}) moved from ${oldTimeIst} to ${dateIst} · ${timeRangeIst} by ${actorLabel}${reason ? `. Reason: ${reason}` : ''}`;

      if (updated.batch.trainer && !updated.batch.trainer.deletedAt) {
        await createNotification({
          userId: updated.batch.trainer.id,
          type: NotificationType.CLASS_RESCHEDULED,
          title: 'Class rescheduled',
          message: msg,
          link: `/batches/${updated.batchId}`,
          isDemo: updated.isDemo,
        });
        await sendClassChangedEmail({
          to: updated.batch.trainer.email,
          recipientName: updated.batch.trainer.name,
          kind: 'RESCHEDULED',
          courseTitle: updated.batch.course.title,
          batchName: updated.batch.name,
          dateIst,
          timeRangeIst,
          oldTimeIst,
          reason,
          actorLabel,
        });
      }

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.CLASS_RESCHEDULED,
        title: 'Class rescheduled',
        message: msg,
        link: `/batches/${updated.batchId}`,
        includeEmployees: true,
        includeTrackTrainers: false,
        isDemo: updated.isDemo,
      });

      const students = await prisma.user.findMany({
        where: {
          role: Role.STUDENT,
          deletedAt: null,
          status: { not: UserStatus.INACTIVE },
          studentProfile: { is: { batchId: updated.batchId } },
        },
        select: { id: true, name: true, email: true },
      });

      for (const st of students) {
        await createNotification({
          userId: st.id,
          type: NotificationType.CLASS_RESCHEDULED,
          title: 'Class rescheduled',
          message: msg,
          link: '/my-classes',
          isDemo: updated.isDemo,
        });
        await sendClassChangedEmail({
          to: st.email,
          recipientName: st.name,
          kind: 'RESCHEDULED',
          courseTitle: updated.batch.course.title,
          batchName: updated.batch.name,
          dateIst,
          timeRangeIst,
          oldTimeIst,
          reason,
          actorLabel,
        });
      }

      return res.json({ scheduledClass: serializeClass(updated) });
    } catch (err) {
      next(err);
    }
  },
);

// Download .ics calendar file for any scheduled class
router.get('/:id/ics', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const sc = await prisma.scheduledClass.findUnique({
      where: { id },
      include: CLASS_INCLUDE,
    });
    if (!sc) throw new AppError(404, 'NOT_FOUND', 'Scheduled class not found');
    assertCanAccessBatch(req.user!, sc.batch);

    const portalSetting = await prisma.portalSetting.findUnique({ where: { id: 'singleton' } });
    const includeLink =
      req.user!.role !== Role.STUDENT || Boolean(portalSetting?.studentsCanSeeJoinLink);

    const ics = buildClassIcs({
      id: sc.id,
      title: sc.batch.course.title,
      batchName: sc.batch.name,
      trainerLabel: sc.batch.trainer ? formatPersonLabel(sc.batch.trainer) : 'Trainer',
      startAt: sc.startAt,
      endAt: sc.endAt,
      location: includeLink ? sc.batch.classLink : 'The Master Academy Classroom',
      status: sc.status,
    });

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="master-academy-class-${sc.id}.ics"`,
    );
    return res.send(ics);
  } catch (err) {
    next(err);
  }
});

export default router;

