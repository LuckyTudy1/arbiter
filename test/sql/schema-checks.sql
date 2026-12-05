\set ON_ERROR_STOP on
insert into auth.users (id, email, raw_user_meta_data) values
  ('11111111-1111-1111-1111-111111111111', 'logan@example.com', '{"username":"Logan"}'),
  ('22222222-2222-2222-2222-222222222222', 'sam@example.com', '{"username":"Sam"}');
do $$ begin
  if (select count(*) from public.profiles) <> 2 then raise exception 'trigger did not create profiles'; end if;
  if (select username from public.profiles where id = '11111111-1111-1111-1111-111111111111') <> 'Logan' then raise exception 'wrong username'; end if;
end $$;
-- A taken username (any case) makes the sign-up fail.
do $$ begin
  begin
    insert into auth.users (email, raw_user_meta_data) values ('x@example.com', '{"username":"LOGAN"}');
    raise exception 'duplicate username was accepted';
  exception when unique_violation then null; end;
  begin
    insert into auth.users (email, raw_user_meta_data) values ('y@example.com', '{"username":"bad name"}');
    raise exception 'bad username was accepted';
  exception when check_violation then null; end;
end $$;

-- Anonymous visitors: may ask whether a name is free, nothing else.
set role anon;
do $$ begin
  if public.username_available('logan') then raise exception 'taken name reported free'; end if;
  if not public.username_available('Viktor') then raise exception 'free name reported taken'; end if;
  begin perform * from public.profiles; raise exception 'anon could read profiles';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

-- Logan, signed in.
set role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);
do $$ declare n int; begin
  select count(*) into n from public.profiles;
  if n <> 1 then raise exception 'saw % rows, expected only their own', n; end if;
  update public.profiles set data = '{"profile":{"rating":1043}}', updated_at = now() where id = '11111111-1111-1111-1111-111111111111';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'could not update own data'; end if;
  update public.profiles set data = '{"hacked":true}' where id = '22222222-2222-2222-2222-222222222222';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'updated someone else''s row'; end if;
  begin update public.profiles set is_admin = true where id = '11111111-1111-1111-1111-111111111111'; raise exception 'player made themself admin';
  exception when insufficient_privilege then null; end;
  begin update public.profiles set username = 'Magnus' where id = '11111111-1111-1111-1111-111111111111'; raise exception 'player renamed themself';
  exception when insufficient_privilege then null; end;
  begin insert into public.profiles (id, username) values ('33333333-3333-3333-3333-333333333333', 'Ghost'); raise exception 'player inserted a row';
  exception when insufficient_privilege then null; end;
  begin delete from public.profiles; raise exception 'player deleted rows';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
do $$ begin
  if (select data->'profile'->>'rating' from public.profiles where id = '11111111-1111-1111-1111-111111111111') <> '1043' then raise exception 'data not saved'; end if;
  if (select data from public.profiles where id = '22222222-2222-2222-2222-222222222222') <> '{}'::jsonb then raise exception 'other row changed'; end if;
end $$;
-- Deleting the auth user removes the profile.
delete from auth.users where id = '22222222-2222-2222-2222-222222222222';
do $$ begin if (select count(*) from public.profiles) <> 1 then raise exception 'profile not removed with its user'; end if; end $$;
select 'all schema checks passed';
