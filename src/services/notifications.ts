import { NotificationType, Role, UserStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { emitToUser } from './socket.js';

export async function emitUnreadCount(userId: string) {
  const unreadCount = await prisma.notification.count({
    where: { userId, readAt: null },
  });
  emitToUser(userId, 'notification:unread', { unreadCount });
  return unreadCount;
}

export async function createNotification(params: {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
  isDemo?: boolean;
}) {
  const notification = await prisma.notification.create({
    data: {
      userId: params.userId,
      type: params.type,
      title: params.title,
      message: params.message,
      link: params.link,
      metadata: (params.metadata ?? undefined) as any,
      isDemo: params.isDemo ?? false,
    },
  });

  emitToUser(params.userId, 'notification:new', notification);
  await emitUnreadCount(params.userId);
  return notification;
}

/**
 * Burst-grouping: if the recipient already has an unread notification with the
 * same `groupKey` within the last 60 seconds, update that notification in place
 * with a grouped message instead of spamming one-per-item.
 */
export async function createOrGroupNotification(params: {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  groupMessage?: (count: number) => string;
  groupKey?: string;
  link?: string;
  metadata?: Record<string, unknown>;
  isDemo?: boolean;
}) {
  if (params.groupKey) {
    const oneMinuteAgo = new Date(Date.now() - 60 * 1000);
    const recentUnread = await prisma.notification.findMany({
      where: {
        userId: params.userId,
        readAt: null,
        createdAt: { gte: oneMinuteAgo },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    const match = recentUnread.find(
      (n) =>
        n.metadata &&
        typeof n.metadata === 'object' &&
        (n.metadata as Record<string, unknown>).groupKey === params.groupKey,
    );

    if (match) {
      const prevMeta = (match.metadata as Record<string, unknown>) || {};
      const nextCount = Number(prevMeta.count || 1) + 1;
      const nextMessage = params.groupMessage ? params.groupMessage(nextCount) : params.message;
      const updated = await prisma.notification.update({
        where: { id: match.id },
        data: {
          title: params.title,
          message: nextMessage,
          link: params.link ?? match.link,
          createdAt: new Date(),
          metadata: {
            ...prevMeta,
            ...(params.metadata || {}),
            groupKey: params.groupKey,
            count: nextCount,
          } as any,
        },
      });
      emitToUser(params.userId, 'notification:update', updated);
      await emitUnreadCount(params.userId);
      return updated;
    }
  }

  return createNotification({
    userId: params.userId,
    type: params.type,
    title: params.title,
    message: params.message,
    link: params.link,
    metadata: params.groupKey
      ? { ...(params.metadata || {}), groupKey: params.groupKey, count: 1 }
      : params.metadata,
    isDemo: params.isDemo,
  });
}

export async function notifyAdmins(params: {
  excludeUserId?: string;
  type: NotificationType;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
  groupKey?: string;
  groupMessage?: (count: number) => string;
  isDemo?: boolean;
}) {
  const admins = await prisma.user.findMany({
    where: {
      role: Role.ADMIN,
      deletedAt: null,
      status: { not: UserStatus.INACTIVE },
      ...(params.excludeUserId ? { id: { not: params.excludeUserId } } : {}),
    },
    select: { id: true },
  });

  return Promise.all(
    admins.map((admin) =>
      createOrGroupNotification({
        userId: admin.id,
        type: params.type,
        title: params.title,
        message: params.message,
        link: params.link,
        metadata: params.metadata,
        groupKey: params.groupKey,
        groupMessage: params.groupMessage,
        isDemo: params.isDemo,
      }),
    ),
  );
}

/**
 * Resolves exact recipient IDs respecting role & track/batch isolation,
 * deduplicates recipients, excludes the acting user, and dispatches
 * (with optional 1-minute burst grouping).
 */
export async function resolveNotifyRecipients(options: {
  actorId?: string | null;
  includeAdmins?: boolean;
  includeEmployees?: boolean;
  includeTrackTrainers?: boolean;
  includeBatchStudents?: boolean;
  includeTrackStudents?: boolean;
  includeAllStudents?: boolean;
  trackIds?: string[];
  batchId?: string | null;
  extraUserIds?: string[];
}): Promise<string[]> {
  const recipients = new Set<string>(options.extraUserIds || []);

  if (options.includeAdmins !== false) {
    const admins = await prisma.user.findMany({
      where: { role: Role.ADMIN, deletedAt: null, status: { not: UserStatus.INACTIVE } },
      select: { id: true },
    });
    admins.forEach((a) => recipients.add(a.id));
  }

  if (options.includeEmployees) {
    const employees = await prisma.user.findMany({
      where: { role: Role.EMPLOYEE, deletedAt: null, status: { not: UserStatus.INACTIVE } },
      select: { id: true },
    });
    employees.forEach((e) => recipients.add(e.id));
  }

  const cleanTracks = (options.trackIds || []).filter(Boolean);
  if (options.includeTrackTrainers && (cleanTracks.length > 0 || options.batchId)) {
    const trainers = await prisma.user.findMany({
      where: {
        role: { in: [Role.TRAINER, Role.MAIN_TRAINER] },
        deletedAt: null,
        status: { not: UserStatus.INACTIVE },
        OR: [
          ...(cleanTracks.length > 0 ? [{ tracks: { some: { trackId: { in: cleanTracks } } } }] : []),
          ...(options.batchId ? [{ assignedBatches: { some: { id: options.batchId } } }] : []),
        ],
      },
      select: { id: true },
    });
    trainers.forEach((t) => recipients.add(t.id));
  }

  if (options.includeBatchStudents && options.batchId) {
    const students = await prisma.user.findMany({
      where: {
        role: Role.STUDENT,
        deletedAt: null,
        status: { not: UserStatus.INACTIVE },
        studentProfile: { is: { batchId: options.batchId } },
      },
      select: { id: true },
    });
    students.forEach((s) => recipients.add(s.id));
  }

  if (options.includeTrackStudents && cleanTracks.length > 0) {
    const students = await prisma.user.findMany({
      where: {
        role: Role.STUDENT,
        deletedAt: null,
        status: { not: UserStatus.INACTIVE },
        studentProfile: { is: { trackId: { in: cleanTracks } } },
      },
      select: { id: true },
    });
    students.forEach((s) => recipients.add(s.id));
  }

  if (options.includeAllStudents) {
    const students = await prisma.user.findMany({
      where: {
        role: Role.STUDENT,
        deletedAt: null,
        status: { not: UserStatus.INACTIVE },
      },
      select: { id: true },
    });
    students.forEach((s) => recipients.add(s.id));
  }

  if (options.actorId) {
    recipients.delete(options.actorId);
  }

  return Array.from(recipients);
}

export async function notifyEvent(params: {
  actorId?: string | null;
  type: NotificationType;
  title: string;
  message: string;
  link?: string;
  metadata?: Record<string, unknown>;
  groupKey?: string;
  groupMessage?: (count: number) => string;
  includeAdmins?: boolean;
  includeEmployees?: boolean;
  includeTrackTrainers?: boolean;
  includeBatchStudents?: boolean;
  includeTrackStudents?: boolean;
  includeAllStudents?: boolean;
  trackIds?: string[];
  batchId?: string | null;
  extraUserIds?: string[];
  isDemo?: boolean;
}) {
  const recipientIds = await resolveNotifyRecipients(params);
  if (recipientIds.length === 0) return [];

  return Promise.all(
    recipientIds.map((userId) =>
      createOrGroupNotification({
        userId,
        type: params.type,
        title: params.title,
        message: params.message,
        link: params.link,
        metadata: params.metadata,
        groupKey: params.groupKey,
        groupMessage: params.groupMessage,
        isDemo: params.isDemo,
      }),
    ),
  );
}
