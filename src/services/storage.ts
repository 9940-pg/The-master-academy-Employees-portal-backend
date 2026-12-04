import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { AppError } from '../utils/errors.js';

export const UPLOAD_DIR = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const hasCloudinary = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET,
);

const requestedProvider = (process.env.STORAGE_PROVIDER || (hasCloudinary ? 'cloudinary' : 'local')).toLowerCase();
export const STORAGE_PROVIDER: 'cloudinary' | 'local' =
  requestedProvider === 'cloudinary' && hasCloudinary ? 'cloudinary' : 'local';

export function assertStorageReadyForProd() {
  if (
    process.env.NODE_ENV === 'production' &&
    STORAGE_PROVIDER === 'local' &&
    process.env.ALLOW_LOCAL_UPLOADS_IN_PROD !== 'true'
  ) {
    throw new Error(
      'Production boot aborted: STORAGE_PROVIDER=local on ephemeral disk (Render wipes uploads on deploy). Configure CLOUDINARY_* or set ALLOW_LOCAL_UPLOADS_IN_PROD=true.',
    );
  }
}

if (hasCloudinary) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const DOC_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const MATERIAL_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/zip',
  'application/x-zip-compressed',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const uploadScreenshotsMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => {
    if (!IMAGE_MIMES.has(file.mimetype)) {
      return cb(new AppError(400, 'INVALID_FILE_TYPE', 'Only JPG, PNG, and WEBP images are allowed.'));
    }
    cb(null, true);
  },
});

export const uploadDocumentsMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 4 },
  fileFilter: (_req, file, cb) => {
    if (!DOC_MIMES.has(file.mimetype)) {
      return cb(new AppError(400, 'INVALID_FILE_TYPE', 'Only PDF, JPG, PNG, and WEBP files are allowed.'));
    }
    cb(null, true);
  },
});

export const uploadAvatarMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!IMAGE_MIMES.has(file.mimetype)) {
      return cb(new AppError(400, 'INVALID_FILE_TYPE', 'Profile photo must be JPG, PNG, or WEBP (max 2 MB).'));
    }
    cb(null, true);
  },
});

export const uploadMaterialMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const allowedExts = ['.pdf', '.pptx', '.ppt', '.docx', '.doc', '.zip', '.jpg', '.jpeg', '.png', '.webp'];
    if (!MATERIAL_MIMES.has(file.mimetype) && !allowedExts.includes(ext)) {
      return cb(
        new AppError(
          400,
          'INVALID_FILE_TYPE',
          'Allowed file types: PDF, PPTX, DOCX, ZIP, JPG, PNG, WEBP (max 20 MB).',
        ),
      );
    }
    cb(null, true);
  },
});

export const uploadCsvMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
});

function getExtFromMimeOrName(file: Express.Multer.File): string {
  const originalExt = path.extname(file.originalname || '').toLowerCase();
  if (originalExt && originalExt.length <= 6) return originalExt;
  switch (file.mimetype) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'application/pdf':
      return '.pdf';
    case 'application/zip':
    case 'application/x-zip-compressed':
      return '.zip';
    default:
      return '';
  }
}

export async function saveUploadedFile(
  file: Express.Multer.File,
  folder: 'screenshots' | 'documents' | 'avatars' | 'notices' | 'materials',
): Promise<{ url: string; publicId: string; originalName: string }> {
  if (STORAGE_PROVIDER === 'cloudinary' && hasCloudinary) {
    const resourceType = IMAGE_MIMES.has(file.mimetype) ? 'image' : 'raw';
    const result = await new Promise<{ secure_url: string; public_id: string }>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: `master-academy/${folder}`,
          resource_type: resourceType,
          type: 'authenticated',
        },
        (error, res) => {
          if (error || !res) return reject(error || new Error('Cloudinary upload failed'));
          resolve(res);
        },
      );
      stream.end(file.buffer);
    });
    return {
      url: result.secure_url,
      publicId: result.public_id,
      originalName: file.originalname,
    };
  }

  const ext = getExtFromMimeOrName(file);
  const safeName = `${folder}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
  const fullPath = path.join(UPLOAD_DIR, safeName);
  await fs.promises.writeFile(fullPath, file.buffer);

  return {
    url: `/api/uploads/${safeName}`,
    publicId: safeName,
    originalName: file.originalname,
  };
}

export function getPrivateUploadPath(filename: string): string | null {
  const base = path.basename(filename);
  if (base !== filename || base.includes('..')) {
    return null;
  }
  const full = path.join(UPLOAD_DIR, base);
  if (!fs.existsSync(full)) return null;
  return full;
}
