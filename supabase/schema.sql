-- =============================================================================
-- Immersion FR — Schéma Supabase complet (Tables + Vue + RLS strict + Storage)
-- Copie-colle tout ce fichier dans : Supabase Dashboard -> SQL Editor -> Run
-- Idempotent : peut être relancé sans danger.
-- =============================================================================

-- 1. Profil / réglages utilisateur
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  name text not null default 'Yasser',
  start_hours numeric(8, 2) not null default 0 check (start_hours >= 0),
  updated_at timestamptz not null default now()
);

-- 2. Sessions d'écoute (1 ligne par session/appareil -> cumul multi-appareils exact)
create table if not exists public.sessions (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,                       -- journée logique (reset à 03:00 Maroc)
  device text not null default 'pc',       -- 'pc' | 'mobile'
  seconds integer not null default 0 check (seconds >= 0),
  content_id text,
  content_title text,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_sessions_user_day
  on public.sessions (user_id, day);

create index if not exists idx_sessions_user_updated
  on public.sessions (user_id, updated_at desc);

-- Vue de cumul journalier (security_invoker = true => respecte le RLS de sessions)
create or replace view public.day_totals
with (security_invoker = true) as
select
  user_id,
  day,
  coalesce(sum(seconds), 0)::integer as seconds
from public.sessions
group by user_id, day;

-- 3. État journalier (validation, grâce +5 min, joker 3aya, tentatives refusées)
create table if not exists public.days (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  validated_at timestamptz,
  grace_used boolean not null default false,
  joker jsonb,                             -- { reason, category, answers, at }
  refused_attempts integer not null default 0 check (refused_attempts >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

-- 4. Périodes Mode Imtihan (preuve texte/screenshot, check-ins, extensions, radar)
create table if not exists public.exam_periods (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  start_day date not null,
  end_day date not null,
  reason text not null,
  proof_text text not null default '',
  proof_image text,                        -- 'storage:exam-proofs/<uid>/<file>.jpg' ou base64
  extensions integer not null default 0 check (extensions >= 0),
  baqi_count integer not null default 0 check (baqi_count >= 0),
  last_checkin date,
  status text not null default 'active' check (status in ('active', 'ended', 'cancelled')),
  ended_on date,
  history jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_exam_periods_user_status
  on public.exam_periods (user_id, status, end_day);

-- 5. Contenu personnel ajouté hors Google Sheet
create table if not exists public.custom_content (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  url text not null,
  level integer not null default 1 check (level between 1 and 7),
  type text not null default 'video' check (type in ('video', 'podcast')),
  platform text not null default 'web',
  video_id text,
  yt jsonb,
  notes text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_custom_content_user
  on public.custom_content (user_id, created_at);

-- 6. Journal des notifications Telegram (anti-répétition + anti-doublon par créneau)
create table if not exists public.sent_notifications (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,                       -- journée logique Maroc
  slot text not null check (slot in ('midi', 'soir', 'nuit', 'exam_checkin')),
  category text not null,
  message_id text not null,
  message_text text not null,
  sent_at timestamptz not null default now(),
  unique (user_id, day, slot)
);

create index if not exists idx_sent_notifications_user_sent
  on public.sent_notifications (user_id, sent_at desc);

-- =============================================================================
-- Trigger générique updated_at
-- =============================================================================
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_user_settings_updated on public.user_settings;
create trigger trg_user_settings_updated
  before update on public.user_settings
  for each row execute function public.set_updated_at();

drop trigger if exists trg_days_updated on public.days;
create trigger trg_days_updated
  before update on public.days
  for each row execute function public.set_updated_at();

drop trigger if exists trg_exam_periods_updated on public.exam_periods;
create trigger trg_exam_periods_updated
  before update on public.exam_periods
  for each row execute function public.set_updated_at();

-- =============================================================================
-- Row Level Security (RLS) — accès strictement privé à ton compte
-- =============================================================================
alter table public.user_settings enable row level security;
alter table public.sessions enable row level security;
alter table public.days enable row level security;
alter table public.exam_periods enable row level security;
alter table public.custom_content enable row level security;
alter table public.sent_notifications enable row level security;

drop policy if exists "user_settings_own" on public.user_settings;
create policy "user_settings_own" on public.user_settings
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "sessions_own" on public.sessions;
create policy "sessions_own" on public.sessions
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "days_own" on public.days;
create policy "days_own" on public.days
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "exam_periods_own" on public.exam_periods;
create policy "exam_periods_own" on public.exam_periods
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "custom_content_own" on public.custom_content;
create policy "custom_content_own" on public.custom_content
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Le script Telegram (service_role) écrit librement ; l'utilisateur peut lire son historique
drop policy if exists "sent_notifications_own_read" on public.sent_notifications;
create policy "sent_notifications_own_read" on public.sent_notifications
  for select to authenticated
  using (auth.uid() = user_id);

-- =============================================================================
-- Storage Bucket privé pour les screenshots de preuve (Mode Imtihan)
-- =============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'exam-proofs',
  'exam-proofs',
  false,
  5242880, -- 5 Mo max
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "exam_proofs_select_own" on storage.objects;
create policy "exam_proofs_select_own" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'exam-proofs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "exam_proofs_insert_own" on storage.objects;
create policy "exam_proofs_insert_own" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'exam-proofs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "exam_proofs_update_own" on storage.objects;
create policy "exam_proofs_update_own" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'exam-proofs'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'exam-proofs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "exam_proofs_delete_own" on storage.objects;
create policy "exam_proofs_delete_own" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'exam-proofs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
