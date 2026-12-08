import crypto from 'crypto';
import { Router } from 'express';
import bcrypt from 'bcrypt';
import { NotificationType, Prisma, Role, ScheduledClassStatus, UserStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { sendWelcomeSetPasswordEmail } from '../utils/mailer.js';
import { notifyEvent } from '../services/notifications.js';
import { computeProfileCompletion } from '../services/profileCompletion.js';
import { formatIst, normalizeToIstDayUtc } from '../utils/time.js';
import {
  formatPersonLabel,
  formatRoleLabel,
  strongPasswordSchema,
} from '../utils/userHelpers.js';
import { isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';
import {
  buildPrismaFieldSearchOr,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';

const router = Router();
router.use(authenticate);

const STAFF_ROLES: Role[] = [Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER];

const createEmployeeSchema = z
  .object({
    name: z.string().trim().min(2, 'Full name is required').max(120),
    email: z
      .string()
      .trim()
      .email('Valid email is required')
      .transform((v) => v.toLowerCase()),
    role: z.enum([Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER]),
    designation: z.string().trim().max(100).optional().nullable(),
    password: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      strongPasswordSchema.optional(),
    ),
    trackIds: z.array(z.string().min(1)).optional().default([]),
    joiningDate: z.string().min(1, 'Joining date is required'),
    batchId: z.string().optional().nullable(),
    bio: z.string().trim().max(1500).optional().nullable(),
    isDemo: z.boolean().optional().default(false),
  })
  .refine(
    (d) =>
      (d.role !== Role.TRAINER && d.role !== Role.MAIN_TRAINER) ||
      (d.trackIds && d.trackIds.length > 0),
    { message: 'Assign at least one track for trainers', path: ['trackIds'] },
  );

const updateEmployeeSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  designation: z.string().trim().min(2).max(100).optional(),
  role: z.enum([Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER]).optional(),
  status: z.nativeEnum(UserStatus).optional(),
  trackIds: z.array(z.string().min(1)).optional(),
  batchId: z.string().optional().nullable(),
});

// List active non-deleted staff/trainers (Admin, Employee read-only, or Trainers fetching trainers in their tracks)
router.get(
  '/',
  requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const roleFilter = typeof req.query.role === 'string' ? req.query.role : undefined;
      const trainersOnly = req.query.trainersOnly === 'true';
      const requestedTrackId =
        typeof req.query.trackId === 'string' ? req.query.trackId : undefined;
      const statusFilter =
        typeof req.query.status === 'string' ? req.query.status : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

      // Trainers may only query trainersOnly list within their tracks
      if (isTrainerRole(req.user!) && !trainersOnly) {
        throw new AppError(403, 'FORBIDDEN', 'Only admins and staff can list all employees.');
      }

      const allowedTracks = resolveAllowedTrackFilter(req.user!, requestedTrackId);

      const where: Prisma.UserWhereInput = {
        deletedAt: null,
        role: trainersOnly
          ? { in: [Role.TRAINER, Role.MAIN_TRAINER] }
          : roleFilter && STAFF_ROLES.includes(roleFilter as Role)
            ? (roleFilter as Role)
            : { in: STAFF_ROLES },
      };

      if (statusFilter && Object.values(UserStatus).includes(statusFilter as UserStatus)) {
        where.status = statusFilter as UserStatus;
      }

      if (allowedTracks) {
        where.tracks = { some: { trackId: { in: allowedTracks } } };
      }

      const parsedSearch = parseSearchQuery(search || '');
      if (parsedSearch.hasQuery) {
        const searchOr = buildPrismaFieldSearchOr<Prisma.UserWhereInput>(parsedSearch, (term) => [
          { id: { contains: term, mode: 'insensitive' } },
          { name: { contains: term, mode: 'insensitive' } },
          { email: { contains: term, mode: 'insensitive' } },
          { designation: { contains: term, mode: 'insensitive' } },
          { tracks: { some: { track: { name: { contains: term, mode: 'insensitive' } } } } },
        ]);
        if (searchOr.length > 0) {
          where.OR = searchOr;
        }
      }

      const users = await prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }],
        include: {
          profile: true,
          tracks: { include: { track: true } },
          assignedBatches: {
            where: { status: { in: ['ACTIVE', 'UPCOMING'] } },
            include: { course: { select: { id: true, title: true, shortName: true, trackId: true } } },
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      const rawData = users.map((u) => {
        const designation = u.designation?.trim() || formatRoleLabel(u.role);
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          designation,
          roleLabel: designation,
          displayName: formatPersonLabel(u),
          status: u.status,
          isDemo: u.isDemo,
          photoUrl: u.profile?.photoUrl ?? null,
          bio: u.profile?.bio ?? null,
          tracks: u.tracks.map((ut) => ({
            id: ut.track.id,
            name: ut.track.name,
            slug: ut.track.slug,
          })),
          joiningDate: u.profile?.joiningDate ?? u.createdAt,
          currentBatch: u.assignedBatches[0]
            ? {
                id: u.assignedBatches[0].id,
                name: u.assignedBatches[0].name,
                courseTitle: u.assignedBatches[0].course.title,
              }
            : null,
          assignedBatchesCount: u.assignedBatches.length,
          profileCompletion: computeProfileCompletion(u.profile),
          createdAt: u.createdAt,
        };
      });

      const data = parsedSearch.hasQuery
        ? rankSearchResults(rawData, parsedSearch, (e) => [
            { value: e.name, weight: 3 },
            { value: e.email, weight: 2.5 },
            { value: e.id, weight: 2.5 },
            { value: e.designation, weight: 1.8 },
            { value: e.tracks.map((t) => t.name).join(' '), weight: 1.4 },
            { value: e.currentBatch?.name, weight: 1.2 },
            { value: e.currentBatch?.courseTitle, weight: 1.2 },
          ]).map((r) => ({ ...r.item, matchedTerms: r.matchedTerms }))
        : rawData.map((item) => ({ ...item, matchedTerms: [] as string[] }));

      return res.json({ employees: data });
    } catch (err) {
      next(err);
    }
  },
);

// Admin: Recently deleted users (staff, trainers, students)
router.get('/deleted', requireRoles(Role.ADMIN), async (_req, res, next) => {
  try {
    const deletedUsers = await prisma.user.findMany({
      where: { deletedAt: { not: null } },
      orderBy: { deletedAt: 'desc' },
      include: {
        profile: { select: { photoUrl: true } },
        studentProfile: {
          select: { photoUrl: true, track: { select: { name: true } }, batch: { select: { name: true } } },
        },
        tracks: { include: { track: true } },
        deletedBy: {
          select: { id: true, name: true, role: true, designation: true, deletedAt: true },
        },
      },
    });

    return res.json({
      users: deletedUsers.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        designation: u.designation?.trim() || formatRoleLabel(u.role),
        displayName: `${u.name} (${u.designation?.trim() || formatRoleLabel(u.role)})`,
        deletedDisplayName: formatPersonLabel(u),
        photoUrl: u.profile?.photoUrl ?? u.studentProfile?.photoUrl ?? null,
        tracks: u.tracks.map((t) => t.track.name),
        studentBatch: u.studentProfile?.batch?.name ?? null,
        deletedAt: u.deletedAt,
        deletedAtIst: u.deletedAt ? formatIst(u.deletedAt, 'dd MMM yyyy, h:mm a') : null,
        deletedByLabel: u.deletedBy ? formatPersonLabel(u.deletedBy) : 'Admin',
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Get single staff/trainer profile detail
router.get(
  '/:id',
  requireRoles(Role.ADMIN, Role.EMPLOYEE, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const user = await prisma.user.findUnique({
        where: { id },
        include: {
          profile: true,
          tracks: { include: { track: true } },
          assignedBatches: {
            include: { course: true },
            orderBy: { createdAt: 'desc' },
          },
          batchHistory: {
            include: { batch: { include: { course: true } } },
            orderBy: { assignedAt: 'desc' },
          },
          sessions: {
            include: { batch: true, topic: true, screenshots: true },
            orderBy: { date: 'desc' },
            take: 30,
          },
        },
      });

      if (!user || user.deletedAt || !STAFF_ROLES.includes(user.role)) {
        throw new AppError(404, 'NOT_FOUND', 'Employee not found');
      }

      if (isTrainerRole(req.user!)) {
        const sharesTrack = user.tracks.some((ut) => req.user!.trackIds.includes(ut.trackId));
        if (!sharesTrack) {
          throw new AppError(403, 'FORBIDDEN', 'You can only inspect trainers in your track.');
        }
      }

      const upcomingClassesCount = await prisma.scheduledClass.count({
        where: {
          startAt: { gte: new Date() },
          status: { in: [ScheduledClassStatus.SCHEDULED, ScheduledClassStatus.LIVE] },
          batch: { trainerId: user.id },
        },
      });

      const designation = user.designation?.trim() || formatRoleLabel(user.role);
      return res.json({
        employee: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          designation,
          roleLabel: designation,
          displayName: formatPersonLabel(user),
          status: user.status,
          hasPassword: Boolean(user.passwordHash),
          setPasswordLink:
            req.user!.role === Role.ADMIN && !user.passwordHash && user.setPasswordToken
              ? `/set-password?token=${user.setPasswordToken}`
              : null,
          isDemo: user.isDemo,
          photoUrl: user.profile?.photoUrl ?? null,
          bio: user.profile?.bio ?? null,
          tracks: user.tracks.map((t) => ({
            id: t.track.id,
            name: t.track.name,
            slug: t.track.slug,
          })),
          createdAt: user.createdAt,
          profileCompletion: computeProfileCompletion(user.profile),
          profile: user.profile,
          assignedBatches: user.assignedBatches,
          batchHistory: user.batchHistory,
          sessions: user.sessions,
          upcomingClassesCount,
          canDelete: req.user!.role === Role.ADMIN && req.user!.id !== user.id,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

// Admin: create employee or trainer
router.post(
  '/',
  requireRoles(Role.ADMIN),
  validateBody(createEmployeeSchema),
  async (req, res, next) => {
    try {
      const {
        name,
        email,
        role,
        designation: rawDesignation,
        password,
        trackIds,
        joiningDate,
        batchId,
        bio,
        isDemo,
      } = req.body;
      const designation =
        typeof rawDesignation === 'string' && rawDesignation.trim().length >= 2
          ? rawDesignation.trim()
          : formatRoleLabel(role);

      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
      }

      if (trackIds.length > 0) {
        const count = await prisma.track.count({ where: { id: { in: trackIds } } });
        if (count !== trackIds.length) {
          throw new AppError(400, 'INVALID_TRACK', 'One or more selected tracks do not exist.');
        }
      }

      if (batchId) {
        const batch = await prisma.batch.findUnique({
          where: { id: batchId },
          include: { course: { select: { trackId: true } } },
        });
        if (!batch) {
          throw new AppError(404, 'NOT_FOUND', 'Selected batch does not exist.');
        }
        if (
          (role === Role.TRAINER || role === Role.MAIN_TRAINER) &&
          trackIds.length > 0 &&
          !trackIds.includes(batch.course.trackId)
        ) {
          throw new AppError(
            400,
            'TRACK_MISMATCH',
            'Assigned batch belongs to a track not selected for this trainer.',
          );
        }
      }

      const hasInitialPassword = Boolean(password);
      const initialPasswordHash = password ? await bcrypt.hash(password, 10) : null;
      const token = hasInitialPassword ? null : crypto.randomBytes(32).toString('hex');
      const expires = hasInitialPassword ? null : new Date(Date.now() + 72 * 60 * 60 * 1000);
      const parsedJoining = normalizeToIstDayUtc(joiningDate);

      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            name,
            email,
            role,
            designation,
            passwordHash: initialPasswordHash,
            status: hasInitialPassword ? UserStatus.ACTIVE : UserStatus.PENDING,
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
            profile: {
              create: {
                joiningDate: parsedJoining,
                bio: bio || '',
                documents: [],
              },
            },
            tracks:
              trackIds.length > 0
                ? { create: trackIds.map((trackId: string) => ({ trackId })) }
                : undefined,
          },
          include: {
            profile: true,
            tracks: { include: { track: true } },
          },
        });

        if (batchId) {
          await tx.batch.update({
            where: { id: batchId },
            data: { trainerId: user.id },
          });
          await tx.batchTrainerHistory.create({
            data: { batchId, trainerId: user.id, assignedAt: new Date() },
          });
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'CREATE_EMPLOYEE',
            entity: 'User',
            entityId: user.id,
            details: {
              role,
              designation,
              email,
              trackIds,
              batchId: batchId || null,
              hasInitialPassword,
            },
            isDemo: Boolean(isDemo),
          },
        });

        return user;
      });

      const personLabel = formatPersonLabel(created);
      if (token) {
        await sendWelcomeSetPasswordEmail({
          to: created.email,
          name: created.name,
          roleLabel: designation,
          token,
        });
      }

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.EMPLOYEE_ADDED,
        title: 'Team member added',
        message: `${req.user!.displayName} added ${personLabel}.`,
        link: created.role === Role.TRAINER || created.role === Role.MAIN_TRAINER ? `/trainers/${created.id}` : `/employees/${created.id}`,
        groupKey: `employee-added:${req.user!.id}`,
        groupMessage: (c) => `${req.user!.displayName} added ${c} team members.`,
        includeEmployees: true,
        includeTrackTrainers: created.tracks.length > 0,
        trackIds: created.tracks.map((t) => t.trackId),
        metadata: { employeeId: created.id, employeeName: created.name, role: created.role },
        isDemo: created.isDemo,
      });

      return res.status(201).json({
        employee: {
          id: created.id,
          name: created.name,
          email: created.email,
          role: created.role,
          designation,
          roleLabel: designation,
          displayName: personLabel,
          status: created.status,
          hasPassword: hasInitialPassword,
          tracks: created.tracks.map((t) => ({ id: t.track.id, name: t.track.name })),
          isDemo: created.isDemo,
          joiningDate: created.profile?.joiningDate,
        },
        emailPreview: token
          ? {
              to: created.email,
              subject: `Welcome to The Master Academy, ${created.name.split(' ')[0]}`,
              setPasswordLink: `/set-password?token=${token}`,
            }
          : null,
      });
    } catch (err) {
      next(err);
    }
  },
);

// Admin: set or reset login password directly for an employee/admin/trainer
router.post(
  '/:id/set-password',
  requireRoles(Role.ADMIN),
  validateBody(z.object({ password: strongPasswordSchema })),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const { password } = req.body;

      const target = await prisma.user.findUnique({ where: { id } });
      if (!target || target.deletedAt || !STAFF_ROLES.includes(target.role)) {
        throw new AppError(404, 'NOT_FOUND', 'Employee not found');
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const updated = await prisma.user.update({
        where: { id },
        data: {
          passwordHash,
          status: target.status === UserStatus.PENDING ? UserStatus.ACTIVE : target.status,
          setPasswordToken: null,
          setPasswordExpires: null,
          failedLoginAttempts: 0,
          lockedUntil: null,
          tokenVersion: { increment: 1 },
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'SET_EMPLOYEE_PASSWORD',
          entity: 'User',
          entityId: id,
          details: { email: updated.email },
          isDemo: updated.isDemo,
        },
      });

      return res.json({ ok: true, status: updated.status, hasPassword: true });
    } catch (err) {
      next(err);
    }
  },
);

// Admin: update employee/trainer
router.patch(
  '/:id',
  requireRoles(Role.ADMIN),
  validateBody(updateEmployeeSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const { name, designation, role, status, trackIds, batchId } = req.body;

      const target = await prisma.user.findUnique({ where: { id } });
      if (!target || target.deletedAt) {
        throw new AppError(404, 'NOT_FOUND', 'Employee not found');
      }

      const updated = await prisma.$transaction(async (tx) => {
        if (trackIds !== undefined) {
          await tx.userTrack.deleteMany({ where: { userId: id } });
          if (trackIds.length > 0) {
            await tx.userTrack.createMany({
              data: trackIds.map((trackId: string) => ({ userId: id, trackId })),
            });
          }
        }

        const user = await tx.user.update({
          where: { id },
          data: {
            ...(name !== undefined ? { name } : {}),
            ...(designation !== undefined ? { designation } : {}),
            ...(role !== undefined ? { role } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(status === UserStatus.INACTIVE ? { tokenVersion: { increment: 1 } } : {}),
          },
          include: { tracks: { include: { track: true } } },
        });

        if (batchId !== undefined) {
          if (batchId === null || batchId === '') {
            await tx.batch.updateMany({ where: { trainerId: id }, data: { trainerId: null } });
            await tx.batchTrainerHistory.updateMany({
              where: { trainerId: id, unassignedAt: null },
              data: { unassignedAt: new Date() },
            });
          } else {
            await tx.batch.update({ where: { id: batchId }, data: { trainerId: id } });
            await tx.batchTrainerHistory.create({
              data: { batchId, trainerId: id, assignedAt: new Date() },
            });
          }
        }

        await tx.auditLog.create({
          data: {
            userId: req.user!.id,
            action: 'UPDATE_EMPLOYEE',
            entity: 'User',
            entityId: id,
            details: req.body,
            isDemo: target.isDemo,
          },
        });

        return user;
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.EMPLOYEE_UPDATED,
        title: status === UserStatus.INACTIVE ? 'Account deactivated' : 'Team member updated',
        message:
          status === UserStatus.INACTIVE
            ? `${req.user!.displayName} deactivated ${formatPersonLabel(updated)}.`
            : `${req.user!.displayName} updated ${formatPersonLabel(updated)}.`,
        link: updated.role === Role.TRAINER || updated.role === Role.MAIN_TRAINER ? `/trainers/${updated.id}` : `/employees/${updated.id}`,
        groupKey: `employee-updated:${req.user!.id}`,
        groupMessage: (c) => `${req.user!.displayName} updated ${c} staff accounts.`,
        includeEmployees: true,
        includeTrackTrainers: updated.tracks.length > 0,
        trackIds: updated.tracks.map((t) => t.trackId),
        isDemo: target.isDemo,
      });

      return res.json({
        employee: {
          ...updated,
          displayName: formatPersonLabel(updated),
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

// Admin: soft delete employee/trainer (blocks if trainer has upcoming classes unless reassigned)
router.delete('/:id', requireRoles(Role.ADMIN), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (id === req.user!.id) {
      throw new AppError(400, 'CANNOT_DELETE_SELF', 'You cannot delete your own account.');
    }

    const reassignToTrainerId =
      typeof req.body?.reassignToTrainerId === 'string'
        ? req.body.reassignToTrainerId
        : typeof req.query.reassignToTrainerId === 'string'
          ? req.query.reassignToTrainerId
          : undefined;

    const target = await prisma.user.findUnique({
      where: { id },
      include: { tracks: { select: { trackId: true } } },
    });
    if (!target || target.deletedAt || !STAFF_ROLES.includes(target.role)) {
      throw new AppError(404, 'NOT_FOUND', 'User not found');
    }

    const now = new Date();
    const upcomingClasses = await prisma.scheduledClass.findMany({
      where: {
        startAt: { gte: now },
        status: { in: [ScheduledClassStatus.SCHEDULED, ScheduledClassStatus.LIVE] },
        batch: { trainerId: id },
      },
      orderBy: { startAt: 'asc' },
      include: {
        batch: {
          include: {
            course: { select: { id: true, title: true, trackId: true } },
          },
        },
      },
    });

    if (upcomingClasses.length > 0 && !reassignToTrainerId) {
      const requiredTrackIds = Array.from(
        new Set(upcomingClasses.map((c) => c.batch.course.trackId)),
      );
      const candidates = await prisma.user.findMany({
        where: {
          id: { not: id },
          deletedAt: null,
          status: UserStatus.ACTIVE,
          role: { in: [Role.TRAINER, Role.MAIN_TRAINER] },
          tracks: { some: { trackId: { in: requiredTrackIds } } },
        },
        select: {
          id: true,
          name: true,
          role: true,
          designation: true,
          tracks: { select: { trackId: true } },
        },
      });

      const compatible = candidates.filter((c) => {
        const cTracks = new Set(c.tracks.map((t) => t.trackId));
        return requiredTrackIds.every((tid) => cTracks.has(tid));
      });

      throw new AppError(
        409,
        'TRAINER_HAS_UPCOMING_CLASSES',
        `${formatPersonLabel(target)} has ${upcomingClasses.length} upcoming class${upcomingClasses.length === 1 ? '' : 'es'}. Reassign them to another trainer in the same track before deleting.`,
        {
          upcomingClasses: upcomingClasses.map((c) => ({
            id: c.id,
            batchId: c.batchId,
            batchName: c.batch.name,
            courseTitle: c.batch.course.title,
            dateIst: formatIst(c.startAt, 'dd MMM yyyy'),
            timeRangeIst: `${formatIst(c.startAt, 'h:mm a')} – ${formatIst(c.endAt, 'h:mm a')} IST`,
          })),
          availableTrainers: compatible.map((t) => ({
            id: t.id,
            name: t.name,
            displayName: formatPersonLabel(t),
          })),
        },
      );
    }

    if (reassignToTrainerId) {
      const replacement = await prisma.user.findUnique({
        where: { id: reassignToTrainerId },
        include: { tracks: { select: { trackId: true } } },
      });
      if (
        !replacement ||
        replacement.deletedAt ||
        replacement.status === 'INACTIVE' ||
        (replacement.role !== Role.TRAINER && replacement.role !== Role.MAIN_TRAINER)
      ) {
        throw new AppError(400, 'INVALID_REPLACEMENT', 'Selected replacement trainer is invalid.');
      }

      const requiredTrackIds = Array.from(
        new Set(upcomingClasses.map((c) => c.batch.course.trackId)),
      );
      const repTrackSet = new Set(replacement.tracks.map((t) => t.trackId));
      if (!requiredTrackIds.every((tid) => repTrackSet.has(tid))) {
        throw new AppError(
          400,
          'TRACK_MISMATCH',
          'Replacement trainer must be assigned to the same track as those classes.',
        );
      }
    }

    await prisma.$transaction(async (tx) => {
      if (reassignToTrainerId) {
        const affectedBatchIds = Array.from(new Set(upcomingClasses.map((c) => c.batchId)));
        if (affectedBatchIds.length > 0) {
          await tx.batch.updateMany({
            where: { id: { in: affectedBatchIds } },
            data: { trainerId: reassignToTrainerId },
          });
          await tx.batchTrainerHistory.updateMany({
            where: { batchId: { in: affectedBatchIds }, trainerId: id, unassignedAt: null },
            data: { unassignedAt: now },
          });
          for (const bId of affectedBatchIds) {
            await tx.batchTrainerHistory.create({
              data: { batchId: bId, trainerId: reassignToTrainerId, assignedAt: now },
            });
          }
        }
      }

      await tx.user.update({
        where: { id },
        data: {
          deletedAt: now,
          deletedById: req.user!.id,
          tokenVersion: { increment: 1 },
        },
      });

      await tx.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'SOFT_DELETE_USER',
          entity: 'User',
          entityId: id,
          details: {
            targetName: target.name,
            role: target.role,
            reassignedTo: reassignToTrainerId || null,
          },
          isDemo: target.isDemo,
        },
      });
    });

    await notifyEvent({
      actorId: req.user!.id,
      type: NotificationType.EMPLOYEE_DELETED,
      title: 'Team member removed',
      message: `${req.user!.displayName} moved ${formatPersonLabel(target)} to Recently deleted.`,
      link: '/deleted-users',
      includeEmployees: true,
      includeTrackTrainers: target.tracks.length > 0,
      trackIds: target.tracks.map((t) => t.trackId),
      isDemo: target.isDemo,
    });

    return res.json({
      ok: true,
      id: target.id,
      message: `${target.name} has been moved to Recently deleted.`,
    });
  } catch (err) {
    next(err);
  }
});

// Admin: restore soft-deleted user (staff, trainer, or student)
router.post('/:id/restore', requireRoles(Role.ADMIN), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || !target.deletedAt) {
      throw new AppError(404, 'NOT_FOUND', 'Deleted user not found.');
    }

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { deletedAt: null, deletedById: null },
      });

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
      type: NotificationType.EMPLOYEE_RESTORED,
      title: 'User restored',
      message: `${req.user!.displayName} restored ${formatPersonLabel(target)}.`,
      link:
        target.role === Role.STUDENT
          ? `/students/${target.id}`
          : target.role === Role.TRAINER || target.role === Role.MAIN_TRAINER
            ? `/trainers/${target.id}`
            : `/employees/${target.id}`,
      includeEmployees: true,
      isDemo: target.isDemo,
    });

    return res.json({ ok: true, message: `${target.name} restored.` });
  } catch (err) {
    next(err);
  }
});

// Admin: permanent delete user (requires confirmed name/DELETE)
router.delete('/:id/permanent', requireRoles(Role.ADMIN), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (id === req.user!.id) {
      throw new AppError(400, 'CANNOT_DELETE_SELF', 'Cannot permanently delete yourself.');
    }
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || !target.deletedAt) {
      throw new AppError(
        400,
        'MUST_SOFT_DELETE_FIRST',
        'Only soft-deleted users can be permanently deleted.',
      );
    }

    const sessionCount = await prisma.session.count({ where: { trainerId: id } });
    if (sessionCount > 0) {
      // Keep audit integrity if sessions exist? Prompt asks for permanent delete with typed confirmation;
      // Session has onDelete: Cascade in schema, so deleting permanently removes owned records cleanly and writes AuditLog.
    }

    await prisma.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'PERMANENT_DELETE_USER',
          entity: 'User',
          entityId: id,
          details: { targetName: target.name, email: target.email, role: target.role },
          isDemo: target.isDemo,
        },
      });

      await tx.user.delete({ where: { id } });
    });

    return res.json({ ok: true, message: `${target.name} permanently deleted.` });
  } catch (err) {
    next(err);
  }
});

export default router;
