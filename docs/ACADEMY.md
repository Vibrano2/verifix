# Artisan Academy + onboarding checklist

Internal training for artisans, plus a getting-started checklist computed
from real account state. **Honest scope, stated in the app everywhere the
badge/certificate appears: Artiva Academy is Artiva's internal training.
It is not an external accreditation, trade licence or government
certification, and no copy may claim otherwise.**

## Owner setup

1. Sign in as admin → **Admin dashboard → Artisan Academy → Seed core
   modules**. Seeding is idempotent: existing modules/questions are never
   overwritten, so admin edits survive re-seeding. Until seeded (or modules
   are created manually) artisans see an honest "no modules published yet"
   state and nobody can be certified.
2. Optionally tune retake rules (see Env). Defaults are sane.

| Env | Default | Meaning |
|---|---|---|
| `ACADEMY_RETAKE_COOLDOWN_MINUTES` | `30` | Wait after a failed quiz before retaking that module. |
| `ACADEMY_MAX_ATTEMPTS_PER_DAY` | `5` | Max quiz attempts per module per artisan per UTC day. |

## Onboarding checklist

`GET /api/academy/checklist` (own-only) computes 8 items from real
records — never from stored counters that could drift — each with a
detail line and a deep link (screen + path), plus `completed`, `total`
and `progress_percent`. Shown as a card on the artisan dashboard and at
the top of the Academy screen.

| Item | Complete when (real state) | Deep link |
|---|---|---|
| Profile complete | Name, trade, location, services and bio all present (missing fields named). | `artisan_public_profile` |
| ID verified | Identity approved by an Artiva admin (`isVerified`). | `artisan_pending` |
| Bank details | Payout bank account registered (`privateArtisans.bankDetails` account + bank code). Only presence/verified flag is reported — account numbers are never returned. Registration form lives on the Academy screen (existing `POST /api/artisans/bank-account`, name-checked server-side). | `artisan_academy` |
| Availability set | A weekly availability schedule is configured. | `artisan_dash` |
| Catalogue decision | `catalogueOptIn` is explicitly `true` **or** `false` (opting out is a decision and counts). | `artisan_catalogue` |
| Public profile live | Verified, not opted out, and a public slug exists. | `artisan_public_profile` |
| First job completed | ≥1 job record with `status: completed` for the artisan. | `artisan_dash` |
| Trust tier earned | Stored trust tier is above Unverified. | `artisan_dash` |

## Training modules, lessons, quizzes

Admin CRUD under `/api/admin/academy/*` (admin-only; manager UI at
**Admin → Artisan Academy**):

- **Modules**: title, category (`safety|quality|money|growth|trust|general`),
  description, `core`, `published`, order, pass mark % (1–100),
  estimated minutes (0 = sum of lessons). Slug is derived from the title
  and immutable.
- **Lessons** (embedded in the module): title, order, body text, optional
  external **https** video URL (linked, never hosted/embedded by Artiva),
  estimated minutes, published.
- **Quiz questions**: prompt, 2–6 unique options, correct index, order,
  published. Questions live in their own collection
  (`academyQuizQuestions`); the correct index and any explanation exist
  **only** there and in admin responses.

Seeded core modules (content written from real product behaviour):
Safety/SOS/arrival code, Quality & communication, Escrow/proforma/
disputes, Quotes & fixed-price catalogue, Trust tiers & badges — 2
lessons and a 3-question quiz each, pass mark 70%.

Artisan flow (`/api/academy/*`, always own-only — the artisan is the
authenticated uid, never a parameter):

1. `GET /api/academy` — checklist, published modules only (drafts are
   invisible), published lessons, quiz questions **without correct
   answers**, own progress, certification state.
2. `POST /api/academy/modules/:id/lessons/:lessonId/complete` — idempotent
   lesson completion; first activity enrols the artisan.
3. `POST /api/academy/modules/:id/quiz` — all published lessons must be
   complete first (`409 LESSONS_INCOMPLETE`); every question must be
   answered (`400 ANSWERS_INCOMPLETE`, nothing recorded). Grading is
   server-side; the response is aggregate only (score %, correct count,
   pass/fail, retry time) — per-question correctness and correct answers
   are never returned, so feedback cannot be used to brute-force a retake.
   Failed attempts enforce the cooldown (`429 RETAKE_COOLDOWN` with
   `retry_after`) and the daily attempt cap (`429 ATTEMPT_LIMIT`).
   A passed module cannot be retaken (`409 ALREADY_PASSED`); lessons stay
   readable for refreshers.

## Certification, badge, certificate, renewal

- **Certified** iff at least one core module is published **and** the
  artisan has passed every published core module. Computed from real
  passes, never admin-attested.
- Passing the last core module awards the **Academy Certified** trust
  badge (criteria text states internal training + lapse rule) and syncs
  `academyCertified/academyCertifiedAt/academyCorePassed/academyCoreTotal`
  on the profile, so cards, directory, client profile and public profile
  (via `storedTrust`) show it. Trust recompute derives the same badge
  from passes vs the published core set, so it is never lost or faked by
  a recompute. Artisans are notified in-app on award and on lapse.
- **No time expiry. Renewal = new core content:** when an admin publishes
  a new core module (or makes an existing published module core), every
  certified artisan's badge **lapses immediately** (profile sync sweep +
  in-app notification) until they pass the new module. Unpublishing or
  deleting a core module re-syncs the same way. Editing lessons/questions
  of an already-passed module does **not** revoke the pass — to require
  renewal, publish a new core module.
- `GET /api/academy/certificate` (own-only; `409 NOT_CERTIFIED` with
  progress until certified) returns name, trade, certified date (when the
  current core set was completed), the core modules with pass dates/scores,
  a reference code, and the internal-training disclaimer. The Academy
  screen renders it as a printable certificate (browser print / save PDF).

## Stats & analytics

- `GET /api/admin/academy/stats`: modules published/core, enrolled
  (artisans with any progress), certified (computed against the current
  core set), certification rate, attempts, pass rate, and per-module
  started/passed/attempts/pass-rate/completion-rate.
- Admin analytics (`GET /api/admin/analytics`) includes the same summary
  under `kpis.academy` (with enrolled/attempts/passes in the selected
  period) and a definition line; badge counts include
  `academy_certified` via trust badge counts.

## Storage

Backend-only collections (Firestore rules deny client access):
`academyModules/{slug}` (embedded `lessons[]`), `academyQuizQuestions/{id}`,
`academyProgress/{uid}` (`completedLessons`, `passedModules`, enrolment),
`academyAttempts/{id}` (chosen indices, score, pass/fail — the audit
record for grading). Profile snapshot fields listed above.

## Frontend

- `artisan_academy` (`/academy`): checklist card, bank registration when
  incomplete, modules/lessons/quiz, certificate + print.
- Dashboard: onboarding checklist card with progress % and deep links.
- `admin_academy`: stats, seed, module/lesson/question manager.
- Badge chip (graduation-cap icon) renders wherever trust badges render.
- i18n: `academy.*` core keys in all 5 locales (parity-checked).
