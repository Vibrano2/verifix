import { Logger as VerifixLogger } from '../utils/logger';

/** Logger facade matching the Artiva backend call shape (string messages). */
export const Logger = {
  info: (message: string, meta?: unknown): void => {
    (VerifixLogger as any).info?.(message, meta);
  },
  warn: (message: string, meta?: unknown): void => {
    (VerifixLogger as any).warn?.(message, meta);
  },
  error: (message: string, meta?: unknown): void => {
    (VerifixLogger as any).error?.(message, meta);
  },
  debug: (message: string, meta?: unknown): void => {
    (VerifixLogger as any).debug?.(message, meta);
  },
};
