import { fb } from '../db';

/**
 * User language preference + localized in-app notification messages.
 *
 * Supported: en (source), ha (Hausa), yo (Yoruba), ig (Igbo),
 * pcm (Nigerian Pidgin). Core notification events have localized message
 * templates below; events without a template keep the caller's English
 * message (honest fallback, never machine-gibberish at runtime).
 * Translations require native-speaker review before launch (docs/I18N.md).
 *
 * WhatsApp: Meta templates are approved per language. A recipient's
 * language is used for the WhatsApp template ONLY when that language code
 * is listed in WHATSAPP_APPROVED_TEMPLATE_LANGUAGES (comma-separated),
 * meaning the owner has actually had that language version approved.
 * Otherwise the configured default language is sent. See
 * docs/WHATSAPP_TEMPLATES.md.
 */

export const SUPPORTED_LANGUAGES: string[] = ['en', 'ha', 'yo', 'ig', 'pcm'];

export function normalizeLanguage(value: any): string | null {
  const code = String(value || '').trim().toLowerCase();
  return SUPPORTED_LANGUAGES.includes(code) ? code : null;
}

export async function getLanguage(uid: string): Promise<string> {
  const snap = await fb.db.collection('users').doc(uid).get();
  return normalizeLanguage(snap.exists ? snap.data().language : null) || 'en';
}

export async function setLanguage(uid: string, language: any): Promise<string | null> {
  const code = normalizeLanguage(language);
  if (!code) return null;
  await fb.db.collection('users').doc(uid).set({
    language: code,
    languageUpdatedAt: fb.FieldValue.serverTimestamp(),
    updatedAt: fb.FieldValue.serverTimestamp(),
  }, { merge: true });
  return code;
}

/** Language code to request from Meta for this recipient (see header). */
export function whatsappLanguageFor(recipientLanguage: any): string {
  const approved = String(process.env.WHATSAPP_APPROVED_TEMPLATE_LANGUAGES || '')
    .split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean);
  const code = normalizeLanguage(recipientLanguage);
  if (code && code !== 'en' && approved.includes(code)) return code;
  return process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en';
}

// Core-event in-app message templates. {trade}, {amount} and {reference}
// are filled by the notification service; missing values degrade to generic wording in
// each language (the caller passes trade/amount for these events).
export const MESSAGE_TEMPLATES: Record<string, Record<string, string>> = {
  job_matched: {
    ha: 'An zaɓe ka don aikin {trade}. Buɗe Artiva don ganin cikakken bayani.',
    yo: 'A ti yàn ọ́ fún iṣẹ́ {trade}. Ṣí Artiva láti wo ẹ̀kúnrẹ́rẹ́.',
    ig: 'Ahọpụtala gị maka ọrụ {trade}. Mepee Artiva ka ị hụ nkọwa zuru ezu.',
    pcm: 'Dem don select you for {trade} work. Open Artiva see full details.',
  },
  payment_held_client: {
    ha: 'An ajiye {amount} cikin ajiya mai tsaro don aikin {trade}. Za a saki kuɗin ne kawai bayan ka tabbatar an gama.',
    yo: 'A pa {amount} mọ́ nínú ìpamọ́ owó fún iṣẹ́ {trade}. A ó tú u sílẹ̀ lẹ́yìn tí o bá jẹ́rìí sí ìparí iṣẹ́.',
    ig: 'Echekwara {amount} maka ọrụ {trade}. A ga-ahapụ ya naanị mgbe ị kwadoro na ọrụ agwụla.',
    pcm: 'We don hold {amount} for escrow for {trade} work. We go release am only when you confirm say work don finish.',
  },
  payment_held_artisan: {
    ha: 'Kwastoma ya biya {amount} cikin ajiya mai tsaro don aikin {trade}. Za ka iya fara aiki.',
    yo: 'Oníbàárà ti san {amount} sínú ìpamọ́ owó fún iṣẹ́ {trade}. O lè bẹ̀rẹ̀ iṣẹ́.',
    ig: 'Onye ahịa akwụọla {amount} n\'ego echekwara maka ọrụ {trade}. Ị nwere ike ịmalite ọrụ.',
    pcm: 'Customer don pay {amount} enter escrow for {trade} work. You fit start work.',
  },
  job_accepted: {
    ha: 'Mai sana\'a ya karɓi aikin {trade}.',
    yo: 'Oníṣẹ́ ọwọ́ ti gba iṣẹ́ {trade}.',
    ig: 'Onye ọrụ aka anabatala ọrụ {trade}.',
    pcm: 'Artisan don accept {trade} work.',
  },
  artisan_en_route: {
    ha: 'Mai sana\'a na kan hanya zuwa aikin {trade}.',
    yo: 'Oníṣẹ́ ọwọ́ ń bọ̀ lójú ọ̀nà fún iṣẹ́ {trade}.',
    ig: 'Onye ọrụ aka na-abịa n\'ụzọ maka ọrụ {trade}.',
    pcm: 'Artisan dey road dey come for {trade} work.',
  },
  artisan_arrived: {
    ha: 'Mai sana\'a ya iso don aikin {trade}.',
    yo: 'Oníṣẹ́ ọwọ́ ti dé fún iṣẹ́ {trade}.',
    ig: 'Onye ọrụ aka abịala maka ọrụ {trade}.',
    pcm: 'Artisan don arrive for {trade} work.',
  },
  job_completed_awaiting_confirmation: {
    ha: 'Mai sana\'a ya ce an gama aikin {trade}. Da fatan za a duba ka tabbatar.',
    yo: 'Oníṣẹ́ ọwọ́ sọ pé iṣẹ́ {trade} ti parí. Jọ̀wọ́ ṣàyẹ̀wò kí o jẹ́rìí.',
    ig: 'Onye ọrụ aka kwuru na ọrụ {trade} agwụla. Biko lelee ma kwadoo.',
    pcm: 'Artisan say {trade} work don finish. Abeg check am, confirm.',
  },
  payout_released: {
    ha: 'An aika {amount} zuwa asusunka don aikin {trade}.',
    yo: 'A ti fi {amount} ránṣẹ́ sí àkọọ́lẹ̀ rẹ fún iṣẹ́ {trade}.',
    ig: 'Ezipụla {amount} na akaụntụ gị maka ọrụ {trade}.',
    pcm: 'We don send {amount} go your account for {trade} work.',
  },
  refund_issued: {
    ha: 'An mayar maka da {amount} don aikin {trade}.',
    yo: 'A ti dá {amount} padà fún ọ fún iṣẹ́ {trade}.',
    ig: 'Eweghachila gị {amount} maka ọrụ {trade}.',
    pcm: 'We don refund {amount} give you for {trade} work.',
  },
  dispute_opened: {
    ha: 'An buɗe takaddama kan aikin {trade}. An daskarar da kuɗi har sai an warware.',
    yo: 'A ti ṣí ìjà lórí iṣẹ́ {trade}. A ti dì owó mú títí tí a fi yanjú rẹ̀.',
    ig: 'Emeghela esemokwu maka ọrụ {trade}. Ego kwụsịrị ruo mgbe edoziri ya.',
    pcm: 'Dispute don open for {trade} work. Money don freeze until we settle am.',
  },
  dispute_resolved: {
    ha: 'An warware takaddamar aikin {trade}. Buɗe Artiva don ganin sakamako.',
    yo: 'A ti yanjú ìjà iṣẹ́ {trade}. Ṣí Artiva láti wo àbájáde.',
    ig: 'Edoziela esemokwu ọrụ {trade}. Mepee Artiva ka ị hụ nsonaazụ ya.',
    pcm: 'Dispute for {trade} work don settle. Open Artiva see result.',
  },
  job_reminder: {
    ha: 'Tunatarwa: aikin {trade} yana gabatowa. Buɗe Artiva don ganin lokaci.',
    yo: 'Ìránnilétí: iṣẹ́ {trade} ń súnmọ́. Ṣí Artiva láti wo àkókò.',
    ig: 'Ncheta: ọrụ {trade} na-abịa nso. Mepee Artiva ka ị hụ oge ya.',
    pcm: 'Reminder: {trade} work dey near. Open Artiva see time.',
  },
  quote_invited: {
    ha: 'An gayyace ka ka ba da farashi don aikin {trade}.',
    yo: 'A ti pè ọ́ láti fi owó fún iṣẹ́ {trade}.',
    ig: 'Akpọọla gị ka ị nye ọnụ ahịa maka ọrụ {trade}.',
    pcm: 'Dem invite you make you quote for {trade} work.',
  },
  quote_received: {
    ha: 'An karɓi sabon farashi don aikin {trade}.',
    yo: 'A ti gba owó tuntun fún iṣẹ́ {trade}.',
    ig: 'Anatala ọnụ ahịa ọhụrụ maka ọrụ {trade}.',
    pcm: 'New quote don come for {trade} work.',
  },
  quote_accepted: {
    ha: 'An karɓi farashinka don aikin {trade}.',
    yo: 'A ti gba owó rẹ fún iṣẹ́ {trade}.',
    ig: 'Anabatala ọnụ ahịa gị maka ọrụ {trade}.',
    pcm: 'Dem don accept your quote for {trade} work.',
  },
  verification_approved: {
    ha: 'An tabbatar da kai a Artiva. Yanzu za ka iya karɓar ayyuka.',
    yo: 'A ti ṣàyẹ̀wò rẹ ní Artiva. O lè gba iṣẹ́ báyìí.',
    ig: 'Enyochala gị na Artiva. Ị nwere ike ịnata ọrụ ugbu a.',
    pcm: 'We don verify you for Artiva. You fit collect work now.',
  },
  support_reply: {
    ha: 'Tallafi ya amsa tikitinka {reference}. Buɗe Artiva don karanta amsar.',
    yo: 'Ẹgbẹ́ ìrànlọ́wọ́ ti dáhùn sí tíkẹ́ẹ̀tì rẹ {reference}. Ṣí Artiva láti ka ìdáhùn náà.',
    ig: 'Ndị nkwado azaghachila tiketi gị {reference}. Mepee Artiva ka ị gụọ azịza ya.',
    pcm: 'Support don reply your ticket {reference}. Open Artiva read the reply.',
  },
  guarantee_claim_update: {
    ha: 'An sabunta da’awarka ta garanti {reference}. Buɗe Artiva don ganin cikakken bayani.',
    yo: 'Wọ́n ti ṣe àtúnṣe sí ẹ̀tọ́ garanti rẹ {reference}. Ṣí Artiva láti wo ẹ̀kúnrẹ́rẹ́.',
    ig: 'Emeliteela nkwuputa garanti gi {reference}. Mepee Artiva ka i hu nkowa.',
    pcm: 'Dem don update your guarantee claim {reference}. Open Artiva see the full tori.',
  },
  verification_rejected: {
    ha: 'Ba a amince da tabbatarwarka ba tukuna. Buɗe Artiva don ganin abin da za a gyara.',
    yo: 'A kò tíì fọwọ́ sí ìṣàyẹ̀wò rẹ. Ṣí Artiva láti wo ohun tí o máa ṣe àtúnṣe.',
    ig: 'Akwadobeghị nyocha gị. Mepee Artiva ka ị hụ ihe ị ga-edozi.',
    pcm: 'We never approve your verification yet. Open Artiva see wetin to fix.',
  },
};

/**
 * Localized in-app message for an event, or null when no template exists
 * (caller keeps its English message).
 */
export function localizedMessage(
  event: string,
  language: any,
  { trade, amountText, reference }: { trade?: any; amountText?: any; reference?: any } = {}
): string | null {
  const code = normalizeLanguage(language);
  if (!code || code === 'en') return null;
  const template = MESSAGE_TEMPLATES[event]?.[code];
  if (!template) return null;
  return template
    .replace('{trade}', trade || 'Artiva')
    .replace('{amount}', amountText || '')
    .replace('{reference}', reference || '');
}
