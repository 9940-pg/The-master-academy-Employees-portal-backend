import { Role } from '@prisma/client';
import { AppError } from '../utils/errors.js';

export type RequestUser = NonNullable<Express.Request['user']>;

export function isAdminOrEmployee(user: RequestUser): boolean {
  return user.role === Role.ADMIN || user.role === Role.EMPLOYEE;
}

export function isTrainerRole(user: RequestUser): boolean {
  return user.role === Role.MAIN_TRAINER || user.role === Role.TRAINER;
}

export function assertCanAccessTrack(user: RequestUser, trackId: string | null | undefined) {
  if (user.role === Role.ADMIN || user.role === Role.EMPLOYEE) return;

  if (isTrainerRole(user)) {
    if (!trackId || !user.trackIds.includes(trackId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only access records in your assigned track.');
    }
    return;
  }

  if (user.role === Role.STUDENT) {
    if (!trackId || user.studentTrackId !== trackId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only access content from your own track.');
    }
  }
}

export function assertCanAccessBatch(
  user: RequestUser,
  batch: { id: string; course: { trackId: string } },
) {
  if (user.role === Role.ADMIN || user.role === Role.EMPLOYEE) return;

  if (isTrainerRole(user)) {
    assertCanAccessTrack(user, batch.course.trackId);
    return;
  }

  if (user.role === Role.STUDENT) {
    if (user.studentBatchId !== batch.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only access your own batch.');
    }
  }
}

export function resolveAllowedTrackFilter(user: RequestUser, requestedTrackId?: string): string[] | undefined {
  const clean = requestedTrackId && requestedTrackId !== 'all' ? requestedTrackId : undefined;

  if (user.role === Role.ADMIN || user.role === Role.EMPLOYEE) {
    return clean ? [clean] : undefined;
  }

  if (isTrainerRole(user)) {
    if (clean) {
      if (!user.trackIds.includes(clean)) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this track.');
      }
      return [clean];
    }
    return user.trackIds;
  }

  if (user.role === Role.STUDENT) {
    if (clean && clean !== user.studentTrackId) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this track.');
    }
    return user.studentTrackId ? [user.studentTrackId] : [];
  }

  return [];
}

