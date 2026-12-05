import { Router } from 'express';
import { MaterialKind, NotificationType, Prisma, Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { formatIst } from '../utils/time.js';
import { assertCanAccessTrack, isTrainerRole, resolveAllowedTrackFilter } from '../services/access.js';
import { notifyEvent } from '../services/notifications.js';
import { saveUploadedFile, uploadMaterialMiddleware } from '../services/storage.js';
import {
  buildPrismaFieldSearchOr,
  parseSearchQuery,
  rankSearchResults,
} from '../services/smartSearch.js';

const router = Router();
router.use(authenticate);

const createMaterialSchema = z.object({
  title: z.string().trim().min(2, 'Title is required').max(160),
  description: z.string().trim().max(1000).optional(),
  kind: z.nativeEnum(MaterialKind).default(MaterialKind.FILE),
  externalUrl: z.string().trim().url('Enter a valid URL').optional().nullable(),
  trackId: z.string().optional().nullable(),
  batchId: z.string().optional().nullable(),
});

router.get('/', async (req, res, next) => {
  try {
    const requestedTrackId =
      typeof req.query.trackId === 'string' ? req.query.trackId : undefined;
    const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
    const kindFilter = typeof req.query.kind === 'string' ? req.query.kind.toUpperCase() : 'ALL';
    const searchRaw = typeof req.query.search === 'string' ? req.query.search : '';
    const parsedSearch = parseSearchQuery(searchRaw);

    const andClauses: Prisma.StudyMaterialWhereInput[] = [];

    if (req.user!.role === Role.STUDENT) {
      const orClauses: Prisma.StudyMaterialWhereInput[] = [];
      if (req.user!.studentBatchId) {
        orClauses.push({ batchId: req.user!.studentBatchId });
      }
      if (req.user!.studentTrackId) {
        orClauses.push({ trackId: req.user!.studentTrackId, batchId: null });
      }
      if (orClauses.length === 0) return res.json({ materials: [] });
      andClauses.push({ OR: orClauses });
    } else {
      const allowedTracks = resolveAllowedTrackFilter(req.user!, requestedTrackId);
      if (allowedTracks) {
        andClauses.push({ trackId: { in: allowedTracks } });
      }
      if (batchId && batchId !== 'all') {
        andClauses.push({ batchId });
      }
    }

    if (kindFilter === MaterialKind.FILE || kindFilter === MaterialKind.LINK) {
      andClauses.push({ kind: kindFilter as MaterialKind });
    }

    if (parsedSearch.hasQuery) {
      const searchOr = buildPrismaFieldSearchOr<Prisma.StudyMaterialWhereInput>(parsedSearch, (term) => [
        { title: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
        { originalName: { contains: term, mode: 'insensitive' } },
        { track: { name: { contains: term, mode: 'insensitive' } } },
        { batch: { name: { contains: term, mode: 'insensitive' } } },
        { uploadedBy: { name: { contains: term, mode: 'insensitive' } } },
      ]);
      if (searchOr.length > 0) {
        andClauses.push({ OR: searchOr });
      }
    }

    const where: Prisma.StudyMaterialWhereInput = {
      deletedAt: null,
      ...(andClauses.length > 0 ? { AND: andClauses } : {}),
    };

    const materials = await prisma.studyMaterial.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        track: { select: { id: true, name: true } },
        batch: { select: { id: true, name: true } },
        uploadedBy: {
          select: { id: true, name: true, role: true, designation: true, deletedAt: true },
        },
      },
    });

    const formatted = materials.map((m) => ({
      id: m.id,
      title: m.title,
      description: m.description,
      kind: m.kind,
      fileUrl: m.fileUrl,
      externalUrl: m.externalUrl,
      originalName: m.originalName,
      mimeType: m.mimeType,
      fileSize: m.fileSize,
      trackId: m.trackId,
      trackName: m.track?.name ?? null,
      batchId: m.batchId,
      batchName: m.batch?.name ?? null,
      uploadedByLabel: formatPersonLabel(m.uploadedBy),
      createdAt: m.createdAt,
      createdAtIst: formatIst(m.createdAt, 'dd MMM yyyy'),
    }));

    if (parsedSearch.hasQuery) {
      const ranked = rankSearchResults(formatted, parsedSearch, (m) => [
        { value: m.title, weight: 3 },
        { value: m.description, weight: 1.5 },
        { value: m.originalName, weight: 1.5 },
        { value: m.batchName, weight: 1.4 },
        { value: m.trackName, weight: 1.4 },
        { value: m.uploadedByLabel, weight: 1.2 },
      ]);
      return res.json({
        materials: ranked.map((r) => ({ ...r.item, matchedTerms: r.matchedTerms })),
      });
    }

    return res.json({ materials: formatted });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  uploadMaterialMiddleware.single('file'),
  async (req, res, next) => {
    try {
      const parsed = createMaterialSchema.parse(req.body);
      let resolvedTrackId = parsed.trackId || null;
      const resolvedBatchId = parsed.batchId || null;

      if (resolvedBatchId) {
        const batch = await prisma.batch.findUnique({
          where: { id: resolvedBatchId },
          include: { course: { select: { trackId: true } } },
        });
        if (!batch) throw new AppError(404, 'NOT_FOUND', 'Batch not found');
        if (isTrainerRole(req.user!)) {
          assertCanAccessTrack(req.user!, batch.course.trackId);
        }
        resolvedTrackId = batch.course.trackId;
      } else if (resolvedTrackId) {
        if (isTrainerRole(req.user!)) {
          assertCanAccessTrack(req.user!, resolvedTrackId);
        }
      } else if (isTrainerRole(req.user!)) {
        resolvedTrackId = req.user!.trackIds[0] || null;
      }

      if (!resolvedTrackId && !resolvedBatchId) {
        throw new AppError(400, 'SCOPE_REQUIRED', 'Please choose a track or batch.');
      }

      let fileUrl: string | null = null;
      let originalName: string | null = null;
      let mimeType: string | null = null;
      let fileSize: number | null = null;

      if (parsed.kind === MaterialKind.FILE) {
        if (!req.file) {
          throw new AppError(400, 'FILE_REQUIRED', 'Please attach a file (up to 20 MB).');
        }
        const saved = await saveUploadedFile(req.file, 'materials');
        fileUrl = saved.url;
        originalName = saved.originalName;
        mimeType = req.file.mimetype;
        fileSize = req.file.size;
      } else if (!parsed.externalUrl) {
        throw new AppError(400, 'URL_REQUIRED', 'Please provide a valid resource URL.');
      }

      const material = await prisma.studyMaterial.create({
        data: {
          title: parsed.title,
          description: parsed.description || null,
          kind: parsed.kind,
          fileUrl,
          externalUrl: parsed.kind === MaterialKind.LINK ? parsed.externalUrl || null : null,
          originalName,
          mimeType,
          fileSize,
          trackId: resolvedTrackId,
          batchId: resolvedBatchId,
          uploadedById: req.user!.id,
        },
        include: {
          track: { select: { id: true, name: true } },
          batch: { select: { id: true, name: true } },
          uploadedBy: { select: { id: true, name: true, role: true, designation: true, deletedAt: true } },
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'UPLOAD_MATERIAL',
          entity: 'StudyMaterial',
          entityId: material.id,
          details: { title: material.title, kind: material.kind },
        },
      });

      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.MATERIAL_UPLOADED,
        title: 'Study material uploaded',
        message: `${req.user!.displayName} uploaded "${material.title}".`,
        link: '/materials',
        groupKey: `material:${resolvedBatchId || resolvedTrackId}`,
        groupMessage: (c) => `${req.user!.displayName} uploaded ${c} study materials.`,
        includeTrackTrainers: true,
        includeBatchStudents: Boolean(resolvedBatchId),
        includeTrackStudents: !resolvedBatchId && Boolean(resolvedTrackId),
        trackIds: resolvedTrackId ? [resolvedTrackId] : [],
        batchId: resolvedBatchId,
      });

      return res.status(201).json({
        material: {
          ...material,
          uploadedByLabel: formatPersonLabel(material.uploadedBy),
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  '/:id',
  requireRoles(Role.ADMIN, Role.MAIN_TRAINER, Role.TRAINER),
  async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const existing = await prisma.studyMaterial.findUnique({ where: { id } });
      if (!existing || existing.deletedAt) {
        throw new AppError(404, 'NOT_FOUND', 'Material not found');
      }
      if (isTrainerRole(req.user!)) {
        assertCanAccessTrack(req.user!, existing.trackId);
      }

      await prisma.studyMaterial.update({
        where: { id },
        data: { deletedAt: new Date() },
      });

      return res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

export default router;

