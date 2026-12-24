import * as crypto from 'crypto';

/**
 * Short-lived signed links for private files (ID documents, proforma
 * invoices, dispute evidence) opened via plain browser navigation where no
 * Authorization header is sent. Set FILE_LINK_SECRET in production so links
 * survive restarts; without it a per-boot random secret is used (links die
 * on restart, which fails closed).
 */
const TTL_MS = 10 * 60 * 1000;
const secret = process.env.FILE_LINK_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.FILE_LINK_SECRET && process.env.NODE_ENV === 'production') {
  console.warn('[fileLinks] FILE_LINK_SECRET not set; signed file links will break on restart.');
}

function signature(pathname: string, exp: number): string {
  return crypto.createHmac('sha256', secret).update(`${pathname}.${exp}`).digest('hex');
}

export function signFilePath(pathname: string): string {
  const exp = Date.now() + TTL_MS;
  return `${pathname}?exp=${exp}&sig=${signature(pathname, exp)}`;
}

export function verifyFileLink(req: any): boolean {
  const exp = Number(req.query?.exp || 0);
  const sig = String(req.query?.sig || '');
  if (!exp || exp < Date.now() || !sig) return false;
  const pathname = req.path === '/'
    ? String(req.originalUrl || '').split('?')[0]
    : `${req.baseUrl || ''}${req.path}`;
  const expected = signature(pathname, exp);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
