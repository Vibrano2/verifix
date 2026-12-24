import { NextFunction, Request, Response } from 'express';

/** Standardized API error (ported from Artiva backend utils/errors). */
export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(status: number, message: string, code = 'ERROR', details: unknown = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type AsyncRouteHandler = (
  req: any,
  res: Response,
  next: NextFunction
) => Promise<unknown> | unknown;

export const asyncHandler = (fn: AsyncRouteHandler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

/** Error middleware for the ported Artiva route layer. */
export function artivaErrorHandler(
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error('[artiva]', err);
  res.status(status).json({
    success: false,
    error: err?.message || 'Internal server error',
    code: err?.code || 'ERROR',
    ...(err?.details ? { details: err.details } : {}),
  });
}
