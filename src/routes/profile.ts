import crypto from 'crypto';
import { Router } from 'express';
import { NotificationType, Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { AppError } from '../utils/errors.js';
import { formatPersonLabel } from '../utils/userHelpers.js';
import { computeProfileCompletion } from '../services/profileCompletion.js';
import { notifyEvent } from '../services/notifications.js';
import {
  saveUploadedFile,
  uploadAvatarMiddleware,
  uploadDocumentsMiddleware,
} from '../services/storage.js';

const router = Router();
router.use(authenticate);

const updateProfileSchema = z.object({
  phone: z.string().trim().max(40).optional().nullable(),
  address: z.string().trim().max(300).optional().nullable(),
  qualification: z.string().trim().max(150).optional().nullable(),
  skills: z.string().trim().max(400).optional().nullable(),
  bio: z.string().trim().max(1500).optional().nullable(),
  workingElsewhere: z.string().trim().max(200).optional().nullable(),
  emergencyContact: z.string().trim().max(200).optional().nullable(),
  college: z.string().trim().max(160).optional().nullable(),
});

router.get('/', async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      include: {
        profile: true,
        studentProfile: { include: { track: true, batch: true } },
        tracks: { include: { track: true } },
      },
    });
    if (!user) throw new AppError(404, 'NOT_FOUND', 'User not found');

    if (user.role === Role.STUDENT) {
      const sp =
        user.studentProfile ??
        (await prisma.studentProfile.create({
          data: { userId: user.id },
          include: { track: true, batch: true },
        }));

      return res.json({
        profile: {
          name: user.name,
          displayName: formatPersonLabel(user),
          email: user.email,
          role: user.role,
          designation: user.designation || 'Student',
          phone: sp.phone ?? '',
          college: sp.college ?? '',
          trackName: sp.track?.name ?? 'Unassigned',
          batchName: sp.batch?.name ?? 'Unassigned',
          photoUrl: sp.photoUrl ?? null,
          joiningDate: sp.createdAt,
          documents: [],
          tracks: sp.track ? [sp.track] : [],
          completion: 100,
        },
      });
    }

    const profile =
      user.profile ??
      (await prisma.employeeProfile.create({
        data: { userId: user.id, joiningDate: user.createdAt, documents: [] },
      }));

    return res.json({
      profile: {
        name: user.name,
        displayName: formatPersonLabel(user),
        email: user.email,
        role: user.role,
        designation: user.designation ?? '',
        joiningDate: profile.joiningDate ?? user.createdAt,
        phone: profile.phone ?? '',
        address: profile.address ?? '',
        qualification: profile.qualification ?? '',
        skills: profile.skills ?? '',
        bio: profile.bio ?? '',
        workingElsewhere: profile.workingElsewhere ?? '',
        emergencyContact: profile.emergencyContact ?? '',
        photoUrl: profile.photoUrl ?? null,
        documents: Array.isArray(profile.documents) ? profile.documents : [],
        tracks: user.tracks.map((ut) => ({ id: ut.track.id, name: ut.track.name })),
        completion: computeProfileCompletion(profile),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.put('/', validateBody(updateProfileSchema), async (req, res, next) => {
  try {
    const {
      phone,
      address,
      qualification,
      skills,
      bio,
      workingElsewhere,
      emergencyContact,
      college,
    } = req.body;

    if (req.user!.role === Role.STUDENT) {
      const sp = await prisma.studentProfile.upsert({
        where: { userId: req.user!.id },
        update: {
          ...(phone !== undefined ? { phone: phone ?? '' } : {}),
          ...(college !== undefined ? { college: college ?? '' } : {}),
        },
        create: {
          userId: req.user!.id,
          phone: phone ?? '',
          college: college ?? '',
        },
      });
      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'UPDATE_PROFILE',
          entity: 'StudentProfile',
          entityId: sp.id,
        },
      });
      return res.json({ profile: sp });
    }

    const profile = await prisma.employeeProfile.upsert({
      where: { userId: req.user!.id },
      update: {
        phone: phone ?? '',
        address: address ?? '',
        qualification: qualification ?? '',
        skills: skills ?? '',
        bio: bio ?? '',
        workingElsewhere: workingElsewhere ?? '',
        emergencyContact: emergencyContact ?? '',
      },
      create: {
        userId: req.user!.id,
        phone: phone ?? '',
        address: address ?? '',
        qualification: qualification ?? '',
        skills: skills ?? '',
        bio: bio ?? '',
        workingElsewhere: workingElsewhere ?? '',
        emergencyContact: emergencyContact ?? '',
        documents: [],
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        action: 'UPDATE_PROFILE',
        entity: 'EmployeeProfile',
        entityId: profile.id,
      },
    });

    const completion = computeProfileCompletion(profile);
    if (completion >= 100) {
      await notifyEvent({
        actorId: req.user!.id,
        type: NotificationType.PROFILE_COMPLETED,
        title: 'Profile completed',
        message: `${req.user!.displayName} completed their portal profile (100%).`,
        link: `/employees/${req.user!.id}`,
        includeAdmins: true,
        includeEmployees: false,
        includeTrackTrainers: false,
      });
    }

    return res.json({
      profile: {
        ...profile,
        name: req.user!.name,
        email: req.user!.email,
        role: req.user!.role,
        completion,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/avatar',
  uploadAvatarMiddleware.single('avatar'),
  async (req, res, next) => {
    try {
      if (!req.file) {
        throw new AppError(400, 'NO_FILE', 'Please select a JPG, PNG, or WEBP image (max 2 MB).');
      }

      const uploaded = await saveUploadedFile(req.file, 'avatars');

      if (req.user!.role === Role.STUDENT) {
        const sp = await prisma.studentProfile.upsert({
          where: { userId: req.user!.id },
          update: { photoUrl: uploaded.url },
          create: { userId: req.user!.id, photoUrl: uploaded.url },
        });
        return res.status(201).json({ photoUrl: sp.photoUrl });
      }

      const profile = await prisma.employeeProfile.upsert({
        where: { userId: req.user!.id },
        update: { photoUrl: uploaded.url },
        create: {
          userId: req.user!.id,
          photoUrl: uploaded.url,
          documents: [],
        },
      });

      await prisma.auditLog.create({
        data: {
          userId: req.user!.id,
          action: 'UPDATE_AVATAR',
          entity: 'EmployeeProfile',
          entityId: profile.id,
        },
      });

      return res.status(201).json({ photoUrl: profile.photoUrl });
    } catch (err) {
      next(err);
    }
  },
);

router.delete('/avatar', async (req, res, next) => {
  try {
    if (req.user!.role === Role.STUDENT) {
      await prisma.studentProfile.upsert({
        where: { userId: req.user!.id },
        update: { photoUrl: null },
        create: { userId: req.user!.id, photoUrl: null },
      });
      return res.json({ photoUrl: null });
    }

    const profile = await prisma.employeeProfile.upsert({
      where: { userId: req.user!.id },
      update: { photoUrl: null },
      create: {
        userId: req.user!.id,
        photoUrl: null,
        documents: [],
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        action: 'REMOVE_AVATAR',
        entity: 'EmployeeProfile',
        entityId: profile.id,
      },
    });

    return res.json({ photoUrl: null });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/documents',
  uploadDocumentsMiddleware.array('documents', 4),
  async (req, res, next) => {
    try {
      const files = (req.files as Express.Multer.File[]) || [];
      if (files.length === 0) {
        throw new AppError(400, 'NO_FILES', 'Please select a resume or ID proof file to upload.');
      }

      const uploaded = await Promise.all(files.map((f) => saveUploadedFile(f, 'documents')));
      const existingProfile = await prisma.employeeProfile.findUnique({
        where: { userId: req.user!.id },
      });

      const currentDocs = Array.isArray(existingProfile?.documents)
        ? (existingProfile!.documents as any[])
        : [];

      const newDocs = uploaded.map((u) => ({
        id: crypto.randomUUID(),
        name: u.originalName,
        url: u.url,
        publicId: u.publicId,
        uploadedAt: new Date().toISOString(),
      }));

      const merged = [...currentDocs, ...newDocs];

      const updated = await prisma.employeeProfile.upsert({
        where: { userId: req.user!.id },
        update: { documents: merged },
        create: {
          userId: req.user!.id,
          documents: merged,
        },
      });

      return res.status(201).json({
        documents: updated.documents,
        completion: computeProfileCompletion(updated),
      });
    } catch (err) {
      next(err);
    }
  },
);

router.delete('/documents/:docId', async (req, res, next) => {
  try {
    const profile = await prisma.employeeProfile.findUnique({
      where: { userId: req.user!.id },
    });
    if (!profile) throw new AppError(404, 'NOT_FOUND', 'Profile not found');

    const docs = Array.isArray(profile.documents) ? (profile.documents as any[]) : [];
    const filtered = docs.filter((d) => d.id !== req.params.docId);

    const updated = await prisma.employeeProfile.update({
      where: { userId: req.user!.id },
      data: { documents: filtered },
    });

    return res.json({
      documents: updated.documents,
      completion: computeProfileCompletion(updated),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
