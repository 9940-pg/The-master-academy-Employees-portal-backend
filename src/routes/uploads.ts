import { Router } from 'express';
import { NoticeAudience, Role } from '@prisma/client';
import { authenticate } from '../middleware/auth.js';
import { getPrivateUploadPath } from '../services/storage.js';
import { AppError } from '../utils/errors.js';
import { prisma } from '../lib/prisma.js';
import { assertCanAccessTrack, isTrainerRole } from '../services/access.js';

const router = Router();
router.use(authenticate);

router.get('/:filename', async (req, res, next) => {
  try {
    const { filename } = req.params;
    const filePath = getPrivateUploadPath(filename);
    if (!filePath) {
      throw new AppError(404, 'NOT_FOUND', 'File not found');
    }

    const expectedUrl = `/api/uploads/${filename}`;
    const role = req.user!.role;

    if (role !== Role.ADMIN) {
      if (filename.startsWith('avatars-')) {
        return res.sendFile(filePath);
      }

      if (filename.startsWith('documents-')) {
        const ownProfile = await prisma.employeeProfile.findUnique({
          where: { userId: req.user!.id },
          select: { documents: true },
        });
        const docs = Array.isArray(ownProfile?.documents) ? (ownProfile!.documents as any[]) : [];
        const ownsDoc = docs.some((d) => d.url === expectedUrl);
        if (!ownsDoc) {
          throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view this document.');
        }
      } else if (filename.startsWith('screenshots-')) {
        if (role === Role.STUDENT) {
          throw new AppError(403, 'FORBIDDEN', 'Students cannot view internal session screenshots.');
        }
        const shot = await prisma.sessionScreenshot.findFirst({
          where: { url: expectedUrl },
          include: {
            session: {
              select: { trainerId: true, batch: { include: { course: { select: { trackId: true } } } } },
            },
          },
        });
        if (!shot) throw new AppError(404, 'NOT_FOUND', 'Screenshot not found.');
        if (isTrainerRole(req.user!)) {
          assertCanAccessTrack(req.user!, shot.session.batch.course.trackId);
          if (role === Role.TRAINER && shot.session.trainerId !== req.user!.id) {
            throw new AppError(403, 'FORBIDDEN', 'You can only view your own session screenshots.');
          }
        }
      } else if (filename.startsWith('materials-')) {
        const mat = await prisma.studyMaterial.findFirst({
          where: { fileUrl: expectedUrl, deletedAt: null },
        });
        if (!mat) throw new AppError(404, 'NOT_FOUND', 'Material not found');
        if (role === Role.STUDENT) {
          const batchMatch = mat.batchId && mat.batchId === req.user!.studentBatchId;
          const trackMatch = !mat.batchId && mat.trackId && mat.trackId === req.user!.studentTrackId;
          if (!batchMatch && !trackMatch) {
            throw new AppError(403, 'FORBIDDEN', 'You do not have access to this study material.');
          }
        } else if (isTrainerRole(req.user!)) {
          assertCanAccessTrack(req.user!, mat.trackId);
        }
      } else if (filename.startsWith('notices-')) {
        const notice = await prisma.notice.findFirst({
          where: { attachmentUrl: expectedUrl, deletedAt: null },
        });
        if (!notice) throw new AppError(404, 'NOT_FOUND', 'Attachment not found');
        if (role === Role.STUDENT) {
          const matchAll = notice.audience === NoticeAudience.ALL_STUDENTS;
          const matchTrack =
            notice.audience === NoticeAudience.TRACK &&
            notice.trackId === req.user!.studentTrackId;
          const matchBatch =
            notice.audience === NoticeAudience.BATCH &&
            notice.batchId === req.user!.studentBatchId;
          if (!matchAll && !matchTrack && !matchBatch) {
            throw new AppError(403, 'FORBIDDEN', 'You do not have access to this notice attachment.');
          }
        } else if (isTrainerRole(req.user!) && notice.audience !== NoticeAudience.ALL_STUDENTS) {
          assertCanAccessTrack(req.user!, notice.trackId);
        }
      }
    }

    return res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
});

export default router;
