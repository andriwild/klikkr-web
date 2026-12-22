-- Anonyme Nutzungsereignisse der Klikkr App (Edge Function app-events).
-- Keine Personendaten: device_day_id ist eine Zufalls-ID, die das Gerät
-- täglich neu erzeugt. IP und User-Agent werden nicht gespeichert.
-- Nur der Service-Role-Key greift zu; anon und authenticated haben keinen
-- Zugriff auf Tabelle und Funktionen.

create table if not exists public.app_events (
  id bigint generated always as identity primary key,
  received_at timestamptz not null default now(),
  occurred_at timestamptz not null,
  -- Stunde und Wochentag in der Zeitzone des Geräts (aus dem Offset von
  -- occurred_at), damit "wann wird gespielt" nicht von der Server-Zeitzone
  -- abhängt.
  local_hour smallint check (local_hour between 0 and 23),
  local_weekday smallint check (local_weekday between 1 and 7), -- 1 = Mo, 7 = So
  device_day_id uuid not null,
  platform text check (platform in ('ios', 'android')),
  app_version text check (app_version ~ '^\d+\.\d+\.\d+$'),
  locale text check (locale in ('de', 'en', 'fr', 'it')),
  name text not null check (name in (
    'app_opened', 'match_started', 'match_finished', 'tournament_started',
    'mirror_connected', 'klikkr_paired'
  )),
  sport text check (sport in (
    'tennis', 'padel', 'squash', 'tableTennis', 'badminton', 'pickleball'
  )),
  input_mode text check (input_mode in (
    'swipeMode', 'oneKlikkrMode', 'duelMode', 'tournamentMode'
  )),
  team_format text check (team_format in ('singles', 'doubles')),
  countdown boolean,
  tournament boolean,
  duration_min smallint check (duration_min between 0 and 600)
);

create index if not exists app_events_occurred_at_idx
  on public.app_events (occurred_at);
create index if not exists app_events_device_day_received_idx
  on public.app_events (device_day_id, received_at);

alter table public.app_events enable row level security;
revoke all on table public.app_events from anon, authenticated;


-- Schreibt einen Batch der Edge Function, aber nur, wenn die device_day_id
-- am aktuellen UTC-Tag damit höchstens p_daily_limit Ereignisse hat.
-- Zählen und Einfügen laufen unter einem Advisory-Lock pro ID, damit
-- parallele Requests das Limit nicht umgehen. Gibt false zurück, wenn das
-- Limit greift (die Function antwortet dann mit 429).
create or replace function public.app_events_ingest(
  p_device_day_id uuid,
  p_events jsonb,
  p_daily_limit integer
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_stored integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('app_events:' || p_device_day_id::text, 0));

  select count(*) into v_stored
  from public.app_events
  where device_day_id = p_device_day_id
    and received_at >= date_trunc('day', now(), 'UTC');

  if v_stored + jsonb_array_length(p_events) > p_daily_limit then
    return false;
  end if;

  insert into public.app_events (
    occurred_at, local_hour, local_weekday, device_day_id, platform,
    app_version, locale, name, sport, input_mode, team_format, countdown,
    tournament, duration_min
  )
  select
    e.occurred_at, e.local_hour, e.local_weekday, p_device_day_id, e.platform,
    e.app_version, e.locale, e.name, e.sport, e.input_mode, e.team_format,
    e.countdown, e.tournament, e.duration_min
  from jsonb_to_recordset(p_events) as e(
    occurred_at timestamptz,
    local_hour smallint,
    local_weekday smallint,
    platform text,
    app_version text,
    locale text,
    name text,
    sport text,
    input_mode text,
    team_format text,
    countdown boolean,
    tournament boolean,
    duration_min smallint
  );

  return true;
end;
$$;

revoke execute on function public.app_events_ingest(uuid, jsonb, integer)
  from public, anon, authenticated;
grant execute on function public.app_events_ingest(uuid, jsonb, integer)
  to service_role;


-- Auswertung für das Admin-Dashboard (klikkr-admin, Service-Role-Key).
-- Zeitraum: p_from <= occurred_at < p_to. "Tag" = Kalendertag von
-- occurred_at in Europe/Zurich; by_hour/by_weekday nutzen dagegen die
-- Ortszeit des Geräts. "matches" = Anzahl match_started.
-- Arrays enthalten nur Werte mit Daten (keine Lücken-Füllung) und sind leer,
-- wenn es im Zeitraum nichts gibt.
create or replace function public.app_usage_summary(
  p_from timestamptz,
  p_to timestamptz
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with ev as (
    select
      e.*,
      (e.occurred_at at time zone 'Europe/Zurich')::date as day
    from public.app_events e
    where e.occurred_at >= p_from
      and e.occurred_at < p_to
  ),
  started as (
    select * from ev where name = 'match_started'
  ),
  per_day as (
    select
      day,
      count(distinct device_day_id) as active_devices,
      count(*) filter (where name = 'match_started') as matches
    from ev
    group by day
  ),
  per_day_sport as (
    select day, sport, count(*) as matches
    from started
    group by day, sport
  ),
  per_hour as (
    select local_hour as hour, count(*) as matches
    from started
    where local_hour is not null
    group by local_hour
  ),
  per_weekday as (
    select local_weekday as weekday, count(*) as matches
    from started
    where local_weekday is not null
    group by local_weekday
  ),
  per_sport as (
    select
      sport,
      count(*) filter (where name = 'match_started') as matches,
      round(avg(duration_min) filter (where name = 'match_finished'), 1) as avg_duration_min
    from ev
    where name in ('match_started', 'match_finished')
    group by sport
  ),
  per_input_mode as (
    select input_mode, count(*) as matches
    from started
    group by input_mode
  ),
  per_version as (
    select app_version, platform, count(distinct device_day_id) as devices
    from ev
    group by app_version, platform
  ),
  per_day_version as (
    select day, app_version, count(distinct device_day_id) as devices
    from ev
    group by day, app_version
  )
  select jsonb_build_object(
    'totals', jsonb_build_object(
      'active_device_days', coalesce((select sum(active_devices) from per_day), 0)::bigint,
      'events', (select count(*) from ev),
      'matches_started', (select count(*) from started),
      'matches_finished', (select count(*) from ev where name = 'match_finished')
    ),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object(
        'day', to_char(day, 'YYYY-MM-DD'),
        'active_devices', active_devices,
        'matches', matches
      ) order by day)
      from per_day
    ), '[]'::jsonb),
    'matches_by_day_sport', coalesce((
      select jsonb_agg(jsonb_build_object(
        'day', to_char(day, 'YYYY-MM-DD'),
        'sport', sport,
        'matches', matches
      ) order by day, matches desc, sport)
      from per_day_sport
    ), '[]'::jsonb),
    'by_hour', coalesce((
      select jsonb_agg(jsonb_build_object('hour', hour, 'matches', matches) order by hour)
      from per_hour
    ), '[]'::jsonb),
    'by_weekday', coalesce((
      select jsonb_agg(jsonb_build_object('weekday', weekday, 'matches', matches) order by weekday)
      from per_weekday
    ), '[]'::jsonb),
    'sports', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sport', sport,
        'matches', matches,
        'avg_duration_min', avg_duration_min
      ) order by matches desc, sport)
      from per_sport
    ), '[]'::jsonb),
    'input_modes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'input_mode', input_mode,
        'matches', matches
      ) order by matches desc, input_mode)
      from per_input_mode
    ), '[]'::jsonb),
    'versions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'app_version', app_version,
        'platform', platform,
        'devices', devices
      ) order by devices desc, string_to_array(app_version, '.')::numeric[] desc, platform)
      from per_version
    ), '[]'::jsonb),
    'versions_by_day', coalesce((
      select jsonb_agg(jsonb_build_object(
        'day', to_char(day, 'YYYY-MM-DD'),
        'app_version', app_version,
        'devices', devices
      ) order by day, string_to_array(app_version, '.')::numeric[])
      from per_day_version
    ), '[]'::jsonb)
  );
$$;

revoke execute on function public.app_usage_summary(timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.app_usage_summary(timestamptz, timestamptz)
  to service_role;


-- Aufbewahrung: täglich um 03:17 UTC alles löschen, was älter als 13 Monate
-- ist. pg_cron ist auf Supabase vorinstalliert und wird hier nur aktiviert;
-- cron.schedule mit demselben Namen überschreibt einen bestehenden Job.
create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule(
  'app-events-retention',
  '17 3 * * *',
  $$delete from public.app_events where occurred_at < now() - interval '13 months'$$
);
