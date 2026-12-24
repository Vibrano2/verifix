/**
 * Adapted key tests for the ported Artiva feature layer, running against the
 * Verifix collection names (artisan_profiles / artisan_private /
 * transactions) through the db adapter. Logic mirrors the original Artiva
 * backend test suite (disputes, walletPromo, quotes, catalogue, safety,
 * publicProfiles, trust, scheduling, earnings, growth, notifications).
 */
process.env.NODE_ENV = 'test';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
process.env.ADMIN_UID = 'admin1';
process.env.FRONTEND_URL = 'https://artiva.example';
delete process.env.REFERRAL_REWARD_KOBO;
delete process.env.WHATSAPP_ACCESS_TOKEN;
delete process.env.WHATSAPP_PHONE_NUMBER_ID;

import express from 'express';
import { fb } from '../db';
import { FakeDb, FakeFieldValue, makeFakeAuth } from './fakeFirestore';
import { PaystackService } from '../services/paystack';
import { EscrowService } from '../services/escrow';
import { WalletService } from '../services/wallet';
import { PromoService } from '../services/promos';
import { DisputeService } from '../services/disputes';
import { EarningsService } from '../services/earnings';
import { AdminAnalyticsService } from '../services/adminAnalytics';
import * as Notifications from '../services/notifications';
import * as Favorites from '../services/favorites';
import * as Referrals from '../services/referrals';
import * as Scheduling from '../services/scheduling';
import * as Quotes from '../services/quotes';
import * as Catalogue from '../services/catalogue';
import * as PublicProfiles from '../services/publicProfiles';
import * as Trust from '../services/trust';
import * as Safety from '../services/safety';
import * as Language from '../services/language';
import disputeRoutes from '../routes/disputes';
import favoriteRoutes from '../routes/favorites';
import publicRoutes from '../routes/public';
import { artivaErrorHandler } from '../errors';

const USERS: Record<string, any> = {
  'tok-client': { uid: 'client1', email: 'client@example.com' },
  'tok-client2': { uid: 'client2', email: 'other@example.com' },
  'tok-artisan': { uid: 'artisan1', phone_number: '+2348000000001' },
  'tok-admin': { uid: 'admin1', email: 'admin@example.com' },
};

let db: any;
let server: any;
let base = '';
let transfers: any[] = [];
let refunds: any[] = [];

function stubPaystack(): void {
  transfers = []; refunds = [];
  PaystackService.initializePayment = async (args: any) => ({
    authorization_url: 'https://checkout.paystack.com/fake',
    access_code: 'ac', reference: args.reference,
  });
  PaystackService.initiateTransfer = async (args: any) => {
    transfers.push(args);
    return { status: 'success', transfer_code: `TRF_${transfers.length}` };
  };
  PaystackService.refundTransaction = async (args: any) => {
    refunds.push(args);
    return { status: true };
  };
  PaystackService.resolveAccount = async ({ accountNumber }: any) => ({
    account_number: accountNumber, account_name: 'Bola Fix', bank_id: 1,
  });
  PaystackService.createTransferRecipient = async () => ({ recipient_code: 'RCP_fake' });
}

function seed(): void {
  db = new FakeDb();
  fb._setForTests({ db, auth: makeFakeAuth(USERS), FieldValue: FakeFieldValue });
  stubPaystack();
  db.seed('users/client1', { uid: 'client1', role: 'client', first_name: 'Ada', email: 'client@example.com', phone: '+2348000000002' });
  db.seed('users/client2', { uid: 'client2', role: 'client', first_name: 'Grace', email: 'other@example.com' });
  db.seed('users/artisan1', { uid: 'artisan1', role: 'artisan', first_name: 'Bola' });
  db.seed('users/admin1', { uid: 'admin1', role: 'admin', email: 'admin@example.com' });
  // Verifix collection names + snake_case fields: adapter must bridge these.
  db.seed('artisan_profiles/artisan1', {
    uid: 'artisan1', first_name: 'Bola', last_name: 'Fix', name: 'Bola Fix',
    trade: 'Electricians', is_verified: true, is_available: true,
    location: { city: 'Abuja', state: 'FCT', lga: 'Municipal' },
    completed_jobs: 0, rating: 0,
  });
  db.seed('artisan_private/artisan1', {
    uid: 'artisan1', phone: '+2348000000001',
    bank_details: { account_number: '0123456789', bank_code: '001' },
    paystack_recipient_code: 'RCP_secret',
  });
}

function seedHeldJob(): void {
  db.seed('jobs/job1', {
    client_uid: 'client1', clientId: 'client1',
    assigned_artisan_uid: 'artisan1', matched_artisan_uid: 'artisan1', artisanId: 'artisan1',
    trade_needed: 'Electricians', trade: 'Electricians',
    description: 'Fix wiring', budget: 10000, job_value: 10000, locked_job_value: 10000,
    status: 'in_progress', escrow_status: 'HELD', escrowStatus: 'HELD',
    paymentReference: 'ref1', created_at: new Date(),
  });
  db.seed('transactions/ref1', {
    reference: 'ref1', paystack_reference: 'ref1',
    job_id: 'job1', jobId: 'job1', client_uid: 'client1', clientId: 'client1',
    artisan_uid: 'artisan1', artisanId: 'artisan1', type: 'escrow',
    jobValue: 10000, platformFee: 500, commission: 1000, artisanLabor: 9000,
    amount: 10500, amounts: { job_value: 10000, platform_match_fee: 500, total_charged: 10500, artisan_net_labor: 9000 },
    currency: 'NGN', status: 'paid', escrow_status: 'HELD', escrowStatus: 'HELD',
    proformaDisbursedTotal: 2000, created_at: new Date(),
  });
}

async function call(method: string, path: string, token?: string, body?: any): Promise<any> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

beforeAll(async () => {
  seed();
  const app = express();
  app.use(express.json());
  app.use('/api/disputes', disputeRoutes);
  app.use('/api/favorites', favoriteRoutes);
  app.use('/api/public', publicRoutes);
  app.use(artivaErrorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

afterAll(() => server?.close());

describe('disputes + freeze (ported)', () => {
  it('opens on HELD job, freezes release, split is kobo-exact', async () => {
    seed(); seedHeldJob();
    const stranger = await call('POST', '/api/disputes', 'tok-client2', {
      job_id: 'job1', reason_category: 'other', description: 'Not my job at all, honestly.',
    });
    expect(stranger.status).toBe(403);

    const opened = await call('POST', '/api/disputes', 'tok-client', {
      job_id: 'job1', reason_category: 'work_quality',
      description: 'The wiring was left unfinished and unsafe.',
    });
    expect(opened.status).toBe(201);
    const dispute = opened.json.data.dispute;
    expect(dispute.money.distributable).toBe(7000);
    expect(dispute.money.maxRefund).toBe(8500);
    expect(db.get('jobs/job1').openDisputeId).toBe(dispute.id);

    const dup = await call('POST', '/api/disputes', 'tok-client', {
      job_id: 'job1', reason_category: 'other', description: 'Second dispute attempt here.',
    });
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('DISPUTE_ALREADY_OPEN');

    // Freeze: escrow release is blocked while the dispute is open.
    await expect(
      EscrowService.releaseEscrowPayout('job1', { uid: 'client1', isAdmin: false })
    ).rejects.toMatchObject({ code: 'DISPUTE_FROZEN' });
    expect(transfers.length).toBe(0);

    // Admin split: artisan ₦4,000 of ₦7,000 distributable, client ₦3,000.
    const decided = await DisputeService.decide(dispute.id, 'admin1', {
      outcome: 'split', artisan_amount: 4000, reason: 'Partial work verified on site.',
    });
    expect(decided.status).toBe('resolved_split');
    expect(transfers.length).toBe(1);
    expect(transfers[0].amountInKobo).toBe(400000);
    expect(refunds.length).toBe(1);
    expect(refunds[0].amountInKobo).toBe(300000);
    expect(db.get('jobs/job1').openDisputeId).toBeUndefined();
  });
});

describe('wallet + promo (ported)', () => {
  it('preview math, reservation anti-double-spend, zero-cash funding', async () => {
    seed();
    db.seed('jobs/job1', {
      clientId: 'client1', client_uid: 'client1', artisanId: 'artisan1',
      assigned_artisan_uid: 'artisan1', matched_artisan_uid: 'artisan1',
      trade: 'Electricians', trade_needed: 'Electricians', title: 'Fix wiring',
      description: 'Fix wiring', budget: 10000, job_value: 10000, locked_job_value: 10000,
      status: 'matched', escrowStatus: 'unfunded', escrow_status: 'unfunded',
      location: 'Life Camp (Abuja)', createdAt: new Date(), created_at: new Date(),
    });
    await PromoService.createPromo(
      { code: 'SAVE20', type: 'percent', percent: 20, max_discount_kobo: 150000 }, 'admin1'
    );
    let preview = await EscrowService.previewCheckout({
      jobId: 'job1', clientUid: 'client1', promoCode: 'save20',
    });
    expect(preview.promo.discount_kobo).toBe(150000);
    expect(preview.cash_due_kobo).toBe(1050000 - 150000);

    await WalletService.grantCredit({
      uid: 'client1', amountKobo: 200000, reason: 'test grant', source: 'admin_grant',
    });
    preview = await EscrowService.previewCheckout({
      jobId: 'job1', clientUid: 'client1', promoCode: 'SAVE20', useWallet: true,
    });
    expect(preview.wallet.applied_kobo).toBe(200000);
    expect(preview.cash_due_kobo).toBe(1050000 - 150000 - 200000);
    // Preview claims nothing.
    expect(db.get('promoCodes/SAVE20').heldCount).toBe(0);
    expect((await WalletService.getWallet('client1')).reserved_kobo).toBe(0);

    // Full wallet funding: grant the rest, checkout funds with zero cash.
    await WalletService.grantCredit({
      uid: 'client1', amountKobo: 2000000, reason: 'top up', source: 'admin_grant',
    });
    const result = await EscrowService.initializeEscrow({
      jobId: 'job1', clientUid: 'client1', email: 'client@example.com',
      promoCode: 'SAVE20', useWallet: true,
    });
    expect(result.funded).toBe(true);
    const payment = db.get(`transactions/${result.reference}`);
    expect(payment.escrowStatus).toBe('HELD');
    expect(payment.cashDueKobo).toBe(0);
    // Artisan payout math unchanged by funding source.
    expect(payment.artisanLabor).toBe(9000);
  });
});

describe('notifications (ported)', () => {
  it('in-app always, WhatsApp fail-closed unconfigured, deduped', async () => {
    seed();
    const first = await Notifications.notifyUser({
      uid: 'client1', event: 'payment_held_client', jobId: 'job1', message: 'Payment held.',
    });
    expect(first.status).toBe('skipped-unconfigured');
    const second = await Notifications.notifyUser({
      uid: 'client1', event: 'payment_held_client', jobId: 'job1', message: 'Payment held.',
    });
    expect(second.deduped).toBe(true);
    const notes = [...db.store.entries()]
      .filter(([p, d]: any) => p.startsWith('notifications/') && d.recipient_uid === 'client1');
    expect(notes.length).toBe(1);
  });
});

describe('favorites + referrals + language (ported)', () => {
  it('favorite idempotent, self blocked; referral attribution once; language set', async () => {
    seed();
    await Favorites.addFavorite('client1', 'artisan1');
    await Favorites.addFavorite('client1', 'artisan1');
    expect(await Favorites.favoriteIds('client1')).toEqual(['artisan1']);
    await expect(Favorites.addFavorite('client1', 'client1')).rejects.toBeTruthy();

    const code = await Referrals.ensureReferralCode('client1');
    expect(code).toMatch(/^ART-/);
    const attributed = await Referrals.attributeReferral('client2', code);
    expect(attributed.attributed).toBe(true);
    const again = await Referrals.attributeReferral('client2', code);
    expect(again.attributed).toBe(false);

    await Language.setLanguage('client1', 'ha');
    expect(await Language.getLanguage('client1')).toBe('ha');
    expect(await Language.setLanguage('client1', 'xx')).toBeNull();
  });
});

describe('scheduling (ported)', () => {
  it('availability conflict 409 and recurring cadence month-end clamp', async () => {
    seed();
    await Scheduling.setAvailability('artisan1', {
      weekly: { monday: [{ start: '08:00', end: '17:00' }] },
      blockedDates: [],
    });
    const availability = await Scheduling.getAvailability('artisan1');
    expect(availability.configured).toBe(true);
    // 2027-01-04 is a Monday; 20:00 Lagos is outside the window.
    const check = await Scheduling.checkArtisanSlot(
      'artisan1', new Date('2027-01-04T19:00:00.000Z'), 60
    );
    expect(check.ok).toBe(false);
    expect(Scheduling.occurrenceDateStr({ startDate: '2027-01-31', cadence: 'monthly' }, 1)).toBe('2027-02-28');
    expect(Scheduling.occurrenceDateStr({ startDate: '2027-01-31', cadence: 'monthly' }, 2)).toBe('2027-03-31');
  });
});

describe('quotes (ported)', () => {
  it('sealed quotes + single-winner accept', async () => {
    seed();
    db.seed('jobs/jobq', {
      clientId: 'client1', client_uid: 'client1', trade: 'Electricians',
      trade_needed: 'Electricians', title: 'Rewire', description: 'Rewire flat',
      budget: 10000, job_value: 10000, status: 'open', mode: 'quotes',
      quoteStatus: 'open', quoteDeadline: new Date(Date.now() + 86400e3),
      location: 'Life Camp (Abuja)', createdAt: new Date(), created_at: new Date(),
    });
    db.seed(`quoteInvites/${Quotes.inviteIdFor('jobq', 'artisan1')}`, {
      jobId: 'jobq', artisanId: 'artisan1', status: 'invited', createdAt: new Date(),
    });
    const { job } = await Quotes.loadJob('jobq');
    const quote = await Quotes.submitQuote('jobq', job, 'artisan1', {
      price: 9000, message: 'Can do it this week', duration_minutes: 180,
    });
    expect(quote.price).toBe(9000);
    await expect(Quotes.submitQuote('jobq', job, 'artisan1', {
      price: 8000, message: 'Call me on 08031234567 please',
    })).rejects.toBeTruthy();
    const accepted = await Quotes.acceptQuote('jobq', quote.id, 'client1');
    expect(accepted.job.artisanId).toBe('artisan1');
    await expect(Quotes.acceptQuote('jobq', quote.id, 'client1')).rejects.toBeTruthy();
  });
});

describe('catalogue (ported)', () => {
  it('seed examples inactive; booking snapshot + first accept wins', async () => {
    seed();
    await Catalogue.seedExamples('admin1');
    const listed = await Catalogue.listServices({});
    expect(listed.services.length).toBe(0); // examples are inactive drafts

    const service = await Catalogue.createService({
      title: 'AC Servicing', trade: 'HVAC', description: 'Full AC service',
      base_price_kobo: 1500000, duration_minutes: 90, active: true,
      inclusions: ['Filter wash'], cities: ['Abuja'],
    }, 'admin1');
    await Catalogue.updatePreferences('artisan1', { opt_in: true });
    // Artisan trade must match for invite eligibility.
    db.seed('artisan_profiles/artisan1', {
      ...db.get('artisan_profiles/artisan1'), trade: 'HVAC',
    });
    const booking = await Catalogue.bookService(service.id, 'client1', {
      city: 'Abuja', location: 'Life Camp (Abuja)', description: 'AC not cooling',
    });
    expect(booking.price_breakdown.base_price_kobo).toBe(1500000);
    const accepted = await Catalogue.acceptBooking(booking.job.id, 'artisan1');
    expect(accepted.job.artisanId).toBe('artisan1');
    await expect(Catalogue.acceptBooking(booking.job.id, 'artisan1')).rejects.toBeTruthy();
  });
});

describe('public profiles + SEO (ported)', () => {
  it('privacy: no phone/bank in public payload; unverified 404', async () => {
    seed();
    const profile = await PublicProfiles.getPublicProfile(
      await PublicProfiles.ensureSlug('artisan1')
    );
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain('0123456789');
    expect(serialized).not.toContain('+2348000000001');
    expect(serialized).not.toContain('RCP_secret');
    await expect(PublicProfiles.getPublicProfile('no-such-person')).rejects.toMatchObject({ status: 404 });
    const robots = PublicProfiles.robotsTxt();
    expect(robots).toContain('Sitemap:');
  });
});

describe('trust + safety (ported)', () => {
  it('tier computation and block enforcement + SOS routing', async () => {
    seed(); seedHeldJob();
    const trust = await Trust.recompute('artisan1', { reason: 'test', notifyArtisan: false });
    expect(trust.tier).toBe('verified');

    await Safety.blockUser('client1', 'artisan1');
    expect(await Safety.isBlockedPair('client1', 'artisan1')).toBe(true);
    await Safety.unblockUser('client1', 'artisan1');
    expect(await Safety.isBlockedPair('client1', 'artisan1')).toBe(false);

    await Safety.createEmergencyContact('client1', {
      name: 'Mama', phone: '08031234567', relationship: 'mother',
    });
    const sos = await Safety.triggerSos('job1', 'client1', { note: 'Help needed' });
    expect((sos.incident || sos).status).toBe('open');
    // Counterparty is not notified about the SOS.
    const artisanNotes = [...db.store.entries()]
      .filter(([p, d]: any) => p.startsWith('notifications/')
        && d.recipient_uid === 'artisan1' && String(d.type).includes('sos'));
    expect(artisanNotes.length).toBe(0);
  });
});

describe('earnings + analytics (ported)', () => {
  it('earnings held share and analytics revenue-kept semantics', async () => {
    seed(); seedHeldJob();
    const earnings = await EarningsService.artisanEarnings('artisan1');
    expect(earnings.held_in_escrow.kobo).toBeGreaterThan(0);

    const analytics = await AdminAnalyticsService.getAnalytics({});
    // Held (unsettled) escrow contributes no platform revenue yet.
    expect(analytics.kpis.platform_revenue.kobo).toBe(0);
    expect(analytics.kpis.escrow_held_current.kobo).toBeGreaterThan(0);
  });
});

describe('legacy Verifix escrow interop', () => {
  it('releases a legacy transaction (random doc id, status held, no job paymentReference)', async () => {
    seed();
    db.seed('jobs/legacy1', {
      client_uid: 'client1', assigned_artisan_uid: 'artisan1',
      matched_artisan_uid: 'artisan1', trade_needed: 'Electricians',
      budget: 10000, job_value: 10000, locked_job_value: 10000,
      status: 'completed', escrow_status: 'HELD', created_at: new Date(),
    });
    db.seed('transactions/legacyTxDoc', {
      job_id: 'legacy1', match_id: 'm1', client_uid: 'client1', artisan_uid: 'artisan1',
      type: 'escrow', paystack_reference: 'legacy_ref',
      amounts: { job_value: 10000, platform_match_fee: 500, total_charged: 10500, artisan_net_labor: 9000 },
      commission_retained: 1000, status: 'held', escrow_status: 'HELD',
      created_at: new Date(),
    });
    const result = await EscrowService.releaseEscrowPayout(
      'legacy1', { uid: 'client1', isAdmin: false }
    );
    expect(result.escrowStatus).toBe('RELEASED');
    expect(transfers.length).toBe(1);
    expect(transfers[0].amountInKobo).toBe(900000);
    expect(db.get('transactions/legacyTxDoc').escrowStatus).toBe('RELEASED');
  });
});
