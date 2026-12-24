# Artiva safety toolkit

Honest scope, stated in the app everywhere SOS appears: **Artiva alerts its
admin team and the user's own emergency contacts. Artiva is not connected
to police or any emergency service and cannot send help itself.** Nigeria's
emergency number **112** is shown as static info. Nothing in this feature
claims otherwise.

## Emergency contacts

- Up to **3** per user (name, Nigerian phone normalized to `234…`,
  relationship), stored in `emergencyContacts`, **own-only** (another user's
  contact is indistinguishable from missing). Never shown to the
  counterparty or publicly.
- Contacts are not Artiva account holders. On SOS they get the
  `artiva_safety_alert` WhatsApp template when WhatsApp is configured;
  delivery status is recorded on the incident honestly
  (`sent` / `failed` / `skipped-unconfigured` / `skipped-no-optin`).
  A STOP reply opts that contact out of future safety alerts.

## Share job status link

- Participant creates a signed link (`/job-status/:token`), **24h default,
  max 72h, revocable**; revocation/expiry kills it immediately. Views are
  logged (`safetyShareLinkViews`, hashed viewer fingerprint, no raw IP/UA).
- Public view shows only: trade, status, artisan **first name + trust
  tier**, scheduled time, **city/area only**, and a status timeline.
  Never exact address (free-text locations contribute only a trailing
  "(City)"), phone numbers, or amounts.

## Arrival / start code + check-out

- Per funded job (escrow `HELD`/`DISBURSED_PARTIAL`), a **4-digit code** is
  shown to the **client only**. It is HMAC-derived from job + scheduled
  slot + rotation counter, so a **reschedule rotates it**; the client can
  also rotate manually. The artisan enters it on arrival: **5 attempts**,
  then a 15-minute lock (client rotation clears it).
- Confirming sets `tracking_state=arrived` + `trackingArrivedAt`, which
  feeds the trust **On-Time badge**, and notifies the client.
- Check-out events — artisan **work done** and **client confirmed
  completion** — are recorded on the job safety timeline alongside arrival,
  share-link, location and SOS events. SOS/report/block/code-failure events
  are visible only to the actor (and admins), never the counterparty.

## SOS

- Either participant on an **active matched job** can trigger SOS, with an
  optional note and optional browser location (only if the user ticks it
  and grants permission).
- Creates a `safetyIncidents` record, alerts **admins in-app** (+ ops queue
  counts) and the triggerer's **emergency contacts on WhatsApp**.
  The **counterparty is not notified** who triggered it.
- Rate limits: one open incident per user+job (re-taps return it), max
  3 SOS/hour/user, plus an IP+uid route limiter.
- False-alarm cancel by the triggerer with a reason; admins get the
  all-clear in-app. There is no false-alarm WhatsApp template, so contacts
  are **not** messaged again — the app says so and tells the user to inform
  them directly.

## Report / block

- Report categories: `harassment | fraud | safety | spam | other`, with a
  description and optional job link (must be a participant; reported user
  must be on that job). Duplicate open reports return the existing one;
  max 10/day. Reports go to the admin safety queue; the reported user is
  not shown the report.
- **Block** prevents future interaction between the pair in either
  direction: matching, quote invites/submission/acceptance, catalogue
  invites/acceptance, direct hire from public profiles, select-artisan,
  rebook direct-match, recurring plan creation/generation, and **starting
  a new chat**. An existing active job and its existing conversation are
  unaffected. Unblock anytime in the Safety Centre.

## Live location (opt-in, job-scoped)

- Sharing starts only after an explicit tap + browser permission, only
  during the job window (opens 2h before the slot; ASAP from match) and
  **expires at job end + 1h**. Pings require sharing to be on.
- Stored minimal: latest point + trail capped at 50 (`jobLocations`).
  Visible only to the counterparty (latest) and to **admins on an open SOS
  incident** (latest + trail). Cron (`POST /api/cron/safety`, in-process
  every 15 min) **deletes** expired location docs.

## Admin safety queue

- `/api/admin/safety`: open SOS incidents + reports, **oldest first**, with
  alert delivery record and any shared locations for open incidents.
- Acknowledge / resolve (resolution notes required), **suspend/unsuspend**
  shortcut (reason required; suspended artisans become unavailable and are
  excluded from matching/quotes/catalogue/direct hire; suspended users
  cannot post jobs, book catalogue services, or create recurring plans).
  Every admin action is written to `safetyAuditLog`.
- Ops dashboard counts include `safety_incidents_open` and
  `safety_reports_open`.

## Configuration

- `SAFETY_LINK_SECRET` / `SAFETY_CODE_SECRET` (or `FILE_LINK_SECRET`
  fallback): set long random values in production so share links and
  arrival codes survive restarts. Unset = per-boot random secret; links and
  codes rotate on restart (fail-closed).
- WhatsApp template `artiva_safety_alert` must be approved in WhatsApp
  Manager before SOS contact alerts can send (see
  `docs/WHATSAPP_TEMPLATES.md`, 21 templates total). Until then SOS still
  alerts admins in-app and records contacts as `skipped-unconfigured`.
