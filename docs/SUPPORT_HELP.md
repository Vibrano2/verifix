# Artiva support tickets + help centre

Real ticketing replaces the old placeholder support email. Nothing here
fakes a channel: if WhatsApp is unconfigured, replies are in-app (or on
the guest's private ticket link) and the admin screen says so.

## Tickets

- **Create** (`POST /api/support/tickets`): signed-in users (optionally
  linking a job they are a participant in — validated server-side) or
  guests (name optional, email and/or Nigerian phone required; guests
  cannot link jobs). Categories: `account`, `payment_escrow`,
  `job_dispute`, `safety` (defaults to urgent priority), `verification`,
  `payout`, `technical`, `other`. Every ticket gets a `SUP-XXXXXX`
  reference code.
- **Guest anti-spam**: honeypot field (`website`, hidden in the form;
  filled = rejected, nothing created), service throttle of 5
  tickets/hour per guest contact and 15/hour per IP hash (IP stored only
  as a SHA-256 hash), plus a route-level IP limiter. Signed-in users:
  20/hour.
- **Guest access**: creation returns a signed, expiring (30 days)
  private link `/support/ticket/<token>` (HMAC over ticket id + expiry,
  `SUPPORT_LINK_SECRET` or `FILE_LINK_SECRET`; unset = per-boot secret,
  links rotate on restart). Anyone holding the link can read/reply to
  that one ticket — the UI says so. Tampered tokens 404, expired 410.
- **Statuses**: `open`, `pending_user` (admin replied last),
  `pending_admin` (requester replied last; replying to a resolved
  ticket reopens it to this), `resolved`, `closed`. Requesters can
  reply, close and reopen (own tickets only — other users' tickets are
  indistinguishable from missing). Priorities: `low`, `normal`, `high`,
  `urgent`.
- **Admin queue** (`GET /api/admin/support`, Admin → Support queue &
  help centre): **oldest first**, filters for status/priority/category/
  assignment. Admins reply (auto-assigns if unassigned), add
  **internal notes** (admin-only, filtered out of every user/guest
  response), and set status/priority/assignee (assignee must be an
  admin). Every action is written to `supportAuditLog` and shown on the
  ticket.
- **Notifications**: admin reply → in-app notification to the signed-in
  requester + `artiva_support_reply` WhatsApp template when configured
  (guests with a phone get the template on that number; email-only
  guests read the reply on their ticket link — no channel is faked).
  New tickets and requester replies notify admins in-app only. Deduped
  per message id in `notificationLog`. Template text/params:
  `docs/WHATSAPP_TEMPLATES.md` (23 templates total).

Storage (backend-only; Firestore rules deny client access):
`supportTickets`, `supportMessages` (`internal:true` = admin note),
`supportAuditLog`, `helpArticles`.

## Help centre

- **Public** (`GET /api/help/articles?search&category&lang`,
  `GET /api/help/articles/:slug`, `GET /api/help/categories`): published
  articles only, token search over title/body/category, category chips
  in the UI. Frontend routes: `/help-center`, `/help-center/:slug`,
  `/support`, `/support/ticket/<token>`.
- **Articles** (`helpArticles/{slug}`): slug (immutable), category,
  published flag, sort order, and per-language translations
  `{en:{title,body}, ha:{…}, yo:{…}, ig:{…}, pcm:{…}}`. English is the
  source; a missing language falls back to English and the API/UI say
  so (`language` vs `requested_language`). Admin CRUD + language tabs in
  Admin → Support queue & help centre → Help articles; drafts are never
  public.
- **Seed**: 12 published articles written from actual product behaviour
  (escrow, ₦500 fee + 10% commission, disputes/refunds, safety/SOS/
  arrival code, promo/wallet, scheduling/recurring, quotes, fixed-price
  catalogue, verification, payouts/earnings, referrals, contacting
  support). Seeding is idempotent and never overwrites admin edits:
  it runs automatically only when the collection is completely empty
  (first public read), or explicitly via `POST /api/admin/help/seed`
  ("Seed default articles"). Deleting every article therefore reseeds
  on the next public read — unpublish instead of deleting to hide one.

## Owner setup

1. Set `SUPPORT_LINK_SECRET` (long random) on the server so guest
   ticket links survive restarts.
2. Submit/approve the `artiva_support_reply` WhatsApp template
   (`docs/WHATSAPP_TEMPLATES.md`) if WhatsApp alerts are enabled.
3. Optionally translate the seeded articles (ha/yo/ig/pcm) in the admin
   article manager; native-speaker review required, as with all i18n.
