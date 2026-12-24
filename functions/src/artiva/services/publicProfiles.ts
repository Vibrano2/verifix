import * as crypto from 'crypto';
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso, jobView, notify, analytics, requirePositiveAmount } from '../helpers';
import { signFilePath } from '../fileLinks';
import { normalizeTrade } from './matching';
import * as Scheduling from './scheduling';
import * as Catalogue from './catalogue';
import * as Safety from './safety';
import * as Organizations from './organizations';

/**
 * Public artisan profiles + SEO.
 *
 * Privacy contract: the public payload/HTML is built field-by-field here —
 * never by spreading the stored profile. Phone, email, bank details, NIN,
 * ID documents and exact address are never read into a public response
 * (privateArtisans is not touched at all), and contact details that an
 * artisan/client typed into free text (bio, tagline, reviews) are scrubbed.
 * Only VERIFIED artisans who have not opted out are public; unverified,
 * opted-out and unknown slugs all return the identical 404.
 *
 * Slugs: artisanProfiles.publicSlug + artisanSlugs/{slug} index
 * {artisanId, redirectTo?} claimed transactionally (same pattern as
 * referralCodes). Generated from name+trade on first need; artisan/admin
 * can change it, the old slug stays as a permanent redirect.
 *
 * Collections/fields:
 * - artisanProfiles: publicSlug, publicProfileOptOut, bio, serviceAreas[],
 *   portfolioPhotos[] (uploads/artisan-photos/* paths — uploads now live in
 *   Firebase Storage at uploads/<kind>/..., paths unchanged — or https URLs, max 12;
 *   falls back to legacy work_photos), profileViews (counter).
 * - profileViewDedupe/{sha256(date|artisanId|ip|ua)} — hash only, no PII;
 *   a visitor counts once per artisan per day.
 * - jobs: source ('public_profile'), sourceArtisanId, sourceArtisanSlug
 *   for booking attribution (direct hire and catalogue bookings alike).
 *
 * SEO: sitemap.xml, robots.txt and crawler HTML (meta/OG/Twitter/JSON-LD)
 * are served by the backend; canonical URLs come from FRONTEND_URL. The
 * frontend .htaccess routes crawlers to these endpoints and everyone else
 * to the SPA (see public/.htaccess + docs/PUBLIC_PROFILES_SEO.md).
 * AggregateRating is emitted only when real reviews exist; response-time
 * is computed from real accept timestamps or omitted — never fabricated.
 */

const now = () => fb.FieldValue.serverTimestamp();
const MAX_PORTFOLIO = 12;
const RESERVED_SLUGS = new Set([
  'admin', 'api', 'artisan', 'artisans', 'catalogue', 'login', 'signup',
  'register', 'dashboard', 'wallet', 'jobs', 'job', 'services', 'service',
  'sitemap', 'robots', 'seo', 'public', 'me', 'artiva', 'support', 'help',
  'about', 'terms', 'privacy', 'find-artisans', 'become-an-artisan',
]);
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const slugify = Catalogue.slugify;
const isVerified = (p: any) => Boolean(p && (p.isVerified || p.verified || p.is_verified));
const isPublicProfile = (p: any) => isVerified(p) && p.publicProfileOptOut !== true;
const notFound = () => new ApiError(404, 'Artisan profile not found', 'PROFILE_NOT_FOUND');

function frontendBase() {
  return (process.env.FRONTEND_URL || '').replace(/\/$/, '');
}
function canonicalUrl(path: any) {
  const base = frontendBase();
  return base ? `${base}${path}` : path;
}

function escapeHtml(value: any) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON for <script type="application/ld+json">: no </script> breakout. */
function jsonLdScript(data: any) {
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  return `<script type="application/ld+json">${json}</script>`;
}

/** Remove phone/email/URL contact details from public free text. */
function scrubContact(text: any) {
  return String(text || '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[hidden]')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[hidden]')
    .replace(/(?:\+?234|0)[\s-]?\d{3}[\s-]?\d{3}[\s-]?\d{4}\b/g, '[hidden]')
    .replace(/\b\d{11}\b/g, '[hidden]')
    .trim();
}

function artisanName(p: any) {
  const first = p.first_name || p.firstName || (p.name ? String(p.name).split(' ')[0] : '');
  const last = p.last_name || p.lastName || (p.name ? String(p.name).split(' ').slice(1).join(' ') : '');
  return p.name || [first, last].filter(Boolean).join(' ') || 'Artisan';
}

/**
 * Public location: city + areas only. Exact address is never exposed:
 * object locations contribute only city/lga/area fields, string locations
 * only the "Area (City)" pattern or a short single-segment value.
 */
function publicLocation(p: any) {
  const areas = (Array.isArray(p.serviceAreas) ? p.serviceAreas : [])
    .map((a: any) => String(a || '').trim().slice(0, 60)).filter(Boolean).slice(0, 10);
  const loc = p.location_details || p.location || null;
  let city = '';
  if (loc && typeof loc === 'object') {
    city = String(loc.city || '').trim().slice(0, 60);
    if (!areas.length) {
      const area = String(loc.area || loc.lga || '').trim().slice(0, 60);
      if (area) areas.push(area);
    }
  } else if (typeof loc === 'string' && loc.trim()) {
    const match = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(loc.trim());
    if (match) {
      if (!areas.length) areas.push(match[1].trim().slice(0, 60));
      city = match[2].trim().slice(0, 60);
    } else if (!loc.includes(',') && loc.trim().length <= 40 && !/\d/.test(loc)) {
      city = loc.trim();
    }
    // Anything else (street addresses, long strings) stays private.
  }
  if (p.city && !city) city = String(p.city).trim().slice(0, 60);
  return { city: city || null, areas };
}

function portfolioEntries(p: any) {
  const raw = Array.isArray(p.portfolioPhotos) && p.portfolioPhotos.length
    ? p.portfolioPhotos
    : (Array.isArray(p.work_photos) ? p.work_photos : (Array.isArray(p.workPhotos) ? p.workPhotos : []));
  return raw
    .filter((e: any) => typeof e === 'string'
      && (/^https:\/\//.test(e) || /^uploads\/artisan-photos\/[a-f0-9]{16,}\.(?:jpg|png|webp)$/.test(e)))
    .slice(0, MAX_PORTFOLIO);
}

function photoUrl(p: any) {
  const url = p.avatar_url || p.avatarUrl || null;
  return typeof url === 'string' && /^https:\/\//.test(url) ? url : null;
}

/* ---------------- Slugs ---------------- */

function baseSlugFor(p: any) {
  const fromNameTrade = slugify(`${artisanName(p)} ${normalizeTrade(p.trade) || p.trade || ''}`);
  return (fromNameTrade || slugify(artisanName(p)) || 'artisan').slice(0, 60).replace(/-+$/, '');
}

async function claimSlug(uid: any, candidate: any) {
  const indexRef = fb.db.collection('artisanSlugs').doc(candidate);
  let claimed = false;
  await fb.db.runTransaction(async (tx: any) => {
    const snap = await tx.get(indexRef);
    if (snap.exists && snap.data().artisanId !== uid) return;
    if (snap.exists && snap.data().redirectTo) return; // a redirect slug stays a redirect
    tx.set(indexRef, { artisanId: uid, slug: candidate, createdAt: now() }, { merge: true });
    claimed = true;
  });
  return claimed;
}

/** Return the artisan's stable public slug, generating + claiming it once. */
async function ensureSlug(uid: any, profile?: any) {
  let p = profile;
  if (!p) {
    const snap = await fb.db.collection('artisanProfiles').doc(uid).get();
    if (!snap.exists) throw new ApiError(404, 'Artisan profile not found', 'ARTISAN_NOT_FOUND');
    p = snap.data();
  }
  const existing = typeof p.publicSlug === 'string' ? slugify(p.publicSlug) : '';
  if (existing && existing === p.publicSlug) {
    // Backfill the lookup index for legacy rows.
    const indexRef = fb.db.collection('artisanSlugs').doc(existing);
    const indexSnap = await indexRef.get();
    if (!indexSnap.exists) {
      await indexRef.set({ artisanId: uid, slug: existing, createdAt: now() }, { merge: true });
    }
    return existing;
  }
  const base = baseSlugFor(p);
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    if (RESERVED_SLUGS.has(candidate)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await claimSlug(uid, candidate)) {
      await fb.db.collection('artisanProfiles').doc(uid)
        .set({ publicSlug: candidate, updatedAt: now() }, { merge: true });
      return candidate;
    }
  }
  throw new Error('Could not generate a unique profile slug; please retry.');
}

/** Resolve a slug (following redirects) to { artisanId, slug, redirectedFrom } or null. */
async function resolveSlug(rawSlug: any) {
  let slug = slugify(rawSlug);
  if (!slug) return null;
  const redirectedFrom = slug;
  for (let hop = 0; hop < 5; hop++) {
    // eslint-disable-next-line no-await-in-loop
    const snap = await fb.db.collection('artisanSlugs').doc(slug).get();
    if (!snap.exists) return null;
    const data = snap.data();
    if (data.redirectTo && data.redirectTo !== slug) {
      slug = slugify(data.redirectTo);
      continue;
    }
    if (!data.artisanId) return null;
    return {
      artisanId: data.artisanId,
      slug,
      redirectedFrom: redirectedFrom !== slug ? redirectedFrom : null,
    };
  }
  return null;
}

function validateSlug(raw: any) {
  const slug = String(raw || '').trim().toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length < 3 || slug.length > 60) {
    throw new ApiError(400, 'Slug must be 3-60 characters: lowercase letters, numbers and single hyphens.', 'INVALID_SLUG');
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw new ApiError(400, 'That slug is reserved. Please choose another.', 'INVALID_SLUG');
  }
  return slug;
}

/**
 * Change an artisan's slug (own profile or admin). The old slug becomes a
 * permanent redirect; a slug owned by someone else (or an existing
 * redirect) cannot be taken.
 */
async function changeSlug(uid: any, rawSlug: any) {
  const slug = validateSlug(rawSlug);
  const profileRef = fb.db.collection('artisanProfiles').doc(uid);
  const snap = await profileRef.get();
  if (!snap.exists) throw new ApiError(404, 'Artisan profile not found', 'ARTISAN_NOT_FOUND');
  const current = snap.data().publicSlug || null;
  if (current === slug) return { slug, previous_slug: current, changed: false };
  const indexRef = fb.db.collection('artisanSlugs').doc(slug);
  await fb.db.runTransaction(async (tx: any) => {
    const indexSnap = await tx.get(indexRef);
    if (indexSnap.exists && indexSnap.data().artisanId !== uid) {
      throw new ApiError(409, 'That profile link is already taken.', 'SLUG_TAKEN');
    }
    if (indexSnap.exists && indexSnap.data().redirectTo) {
      throw new ApiError(409, 'That profile link was used before and redirects elsewhere.', 'SLUG_TAKEN');
    }
    tx.set(indexRef, { artisanId: uid, slug, createdAt: now() }, { merge: true });
    if (current) {
      tx.set(
        fb.db.collection('artisanSlugs').doc(current),
        { artisanId: uid, slug: current, redirectTo: slug, updatedAt: now() },
        { merge: true },
      );
    }
    tx.set(profileRef, { publicSlug: slug, slugChangedAt: now(), updatedAt: now() }, { merge: true });
  });
  Logger.info(`Public slug changed for ${uid}: ${current || '(none)'} -> ${slug}`);
  return { slug, previous_slug: current, changed: true };
}

/* ---------------- Public profile data ---------------- */

function ratingSummary(ratings: any) {
  const scores = ratings.map((r: any) => Number(r.score)).filter((s: any) => Number.isFinite(s) && s >= 1 && s <= 5);
  if (!scores.length) return { rating: null, review_count: 0 };
  const avg = scores.reduce((a: any, b: any) => a + b, 0) / scores.length;
  return { rating: Math.round(avg * 10) / 10, review_count: scores.length };
}

async function loadRatings(artisanId: any, limit: any = 500) {
  const snap = await fb.db.collection('ratings').where('artisanId', '==', artisanId).limit(limit).get();
  return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
}

async function loadArtisanJobs(artisanId: any, limit: any = 1000) {
  const snap = await fb.db.collection('jobs').where('artisanId', '==', artisanId).limit(limit).get();
  return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
}

function completedCount(profile: any, jobs: any) {
  const counted = jobs.filter((j: any) => j.status === 'completed').length;
  const stored = Number(profile.completed_jobs ?? profile.completedJobs ?? 0);
  return Math.max(counted, Number.isFinite(stored) ? stored : 0);
}

/**
 * Median time from job creation to artisan acceptance, from real
 * timestamps only. Omitted unless at least 3 samples exist.
 */
function responseTime(jobs: any) {
  const samples: number[] = [];
  for (const job of jobs) {
    const created = Scheduling.toDate(job.createdAt || job.created_at);
    const accepted = Scheduling.toDate(job.artisanAcceptedAt);
    if (created && accepted && accepted > created) {
      samples.push((accepted.getTime() - created.getTime()) / 60000);
    }
  }
  if (samples.length < 3) return null;
  samples.sort((a: any, b: any) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  const label = median < 60
    ? `Usually responds within ${Math.max(1, Math.round(median))} mins`
    : median < 60 * 24
      ? `Usually responds within ${Math.round(median / 60)} hrs`
      : `Usually responds within ${Math.round(median / 60 / 24)} days`;
  return { median_minutes: Math.round(median), sample_size: samples.length, label };
}

async function availabilitySummary(artisanId: any) {
  try {
    const availability = await Scheduling.getAvailability(artisanId);
    if (!availability.configured) return { configured: false, days: [], label: null };
    const days = Object.entries(availability.weekly || {})
      .filter(([, windows]: any) => Array.isArray(windows) && windows.length)
      .map(([day]: any) => DAY_NAMES[Number(day)])
      .filter(Boolean);
    return {
      configured: true,
      days,
      label: days.length ? `Available ${days.join(', ')}` : null,
    };
  } catch {
    return { configured: false, days: [], label: null };
  }
}

/** Catalogue services this artisan accepts (opted in, trade-matched, not opted out). */
async function acceptedCatalogueServices(profile: any, city: any) {
  if (profile.catalogueOptIn !== true) return [];
  const optOuts = new Set(Array.isArray(profile.catalogueOptOutServiceIds)
    ? profile.catalogueOptOutServiceIds : []);
  const { services } = await Catalogue.listServices({ trade: profile.trade, limit: 100 });
  return services
    .filter((s: any) => !optOuts.has(s.id))
    .filter((s: any) => !city || !s.cities_served.length
      || s.cities_served.some((c: any) => c.toLowerCase() === city.toLowerCase()))
    .slice(0, 20)
    .map((s: any) => ({
      id: s.id, slug: s.slug, title: s.title, trade: s.trade,
      base_price_kobo: s.base_price_kobo, base_price: s.base_price,
      duration_minutes: s.duration_minutes,
      url: `/catalogue/${s.slug}`,
    }));
}

async function reviewViews(ratings: any, profile: any) {
  const sorted = [...ratings]
    .filter((r: any) => Number.isFinite(Number(r.score)))
    .sort((a: any, b: any) => {
      const da = Scheduling.toDate(a.createdAt); const db = Scheduling.toDate(b.createdAt);
      return (db ? db.getTime() : 0) - (da ? da.getTime() : 0);
    })
    .slice(0, 20);
  const clientIds = [...new Set(sorted.map((r: any) => r.clientId).filter(Boolean))];
  const jobIds = [...new Set(sorted.map((r: any) => r.jobId).filter(Boolean))];
  const [clients, jobs] = await Promise.all([
    Promise.all(clientIds.map(async (id: any) => {
      const snap = await fb.db.collection('users').doc(id).get();
      return [id, snap.exists ? snap.data() : {}];
    })),
    Promise.all(jobIds.map(async (id: any) => {
      const snap = await fb.db.collection('jobs').doc(id).get();
      return [id, snap.exists ? snap.data() : {}];
    })),
  ]);
  const clientById = new Map<string, any>(clients as any);
  const jobById = new Map<string, any>(jobs as any);
  return sorted.map((r: any) => {
    const client = clientById.get(r.clientId) || {};
    const firstName = String(client.first_name || client.firstName
      || (client.name ? String(client.name).split(' ')[0] : '') || 'Client').trim().slice(0, 40);
    const job = jobById.get(r.jobId) || {};
    return {
      client_first_name: firstName,
      rating: Number(r.score),
      text: scrubContact(r.review || '').slice(0, 2000),
      trade: job.trade || job.trade_needed || profile.trade || '',
      created_at: toIso(r.createdAt),
    };
  });
}

function cardView(uid: any, p: any, slug: any, ratings: any) {
  const { city, areas } = publicLocation(p);
  const summary = ratingSummary(ratings || []);
  const trust = require('./trust').storedTrust(p);
  return {
    trust_tier: trust.tier,
    trust_tier_label: trust.tier_label,
    trust_badges: trust.badges,
    // Artiva Pro chip, only while entitled (recomputed from mirror dates).
    is_pro: require('./artivaPro').profileProEntitled(p),
    plan: require('./artivaPro').profileProEntitled(p) ? 'pro' : 'free',
    id: uid,
    slug,
    url: `/artisan/${slug}`,
    name: artisanName(p),
    photo_url: photoUrl(p),
    trade: p.trade || '',
    services: (Array.isArray(p.services) ? p.services : (Array.isArray(p.skills) ? p.skills : []))
      .map(String).slice(0, 20),
    tagline: scrubContact(p.tagline || '').slice(0, 300),
    city,
    service_areas: areas,
    verified: true,
    is_available: Boolean(p.is_available ?? p.available),
    experience_years: Number(p.experience_years ?? p.experienceYears ?? 0),
    hourly_rate: Number(p.hourly_rate ?? p.hourlyRate ?? 0),
    rating: summary.rating,
    review_count: summary.review_count,
    completed_jobs: Number(p.completed_jobs ?? p.completedJobs ?? 0),
  };
}

/**
 * Full public profile by slug. Throws the identical 404 for unknown,
 * unverified and opted-out profiles.
 */
async function getPublicProfile(rawSlug: any) {
  const resolved = await resolveSlug(rawSlug);
  if (!resolved) throw notFound();
  const snap = await fb.db.collection('artisanProfiles').doc(resolved.artisanId).get();
  if (!snap.exists) throw notFound();
  const p = snap.data();
  if (!isPublicProfile(p)) throw notFound();
  const slug = p.publicSlug || resolved.slug;
  const { city } = publicLocation(p);
  const [ratings, jobs, availability, catalogueServices] = await Promise.all([
    loadRatings(resolved.artisanId),
    loadArtisanJobs(resolved.artisanId),
    availabilitySummary(resolved.artisanId),
    acceptedCatalogueServices(p, city),
  ]);
  const summary = ratingSummary(ratings);
  const portfolio = portfolioEntries(p).map((entry: any, index: any) => ({
    url: `/api/public/artisans/${slug}/portfolio/${index}`,
    external: /^https:\/\//.test(entry),
  }));
  const profile = {
    ...cardView(resolved.artisanId, p, slug, ratings),
    bio: scrubContact(p.bio || p.tagline || '').slice(0, 2000),
    completed_jobs: completedCount(p, jobs),
    rating: summary.rating,
    review_count: summary.review_count,
    reviews: await reviewViews(ratings, p),
    portfolio,
    catalogue_services: catalogueServices,
    availability,
    response_time: responseTime(jobs),
    member_since: toIso(p.createdAt || p.created_at),
    canonical_url: canonicalUrl(`/artisan/${slug}`),
  };
  return { profile, artisanId: resolved.artisanId, slug, redirectedFrom: resolved.redirectedFrom };
}

async function loadPublicArtisans(limit: any = 1000) {
  const snap = await fb.db.collection('artisanProfiles').limit(limit).get();
  return snap.docs
    .map((d: any) => ({ id: d.id, data: d.data() }))
    .filter(({ data }: any) => isPublicProfile(data));
}

async function ratingsByArtisan(ids: any) {
  const byId = new Map<string, any[]>(ids.map((id: any): [string, any[]] => [id, []]));
  if (!ids.length) return byId;
  for (let i = 0; i < ids.length; i += 30) {
    const chunk = ids.slice(i, i + 30);
    // eslint-disable-next-line no-await-in-loop
    const snap = await fb.db.collection('ratings').where('artisanId', 'in', chunk).limit(1000).get();
    snap.forEach((d: any) => {
      const r = d.data();
      if (byId.has(r.artisanId)) (byId.get(r.artisanId) as any[]).push(r);
    });
  }
  return byId;
}

function matchesTrade(profileTrade: any, wanted: any) {
  if (!wanted) return true;
  const wantedSlug = slugify(wanted);
  return slugify(normalizeTrade(profileTrade)) === wantedSlug
    || slugify(profileTrade) === wantedSlug
    || normalizeTrade(profileTrade) === normalizeTrade(wanted);
}

function matchesCity(p: any, wanted: any) {
  if (!wanted) return true;
  const wantedSlug = slugify(wanted);
  const { city, areas } = publicLocation(p);
  return slugify(city || '') === wantedSlug
    || areas.some((a: any) => slugify(a) === wantedSlug);
}

async function cardsFor(rows: any) {
  const withSlugs: any[] = [];
  for (const row of rows) {
    // Slugs are generated lazily for verified artisans who lack one.
    // eslint-disable-next-line no-await-in-loop
    const slug = row.data.publicSlug || await ensureSlug(row.id, row.data);
    withSlugs.push({ ...row, slug });
  }
  const ratings = await ratingsByArtisan(withSlugs.map((r: any) => r.id));
  return withSlugs.map((r: any) => cardView(r.id, r.data, r.slug, ratings.get(r.id)));
}

/**
 * Public directory: verified, not opted out. trade/city/tier filters,
 * sort=recommended|tier|rating|completed (default recommended: trust
 * tier, then completed jobs), paged.
 */
async function listDirectory({ trade, city, search, tier, sort, page, limit }: any = {}) {
  const Trust = require('./trust');
  let rows = await loadPublicArtisans();
  if (trade) rows = rows.filter(({ data }: any) => matchesTrade(data.trade, trade));
  if (city) rows = rows.filter(({ data }: any) => matchesCity(data, city));
  if (tier && tier !== 'All') {
    if (!Trust.TIERS.includes(tier)) {
      throw new ApiError(400, `tier must be one of: ${Trust.TIERS.join(', ')}`, 'INVALID_TIER');
    }
    rows = rows.filter(({ data }: any) => Trust.storedTrust(data).tier === tier);
  }
  if (search) {
    const q = String(search).trim().toLowerCase();
    rows = rows.filter(({ data }: any) => [artisanName(data), data.trade, ...(data.services || [])]
      .some((v: any) => String(v || '').toLowerCase().includes(q)));
  }
  const tierOf = (data: any) => Trust.tierRank(Trust.storedTrust(data).tier);
  const byTier = (a: any, b: any) => tierOf(b.data) - tierOf(a.data);
  const byCompleted = (a: any, b: any) => Number(b.data.completed_jobs || 0) - Number(a.data.completed_jobs || 0);
  const byRating = (a: any, b: any) => Number(b.data.reputation_score || 0) - Number(a.data.reputation_score || 0);
  const byName = (a: any, b: any) => artisanName(a.data).localeCompare(artisanName(b.data));
  if (sort === 'tier') rows.sort((a: any, b: any) => byTier(a, b) || byCompleted(a, b) || byName(a, b));
  else if (sort === 'rating') rows.sort((a: any, b: any) => byRating(a, b) || byCompleted(a, b) || byName(a, b));
  else if (sort === 'completed') rows.sort((a: any, b: any) => byCompleted(a, b) || byName(a, b));
  else if (!sort || sort === 'recommended') rows.sort((a: any, b: any) => byTier(a, b) || byCompleted(a, b) || byName(a, b));
  else throw new ApiError(400, 'sort must be one of: recommended, tier, rating, completed', 'INVALID_SORT');
  const total = rows.length;
  const lim = Math.min(Math.max(Number(limit) || 24, 1), 48);
  const pg = Math.max(Number(page) || 1, 1);
  const pageRows = rows.slice((pg - 1) * lim, pg * lim);
  return {
    artisans: await cardsFor(pageRows),
    total,
    page: pg,
    limit: lim,
    total_pages: Math.max(1, Math.ceil(total / lim)),
  };
}

function titleCaseSlug(slug: any) {
  return String(slug || '').split('-').filter(Boolean)
    .map((w: any) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/**
 * Trade/city landing data from real records only. 404 when neither
 * artisans nor catalogue services exist for the combination.
 */
async function landingData(tradeSlug: any, citySlug: any) {
  const trade = slugify(tradeSlug);
  const city = slugify(citySlug);
  if (!trade || !city) throw new ApiError(404, 'Service page not found', 'LANDING_NOT_FOUND');
  const rows = (await loadPublicArtisans())
    .filter(({ data }: any) => matchesTrade(data.trade, trade) && matchesCity(data, city));
  const { services } = await Catalogue.listServices({ trade, city: titleCaseSlug(city), limit: 100 });
  const catalogueServices = services.filter((s: any) => matchesTrade(s.trade, trade));
  if (!rows.length && !catalogueServices.length) {
    throw new ApiError(404, 'Service page not found', 'LANDING_NOT_FOUND');
  }
  const Trust = require('./trust');
  rows.sort((a: any, b: any) => Trust.tierRank(Trust.storedTrust(b.data).tier)
    - Trust.tierRank(Trust.storedTrust(a.data).tier)
    || Number(b.data.completed_jobs || 0) - Number(a.data.completed_jobs || 0));
  const cards = await cardsFor(rows.slice(0, 24));
  const allRatings = cards.flatMap((c: any) => (c.rating ? [{ score: c.rating, count: c.review_count }] : []));
  const reviewTotal = allRatings.reduce((sum: any, r: any) => sum + r.count, 0);
  const avgRating = reviewTotal
    ? Math.round((allRatings.reduce((sum: any, r: any) => sum + r.score * r.count, 0) / reviewTotal) * 10) / 10
    : null;
  const prices = catalogueServices.map((s: any) => s.base_price_kobo).filter((n: any) => n > 0);
  const tradeLabel = (rows[0] && rows[0].data.trade)
    || (catalogueServices[0] && catalogueServices[0].trade)
    || titleCaseSlug(trade);
  const cityLabel = titleCaseSlug(city);
  return {
    trade: tradeLabel,
    trade_slug: trade,
    city: cityLabel,
    city_slug: city,
    url: `/services/${trade}/${city}`,
    canonical_url: canonicalUrl(`/services/${trade}/${city}`),
    artisans: cards,
    catalogue_services: catalogueServices.map((s: any) => ({
      id: s.id, slug: s.slug, title: s.title, trade: s.trade,
      base_price_kobo: s.base_price_kobo, base_price: s.base_price,
      duration_minutes: s.duration_minutes, url: `/catalogue/${s.slug}`,
    })),
    stats: {
      artisan_count: rows.length,
      catalogue_service_count: catalogueServices.length,
      completed_jobs: rows.reduce((sum: any, r: any) => sum + Number(r.data.completed_jobs || 0), 0),
      review_count: reviewTotal,
      average_rating: avgRating,
      price_from_kobo: prices.length ? Math.min(...prices) : null,
      price_to_kobo: prices.length ? Math.max(...prices) : null,
    },
  };
}

/* ---------------- Views + booking attribution ---------------- */

/**
 * Count a profile view, deduped per visitor per day. Only a hash of
 * date|artisan|ip|user-agent is stored — no IP or user-agent PII.
 */
async function recordView(rawSlug: any, { ip = '', userAgent = '', viewerUid = null }: any = {}) {
  const resolved = await resolveSlug(rawSlug);
  if (!resolved) throw notFound();
  const snap = await fb.db.collection('artisanProfiles').doc(resolved.artisanId).get();
  if (!snap.exists || !isPublicProfile(snap.data())) throw notFound();
  const current = Number(snap.data().profileViews || 0);
  if (viewerUid && viewerUid === resolved.artisanId) {
    return { counted: false, views: current, reason: 'own_profile' };
  }
  const day = new Date().toISOString().slice(0, 10);
  const hash = crypto.createHash('sha256')
    .update(`${day}|${resolved.artisanId}|${ip}|${userAgent}`).digest('hex');
  const dedupeRef = fb.db.collection('profileViewDedupe').doc(hash);
  let counted = false;
  await fb.db.runTransaction(async (tx: any) => {
    const existing = await tx.get(dedupeRef);
    if (existing.exists) return;
    tx.set(dedupeRef, { artisanId: resolved.artisanId, day, createdAt: now() });
    tx.update(
      fb.db.collection('artisanProfiles').doc(resolved.artisanId),
      { profileViews: fb.FieldValue.increment(1) },
    );
    counted = true;
  });
  return { counted, views: current + (counted ? 1 : 0) };
}

/**
 * Direct hire from a public profile: a normal job at the client's budget,
 * directly matched to that artisan (same guards as rebook/select-artisan:
 * verified + available + slot check), attributed source=public_profile.
 * Payment/escrow then flows exactly like every other job.
 */
async function bookFromProfile(rawSlug: any, uid: any, body: any = {}): Promise<any> {
  const resolved = await resolveSlug(rawSlug);
  if (!resolved) throw notFound();
  const artisanId = resolved.artisanId;
  if (uid === artisanId) {
    throw new ApiError(400, 'You cannot book yourself from your own profile.', 'SELF_BOOKING');
  }
  const snap = await fb.db.collection('artisanProfiles').doc(artisanId).get();
  if (!snap.exists) throw notFound();
  const profile = snap.data();
  if (!isPublicProfile(profile)) throw notFound();
  await Safety.assertNotSuspended(uid);
  if (profile.suspended === true) {
    throw new ApiError(409, 'This artisan is currently unavailable.', 'ARTISAN_UNAVAILABLE', {
      reason: 'artisan_unavailable', artisan_id: artisanId, can_post_open_job: true,
    });
  }
  if (await Safety.isBlockedPair(uid, artisanId)) {
    throw new ApiError(403, 'You cannot book this artisan. If you blocked them, unblock them in the Safety Centre first.', 'BLOCKED');
  }
  const available = Boolean(profile.is_available ?? profile.available);
  if (!available) {
    throw new ApiError(409, 'This artisan is currently unavailable.', 'ARTISAN_UNAVAILABLE', {
      reason: 'artisan_unavailable', artisan_id: artisanId, can_post_open_job: true,
    });
  }
  const description = String(body.description || '').trim();
  if (!description) throw new ApiError(400, 'description is required');
  const budget = requirePositiveAmount(body.budget ?? body.job_value, 'budget');
  if (budget > 100_000_000) throw new ApiError(400, 'budget exceeds the maximum supported job value');
  const amountKobo = Math.round(budget * 100);
  const orgContext = await Organizations.resolveBookingContext(uid, {
    ...body, artisan_slug: rawSlug,
  }, { mode: 'direct', amountKobo });
  if (orgContext?.approvalRequired) {
    return { approval_required: true, approval: orgContext.approval };
  }
  const location = orgContext ? orgContext.location : (body.location_details ?? body.location ?? null);
  const locationText = typeof location === 'string'
    ? location.trim()
    : [location?.address, location?.area, location?.lga, location?.city].filter(Boolean).join(' ').trim();
  if (!locationText) throw new ApiError(400, 'location (address/area) is required so the artisan can find you');
  const trade = String(body.trade_needed || body.trade || profile.trade || '').trim();
  if (!trade) throw new ApiError(400, 'trade_needed is required');
  const schedule = Scheduling.parseSchedule(body);
  if (schedule.scheduledFor) {
    await Scheduling.assertArtisanSlot(artisanId, schedule.scheduledFor, schedule.durationMinutes || 120);
  }
  const slug = profile.publicSlug || resolved.slug;
  const photos = (Array.isArray(body.photos) ? body.photos : [])
    .filter((p: any) => typeof p === 'string' && p.startsWith('https://')).slice(0, 10);
  const newJob = {
    clientId: uid, client_id: uid,
    artisanId, artisan_id: artisanId,
    trade, trade_needed: trade,
    title: String(body.title || `${trade} service request`).trim().slice(0, 100),
    description: description.slice(0, 5000),
    location, location_details: location,
    ...Organizations.jobStamp(orgContext, amountKobo),
    urgency: schedule.scheduledFor ? 'Scheduled' : String(body.urgency || body.timing || 'Today').slice(0, 50),
    scheduledFor: schedule.scheduledFor, scheduled_for: schedule.scheduledFor,
    scheduledLocal: schedule.scheduledLocal, durationMinutes: schedule.durationMinutes,
    budget, job_value: budget, locked_job_value: budget,
    photos,
    status: 'matched',
    mode: 'match', quoteStatus: null, quoteDeadline: null, quote_deadline: null,
    quoteInviteLimit: null, quoteExtended: false, acceptedQuoteId: null,
    escrowStatus: 'unfunded', escrow_status: 'unfunded',
    tracking_state: 'awaiting_departure',
    source: 'public_profile', sourceArtisanId: artisanId, sourceArtisanSlug: slug,
    createdAt: now(), updatedAt: now(),
  };
  const docRef = await fb.db.collection('jobs').add(newJob);
  await Organizations.markApprovalConsumed(orgContext, docRef.id);
  const matchId = `${docRef.id}_${artisanId}`;
  await fb.db.collection('matches').doc(matchId).set({
    matchId, jobId: docRef.id, clientId: uid, artisanId,
    status: 'accepted', score: null, source: 'public_profile',
    createdAt: now(), updatedAt: now(),
  }, { merge: true });
  await notify(artisanId, {
    type: 'job_assigned',
    message: `A client booked you from your public profile for a ${trade} job.`,
    jobId: docRef.id, amount: budget, trade,
  }).catch(() => {});
  await analytics('profile_booking', uid, { jobId: docRef.id, artisanId, slug });
  Logger.info(`Profile booking: ${docRef.id} client ${uid} -> artisan ${artisanId} (${slug})`);
  const view = jobView(docRef.id, newJob);
  return { job: view, match_id: matchId, matched: true, artisan_id: artisanId, slug };
}

/* ---------------- Own profile editor + portfolio ---------------- */

async function loadOwnProfile(uid: any) {
  const snap = await fb.db.collection('artisanProfiles').doc(uid).get();
  if (!snap.exists) throw new ApiError(404, 'Artisan profile not found. Register first.', 'ARTISAN_NOT_FOUND');
  return { ref: fb.db.collection('artisanProfiles').doc(uid), profile: snap.data() };
}

async function ownProfile(uid: any) {
  const { profile } = await loadOwnProfile(uid);
  const slug = await ensureSlug(uid, profile);
  const fresh = (await fb.db.collection('artisanProfiles').doc(uid).get()).data() || profile;
  const { city, areas } = publicLocation(fresh);
  const jobs = await loadArtisanJobs(uid);
  const profileBookings = jobs.filter(
    (j: any) => j.source === 'public_profile' && j.sourceArtisanId === uid,
  );
  const portfolio = portfolioEntries(fresh).map((entry: any, index: any) => ({
    index,
    url: /^https:\/\//.test(entry) ? entry : signFilePath(`/api/public/me/portfolio/${uid}/${index}`),
    external: /^https:\/\//.test(entry),
  }));
  return {
    slug,
    url: `/artisan/${slug}`,
    canonical_url: canonicalUrl(`/artisan/${slug}`),
    is_verified: isVerified(fresh),
    public_opt_out: fresh.publicProfileOptOut === true,
    is_public: isPublicProfile(fresh),
    bio: fresh.bio || '',
    tagline: fresh.tagline || '',
    city,
    service_areas: areas,
    portfolio,
    portfolio_max: MAX_PORTFOLIO,
    stats: {
      views: Number(fresh.profileViews || 0),
      bookings_from_profile: profileBookings.length,
      completed_bookings_from_profile: profileBookings.filter((j: any) => j.status === 'completed').length,
    },
  };
}

/** Update own public-profile settings (or an artisan's, when admin). */
async function updateOwnProfile(uid: any, body: any = {}) {
  const { ref } = await loadOwnProfile(uid);
  const update: DocData = { updatedAt: now() };
  if (body.bio !== undefined) update.bio = String(body.bio || '').trim().slice(0, 2000);
  if (body.tagline !== undefined) update.tagline = String(body.tagline || '').trim().slice(0, 300);
  const areas = body.service_areas ?? body.serviceAreas;
  if (areas !== undefined) {
    if (!Array.isArray(areas) || areas.length > 10) {
      throw new ApiError(400, 'service_areas must be an array of at most 10 areas');
    }
    update.serviceAreas = [...new Set(areas.map((a: any) => String(a || '').trim().slice(0, 60)).filter(Boolean))];
  }
  const optOut = body.public_opt_out ?? body.publicOptOut;
  if (optOut !== undefined) {
    if (typeof optOut !== 'boolean') throw new ApiError(400, 'public_opt_out must be true or false');
    update.publicProfileOptOut = optOut;
  }
  if (Object.keys(update).length > 1) await ref.update(update);
  const slug = body.slug !== undefined ? (await changeSlug(uid, body.slug)).slug : null;
  const view = await ownProfile(uid);
  return { ...view, ...(slug ? { slug } : {}) };
}

async function addPortfolioPhoto(uid: any, uploadPath: any) {
  const { ref, profile } = await loadOwnProfile(uid);
  const entries = portfolioEntries(profile);
  if (entries.length >= MAX_PORTFOLIO) {
    throw new ApiError(409, `Portfolio is full (max ${MAX_PORTFOLIO} photos). Delete one first.`, 'PORTFOLIO_FULL');
  }
  const next = [...entries, uploadPath];
  await ref.update({ portfolioPhotos: next, updatedAt: now() });
  return ownProfile(uid);
}

async function removePortfolioPhoto(uid: any, index: any) {
  const { ref, profile } = await loadOwnProfile(uid);
  const entries = portfolioEntries(profile);
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= entries.length) {
    throw new ApiError(404, 'Portfolio photo not found', 'PHOTO_NOT_FOUND');
  }
  const [removed] = entries.splice(i, 1);
  await ref.update({ portfolioPhotos: entries, updatedAt: now() });
  return { removed, profile: await ownProfile(uid) };
}

async function reorderPortfolio(uid: any, order: any) {
  const { ref, profile } = await loadOwnProfile(uid);
  const entries = portfolioEntries(profile);
  if (!Array.isArray(order) || order.length !== entries.length
    || [...order].sort((a: any, b: any) => a - b).some((v: any, i: any) => v !== i)) {
    throw new ApiError(400, 'order must be a permutation of the current photo indexes', 'INVALID_ORDER');
  }
  await ref.update({ portfolioPhotos: order.map((i: any) => entries[i]), updatedAt: now() });
  return ownProfile(uid);
}

/** One portfolio entry for serving; public slug or own profile. */
async function portfolioEntry(rawSlug: any, index: any) {
  const resolved = await resolveSlug(rawSlug);
  if (!resolved) throw notFound();
  const snap = await fb.db.collection('artisanProfiles').doc(resolved.artisanId).get();
  if (!snap.exists || !isPublicProfile(snap.data())) throw notFound();
  const entry = portfolioEntries(snap.data())[Number(index)];
  if (!entry) throw new ApiError(404, 'Photo not found', 'PHOTO_NOT_FOUND');
  return /^https:\/\//.test(entry) ? { external: entry } : { path: entry };
}

async function ownPortfolioEntry(uid: any, index: any) {
  const { profile } = await loadOwnProfile(uid);
  const entry = portfolioEntries(profile)[Number(index)];
  if (!entry) throw new ApiError(404, 'Photo not found', 'PHOTO_NOT_FOUND');
  return /^https:\/\//.test(entry) ? { external: entry } : { path: entry };
}

/* ---------------- SEO: sitemap, robots, crawler HTML ---------------- */

function robotsTxt() {
  const lines = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Disallow: /admin',
    'Disallow: /login',
    'Disallow: /signup',
  ];
  if (frontendBase()) lines.push('', `Sitemap: ${canonicalUrl('/sitemap.xml')}`);
  return `${lines.join('\n')}\n`;
}

function lastmodOf(data: any) {
  const date = Scheduling.toDate(data.updatedAt || data.updated_at || data.createdAt);
  return date ? date.toISOString().slice(0, 10) : null;
}

async function sitemapXml() {
  const urls: any[] = [];
  const seen = new Set();
  const add = (path: any, lastmod: any, priority: any) => {
    const loc = canonicalUrl(path);
    if (seen.has(loc) || urls.length >= 5000) return;
    seen.add(loc);
    urls.push({ loc, lastmod, priority });
  };
  add('/', null, '1.0');
  add('/artisans', null, '0.9');
  add('/catalogue', null, '0.9');
  add('/find-artisans', null, '0.7');
  add('/how-it-works', null, '0.5');
  add('/become-an-artisan', null, '0.5');

  const artisans = await loadPublicArtisans(1000);
  const landings = new Set();
  for (const row of artisans.slice(0, 1000)) {
    // eslint-disable-next-line no-await-in-loop
    const slug = row.data.publicSlug || await ensureSlug(row.id, row.data);
    add(`/artisan/${slug}`, lastmodOf(row.data), '0.8');
    const { city } = publicLocation(row.data);
    const tradeSlug = slugify(normalizeTrade(row.data.trade) || row.data.trade);
    if (tradeSlug && city) landings.add(`/services/${tradeSlug}/${slugify(city)}`);
  }
  const { services } = await Catalogue.listServices({ limit: 100 });
  for (const service of services) {
    add(`/catalogue/${service.slug}`, null, '0.8');
    const tradeSlug = slugify(normalizeTrade(service.trade) || service.trade);
    for (const city of service.cities_served || []) {
      if (tradeSlug && city) landings.add(`/services/${tradeSlug}/${slugify(city)}`);
    }
  }
  [...landings].slice(0, 500).forEach((path: any) => add(path, null, '0.7'));

  const body = urls.map(({ loc, lastmod, priority }: any) => [
    '  <url>',
    `    <loc>${escapeHtml(loc)}</loc>`,
    ...(lastmod ? [`    <lastmod>${lastmod}</lastmod>`] : []),
    `    <priority>${priority}</priority>`,
    '  </url>',
  ].join('\n')).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

function htmlDocument({ title, description, canonical, image, jsonLd, bodyHtml }: any) {
  const safeTitle = escapeHtml(title);
  const safeDesc = escapeHtml(String(description || '').slice(0, 300));
  const safeCanonical = escapeHtml(canonical);
  const safeImage = image ? escapeHtml(image) : null;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<meta name="description" content="${safeDesc}">
<link rel="canonical" href="${safeCanonical}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Artiva">
<meta property="og:title" content="${safeTitle}">
<meta property="og:description" content="${safeDesc}">
<meta property="og:url" content="${safeCanonical}">
${safeImage ? `<meta property="og:image" content="${safeImage}">\n<meta name="twitter:card" content="summary_large_image">` : '<meta name="twitter:card" content="summary">'}
<meta name="twitter:title" content="${safeTitle}">
<meta name="twitter:description" content="${safeDesc}">
${safeImage ? `<meta name="twitter:image" content="${safeImage}">` : ''}
${jsonLd ? jsonLdScript(jsonLd) : ''}
</head>
<body>
${bodyHtml}
</body>
</html>
`;
}

function notFoundHtml() {
  return htmlDocument({
    title: 'Page not found | Artiva',
    description: 'This Artiva page could not be found.',
    canonical: canonicalUrl('/'),
    jsonLd: null,
    bodyHtml: '<main><h1>Page not found</h1><p>This profile or service page is not available.</p>'
      + `<p><a href="${escapeHtml(canonicalUrl('/artisans'))}">Browse verified artisans on Artiva</a></p></main>`,
  });
}

async function renderArtisanHtml(rawSlug: any) {
  let result;
  try {
    result = await getPublicProfile(rawSlug);
  } catch (err: any) {
    if (err.status === 404) return { status: 404, html: notFoundHtml() };
    throw err;
  }
  const { profile, redirectedFrom } = result;
  if (redirectedFrom) return { status: 301, redirect: `/artisan/${profile.slug}` };
  const place = [profile.service_areas[0], profile.city].filter(Boolean).join(', ');
  const title = `${profile.name} — ${profile.trade}${profile.city ? ` in ${profile.city}` : ''} | Artiva`;
  const description = profile.bio
    || `Hire ${profile.name}, a verified ${profile.trade}${place ? ` serving ${place}` : ''}, `
      + `on Artiva with protected escrow payment.${profile.review_count
        ? ` Rated ${profile.rating}/5 from ${profile.review_count} review${profile.review_count === 1 ? '' : 's'}.` : ''}`;
  const image = profile.photo_url || canonicalUrl('/logo.svg');
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': ['Person', 'LocalBusiness'],
    name: profile.name,
    url: profile.canonical_url,
    ...(profile.photo_url ? { image: profile.photo_url } : {}),
    ...(profile.bio ? { description: profile.bio.slice(0, 300) } : {}),
    jobTitle: profile.trade,
    ...(profile.city ? {
      address: { '@type': 'PostalAddress', addressLocality: profile.city, addressCountry: 'NG' },
    } : {}),
    ...(profile.service_areas.length ? { areaServed: profile.service_areas } : {}),
    // Only with real reviews — never an invented rating.
    ...(profile.review_count > 0 ? {
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: profile.rating,
        reviewCount: profile.review_count,
      },
      review: profile.reviews.slice(0, 3).map((r: any) => ({
        '@type': 'Review',
        author: { '@type': 'Person', name: r.client_first_name },
        reviewRating: { '@type': 'Rating', ratingValue: r.rating },
        ...(r.text ? { reviewBody: r.text } : {}),
        ...(r.created_at ? { datePublished: String(r.created_at).slice(0, 10) } : {}),
      })),
    } : {}),
    ...(profile.catalogue_services.length ? {
      makesOffer: profile.catalogue_services.map((s: any) => ({
        '@type': 'Offer',
        itemOffered: { '@type': 'Service', name: s.title },
        price: s.base_price,
        priceCurrency: 'NGN',
        url: canonicalUrl(s.url),
      })),
    } : {}),
  };
  const reviewsHtml = profile.reviews.length
    ? `<section><h2>Reviews</h2>${profile.reviews.map((r: any) => `<article>`
      + `<p><strong>${escapeHtml(r.client_first_name)}</strong> rated ${escapeHtml(r.rating)}/5`
      + `${r.trade ? ` for ${escapeHtml(r.trade)}` : ''}</p>`
      + (r.text ? `<p>${escapeHtml(r.text)}</p>` : '') + '</article>').join('')}</section>`
    : '';
  const servicesHtml = profile.catalogue_services.length
    ? `<section><h2>Fixed-price services</h2><ul>${profile.catalogue_services.map((s: any) => (
      `<li><a href="${escapeHtml(canonicalUrl(s.url))}">${escapeHtml(s.title)}</a>`
      + ` — ₦${Number(s.base_price).toLocaleString('en-NG')}</li>`)).join('')}</ul></section>`
    : '';
  const bodyHtml = `<main>
<h1>${escapeHtml(profile.name)}</h1>
<p>${escapeHtml(profile.trade)}${place ? ` · ${escapeHtml(place)}` : ''} · Verified artisan on Artiva</p>
${profile.bio ? `<p>${escapeHtml(profile.bio)}</p>` : ''}
<ul>
<li>Trust tier: ${escapeHtml(profile.trust_tier_label)}</li>
${profile.trust_badges.length ? `<li>Badges: ${profile.trust_badges.map((b: any) => escapeHtml(b.label)).join(', ')}</li>` : ''}
<li>${escapeHtml(profile.completed_jobs)} completed job${profile.completed_jobs === 1 ? '' : 's'}</li>
${profile.review_count ? `<li>Rated ${escapeHtml(profile.rating)}/5 from ${escapeHtml(profile.review_count)} review${profile.review_count === 1 ? '' : 's'}</li>` : ''}
${profile.response_time ? `<li>${escapeHtml(profile.response_time.label)}</li>` : ''}
${profile.availability.label ? `<li>${escapeHtml(profile.availability.label)}</li>` : ''}
</ul>
${servicesHtml}
${reviewsHtml}
<p><a href="${escapeHtml(profile.canonical_url)}">Hire ${escapeHtml(profile.name)} on Artiva</a> — payment is held in escrow until the job is done.</p>
</main>`;
  return {
    status: 200,
    html: htmlDocument({ title, description, canonical: profile.canonical_url, image, jsonLd, bodyHtml }),
  };
}

async function renderLandingHtml(tradeSlug: any, citySlug: any) {
  let landing;
  try {
    landing = await landingData(tradeSlug, citySlug);
  } catch (err: any) {
    if (err.status === 404) return { status: 404, html: notFoundHtml() };
    throw err;
  }
  const title = `${landing.trade} in ${landing.city} — Verified Artisans | Artiva`;
  const description = `Find verified ${landing.trade} artisans in ${landing.city} on Artiva. `
    + `${landing.stats.artisan_count} verified artisan${landing.stats.artisan_count === 1 ? '' : 's'}`
    + `${landing.stats.review_count ? `, rated ${landing.stats.average_rating}/5 from ${landing.stats.review_count} reviews` : ''}, `
    + 'with protected escrow payment.';
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: title,
    url: landing.canonical_url,
    description,
    mainEntity: {
      '@type': 'ItemList',
      itemListElement: landing.artisans.map((a: any, i: any) => ({
        '@type': 'ListItem',
        position: i + 1,
        item: {
          '@type': 'Person',
          name: a.name,
          jobTitle: a.trade,
          url: canonicalUrl(a.url),
          ...(a.review_count > 0 ? {
            aggregateRating: { '@type': 'AggregateRating', ratingValue: a.rating, reviewCount: a.review_count },
          } : {}),
        },
      })),
    },
  };
  const bodyHtml = `<main>
<h1>${escapeHtml(landing.trade)} in ${escapeHtml(landing.city)}</h1>
<p>${escapeHtml(description)}</p>
<section><h2>Verified artisans</h2><ul>${landing.artisans.map((a: any) => (
    `<li><a href="${escapeHtml(canonicalUrl(a.url))}">${escapeHtml(a.name)}</a>`
    + `${a.review_count ? ` — ${escapeHtml(a.rating)}/5 (${escapeHtml(a.review_count)} reviews)` : ''}`
    + ` · ${escapeHtml(a.completed_jobs)} completed jobs</li>`)).join('')}</ul></section>
${landing.catalogue_services.length ? `<section><h2>Fixed-price services</h2><ul>${landing.catalogue_services.map((s: any) => (
    `<li><a href="${escapeHtml(canonicalUrl(s.url))}">${escapeHtml(s.title)}</a>`
    + ` — ₦${Number(s.base_price).toLocaleString('en-NG')}</li>`)).join('')}</ul></section>` : ''}
<p><a href="${escapeHtml(landing.canonical_url)}">Book on Artiva</a> — payment is held in escrow until the job is done.</p>
</main>`;
  return {
    status: 200,
    html: htmlDocument({
      title, description, canonical: landing.canonical_url,
      image: canonicalUrl('/logo.svg'), jsonLd, bodyHtml,
    }),
  };
}

async function renderCatalogueHtml(rawSlug: any) {
  let loaded;
  try {
    loaded = await Catalogue.loadService(rawSlug);
  } catch (err: any) {
    if (err.status === 404) return { status: 404, html: notFoundHtml() };
    throw err;
  }
  const { id, service } = loaded;
  if (service.active !== true) return { status: 404, html: notFoundHtml() };
  const view = Catalogue.serviceView(id, service);
  const canonical = canonicalUrl(`/catalogue/${view.slug}`);
  const cities = view.cities_served.length ? ` in ${view.cities_served.join(', ')}` : '';
  const title = `${view.title}${cities} — ₦${Number(view.base_price).toLocaleString('en-NG')} | Artiva`;
  const description = view.description
    || `Book ${view.title}${cities} at a fixed price on Artiva, with protected escrow payment.`;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Service',
    name: view.title,
    description: description.slice(0, 300),
    serviceType: view.trade,
    url: canonical,
    provider: { '@type': 'Organization', name: 'Artiva', url: canonicalUrl('/') },
    ...(view.cities_served.length ? { areaServed: view.cities_served } : {}),
    offers: {
      '@type': 'Offer',
      price: view.base_price,
      priceCurrency: 'NGN',
      url: canonical,
      availability: 'https://schema.org/InStock',
    },
  };
  const list = (heading: any, items: any) => (items.length
    ? `<section><h2>${heading}</h2><ul>${items.map((i: any) => `<li>${escapeHtml(i)}</li>`).join('')}</ul></section>`
    : '');
  const bodyHtml = `<main>
<h1>${escapeHtml(view.title)}</h1>
<p>₦${Number(view.base_price).toLocaleString('en-NG')} fixed price${cities ? escapeHtml(cities) : ''} · about ${escapeHtml(view.duration_minutes)} minutes</p>
${view.description ? `<p>${escapeHtml(view.description)}</p>` : ''}
${list('Included', view.inclusions)}
${list('Not included', view.exclusions)}
<p><a href="${escapeHtml(canonical)}">Book this service on Artiva</a> — payment is held in escrow until the job is done.</p>
</main>`;
  return {
    status: 200,
    html: htmlDocument({
      title, description, canonical,
      image: view.image_url && /^https:\/\//.test(view.image_url) ? view.image_url : canonicalUrl('/logo.svg'),
      jsonLd, bodyHtml,
    }),
  };
}

export {
  MAX_PORTFOLIO,
  slugify,
  escapeHtml,
  scrubContact,
  isVerified,
  isPublicProfile,
  frontendBase,
  canonicalUrl,
  ensureSlug,
  resolveSlug,
  changeSlug,
  getPublicProfile,
  listDirectory,
  landingData,
  recordView,
  bookFromProfile,
  ownProfile,
  updateOwnProfile,
  addPortfolioPhoto,
  removePortfolioPhoto,
  reorderPortfolio,
  portfolioEntry,
  ownPortfolioEntry,
  robotsTxt,
  sitemapXml,
  renderArtisanHtml,
  renderLandingHtml,
  renderCatalogueHtml,
};
