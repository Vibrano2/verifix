import { NextFunction, Request, Response } from 'express';
import { fb } from './db';
import { ApiError } from './errors';
import { isAdminUser } from './helpers';
import { Logger } from './logger';

/**
 * Auth for the ported Artiva route layer. Same contract as the original
 * backend: Bearer Firebase ID token, req.user = decoded token enriched with
 * the server-owned role from the users document (admin via ADMIN_UID or an
 * admin custom claim set by an existing admin).
 */

async function verifyBearer(req: any): Promise<any> {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    throw new ApiError(401, 'Authentication token required.', 'UNAUTHENTICATED');
  }
  const token = header.slice(7).trim();
  if (!token) throw new ApiError(401, 'Invalid authentication token.', 'UNAUTHENTICATED');
  const decoded = await fb.auth.verifyIdToken(token);
  if (isAdminUser(decoded)) {
    decoded.role = 'admin';
    decoded.admin = true;
  } else {
    try {
      const userDoc = await fb.db.collection('users').doc(decoded.uid).get();
      const role = userDoc.data()?.role;
      if (role === 'client' || role === 'artisan' || role === 'admin') decoded.role = role;
      if (role === 'admin') decoded.admin = true;
    } catch {
      Logger.warn('Could not load persisted user role', { uid: decoded.uid });
    }
  }
  return decoded;
}

export async function requireAuth(req: any, _res: Response, next: NextFunction): Promise<void> {
  try {
    req.user = await verifyBearer(req);
    req.auth = { uid: req.user.uid, token: req.user };
    next();
  } catch (err: any) {
    if (err instanceof ApiError) return next(err);
    if (err?.status === 503) return next(err);
    Logger.warn(`Auth token verification failed: ${err?.message}`);
    return next(new ApiError(401, 'Invalid or expired authentication token.', 'UNAUTHENTICATED'));
  }
}

export function requireAdmin(req: any, res: Response, next: NextFunction): void {
  void requireAuth(req, res, (err?: any) => {
    if (err) return next(err);
    if (!isAdminUser(req.user)) {
      return next(new ApiError(403, 'Administrator access required.', 'PERMISSION_DENIED'));
    }
    next();
  });
}

export async function optionalAuth(req: any, _res: Response, next: NextFunction): Promise<void> {
  try {
    if ((req.headers.authorization || '').startsWith('Bearer ')) {
      req.user = await verifyBearer(req);
      req.auth = { uid: req.user.uid, token: req.user };
    }
  } catch { /* anonymous */ }
  next();
}

export { verifyBearer };
export type { Request };
