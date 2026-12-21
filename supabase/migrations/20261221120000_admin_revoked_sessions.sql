-- Abgemeldete Sessions des Admin-Dashboards (klikkr-admin). Ein Eintrag
-- sperrt das JWT mit dieser jti bis zu seinem Ablauf. Nur der Service-Role-
-- Key des Admins greift zu; anon und authenticated haben keinen Zugriff.
create table if not exists public.admin_revoked_sessions (
  jti text primary key,
  expires_at timestamptz not null,
  revoked_at timestamptz not null default now()
);

alter table public.admin_revoked_sessions enable row level security;
revoke all on table public.admin_revoked_sessions from anon, authenticated;
