import { NextFunction, Request, Response } from 'express';
import { Role } from '@prisma/client';
import { ACCESS_COOKIE, verifyAccessToken } from '../utils/jwt.js';
import { AppError } from '../utils/errors.js';
import { prisma } from '../lib/prisma.js';
import { formatPersonLabel, formatRoleLabel } from '../utils/userHelpers.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        name: string;
        role: Role;
        designation: string;
        displayName: string;
        trackIds: string[];
        studentTrackId: string | null;
        studentBatchId: string | null;
      };
    }
  }
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.[ACCESS_COOKIE];
    if (!token) {
      throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    }

    const payload = verifyAccessToken(token);
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        designation: true,
        status: true,
        deletedAt: true,
        tokenVersion: true,
        tracks: { select: { trackId: true } },
        studentProfile: { select: { trackId: true, batchId: true } },
      },
    });

    if (!user || user.deletedAt || user.status === 'INACTIVE') {
      throw new AppError(401, 'UNAUTHORIZED', 'Account is inactive or not found');
    }

    if (typeof payload.tokenVersion === 'number' && payload.tokenVersion !== user.tokenVersion) {
      throw new AppError(
        401,
        'SESSION_REVOKED',
        'Session has been signed out. Please sign in again.',
      );
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      designation: user.designation?.trim() || formatRoleLabel(user.role),
      displayName: formatPersonLabel(user),
      trackIds: user.tracks.map((t) => t.trackId),
      studentTrackId: user.studentProfile?.trackId ?? null,
      studentBatchId: user.studentProfile?.batchId ?? null,
    };
    next();
  } catch (err) {
    if (err instanceof AppError) {
      return next(err);
    }
    return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired session token'));
  }
}

export function requireRoles(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!roles.includes(req.user.role)) {
      return next(
        new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'),
      );
    }
    next();
  };
}
