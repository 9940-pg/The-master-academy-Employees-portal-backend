import { Router } from 'express';
import { Prisma, Role } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { formatIst } from '../utils/time.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { buildPrismaFieldSearchOr, parseSearchQuery } from '../services/smartSearch.js';

const router = Router();
router.use(authenticate, requireRoles(Role.ADMIN, Role.EMPLOYEE));

router.get('/', async (req, res, next) => {
  try {
    const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
    const entity = typeof req.query.entity === 'string' ? req.query.entity.trim() : '';
    const userId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(10, Number(req.query.limit) || 25));

    const where: Prisma.AuditLogWhereInput = {};
    if (action && action !== 'all') where.action = action;
    if (entity && entity !== 'all') where.entity = entity;
    if (userId && userId !== 'all') where.userId = userId;
    const parsedSearch = parseSearchQuery(search);
    if (parsedSearch.hasQuery) {
      const searchOr = buildPrismaFieldSearchOr<Prisma.AuditLogWhereInput>(parsedSearch, (term) => [
        { action: { contains: term, mode: 'insensitive' } },
        { entity: { contains: term, mode: 'insensitive' } },
        { entityId: { contains: term, mode: 'insensitive' } },
        { user: { name: { contains: term, mode: 'insensitive' } } },
        { user: { email: { contains: term, mode: 'insensitive' } } },
      ]);
      if (searchOr.length > 0) {
        where.OR = searchOr;
      }
    }

    const [total, logs, users] = await Promise.all([
      prisma.auditLog.count({ where }),
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              designation: true,
              deletedAt: true,
              profile: { select: { photoUrl: true } },
            },
          },
        },
      }),
      prisma.user.findMany({
        where: { deletedAt: null },
        select: { id: true, name: true, role: true, designation: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    return res.json({
      logs: logs.map((l) => ({
        id: l.id,
        action: l.action,
        entity: l.entity,
        entityId: l.entityId,
        details: l.details,
        createdAt: l.createdAt,
        timeIst: formatIst(l.createdAt, 'dd MMM yyyy, h:mm a'),
        user: l.user
          ? {
              id: l.user.id,
              name: l.user.name,
              displayName: formatPersonLabel(l.user),
              email: l.user.email,
              role: l.user.role,
              photoUrl: l.user.profile?.photoUrl ?? null,
            }
          : null,
      })),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      users: users.map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        displayName: formatPersonLabel(u),
      })),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
