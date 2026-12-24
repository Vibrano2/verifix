/** Ported from Artiva backend services/aiJobHelper.js @ f0a7130 (logic preserved). */
import { fb, DocData } from '../db';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { toIso } from '../helpers';
import { normalizeTrade } from './matching';
import { SUPPORTED_LANGUAGES, normalizeLanguage } from './language';

/**
 * AI job helper (docs/AI_JOB_HELPER.md).
 *
 * Turns a free-text problem description (en/ha/yo/ig/pcm) into a
 * structured DRAFT for the Post Job form. The helper NEVER posts a job
 * and writes nothing to the database: the user always edits/confirms in
 * the form, and only the normal POST /api/jobs creates a job.
 *
 * Sources, always labelled honestly:
 * - 'ai'         a configured provider produced the draft.
 * - 'rule_based' multilingual keyword fallback, labelled
 *                "smart suggestion (no AI)". Used when no provider is
 *                configured AND when a configured provider fails —
 *                provider failure never produces fake AI output.
 *
 * Provider configuration (fail-closed):
 * - Server env: AI_JOB_HELPER_PROVIDER=openai|gemini,
 *   AI_JOB_HELPER_API_KEY (server-only; never logged or returned),
 *   AI_JOB_HELPER_MODEL (required; no default model is assumed),
 *   optional AI_JOB_HELPER_API_URL (OpenAI-compatible base URL,
 *   server-set only — a BYOK caller can never choose the endpoint).
 * - BYOK: the user may send their own key per request in the
 *   x-artiva-ai-key header (+ x-artiva-ai-provider, optional
 *   x-artiva-ai-model) over HTTPS. It is used for that one provider
 *   call, never stored and never logged. AI_JOB_HELPER_ALLOW_BYOK=false
 *   disables BYOK.
 *
 * Fair-price guidance comes ONLY from real completed jobs whose escrow
 * settled (RELEASED or dispute SPLIT_SETTLED): median + interquartile
 * range with sample size and period. Cancelled/refunded/disputed-refund
 * jobs are excluded, quote-mode targets without a locked agreed price
 * are excluded, and no range is shown below a sample of 5. No price is
 * ever invented, and any price-like field in provider output is dropped.
 */

export const ALL_TRADES: string[] = [
  'Electricians', 'Plumbers', 'Carpenters', 'AC technicians',
  'Generator repairers', 'Borehole repair technicians', 'Welders',
  'Tilers', 'PoP', 'Aluminium fabricators', 'Mechanics', 'Home cleaners',
  'Laundry services', 'Movers', 'Gardeners', 'CCTV installers', 'Barbers',
  'Hairdressers', 'Makeup artists', 'Tailors', 'Tutors', 'Nurses',
  'Caregivers', 'Event photographers', 'Painters',
];
const CANONICAL_BY_NORMALIZED = new Map(
  ALL_TRADES.map((trade) => [normalizeTrade(trade), trade]),
);

export const MAX_DESCRIPTION_CHARS = 2000;
export const MIN_DESCRIPTION_CHARS = 10;
const MAX_CITY_CHARS = 80;
export const MIN_PRICE_SAMPLE = 5;
const PRICE_QUERY_LIMIT = 2000;
const PROVIDERS = ['openai', 'gemini'];
const URGENCIES = ['Today', 'This Week', 'Flexible'];

/** Lowercase + strip diacritics so ha/yo/ig spellings match with or
 *  without tone marks / dotted letters (ẹ→e, ị→i, ɓ→b, ƙ→k, …). */
export function fold(text: unknown): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[ɓ]/g, 'b').replace(/[ɗ]/g, 'd').replace(/[ƙ]/g, 'k')
    .replace(/[ƴ]/g, 'y').replace(/[ə]/g, 'e')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Multilingual keyword phrases per canonical trade (en/ha/yo/ig/pcm).
 * Stored pre-folded (plain ASCII); matching folds the input the same way.
 * Longer phrases score higher, so specific phrases beat generic words.
 */
const TRADE_KEYWORDS: Record<string, string[]> = {
  Electricians: [
    'electrician', 'electrical', 'wiring', 'socket', 'breaker', 'fuse box',
    'inverter', 'meter installation', 'wire', 'light fitting', 'no light in the house', 'power fault',
    'lantarki', 'wutar lantarki', 'soket', 'wayar lantarki',
    'monamona', 'ina monamona', 'waya ina',
    'eletrik', 'oku eletrik', 'waya oku',
    'light no dey', 'current no dey', 'socket no work', 'wire don burn',
  ],
  Plumbers: [
    'plumber', 'plumbing', 'leaking pipe', 'pipe leak', 'burst pipe',
    'tap leaking', 'blocked drain', 'blocked sink', 'toilet not flushing',
    'water heater', 'sink', 'leak', 'leaking', 'pipe', 'tap', 'dripping', 'drain', 'toilet',
    'famfo', 'bututun ruwa', 'ruwa yana zuba', 'sinkin kicin', 'bayan gida',
    'paipu omi', 'omi n jo', 'sinki', 'ile igbonse', 'ero omi n jo',
    'okpoko mmiri', 'mmiri na agbaputa', 'sink kichin',
    'pipe dey leak', 'tap dey leak', 'water dey pour', 'toilet don block',
  ],
  Carpenters: [
    'carpenter', 'carpentry', 'wood work', 'wardrobe', 'cabinet',
    'door lock', 'furniture repair', 'furniture', 'wooden', 'bed frame', 'wooden door',
    'kafinta', 'katako', 'kofar katako', 'akwatin kaya',
    'gbenagbena', 'ise igi', 'ilekun igi', 'aga igi',
    'okwa nku', 'osisi', 'onu uzo osisi', 'oche osisi',
    'wood work', 'door don spoil', 'wardrobe don break',
  ],
  'AC technicians': [
    'air conditioner', 'ac not cooling', 'ac gas', 'split unit',
    'ac installation', 'ac servicing', 'air conditioning',
    'naurar sanyaya', 'iska mai sanyi', 'ac ba ya sanyi',
    'ero amuletutu', 'afele tutu', 'ac ko tutu',
    'igwe oyi', 'ikuku oyi', 'ac anaghi aju oyi',
    'ac no dey cool', 'ac gas don finish', 'ac dey blow hot air',
  ],
  'Generator repairers': [
    'generator', 'generator repair', 'generator servicing', 'gen not starting',
    'janareta', 'janareta ya lalace',
    'ero amuna', 'jenrator', 'jenareto',
    'jenareto', 'igwe generator',
    'gen no gree start', 'generator don spoil', 'gen dey off',
  ],
  'Borehole repair technicians': [
    'borehole', 'borehole pump', 'water pump', 'submersible pump',
    'pump not pumping',
    'rijiyar burtsatse', 'famfon rijiya',
    'kanga', 'ero omi kanga',
    'olulu mmiri', 'pump mmiri',
    'borehole pump no dey pump', 'borehole no dey bring water',
  ],
  Welders: [
    'welder', 'welding', 'gate welding', 'metal gate', 'burglary proof',
    'iron gate', 'metal fabrication',
    'walda', 'kofar karfe', 'mai walda',
    'alagbede', 'enu ona irin', 'irin gate',
    'igbado oku', 'onu uzo igwe', 'gate igwe',
    'weld my gate', 'gate don break', 'iron work',
  ],
  Tilers: [
    'tiler', 'tiling', 'floor tiles', 'wall tiles', 'cracked tile', 'tile repair',
    'tayal', 'tiles din kasa',
    'tile ile', 'tile ogiri',
    'taili', 'taili ala',
    'tile don break', 'tile work',
  ],
  PoP: [
    'pop ceiling', 'plaster of paris', 'ceiling design', 'wall screeding',
    'pop',
    'silin pop', 'pop din silin',
    'aja pop', 'pop aja',
    'uko pop', 'pop uko',
    'pop ceiling don crack',
  ],
  'Aluminium fabricators': [
    'aluminium window', 'aluminum window', 'sliding window',
    'aluminium door', 'aluminium fabrication',
    'taga aluminium', 'kofar aluminium',
    'ferese aluminiomu', 'ilekun aluminiomu',
    'windo aluminom', 'onu uzo aluminom',
    'aluminium window don spoil',
  ],
  Mechanics: [
    'mechanic', 'car engine', 'brake', 'gearbox', 'car not starting',
    'vehicle repair', 'car repair', 'engine diagnostics',
    'makaniki', 'mota ta lalace', 'birki',
    'makaniki oko', 'oko ayokele', 'breki oko',
    'mekaniki', 'ugbo ala', 'brek ugbo',
    'motor don spoil', 'car no start', 'my motor',
  ],
  'Home cleaners': [
    'home cleaner', 'deep cleaning', 'house cleaning', 'clean my house',
    'move in cleaning', 'cleaner', 'cleaning',
    'tsaftace gida', 'mai tsaftace',
    'mimo ile', 'nu ile mi', 'afenumo ile',
    'ihicha ulo', 'onye nhicha ulo',
    'clean my house', 'house cleaning',
  ],
  'Laundry services': [
    'laundry', 'wash clothes', 'clothes washing', 'ironing', 'dry cleaning', 'wash and fold',
    'wanki', 'guga', 'wanke tufafi',
    'fifo aso', 'irin aso', 'fo aso',
    'isa akwa', 'igbanye akwa', 'akwa m',
    'wash my cloth', 'iron my cloth', 'laundry',
  ],
  Movers: [
    'mover', 'moving house', 'relocate', 'house moving', 'move furniture',
    'packing and moving',
    'kaura', 'motsa kaya', 'dauke kaya',
    'gbigbe ile', 'ko eru', 'gbe ile',
    'ikwaga ulo', 'ibu ngwongwo', 'kwaga',
    'move my load', 'relocate my house', 'pack my load',
  ],
  Gardeners: [
    'gardener', 'lawn', 'hedge trimming', 'garden cleanup', 'grass cutting',
    'lambu', 'ciyawa', 'mai lambu',
    'ogba', 'koriko', 'ge koriko',
    'ubi', 'ahihia', 'ebe ubi',
    'cut grass', 'garden work',
  ],
  'CCTV installers': [
    'cctv', 'security camera', 'camera installation', 'cctv installation',
    'kyamarar tsaro', 'cctv',
    'kamera aabo', 'cctv',
    'igwefoto nchekwa', 'cctv',
    'cctv camera', 'security camera',
  ],
  Barbers: [
    'barber', 'haircut', 'beard trim', 'home service haircut',
    'aski', 'mai aski', 'gemu',
    'gige irun', 'irungbon', 'fari irun',
    'ikpu isi', 'afu onu', 'kpu isi',
    'barb my hair', 'haircut',
  ],
  Hairdressers: [
    'hairdresser', 'braiding', 'braid my hair', 'weave', 'hair styling',
    'salon', 'hair treatment',
    'kitso', 'gashin kai', 'mai kitso',
    'didi irun', 'irun didi', 'di irun',
    'ikpa ntutu', 'ntutu', 'kpa ntutu',
    'braid my hair', 'plait my hair', 'make my hair',
  ],
  'Makeup artists': [
    'makeup', 'make up', 'bridal makeup', 'event makeup', 'makeup artist',
    'kwalliya', 'makeup din biki',
    'atike', 'makeup igbeyawo',
    'makeup agbamakwukwo', 'ete makeup',
    'makeup for party', 'bridal makeup',
  ],
  Tailors: [
    'tailor', 'sewing', 'sew cloth', 'clothing alteration', 'ankara outfit',
    'custom sewing',
    'tela', 'dinki', 'dinka tufafi',
    'aranso', 'ran aso', 'aso didan',
    'ikwa akwa', 'onye ikwa akwa', 'kwa akwa',
    'sew cloth', 'tailor sew',
  ],
  Tutors: [
    'tutor', 'lesson teacher', 'home lesson', 'maths lesson',
    'exam preparation', 'tutoring',
    'malamin darasi', 'koyarwa', 'darasin gida',
    'oluko', 'eko ile', 'olukoni',
    'onye nkuzi', 'nkuzi ulo', 'kuzi nwa',
    'lesson teacher', 'teach my pikin', 'home lesson',
  ],
  Nurses: [
    'nurse', 'wound dressing', 'home nursing', 'injection',
    'blood pressure check', 'health check',
    'nas', 'jinya', 'allura', 'mai jinya',
    'noosi', 'abere', 'itoju alaisan',
    'noosu', 'igba ogwu', 'ilekota onye oria',
    'dress wound', 'nurse for house',
  ],
  Caregivers: [
    'caregiver', 'elderly care', 'child care', 'nanny', 'live in care',
    'care for my mother', 'care for my father',
    'mai kulawa', 'kula da tsoho', 'kula da yaro',
    'olutoju', 'itoju agbalagba', 'itoju omo',
    'onye nlekota', 'ilekota agadi', 'ilekota nwa',
    'take care of mama', 'take care of papa', 'nanny',
  ],
  'Event photographers': [
    'photographer', 'event photography', 'photo shoot', 'wedding photos',
    'portrait photography',
    'mai daukar hoto', 'daukar hoto', 'hoto na biki',
    'ayaworan', 'ya foto', 'foto igbeyawo',
    'onye na ese foto', 'ese foto', 'foto agbamakwukwo',
    'snap picture', 'photographer for party',
  ],
  Painters: [
    'painter', 'painting', 'paint', 'paint my house', 'paint the wall',
    'interior painting', 'exterior painting',
    'mai fenti', 'fenti', 'fentin bango',
    'olukun', 'kun ile', 'kun odi',
    'onye agba', 'icha agba', 'agba mgbidi',
    'paint my house', 'painter paint',
  ],
};

const LANGUAGE_MARKERS: Record<string, string[]> = {
  en: ['the', 'my', 'is', 'not', 'need', 'please', 'house', 'broken', 'fix',
    'help', 'want', 'and', 'with', 'for', 'this', 'it'],
  ha: ['ina', 'yana', 'kuma', 'gida', 'ruwa', 'don', 'allah', 'bukata',
    'gyara', 'lalace', 'matsala', 'yau', 'na', 'da', 'mai', 'wurin'],
  yo: ['mo', 'ni', 'ile', 'omi', 'jowo', 'fe', 'ati', 'ise', 'baje',
    'nilo', 'loni', 'mi', 'naa', 'ti', 'fun'],
  ig: ['biko', 'ulo', 'mmiri', 'choro', 'nke', 'na', 'm', 'nsogbu',
    'dozie', 'mebie', 'taa', 'maka', 'nke a', 'ahu'],
  pcm: ['dey', 'abeg', 'wetin', 'wahala', 'pikin', 'don', 'gree', 'spoil',
    'sharp sharp', 'no dey', 'fit', 'make', 'na', 'house'],
};

const URGENCY_MARKERS: Record<string, string[]> = {
  Today: [
    'urgent', 'urgently', 'emergency', 'immediately', 'right now', 'today',
    'as soon as possible', 'asap',
    'gaggawa', 'yanzu', 'yau', 'da wuri',
    'pajawiri', 'loni', 'nisinsin', 'kiakia',
    'ngwa ngwa', 'taa', 'ugbu a', 'ozugbo',
    'sharp sharp', 'now now', 'today today',
  ],
  'This Week': [
    'this week', 'tomorrow', 'weekend', 'in a few days',
    'gobe', 'wannan mako', 'karshen mako',
    'ola', 'ose yi', 'opin ose',
    'echi', 'izu a', 'ngwucha izu',
    'tomorrow', 'this week',
  ],
  Flexible: [
    'flexible', 'anytime', 'no rush', 'next week', 'whenever',
    'ba gaggawa', 'makon gaba', 'kowane lokaci',
    'ko si pajawiri', 'ose to n bo', 'igbakigba',
    'onweghi ngwa', 'izu ozo', 'oge obula',
    'no rush', 'anytime',
  ],
};

const CLARIFYING_QUESTIONS: Record<string, string[]> = {
  en: [
    'When did the problem start?',
    'Can you add clear photos of the problem?',
    'Which area exactly, and is access easy?',
  ],
  ha: [
    'Yaushe matsalar ta fara?',
    'Za ka iya ƙara hotuna bayyanannu na matsalar?',
    'A wane yanki ne daidai, kuma shiga wurin yana da sauƙi?',
  ],
  yo: [
    'Nigba wo ni iṣoro naa bẹrẹ?',
    'Ṣe o le fi awọn fọto ti o han kedere kun?',
    'Agbegbe wo ni gan-an, ṣe ọna abawọle rọrun?',
  ],
  ig: [
    'Kedu mgbe nsogbu a malitere?',
    'Ị nwere ike itinye foto doro anya nke nsogbu ahụ?',
    'Kedu mpaghara kpọmkwem, ụzọ ịbanye ọ dị mfe?',
  ],
  pcm: [
    'When the problem start?',
    'You fit add clear photo of the problem?',
    'Which area exactly, and e easy to enter?',
  ],
};

/**
 * Remove contact details / PII from the draft text. Runs BEFORE any
 * provider call (the provider only ever sees scrubbed text) and again on
 * provider output. Returns the cleaned text plus what was removed.
 */
export function scrubContactDetails(text: unknown): { text: string; removed: Array<{ type: string; count: number }> } {
  const removed: Array<{ type: string; count: number }> = [];
  let out = String(text || '');
  const apply = (type: string, regex: RegExp, replacement: string): void => {
    let count = 0;
    out = out.replace(regex, () => { count += 1; return replacement; });
    if (count) removed.push({ type, count });
  };
  apply('email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email removed]');
  apply('link', /\b(?:https?:\/\/|www\.)\S+/gi, '[link removed]');
  apply('link', /\b(?:wa\.me|t\.me|whatsapp\.com|instagram\.com|facebook\.com)\/\S*/gi, '[link removed]');
  // Nigerian numbers: +234 / 0 prefix, 7/8/9 + 0/1, with optional separators.
  apply('phone', /(?:\+?234|0)[\s-]?[789][01](?:[\s-]?\d){8}\b/g, '[phone removed]');
  // Other international / long digit runs (phone or account numbers).
  apply('phone_or_account', /\+\d(?:[\s-]?\d){9,14}\b/g, '[number removed]');
  apply('phone_or_account', /\b\d{10,11}\b/g, '[number removed]');
  return { text: out.replace(/[ \t]{2,}/g, ' ').trim(), removed };
}

export function scoreTrades(text: unknown): Array<{ trade: string; score: number; matched_keywords: string[] }> {
  const padded = ` ${fold(text)} `;
  const scored: Array<{ trade: string; score: number; matched_keywords: string[] }> = [];
  for (const trade of ALL_TRADES) {
    let score = 0;
    const matched: string[] = [];
    const phrases = [fold(trade), ...(TRADE_KEYWORDS[trade] || [])];
    for (const phrase of phrases) {
      if (!phrase) continue;
      if (padded.includes(` ${phrase} `)) {
        const words = phrase.split(' ').length;
        score += 1 + (words - 1) * 2;
        matched.push(phrase);
      }
    }
    if (score > 0) scored.push({ trade, score, matched_keywords: matched });
  }
  scored.sort((a, b) => b.score - a.score || a.trade.localeCompare(b.trade));
  return scored;
}

export function detectLanguage(text: unknown, hint?: unknown): DocData {
  const raw = String(text || '');
  const folded = ` ${fold(raw)} `;
  const scores: Record<string, number> = Object.fromEntries(SUPPORTED_LANGUAGES.map((c) => [c, 0]));
  for (const [code, markers] of Object.entries(LANGUAGE_MARKERS)) {
    for (const marker of markers) {
      if (folded.includes(` ${marker} `)) scores[code] += marker.includes(' ') ? 2 : 1;
    }
  }
  // Script hints from the raw (unfolded) text.
  if (/[ɓɗƙƴ]/i.test(raw)) scores.ha += 3;
  if (/[ẹṣ]/i.test(raw)) scores.yo += 2;
  if (/[ịụ]/i.test(raw)) scores.ig += 2;
  if (/[ọ]/i.test(raw)) { scores.yo += 1; scores.ig += 1; }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topCode, topScore] = ranked[0];
  const margin = topScore - (ranked[1] ? ranked[1][1] : 0);
  const hintCode = normalizeLanguage(hint);
  if (topScore === 0) {
    // No signal: a user hint beats a blind English guess, labelled as such.
    if (hintCode) return { code: hintCode, confidence: 'low', source: 'user_hint', scores };
    return { code: 'en', confidence: 'low', source: 'default_guess', scores };
  }
  const confidence = topScore >= 4 && margin >= 2 ? 'high'
    : topScore >= 2 && margin >= 1 ? 'medium' : 'low';
  if (confidence === 'low' && hintCode && scores[hintCode] >= topScore - 1) {
    return { code: hintCode, confidence: 'low', source: 'user_hint', scores };
  }
  return { code: topCode, confidence, source: 'heuristic', scores };
}

export function detectUrgency(text: unknown): { urgency: string; detected: boolean } {
  const padded = ` ${fold(text)} `;
  for (const urgency of URGENCIES) {
    if (URGENCY_MARKERS[urgency].some((m) => padded.includes(` ${m} `))) {
      return { urgency, detected: true };
    }
  }
  return { urgency: 'Flexible', detected: false };
}

export function ruleBasedDraft({ text, city, language }: { text: string; city?: string | null; language: DocData }): DocData {
  const scored = scoreTrades(text);
  const top = scored[0] || null;
  const margin = top ? top.score - (scored[1] ? scored[1].score : 0) : 0;
  const tradeConfidence = !top ? 'none'
    : top.score >= 4 && margin >= 2 ? 'high'
      : top.score >= 2 ? 'medium' : 'low';
  const { urgency, detected } = detectUrgency(text);
  // Title: the user's own first clause, verbatim-ish, capped. Description:
  // the user's (scrubbed) words, whitespace-normalized only.
  const firstClause = text.split(/[.!?\n]/).map((s) => s.trim()).filter(Boolean)[0] || text;
  const title = (firstClause.length > 80
    ? `${firstClause.slice(0, 77).trimEnd()}…` : firstClause);
  return {
    trade: top ? top.trade : null,
    trade_confidence: tradeConfidence,
    alternatives: scored.slice(1, 4).map(({ trade, score }) => ({ trade, score })),
    title: title.charAt(0).toUpperCase() + title.slice(1),
    description: text.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION_CHARS),
    urgency,
    urgency_detected: detected,
    city: city || null,
    clarifying_questions: CLARIFYING_QUESTIONS[language.code] || CLARIFYING_QUESTIONS.en,
    language: language.code,
  };
}

/* ------------------------- fair-price guidance ------------------------- */

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

/** Median + IQR (linear-interpolation percentiles) over kobo amounts. */
export function summarizeAmounts(amountsKobo: number[]): DocData {
  const sorted = [...amountsKobo].sort((a, b) => a - b);
  const q1 = percentile(sorted, 25);
  const median = percentile(sorted, 50);
  const q3 = percentile(sorted, 75);
  const money = (kobo: number): DocData => ({ kobo: Math.round(kobo), naira: Math.round(kobo) / 100 });
  return {
    sample_size: sorted.length,
    median: money(median as number),
    q1: money(q1 as number),
    q3: money(q3 as number),
    iqr: money((q3 as number) - (q1 as number)),
    min: money(sorted[0]),
    max: money(sorted[sorted.length - 1]),
  };
}

function jobCityText(job: DocData): string {
  const loc = job.location_details || job.location;
  const parts = [job.catalogueCity || ''];
  if (typeof loc === 'string') parts.push(loc);
  else if (loc && typeof loc === 'object') {
    parts.push(loc.city || '', loc.lga || '', loc.state || '', loc.address || '');
  }
  return parts.filter(Boolean).join(' ');
}

function cityMatches(job: DocData, city?: string | null): boolean {
  const wanted = fold(String(city || '').split('(')[0]);
  if (wanted.length < 3) return false;
  const have = fold(jobCityText(job));
  return have.includes(wanted) || wanted.includes(have) && have.length >= 3;
}

/**
 * A job counts toward price guidance only when it really completed and
 * its escrow settled to the artisan (RELEASED, or a dispute split).
 * Cancelled, refunded and disputed-refund jobs never count; a quote-mode
 * target budget is not an agreed price, so quote jobs need a locked
 * value. Returns null for ineligible jobs.
 */
export function eligibleJobSample(job: DocData): DocData | null {
  if (!job || job.status !== 'completed') return null;
  const escrow = job.escrowStatus || job.escrow_status;
  if (!['RELEASED', 'SPLIT_SETTLED'].includes(escrow)) return null;
  if (job.openDisputeId) return null;
  if (job.disputeStatus === 'resolved_refund') return null;
  const locked = Number(job.locked_job_value);
  let amountNaira = null;
  if (Number.isFinite(locked) && locked > 0) amountNaira = locked;
  else if (job.mode !== 'quotes') {
    const budget = Number(job.budget ?? job.job_value);
    if (Number.isFinite(budget) && budget > 0) amountNaira = budget;
  }
  if (!amountNaira) return null;
  const source = (job.mode === 'catalogue' || job.catalogueServiceId)
    ? 'catalogue' : (job.mode === 'quotes' || job.acceptedQuoteId) ? 'quotes' : 'match';
  const dateIso = toIso(job.completedAt || job.updatedAt || job.createdAt);
  const date = dateIso ? new Date(dateIso) : null;
  return {
    trade: job.trade || job.trade_needed || '',
    amountKobo: Math.round(amountNaira * 100),
    source,
    settlement: escrow === 'RELEASED' ? 'released' : 'split_settled',
    date: date && !Number.isNaN(date.getTime()) ? date : null,
    job,
  };
}

/** Pure guidance computation over raw job docs (unit-testable). */
export function priceGuidanceFromJobs(jobs: DocData[], { trade, city }: { trade?: string | null; city?: string | null } = {}): DocData {
  const canonical = CANONICAL_BY_NORMALIZED.get(normalizeTrade(trade)) || null;
  const base: DocData = {
    available: false,
    trade: canonical || trade || null,
    city: city || null,
    scope: null,
    sample_size: 0,
    city_sample_size: city ? 0 : null,
    min_sample_size: MIN_PRICE_SAMPLE,
    currency: 'NGN',
    note: null,
  };
  if (!canonical) {
    return { ...base, reason: 'no_trade', note: 'No trade was suggested, so no price guidance can be shown.' };
  }
  const wanted = normalizeTrade(canonical);
  const samples = (jobs || [])
    .map(eligibleJobSample)
    .filter((s): s is DocData => Boolean(s) && normalizeTrade((s as DocData).trade) === wanted);
  const citySamples = city ? samples.filter((s) => cityMatches(s.job, city)) : [];
  base.city_sample_size = city ? citySamples.length : null;

  let chosen = null;
  let scope = null;
  let widened = false;
  if (city && citySamples.length >= MIN_PRICE_SAMPLE) {
    chosen = citySamples; scope = 'trade_and_city';
  } else if (samples.length >= MIN_PRICE_SAMPLE) {
    chosen = samples; scope = 'trade_all_cities'; widened = Boolean(city);
  }
  if (!chosen) {
    return {
      ...base,
      reason: 'insufficient_data',
      sample_size: samples.length,
      note: `Not enough completed ${canonical} jobs on Artiva yet `
        + `(${samples.length} settled; ${MIN_PRICE_SAMPLE} needed) to show a fair-price range. `
        + 'No price is suggested.',
    };
  }
  const stats = summarizeAmounts(chosen.map((s) => s.amountKobo));
  const dates = chosen.map((s: DocData) => s.date).filter(Boolean).sort((x: Date, y: Date) => x.getTime() - y.getTime());
  const sourceBreakdown: Record<string, number> = { catalogue: 0, match: 0, quotes: 0 };
  const settlementMix: Record<string, number> = { released: 0, split_settled: 0 };
  for (const s of chosen) {
    sourceBreakdown[s.source] += 1;
    settlementMix[s.settlement] += 1;
  }
  const mixedSources = Object.values(sourceBreakdown).filter((n) => n > 0).length > 1;
  return {
    ...base,
    available: true,
    reason: null,
    scope,
    widened_from_city: widened,
    ...stats,
    period: dates.length ? {
      from: dates[0].toISOString().slice(0, 10),
      to: dates[dates.length - 1].toISOString().slice(0, 10),
      dated_sample_size: dates.length,
    } : null,
    source_breakdown: sourceBreakdown,
    mixed_sources: mixedSources,
    settlement_mix: settlementMix,
    note: `Based on ${stats.sample_size} completed ${canonical} job(s) on Artiva `
      + `whose payment settled${scope === 'trade_and_city' ? ` in ${city}` : ' (all areas)'}`
      + `${widened ? `; widened beyond ${city} because only ${citySamples.length} settled job(s) there` : ''}`
      + `${mixedSources ? '; mixes catalogue fixed-price and matched/quote jobs' : ''}. `
      + 'Guidance only — not a quote. You set your own budget.',
  };
}

export async function priceGuidance(trade?: string | null, city?: string | null): Promise<DocData> {
  if (!trade) return priceGuidanceFromJobs([], { trade, city });
  const snap = await fb.db.collection('jobs')
    .where('status', '==', 'completed').limit(PRICE_QUERY_LIMIT).get();
  const jobs = snap.docs.map((d: any) => d.data());
  const guidance = priceGuidanceFromJobs(jobs, { trade, city });
  if (snap.size >= PRICE_QUERY_LIMIT) guidance.truncated = true;
  return guidance;
}

/* ------------------------------ AI provider ------------------------------ */

// Test seams: an injected draft provider, or an injected fetch for the
// real HTTP adapters. Production code never sets either.
export type AiDraftProvider = (input: DocData) => Promise<DocData>;
let injectedProvider: AiDraftProvider | null = null;
let injectedFetch: ((...args: any[]) => Promise<any>) | null = null;
const rateWindows = new Map<string, { windowStart: number; count: number }>(); // bucket -> window
export function _setProviderForTests(fn: AiDraftProvider | null): void { injectedProvider = fn || null; }
export function _setFetchForTests(fn: ((...args: any[]) => Promise<any>) | null): void { injectedFetch = fn || null; }
export function _resetForTests(): void {
  injectedProvider = null;
  injectedFetch = null;
  rateWindows.clear();
}

function byokAllowed(): boolean {
  return String(process.env.AI_JOB_HELPER_ALLOW_BYOK || 'true').trim().toLowerCase() !== 'false';
}

function envConfig(): DocData | null {
  const provider = String(process.env.AI_JOB_HELPER_PROVIDER || '').trim().toLowerCase();
  const apiKey = String(process.env.AI_JOB_HELPER_API_KEY || '').trim();
  const model = String(process.env.AI_JOB_HELPER_MODEL || '').trim();
  if (!PROVIDERS.includes(provider) || !apiKey || !model) return null;
  return { provider, apiKey, model, source: 'server_env' };
}

export function helperStatus(): DocData {
  const env = envConfig();
  return {
    ai_configured: Boolean(env),
    provider: env ? env.provider : null,
    byok_allowed: byokAllowed(),
    byok_providers: PROVIDERS,
    fallback_available: true,
    languages: SUPPORTED_LANGUAGES,
    trades: ALL_TRADES,
    max_description_chars: MAX_DESCRIPTION_CHARS,
    note: env
      ? 'An AI provider is configured on the server. Drafts are labelled AI or smart suggestion (no AI); you always edit and confirm before posting.'
      : 'No AI provider is configured on the server. Drafts use the smart suggestion (no AI) keyword fallback'
        + (byokAllowed() ? ', unless you bring your own AI key for one request.' : '.'),
  };
}

/**
 * Resolve which provider config to use. BYOK (per-request header) wins
 * over server env. The key is returned only inside this module's call
 * chain — never logged, stored, or included in any response.
 */
function resolveConfig(byok?: DocData | null): { config: DocData | null; fallbackReason: string | null } {
  if (byok && byok.apiKey) {
    if (!byokAllowed()) return { config: null, fallbackReason: 'byok_disabled' };
    const provider = String(byok.provider || '').trim().toLowerCase();
    if (!PROVIDERS.includes(provider)) {
      throw new ApiError(400, `Unsupported AI provider. Use one of: ${PROVIDERS.join(', ')}.`, 'INVALID_AI_PROVIDER');
    }
    const apiKey = String(byok.apiKey).trim();
    if (apiKey.length < 8 || apiKey.length > 512) {
      throw new ApiError(400, 'The AI key provided looks invalid.', 'INVALID_AI_KEY');
    }
    const model = String(byok.model || process.env.AI_JOB_HELPER_MODEL || '').trim();
    if (!model) return { config: null, fallbackReason: 'ai_model_missing' };
    if (!/^[A-Za-z0-9._\-/:]{1,100}$/.test(model)) {
      throw new ApiError(400, 'The AI model name provided looks invalid.', 'INVALID_AI_MODEL');
    }
    return { config: { provider, apiKey, model, source: 'byok' }, fallbackReason: null };
  }
  const env = envConfig();
  return { config: env, fallbackReason: env ? null : 'ai_not_configured' };
}

function providerPrompt({ text, city, language }: { text: string; city?: string | null; language: DocData }): string {
  return [
    'You draft a marketplace job post for Artiva (Nigeria) from a user problem description.',
    `The description may be in English, Hausa, Yoruba, Igbo or Nigerian Pidgin. Detected language: ${language.code} (confidence ${language.confidence}).`,
    'Reply with JSON only, no markdown, with exactly these fields:',
    '{"trade": <one of the trade list or null>, "title": <short title, max 80 chars>,',
    ' "description": <cleaned description in the user\'s language, max 1000 chars, do not invent facts>,',
    ' "urgency": "Today"|"This Week"|"Flexible", "language": "en"|"ha"|"yo"|"ig"|"pcm",',
    ' "clarifying_questions": [<up to 3 short questions in the user\'s language>]}',
    `Trade list: ${ALL_TRADES.join(', ')}.`,
    'Never include any price, budget or cost estimate. Never include phone numbers, emails or links.',
    city ? `City/area given by the user: ${city}.` : 'No city was given.',
    `Problem description:\n${text}`,
  ].join('\n');
}

async function providerFetch(provider: string, url: string, options: DocData): Promise<any> {
  const doFetch = injectedFetch || ((...args: any[]) => (globalThis as any).fetch(...args));
  let res: any;
  try {
    res = await doFetch(url, {
      ...options,
      signal: (globalThis as any).AbortSignal.timeout(15000),
    });
  } catch {
    // Network/timeout only — never the URL, headers, key or body.
    Logger.warn(`[ai-job-helper] provider ${provider} request failed (network/timeout)`);
    throw new ApiError(502, 'AI provider could not be reached.', 'AI_PROVIDER_ERROR');
  }
  if (!res.ok) {
    Logger.warn(`[ai-job-helper] provider ${provider} responded HTTP ${res.status}`);
    throw new ApiError(502, 'AI provider returned an error.', 'AI_PROVIDER_ERROR');
  }
  return res.json().catch(() => {
    throw new ApiError(502, 'AI provider returned an unreadable response.', 'AI_PROVIDER_ERROR');
  });
}

async function callProvider(config: DocData, input: { text: string; city?: string | null; language: DocData }): Promise<DocData> {
  if (injectedProvider) return injectedProvider({ ...input, provider: config.provider });
  const prompt = providerPrompt(input);
  let rawText = null;
  if (config.provider === 'openai') {
    const base = String(process.env.AI_JOB_HELPER_API_URL || 'https://api.openai.com/v1')
      .trim().replace(/\/$/, '');
    const json = await providerFetch('openai', `${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You return JSON only.' },
          { role: 'user', content: prompt },
        ],
      }),
    });
    rawText = json?.choices?.[0]?.message?.content;
  } else { // gemini
    const json = await providerFetch('gemini',
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
        }),
      });
    rawText = json?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('');
  }
  if (!rawText || typeof rawText !== 'string') {
    throw new ApiError(502, 'AI provider returned no draft.', 'AI_PROVIDER_ERROR');
  }
  try {
    return JSON.parse(rawText.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new ApiError(502, 'AI provider returned an unreadable draft.', 'AI_PROVIDER_ERROR');
  }
}

/** Validate/sanitize provider output; price-like fields are dropped. */
function sanitizeAiDraft(raw: DocData, { city, language }: { city?: string | null; language: DocData }): DocData | null {
  if (!raw || typeof raw !== 'object') return null;
  const title = scrubContactDetails(String(raw.title || '').trim()).text.slice(0, 100);
  const description = scrubContactDetails(String(raw.description || '').trim()).text
    .slice(0, MAX_DESCRIPTION_CHARS);
  if (!title || description.length < MIN_DESCRIPTION_CHARS) return null;
  const trade = raw.trade
    ? (CANONICAL_BY_NORMALIZED.get(normalizeTrade(raw.trade)) || null) : null;
  const urgency = URGENCIES.includes(raw.urgency) ? raw.urgency : 'Flexible';
  const questions = (Array.isArray(raw.clarifying_questions) ? raw.clarifying_questions : [])
    .filter((q: unknown) => typeof q === 'string' && q.trim())
    .map((q: string) => scrubContactDetails(q.trim()).text.slice(0, 200))
    .slice(0, 3);
  return {
    trade,
    trade_confidence: trade ? 'ai' : 'none',
    alternatives: [],
    title,
    description,
    urgency,
    urgency_detected: URGENCIES.includes(raw.urgency),
    city: city || null,
    clarifying_questions: questions,
    language: normalizeLanguage(raw.language) || language.code,
  };
}

/* ------------------------------- rate limit ------------------------------ */

function rateLimitPerHour(): number {
  const n = Number(process.env.AI_JOB_HELPER_RATE_LIMIT_PER_HOUR);
  return Number.isInteger(n) && n > 0 ? n : 20;
}

function assertWithinRateLimit(uid?: string, ip?: string, nowMs: number = Date.now()): void {
  const limit = rateLimitPerHour();
  const windowMs = 60 * 60 * 1000;
  // Per-user and per-IP buckets (in-process; documented per-instance).
  for (const bucket of [`uid:${uid || 'anon'}`, `ip:${ip || 'unknown'}`]) {
    let entry = rateWindows.get(bucket);
    if (!entry || nowMs - entry.windowStart >= windowMs) {
      entry = { windowStart: nowMs, count: 0 };
      rateWindows.set(bucket, entry);
    }
    if (entry.count >= limit) {
      throw new ApiError(
        429,
        'Job helper limit reached for this hour. You can still post a job manually.',
        'AI_JOB_HELPER_RATE_LIMITED',
      );
    }
  }
  for (const bucket of [`uid:${uid || 'anon'}`, `ip:${ip || 'unknown'}`]) {
    (rateWindows.get(bucket) as { count: number }).count += 1;
  }
  if (rateWindows.size > 10000) { // opportunistic prune of expired windows
    for (const [bucket, entry] of rateWindows) {
      if (nowMs - entry.windowStart >= windowMs) rateWindows.delete(bucket);
    }
  }
}

/* --------------------------------- draft --------------------------------- */

export async function createDraft({ uid, ip, description, city, languageHint, byok }: {
  uid?: string;
  ip?: string;
  description?: unknown;
  city?: unknown;
  languageHint?: unknown;
  byok?: DocData | null;
} = {}): Promise<DocData> {
  const rawText = String(description || '').trim();
  if (rawText.length < MIN_DESCRIPTION_CHARS) {
    throw new ApiError(400, `Describe the problem in at least ${MIN_DESCRIPTION_CHARS} characters.`, 'DESCRIPTION_TOO_SHORT');
  }
  if (rawText.length > MAX_DESCRIPTION_CHARS) {
    throw new ApiError(400, `Description is too long (max ${MAX_DESCRIPTION_CHARS} characters).`, 'DESCRIPTION_TOO_LONG');
  }
  const cleanCity = String(city || '').trim().slice(0, MAX_CITY_CHARS) || null;
  assertWithinRateLimit(uid, ip);

  const scrubbed = scrubContactDetails(rawText);
  const warnings: DocData[] = scrubbed.removed.map(({ type, count }) => ({
    code: 'CONTACT_DETAILS_REMOVED',
    type,
    count,
    message: 'Contact details were removed from the draft. Keep communication inside Artiva so your payment stays protected.',
  }));
  const language = detectLanguage(scrubbed.text, languageHint);

  const { config, fallbackReason } = resolveConfig(byok);
  let draft: DocData | null = null;
  let source = 'rule_based';
  let aiUsed = false;
  let aiFallbackReason = fallbackReason;
  if (config) {
    try {
      const raw = await callProvider(config, { text: scrubbed.text, city: cleanCity, language });
      draft = sanitizeAiDraft(raw, { city: cleanCity, language });
      if (draft) {
        source = 'ai';
        aiUsed = true;
        aiFallbackReason = null;
      } else {
        aiFallbackReason = 'ai_invalid_output';
        Logger.warn(`[ai-job-helper] provider ${config.provider} returned an unusable draft; using fallback`);
      }
    } catch (err: any) {
      // Honest fallback — never fake AI output. Error detail (which could
      // echo provider internals) is not surfaced or logged with content.
      aiFallbackReason = 'ai_provider_failed';
      Logger.warn(`[ai-job-helper] provider ${config.provider} failed (${err.code || 'error'}); using fallback`);
    }
  }
  if (!draft) {
    draft = ruleBasedDraft({ text: scrubbed.text, city: cleanCity, language });
  }
  if (!draft.trade) {
    warnings.push({
      code: 'TRADE_NOT_SUGGESTED',
      message: 'No trade could be suggested confidently. Please choose the trade yourself in the form.',
    });
  }

  const guidance = await priceGuidance(draft.trade, cleanCity);
  return {
    draft,
    price_guidance: guidance,
    source,
    source_label: source === 'ai' ? 'AI draft' : 'Smart suggestion (no AI)',
    ai: {
      configured: Boolean(envConfig()),
      used: aiUsed,
      provider: aiUsed && config ? config.provider : null,
      byok_used: Boolean(aiUsed && config && config.source === 'byok'),
      fallback_reason: aiUsed ? null : aiFallbackReason,
      ...(aiUsed ? {} : {
        fallback_note: aiFallbackReason === 'ai_not_configured'
          ? 'No AI provider is configured, so this is a keyword-based smart suggestion (no AI).'
          : aiFallbackReason === 'byok_disabled'
            ? 'Bring-your-own-key is disabled on this server, so this is a keyword-based smart suggestion (no AI).'
            : 'The AI provider could not be used, so this is a keyword-based smart suggestion (no AI) instead.',
      }),
    },
    language: aiUsed && draft.language && draft.language !== language.code
      ? { code: draft.language, confidence: 'provider', source: 'provider' }
      : { code: draft.language || language.code, confidence: language.confidence, source: language.source },
    warnings,
    requires_confirmation: true,
    never_auto_posts: true,
    note: 'This is only a draft. Edit and confirm it in the Post Job form — nothing has been posted.',
  };
}

