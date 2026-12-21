-- Empfängername aus der Stripe-Lieferadresse. customer_name ist der Name der
-- Rechnungsadresse (Karteninhaber) und kann vom Paketempfänger abweichen.
alter table public.orders
  add column if not exists shipping_name text;
