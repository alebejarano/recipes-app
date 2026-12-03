-- A creation key survives a lost response and even deletion of its recipe.
-- Receipt writes are available only through the guarded transaction RPCs.
create table public.recipe_creation_receipts (
  user_id uuid not null references auth.users(id) on delete cascade deferrable initially deferred,
  client_id text not null,
  recipe_id uuid references public.recipes(id) on delete set null,
  committed_version integer,
  cancelled_at timestamptz,
  primary key (user_id, client_id),
  check (committed_version is null or committed_version >= 1)
);
alter table public.recipe_creation_receipts enable row level security;
revoke all on public.recipe_creation_receipts from public, anon, authenticated;
grant all on public.recipe_creation_receipts to service_role;
create index recipe_creation_receipts_recipe_idx on public.recipe_creation_receipts(recipe_id);

create or replace function public.cancel_deleted_recipe_creation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- During account deletion the auth row is already gone; do not insert a
  -- receipt that would prevent its foreign-key cascade from completing.
  if not exists (select 1 from auth.users where id = old.user_id) then return old; end if;
  if old.client_id is not null then
    insert into public.recipe_creation_receipts(user_id, client_id, cancelled_at)
    values (old.user_id, old.client_id, now())
    on conflict (user_id, client_id) do update
      set cancelled_at = coalesce(recipe_creation_receipts.cancelled_at, excluded.cancelled_at), recipe_id = null;
  end if;
  update public.recipe_creation_receipts set cancelled_at = coalesce(cancelled_at, now()), recipe_id = null
  where user_id = old.user_id and recipe_id = old.id;
  return old;
end;
$$;
revoke all on function public.cancel_deleted_recipe_creation() from public, anon, authenticated;
create trigger cancel_deleted_recipe_creation before delete on public.recipes
for each row execute function public.cancel_deleted_recipe_creation();

create or replace function public.create_recipe_idempotent(
  p_user_id uuid, p_client_id text, p_client_version integer, p_recipe jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_receipt public.recipe_creation_receipts%rowtype;
  v_recipe_id uuid;
  v_inserted boolean;
  v_ingredient jsonb;
  v_position integer := 0;
  v_folder_name text;
  v_folder_id uuid;
  v_recipe jsonb;
begin
  if auth.uid() is null or auth.uid() is distinct from p_user_id
     or not public.has_active_premium_access(p_user_id) then
    raise exception 'Premium account authentication required' using errcode = '42501';
  end if;
  if p_client_id is null or btrim(p_client_id) = '' or length(p_client_id) > 255
     or p_client_version is null or p_client_version < 1 then
    raise exception 'Invalid recipe creation identity' using errcode = '22023';
  end if;

  insert into public.recipe_creation_receipts(user_id, client_id)
  values (p_user_id, p_client_id) on conflict do nothing;
  select * into strict v_receipt from public.recipe_creation_receipts
  where user_id = p_user_id and client_id = p_client_id for update;
  if v_receipt.cancelled_at is not null then
    raise exception 'Recipe creation was cancelled' using errcode = 'P0002';
  end if;
  v_recipe_id := v_receipt.recipe_id;

  if v_recipe_id is null then
    if p_recipe is null or jsonb_typeof(p_recipe) <> 'object'
       or jsonb_typeof(p_recipe -> 'title') is distinct from 'string'
       or nullif(btrim(p_recipe ->> 'title'), '') is null
       or jsonb_typeof(coalesce(p_recipe -> 'ingredients', '[]')) <> 'array'
       or jsonb_typeof(coalesce(p_recipe -> 'folders', '[]')) <> 'array'
       or jsonb_typeof(coalesce(p_recipe -> 'meal_times', '[]')) <> 'array' then
      raise exception 'Invalid recipe data' using errcode = '22023';
    end if;
    insert into public.recipes (
      user_id, client_id, client_version, title, subtitle, description, emoji,
      image_url, steps_text, meal_times, prep_time_minutes, cook_time_minutes, servings
    ) values (
      p_user_id, p_client_id, p_client_version, p_recipe ->> 'title',
      p_recipe ->> 'subtitle', p_recipe ->> 'description', p_recipe ->> 'emoji',
      p_recipe ->> 'image_url', p_recipe ->> 'steps_text',
      array(select jsonb_array_elements_text(coalesce(p_recipe -> 'meal_times', '[]'))),
      (p_recipe ->> 'prep_time_minutes')::integer,
      (p_recipe ->> 'cook_time_minutes')::integer, (p_recipe ->> 'servings')::integer
    ) on conflict (user_id, client_id) where client_id is not null do nothing
    returning id into v_recipe_id;
    v_inserted := found;
    if not v_inserted then
      -- A Premium migration can have created this same entity first. Its
      -- transaction already saved the aggregate; do not replay old fields.
      select id into strict v_recipe_id from public.recipes
      where user_id = p_user_id and client_id = p_client_id;
    else
      for v_ingredient in select value from jsonb_array_elements(coalesce(p_recipe -> 'ingredients', '[]')) loop
        v_position := v_position + 1;
        if jsonb_typeof(v_ingredient) <> 'object' or nullif(btrim(v_ingredient ->> 'name'), '') is null then
          raise exception 'Invalid recipe ingredient' using errcode = '22023';
        end if;
        insert into public.recipe_ingredients(recipe_id, kind, name, quantity, unit, notes, position)
        values (v_recipe_id, coalesce(v_ingredient ->> 'kind', 'ingredient'), v_ingredient ->> 'name',
          nullif(v_ingredient ->> 'quantity', ''), nullif(v_ingredient ->> 'unit', ''),
          nullif(v_ingredient ->> 'notes', ''), v_position);
      end loop;
      for v_folder_name in select distinct btrim(value) from jsonb_array_elements_text(coalesce(p_recipe -> 'folders', '[]')) loop
        if v_folder_name = '' then continue; end if;
        insert into public.folders(user_id, name, emoji) values (p_user_id, v_folder_name, '📁')
        on conflict (user_id, lower(btrim(name))) do nothing returning id into v_folder_id;
        if not found then
          select id into strict v_folder_id from public.folders
          where user_id = p_user_id and lower(btrim(name)) = lower(v_folder_name);
        end if;
        insert into public.recipe_folders(recipe_id, folder_id) values (v_recipe_id, v_folder_id) on conflict do nothing;
      end loop;
    end if;
    update public.recipe_creation_receipts set recipe_id = v_recipe_id,
      committed_version = (select client_version from public.recipes where id = v_recipe_id and user_id = p_user_id)
    where user_id = p_user_id and client_id = p_client_id returning * into v_receipt;
  end if;

  select to_jsonb(r) || jsonb_build_object(
    'recipe_ingredients', coalesce((select jsonb_agg(to_jsonb(i) order by i.position) from public.recipe_ingredients i where i.recipe_id = r.id), '[]'),
    'recipe_folders', coalesce((select jsonb_agg(jsonb_build_object('folder', to_jsonb(f)) order by f.name)
      from public.recipe_folders rf join public.folders f on f.id = rf.folder_id where rf.recipe_id = r.id and f.user_id = p_user_id), '[]')
  ) into strict v_recipe from public.recipes r where r.id = v_recipe_id and r.user_id = p_user_id;
  return jsonb_build_object('recipe', v_recipe, 'committed_version', v_receipt.committed_version);
end;
$$;
revoke all on function public.create_recipe_idempotent(uuid, text, integer, jsonb) from public, anon;
grant execute on function public.create_recipe_idempotent(uuid, text, integer, jsonb) to authenticated;

create or replace function public.cancel_recipe_creation(p_user_id uuid, p_client_id text, p_recipe_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_receipt public.recipe_creation_receipts%rowtype;
begin
  if auth.uid() is null or auth.uid() is distinct from p_user_id
     or not public.has_active_premium_access(p_user_id) then
    raise exception 'Premium account authentication required' using errcode = '42501';
  end if;
  if p_client_id is null or btrim(p_client_id) = '' or length(p_client_id) > 255 then
    raise exception 'Invalid recipe creation identity' using errcode = '22023';
  end if;
  insert into public.recipe_creation_receipts(user_id, client_id)
  values (p_user_id, p_client_id) on conflict do nothing;
  select * into strict v_receipt from public.recipe_creation_receipts
  where user_id = p_user_id and client_id = p_client_id for update;
  delete from public.recipes where user_id = p_user_id and (
    id = v_receipt.recipe_id or (p_recipe_id is not null and id = p_recipe_id) or client_id = p_client_id
  );
  update public.recipe_creation_receipts set recipe_id = null, cancelled_at = coalesce(cancelled_at, now())
  where user_id = p_user_id and client_id = p_client_id;
end;
$$;
revoke all on function public.cancel_recipe_creation(uuid, text, uuid) from public, anon;
grant execute on function public.cancel_recipe_creation(uuid, text, uuid) to authenticated;

notify pgrst, 'reload schema';
