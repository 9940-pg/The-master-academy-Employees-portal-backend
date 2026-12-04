import { Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { resolveAllowedTrackFilter } from '../services/access.js';
import { AppError } from '../utils/errors.js';

const router = Router();
router.use(authenticate);

const createTrackSchema = z.object({
  name: z.string().trim().min(2, 'Track name is required').max(100),
  description: z.string().trim().max(500).optional(),
});

const updateTrackSchema = createTrackSchema.partial();

function toSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

router.get('/', async (req, res, next) => {
  try {
    const allowedIds = resolveAllowedTrackFilter(req.user!);
    const tracks = await prisma.track.findMany({
      where: allowedIds ? { id: { in: allowedIds } } : undefined,
      orderBy: { createdAt: 'asc' },
      include: {
        _count: { select: { courses: true, userTracks: true, students: true } },
      },
    });
    return res.json({ tracks });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/',
  requireRoles(Role.ADMIN),
  validateBody(createTrackSchema),
  async (req, res, next) => {
    try {
      const { name, description } = req.body;
      const slug = toSlug(name);
      const exists = await prisma.track.findFirst({
        where: { OR: [{ name }, { slug }] },
      });
      if (exists) {
        throw new AppError(409, 'TRACK_EXISTS', 'A track with this name already exists.');
      }
      const track = await prisma.track.create({
        data: { name, slug, description: description || null },
      });
      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'CREATE_TRACK',
          entity: 'Track',
          entityId: track.id,
          details: { name: track.name },
        },
      });
      return res.status(201).json({ track });
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  '/:id',
  requireRoles(Role.ADMIN),
  validateBody(updateTrackSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const track = await prisma.track.update({
        where: { id },
        data: {
          ...(req.body.name ? { name: req.body.name, slug: toSlug(req.body.name) } : {}),
          ...(req.body.description !== undefined ? { description: req.body.description } : {}),
        },
      });
      return res.json({ track });
    } catch (err) {
      next(err);
    }
  },
);

export default router;

