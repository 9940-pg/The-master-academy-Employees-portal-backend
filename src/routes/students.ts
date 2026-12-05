import crypto from 'crypto';
import { Router } from 'express';
import { NotificationType, Prisma, Role, UserStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { sendWelcomeSetPasswordEmail } from '../utils/mailer.js';
import { formatIst } from '../utils/time.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { assertCanAccessTrack, isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';
import { notifyEvent } from '../services/notifications.js';
import { uploadCsvMiddleware } from '../services/storage.js';
import {
  buildPrismaFieldSearchOr,
  buildPrismaTokenIntersectionAnd,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';

const router = Router();
router.use(authenticate);

const createStudentSchema = z.object({
  name: z.string().trim().min(2, 'Student name is required').max(120),
  email: z
    .string()
    .trim()
    .email('Valid email is required')
    .transform((v) => v.toLowerCase()),
  phone: z.string().trim().min(7, 'Phone number is required').max(30),
  college: z.string().trim().min(2, 'College name is required').max(160),
  trackId: z.string().min(1, 'Track is required'),
  batchId: z.string().min(1, 'Batch is required'),
  isDemo: z.boolean().optional().default(false),
});

const updateStudentSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  college: z.string().trim().max(160).optional(),
  trackId: z.string().min(1).optional(),
  batchId: z.string().min(1).optional(),
  status: z.nativeEnum(UserStatus).optional(),
});

// Public-within-portal trainer directory for Students (and Staff)
router.get('/trainers-directory', async (req, res, next) => {
  try {
    const allowedTrackIds =
      req.user!.role === Role.STUDENT && req.user!.studentTrackId
        ? [req.user!.studentTrackId]
        : isTrainerRole(req.user!)
          ? req.user!.trackIds
          : undefined;

    const trainers = await prisma.user.findMany({
      where: {
        deletedAt: null,
        status: UserStatus.ACTIVE,
        role: { in: [Role.TRAINER, Role.MAIN_TRAINER] },
        ...(allowedTrackIds ? { tracks: { some: { trackId: { in: allowedTrackIds } } } } : {}),
      },
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        role: true,
        designation: true,
        profile: { select: { photoUrl: true, bio: true, qualification: true } },
        tracks: { include: { track: { select: { id: true, name: true } } } },
      },
    });

    return res.json({
      trainers: trainers.map((t) => ({
        id: t.id,
        name: t.name,
        designation: t.designation || (t.role === Role.MAIN_TRAINER ? 'Main Trainer' : 'Trainer'),
        displayName: formatPersonLabel(t),
        photoUrl: t.profile?.photoUrl ?? null,
        bio: t.profile?.bio ?? '',
        qualification: t.profile?.qualification ?? '',
        tracks: t.tracks.map((ut) => ut.track),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// List students (Admin, Employee read-only, Main Trainer & Trainer track-scoped)
router.get(
  '/',
  requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const requestedTrackId =
        typeof req.query.trackId === 'string' ? req.query.trackId : undefined;
      const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 20));

      const allowedTrackIds = resolveAllowedTrackFilter(req.user!, requestedTrackId);

      const where: Prisma.UserWhereInput = {
        role: Role.STUDENT,
        deletedAt: null,
      };

      if (status && status !== 'all' && Object.values(UserStatus).includes(status as UserStatus)) {
        where.status = status as UserStatus;
      }

      const spFilter: Prisma.StudentProfileWhereInput = {};
      if (allowedTrackIds) spFilter.trackId = { in: allowedTrackIds };
      if (batchId && batchId !== 'all') {
        if (isTrainerRole(req.user!)) {
          const batch = await prisma.batch.findUnique({
            where: { id: batchId },
            include: { course: { select: { trackId: true } } },
          });
          if (!batch) throw new AppError(404, 'NOT_FOUND', 'Batch not found');
          assertCanAccessTrack(req.user!, batch.course.trackId);
        }
        spFilter.batchId = batchId;
      }

      if (Object.keys(spFilter).length > 0) {
        where.studentProfile = { is: spFilter };
      }

      const parsedSearch = parseSearchQuery(search);
      const makeStrictStudentClauses = (term: string): Prisma.UserWhereInput[] => [
        { id: { contains: term, mode: 'insensitive' } },
        { name: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
        { studentProfile: { is: { college: { contains: term, mode: 'insensitive' } } } },
        { studentProfile: { is: { phone: { contains: term, mode: 'insensitive' } } } },
        { studentProfile: { is: { batch: { name: { contains: term, mode: 'insensitive' } } } } },
        { studentProfile: { is: { track: { name: { contains: term, mode: 'insensitive' } } } } },
      ];
      const makeFastStudentClauses = (term: string): Prisma.UserWhereInput[] => [
        { id: { contains: term, mode: 'insensitive' } },
        { name: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
      ];

      const sortField = typeof req.query.sort === 'string' ? req.query.sort : 'createdAt';
      const sortOrder: Prisma.UserOrderByWithRelationInput =
        sortField === 'name' ? { name: 'asc' } : { createdAt: 'desc' };

      const includeRelations = {
        studentProfile: {
          include: {
            track: { select: { id: true, name: true } },
            batch: { select: { id: true, name: true } },
          },
        },
      };

      let pageStudents: any[] = [];
      let total = 0;
      const matchedMap = new Map<string, string[]>();

      if (parsedSearch.hasQuery) {
        let candidates: any[] = [];
        if (parsedSearch.tokens.length >= 2) {
          candidates = await prisma.user.findMany({
            where: {
              ...where,
              AND: buildPrismaTokenIntersectionAnd(parsedSearch, makeStrictStudentClauses),
            },
            orderBy: sortOrder,
            take: 80,
            include: includeRelations,
          });
        }
        if (candidates.length < 15) {
          const searchOr = buildPrismaFieldSearchOr(parsedSearch, makeFastStudentClauses);
          for (const tok of parsedSearch.tokens) {
            searchOr.push(
              { studentProfile: { is: { college: { contains: tok, mode: 'insensitive' } } } },
              { studentProfile: { is: { phone: { contains: tok, mode: 'insensitive' } } } },
              { studentProfile: { is: { batch: { name: { contains: tok, mode: 'insensitive' } } } } },
              { studentProfile: { is: { track: { name: { contains: tok, mode: 'insensitive' } } } } },
            );
          }
          if (searchOr.length > 0) {
            const broad = await prisma.user.findMany({
              where: {
                ...where,
                OR: searchOr,
                ...(candidates.length > 0 ? { id: { notIn: candidates.map((c) => c.id) } } : {}),
              },
              orderBy: sortOrder,
              take: 80,
              include: includeRelations,
            });
            candidates = [...candidates, ...broad];
          }
        }
        const ranked = rankSearchResults(candidates, parsedSearch, (u) => [
          { value: u.name, weight: 3 },
          { value: u.email, weight: 2.5 },
          { value: u.id, weight: 2.5 },
          { value: u.studentProfile?.batch?.name, weight: 1.8 },
          { value: u.studentProfile?.track?.name, weight: 1.5 },
          { value: u.studentProfile?.college, weight: 1.2 },
          { value: u.studentProfile?.phone, weight: 1.5 },
        ]);
        total = ranked.length;
        const sliced = ranked.slice((page - 1) * limit, page * limit);
        pageStudents = sliced.map((r) => {
          matchedMap.set(r.item.id, r.matchedTerms);
          return r.item;
        });
      } else {
        const [cnt, rows] = await Promise.all([
          prisma.user.count({ where }),
          prisma.user.findMany({
            where,
            orderBy: sortOrder,
            skip: (page - 1) * limit,
            take: limit,
            include: includeRelations,
          }),
        ]);
        total = cnt;
        pageStudents = rows;
      }

      return res.json({
        students: pageStudents.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          designation: u.designation || 'Student',
          displayName: formatPersonLabel(u),
          status: u.status,
          phone: u.studentProfile?.phone ?? '',
          college: u.studentProfile?.college ?? '',
          trackId: u.studentProfile?.trackId ?? null,
          trackName: u.studentProfile?.track?.name ?? 'Unassigned',
          batchId: u.studentProfile?.batchId ?? null,
          batchName: u.studentProfile?.batch?.name ?? 'Unassigned',
          photoUrl: u.studentProfile?.photoUrl ?? null,
          isDemo: u.isDemo,
          createdAt: u.createdAt,
          matchedTerms: matchedMap.get(u.id) ?? [],
        })),
        total,
        page,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    } catch (err) {
      next(err);
    }
  },
);

// Single student add (Admin, Main Trainer, Trainer inside their track)
router.post(
  '/',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(createStudentSchema),
  async (req, res, next) => {
    try {
      const { name, email, phone, college, trackId, batchId, isDemo } = req.body;

      assertCanAccessTrack(req.user!, trackId);

      const batch = await prisma.batch.findUnique({
        where: { id: batchId },
        include: { course: { select: { trackId: true } } },
      });
      if (!batch) {
        throw new AppError(404, 'NOT_FOUND', 'Selected batch not found');
      }
      if (batch.course.trackId !== trackId) {
        throw new AppError(400, 'TRACK_MISMATCH', 'Selected batch does not belong to the chosen track.');
      }

      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', 'A user with this email already exists.');
      }

      const token = crypto.randomBytes(32).toString('hex');
      const expires = new Date(Date.now() + 72 * 60 * 60 * 1000);

      const student = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            name,
            email,
            role: Role.STUDENT,
            designation: 'Student',
            status: UserStatus.PENDING,
            isDemo: Boolean(isDemo),
            setPasswordToken: token,
            setPasswordExpires: expires,
            settings: {
              emailReminders: true,
              newSessionAlerts: true,
              soundEnabled: true,
              defaultLanding: '/dashboard',
              timeFormat: '12h',
            },
            studentProfile: {
              create: {
                phone,
                college,
                trackId,
                batchId,
                isDemo: Boolean(isDemo),
              },
            },
          },
          include: {
            studentProfile: { include: { track: true, batch: true } },
          },
        });

        await tx.batch.update({
          where: { id: batchId },
          data: { studentsCount: { increment: 1 } },
        });

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'CREATE_STUDENT',
            entity: 'User',
            entityId: user.id,
            details: { email, trackId, batchId },
            isDemo: Boolean(isDemo),
          },
        });

        return user;
      });

      await sendWelcomeSetPasswordEmail({
        to: student.email,
        name: student.name,
        roleLabel: 'Student',
        token,
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.STUDENT_ADDED,
        title: 'Student enrolled',
        message: `${req.user!.displayName} added ${formatPersonLabel(student)} to ${student.studentProfile?.batch?.name || 'a batch'}.`,
        link: `/students/${student.id}`,
        groupKey: `student-added:${req.user!.id}`,
        groupMessage: (c) => `${req.user!.displayName} added ${c} students.`,
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: student.studentProfile?.trackId ? [student.studentProfile.trackId] : [],
        batchId: student.studentProfile?.batchId,
        isDemo: Boolean(isDemo),
      });

      return res.status(201).json({
        student: {
          id: student.id,
          name: student.name,
          email: student.email,
          displayName: formatPersonLabel(student),
          trackName: student.studentProfile?.track?.name,
          batchName: student.studentProfile?.batch?.name,
        },
        emailPreview: {
          to: student.email,
          setPasswordLink: `/set-password?token=${token}`,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

function parseCsvLines(csvText: string): Array<Record<string, string>> {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const splitRow = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = splitRow(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, ''));
  return lines.slice(1).map((line) => {
    const vals = splitRow(line);
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = vals[idx] || '';
    });
    return obj;
  });
}

// CSV import (supports dryRun=true preview + validation + error report)
router.post(
  '/import',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  uploadCsvMiddleware.single('file'),
  async (req, res, next) => {
    try {
      const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true || req.body?.dryRun === 'true';
      const defaultTrackId =
        typeof req.body?.trackId === 'string' ? req.body.trackId : undefined;
      const defaultBatchId =
        typeof req.body?.batchId === 'string' ? req.body.batchId : undefined;

      let rawRows: Array<Record<string, string>> = [];
      if (req.file) {
        rawRows = parseCsvLines(req.file.buffer.toString('utf8'));
      } else if (typeof req.body?.csvText === 'string') {
        rawRows = parseCsvLines(req.body.csvText);
      } else if (Array.isArray(req.body?.rows)) {
        rawRows = req.body.rows;
      }

      if (rawRows.length === 0) {
        throw new AppError(400, 'EMPTY_CSV', 'CSV has no data rows. Include headers: name,email,phone,college,track,batch');
      }

      const [tracks, batches, existingUsers] = await Promise.all([
        prisma.track.findMany(),
        prisma.batch.findMany({ include: { course: { select: { trackId: true } } } }),
        prisma.user.findMany({ select: { email: true } }),
      ]);

      const existingEmails = new Set(existingUsers.map((u) => u.email.toLowerCase()));
      const seenEmails = new Set<string>();

      const preview: Array<{
        rowNumber: number;
        name: string;
        email: string;
        phone: string;
        college: string;
        trackId: string | null;
        trackName: string;
        batchId: string | null;
        batchName: string;
        valid: boolean;
        error?: string;
      }> = [];

      for (let i = 0; i < rawRows.length; i++) {
        const r = rawRows[i];
        const rowNumber = i + 2;
        const name = (r.name || r.fullname || '').trim();
        const email = (r.email || '').trim().toLowerCase();
        const phone = (r.phone || r.mobile || '').trim();
        const college = (r.college || '').trim();
        const trackRaw = (r.track || r.trackid || '').trim();
        const batchRaw = (r.batch || r.batchid || '').trim();

        const matchedTrack =
          tracks.find(
            (t) =>
              t.id === trackRaw ||
              t.slug.toLowerCase() === trackRaw.toLowerCase() ||
              t.name.toLowerCase() === trackRaw.toLowerCase(),
          ) || (defaultTrackId ? tracks.find((t) => t.id === defaultTrackId) : undefined);

        const matchedBatch =
          batches.find(
            (b) => b.id === batchRaw || b.name.toLowerCase() === batchRaw.toLowerCase(),
          ) || (defaultBatchId ? batches.find((b) => b.id === defaultBatchId) : undefined);

        let errMsg: string | undefined;
        if (!name || name.length < 2) errMsg = 'Name is required (min 2 chars)';
        else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errMsg = 'Valid email is required';
        else if (existingEmails.has(email) || seenEmails.has(email))
          errMsg = 'Email already exists or duplicated in CSV';
        else if (!phone || phone.length < 7) errMsg = 'Phone is required';
        else if (!college) errMsg = 'College is required';
        else if (!matchedTrack) errMsg = `Track "${trackRaw}" not found`;
        else if (!matchedBatch) errMsg = `Batch "${batchRaw}" not found`;
        else if (matchedBatch.course.trackId !== matchedTrack.id)
          errMsg = 'Batch does not belong to the specified track';
        else if (isTrainerRole(req.user!) && !req.user!.trackIds.includes(matchedTrack.id))
          errMsg = 'You can only import students into your assigned track';

        if (!errMsg) seenEmails.add(email);

        preview.push({
          rowNumber,
          name,
          email,
          phone,
          college,
          trackId: matchedTrack?.id ?? null,
          trackName: matchedTrack?.name ?? trackRaw,
          batchId: matchedBatch?.id ?? null,
          batchName: matchedBatch?.name ?? batchRaw,
          valid: !errMsg,
          error: errMsg,
        });
      }

      const validRows = preview.filter((p) => p.valid);
      const errorRows = preview.filter((p) => !p.valid);

      if (dryRun) {
        return res.json({
          dryRun: true,
          totalRows: preview.length,
          validCount: validRows.length,
          errorCount: errorRows.length,
          preview,
          errors: errorRows,
        });
      }

      if (validRows.length === 0) {
        throw new AppError(400, 'CSV_NO_VALID_ROWS', 'No valid student rows to import.', {
          errors: errorRows,
        });
      }

      const createdTokens: Array<{ email: string; name: string; token: string }> = [];

      await prisma.$transaction(async (tx) => {
        const batchIncrements = new Map<string, number>();

        for (const row of validRows) {
          const token = crypto.randomBytes(32).toString('hex');
          const expires = new Date(Date.now() + 72 * 60 * 60 * 1000);

          await tx.user.create({
            data: {
              name: row.name,
              email: row.email,
              role: Role.STUDENT,
              designation: 'Student',
              status: UserStatus.PENDING,
              setPasswordToken: token,
              setPasswordExpires: expires,
              settings: {
                emailReminders: true,
                newSessionAlerts: true,
                soundEnabled: true,
                defaultLanding: '/dashboard',
                timeFormat: '12h',
              },
              studentProfile: {
                create: {
                  phone: row.phone,
                  college: row.college,
                  trackId: row.trackId!,
                  batchId: row.batchId!,
                },
              },
            },
          });

          createdTokens.push({ email: row.email, name: row.name, token });
          batchIncrements.set(row.batchId!, (batchIncrements.get(row.batchId!) || 0) + 1);
        }

        for (const [bId, inc] of batchIncrements.entries()) {
          await tx.batch.update({
            where: { id: bId },
            data: { studentsCount: { increment: inc } },
          });
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'IMPORT_STUDENTS_CSV',
            entity: 'User',
            details: { importedCount: validRows.length, skippedErrors: errorRows.length },
          },
        });
      });

      for (const ct of createdTokens) {
        await sendWelcomeSetPasswordEmail({
          to: ct.email,
          name: ct.name,
          roleLabel: 'Student',
          token: ct.token,
        });
      }

      const importedTrackIds = Array.from(
        new Set(validRows.map((r) => r.trackId).filter((v): v is string => Boolean(v))),
      );
      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.STUDENT_IMPORTED,
        title: 'Students imported via CSV',
        message: `${req.user!.displayName} imported ${validRows.length} student${validRows.length === 1 ? '' : 's'}.`,
        link: '/students',
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: importedTrackIds,
        isDemo: Boolean(req.body?.isDemo),
      });

      return res.status(201).json({
        importedCount: validRows.length,
        errorCount: errorRows.length,
        errors: errorRows,
      });
    } catch (err) {
      next(err);
    }
  },
);

// Detailed view for single student (/students/:id)
router.get(
  '/:id',
  requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const user = await prisma.user.findUnique({
        where: { id },
        include: {
          studentProfile: {
            include: {
              track: { select: { id: true, name: true } },
              batch: {
                include: {
                  course: {
                    include: {
                      modules: { include: { topics: { select: { id: true } } } },
                    },
                  },
                  trainer: {
                    select: { id: true, name: true, role: true, designation: true, deletedAt: true },
                  },
                  topicProgress: { select: { topicId: true } },
                },
              },
            },
          },
        },
      });
      if (!user || user.deletedAt || user.role !== Role.STUDENT) {
        throw new AppError(404, 'NOT_FOUND', 'Student not found');
      }

      assertCanAccessTrack(req.user!, user.studentProfile?.trackId);

      const batch = user.studentProfile?.batch ?? null;
      const sessions = batch
        ? await prisma.session.findMany({
            where: { batchId: batch.id },
            orderBy: { date: 'desc' },
            take: 10,
            include: {
              topic: { select: { title: true } },
              trainer: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
            },
          })
        : [];

      const totalTopics = batch
        ? batch.course.modules.reduce((acc, m) => acc + m.topics.length, 0)
        : 0;
      const coveredTopics = batch ? batch.topicProgress.length : 0;

      const canDelete =
        req.user!.role === Role.ADMIN ||
        req.user!.role === Role.MAIN_TRAINER ||
        req.user!.role === Role.TRAINER;

      return res.json({
        student: {
          id: user.id,
          name: user.name,
          displayName: formatPersonLabel(user),
          email: user.email,
          role: user.role,
          designation: user.designation || 'Student',
          status: user.status,
          isDemo: user.isDemo,
          photoUrl: user.studentProfile?.photoUrl ?? null,
          phone: user.studentProfile?.phone ?? '',
          college: user.studentProfile?.college ?? '',
          joiningDate: user.createdAt,
          joiningDateIst: formatIst(user.createdAt, 'dd MMM yyyy'),
          track: user.studentProfile?.track ?? null,
          batch: batch
            ? {
                id: batch.id,
                name: batch.name,
                courseTitle: batch.course.title,
                trainerLabel: batch.trainer ? formatPersonLabel(batch.trainer) : 'Unassigned',
              }
            : null,
          attendanceSummary: {
            sessionsHeld: sessions.length,
            coveredTopics,
            totalTopics,
            progressPercent: totalTopics > 0 ? Math.round((coveredTopics / totalTopics) * 100) : 0,
          },
          recentSessions: sessions.map((s) => ({
            id: s.id,
            dateIst: formatIst(s.date, 'dd MMM yyyy'),
            topicTitle: s.topic.title,
            trainerLabel: formatPersonLabel(s.trainer),
            studentsPresent: s.studentsPresent,
            status: s.status,
          })),
          canDelete,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

// Update student (Admin, Main Trainer, Trainer in same track)
router.patch(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(updateStudentSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const target = await prisma.user.findUnique({
        where: { id },
        include: { studentProfile: true },
      });
      if (!target || target.deletedAt || target.role !== Role.STUDENT) {
        throw new AppError(404, 'NOT_FOUND', 'Student not found');
      }

      assertCanAccessTrack(req.user!, target.studentProfile?.trackId);
      if (req.body.trackId) assertCanAccessTrack(req.user!, req.body.trackId);

      const oldBatchId = target.studentProfile?.batchId || null;
      const newBatchId = req.body.batchId !== undefined ? req.body.batchId : oldBatchId;

      const updated = await prisma.$transaction(async (tx) => {
        const user = await tx.user.update({
          where: { id },
          data: {
            ...(req.body.name !== undefined ? { name: req.body.name } : {}),
            ...(req.body.status !== undefined ? { status: req.body.status } : {}),
            ...(req.body.status === UserStatus.INACTIVE ? { tokenVersion: { increment: 1 } } : {}),
          },
        });

        await tx.studentProfile.update({
          where: { userId: id },
          data: {
            ...(req.body.phone !== undefined ? { phone: req.body.phone } : {}),
            ...(req.body.college !== undefined ? { college: req.body.college } : {}),
            ...(req.body.trackId !== undefined ? { trackId: req.body.trackId } : {}),
            ...(req.body.batchId !== undefined ? { batchId: req.body.batchId } : {}),
          },
        });

        if (req.body.batchId !== undefined && oldBatchId !== req.body.batchId) {
          if (oldBatchId) {
            await tx.batch.updateMany({
              where: { id: oldBatchId, studentsCount: { gt: 0 } },
              data: { studentsCount: { decrement: 1 } },
            });
          }
          if (req.body.batchId) {
            await tx.batch.update({
              where: { id: req.body.batchId },
              data: { studentsCount: { increment: 1 } },
            });
          }
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'UPDATE_STUDENT',
            entity: 'User',
            entityId: id,
            details: req.body,
            isDemo: target.isDemo,
          },
        });

        return user;
      });

      const resolvedTrack = req.body.trackId || target.studentProfile?.trackId || undefined;
      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.STUDENT_UPDATED,
        title: oldBatchId !== newBatchId ? 'Student batch updated' : 'Student updated',
        message: `${req.user!.displayName} updated student ${formatPersonLabel(updated)}.`,
        link: `/students/${id}`,
        groupKey: `student-updated:${req.user!.id}`,
        groupMessage: (c) => `${req.user!.displayName} updated ${c} students.`,
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: resolvedTrack ? [resolvedTrack] : [],
        batchId: newBatchId,
        isDemo: target.isDemo,
      });

      return res.json({ student: updated });
    } catch (err) {
      next(err);
    }
  },
);

// Soft delete student (Admin, Main Trainer, Trainer in same track)
router.delete(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const target = await prisma.user.findUnique({
        where: { id },
        include: { studentProfile: true },
      });
      if (!target || target.deletedAt || target.role !== Role.STUDENT) {
        throw new AppError(404, 'NOT_FOUND', 'Student not found');
      }

      assertCanAccessTrack(req.user!, target.studentProfile?.trackId);

      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id },
          data: {
            deletedAt: new Date(),
            deletedById: req.user!.id,
            tokenVersion: { increment: 1 },
          },
        });

        if (target.studentProfile?.batchId) {
          await tx.batch.updateMany({
            where: { id: target.studentProfile.batchId, studentsCount: { gt: 0 } },
            data: { studentsCount: { decrement: 1 } },
          });
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'SOFT_DELETE_STUDENT',
            entity: 'User',
            entityId: id,
            details: { name: target.name, email: target.email },
            isDemo: target.isDemo,
          },
        });
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.STUDENT_DELETED,
        title: 'Student removed',
        message: `${req.user!.displayName} removed student ${formatPersonLabel(target)}.`,
        link: '/deleted-users',
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: target.studentProfile?.trackId ? [target.studentProfile.trackId] : [],
        batchId: target.studentProfile?.batchId,
        isDemo: target.isDemo,
      });

      return res.json({ ok: true, id: target.id, message: `${target.name} moved to Recently deleted.` });
    } catch (err) {
      next(err);
    }
  },
);

// Restore soft-deleted student (supports 10s Undo toast + Recently Deleted)
router.post(
  '/:id/restore',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const target = await prisma.user.findUnique({
        where: { id },
        include: { studentProfile: true },
      });
      if (!target || !target.deletedAt || target.role !== Role.STUDENT) {
        throw new AppError(404, 'NOT_FOUND', 'Deleted student not found');
      }

      assertCanAccessTrack(req.user!, target.studentProfile?.trackId);

      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id },
          data: { deletedAt: null, deletedById: null },
        });

        if (target.studentProfile?.batchId) {
          await tx.batch.update({
            where: { id: target.studentProfile.batchId },
            data: { studentsCount: { increment: 1 } },
          });
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'RESTORE_USER',
            entity: 'User',
            entityId: id,
            details: { targetName: target.name, role: target.role },
            isDemo: target.isDemo,
          },
        });
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.STUDENT_RESTORED,
        title: 'Student restored',
        message: `${req.user!.displayName} restored ${formatPersonLabel(target)}.`,
        link: `/students/${target.id}`,
        includeEmployees: true,
        includeTrackTrainers: true,
        trackIds: target.studentProfile?.trackId ? [target.studentProfile.trackId] : [],
        batchId: target.studentProfile?.batchId,
        isDemo: target.isDemo,
      });

      return res.json({ ok: true, message: `${target.name} restored.` });
    } catch (err) {
      next(err);
    }
  },
);

export default router;

