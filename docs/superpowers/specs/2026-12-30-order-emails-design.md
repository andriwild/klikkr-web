# Order emails, postal receipts, newsletter removal

Status: draft, waiting for Andri's approval. Date: 2026-12-30.

"Decided" marks Andri's decisions. "Proposal" marks calls made while writing.

## Intent

Customers get two mails: an order confirmation after payment, and the delivery
note once Andri has shipped the parcel. The thank-you page and the terms already
promise the confirmation, but no code sends it.

## Decided

- Both mails leave through our own mailbox `support@klikkr.ch` over SMTP, as in
  synci. No Brevo.
- The dashboard server (klikkr-admin) sends both mails.
- The delivery note goes out on a click, never automatically.
- Andri can upload the postal receipt in the dashboard as a safeguard. He types
  the tracking number himself; it is not read from the receipt.
- Prices stay in the mailed delivery note. The confirmation has no serial numbers.
- The newsletter is removed.

## Non-goals

- No mails for orders that exist before the rollout, and none for `promo_deliveries`.
- No tracking-number recognition, no marketing content in these mails.
- No change to the scanner app.

## Approaches

1. **Dashboard sends, webhook only queues (picked).** One sender, one set of
   templates, one password. If the server is down, mails wait in the database.
2. Webhook sends the confirmation itself. Independent of the dashboard, but needs
   a second sender, and Supabase restricts outgoing mail ports.
3. Brevo API. Rejected: Andri wants to drop the service.

## 1. Database (migration in klikkr-web)

- `orders.language`: text, null, one of de/en/fr/it. Source: Stripe `session.locale`.
- `order_emails`: `id`, `order_id`, `type` (`order_confirmation`, `delivery_note`),
  `status` (`pending`, `sending`, `sent`, `failed`, `cancelled`), `recipient`,
  `attempts`, `next_attempt_at`, `last_error`, `message_id`, `created_at`,
  `sent_at`. Unique on (`order_id`, `type`).
- `order_receipts`: `id`, `order_id`, `storage_path`, `file_name`, `mime_type`,
  `created_at`. An order can have several.
- Private storage bucket `order-receipts`.
- RLS on, no access for `anon` and `authenticated`, as in `admin_revoked_sessions`.
- Function `record_order(...)`: stores order, products, items and the pending
  confirmation in **one transaction**. A session that is already stored returns
  the existing order and changes nothing.

Existing orders have no `order_emails` row, so they never get a confirmation. That
replaces a cutoff date.

## 2. Webhook (klikkr-web)

- Load the line items from Stripe first, then call `record_order`.
- Any failure returns 500, so Stripe retries. A repeated event returns 200.
  This fixes the permanent loss of items and the endless 500 on retries.
- Remove the newsletter block. Stop logging customer addresses.

## 3. Sending (klikkr-admin)

- `Mailer` interface with an SMTP implementation (nodemailer). Templates are pure
  functions from order data to subject, text and HTML.
- A worker started in `instrumentation.ts` checks for due mails every 60 seconds.
  It claims a row with a conditional update (`pending` to `sending`) before sending.
- Definite failures are retried after 5 min, 30 min, 2 h and 12 h, then `failed`.
- If the process dies while sending, the outcome is unknown. Such a row becomes
  `failed` with the note "outcome unknown" and is **not** resent automatically.
- Cancelled orders: the confirmation becomes `cancelled`. Orders on hold: it waits
  until the order is released.
- Without a recipient address the mail becomes `failed` with a clear reason.
- Configuration: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`,
  `MAIL_WORKER_ENABLED`, `MAIL_REDIRECT_TO`. Andri has already set `MAIL_PASSWORD`
  in the server's `.env`. The worker is off by default, so a
  local dev server on the production database cannot mail customers.
  `MAIL_REDIRECT_TO` sends every mail to that one address.
- The SMTP login is checked at startup and logged, as in synci.

## 4. Mail content

- **Confirmation** (de/en/fr/it): order number, items, shipping, total, shipping and
  billing address, seller details, links to terms, withdrawal information in the
  mail itself. It states that we accept the order, because the terms make this mail
  the acceptance of the contract.
- **Delivery note**: short text, tracking link if there is a number, PDF attached.
- Language: `orders.language`, else derived from the country as today, else English.

## 5. Dashboard

- Shipping card: tracking number (as today), receipt upload and list. JPG, PNG and
  PDF up to 10 MB, checked by content. Upload and download through routes that
  call `hasSession()`.
- Button "Per Mail senden" opens a preview with recipient, subject, text and PDF.
  Enabled only when the order is shipped, not cancelled, not on hold, and the PDF
  exists. A missing tracking number or receipt shows a hint but does not block.
- The click queues the mail and sends it at once.
- Badge per mail: open, sent (with date), failed (with reason). "Erneut senden" is
  a separate, confirmed action.
- All writes go through `confirmDbWrite()`, as the repo requires.

## 6. Delivery note fixes

- "Darmersellen" becomes "Dagmersellen" in klikkr-admin and klikkr-docs.
- The date is the creation date of the delivery note, not the order date.
- The document language defaults to `orders.language`.
- Serial numbers show only if they were scanned (already so today).

## 7. Newsletter removal (separate branch in klikkr-web)

- Remove form, footer variant, cart checkbox, both confirmation pages, translations,
  the `newsletter-signup` function with its config, and the checkout metadata.
- Remove Cloudflare Turnstile: only the newsletter form uses it.
- Privacy policy (de/en): drop newsletter, Brevo and Turnstile; describe the order
  mails and their mail host.

## Testing

- Test first: templates, languages, worker states and retries, receipt validation,
  webhook retry, and `record_order` against a local Supabase.
- klikkr-admin has no tests yet: add vitest. klikkr-web uses Deno tests for functions.
- End to end with Stripe test mode, a local mail catcher, then `MAIL_REDIRECT_TO`.
- A separate code review at the end.

## Rollout (each step only with Andri's explicit yes)

1. Migration. 2. Dashboard with `MAIL_REDIRECT_TO`. 3. Webhook. 4. Check SPF and
   DKIM on a real test mail, fix DNS if needed. 5. Remove the redirect,
   then resend the orders that the list marks with "Mail prüfen" (their mail went
   only to the test address). 6. Newsletter
   removal, then delete the deployed function, its secrets and the Brevo contacts.

## Open

- Whether the dashboard host can reach the SMTP server.
- Whether klikkr.ch mail from Hetzner is DKIM-signed.
- Legal check of confirmation wording and withdrawal information (Andri).
