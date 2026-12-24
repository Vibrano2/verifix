import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { jobView, publicArtisan, toIso, round2, notify, analytics } from '../helpers';
import { MatchingService, normalizeTrade } from './matching';
import * as Scheduling from './scheduling';
import * as Safety from './safety';
import * as ArtivaPro from './artivaPro';
import * as Organizations from './organizations';

/**
 * Fixed-price service catalogue ("book a service, one tap").
 *
 * Admin defines services at a fixed price (integer kobo). A client books:
 * the price (base + selected add-ons) is SNAPSHOT-frozen on the job, and
 * eligible artisans are invited — verified, available, trade-matched,
 * serving the booking city, and OPTED IN to catalogue work (per-service
 * opt-out respected). First accept wins transactionally at the catalogue
 * price; the job then flows through the normal escrow checkout (promo /
 * wallet apply), scheduling conflicts, reminders, disputes and proforma.
 * The price is not renegotiated in chat: scope changes go through the
 * existing proforma flow for materials/extra work.
 *
 * If nobody accepts within the accept window the booking expires: the
 * client is notified and can convert the same job to open matching (the
 * catalogue price becomes the target budget) or cancel it. No payment is
 * taken before an artisan accepts, so expiry never holds client funds.
 *
 * Collections:
 * - catalogueServices/{slug} — doc id IS the slug (unique by construction;
 *   slug is immutable after creation, like promo codes). Seeded examples
 *   are INACTIVE drafts flagged isExample with example prices the owner
 *   must edit/activate — never live by default, no fake claims.
 * - catalogueInvites/{jobId}_{artisanId} {jobId, artisanId, clientId,
 *   serviceId, status invited|accepted|declined|filled|expired|closed}
 *
 * Job fields: mode 'catalogue', catalogueStatus
 * open|accepted|expired|converted|cancelled, catalogueServiceId,
 * catalogueSlug, catalogueSnapshot (frozen price/scope), catalogueDeadline,
 * catalogueCity. budget/job_value/locked_job_value carry the snapshot total
 * in naira, so escrow math is identical to every other job.
 *
 * Artisan opt-in lives on the public profile: catalogueOptIn (default
 * false — nobody is invited until they opt in) and
 * catalogueOptOutServiceIds[].
 *
 * Org bookings (org_id + property_id): property address/city are used,
 * spend limits/approval apply, and the org's preferred pool is invited
 * first among eligible opted-in artisans (eligibility unchanged).
 *
 * Notifications are in-app only (catalogue_* types have no WhatsApp
 * template yet); payment-held/reminder/payout templates fire as usual once
 * the job is funded.
 */

const nowTs = () => fb.FieldValue.serverTimestamp();
const HOUR_MS = 60 * 60 * 1000;
const PLATFORM_FEE_KOBO = 50_000; // ₦500, mirrors escrow PLATFORM_MATCH_FEE
const MIN_PRICE_KOBO = 50_000; // ₦500
const MAX_PRICE_KOBO = 10_000_000_000; // ₦100,000,000 (same cap as job budget)
const inviteIdFor = (jobId: any, artisanId: any) => `${jobId}_${artisanId}`;

function inviteLimit() {
  const n = Number(process.env.CATALOGUE_INVITE_LIMIT);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 10;
}

function acceptWindowHours(body: any = {}) {
  const raw = body.accept_window_hours ?? body.acceptWindowHours;
  if (raw !== undefined && raw !== null && raw !== '') {
    const hours = Number(raw);
    if (!Number.isFinite(hours) || hours < 1 || hours > 72) {
      throw new ApiError(400, 'accept_window_hours must be between 1 and 72', 'INVALID_ACCEPT_WINDOW');
    }
    return hours;
  }
  const env = Number(process.env.CATALOGUE_ACCEPT_WINDOW_HOURS);
  return Number.isFinite(env) && env >= 1 && env <= 72 ? env : 24;
}

const isVerified = (p: any) => Boolean(p && (p.isVerified || p.verified || p.is_verified));
const isAvailable = (p: any) => Boolean(p && (p.is_available ?? p.available) === true);
const deadlineOf = (job: any) => Scheduling.toDate(job.catalogueDeadline);
const scheduledOf = (job: any) => Scheduling.toDate(job.scheduledFor || job.scheduled_for);

function slugify(value: any) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

const nairaOf = (kobo: any) => round2(Number(kobo || 0) / 100);

/* ---------------- Validation / parsing ---------------- */

function cleanStringList(raw: any, field: any, { maxItems = 30, maxLen = 300 }: any = {}) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split('\n');
  const cleaned = list.map((v: any) => String(v || '').trim().slice(0, maxLen)).filter(Boolean);
  if (cleaned.length > maxItems) {
    throw new ApiError(400, `${field} can list at most ${maxItems} items`);
  }
  return cleaned;
}

function parseKobo(body: any, koboField: any, nairaField: any, label: any) {
  const rawKobo = body[koboField];
  const rawNaira = body[nairaField];
  const hasKobo = rawKobo !== undefined && rawKobo !== null && rawKobo !== '';
  const hasNaira = rawNaira !== undefined && rawNaira !== null && rawNaira !== '';
  if (!hasKobo && !hasNaira) return null;
  let kobo: number | null = null;
  if (hasKobo) {
    kobo = Number(rawKobo);
    if (!Number.isInteger(kobo)) {
      throw new ApiError(400, `${koboField} must be a whole number of kobo`, 'INVALID_AMOUNT');
    }
  }
  if (hasNaira) {
    const naira = Number(rawNaira);
    if (!Number.isFinite(naira)) {
      throw new ApiError(400, `${nairaField} must be a number (naira)`, 'INVALID_AMOUNT');
    }
    const fromNaira = Math.round(round2(naira) * 100);
    if (hasKobo && Math.abs(fromNaira - (kobo as number)) > 1) {
      throw new ApiError(400, `${nairaField} and ${koboField} do not match`, 'INVALID_AMOUNT');
    }
    if (!hasKobo) kobo = fromNaira;
  }
  if (Math.abs(kobo as number) > MAX_PRICE_KOBO) {
    throw new ApiError(400, `${label} exceeds the maximum supported price`, 'INVALID_AMOUNT');
  }
  return kobo;
}

function parseAddOns(raw: any) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, 'add_ons must be an array');
  if (raw.length > 20) throw new ApiError(400, 'add_ons can list at most 20 options');
  const seen = new Set();
  return raw.map((entry: any, index: any) => {
    const item = entry || {};
    const label = String(item.label || item.name || '').trim().slice(0, 120);
    if (!label) throw new ApiError(400, `add_ons[${index}].label is required`);
    const id = slugify(item.id || label);
    if (!id) throw new ApiError(400, `add_ons[${index}] needs a usable label/id`);
    if (seen.has(id)) throw new ApiError(400, `Duplicate add-on id: ${id}`);
    seen.add(id);
    const priceDeltaKobo = parseKobo(
      item, 'price_delta_kobo', 'price_delta', `add_ons[${index}] price delta`,
    ) ?? parseKobo(item, 'priceDeltaKobo', 'priceDelta', `add_ons[${index}] price delta`);
    if (priceDeltaKobo === null) {
      throw new ApiError(400, `add_ons[${index}].price_delta_kobo (or price_delta naira) is required`, 'INVALID_AMOUNT');
    }
    let durationDeltaMinutes = item.duration_delta_minutes ?? item.durationDeltaMinutes ?? null;
    if (durationDeltaMinutes !== null && durationDeltaMinutes !== '') {
      durationDeltaMinutes = Number(durationDeltaMinutes);
      if (!Number.isInteger(durationDeltaMinutes) || durationDeltaMinutes < -720 || durationDeltaMinutes > 720) {
        throw new ApiError(400, `add_ons[${index}].duration_delta_minutes must be a whole number between -720 and 720`);
      }
    } else {
      durationDeltaMinutes = null;
    }
    return {
      id,
      label,
      description: String(item.description || '').trim().slice(0, 500),
      priceDeltaKobo,
      durationDeltaMinutes,
      allowQuantity: item.allow_quantity !== false && item.allowQuantity !== false,
    };
  });
}

/**
 * Parse a service create/update body. With `existing`, omitted fields keep
 * their stored values (PATCH); without, title/trade/base price are required
 * and the service starts INACTIVE unless active:true is explicit.
 */
function parseServiceFields(body: any = {}, existing: any = null) {
  const pick = (camel: any, snake: any) => (body[camel] !== undefined ? body[camel] : body[snake]);

  const title = pick('title', 'title') !== undefined
    ? String(body.title || '').trim().slice(0, 140)
    : (existing?.title || '');
  if (!title) throw new ApiError(400, 'title is required');

  const trade = pick('trade', 'trade') !== undefined
    ? String(body.trade || '').trim().slice(0, 80)
    : (existing?.trade || '');
  if (!trade) throw new ApiError(400, 'trade is required');

  const category = pick('category', 'category') !== undefined
    ? String(body.category || '').trim().slice(0, 80)
    : (existing?.category || trade);

  const description = pick('description', 'description') !== undefined
    ? String(body.description || '').trim().slice(0, 3000)
    : (existing?.description || '');

  const inclusions = pick('inclusions', 'inclusions') !== undefined
    ? cleanStringList(body.inclusions, 'inclusions')
    : (existing?.inclusions || []);
  const exclusions = pick('exclusions', 'exclusions') !== undefined
    ? cleanStringList(body.exclusions, 'exclusions')
    : (existing?.exclusions || []);

  let basePriceKobo = parseKobo(body, 'base_price_kobo', 'base_price', 'base price')
    ?? parseKobo(body, 'basePriceKobo', 'basePrice', 'base price');
  if (basePriceKobo === null) basePriceKobo = existing?.basePriceKobo ?? null;
  if (basePriceKobo === null) {
    throw new ApiError(400, 'base_price_kobo (or base_price naira) is required', 'INVALID_AMOUNT');
  }
  if (basePriceKobo < MIN_PRICE_KOBO) {
    throw new ApiError(400, `Base price must be at least ₦${(MIN_PRICE_KOBO / 100).toLocaleString('en-NG')}`, 'INVALID_AMOUNT');
  }

  let durationMinutes = pick('durationMinutes', 'duration_minutes');
  if (durationMinutes === undefined) durationMinutes = existing?.durationMinutes ?? 120;
  durationMinutes = Number(durationMinutes);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 1440) {
    throw new ApiError(400, 'duration_minutes must be a whole number between 15 and 1440');
  }

  const citiesRaw = pick('citiesServed', 'cities_served') ?? pick('cities', 'cities');
  const citiesServed = citiesRaw !== undefined
    ? cleanStringList(citiesRaw, 'cities_served', { maxItems: 30, maxLen: 80 })
    : (existing?.citiesServed || []);
  const areasRaw = pick('areasServed', 'areas_served') ?? pick('areas', 'areas');
  const areasServed = areasRaw !== undefined
    ? cleanStringList(areasRaw, 'areas_served', { maxItems: 50, maxLen: 80 })
    : (existing?.areasServed || []);

  let imageUrl = pick('imageUrl', 'image_url');
  if (imageUrl === undefined) imageUrl = existing?.imageUrl || null;
  imageUrl = imageUrl ? String(imageUrl).trim().slice(0, 500) : null;
  if (imageUrl && !/^https:\/\//.test(imageUrl)) {
    throw new ApiError(400, 'image_url must be an https URL');
  }

  let active = pick('active', 'active');
  active = active === undefined ? Boolean(existing?.active) : active === true;

  let sortOrder = pick('sortOrder', 'sort_order');
  if (sortOrder === undefined) sortOrder = existing?.sortOrder ?? 0;
  sortOrder = Number(sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < -10000 || sortOrder > 10000) {
    throw new ApiError(400, 'sort_order must be a whole number');
  }

  const addOnsRaw = pick('addOns', 'add_ons');
  const addOns = addOnsRaw !== undefined ? parseAddOns(addOnsRaw) : (existing?.addOns || []);

  const isExample = pick('isExample', 'is_example') !== undefined
    ? pick('isExample', 'is_example') === true
    : Boolean(existing?.isExample);

  return {
    title, trade, category, description, inclusions, exclusions,
    basePriceKobo, durationMinutes, citiesServed, areasServed,
    imageUrl, active, sortOrder, addOns, isExample,
  };
}

function serviceView(id: any, s: any = {}, { admin = false }: any = {}) {
  const addOns = (Array.isArray(s.addOns) ? s.addOns : []).map((a: any) => ({
    id: a.id,
    label: a.label,
    description: a.description || '',
    price_delta_kobo: Number(a.priceDeltaKobo || 0),
    price_delta: nairaOf(a.priceDeltaKobo),
    duration_delta_minutes: a.durationDeltaMinutes ?? null,
    allow_quantity: a.allowQuantity !== false,
  }));
  return {
    id, service_id: id, slug: s.slug || id,
    title: s.title || '',
    trade: s.trade || '',
    category: s.category || s.trade || '',
    description: s.description || '',
    inclusions: Array.isArray(s.inclusions) ? s.inclusions : [],
    exclusions: Array.isArray(s.exclusions) ? s.exclusions : [],
    base_price_kobo: Number(s.basePriceKobo || 0),
    base_price: nairaOf(s.basePriceKobo),
    duration_minutes: Number(s.durationMinutes || 120),
    cities_served: Array.isArray(s.citiesServed) ? s.citiesServed : [],
    areas_served: Array.isArray(s.areasServed) ? s.areasServed : [],
    image_url: s.imageUrl || null,
    active: s.active === true,
    sort_order: Number(s.sortOrder || 0),
    add_ons: addOns,
    is_example: s.isExample === true,
    ...(s.isExample ? {
      example_note: 'Example draft with placeholder pricing — the owner must review the price and scope before activating.',
    } : {}),
    ...(admin ? {
      created_by: s.createdBy || null,
      updated_by: s.updatedBy || null,
      created_at: toIso(s.createdAt),
      updated_at: toIso(s.updatedAt),
    } : {}),
  };
}

/* ---------------- Admin CRUD + seed ---------------- */

async function listServices({ admin = false, trade, category, city, search, sort, limit, offset }: any = {}) {
  const snap = await fb.db.collection('catalogueServices').limit(500).get();
  let rows = snap.docs.map((d: any) => ({ id: d.id, data: d.data() }));
  if (!admin) rows = rows.filter((r: any) => r.data.active === true);
  if (trade) rows = rows.filter((r: any) => normalizeTrade(r.data.trade) === normalizeTrade(trade));
  if (category) {
    rows = rows.filter((r: any) => String(r.data.category || '').toLowerCase() === String(category).trim().toLowerCase());
  }
  if (city) {
    const wanted = String(city).trim().toLowerCase();
    rows = rows.filter((r: any) => {
      const cities = Array.isArray(r.data.citiesServed) ? r.data.citiesServed : [];
      return cities.length === 0 || cities.some((c: any) => String(c).toLowerCase() === wanted);
    });
  }
  if (search) {
    const q = String(search).trim().toLowerCase();
    rows = rows.filter((r: any) => [r.data.title, r.data.description, r.data.trade, r.data.category]
      .some((v: any) => String(v || '').toLowerCase().includes(q)));
  }
  const bySortOrder = (a: any, b: any) => (Number(a.data.sortOrder || 0) - Number(b.data.sortOrder || 0))
    || String(a.data.title || '').localeCompare(String(b.data.title || ''));
  if (sort === 'price_asc') rows.sort((a: any, b: any) => Number(a.data.basePriceKobo) - Number(b.data.basePriceKobo) || bySortOrder(a, b));
  else if (sort === 'price_desc') rows.sort((a: any, b: any) => Number(b.data.basePriceKobo) - Number(a.data.basePriceKobo) || bySortOrder(a, b));
  else if (sort === 'duration') rows.sort((a: any, b: any) => Number(a.data.durationMinutes) - Number(b.data.durationMinutes) || bySortOrder(a, b));
  else rows.sort(bySortOrder);
  const total = rows.length;
  const off = Math.max(Number(offset) || 0, 0);
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return {
    services: rows.slice(off, off + lim).map((r: any) => serviceView(r.id, r.data, { admin })),
    total,
  };
}

async function loadService(idOrSlug: any) {
  const id = slugify(idOrSlug);
  if (!id) throw new ApiError(404, 'Catalogue service not found', 'SERVICE_NOT_FOUND');
  const ref = fb.db.collection('catalogueServices').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Catalogue service not found', 'SERVICE_NOT_FOUND');
  return { ref, id, service: snap.data() };
}

async function createService(body: any = {}, actorUid: any) {
  const fields = parseServiceFields(body);
  const slug = slugify(body.slug || fields.title);
  if (!slug) throw new ApiError(400, 'A usable slug (or title) is required');
  const ref = fb.db.collection('catalogueServices').doc(slug);
  await fb.db.runTransaction(async (tx: any) => {
    const existing = await tx.get(ref);
    if (existing.exists) {
      throw new ApiError(409, `A catalogue service with slug "${slug}" already exists.`, 'SERVICE_EXISTS');
    }
    tx.set(ref, {
      ...fields, slug,
      createdBy: actorUid || null, updatedBy: actorUid || null,
      createdAt: nowTs(), updatedAt: nowTs(),
    });
  });
  Logger.info(`Catalogue service created: ${slug} (active=${fields.active})`);
  const { service } = await loadService(slug);
  return serviceView(slug, service, { admin: true });
}

async function updateService(idOrSlug: any, body: any = {}, actorUid: any) {
  const { ref, id, service } = await loadService(idOrSlug);
  if (body.slug !== undefined && slugify(body.slug) !== id) {
    throw new ApiError(400, 'slug is immutable after creation; create a new service instead', 'SLUG_IMMUTABLE');
  }
  const fields = parseServiceFields(body, service);
  await ref.update({ ...fields, updatedBy: actorUid || null, updatedAt: nowTs() });
  const { service: updated } = await loadService(id);
  return serviceView(id, updated, { admin: true });
}

async function deleteService(idOrSlug: any) {
  const { ref, id } = await loadService(idOrSlug);
  await ref.delete();
  Logger.info(`Catalogue service deleted: ${id} (existing job snapshots are unaffected)`);
  return { id, deleted: true };
}

/** Reorder: body order = [serviceIds in desired order]; sets sortOrder 10,20,… */
async function reorderServices(order: any, actorUid: any) {
  if (!Array.isArray(order) || order.length === 0 || order.length > 200) {
    throw new ApiError(400, 'order must be a non-empty array of service ids (max 200)');
  }
  const ids = [...new Set(order.map((v: any) => slugify(v)).filter(Boolean))];
  const refs = ids.map((id: any) => fb.db.collection('catalogueServices').doc(id));
  const snaps = await Promise.all(refs.map((r: any) => r.get()));
  const missing = ids.filter((id: any, i: any) => !snaps[i].exists);
  if (missing.length) {
    throw new ApiError(404, `Unknown catalogue service(s): ${missing.join(', ')}`, 'SERVICE_NOT_FOUND');
  }
  await Promise.all(refs.map((ref: any, i: any) => ref.update({
    sortOrder: (i + 1) * 10, updatedBy: actorUid || null, updatedAt: nowTs(),
  })));
  return listServices({ admin: true, limit: 100 });
}

/**
 * Example drafts: realistic Nigerian home services with PLACEHOLDER prices.
 * Always created inactive + isExample; idempotent by slug (existing services
 * are never overwritten). The owner edits price/scope, then activates.
 */
const EXAMPLE_SERVICES = [
  {
    title: 'AC servicing (split unit)', trade: 'AC technicians', category: 'AC & cooling',
    basePriceKobo: 1_500_000, durationMinutes: 90, sortOrder: 10,
    description: 'Routine service for one split-unit air conditioner: filters and coils cleaned, drain checked, cooling performance tested.',
    inclusions: ['Filter and evaporator coil cleaning', 'Drain line flush and check', 'Outdoor unit rinse', 'Cooling and airflow test'],
    exclusions: ['Gas refilling (quoted separately if needed)', 'Replacement parts', 'Relocation or new installation'],
    addOns: [
      { label: 'Extra split unit', priceDeltaKobo: 1_200_000, durationDeltaMinutes: 45 },
      { label: 'Gas top-up (if pressure is low)', priceDeltaKobo: 2_500_000, durationDeltaMinutes: 20, allowQuantity: false },
    ],
  },
  {
    title: 'Deep cleaning — 2-bedroom flat', trade: 'Home cleaners', category: 'Cleaning',
    basePriceKobo: 3_500_000, durationMinutes: 240, sortOrder: 20,
    description: 'Top-to-bottom deep clean of a 2-bedroom flat, including kitchen degreasing and bathroom descaling.',
    inclusions: ['All rooms dusted, swept and mopped', 'Kitchen surfaces and cooker degreased', 'Bathrooms descaled and sanitised', 'Windows cleaned inside'],
    exclusions: ['Upholstery shampooing', 'Exterior/windows outside', 'Post-construction debris removal'],
    addOns: [
      { label: 'Extra bedroom', priceDeltaKobo: 800_000, durationDeltaMinutes: 45 },
      { label: 'Extra bathroom', priceDeltaKobo: 500_000, durationDeltaMinutes: 30 },
      { label: 'Fridge deep clean', priceDeltaKobo: 600_000, durationDeltaMinutes: 30, allowQuantity: false },
    ],
  },
  {
    title: 'Regular house cleaning', trade: 'Home cleaners', category: 'Cleaning',
    basePriceKobo: 1_800_000, durationMinutes: 180, sortOrder: 30,
    description: 'Standard recurring clean for a flat or duplex: floors, surfaces, kitchen and bathrooms.',
    inclusions: ['Sweeping and mopping', 'Surface dusting', 'Kitchen wipe-down', 'Bathroom cleaning'],
    exclusions: ['Deep descaling/degreasing', 'Laundry and ironing', 'Window exterior'],
    addOns: [
      { label: 'Extra bedroom', priceDeltaKobo: 500_000, durationDeltaMinutes: 30 },
      { label: 'Ironing (per basket)', priceDeltaKobo: 400_000, durationDeltaMinutes: 30 },
    ],
  },
  {
    title: 'Generator servicing', trade: 'Generator repairers', category: 'Generator & power',
    basePriceKobo: 2_000_000, durationMinutes: 120, sortOrder: 40,
    description: 'Routine service for a petrol generator: oil change, plug and filter check, load test.',
    inclusions: ['Engine oil change (oil included up to 1L)', 'Spark plug check/clean', 'Air filter cleaning', 'Load and voltage test'],
    exclusions: ['Major engine repairs', 'Replacement parts beyond plug/filter', 'Diesel generators above 10kVA'],
    addOns: [
      { label: 'Extra generator', priceDeltaKobo: 1_500_000, durationDeltaMinutes: 60 },
      { label: 'Battery check and terminal clean', priceDeltaKobo: 300_000, durationDeltaMinutes: 15, allowQuantity: false },
    ],
  },
  {
    title: 'Leak repair visit', trade: 'Plumbers', category: 'Plumbing',
    basePriceKobo: 1_200_000, durationMinutes: 90, sortOrder: 50,
    description: 'Find and fix one accessible plumbing leak (tap, connector, trap or exposed pipe joint).',
    inclusions: ['Leak tracing', 'Labour to repair one leak point', 'Pressure test after repair'],
    exclusions: ['Replacement parts (agreed via proforma before purchase)', 'Breaking walls/floors', 'Borehole or pump work'],
    addOns: [
      { label: 'Extra leak point', priceDeltaKobo: 700_000, durationDeltaMinutes: 45 },
    ],
  },
  {
    title: 'Drain unblocking', trade: 'Plumbers', category: 'Plumbing',
    basePriceKobo: 1_500_000, durationMinutes: 90, sortOrder: 60,
    description: 'Clear one blocked sink, shower or floor drain and confirm free flow.',
    inclusions: ['Manual/mechanical unblocking', 'Trap cleaning', 'Flow test'],
    exclusions: ['Main sewer line excavation', 'Replacement pipework'],
    addOns: [
      { label: 'Extra drain', priceDeltaKobo: 800_000, durationDeltaMinutes: 40 },
    ],
  },
  {
    title: 'Electrical fault diagnosis', trade: 'Electricians', category: 'Electrical',
    basePriceKobo: 1_000_000, durationMinutes: 60, sortOrder: 70,
    description: 'Diagnose one electrical fault (tripping breaker, dead socket circuit, flickering lights) and quote the fix.',
    inclusions: ['Circuit testing', 'Fault isolation', 'Written fix quote in chat'],
    exclusions: ['Repair labour beyond minor reconnection', 'Replacement parts', 'Full rewiring'],
    addOns: [
      { label: 'Extra circuit diagnosis', priceDeltaKobo: 600_000, durationDeltaMinutes: 30 },
    ],
  },
  {
    title: 'Ceiling fan installation', trade: 'Electricians', category: 'Electrical',
    basePriceKobo: 800_000, durationMinutes: 60, sortOrder: 80,
    description: 'Install one ceiling fan on an existing ceiling point and test all speeds.',
    inclusions: ['Mounting and wiring to existing point', 'Balancing check', 'Speed and light test'],
    exclusions: ['Fan purchase', 'New ceiling point wiring', 'Concrete drilling for new hooks'],
    addOns: [
      { label: 'Extra ceiling fan', priceDeltaKobo: 600_000, durationDeltaMinutes: 40 },
    ],
  },
  {
    title: 'Water heater installation', trade: 'Plumbers', category: 'Plumbing',
    basePriceKobo: 2_500_000, durationMinutes: 150, sortOrder: 90,
    description: 'Install one electric storage water heater on existing plumbing and power points.',
    inclusions: ['Mounting and connection', 'Leak and heating test', 'Safety valve check'],
    exclusions: ['Heater purchase', 'New plumbing runs', 'Electrical rewiring'],
    addOns: [
      { label: 'Extra water heater', priceDeltaKobo: 2_000_000, durationDeltaMinutes: 90 },
    ],
  },
  {
    title: 'Inverter system check', trade: 'Electricians', category: 'Generator & power',
    basePriceKobo: 1_200_000, durationMinutes: 60, sortOrder: 100,
    description: 'Health check for an inverter and battery bank: voltages, charging, connections and load test.',
    inclusions: ['Battery voltage/health readings', 'Terminal cleaning and tightening', 'Charge and load test', 'Findings summary in chat'],
    exclusions: ['Battery replacement', 'Inverter repair', 'Solar panel work'],
    addOns: [
      { label: 'Extra battery bank', priceDeltaKobo: 700_000, durationDeltaMinutes: 30 },
    ],
  },
  {
    title: 'Gate welding repair', trade: 'Welders', category: 'Welding & metalwork',
    basePriceKobo: 2_000_000, durationMinutes: 150, sortOrder: 110,
    description: 'On-site welding repair for one metal gate: broken hinge, frame crack or latch point.',
    inclusions: ['On-site welding labour', 'Grinding and touch-up primer on repair', 'Gate swing/latch test'],
    exclusions: ['Full gate fabrication', 'Replacement steel sections beyond small patches', 'Painting the whole gate'],
    addOns: [
      { label: 'Extra repair point', priceDeltaKobo: 900_000, durationDeltaMinutes: 45 },
    ],
  },
  {
    title: 'Interior painting — one room', trade: 'Painters', category: 'Painting',
    basePriceKobo: 4_500_000, durationMinutes: 360, sortOrder: 120,
    description: 'Paint the walls of one standard room (up to about 4m x 4m), two coats, furniture covered and edges taped.',
    inclusions: ['Surface prep and minor crack filling', 'Two coats of paint (paint included)', 'Furniture covering and cleanup'],
    exclusions: ['Ceiling painting', 'Wall screeding/plastering', 'Exterior walls'],
    addOns: [
      { label: 'Extra room', priceDeltaKobo: 3_500_000, durationDeltaMinutes: 240 },
      { label: 'Ceiling painting (per room)', priceDeltaKobo: 1_200_000, durationDeltaMinutes: 60 },
    ],
  },
];

async function seedExamples(actorUid: any) {
  const created: string[] = [];
  const skipped: string[] = [];
  for (const example of EXAMPLE_SERVICES) {
    const slug = slugify(example.title);
    const ref = fb.db.collection('catalogueServices').doc(slug);
    let wasCreated = false;
    await fb.db.runTransaction(async (tx: any) => {
      const existing = await tx.get(ref);
      if (existing.exists) return;
      tx.set(ref, {
        title: example.title,
        slug,
        trade: example.trade,
        category: example.category,
        description: example.description,
        inclusions: example.inclusions,
        exclusions: example.exclusions,
        basePriceKobo: example.basePriceKobo,
        durationMinutes: example.durationMinutes,
        citiesServed: ['Abuja'],
        areasServed: ['Life Camp'],
        imageUrl: null,
        active: false, // INACTIVE draft until the owner reviews price/scope
        sortOrder: example.sortOrder,
        addOns: parseAddOns(example.addOns.map((a: any) => ({
          label: a.label,
          price_delta_kobo: a.priceDeltaKobo,
          duration_delta_minutes: a.durationDeltaMinutes,
          allow_quantity: a.allowQuantity,
        }))),
        isExample: true,
        createdBy: actorUid || null, updatedBy: actorUid || null,
        createdAt: nowTs(), updatedAt: nowTs(),
      });
      wasCreated = true;
    });
    (wasCreated ? created : skipped).push(slug);
  }
  Logger.info(`Catalogue examples seeded: ${created.length} created (inactive), ${skipped.length} already present`);
  return { created, skipped, active: false };
}

/* ---------------- Artisan opt-in ---------------- */

async function getPreferences(uid: any) {
  const snap = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!snap.exists) throw new ApiError(404, 'Artisan profile not found', 'ARTISAN_NOT_FOUND');
  const profile = snap.data();
  return {
    opt_in: profile.catalogueOptIn === true,
    opt_out_service_ids: Array.isArray(profile.catalogueOptOutServiceIds)
      ? profile.catalogueOptOutServiceIds : [],
  };
}

async function updatePreferences(uid: any, body: any = {}) {
  const snap = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!snap.exists) throw new ApiError(404, 'Artisan profile not found', 'ARTISAN_NOT_FOUND');
  const update: DocData = { updatedAt: nowTs() };
  const optIn = body.opt_in ?? body.optIn ?? body.catalogue_opt_in;
  if (optIn !== undefined) {
    if (typeof optIn !== 'boolean') throw new ApiError(400, 'opt_in must be true or false');
    update.catalogueOptIn = optIn;
  }
  const optOuts = body.opt_out_service_ids ?? body.optOutServiceIds;
  if (optOuts !== undefined) {
    if (!Array.isArray(optOuts) || optOuts.length > 200) {
      throw new ApiError(400, 'opt_out_service_ids must be an array of service ids (max 200)');
    }
    update.catalogueOptOutServiceIds = [...new Set(optOuts.map((v: any) => slugify(v)).filter(Boolean))];
  }
  await fb.db.collection('artisanProfiles').doc(uid).update(update);
  return getPreferences(uid);
}

/* ---------------- Eligibility + invites ---------------- */

function locationText(location: any) {
  if (!location) return '';
  if (typeof location === 'string') return location;
  return [location.address, location.area, location.lga, location.city, location.state]
    .filter(Boolean).join(' ');
}

function artisanServesCity(profile: any, service: any, bookingCity: any) {
  const cities = Array.isArray(service.citiesServed) ? service.citiesServed : [];
  if (cities.length === 0) return true;
  const wanted = [bookingCity, ...cities].filter(Boolean).map((c: any) => String(c).toLowerCase());
  const declared = [
    ...(Array.isArray(profile.serviceAreas) ? profile.serviceAreas : []),
    ...(Array.isArray(profile.citiesServed) ? profile.citiesServed : []),
    ...(Array.isArray(profile.service_areas) ? profile.service_areas : []),
  ].map((c: any) => String(c).toLowerCase());
  if (declared.some((d: any) => wanted.includes(d))) return true;
  const text = locationText(profile.location_details || profile.location).toLowerCase();
  return wanted.some((city: any) => city && text.includes(city));
}

/**
 * Why an artisan cannot take this catalogue booking, or null when eligible.
 * Reasons: self | artisan_not_found | not_verified | unavailable |
 * wrong_trade | not_opted_in | service_opted_out | city_not_served |
 * slot_unavailable.
 */
async function ineligibility(jobId: any, job: any, service: any, artisanId: any, profile: any = undefined) {
  if (artisanId === job.clientId) return 'self';
  if (await Safety.isBlockedPair(job.clientId, artisanId)) return 'blocked';
  let data = profile;
  if (data === undefined) {
    const snap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
    if (!snap.exists) return 'artisan_not_found';
    data = snap.data();
  }
  if (data.suspended === true) return 'suspended';
  if (!isVerified(data)) return 'not_verified';
  if (!isAvailable(data)) return 'unavailable';
  if (normalizeTrade(data.trade) !== normalizeTrade(service.trade)) return 'wrong_trade';
  if (data.catalogueOptIn !== true) return 'not_opted_in';
  const optOuts = Array.isArray(data.catalogueOptOutServiceIds) ? data.catalogueOptOutServiceIds : [];
  if (optOuts.includes(service.slug || job.catalogueServiceId)) return 'service_opted_out';
  if (!artisanServesCity(data, service, job.catalogueCity)) return 'city_not_served';
  const scheduledFor = scheduledOf(job);
  if (scheduledFor) {
    const slot = await Scheduling.checkArtisanSlot(
      artisanId, scheduledFor, Number(job.durationMinutes) || service.durationMinutes || 120,
      { excludeJobId: jobId },
    ).catch(() => ({ ok: false }));
    if (!slot.ok) return 'slot_unavailable';
  }
  return null;
}

async function writeInvite(jobId: any, job: any, service: any, artisanId: any) {
  const ref = fb.db.collection('catalogueInvites').doc(inviteIdFor(jobId, artisanId));
  const existing = await ref.get();
  if (existing.exists && existing.data().status === 'invited') return false;
  await ref.set({
    jobId, artisanId, clientId: job.clientId, serviceId: job.catalogueServiceId,
    status: 'invited',
    createdAt: existing.exists ? existing.data().createdAt : nowTs(),
    updatedAt: nowTs(),
  }, { merge: true });
  const snapshot = job.catalogueSnapshot || {};
  const deadline = deadlineOf(job);
  await notify(artisanId, {
    type: 'catalogue_invited',
    message: `Fixed-price booking available: ${snapshot.title || service.title} for ₦${Number(snapshot.totalPrice || 0).toLocaleString('en-NG')}. First artisan to accept gets the job${deadline ? ` (accept by ${Scheduling.formatLagos(deadline)})` : ''}.`,
    jobId, amount: snapshot.totalPrice, trade: service.trade,
  }).catch(() => {});
  return true;
}

/** Invite eligible opted-in artisans, best matching rank first, up to cap. */
async function inviteForJob(jobId: any, job: any, service: any) {
  const cap = inviteLimit();
  // Artiva Pro: extra slots beyond the base cap, Pro artisans only
  // (docs/ARTIVA_PRO.md); eligibility is never overridden.
  const hardCap = cap + ArtivaPro.extraInvites();
  const snap = await fb.db.collection('artisanProfiles').limit(500).get();
  const candidates: any[] = [];
  for (const doc of snap.docs) {
    const profile = doc.data();
    // Cheap filters first; slot check only for survivors.
    if (doc.id === job.clientId) continue;
    if (!isVerified(profile) || !isAvailable(profile)) continue;
    if (normalizeTrade(profile.trade) !== normalizeTrade(service.trade)) continue;
    if (profile.catalogueOptIn !== true) continue;
    const optOuts = Array.isArray(profile.catalogueOptOutServiceIds)
      ? profile.catalogueOptOutServiceIds : [];
    if (optOuts.includes(service.slug || job.catalogueServiceId)) continue;
    if (!artisanServesCity(profile, service, job.catalogueCity)) continue;
    const isPro = ArtivaPro.profileProEntitled(profile);
    candidates.push({
      artisanId: doc.id,
      profile,
      isPro,
      score: MatchingService.calculatePriorityScore({
        avgRating: profile.reputation_score || 0,
        completedJobs: profile.completed_jobs || 0,
        responseSpeedMinutes: profile.avgResponseMinutes,
        isVerified: true,
        trustTier: profile.trustTier || null,
        isPro,
      }),
    });
  }
  const pool: Set<any> = job.orgId
    ? await Organizations.preferredArtisanIds(job.orgId).catch(() => new Set())
    : new Set();
  candidates.sort((a: any, b: any) => (Number(pool.has(b.artisanId)) - Number(pool.has(a.artisanId))) || (b.score - a.score));
  const invited: string[] = [];
  for (const candidate of candidates) {
    if (invited.length >= hardCap) break;
    if (invited.length >= cap && !candidate.isPro) continue;
    const reason = await ineligibility(jobId, job, service, candidate.artisanId, candidate.profile);
    if (reason) continue;
    if (await writeInvite(jobId, job, service, candidate.artisanId)) invited.push(candidate.artisanId);
  }
  Logger.info(`Catalogue invites for job ${jobId} (${job.catalogueServiceId}): ${invited.length} invited`);
  return invited;
}

/* ---------------- Booking ---------------- */

function parseSelectedAddOns(service: any, raw: any) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, 'selected_add_ons must be an array');
  if (raw.length > 20) throw new ApiError(400, 'selected_add_ons can list at most 20 options');
  const byId = new Map<string, any>((service.addOns || []).map((a: any) => [a.id, a]));
  const merged = new Map<string, any>();
  for (const entry of raw) {
    const item = typeof entry === 'string' ? { id: entry } : (entry || {});
    const id = slugify(item.id || item.add_on_id || '');
    const addOn = byId.get(id);
    if (!addOn) throw new ApiError(400, `Unknown add-on for this service: ${id || '(missing id)'}`);
    let quantity = item.quantity === undefined ? 1 : Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      throw new ApiError(400, `quantity for add-on "${addOn.label}" must be a whole number between 1 and 20`);
    }
    if (addOn.allowQuantity === false && quantity !== 1) {
      throw new ApiError(400, `Add-on "${addOn.label}" can only be selected once`);
    }
    const prev = merged.get(id);
    const totalQty = (prev?.quantity || 0) + quantity;
    if (totalQty > 20 || (addOn.allowQuantity === false && totalQty > 1)) {
      throw new ApiError(400, `Quantity for add-on "${addOn.label}" is too high`);
    }
    merged.set(id, { addOn, quantity: totalQty });
  }
  return [...merged.values()].map(({ addOn, quantity }: any) => ({
    id: addOn.id,
    label: addOn.label,
    quantity,
    priceDeltaKobo: Number(addOn.priceDeltaKobo || 0),
    lineTotalKobo: Number(addOn.priceDeltaKobo || 0) * quantity,
    durationDeltaMinutes: addOn.durationDeltaMinutes ?? null,
  }));
}

function bookingCityOf(body: any, location: any, service: any) {
  const raw = body.city
    || (location && typeof location === 'object' ? location.city : null)
    || null;
  if (raw) return String(raw).trim().slice(0, 80);
  const text = locationText(location);
  const m = /\(([^)]+)\)\s*$/.exec(text.trim());
  if (m) return m[1].trim().slice(0, 80);
  const cities = Array.isArray(service.citiesServed) ? service.citiesServed : [];
  if (cities.length === 1) return cities[0];
  const hit = cities.find((c: any) => text.toLowerCase().includes(String(c).toLowerCase()));
  return hit || null;
}

/**
 * Book a catalogue service: freeze the price snapshot on a new job and
 * invite eligible artisans. No payment is taken here — checkout happens
 * after an artisan accepts, through the normal escrow flow.
 */
async function bookService(idOrSlug: any, uid: any, body: any = {}, nowDate: any = new Date()): Promise<any> {
  await Safety.assertNotSuspended(uid);
  const { id, service } = await loadService(idOrSlug);
  if (service.active !== true) {
    throw new ApiError(404, 'This service is not available for booking.', 'SERVICE_NOT_AVAILABLE');
  }

  const selectedAddOns = parseSelectedAddOns(service, body.selected_add_ons ?? body.selectedAddOns);
  const addOnsTotalKobo = selectedAddOns.reduce((sum: any, a: any) => sum + a.lineTotalKobo, 0);
  const totalPriceKobo = Number(service.basePriceKobo) + addOnsTotalKobo;
  // Org booking (optional): limits/approval on the frozen total; over-limit
  // creates an approval request and NO job/invites.
  const orgContext = await Organizations.resolveBookingContext(uid, body, {
    mode: 'catalogue', amountKobo: totalPriceKobo,
  });
  if (orgContext?.approvalRequired) {
    return { approval_required: true, approval: orgContext.approval };
  }
  const location = orgContext ? orgContext.location : (body.location_details ?? body.location ?? null);
  const addressText = locationText(location).trim();
  if (!addressText) {
    throw new ApiError(400, 'location (address/area) is required so the artisan can find you');
  }
  const city = orgContext ? orgContext.property.city : bookingCityOf(body, location, service);
  const cities = Array.isArray(service.citiesServed) ? service.citiesServed : [];
  if (cities.length > 0) {
    if (!city) {
      throw new ApiError(
        400,
        `Please include your city — this service is currently offered in: ${cities.join(', ')}.`,
        'CITY_REQUIRED',
        { cities_served: cities },
      );
    }
    if (!cities.some((c: any) => String(c).toLowerCase() === city.toLowerCase())) {
      throw new ApiError(
        400,
        `This service is not offered in ${city} yet. Currently offered in: ${cities.join(', ')}.`,
        'CITY_NOT_SERVED',
        { cities_served: cities },
      );
    }
  }

  if (totalPriceKobo < MIN_PRICE_KOBO) {
    throw new ApiError(400, 'The selected options bring the total below the minimum job value.', 'INVALID_AMOUNT');
  }
  if (totalPriceKobo > MAX_PRICE_KOBO) {
    throw new ApiError(400, 'The selected options exceed the maximum supported job value.', 'INVALID_AMOUNT');
  }
  const durationMinutes = Math.min(1440, Math.max(15,
    Number(service.durationMinutes || 120)
    + selectedAddOns.reduce((sum: any, a: any) => sum + (Number(a.durationDeltaMinutes) || 0) * a.quantity, 0)));

  const schedule = Scheduling.parseSchedule({ ...body, duration_minutes: durationMinutes }, { now: nowDate });
  const windowHours = acceptWindowHours(body);
  let deadline = new Date(nowDate.getTime() + windowHours * HOUR_MS);
  if (schedule.scheduledFor) {
    // Artisans must accept before the slot, with time for the client to pay.
    const latestAccept = new Date(schedule.scheduledFor.getTime() - 30 * 60 * 1000);
    if (latestAccept.getTime() < nowDate.getTime() + 10 * 60 * 1000) {
      throw new ApiError(
        400,
        'This service is scheduled too soon for an artisan to accept and for payment to be held. Schedule it at least an hour ahead, or book as soon as possible.',
        'SCHEDULED_TOO_SOON',
      );
    }
    if (deadline > latestAccept) deadline = latestAccept;
  }

  const notes = String(body.notes ?? body.description ?? '').trim().slice(0, 2000);
  const photos = (Array.isArray(body.photos) ? body.photos : [])
    .filter((p: any) => typeof p === 'string' && p.startsWith('https://')).slice(0, 10);
  const price = nairaOf(totalPriceKobo);

  const snapshot = {
    serviceId: id,
    slug: service.slug || id,
    title: service.title,
    trade: service.trade,
    category: service.category || service.trade,
    basePriceKobo: Number(service.basePriceKobo),
    addOns: selectedAddOns,
    addOnsTotalKobo,
    totalPriceKobo,
    totalPrice: price,
    durationMinutes,
    inclusions: Array.isArray(service.inclusions) ? service.inclusions : [],
    exclusions: Array.isArray(service.exclusions) ? service.exclusions : [],
    citiesServed: cities,
    bookedAt: nowDate.toISOString(),
  };

  const newJob = {
    clientId: uid, client_id: uid,
    artisanId: null, artisan_id: null,
    trade: service.trade, trade_needed: service.trade,
    title: service.title,
    description: notes
      ? `${service.title} (fixed-price catalogue booking). Client notes: ${notes}`
      : `${service.title} (fixed-price catalogue booking).`,
    location, location_details: location,
    ...Organizations.jobStamp(orgContext, totalPriceKobo),
    urgency: schedule.scheduledFor ? 'Scheduled' : 'Today',
    scheduledFor: schedule.scheduledFor, scheduled_for: schedule.scheduledFor,
    scheduledLocal: schedule.scheduledLocal,
    durationMinutes,
    budget: price, job_value: price, locked_job_value: price,
    photos,
    status: 'open',
    mode: 'catalogue',
    catalogueStatus: 'open',
    catalogueServiceId: id,
    catalogueSlug: service.slug || id,
    catalogueSnapshot: snapshot,
    catalogueDeadline: deadline,
    catalogueCity: city,
    quoteStatus: null, quoteDeadline: null, quote_deadline: null,
    quoteInviteLimit: null, quoteExtended: false, acceptedQuoteId: null,
    escrowStatus: 'unfunded', escrow_status: 'unfunded',
    tracking_state: 'awaiting_departure',
    // Booking attribution (e.g. booked from an artisan's public profile).
    source: body.source === 'public_profile' ? 'public_profile' : null,
    sourceArtisanId: body.source === 'public_profile'
      ? String(body.source_artisan_id || body.sourceArtisanId || '').slice(0, 128) || null : null,
    sourceArtisanSlug: body.source === 'public_profile'
      ? slugify(body.source_artisan_slug || body.sourceArtisanSlug || '') || null : null,
    createdAt: nowTs(), updatedAt: nowTs(),
  };
  const docRef = await fb.db.collection('jobs').add(newJob);
  await Organizations.markApprovalConsumed(orgContext, docRef.id);
  await analytics('catalogue_booked', uid, { jobId: docRef.id, serviceId: id, totalPriceKobo });

  let invited: string[] = [];
  let inviteError = null;
  try {
    invited = await inviteForJob(docRef.id, newJob, service);
  } catch (err: any) {
    // The booking exists; surface the invite failure honestly. The client
    // can cancel/convert, and ops can see the open booking.
    Logger.error(`Catalogue invites failed for job ${docRef.id}: ${err.message}`);
    inviteError = 'Artisans could not be invited automatically. If nobody accepts, you can convert this to an open job.';
  }
  Logger.info(`Catalogue booking ${docRef.id}: ${id} ₦${price} (${invited.length} invited)`);
  return {
    job: jobView(docRef.id, newJob),
    invited_count: invited.length,
    accept_deadline: deadline.toISOString(),
    price_breakdown: {
      base_price_kobo: snapshot.basePriceKobo,
      add_ons_kobo: addOnsTotalKobo,
      total_price_kobo: totalPriceKobo,
      platform_fee_kobo: PLATFORM_FEE_KOBO,
      total_with_fee_kobo: totalPriceKobo + PLATFORM_FEE_KOBO,
    },
    ...(inviteError ? { invite_error: inviteError } : {}),
  };
}

/* ---------------- Accept / decline / inbox ---------------- */

async function loadJob(id: any) {
  const ref = fb.db.collection('jobs').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
  return { ref, job: snap.data() };
}

function assertCatalogueOpen(job: any, nowDate: any = new Date()) {
  if (job.mode !== 'catalogue' || job.catalogueStatus !== 'open') {
    throw new ApiError(
      409,
      job.catalogueStatus === 'accepted'
        ? 'Another artisan already accepted this booking.'
        : job.catalogueStatus === 'expired'
          ? 'This catalogue booking has expired without an artisan accepting.'
          : 'This job is not an open catalogue booking.',
      job.catalogueStatus === 'accepted' ? 'CATALOGUE_FILLED'
        : job.catalogueStatus === 'expired' ? 'CATALOGUE_EXPIRED' : 'CATALOGUE_NOT_OPEN',
    );
  }
  const deadline = deadlineOf(job);
  if (deadline && nowDate >= deadline) {
    throw new ApiError(409, 'The accept window for this catalogue booking has passed.', 'CATALOGUE_EXPIRED');
  }
  if (job.status !== 'open') {
    throw new ApiError(409, `Job is ${job.status}; it can no longer be accepted.`, 'JOB_CLOSED');
  }
}

/** First accept wins, transactionally, at the frozen catalogue price. */
async function acceptBooking(jobId: any, uid: any, nowDate: any = new Date()) {
  const { ref: jobRef, job } = await loadJob(jobId);
  if (job.clientId === uid) {
    throw new ApiError(403, 'You cannot accept your own booking.', 'OWN_JOB');
  }
  assertCatalogueOpen(job, nowDate);
  if (!['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) {
    throw new ApiError(409, 'Payment is already held for this job.', 'JOB_LOCKED');
  }
  const inviteRef = fb.db.collection('catalogueInvites').doc(inviteIdFor(jobId, uid));
  const inviteSnap = await inviteRef.get();
  if (!inviteSnap.exists || inviteSnap.data().status !== 'invited') {
    throw new ApiError(403, 'You were not invited to this catalogue booking (or you already declined it).', 'NOT_INVITED');
  }
  const { service } = await loadService(job.catalogueServiceId).catch(() => ({
    service: {
      slug: job.catalogueSlug, title: job.title, trade: job.trade,
      durationMinutes: job.durationMinutes, citiesServed: job.catalogueSnapshot?.citiesServed || [],
    },
  }));
  const reason = await ineligibility(jobId, job, service, uid);
  if (reason) {
    throw new ApiError(
      409,
      reason === 'slot_unavailable'
        ? 'You are not available for this booking slot.'
        : 'You are not currently eligible for this catalogue booking.',
      'ARTISAN_INELIGIBLE',
      { reason },
    );
  }
  const snapshot = job.catalogueSnapshot || {};
  const price = nairaOf(snapshot.totalPriceKobo ?? Math.round(Number(job.budget || 0) * 100));
  const invitesSnap = await fb.db.collection('catalogueInvites').where('jobId', '==', jobId).get();
  const others = invitesSnap.docs.filter((d: any) => d.data().artisanId !== uid && d.data().status === 'invited');
  const matchId = `${jobId}_${uid}`;

  await fb.db.runTransaction(async (tx: any) => {
    const freshSnap = await tx.get(jobRef);
    const fresh = freshSnap.data();
    assertCatalogueOpen(fresh, nowDate); // concurrent winner -> CATALOGUE_FILLED
    if (fresh.artisanId) {
      throw new ApiError(409, 'Another artisan already accepted this booking.', 'CATALOGUE_FILLED');
    }
    const freshInvite = await tx.get(inviteRef);
    if (!freshInvite.exists || freshInvite.data().status !== 'invited') {
      throw new ApiError(403, 'You were not invited to this catalogue booking.', 'NOT_INVITED');
    }
    tx.update(jobRef, {
      artisanId: uid, artisan_id: uid,
      status: 'matched',
      budget: price, job_value: price, locked_job_value: price,
      catalogueStatus: 'accepted',
      catalogueAcceptedAt: nowTs(),
      artisanAcceptedAt: nowTs(),
      updatedAt: nowTs(),
    });
    tx.update(inviteRef, { status: 'accepted', updatedAt: nowTs() });
    others.forEach((d: any) => tx.update(d.ref, { status: 'filled', updatedAt: nowTs() }));
    tx.set(fb.db.collection('matches').doc(matchId), {
      matchId, jobId, clientId: job.clientId, artisanId: uid,
      status: 'accepted', score: null, catalogueServiceId: job.catalogueServiceId,
      agreedPrice: price, createdAt: nowTs(), updatedAt: nowTs(),
    }, { merge: true });
  });

  const profileSnap = await fb.db.collection('artisanProfiles').doc(uid).get();
  const artisan = profileSnap.exists ? publicArtisan(uid, profileSnap.data()) : null;
  await notify(job.clientId, {
    type: 'catalogue_accepted',
    message: `${artisan?.first_name || 'An artisan'} accepted your ${snapshot.title || job.title} booking at the fixed price of ₦${price.toLocaleString('en-NG')}. Pay through escrow in the app to confirm.`,
    jobId, amount: price, trade: job.trade,
  }).catch(() => {});
  await Promise.all(others.map((d: any) => notify(d.data().artisanId, {
    type: 'catalogue_filled',
    message: `The ${snapshot.title || job.title} booking was accepted by another artisan. Thank you for being available.`,
    jobId, trade: job.trade,
  }).catch(() => {})));
  await analytics('catalogue_accepted', uid, { jobId, serviceId: job.catalogueServiceId, price });
  Logger.info(`Catalogue booking ${jobId} accepted by ${uid} at ₦${price}`);

  const updatedJob = {
    ...job, artisanId: uid, artisan_id: uid, status: 'matched',
    budget: price, job_value: price, locked_job_value: price, catalogueStatus: 'accepted',
  };
  return {
    job: jobView(jobId, updatedJob),
    match_id: matchId,
    agreed_price: price,
    artisan,
  };
}

async function declineBooking(jobId: any, uid: any) {
  const { job } = await loadJob(jobId);
  const inviteRef = fb.db.collection('catalogueInvites').doc(inviteIdFor(jobId, uid));
  const snap = await inviteRef.get();
  if (!snap.exists) throw new ApiError(404, 'You were not invited to this booking.', 'NOT_INVITED');
  if (snap.data().status === 'declined') return { job_id: jobId, status: 'declined' }; // idempotent
  if (snap.data().status !== 'invited') {
    throw new ApiError(409, `This invitation is ${snap.data().status} and cannot be declined.`, 'INVITE_CLOSED');
  }
  await inviteRef.update({ status: 'declined', updatedAt: nowTs() });
  Logger.info(`Catalogue invite declined: job ${jobId} by ${uid} (${job.catalogueServiceId})`);
  return { job_id: jobId, status: 'declined' };
}

/** Artisan inbox: own invitations + job views (no client contact info). */
async function inbox(uid: any) {
  const snap = await fb.db.collection('catalogueInvites').where('artisanId', '==', uid).limit(200).get();
  const rows = [];
  for (const doc of snap.docs) {
    const inv = doc.data();
    const jobSnap = await fb.db.collection('jobs').doc(inv.jobId).get();
    if (!jobSnap.exists) continue;
    const job = jobSnap.data();
    rows.push({
      id: doc.id, invite_id: doc.id, job_id: inv.jobId, artisan_id: inv.artisanId,
      service_id: inv.serviceId, status: inv.status,
      job: jobView(inv.jobId, job),
      accept_deadline: toIso(deadlineOf(job)),
      catalogue_status: job.catalogueStatus || null,
      created_at: toIso(inv.createdAt), updated_at: toIso(inv.updatedAt),
    });
  }
  rows.sort((a: any, b: any) => String(a.accept_deadline || '9999').localeCompare(String(b.accept_deadline || '9999')));
  return rows;
}

/* ---------------- Close / convert / expiry ---------------- */

/**
 * Client closes an unaccepted booking: cancel it, or convert the same job
 * to open matching (catalogue price becomes the target budget; price is no
 * longer fixed). Allowed while open or expired, before any payment.
 */
async function closeBooking(jobId: any, uid: any, action: any) {
  const { job } = await loadJob(jobId);
  if (job.clientId !== uid) {
    throw new ApiError(403, 'Only the client who booked this service can do that.', 'PERMISSION_DENIED');
  }
  if (!['cancel', 'convert'].includes(action)) {
    throw new ApiError(400, "action must be 'cancel' or 'convert'");
  }
  if (job.mode !== 'catalogue' || !['open', 'expired'].includes(job.catalogueStatus)) {
    throw new ApiError(409, 'This catalogue booking is already closed or accepted.', 'CATALOGUE_NOT_OPEN');
  }
  if (!['unfunded', 'pending'].includes(job.escrowStatus || 'unfunded')) {
    throw new ApiError(409, 'Payment is already held for this job; it cannot be closed here.', 'JOB_LOCKED');
  }
  const updated = await sweepClose(jobId, job, { action, actorUid: uid });
  await analytics('catalogue_closed', uid, { jobId, action });
  return jobView(jobId, updated);
}

async function sweepClose(jobId: any, job: any, { action, actorUid, jobAlreadyCancelled = false }: any) {
  const invitesSnap = await fb.db.collection('catalogueInvites').where('jobId', '==', jobId).get();
  const openInvites = invitesSnap.docs.filter((d: any) => d.data().status === 'invited');
  const jobUpdate = action === 'cancel'
    ? {
      ...(jobAlreadyCancelled ? {} : {
        status: 'cancelled', cancelReason: 'catalogue_booking_closed',
        cancelledBy: actorUid, noResponseDeadline: fb.FieldValue.delete(),
      }),
      catalogueStatus: 'cancelled', updatedAt: nowTs(),
    }
    : {
      mode: 'match', catalogueStatus: 'converted', status: 'open',
      locked_job_value: null, // price becomes a target budget, no longer fixed
      catalogueConvertedAt: nowTs(), updatedAt: nowTs(),
    };
  await fb.db.runTransaction(async (tx: any) => {
    const fresh = (await tx.get(fb.db.collection('jobs').doc(jobId))).data();
    if (jobAlreadyCancelled) {
      if (!['open', 'expired'].includes(fresh.catalogueStatus)) return;
    } else if (fresh.mode !== 'catalogue' || !['open', 'expired'].includes(fresh.catalogueStatus)) {
      throw new ApiError(409, 'This catalogue booking is already closed or accepted.', 'CATALOGUE_NOT_OPEN');
    }
    tx.update(fb.db.collection('jobs').doc(jobId), jobUpdate);
    openInvites.forEach((d: any) => tx.update(d.ref, { status: 'closed', updatedAt: nowTs() }));
  });
  await Promise.all(openInvites.map((d: any) => notify(d.data().artisanId, {
    type: 'catalogue_closed',
    message: action === 'cancel'
      ? `The ${job.title} catalogue booking was cancelled by the client.`
      : `The ${job.title} catalogue booking was converted to an open job; the client will choose through normal matching.`,
    jobId, trade: job.trade, dedupeState: action,
  }).catch(() => {})));
  return { ...job, ...jobUpdate };
}

/** Generic job cancel hook: close invites for an unaccepted booking. */
async function closeForCancel(jobId: any, job: any, actorUid: any) {
  if (!['open', 'expired'].includes(job.catalogueStatus)) return null;
  return sweepClose(jobId, job, { action: 'cancel', actorUid, jobAlreadyCancelled: true });
}

/** Expire bookings nobody accepted in time. Idempotent, per-job isolated. */
async function runCatalogueTasks(nowDate: any = new Date()) {
  const snap = await fb.db.collection('jobs').where('catalogueStatus', '==', 'open').limit(500).get();
  let expired = 0;
  const errors: any[] = [];
  for (const jobDoc of snap.docs) {
    const job = jobDoc.data();
    const jobId = jobDoc.id;
    try {
      const deadline = deadlineOf(job);
      if (!deadline || deadline > nowDate) continue;
      let claimed = false;
      await fb.db.runTransaction(async (tx: any) => {
        const fresh = (await tx.get(jobDoc.ref)).data();
        if (fresh.catalogueStatus !== 'open') return;
        const freshDeadline = deadlineOf(fresh);
        if (!freshDeadline || freshDeadline > nowDate) return;
        tx.update(jobDoc.ref, { catalogueStatus: 'expired', updatedAt: nowTs() });
        claimed = true;
      });
      if (!claimed) continue;
      const invitesSnap = await fb.db.collection('catalogueInvites').where('jobId', '==', jobId).get();
      const openInvites = invitesSnap.docs.filter((d: any) => d.data().status === 'invited');
      await Promise.all(openInvites.map((d: any) => d.ref.update({ status: 'expired', updatedAt: nowTs() })));
      await Promise.all([
        notify(job.clientId, {
          type: 'catalogue_expired',
          message: `No artisan accepted your ${job.title} booking in time, and no payment was taken. You can convert it to an open job or cancel it in the app.`,
          jobId, trade: job.trade, dedupeState: deadline.toISOString(),
        }).catch(() => {}),
        ...openInvites.map((d: any) => notify(d.data().artisanId, {
          type: 'catalogue_expired',
          message: `The ${job.title} catalogue booking expired without being accepted.`,
          jobId, trade: job.trade, dedupeState: deadline.toISOString(),
        }).catch(() => {})),
      ]);
      expired++;
    } catch (err: any) {
      Logger.error(`Catalogue expiry failed for job ${jobId}: ${err.message}`);
      errors.push({ jobId, error: err.message });
    }
  }
  return { expired, errors };
}

export {
  slugify,
  serviceView,
  listServices,
  loadService,
  createService,
  updateService,
  deleteService,
  reorderServices,
  seedExamples,
  EXAMPLE_SERVICES,
  getPreferences,
  updatePreferences,
  ineligibility,
  inviteForJob,
  bookService,
  acceptBooking,
  declineBooking,
  inbox,
  closeBooking,
  closeForCancel,
  runCatalogueTasks,
  assertCatalogueOpen,
  inviteLimit,
  PLATFORM_FEE_KOBO,
};
