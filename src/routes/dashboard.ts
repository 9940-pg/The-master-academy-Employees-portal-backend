import { Router } from 'express';
import { addDays } from 'date-fns';
import {
  NoticeAudience,
  Prisma,
  Role,
  ScheduledClassStatus,
  UserStatus,
} from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import {
  formatIst,
  getCurrentIstWeekBounds,
  getIstDayOfWeek,
  getTodayIstString,
  normalizeToIstDayUtc,
  resolveIstScheduleWindow,
} from '../utils/time.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { computeProfileCompletion } from '../services/profileCompletion.js';
import { computeJoinWindow } from './batches.js';
import { isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';
import { getPortalSettings } from '../services/scheduler.js';
import {
  buildPrismaFieldSearchOr,
  buildPrismaTokenIntersectionAnd,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';

const router = Router();
router.use(authenticate);

// Admin & Employee (read-only) dashboard with optional track filter
router.get('/admin', requireRoles(Role.ADMIN, Role.EMPLOYEE), async (req, res, next) => {
  try {
    const now = new Date();
    const { weekStartUtc, weekEndUtc, days } = getCurrentIstWeekBounds(now);
    const prevWeekStartUtc = new Date(weekStartUtc.getTime() - 7 * 24 * 60 * 60 * 1000);
    const prevWeekEndUtc = new Date(weekStartUtc.getTime() - 1);
    const todayIst = getTodayIstString(now);
    const todayDateUtc = normalizeToIstDayUtc(todayIst);
    const todayDow = getIstDayOfWeek(now);

    const trackId =
      typeof req.query.trackId === 'string' && req.query.trackId !== 'all'
        ? req.query.trackId
        : undefined;
    const rangeDays =
      Number(req.query.days) === 14 ? 14 : Number(req.query.days) === 30 ? 30 : 7;
    const rangeStartUtc = new Date(weekEndUtc.getTime() - rangeDays * 24 * 60 * 60 * 1000);

    const trackCourseFilter = trackId ? { course: { trackId } } : {};
    const sessionTrackFilter = trackId ? { batch: { course: { trackId } } } : {};

    const [
      activeTrainers,
      activeBatches,
      weekSessions,
      prevWeekSessions,
      rangeSessions,
      recentSessions,
      todayScheduledRows,
      notifications,
      unreadCount,
      demoCount,
      tracks,
      activeStudentsCount,
      recentAuditRows,
    ] = await Promise.all([
      prisma.user.count({
        where: {
          role: { in: [Role.TRAINER, Role.MAIN_TRAINER] },
          status: UserStatus.ACTIVE,
          deletedAt: null,
          ...(trackId ? { tracks: { some: { trackId } } } : {}),
        },
      }),
      prisma.batch.count({
        where: { status: 'ACTIVE', ...trackCourseFilter },
      }),
      prisma.session.findMany({
        where: { date: { gte: weekStartUtc, lte: weekEndUtc }, ...sessionTrackFilter },
        select: { date: true, studentsPresent: true },
      }),
      prisma.session.findMany({
        where: { date: { gte: prevWeekStartUtc, lte: prevWeekEndUtc }, ...sessionTrackFilter },
        select: { studentsPresent: true },
      }),
      rangeDays > 7
        ? prisma.session.findMany({
          where: { date: { gte: rangeStartUtc, lte: weekEndUtc }, ...sessionTrackFilter },
          select: { date: true, studentsPresent: true },
        })
        : Promise.resolve(null),
      prisma.session.findMany({
        where: sessionTrackFilter,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        take: 5,
        include: {
          trainer: {
            select: { id: true, name: true, role: true, designation: true, deletedAt: true },
          },
          batch: { include: { course: { select: { shortName: true } } } },
          topic: { select: { title: true } },
        },
      }),
      prisma.scheduledClass.findMany({
        where: {
          date: todayDateUtc,
          batch: { status: 'ACTIVE', ...trackCourseFilter },
        },
        include: {
          cancelledBy: {
            select: { id: true, name: true, role: true, designation: true, deletedAt: true },
          },
          batch: {
            include: {
              course: { select: { title: true, shortName: true, track: { select: { name: true } } } },
              trainer: {
                select: {
                  id: true,
                  name: true,
                  role: true,
                  designation: true,
                  deletedAt: true,
                  profile: { select: { photoUrl: true } },
                },
              },
            },
          },
        },
        orderBy: { startAt: 'asc' },
      }),
      prisma.notification.findMany({
        where: { userId: req.user!.id },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      prisma.notification.count({
        where: { userId: req.user!.id, readAt: null },
      }),
      prisma.user.count({ where: { isDemo: true, deletedAt: null } }),
      prisma.track.findMany({ orderBy: { createdAt: 'asc' }, select: { id: true, name: true } }),
      prisma.user.count({
        where: {
          role: Role.STUDENT,
          deletedAt: null,
          status: { not: UserStatus.INACTIVE },
          ...(trackId ? { studentProfile: { is: { trackId } } } : {}),
        },
      }),
      prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: 8,
        include: {
          user: { select: { name: true, role: true, designation: true, deletedAt: true } },
        },
      }),
    ]);

    const sessionsThisWeek = weekSessions.length;
    const studentsPresentThisWeek = weekSessions.reduce((sum, s) => sum + s.studentsPresent, 0);
    const prevSessionsThisWeek = prevWeekSessions.length;
    const prevStudentsPresentThisWeek = prevWeekSessions.reduce(
      (sum, s) => sum + s.studentsPresent,
      0,
    );

    const calcPctDelta = (curr: number, prev: number): number | null => {
      if (prev === 0) return curr === 0 ? 0 : null;
      return Math.round(((curr - prev) / prev) * 100);
    };

    let weeklyChart: Array<{ day: string; dateStr: string; studentsPresent: number }>;
    if (rangeDays === 7 || !rangeSessions) {
      weeklyChart = days.map((d) => {
        const total = weekSessions
          .filter((s) => formatIst(s.date, 'yyyy-MM-dd') === d.dateStr)
          .reduce((sum, s) => sum + s.studentsPresent, 0);
        return { day: d.label, dateStr: d.dateStr, studentsPresent: total };
      });
    } else {
      const buckets: Array<{ day: string; dateStr: string; studentsPresent: number }> = [];
      for (let i = rangeDays - 1; i >= 0; i--) {
        const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
        const dateStr = formatIst(d, 'yyyy-MM-dd');
        const label = formatIst(d, 'dd MMM');
        const total = rangeSessions
          .filter((s) => formatIst(s.date, 'yyyy-MM-dd') === dateStr)
          .reduce((sum, s) => sum + s.studentsPresent, 0);
        buckets.push({ day: label, dateStr, studentsPresent: total });
      }
      weeklyChart = buckets;
    }

    // Fallback to BatchSchedule if today's ScheduledClass rows weren't generated yet
    let todaysClasses = todayScheduledRows.map((sc) => ({
      scheduledClassId: sc.id,
      batchId: sc.batchId,
      batchName: sc.batch.name,
      courseTitle: sc.batch.course.title,
      courseShortName: sc.batch.course.shortName,
      trackName: sc.batch.course.track.name,
      trainerName: sc.batch.trainer?.name || 'Unassigned',
      trainerLabel: sc.batch.trainer ? formatPersonLabel(sc.batch.trainer) : 'Unassigned',
      trainerPhotoUrl: sc.batch.trainer?.profile?.photoUrl ?? null,
      provider: sc.batch.provider,
      classLink: sc.classLink || sc.batch.classLink,
      hasLink: Boolean(sc.classLink || sc.batch.classLink),
      studentsCount: sc.batch.studentsCount,
      status: sc.status,
      cancelReason: sc.cancelReason,
      cancelledAt: sc.cancelledAt,
      cancelledAtIst: sc.cancelledAt ? formatIst(sc.cancelledAt, 'dd MMM yyyy, h:mm a') : null,
      cancelledByLabel: sc.cancelledBy ? formatPersonLabel(sc.cancelledBy) : null,
      startTime: formatIst(sc.startAt, 'HH:mm'),
      endTime: formatIst(sc.endAt, 'HH:mm'),
      startsAtUtc: sc.startAt.toISOString(),
      endsAtUtc: sc.endAt.toISOString(),
      timeRangeIst: `${formatIst(sc.startAt, 'h:mm')} – ${formatIst(sc.endAt, 'h:mm a')}`,
    }));

    if (todaysClasses.length === 0) {
      const fallbackBatches = await prisma.batch.findMany({
        where: {
          status: 'ACTIVE',
          schedules: { some: { dayOfWeek: todayDow } },
          ...trackCourseFilter,
        },
        include: {
          course: { select: { title: true, shortName: true, track: { select: { name: true } } } },
          trainer: {
            select: {
              id: true,
              name: true,
              role: true,
              designation: true,
              deletedAt: true,
              profile: { select: { photoUrl: true } },
            },
          },
          schedules: { where: { dayOfWeek: todayDow } },
        },
      });
      todaysClasses = fallbackBatches.map((b) => {
        const sched = b.schedules[0];
        const sTime = sched?.startTime || '17:30';
        const eTime = sched?.endTime || '19:30';
        const { startUtc, endUtc } = resolveIstScheduleWindow(todayIst, sTime, eTime);
        return {
          scheduledClassId: b.id,
          batchId: b.id,
          batchName: b.name,
          courseTitle: b.course.title,
          courseShortName: b.course.shortName,
          trackName: b.course.track.name,
          trainerName: b.trainer?.name || 'Unassigned',
          trainerLabel: b.trainer ? formatPersonLabel(b.trainer) : 'Unassigned',
          trainerPhotoUrl: b.trainer?.profile?.photoUrl ?? null,
          provider: b.provider,
          classLink: b.classLink,
          hasLink: Boolean(b.classLink),
          studentsCount: b.studentsCount,
          status: 'SCHEDULED' as ScheduledClassStatus,
          cancelReason: null,
          cancelledAt: null,
          cancelledAtIst: null,
          cancelledByLabel: null,
          startTime: sTime,
          endTime: eTime,
          startsAtUtc: startUtc.toISOString(),
          endsAtUtc: endUtc.toISOString(),
          timeRangeIst: `${formatIst(startUtc, 'h:mm')} – ${formatIst(endUtc, 'h:mm a')}`,
        };
      });
    }

    return res.json({
      todayIstFull: formatIst(now, 'EEEE, dd MMM yyyy'),
      tracks,
      stats: {
        activeTrainers,
        activeBatches,
        activeStudents: activeStudentsCount,
        sessionsThisWeek,
        studentsPresentThisWeek,
        prevSessionsThisWeek,
        prevStudentsPresentThisWeek,
        sessionsDeltaPct: calcPctDelta(sessionsThisWeek, prevSessionsThisWeek),
        studentsDeltaPct: calcPctDelta(studentsPresentThisWeek, prevStudentsPresentThisWeek),
      },
      weeklyChart,
      recentSessions: recentSessions.map((s) => ({
        id: s.id,
        trainerName: s.trainer.name,
        trainerLabel: formatPersonLabel(s.trainer),
        batchName: s.batch.name,
        courseShortName: s.batch.course.shortName,
        shortDateIst: formatIst(s.date, 'dd MMM'),
        studentsPresent: s.studentsPresent,
        status: s.status,
      })),
      todaysClasses,
      notifications,
      unreadCount,
      recentActivity: recentAuditRows.map((a) => ({
        id: a.id,
        action: a.action,
        entity: a.entity,
        actorLabel: a.user ? formatPersonLabel(a.user) : 'System',
        timeIst: formatIst(a.createdAt, 'dd MMM, h:mm a'),
        createdAt: a.createdAt,
      })),
      hasDemoData:
        process.env.NODE_ENV !== 'production' &&
        process.env.DEMO_MODE !== 'false' &&
        demoCount > 0,
    });
  } catch (err) {
    next(err);
  }
});

// Trainer & Main Trainer dashboard (strictly track-scoped)
router.get(
  '/trainer',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const now = new Date();
      const todayIst = getTodayIstString(now);
      const todayDateUtc = normalizeToIstDayUtc(todayIst);
      const todayDow = getIstDayOfWeek(now);
      const allowedTracks = resolveAllowedTrackFilter(req.user!);

      const batchWhere: Prisma.BatchWhereInput = {
        status: { in: ['ACTIVE', 'UPCOMING'] },
        ...(allowedTracks ? { course: { trackId: { in: allowedTracks } } } : {}),
        ...(req.user!.role === Role.TRAINER ? { trainerId: req.user!.id } : {}),
      };

      const [user, batches, recentOwnSessions] = await Promise.all([
        prisma.user.findUnique({
          where: { id: req.user!.id },
          include: { profile: true, tracks: { include: { track: true } } },
        }),
        prisma.batch.findMany({
          where: batchWhere,
          orderBy: { createdAt: 'asc' },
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
            schedules: { orderBy: { dayOfWeek: 'asc' } },
            scheduledClasses: {
              where: { date: todayDateUtc },
              orderBy: { startAt: 'asc' },
              include: {
                topic: true,
                cancelledBy: {
                  select: { id: true, name: true, role: true, designation: true, deletedAt: true },
                },
              },
            },
            topicProgress: true,
          },
        }),
        prisma.session.findMany({
          where: {
            trainerId: req.user!.id,
            ...(allowedTracks ? { batch: { course: { trackId: { in: allowedTracks } } } } : {}),
          },
          orderBy: { date: 'desc' },
          take: 5,
          include: { batch: true, topic: true },
        }),
      ]);

      const primaryBatch =
        batches.find((b) => b.trainerId === req.user!.id && b.status === 'ACTIVE') ||
        batches.find((b) => b.status === 'ACTIVE') ||
        batches[0] ||
        null;

      let heroClass: any = null;
      let curriculumProgress: any = null;

      if (primaryBatch) {
        const allTopics = primaryBatch.course.modules.flatMap((m) => m.topics);
        const coveredSet = new Set(primaryBatch.topicProgress.map((p) => p.topicId));
        const nextTopic = allTopics.find((t) => !coveredSet.has(t.id)) ?? allTopics[0] ?? null;

        const todaySched =
          primaryBatch.schedules.find((s) => s.dayOfWeek === todayDow) ||
          primaryBatch.schedules[0];
        const scheduledToday = primaryBatch.scheduledClasses[0];

        const resolved = resolveIstScheduleWindow(
          todayIst,
          todaySched?.startTime || '17:30',
          todaySched?.endTime || '19:30',
        );
        const startUtc = scheduledToday?.startAt || resolved.startUtc;
        const endUtc = scheduledToday?.endAt || resolved.endUtc;
        const joinWindow = computeJoinWindow(startUtc, endUtc, now);

        heroClass = {
          scheduledClassId: scheduledToday?.id ?? null,
          batchId: primaryBatch.id,
          batchName: primaryBatch.name,
          courseTitle: primaryBatch.course.title,
          courseShortName: primaryBatch.course.shortName,
          trackName: primaryBatch.course.track.name,
          dateIst: formatIst(startUtc, 'dd MMM yyyy'),
          timeRangeIst: `${formatIst(startUtc, 'h:mm')} – ${formatIst(endUtc, 'h:mm a')} IST`,
          startTime: formatIst(startUtc, 'HH:mm'),
          endTime: formatIst(endUtc, 'HH:mm'),
          topicTitle: scheduledToday?.topic?.title || nextTopic?.title || 'Course Session',
          provider: primaryBatch.provider,
          classLink: scheduledToday?.classLink || primaryBatch.classLink,
          status: scheduledToday?.status || ScheduledClassStatus.SCHEDULED,
          cancelReason: scheduledToday?.cancelReason || null,
          cancelledAt: scheduledToday?.cancelledAt || null,
          cancelledAtIst: scheduledToday?.cancelledAt
            ? formatIst(scheduledToday.cancelledAt, 'dd MMM yyyy, h:mm a')
            : null,
          cancelledByLabel: scheduledToday?.cancelledBy
            ? formatPersonLabel(scheduledToday.cancelledBy)
            : null,
          joinWindow,
        };

        curriculumProgress = {
          batchId: primaryBatch.id,
          batchName: primaryBatch.name,
          courseTitle: primaryBatch.course.title,
          covered: coveredSet.size,
          total: allTopics.length,
          percent: allTopics.length > 0 ? Math.round((coveredSet.size / allTopics.length) * 100) : 0,
          moduleNames: primaryBatch.course.modules.map((m) => m.title),
          nextTopics: allTopics
            .filter((t) => !coveredSet.has(t.id))
            .slice(0, 3)
            .map((t) => t.title),
        };
      }

      return res.json({
        todayIst,
        profileCompletion: computeProfileCompletion(user?.profile),
        primaryCourseShortName: primaryBatch?.course.shortName || null,
        tracks: user?.tracks.map((t) => t.track.name) || [],
        heroClass,
        curriculumProgress,
        myBatches: batches.map((b) => {
          const allTopics = b.course.modules.flatMap((m) => m.topics);
          const coveredSet = new Set(b.topicProgress.map((p) => p.topicId));
          return {
            id: b.id,
            name: b.name,
            courseTitle: b.course.title,
            courseShortName: b.course.shortName,
            topics: allTopics.map((t) => ({
              id: t.id,
              title: t.title,
              covered: coveredSet.has(t.id),
            })),
          };
        }),
        recentOwnSessions: recentOwnSessions.map((s) => ({
          id: s.id,
          batchName: s.batch.name,
          topicTitle: s.topic.title,
          dateIst: formatIst(s.date, 'dd MMM yyyy'),
          studentsPresent: s.studentsPresent,
          status: s.status,
        })),
      });
    } catch (err) {
      next(err);
    }
  },
);

// Student Home dashboard (strictly scoped to student's own track & batch)
router.get('/student', requireRoles(Role.STUDENT), async (req, res, next) => {
  try {
    const now = new Date();
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      include: {
        studentProfile: {
          include: {
            track: true,
            batch: {
              include: {
                course: {
                  include: {
                    modules: { include: { topics: true } },
                  },
                },
                trainer: {
                  select: {
                    id: true,
                    name: true,
                    role: true,
                    designation: true,
                    deletedAt: true,
                    profile: { select: { photoUrl: true, bio: true } },
                  },
                },
                topicProgress: true,
              },
            },
          },
        },
      },
    });

    const sp = user?.studentProfile;
    const portalSetting = await getPortalSettings();
    const allowJoin = Boolean(portalSetting.studentsCanSeeJoinLink);

    let nextClass: any = null;
    let attendanceSummary: any = null;

    if (sp?.batch) {
      const nextSc = await prisma.scheduledClass.findFirst({
        where: {
          batchId: sp.batch.id,
          endAt: { gte: now },
        },
        orderBy: { startAt: 'asc' },
        include: {
          topic: true,
          cancelledBy: {
            select: { id: true, name: true, role: true, designation: true, deletedAt: true },
          },
        },
      });

      if (nextSc) {
        nextClass = {
          scheduledClassId: nextSc.id,
          batchId: sp.batch.id,
          batchName: sp.batch.name,
          courseTitle: sp.batch.course.title,
          courseShortName: sp.batch.course.shortName,
          dateIst: formatIst(nextSc.startAt, 'EEE, dd MMM yyyy'),
          timeRangeIst: `${formatIst(nextSc.startAt, 'h:mm a')} – ${formatIst(nextSc.endAt, 'h:mm a')} IST`,
          startTime: formatIst(nextSc.startAt, 'HH:mm'),
          endTime: formatIst(nextSc.endAt, 'HH:mm'),
          startsAtUtc: nextSc.startAt.toISOString(),
          endsAtUtc: nextSc.endAt.toISOString(),
          topicTitle: nextSc.topic?.title || 'Scheduled Session',
          trainerLabel: sp.batch.trainer ? formatPersonLabel(sp.batch.trainer) : 'Faculty',
          trainerPhotoUrl: sp.batch.trainer?.profile?.photoUrl ?? null,
          status: nextSc.status,
          cancelReason: nextSc.cancelReason,
          cancelledAt: nextSc.cancelledAt,
          cancelledAtIst: nextSc.cancelledAt ? formatIst(nextSc.cancelledAt, 'dd MMM yyyy, h:mm a') : null,
          cancelledByLabel: nextSc.cancelledBy ? formatPersonLabel(nextSc.cancelledBy) : null,
          classLink: allowJoin ? nextSc.classLink || sp.batch.classLink : null,
          studentsCanSeeJoinLink: allowJoin,
        };
      }

      const [sessionsLogged, scheduledCompleted, totalTopics, recentBatchSessions] = await Promise.all([
        prisma.session.count({ where: { batchId: sp.batch.id } }),
        prisma.scheduledClass.count({
          where: {
            batchId: sp.batch.id,
            status: { in: [ScheduledClassStatus.COMPLETED, ScheduledClassStatus.LIVE] },
          },
        }),
        Promise.resolve(sp.batch.course.modules.reduce((acc, m) => acc + m.topics.length, 0)),
        prisma.session.findMany({
          where: {
            batchId: sp.batch.id,
            date: { gte: addDays(normalizeToIstDayUtc(new Date()), -13) },
          },
          select: { date: true, studentsPresent: true },
          orderBy: { date: 'asc' },
        }),
      ]);

      const heldSet = new Set(recentBatchSessions.map((s) => formatIst(s.date, 'yyyy-MM-dd')));
      const heatmapDays = Array.from({ length: 14 }, (_, idx) => {
        const d = addDays(normalizeToIstDayUtc(new Date()), idx - 13);
        const key = formatIst(d, 'yyyy-MM-dd');
        return {
          dateKey: key,
          label: formatIst(d, 'dd MMM'),
          attended: heldSet.has(key),
        };
      });

      const progressPercent =
        totalTopics > 0 ? Math.round((sp.batch.topicProgress.length / totalTopics) * 100) : 0;
      const denom = Math.max(sessionsLogged, scheduledCompleted, 1);
      const attendancePercent = Math.min(100, Math.round((sessionsLogged / denom) * 100));

      attendanceSummary = {
        trackName: sp.track?.name || '',
        batchName: sp.batch.name,
        sessionsCompleted: sessionsLogged,
        topicsCovered: sp.batch.topicProgress.length,
        totalTopics,
        progressPercent,
        attendancePercent: sessionsLogged > 0 ? attendancePercent : 0,
        certificateReady: progressPercent >= 80,
        heatmapDays,
      };
    }

    // Active notices (pinned or important first) matching ALL_STUDENTS, track, or batch
    const noticeOr: Prisma.NoticeWhereInput[] = [{ audience: NoticeAudience.ALL_STUDENTS }];
    if (sp?.trackId) noticeOr.push({ audience: NoticeAudience.TRACK, trackId: sp.trackId });
    if (sp?.batchId) noticeOr.push({ audience: NoticeAudience.BATCH, batchId: sp.batchId });

    const [notices, materials, demoCount] = await Promise.all([
      prisma.notice.findMany({
        where: {
          deletedAt: null,
          AND: [{ OR: noticeOr }, { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
        },
        orderBy: [{ pinned: 'desc' }, { createdAt: 'desc' }],
        take: 4,
        include: {
          createdBy: {
            select: { name: true, role: true, designation: true, deletedAt: true },
          },
        },
      }),
      sp?.batchId || sp?.trackId
        ? prisma.studyMaterial.findMany({
          where: {
            deletedAt: null,
            OR: [
              ...(sp.batchId ? [{ batchId: sp.batchId }] : []),
              ...(sp.trackId ? [{ trackId: sp.trackId, batchId: null }] : []),
            ],
          },
          orderBy: { createdAt: 'desc' },
          take: 4,
        })
        : Promise.resolve([]),
      prisma.user.count({ where: { isDemo: true, deletedAt: null } }),
    ]);

    return res.json({
      greetingName: user?.name.split(' ')[0] || 'Student',
      studentsCanSeeJoinLink: allowJoin,
      nextClass,
      attendanceSummary,
      notices: notices.map((n) => ({
        id: n.id,
        title: n.title,
        message: n.message,
        priority: n.priority,
        pinned: n.pinned,
        authorLabel: formatPersonLabel(n.createdBy),
        createdAt: n.createdAt,
        createdAtIst: formatIst(n.createdAt, 'dd MMM yyyy, h:mm a'),
        createdDateIst: formatIst(n.createdAt, 'dd MMMM yyyy'),
        createdTimeIst: formatIst(n.createdAt, 'h:mm a'),
        editedAt: n.editedAt,
        editedAtIst: n.editedAt ? formatIst(n.editedAt, 'dd MMM yyyy, h:mm a') : null,
        editedDateIst: n.editedAt ? formatIst(n.editedAt, 'dd MMMM yyyy') : null,
        editedTimeIst: n.editedAt ? formatIst(n.editedAt, 'h:mm a') : null,
        isEdited: Boolean(n.editedAt),
        isNew: Date.now() - n.createdAt.getTime() <= 48 * 60 * 60 * 1000,
      })),
      recentMaterials: materials.map((m) => ({
        id: m.id,
        title: m.title,
        kind: m.kind,
        fileUrl: m.fileUrl,
        externalUrl: m.externalUrl,
        createdAtIst: formatIst(m.createdAt, 'dd MMM yyyy'),
      })),
      hasDemoData:
        process.env.NODE_ENV !== 'production' &&
        process.env.DEMO_MODE !== 'false' &&
        demoCount > 0,
    });
  } catch (err) {
    next(err);
  }
});

// Global top-bar search strictly filtered by role, track, batch, and deletedAt: null
router.get('/search', async (req, res, next) => {
  try {
    const rawQ =
      typeof req.query.q === 'string'
        ? req.query.q
        : typeof req.query.search === 'string'
          ? req.query.search
          : '';
    const typeFilter =
      typeof req.query.type === 'string' ? req.query.type.toLowerCase() : 'all';
    const limit = Math.min(20, Math.max(3, Number(req.query.limit) || 8));
    const parsed = parseSearchQuery(rawQ);

    if (!parsed.hasQuery) {
      return res.json({
        trainers: [],
        students: [],
        batches: [],
        classes: [],
        sessions: [],
        topics: [],
        notices: [],
        materials: [],
        meta: { normalizedQuery: '', tokens: [], totalCount: 0, type: typeFilter },
      });
    }

    const wantAll = typeFilter === 'all' || !typeFilter;
    const want = (category: string) =>
      wantAll ||
      typeFilter === category ||
      (typeFilter === 'people' && (category === 'trainers' || category === 'students'));

    const role = req.user!.role;
    const isFullScope = role === Role.ADMIN || role === Role.EMPLOYEE;
    const isTrainer = isTrainerRole(req.user!);
    const now = new Date();

    const applySlice = <T>(
      items: T[],
      getFields: (item: T) => Array<{ value?: string | null; weight?: number }>,
    ) => rankSearchResults(items, parsed, getFields).slice(0, limit);

    if (role === Role.STUDENT) {
      const studentNoticeOr: Prisma.NoticeWhereInput[] = [{ audience: NoticeAudience.ALL_STUDENTS }];
      if (req.user!.studentTrackId) {
        studentNoticeOr.push({ audience: NoticeAudience.TRACK, trackId: req.user!.studentTrackId });
      }
      if (req.user!.studentBatchId) {
        studentNoticeOr.push({ audience: NoticeAudience.BATCH, batchId: req.user!.studentBatchId });
      }

      const [batchRows, classRows, topicRows, noticeRows, materialRows] = await Promise.all([
        (want('batches') || want('trainers')) && req.user!.studentBatchId
          ? prisma.batch.findMany({
            where: {
              id: req.user!.studentBatchId,
              OR: buildPrismaFieldSearchOr<Prisma.BatchWhereInput>(parsed, (term) => [
                { id: { contains: term, mode: 'insensitive' } },
                { name: { contains: term, mode: 'insensitive' } },
                { course: { title: { contains: term, mode: 'insensitive' } } },
                { course: { shortName: { contains: term, mode: 'insensitive' } } },
                { trainer: { name: { contains: term, mode: 'insensitive' } } },
              ]),
            },
            select: {
              id: true,
              name: true,
              course: { select: { title: true, shortName: true } },
              trainer: {
                select: {
                  id: true,
                  name: true,
                  role: true,
                  designation: true,
                  deletedAt: true,
                  profile: { select: { photoUrl: true } },
                },
              },
            },
            take: 10,
          })
          : Promise.resolve([]),
        want('classes') && req.user!.studentBatchId
          ? prisma.scheduledClass.findMany({
            where: {
              batchId: req.user!.studentBatchId,
              OR: buildPrismaFieldSearchOr<Prisma.ScheduledClassWhereInput>(parsed, (term) => [
                { batch: { name: { contains: term, mode: 'insensitive' } } },
                { batch: { course: { title: { contains: term, mode: 'insensitive' } } } },
                { topic: { title: { contains: term, mode: 'insensitive' } } },
                { cancelReason: { contains: term, mode: 'insensitive' } },
              ]),
            },
            select: {
              id: true,
              startAt: true,
              endAt: true,
              status: true,
              batch: { select: { id: true, name: true, course: { select: { shortName: true } } } },
              topic: { select: { title: true } },
            },
            orderBy: { startAt: 'desc' },
            take: 25,
          })
          : Promise.resolve([]),
        want('topics') && req.user!.studentTrackId
          ? prisma.topic.findMany({
            where: {
              module: { course: { trackId: req.user!.studentTrackId } },
              OR: buildPrismaFieldSearchOr<Prisma.TopicWhereInput>(parsed, (term) => [
                { title: { contains: term, mode: 'insensitive' } },
                { module: { title: { contains: term, mode: 'insensitive' } } },
                { module: { course: { title: { contains: term, mode: 'insensitive' } } } },
              ]),
            },
            select: {
              id: true,
              title: true,
              durationMinutes: true,
              module: {
                select: {
                  title: true,
                  course: { select: { id: true, title: true, shortName: true } },
                },
              },
            },
            take: 30,
          })
          : Promise.resolve([]),
        want('notices')
          ? prisma.notice.findMany({
            where: {
              deletedAt: null,
              AND: [
                { OR: studentNoticeOr },
                { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                {
                  OR: buildPrismaFieldSearchOr<Prisma.NoticeWhereInput>(parsed, (term) => [
                    { title: { contains: term, mode: 'insensitive' } },
                    { message: { contains: term, mode: 'insensitive' } },
                    { track: { name: { contains: term, mode: 'insensitive' } } },
                    { batch: { name: { contains: term, mode: 'insensitive' } } },
                  ]),
                },
              ],
            },
            select: {
              id: true,
              title: true,
              message: true,
              priority: true,
              createdAt: true,
              track: { select: { name: true } },
              batch: { select: { name: true } },
            },
            take: 25,
          })
          : Promise.resolve([]),
        want('materials') && (req.user!.studentBatchId || req.user!.studentTrackId)
          ? prisma.studyMaterial.findMany({
            where: {
              deletedAt: null,
              AND: [
                {
                  OR: [
                    ...(req.user!.studentBatchId
                      ? [{ batchId: req.user!.studentBatchId }]
                      : []),
                    ...(req.user!.studentTrackId
                      ? [{ trackId: req.user!.studentTrackId, batchId: null }]
                      : []),
                  ],
                },
                {
                  OR: buildPrismaFieldSearchOr<Prisma.StudyMaterialWhereInput>(parsed, (term) => [
                    { title: { contains: term, mode: 'insensitive' } },
                    { description: { contains: term, mode: 'insensitive' } },
                    { originalName: { contains: term, mode: 'insensitive' } },
                  ]),
                },
              ],
            },
            select: {
              id: true,
              title: true,
              description: true,
              kind: true,
              originalName: true,
              createdAt: true,
              track: { select: { name: true } },
              batch: { select: { name: true } },
            },
            take: 25,
          })
          : Promise.resolve([]),
      ]);

      const rankedTrainers = want('trainers')
        ? applySlice(
          batchRows
            .map((b) => b.trainer)
            .filter((t): t is NonNullable<typeof t> => Boolean(t && !t.deletedAt)),
          (t) => [
            { value: t.name, weight: 3 },
            { value: t.designation, weight: 1.5 },
          ],
        )
        : [];
      const rankedBatches = want('batches')
        ? applySlice(batchRows, (b) => [
          { value: b.name, weight: 3 },
          { value: b.id, weight: 2.5 },
          { value: b.course.title, weight: 2.2 },
          { value: b.course.shortName, weight: 2 },
          { value: b.trainer?.name, weight: 1.5 },
        ])
        : [];
      const rankedClasses = applySlice(classRows, (c) => [
        { value: c.topic?.title, weight: 3 },
        { value: c.batch.name, weight: 2.5 },
        { value: c.batch.course.shortName, weight: 2 },
        { value: c.status, weight: 1 },
      ]);
      const rankedTopics = applySlice(topicRows, (t) => [
        { value: t.title, weight: 3 },
        { value: t.module.title, weight: 2 },
        { value: t.module.course.title, weight: 2 },
        { value: t.module.course.shortName, weight: 1.5 },
      ]);
      const rankedNotices = applySlice(noticeRows, (n) => [
        { value: n.title, weight: 3 },
        { value: n.message, weight: 1.5 },
        { value: n.batch?.name, weight: 1.2 },
        { value: n.track?.name, weight: 1.2 },
      ]);
      const rankedMaterials = applySlice(materialRows, (m) => [
        { value: m.title, weight: 3 },
        { value: m.description, weight: 1.5 },
        { value: m.originalName, weight: 1.5 },
        { value: m.batch?.name, weight: 1.2 },
      ]);

      const totalCount =
        rankedTrainers.length +
        rankedBatches.length +
        rankedClasses.length +
        rankedTopics.length +
        rankedNotices.length +
        rankedMaterials.length;

      return res.json({
        trainers: rankedTrainers.map(({ item: t, score, matchedTerms }) => ({
          id: t.id,
          name: t.name,
          displayName: formatPersonLabel(t),
          email: null,
          role: t.role,
          status: 'ACTIVE',
          photoUrl: t.profile?.photoUrl ?? null,
          score,
          matchedTerms,
        })),
        students: [],
        batches: rankedBatches.map(({ item: b, score, matchedTerms }) => ({
          id: b.id,
          name: b.name,
          courseTitle: b.course.title,
          courseShortName: b.course.shortName,
          trainerName: b.trainer ? formatPersonLabel(b.trainer) : 'Unassigned',
          score,
          matchedTerms,
        })),
        classes: rankedClasses.map(({ item: c, score, matchedTerms }) => ({
          id: c.id,
          batchId: c.batch.id,
          batchName: c.batch.name,
          courseShortName: c.batch.course.shortName,
          topicTitle: c.topic?.title || 'Scheduled Session',
          dateIst: formatIst(c.startAt, 'dd MMM yyyy'),
          timeRangeIst: `${formatIst(c.startAt, 'h:mm a')} – ${formatIst(c.endAt, 'h:mm a')}`,
          status: c.status,
          score,
          matchedTerms,
        })),
        sessions: [],
        topics: rankedTopics.map(({ item: t, score, matchedTerms }) => ({
          id: t.id,
          title: t.title,
          durationMinutes: t.durationMinutes,
          moduleTitle: t.module.title,
          courseId: t.module.course.id,
          courseShortName: t.module.course.shortName,
          score,
          matchedTerms,
        })),
        notices: rankedNotices.map(({ item: n, score, matchedTerms }) => ({
          id: n.id,
          title: n.title,
          priority: n.priority,
          createdAtIst: formatIst(n.createdAt, 'dd MMM yyyy, h:mm a'),
          score,
          matchedTerms,
        })),
        materials: rankedMaterials.map(({ item: m, score, matchedTerms }) => ({
          id: m.id,
          title: m.title,
          kind: m.kind,
          createdAtIst: formatIst(m.createdAt, 'dd MMM yyyy'),
          score,
          matchedTerms,
        })),
        meta: {
          normalizedQuery: parsed.normalized,
          tokens: parsed.tokens,
          totalCount,
          type: typeFilter,
        },
      });
    }

    const trackFilter = isTrainer ? { trackId: { in: req.user!.trackIds } } : {};
    const noticeAccessOr: Prisma.NoticeWhereInput[] = isTrainer
      ? [
        { audience: NoticeAudience.ALL_STUDENTS },
        { trackId: { in: req.user!.trackIds } },
        { batch: { course: { trackId: { in: req.user!.trackIds } } } },
      ]
      : [];

    const [
      trainerRows,
      studentRows,
      batchRows,
      classRows,
      sessionRows,
      topicRows,
      noticeRows,
      materialRows,
    ] = await Promise.all([
      want('trainers')
        ? prisma.user.findMany({
          where: {
            deletedAt: null,
            role: isFullScope
              ? { in: [Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER] }
              : { in: [Role.MAIN_TRAINER, Role.TRAINER] },
            ...(isTrainer ? { tracks: { some: { trackId: { in: req.user!.trackIds } } } } : {}),
            OR: buildPrismaFieldSearchOr<Prisma.UserWhereInput>(parsed, (term) => [
              { id: { contains: term, mode: 'insensitive' } },
              { name: { contains: term, mode: 'insensitive' } },
              { email: { contains: term, mode: 'insensitive' } },
              { designation: { contains: term, mode: 'insensitive' } },
              { tracks: { some: { track: { name: { contains: term, mode: 'insensitive' } } } } },
            ]),
          },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            designation: true,
            status: true,
            profile: { select: { photoUrl: true } },
            tracks: { select: { track: { select: { name: true } } } },
          },
          take: 40,
        })
        : Promise.resolve([]),
      want('students')
        ? prisma.user.findMany({
          where: {
            deletedAt: null,
            role: Role.STUDENT,
            ...(isTrainer
              ? { studentProfile: { is: { trackId: { in: req.user!.trackIds } } } }
              : {}),
            ...(parsed.tokens.length >= 2
              ? {
                AND: buildPrismaTokenIntersectionAnd<Prisma.UserWhereInput>(parsed, (term) => [
                  { id: { contains: term, mode: 'insensitive' } },
                  { name: { contains: term, mode: 'insensitive' } },
                  { email: { contains: term, mode: 'insensitive' } },
                  { studentProfile: { is: { college: { contains: term, mode: 'insensitive' } } } },
                  { studentProfile: { is: { phone: { contains: term, mode: 'insensitive' } } } },
                  {
                    studentProfile: {
                      is: { batch: { name: { contains: term, mode: 'insensitive' } } },
                    },
                  },
                  {
                    studentProfile: {
                      is: { track: { name: { contains: term, mode: 'insensitive' } } },
                    },
                  },
                ]),
              }
              : {
                OR: [
                  ...buildPrismaFieldSearchOr<Prisma.UserWhereInput>(parsed, (term) => [
                    { id: { contains: term, mode: 'insensitive' } },
                    { name: { contains: term, mode: 'insensitive' } },
                    { email: { contains: term, mode: 'insensitive' } },
                  ]),
                  ...parsed.tokens.flatMap((tok): Prisma.UserWhereInput[] => [
                    { studentProfile: { is: { college: { contains: tok, mode: 'insensitive' } } } },
                    { studentProfile: { is: { phone: { contains: tok, mode: 'insensitive' } } } },
                    {
                      studentProfile: {
                        is: { batch: { name: { contains: tok, mode: 'insensitive' } } },
                      },
                    },
                    {
                      studentProfile: {
                        is: { track: { name: { contains: tok, mode: 'insensitive' } } },
                      },
                    },
                  ]),
                ],
              }),
          },
          select: {
            id: true,
            name: true,
            email: true,
            studentProfile: {
              select: {
                college: true,
                phone: true,
                batch: { select: { name: true } },
                track: { select: { name: true } },
              },
            },
          },
          take: 50,
        })
        : Promise.resolve([]),
      want('batches')
        ? prisma.batch.findMany({
          where: {
            course: trackFilter,
            OR: buildPrismaFieldSearchOr<Prisma.BatchWhereInput>(parsed, (term) => [
              { id: { contains: term, mode: 'insensitive' } },
              { name: { contains: term, mode: 'insensitive' } },
              { course: { title: { contains: term, mode: 'insensitive' } } },
              { course: { shortName: { contains: term, mode: 'insensitive' } } },
              { course: { track: { name: { contains: term, mode: 'insensitive' } } } },
              { trainer: { name: { contains: term, mode: 'insensitive' } } },
            ]),
          },
          select: {
            id: true,
            name: true,
            course: {
              select: { title: true, shortName: true, track: { select: { name: true } } },
            },
            trainer: { select: { name: true, role: true, designation: true, deletedAt: true } },
          },
          take: 40,
        })
        : Promise.resolve([]),
      want('classes')
        ? prisma.scheduledClass.findMany({
          where: {
            batch: { course: trackFilter },
            OR: buildPrismaFieldSearchOr<Prisma.ScheduledClassWhereInput>(parsed, (term) => [
              { batch: { name: { contains: term, mode: 'insensitive' } } },
              { batch: { course: { title: { contains: term, mode: 'insensitive' } } } },
              { batch: { course: { shortName: { contains: term, mode: 'insensitive' } } } },
              { batch: { trainer: { name: { contains: term, mode: 'insensitive' } } } },
              { topic: { title: { contains: term, mode: 'insensitive' } } },
              { cancelReason: { contains: term, mode: 'insensitive' } },
            ]),
          },
          select: {
            id: true,
            startAt: true,
            endAt: true,
            status: true,
            cancelReason: true,
            batch: {
              select: {
                id: true,
                name: true,
                course: { select: { title: true, shortName: true } },
                trainer: { select: { name: true, role: true, designation: true, deletedAt: true } },
              },
            },
            topic: { select: { title: true } },
          },
          orderBy: { startAt: 'desc' },
          take: 40,
        })
        : Promise.resolve([]),
      want('sessions')
        ? prisma.session.findMany({
          where: {
            batch: { course: trackFilter },
            ...(role === Role.TRAINER ? { trainerId: req.user!.id } : {}),
            OR: buildPrismaFieldSearchOr<Prisma.SessionWhereInput>(parsed, (term) => [
              { batch: { name: { contains: term, mode: 'insensitive' } } },
              { batch: { course: { title: { contains: term, mode: 'insensitive' } } } },
              { topic: { title: { contains: term, mode: 'insensitive' } } },
              { trainer: { name: { contains: term, mode: 'insensitive' } } },
              { notes: { contains: term, mode: 'insensitive' } },
            ]),
          },
          select: {
            id: true,
            date: true,
            studentsPresent: true,
            notes: true,
            trainer: { select: { name: true, role: true, designation: true, deletedAt: true } },
            batch: { select: { id: true, name: true, course: { select: { title: true } } } },
            topic: { select: { title: true } },
          },
          take: 40,
          orderBy: { date: 'desc' },
        })
        : Promise.resolve([]),
      want('topics')
        ? prisma.topic.findMany({
          where: {
            module: { course: trackFilter },
            OR: buildPrismaFieldSearchOr<Prisma.TopicWhereInput>(parsed, (term) => [
              { title: { contains: term, mode: 'insensitive' } },
              { module: { title: { contains: term, mode: 'insensitive' } } },
              { module: { course: { title: { contains: term, mode: 'insensitive' } } } },
              { module: { course: { shortName: { contains: term, mode: 'insensitive' } } } },
            ]),
          },
          select: {
            id: true,
            title: true,
            durationMinutes: true,
            module: {
              select: {
                title: true,
                course: { select: { id: true, title: true, shortName: true } },
              },
            },
          },
          take: 40,
        })
        : Promise.resolve([]),
      want('notices')
        ? prisma.notice.findMany({
          where: {
            deletedAt: null,
            AND: [
              ...(noticeAccessOr.length > 0 ? [{ OR: noticeAccessOr }] : []),
              {
                OR: buildPrismaFieldSearchOr<Prisma.NoticeWhereInput>(parsed, (term) => [
                  { title: { contains: term, mode: 'insensitive' } },
                  { message: { contains: term, mode: 'insensitive' } },
                  { track: { name: { contains: term, mode: 'insensitive' } } },
                  { batch: { name: { contains: term, mode: 'insensitive' } } },
                  { createdBy: { name: { contains: term, mode: 'insensitive' } } },
                ]),
              },
            ],
          },
          select: {
            id: true,
            title: true,
            message: true,
            priority: true,
            createdAt: true,
            track: { select: { name: true } },
            batch: { select: { name: true } },
            createdBy: { select: { name: true, role: true, designation: true, deletedAt: true } },
          },
          take: 30,
        })
        : Promise.resolve([]),
      want('materials')
        ? prisma.studyMaterial.findMany({
          where: {
            deletedAt: null,
            ...(isTrainer ? { trackId: { in: req.user!.trackIds } } : {}),
            OR: buildPrismaFieldSearchOr<Prisma.StudyMaterialWhereInput>(parsed, (term) => [
              { title: { contains: term, mode: 'insensitive' } },
              { description: { contains: term, mode: 'insensitive' } },
              { originalName: { contains: term, mode: 'insensitive' } },
              { track: { name: { contains: term, mode: 'insensitive' } } },
              { batch: { name: { contains: term, mode: 'insensitive' } } },
            ]),
          },
          select: {
            id: true,
            title: true,
            description: true,
            kind: true,
            originalName: true,
            createdAt: true,
            track: { select: { name: true } },
            batch: { select: { name: true } },
          },
          take: 30,
        })
        : Promise.resolve([]),
    ]);

    const rankedTrainers = applySlice(trainerRows, (t) => [
      { value: t.name, weight: 3 },
      { value: t.email, weight: 2.5 },
      { value: t.id, weight: 2.5 },
      { value: t.designation, weight: 1.5 },
      { value: t.tracks.map((ut) => ut.track.name).join(' '), weight: 1.2 },
    ]);
    const rankedStudents = applySlice(studentRows, (s) => [
      { value: s.name, weight: 3 },
      { value: s.email, weight: 2.5 },
      { value: s.id, weight: 2.5 },
      { value: s.studentProfile?.batch?.name, weight: 1.8 },
      { value: s.studentProfile?.track?.name, weight: 1.5 },
      { value: s.studentProfile?.college, weight: 1.2 },
      { value: s.studentProfile?.phone, weight: 1.5 },
    ]);
    const rankedBatches = applySlice(batchRows, (b) => [
      { value: b.name, weight: 3 },
      { value: b.id, weight: 2.5 },
      { value: b.course.title, weight: 2.2 },
      { value: b.course.shortName, weight: 2 },
      { value: b.course.track.name, weight: 1.5 },
      { value: b.trainer?.name, weight: 1.5 },
    ]);
    const rankedClasses = applySlice(classRows, (c) => [
      { value: c.topic?.title, weight: 3 },
      { value: c.batch.name, weight: 2.5 },
      { value: c.batch.course.title, weight: 2 },
      { value: c.batch.course.shortName, weight: 1.8 },
      { value: c.batch.trainer?.name, weight: 1.6 },
      { value: c.status, weight: 1.2 },
      { value: c.cancelReason, weight: 1 },
    ]);
    const rankedSessions = applySlice(sessionRows, (s) => [
      { value: s.topic.title, weight: 3 },
      { value: s.batch.name, weight: 2.5 },
      { value: s.batch.course.title, weight: 2 },
      { value: s.trainer.name, weight: 1.8 },
      { value: s.notes, weight: 1 },
    ]);
    const rankedTopics = applySlice(topicRows, (t) => [
      { value: t.title, weight: 3 },
      { value: t.module.title, weight: 2 },
      { value: t.module.course.title, weight: 2 },
      { value: t.module.course.shortName, weight: 1.5 },
    ]);
    const rankedNotices = applySlice(noticeRows, (n) => [
      { value: n.title, weight: 3 },
      { value: n.message, weight: 1.5 },
      { value: n.batch?.name, weight: 1.2 },
      { value: n.track?.name, weight: 1.2 },
      { value: n.createdBy.name, weight: 1.2 },
    ]);
    const rankedMaterials = applySlice(materialRows, (m) => [
      { value: m.title, weight: 3 },
      { value: m.description, weight: 1.5 },
      { value: m.originalName, weight: 1.5 },
      { value: m.batch?.name, weight: 1.2 },
      { value: m.track?.name, weight: 1.2 },
    ]);

    const totalCount =
      rankedTrainers.length +
      rankedStudents.length +
      rankedBatches.length +
      rankedClasses.length +
      rankedSessions.length +
      rankedTopics.length +
      rankedNotices.length +
      rankedMaterials.length;

    return res.json({
      trainers: rankedTrainers.map(({ item: t, score, matchedTerms }) => ({
        id: t.id,
        name: t.name,
        displayName: formatPersonLabel(t),
        email: t.email,
        role: t.role,
        status: t.status,
        photoUrl: t.profile?.photoUrl ?? null,
        score,
        matchedTerms,
      })),
      students: rankedStudents.map(({ item: s, score, matchedTerms }) => ({
        id: s.id,
        name: s.name,
        email: s.email,
        displayName: formatPersonLabel({ ...s, role: Role.STUDENT, designation: 'Student' }),
        batchName: s.studentProfile?.batch?.name ?? 'Unassigned',
        trackName: s.studentProfile?.track?.name ?? '',
        score,
        matchedTerms,
      })),
      batches: rankedBatches.map(({ item: b, score, matchedTerms }) => ({
        id: b.id,
        name: b.name,
        courseTitle: b.course.title,
        courseShortName: b.course.shortName,
        trainerName: b.trainer ? formatPersonLabel(b.trainer) : 'Unassigned',
        score,
        matchedTerms,
      })),
      classes: rankedClasses.map(({ item: c, score, matchedTerms }) => ({
        id: c.id,
        batchId: c.batch.id,
        batchName: c.batch.name,
        courseShortName: c.batch.course.shortName,
        topicTitle: c.topic?.title || 'Scheduled Session',
        dateIst: formatIst(c.startAt, 'dd MMM yyyy'),
        timeRangeIst: `${formatIst(c.startAt, 'h:mm a')} – ${formatIst(c.endAt, 'h:mm a')}`,
        status: c.status,
        score,
        matchedTerms,
      })),
      sessions: rankedSessions.map(({ item: s, score, matchedTerms }) => ({
        id: s.id,
        batchId: s.batch.id,
        trainerName: formatPersonLabel(s.trainer),
        batchName: s.batch.name,
        topicTitle: s.topic.title,
        studentsPresent: s.studentsPresent,
        dateIst: formatIst(s.date, 'dd MMM yyyy'),
        score,
        matchedTerms,
      })),
      topics: rankedTopics.map(({ item: t, score, matchedTerms }) => ({
        id: t.id,
        title: t.title,
        durationMinutes: t.durationMinutes,
        moduleTitle: t.module.title,
        courseId: t.module.course.id,
        courseShortName: t.module.course.shortName,
        score,
        matchedTerms,
      })),
      notices: rankedNotices.map(({ item: n, score, matchedTerms }) => ({
        id: n.id,
        title: n.title,
        priority: n.priority,
        createdAtIst: formatIst(n.createdAt, 'dd MMM yyyy, h:mm a'),
        score,
        matchedTerms,
      })),
      materials: rankedMaterials.map(({ item: m, score, matchedTerms }) => ({
        id: m.id,
        title: m.title,
        kind: m.kind,
        createdAtIst: formatIst(m.createdAt, 'dd MMM yyyy'),
        score,
        matchedTerms,
      })),
      meta: {
        normalizedQuery: parsed.normalized,
        tokens: parsed.tokens,
        totalCount,
        type: typeFilter,
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
