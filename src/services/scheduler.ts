import { Prisma, ScheduledClassStatus } from '@prisma/client';
import { addDays } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import {
  formatIst,
  IST_TZ,
  normalizeToIstDayUtc,
  resolveIstScheduleWindow,
} from '../utils/time.js';

export const REMINDER_MINUTES = {
  THIRTY_MIN: 30,
  FIVE_MIN: 5,
  START: 0,
} as const;

export interface ConflictDetail {
  id: string;
  batchId: string;
  batchName: string;
  courseTitle: string;
  trainerLabel: string;
  dateIst: string;
  timeRangeIst: string;
  startAt: string;
  endAt: string;
}

export interface FreeSlotSuggestion {
  dateInput: string;
  startTime: string;
  endTime: string;
  startAt: string;
  endAt: string;
  label: string;
}

export async function getPortalSettings(db: Prisma.TransactionClient | typeof prisma = prisma) {
  let setting = await db.portalSetting.findUnique({ where: { id: 'singleton' } });
  if (!setting) {
    setting = await db.portalSetting.create({
      data: {
        id: 'singleton',
        allowParallelClasses: false,
        studentsCanSeeJoinLink: false,
      },
    });
  }
  return setting;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && aEnd > bStart;
}

export async function findScheduleOverlap(
  db: Prisma.TransactionClient | typeof prisma,
  params: {
    startAt: Date;
    endAt: Date;
    batchId?: string;
    trainerId?: string | null;
    classLink?: string | null;
    excludeClassId?: string;
  },
): Promise<{
  conflict: ConflictDetail | null;
  nearestFreeSlots: FreeSlotSuggestion[];
  allowParallelClasses: boolean;
}> {
  const settings = await getPortalSettings(db);
  const allowParallel = settings.allowParallelClasses;
  const cleanLink = params.classLink?.trim() || null;

  const whereOverlap: Prisma.ScheduledClassWhereInput = {
    status: { not: ScheduledClassStatus.CANCELLED },
    ...(params.excludeClassId ? { id: { not: params.excludeClassId } } : {}),
    startAt: { lt: params.endAt },
    endAt: { gt: params.startAt },
  };

  if (allowParallel) {
    const orConditions: Prisma.ScheduledClassWhereInput[] = [];
    if (params.batchId) orConditions.push({ batchId: params.batchId });
    if (params.trainerId) orConditions.push({ batch: { trainerId: params.trainerId } });
    if (cleanLink) orConditions.push({ classLink: cleanLink }, { batch: { classLink: cleanLink } });

    if (orConditions.length === 0) {
      return { conflict: null, nearestFreeSlots: [], allowParallelClasses: allowParallel };
    }
    whereOverlap.OR = orConditions;
  }

  const conflicting = await db.scheduledClass.findFirst({
    where: whereOverlap,
    orderBy: { startAt: 'asc' },
    include: {
      batch: {
        include: {
          course: { select: { title: true, shortName: true } },
          trainer: {
            select: {
              id: true,
              name: true,
              role: true,
              designation: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });

  if (!conflicting) {
    return { conflict: null, nearestFreeSlots: [], allowParallelClasses: allowParallel };
  }

  const conflict: ConflictDetail = {
    id: conflicting.id,
    batchId: conflicting.batchId,
    batchName: conflicting.batch.name,
    courseTitle: conflicting.batch.course.title,
    trainerLabel: conflicting.batch.trainer
      ? formatPersonLabel(conflicting.batch.trainer)
      : 'Unassigned',
    dateIst: formatIst(conflicting.startAt, 'EEE, dd MMM yyyy'),
    timeRangeIst: `${formatIst(conflicting.startAt, 'h:mm a')} – ${formatIst(conflicting.endAt, 'h:mm a')} IST`,
    startAt: conflicting.startAt.toISOString(),
    endAt: conflicting.endAt.toISOString(),
  };

  // Scan forward across 7 days in IST operating hours (08:00..22:00) for 3 nearest free slots
  const durationMs = Math.max(30 * 60 * 1000, params.endAt.getTime() - params.startAt.getTime());
  const scanEnd = new Date(params.startAt.getTime() + 7 * 24 * 60 * 60 * 1000);

  const busyWhere: Prisma.ScheduledClassWhereInput = {
    status: { not: ScheduledClassStatus.CANCELLED },
    ...(params.excludeClassId ? { id: { not: params.excludeClassId } } : {}),
    startAt: { lt: scanEnd },
    endAt: { gt: params.startAt },
  };
  if (allowParallel) {
    const orConds: Prisma.ScheduledClassWhereInput[] = [];
    if (params.batchId) orConds.push({ batchId: params.batchId });
    if (params.trainerId) orConds.push({ batch: { trainerId: params.trainerId } });
    if (cleanLink) orConds.push({ classLink: cleanLink }, { batch: { classLink: cleanLink } });
    if (orConds.length > 0) busyWhere.OR = orConds;
  }

  const busyClasses = await db.scheduledClass.findMany({
    where: busyWhere,
    select: { startAt: true, endAt: true },
    orderBy: { startAt: 'asc' },
  });

  const busyRanges = busyClasses.map((b) => [b.startAt.getTime(), b.endAt.getTime()] as const);
  const nearestFreeSlots: FreeSlotSuggestion[] = [];
  const startDateIst = formatInTimeZone(params.startAt, IST_TZ, 'yyyy-MM-dd');

  for (let dayOffset = 0; dayOffset < 7 && nearestFreeSlots.length < 3; dayOffset++) {
    const baseDay = addDays(new Date(`${startDateIst}T00:00:00Z`), dayOffset);
    const dayStr = baseDay.toISOString().slice(0, 10);

    for (let minutes = 8 * 60; minutes <= 21 * 60 + 30 && nearestFreeSlots.length < 3; minutes += 30) {
      const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
      const mm = String(minutes % 60).padStart(2, '0');
      const startTime = `${hh}:${mm}`;
      const { startUtc } = resolveIstScheduleWindow(dayStr, startTime, '23:59');
      const candStartMs = startUtc.getTime();
      const candEndMs = candStartMs + durationMs;

      if (candStartMs < params.startAt.getTime()) continue;
      // Keep end within sensible IST day (up to 23:30)
      const endDateStr = formatInTimeZone(new Date(candEndMs), IST_TZ, 'yyyy-MM-dd');
      const endHHmm = formatInTimeZone(new Date(candEndMs), IST_TZ, 'HH:mm');
      if (endDateStr !== dayStr && endHHmm > '01:00') continue;

      const hasOverlap = busyRanges.some(([bStart, bEnd]) =>
        overlaps(candStartMs, candEndMs, bStart, bEnd),
      );
      if (!hasOverlap) {
        const candEnd = new Date(candEndMs);
        const endTimeStr = formatInTimeZone(candEnd, IST_TZ, 'HH:mm');
        nearestFreeSlots.push({
          dateInput: dayStr,
          startTime,
          endTime: endTimeStr,
          startAt: startUtc.toISOString(),
          endAt: candEnd.toISOString(),
          label: `${formatIst(startUtc, 'EEE dd MMM')} · ${formatIst(startUtc, 'h:mm a')} – ${formatIst(candEnd, 'h:mm a')} IST`,
        });
      }
    }
  }

  return { conflict, nearestFreeSlots, allowParallelClasses: allowParallel };
}

function computeSlotBucketKeys(startAt: Date, endAt: Date, scope: string): string[] {
  const stepMs = 15 * 60 * 1000;
  const firstBucket = Math.floor(startAt.getTime() / stepMs);
  const lastBucket = Math.floor(Math.max(startAt.getTime(), endAt.getTime() - 1) / stepMs);
  const keys: string[] = [];
  for (let b = firstBucket; b <= lastBucket; b += 1) {
    keys.push(`${scope}:${b}`);
  }
  return keys;
}

export async function acquireClassSlotLocks(
  tx: Prisma.TransactionClient,
  params: {
    scheduledClassId: string;
    batchId: string;
    startAt: Date;
    endAt: Date;
    allowParallelClasses: boolean;
  },
) {
  await tx.scheduleSlotLock.deleteMany({ where: { scheduledClassId: params.scheduledClassId } });
  const scope = params.allowParallelClasses ? `batch:${params.batchId}` : 'global';
  const keys = computeSlotBucketKeys(params.startAt, params.endAt, scope);
  if (keys.length === 0) return;
  await tx.scheduleSlotLock.createMany({
    data: keys.map((slotKey) => ({
      slotKey,
      scheduledClassId: params.scheduledClassId,
    })),
  });
}

export async function releaseClassSlotLocks(
  tx: Prisma.TransactionClient,
  scheduledClassId: string,
) {
  await tx.scheduleSlotLock.deleteMany({ where: { scheduledClassId } });
}

export async function runSerializableScheduleTx<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  conflictProbe?: {
    startAt: Date;
    endAt: Date;
    batchId?: string;
    trainerId?: string | null;
    classLink?: string | null;
    excludeClassId?: string;
  },
): Promise<T> {
  // Ensure singleton row exists outside Serializable tx so FOR UPDATE never upgrades from S->X lock
  await getPortalSettings(prisma);

  const execOnce = () =>
    prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "PortalSetting" WHERE id = 'singleton' FOR UPDATE`;
        return fn(tx);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5000,
        timeout: 15000,
      },
    );

  try {
    return await execOnce();
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    const rawPgCode = String(err?.meta?.code || '');
    const isConflictOrDeadlock =
      err?.code === 'P2002' ||
      err?.code === 'P2034' ||
      (err?.code === 'P2010' && (rawPgCode === '40001' || rawPgCode === '40P01'));
    if (isConflictOrDeadlock) {
      await new Promise((r) => setTimeout(r, 80));
      if (conflictProbe) {
        const check = await findScheduleOverlap(prisma, conflictProbe);
        if (check.conflict) {
          throw new AppError(409, 'SCHEDULE_CONFLICT', 'This time slot is already booked', {
            conflict: check.conflict,
            nearestFreeSlots: check.nearestFreeSlots,
          });
        }
      }
      if (err?.code !== 'P2002') {
        return execOnce();
      }
    }
    throw err;
  }
}

export async function generateBatchScheduledClasses(
  tx: Prisma.TransactionClient,
  batchId: string,
  options: { horizonDays?: number; skipExisting?: boolean; enforceConflict?: boolean } = {},
) {
  const horizonDays = options.horizonDays ?? 14;
  const skipExisting = options.skipExisting ?? true;
  const enforceConflict = options.enforceConflict ?? true;

  const batch = await tx.batch.findUnique({
    where: { id: batchId },
    include: {
      schedules: true,
      course: {
        include: {
          modules: {
            orderBy: { order: 'asc' },
            include: { topics: { orderBy: { order: 'asc' } } },
          },
        },
      },
      topicProgress: { select: { topicId: true } },
    },
  });

  if (!batch || batch.status === 'INACTIVE' || batch.status === 'COMPLETED') return [];

  const coveredIds = new Set(batch.topicProgress.map((p) => p.topicId));
  const allTopics = batch.course.modules.flatMap((m) => m.topics);
  const nextTopic = allTopics.find((t) => !coveredIds.has(t.id)) ?? allTopics[0] ?? null;

  const now = new Date();
  const todayIstDate = normalizeToIstDayUtc(now);
  const effectiveStart =
    batch.startDate.getTime() > todayIstDate.getTime() ? batch.startDate : todayIstDate;
  const defaultEnd = addDays(todayIstDate, horizonDays);
  const effectiveEnd =
    batch.endDate && batch.endDate.getTime() < defaultEnd.getTime() ? batch.endDate : defaultEnd;

  const created: string[] = [];
  let cursor = effectiveStart;

  while (cursor.getTime() <= effectiveEnd.getTime()) {
    const dateStr = formatInTimeZone(cursor, IST_TZ, 'yyyy-MM-dd');
    const isoDow = Number(formatInTimeZone(cursor, IST_TZ, 'i'));
    const dow = isoDow === 7 ? 0 : isoDow;

    const daySchedules = batch.schedules.filter((s) => s.dayOfWeek === dow);
    for (const sched of daySchedules) {
      const { startUtc, endUtc } = resolveIstScheduleWindow(
        dateStr,
        sched.startTime,
        sched.endTime,
      );
      const dayUtc = normalizeToIstDayUtc(dateStr);

      const already = await tx.scheduledClass.findFirst({
        where: { batchId: batch.id, startAt: startUtc },
      });
      if (already && skipExisting) continue;

      if (enforceConflict) {
        const { conflict, nearestFreeSlots } = await findScheduleOverlap(tx, {
          startAt: startUtc,
          endAt: endUtc,
          batchId: batch.id,
          trainerId: batch.trainerId,
          classLink: batch.classLink,
          excludeClassId: already?.id,
        });
        if (conflict) {
          throw new AppError(409, 'SCHEDULE_CONFLICT', 'This time slot is already booked', {
            conflict,
            nearestFreeSlots,
          });
        }
      }

      if (!already) {
        const row = await tx.scheduledClass.create({
          data: {
            batchId: batch.id,
            topicId: nextTopic?.id ?? null,
            date: dayUtc,
            startAt: startUtc,
            endAt: endUtc,
            status: ScheduledClassStatus.SCHEDULED,
            isDemo: batch.isDemo,
          },
        });
        created.push(row.id);
      }
    }

    cursor = addDays(cursor, 1);
  }

  return created;
}

export function buildClassIcs(params: {
  id: string;
  title: string;
  batchName: string;
  trainerLabel: string;
  startAt: Date;
  endAt: Date;
  location?: string | null;
  status?: string;
}): string {
  const fmtUtc = (d: Date) =>
    d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const esc = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//The Master Academy//Portal//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:class-${params.id}@themasteracademy.com`,
    `DTSTAMP:${fmtUtc(new Date())}`,
    `DTSTART:${fmtUtc(params.startAt)}`,
    `DTEND:${fmtUtc(params.endAt)}`,
    `SUMMARY:${esc(`${params.title} (${params.batchName})`)}`,
    `DESCRIPTION:${esc(`Trainer: ${params.trainerLabel} | Batch: ${params.batchName}`)}`,
    `LOCATION:${esc(params.location || 'The Master Academy Online Classroom')}`,
    `STATUS:${params.status === 'CANCELLED' ? 'CANCELLED' : 'CONFIRMED'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return `${lines.join('\r\n')}\r\n`;
}
