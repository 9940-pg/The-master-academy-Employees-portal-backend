import { Router } from 'express';
import { BatchStatus, ClassProvider, NotificationType, Prisma, Role, ScheduledClassStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import {
  formatIst,
  getIstDayOfWeek,
  getTodayIstString,
  normalizeToIstDayUtc,
  resolveIstScheduleWindow,
} from '../utils/time.js';
import { assertCanAccessBatch, assertCanAccessTrack, resolveAllowedTrackFilter } from '../services/access.js';
import { notifyEvent } from '../services/notifications.js';
import {
  buildPrismaFieldSearchOr,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';
import {
  buildClassIcs,
  generateBatchScheduledClasses,
  getPortalSettings,
  runSerializableScheduleTx,
} from '../services/scheduler.js';

const router = Router();
router.use(authenticate);

const createBatchSchema = z.object({
  name: z.string().trim().min(2, 'Batch name is required').max(140),
  courseId: z.string().min(1, 'Course is required'),
  trainerId: z.string().optional().nullable(),
  provider: z.nativeEnum(ClassProvider).default(ClassProvider.ZOOM),
  classLink: z.string().trim().max(500).optional().nullable(),
  studentsCount: z.number().int().min(0).max(5000).default(0),
  startDate: z.string().min(1, 'Start date is required'),
  endDate: z.string().optional().nullable(),
  status: z.nativeEnum(BatchStatus).default(BatchStatus.ACTIVE),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).default([1, 2, 3, 4, 5, 6]),
  startTime: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:mm format (IST)').default('17:30'),
  endTime: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:mm format (IST)').default('19:30'),
  isDemo: z.boolean().optional().default(false),
});

const updateBatchSchema = createBatchSchema.partial();

export function computeJoinWindow(startTimeUtc: Date, endTimeUtc: Date, now = new Date()) {
  const tenMinBefore = new Date(startTimeUtc.getTime() - 10 * 60 * 1000);
  const joinEnabled = now >= tenMinBefore && now <= endTimeUtc;
  return {
    joinEnabled,
    activatesAtUtc: tenMinBefore.toISOString(),
    startsAtUtc: startTimeUtc.toISOString(),
    endsAtUtc: endTimeUtc.toISOString(),
  };
}

router.get('/', async (req, res, next) => {
  try {
    const requestedTrackId =
      typeof req.query.trackId === 'string' ? req.query.trackId : undefined;
    const statusFilter =
      typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'ALL';
    const searchRaw = typeof req.query.search === 'string' ? req.query.search : '';
    const parsedSearch = parseSearchQuery(searchRaw);

    const where: Prisma.BatchWhereInput = {};

    if (req.user!.role === Role.STUDENT) {
      if (!req.user!.studentBatchId) {
        return res.json({ batches: [] });
      }
      where.id = req.user!.studentBatchId;
    } else {
      const allowedTracks = resolveAllowedTrackFilter(req.user!, requestedTrackId);
      if (allowedTracks) {
        where.course = { trackId: { in: allowedTracks } };
      }
    }

    if (statusFilter !== 'ALL' && Object.values(BatchStatus).includes(statusFilter as BatchStatus)) {
      where.status = statusFilter as BatchStatus;
    }

    if (parsedSearch.hasQuery) {
      const searchOr = buildPrismaFieldSearchOr<Prisma.BatchWhereInput>(parsedSearch, (term) => [
        { id: { contains: term, mode: 'insensitive' } },
        { name: { contains: term, mode: 'insensitive' } },
        { course: { title: { contains: term, mode: 'insensitive' } } },
        { course: { shortName: { contains: term, mode: 'insensitive' } } },
        { course: { track: { name: { contains: term, mode: 'insensitive' } } } },
        { trainer: { name: { contains: term, mode: 'insensitive' } } },
      ]);
      if (searchOr.length > 0) {
        where.OR = searchOr;
      }
    }

    const [batches, portalSetting] = await Promise.all([
      prisma.batch.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }],
        include: {
          course: {
            include: {
              track: { select: { id: true, name: true } },
              modules: {
                orderBy: { order: 'asc' },
                include: { topics: { orderBy: { order: 'asc' } } },
              },
            },
          },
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
          schedules: { orderBy: { dayOfWeek: 'asc' } },
          scheduledClasses: {
            where: {
              status: { not: ScheduledClassStatus.CANCELLED },
              endAt: { gte: new Date(Date.now() - 2 * 60 * 60 * 1000) },
            },
            orderBy: { startAt: 'asc' },
            take: 3,
            include: { topic: true },
          },
          topicProgress: true,
        },
      }),
      getPortalSettings(),
    ]);

    const allowStudentLink = Boolean(portalSetting.studentsCanSeeJoinLink);
    const now = new Date();
    const todayIst = getTodayIstString(now);
    const todayDow = getIstDayOfWeek(now);

    const formatted = batches.map((b) => {
      const allTopics = b.course.modules.flatMap((m) => m.topics);
      const coveredSet = new Set(b.topicProgress.map((p) => p.topicId));
      const nextTopic = allTopics.find((t) => !coveredSet.has(t.id)) ?? allTopics[0] ?? null;

      const nextClass = b.scheduledClasses[0];
      let startUtc = nextClass?.startAt;
      let endUtc = nextClass?.endAt;

      if (!startUtc || !endUtc) {
        const todaySched = b.schedules.find((s) => s.dayOfWeek === todayDow) || b.schedules[0];
        if (todaySched) {
          const resolved = resolveIstScheduleWindow(todayIst, todaySched.startTime, todaySched.endTime);
          startUtc = resolved.startUtc;
          endUtc = resolved.endUtc;
        }
      }

      const joinWindow =
        startUtc && endUtc ? computeJoinWindow(startUtc, endUtc, now) : { joinEnabled: false };

      const primarySched = b.schedules[0];
      const schedWindow = resolveIstScheduleWindow(
        todayIst,
        primarySched?.startTime || '17:30',
        primarySched?.endTime || '19:30',
      );
      const scheduleLabel =
        b.status === BatchStatus.UPCOMING
          ? `Upcoming · ${formatIst(schedWindow.startUtc, 'h:mm')}–${formatIst(schedWindow.endUtc, 'h:mm a')}`
          : `${formatIst(startUtc || b.startDate, 'dd MMM')} · ${formatIst(schedWindow.startUtc, 'h:mm')}–${formatIst(schedWindow.endUtc, 'h:mm a')}`;

      const visibleLink =
        req.user!.role === Role.STUDENT && !allowStudentLink
          ? null
          : nextClass?.classLink || b.classLink;

      return {
        id: b.id,
        name: b.name,
        courseId: b.courseId,
        courseTitle: b.course.title,
        courseShortName: b.course.shortName,
        trackId: b.course.trackId,
        trackName: b.course.track.name,
        trainerId: b.trainerId,
        trainerName: b.trainer?.name || 'Unassigned',
        trainerLabel: b.trainer ? formatPersonLabel(b.trainer) : 'Unassigned',
        trainerPhotoUrl: b.trainer?.profile?.photoUrl ?? null,
        provider: b.provider,
        classLink: visibleLink,
        studentsCount: b.studentsCount,
        startDate: b.startDate,
        endDate: b.endDate,
        status: b.status,
        isDemo: b.isDemo,
        schedules: b.schedules,
        scheduleLabel,
        nextScheduledClassId: nextClass?.id ?? null,
        nextTopic: nextClass?.topic?.title || nextTopic?.title || 'Curriculum Overview',
        joinWindow,
        progress: {
          covered: coveredSet.size,
          total: allTopics.length,
          percent: allTopics.length > 0 ? Math.round((coveredSet.size / allTopics.length) * 100) : 0,
        },
        topics: allTopics.map((t) => ({
          id: t.id,
          title: t.title,
          durationMinutes: t.durationMinutes,
          covered: coveredSet.has(t.id),
        })),
      };
    });

    if (parsedSearch.hasQuery) {
      const ranked = rankSearchResults(formatted, parsedSearch, (b) => [
        { value: b.name, weight: 3 },
        { value: b.id, weight: 2.5 },
        { value: b.courseTitle, weight: 2.2 },
        { value: b.courseShortName, weight: 2 },
        { value: b.trackName, weight: 1.5 },
        { value: b.trainerName, weight: 1.5 },
      ]);
      return res.json({
        batches: ranked.map((r) => ({ ...r.item, matchedTerms: r.matchedTerms })),
      });
    }

    return res.json({ batches: formatted });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const batch = await prisma.batch.findUnique({
      where: { id },
      include: {
        course: {
          include: {
            track: { select: { id: true, name: true } },
            modules: {
              orderBy: { order: 'asc' },
              include: { topics: { orderBy: { order: 'asc' } } },
            },
          },
        },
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
        schedules: { orderBy: { dayOfWeek: 'asc' } },
        scheduledClasses: {
          where: {
            endAt: { gte: new Date(Date.now() - 2 * 60 * 60 * 1000) },
          },
          orderBy: { startAt: 'asc' },
          take: 14,
          include: {
            topic: true,
            cancelledBy: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
          },
        },
        topicProgress: true,
        sessions: {
          orderBy: { date: 'desc' },
          include: {
            trainer: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
            topic: { select: { id: true, title: true } },
            screenshots: true,
          },
        },
      },
    });

    if (!batch) {
      throw new AppError(404, 'NOT_FOUND', 'Batch not found');
    }

    assertCanAccessBatch(req.user!, batch);
    const portalSetting = await getPortalSettings();
    const allowStudentLink = Boolean(portalSetting.studentsCanSeeJoinLink);

    const now = new Date();
    const todayIst = getTodayIstString(now);
    const todayDow = getIstDayOfWeek(now);
    const allTopics = batch.course.modules.flatMap((m) => m.topics);
    const coveredMap = new Map(batch.topicProgress.map((p) => [p.topicId, p.coveredOn]));

    const nextActiveClass = batch.scheduledClasses.find(
      (c) => c.status !== ScheduledClassStatus.CANCELLED,
    );
    const todaySched = batch.schedules.find((s) => s.dayOfWeek === todayDow) || batch.schedules[0];
    const resolvedToday = todaySched
      ? resolveIstScheduleWindow(todayIst, todaySched.startTime, todaySched.endTime)
      : null;
    const startUtc = nextActiveClass?.startAt || resolvedToday?.startUtc || null;
    const endUtc = nextActiveClass?.endAt || resolvedToday?.endUtc || null;

    return res.json({
      batch: {
        id: batch.id,
        name: batch.name,
        status: batch.status,
        provider: batch.provider,
        classLink: req.user!.role === Role.STUDENT && !allowStudentLink ? null : batch.classLink,
        studentsCount: batch.studentsCount,
        startDate: formatIst(batch.startDate, 'dd MMM yyyy'),
        endDate: batch.endDate ? formatIst(batch.endDate, 'dd MMM yyyy') : null,
        course: {
          id: batch.course.id,
          title: batch.course.title,
          shortName: batch.course.shortName,
          trackId: batch.course.trackId,
          trackName: batch.course.track.name,
        },
        trainer: batch.trainer
          ? {
              id: batch.trainer.id,
              name: batch.trainer.name,
              label: formatPersonLabel(batch.trainer),
              email: req.user!.role === Role.STUDENT ? undefined : batch.trainer.email,
              role: batch.trainer.role,
              photoUrl: batch.trainer.profile?.photoUrl ?? null,
            }
          : null,
        schedules: batch.schedules,
        scheduledClasses: batch.scheduledClasses.map((sc) => ({
          id: sc.id,
          dateInput: formatIst(sc.startAt, 'yyyy-MM-dd'),
          dateIst: formatIst(sc.startAt, 'EEE, dd MMM yyyy'),
          startTime: formatIst(sc.startAt, 'HH:mm'),
          endTime: formatIst(sc.endAt, 'HH:mm'),
          timeRangeIst: `${formatIst(sc.startAt, 'h:mm a')} – ${formatIst(sc.endAt, 'h:mm a')} IST`,
          startAt: sc.startAt.toISOString(),
          endAt: sc.endAt.toISOString(),
          status: sc.status,
          classLink:
            req.user!.role === Role.STUDENT && !allowStudentLink
              ? null
              : sc.classLink || batch.classLink || null,
          cancelReason: sc.cancelReason,
          cancelledAt: sc.cancelledAt,
          cancelledAtIst: sc.cancelledAt ? formatIst(sc.cancelledAt, 'dd MMM yyyy, h:mm a') : null,
          cancelledByLabel: sc.cancelledBy ? formatPersonLabel(sc.cancelledBy) : null,
          topicTitle: sc.topic?.title || 'Curriculum Session',
        })),
        joinWindow: startUtc && endUtc ? computeJoinWindow(startUtc, endUtc, now) : { joinEnabled: false },
        progress: {
          covered: coveredMap.size,
          total: allTopics.length,
          percent: allTopics.length > 0 ? Math.round((coveredMap.size / allTopics.length) * 100) : 0,
        },
        modules: batch.course.modules.map((m) => ({
          id: m.id,
          title: m.title,
          topics: m.topics.map((t) => ({
            id: t.id,
            title: t.title,
            durationMinutes: t.durationMinutes,
            status: coveredMap.has(t.id) ? 'COVERED' : 'PENDING',
          })),
        })),
        sessions: batch.sessions.map((s) => ({
          id: s.id,
          trainerName: formatPersonLabel(s.trainer),
          topicTitle: s.topic.title,
          dateIst: formatIst(s.date, 'dd MMM yyyy'),
          studentsPresent: s.studentsPresent,
          status: s.status,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

// Admin (or Trainer inside own track): create batch with Serializable overlap protection
router.post(
  '/',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(createBatchSchema),
  async (req, res, next) => {
    try {
      const {
        name,
        courseId,
        trainerId,
        provider,
        classLink,
        studentsCount,
        startDate,
        endDate,
        status,
        daysOfWeek,
        startTime,
        endTime,
        isDemo,
      } = req.body;

      const course = await prisma.course.findUnique({ where: { id: courseId } });
      if (!course) throw new AppError(404, 'NOT_FOUND', 'Course not found');
      assertCanAccessTrack(req.user!, course.trackId);

      if (trainerId) {
        const trainer = await prisma.user.findUnique({
          where: { id: trainerId },
          include: { tracks: { select: { trackId: true } } },
        });
        if (!trainer || trainer.deletedAt) {
          throw new AppError(404, 'NOT_FOUND', 'Trainer not found');
        }
        if (
          (trainer.role === Role.TRAINER || trainer.role === Role.MAIN_TRAINER) &&
          !trainer.tracks.some((t) => t.trackId === course.trackId)
        ) {
          throw new AppError(400, 'TRACK_MISMATCH', 'Assigned trainer does not belong to this course track.');
        }
      }

      const batch = await runSerializableScheduleTx(async (tx) => {
        const created = await tx.batch.create({
          data: {
            name,
            courseId,
            trainerId: trainerId || null,
            provider,
            classLink: classLink || null,
            studentsCount,
            startDate: normalizeToIstDayUtc(startDate),
            endDate: endDate ? normalizeToIstDayUtc(endDate) : null,
            status,
            isDemo: Boolean(isDemo),
            schedules: {
              create: (daysOfWeek as number[]).map((dayOfWeek) => ({
                dayOfWeek,
                startTime,
                endTime,
              })),
            },
          },
          include: {
            course: true,
            trainer: { select: { id: true, name: true, role: true, designation: true } },
            schedules: true,
          },
        });

        if (trainerId) {
          await tx.batchTrainerHistory.create({
            data: { batchId: created.id, trainerId, assignedAt: new Date() },
          });
        }

        await generateBatchScheduledClasses(tx, created.id, {
          horizonDays: 14,
          enforceConflict: true,
        });

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'CREATE_BATCH',
            entity: 'Batch',
            entityId: created.id,
            details: { name, courseId, startTime, endTime },
            isDemo: Boolean(isDemo),
          },
        });

        return created;
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.BATCH_CREATED,
        title: 'Batch created',
        message: `${req.user!.displayName} created batch ${batch.name} (${batch.course.shortName}).`,
        link: `/batches/${batch.id}`,
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: [batch.course.trackId],
        batchId: batch.id,
        isDemo: batch.isDemo,
      });

      return res.status(201).json({ batch });
    } catch (err) {
      next(err);
    }
  },
);

// Admin, Main Trainer, or Trainer inside own track: update batch / timetable
router.patch(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(updateBatchSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.batch.findUnique({
        where: { id },
        include: { course: true, schedules: true },
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Batch not found');
      assertCanAccessBatch(req.user!, existing);

      const {
        name,
        courseId,
        trainerId,
        provider,
        classLink,
        studentsCount,
        startDate,
        endDate,
        status,
        daysOfWeek,
        startTime,
        endTime,
      } = req.body;

      const updated = await runSerializableScheduleTx(async (tx) => {
        if (trainerId !== undefined && trainerId !== existing.trainerId) {
          await tx.batchTrainerHistory.updateMany({
            where: { batchId: existing.id, unassignedAt: null },
            data: { unassignedAt: new Date() },
          });
          if (trainerId) {
            await tx.batchTrainerHistory.create({
              data: { batchId: existing.id, trainerId, assignedAt: new Date() },
            });
          }
        }

        if (daysOfWeek || startTime || endTime) {
          const dows = (daysOfWeek as number[]) || existing.schedules.map((s) => s.dayOfWeek);
          const sTime = startTime || existing.schedules[0]?.startTime || '17:30';
          const eTime = endTime || existing.schedules[0]?.endTime || '19:30';

          await tx.batchSchedule.deleteMany({ where: { batchId: existing.id } });
          await tx.batchSchedule.createMany({
            data: dows.map((dayOfWeek) => ({
              batchId: existing.id,
              dayOfWeek,
              startTime: sTime,
              endTime: eTime,
            })),
          });

          // Remove future uncompleted scheduled classes before regenerating
          await tx.scheduledClass.deleteMany({
            where: {
              batchId: existing.id,
              startAt: { gte: normalizeToIstDayUtc(new Date()) },
              status: ScheduledClassStatus.SCHEDULED,
            },
          });
        }

        const b = await tx.batch.update({
          where: { id: existing.id },
          data: {
            ...(name !== undefined ? { name } : {}),
            ...(courseId !== undefined ? { courseId } : {}),
            ...(trainerId !== undefined ? { trainerId: trainerId || null } : {}),
            ...(provider !== undefined ? { provider } : {}),
            ...(classLink !== undefined ? { classLink } : {}),
            ...(studentsCount !== undefined ? { studentsCount } : {}),
            ...(startDate !== undefined ? { startDate: normalizeToIstDayUtc(startDate) } : {}),
            ...(endDate !== undefined
              ? { endDate: endDate ? normalizeToIstDayUtc(endDate) : null }
              : {}),
            ...(status !== undefined ? { status } : {}),
          },
          include: { course: true, schedules: true },
        });

        if (daysOfWeek || startTime || endTime || startDate || endDate) {
          await generateBatchScheduledClasses(tx, existing.id, {
            horizonDays: 14,
            enforceConflict: true,
          });
        }

        return b;
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.BATCH_UPDATED,
        title: 'Batch updated',
        message: `${req.user!.displayName} updated batch ${updated.name}.`,
        link: `/batches/${updated.id}`,
        groupKey: `batch-updated:${updated.id}`,
        groupMessage: (c) => `${req.user!.displayName} updated ${updated.name} (${c} changes).`,
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: [updated.course.trackId],
        batchId: updated.id,
        isDemo: updated.isDemo,
      });

      return res.json({ batch: updated });
    } catch (err) {
      next(err);
    }
  },
);

// Admin: delete batch
router.delete('/:id', requireRoles(Role.ADMIN), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.batch.findUnique({
      where: { id },
      include: { course: { select: { trackId: true } } },
    });
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Batch not found');

    await prisma.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'DELETE_BATCH',
          entity: 'Batch',
          entityId: id,
          details: { name: existing.name },
          isDemo: existing.isDemo,
        },
      });
      await tx.batch.delete({ where: { id } });
    });

    await notifyEvent({
      actorId: req.user!.id,
      type: NotificationType.BATCH_DELETED,
      title: 'Batch removed',
      message: `${req.user!.displayName} deleted batch ${existing.name}.`,
      link: '/batches',
      includeEmployees: true,
      includeTrackTrainers: true,
      trackIds: [existing.course.trackId],
      isDemo: existing.isDemo,
    });

    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Download .ics calendar for the next class of a batch
router.get('/:id/ics', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const batch = await prisma.batch.findUnique({
      where: { id },
      include: {
        course: true,
        trainer: { select: { name: true, role: true, designation: true, deletedAt: true } },
        schedules: { orderBy: { dayOfWeek: 'asc' } },
        scheduledClasses: {
          where: { status: { not: ScheduledClassStatus.CANCELLED }, endAt: { gte: new Date() } },
          orderBy: { startAt: 'asc' },
          take: 1,
        },
      },
    });
    if (!batch) throw new AppError(404, 'NOT_FOUND', 'Batch not found');
    assertCanAccessBatch(req.user!, batch);

    const nextSc = batch.scheduledClasses[0];
    const fallbackSched = batch.schedules[0];
    const resolved = resolveIstScheduleWindow(
      getTodayIstString(),
      fallbackSched?.startTime || '17:30',
      fallbackSched?.endTime || '19:30',
    );
    const portalSetting = await getPortalSettings();
    const includeLink =
      req.user!.role !== Role.STUDENT || Boolean(portalSetting.studentsCanSeeJoinLink);

    const ics = buildClassIcs({
      id: nextSc?.id || batch.id,
      title: batch.course.title,
      batchName: batch.name,
      trainerLabel: batch.trainer ? formatPersonLabel(batch.trainer) : 'Trainer',
      startAt: nextSc?.startAt || resolved.startUtc,
      endAt: nextSc?.endAt || resolved.endUtc,
      location: includeLink ? batch.classLink : 'The Master Academy Classroom',
      status: nextSc?.status || 'SCHEDULED',
    });

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="batch-${batch.id}.ics"`);
    return res.send(ics);
  } catch (err) {
    next(err);
  }
});

export default router;
