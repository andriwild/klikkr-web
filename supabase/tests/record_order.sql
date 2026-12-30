-- Prüft record_order() und die Zugriffsrechte der Mail-Tabellen.
-- Lokal ausführen: psql "$DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/record_order.sql
-- Alles läuft in einer Transaktion und wird zurückgerollt.
begin;

create function pg_temp.sample_order(p_session text) returns jsonb language sql as $$
  select jsonb_build_object(
    'stripe_session_id', p_session, 'payment_intent_id', 'pi_1',
    'customer_email', 'a@example.com', 'customer_name', 'Anna',
    'customer_phone', null, 'billing_address', 'Weg 1, 8000 Zürich, CH',
    'shipping_name', 'Anna', 'shipping_address', 'Weg 1, 8000 Zürich, CH',
    'amount_total', 5900, 'shipping_amount_cents', 900, 'currency', 'chf',
    'payment_status', 'paid', 'risk_level', 'normal',
    'three_d_secure', null, 'language', 'fr')
$$;

do $$
declare
  items jsonb := '[
    {"name":"Klikkr","sku":"test_sku_1","unit":"Stk.","quantity":2,"unit_price_cents":2000},
    {"name":"Halter","sku":"test_sku_2","unit":"Stk.","quantity":1,"unit_price_cents":1000}]';
  first record;
  again record;
begin
  select * into first from public.record_order(pg_temp.sample_order('cs_a'), items);
  assert first.created, 'first call must create the order';
  assert (select language from public.orders where id = first.order_id) = 'fr', 'language';
  assert (select amount_total from public.orders where id = first.order_id) = 5900, 'amount';
  assert (select count(*) from public.order_items where order_id = first.order_id) = 2, 'items';
  assert (select count(*) from public.order_emails
          where order_id = first.order_id and type = 'order_confirmation'
            and status = 'pending' and recipient = 'a@example.com') = 1, 'pending mail';

  -- Stripe wiederholt das Event: nichts darf doppelt entstehen.
  select * into again from public.record_order(pg_temp.sample_order('cs_a'), items);
  assert not again.created and again.order_id = first.order_id, 'repeat returns the same order';
  assert (select count(*) from public.order_items where order_id = first.order_id) = 2, 'items once';
  assert (select count(*) from public.order_emails where order_id = first.order_id) = 1, 'mail once';

  -- Eine kaputte Position verwirft die ganze Bestellung.
  begin
    perform public.record_order(pg_temp.sample_order('cs_b'),
      '[{"name":"X","sku":"test_sku_3","unit":"Stk.","quantity":1,"unit_price_cents":null}]');
    raise exception 'broken item was accepted';
  exception when not_null_violation then null;
  end;
  assert not exists (select 1 from public.orders where stripe_session_id = 'cs_b'), 'rollback';

  begin
    perform public.record_order(pg_temp.sample_order('cs_c'), '[]');
    raise exception 'empty order was accepted';
  exception when invalid_parameter_value then null;
  end;

  assert not has_function_privilege('anon', 'public.record_order(jsonb, jsonb)', 'execute'), 'anon execute';
  assert not has_function_privilege('authenticated', 'public.record_order(jsonb, jsonb)', 'execute'), 'authenticated execute';
  assert has_function_privilege('service_role', 'public.record_order(jsonb, jsonb)', 'execute'), 'service_role execute';
  assert not has_table_privilege('anon', 'public.order_emails', 'select'), 'anon order_emails';
  assert not has_table_privilege('anon', 'public.order_receipts', 'select'), 'anon order_receipts';
  assert (select not public from storage.buckets where id = 'order-receipts'), 'private bucket';
end $$;

-- Der Webhook ruft die Funktion als service_role auf.
set local role service_role;
select created from public.record_order(pg_temp.sample_order('cs_d'),
  '[{"name":"Klikkr","sku":"test_sku_1","unit":"Stk.","quantity":1,"unit_price_cents":2000}]');
rollback;
\echo record_order: ok
