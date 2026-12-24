/**
 * Adapted round-3 tests: support/help, Artiva Pro, B2B organisations,
 * materials, guarantee fund, academy, analytics/ops integration.
 * Voice/translation + AI helper have their own suite.
 */
process.env.NODE_ENV = 'test';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
process.env.ADMIN_UID = 'admin1';
process.env.FRONTEND_URL = 'https://artiva.example';
delete process.env.ARTIVA_PRO_PRICE_KOBO;
delete process.env.GUARANTEE_LEVY_PERCENT;
delete process.env.WHATSAPP_ACCESS_TOKEN;
delete process.env.WHATSAPP_PHONE_NUMBER_ID;

import { fb } from '../db';
import { FakeDb, FakeFieldValue, makeFakeAuth } from './fakeFirestore';
import { PaystackService } from '../services/paystack';
import { EscrowService } from '../services/escrow';
import { WalletService } from '../services/wallet';
import { AdminAnalyticsService } from '../services/adminAnalytics';
import * as Support from '../services/support';
import * as Academy from '../services/academy';
import * as ArtivaPro from '../services/artivaPro';
import * as Organizations from '../services/organizations';
import * as Materials from '../services/materials';
import { GuaranteeService } from '../services/guarantee';
import * as Trust from '../services/trust';

const USERS: Record<string, any> = {
  'tok-client': { uid: 'client1', email: 'client@example.com' },
  'tok-artisan': { uid: 'artisan1' },
  'tok-admin': { uid: 'admin1', email: 'admin@example.com' },
};

let db: any;
let transfers: any[] = [];
let refunds: any[] = [];

function seed(): void {
  db = new FakeDb();
  fb._setForTests({ db, auth: makeFakeAuth(USERS), FieldValue: FakeFieldValue });
  transfers = []; refunds = [];
  PaystackService.initializePayment = async (args: any) => ({
    authorization_url: 'https://checkout.paystack.com/fake', access_code: 'ac', reference: args.reference,
  });
  PaystackService.initiateTransfer = async (args: any) => {
    transfers.push(args);
    return { status: 'success', transfer_code: `TRF_${transfers.length}` };
  };
  PaystackService.refundTransaction = async (args: any) => { refunds.push(args); return { status: true }; };
  db.seed('users/client1', { uid: 'client1', role: 'client', first_name: 'Ada', email: 'client@example.com', phone: '+2348000000002' });
  db.seed('users/client2', { uid: 'client2', role: 'client', first_name: 'Grace', email: 'other@example.com' });
  db.seed('users/artisan1', { uid: 'artisan1', role: 'artisan', first_name: 'Bola' });
  db.seed('users/admin1', { uid: 'admin1', role: 'admin', email: 'admin@example.com' });
  db.seed('artisan_profiles/artisan1', {
    uid: 'artisan1', first_name: 'Bola', last_name: 'Fix', name: 'Bola Fix',
    trade: 'Electricians', is_verified: true, is_available: true,
    location: { city: 'Abuja', state: 'FCT' }, completed_jobs: 0, rating: 0,
  });
  db.seed('artisan_private/artisan1', {
    uid: 'artisan1', phone: '+2348000000001',
    bank_details: { account_number: '0123456789', bank_code: '001' },
    paystack_recipient_code: 'RCP_secret',
  });
}

function seedJob(status = 'matched', escrowStatus = 'unfunded', extra: any = {}): void {
  db.seed('jobs/job1', {
    clientId: 'client1', client_uid: 'client1', artisanId: 'artisan1',
    assigned_artisan_uid: 'artisan1', matched_artisan_uid: 'artisan1',
    trade: 'Electricians', trade_needed: 'Electricians', title: 'Fix wiring',
    description: 'Fix wiring', budget: 10000, job_value: 10000, locked_job_value: 10000,
    status, escrowStatus, escrow_status: escrowStatus,
    location: 'Life Camp (Abuja)', createdAt: new Date(), created_at: new Date(),
    ...extra,
  });
}

describe('support + help (round-3)', () => {
  it('guest ticket, admin reply, internal note hidden, help seed/search', async () => {
    seed();
    const created: any = await Support.createTicket({
      body: {
        category: 'payment_escrow', subject: 'Payment question',
        message: 'My payment is held, please explain what happens next.',
        name: 'Guest', email: 'guest@example.com',
      },
      ip: '127.0.0.1',
    });
    expect(created.ticket.reference).toMatch(/^SUP-/);
    expect(created.guest_token).toBeTruthy();
    await expect(Support.createTicket({
      body: { category: 'payment_escrow', subject: 'Spam', message: 'spam spam spam', email: 's@example.com', website: 'x' },
    })).rejects.toMatchObject({ code: 'SUBMISSION_REJECTED' });

    const ticketId = created.ticket.id;
    await Support.adminNote('admin1', ticketId, { body: 'Internal only note' });
    await Support.adminReply('admin1', ticketId, { body: 'Escrow releases after completion.' });
    const guestView: any = await Support.getGuestTicket(created.guest_token);
    const bodies = guestView.messages.map((m: any) => m.body).join(' ');
    expect(bodies).toContain('Escrow releases');
    expect(bodies).not.toContain('Internal only');

    const seeded: any = await Support.seedArticles('admin1');
    expect(seeded.total).toBeGreaterThanOrEqual(12);
    const again: any = await Support.seedArticles('admin1');
    expect(again.created.length).toBe(0);
    const articles: any = await Support.listArticles({ search: 'escrow', lang: 'ha' });
    expect(articles.length).toBeGreaterThan(0);
  });
});

describe('Artiva Pro + guarantee levy in escrow (round-3)', () => {
  it('price unset fail-closed; admin grant snapshots 7% + levy; revoke keeps snapshot', async () => {
    seed(); seedJob();
    delete process.env.ARTIVA_PRO_PRICE_KOBO;
    delete process.env.GUARANTEE_LEVY_PERCENT;
    const state: any = await ArtivaPro.getState('artisan1');
    expect(state.subscribe_enabled).toBe(false);
    expect(state.price_kobo).toBeNull();
    await expect(ArtivaPro.initializeCheckout('artisan1', {}))
      .rejects.toMatchObject({ code: 'PRO_NOT_CONFIGURED' });
    expect(GuaranteeService.publicState().active).toBe(false);

    await ArtivaPro.adminGrant('admin1', 'artisan1', { reason: 'launch comp', days: 30 });
    process.env.GUARANTEE_LEVY_PERCENT = '2';
    try {
      const preview: any = await EscrowService.previewCheckout({ jobId: 'job1', clientUid: 'client1' });
      // 10000 job + 500 fee + 200 levy; commission 7% = 700.
      expect(preview.breakdown.total).toBe(10700);
      expect(preview.breakdown.commission).toBe(700);
      expect(preview.breakdown.commissionPlan).toBe('pro');
      expect(preview.guarantee.active).toBe(true);

      const init: any = await EscrowService.initializeEscrow({
        jobId: 'job1', clientUid: 'client1', email: 'client@example.com',
      });
      const reference = init.reference || init.payment_reference || init.data?.reference;
      expect(reference).toBeTruthy();
      await EscrowService.markPaymentPaid(reference, { status: 'success', currency: 'NGN', amount: 1070000 });
      const payment = db.get(`transactions/${reference}`);
      expect(payment.commissionPercent).toBe(7);
      expect(payment.commissionPlan).toBe('pro');
      expect(payment.guaranteeLevyKobo).toBe(20000);
      expect(db.get('guaranteeFundLedger/levy_' + reference)).toBeTruthy();
      expect(await GuaranteeService.fundBalanceKobo()).toBe(20000);

      // Revoke after confirmation: held job still settles at 7%.
      await ArtivaPro.adminRevoke('admin1', 'artisan1', { reason: 'test revoke' });
      db.seed('jobs/job1', { ...db.get('jobs/job1'), status: 'completed', completedAt: new Date() });
      const released: any = await EscrowService.releaseEscrowPayout('job1', { uid: 'client1', isAdmin: false });
      expect(released.commission).toBe(700);
      expect(released.artisanNetLabor).toBe(9300);
      expect(transfers[0].amountInKobo).toBe(930000);
    } finally {
      delete process.env.GUARANTEE_LEVY_PERCENT;
    }
  });

  it('guarantee claim: eligibility, partial approve, balance guard, wallet payout', async () => {
    seed();
    const completedAt = new Date();
    seedJob('completed', 'RELEASED', { completedAt, paymentReference: 'refg' });
    db.seed('transactions/refg', {
      reference: 'refg', paystack_reference: 'refg', jobId: 'job1', job_id: 'job1',
      clientId: 'client1', client_uid: 'client1', artisanId: 'artisan1', artisan_uid: 'artisan1',
      type: 'escrow', jobValue: 10000, platformFee: 500, commission: 1000, artisanLabor: 9000,
      amount: 10700, currency: 'NGN', status: 'paid', escrowStatus: 'RELEASED', escrow_status: 'RELEASED',
      guaranteeLevyKobo: 20000, guaranteeLevyPercent: 2, guaranteeCapKobo: 5000000,
      guaranteeWindowDays: 30, createdAt: new Date(), created_at: new Date(),
    });
    db.seed('uploads/up1', {
      path: 'uploads/guarantee-evidence/abcdef123456.jpg', jobId: 'job1',
      kind: 'guarantee-evidence', uid: 'client1',
    });
    db.seed('guaranteeFundLedger/levy_refg', {
      type: 'levy', amountKobo: 20000, reference: 'refg', jobId: 'job1', createdAt: new Date(),
    });
    const claim: any = await GuaranteeService.createClaim({
      jobId: 'job1', uid: 'client1', isAdmin: false,
      body: {
        category: 'damage', description: 'Wall was damaged during the work.',
        claimed_amount_kobo: 100000,
        evidence_paths: ['uploads/guarantee-evidence/abcdef123456.jpg'],
      },
    });
    expect(claim.status).toBe('open');
    await GuaranteeService.decide(claim.id, 'admin1', {
      outcome: 'approve_partial', approved_amount_kobo: 50000, reason: 'Partial damage verified.',
    });
    // Fund balance is 20000 < 50000: payout blocked without override.
    await expect(GuaranteeService.recordPayout(claim.id, 'admin1', { method: 'wallet_credit' }))
      .rejects.toMatchObject({ code: 'GUARANTEE_FUND_INSUFFICIENT' });
    const paid: any = await GuaranteeService.recordPayout(claim.id, 'admin1', {
      method: 'wallet_credit', override: true, override_reason: 'Owner top-up approved offline.',
    });
    expect(paid.status).toBe('paid');
    expect((await WalletService.getWallet('client1')).available_kobo).toBe(50000);
    // Replay cannot double-credit.
    await expect(GuaranteeService.recordPayout(claim.id, 'admin1', {
      method: 'wallet_credit', override: true, override_reason: 'Owner top-up approved offline.',
    })).rejects.toMatchObject({ code: 'CLAIM_NOT_APPROVED' });
    expect((await WalletService.getWallet('client1')).available_kobo).toBe(50000);
  });
});

describe('B2B organisations (round-3)', () => {
  it('org/property, member limit approval flow, statement math', async () => {
    seed();
    const org: any = await Organizations.createOrg('client1', {
      name: 'Estate Co', type: 'estate', contact_email: 'ops@estate.example', city: 'Abuja',
    });
    const orgId = org.id || org.org_id;
    const property: any = await Organizations.createProperty(orgId, 'client1', {
      name: 'Block A', address: '1 Estate Way', city: 'Abuja',
    });
    const propertyId = property.id || property.property_id;
    db.seed(`orgMembers/${orgId}_client2`, {
      orgId, uid: 'client2', role: 'member', status: 'active',
      perJobLimitKobo: 500000, monthlyLimitKobo: null,
      joinedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    });
    const over: any = await Organizations.resolveBookingContext('client2', {
      org_id: orgId, property_id: propertyId, description: 'Fix pump',
    }, { mode: 'match', amountKobo: 1000000 });
    expect(over.approvalRequired).toBe(true);
    await expect(Organizations.decideApproval(orgId, 'client2', over.approval.id, { approve: true }))
      .rejects.toBeTruthy(); // no self-approval
    await Organizations.decideApproval(orgId, 'client1', over.approval.id, { approve: true, reason: 'ok' });
    const ctx: any = await Organizations.resolveBookingContext('client2', {
      org_id: orgId, property_id: propertyId, approval_request_id: over.approval.id,
    }, { mode: 'match', amountKobo: 1000000 });
    expect(ctx.approvalRequired).toBeFalsy();
    const stamp = Organizations.jobStamp(ctx, 1000000);
    expect(stamp.orgId).toBe(orgId);
    expect(stamp.propertyId).toBe(propertyId);

    const now = new Date();
    db.seed('jobs/orgjob1', {
      clientId: 'client2', client_uid: 'client2', artisanId: 'artisan1',
      trade: 'Plumbing', budget: 10000, status: 'completed',
      orgId, propertyId, propertyName: 'Block A', bookedBy: 'client2',
      paymentReference: 'orgref1', createdAt: now, created_at: now,
    });
    db.seed('transactions/orgref1', {
      reference: 'orgref1', paystack_reference: 'orgref1', jobId: 'orgjob1', job_id: 'orgjob1',
      clientId: 'client2', client_uid: 'client2', artisanId: 'artisan1', artisan_uid: 'artisan1',
      type: 'escrow', jobValue: 10000, platformFee: 500, commission: 1000,
      amount: 10500, status: 'paid', escrowStatus: 'RELEASED', escrow_status: 'RELEASED',
      createdAt: now, created_at: now,
    });
    const statement: any = await Organizations.statement(orgId, 'client1', {});
    expect(JSON.stringify(statement)).toContain('1000000');
    const csv: any = await Organizations.statementCsv(orgId, 'client1', {});
    expect(String(csv.csv || csv)).toContain('orgjob1');
  });
});

describe('materials orders (round-3)', () => {
  it('inactive seeds, custom order, wallet funding, delivery, payout, completion', async () => {
    seed(); seedJob('in_progress', 'HELD', { paymentReference: 'ref1' });
    const seeded: any = await Materials.seedExamples('admin1');
    expect(seeded).toBeTruthy();
    const publicItems: any = await Materials.listItems({ activeOnly: true });
    const items = publicItems.items || publicItems;
    expect(items.length).toBe(0); // examples inactive

    const order: any = await Materials.createOrder('artisan1', {
      job_id: 'job1',
      items: [{ custom: true, name: 'Cable', supplier_name: 'Local Supplier', quantity: 2, unit_price_kobo: 100000 }],
      delivery_fee_kobo: 10000, markup_kobo: 10000,
    });
    const orderId = order.id || order.order_id;
    expect(order.total_kobo ?? order.totalKobo).toBe(220000);
    await expect(Materials.approveAndPay(orderId, 'artisan1', { use_wallet: true }))
      .rejects.toMatchObject({ code: 'SELF_APPROVAL_BLOCKED' });
    await expect(Materials.approveAndPay(orderId, 'client1', { promo_code: 'X' }))
      .rejects.toMatchObject({ code: 'PROMO_NOT_APPLICABLE' });

    await WalletService.grantCredit({ uid: 'client1', amountKobo: 300000, reason: 'test', source: 'admin_grant' });
    const paid: any = await Materials.approveAndPay(orderId, 'client1', { use_wallet: true });
    expect(['paid', 'preparing']).toContain(paid.order.status);
    expect((await WalletService.getWallet('client1')).available_kobo).toBe(80000);

    await Materials.advanceOrder(orderId, 'admin1', { to: 'preparing', supplier_contacted: true });
    await Materials.advanceOrder(orderId, 'admin1', { to: 'out_for_delivery' });
    const code = Materials.deliveryCodeFor(orderId);
    await Materials.confirmDelivery(orderId, 'artisan1', false, { code });
    await Materials.recordPayout(orderId, 'admin1', {
      kind: 'supplier', amount_kobo: 210000, reference: 'SUP-PAY-1', idempotency_key: 'k1',
    });
    const dup: any = await Materials.recordPayout(orderId, 'admin1', {
      kind: 'supplier', amount_kobo: 210000, reference: 'SUP-PAY-1', idempotency_key: 'k1',
    });
    expect(dup.already_recorded).toBe(true);
    await Materials.recordPayout(orderId, 'admin1', {
      kind: 'markup', amount_kobo: 10000, reference: 'MK-PAY-1', idempotency_key: 'k2',
    });
    const done: any = await Materials.advanceOrder(orderId, 'admin1', { to: 'completed' });
    expect(done.status).toBe('completed');
  });
});

describe('academy + analytics (round-3)', () => {
  it('seed, lessons, quiz pass all core, badge + certificate, analytics KPIs', async () => {
    seed();
    await Academy.seedCoreModules('admin1');
    const again: any = await Academy.seedCoreModules('admin1');
    expect(again.created.length).toBe(0);
    const academy: any = await Academy.getAcademy('artisan1');
    expect(academy.modules.length).toBe(5);
    // Answers never leak in artisan view.
    expect(JSON.stringify(academy.modules)).not.toContain('correctIndex');

    for (const mod of academy.modules) {
      for (const lesson of mod.lessons) {
        await Academy.completeLesson('artisan1', mod.id, lesson.id);
      }
      const questions = [...db.store.entries()]
        .filter(([path, data]: any) => path.startsWith('academyQuizQuestions/') && data.moduleId === mod.id)
        .map(([path, data]: any) => ({ id: path.split('/').pop(), correctIndex: data.correctIndex }));
      const answers: Record<string, number> = {};
      for (const q of questions) answers[q.id] = q.correctIndex;
      const result: any = await Academy.submitQuiz('artisan1', mod.id, { answers });
      expect(result.passed).toBe(true);
    }
    const cert: any = await Academy.getCertificate('artisan1');
    expect(cert).toBeTruthy();
    expect(db.get('artisan_profiles/artisan1').academyCertified).toBe(true);
    const trust: any = Trust.storedTrust(db.get('artisan_profiles/artisan1'));
    expect(JSON.stringify(trust)).toContain('academy_certified');

    const analytics: any = await AdminAnalyticsService.getAnalytics({});
    expect(analytics.kpis.academy.certified_current).toBe(1);
    expect(analytics.kpis.guarantee.active).toBe(false);
    expect(analytics.kpis.artiva_pro).toBeTruthy();
    expect(analytics.kpis.materials).toBeTruthy();
    const ops: any = await AdminAnalyticsService.getOps({});
    expect(ops.queues.materials_orders).toBeTruthy();
    expect(ops.queues.guarantee_claims).toBeTruthy();
  });
});
