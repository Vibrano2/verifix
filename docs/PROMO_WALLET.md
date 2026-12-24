# Artiva promo codes + wallet credits — money model

All amounts are integer **kobo** internally. Nothing here fakes a balance:
every wallet movement is an append-only `walletLedger` entry tied to a
credit lot, and displayed balances are derived from lots.

## Funding a job

Gross escrow obligation is always **jobValue + ₦500 platform fee**
(the legacy `amount` field on payments). The client funds it three ways:

```
cashDue (Paystack) = gross − promoDiscount − walletApplied   (>= 0)
```

- **Artisan payout math is unchanged** by funding source:
  `jobValue − 10% commission − proforma disbursed`.
- **Promo discount is platform-funded.** Platform revenue on settlement is
  `fee + commission − promoDiscount` (can go negative on a deep discount).
  Percent promos apply to the job value (not the fee); the discount is
  capped by the promo's max-discount and by the gross total.
- **Wallet credit** is a platform liability redeemed at checkout.
- Promo + wallet stack; combined they cannot exceed the gross total.
- **Zero-cash checkout** (wallet and/or promo cover everything) funds
  escrow immediately with no Paystack charge
  (`fundingSource: wallet | promo | wallet_promo`).

## Promo lifecycle

1. **Preview** (`POST /api/promos/validate`, `POST /api/wallet/checkout-preview`)
   validates terms and limits, claims nothing.
2. **Checkout init** places a time-boxed **hold** that counts toward
   per-user/total limits, so a checkout that has paid cannot lose its
   discount to a race. First-job-only promos also claim a per-user
   first-job slot.
3. **Payment confirmation** claims the **redemption** transactionally in
   the same Firestore transaction that marks escrow HELD (and debits the
   wallet reservation). Usage counters are exact; one promo per job.
4. Abandoned / superseded / expired checkouts release the hold
   (cron `POST /api/cron/wallet-promo`, default hold 24h,
   `CHECKOUT_HOLD_MINUTES`).

Promo fields (admin CRUD `/api/admin/promos`): code, percent-or-fixed,
max discount cap, min job value, optional trade restriction, first-job-only,
per-user limit, total limit, start/end window, active toggle. Codes are
immutable once created; limits cannot be lowered below current usage.

## Wallet lifecycle

- Credit is issued as **lots** with per-lot expiry (default 90 days,
  `WALLET_CREDIT_EXPIRY_DAYS`; admin grants may override). Sources:
  admin grant (reason required, audit-logged), referral reward, refund
  re-credit.
- Spending is **oldest-expiring first**.
- Checkout **reserves** specific lots; the debit lands only when payment
  confirms. Reservations release on abandonment/supersession/expiry, so
  concurrent checkouts cannot double-spend. A lot expiring while reserved
  is honoured for that reservation; the unreserved remainder expires.
- Expired remainders are swept by cron and by lazy expiry on wallet reads,
  each with an `expire` ledger entry.
- `GET /api/wallet/me` (balance, lots, expiry), `GET /api/wallet/me/history`
  (ledger). Admin grant: `POST /api/admin/wallet/grant`.

## Refunds

Refunds return **what the client actually paid**:

- cash portion → Paystack refund (exact kobo for mixed funding),
- wallet portion → re-credited to the wallet as a new lot with fresh
  expiry (idempotent; credited before the cash step so retries are safe),
- promo portion → **extinguished**, never paid as cash or wallet.

Dispute outcomes:

- **Refund**: entitlement = `gross − proforma disbursed − promo`,
  split wallet-first then cash.
- **Split**: client share of distributable is unchanged by promo (the
  platform absorbs the discount); wallet portion re-credited first,
  remainder cash.
- **Release**: artisan paid as usual; promo reduces platform revenue only.

## Referral rewards

`REFERRAL_REWARD_KOBO` is snapshotted when a referred client's first job
settles released/split:

- `> 0`: auto-credited to the referrer's wallet exactly once
  (`referralRewardStatus: credited`); a crash between qualification and
  credit is recovered on the next qualification check.
- `0` (default): tracking only (`tracking_only`), no amount promised in UI.

## Analytics

Admin analytics reports promo discounts (settled period, deducted from
platform revenue), wallet credits issued (grants + referral rewards),
redeemed, expired, refund re-credits, and **wallet liability outstanding**
(unexpired available lots + reserved). Payments CSV carries
promo/wallet/cash columns.
