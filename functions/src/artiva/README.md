# Artiva feature layer (ported into Verifix)

Ported 2026-12-24 from the Artiva cPanel backend @ `9dd989b` into Firebase
Cloud Functions TypeScript. Local/uncommitted; not deployed.

## What was ported

All committed Artiva features, as services + Express routers under
`src/artiva/`:

- WhatsApp notifications (21 templates, deduped, opt-out, in-app fallback,
  Meta webhook + status callbacks) — `services/notifications.ts`,
  `routes/notifications.ts`, templates in `docs/WHATSAPP_TEMPLATES.md`
- Dispute resolution with escrow freeze (release/refund/split, kobo-exact)
- Artisan earnings/payout history + client payments/receipts
- Favorites, repeat booking, referral codes/attribution/qualification
- Scheduling (availability, conflicts, reminders) + recurring plans
- Sealed multi-quote with transactional single-winner accept
- Admin analytics/ops (revenue-kept semantics, retry queues, CSV export)
- Promo codes + wallet credits (ledger lots, reservations, zero-cash)
- Fixed-price catalogue (snapshot, first-accept, inactive example seeds)
- Public artisan profiles + SEO (slugs, sitemap/robots, JSON-LD)
- Trust tiers/badges (computed, demotion, admin attestation/override)
- Safety toolkit (contacts, share links, arrival code, SOS, block/report,
  opt-in location, suspend)
- Language preference (en/ha/yo/ig/pcm) + localized core notifications
- Escrow/proforma/matching engines the features depend on

## How it fits Verifix

- `src/artiva/db.ts` is a compatibility adapter: Artiva collection names
  (`artisanProfiles`, `privateArtisans`, `payments`) map to Verifix
  (`artisan_profiles`, `artisan_private`, `transactions`); camelCase /
  snake_case identity fields are dual-written and normalized on read, so
  legacy Verifix documents and ported code interoperate (including legacy
  escrow release: random transaction doc id + `status: 'held'`).
- Ported routers mount first in `src/index.ts` (Artiva frontend contract);
  original Verifix routers remain as fallback for uncovered paths
  (`/api/auth/register/artisan`, `/api/admin/stats`, `/api/jobs/:id/notify-me`, …).
- Paystack webhook dispatch: signature always verified; `charge.success`
  → ported escrow (promo/wallet claim), legacy transactions fall back to
  the original `PaymentService`; transfer/refund events → original service.
- Legacy `POST /api/jobs/:id/dispute` now opens a ported dispute (freeze +
  resolution) instead of the old freeze-only record.
- Dispute-freeze guards added to legacy payout/refund/proforma paths.
- Background work runs as Firebase scheduled functions
  (`artivaFiveMinuteTasks`, `artivaSafetyTasks`, `artivaDailyMaintenance`,
  `artivaTrustRecompute`) plus secret-guarded `/api/cron/*` HTTP triggers.
- Uploads go to Firebase Storage under `uploads/<kind>/…` (private;
  served only through authorized routes / signed links).
- New Firestore collections are deny-all in `firestore.rules` (API-only);
  composite indexes added in `firestore.indexes.json`.

## Owner actions before deploy

1. Set secrets (Secret Manager): `PAYSTACK_SECRET_KEY`, `ENCRYPTION_KEY`,
   `ADMIN_UID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`,
   `WHATSAPP_APP_SECRET`, `CRON_SECRET`, `FILE_LINK_SECRET`,
   `SAFETY_LINK_SECRET`, `SAFETY_CODE_SECRET`.
2. Set env: `FRONTEND_URL`, `ALLOWED_ORIGINS`/`CORS_ORIGINS`,
   `WHATSAPP_PHONE_NUMBER_ID`, template language approvals
   (`WHATSAPP_APPROVED_TEMPLATE_LANGUAGES`), `REFERRAL_REWARD_KOBO`
   (0 = tracking only).
3. Submit/await Meta approval for the 21 WhatsApp templates.
4. Deploy Firestore rules + indexes and Storage rules; confirm the
   Storage bucket exists (uploads fail closed without it).
5. Hosting rewrites: route crawlers for `/artisan/:slug`,
   `/services/:trade/:city`, `/catalogue/:slug`, `/sitemap.xml`,
   `/robots.txt` to the `api` function; SPA for everyone else.
6. Review/activate catalogue example prices (seeded inactive).
7. Confirm fee model (₦500 client fee + 10% artisan commission) and
   dispute refund policy (fee+commission returned on refund).
8. Smoke-test in emulator/staging: Paystack test charge → webhook → HELD,
   release, refund, dispute split, WhatsApp send to own number.
