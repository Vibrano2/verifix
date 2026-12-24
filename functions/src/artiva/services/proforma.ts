/** Proforma disbursement ported from Artiva backend services/proforma. */
import { fb, DocData } from '../db';
import { PaystackService } from './paystack';
import { EscrowService } from './escrow';
import { ApiError } from '../errors';
import { Logger } from '../logger';
import { round2, notify, requirePositiveAmount } from '../helpers';
import { assertNoMaterialsConflict } from './materials';

const now = () => fb.FieldValue.serverTimestamp();

export const ProformaService: Record<string, any> = {
  async submit({ artisanUid, isAdmin, body }: any) {
    const jobId = body.job_id || body.jobId;
    const supplierName = String(body.supplier_name || body.supplierName || '').trim();
    const invoicePath = body.invoice_document_path || body.invoiceUrl || body.invoice_url;
    if (!jobId) throw new ApiError(400, 'job_id is required');
    if (!supplierName) throw new ApiError(400, 'supplier_name is required');
    const totalAmount = requirePositiveAmount(body.total_amount ?? body.totalAmount, 'total_amount');
    if (!invoicePath || typeof invoicePath !== 'string' || !/^uploads\/proforma\/[a-f0-9]+\.(jpg|png|webp|pdf)$/.test(invoicePath)) {
      throw new ApiError(400, 'Upload a valid proforma document first (POST /api/proforma/upload/:jobId).', 'INVOICE_REQUIRED');
    }
    let items: any[] = [];
    if (body.items !== undefined) {
      if (!Array.isArray(body.items)) throw new ApiError(400, 'items must be an array');
      items = body.items.slice(0, 100).map((item: any) => ({
        name: String(item?.name || item?.description || '').slice(0, 200),
        quantity: Number(item?.quantity ?? 1),
        amount: Number(item?.amount ?? item?.price ?? 0),
      }));
      if (items.some((i: any) => !Number.isFinite(i.quantity) || !Number.isFinite(i.amount) || i.amount < 0)) {
        throw new ApiError(400, 'items contain invalid quantities or amounts');
      }
    }
    const materialsCost = body.materials_cost !== undefined ? requirePositiveAmount(body.materials_cost, 'materials_cost') : null;

    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    if (job.artisanId !== artisanUid && !isAdmin) {
      throw new ApiError(403, 'Only the assigned artisan can submit proforma invoices for this job.', 'PERMISSION_DENIED');
    }
    if (['completed', 'refunded', 'cancelled'].includes(job.status)) {
      throw new ApiError(409, `Job is ${job.status}; proformas can no longer be submitted.`, 'JOB_CLOSED');
    }
    // One materials path per job: a materials order (active or paid) blocks
    // the proforma path so the same materials are never paid for twice.
    await assertNoMaterialsConflict(jobId);
    const jobValue = Number(job.locked_job_value ?? job.budget ?? job.job_value ?? 0);
    if (jobValue > 0 && totalAmount > jobValue) {
      throw new ApiError(400, 'Proforma amount exceeds the job value held in escrow.', 'AMOUNT_EXCEEDS_ESCROW');
    }

    // The invoice must be an upload this artisan made for this job.
    const uploadSnap = await fb.db.collection('uploads').where('path', '==', invoicePath).limit(1).get();
    if (uploadSnap.empty) throw new ApiError(400, 'Invoice document not found. Upload it first.', 'INVOICE_NOT_FOUND');
    const upload = uploadSnap.docs[0].data();
    if (upload.jobId !== jobId || (upload.uid !== artisanUid && !isAdmin)) {
      throw new ApiError(403, 'This invoice document does not belong to this job.', 'PERMISSION_DENIED');
    }

    const supplierAccount = body.supplier_account || body.supplierAccount || {};
    const data: DocData = {
      jobId, job_id: jobId,
      artisanId: artisanUid, artisan_uid: artisanUid,
      supplier_name: supplierName,
      total_amount: totalAmount,
      materials_cost: materialsCost,
      items,
      invoice_document_path: invoicePath,
      supplierAccount: {
        accountNumber: String(supplierAccount.account_number || supplierAccount.accountNumber || ''),
        bankCode: String(supplierAccount.bank_code || supplierAccount.bankCode || ''),
        accountName: String(supplierAccount.account_name || supplierAccount.accountName || ''),
      },
      status: 'pending', payoutStatus: 'pending',
      createdAt: now(), updatedAt: now(),
    };
    const docRef = await fb.db.collection('proformas').add(data);
    if (process.env.ADMIN_UID) {
      await notify(process.env.ADMIN_UID, {
        type: 'proforma_submitted',
        message: `New proforma invoice submitted for ₦${totalAmount} on job ${jobId}.`,
        jobId, extra: { proformaId: docRef.id },
      }).catch(() => {});
    }
    Logger.info(`Proforma submitted: ${docRef.id} for job ${jobId} (₦${totalAmount})`);
    return { id: docRef.id, ...data };
  },

  /**
   * Approve + disburse. Transactional claim pending→processing, cumulative cap
   * against escrow available for disbursement (jobValue − commission; the ₦500
   * fee and commission are never disbursable), deterministic transfer reference.
   * Transfer failure returns the proforma to pending — never marked paid.
   */
  async approve(id: string, { supplierRecipientCode, notes, adminUid }: any) {
    const proformaRef = fb.db.collection('proformas').doc(id);
    const snap0 = await proformaRef.get();
    if (!snap0.exists) throw new ApiError(404, 'Proforma invoice not found', 'PROFORMA_NOT_FOUND');
    const jobId = snap0.data().jobId;
    const jobSnap = await fb.db.collection('jobs').doc(jobId).get();
    if (!jobSnap.exists) throw new ApiError(404, 'Job not found', 'JOB_NOT_FOUND');
    const job = jobSnap.data();
    // Defense in depth: never disburse a proforma on a job whose materials
    // were paid through a materials order (separate escrow).
    await assertNoMaterialsConflict(jobId);
    if (!job.paymentReference) throw new ApiError(409, 'Job has no escrow payment; proforma cannot be disbursed.', 'ESCROW_NOT_HELD');
    const payRef = fb.db.collection('payments').doc(job.paymentReference);
    const paySnap0 = await payRef.get();
    if (!paySnap0.exists) throw new ApiError(404, 'Payment document not found', 'PAYMENT_NOT_FOUND');
    const disbursedBefore = await EscrowService.proformaDisbursed(jobId, paySnap0.data());

    const jobRef = fb.db.collection('jobs').doc(jobId);
    let claim: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const [pSnap, paySnap, jobSnapTx] = await Promise.all([tx.get(proformaRef), tx.get(payRef), tx.get(jobRef)]);
      const p = pSnap.data(); const payment = paySnap.data();
      if (jobSnapTx.data()?.openDisputeId) {
        throw new ApiError(409, 'Funds are frozen by an open dispute; proforma disbursement is blocked until it is resolved.', 'DISPUTE_FROZEN');
      }
      if (p.status === 'approved' && p.payoutStatus === 'disbursed') { claim = { alreadyApproved: true, proforma: p }; return; }
      if (!['pending', 'processing'].includes(p.status)) {
        throw new ApiError(409, `Proforma is ${p.status}; it cannot be approved.`, 'PROFORMA_NOT_PENDING');
      }
      if (payment.status !== 'paid' || !EscrowService.HELD_STATES.includes(payment.escrowStatus)) {
        throw new ApiError(409, `Escrow is ${payment.escrowStatus}; proforma cannot be disbursed.`, 'ESCROW_NOT_HELD');
      }
      const breakdown = EscrowService.breakdownForPayment(payment); // snapshotted commission
      const alreadyCounted = p.countedInEscrow ? Number(p.total_amount) : 0;
      const cumulative = round2(disbursedBefore - alreadyCounted + Number(p.total_amount));
      if (cumulative > breakdown.artisanLabor) {
        throw new ApiError(409, `Cumulative proforma disbursement ₦${cumulative} exceeds escrow available for disbursement ₦${breakdown.artisanLabor}.`, 'PROFORMA_CAP_EXCEEDED');
      }
      tx.update(proformaRef, { status: 'processing', payoutStatus: 'processing', approvedBy: adminUid || null, approvalNotes: notes || null, updatedAt: now() });
      tx.update(payRef, { disbursementInFlight: id, updatedAt: now() });
      claim = { proforma: p, payment };
    });
    if (claim.alreadyApproved) return { id, status: 'approved', payoutStatus: 'disbursed', alreadyApproved: true };

    const p = claim.proforma;
    try {
      let recipientCode = (supplierRecipientCode || '').trim() || p.supplierRecipientCode || '';
      if (!recipientCode) {
        const acct = p.supplierAccount || {};
        if (!acct.accountNumber || !acct.bankCode) {
          throw new ApiError(400, 'Supplier payout account is required: provide supplier_recipient_code or supplier bank details on the proforma.', 'SUPPLIER_ACCOUNT_REQUIRED');
        }
        const resolved = await PaystackService.resolveAccount({ accountNumber: acct.accountNumber, bankCode: acct.bankCode });
        const recipient = await PaystackService.createTransferRecipient({
          name: resolved.account_name, accountNumber: acct.accountNumber, bankCode: acct.bankCode,
        });
        recipientCode = recipient.recipient_code;
      }
      const transfer = await PaystackService.initiateTransfer({
        amountInKobo: Math.round(Number(p.total_amount) * 100),
        recipientCode,
        reason: `Artiva supplier disbursement for job ${jobId}`,
        reference: `proforma_${id}`,
      });

      await fb.db.runTransaction(async (tx: any) => {
        const [pSnap, paySnap] = await Promise.all([tx.get(proformaRef), tx.get(payRef)]);
        const current = pSnap.data();
        const payment = paySnap.data();
        const base = typeof payment.proformaDisbursedTotal === 'number' ? payment.proformaDisbursedTotal : disbursedBefore;
        tx.update(proformaRef, {
          status: 'approved', payoutStatus: 'disbursed', countedInEscrow: true,
          supplierRecipientCode: recipientCode,
          transferDetails: { status: transfer.status, transfer_code: transfer.transfer_code || null, reference: `proforma_${id}` },
          approvedAt: now(), updatedAt: now(),
        });
        tx.update(payRef, {
          disbursementInFlight: fb.FieldValue.delete(),
          ...(current.countedInEscrow ? {} : { proformaDisbursedTotal: round2(base + Number(p.total_amount)) }),
          updatedAt: now(),
        });
      });
    } catch (err: any) {
      await fb.db.runTransaction(async (tx: any) => {
        const pSnap = await tx.get(proformaRef);
        if (pSnap.data().status === 'processing') {
          tx.update(proformaRef, { status: 'pending', payoutStatus: 'pending', lastApprovalError: err.message, updatedAt: now() });
          tx.update(payRef, { disbursementInFlight: fb.FieldValue.delete(), updatedAt: now() });
        }
      }).catch(() => {});
      throw err;
    }

    await notify(p.artisanId, {
      type: 'proforma_approved',
      message: `Your proforma invoice for ₦${p.total_amount} was approved and paid to ${p.supplier_name}.`,
      jobId, amount: p.total_amount, supplier: p.supplier_name,
      extra: { proformaId: id },
    }).catch(() => {});
    Logger.info(`Proforma ${id} approved and disbursed (₦${p.total_amount})`);
    return { id, status: 'approved', payoutStatus: 'disbursed' };
  },

  async reject(id: string, reason: any) {
    const proformaRef = fb.db.collection('proformas').doc(id);
    let proforma: any = null;
    await fb.db.runTransaction(async (tx: any) => {
      const snap = await tx.get(proformaRef);
      if (!snap.exists) throw new ApiError(404, 'Proforma invoice not found', 'PROFORMA_NOT_FOUND');
      proforma = snap.data();
      if (proforma.status !== 'pending') {
        throw new ApiError(409, `Proforma is ${proforma.status}; it cannot be rejected.`, 'PROFORMA_NOT_PENDING');
      }
      tx.update(proformaRef, { status: 'rejected', payoutStatus: 'rejected', rejectionReason: reason || 'Rejected by admin', updatedAt: now() });
    });
    await notify(proforma.artisanId, {
      type: 'proforma_rejected',
      message: `Proforma invoice for ${proforma.supplier_name} was rejected: ${reason || 'Rejected by admin'}`,
      jobId: proforma.jobId, supplier: proforma.supplier_name,
      extra: { proformaId: id },
    }).catch(() => {});
    return { id, status: 'rejected' };
  },
};

