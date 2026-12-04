import { NotificationType } from '@prisma/client';
import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { authenticate } from '../middleware/auth.js';
import { emitUnreadCount } from '../services/notifications.js';
import { AppError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);

router.get('/unread-count', async (req, res, next) => {
  try {
    const unreadCount = await prisma.notification.count({
      where: { userId: req.user!.id, readAt: null },
    });
    return res.json({ unreadCount });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const unreadOnly = req.query.unreadOnly === 'true';
    const typeFilter = typeof req.query.type === 'string' && req.query.type !== 'all' ? req.query.type : undefined;

    const notifications = await prisma.notification.findMany({
      where: {
        userId: req.user!.id,
        ...(unreadOnly ? { readAt: null } : {}),
        ...(typeFilter && typeFilter in NotificationType
          ? { type: typeFilter as NotificationType }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 60,
    });

    const unreadCount = await prisma.notification.count({
      where: { userId: req.user!.id, readAt: null },
    });

    return res.json({ notifications, unreadCount });
  } catch (err) {
    next(err);
  }
});

router.patch('/read-all', async (req, res, next) => {
  try {
    await prisma.notification.updateMany({
      where: { userId: req.user!.id, readAt: null },
      data: { readAt: new Date() },
    });
    const unreadCount = await emitUnreadCount(req.user!.id);
    return res.json({ ok: true, unreadCount });
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/read', async (req, res, next) => {
  try {
    const notif = await prisma.notification.findUnique({ where: { id: req.params.id } });
    if (!notif || notif.userId !== req.user!.id) {
      throw new AppError(404, 'NOT_FOUND', 'Notification not found');
    }

    const updated = await prisma.notification.update({
      where: { id: notif.id },
      data: { readAt: notif.readAt ?? new Date() },
    });
    const unreadCount = await emitUnreadCount(req.user!.id);
    return res.json({ notification: updated, unreadCount });
  } catch (err) {
    next(err);
  }
});

export default router;
