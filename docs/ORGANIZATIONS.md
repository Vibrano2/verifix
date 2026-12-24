# B2B property-manager accounts (organisations)

Estates, agencies and companies can run Artiva as a team: properties,
team roles, spend limits with approvals, a preferred artisan pool,
monthly statements and spend analytics. Personal accounts are unchanged —
an organisation booking is a normal job with `org_id` + `property_id`
added, and every existing mode works: match, quotes, catalogue, direct
hire (public profile), rebook and recurring plans.

## Roles and permission matrix (enforced server-side)

| Action | Owner | Admin | Member | Viewer |
|---|---|---|---|---|
| View org, properties, org jobs, analytics, statement | ✓ | ✓ | ✓ | ✓ |
| Book jobs for a property | ✓ | ✓ | ✓ | — |
| Export statement CSV | ✓ | ✓ | ✓ | — |
| Manage properties / preferred pool | ✓ | ✓ | — | — |
| Invite team, manage member/viewer, set their limits | ✓ | ✓ | — | — |
| Invite/manage admins | ✓ | — | — | — |
| Decide approval requests (never your own) | ✓ | ✓ | — | — |
| Transfer ownership | ✓ | — | — | — |
| View audit log | ✓ | ✓ | — | — |

Non-members get **404** for an organisation and everything under it, so
one org's properties/jobs/statements never leak to another. The owner
cannot be removed or re-roled; transfer ownership first (the old owner
becomes an admin). Non-owners may leave. Nobody can raise their own
spend limits (admins cannot set owner/admin limits; only the owner can).

## Invites

Owner/admin invite by **email or phone** with a role (admin invites are
owner-only). The API returns a one-time **invite link**
(`FRONTEND_URL/org-invite/<token>`, token stored hashed, expiry
`ORG_INVITE_EXPIRY_DAYS`, default 7) for the inviter to share — Artiva
has no invite mailer/SMS sender configured, so nothing claims an email
or text was sent. Accepting requires signing in (or signing up) with the
**invited email/phone**; a forwarded link alone does not grant
membership to a different account. Expired/revoked/accepted invites
cannot be reused. Inviting an existing member is an honest 409.

## Properties

Per-org properties: name, address, city/area, units count, notes and
access instructions. **Address, notes and access instructions are
private to org members.** When a job is booked for a property, the
property address becomes the job location (visible to job participants,
like any job location, so the artisan can find the place); notes and
access instructions are **not** copied onto the job. Archived properties
keep their history but cannot take new bookings.

## Booking for a property (all modes)

Add `org_id` + `property_id` to the normal booking calls:

- `POST /api/jobs` (match or `mode: "quotes"`; rebook inherits the
  original job's org/property unless overridden)
- `POST /api/catalogue/:id/book` (property address/city used)
- `POST /api/public/artisans/:slug/book` (direct hire)
- `POST /api/recurring-plans` (per-visit budget checked at plan creation;
  generated occurrences inherit the org/property stamps)

Jobs are stamped with `orgId`, `propertyId`, `propertyName`, `bookedBy`
(the booking member; also the job's client for payment/completion) and
`budgetKobo` (integer kobo). Org members can read org jobs; acting on a
job (match/select/pay/complete) stays with the booker, as for personal
jobs. Viewers cannot book.

## Spend limits and approvals

Owner/admin set per-member **per-job** and **monthly** limits in integer
kobo (`null` = no limit). Monthly committed spend = job value of org
jobs that member booked this Africa/Lagos month (excluding
cancelled/refunded) plus their still-pending approval requests.

A booking over either limit creates **no job and invites/matches/pays
nobody**. It returns **202** with an approval request holding the booking
payload, and owner/admins are notified in-app. An owner/admin (never the
requester) approves or rejects, with a reason; the requester is
notified. After approval the requester **completes the booking** from
the organisation dashboard, which resubmits the payload with
`approval_request_id`. Approvals are single-use, bound to
org/property/mode/requester and an amount ceiling, and expire
(`ORG_APPROVAL_EXPIRY_DAYS`, default 7). The same guard applies when an
agreed price is set later: accepting a quote or selecting an artisan
above the booker's limit needs approval before anyone is matched.

If the owner is over their own limit and there is no admin to approve,
the owner adjusts their own limit — self-approval is never allowed.

## Preferred artisan pool

Owner/admin add **verified** artisans to the org's preferred pool
(favorites-like). For org jobs, pool artisans are ranked/invited first
in matching, quote invites and catalogue invites, and may be named
specifically in a quote round without being a personal favorite.
Eligibility is unchanged: verified, available, right trade, city/opt-in
(catalogue), slot and blocked-pair rules all still apply, and invite
caps (including Pro extra slots) still bind.

## Monthly statement and analytics

`GET /api/organizations/:id/statement?month=YYYY-MM` summarises org jobs
**booked** in that Lagos month from their real payment records: job
value, paid (gross escrow funded), held, released (artisan net),
refunded, platform fee (₦500 per funded payment) and commission —
all integer kobo — with a per-property breakdown and line items.
Unpaid jobs contribute no fees (nothing was charged). It is a
**statement summary, not a tax invoice**: Artiva records no VAT/tax
amounts on these payments, so none are shown or claimed. The frontend
prints it via `window.print()` (save as PDF from the browser) and
`GET …/statement.csv` exports CSV (viewer excluded).

`GET /api/organizations/:id/analytics` returns KPIs (properties, team,
pool, active/completed jobs, pending approvals, money totals) and
spend by property, trade, month and status.

## Audit log

Org creation/updates, invites, membership/role/limit changes, ownership
transfer, property and pool changes, and approval
requested/approved/rejected/consumed are written to `orgAuditLog` and
readable by owner/admin (`GET /api/organizations/:id/audit`).

## Collections

`organizations`, `orgMembers` (`{orgId}_{uid}`), `orgInvites` (hashed
tokens), `orgProperties`, `orgPreferredArtisans` (`{orgId}_{artisanId}`),
`orgApprovalRequests`, `orgAuditLog`. No new paid service is required.
Notifications are in-app (`org_*` types; no WhatsApp template yet).
