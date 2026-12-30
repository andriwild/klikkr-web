# Order Emails Implementation Plan

> **For agentic workers:** execute task by task, test first. Execution: inline in one
> session (Andri said "go"), then one separate code review over all branches.

**Goal:** Customers get an order confirmation automatically and the delivery note on a click; postal receipts are stored; the newsletter is gone.

**Architecture:** The Stripe webhook stores order, items and a pending mail in one database transaction. The klikkr-admin server claims due rows in `order_emails` and sends them over SMTP. Sending logic depends on two small interfaces (`Mailer`, `OrderEmailStore`), so it is tested without network or database.

**Tech Stack:** Postgres/Supabase, Deno (webhook), Next.js 15 + nodemailer + vitest (admin), Astro/React (shop).

**Spec:** `docs/superpowers/specs/2026-12-30-order-emails-design.md`

## Global Constraints

- Branches: `feat/order-emails` (klikkr-web, klikkr-admin), `chore/remove-newsletter` (klikkr-web, on top), `fix/delivery-note-sender` (klikkr-docs).
- No deploy, no production migration, no push to `main`, no real customer mail.
- Sender `support@klikkr.ch`. Env: `MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`, `MAIL_WORKER_ENABLED`, `MAIL_REDIRECT_TO`.
- Every server action and route checks the session itself; every DB write from the UI goes through `confirmDbWrite()`.
- No customer data in logs. Local ports 5520-5529 only.

## Review Focus

- The SMTP connection drops after the message was handed over: never resend automatically.
- Two workers (deploy overlap) or a double click see the same row: only one sends.
- Stripe repeats an event, also in parallel: one order, one set of items, one mail.
- Customer names and products with `<`, `&` or line breaks: escaped in HTML, no header injection.
- A test redirect is active while a real order arrives: the dashboard must show that the customer got nothing.

## Task 1: Schema (klikkr-web)

Files: `supabase/migrations/20261230120000_order_emails.sql`, `supabase/tests/record_order.sql`.

Produces: `orders.language`, `order_emails` (spec columns plus `claimed_at`, `sent_to`), `order_receipts`, bucket `order-receipts`, `record_order(p_order jsonb, p_items jsonb) returns table (order_id uuid, created boolean)`; execute for `service_role` only.

- [ ] SQL test: first call creates order, items and one pending mail; second call returns the same id with `created = false` and adds nothing; an invalid item rolls everything back; `anon` cannot execute or read.
- [ ] Run it against a local Supabase, see it fail, write the migration, see it pass, commit.

## Task 2: Webhook (klikkr-web)

Files: `supabase/functions/stripe-webhook/order.ts` (pure mapping), `order.test.ts`, `index.ts`.

Produces: `buildOrderPayload(session, risk)`, `buildItemsPayload(lineItems)`, `orderLanguage(locale)`.

- [ ] Deno tests: locale mapping (`de-CH` to `de`, `auto` to null), missing mail gives a null recipient, unit price from `amount_total / quantity`, unknown product fallback.
- [ ] Load all line items first, call `record_order`, return 500 on any failure, drop customer addresses from logs. Commit.

## Task 3: Sending core (klikkr-admin)

Files: `vitest.config.ts`, `src/lib/mail/{types,config,mailer,smtp-mailer,store,supabase-store,dispatcher}.ts` with tests next to them.

Produces: `Mailer.send(mail): Promise<SendResult>` with `SendResult = {ok: true, messageId} | {ok: false, kind: "retry" | "permanent" | "unknown", error}`; `dispatchEmail(id, deps)`; `dispatchDue(deps)`.

- [ ] Tests: claim lost means no send; retry delays 5, 30, 120, 720 min, then failed; permanent and unknown fail at once; cancelled order; order on hold waits; no recipient; redirect stored in `sent_to`; stale `sending` row fails with "outcome unknown".
- [ ] Implement, commit.

## Task 4: Mail content (klikkr-admin)

Files: `src/lib/mail/{layout,confirmation,delivery-note,withdrawal,compose}.ts` with tests; `src/lib/delivery-i18n.ts`, `src/lib/delivery-data.ts`, `delivery/template.typ`.

- [ ] Tests: all four languages, escaping, withdrawal notice only outside CH, tracking link only with a number, PDF attached, order language before country, delivery note date.
- [ ] Implement, commit.

## Task 5: Dashboard (klikkr-admin)

Files: `src/lib/receipts.ts` with test, `src/app/api/orders/[id]/receipts/route.ts`, `src/app/api/receipts/[id]/route.ts`, `src/app/(app)/orders/[id]/{mail-actions.ts,mail-panel.tsx,receipt-upload.tsx,page.tsx}`, `src/app/(app)/orders/page.tsx`, `src/instrumentation.ts`, `.env.example`, `DEPLOY.md`, `CLAUDE.md`.

- [ ] Tests: receipt type by content, size limit, file-name cleaning, send preconditions.
- [ ] Implement, verify in the browser against local Supabase and a local mail catcher, commit.

## Task 6: klikkr-docs

- [ ] Fix the town and the delivery note date in the generator, commit.

## Task 7: Newsletter removal (klikkr-web)

- [ ] Remove everything listed in the spec, section 7; update the privacy policy; build, lint, search for leftovers, commit.

## Task 8: Review

- [ ] Separate code review over all branches, fix findings, run all checks again.
