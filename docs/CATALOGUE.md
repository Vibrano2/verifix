# Fixed-price service catalogue

Clients book a service at a known price in one tap ("AC servicing ₦15,000"),
instead of posting a job and negotiating. The catalogue price is set by the
owner (admin), never by artisans.

## How it works

1. **Admin defines services** (`Admin → Service catalogue`): title, trade,
   category, description, inclusions/exclusions, base price (integer kobo),
   duration, cities/areas served, optional image, sort order, and add-on
   options with price deltas (e.g. "Extra bedroom +₦8,000", quantity-aware).
   Only **active** services are public. The slug is the document id and is
   immutable after creation.
2. **Example drafts**: "Load example drafts" seeds 12 realistic Nigerian
   home services as **inactive** drafts flagged `is_example` with placeholder
   prices. They are never live by default and make no claims — the owner
   reviews each price/scope, edits, then activates. Seeding is idempotent
   and never overwrites an existing service.
3. **Client books** (`GET /api/catalogue`, `POST /api/catalogue/:id/book`):
   location, city, ASAP or scheduled time, selected add-ons, notes/photos.
   The price — base + add-ons — is **snapshot-frozen on the job**
   (`catalogueSnapshot`, `locked_job_value`); later catalogue edits never
   change an existing booking. Booking a city the service does not serve is
   rejected honestly. **No payment is taken at booking.**
4. **Artisans are invited**: verified, available, trade-matched, serving the
   booking city, and **opted in** to catalogue work
   (`catalogueOptIn`, default off — nobody is invited until they opt in;
   per-service opt-outs respected). Scheduled bookings also respect artisan
   availability windows and existing-job conflicts. Up to
   `CATALOGUE_INVITE_LIMIT` (default 10) artisans, best matching rank first.
5. **First accept wins** (`POST /api/catalogue/jobs/:id/accept`),
   transactionally, at the frozen price. Other invitees are marked filled
   and notified. The job then flows through the normal escrow checkout —
   promo codes and wallet credit apply — plus scheduling reminders,
   tracking, proforma, disputes and release, exactly like any other job.
6. **Expiry**: if nobody accepts within the accept window (default 24h,
   `CATALOGUE_ACCEPT_WINDOW_HOURS`, per-booking override 1–72h; scheduled
   bookings must be accepted at least 30 minutes before the slot), cron
   (`POST /api/cron/catalogue`, also in-process every 5 minutes) expires the
   booking and notifies the client. No funds were held. The client can
   **convert** the same job to open matching (catalogue price becomes the
   target budget, price no longer fixed) or **cancel** it.

## Price integrity

- The catalogue price covers the listed inclusions only. It is **not
  renegotiated in chat** (the chat screen says so). Scope changes — extra
  work or materials — go through the existing **proforma** flow, agreed and
  approved before purchase.
- Matching and direct artisan selection are blocked while a catalogue
  booking is awaiting accept, so the fixed price cannot be bypassed.
- Cancelling an unaccepted booking closes its invitations; cancelling after
  escrow is held follows the normal refund/dispute rules.

## Notifications

Catalogue events (`catalogue_invited`, `catalogue_accepted`,
`catalogue_filled`, `catalogue_expired`, `catalogue_closed`) are in-app
only for now — no WhatsApp template yet. Payment-held, reminder, payout and
refund templates fire as usual once the job is funded.

## Analytics

Admin analytics includes catalogue bookings, accept rate, outcomes
(accepted/expired/converted/cancelled), catalogue GMV and revenue (same
kept-fee/commission-minus-promo semantics as platform revenue), and a
top-services breakdown. Converted bookings count as bookings but their
later payment is not catalogue revenue.

## API summary

| Route | Who | Purpose |
|---|---|---|
| `GET /api/catalogue?trade&category&city&search&sort` | public | Browse active services |
| `GET /api/catalogue/:slug` | public | Service detail (inactive hidden unless admin) |
| `POST /api/catalogue/:id/book` | signed-in client | Book at frozen price |
| `GET /api/catalogue/inbox` | artisan | Own invitations |
| `POST /api/catalogue/jobs/:id/accept` / `decline` | invited artisan | First-accept / decline |
| `POST /api/catalogue/jobs/:id/close` `{action: cancel\|convert}` | booking client | Cancel or convert to open job |
| `GET/PATCH /api/catalogue/preferences` | artisan | Opt-in + per-service opt-outs |
| `GET/POST /api/admin/catalogue`, `PATCH/DELETE /api/admin/catalogue/:id` | admin | CRUD |
| `POST /api/admin/catalogue/reorder`, `POST /api/admin/catalogue/seed-examples` | admin | Ordering, example drafts |
| `GET/POST /api/cron/catalogue` | cron secret / admin | Expire unaccepted bookings |
