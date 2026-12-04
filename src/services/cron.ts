import cron from 'node-cron';
import { NotificationType, ScheduledClassStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { formatIst } from '../utils/time.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { logger } from '../utils/logger.js';
import { createNotification } from './notifications.js';
import { sendClassReminderEmail } from '../utils/mailer.js';
import { generateBatchScheduledClasses, REMINDER_MINUTES } from './scheduler.js';

/**
 * Ensures today's and upcoming active batch schedules have ScheduledClass rows in UTC.
 */
export async function syncTodayScheduledClasses(now = new Date()) {
  const activeBatches = await prisma.batch.findMany({
    where: {
      status: 'ACTIVE',
      trainerId: { not: null },
      trainer: { deletedAt: null },
    },
    select: { id: true },
  });

  for (const b of activeBatches) {
    try {
      await prisma.$transaction(
        (tx) =>
          generateBatchScheduledClasses(tx, b.id, {
            horizonDays: 0,
            skipExisting: true,
            enforceConflict: false,
          }),
        { timeout: 10000 },
      );
    } catch {
      // Non-fatal during cron sync
    }
  }
  return now;
}

/**
 * Runs every minute (IST): dispatches 30-min, 5-min, and start-time reminders once each.
 * Skips CANCELLED classes and deleted/inactive trainers.
 */
export async function processClassReminders(now = new Date()) {
  const windowStart = new Date(now.getTime() - 5 * 60 * 1000);
  const windowEnd = new Date(now.getTime() + (REMINDER_MINUTES.THIRTY_MIN + 2) * 60 * 1000);

  const dueClasses = await prisma.scheduledClass.findMany({
    where: {
      startAt: { gte: windowStart, lte: windowEnd },
      status: { in: [ScheduledClassStatus.SCHEDULED, ScheduledClassStatus.LIVE] },
      batch: {
        status: 'ACTIVE',
        trainerId: { not: null },
        trainer: { deletedAt: null, status: { not: 'INACTIVE' } },
      },
      OR: [
        { reminder30minSent: false },
        { reminder5minSent: false },
        { reminderStartSent: false },
      ],
    },
    include: {
      topic: true,
      batch: {
        include: {
          course: true,
          trainer: true,
        },
      },
    },
  });

  for (const sc of dueClasses) {
    const trainer = sc.batch.trainer;
    if (!trainer || trainer.deletedAt) continue;

    const diffMs = sc.startAt.getTime() - now.getTime();
    const diffMinutes = diffMs / (60 * 1000);

    const dateIst = formatIst(sc.startAt, 'dd MMM yyyy');
    const startIst = formatIst(sc.startAt, 'h:mm a');
    const endIst = formatIst(sc.endAt, 'h:mm a');
    const timeRangeIst = `${startIst} – ${endIst} IST`;
    const topicTitle = sc.topic?.title || 'Scheduled Curriculum Topic';
    const joinUrl = sc.batch.classLink || '#';
    const trainerLabel = formatPersonLabel(trainer);

    const emailRemindersEnabled =
      trainer.settings &&
      typeof trainer.settings === 'object' &&
      'emailReminders' in (trainer.settings as Record<string, unknown>)
        ? (trainer.settings as Record<string, unknown>).emailReminders !== false
        : true;

    // 1. 30 minutes before (5.5 < diffMinutes <= 30.5)
    if (
      !sc.reminder30minSent &&
      diffMinutes > REMINDER_MINUTES.FIVE_MIN + 0.5 &&
      diffMinutes <= REMINDER_MINUTES.THIRTY_MIN + 0.5
    ) {
      const claim = await prisma.scheduledClass.updateMany({
        where: {
          id: sc.id,
          reminder30minSent: false,
          status: { not: ScheduledClassStatus.CANCELLED },
        },
        data: { reminder30minSent: true },
      });

      if (claim.count > 0) {
        await createNotification({
          userId: trainer.id,
          type: NotificationType.CLASS_REMINDER_30MIN,
          title: 'Reminder · 30 min',
          message: `${sc.batch.course.title} (${sc.batch.name}) starts at ${startIst} IST`,
          link: `/batches/${sc.batchId}`,
          metadata: { batchId: sc.batchId, scheduledClassId: sc.id, dateIst, timeRangeIst },
          isDemo: sc.isDemo,
        });

        if (emailRemindersEnabled) {
          await sendClassReminderEmail({
            to: trainer.email,
            trainerLabel,
            courseTitle: sc.batch.course.title,
            batchName: sc.batch.name,
            dateIst,
            timeRangeIst,
            topicTitle,
            studentsCount: sc.batch.studentsCount,
            joinUrl,
            minutesBefore: REMINDER_MINUTES.THIRTY_MIN,
          });
        }
      }
    }

    // 2. 5 minutes before (0 < diffMinutes <= 5.5)
    if (
      !sc.reminder5minSent &&
      diffMinutes > 0 &&
      diffMinutes <= REMINDER_MINUTES.FIVE_MIN + 0.5
    ) {
      const claim = await prisma.scheduledClass.updateMany({
        where: {
          id: sc.id,
          reminder5minSent: false,
          status: { not: ScheduledClassStatus.CANCELLED },
        },
        data: { reminder5minSent: true },
      });

      if (claim.count > 0) {
        await createNotification({
          userId: trainer.id,
          type: NotificationType.CLASS_REMINDER_5MIN,
          title: 'Reminder · 5 min',
          message: `Class starts at ${startIst} IST · ${sc.batch.course.title} (${sc.batch.name})`,
          link: '/dashboard',
          metadata: { batchId: sc.batchId, scheduledClassId: sc.id, joinUrl, topicTitle, timeRangeIst, dateIst },
          isDemo: sc.isDemo,
        });

        if (emailRemindersEnabled) {
          await sendClassReminderEmail({
            to: trainer.email,
            trainerLabel,
            courseTitle: sc.batch.course.title,
            batchName: sc.batch.name,
            dateIst,
            timeRangeIst,
            topicTitle,
            studentsCount: sc.batch.studentsCount,
            joinUrl,
            minutesBefore: REMINDER_MINUTES.FIVE_MIN,
          });
        }
      }
    }

    // 3. At start time (-5 <= diffMinutes <= 0.5)
    if (!sc.reminderStartSent && diffMinutes <= 0.5 && diffMinutes >= -5) {
      const claim = await prisma.scheduledClass.updateMany({
        where: {
          id: sc.id,
          reminderStartSent: false,
          status: { not: ScheduledClassStatus.CANCELLED },
        },
        data: { reminderStartSent: true },
      });

      if (claim.count > 0) {
        await createNotification({
          userId: trainer.id,
          type: NotificationType.CLASS_REMINDER_START,
          title: 'Starting now',
          message: `${sc.batch.name} is live · Topic: ${topicTitle}`,
          link: '/dashboard',
          metadata: { batchId: sc.batchId, scheduledClassId: sc.id, joinUrl, topicTitle, timeRangeIst, dateIst },
          isDemo: sc.isDemo,
        });

        if (emailRemindersEnabled) {
          await sendClassReminderEmail({
            to: trainer.email,
            trainerLabel,
            courseTitle: sc.batch.course.title,
            batchName: sc.batch.name,
            dateIst,
            timeRangeIst,
            topicTitle,
            studentsCount: sc.batch.studentsCount,
            joinUrl,
            minutesBefore: REMINDER_MINUTES.START,
          });
        }
      }
    }
  }
}

export async function runCronTick(now = new Date()) {
  await syncTodayScheduledClasses(now).catch(() => {});
  await processClassReminders(now);
  return { checkedAtIst: formatIst(now, 'dd MMM yyyy, HH:mm:ss') };
}

const globalForCron = globalThis as unknown as { __tmaReminderCron?: cron.ScheduledTask };

export function startReminderCron() {
  // Prevent duplicate cron registrations under tsx watch hot reloads
  if (globalForCron.__tmaReminderCron) {
    globalForCron.__tmaReminderCron.stop();
  }

  const task = cron.schedule('* * * * *', () => {
    runCronTick().catch((err) => {
      logger.error({ err }, 'Class reminder cron error');
    });
  });

  globalForCron.__tmaReminderCron = task;

  runCronTick().catch((err) => {
    logger.error({ err }, 'Initial class reminder check error');
  });

  return task;
}
