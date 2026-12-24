import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso, notify, analytics } from '../helpers';
import { signFilePath } from '../fileLinks';
import { PaystackService } from './paystack';
import { WalletService, withLocks, walletLockKey } from './wallet';

/** Materials + supplier orders ported from Artiva backend services/materials. */

/**
 * Materials + supplier orders (docs/MATERIALS.md).
 *
 * A materials order is SEPARATE money from the job escrow: the assigned
 * artisan builds an order on a funded job (catalogue lines with snapshot
 * prices and/or custom quoted lines), the client approves and pays the
 * order total into a separate materials escrow (Paystack cash and/or wallet
 * credit — promo codes do NOT apply), and an admin manages fulfilment with
 * the supplier manually. There is no supplier integration and no automatic
 * supplier payment: the admin contacts the supplier outside Artiva and
 * records each manual transfer (amount/reference/date) here. The artisan
 * receives nothing from materials money except an explicit markup shown to
 * the client before approval (default ₦0, capped at 20% of the subtotal),
 * also paid by recorded manual transfer after delivery.
 *
 * Proforma interaction — one materials path per job, never both:
 * - Creating a materials order is blocked while a non-rejected proforma
 *   exists on the job, and submitting/approving a proforma is blocked while
 *   a materials order is active or was paid (see assertNoMaterialsConflict,
 *   called from services/proforma). Materials money is therefore never
 *   also disbursed from the job escrow, and a materials order never reduces
 *   the artisan's job payout.
 *
 * Money is integer kobo throughout. Quantities may be fractional (e.g.
 * 2.5 sqm); each line total is round(unitPriceKobo × quantity).
 *
 * Collections:
 * - materialSuppliers/{id}  admin-managed; contact details are PRIVATE
 *   (admin view only, never in public/artisan/client views).
 * - materialItems/{id}      catalogue items; seeded examples are INACTIVE
 *   drafts with example prices the owner must edit/activate.
 * - materialsOrders/{id}    order + snapshot lines + timeline + payout
 *   records + refund split.
 * - materialsPayments/{reference}  the separate escrow checkout record
 *   (wallet reservations reuse walletReservations/{reference}).
 */

const now = (): any => fb.FieldValue.serverTimestamp();
const HOUR_MS = 60 * 60 * 1000;
const MAX_PRICE_KOBO = 10_000_000_000; // ₦100,000,000, same cap as catalogue/jobs
const MAX_DELIVERY_FEE_KOBO = 100_000_000; // ₦1,000,000
const MARKUP_MAX_PERCENT = 20;
const STOCK_STATUSES = ['in_stock', 'low_stock', 'out_of_stock', 'unknown'];
const ACTIVE_JOB_STATUSES = ['matched', 'in_progress'];
const FUNDED_ESCROW_STATES = ['HELD', 'DISBURSED_PARTIAL'];
// Statuses in which client money is held in the materials escrow.
const PAID_STATUSES = ['paid', 'preparing', 'out_for_delivery', 'delivered'];
const TERMINAL_STATUSES = ['completed', 'rejected', 'expired', 'cancelled', 'refunded', 'partially_refunded'];

// Delivery code derivation secret; per-boot fallback fails closed on
// restart (codes rotate). Set MATERIALS_CODE_SECRET (or FILE_LINK_SECRET).
const codeSecret = process.env.MATERIALS_CODE_SECRET || process.env.FILE_LINK_SECRET
  || crypto.randomBytes(32).toString('hex');
if (!process.env.MATERIALS_CODE_SECRET && !process.env.FILE_LINK_SECRET
  && process.env.NODE_ENV === 'production') {
  Logger.warn('[materials] MATERIALS_CODE_SECRET/FILE_LINK_SECRET not set; delivery codes will rotate on restart.');
}

function orderExpiryHours(): number {
  const n = Number(process.env.MATERIALS_ORDER_EXPIRY_HOURS);
  return Number.isFinite(n) && n >= 1 && n <= 720 ? n : 72;
}

const nairaOf = (kobo: any): number => Math.round(Number(kobo || 0)) / 100;
const cleanText = (value: any, max: number): string => String(value ?? '').trim().slice(0, max);

function toDate(value: any): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === 'function') {
    const d = value.toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
  }
  if (typeof value._seconds === 'number') return new Date(value._seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function slugify(value: any): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function parseKoboField(body: DocData, koboField: string, nairaField: string, label: string, { required = false, min = 0 }: { required?: boolean; min?: number } = {}): number | null {
  const rawKobo = body?.[koboField];
  const rawNaira = body?.[nairaField];
  const hasKobo = rawKobo !== undefined && rawKobo !== null && rawKobo !== '';
  const hasNaira = rawNaira !== undefined && rawNaira !== null && rawNaira !== '';
  if (!hasKobo && !hasNaira) {
    if (required) throw new ApiError(400, `${koboField} (or ${nairaField} in naira) is required`, 'INVALID_AMOUNT');
    return null;
  }
  let kobo: number | null = null;
  if (hasKobo) {
    kobo = Number(rawKobo);
    if (!Number.isInteger(kobo)) {
      throw new ApiError(400, `${koboField} must be a whole number of kobo`, 'INVALID_AMOUNT');
    }
  }
  if (hasNaira) {
    const naira = Number(rawNaira);
    if (!Number.isFinite(naira)) throw new ApiError(400, `${nairaField} must be a number (naira)`, 'INVALID_AMOUNT');
    const fromNaira = Math.round(naira * 100);
    if (hasKobo && Math.abs(fromNaira - (kobo as number)) > 1) {
      throw new ApiError(400, `${nairaField} and ${koboField} do not match`, 'INVALID_AMOUNT');
    }
    if (!hasKobo) kobo = fromNaira;
  }
  if (kobo === null || kobo < min) throw new ApiError(400, `${label} must be at least ${min} kobo`, 'INVALID_AMOUNT');
  if (kobo > MAX_PRICE_KOBO) throw new ApiError(400, `${label} exceeds the maximum supported amount`, 'INVALID_AMOUNT');
  return kobo;
}

function cleanStringList(raw: any, field: string, { maxItems = 30, maxLen = 80 }: { maxItems?: number; maxLen?: number } = {}): string[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const cleaned = list.map((v: any) => String(v || '').trim().slice(0, maxLen)).filter(Boolean);
  if (cleaned.length > maxItems) throw new ApiError(400, `${field} can list at most ${maxItems} items`);
  return cleaned;
}

function deliveryCodeFor(orderId: string): string {
  const digest = crypto.createHmac('sha256', codeSecret)
    .update(`materials-delivery|${orderId}`).digest();
  const n = digest.readUInt32BE(0) % 1_000_000;
  return String(n).padStart(6, '0');
}

function locationText(location: any): string {
  if (!location) return '';
  if (typeof location === 'string') return location.trim();
  return [location.address, location.area, location.lga, location.city, location.state]
    .filter(Boolean).join(', ').trim();
}

async function loadJob(jobId: string) {
  const ref = fb.db.collection('jobs').doc(jobId);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  return { ref, job: snap.data() };
}

function assertNotDisputeFrozen(job: DocData, action: string) {
  if (job.openDisputeId) {
    throw new ApiError(409,
      `Funds are frozen by an open dispute; ${action} is blocked until it is resolved.`,
      'DISPUTE_FROZEN');
  }
}

async function notifyOrder(order: DocData, event: string, message: string, recipients: Array<string | null | undefined>) {
  const amount = nairaOf(order.totalKobo);
  await Promise.all([...new Set(recipients.filter(Boolean))].map((uid) => notify(uid as string, {
    type: event,
    message,
    jobId: order.jobId,
    amount,
    dedupeState: `${order.id}|${order.status}`,
    extra: { materialsOrderId: order.id },
  }).catch(() => {})));
}

/* ---------------- Suppliers ---------------- */

function parseSupplierFields(body: DocData = {}, existing: DocData | null = null): DocData {
  const pick = (camel: string, snake: string): any => (body[camel] !== undefined ? body[camel] : body[snake]);
  const name = pick('name', 'name') !== undefined
    ? cleanText(body.name, 140) : (existing?.name || '');
  if (!name) throw new ApiError(400, 'name is required');
  const city = pick('city', 'city') !== undefined
    ? cleanText(body.city, 80) : (existing?.city || '');
  const areasRaw = pick('areas', 'areas') ?? pick('areasServed', 'areas_served');
  const areas = areasRaw !== undefined
    ? cleanStringList(areasRaw, 'areas', { maxItems: 50 })
    : (existing?.areas || []);
  // Contact details are private: stored, admin view only.
  const contactIn = (body.contact && typeof body.contact === 'object') ? body.contact : {};
  const contactField = (camel: string, snake: string, max: number): string => {
    const raw = contactIn[camel] ?? contactIn[snake] ?? pick(camel, snake);
    return raw !== undefined ? cleanText(raw, max) : (existing?.contact?.[camel] || '');
  };
  const contact = {
    contactName: contactField('contactName', 'contact_name', 120),
    phone: contactField('phone', 'phone', 40),
    email: contactField('email', 'email', 160),
    address: contactField('address', 'address', 300),
  };
  if (contact.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact.email)) {
    throw new ApiError(400, 'contact email must be a valid email address');
  }
  const notes = pick('notes', 'notes') !== undefined
    ? cleanText(body.notes, 1000) : (existing?.notes || '');
  let active = pick('active', 'active');
  active = active === undefined ? Boolean(existing?.active) : active === true;
  const isExample = pick('isExample', 'is_example') !== undefined
    ? pick('isExample', 'is_example') === true : Boolean(existing?.isExample);
  return { name, city, areas, contact, notes, active, isExample };
}

function supplierView(id: string, s: DocData = {}, { admin = false }: { admin?: boolean } = {}): DocData {
  return {
    id, supplier_id: id,
    name: s.name || '',
    city: s.city || '',
    areas: Array.isArray(s.areas) ? s.areas : [],
    active: s.active === true,
    is_example: s.isExample === true,
    ...(s.isExample ? {
      example_note: 'Example draft supplier — the owner must add real contact details and activate it before use.',
    } : {}),
    ...(admin ? {
      contact: {
        contact_name: s.contact?.contactName || '',
        phone: s.contact?.phone || '',
        email: s.contact?.email || '',
        address: s.contact?.address || '',
      },
      notes: s.notes || '',
      created_by: s.createdBy || null,
      updated_by: s.updatedBy || null,
      created_at: toIso(s.createdAt),
      updated_at: toIso(s.updatedAt),
    } : {}),
  };
}

async function listSuppliers({ admin = false, city, search, limit, offset }: DocData = {}) {
  const snap = await fb.db.collection('materialSuppliers').limit(500).get();
  let rows = snap.docs.map((d: any) => ({ id: d.id, data: d.data() }));
  if (!admin) rows = rows.filter((r: any) => r.data.active === true);
  if (city) {
    const wanted = String(city).trim().toLowerCase();
    rows = rows.filter((r: any) => String(r.data.city || '').toLowerCase() === wanted
      || (r.data.areas || []).some((a: any) => String(a).toLowerCase() === wanted));
  }
  if (search) {
    const q = String(search).trim().toLowerCase();
    rows = rows.filter((r: any) => [r.data.name, r.data.city, ...(r.data.areas || [])]
      .some((v: any) => String(v || '').toLowerCase().includes(q)));
  }
  rows.sort((a: any, b: any) => String(a.data.name || '').localeCompare(String(b.data.name || '')));
  const total = rows.length;
  const off = Math.max(Number(offset) || 0, 0);
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return {
    suppliers: rows.slice(off, off + lim).map((r: any) => supplierView(r.id, r.data, { admin })),
    total,
  };
}

async function loadSupplier(id: string) {
  const ref = fb.db.collection('materialSuppliers').doc(String(id || ''));
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Supplier not found', 'SUPPLIER_NOT_FOUND');
  return { ref, id: ref.id, supplier: snap.data() };
}

async function createSupplier(body: DocData = {}, actorUid: string) {
  const fields = parseSupplierFields(body);
  const id = slugify(body.id || body.slug || fields.name) || crypto.randomBytes(8).toString('hex');
  const ref = fb.db.collection('materialSuppliers').doc(id);
  await fb.db.runTransaction(async (tx: any) => {
    const existing = await tx.get(ref);
    if (existing.exists) {
      throw new ApiError(409, `A supplier with id "${id}" already exists.`, 'SUPPLIER_EXISTS');
    }
    tx.set(ref, {
      ...fields, createdBy: actorUid || null, updatedBy: actorUid || null,
      createdAt: now(), updatedAt: now(),
    });
  });
  Logger.info(`Material supplier created: ${id} (active=${fields.active})`);
  const { supplier } = await loadSupplier(id);
  return supplierView(id, supplier, { admin: true });
}

async function updateSupplier(id: string, body: DocData = {}, actorUid: string) {
  const { ref, supplier } = await loadSupplier(id);
  const fields = parseSupplierFields(body, supplier);
  await ref.update({ ...fields, updatedBy: actorUid || null, updatedAt: now() });
  const { supplier: updated } = await loadSupplier(id);
  return supplierView(id, updated, { admin: true });
}

async function deleteSupplier(id: string) {
  const { ref } = await loadSupplier(id);
  const itemsSnap = await fb.db.collection('materialItems').where('supplierId', '==', id).limit(1).get();
  if (!itemsSnap.empty) {
    throw new ApiError(409,
      'This supplier still has catalogue items. Deactivate it instead, or delete/reassign its items first.',
      'SUPPLIER_HAS_ITEMS');
  }
  await ref.delete();
  Logger.info(`Material supplier deleted: ${id} (existing order snapshots are unaffected)`);
  return { id, deleted: true };
}

/* ---------------- Catalogue items ---------------- */

function parseItemFields(body: DocData = {}, existing: DocData | null = null): DocData {
  const pick = (camel: string, snake: string): any => (body[camel] !== undefined ? body[camel] : body[snake]);
  const name = pick('name', 'name') !== undefined
    ? cleanText(body.name, 160) : (existing?.name || '');
  if (!name) throw new ApiError(400, 'name is required');
  const category = pick('category', 'category') !== undefined
    ? cleanText(body.category, 80) : (existing?.category || '');
  if (!category) throw new ApiError(400, 'category is required');
  const trade = pick('trade', 'trade') !== undefined
    ? cleanText(body.trade, 80) : (existing?.trade || category);
  const unit = pick('unit', 'unit') !== undefined
    ? cleanText(body.unit, 40) : (existing?.unit || '');
  if (!unit) throw new ApiError(400, 'unit is required (e.g. bag, litre, metre, piece)');
  const description = pick('description', 'description') !== undefined
    ? cleanText(body.description, 1000) : (existing?.description || '');
  let priceKobo = parseKoboField(body, 'price_kobo', 'price', 'price')
    ?? parseKoboField(body, 'priceKobo', 'priceNaira', 'price');
  if (priceKobo === null) priceKobo = existing?.priceKobo ?? null;
  if (priceKobo === null) {
    throw new ApiError(400, 'price_kobo (or price in naira) is required', 'INVALID_AMOUNT');
  }
  if (priceKobo < 1) throw new ApiError(400, 'price must be at least 1 kobo', 'INVALID_AMOUNT');
  const supplierId = pick('supplierId', 'supplier_id') !== undefined
    ? cleanText(pick('supplierId', 'supplier_id'), 120) : (existing?.supplierId || '');
  if (!supplierId) throw new ApiError(400, 'supplier_id is required');
  let stockStatus = pick('stockStatus', 'stock_status');
  stockStatus = stockStatus !== undefined
    ? String(stockStatus).trim().toLowerCase() : (existing?.stockStatus || 'unknown');
  if (!STOCK_STATUSES.includes(stockStatus)) {
    throw new ApiError(400, `stock_status must be one of: ${STOCK_STATUSES.join(', ')}`, 'INVALID_STOCK_STATUS');
  }
  let active = pick('active', 'active');
  active = active === undefined ? Boolean(existing?.active) : active === true;
  let sortOrder = pick('sortOrder', 'sort_order');
  sortOrder = sortOrder === undefined ? (existing?.sortOrder ?? 0) : Number(sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < -10000 || sortOrder > 10000) {
    throw new ApiError(400, 'sort_order must be a whole number');
  }
  const isExample = pick('isExample', 'is_example') !== undefined
    ? pick('isExample', 'is_example') === true : Boolean(existing?.isExample);
  return {
    name, category, trade, unit, description, priceKobo, supplierId,
    stockStatus, active, sortOrder, isExample,
  };
}

function itemView(id: string, item: DocData = {}, supplier: DocData | null = null, { admin = false }: { admin?: boolean } = {}): DocData {
  return {
    id, item_id: id,
    name: item.name || '',
    category: item.category || '',
    trade: item.trade || '',
    unit: item.unit || '',
    description: item.description || '',
    price_kobo: Number(item.priceKobo || 0),
    price: nairaOf(item.priceKobo),
    supplier_id: item.supplierId || null,
    supplier_name: supplier?.name || item.supplierName || '',
    supplier_city: supplier?.city || '',
    supplier_areas: Array.isArray(supplier?.areas) ? supplier.areas : [],
    stock_status: item.stockStatus || 'unknown',
    active: item.active === true,
    sort_order: Number(item.sortOrder || 0),
    is_example: item.isExample === true,
    ...(item.isExample ? {
      example_note: 'Example draft with placeholder pricing — the owner must review the price before activating.',
    } : {}),
    ...(admin ? {
      supplier_active: supplier ? supplier.active === true : false,
      created_by: item.createdBy || null,
      updated_by: item.updatedBy || null,
      created_at: toIso(item.createdAt),
      updated_at: toIso(item.updatedAt),
    } : {}),
  };
}

async function loadSupplierMap() {
  const snap = await fb.db.collection('materialSuppliers').limit(500).get();
  const map = new Map<string, DocData>();
  snap.forEach((d: any) => map.set(d.id, d.data()));
  return map;
}

async function listItems({
  admin = false, search, category, trade, supplierId, city, stockStatus, sort, limit, offset,
}: DocData = {}) {
  const [itemsSnap, suppliers] = await Promise.all([
    fb.db.collection('materialItems').limit(1000).get(),
    loadSupplierMap(),
  ]);
  let rows = itemsSnap.docs.map((d: any) => ({ id: d.id, data: d.data() }));
  if (!admin) {
    // Public/artisan browse: active item AND active supplier only.
    rows = rows.filter((r: any) => r.data.active === true
      && suppliers.get(r.data.supplierId)?.active === true);
  }
  if (category) {
    rows = rows.filter((r: any) => String(r.data.category || '').toLowerCase()
      === String(category).trim().toLowerCase());
  }
  if (trade) {
    rows = rows.filter((r: any) => String(r.data.trade || '').toLowerCase()
      === String(trade).trim().toLowerCase());
  }
  if (supplierId) rows = rows.filter((r: any) => r.data.supplierId === String(supplierId));
  if (stockStatus) rows = rows.filter((r: any) => (r.data.stockStatus || 'unknown') === String(stockStatus));
  if (city) {
    const wanted = String(city).trim().toLowerCase();
    rows = rows.filter((r: any) => {
      const s = suppliers.get(r.data.supplierId);
      return s && (String(s.city || '').toLowerCase() === wanted
        || (s.areas || []).some((a: any) => String(a).toLowerCase() === wanted));
    });
  }
  if (search) {
    const q = String(search).trim().toLowerCase();
    rows = rows.filter((r: any) => {
      const s = suppliers.get(r.data.supplierId);
      return [r.data.name, r.data.category, r.data.trade, r.data.description, s?.name]
        .some((v: any) => String(v || '').toLowerCase().includes(q));
    });
  }
  const bySort = (a: any, b: any) => (Number(a.data.sortOrder || 0) - Number(b.data.sortOrder || 0))
    || String(a.data.name || '').localeCompare(String(b.data.name || ''));
  if (sort === 'price_asc') rows.sort((a: any, b: any) => Number(a.data.priceKobo) - Number(b.data.priceKobo) || bySort(a, b));
  else if (sort === 'price_desc') rows.sort((a: any, b: any) => Number(b.data.priceKobo) - Number(a.data.priceKobo) || bySort(a, b));
  else rows.sort(bySort);
  const total = rows.length;
  const off = Math.max(Number(offset) || 0, 0);
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return {
    items: rows.slice(off, off + lim)
      .map((r: any) => itemView(r.id, r.data, suppliers.get(r.data.supplierId) || null, { admin })),
    total,
  };
}

async function loadItem(id: string) {
  const ref = fb.db.collection('materialItems').doc(String(id || ''));
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Material item not found', 'ITEM_NOT_FOUND');
  return { ref, id: ref.id, item: snap.data() };
}

async function getItem(id: string, { admin = false }: { admin?: boolean } = {}) {
  const { item } = await loadItem(id);
  const suppliers = await loadSupplierMap();
  const supplier = suppliers.get(item.supplierId) || null;
  if (!admin && (item.active !== true || !supplier || supplier.active !== true)) {
    throw new ApiError(404, 'Material item not found', 'ITEM_NOT_FOUND');
  }
  return itemView(id, item, supplier, { admin });
}

async function createItem(body: DocData = {}, actorUid: string) {
  const fields = parseItemFields(body);
  const { supplier } = await loadSupplier(fields.supplierId);
  const id = slugify(body.id || body.slug || `${fields.name}-${fields.supplierId}`)
    || crypto.randomBytes(8).toString('hex');
  const ref = fb.db.collection('materialItems').doc(id);
  await fb.db.runTransaction(async (tx: any) => {
    const existing = await tx.get(ref);
    if (existing.exists) {
      throw new ApiError(409, `A material item with id "${id}" already exists.`, 'ITEM_EXISTS');
    }
    tx.set(ref, {
      ...fields, supplierName: supplier.name,
      createdBy: actorUid || null, updatedBy: actorUid || null,
      createdAt: now(), updatedAt: now(),
    });
  });
  Logger.info(`Material item created: ${id} (active=${fields.active})`);
  const { item } = await loadItem(id);
  return itemView(id, item, supplier, { admin: true });
}

async function updateItem(id: string, body: DocData = {}, actorUid: string) {
  const { ref, item } = await loadItem(id);
  const fields = parseItemFields(body, item);
  const { supplier } = await loadSupplier(fields.supplierId);
  await ref.update({
    ...fields, supplierName: supplier.name,
    updatedBy: actorUid || null, updatedAt: now(),
  });
  const { item: updated } = await loadItem(id);
  return itemView(id, updated, supplier, { admin: true });
}

async function deleteItem(id: string) {
  const { ref } = await loadItem(id);
  await ref.delete();
  Logger.info(`Material item deleted: ${id} (existing order snapshots are unaffected)`);
  return { id, deleted: true };
}

/**
 * Example drafts: one example supplier + common materials with PLACEHOLDER
 * prices. Always created inactive + isExample; idempotent by id (existing
 * records are never overwritten). The owner adds real contact details,
 * edits prices, then activates supplier and items.
 */
const EXAMPLE_SUPPLIER = {
  id: 'example-building-supplies',
  name: 'Example Building Supplies (draft)',
  city: 'Abuja',
  areas: ['Life Camp'],
};
const EXAMPLE_ITEMS = [
  { name: 'Cement (50kg bag)', category: 'Building', trade: 'Builders', unit: 'bag', priceKobo: 950_000, stockStatus: 'unknown', sortOrder: 10 },
  { name: 'Emulsion paint (20L bucket)', category: 'Painting', trade: 'Painters', unit: 'bucket', priceKobo: 4_500_000, stockStatus: 'unknown', sortOrder: 20 },
  { name: 'PVC pipe 110mm (length)', category: 'Plumbing', trade: 'Plumbers', unit: 'length', priceKobo: 1_800_000, stockStatus: 'unknown', sortOrder: 30 },
  { name: 'Tap mixer (basin)', category: 'Plumbing', trade: 'Plumbers', unit: 'piece', priceKobo: 2_500_000, stockStatus: 'unknown', sortOrder: 40 },
  { name: 'Copper cable 2.5mm (coil)', category: 'Electrical', trade: 'Electricians', unit: 'coil', priceKobo: 6_500_000, stockStatus: 'unknown', sortOrder: 50 },
  { name: 'Floor tiles (per sqm)', category: 'Tiling', trade: 'Tilers', unit: 'sqm', priceKobo: 1_200_000, stockStatus: 'unknown', sortOrder: 60 },
  { name: 'Plywood sheet 4x8', category: 'Carpentry', trade: 'Carpenters', unit: 'sheet', priceKobo: 3_800_000, stockStatus: 'unknown', sortOrder: 70 },
  { name: 'Roofing sheet (per sheet)', category: 'Roofing', trade: 'Roofers', unit: 'sheet', priceKobo: 2_200_000, stockStatus: 'unknown', sortOrder: 80 },
];

async function seedExamples(actorUid: string) {
  const created: string[] = [];
  const skipped: string[] = [];
  const supplierRef = fb.db.collection('materialSuppliers').doc(EXAMPLE_SUPPLIER.id);
  let supplierCreated = false;
  await fb.db.runTransaction(async (tx: any) => {
    const existing = await tx.get(supplierRef);
    if (existing.exists) return;
    tx.set(supplierRef, {
      name: EXAMPLE_SUPPLIER.name,
      city: EXAMPLE_SUPPLIER.city,
      areas: EXAMPLE_SUPPLIER.areas,
      contact: { contactName: '', phone: '', email: '', address: '' },
      notes: 'Example draft — replace with a real supplier and contact details.',
      active: false, isExample: true,
      createdBy: actorUid || null, updatedBy: actorUid || null,
      createdAt: now(), updatedAt: now(),
    });
    supplierCreated = true;
  });
  (supplierCreated ? created : skipped).push(`supplier:${EXAMPLE_SUPPLIER.id}`);
  for (const example of EXAMPLE_ITEMS) {
    const id = slugify(`${example.name}-${EXAMPLE_SUPPLIER.id}`);
    const ref = fb.db.collection('materialItems').doc(id);
    let wasCreated = false;
    await fb.db.runTransaction(async (tx: any) => {
      const existing = await tx.get(ref);
      if (existing.exists) return;
      tx.set(ref, {
        name: example.name, category: example.category, trade: example.trade,
        unit: example.unit, description: 'Example draft item with placeholder pricing.',
        priceKobo: example.priceKobo, supplierId: EXAMPLE_SUPPLIER.id,
        supplierName: EXAMPLE_SUPPLIER.name, stockStatus: example.stockStatus,
        active: false, sortOrder: example.sortOrder, isExample: true,
        createdBy: actorUid || null, updatedBy: actorUid || null,
        createdAt: now(), updatedAt: now(),
      });
      wasCreated = true;
    });
    (wasCreated ? created : skipped).push(`item:${id}`);
  }
  Logger.info(`Materials examples seeded: ${created.length} created (inactive), ${skipped.length} already present`);
  return { created, skipped, active: false };
}

/* ---------------- Orders: views + loading ---------------- */

function lineView(line: DocData = {}): DocData {
  return {
    item_id: line.itemId || null,
    custom: line.custom === true,
    name: line.name || '',
    category: line.category || '',
    trade: line.trade || '',
    unit: line.unit || '',
    quantity: Number(line.quantity || 0),
    unit_price_kobo: Number(line.unitPriceKobo || 0),
    unit_price: nairaOf(line.unitPriceKobo),
    line_total_kobo: Number(line.lineTotalKobo || 0),
    line_total: nairaOf(line.lineTotalKobo),
    supplier_id: line.supplierId || null,
    supplier_name: line.supplierName || '',
    stock_status: line.stockStatus || null,
  };
}

function payoutView(p: DocData = {}): DocData {
  return {
    id: p.id,
    kind: p.kind,
    amount_kobo: Number(p.amountKobo || 0),
    amount: nairaOf(p.amountKobo),
    reference: p.reference || '',
    paid_at: toIso(p.paidAt),
    note: p.note || '',
    supplier_id: p.supplierId || null,
    supplier_name: p.supplierName || '',
    recorded_by: p.recordedBy || null,
    recorded_at: toIso(p.recordedAt),
    method: 'manual_transfer_recorded_by_admin',
  };
}

function orderView(id: string, o: DocData = {}, { viewerRole = null, admin = false }: { viewerRole?: string | null; admin?: boolean } = {}): DocData {
  const payouts = Array.isArray(o.payouts) ? o.payouts : [];
  const supplierPaidKobo = payouts.filter((p: any) => p.kind === 'supplier')
    .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
  const markupPaidKobo = payouts.filter((p: any) => p.kind === 'markup')
    .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
  const showCode = (viewerRole === 'client' || admin)
    && PAID_STATUSES.includes(o.status) && o.status !== 'delivered';
  return {
    id, order_id: id,
    job_id: o.jobId || null,
    client_id: o.clientId || null,
    artisan_id: o.artisanId || null,
    status: o.status || 'pending_approval',
    lines: (Array.isArray(o.lines) ? o.lines : []).map(lineView),
    subtotal_kobo: Number(o.subtotalKobo || 0),
    subtotal: nairaOf(o.subtotalKobo),
    delivery_fee_kobo: Number(o.deliveryFeeKobo || 0),
    delivery_fee: nairaOf(o.deliveryFeeKobo),
    markup_kobo: Number(o.markupKobo || 0),
    markup: nairaOf(o.markupKobo),
    markup_note: Number(o.markupKobo || 0) > 0
      ? 'Artisan markup, shown before approval and paid to the artisan only after delivery is confirmed.'
      : 'No artisan markup on this order.',
    supplier_payable_kobo: Number(o.supplierPayableKobo || 0),
    supplier_payable: nairaOf(o.supplierPayableKobo),
    total_kobo: Number(o.totalKobo || 0),
    total: nairaOf(o.totalKobo),
    currency: 'NGN',
    delivery_address: o.deliveryAddress || '',
    notes: o.notes || '',
    expires_at: toIso(o.expiresAt),
    approved_at: toIso(o.approvedAt),
    paid_at: toIso(o.paidAt),
    payment_reference: o.paymentReference || null,
    wallet_applied_kobo: Number(o.walletAppliedKobo || 0),
    cash_due_kobo: o.cashDueKobo === undefined || o.cashDueKobo === null ? null : Number(o.cashDueKobo),
    cash_paid_kobo: Number(o.cashPaidKobo || 0),
    funding_source: o.fundingSource || null,
    promo_applicable: false,
    escrow_note: 'Materials money is held in a separate materials escrow, apart from the job escrow. Promo codes do not apply; wallet credit can be used.',
    supplier_contact_note: 'Artiva admin contacts the supplier manually outside the app; there is no automatic supplier notification or payment.',
    supplier_contacted_at: toIso(o.supplierContactedAt),
    preparing_at: toIso(o.preparingAt),
    out_for_delivery_at: toIso(o.outForDeliveryAt),
    delivered_at: toIso(o.deliveredAt),
    delivery_confirmed_by: o.deliveryConfirmedBy || null,
    delivery_confirmation_method: o.deliveryConfirmationMethod || null,
    completed_at: toIso(o.completedAt),
    rejected_at: toIso(o.rejectedAt),
    rejection_reason: o.rejectionReason || null,
    cancelled_at: toIso(o.cancelledAt),
    cancel_reason: o.cancelReason || null,
    refund_kobo: Number(o.refundKobo || 0),
    refund_cash_kobo: Number(o.refundCashKobo || 0),
    refund_wallet_kobo: Number(o.refundWalletKobo || 0),
    refunded_at: toIso(o.refundedAt),
    retained_kobo: Number(o.retainedKobo || 0),
    payouts: payouts.map(payoutView),
    supplier_paid_kobo: supplierPaidKobo,
    markup_paid_kobo: markupPaidKobo,
    timeline: (Array.isArray(o.timeline) ? o.timeline : []).map((e: any) => ({
      status: e.status, at: toIso(e.at), by: e.by || null, note: e.note || '',
    })),
    ...(showCode ? {
      delivery_code: deliveryCodeFor(id),
      delivery_code_note: 'Give this code to the person delivering only when the materials arrive. It confirms delivery.',
    } : {}),
    ...(admin ? {
      delivery_proof_url: o.deliveryProofPath
        ? signFilePath(`/api/admin/materials/orders/${id}/delivery-proof`) : null,
      refund_error: o.refundError || null,
      created_by: o.createdBy || null,
    } : {}),
    created_at: toIso(o.createdAt),
    updated_at: toIso(o.updatedAt),
  };
}

async function loadOrder(id: string) {
  const ref = fb.db.collection('materialsOrders').doc(String(id || ''));
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Materials order not found', 'ORDER_NOT_FOUND');
  return { ref, id: ref.id, order: snap.data() };
}

function orderRole(order: DocData, uid: string) {
  if (order.clientId === uid) return 'client';
  if (order.artisanId === uid) return 'artisan';
  return null;
}

function assertOrderAccess(order: DocData, uid: string, isAdmin: boolean) {
  const role = orderRole(order, uid);
  if (!role && !isAdmin) {
    throw new ApiError(403, 'You are not a participant in this materials order.', 'PERMISSION_DENIED');
  }
  return role;
}

function timelineEntry(status: string, by: string | null, note: string) {
  return { status, at: new Date().toISOString(), by: by || null, note: cleanText(note, 500) };
}

/**
 * Lazy expiry: an unapproved order past its deadline, or an approved but
 * unpaid checkout past its hold, expires (releasing any wallet reservation).
 * Returns the (possibly updated) order data.
 */
async function expireOrderIfDue(id: string, order: DocData, at: Date = new Date()) {
  if (!['pending_approval', 'awaiting_payment'].includes(order.status)) return order;
  const deadline = order.status === 'awaiting_payment'
    ? toDate(order.checkoutExpiresAt) : toDate(order.expiresAt);
  if (!deadline || deadline > at) return order;
  const ref = fb.db.collection('materialsOrders').doc(id);
  let transitioned = false;
  let current = order;
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    current = snap.data();
    if (!['pending_approval', 'awaiting_payment'].includes(current.status)) return;
    const dl = current.status === 'awaiting_payment'
      ? toDate(current.checkoutExpiresAt) : toDate(current.expiresAt);
    if (!dl || dl > at) return;
    tx.update(ref, {
      status: 'expired', expiredAt: now(), updatedAt: now(),
      timeline: [...(current.timeline || []),
        timelineEntry('expired', null, 'Order expired before payment.')],
    });
    if (current.paymentReference) {
      tx.update(fb.db.collection('materialsPayments').doc(current.paymentReference), {
        status: 'expired', escrowStatus: 'expired', updatedAt: now(),
      });
    }
    transitioned = true;
    current = { ...current, status: 'expired' };
  }).catch(() => {});
  if (transitioned) {
    if (order.paymentReference) {
      await WalletService.releaseReservation(order.paymentReference, 'expired').catch(() => {});
    }
    await notifyOrder(current, 'materials_order_expired',
      'A materials order expired before it was paid. No money was taken.',
      [current.clientId, current.artisanId]);
  }
  return current;
}

async function loadOrderFresh(id: string) {
  const loaded = await loadOrder(id);
  const order = await expireOrderIfDue(loaded.id, loaded.order);
  return { ...loaded, order };
}

/* ---------------- Proforma conflict guard ---------------- */

/**
 * One materials path per job. Called from proforma submit/approve: blocks
 * when a materials order is active or was paid (and not fully refunded),
 * so materials paid through an order can never also be disbursed from the
 * job escrow via proforma.
 */
async function assertNoMaterialsConflict(jobId: string) {
  const snap = await fb.db.collection('materialsOrders').where('jobId', '==', jobId).limit(100).get();
  const blocking = snap.docs.map((d: any) => d.data()).find((o: any) => (
    ['pending_approval', 'awaiting_payment', ...PAID_STATUSES, 'refunding', 'completed', 'partially_refunded']
      .includes(o.status)
  ));
  if (blocking) {
    throw new ApiError(409,
      'This job already has a materials order. Materials for a job go through either a materials order or a proforma, never both, so the same materials cannot be paid for twice.',
      'MATERIALS_ORDER_EXISTS');
  }
}

async function assertNoProformaConflict(jobId: string) {
  const snap = await fb.db.collection('proformas').where('jobId', '==', jobId).limit(100).get();
  const blocking = snap.docs.map((d: any) => d.data()).find((p: any) => (
    ['pending', 'processing', 'approved'].includes(p.status)
  ));
  if (blocking) {
    throw new ApiError(409,
      'This job already has a proforma for materials. Materials for a job go through either a proforma or a materials order, never both, so the same materials cannot be paid for twice.',
      'PROFORMA_EXISTS');
  }
}

/* ---------------- Order creation ---------------- */

function parseQuantity(raw: any, index: number) {
  const qty = Number(raw);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) {
    throw new ApiError(400, `items[${index}].quantity must be a number between 0 and 10000`, 'INVALID_QUANTITY');
  }
  // At most 3 decimal places (e.g. 2.5 sqm, 0.125 tonne).
  if (Math.abs(qty * 1000 - Math.round(qty * 1000)) > 1e-9) {
    throw new ApiError(400, `items[${index}].quantity can have at most 3 decimal places`, 'INVALID_QUANTITY');
  }
  return qty;
}

async function createOrder(artisanUid: string, body: DocData = {}) {
  const jobId = cleanText(body.job_id || body.jobId, 200);
  if (!jobId) throw new ApiError(400, 'job_id is required');
  const rawItems = body.items || body.lines;
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
    throw new ApiError(400, 'items must be an array of 1 to 50 lines');
  }
  const { job } = await loadJob(jobId);
  if (job.artisanId !== artisanUid) {
    throw new ApiError(403, 'Only the assigned artisan can build a materials order for this job.', 'PERMISSION_DENIED');
  }
  if (!ACTIVE_JOB_STATUSES.includes(job.status)
    || !FUNDED_ESCROW_STATES.includes(job.escrowStatus || job.escrow_status)) {
    throw new ApiError(409,
      `Materials orders need a funded, active job (matched or in progress with payment held). This job is ${job.status}/${job.escrowStatus || job.escrow_status || 'unfunded'}.`,
      'JOB_NOT_ACTIVE_FUNDED');
  }
  assertNotDisputeFrozen(job, 'creating a materials order');
  await assertNoProformaConflict(jobId);
  // One open (unpaid) materials order per job at a time.
  const existingSnap = await fb.db.collection('materialsOrders').where('jobId', '==', jobId).limit(100).get();
  for (const doc of existingSnap.docs) {
    const existing = await expireOrderIfDue(doc.id, doc.data());
    if (['pending_approval', 'awaiting_payment'].includes(existing.status)) {
      throw new ApiError(409,
        'This job already has a materials order awaiting client approval/payment. Cancel or let it expire before creating another.',
        'ORDER_ALREADY_OPEN');
    }
  }

  const suppliers = await loadSupplierMap();
  const lines: DocData[] = [];
  const catalogueByItem = new Map<string, DocData>();
  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i] || {};
    const quantity = parseQuantity(raw.quantity ?? raw.qty ?? 1, i);
    const itemId = cleanText(raw.item_id || raw.itemId, 200);
    if (itemId && raw.custom !== true) {
      const { item } = await loadItem(itemId);
      const supplier = suppliers.get(item.supplierId);
      if (item.active !== true || !supplier || supplier.active !== true) {
        throw new ApiError(409, `"${item.name}" is not currently available to order.`, 'ITEM_UNAVAILABLE');
      }
      if (item.stockStatus === 'out_of_stock') {
        throw new ApiError(409, `"${item.name}" is marked out of stock and cannot be ordered.`, 'ITEM_OUT_OF_STOCK');
      }
      if (catalogueByItem.has(itemId)) {
        const line = catalogueByItem.get(itemId) as DocData;
        line.quantity = Math.round((line.quantity + quantity) * 1000) / 1000;
        line.lineTotalKobo = Math.round(line.unitPriceKobo * line.quantity);
      } else {
        const line = {
          itemId, custom: false,
          name: item.name, category: item.category, trade: item.trade, unit: item.unit,
          quantity, unitPriceKobo: Number(item.priceKobo),
          lineTotalKobo: Math.round(Number(item.priceKobo) * quantity),
          supplierId: item.supplierId, supplierName: supplier.name,
          stockStatus: item.stockStatus || 'unknown',
        };
        catalogueByItem.set(itemId, line);
        lines.push(line);
      }
    } else {
      // Custom line: quoted price + named supplier, marked custom.
      const name = cleanText(raw.name, 160);
      const supplierName = cleanText(raw.supplier_name || raw.supplierName, 140);
      const unit = cleanText(raw.unit, 40) || 'piece';
      if (!name) throw new ApiError(400, `items[${i}].name is required for a custom item`);
      if (!supplierName) {
        throw new ApiError(400, `items[${i}].supplier_name is required for a custom item`, 'SUPPLIER_NAME_REQUIRED');
      }
      const unitPriceKobo = parseKoboField(raw, 'unit_price_kobo', 'unit_price', `items[${i}] unit price`, { required: true, min: 1 })
        ?? parseKoboField(raw, 'unitPriceKobo', 'unitPrice', `items[${i}] unit price`, { required: true, min: 1 });
      lines.push({
        itemId: null, custom: true,
        name, category: cleanText(raw.category, 80), trade: cleanText(raw.trade, 80), unit,
        quantity, unitPriceKobo: unitPriceKobo as number,
        lineTotalKobo: Math.round((unitPriceKobo as number) * quantity),
        supplierId: null, supplierName, stockStatus: null,
      });
    }
  }

  const subtotalKobo = lines.reduce((s: number, l: any) => s + l.lineTotalKobo, 0);
  if (subtotalKobo < 1 || subtotalKobo > MAX_PRICE_KOBO) {
    throw new ApiError(400, 'Order subtotal is outside the supported range', 'INVALID_AMOUNT');
  }
  const markupKobo = parseKoboField(body, 'markup_kobo', 'markup', 'markup', { min: 0 }) ?? 0;
  const markupCap = Math.floor((subtotalKobo * MARKUP_MAX_PERCENT) / 100);
  if (markupKobo > markupCap) {
    throw new ApiError(400,
      `Markup cannot exceed ${MARKUP_MAX_PERCENT}% of the materials subtotal (${markupCap} kobo).`,
      'MARKUP_TOO_HIGH');
  }
  const deliveryFeeKobo = parseKoboField(body, 'delivery_fee_kobo', 'delivery_fee', 'delivery fee', { min: 0 }) ?? 0;
  if (deliveryFeeKobo > MAX_DELIVERY_FEE_KOBO) {
    throw new ApiError(400, 'Delivery fee exceeds the maximum supported amount', 'INVALID_AMOUNT');
  }
  const supplierPayableKobo = subtotalKobo + deliveryFeeKobo;
  const totalKobo = supplierPayableKobo + markupKobo;
  if (totalKobo > MAX_PRICE_KOBO) {
    throw new ApiError(400, 'Order total exceeds the maximum supported amount', 'INVALID_AMOUNT');
  }

  const jobAddress = locationText(job.location_details || job.location);
  const deliveryAddress = jobAddress || cleanText(body.delivery_address || body.deliveryAddress, 400);
  if (!deliveryAddress) {
    throw new ApiError(400, 'This job has no location on file; delivery_address is required.', 'DELIVERY_ADDRESS_REQUIRED');
  }

  const orderRef = fb.db.collection('materialsOrders').doc(crypto.randomBytes(12).toString('hex'));
  const expiresAt = new Date(Date.now() + orderExpiryHours() * HOUR_MS).toISOString();
  const data = {
    jobId, clientId: job.clientId, artisanId: artisanUid,
    status: 'pending_approval',
    lines, subtotalKobo, deliveryFeeKobo, markupKobo, supplierPayableKobo, totalKobo,
    deliveryAddress,
    notes: cleanText(body.notes, 1000),
    expiresAt,
    paymentReference: null, walletAppliedKobo: 0, cashDueKobo: null, cashPaidKobo: 0,
    fundingSource: null, payouts: [],
    refundKobo: 0, refundCashKobo: 0, refundWalletKobo: 0, retainedKobo: 0,
    timeline: [timelineEntry('pending_approval', artisanUid, 'Materials order created by the artisan; awaiting client approval and payment.')],
    createdBy: artisanUid,
    createdAt: now(), updatedAt: now(),
  };
  await orderRef.set(data);
  await notifyOrder({ id: orderRef.id, ...data }, 'materials_order_created',
    `Your artisan built a materials order of ₦${nairaOf(totalKobo).toLocaleString('en-NG')} for your job. Review and approve it to pay into the separate materials escrow.`,
    [job.clientId]);
  await analytics('materials_order_created', artisanUid, { jobId, orderId: orderRef.id, totalKobo });
  Logger.info(`Materials order ${orderRef.id} created for job ${jobId} (${totalKobo} kobo)`);
  return orderView(orderRef.id, data, { viewerRole: 'artisan' });
}

async function listOrdersForUser(uid: string, { jobId, status, limit, offset }: DocData = {}) {
  const snap = await fb.db.collection('materialsOrders').limit(1000).get();
  let rows: Array<{ id: string; data: DocData }> = [];
  for (const doc of snap.docs) {
    const data = doc.data();
    if (data.clientId !== uid && data.artisanId !== uid) continue;
    rows.push({ id: doc.id, data: await expireOrderIfDue(doc.id, data) });
  }
  if (jobId) rows = rows.filter((r: any) => r.data.jobId === jobId);
  if (status) rows = rows.filter((r: any) => r.data.status === status);
  rows.sort((a: any, b: any) => String(toIso(b.data.createdAt) || '').localeCompare(String(toIso(a.data.createdAt) || '')));
  const total = rows.length;
  const off = Math.max(Number(offset) || 0, 0);
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return {
    orders: rows.slice(off, off + lim)
      .map((r) => orderView(r.id, r.data, { viewerRole: orderRole(r.data, uid) })),
    total,
  };
}

async function listOrdersForJob(jobId: string, uid: string, isAdmin: boolean) {
  const { job } = await loadJob(jobId);
  if (job.clientId !== uid && job.artisanId !== uid && !isAdmin) {
    throw new ApiError(403, 'You are not a participant in this job.', 'PERMISSION_DENIED');
  }
  const snap = await fb.db.collection('materialsOrders').where('jobId', '==', jobId).limit(100).get();
  const rows: Array<{ id: string; data: DocData }> = [];
  for (const doc of snap.docs) {
    rows.push({ id: doc.id, data: await expireOrderIfDue(doc.id, doc.data()) });
  }
  rows.sort((a: any, b: any) => String(toIso(b.data.createdAt) || '').localeCompare(String(toIso(a.data.createdAt) || '')));
  return rows.map((r) => orderView(r.id, r.data, {
    viewerRole: orderRole(r.data, uid), admin: isAdmin,
  }));
}

async function getOrder(id: string, uid: string, isAdmin: boolean) {
  const { order } = await loadOrderFresh(id);
  const role = assertOrderAccess(order, uid, isAdmin);
  return orderView(id, order, { viewerRole: role, admin: isAdmin });
}

/* ---------------- Client approve + pay (separate materials escrow) ---------------- */

/**
 * Atomically fund the materials escrow: wallet reservation debit + payment
 * and order PAID in one transaction. Idempotent on replay; a replay after
 * refund/cancel can never resurrect the order.
 */
async function confirmFunded(reference: string, { cashPaidKobo, paystackTransactionId = null, validateCashKobo = null }: { cashPaidKobo: number; paystackTransactionId?: any; validateCashKobo?: number | null }) {
  const payRef = fb.db.collection('materialsPayments').doc(reference);
  let transitioned = false;
  let result: DocData = {};
  await fb.db.runTransaction(async (tx: any) => {
    const paySnap = await tx.get(payRef);
    if (!paySnap.exists) throw new ApiError(404, 'Materials payment reference not found', 'PAYMENT_NOT_FOUND');
    const payment = { reference, ...paySnap.data() };
    if (validateCashKobo !== null && validateCashKobo !== Number(payment.cashDueKobo)) {
      throw new ApiError(400, 'Paid amount does not match the stored amount.', 'AMOUNT_MISMATCH');
    }
    const orderRef = fb.db.collection('materialsOrders').doc(payment.orderId);
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) throw new ApiError(404, 'Materials order not found', 'ORDER_NOT_FOUND');
    const order = orderSnap.data();
    if (payment.status === 'paid' && PAID_STATUSES.concat(['completed']).includes(order.status)) {
      result = { payment, order, alreadyPaid: true };
      return;
    }
    if (payment.status !== 'pending' || order.status !== 'awaiting_payment'
      || order.paymentReference !== reference) {
      throw new ApiError(409,
        `Materials payment is ${payment.status} and the order is ${order.status}; it cannot be marked paid.`,
        'PAYMENT_NOT_PAYABLE');
    }
    const walletReservation = Number(payment.walletAppliedKobo) > 0
      ? await WalletService.loadReservationForTx(tx, reference)
      : null;
    if (Number(payment.walletAppliedKobo) > 0 && !walletReservation) {
      throw new ApiError(409, 'Wallet reservation is missing; this checkout cannot be funded from wallet.', 'WALLET_RESERVATION_MISSING');
    }
    WalletService.applyConfirmInTx(tx, walletReservation, reference);
    tx.update(payRef, {
      status: 'paid', escrowStatus: 'HELD', cashPaidKobo,
      paystackTransactionId: paystackTransactionId || null,
      paidAt: now(), updatedAt: now(),
    });
    tx.update(orderRef, {
      status: 'paid', cashPaidKobo, paidAt: now(), updatedAt: now(),
      timeline: [...(order.timeline || []),
        timelineEntry('paid', payment.clientId, 'Client approved and paid into the separate materials escrow.')],
    });
    transitioned = true;
    result = {
      payment: { ...payment, status: 'paid', escrowStatus: 'HELD', cashPaidKobo },
      order: { ...order, status: 'paid', cashPaidKobo },
      alreadyPaid: false,
    };
  });
  if (transitioned) {
    const { order } = result;
    await notifyOrder({ id: result.payment.orderId, ...order }, 'materials_order_paid',
      `Materials order paid: ₦${nairaOf(order.totalKobo).toLocaleString('en-NG')} is held in the separate materials escrow. Artiva admin will contact the supplier manually to arrange fulfilment.`,
      [order.artisanId, order.clientId, process.env.ADMIN_UID]);
    await analytics('materials_order_paid', order.clientId, {
      jobId: order.jobId, orderId: result.payment.orderId, totalKobo: order.totalKobo,
    });
    Logger.info(`Materials escrow HELD for order ${result.payment.orderId}, ref ${reference}`);
  }
  return result;
}

async function approveAndPay(orderId: string, clientUid: string, body: DocData = {}) {
  if (body.promo_code || body.promoCode) {
    throw new ApiError(400,
      'Promo codes do not apply to materials orders. Wallet credit can be used.',
      'PROMO_NOT_APPLICABLE');
  }
  const { order: loaded } = await loadOrderFresh(orderId);
  if (loaded.artisanId === clientUid) {
    throw new ApiError(403, 'The artisan cannot approve their own materials order. Only the client can approve and pay.', 'SELF_APPROVAL_BLOCKED');
  }
  if (loaded.clientId !== clientUid) {
    throw new ApiError(403, 'Only the client can approve and pay for this materials order.', 'PERMISSION_DENIED');
  }
  if (!['pending_approval', 'awaiting_payment'].includes(loaded.status)) {
    throw new ApiError(409, `Materials order is ${loaded.status}; it cannot be approved or paid.`, 'ORDER_NOT_PAYABLE');
  }
  const { job } = await loadJob(loaded.jobId);
  assertNotDisputeFrozen(job, 'paying for materials');
  if (!ACTIVE_JOB_STATUSES.includes(job.status)) {
    throw new ApiError(409, `Job is ${job.status}; materials can no longer be paid for.`, 'JOB_NOT_ACTIVE_FUNDED');
  }

  return withLocks([walletLockKey(clientUid)], async () => {
    // Re-read inside the lock; a concurrent checkout may have superseded.
    const { order } = await loadOrderFresh(orderId);
    if (!['pending_approval', 'awaiting_payment'].includes(order.status)) {
      throw new ApiError(409, `Materials order is ${order.status}; it cannot be approved or paid.`, 'ORDER_NOT_PAYABLE');
    }
    const totalKobo = Number(order.totalKobo);
    let walletAppliedKobo = 0;
    const walletRaw = body.wallet_amount_kobo ?? body.walletAmountKobo;
    if (walletRaw !== undefined && walletRaw !== null) {
      if (!Number.isInteger(Number(walletRaw)) || Number(walletRaw) < 0) {
        throw new ApiError(400, 'wallet_amount_kobo must be a non-negative integer.', 'INVALID_AMOUNT');
      }
      walletAppliedKobo = Number(walletRaw);
      if (walletAppliedKobo > totalKobo) {
        throw new ApiError(400, 'Wallet amount exceeds the materials order total.', 'WALLET_EXCEEDS_DUE', {
          due_kobo: totalKobo,
        });
      }
      const wallet = await WalletService.getWallet(clientUid);
      if (walletAppliedKobo > wallet.available_kobo) {
        throw new ApiError(409, 'Insufficient wallet balance for the requested amount.', 'WALLET_INSUFFICIENT', {
          available_kobo: wallet.available_kobo, requested_kobo: walletAppliedKobo,
        });
      }
    } else if (body.use_wallet ?? body.useWallet) {
      const wallet = await WalletService.getWallet(clientUid);
      walletAppliedKobo = Math.min(wallet.available_kobo, totalKobo);
    }
    const cashDueKobo = totalKobo - walletAppliedKobo;
    let email = cleanText(body.email, 160);
    if (cashDueKobo > 0 && !email) {
      const userSnap = await fb.db.collection('users').doc(clientUid).get();
      email = userSnap.exists ? cleanText(userSnap.data().email, 160) : '';
    }
    if (cashDueKobo > 0 && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new ApiError(400, 'An email address is required for the payment receipt.', 'EMAIL_REQUIRED');
    }

    const reference = `materials_${crypto.randomBytes(16).toString('hex')}`;
    const holdMinutes = WalletService.checkoutHoldMinutes();
    const checkoutExpiresAt = new Date(Date.now() + holdMinutes * 60 * 1000).toISOString();
    const fundingSource = cashDueKobo > 0
      ? (walletAppliedKobo > 0 ? 'mixed' : 'paystack')
      : 'wallet';

    // Supersede an earlier unpaid checkout for this order.
    const priorReference = order.status === 'awaiting_payment' ? order.paymentReference : null;
    const orderRef = fb.db.collection('materialsOrders').doc(orderId);
    const payRef = fb.db.collection('materialsPayments').doc(reference);
    const batch = fb.db.batch();
    if (priorReference) {
      batch.update(fb.db.collection('materialsPayments').doc(priorReference), {
        status: 'superseded', escrowStatus: 'superseded', updatedAt: now(),
      });
    }
    batch.set(payRef, {
      reference, orderId, jobId: order.jobId,
      clientId: clientUid, artisanId: order.artisanId,
      totalKobo, walletAppliedKobo, cashDueKobo, cashPaidKobo: 0,
      fundingSource, checkoutExpiresAt,
      status: 'pending', escrowStatus: 'pending',
      createdAt: now(), updatedAt: now(),
    });
    batch.update(orderRef, {
      status: 'awaiting_payment',
      approvedAt: order.approvedAt || now(),
      approvedBy: clientUid,
      paymentReference: reference,
      walletAppliedKobo, cashDueKobo, cashPaidKobo: 0, fundingSource,
      checkoutExpiresAt,
      timeline: [...(order.timeline || []),
        timelineEntry('awaiting_payment', clientUid, 'Client approved the materials order; payment checkout started.')],
      updatedAt: now(),
    });
    await batch.commit();
    if (priorReference) {
      await WalletService.releaseReservation(priorReference, 'superseded').catch(() => {});
    }

    const failCheckout = async (err: any) => {
      await WalletService.releaseReservation(reference, 'checkout_failed').catch(() => {});
      await Promise.all([
        payRef.update({ status: 'failed', escrowStatus: 'failed', updatedAt: now() }),
        orderRef.update({
          status: 'pending_approval', paymentReference: null,
          walletAppliedKobo: 0, cashDueKobo: null, fundingSource: null,
          checkoutExpiresAt: null, updatedAt: now(),
        }),
      ]).catch(() => {});
      throw err;
    };

    if (walletAppliedKobo > 0) {
      try {
        await WalletService.reserveForCheckout({
          uid: clientUid, amountKobo: walletAppliedKobo,
          paymentReference: reference, jobId: order.jobId,
        });
      } catch (err: any) {
        return failCheckout(err);
      }
    }

    if (cashDueKobo === 0) {
      try {
        const funded = await confirmFunded(reference, { cashPaidKobo: 0, validateCashKobo: 0 });
        const { order: paidOrder } = await loadOrder(orderId);
        return {
          funded: true, reference, authorization_url: null, access_code: null,
          order: orderView(orderId, paidOrder, { viewerRole: 'client' }),
          escrow_status: (funded as DocData).payment.escrowStatus,
        };
      } catch (err: any) {
        return failCheckout(err);
      }
    }

    let paystackData;
    try {
      const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
      paystackData = await PaystackService.initializePayment({
        email,
        amountInKobo: cashDueKobo,
        reference,
        metadata: {
          kind: 'materials_order', materialsOrderId: orderId,
          jobId: order.jobId, clientId: clientUid, artisanId: order.artisanId,
        },
        callbackUrl: frontend ? `${frontend}/?materials_reference=${reference}` : undefined,
      });
    } catch (err: any) {
      return failCheckout(err);
    }
    const { order: awaiting } = await loadOrder(orderId);
    return {
      funded: false, reference,
      authorization_url: paystackData.authorization_url,
      access_code: paystackData.access_code,
      order: orderView(orderId, awaiting, { viewerRole: 'client' }),
    };
  });
}

async function markPaymentPaid(reference: string, paystackTx: DocData) {
  if (!paystackTx || paystackTx.status !== 'success') {
    throw new ApiError(400, 'Paystack transaction is not successful.', 'PAYMENT_NOT_SUCCESSFUL');
  }
  if (paystackTx.currency !== 'NGN') {
    throw new ApiError(400, `Unexpected currency ${paystackTx.currency}`, 'CURRENCY_MISMATCH');
  }
  const paySnap = await fb.db.collection('materialsPayments').doc(reference).get();
  if (!paySnap.exists) throw new ApiError(404, 'Materials payment reference not found', 'PAYMENT_NOT_FOUND');
  const payment = paySnap.data();
  const paidKobo = Math.round(Number(paystackTx.amount));
  return withLocks([walletLockKey(payment.clientId)], () => confirmFunded(reference, {
    cashPaidKobo: paidKobo,
    paystackTransactionId: paystackTx.id || null,
    validateCashKobo: paidKobo,
  }));
}

/** Webhook entry: returns {handled} so the shared Paystack webhook can route. */
async function handleWebhookEvent(event: DocData) {
  const reference = event?.data?.reference;
  if (event?.event !== 'charge.success' || !reference) return { handled: false };
  const isMaterials = String(reference).startsWith('materials_')
    || event.data?.metadata?.kind === 'materials_order';
  if (!isMaterials) return { handled: false };
  const result = await markPaymentPaid(reference, event.data);
  return {
    handled: true, processed: true,
    materials_order_id: result.payment.orderId,
    already_paid: result.alreadyPaid === true,
  };
}

async function verifyPayment(reference: string, uid: string, isAdmin: boolean) {
  const paySnap = await fb.db.collection('materialsPayments').doc(String(reference || '')).get();
  if (!paySnap.exists) throw new ApiError(404, 'Materials payment reference not found', 'PAYMENT_NOT_FOUND');
  const payment = paySnap.data();
  if (payment.clientId !== uid && payment.artisanId !== uid && !isAdmin) {
    throw new ApiError(403, 'You do not have access to this payment.', 'PERMISSION_DENIED');
  }
  if (Number(payment.cashDueKobo) === 0) {
    const result = await withLocks([walletLockKey(payment.clientId)],
      () => confirmFunded(reference, { cashPaidKobo: 0, validateCashKobo: 0 }));
    const { order } = await loadOrder(payment.orderId);
    return {
      status: 'success', reference, amount_kobo: 0,
      escrow_status: result.payment.escrowStatus,
      order: orderView(payment.orderId, order, { viewerRole: orderRole(order, uid), admin: isAdmin }),
    };
  }
  const paystackData = await PaystackService.verifyTransaction(reference);
  let escrowStatus = payment.escrowStatus;
  if (paystackData.status === 'success') {
    const result = await markPaymentPaid(reference, paystackData);
    escrowStatus = result.payment.escrowStatus;
  }
  const { order } = await loadOrder(payment.orderId);
  return {
    status: paystackData.status, reference,
    amount_kobo: Math.round(Number(paystackData.amount || 0)),
    currency: paystackData.currency,
    escrow_status: escrowStatus,
    order: orderView(payment.orderId, order, { viewerRole: orderRole(order, uid), admin: isAdmin }),
  };
}

async function rejectOrder(orderId: string, clientUid: string, body: DocData = {}) {
  const { ref, order } = await loadOrderFresh(orderId);
  if (order.artisanId === clientUid && order.clientId !== clientUid) {
    throw new ApiError(403, 'Only the client can reject this materials order.', 'PERMISSION_DENIED');
  }
  if (order.clientId !== clientUid) {
    throw new ApiError(403, 'Only the client can reject this materials order.', 'PERMISSION_DENIED');
  }
  if (!['pending_approval', 'awaiting_payment'].includes(order.status)) {
    throw new ApiError(409, `Materials order is ${order.status}; it cannot be rejected. Cancel it instead if eligible.`, 'ORDER_NOT_REJECTABLE');
  }
  const reason = cleanText(body.reason, 500) || 'Rejected by client';
  const priorReference = order.status === 'awaiting_payment' ? order.paymentReference : null;
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const current = snap.data();
    if (!['pending_approval', 'awaiting_payment'].includes(current.status)) {
      throw new ApiError(409, `Materials order is ${current.status}; it cannot be rejected.`, 'ORDER_NOT_REJECTABLE');
    }
    tx.update(ref, {
      status: 'rejected', rejectedAt: now(), rejectionReason: reason, updatedAt: now(),
      timeline: [...(current.timeline || []), timelineEntry('rejected', clientUid, reason)],
    });
    if (priorReference) {
      tx.update(fb.db.collection('materialsPayments').doc(priorReference), {
        status: 'cancelled', escrowStatus: 'cancelled', updatedAt: now(),
      });
    }
  });
  if (priorReference) {
    await WalletService.releaseReservation(priorReference, 'rejected').catch(() => {});
  }
  const { order: updated } = await loadOrder(orderId);
  await notifyOrder({ id: orderId, ...updated }, 'materials_order_rejected',
    `The client rejected the materials order: ${reason}`, [updated.artisanId]);
  return orderView(orderId, updated, { viewerRole: 'client' });
}

/* ---------------- Fulfilment (admin-managed, supplier contacted manually) ---------------- */

async function advanceOrder(orderId: string, adminUid: string, body: DocData = {}) {
  const to = cleanText(body.to || body.status, 40).toLowerCase();
  const { ref, order } = await loadOrderFresh(orderId);
  const { job } = await loadJob(order.jobId);
  assertNotDisputeFrozen(job, 'advancing materials fulfilment');
  const note = cleanText(body.note, 500);
  const transitions: Record<string, { from: string[]; stamp: string }> = {
    preparing: { from: ['paid'], stamp: 'preparingAt' },
    out_for_delivery: { from: ['preparing'], stamp: 'outForDeliveryAt' },
    completed: { from: ['delivered'], stamp: 'completedAt' },
  };
  const rule = transitions[to];
  if (!rule) {
    throw new ApiError(400, 'to must be one of: preparing, out_for_delivery, completed (delivery is confirmed with the delivery code or proof).', 'INVALID_TRANSITION');
  }
  if (!rule.from.includes(order.status)) {
    throw new ApiError(409, `Materials order is ${order.status}; it cannot move to ${to}.`, 'INVALID_TRANSITION');
  }
  if (to === 'preparing' && body.supplier_contacted !== true && body.supplierContacted !== true) {
    throw new ApiError(400,
      'Confirm supplier_contacted: true — Artiva has no supplier integration, so an admin must contact the supplier manually before marking the order preparing.',
      'SUPPLIER_CONTACT_REQUIRED');
  }
  if (to === 'completed') {
    const payouts = Array.isArray(order.payouts) ? order.payouts : [];
    const supplierPaid = payouts.filter((p: any) => p.kind === 'supplier')
      .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
    const markupPaid = payouts.filter((p: any) => p.kind === 'markup')
      .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
    if (supplierPaid < Number(order.supplierPayableKobo)) {
      throw new ApiError(409,
        `Record the manual supplier payout first (${supplierPaid} of ${order.supplierPayableKobo} kobo recorded).`,
        'SUPPLIER_PAYOUT_INCOMPLETE');
    }
    if (markupPaid < Number(order.markupKobo || 0)) {
      throw new ApiError(409,
        `Record the manual artisan markup payout first (${markupPaid} of ${order.markupKobo} kobo recorded).`,
        'MARKUP_PAYOUT_INCOMPLETE');
    }
  }
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const current = snap.data();
    if (!rule.from.includes(current.status)) {
      throw new ApiError(409, `Materials order is ${current.status}; it cannot move to ${to}.`, 'INVALID_TRANSITION');
    }
    tx.update(ref, {
      status: to, [rule.stamp]: now(), updatedAt: now(),
      ...(to === 'preparing' ? {
        supplierContactedAt: now(), supplierContactedBy: adminUid,
        supplierContactNote: note || 'Admin contacted the supplier manually.',
      } : {}),
      timeline: [...(current.timeline || []), timelineEntry(to, adminUid, note)],
    });
  });
  const { order: updated } = await loadOrder(orderId);
  const messages: Record<string, string> = {
    preparing: 'Your materials order is being prepared. Artiva admin contacted the supplier manually.',
    out_for_delivery: 'Your materials order is out for delivery to the job location.',
    completed: 'Your materials order is completed and fully settled.',
  };
  await notifyOrder({ id: orderId, ...updated }, `materials_order_${to}`,
    messages[to], [updated.clientId, updated.artisanId]);
  return orderView(orderId, updated, { admin: true });
}

async function recordDeliveryProof(orderId: string, uid: string, isAdmin: boolean, uploadPath: string) {
  const { ref, order } = await loadOrderFresh(orderId);
  assertOrderAccess(order, uid, isAdmin);
  if (!['preparing', 'out_for_delivery', 'delivered'].includes(order.status)) {
    throw new ApiError(409, `Materials order is ${order.status}; delivery proof cannot be added now.`, 'INVALID_TRANSITION');
  }
  await fb.db.collection('uploads').add({
    path: uploadPath, uid, jobId: order.jobId, materialsOrderId: orderId,
    kind: 'materials-delivery-proof', createdAt: now(),
  });
  await ref.update({ deliveryProofPath: uploadPath, deliveryProofBy: uid, updatedAt: now() });
  const { order: updated } = await loadOrder(orderId);
  return orderView(orderId, updated, { viewerRole: orderRole(order, uid), admin: isAdmin });
}

/**
 * Delivery confirmation: the client confirms directly, or the artisan/admin
 * enters the client's delivery code, or a participant supplies an uploaded
 * photo proof path for this order. Allowed during a dispute (it records a
 * fact); completing/paying out stays frozen.
 */
async function confirmDelivery(orderId: string, uid: string, isAdmin: boolean, body: DocData = {}) {
  const { ref, order } = await loadOrderFresh(orderId);
  const role = assertOrderAccess(order, uid, isAdmin);
  if (order.status === 'delivered' || order.status === 'completed') {
    return { ...orderView(orderId, order, { viewerRole: role, admin: isAdmin }), already_delivered: true };
  }
  if (order.status !== 'out_for_delivery') {
    throw new ApiError(409, `Materials order is ${order.status}; delivery can only be confirmed while out for delivery.`, 'INVALID_TRANSITION');
  }
  let method: string | null = null;
  if (role === 'client' && !body.code && !body.proof_path && !body.proofPath) {
    method = 'client_confirmed';
  } else if (body.code) {
    const expected = deliveryCodeFor(orderId);
    const given = cleanText(body.code, 20);
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ApiError(400, 'That delivery code does not match this order.', 'INVALID_DELIVERY_CODE');
    }
    method = 'delivery_code';
  } else if (body.proof_path || body.proofPath) {
    const proofPath = cleanText(body.proof_path || body.proofPath, 300);
    if (!/^uploads\/materials-delivery\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(proofPath)) {
      throw new ApiError(400, 'Upload a valid delivery photo first (POST /api/materials/orders/:id/delivery-proof).', 'PROOF_REQUIRED');
    }
    const uploadSnap = await fb.db.collection('uploads').where('path', '==', proofPath).limit(1).get();
    if (uploadSnap.empty) throw new ApiError(400, 'Delivery proof photo not found. Upload it first.', 'PROOF_NOT_FOUND');
    const upload = uploadSnap.docs[0].data();
    if (upload.materialsOrderId !== orderId || (upload.uid !== uid && !isAdmin)) {
      throw new ApiError(403, 'This delivery proof does not belong to this order.', 'PERMISSION_DENIED');
    }
    method = 'photo_proof';
  } else {
    throw new ApiError(400,
      'Provide the client delivery code, or upload photo proof, to confirm delivery. The client can also confirm directly.',
      'DELIVERY_CONFIRMATION_REQUIRED');
  }
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const current = snap.data();
    if (current.status !== 'out_for_delivery') {
      throw new ApiError(409, `Materials order is ${current.status}; delivery cannot be confirmed now.`, 'INVALID_TRANSITION');
    }
    tx.update(ref, {
      status: 'delivered', deliveredAt: now(),
      deliveryConfirmedBy: uid, deliveryConfirmationMethod: method,
      ...(body.proof_path || body.proofPath
        ? { deliveryProofPath: cleanText(body.proof_path || body.proofPath, 300) } : {}),
      updatedAt: now(),
      timeline: [...(current.timeline || []),
        timelineEntry('delivered', uid, `Delivery confirmed (${method.replace(/_/g, ' ')}).`)],
    });
  });
  const { order: updated } = await loadOrder(orderId);
  await notifyOrder({ id: orderId, ...updated }, 'materials_order_delivered',
    'Materials delivery confirmed for your job.', [updated.clientId, updated.artisanId]);
  return orderView(orderId, updated, { viewerRole: role, admin: isAdmin });
}

/* ---------------- Manual payout records (never automatic) ---------------- */

async function recordPayout(orderId: string, adminUid: string, body: DocData = {}) {
  const kind = cleanText(body.kind, 20).toLowerCase();
  if (!['supplier', 'markup'].includes(kind)) {
    throw new ApiError(400, 'kind must be supplier or markup', 'INVALID_PAYOUT_KIND');
  }
  const amountKobo = (parseKoboField(body, 'amount_kobo', 'amount', 'payout amount', { required: true, min: 1 })
    ?? parseKoboField(body, 'amountKobo', 'amountNaira', 'payout amount', { required: true, min: 1 })) as number;
  const reference = cleanText(body.reference, 120);
  if (!reference) {
    throw new ApiError(400, 'reference is required — record the manual transfer reference.', 'PAYOUT_REFERENCE_REQUIRED');
  }
  const paidAtRaw = body.paid_at || body.paidAt || body.date;
  const paidAt = paidAtRaw ? toDate(paidAtRaw) : new Date();
  if (!paidAt || paidAt.getTime() > Date.now() + 24 * HOUR_MS) {
    throw new ApiError(400, 'paid_at must be a valid date not in the future', 'INVALID_DATE');
  }
  const idempotencyKey = cleanText(body.idempotency_key || body.idempotencyKey, 160) || null;
  const { ref, order } = await loadOrderFresh(orderId);
  const { job } = await loadJob(order.jobId);
  assertNotDisputeFrozen(job, 'recording a materials payout');

  const payouts = Array.isArray(order.payouts) ? order.payouts : [];
  if (idempotencyKey) {
    const existing = payouts.find((p: any) => p.idempotencyKey === idempotencyKey);
    if (existing) {
      return { ...orderView(orderId, order, { admin: true }), payout: payoutView(existing), already_recorded: true };
    }
  }
  if (payouts.some((p: any) => p.kind === kind && p.reference === reference)) {
    throw new ApiError(409, 'A payout with this reference is already recorded for this order.', 'PAYOUT_ALREADY_RECORDED');
  }
  const paidSoFar = payouts.filter((p: any) => p.kind === kind)
    .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
  if (kind === 'supplier') {
    if (!PAID_STATUSES.includes(order.status) && order.status !== 'partially_refunded') {
      throw new ApiError(409, `Materials order is ${order.status}; a supplier payout cannot be recorded now.`, 'PAYOUT_NOT_ALLOWED');
    }
    const cap = order.status === 'partially_refunded'
      ? Math.min(Number(order.supplierPayableKobo), Number(order.retainedKobo || 0))
      : Number(order.supplierPayableKobo);
    if (paidSoFar + amountKobo > cap) {
      throw new ApiError(409,
        `Supplier payouts would exceed the amount payable (${paidSoFar} + ${amountKobo} > ${cap} kobo).`,
        'PAYOUT_EXCEEDS_PAYABLE');
    }
  } else {
    if (order.status !== 'delivered') {
      throw new ApiError(409, 'Artisan markup is paid only after delivery is confirmed.', 'PAYOUT_NOT_ALLOWED');
    }
    if (paidSoFar + amountKobo > Number(order.markupKobo || 0)) {
      throw new ApiError(409, 'Markup payouts would exceed the agreed markup.', 'PAYOUT_EXCEEDS_PAYABLE');
    }
  }

  const record = {
    id: crypto.randomBytes(8).toString('hex'),
    kind, amountKobo, reference,
    paidAt: paidAt.toISOString(),
    note: cleanText(body.note, 500),
    supplierId: cleanText(body.supplier_id || body.supplierId, 120) || null,
    supplierName: cleanText(body.supplier_name || body.supplierName, 140),
    recordedBy: adminUid, recordedAt: new Date().toISOString(),
    idempotencyKey,
  };
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const current = snap.data();
    const currentPayouts = Array.isArray(current.payouts) ? current.payouts : [];
    if (idempotencyKey && currentPayouts.some((p: any) => p.idempotencyKey === idempotencyKey)) return;
    if (currentPayouts.some((p: any) => p.kind === kind && p.reference === reference)) {
      throw new ApiError(409, 'A payout with this reference is already recorded for this order.', 'PAYOUT_ALREADY_RECORDED');
    }
    const currentPaid = currentPayouts.filter((p: any) => p.kind === kind)
      .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
    const cap = kind === 'markup'
      ? Number(current.markupKobo || 0)
      : (current.status === 'partially_refunded'
        ? Math.min(Number(current.supplierPayableKobo), Number(current.retainedKobo || 0))
        : Number(current.supplierPayableKobo));
    if (currentPaid + amountKobo > cap) {
      throw new ApiError(409, 'Payout would exceed the amount payable.', 'PAYOUT_EXCEEDS_PAYABLE');
    }
    tx.update(ref, { payouts: [...currentPayouts, record], updatedAt: now() });
  });
  const { order: updated } = await loadOrder(orderId);
  Logger.info(`Materials ${kind} payout recorded for order ${orderId}: ${amountKobo} kobo, ref ${reference} (manual transfer by admin ${adminUid})`);
  return { ...orderView(orderId, updated, { admin: true }), payout: payoutView(record) };
}

/* ---------------- Cancel / refund ---------------- */

/**
 * Cancel rules:
 * - Unpaid (pending/awaiting): client or artisan cancels, no money moves.
 * - Paid, before preparing: full refund to the client (wallet portion
 *   re-credited, cash portion refunded via Paystack). If a manual payout
 *   was already recorded, only an admin can cancel and the refund cannot
 *   exceed what has not been paid out.
 * - Preparing / out for delivery: admin only, with an explicit
 *   refund_amount_kobo (partial allowed) and reason.
 * - Delivered/completed: no refund here — open a dispute.
 * Dispute freeze blocks every paid cancel/refund.
 */
async function cancelOrder(orderId: string, actor: DocData, body: DocData = {}) {
  const { ref, order } = await loadOrderFresh(orderId);
  const role = assertOrderAccess(order, actor.uid, actor.isAdmin);
  const reason = cleanText(body.reason, 500) || 'Cancelled';

  if (['pending_approval', 'awaiting_payment'].includes(order.status)) {
    const priorReference = order.status === 'awaiting_payment' ? order.paymentReference : null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const current = snap.data();
      if (!['pending_approval', 'awaiting_payment'].includes(current.status)) {
        throw new ApiError(409, `Materials order is ${current.status}; it cannot be cancelled now.`, 'ORDER_NOT_CANCELLABLE');
      }
      tx.update(ref, {
        status: 'cancelled', cancelledAt: now(), cancelledBy: actor.uid,
        cancelReason: reason, updatedAt: now(),
        timeline: [...(current.timeline || []), timelineEntry('cancelled', actor.uid, reason)],
      });
      if (priorReference) {
        tx.update(fb.db.collection('materialsPayments').doc(priorReference), {
          status: 'cancelled', escrowStatus: 'cancelled', updatedAt: now(),
        });
      }
    });
    if (priorReference) {
      await WalletService.releaseReservation(priorReference, 'cancelled').catch(() => {});
    }
    const { order: updated } = await loadOrder(orderId);
    await notifyOrder({ id: orderId, ...updated }, 'materials_order_cancelled',
      'A materials order was cancelled before payment. No money was taken.',
      [updated.clientId, updated.artisanId]);
    return orderView(orderId, updated, { viewerRole: role, admin: actor.isAdmin });
  }

  if (['delivered', 'completed'].includes(order.status)) {
    throw new ApiError(409,
      'Materials have been delivered; a refund is only possible through a dispute on the job.',
      'DELIVERED_NO_REFUND');
  }
  if (TERMINAL_STATUSES.includes(order.status)) {
    throw new ApiError(409, `Materials order is ${order.status}; it cannot be cancelled.`, 'ORDER_NOT_CANCELLABLE');
  }
  if (!PAID_STATUSES.includes(order.status) && order.status !== 'refunding') {
    throw new ApiError(409, `Materials order is ${order.status}; it cannot be cancelled now.`, 'ORDER_NOT_CANCELLABLE');
  }
  const { job } = await loadJob(order.jobId);
  assertNotDisputeFrozen(job, 'refunding materials');

  const payouts = Array.isArray(order.payouts) ? order.payouts : [];
  const paidOutKobo = payouts.reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
  const totalKobo = Number(order.totalKobo);
  const maxRefundKobo = totalKobo - paidOutKobo;

  let refundKobo: number;
  const refundRaw = parseKoboField(body, 'refund_amount_kobo', 'refund_amount', 'refund amount', { min: 0 })
    ?? parseKoboField(body, 'refundAmountKobo', 'refundAmount', 'refund amount', { min: 0 });
  const fromStatus = order.status === 'refunding' ? (order.refundFromStatus || 'paid') : order.status;
  if (fromStatus === 'paid' && paidOutKobo === 0 && !actor.isAdmin) {
    refundKobo = totalKobo; // full refund before preparing
    if (refundRaw !== null && refundRaw !== totalKobo) {
      throw new ApiError(400, 'Before preparing, cancellation refunds the full amount. Partial refunds are admin-decided after preparing starts.', 'FULL_REFUND_ONLY');
    }
  } else {
    if (!actor.isAdmin) {
      throw new ApiError(403,
        fromStatus === 'paid'
          ? 'A manual payout has already been recorded for this order; only an admin can cancel it now.'
          : 'The order is already being prepared; only an admin can cancel it and decide the refund amount.',
        'ADMIN_CANCEL_ONLY');
    }
    if (refundRaw === null) {
      throw new ApiError(400, 'refund_amount_kobo is required for an admin-decided materials refund.', 'REFUND_AMOUNT_REQUIRED');
    }
    if (!cleanText(body.reason, 500)) {
      throw new ApiError(400, 'A reason is required for an admin-decided materials refund.', 'REASON_REQUIRED');
    }
    refundKobo = refundRaw;
  }
  if (refundKobo < 0 || refundKobo > maxRefundKobo) {
    throw new ApiError(409,
      `Refund of ${refundKobo} kobo exceeds what can be returned (${maxRefundKobo} kobo not yet paid out).`,
      'REFUND_EXCEEDS_HELD');
  }
  // A retry of a failed refund must keep the same amount once a leg has run.
  if (order.pendingRefund
    && Number(order.pendingRefund.amountKobo) !== refundKobo
    && (order.refundWalletCreditedAt || order.refundCashSentAt)) {
    throw new ApiError(409, 'A refund is already partly executed at a different amount; retry with the same refund_amount_kobo.', 'REFUND_IN_PROGRESS');
  }

  const walletAppliedKobo = Number(order.walletAppliedKobo || 0);
  const walletRefundKobo = Math.min(walletAppliedKobo, refundKobo);
  const cashRefundKobo = refundKobo - walletRefundKobo;
  const retainedKobo = totalKobo - refundKobo;

  // Claim: -> refunding (idempotent retry from refunding).
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const current = snap.data();
    if (!PAID_STATUSES.includes(current.status) && current.status !== 'refunding') {
      throw new ApiError(409, `Materials order is ${current.status}; it cannot be refunded now.`, 'ORDER_NOT_CANCELLABLE');
    }
    tx.update(ref, {
      status: 'refunding',
      refundFromStatus: current.status === 'refunding' ? (current.refundFromStatus || fromStatus) : current.status,
      pendingRefund: {
        amountKobo: refundKobo, walletRefundKobo, cashRefundKobo, reason, by: actor.uid,
      },
      updatedAt: now(),
    });
  });

  try {
    const { order: claimed } = await loadOrder(orderId);
    if (walletRefundKobo > 0 && !claimed.refundWalletCreditedAt) {
      await WalletService.grantCredit({
        uid: order.clientId,
        amountKobo: walletRefundKobo,
        reason: `Materials order refund for job ${order.jobId}`,
        source: 'refund',
        refType: 'materials_order',
        refId: orderId,
        idempotencyKey: `materials_refund_${orderId}_${refundKobo}`,
      });
      await ref.update({ refundWalletCreditedAt: now(), updatedAt: now() });
    }
    if (cashRefundKobo > 0 && !claimed.refundCashSentAt) {
      await PaystackService.refundTransaction({
        reference: order.paymentReference,
        amountInKobo: cashRefundKobo,
        merchantNote: `Artiva materials refund: ${reason} for order ${orderId}`,
      });
      await ref.update({ refundCashSentAt: now(), updatedAt: now() });
    }
  } catch (err: any) {
    await ref.update({
      status: fromStatus, refundError: err.message, updatedAt: now(),
    }).catch(() => {});
    throw err;
  }

  const finalStatus = refundKobo === totalKobo ? 'refunded' : 'partially_refunded';
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    const current = snap.data();
    tx.update(ref, {
      status: finalStatus,
      refundKobo, refundCashKobo: cashRefundKobo, refundWalletKobo: walletRefundKobo,
      retainedKobo, refundedAt: now(), cancelledAt: now(), cancelledBy: actor.uid,
      cancelReason: reason, refundError: null, pendingRefund: null, updatedAt: now(),
      timeline: [...(current.timeline || []),
        timelineEntry(finalStatus, actor.uid, `${reason} Refund ${refundKobo} kobo (cash ${cashRefundKobo}, wallet ${walletRefundKobo}).`)],
    });
    if (current.paymentReference) {
      tx.update(fb.db.collection('materialsPayments').doc(current.paymentReference), {
        status: finalStatus, escrowStatus: finalStatus === 'refunded' ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        refundKobo, refundCashKobo: cashRefundKobo, refundWalletKobo: walletRefundKobo,
        refundedAt: now(), updatedAt: now(),
      });
    }
  });
  const { order: updated } = await loadOrder(orderId);
  await notifyOrder({ id: orderId, ...updated }, 'materials_order_refunded',
    `Materials order cancelled. Refund of ₦${nairaOf(refundKobo).toLocaleString('en-NG')} issued`
    + (walletRefundKobo > 0 ? ` (₦${nairaOf(cashRefundKobo).toLocaleString('en-NG')} to your card, ₦${nairaOf(walletRefundKobo).toLocaleString('en-NG')} back to your Artiva wallet).` : ' to your card.'),
    [updated.clientId, updated.artisanId]);
  await analytics('materials_order_refunded', order.clientId, {
    jobId: order.jobId, orderId, refundKobo,
  });
  return orderView(orderId, updated, { viewerRole: role, admin: actor.isAdmin });
}

/* ---------------- Admin list + analytics + cron ---------------- */

async function adminListOrders({ status, search, limit, offset }: DocData = {}) {
  const snap = await fb.db.collection('materialsOrders').limit(1000).get();
  let rows: Array<{ id: string; data: DocData }> = [];
  for (const doc of snap.docs) {
    rows.push({ id: doc.id, data: await expireOrderIfDue(doc.id, doc.data()) });
  }
  if (status) rows = rows.filter((r: any) => r.data.status === status);
  if (search) {
    const q = String(search).trim().toLowerCase();
    rows = rows.filter((r: any) => [r.id, r.data.jobId, r.data.clientId, r.data.artisanId,
      ...(r.data.lines || []).flatMap((l: any) => [l.name, l.supplierName])]
      .some((v: any) => String(v || '').toLowerCase().includes(q)));
  }
  rows.sort((a: any, b: any) => String(toIso(b.data.createdAt) || '').localeCompare(String(toIso(a.data.createdAt) || '')));
  const total = rows.length;
  const off = Math.max(Number(offset) || 0, 0);
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const suppliers = await loadSupplierMap();
  return {
    orders: rows.slice(off, off + lim).map((r) => {
      const view = orderView(r.id, r.data, { admin: true });
      // Admin-only private supplier contacts for the suppliers on this order.
      const ids = [...new Set<string>((r.data.lines || []).map((l: any) => l.supplierId).filter(Boolean))];
      view.supplier_contacts = ids.map((sid) => {
        const s = suppliers.get(sid);
        return s ? supplierView(sid, s, { admin: true }) : { id: sid, name: '', contact: null };
      });
      return view;
    }),
    total,
  };
}

async function adminGetOrder(id: string) {
  const { order } = await loadOrderFresh(id);
  const view = orderView(id, order, { admin: true });
  const suppliers = await loadSupplierMap();
  const ids = [...new Set<string>((order.lines || []).map((l: any) => l.supplierId).filter(Boolean))];
  view.supplier_contacts = ids.map((sid) => {
    const s = suppliers.get(sid);
    return s ? supplierView(sid, s, { admin: true }) : { id: sid, name: '', contact: null };
  });
  return view;
}

/**
 * Materials analytics over stored orders. GMV = order totals paid in the
 * period (gross; later refunds stay in GMV and are reported separately).
 * Fulfilment time = paid -> delivered. Pure over the given order docs so
 * adminAnalytics and tests share one definition.
 */
function summarizeMaterials(orderDocs: DocData[], { start = null, end = null }: { start?: Date | null; end?: Date | null } = {}) {
  const orders = orderDocs.map((d: any) => ({ id: d.id, ...(d.data || d) }));
  const inPeriod = (date: Date | null): boolean => {
    if (!start && !end) return true;
    if (!date) return false;
    return (!start || date >= start) && (!end || date < end);
  };
  const paidInPeriod = orders.filter((o: any) => o.paidAt && inPeriod(toDate(o.paidAt)));
  const createdInPeriod = orders.filter((o: any) => inPeriod(toDate(o.createdAt)));
  const refundedInPeriod = orders.filter((o: any) => o.refundedAt && inPeriod(toDate(o.refundedAt))
    && Number(o.refundKobo || 0) > 0);
  const deliveredInPeriod = orders.filter((o: any) => o.deliveredAt && o.paidAt
    && inPeriod(toDate(o.deliveredAt)));

  const gmvKobo = paidInPeriod.reduce((s: number, o: any) => s + Number(o.totalKobo || 0), 0);
  const refundKobo = refundedInPeriod.reduce((s: number, o: any) => s + Number(o.refundKobo || 0), 0);
  const fulfilmentHours = deliveredInPeriod.map((o: any) => (
    ((toDate(o.deliveredAt) as Date).getTime() - (toDate(o.paidAt) as Date).getTime()) / HOUR_MS
  )).filter((h: number) => Number.isFinite(h) && h >= 0);
  const avgFulfilmentHours = fulfilmentHours.length
    ? Math.round((fulfilmentHours.reduce((s, h) => s + h, 0) / fulfilmentHours.length) * 10) / 10
    : null;

  const itemMap = new Map<string, DocData>();
  const supplierMap = new Map<string, DocData>();
  for (const order of paidInPeriod) {
    for (const line of order.lines || []) {
      const itemKey = line.itemId || `custom:${String(line.name || '').toLowerCase()}`;
      const item = itemMap.get(itemKey) || {
        item_id: line.itemId || null, name: line.name || '', custom: line.custom === true,
        quantity: 0, revenue_kobo: 0, orders: 0,
      };
      item.quantity = Math.round((item.quantity + Number(line.quantity || 0)) * 1000) / 1000;
      item.revenue_kobo += Number(line.lineTotalKobo || 0);
      item.orders += 1;
      itemMap.set(itemKey, item);
      const supplierKey = line.supplierId || `custom:${String(line.supplierName || '').toLowerCase()}`;
      const supplier = supplierMap.get(supplierKey) || {
        supplier_id: line.supplierId || null, supplier_name: line.supplierName || '',
        gmv_kobo: 0, orders: 0,
      };
      supplier.gmv_kobo += Number(line.lineTotalKobo || 0);
      supplier.orders += 1;
      supplierMap.set(supplierKey, supplier);
    }
  }
  const byStatus: Record<string, number> = {};
  let heldKobo = 0;
  for (const order of orders) {
    byStatus[order.status] = (byStatus[order.status] || 0) + 1;
    if (PAID_STATUSES.includes(order.status) || order.status === 'refunding') {
      const paidOut = (order.payouts || [])
        .reduce((s: number, p: any) => s + Number(p.amountKobo || 0), 0);
      heldKobo += Math.max(Number(order.totalKobo || 0) - paidOut, 0);
    }
  }
  return {
    gmv_kobo: gmvKobo,
    gmv: nairaOf(gmvKobo),
    orders_created: createdInPeriod.length,
    orders_paid: paidInPeriod.length,
    orders_completed: orders.filter((o: any) => o.status === 'completed' && inPeriod(toDate(o.completedAt))).length,
    refund_kobo: refundKobo,
    refund: nairaOf(refundKobo),
    refund_count: refundedInPeriod.length,
    refund_rate: paidInPeriod.length
      ? Math.round((refundedInPeriod.length / paidInPeriod.length) * 1000) / 1000 : 0,
    avg_fulfilment_hours: avgFulfilmentHours,
    delivered_count: deliveredInPeriod.length,
    top_items: [...itemMap.values()]
      .sort((a: any, b: any) => b.revenue_kobo - a.revenue_kobo).slice(0, 10)
      .map((i: any) => ({ ...i, revenue: nairaOf(i.revenue_kobo) })),
    top_suppliers: [...supplierMap.values()]
      .sort((a: any, b: any) => b.gmv_kobo - a.gmv_kobo).slice(0, 10)
      .map((s: any) => ({ ...s, gmv: nairaOf(s.gmv_kobo) })),
    current: {
      by_status: byStatus,
      escrow_held_kobo: heldKobo,
      escrow_held: nairaOf(heldKobo),
      awaiting_approval: byStatus.pending_approval || 0,
      awaiting_payment: byStatus.awaiting_payment || 0,
      in_fulfilment: (byStatus.paid || 0) + (byStatus.preparing || 0) + (byStatus.out_for_delivery || 0),
    },
    definitions: {
      materials_gmv: 'Materials order totals paid into the separate materials escrow in the period (gross; refunds reported separately).',
      materials_refund_rate: 'Orders refunded (full or partial) in the period divided by orders paid in the period.',
      materials_fulfilment: 'Average hours from payment held to delivery confirmed, for orders delivered in the period.',
      materials_held: 'Materials escrow currently held: paid order totals minus manual payouts already recorded.',
    },
  };
}

async function getAnalyticsSummary(range: any = {}) {
  const snap = await fb.db.collection('materialsOrders').limit(5000).get();
  return summarizeMaterials(
    snap.docs.map((d: any) => ({ id: d.id, data: d.data() })),
    range,
  );
}

/** Cron: expire unapproved / unpaid materials orders. Idempotent. */
async function runMaterialsTasks(at: Date = new Date()) {
  const snap = await fb.db.collection('materialsOrders').limit(1000).get();
  let expired = 0;
  const errors: DocData[] = [];
  for (const doc of snap.docs) {
    try {
      const before = doc.data().status;
      const after = await expireOrderIfDue(doc.id, doc.data(), at);
      if (before !== 'expired' && after.status === 'expired') expired += 1;
    } catch (err: any) {
      errors.push({ order_id: doc.id, error: err.message });
    }
  }
  return { expired, errors };
}

export {
  // Suppliers + items
  listSuppliers,
  createSupplier,
  updateSupplier,
  deleteSupplier,
  supplierView,
  listItems,
  getItem,
  createItem,
  updateItem,
  deleteItem,
  itemView,
  seedExamples,
  EXAMPLE_SUPPLIER,
  EXAMPLE_ITEMS,
  // Orders
  createOrder,
  listOrdersForUser,
  listOrdersForJob,
  getOrder,
  orderView,
  approveAndPay,
  markPaymentPaid,
  handleWebhookEvent,
  verifyPayment,
  rejectOrder,
  advanceOrder,
  recordDeliveryProof,
  confirmDelivery,
  recordPayout,
  cancelOrder,
  adminListOrders,
  adminGetOrder,
  // Guards / analytics / cron
  assertNoMaterialsConflict,
  summarizeMaterials,
  getAnalyticsSummary,
  runMaterialsTasks,
  deliveryCodeFor,
  STOCK_STATUSES,
  PAID_STATUSES,
  TERMINAL_STATUSES,
  MARKUP_MAX_PERCENT,
};
