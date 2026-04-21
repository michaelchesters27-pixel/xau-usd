create extension if not exists pgcrypto;

create table if not exists scanner_settings (
  id integer primary key,
  scanner_code text not null,
  settings jsonb not null,
  is_default_profile boolean not null default true,
  updated_at timestamptz default now()
);

create table if not exists scanner_state (
  id integer primary key,
  scanner_code text not null,
  pair text not null,
  state text not null,
  direction text,
  order_type text,
  bias text,
  session text,
  entry numeric,
  stop numeric,
  tp1 numeric,
  tp2 numeric,
  rr_primary numeric,
  rr_extended numeric,
  progress_percent integer,
  summary text,
  key_levels jsonb,
  checklist jsonb,
  reasoning text,
  last_scan_time timestamptz,
  raw_payload jsonb,
  updated_at timestamptz default now()
);

create table if not exists trade_ideas (
  id uuid primary key default gen_random_uuid(),
  scanner_code text not null,
  pair text not null,
  state text not null,
  status text not null,
  direction text,
  order_type text,
  bias text,
  session text,
  entry numeric,
  stop numeric,
  tp1 numeric,
  tp2 numeric,
  rr_primary numeric,
  rr_extended numeric,
  progress_percent integer,
  summary text,
  checklist jsonb,
  reasoning text,
  fingerprint text unique,
  latest_candle_time timestamptz,
  expiry_time timestamptz,
  triggered_at timestamptz,
  tp1_hit_at timestamptz,
  tp2_hit_at timestamptz,
  closed_at timestamptz,
  last_checked_at timestamptz,
  outcome_price numeric,
  outcome_note text,
  scan_time timestamptz not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table if not exists scanner_runs (
  id uuid primary key default gen_random_uuid(),
  scanner_code text not null,
  pair text not null,
  state text not null,
  progress_percent integer,
  summary text,
  scan_time timestamptz not null,
  created_at timestamptz default now()
);

create index if not exists trade_ideas_scan_time_idx on trade_ideas (scan_time desc);
create index if not exists trade_ideas_status_idx on trade_ideas (status);
create index if not exists trade_ideas_last_checked_idx on trade_ideas (last_checked_at);
create index if not exists scanner_runs_scan_time_idx on scanner_runs (scan_time desc);

alter table scanner_settings enable row level security;
alter table scanner_state enable row level security;
alter table trade_ideas enable row level security;
alter table scanner_runs enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'scanner_settings' and policyname = 'Public read scanner_settings'
  ) then
    create policy "Public read scanner_settings" on scanner_settings for select using (true);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'scanner_state' and policyname = 'Public read scanner_state'
  ) then
    create policy "Public read scanner_state" on scanner_state for select using (true);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'trade_ideas' and policyname = 'Public read trade_ideas'
  ) then
    create policy "Public read trade_ideas" on trade_ideas for select using (true);
  end if;

  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'scanner_runs' and policyname = 'Public read scanner_runs'
  ) then
    create policy "Public read scanner_runs" on scanner_runs for select using (true);
  end if;
end $$;
