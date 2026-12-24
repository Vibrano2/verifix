# Artiva WhatsApp notifications — setup and templates

Transactional WhatsApp alerts via the **Meta WhatsApp Cloud API** (direct, no
BSP). Until the env vars below are set on the server, notifications are
**in-app only** — nothing is faked as sent. Cost is $0 until message volume;
Meta charges per delivered template conversation outside the free tier.

## Owner setup (one time)

1. Create a Meta app at <https://developers.facebook.com> (type: Business),
   add the **WhatsApp** product, and create/link a WhatsApp Business Account
   (WABA). Business verification may be required before production volume.
2. Register the Artiva sender phone number in WhatsApp Manager and note its
   **Phone Number ID** (not the number itself).
3. Create a **permanent access token**: Business Settings → System Users →
   create a system user, assign the WABA with `whatsapp_business_messaging`
   permission, generate a token with no expiry. Enter it on the server only
   (cPanel env / `.env`) through secure entry — never in chat, code, or git.
4. Set backend env (see `backend/.env.example`):
   - `WHATSAPP_ACCESS_TOKEN` — permanent token from step 3
   - `WHATSAPP_PHONE_NUMBER_ID` — from step 2
   - `WHATSAPP_VERIFY_TOKEN` — any long random string you choose
   - `WHATSAPP_APP_SECRET` — Meta app secret (enables webhook signature
     verification; strongly recommended)
   - `WHATSAPP_API_VERSION` — optional, defaults to `v22.0`
   - `FRONTEND_URL` — used as the link in every template
5. Configure the webhook in the Meta app (WhatsApp → Configuration):
   - Callback URL: `https://<api-domain>/api/notifications/whatsapp/webhook`
   - Verify token: the same value as `WHATSAPP_VERIFY_TOKEN`
   - Subscribe to the `messages` field (covers delivery statuses and inbound
     STOP/START replies).
6. Create and submit the templates below in WhatsApp Manager (category
   **Utility**, language **English**), exactly with these names and bodies.
   Wait for approval before expecting sends; unapproved templates fail and are
   logged as `failed` in `notificationLog` (the job/money operation is never
   blocked).
7. Restart the backend, then test with your own number: toggle WhatsApp
   alerts on the dashboard, run a test job through selection/payment, and
   check the `notificationLog` collection (`sent` + delivery status).

Template names can be overridden per event with
`WHATSAPP_TEMPLATE_<EVENT>` env vars (e.g. `WHATSAPP_TEMPLATE_JOB_MATCHED`)
if Meta rejects a name.

## Consent model

These are service messages about the recipient's own jobs, so
`whatsappOptIn` defaults **on** for account holders. Opt-out is immediate:
the dashboard toggle, `PATCH /api/notifications/preferences`, or replying
**STOP** on WhatsApp (**START** re-enables). Opt-out blocks WhatsApp only;
in-app notifications always continue. Phone numbers are resolved from
backend-private records only (`users`, `privateArtisans`), normalized to
Nigerian E.164, and only the last 4 digits are kept in the log.

## Templates

All category **Utility**, language **English (en)**. `{{n}}` are body
parameters in the order the backend sends them. Every template ends with the
opt-out line Meta expects for utility messaging.

### `artiva_job_matched` — artisan selected for a job
Params: `{{1}}` artisan first name, `{{2}}` trade, `{{3}}` agreed amount, `{{4}}` app link
> Hi {{1}}, you have been selected for a {{2}} job on Artiva ({{3}}). Open the app to view details and message the client: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_payment_held` — payment held in escrow (client and artisan)
Params: `{{1}}` first name, `{{2}}` amount held, `{{3}}` trade, `{{4}}` app link
> Hi {{1}}, {{2}} is now held in escrow for your {{3}} job on Artiva. Track it here: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_job_accepted` — artisan accepted (client)
Params: `{{1}}` client first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, your artisan has accepted your {{2}} job and will begin shortly. Details: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_artisan_en_route` — artisan on the way (client)
Params: `{{1}}` client first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, your artisan is on the way for your {{2}} job. Track progress: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_artisan_arrived` — artisan arrived (client)
Params: `{{1}}` client first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, your artisan has arrived for your {{2}} job. Details: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_job_completed` — work done, awaiting client confirmation
Params: `{{1}}` client first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, your artisan has marked your {{2}} job done. Please confirm completion in the app to release payment: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_payout_released` — escrow payout sent (artisan)
Params: `{{1}}` artisan first name, `{{2}}` payout amount, `{{3}}` trade, `{{4}}` app link
> Hi {{1}}, your Artiva payout of {{2}} for the {{3}} job has been sent to your bank account. Details: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_refund_issued` — refund issued (client)
Params: `{{1}}` client first name, `{{2}}` refund amount, `{{3}}` trade, `{{4}}` app link
> Hi {{1}}, your Artiva payment of {{2}} for the {{3}} job has been refunded. Details: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_proforma_approved` — supplier proforma paid (artisan)
Params: `{{1}}` artisan first name, `{{2}}` amount, `{{3}}` supplier name, `{{4}}` app link
> Hi {{1}}, your proforma invoice for {{2}} was approved and paid to {{3}}. Details: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_proforma_rejected` — supplier proforma rejected (artisan)
Params: `{{1}}` artisan first name, `{{2}}` supplier name, `{{3}}` app link
> Hi {{1}}, your proforma invoice for {{2}} was not approved. Open the app for the reason and next steps: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_no_response_warning` — ~1 hour before auto-refund (artisan)
Params: `{{1}}` artisan first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, payment is held for your {{2}} job on Artiva. Message the client within the hour or the job will be auto-refunded: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_no_response_refund` — job auto-refunded for no response (artisan)
Params: `{{1}}` artisan first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, your {{2}} job on Artiva was auto-refunded because the client was not contacted in time, and a non-response flag was added. Details: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_verification_approved` — artisan verified
Params: `{{1}}` artisan first name, `{{2}}` app link
> Hi {{1}}, congratulations — your Artiva profile has been verified. You can now receive job matches: {{2}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_verification_rejected` — artisan verification not approved
Params: `{{1}}` artisan first name, `{{2}}` app link
> Hi {{1}}, your Artiva verification was not approved. Open the app for details and next steps: {{2}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_dispute_opened` — dispute opened on a job (counterparty)
Params: `{{1}}` first name, `{{2}}` trade, `{{3}}` app link
> Hi {{1}}, a dispute has been opened on your {{2}} job on Artiva. The escrow funds are frozen until Artiva reviews it. Please respond with your side and any evidence: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_dispute_resolved` — dispute decision (both parties)
Params: `{{1}}` first name, `{{2}}` outcome, `{{3}}` your amount, `{{4}}` app link
> Hi {{1}}, the dispute on your Artiva job has been resolved: {{2}}. Your amount is {{3}}. Details: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_job_reminder` — scheduled job reminder, day-before and 2-hours-before (both parties)
Params: `{{1}}` first name, `{{2}}` trade, `{{3}}` scheduled date/time (Africa/Lagos), `{{4}}` app link
> Hi {{1}}, reminder: your {{2}} job on Artiva is scheduled for {{3}}. Details: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_quote_invited` — artisan invited to quote (multi-quote mode)
Params: `{{1}}` artisan first name, `{{2}}` trade, `{{3}}` target budget, `{{4}}` quote deadline (Africa/Lagos), `{{5}}` app link
> Hi {{1}}, you have been invited to quote for a {{2}} job on Artiva (target budget {{3}}). Quotes close {{4}} — submit yours in the app: {{5}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_quote_received` — first quote received (client; later quotes are in-app only)
Params: `{{1}}` client first name, `{{2}}` trade, `{{3}}` quote amount, `{{4}}` app link
> Hi {{1}}, you received your first quote for your {{2}} job on Artiva: {{3}}. Compare quotes in the app before the deadline: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_quote_accepted` — artisan's quote accepted (multi-quote mode)
Params: `{{1}}` artisan first name, `{{2}}` trade, `{{3}}` agreed amount, `{{4}}` app link
> Hi {{1}}, your quote of {{3}} for the {{2}} job on Artiva was accepted. Open the app to message the client: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_support_reply` — support replied to a ticket (requester)
Params: `{{1}}` first name, `{{2}}` ticket reference (e.g. SUP-ABC234), `{{3}}` app link
> Hi {{1}}, Artiva support has replied to your ticket {{2}}. Open Artiva to read the reply and continue the conversation: {{3}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_guarantee_claim_update` — guarantee claim opened/responded/decided/paid (client + artisan)
Params: `{{1}}` first name, `{{2}}` claim status (e.g. opened, approved in full, paid), `{{3}}` amount, `{{4}}` app link
> Hi {{1}}, your Artiva guarantee claim is {{2}} ({{3}}). Open Artiva to see the details and any next step: {{4}}
> Reply STOP to stop WhatsApp alerts.

### `artiva_safety_alert` — SOS pressed; sent to the user's emergency contacts (not account holders)
Params: `{{1}}` emergency contact name, `{{2}}` first name of the person who pressed SOS, `{{3}}` trade, `{{4}}` job area/city (never exact address), `{{5}}` app link
> Hi {{1}}, safety alert from Artiva: {{2}} pressed SOS during a {{3}} job ({{4}}). Please try to reach them now. If you believe they are in immediate danger, call 112. Artiva has also alerted its admin team; Artiva is not an emergency service. Details: {{5}}
> Reply STOP to stop WhatsApp alerts.


## Behaviour notes

- Every event also writes the in-app notification, configured or not.
- Dedupe: one message per event + job + recipient + state
  (`notificationLog` collection), so webhook replays and cron re-runs cannot
  double-message. Delivery/read/failed callbacks update the log.
- Chat messages and internal admin alerts are in-app only by design.
- Scheduling/recurring notices (reschedule proposed/accepted/declined, job
  cancelled, recurring plan proposed/accepted/declined/cancelled, visit
  created/skipped/expired) are in-app only; the paid WhatsApp template is
  reserved for the day-before / 2-hours-before job reminder above, deduped
  per reminder kind + scheduled instant.
- Multi-quote notices: invitation, first quote received, and quote accepted
  use the templates above (23 templates total, including the SOS safety alert to emergency contacts, the support-reply alert and the guarantee-claim update). Later quotes, quote
  declined/closed/expired/extended, round-expired and deadline reminders are
  in-app only, so a busy round never spams WhatsApp.
- A WhatsApp failure never blocks or rolls back a payment, release, refund,
  or job transition; it is logged as `failed` with the provider error.
- Support replies: an admin reply sends `artiva_support_reply` to the
  signed-in requester (in-app copy always written) or, for a guest ticket
  with a phone number, to that number via the external-phone path (the
  guest gave it as their support contact; STOP opts out). Guests with
  email-only contact get no WhatsApp/in-app message — the reply is on
  their private ticket link, and the admin screen reports the honest
  notification status. New-ticket and requester-reply alerts to admins
  are in-app only. Deduped per reply message id.
- Safety SOS: emergency contacts are not Artiva account holders, so there is
  no in-app copy for them — delivery status (`sent` / `failed` /
  `skipped-unconfigured` / `skipped-no-optin`) is recorded on the incident
  and in `notificationLog` (phone last-4 only). A STOP reply from an
  emergency contact opts that contact out of future safety alerts. There is
  no false-alarm template: cancelling an SOS notifies admins in-app only,
  and the app tells the user to inform their contacts directly.
- Template languages: Meta approves each template per language. The bodies
  above are English (`en`). Hausa/Yoruba/Igbo/Pidgin versions must be
  submitted and approved separately; only then set
  `WHATSAPP_APPROVED_TEMPLATE_LANGUAGES` (comma-separated, e.g. `ha,yo`) so
  the backend requests that language for recipients whose Artiva profile
  language matches. Unlisted languages fall back to
  `WHATSAPP_TEMPLATE_LANGUAGE` (default `en`) — the backend never requests
  an unapproved language. In-app notification messages for core events are
  localized independently of WhatsApp approval (see `docs/I18N.md`).

- Guarantee claims: opening, responses, decisions and recorded payouts send
  `artiva_guarantee_claim_update` to the client and artisan (in-app copy
  always written), deduped per claim state/response. The admin new-claim
  alert is in-app only. The template must be approved in WhatsApp Manager
  before sends succeed; until then delivery is logged honestly as failed/
  skipped and the claim flow is never blocked.
