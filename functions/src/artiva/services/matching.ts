/** Artisan matching ported from Artiva backend services/matching. */
import { fb, DocData } from '../db';
import { Logger } from '../logger';
import { publicArtisan } from '../helpers';
import * as Scheduling from './scheduling';
import * as Organizations from './organizations';

/** Both trade vocabularies in the wild map to one canonical key. */
const TRADE_ALIASES: Record<string, string> = {
  electricians: 'electrical', electrician: 'electrical', electrical: 'electrical',
  plumbers: 'plumbing', plumber: 'plumbing', plumbing: 'plumbing',
  carpenters: 'carpentry', carpenter: 'carpentry', carpentry: 'carpentry',
  'ac technicians': 'ac repair', 'ac technician': 'ac repair', 'ac repair': 'ac repair', 'air conditioning': 'ac repair',
  'generator repairers': 'generators', 'generator repairer': 'generators', generators: 'generators', generator: 'generators',
  painters: 'painting', painter: 'painting', painting: 'painting',
  mechanics: 'mechanics', mechanic: 'mechanics',
  welders: 'welding', welder: 'welding', welding: 'welding',
  tilers: 'tiling', tiler: 'tiling', tiling: 'tiling',
  'borehole repair technicians': 'borehole', 'borehole repair': 'borehole',
  'aluminium fabricators': 'aluminium fabrication', 'aluminum fabricators': 'aluminium fabrication',
  'cctv installers': 'cctv installation', 'cctv installer': 'cctv installation',
  'home cleaners': 'home cleaning', 'laundry services': 'laundry', movers: 'moving', gardeners: 'gardening',
  barbers: 'barbering', hairdressers: 'hairdressing', 'makeup artists': 'makeup', tailors: 'tailoring',
  tutors: 'tutoring', nurses: 'nursing', caregivers: 'caregiving', 'event photographers': 'event photography',
  pop: 'pop',
};

function normalizeTrade(trade: any): string {
  const key = String(trade || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return TRADE_ALIASES[key] || key;
}

function locationText(location: any): string {
  if (!location) return '';
  if (typeof location === 'string') return location;
  return [location.address, location.lga, location.city, location.state].filter(Boolean).join(' ');
}

export const MatchingService: Record<string, any> = {
  normalizeTrade,

  /**
   * Normalised 0..1 priority score. Trust tier adds a documented boost
   * (Trusted +0.03, Top Pro +0.06, Elite +0.10 — see docs/TRUST_TIERS.md)
   * and Artiva Pro adds ARTIVA_PRO_RANKING_BOOST (default +0.05 — see
   * docs/ARTIVA_PRO.md); both only reorder eligible artisans, never
   * override eligibility, availability or slot checks.
   */
  calculatePriorityScore({ avgRating = 0, completedJobs = 0, responseSpeedMinutes = null, isVerified = false, trustTier = null, isPro = false }: any) {
    let speed = 0.5;
    if (responseSpeedMinutes !== null && responseSpeedMinutes !== undefined) {
      if (responseSpeedMinutes < 30) speed = 1.0;
      else if (responseSpeedMinutes < 120) speed = 0.5;
      else if (responseSpeedMinutes < 1440) speed = 0.2;
      else speed = 0;
    }
    const tierBoost = require('./trust').TIER_RANKING_BOOST[trustTier] || 0;
    const proBoost = isPro ? require('./artivaPro').rankingBoost() : 0;
    const score =
      (Math.min(Math.max(Number(avgRating) || 0, 0), 5) / 5) * 0.40 +
      (Math.min(Number(completedJobs) || 0, 50) / 50) * 0.30 +
      speed * 0.20 +
      (isVerified ? 1.0 : 0.3) * 0.10 +
      tierBoost + proBoost;
    return parseFloat(Math.min(1, Math.max(0, score)).toFixed(4));
  },

  async getMatchingArtisans(jobId: string) {
    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) return [];
    const job = jobSnap.data();
    const wanted = normalizeTrade(job.trade || job.trade_needed);
    const jobLocation = locationText(job.location_details || job.location).toLowerCase();

    // Trade vocabularies differ across stored profiles, so filter normalised in code.
    const snap = await fb.db.collection('artisanProfiles').get();

    const scheduledFor = Scheduling.toDate(job.scheduledFor || job.scheduled_for);
    // Blocked pairs (either direction) never match again.
    const blockedIds = await require('./safety').blockedCounterpartIds(job.clientId)
      .catch(() => new Set());
    // Org preferred pool: ranked first among eligible artisans,
    // eligibility (verified/available/trade/slot/blocked) unchanged.
    const preferredIds: Set<any> = job.orgId
      ? await Organizations.preferredArtisanIds(job.orgId).catch(() => new Set())
      : new Set();
    const candidates: DocData[] = [];
    snap.forEach((doc: any) => {
      const d = doc.data();
      if (blockedIds.has(doc.id)) return;
      if (d.suspended === true) return;
      if (!(d.isVerified || d.verified)) return;
      const available = d.is_available ?? d.available;
      if (available !== true) return;
      if (normalizeTrade(d.trade) !== wanted) return;
      const score = this.calculatePriorityScore({
        avgRating: d.reputation_score || 0,
        completedJobs: d.completed_jobs || 0,
        responseSpeedMinutes: d.avgResponseMinutes,
        isVerified: true,
        trustTier: d.trustTier || null,
        isPro: require('./artivaPro').profileProEntitled(d),
      });
      const sameArea = jobLocation && locationText(d.location_details || d.location).toLowerCase().includes('life camp') && jobLocation.includes('life camp');
      const preferred = preferredIds.has(doc.id);
      candidates.push({
        artisan: publicArtisan(doc.id, d),
        score,
        preferred,
        distanceKm: null, // not measured; never fabricated
        _rank: score + (sameArea ? 0.02 : 0) + Math.random() * 0.01,
      });
    });

    // Scheduled job: artisans unavailable or double-booked for the slot are
    // excluded from matches (never shown as available for that time).
    let matches: DocData[] = candidates;
    if (scheduledFor) {
      const checked = await Promise.all(candidates.map(async (c: DocData) => {
        const slot = await Scheduling.checkArtisanSlot(
          c.artisan.uid, scheduledFor, Number(job.durationMinutes) || 120, { excludeJobId: jobId },
        ).catch(() => ({ ok: false }));
        return slot.ok ? c : null;
      }));
      matches = checked.filter(Boolean) as DocData[];
    }
    matches.sort((a: DocData, b: DocData) => (Number(b.preferred) - Number(a.preferred)) || (b._rank - a._rank));
    Logger.info(`Matching for job ${jobId}: ${matches.length} artisans (trade ${wanted})`);
    return matches.map(({ _rank, ...rest }: DocData) => rest);
  },

  async recalcReputation(artisanId: string) {
    const [ratingsSnap, jobsSnap, artisanSnap] = await Promise.all([
      fb.db.collection('ratings').where('artisanId', '==', artisanId).get(),
      fb.db.collection('jobs').where('artisanId', '==', artisanId).where('status', '==', 'completed').get(),
      fb.db.collection('artisanProfiles').doc(artisanId).get(),
    ]);
    if (!artisanSnap.exists) return null;
    const artisan = artisanSnap.data();
    const scores = ratingsSnap.docs.map((d: any) => Number(d.data().score)).filter(Number.isFinite);
    const avgRating = scores.length ? scores.reduce((a: number, b: number) => a + b, 0) / scores.length : 0;
    const updateData = {
      reputation_score: parseFloat(avgRating.toFixed(2)),
      completed_jobs: jobsSnap.size,
      priority_score: this.calculatePriorityScore({
        avgRating, completedJobs: jobsSnap.size,
        responseSpeedMinutes: artisan.avgResponseMinutes,
        isVerified: Boolean(artisan.isVerified || artisan.verified),
        trustTier: artisan.trustTier || null,
        isPro: require('./artivaPro').profileProEntitled(artisan),
      }),
      updatedAt: fb.FieldValue.serverTimestamp(),
    };
    await fb.db.collection('artisanProfiles').doc(artisanId).update(updateData);
    // Ratings/completion/verification changes also move trust tiers.
    await require('./trust').recomputeQuietly(artisanId, 'reputation_recalc');
    return updateData;
  },
};


export { normalizeTrade };
