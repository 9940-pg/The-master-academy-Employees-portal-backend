import { Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { assertCanAccessTrack, isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';

const router = Router();
router.use(authenticate);

const createCourseSchema = z.object({
  trackId: z.string().min(1, 'Track is required'),
  title: z.string().trim().min(2).max(160),
  shortName: z.string().trim().min(2).max(60),
  description: z.string().trim().max(500).optional(),
  durationHours: z.number().int().min(1).max(24).optional().default(2),
});

const createModuleSchema = z.object({
  courseId: z.string().min(1),
  title: z.string().trim().min(2).max(160),
  order: z.number().int().min(1).optional(),
});

const updateModuleSchema = z.object({
  title: z.string().trim().min(2).max(160).optional(),
  order: z.number().int().min(1).optional(),
});

const createTopicSchema = z.object({
  moduleId: z.string().min(1),
  title: z.string().trim().min(2).max(200),
  durationMinutes: z.number().int().min(1).max(240).default(20),
  order: z.number().int().min(1).optional(),
});

const updateTopicSchema = z.object({
  title: z.string().trim().min(2).max(200).optional(),
  durationMinutes: z.number().int().min(1).max(240).optional(),
  order: z.number().int().min(1).optional(),
});

const reorderSchema = z.object({
  orderedIds: z.array(z.string().min(1)).min(1),
});

// List courses strictly scoped by role and tracks
router.get('/courses', async (req, res, next) => {
  try {
    const requestedBatchId =
      typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
    const requestedTrackId =
      typeof req.query.trackId === 'string' ? req.query.trackId : undefined;

    const allowedTracks = resolveAllowedTrackFilter(req.user!, requestedTrackId);

    const courses = await prisma.course.findMany({
      where: allowedTracks ? { trackId: { in: allowedTracks } } : undefined,
      orderBy: { createdAt: 'asc' },
      include: {
        track: { select: { id: true, name: true } },
        modules: {
          orderBy: { order: 'asc' },
          include: {
            topics: { orderBy: { order: 'asc' } },
          },
        },
        batches: {
          where:
            req.user!.role === Role.STUDENT
              ? { id: req.user!.studentBatchId || '__none__' }
              : isTrainerRole(req.user!)
                ? { course: { trackId: { in: req.user!.trackIds } } }
                : undefined,
          select: {
            id: true,
            name: true,
            trainerId: true,
            status: true,
            topicProgress: {
              select: { topicId: true, coveredOn: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    const formatted = courses.map((course) => {
      const selectedBatch =
        (requestedBatchId
          ? course.batches.find((b) => b.id === requestedBatchId)
          : undefined) ||
        course.batches.find((b) => b.trainerId === req.user!.id) ||
        course.batches[0];

      const coveredMap = new Map(
        (selectedBatch?.topicProgress || []).map((p) => [p.topicId, p.coveredOn]),
      );

      let totalTopics = 0;
      let coveredTopics = 0;

      const modules = course.modules.map((mod) => ({
        id: mod.id,
        courseId: mod.courseId,
        title: mod.title,
        order: mod.order,
        topics: mod.topics.map((topic) => {
          totalTopics += 1;
          const coveredOn = coveredMap.get(topic.id) || null;
          if (coveredOn) coveredTopics += 1;
          return {
            id: topic.id,
            moduleId: topic.moduleId,
            title: topic.title,
            durationMinutes: topic.durationMinutes,
            order: topic.order,
            status: coveredOn ? 'COVERED' : 'PENDING',
            coveredOn,
          };
        }),
      }));

      return {
        id: course.id,
        trackId: course.trackId,
        trackName: course.track.name,
        title: course.title,
        shortName: course.shortName,
        description: course.description,
        durationHours: course.durationHours,
        activeBatchId: selectedBatch?.id ?? null,
        batches: course.batches.map((b) => ({ id: b.id, name: b.name, status: b.status })),
        progress: {
          covered: coveredTopics,
          total: totalTopics,
          percent: totalTopics > 0 ? Math.round((coveredTopics / totalTopics) * 100) : 0,
        },
        modules,
      };
    });

    return res.json({ courses: formatted });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/courses',
  requireRoles(Role.ADMIN),
  validateBody(createCourseSchema),
  async (req, res, next) => {
    try {
      const course = await prisma.course.create({ data: req.body });
      return res.status(201).json({ course });
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/modules',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(createModuleSchema),
  async (req, res, next) => {
    try {
      const { courseId, title, order } = req.body;
      const course = await prisma.course.findUnique({ where: { id: courseId } });
      if (!course) throw new AppError(404, 'NOT_FOUND', 'Course not found');
      assertCanAccessTrack(req.user!, course.trackId);

      let nextOrder = order;
      if (!nextOrder) {
        const count = await prisma.module.count({ where: { courseId } });
        nextOrder = count + 1;
      }

      const mod = await prisma.module.create({
        data: { courseId, title, order: nextOrder },
        include: { topics: true },
      });
      return res.status(201).json({ module: mod });
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  '/modules/reorder',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(reorderSchema),
  async (req, res, next) => {
    try {
      const { orderedIds } = req.body as { orderedIds: string[] };
      const mods = await prisma.module.findMany({
        where: { id: { in: orderedIds } },
        include: { course: { select: { trackId: true } } },
      });
      for (const m of mods) {
        assertCanAccessTrack(req.user!, m.course.trackId);
      }

      await prisma.$transaction(
        orderedIds.map((id, idx) =>
          prisma.module.update({ where: { id }, data: { order: idx + 1 } }),
        ),
      );
      return res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  '/modules/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(updateModuleSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.module.findUnique({
        where: { id },
        include: { course: { select: { trackId: true } } },
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Module not found');
      assertCanAccessTrack(req.user!, existing.course.trackId);

      const mod = await prisma.module.update({
        where: { id },
        data: req.body,
      });
      return res.json({ module: mod });
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  '/modules/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.module.findUnique({
        where: { id },
        include: { course: { select: { trackId: true } } },
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Module not found');
      assertCanAccessTrack(req.user!, existing.course.trackId);

      await prisma.module.delete({ where: { id } });
      return res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/topics',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(createTopicSchema),
  async (req, res, next) => {
    try {
      const { moduleId, title, durationMinutes, order } = req.body;
      const mod = await prisma.module.findUnique({
        where: { id: moduleId },
        include: { course: { select: { trackId: true } } },
      });
      if (!mod) throw new AppError(404, 'NOT_FOUND', 'Module not found');
      assertCanAccessTrack(req.user!, mod.course.trackId);

      let nextOrder = order;
      if (!nextOrder) {
        const count = await prisma.topic.count({ where: { moduleId } });
        nextOrder = count + 1;
      }

      const topic = await prisma.topic.create({
        data: { moduleId, title, durationMinutes, order: nextOrder },
      });
      return res.status(201).json({ topic });
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  '/topics/reorder',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(reorderSchema),
  async (req, res, next) => {
    try {
      const { orderedIds } = req.body as { orderedIds: string[] };
      const topics = await prisma.topic.findMany({
        where: { id: { in: orderedIds } },
        include: { module: { include: { course: { select: { trackId: true } } } } },
      });
      for (const t of topics) {
        assertCanAccessTrack(req.user!, t.module.course.trackId);
      }

      await prisma.$transaction(
        orderedIds.map((id, idx) =>
          prisma.topic.update({ where: { id }, data: { order: idx + 1 } }),
        ),
      );
      return res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  '/topics/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  validateBody(updateTopicSchema),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.topic.findUnique({
        where: { id },
        include: { module: { include: { course: { select: { trackId: true } } } } },
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Topic not found');
      assertCanAccessTrack(req.user!, existing.module.course.trackId);

      const topic = await prisma.topic.update({
        where: { id },
        data: req.body,
      });
      return res.json({ topic });
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  '/topics/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.topic.findUnique({
        where: { id },
        include: { module: { include: { course: { select: { trackId: true } } } } },
      });
      if (!existing) throw new AppError(404, 'NOT_FOUND', 'Topic not found');
      assertCanAccessTrack(req.user!, existing.module.course.trackId);

      await prisma.topic.delete({ where: { id } });
      return res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
