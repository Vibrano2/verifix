# Artiva feature layer (ported into Verifix)

Ported 2026-12-24 from the Artiva cPanel backend @ `9dd989b`, plus the
round-3 features @ `f0a7130`, into Firebase Cloud Functions TypeScript.
Local/uncommitted; not deployed.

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
- Round-3: support tickets + help centre (guest signed links, admin queue,
  seeded articles), Artiva Pro subscriptions (price unset fail-closed,
  commission 10%→7% snapshotted per job, ranking/invite entitlements),
  B2B organisations/properties/approvals/statements, materials + supplier
  orders (separate escrow, delivery code, manual payouts), guarantee fund
  (levy 0/off by default, ledger + claims), chat voice notes + fail-closed
  translation adapters, AI job helper (BYOK/env + labelled rule fallback,
  real price stats), artisan academy + Academy Certified badge.
  Docs in `docs/` (SUPPORT_HELP, ARTIVA_PRO, ORGANIZATIONS, MATERIALS,
  GUARANTEE, CHAT_VOICE_TRANSLATION, AI_JOB_HELPER, ACADEMY).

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
- Paystack webhook dispatch: signature always verified; Artiva Pro and
  materials events are dispatched first (never job escrow), then
  `charge.success` → ported escrow (promo/wallet claim, commission +
  guarantee-levy snapshots), legacy transactions fall back to the
  original `PaymentService`; transfer/refund events → original service.
- Chat voice router mounts before the legacy chat router at `/api/chat`
  (signed playback links are HMACs over that path); voice objects live in
  private Storage `uploads/chat-voice/…`.
- Legacy `POST /api/jobs/:id/dispute` now opens a ported dispute (freeze +
  resolution) instead of the old freeze-only record.
- Dispute-freeze guards added to legacy payout/refund/proforma paths.
- Background work runs as Firebase scheduled functions
  (`artivaFiveMinuteTasks` incl. materials expiry, `artivaSafetyTasks`,
  `artivaDailyMaintenance`, `artivaTrustRecompute`, hourly `artivaProTasks`) plus secret-guarded `/api/cron/*` HTTP triggers.
- Uploads go to Firebase Storage under `uploads/<kind>/…` (private;
  served only through authorized routes / signed links).
- New Firestore collections are deny-all in `firestore.rules` (API-only);
  composite indexes added in `firestore.indexes.json`.

## Owner actions before deploy

1. Set secrets (Secret Manager): `PAYSTACK_SECRET_KEY`, `ENCRYPTION_KEY`,
   `ADMIN_UID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN`,
   `WHATSAPP_APP_SECRET`, `CRON_SECRET`, `FILE_LINK_SECRET`,
   `SAFETY_LINK_SECRET`, `SAFETY_CODE_SECRET`, `SUPPORT_LINK_SECRET`,
   `MATERIALS_CODE_SECRET`, `TRANSLATION_API_KEY`, `AI_JOB_HELPER_API_KEY`
   (provider keys only if those features are enabled).
2. Set env: `FRONTEND_URL`, `ALLOWED_ORIGINS`/`CORS_ORIGINS`,
   `WHATSAPP_PHONE_NUMBER_ID`, template language approvals
   (`WHATSAPP_APPROVED_TEMPLATE_LANGUAGES`), `REFERRAL_REWARD_KOBO`
   (0 = tracking only).
3. Submit/await Meta approval for the 23 WhatsApp templates (adds
   `artiva_support_reply`, `artiva_guarantee_claim_update`).
4. Deploy Firestore rules + indexes and Storage rules; confirm the
   Storage bucket exists (uploads fail closed without it).
5. Hosting rewrites: route crawlers for `/artisan/:slug`,
   `/services/:trade/:city`, `/catalogue/:slug`, `/sitemap.xml`,
   `/robots.txt` to the `api` function; SPA for everyone else.
6. Review/activate catalogue + materials example prices/suppliers (seeded
   inactive); seed academy modules (`POST /api/admin/academy/seed`).
7. Owner decisions: Artiva Pro price (`ARTIVA_PRO_PRICE_KOBO`, unset =
   subscribing unavailable) + optional Paystack plan code; guarantee levy
   percent/cap/window (`GUARANTEE_LEVY_PERCENT` 0 = off, no coverage
   promised) + fund top-up/legal review; translation/AI provider + model.
8. Confirm fee model (₦500 client fee + 10% artisan commission) and
   dispute refund policy (fee+commission returned on refund).
9. Smoke-test in emulator/staging: Paystack test charge → webhook → HELD,
   release, refund, dispute split, WhatsApp send to own number.
