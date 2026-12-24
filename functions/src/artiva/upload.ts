import { NextFunction, Response } from 'express';
import { getStorage } from 'firebase-admin/storage';
import { ApiError } from './errors';
import { uploadFile } from '../utils/fileUpload';
import { Logger } from './logger';

/**
 * Private uploads for the ported Artiva routes, backed by Firebase Storage
 * (Cloud Functions have no persistent disk). Objects live at
 * uploads/<kind>/<random>.<ext>, are never public, and are served only
 * through the authorized route handlers via serveUpload().
 */

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
const DOC_TYPES = [...IMAGE_TYPES, 'application/pdf'] as const;
const MAX_BYTES = 5 * 1024 * 1024;

function makeUploader(kind: string, allowedTypes: readonly string[]) {
  return async (req: any, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await uploadFile(req, `uploads/${kind}`, {
        maxSizeBytes: MAX_BYTES,
        allowedTypes: allowedTypes as any,
        publicRead: false,
        accessLabel: kind,
      });
      req.uploadPath = result.path;
      req.file = { filename: result.filename, path: result.path };
      next();
    } catch (err: any) {
      const message = String(err?.message || 'Upload failed');
      if (/too large/i.test(message)) {
        return next(new ApiError(413, 'File exceeds 5MB limit', 'FILE_TOO_LARGE'));
      }
      if (/invalid file type|signature/i.test(message)) {
        return next(new ApiError(400, message, 'INVALID_FILE_TYPE'));
      }
      if (/no file/i.test(message)) {
        return next(new ApiError(400, 'A file is required (form field "file")', 'FILE_REQUIRED'));
      }
      return next(new ApiError(400, message, 'UPLOAD_FAILED'));
    }
  };
}

export const uploadImage = (kind: string) => makeUploader(kind, IMAGE_TYPES);
export const uploadDocument = (kind: string) => makeUploader(kind, DOC_TYPES);

export function removeUpload(relPath: string): void {
  if (!relPath || !relPath.startsWith('uploads/')) return;
  getStorage().bucket().file(relPath).delete().catch((err: any) => {
    Logger.warn(`removeUpload failed for ${relPath}: ${err?.message}`);
  });
}

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

/**
 * Serve one private upload by stored relative path. The path must match
 * uploads/<kind>/<name>.<ext> exactly — no traversal, no arbitrary objects.
 * Legacy Verifix storage paths (e.g. id-documents/<uid>/...) are also
 * accepted when the caller allows that kind prefix.
 */
export async function serveUpload(
  res: Response,
  relPath: string,
  allowedKinds: string[]
): Promise<void> {
  const path = String(relPath || '');
  const match = /^uploads\/([a-z-]+)\/([A-Za-z0-9_-]+)(\.(?:jpg|png|webp|pdf))$/.exec(path);
  const legacyKind = allowedKinds.find(kind => path.startsWith(`${kind}/`));
  if ((!match || !allowedKinds.includes(match[1])) && !legacyKind) {
    throw new ApiError(404, 'File not found', 'FILE_NOT_FOUND');
  }
  const ext = match ? match[3] : `.${path.split('.').pop()}`;
  const file = getStorage().bucket().file(path);
  const [exists] = await file.exists();
  if (!exists) throw new ApiError(404, 'File not found', 'FILE_NOT_FOUND');
  res.setHeader('Content-Type', CONTENT_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, max-age=300');
  await new Promise<void>((resolve, reject) => {
    const stream = file.createReadStream();
    stream.on('error', reject);
    stream.on('end', resolve);
    stream.pipe(res);
  });
}
