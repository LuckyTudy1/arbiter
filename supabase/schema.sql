-- Arbiter cloud accounts on Supabase.
-- Run this once in the project's SQL editor (Dashboard > SQL Editor > New query).
-- Running it again is safe: it creates what is missing and replaces functions.
-- See docs/ACCOUNTS.md for the full setup.

-- One row per player: the username chosen at sign-up and the synced data
-- (rating profile and recent games) that the app reads and writes as JSON.
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null,
  data jsonb not null default '{}'::jsonb,
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_username_format check (username ~ '^[A-Za-z0-9_-]{3,20}$'),
  constraint profiles_data_size check (pg_column_size(data) < 1000000)
);
create unique index if not exists profiles_username_lower on public.profiles (lower(username));

-- Row-level security: a signed-in player sees and updates only their own row.
alter table public.profiles enable row level security;
drop policy if exists "Players read their own profile" on public.profiles;
create policy "Players read their own profile" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);
drop policy if exists "Players update their own profile" on public.profiles;
create policy "Players update their own profile" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

-- Column privileges: players may change their data, never is_admin or their
-- username. Rows are created only by the sign-up trigger below.
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (data, updated_at) on public.profiles to authenticated;

-- Every new sign-up gets a profile with the username from the sign-up form.
-- A taken username makes the sign-up fail, so no account is left without one.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, username)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'username', 'player_' || substr(replace(new.id::text, '-', ''), 1, 12)));
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

-- Lets the sign-up form say a username is taken before an account is made.
create or replace function public.username_available(name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from public.profiles where lower(username) = lower(name));
$$;
revoke all on function public.username_available(text) from public;
grant execute on function public.username_available(text) to anon, authenticated;

-- To make an account an admin (for features limited to the site owner), run
-- this with your own username. Players cannot set it themselves.
--   update public.profiles set is_admin = true where lower(username) = lower('YourName');
