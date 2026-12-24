# Materials + supplier orders

Artisans can build a materials order on a funded job; the client approves
and pays into a **separate materials escrow**; an admin manages fulfilment
with the supplier **manually**. There is no supplier integration, no
automatic supplier notification, and no automatic supplier payment — the
admin contacts the supplier outside Artiva and records each manual
transfer here. Money is integer kobo throughout.

## Catalogue

- Admin CRUD: suppliers (`name`, `city`, `areas`, private `contact`
  name/phone/email/address, `active`) and items (`name`, `category`,
  `trade`, `unit`, `price_kobo`, `supplier_id`, manual `stock_status`
  `in_stock|low_stock|out_of_stock|unknown`, `active`).
  `POST /api/admin/materials/seed-examples` seeds one example supplier and
  example items as **inactive drafts with placeholder prices**; the owner
  adds real contact details, edits prices, then activates supplier *and*
  items. Seeding is idempotent and never overwrites.
- Public/artisan browse (`GET /api/materials/items`,
  `GET /api/materials/suppliers`) shows **active items from active
  suppliers only**, with search and category/trade/supplier/city/stock
  filters. Supplier contact details are private: they appear only in admin
  views, never in public, artisan, or client views.
- Deleting a supplier with items is refused (deactivate instead). Deleting
  an item never changes existing orders (prices are snapshot-frozen).

## Orders

- Only the **assigned artisan** can build an order, and only on a **funded,
  active job** (`matched`/`in_progress` with job escrow `HELD`). One open
  (unpaid) order per job at a time.
- Lines are catalogue items (snapshot unit price; `out_of_stock` items
  cannot be ordered) and/or **custom items** (name, unit, quoted unit
  price, supplier name — marked `custom`). Quantities may be fractional
  (max 3 decimals); each line total is `round(unit_price_kobo × quantity)`.
- Delivery address is the job location (snapshot); if the job has no
  location on file the artisan must supply `delivery_address`.
- Totals: `subtotal + delivery_fee + markup = total`. The delivery fee and
  the artisan **markup** (default ₦0, capped at 20% of the subtotal) are
  explicit lines the client sees before approving. The supplier-payable
  amount is `subtotal + delivery_fee`; the artisan receives nothing from
  materials money except the agreed markup, paid only after delivery.
- Unapproved orders expire after `MATERIALS_ORDER_EXPIRY_HOURS`
  (default 72h; cron `POST /api/cron/materials`, also in-process). The
  client can reject before payment. The artisan can never approve their
  own order.

## Payment — separate escrow

- `POST /api/materials/orders/:id/approve-pay` (client only) funds the
  order total into the materials escrow: Paystack cash and/or **wallet
  credit**. **Promo codes do not apply** (rejected with
  `PROMO_NOT_APPLICABLE`). Wallet funds are reserved at checkout and
  debited atomically when payment confirms; a wallet-only checkout funds
  immediately with no Paystack charge. Superseded/expired/rejected
  checkouts release the reservation.
- Paystack references are `materials_*` and share the canonical webhook
  (`/api/payments/webhook`); confirmation is idempotent and validates the
  exact cash amount. `GET /api/materials/payments/:reference/verify`
  verifies with Paystack. Materials money is **not** part of the job
  escrow: it does not change the job value, commission, or artisan payout.

## Proforma interaction — one materials path per job

Materials for a job go through **either** a materials order **or** a
proforma, never both, so the same materials cannot be paid for twice:

- Creating a materials order is blocked (`PROFORMA_EXISTS`) while a
  pending/processing/approved proforma exists on the job.
- Submitting or approving a proforma is blocked
  (`MATERIALS_ORDER_EXISTS`) while a materials order is active or was paid
  (completed/partially refunded included). A rejected/expired/unpaid
  cancelled order, or a fully refunded order, frees the proforma path.
- Materials escrow is never counted as proforma disbursement and never
  deducted from the artisan's job payout.

## Fulfilment (admin-managed)

`paid → preparing → out_for_delivery → delivered → completed`

- `preparing` requires the admin to confirm `supplier_contacted: true`
  (they contacted the supplier manually; the contact is timestamped).
- Delivery is confirmed by the client directly, by the artisan/admin
  entering the client's **delivery code** (shown only to the client/admin
  while paid/out for delivery; derived by HMAC, never stored), or with an
  uploaded **photo proof** (`POST /api/materials/orders/:id/delivery-proof`,
  private file, admin signed-link viewing).
- Supplier payouts and the artisan markup payout are **manual transfers
  recorded by admin** (`POST /api/admin/materials/orders/:id/payouts`:
  kind, amount, transfer reference, date, note; duplicate references and
  idempotency keys are guarded; totals cannot exceed the payable amounts).
  Supplier payouts can be recorded once paid; markup only after delivery.
  `completed` requires both to be fully recorded. Nothing here claims an
  automatic payment was sent.
- An open job dispute freezes materials money movement (create, pay,
  advance, payout, refund) with `409 DISPUTE_FROZEN`; confirming delivery
  is still allowed because it records a fact.

## Cancel / refund

- Unpaid: client or artisan cancels; no money moves.
- Paid, before `preparing`: **full refund** to the client — wallet portion
  re-credited to the wallet, cash portion refunded via Paystack. If a
  manual payout was already recorded, only an admin can cancel and the
  refund cannot exceed what has not been paid out.
- `preparing`/`out_for_delivery`: **admin only**, with an explicit
  `refund_amount_kobo` and reason (partial allowed; the retained amount
  can still be paid to the supplier and is recorded as such).
- `delivered`/`completed`: no refund here — open a dispute on the job.
- Refund legs are idempotent (wallet re-credit key, recorded cash leg), so
  a failed refund can be retried safely at the same amount.

## Analytics

`GET /api/admin/materials/analytics?from=&to=` and the `materials` section
of `GET /api/admin/analytics`: materials GMV (order totals paid in the
period, gross), orders created/paid/completed, refunds and refund rate,
average fulfilment hours (paid → delivered), top items and top suppliers,
plus current by-status counts and materials escrow held (paid totals minus
manual payouts recorded). The ops queue (`GET /api/admin/ops`) lists
materials orders needing admin action.

## Configuration

- `MATERIALS_CODE_SECRET` (or `FILE_LINK_SECRET`): delivery-code HMAC
  secret. Unset = per-boot random; codes rotate on restart (fail-closed).
- `MATERIALS_ORDER_EXPIRY_HOURS`: unapproved-order lifetime (default 72).
- Client/artisan notifications are in-app only (`materials_order_*` events;
  no WhatsApp template). Suppliers are contacted by admin manually.
