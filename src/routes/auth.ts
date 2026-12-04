import crypto from 'crypto';
import { Router } from 'express';
import bcrypt from 'bcrypt';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { AppError } from '../utils/errors.js';
import { validateBody } from '../middleware/validate.js';
import { authenticate } from '../middleware/auth.js';
import {
  ACCESS_COOKIE,
  clearAuthCookies,
  REFRESH_COOKIE,
  setAuthCookies,
  signSocketToken,
  verifyAccessToken,
  verifyRefreshToken,
} from '../utils/jwt.js';
import { sendForgotPasswordEmail } from '../utils/mailer.js';
import { serializeAuthUser, strongPasswordSchema } from '../utils/userHelpers.js';

const router = Router();

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many login attempts. Please wait 15 minutes and try again.',
    },
  },
});

const USER_HYDRATE_INCLUDE = {
  profile: true,
  studentProfile: true,
  tracks: { include: { track: true } },
} as const;

const loginSchema = z.object({
  email: z.string().email('Enter a valid email').transform((v) => v.trim().toLowerCase()),
  password: z.string().min(1, 'Password is required'),
});

const setPasswordSchema = z.object({
  token: z.string().min(10, 'Invalid or missing token'),
  password: strongPasswordSchema,
});

const forgotPasswordSchema = z.object({
  email: z.string().email('Enter a valid email').transform((v) => v.trim().toLowerCase()),
});

router.post('/login', authLimiter, validateBody(loginSchema), async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const now = new Date();
    const user = await prisma.user.findUnique({
      where: { email },
      include: USER_HYDRATE_INCLUDE,
    });

    if (!user || !user.passwordHash || user.deletedAt) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    if (user.status === 'INACTIVE') {
      throw new AppError(
        403,
        'ACCOUNT_INACTIVE',
        'Your account is inactive. Contact an administrator.',
      );
    }

    if (user.lockedUntil && user.lockedUntil > now) {
      const minsLeft = Math.max(
        1,
        Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 60000),
      );
      throw new AppError(
        423,
        'ACCOUNT_LOCKED',
        `Account temporarily locked due to repeated failed login attempts. Try again in ${minsLeft} minute${minsLeft === 1 ? '' : 's'}.`,
      );
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      const nextAttempts =
        (user.lockedUntil && user.lockedUntil <= now ? 0 : user.failedLoginAttempts) + 1;
      const shouldLock = nextAttempts >= MAX_FAILED_ATTEMPTS;
      const lockedUntil = shouldLock
        ? new Date(now.getTime() + LOCKOUT_MINUTES * 60 * 1000)
        : null;

      await prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: shouldLock ? 0 : nextAttempts,
          lockedUntil,
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: user.id,
          action: shouldLock ? 'LOGIN_LOCKED' : 'LOGIN_FAILED',
          entity: 'User',
          entityId: user.id,
          details: { attempts: nextAttempts },
          isDemo: user.isDemo,
        },
      });

      if (shouldLock) {
        throw new AppError(
          423,
          'ACCOUNT_LOCKED',
          `Too many failed attempts. Your account is locked for ${LOCKOUT_MINUTES} minutes.`,
        );
      }

      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const updated =
      user.failedLoginAttempts > 0 || user.lockedUntil
        ? await prisma.user.update({
            where: { id: user.id },
            data: { failedLoginAttempts: 0, lockedUntil: null },
            include: USER_HYDRATE_INCLUDE,
          })
        : user;

    setAuthCookies(res, {
      sub: updated.id,
      email: updated.email,
      role: updated.role,
      tokenVersion: updated.tokenVersion,
    });

    await prisma.auditLog.create({
      data: {
        userId: updated.id,
        action: 'LOGIN',
        entity: 'User',
        entityId: updated.id,
        isDemo: updated.isDemo,
      },
    });

    return res.json({ user: serializeAuthUser(updated) });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', (_req, res) => {
  clearAuthCookies(res);
  res.json({ ok: true });
});

router.post('/refresh', async (req, res, next) => {
  try {
    const token = req.cookies?.[REFRESH_COOKIE];
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Refresh token missing');
    }

    const payload = verifyRefreshToken(token);
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      include: USER_HYDRATE_INCLUDE,
    });

    if (
      !user ||
      user.deletedAt ||
      user.status === 'INACTIVE' ||
      (typeof payload.tokenVersion === 'number' && payload.tokenVersion !== user.tokenVersion)
    ) {
      clearAuthCookies(res);
      throw new AppError(401, 'UNAUTHORIZED', 'Session is no longer valid');
    }

    setAuthCookies(res, {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    });

    return res.json({ user: serializeAuthUser(user) });
  } catch (err) {
    if (err instanceof AppError) return next(err);
    clearAuthCookies(res);
    return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired refresh token'));
  }
});

router.get('/session', async (req, res) => {
  try {
    const token = req.cookies?.[ACCESS_COOKIE];
    if (!token) {
      return res.json({ user: null });
    }
    const payload = verifyAccessToken(token);
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      include: USER_HYDRATE_INCLUDE,
    });
    if (
      !user ||
      user.deletedAt ||
      user.status === 'INACTIVE' ||
      (typeof payload.tokenVersion === 'number' && payload.tokenVersion !== user.tokenVersion)
    ) {
      return res.json({ user: null });
    }
    return res.json({ user: serializeAuthUser(user) });
  } catch {
    return res.json({ user: null });
  }
});

router.get('/me', authenticate, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      include: USER_HYDRATE_INCLUDE,
    });
    if (!user || user.deletedAt) {
      throw new AppError(404, 'NOT_FOUND', 'User not found');
    }

    return res.json({ user: serializeAuthUser(user) });
  } catch (err) {
    next(err);
  }
});

// Short-lived (2m) socket authentication token for cross-origin Render/Vercel Socket.io connections
router.get('/socket-token', authenticate, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { id: true, email: true, role: true, tokenVersion: true, deletedAt: true },
    });
    if (!user || user.deletedAt) {
      throw new AppError(404, 'NOT_FOUND', 'User not found');
    }
    const socketToken = signSocketToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    });
    return res.json({ socketToken });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/set-password',
  authLimiter,
  validateBody(setPasswordSchema),
  async (req, res, next) => {
    try {
      const { token, password } = req.body;
      const now = new Date();

      const user = await prisma.user.findFirst({
        where: {
          deletedAt: null,
          OR: [
            { setPasswordToken: token, setPasswordExpires: { gt: now } },
            { resetPasswordToken: token, resetPasswordExpires: { gt: now } },
          ],
        },
        include: USER_HYDRATE_INCLUDE,
      });

      if (!user) {
        throw new AppError(400, 'INVALID_TOKEN', 'This password link is invalid or has expired.');
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const updated = await prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          status: user.status === 'PENDING' ? 'ACTIVE' : user.status,
          setPasswordToken: null,
          setPasswordExpires: null,
          resetPasswordToken: null,
          resetPasswordExpires: null,
          failedLoginAttempts: 0,
          lockedUntil: null,
          tokenVersion: { increment: 1 },
        },
        include: USER_HYDRATE_INCLUDE,
      });

      setAuthCookies(res, {
        sub: updated.id,
        email: updated.email,
        role: updated.role,
        tokenVersion: updated.tokenVersion,
      });

      await prisma.auditLog.create({
        data: {
          userId: updated.id,
          action: 'SET_PASSWORD',
          entity: 'User',
          entityId: updated.id,
          isDemo: updated.isDemo,
        },
      });

      return res.json({
        message: 'Password updated successfully.',
        user: serializeAuthUser(updated),
      });
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/forgot-password',
  authLimiter,
  validateBody(forgotPasswordSchema),
  async (req, res, next) => {
    try {
      const { email } = req.body;
      const user = await prisma.user.findUnique({ where: { email } });

      if (user && !user.deletedAt && user.status !== 'INACTIVE') {
        const resetToken = crypto.randomBytes(32).toString('hex');
        const resetExpires = new Date(Date.now() + 60 * 60 * 1000);

        await prisma.user.update({
          where: { id: user.id },
          data: {
            resetPasswordToken: resetToken,
            resetPasswordExpires: resetExpires,
          },
        });

        await sendForgotPasswordEmail({
          to: user.email,
          name: user.name,
          token: resetToken,
        });
      }

      return res.json({
        message: 'If an account exists for that email, a password reset link has been sent.',
      });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
