-- Run with psql -v ON_ERROR_STOP=1 against an isolated/local database after
-- migrations. Reconstruct the legacy schema inside a transaction, then test
-- the actual migration. Fixtures and schema changes are rolled back together.
begin;

do $$
begin
  if exists (select 1 from public.recipe_extractions where source_type = 'url') then
    raise exception 'This migration test requires an isolated database without URL extractions';
  end if;
end;
$$;

alter table public.recipe_extractions
  drop constraint if exists recipe_extractions_source_check,
  drop constraint if exists recipe_extractions_source_type_check,
  drop column if exists source_url,
  alter column recipe_document_import_id set not null,
  add constraint recipe_extractions_source_type_check
    check (source_type in ('image', 'pdf'));

create temporary table recipe_source_fixture (
  user_id uuid,
  document_id uuid,
  image_extraction_id uuid,
  pdf_extraction_id uuid,
  url_extraction_id uuid,
  idempotency_key uuid,
  original_documents jsonb,
  original_indexes text[],
  original_foreign_keys text[],
  original_rls boolean
) on commit drop;

insert into recipe_source_fixture (
  user_id, document_id, image_extraction_id, pdf_extraction_id,
  url_extraction_id, idempotency_key
) values (
  gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
  gen_random_uuid(), gen_random_uuid()
);

do $$
declare
  fixture record;
begin
  select * into fixture from recipe_source_fixture;
  insert into auth.users (id) values (fixture.user_id);
  insert into public.recipe_document_imports (
    id, user_id, original_file_name, storage_bucket, storage_path,
    mime_type, bytes, checksum_sha256, status
  ) values (
    fixture.document_id, fixture.user_id, 'fixture.pdf', 'recipe-imports',
    fixture.user_id::text || '/url-schema-fixture.pdf',
    'application/pdf', 100, fixture.document_id::text, 'uploaded'
  );
  insert into public.recipe_extractions (
    id, user_id, recipe_document_import_id, source_type,
    idempotency_key, status, provider, model
  ) values
    (fixture.image_extraction_id, fixture.user_id, fixture.document_id,
     'image', gen_random_uuid(), 'queued', 'openai', 'fixture'),
    (fixture.pdf_extraction_id, fixture.user_id, fixture.document_id,
     'pdf', gen_random_uuid(), 'queued', 'openai', 'fixture');

  update recipe_source_fixture set
    original_documents = (
      select jsonb_agg(to_jsonb(e) order by e.id)
      from public.recipe_extractions e where e.user_id = fixture.user_id
    ),
    original_indexes = (
      select array_agg(indexdef order by indexname) from pg_indexes
      where schemaname = 'public' and tablename = 'recipe_extractions'
    ),
    original_foreign_keys = (
      select array_agg(pg_get_constraintdef(oid) order by conname) from pg_constraint
      where conrelid = 'public.recipe_extractions'::regclass and contype = 'f'
    ),
    original_rls = (select relrowsecurity from pg_class where oid = 'public.recipe_extractions'::regclass);
end;
$$;

savepoint before_url_migration;
\ir ../migrations/20261210190000_add_url_sources_to_recipe_extractions.sql

do $$
declare
  fixture record;
  candidate record;
  documents jsonb;
  failed_constraint text;
begin
  select * into fixture from recipe_source_fixture;
  select jsonb_agg(to_jsonb(e) - 'source_url' order by e.id) into documents
  from public.recipe_extractions e where e.user_id = fixture.user_id;
  if documents is distinct from fixture.original_documents then
    raise exception 'URL migration changed existing image or PDF extractions';
  end if;
  if (select array_agg(indexdef order by indexname) from pg_indexes
      where schemaname = 'public' and tablename = 'recipe_extractions')
      is distinct from fixture.original_indexes then
    raise exception 'URL migration changed existing extraction indexes';
  end if;
  if (select array_agg(pg_get_constraintdef(oid) order by conname) from pg_constraint
      where conrelid = 'public.recipe_extractions'::regclass and contype = 'f')
      is distinct from fixture.original_foreign_keys then
    raise exception 'URL migration changed document or user foreign keys';
  end if;
  if (select relrowsecurity from pg_class where oid = 'public.recipe_extractions'::regclass)
      is distinct from fixture.original_rls then
    raise exception 'URL migration changed extraction RLS';
  end if;

  insert into public.recipe_extractions (
    id, user_id, recipe_document_import_id, source_type, source_url,
    idempotency_key, status, provider, model
  ) values (
    fixture.url_extraction_id, fixture.user_id, null, 'url',
    'https://publication.example.com/p/recipe', fixture.idempotency_key,
    'queued', 'openai', 'fixture'
  );

  begin
    insert into public.recipe_extractions (
      user_id, source_type, source_url, idempotency_key, provider, model
    ) values (
      fixture.user_id, 'url', 'https://example.com/recipe',
      fixture.idempotency_key, 'openai', 'fixture'
    );
    raise exception 'URL migration lost per-user extraction idempotency';
  exception when unique_violation then null;
  end;

  for candidate in
    select * from (values
      ('url', null::uuid, null::text),
      ('url', fixture.document_id, 'https://example.com/recipe'),
      ('image', null::uuid, null::text),
      ('pdf', fixture.document_id, 'https://example.com/recipe'),
      ('video', fixture.document_id, null::text),
      ('url', null::uuid, '   '),
      ('url', null::uuid, 'https://example.com/' || repeat('a', 2048))
    ) as sources(source_type, document_id, source_url)
  loop
    begin
      insert into public.recipe_extractions (
        user_id, recipe_document_import_id, source_type, source_url,
        idempotency_key, provider, model
      ) values (
        fixture.user_id, candidate.document_id, candidate.source_type,
        candidate.source_url, gen_random_uuid(), 'openai', 'fixture'
      );
      raise exception 'Invalid extraction source was accepted: %', row_to_json(candidate);
    exception when check_violation then
      get stacked diagnostics failed_constraint = constraint_name;
      if failed_constraint not in ('recipe_extractions_source_type_check', 'recipe_extractions_source_check') then
        raise;
      end if;
    end;
  end loop;

  raise notice 'PASS: existing documents, valid URLs, source constraints, idempotency, indexes, foreign keys and RLS';
end;
$$;

rollback to savepoint before_url_migration;

do $$
declare
  fixture record;
begin
  select * into fixture from recipe_source_fixture;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'recipe_extractions' and column_name = 'source_url'
  ) or (select jsonb_agg(to_jsonb(e) order by e.id) from public.recipe_extractions e
        where e.user_id = fixture.user_id) is distinct from fixture.original_documents then
    raise exception 'Transactional migration rollback did not preserve the legacy documents and schema';
  end if;
  raise notice 'PASS: transactional migration rollback preserves legacy image/PDF extractions';
end;
$$;

rollback;
