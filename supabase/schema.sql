-- The Quiet Volume: Supabase Schema, RLS & Private Storage Bucket
--
-- Auth Requirements (configure in Supabase Dashboard -> Authentication -> Providers):
-- 1. Enable "Anonymous Sign-Ins" for automatic guest sessions.
-- 2. Disable "Confirm email" on the Email provider so username-only
--    @quietvolume.local accounts work without email verification.

-- 1. Profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique,
  is_guest boolean not null default true,
  storage_bytes bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "profiles_select_own"
  on public.profiles for select
  to authenticated
  using ( (select auth.uid()) = id );

create policy "profiles_insert_own"
  on public.profiles for insert
  to authenticated
  with check ( (select auth.uid()) = id );

create policy "profiles_update_own"
  on public.profiles for update
  to authenticated
  using ( (select auth.uid()) = id )
  with check ( (select auth.uid()) = id );

-- 2. User Settings
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  settings jsonb not null default '{}'::jsonb,
  updated_at bigint not null default 0
);

alter table public.user_settings enable row level security;

create policy "user_settings_select_own"
  on public.user_settings for select
  to authenticated
  using ( (select auth.uid()) = user_id );

create policy "user_settings_insert_own"
  on public.user_settings for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

create policy "user_settings_update_own"
  on public.user_settings for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

-- 3. Volumes (books, reading progress, highlights, margin notes)
create table if not exists public.volumes (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  title text not null,
  author text,
  data jsonb not null,
  last_opened_at bigint not null default 0,
  updated_at bigint not null default 0,
  deleted boolean not null default false,
  primary key (user_id, id)
);

create index if not exists idx_volumes_user_updated on public.volumes (user_id, updated_at desc);

alter table public.volumes enable row level security;

create policy "volumes_select_own"
  on public.volumes for select
  to authenticated
  using ( (select auth.uid()) = user_id );

create policy "volumes_insert_own"
  on public.volumes for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

create policy "volumes_update_own"
  on public.volumes for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

create policy "volumes_delete_own"
  on public.volumes for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

-- 4. Private Storage Bucket for original TXT/MD/PDF/EPUB files
insert into storage.buckets (id, name, public, file_size_limit)
values ('source-files', 'source-files', false, 52428800)
on conflict (id) do nothing;

create policy "source_files_select_own"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'source-files'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "source_files_insert_own"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'source-files'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "source_files_update_own"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'source-files'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  )
  with check (
    bucket_id = 'source-files'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "source_files_delete_own"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'source-files'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- 5. Grant Data API privileges to authenticated role (includes anonymous guests)
grant usage on schema public to authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select, insert, update on public.user_settings to authenticated;
grant select, insert, update, delete on public.volumes to authenticated;
