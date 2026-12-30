-- Bestellmails (Bestellbestätigung, Lieferschein) und Postbelege.
-- Der Stripe-Webhook legt die Bestätigung als «pending» an, das
-- Admin-Dashboard (klikkr-admin) verschickt sie. Nur der Service-Role-Key
-- greift zu; anon und authenticated haben keinen Zugriff.

-- Sprache des Shops beim Bezahlen (Stripe session.locale). NULL bei
-- Bestellungen vor dieser Migration.
alter table public.orders
  add column if not exists language text
  check (language in ('de', 'en', 'fr', 'it'));

create table public.order_emails (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  type text not null check (type in ('order_confirmation', 'delivery_note')),
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  -- Kundenadresse. sent_to ist die Adresse, an die wirklich verschickt
  -- wurde: im Testbetrieb (MAIL_REDIRECT_TO) ist das nicht der Kunde.
  recipient text,
  sent_to text,
  -- Verschickt, aber nur an die Testadresse: Der Kunde hat nichts erhalten.
  test_only boolean not null
    generated always as (status = 'sent' and sent_to is distinct from recipient) stored,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  last_error text,
  message_id text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  -- Verhindert doppelte Mails: ein Eintrag pro Bestellung und Mailtyp.
  unique (order_id, type)
);

create index order_emails_open_idx
  on public.order_emails (next_attempt_at)
  where status in ('pending', 'sending');

alter table public.order_emails enable row level security;
revoke all on table public.order_emails from anon, authenticated;
grant select, insert, update on table public.order_emails to service_role;

-- Fotos oder PDFs der Postquittung, zur Sicherung.
create table public.order_receipts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null,
  mime_type text not null
    check (mime_type in ('image/jpeg', 'image/png', 'application/pdf')),
  created_at timestamptz not null default now()
);

create index order_receipts_order_id_idx on public.order_receipts (order_id);

alter table public.order_receipts enable row level security;
revoke all on table public.order_receipts from anon, authenticated;
grant select, insert on table public.order_receipts to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'order-receipts', 'order-receipts', false, 10485760,
  array['image/jpeg', 'image/png', 'application/pdf']
)
on conflict (id) do nothing;

-- Speichert Bestellung, Positionen und die offene Bestätigungsmail in einer
-- Transaktion. Wiederholt Stripe das Event, kommt die vorhandene Bestellung
-- zurück (created = false) und nichts wird verändert.
create function public.record_order(p_order jsonb, p_items jsonb)
returns table (order_id uuid, created boolean)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_order_id uuid;
  v_product_id uuid;
  v_item jsonb;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'order has no items' using errcode = 'invalid_parameter_value';
  end if;

  insert into public.orders (
    stripe_session_id, payment_intent_id, customer_email, customer_name,
    customer_phone, billing_address, shipping_name, shipping_address,
    amount_total, shipping_amount_cents, currency, payment_status,
    risk_level, three_d_secure, language
  ) values (
    p_order->>'stripe_session_id', p_order->>'payment_intent_id',
    p_order->>'customer_email', p_order->>'customer_name',
    p_order->>'customer_phone', p_order->>'billing_address',
    p_order->>'shipping_name', p_order->>'shipping_address',
    (p_order->>'amount_total')::integer,
    (p_order->>'shipping_amount_cents')::integer,
    p_order->>'currency', p_order->>'payment_status',
    p_order->>'risk_level', p_order->>'three_d_secure', p_order->>'language'
  )
  on conflict (stripe_session_id) do nothing
  returning id into v_order_id;

  if v_order_id is null then
    return query
      select o.id, false from public.orders o
      where o.stripe_session_id = p_order->>'stripe_session_id';
    return;
  end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into public.products (name, sku, unit)
    values (v_item->>'name', v_item->>'sku', v_item->>'unit')
    on conflict (sku) do update set name = excluded.name, unit = excluded.unit
    returning id into v_product_id;

    insert into public.order_items (order_id, product_id, quantity, unit_price_cents)
    values (
      v_order_id, v_product_id,
      (v_item->>'quantity')::integer, (v_item->>'unit_price_cents')::integer
    );
  end loop;

  insert into public.order_emails (order_id, type, recipient)
  values (v_order_id, 'order_confirmation', p_order->>'customer_email');

  return query select v_order_id, true;
end;
$$;

revoke execute on function public.record_order(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.record_order(jsonb, jsonb) to service_role;
