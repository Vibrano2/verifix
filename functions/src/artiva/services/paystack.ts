/** Paystack client ported from Artiva backend services/paystack. */
import axios, { AxiosInstance } from 'axios';
import * as crypto from 'crypto';
import { ApiError } from '../errors';
import { Logger } from '../logger';

const PAYSTACK_BASE_URL = 'https://api.paystack.co';

function getSecretKey(): string { return process.env.PAYSTACK_SECRET_KEY || ''; }
function hasKey(): boolean { return Boolean(getSecretKey()); }

function requireKey(): string {
  const key = getSecretKey();
  if (!key) throw new ApiError(503, 'Payments are not configured on this server (PAYSTACK_SECRET_KEY missing).', 'PAYSTACK_NOT_CONFIGURED');
  return key;
}

function client(): AxiosInstance {
  return axios.create({
    baseURL: PAYSTACK_BASE_URL,
    headers: { Authorization: `Bearer ${requireKey()}`, 'Content-Type': 'application/json' },
    timeout: 15000,
  });
}

async function call(fn: (c: AxiosInstance) => Promise<any>, label: string): Promise<any> {
  try {
    const response = await fn(client());
    if (response.data && response.data.status === false) {
      throw new ApiError(400, response.data.message || `${label} failed`, 'PAYSTACK_ERROR');
    }
    return response.data;
  } catch (err: any) {
    if (err instanceof ApiError) throw err;
    Logger.error(`Paystack ${label} error: ${err.response?.data?.message || err.message}`);
    throw new ApiError(err.response?.status || 502, err.response?.data?.message || err.message || `${label} failed`, 'PAYSTACK_ERROR');
  }
}

export const PaystackService: Record<string, any> = {
  hasKey,

  async initializePayment({ email, amountInKobo, reference, metadata, callbackUrl, plan }: any) {
    const data = await call((c) => c.post('/transaction/initialize', {
      email, amount: Math.round(amountInKobo), reference, currency: 'NGN',
      metadata: metadata || {}, callback_url: callbackUrl || undefined,
      // Artiva Pro only: a Paystack plan code turns the checkout into an
      // auto-renewing subscription. Absent = one-period checkout.
      ...(plan ? { plan } : {}),
    }), 'initializePayment');
    return data.data;
  },

  async verifyTransaction(reference: any) {
    const data = await call((c) => c.get(`/transaction/verify/${encodeURIComponent(reference)}`), 'verifyTransaction');
    return data.data;
  },

  async listBanks() {
    const data = await call((c) => c.get('/bank', { params: { country: 'nigeria', currency: 'NGN', perPage: 100 } }), 'listBanks');
    return (data.data || []).map((b: any) => ({ name: b.name, code: b.code, slug: b.slug || null }));
  },

  async resolveAccount({ accountNumber, bankCode }: any) {
    const data = await call((c) => c.get('/bank/resolve', {
      params: { account_number: accountNumber, bank_code: bankCode },
    }), 'resolveAccount');
    return data.data; // { account_number, account_name, bank_id }
  },

  async createTransferRecipient({ type = 'nuban', name, accountNumber, bankCode }: any) {
    const data = await call((c) => c.post('/transferrecipient', {
      type, name, account_number: accountNumber, bank_code: bankCode, currency: 'NGN',
    }), 'createTransferRecipient');
    return data.data;
  },

  /** Deterministic reference makes retries idempotent at Paystack. */
  async initiateTransfer({ source = 'balance', amountInKobo, recipientCode, reason, reference }: any) {
    try {
      const data = await call((c) => c.post('/transfer', {
        source, amount: Math.round(amountInKobo), recipient: recipientCode,
        reason: reason || 'Artiva escrow payout', reference,
      }), 'initiateTransfer');
      return data.data;
    } catch (err: any) {
      // Same reference already used: a previous attempt reached Paystack. Verify instead of double-paying.
      if (reference && /reference/i.test(err.message) && /(duplicate|exist|already|used)/i.test(err.message)) {
        const existing = await PaystackService.verifyTransfer(reference).catch(() => null);
        if (existing && ['success', 'pending', 'processing'].includes(existing.status)) return existing;
      }
      throw err;
    }
  },

  async verifyTransfer(reference: any) {
    const data = await call((c) => c.get(`/transfer/verify/${encodeURIComponent(reference)}`), 'verifyTransfer');
    return data.data;
  },

  /** Paystack refunds have no caller-supplied idempotency reference; callers claim state first. */
  async refundTransaction({ reference, amountInKobo, merchantNote }: any) {
    const payload: Record<string, any> = { transaction: reference, merchant_note: merchantNote || 'Artiva escrow refund' };
    if (amountInKobo) payload.amount = Math.round(amountInKobo);
    return call((c) => c.post('/refund', payload), 'refundTransaction');
  },

  /** Disable a Paystack plan subscription (Artiva Pro auto-renewal). */
  async disableSubscription({ code, token }: any) {
    const data = await call((c) => c.post('/subscription/disable', { code, token }), 'disableSubscription');
    return data.data;
  },

  /** Always enforced; fail closed when the secret is missing. */
  verifyWebhookSignature(rawBody: any, signatureHeader: any) {
    const secret = getSecretKey();
    if (!secret || !signatureHeader || !rawBody) return false;
    const hash = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
    const a = Buffer.from(hash);
    const b = Buffer.from(String(signatureHeader));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  },
};

