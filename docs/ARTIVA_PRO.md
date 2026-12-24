# Artiva Pro — artisan subscriptions

Artiva Pro is a paid plan for artisans. Free remains the default for
everyone; Pro adds benefits while the subscription is active or in its
past-due grace period. Downgrading (expiry, cancellation taking effect,
or an admin revoke) only changes plan status — **it never deletes** the
artisan's profile, jobs, quotes, catalogue opt-ins, ratings or history.

## Pricing is an owner decision (no default)

There is deliberately **no default price**. Until the owner sets one,
subscribing is unavailable and the product says so honestly:

- `GET /api/pro/state` always answers and reports
  `subscribe_enabled: false`, `price_kobo: null` and an
  `unavailable_reason` (`price_not_set` or `paystack_not_configured`).
- The artisan Pro screen shows "not yet available" copy and no enabled
  subscribe button. No placeholder price is displayed as if it were real.
- `POST /api/pro/checkout` returns **503 `PRO_NOT_CONFIGURED`**.

To launch: set `ARTIVA_PRO_PRICE_KOBO` to a positive integer kobo amount
(e.g. `500000` = ₦5,000 per period — an example, not a decision) and make
sure `PAYSTACK_SECRET_KEY` is configured. Both are required.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `ARTIVA_PRO_PRICE_KOBO` | unset (unavailable) | **Owner decision.** Price per period, integer kobo. |
| `ARTIVA_PRO_COMMISSION_PERCENT` | `7` | Commission % while Pro is entitled. Free stays 10%. Values above 10 are rejected (fall back to 7) — a "discount" must not become a surcharge. |
| `ARTIVA_PRO_PERIOD_DAYS` | `30` | Days per paid/granted period. |
| `ARTIVA_PRO_GRACE_DAYS` | `7` | Past-due grace days; benefits continue through grace. |
| `ARTIVA_PRO_RANKING_BOOST` | `0.05` | Matching score boost (0..1 scale, max 0.10). |
| `ARTIVA_PRO_EXTRA_INVITES` | `2` | Extra quote/catalogue invite slots beyond the base cap, fillable only by Pro artisans. |
| `ARTIVA_PRO_PAYSTACK_PLAN_CODE` | unset | Optional Paystack plan code for auto-renewal (below). |

## Paystack setup

1. Configure `PAYSTACK_SECRET_KEY` as for escrow payments.
2. Point the Paystack webhook at **`POST /api/payments/webhook`** (the
   existing canonical webhook). Pro charges and subscription lifecycle
   events are routed to the Pro service there; signature verification is
   always enforced and fails closed without the secret. Identical webhook
   replays are deduped, and applying a payment is idempotent per
   reference, so a replay can never double-extend a period.
3. Checkout: `POST /api/pro/checkout` initializes a Paystack transaction
   for the configured price (reference `artiva_pro_*`, metadata
   `type: artiva_pro`) and returns the authorization URL. The artisan
   returns to `FRONTEND_URL/?pro_reference=…`, which verifies server-side
   (`GET /api/pro/verify/:reference`, own-only). A subscription only
   activates/extends after Paystack verification or a verified webhook —
   never from the browser's word.
4. **Auto-renewal (optional):** create a plan in the Paystack dashboard at
   the same price/interval and set `ARTIVA_PRO_PAYSTACK_PLAN_CODE`.
   Checkout then carries the plan; `subscription.create`,
   `invoice.payment_failed`, `subscription.not_renew` and
   `subscription.disable` webhooks drive the lifecycle, and cancelling
   disables auto-renewal at Paystack first (if that call fails, nothing
   is marked cancelled and the error is surfaced). Without a plan code,
   Pro is one period at a time and the artisan renews in-app; cancelling
   simply stops at period end.

## Lifecycle

`active` → (period end, no renewal) `past_due` with benefits through the
grace window → `expired` (back to Free). Cancelling sets
cancelled-to-period-end: benefits continue until the period end (or grace
end if cancelled while past due), then expiry. Renewing early stacks from
the current period end; paying inside grace keeps the cycle; paying after
expiry starts a fresh period. Transitions are applied lazily on read and
by the hourly cron (`POST /api/cron/pro`), with in-app notifications and
audit entries. Admins can **grant** comped Pro (reason required, days
configurable) and **revoke** it (reason required) from the admin
subscriptions screen; both are audit-logged in `proAuditLog`.

## Entitlements (while active or in grace)

- **Commission discount:** 10% → `ARTIVA_PRO_COMMISSION_PERCENT`
  (default 7%). The rate is **snapshotted onto the payment at payment
  confirmation** (`commissionPercent`, `commissionPlan`,
  `commissionSnapshotAt`), so later upgrades/downgrades/revokes never
  change held or settled jobs. Escrow release, dispute
  release/split/refund, proforma caps, artisan earnings and admin
  analytics revenue all settle from the snapshot. The client's total
  (job value + ₦500 fee) is unchanged; the discount comes out of
  Artiva's commission. Free artisans are unchanged at 10%.
- **Ranking boost:** +`ARTIVA_PRO_RANKING_BOOST` (default 0.05) on the
  0..1 matching priority score, used in matching, quote invite order and
  catalogue invite order. It only reorders **eligible** artisans — it
  never overrides verification, availability, trade, slot, block or
  suspension checks.
- **Extra invite slots:** quote rounds and catalogue bookings invite up
  to the base cap as before, plus up to `ARTIVA_PRO_EXTRA_INVITES`
  additional artisans — but those extra slots may only be filled by
  Pro-entitled artisans.
- **Profile analytics:** `GET /api/pro/profile-analytics` — detailed
  own-only views (total + last-30-days series), bookings, profile
  conversion (stated only when real views exist), quotes, catalogue
  invites and ratings. Non-Pro artisans get 403 `PRO_REQUIRED`; another
  artisan's analytics are never returned.
- **Pro chip:** `is_pro`/`plan` on artisan cards and public profiles,
  shown only while entitled, recomputed from stored dates at read time.

## Data

`proSubscriptions/{artisanId}` (source of truth), `proPayments/{reference}`,
`proAuditLog`, `proWebhookEvents` (replay dedupe hashes). The profile
mirror `artisanProfiles.artivaPro` feeds ranking/invites/chip reads;
entitlement is always recomputed from its dates, so a stale mirror cannot
keep benefits alive. The Paystack subscription email token (when a plan
is used) is stored server-side only and never returned by any API view.

Admin analytics reports Pro subscription revenue separately
(`kpis.artiva_pro.revenue`; comped grants add none) and splits settled
commission by snapshotted plan (`commission_from_pro_jobs` /
`commission_from_free_jobs`).
