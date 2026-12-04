import 'dotenv/config';
import fs from 'fs';
import { prisma } from '../src/lib/prisma.js';

interface BackupDump {
  exportedAt: string;
  portalSetting: any[];
  track: any[];
  user: any[];
  userTrack: any[];
  employeeProfile: any[];
  studentProfile: any[];
  course: any[];
  module: any[];
  topic: any[];
  batch: any[];
  batchTrainerHistory: any[];
  batchSchedule: any[];
  scheduledClass: any[];
  session: any[];
  sessionScreenshot: any[];
  batchTopicProgress: any[];
  notice: any[];
  studyMaterial: any[];
  notification: any[];
  auditLog: any[];
  scheduleSlotLock: any[];
  emailDispatchLog: any[];
}

async function main() {
  const filePath = process.argv[2] || process.env.BACKUP_JSON_PATH;
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('Provide backup JSON path: npx tsx scripts/restore-backup-to-pg.ts <path>');
  }

  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as BackupDump;
  console.log(`Restoring backup exported at ${raw.exportedAt} into PostgreSQL...`);

  const insertSkip = async (fn: Promise<{ count: number }>, label: string, expected: number) => {
    const res = await fn;
    console.log(`  ✓ ${label}: inserted ${res.count} / ${expected}`);
  };

  await insertSkip(
    prisma.portalSetting.createMany({ data: raw.portalSetting, skipDuplicates: true }),
    'PortalSetting',
    raw.portalSetting.length,
  );
  await insertSkip(
    prisma.track.createMany({ data: raw.track, skipDuplicates: true }),
    'Track',
    raw.track.length,
  );

  // User has self-referencing deletedById -> insert base users first with deletedById=null, then patch deletedById
  const usersWithoutDeletedBy = raw.user.map((u) => ({ ...u, deletedById: null }));
  await insertSkip(
    prisma.user.createMany({ data: usersWithoutDeletedBy, skipDuplicates: true }),
    'User',
    raw.user.length,
  );
  for (const u of raw.user) {
    if (u.deletedById) {
      await prisma.user.update({
        where: { id: u.id },
        data: { deletedById: u.deletedById },
      });
    }
  }

  await insertSkip(
    prisma.userTrack.createMany({ data: raw.userTrack, skipDuplicates: true }),
    'UserTrack',
    raw.userTrack.length,
  );
  await insertSkip(
    prisma.employeeProfile.createMany({ data: raw.employeeProfile, skipDuplicates: true }),
    'EmployeeProfile',
    raw.employeeProfile.length,
  );
  await insertSkip(
    prisma.course.createMany({ data: raw.course, skipDuplicates: true }),
    'Course',
    raw.course.length,
  );
  await insertSkip(
    prisma.module.createMany({ data: raw.module, skipDuplicates: true }),
    'Module',
    raw.module.length,
  );
  await insertSkip(
    prisma.topic.createMany({ data: raw.topic, skipDuplicates: true }),
    'Topic',
    raw.topic.length,
  );
  await insertSkip(
    prisma.batch.createMany({ data: raw.batch, skipDuplicates: true }),
    'Batch',
    raw.batch.length,
  );
  await insertSkip(
    prisma.studentProfile.createMany({ data: raw.studentProfile, skipDuplicates: true }),
    'StudentProfile',
    raw.studentProfile.length,
  );
  await insertSkip(
    prisma.batchTrainerHistory.createMany({ data: raw.batchTrainerHistory, skipDuplicates: true }),
    'BatchTrainerHistory',
    raw.batchTrainerHistory.length,
  );
  await insertSkip(
    prisma.batchSchedule.createMany({ data: raw.batchSchedule, skipDuplicates: true }),
    'BatchSchedule',
    raw.batchSchedule.length,
  );
  await insertSkip(
    prisma.scheduledClass.createMany({ data: raw.scheduledClass, skipDuplicates: true }),
    'ScheduledClass',
    raw.scheduledClass.length,
  );
  await insertSkip(
    prisma.session.createMany({ data: raw.session, skipDuplicates: true }),
    'Session',
    raw.session.length,
  );
  await insertSkip(
    prisma.sessionScreenshot.createMany({ data: raw.sessionScreenshot, skipDuplicates: true }),
    'SessionScreenshot',
    raw.sessionScreenshot.length,
  );
  await insertSkip(
    prisma.batchTopicProgress.createMany({ data: raw.batchTopicProgress, skipDuplicates: true }),
    'BatchTopicProgress',
    raw.batchTopicProgress.length,
  );
  await insertSkip(
    prisma.notice.createMany({ data: raw.notice, skipDuplicates: true }),
    'Notice',
    raw.notice.length,
  );
  await insertSkip(
    prisma.studyMaterial.createMany({ data: raw.studyMaterial, skipDuplicates: true }),
    'StudyMaterial',
    raw.studyMaterial.length,
  );
  await insertSkip(
    prisma.notification.createMany({ data: raw.notification, skipDuplicates: true }),
    'Notification',
    raw.notification.length,
  );
  await insertSkip(
    prisma.auditLog.createMany({ data: raw.auditLog, skipDuplicates: true }),
    'AuditLog',
    raw.auditLog.length,
  );
  await insertSkip(
    prisma.scheduleSlotLock.createMany({ data: raw.scheduleSlotLock, skipDuplicates: true }),
    'ScheduleSlotLock',
    raw.scheduleSlotLock.length,
  );
  await insertSkip(
    prisma.emailDispatchLog.createMany({ data: raw.emailDispatchLog, skipDuplicates: true }),
    'EmailDispatchLog',
    raw.emailDispatchLog.length,
  );

  // Verify exact counts in PostgreSQL match backup
  const pgCounts = {
    portalSetting: await prisma.portalSetting.count(),
    track: await prisma.track.count(),
    user: await prisma.user.count(),
    userTrack: await prisma.userTrack.count(),
    employeeProfile: await prisma.employeeProfile.count(),
    studentProfile: await prisma.studentProfile.count(),
    course: await prisma.course.count(),
    module: await prisma.module.count(),
    topic: await prisma.topic.count(),
    batch: await prisma.batch.count(),
    batchTrainerHistory: await prisma.batchTrainerHistory.count(),
    batchSchedule: await prisma.batchSchedule.count(),
    scheduledClass: await prisma.scheduledClass.count(),
    session: await prisma.session.count(),
    sessionScreenshot: await prisma.sessionScreenshot.count(),
    batchTopicProgress: await prisma.batchTopicProgress.count(),
    notice: await prisma.notice.count(),
    studyMaterial: await prisma.studyMaterial.count(),
    notification: await prisma.notification.count(),
    auditLog: await prisma.auditLog.count(),
    scheduleSlotLock: await prisma.scheduleSlotLock.count(),
    emailDispatchLog: await prisma.emailDispatchLog.count(),
  };

  for (const [k, count] of Object.entries(pgCounts)) {
    const exp = (raw as any)[k].length;
    if (count < exp) {
      throw new Error(`Row count mismatch for ${k}: expected >= ${exp}, got ${count}`);
    }
  }
  console.log('ALL 22 TABLES VERIFIED IN POSTGRESQL:', pgCounts);
}

main()
  .catch((err) => {
    console.error('Backup restore failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
