# Trust tiers + badges

Every tier and badge is computed from real records (jobs, ratings,
disputes, favorites, accept/arrival timestamps) or from an explicit admin
attestation (background check, tier override). Nothing is fabricated: no
badge without its criteria, no rating without reviews, no "background
checked" claim without an admin-recorded check.

## Tiers

Cumulative — an artisan holds the highest tier whose criteria are **all**
met. Failing any criterion of a higher tier stops promotion there, and
tiers **demote automatically** when criteria stop being met (e.g. rating
drops, dispute rate rises). Every change is logged to the artisan's tier
history with the trigger reason, and the artisan is notified in-app.

| Tier | Criteria (defaults) |
|---|---|
| **Unverified** | Identity not yet approved. Never shown above this tier, override or not. |
| **Verified** | Identity documents approved by an Artiva admin. |
| **Trusted** | ≥10 completed jobs, average rating ≥4.5 from ≥5 reviews, dispute rate <10%, account ≥30 days old. |
| **Top Pro** | ≥50 completed jobs, rating ≥4.7 from ≥20 reviews, dispute rate <5%, median job-acceptance time ≤2 hours. |
| **Elite** | ≥150 completed jobs, rating ≥4.8 from ≥50 reviews, dispute rate <3%. |

Definitions:

- **Completed jobs** are counted from job records (`status: completed`).
  The legacy `completed_jobs` counter is reported in stats but never used
  for tier decisions.
- **Rating** is the exact average of client ratings (1–5); display rounds.
- **Dispute rate** = counted disputes ÷ max(completed jobs, counted
  disputes, 1). Counted: open, under review, pending execution, and
  resolved (release/refund/split). Dismissed (rejected) and withdrawn
  disputes do **not** count against the artisan.
- **Median response** = median of (artisan acceptance − job creation)
  over real timestamp pairs (direct accept and catalogue accept).
- **Account age** runs from profile creation (verification date as
  fallback for legacy rows).

## Badges

Each badge shows its criteria to clients (tooltip / "how earned" text).

| Badge | Earned when (defaults) |
|---|---|
| **ID Verified** | Identity approved by an Artiva admin. |
| **Background Checked** | An Artiva admin has recorded a completed background check (check type + date). Valid **12 months**, then it expires automatically. Admin can revoke with a reason. **There is no provider integration** — copy always says the check was recorded by an Artiva admin, with the recorded/valid-until dates. The provider note is admin-internal and never shown publicly or to the artisan. |
| **Fast Responder** | Median acceptance time ≤60 minutes across ≥10 accepted jobs. |
| **Client Favourite** | Saved as a favourite by ≥10 clients, **or** ≥5 completed repeat bookings (rebookings + recurring-plan visits). |
| **Catalogue Pro** | ≥20 completed fixed-price catalogue jobs, catalogue rating ≥4.7 from ≥5 catalogue reviews. |
| **Highly Rated** | Average rating ≥4.8 across ≥10 reviews. |
| **On-Time** | Arrived on time (≤15-minute grace after the scheduled slot) for ≥90% of scheduled jobs, minimum 5 recorded arrivals. **Omitted entirely** — not shown as locked — until arrival data exists. |

## Effects

- **Ranking boost** in matching, quote invites (via matching rank) and
  catalogue invites: added to the 0–1 priority score — Trusted **+0.03**,
  Top Pro **+0.06**, Elite **+0.10** (Verified/Unverified +0). The boost
  only reorders artisans who are already eligible; it never overrides
  verification, availability, trade, city, opt-in or slot-conflict checks.
- **Find Artisans** (`GET /api/artisans`) and the **public directory**
  (`GET /api/public/artisans`) accept `?tier=` filter and
  `?sort=recommended|tier|rating|completed`. Recommended = tier first,
  then priority/completed. Trade/city landing pages list higher tiers
  first.
- Tier + earned badges appear on artisan cards, the client profile view,
  public profiles (including crawler HTML), quote comparison and the
  match list.

## Recompute triggers

Job completion (escrow release), dispute opened/resolved/dismissed/
withdrawn, rating submitted, favorite added/removed, verification
approved/rejected, admin attestation/override actions, the artisan
opening their trust page (`GET /api/artisans/me/trust`, fresh compute),
and the **daily cron** (`POST /api/cron/trust`, also in-process 03:15)
which recomputes everyone — this is what applies background-check and
override expiry and age-based promotion even with no other events.

## Admin

`Admin → Trust tiers` (`GET /api/admin/trust`, `GET /api/admin/trust/:uid`):

- Tier distribution + badge counts (also in analytics as
  `trust_tier_distribution` / `trust_badge_counts`).
- Artisan list with tier, computed tier, badges, stats snapshot,
  background-check and override state; tier filter + search.
- **Near promotion**: every unmet criterion for the next tier is within a
  small margin (completed within 2 or 20%, rating within 0.2, reviews
  within 2, dispute rate within 2 points, account age within 7 days,
  response within 30 minutes).
- **Near demotion / risk**: thin margins on the current tier (rating
  within 0.05, dispute rate within 1 point, response within 15 minutes),
  override expiring within 14 days or already expired, background check
  expiring within 30 days.
- **Background check**: grant/renew (`check_type`, optional `checked_at`,
  `provider_note`, `expiry_months`) and revoke (reason required).
- **Tier override**: set a displayed tier with a **reason and expiry**
  (default 90 days); clear it any time. The override and its reason are
  **internal only** — clients see the tier, never that it was overridden
  or why; the artisan sees their tier and criteria, not the override
  detail. An unverified artisan cannot be overridden above Unverified.
  Expired overrides stop applying at the next recompute (daily cron at
  the latest) and the computed tier takes over, with history + notice.
- Every attestation/override action is written to `trustAuditLog` and
  shown on the admin detail view.

## Storage

- `artisanProfiles`: `trustTier` (effective, public), `trustTierComputed`,
  `trustBadges[]` (earned, public-safe), `trustStats` snapshot,
  `trustTierSince`, `trustTierReason`, `trustComputedAt`. Profiles that
  predate trust computation display Verified/Unverified from the real
  verification flag until first recompute.
- `trustRecords/{uid}` (private): `backgroundCheck`, `tierOverride`,
  `history[]` (capped at 50).
- `trustAuditLog/{auto}`: admin actions with actor, reason, details.

## Configuration

All thresholds are env-configurable; defaults are the values above.
Examples: `TRUST_TRUSTED_MIN_COMPLETED`, `TRUST_TRUSTED_MIN_RATING`,
`TRUST_TRUSTED_MIN_REVIEWS`, `TRUST_TRUSTED_MAX_DISPUTE_RATE`,
`TRUST_TRUSTED_MIN_ACCOUNT_DAYS`, `TRUST_TOP_PRO_*`, `TRUST_ELITE_*`,
`TRUST_FAST_RESPONDER_MAX_MINUTES`, `TRUST_FAST_RESPONDER_MIN_ACCEPTS`,
`TRUST_FAVOURITE_MIN_FAVORITES`, `TRUST_FAVOURITE_MIN_REPEAT_BOOKINGS`,
`TRUST_CATALOGUE_PRO_MIN_JOBS`, `TRUST_CATALOGUE_PRO_MIN_RATING`,
`TRUST_CATALOGUE_PRO_MIN_REVIEWS`, `TRUST_HIGHLY_RATED_MIN_RATING`,
`TRUST_HIGHLY_RATED_MIN_REVIEWS`, `TRUST_ON_TIME_MIN_RATE`,
`TRUST_ON_TIME_MIN_SAMPLES`, `TRUST_ON_TIME_GRACE_MINUTES`,
`TRUST_BACKGROUND_CHECK_MONTHS`. See `backend/.env.example`.
