/** Background tasks ported from Artiva services/cron (node-cron -> Firebase scheduled functions). */
import { fb, DocData } from '../db';
import { EscrowService } from './escrow';
import { Logger } from '../logger';
import { notify, analytics } from '../helpers';
import * as Scheduling from './scheduling';
import * as Quotes from './quotes';
import { WalletService } from './wallet';
import { PromoService } from './promos';
import * as Catalogue from './catalogue';

const now = () => fb.FieldValue.serverTimestamp();

export const CronService: Record<string, any> = {
  /**
   * 4-hour no-response auto-refund. Per-job isolation: one failure never aborts
   * the scan. Refund goes through EscrowService.refundPayment, which re-checks
   * HELD state and claims atomically, so overlapping runs cannot double-refund.
   */
  async checkNoResponseTimers() {
    const warnings = await this.checkNoResponseWarnings().catch((err: any) => {
      Logger.error(`No-response warnings failed: ${err.message}`);
      return { warned: 0, errors: [{ error: err.message }] };
    });
    const snap = await fb.db.collection('jobs')
      .where('escrowStatus', 'in', EscrowService.HELD_STATES)
      .where('noResponseDeadline', '<=', new Date())
      .get();

    let processed = 0;
    const errors: any[] = [];
    for (const jobDoc of snap.docs) {
      const job = jobDoc.data();
      try {
        if (job.openDisputeId) continue; // frozen: no auto-refund while disputed
        // Future scheduled job: artisan silence before the slot is not a
        // no-response. The deadline is set from the slot; this guard also
        // covers legacy deadlines computed from payment time.
        const scheduledFor = Scheduling.toDate(job.scheduledFor || job.scheduled_for);
        if (scheduledFor && scheduledFor > new Date()) continue;
        if (!job.paymentReference || !job.artisanId) continue;

        const messagesSnap = await jobDoc.ref.collection('messages')
          .where('senderUid', '==', job.artisanId).limit(1).get();
        if (!messagesSnap.empty) {
          await jobDoc.ref.update({ noResponseDeadline: fb.FieldValue.delete(), updatedAt: now() });
          continue;
        }

        const result = await EscrowService.refundPayment(jobDoc.id, 'no_response');
        if (result.alreadyRefunded) continue;

        await fb.db.collection('artisanProfiles').doc(job.artisanId).update({
          no_response_flags: fb.FieldValue.increment(1), updatedAt: now(),
        }).catch(() => {});
        await Promise.all([
          notify(job.clientId, { type: 'refund_issued', message: 'Your payment has been auto-refunded. The artisan did not respond within the 4-hour window.', jobId: jobDoc.id }),
          notify(job.artisanId, { type: 'no_response_flag', message: 'A job lead was refunded because you did not send a message within 4 hours. A non-response flag was added to your profile.', jobId: jobDoc.id }),
        ]).catch(() => {});
        await analytics('no_response_refund_triggered', job.clientId, { jobId: jobDoc.id, artisanId: job.artisanId });
        processed++;
      } catch (err: any) {
        Logger.error(`No-response check failed for job ${jobDoc.id}: ${err.message}`);
        errors.push({ jobId: jobDoc.id, error: err.message });
      }
    }
    return { processed, warned: warnings.warned, errors: [...warnings.errors, ...errors] };
  },

  /**
   * Warn the artisan ~1 hour before the 4-hour no-response auto-refund, while
   * there is still time to message the client. Deduped per deadline; the
   * noResponseWarningSentAt flag stops re-scans re-warning.
   */
  async checkNoResponseWarnings() {
    const nowDate = new Date();
    const warnBy = new Date(nowDate.getTime() + 60 * 60 * 1000);
    const snap = await fb.db.collection('jobs')
      .where('escrowStatus', 'in', EscrowService.HELD_STATES)
      .where('noResponseDeadline', '>', nowDate)
      .where('noResponseDeadline', '<=', warnBy)
      .get();
    let warned = 0;
    const errors: any[] = [];
    for (const jobDoc of snap.docs) {
      const job = jobDoc.data();
      try {
        if (job.openDisputeId) continue; // frozen: no no-response actions while disputed
        const scheduledFor = Scheduling.toDate(job.scheduledFor || job.scheduled_for);
        if (scheduledFor && scheduledFor > nowDate) continue; // slot not reached yet
        if (!job.artisanId || job.noResponseWarningSentAt) continue;
        const messagesSnap = await jobDoc.ref.collection('messages')
          .where('senderUid', '==', job.artisanId).limit(1).get();
        if (!messagesSnap.empty) continue;
        const deadline = job.noResponseDeadline?.toDate
          ? job.noResponseDeadline.toDate() : new Date(job.noResponseDeadline);
        await notify(job.artisanId, {
          type: 'no_response_warning',
          message: 'Reminder: payment is held for your job. Message the client within the hour or the job will be auto-refunded.',
          jobId: jobDoc.id, trade: job.trade,
          dedupeState: deadline.toISOString(),
        });
        await jobDoc.ref.update({ noResponseWarningSentAt: now(), updatedAt: now() });
        warned++;
      } catch (err: any) {
        Logger.error(`No-response warning failed for job ${jobDoc.id}: ${err.message}`);
        errors.push({ jobId: jobDoc.id, error: err.message });
      }
    }
    return { warned, errors };
  },

  /** Reminders + recurring generation/expiry. Each part isolated. */
  async runSchedulingTasks(nowDate: Date = new Date()) {
    const out: DocData = {};
    out.reminders = await Scheduling.sendJobReminders(nowDate)
      .catch((err: any) => ({ sent: 0, errors: [{ error: err.message }] }));
    out.recurring = await Scheduling.generateOccurrences(nowDate)
      .catch((err: any) => ({ generated: 0, skipped: 0, errors: [{ error: err.message }] }));
    out.expired = await Scheduling.expireUnpaidOccurrences(nowDate)
      .catch((err: any) => ({ expired: 0, errors: [{ error: err.message }] }));
    return out;
  },

  /** Quote rounds: expire past deadline, remind clients in last 2h. Idempotent. */
  async runQuoteTasks(nowDate: Date = new Date()) {
    return Quotes.runQuoteTasks(nowDate);
  },

  /** Catalogue bookings nobody accepted in time: expire + notify. Idempotent. */
  async runCatalogueTasks(nowDate: Date = new Date()) {
    return Catalogue.runCatalogueTasks(nowDate);
  },

  /**
   * Wallet/promo maintenance: expire due credit lots, and release expired
   * checkout holds/reservations so abandoned checkouts never trap funds or
   * promo slots. The pending payment is marked expired and the job returns
   * to unfunded (only if this checkout is still the job's current one).
   */
  async runWalletPromoTasks(nowDate: Date = new Date()) {
    const wallet = await WalletService.runWalletMaintenance(nowDate)
      .catch((err: any) => ({ expiredKobo: 0, usersExpired: 0, expiredReservationReferences: [], error: err.message }));
    const expiredHoldRefs = await PromoService.expiredHoldReferences(nowDate).catch(() => []);
    const references = [...new Set([...(wallet.expiredReservationReferences || []), ...expiredHoldRefs])];
    let released = 0;
    const errors: any[] = [];
    for (const reference of references) {
      try {
        const payRef = fb.db.collection('payments').doc(reference);
        const paySnap = await payRef.get();
        if (!paySnap.exists) continue;
        const payment = paySnap.data();
        if (payment.status !== 'pending' || payment.escrowStatus !== 'pending') continue;
        await WalletService.releaseReservation(reference, 'expired');
        await PromoService.releaseHold(reference, 'expired');
        await payRef.update({ status: 'expired', escrowStatus: 'expired', updatedAt: now() });
        const jobRef = fb.db.collection('jobs').doc(payment.jobId);
        const jobSnap = await jobRef.get();
        if (jobSnap.exists && jobSnap.data().paymentInitializationReference === reference
          && jobSnap.data().escrowStatus === 'pending') {
          await jobRef.update({ escrowStatus: 'unfunded', escrow_status: 'unfunded', updatedAt: now() });
        }
        released++;
      } catch (err: any) {
        errors.push({ reference, error: err.message });
      }
    }
    return {
      expired_credit_kobo: wallet.expiredKobo || 0,
      users_expired: wallet.usersExpired || 0,
      checkouts_released: released,
      errors,
    };
  },

  /**
   * Daily trust recompute for every artisan: promotions, demotions,
   * background-check expiry and tier-override expiry all apply here even
   * when no job/rating/dispute event fired.
   */
  async runTrustTasks(nowDate: Date = new Date()) {
    return require('./trust').recomputeAll({ nowDate });
  },

  /** Safety maintenance: delete expired job-scoped live locations. */
  async runSafetyTasks(nowDate: Date = new Date()) {
    return require('./safety').runSafetyTasks(nowDate);
  },

  /** Artiva Pro lifecycle: past-due grace + expiry transitions. Idempotent. */
  async runProTasks(nowDate: Date = new Date()) {
    return require('./artivaPro').runProTasks(nowDate);
  },

  /** Materials orders: expire unapproved/unpaid orders. Idempotent. */
  async runMaterialsTasks(nowDate: Date = new Date()) {
    return require('./materials').runMaterialsTasks(nowDate);
  },

  async runDailyMaintenance() {
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const snap = await fb.db.collection('analyticsEvents').where('timestamp', '<', cutoff).limit(200).get();
    if (!snap.empty) {
      const batch = fb.db.batch();
      snap.docs.forEach((doc: any) => batch.delete(doc.ref));
      await batch.commit();
      Logger.info(`Pruned ${snap.size} legacy analytics records.`);
    }
    return { pruned: snap.size };
  },

  /**
   * Firebase scheduled-function wiring lives in src/index.ts
   * (onSchedule every 5/15 minutes + daily). startSchedulers is kept as a
   * no-op for call-site compatibility; Cloud Functions has no long-lived
   * process to host node-cron.
   */
  startSchedulers(): void { /* scheduled functions own the cadence */ },
  stopSchedulers(): void { /* nothing to stop */ },
};

