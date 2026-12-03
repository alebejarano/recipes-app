-- Run against an isolated/local database after migrations. Synthetic data and
-- the failure-injection trigger are rolled back, including on disconnect.
begin;

create function pg_temp.reject_fixture_recipe_link() returns trigger language plpgsql as $$
begin
  if exists (select 1 from public.recipes where id = new.recipe_id and client_id = 'atomic-failure') then
    raise exception 'fixture link failure';
  end if;
  return new;
end;
$$;
create trigger reject_fixture_recipe_link before insert on public.recipe_folders
for each row execute function pg_temp.reject_fixture_recipe_link();

do $$
declare
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); free_user uuid := gen_random_uuid();
  payload jsonb := '{"title":"Original","ingredients":[{"name":"Pasta","kind":"ingredient"},{"name":"Sauce","kind":"section"}],"folders":["Dinner"," dinner "],"meal_times":["dinner"]}';
  first_result jsonb; replay jsonb; other_result jsonb; record_id uuid; before_ingredients integer;
begin
  if has_function_privilege('anon', 'public.create_recipe_idempotent(uuid,text,integer,jsonb)', 'execute')
     or has_function_privilege('anon', 'public.cancel_recipe_creation(uuid,text,uuid)', 'execute')
     or has_table_privilege('authenticated', 'public.recipe_creation_receipts', 'insert,update,delete') then
    raise exception 'Untrusted role can bypass creation guards';
  end if;
  if not has_function_privilege('authenticated', 'public.create_recipe_idempotent(uuid,text,integer,jsonb)', 'execute') then
    raise exception 'Authenticated clients cannot create recipes';
  end if;
  insert into auth.users(id) values (a), (b), (free_user);
  perform public.apply_revenuecat_entitlement_event(a, 'premium', 'month', now());
  perform public.apply_revenuecat_entitlement_event(b, 'premium', 'month', now());
  perform set_config('request.jwt.claim.sub', '', true);
  begin
    perform public.create_recipe_idempotent(a, 'denied', 1, payload);
    raise exception 'Missing session accepted';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub', free_user::text, true);
  begin
    perform public.create_recipe_idempotent(free_user, 'denied', 1, payload);
    raise exception 'Free account accepted';
  exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub', a::text, true);
  begin
    perform public.create_recipe_idempotent(b, 'denied', 1, payload);
    raise exception 'Other account accepted';
  exception when insufficient_privilege then null; end;

  first_result := public.create_recipe_idempotent(a, 'persistent-key', 1, payload);
  record_id := (first_result #>> '{recipe,id}')::uuid;
  replay := public.create_recipe_idempotent(a, 'persistent-key', 2, jsonb_set(payload, '{title}', '"Newer unsent edit"'));
  if (replay #>> '{recipe,id}')::uuid <> record_id or (replay ->> 'committed_version')::integer <> 1
     or (select count(*) from public.recipes where user_id = a and client_id = 'persistent-key') <> 1
     or (select count(*) from public.recipe_ingredients where recipe_id = record_id) <> 2
     or (select count(*) from public.recipe_folders where recipe_id = record_id) <> 1
     or (replay #>> '{recipe,title}') <> 'Original' then
    raise exception 'Retry duplicated or changed the first committed aggregate';
  end if;
  update public.recipes set title = 'Later edit' where id = record_id;
  update public.recipe_ingredients set name = 'Later ingredient edit' where recipe_id = record_id and position = 1;
  replay := public.create_recipe_idempotent(a, 'persistent-key', 1, payload);
  if replay #>> '{recipe,title}' <> 'Later edit'
     or replay #>> '{recipe,recipe_ingredients,0,name}' <> 'Later ingredient edit' then
    raise exception 'Late creation retry overwrote later edits';
  end if;

  select count(*) into before_ingredients from public.recipe_ingredients;
  begin
    perform public.create_recipe_idempotent(a, 'atomic-failure', 1,
      jsonb_set(payload, '{folders}', '["Rollback folder"]'));
    raise exception 'Failure-injection trigger did not run';
  exception when raise_exception then
    if sqlerrm <> 'fixture link failure' then raise; end if;
  end;
  if exists (select 1 from public.recipes where user_id = a and client_id = 'atomic-failure')
     or exists (select 1 from public.recipe_creation_receipts where user_id = a and client_id = 'atomic-failure')
     or exists (select 1 from public.folders where user_id = a and name = 'Rollback folder')
     or (select count(*) from public.recipe_ingredients) <> before_ingredients then
    raise exception 'A failed aggregate creation left partially committed records';
  end if;

  perform set_config('request.jwt.claim.sub', b::text, true);
  other_result := public.create_recipe_idempotent(b, 'persistent-key', 1, payload);
  if other_result #>> '{recipe,id}' = first_result #>> '{recipe,id}' then
    raise exception 'Creation identity leaked across accounts';
  end if;
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform public.cancel_recipe_creation(a, 'attempt-other-delete', (other_result #>> '{recipe,id}')::uuid);
  if not exists (select 1 from public.recipes where id = (other_result #>> '{recipe,id}')::uuid and user_id = b) then
    raise exception 'Cancellation deleted another account recipe';
  end if;

  perform public.create_recipe_idempotent(a, 'lost-response', 1, payload);
  perform public.cancel_recipe_creation(a, 'lost-response');
  perform public.cancel_recipe_creation(a, 'lost-response');
  perform public.cancel_recipe_creation(a, 'cancel-first');
  begin
    perform public.create_recipe_idempotent(a, 'lost-response', 1, payload);
    raise exception 'A late retry resurrected a cancelled creation';
  exception when no_data_found then null; end;
  begin
    perform public.create_recipe_idempotent(a, 'cancel-first', 1, payload);
    raise exception 'A cancelled queued creation was inserted';
  exception when no_data_found then null; end;

  delete from public.recipes where id = record_id;
  begin
    perform public.create_recipe_idempotent(a, 'persistent-key', 1, payload);
    raise exception 'A retry resurrected a directly deleted recipe';
  exception when no_data_found then null; end;
  perform public.create_recipe_idempotent(a, 'account-delete', 1, payload);
  delete from auth.users where id = a;
  if exists (select 1 from public.recipe_creation_receipts where user_id = a) then
    raise exception 'Account deletion did not cascade its creation receipts';
  end if;
  raise notice 'PASS: authorization, retry identity, aggregate rollback, later edits, cancellation and account deletion';
end;
$$;
rollback;
