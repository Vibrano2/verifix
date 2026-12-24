# Artiva guarantee fund

A per-job levy-funded guarantee for eligible client losses (damage,
incomplete work, theft, other) on completed jobs. **It is OFF by default
and promises nothing until the owner enables it.**

## Owner switch (env)

| Env | Default | Meaning |
|---|---|---|
| `GUARANTEE_LEVY_PERCENT` | `0` (OFF) | Levy as a percent of job value. `0`/unset = no levy line at checkout, no coverage promised, no claim eligibility. |
| `GUARANTEE_CAP_KOBO` | `5000000` (₦50,000) | Max claim payout per job (integer kobo), applied only once the levy is enabled. Review before enabling. |
| `GUARANTEE_CLAIM_WINDOW_DAYS` | `30` | Days after job completion in which a claim may be opened, applied only once the levy is enabled. Review before enabling. |

A set-but-invalid value (non-numeric, negative percent, non-integer or
non-positive cap/window, percent over 100) fails closed: the guarantee is
inactive rather than silently defaulting to terms the owner did not set.

Before enabling: set the percent, review the cap and window defaults
above, submit the `artiva_guarantee_claim_update` WhatsApp template for
Meta approval (docs/WHATSAPP_TEMPLATES.md), and make sure the fund can
cover early claims — the first payouts may exceed early levies, which the
payout guard will block until the fund is topped up (admin adjustment) or
an explicit override with reason is recorded. Consider legal/insurance
review: this is a platform guarantee fund, not an insurance product, and
the public copy says so by describing exactly what is covered.

## Funding decision: client line item

When active, the levy is an **explicit client line item** at checkout:
job value + ₦500 platform fee + guarantee levy. It is shown in the
checkout breakdown and on the receipt. It is **not** deducted from the
platform fee/commission and never reduces the artisan payout (artisan
still receives job value − snapshotted commission − proforma disbursed).

- Levy = `round(jobValueKobo × percent / 100)`, integer kobo. A levy that
  rounds to 0 kobo (tiny job/percent) buys no coverage for that job.
- Percent/cap/window/levy are **snapshotted onto the payment at checkout
  initialization** (the amount actually charged). Later env changes never
  alter a paid job's terms, cap, or claim window.
- The levy is credited to the fund ledger when escrow funding confirms
  (HELD), in full regardless of funding mix (cash/wallet/promo; a promo
  discount remains platform-funded as before).
- Promo codes and wallet credit can fund the levy portion like the rest
  of the gross total.

## Refunds and settlement

- **Full job refund** (admin refund or dispute refund): the levy is
  refunded to the client with the rest of what they paid **if no
  guarantee claim has been made on the job**; the fund ledger records a
  `levy_refund` reversal. If a claim exists, the levy stays in the fund.
- **Release / dispute split**: the levy stays in the fund. The job is
  completed and claimable within its snapshotted window. On a split, an
  admin deciding a later claim should consider amounts already returned
  through the dispute (double recovery is an exclusion).

## Fund ledger

`guaranteeFundLedger` is append-only. Entry types: `levy_in` (+),
`levy_refund` (−), `claim_payout` (−), `admin_adjustment` (±, reason
required). The balance is always derived by summing signed kobo — never
stored. Levy credits/reversals and claim payouts use deterministic entry
ids, so replays and retries cannot double-post.

A claim payout may not exceed the derived balance unless the admin passes
`override: true` with an `override_reason`; the override is recorded on
the claim and the ledger entry and the balance may go negative (shown
honestly on the dashboard). Top-ups/corrections are admin adjustments
with a reason.

## Claims

- Client-only, only for jobs whose payment snapshot carries a paid levy
  > 0, after completion **and** escrow settlement
  (`RELEASED`/`SPLIT_SETTLED`; while funds are held, use a dispute), and
  within the snapshotted window from completion.
- Categories: `damage`, `incomplete`, `theft`, `other`. Description
  (≥10 chars) and at least one private evidence photo are required.
- Claimed amount (integer kobo) must be ≤ the snapshotted cap and ≤ the
  job value. Cumulative approved/paid amounts across claims on one job
  may not exceed the cap.
- One open claim per job (`open`/`under_review`/`approved`/
  `partially_approved`); the job carries the lock.
- The artisan is notified and can respond with evidence; the client can
  add a response too. Evidence files are private (participants/admin or
  short-lived signed links only).
- Admin (never a party to the job) reviews, then approves in full,
  approves partially (amount < claimed), or rejects — always with a
  reason and an audit timeline entry. Approval records the amount only;
  no money moves automatically.
- Payout is recorded honestly by the admin: `manual_transfer` (reference
  + date of a transfer the admin actually made; the system sends nothing)
  or `wallet_credit` (granted to the client's Artiva wallet in-app,
  idempotent per claim). The fund-balance guard above applies.
- States: `open → under_review → approved | partially_approved → paid`,
  plus `rejected` and client `withdrawn`. Every transition is on the
  claim timeline and notifies both parties in-app, plus WhatsApp
  `artiva_guarantee_claim_update` when configured/approved.

## Public page honesty

`GET /api/guarantee/public` and the `/guarantee` page claim coverage
**only** when the levy is active, showing the actual levy percent, cap,
window, and exclusions. When off, the page says the guarantee is not
currently active and no coverage is promised (escrow protection is
described separately). Jobs without a levy line on their receipt never
have guarantee coverage, even if the fund is enabled later.

## Admin

Guarantee screen (admin dashboard): fund balance, levies in, levy
refunds, claims paid, adjustments, open-claim liability (approved-unpaid
at approved amount, undecided at claimed amount), claim rate (claims per
levy-paid job), claims queue with decide/payout actions, ledger view,
and fund adjustments. The same figures are in admin analytics under
`kpis.guarantee`, and open claims appear in the ops queues. Guarantee
levies are **not** platform revenue in analytics.

## API

- `GET /api/guarantee/public` — public state (no auth)
- `GET /api/guarantee/eligibility/:jobId` — client eligibility + reasons
- `POST /api/guarantee/evidence/:jobId` — private evidence upload
- `POST /api/guarantee/claims` · `GET /api/guarantee/claims` ·
  `GET /api/guarantee/claims/job/:jobId` · `GET /api/guarantee/claims/:id`
- `POST /api/guarantee/claims/:id/respond` · `.../withdraw`
- `GET /api/guarantee/admin/dashboard` ·
  `POST /api/guarantee/admin/claims/:id/review|decide|payout` ·
  `POST /api/guarantee/admin/adjust`
