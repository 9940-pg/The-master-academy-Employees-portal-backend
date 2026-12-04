import { Router } from 'express';
import { NotificationType, Role } from '@prisma/client';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { clearAuthCookies, setAuthCookies } from '../utils/jwt.js';
import { formatPersonLabel, normalizeSettings, strongPasswordSchema } from '../utils/userHelpers.js';
import { getPortalSettings } from '../services/scheduler.js';
import { notifyEvent } from '../services/notifications.js';

const router = Router();
router.use(authenticate);

const updateSettingsSchema = z.object({
  emailReminders: z.boolean().optional(),
  newSessionAlerts: z.boolean().optional(),
  soundEnabled: z.boolean().optional(),
  defaultLanding: z
    .enum([
      '/dashboard',
      '/trainers',
      '/employees',
      '/students',
      '/batches',
      '/schedule',
      '/sessions',
      '/curriculum',
      '/my-classes',
      '/notices',
      '/materials',
      '/notifications',
      '/profile',
    ])
    .optional(),
  timeFormat: z.enum(['12h', '24h']).optional(),
});

const portalSettingsSchema = z.object({
  allowParallelClasses: z.boolean().optional(),
  studentsCanSeeJoinLink: z.boolean().optional(),
});

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required'),
    newPassword: strongPasswordSchema,
    confirmPassword: z.string().min(1, 'Confirm your new password'),
  })
  .refine((v) => v.newPassword === v.confirmPassword, {
    message: 'New passwords do not match',
    path: ['confirmPassword'],
  });

router.get('/', async (req, res, next) => {
  try {
    const [user, portalSettings] = await Promise.all([
      prisma.user.findUnique({
        where: { id: req.user!.id },
        include: { profile: true, studentProfile: true },
      }),
      getPortalSettings(),
    ]);
    if (!user) throw new AppError(404, 'NOT_FOUND', 'User not found');

    return res.json({
      account: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        designation: user.designation,
        displayName: formatPersonLabel(user),
        photoUrl: user.profile?.photoUrl ?? user.studentProfile?.photoUrl ?? null,
      },
      settings: normalizeSettings(user.settings),
      portalSettings: {
        allowParallelClasses: portalSettings.allowParallelClasses,
        studentsCanSeeJoinLink: portalSettings.studentsCanSeeJoinLink,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.put('/', validateBody(updateSettingsSchema), async (req, res, next) => {
  try {
    const existing = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { settings: true, isDemo: true },
    });
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'User not found');

    const merged = {
      ...normalizeSettings(existing.settings),
      ...req.body,
    };

    await prisma.user.update({
      where: { id: req.user!.id },
      data: { settings: merged },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        action: 'UPDATE_SETTINGS',
        entity: 'User',
        entityId: req.user!.id,
        details: req.body,
        isDemo: existing.isDemo,
      },
    });

    await notifyEvent({
      actorId: req.user!.id,
      type: NotificationType.SETTINGS_UPDATED,
      title: 'Settings updated',
      message: `${req.user!.displayName} updated account preferences.`,
      link: '/settings',
      groupKey: `settings:${req.user!.id}`,
      includeAdmins: true,
      includeEmployees: false,
      includeTrackTrainers: false,
      isDemo: existing.isDemo,
    });

    return res.json({ settings: merged });
  } catch (err) {
    next(err);
  }
});

router.put(
  '/portal',
  requireRoles(Role.ADMIN),
  validateBody(portalSettingsSchema),
  async (req, res, next) => {
    try {
      await getPortalSettings();
      const updated = await prisma.portalSetting.update({
        where: { id: 'singleton' },
        data: {
          ...(req.body.allowParallelClasses !== undefined
            ? { allowParallelClasses: req.body.allowParallelClasses }
            : {}),
          ...(req.body.studentsCanSeeJoinLink !== undefined
            ? { studentsCanSeeJoinLink: req.body.studentsCanSeeJoinLink }
            : {}),
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'UPDATE_PORTAL_SETTINGS',
          entity: 'PortalSetting',
          entityId: 'singleton',
          details: req.body,
        },
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.PORTAL_SETTINGS_UPDATED,
        title: 'Portal controls changed',
        message: `${req.user!.displayName} updated academy portal controls.`,
        link: '/settings',
        includeAdmins: true,
        includeEmployees: false,
        includeTrackTrainers: false,
      });

      return res.json({
        portalSettings: {
          allowParallelClasses: updated.allowParallelClasses,
          studentsCanSeeJoinLink: updated.studentsCanSeeJoinLink,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

router.post('/change-password', validateBody(changePasswordSchema), async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user || !user.passwordHash) {
      throw new AppError(
        400,
        'NO_PASSWORD',
        'Password authentication is not configured for this account.',
      );
    }

    const matches = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!matches) {
      throw new AppError(400, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
    }

    const sameAsOld = await bcrypt.compare(newPassword, user.passwordHash);
    if (sameAsOld) {
      throw new AppError(
        400,
        'SAME_PASSWORD',
        'New password must be different from your current password.',
      );
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        tokenVersion: { increment: 1 },
      },
    });

    setAuthCookies(res, {
      sub: updated.id,
      email: updated.email,
      role: updated.role,
      tokenVersion: updated.tokenVersion,
    });

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: 'CHANGE_PASSWORD',
        entity: 'User',
        entityId: user.id,
        isDemo: user.isDemo,
      },
    });

    return res.json({ message: 'Password updated successfully.' });
  } catch (err) {
    next(err);
  }
});

router.post('/logout-all', async (req, res, next) => {
  try {
    await prisma.user.update({
      where: { id: req.user!.id },
      data: { tokenVersion: { increment: 1 } },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        action: 'LOGOUT_ALL_DEVICES',
        entity: 'User',
        entityId: req.user!.id,
      },
    });

    clearAuthCookies(res);
    return res.json({ message: 'Signed out from all devices. Please sign in again.' });
  } catch (err) {
    next(err);
  }
});

export default router;
