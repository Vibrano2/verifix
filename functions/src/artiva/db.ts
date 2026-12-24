import * as admin from 'firebase-admin';

/**
 * Compatibility adapter between the ported Artiva feature layer and the
 * existing Verifix data model.
 *
 * Artiva services were written against collections `artisanProfiles`,
 * `privateArtisans` and `payments` with camelCase identity fields
 * (clientId/artisanId/jobId/escrowStatus/reference...). Verifix stores the
 * same records in `artisan_profiles`, `artisan_private` and `transactions`
 * with snake_case fields (client_uid/artisan_uid/job_id/escrow_status/
 * paystack_reference...).
 *
 * This adapter:
 *  - maps the three collection names,
 *  - translates where()/orderBy() field names camelCase -> snake_case so
 *    queries also match legacy Verifix documents,
 *  - normalizes document data on read by adding the camelCase aliases,
 *  - dual-writes alias keys on set/update so both code layers (and their
 *    queries) see consistent records.
 *
 * Everything else (new feature collections) passes through unchanged.
 */

export type DocData = Record<string, any>;

const COLLECTION_MAP: Record<string, string> = {
  artisanProfiles: 'artisan_profiles',
  privateArtisans: 'artisan_private',
  payments: 'transactions',
  analyticsEvents: 'analytics_events',
};

// [camelCase (Artiva), snake_case (Verifix)] pairs kept in sync.
const FIELD_ALIASES: Array<[string, string]> = [
  ['clientId', 'client_uid'],
  ['artisanId', 'artisan_uid'],
  ['jobId', 'job_id'],
  ['matchId', 'match_id'],
  ['escrowStatus', 'escrow_status'],
  ['createdAt', 'created_at'],
  ['updatedAt', 'updated_at'],
  ['completedAt', 'completed_at'],
  ['isVerified', 'is_verified'],
  ['isAvailable', 'is_available'],
  ['verificationStatus', 'verification_status'],
  ['completedJobs', 'completed_jobs'],
  ['hourlyRate', 'hourly_rate'],
  ['experienceYears', 'experience_years'],
  ['firstName', 'first_name'],
  ['lastName', 'last_name'],
  ['avatarUrl', 'avatar_url'],
  ['workPhotos', 'work_photos'],
  ['reputationScore', 'reputation_score'],
  ['priorityScore', 'priority_score'],
  ['scheduledFor', 'scheduled_for'],
  ['tradeNeeded', 'trade_needed'],
  ['payoutStatus', 'payout_status'],
  ['recipientUid', 'recipient_uid'],
  ['senderUid', 'sender_uid'],
  ['paystackRecipientCode', 'paystack_recipient_code'],
  ['idDocumentPath', 'id_document_path'],
  ['bankDetails', 'bank_details'],
  ['accountNumber', 'account_number'],
  ['accountName', 'account_name'],
  ['bankCode', 'bank_code'],
];

const CAMEL_TO_SNAKE = new Map(FIELD_ALIASES);

export function mapCollection(name: string): string {
  return COLLECTION_MAP[name] || name;
}

function translateField(field: string): string {
  return CAMEL_TO_SNAKE.get(field) || field;
}

/** Add alias keys in both directions; never overwrite an explicit value. */
export function withAliases(collection: string, data: DocData | undefined, forWrite = false): DocData | undefined {
  if (!data || typeof data !== 'object') return data;
  const out: DocData = { ...data };
  for (const [camel, snake] of FIELD_ALIASES) {
    if (out[camel] === undefined && out[snake] !== undefined) out[camel] = out[snake];
    if (out[snake] === undefined && out[camel] !== undefined) out[snake] = out[camel];
  }
  if (collection === 'transactions') {
    if (out.reference === undefined && out.paystack_reference !== undefined) {
      out.reference = out.paystack_reference;
    }
    if (out.paystack_reference === undefined && out.reference !== undefined) {
      out.paystack_reference = out.reference;
    }
    // Artiva payment.amount is the gross naira total; Verifix nests amounts.
    if (out.amount === undefined && out.amounts?.total_charged !== undefined) {
      out.amount = out.amounts.total_charged;
    }
    if (out.jobValue === undefined && out.amounts?.job_value !== undefined) {
      out.jobValue = out.amounts.job_value;
    }
    if (out.amounts === undefined && out.jobValue !== undefined) {
      const jobValue = Number(out.jobValue);
      const fee = Number(out.platformFee ?? 500);
      out.amounts = {
        job_value: jobValue,
        platform_match_fee: fee,
        total_charged: Number(out.amount ?? jobValue + fee),
        artisan_net_labor: Number(out.artisanLabor ?? (jobValue - Number(out.commission ?? jobValue * Number(out.commissionPercent ?? 10) / 100))),
      };
    }
    if (out.type === undefined) out.type = 'escrow';
    // Legacy Verifix escrow docs use status 'held'; Artiva checks 'paid'.
    // Derive on read only so legacy writers keep their own vocabulary.
    if (!forWrite && out.status === 'held' && ['HELD', 'DISBURSED_PARTIAL'].includes(out.escrow_status)) {
      out.status = 'paid';
    }
  }
  if (collection === 'artisan_private') {
    // Verifix: bank_details {account_number, bank_code} + top-level
    // paystack_recipient_code. Artiva: bankDetails {accountNumber, bankCode,
    // recipientCode}. Normalize both ways.
    const snake = (out.bank_details && typeof out.bank_details === 'object') ? out.bank_details : {};
    const camel = (out.bankDetails && typeof out.bankDetails === 'object') ? out.bankDetails : {};
    const accountNumber = camel.accountNumber ?? snake.account_number;
    const bankCode = camel.bankCode ?? snake.bank_code;
    const recipientCode = camel.recipientCode ?? snake.recipient_code
      ?? out.paystack_recipient_code ?? out.paystackRecipientCode;
    if (accountNumber !== undefined || bankCode !== undefined || recipientCode !== undefined) {
      out.bankDetails = {
        ...camel,
        ...(accountNumber !== undefined ? { accountNumber } : {}),
        ...(bankCode !== undefined ? { bankCode } : {}),
        ...(recipientCode !== undefined ? { recipientCode } : {}),
      };
      out.bank_details = {
        ...snake,
        ...(accountNumber !== undefined ? { account_number: accountNumber } : {}),
        ...(bankCode !== undefined ? { bank_code: bankCode } : {}),
        ...(recipientCode !== undefined ? { recipient_code: recipientCode } : {}),
      };
      if (recipientCode !== undefined) {
        out.paystack_recipient_code = recipientCode;
        out.paystackRecipientCode = recipientCode;
      }
    }
  }
  if (collection === 'jobs') {
    // Artiva uses artisanId; Verifix uses assigned/matched artisan uid.
    const artisan = out.artisanId ?? out.assigned_artisan_uid ?? out.matched_artisan_uid;
    if (artisan !== undefined) {
      if (out.artisanId === undefined) out.artisanId = artisan;
      if (out.artisan_uid === undefined) out.artisan_uid = artisan;
      if (out.assigned_artisan_uid === undefined) out.assigned_artisan_uid = artisan;
      if (out.matched_artisan_uid === undefined) out.matched_artisan_uid = artisan;
    }
    if (out.trade === undefined && out.trade_needed !== undefined) out.trade = out.trade_needed;
    if (out.trade_needed === undefined && out.trade !== undefined) out.trade_needed = out.trade;
    if (out.budget === undefined && out.job_value !== undefined) out.budget = out.job_value;
    if (out.job_value === undefined && out.budget !== undefined) out.job_value = out.budget;
  }
  return out;
}

class DocRefWrapper {
  constructor(
    private inner: any,
    public readonly collectionName: string
  ) {}

  get id(): string { return this.inner.id; }
  get path(): string { return this.inner.path; }
  get parent(): any { return wrapCollection(this.inner.parent, this.collectionName); }
  get firestore(): any { return this.inner.firestore; }
  /** Escape hatch for code that must hand the raw ref to firebase-admin. */
  get raw(): any { return this.inner; }

  collection(name: string): any {
    return wrapCollection(this.inner.collection(mapCollection(name)), mapCollection(name));
  }

  async get(): Promise<any> {
    const snap = await this.inner.get();
    if (!snap.exists && this.collectionName === 'transactions' && this.inner.parent?.where) {
      // Legacy Verifix transactions have random doc ids; Artiva addresses
      // payments by Paystack reference. Resolve via the reference field.
      try {
        const query = await this.inner.parent
          .where('paystack_reference', '==', this.inner.id).limit(1).get();
        if (!query.empty) return wrapDocSnapshot(query.docs[0], this.collectionName);
      } catch { /* fall through to the missing snapshot */ }
    }
    return wrapDocSnapshot(snap, this.collectionName);
  }

  async set(data: DocData, options?: any): Promise<any> {
    return this.inner.set(withAliases(this.collectionName, data, true), options);
  }

  async update(data: DocData): Promise<any> {
    return this.inner.update(withAliases(this.collectionName, data, true));
  }

  async delete(): Promise<any> { return this.inner.delete(); }
  async create(data: DocData): Promise<any> {
    return this.inner.create(withAliases(this.collectionName, data, true));
  }
}

function wrapDocSnapshot(snap: any, collectionName: string): any {
  if (!snap) return snap;
  return {
    id: snap.id,
    exists: snap.exists,
    ref: new DocRefWrapper(snap.ref, collectionName),
    data: () => withAliases(collectionName, snap.data()),
    get: (field: string) => {
      const data = withAliases(collectionName, snap.data()) || {};
      return data[field];
    },
  };
}

function wrapQuerySnapshot(snap: any, collectionName: string): any {
  const docs = (snap.docs || []).map((d: any) => wrapDocSnapshot(d, collectionName));
  return {
    docs,
    empty: snap.empty,
    size: snap.size,
    forEach: (fn: (doc: any) => void) => docs.forEach(fn),
  };
}

class QueryWrapper {
  constructor(
    private inner: any,
    public readonly collectionName: string
  ) {}

  where(field: string, op: string, value: any): QueryWrapper {
    const translated = this.collectionName === 'transactions' && field === 'reference'
      ? 'paystack_reference'
      : translateField(field);
    return new QueryWrapper(this.inner.where(translated, op, value), this.collectionName);
  }

  orderBy(field: string, direction?: string): QueryWrapper {
    return new QueryWrapper(this.inner.orderBy(translateField(field), direction), this.collectionName);
  }

  limit(n: number): QueryWrapper {
    return new QueryWrapper(this.inner.limit(n), this.collectionName);
  }

  offset(n: number): QueryWrapper {
    return new QueryWrapper(this.inner.offset(n), this.collectionName);
  }

  startAfter(...values: any[]): QueryWrapper {
    const mapped = values.map(v =>
      v && typeof v === 'object' && v.ref instanceof DocRefWrapper ? v.ref.raw : v);
    return new QueryWrapper(this.inner.startAfter(...mapped), this.collectionName);
  }

  async get(): Promise<any> {
    return wrapQuerySnapshot(await this.inner.get(), this.collectionName);
  }
}

function wrapCollection(inner: any, collectionName: string): any {
  const query = new QueryWrapper(inner, collectionName);
  return {
    doc: (id?: string) => new DocRefWrapper(id ? inner.doc(id) : inner.doc(), collectionName),
    add: async (data: DocData) => {
      const ref = await inner.add(withAliases(collectionName, data, true));
      return new DocRefWrapper(ref, collectionName);
    },
    where: query.where.bind(query),
    orderBy: query.orderBy.bind(query),
    limit: query.limit.bind(query),
    offset: query.offset.bind(query),
    startAfter: query.startAfter.bind(query),
    get: query.get.bind(query),
  };
}

function unwrapRef(ref: any): any {
  return ref instanceof DocRefWrapper ? ref.raw : ref;
}

function refCollection(ref: any): string {
  if (ref instanceof DocRefWrapper) return ref.collectionName;
  const parts = String(ref?.path || '').split('/');
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

function wrapTransaction(tx: any): any {
  return {
    get: async (refOrQuery: any) => {
      if (refOrQuery instanceof QueryWrapper) {
        const snap = await tx.get((refOrQuery as any).inner);
        return wrapQuerySnapshot(snap, refOrQuery.collectionName);
      }
      const snap = await tx.get(unwrapRef(refOrQuery));
      return wrapDocSnapshot(snap, refCollection(refOrQuery));
    },
    set: (ref: any, data: DocData, options?: any) =>
      tx.set(unwrapRef(ref), withAliases(refCollection(ref), data, true), options),
    update: (ref: any, data: DocData) =>
      tx.update(unwrapRef(ref), withAliases(refCollection(ref), data, true)),
    delete: (ref: any) => tx.delete(unwrapRef(ref)),
    create: (ref: any, data: DocData) =>
      tx.create(unwrapRef(ref), withAliases(refCollection(ref), data, true)),
  };
}

function wrapBatch(batch: any): any {
  const wrapped = {
    set: (ref: any, data: DocData, options?: any) => {
      batch.set(unwrapRef(ref), withAliases(refCollection(ref), data, true), options);
      return wrapped;
    },
    update: (ref: any, data: DocData) => {
      batch.update(unwrapRef(ref), withAliases(refCollection(ref), data, true));
      return wrapped;
    },
    delete: (ref: any) => { batch.delete(unwrapRef(ref)); return wrapped; },
    commit: () => batch.commit(),
  };
  return wrapped;
}

export interface FirebaseOverride {
  db?: any;
  auth?: any;
  FieldValue?: any;
  Timestamp?: any;
}

let testOverride: FirebaseOverride | null = null;

/**
 * fb facade used by the ported Artiva services (same shape as the original
 * backend/src/config/firebase.js exports).
 */
export const fb = {
  get db(): any {
    const raw = testOverride?.db || admin.firestore();
    return {
      collection: (name: string) => {
        const mapped = mapCollection(name);
        return wrapCollection(raw.collection(mapped), mapped);
      },
      runTransaction: (fn: (tx: any) => Promise<any>) =>
        raw.runTransaction((tx: any) => fn(wrapTransaction(tx))),
      batch: () => wrapBatch(raw.batch()),
      /** Raw Firestore for the few call sites that need admin types. */
      raw,
    };
  },
  get auth(): any {
    return testOverride?.auth || admin.auth();
  },
  get FieldValue(): any {
    return testOverride?.FieldValue || admin.firestore.FieldValue;
  },
  get Timestamp(): any {
    return testOverride?.Timestamp || admin.firestore.Timestamp;
  },
  admin,
  isConfigured: (): boolean => Boolean(testOverride || admin.apps.length),
  _setForTests(override: FirebaseOverride | null): void {
    testOverride = override;
  },
};

export default fb;
