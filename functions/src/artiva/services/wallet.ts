/** Wallet credits ported from Artiva backend services/wallet. */
import * as crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso } from '../helpers';

/**
 * Wallet credits — ledger-first, integer kobo, never a naked balance.
 *
 * Model:
 * - Every credit is a "lot" (walletLots) with its own expiry (default
 *   WALLET_CREDIT_EXPIRY_DAYS, 90) and remaining/reserved amounts, plus an
 *   append-only walletLedger entry. The wallets/{uid} account doc is only a
 *   transactional lock + cache; it is updated in the same transaction as the
 *   lot and ledger writes, never on its own. Displayed balances are derived
 *   from lots.
 * - Spending is oldest-expiring-first (FIFO by expiry, then creation).
 * - Checkout reserves specific lots (walletReservations/{paymentReference})
 *   so concurrent checkouts cannot double-spend; the reservation converts to
 *   a debit only when payment confirms, and is released on abandonment,
 *   supersession or expiry (cron). A lot that expires while reserved is
 *   still honoured for that reservation (it was locked before expiry); the
 *   unreserved remainder expires.
 * - Refund re-credits are new lots with a fresh expiry, idempotent by key,
 *   so a retried refund never credits twice.
 *
 * A per-user in-process mutex serializes mutations in this process; the
 * Firestore transaction on the account/lot docs is the cross-process guard.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const QUERY_LIMIT = 1000;
const MAX_GRANT_KOBO = 100 * 1000 * 1000; // ₦1,000,000 sanity cap per grant
const now = () => fb.FieldValue.serverTimestamp();
const nairaOf = (kobo: number): number => Math.round(kobo) / 100;

function defaultExpiryDays() {
  const n = Number(process.env.WALLET_CREDIT_EXPIRY_DAYS || 90);
  return Number.isFinite(n) && n >= 1 && n <= 365 ? Math.floor(n) : 90;
}

function checkoutHoldMinutes() {
  const n = Number(process.env.CHECKOUT_HOLD_MINUTES || 24 * 60);
  return Number.isFinite(n) && n >= 5 && n <= 7 * 24 * 60 ? Math.floor(n) : 24 * 60;
}

/* ---------------- keyed mutex (shared with promos/escrow) ---------------- */

const lockChains = new Map<string, Promise<any>>();
const heldLocks = new AsyncLocalStorage<Set<string>>();
function withLock(key: string, fn: () => Promise<any>): Promise<any> {
  // Re-entrant: escrow holds wallet+promo locks while calling into the
  // wallet/promo services, which lock the same keys again.
  const held = heldLocks.getStore();
  if (held && held.has(key)) return fn();
  const prior = lockChains.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const chain = prior.then(() => current);
  lockChains.set(key, chain);
  return prior.then(async () => {
    try {
      return await heldLocks.run(new Set([...(held || []), key]), fn);
    } finally {
      release();
      if (lockChains.get(key) === chain) lockChains.delete(key);
    }
  });
}

/** Acquire several locks in sorted order (deadlock-free nesting). */
function withLocks(keys: Array<string | null | undefined>, fn: () => Promise<any>): Promise<any> {
  const sorted = [...new Set(keys.filter(Boolean) as string[])].sort();
  const run = (i: number): Promise<any> => (i >= sorted.length ? fn() : withLock(sorted[i], () => run(i + 1)));
  return run(0);
}

const walletLockKey = (uid: string): string => `wallet:${uid}`;

/* ---------------- validation helpers ---------------- */

function assertKobo(value: any, field: string, { min = 0 }: { min?: number } = {}): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) {
    throw new ApiError(400, `${field} must be an integer number of kobo (>= ${min}).`, 'INVALID_AMOUNT');
  }
  return n;
}

function dateOf(value: any): Date | null {
  const iso = toIso(value);
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

const safeId = (raw: any): string => String(raw).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 180);

/* ---------------- lots / balance derivation ---------------- */

async function loadLots(uid: string): Promise<DocData[]> {
  const snap = await fb.db.collection('walletLots').where('uid', '==', uid).limit(QUERY_LIMIT).get();
  return snap.docs.map((d: any) => ({ id: d.id, ref: d.ref, ...d.data() }));
}

function summarizeLots(lots: DocData[], at: Date = new Date()): DocData {
  let availableKobo = 0;
  let reservedKobo = 0;
  let expiringSoonKobo = 0;
  let nextExpiry: Date | null = null;
  for (const lot of lots) {
    const remaining = Math.max(Number(lot.remainingKobo || 0), 0);
    const reserved = Math.min(Math.max(Number(lot.reservedKobo || 0), 0), remaining);
    reservedKobo += reserved;
    const expiresAt = dateOf(lot.expiresAt);
    const expired = expiresAt && expiresAt <= at;
    if (!expired) {
      availableKobo += remaining - reserved;
      if (remaining - reserved > 0 && expiresAt) {
        if (expiresAt.getTime() - at.getTime() <= 14 * DAY_MS) expiringSoonKobo += remaining - reserved;
        if (!nextExpiry || expiresAt < nextExpiry) nextExpiry = expiresAt;
      }
    }
  }
  return {
    availableKobo,
    reservedKobo,
    liabilityKobo: availableKobo + reservedKobo,
    expiringSoonKobo,
    nextExpiryAt: nextExpiry ? nextExpiry.toISOString() : null,
  };
}

function lotView(lot: DocData, at: Date = new Date()): DocData {
  const remaining = Math.max(Number(lot.remainingKobo || 0), 0);
  const reserved = Math.min(Math.max(Number(lot.reservedKobo || 0), 0), remaining);
  const expiresAt = dateOf(lot.expiresAt);
  const expired = Boolean(expiresAt && expiresAt <= at);
  return {
    id: lot.id,
    source: lot.source || null,
    reason: lot.reason || null,
    original_kobo: Number(lot.originalKobo || 0),
    remaining_kobo: remaining,
    reserved_kobo: reserved,
    available_kobo: expired ? 0 : remaining - reserved,
    expires_at: toIso(lot.expiresAt),
    expired,
    status: lot.status || 'active',
    created_at: toIso(lot.createdAt),
  };
}

/**
 * Expire unreserved remainders of due lots. Assumes the wallet lock is held.
 * Reserved portions stay honoured for their reservation.
 */
async function expireDueLotsLocked(uid: string, at: Date = new Date()): Promise<DocData> {
  const lots = await loadLots(uid);
  const due = lots.filter((lot) => {
    const expiresAt = dateOf(lot.expiresAt);
    return expiresAt && expiresAt <= at
      && Number(lot.remainingKobo || 0) > Number(lot.reservedKobo || 0);
  });
  if (!due.length) return { expiredKobo: 0, lots: 0 };
  let expiredKobo = 0;
  const accountRef = fb.db.collection('wallets').doc(uid);
  await fb.db.runTransaction(async (tx: any) => {
    const accountSnap = await tx.get(accountRef);
    const account = accountSnap.exists ? accountSnap.data() : {};
    let accountExpired = 0;
    for (const lot of due) {
      const snap = await tx.get(lot.ref);
      if (!snap.exists) continue;
      const current = snap.data();
      const remaining = Number(current.remainingKobo || 0);
      const reserved = Number(current.reservedKobo || 0);
      const amount = remaining - reserved;
      if (amount <= 0) continue;
      const entryId = safeId(`expire_${lot.id}_${remaining}`);
      const entryRef = fb.db.collection('walletLedger').doc(entryId);
      const entrySnap = await tx.get(entryRef);
      if (!entrySnap.exists) {
        tx.set(entryRef, {
          uid, type: 'expire', amountKobo: amount, signedKobo: -amount,
          source: current.source || null, reason: 'Credit expired',
          refType: 'wallet_lot', refId: lot.id, lotId: lot.id,
          expiresAt: current.expiresAt || null, createdAt: now(),
        });
      }
      tx.update(lot.ref, {
        remainingKobo: reserved,
        status: reserved > 0 ? 'expiring_reserved' : 'expired',
        expiredKobo: Number(current.expiredKobo || 0) + amount,
        updatedAt: now(),
      });
      expiredKobo += amount;
      accountExpired += amount;
    }
    if (accountExpired > 0) {
      tx.set(accountRef, {
        uid,
        availableKobo: Math.max(Number(account.availableKobo || 0) - accountExpired, 0),
        totalExpiredKobo: Number(account.totalExpiredKobo || 0) + accountExpired,
        version: Number(account.version || 0) + 1,
        updatedAt: now(),
      }, { merge: true });
    }
  });
  if (expiredKobo > 0) Logger.info(`Wallet credits expired for ${uid}: ${expiredKobo} kobo`);
  return { expiredKobo, lots: due.length };
}

/* ---------------- grants / re-credits ---------------- */

/**
 * Grant credit as a new lot + ledger entry, transactionally with the
 * account cache. `idempotencyKey` makes retries safe (referral rewards,
 * refund re-credits): the same key returns the original lot, never a second.
 */
async function grantCredit({
  uid, amountKobo, reason, source = 'admin_grant', refType = null, refId = null,
  actorUid = null, expiryDays = null, idempotencyKey = null,
}: any): Promise<any> {
  if (!uid) throw new ApiError(400, 'uid is required.', 'UID_REQUIRED');
  const amount = assertKobo(amountKobo, 'amount_kobo', { min: 1 });
  if (amount > MAX_GRANT_KOBO) throw new ApiError(400, 'Grant exceeds the per-grant cap.', 'INVALID_AMOUNT');
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) throw new ApiError(400, 'A reason is required for wallet credit.', 'REASON_REQUIRED');
  const days = expiryDays === null || expiryDays === undefined
    ? defaultExpiryDays()
    : assertKobo(expiryDays, 'expiry_days', { min: 1 });
  if (days > 365) throw new ApiError(400, 'expiry_days cannot exceed 365.', 'INVALID_EXPIRY');
  const lotId = idempotencyKey
    ? safeId(`lot_${idempotencyKey}`)
    : `lot_${crypto.randomBytes(12).toString('hex')}`;
  const entryId = idempotencyKey
    ? safeId(`credit_${idempotencyKey}`)
    : `credit_${crypto.randomBytes(12).toString('hex')}`;
  const expiresAt = new Date(Date.now() + days * DAY_MS).toISOString();

  return withLock(walletLockKey(uid), async () => {
    await expireDueLotsLocked(uid);
    const lotRef = fb.db.collection('walletLots').doc(lotId);
    const entryRef = fb.db.collection('walletLedger').doc(entryId);
    const accountRef = fb.db.collection('wallets').doc(uid);
    let result: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [lotSnap, accountSnap] = await Promise.all([tx.get(lotRef), tx.get(accountRef)]);
      if (lotSnap.exists) {
        result = { lot: { id: lotId, ...lotSnap.data() }, alreadyCredited: true };
        return;
      }
      const account = accountSnap.exists ? accountSnap.data() : {};
      const lot = {
        uid, source, reason: cleanReason, refType, refId,
        originalKobo: amount, remainingKobo: amount, reservedKobo: 0, expiredKobo: 0,
        expiresAt, status: 'active', actorUid,
        createdAt: now(), updatedAt: now(),
      };
      tx.set(lotRef, lot);
      tx.set(entryRef, {
        uid, type: source === 'refund' ? 'refund_credit' : 'credit',
        amountKobo: amount, signedKobo: amount,
        source, reason: cleanReason, refType, refId, lotId,
        expiresAt, actorUid, createdAt: now(),
      });
      tx.set(accountRef, {
        uid,
        availableKobo: Number(account.availableKobo || 0) + amount,
        reservedKobo: Number(account.reservedKobo || 0),
        totalCreditedKobo: Number(account.totalCreditedKobo || 0) + amount,
        totalDebitedKobo: Number(account.totalDebitedKobo || 0),
        totalExpiredKobo: Number(account.totalExpiredKobo || 0),
        version: Number(account.version || 0) + 1,
        updatedAt: now(),
      }, { merge: true });
      result = { lot: { id: lotId, ...lot }, alreadyCredited: false };
    });
    Logger.info(`Wallet credit ${result.alreadyCredited ? '(idempotent replay) ' : ''}${amount} kobo to ${uid} (${source})`);
    return {
      ...result,
      amount_kobo: amount,
      amount_naira: nairaOf(amount),
      expires_at: result.lot.expiresAt || expiresAt,
    };
  });
}

/* ---------------- reservations ---------------- */

/**
 * Reserve wallet funds for a checkout. Oldest-expiring lots first.
 * Idempotent per payment reference.
 */
async function reserveForCheckout({ uid, amountKobo, paymentReference, jobId }: any): Promise<any> {
  const amount = assertKobo(amountKobo, 'wallet_amount_kobo', { min: 0 });
  if (amount === 0) return null;
  if (!paymentReference) throw new ApiError(400, 'payment reference is required.', 'REFERENCE_REQUIRED');
  return withLock(walletLockKey(uid), async () => {
    await expireDueLotsLocked(uid);
    const reservationRef = fb.db.collection('walletReservations').doc(paymentReference);
    const accountRef = fb.db.collection('wallets').doc(uid);
    const lots = await loadLots(uid);
    const at = new Date();
    const spendable = lots
      .map((lot: DocData): DocData => ({
        ...lot,
        available: Math.max(Number(lot.remainingKobo || 0) - Number(lot.reservedKobo || 0), 0),
        expiresAtDate: dateOf(lot.expiresAt),
      }))
      .filter((lot: any) => lot.available > 0 && !(lot.expiresAtDate && lot.expiresAtDate <= at))
      .sort((a: any, b: any) => {
        const ea = a.expiresAtDate ? a.expiresAtDate.getTime() : Number.MAX_SAFE_INTEGER;
        const eb = b.expiresAtDate ? b.expiresAtDate.getTime() : Number.MAX_SAFE_INTEGER;
        if (ea !== eb) return ea - eb;
        return String(toIso(a.createdAt) || '').localeCompare(String(toIso(b.createdAt) || ''));
      });
    const totalAvailable = spendable.reduce((s: number, l: any) => s + l.available, 0);

    let reservation: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [existingSnap, accountSnap] = await Promise.all([tx.get(reservationRef), tx.get(accountRef)]);
      if (existingSnap.exists) {
        const existing = existingSnap.data();
        if (existing.uid !== uid || Number(existing.amountKobo) !== amount) {
          throw new ApiError(409, 'This payment reference already has a different wallet reservation.', 'WALLET_RESERVATION_CONFLICT');
        }
        if (['reserved', 'confirmed'].includes(existing.status)) {
          reservation = { id: paymentReference, ...existing, alreadyReserved: true };
          return;
        }
        throw new ApiError(409, `Wallet reservation is ${existing.status}; start a new checkout.`, 'WALLET_RESERVATION_CLOSED');
      }
      if (totalAvailable < amount) {
        throw new ApiError(409, 'Insufficient wallet balance for the requested amount.', 'WALLET_INSUFFICIENT', {
          available_kobo: totalAvailable, requested_kobo: amount,
        });
      }
      // Re-read lots inside the transaction and allocate FIFO by expiry.
      const allocations: any[] = [];
      let remainingToAllocate = amount;
      for (const candidate of spendable) {
        if (remainingToAllocate <= 0) break;
        const snap = await tx.get(candidate.ref);
        if (!snap.exists) continue;
        const current = snap.data();
        const available = Math.max(Number(current.remainingKobo || 0) - Number(current.reservedKobo || 0), 0);
        const expiresAt = dateOf(current.expiresAt);
        if (available <= 0 || (expiresAt && expiresAt <= at)) continue;
        const take = Math.min(available, remainingToAllocate);
        allocations.push({ lotId: candidate.id, amountKobo: take });
        remainingToAllocate -= take;
        tx.update(candidate.ref, {
          reservedKobo: Number(current.reservedKobo || 0) + take,
          updatedAt: now(),
        });
      }
      if (remainingToAllocate > 0) {
        throw new ApiError(409, 'Insufficient wallet balance for the requested amount.', 'WALLET_INSUFFICIENT', {
          available_kobo: totalAvailable, requested_kobo: amount,
        });
      }
      const account = accountSnap.exists ? accountSnap.data() : {};
      const expiresAt = new Date(Date.now() + checkoutHoldMinutes() * 60 * 1000).toISOString();
      reservation = {
        uid, jobId: jobId || null, paymentReference, amountKobo: amount,
        allocations, status: 'reserved', expiresAt,
        createdAt: now(), updatedAt: now(),
      };
      tx.set(reservationRef, reservation);
      tx.set(fb.db.collection('walletLedger').doc(safeId(`reserve_${paymentReference}`)), {
        uid, type: 'reservation', amountKobo: amount, signedKobo: 0,
        source: 'checkout', reason: 'Reserved for checkout',
        refType: 'payment', refId: paymentReference, allocations,
        expiresAt, createdAt: now(),
      });
      tx.set(accountRef, {
        uid,
        availableKobo: Math.max(Number(account.availableKobo || 0) - amount, 0),
        reservedKobo: Number(account.reservedKobo || 0) + amount,
        version: Number(account.version || 0) + 1,
        updatedAt: now(),
      }, { merge: true });
      reservation = { id: paymentReference, ...reservation };
    });
    return reservation;
  });
}

/**
 * Load reservation + lots + account inside a caller's transaction so escrow
 * confirmation (payment paid + promo claim + wallet debit) is one atomic tx.
 */
async function loadReservationForTx(tx: any, paymentReference: string): Promise<any> {
  const reservationRef = fb.db.collection('walletReservations').doc(paymentReference);
  const reservationSnap = await tx.get(reservationRef);
  if (!reservationSnap.exists) return null;
  const reservation = reservationSnap.data();
  const accountRef = fb.db.collection('wallets').doc(reservation.uid);
  const accountSnap = await tx.get(accountRef);
  const lots: any[] = [];
  for (const allocation of reservation.allocations || []) {
    const lotRef = fb.db.collection('walletLots').doc(allocation.lotId);
    const lotSnap = await tx.get(lotRef);
    lots.push({ ref: lotRef, id: allocation.lotId, allocation, data: lotSnap.exists ? lotSnap.data() : null });
  }
  return { reservationRef, reservation, accountRef, account: accountSnap.exists ? accountSnap.data() : {}, lots };
}

/** Convert a reservation to a debit inside the caller's transaction. */
function applyConfirmInTx(tx: any, loaded: any, paymentReference: string): DocData {
  if (!loaded) return { confirmedKobo: 0 };
  const { reservationRef, reservation, accountRef, account, lots } = loaded;
  if (reservation.status === 'confirmed') return { confirmedKobo: Number(reservation.amountKobo || 0), alreadyConfirmed: true };
  if (reservation.status !== 'reserved') {
    throw new ApiError(409, `Wallet reservation is ${reservation.status}; this checkout can no longer be funded from wallet.`, 'WALLET_RESERVATION_CLOSED');
  }
  for (const { ref, allocation, data } of lots) {
    if (!data) throw new ApiError(409, 'A reserved wallet credit lot is missing.', 'WALLET_LOT_MISSING');
    const remaining = Number(data.remainingKobo || 0);
    const reserved = Number(data.reservedKobo || 0);
    if (remaining < allocation.amountKobo || reserved < allocation.amountKobo) {
      throw new ApiError(409, 'Reserved wallet funds are no longer available.', 'WALLET_RESERVATION_INVALID');
    }
    const newRemaining = remaining - allocation.amountKobo;
    tx.update(ref, {
      remainingKobo: newRemaining,
      reservedKobo: reserved - allocation.amountKobo,
      status: newRemaining === 0 ? 'spent' : (data.status === 'expiring_reserved' ? 'expired' : 'active'),
      updatedAt: now(),
    });
  }
  const amount = Number(reservation.amountKobo || 0);
  tx.update(reservationRef, { status: 'confirmed', confirmedAt: now(), updatedAt: now() });
  tx.set(fb.db.collection('walletLedger').doc(safeId(`debit_${paymentReference}`)), {
    uid: reservation.uid, type: 'debit', amountKobo: amount, signedKobo: -amount,
    source: 'checkout', reason: 'Wallet applied to job checkout',
    refType: 'payment', refId: paymentReference,
    allocations: reservation.allocations || [], createdAt: now(),
  });
  tx.set(accountRef, {
    uid: reservation.uid,
    reservedKobo: Math.max(Number(account.reservedKobo || 0) - amount, 0),
    totalDebitedKobo: Number(account.totalDebitedKobo || 0) + amount,
    version: Number(account.version || 0) + 1,
    updatedAt: now(),
  }, { merge: true });
  return { confirmedKobo: amount };
}

/** Release a reservation (abandoned / superseded / expired checkout). */
async function releaseReservation(paymentReference: string, reason: string = 'released'): Promise<any> {
  const reservationRef = fb.db.collection('walletReservations').doc(paymentReference);
  const snap = await reservationRef.get();
  if (!snap.exists) return { released: false, reason: 'not_found' };
  const uid = snap.data().uid;
  return withLock(walletLockKey(uid), async () => {
    let result: any = { released: false };
    await fb.db.runTransaction(async (tx: any) => {
      const loaded = await loadReservationForTx(tx, paymentReference);
      if (!loaded) { result = { released: false, reason: 'not_found' }; return; }
      const { reservation, accountRef, account, lots } = loaded;
      if (reservation.status === 'confirmed') { result = { released: false, reason: 'confirmed' }; return; }
      if (reservation.status !== 'reserved') { result = { released: false, reason: reservation.status }; return; }
      for (const { ref, allocation, data } of lots) {
        if (!data) continue;
        tx.update(ref, {
          reservedKobo: Math.max(Number(data.reservedKobo || 0) - allocation.amountKobo, 0),
          updatedAt: now(),
        });
      }
      const amount = Number(reservation.amountKobo || 0);
      const status = reason === 'expired' ? 'expired' : 'released';
      tx.update(reservationRef, { status, releasedAt: now(), releaseReason: reason, updatedAt: now() });
      tx.set(fb.db.collection('walletLedger').doc(safeId(`release_${paymentReference}`)), {
        uid, type: 'reservation_release', amountKobo: amount, signedKobo: 0,
        source: 'checkout', reason: `Reservation ${status}: ${reason}`,
        refType: 'payment', refId: paymentReference,
        allocations: reservation.allocations || [], createdAt: now(),
      });
      tx.set(accountRef, {
        uid,
        availableKobo: Number(account.availableKobo || 0) + amount,
        reservedKobo: Math.max(Number(account.reservedKobo || 0) - amount, 0),
        version: Number(account.version || 0) + 1,
        updatedAt: now(),
      }, { merge: true });
      result = { released: true, amountKobo: amount, status };
    });
    // Freed lots may already be past expiry; expire them now.
    if (result.released) await expireDueLotsLocked(uid).catch(() => {});
    return result;
  });
}

/* ---------------- reads ---------------- */

async function getWallet(uid: string): Promise<any> {
  return withLock(walletLockKey(uid), async () => {
    await expireDueLotsLocked(uid);
    const lots = await loadLots(uid);
    const summary = summarizeLots(lots);
    const activeLots = lots
      .filter((lot: DocData) => Number(lot.remainingKobo || 0) > 0)
      .sort((a: DocData, b: DocData) => String(toIso(a.expiresAt) || '').localeCompare(String(toIso(b.expiresAt) || '')))
      .map((lot: DocData) => lotView(lot));
    return {
      currency: 'NGN',
      available_kobo: summary.availableKobo,
      available_naira: nairaOf(summary.availableKobo),
      reserved_kobo: summary.reservedKobo,
      reserved_naira: nairaOf(summary.reservedKobo),
      liability_kobo: summary.liabilityKobo,
      expiring_soon_kobo: summary.expiringSoonKobo,
      expiring_soon_naira: nairaOf(summary.expiringSoonKobo),
      next_expiry_at: summary.nextExpiryAt,
      lots: activeLots,
      truncated: lots.length >= QUERY_LIMIT,
    };
  });
}

async function getHistory(uid: string, query: any = {}): Promise<any> {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 20));
  const snap = await fb.db.collection('walletLedger').where('uid', '==', uid).limit(QUERY_LIMIT).get();
  const rows = snap.docs.map((d: any) => {
    const e = d.data();
    return {
      id: d.id,
      type: e.type,
      amount_kobo: Number(e.amountKobo || 0),
      amount_naira: nairaOf(Number(e.amountKobo || 0)),
      signed_kobo: Number(e.signedKobo || 0),
      source: e.source || null,
      reason: e.reason || null,
      ref_type: e.refType || null,
      ref_id: e.refId || null,
      expires_at: toIso(e.expiresAt),
      created_at: toIso(e.createdAt),
      _sort: dateOf(e.createdAt)?.getTime() || 0,
    };
  }).sort((a: any, b: any) => b._sort - a._sort);
  const total = rows.length;
  return {
    rows: rows.slice((page - 1) * limit, page * limit).map(({ _sort, ...row }: any) => row),
    pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
    truncated: snap.size >= QUERY_LIMIT,
  };
}

/** Cron: expire due lots across users + release expired checkout reservations. */
async function runWalletMaintenance(at: Date = new Date()): Promise<any> {
  const lotsSnap = await fb.db.collection('walletLots').limit(QUERY_LIMIT).get();
  const uids = new Set<string>();
  lotsSnap.forEach((doc: any) => {
    const lot = doc.data();
    const expiresAt = dateOf(lot.expiresAt);
    if (expiresAt && expiresAt <= at && Number(lot.remainingKobo || 0) > Number(lot.reservedKobo || 0)) {
      uids.add(lot.uid);
    }
  });
  let expiredKobo = 0;
  for (const uid of uids) {
    const result = await withLock(walletLockKey(uid), () => expireDueLotsLocked(uid, at)).catch(() => ({ expiredKobo: 0 }));
    expiredKobo += result.expiredKobo || 0;
  }
  const reservationsSnap = await fb.db.collection('walletReservations').limit(QUERY_LIMIT).get();
  const expiredReferences: string[] = [];
  reservationsSnap.forEach((doc: any) => {
    const r = doc.data();
    const expiresAt = dateOf(r.expiresAt);
    if (r.status === 'reserved' && expiresAt && expiresAt <= at) expiredReferences.push(doc.id);
  });
  return { expiredKobo, usersExpired: uids.size, expiredReservationReferences: expiredReferences };
}


export const WalletService: Record<string, any> = {
  grantCredit,
  reserveForCheckout,
  loadReservationForTx,
  applyConfirmInTx,
  releaseReservation,
  getWallet,
  getHistory,
  runWalletMaintenance,
  summarizeLots,
  defaultExpiryDays,
  checkoutHoldMinutes,
};

export { withLock, withLocks, walletLockKey, assertKobo, safeId, MAX_GRANT_KOBO };
