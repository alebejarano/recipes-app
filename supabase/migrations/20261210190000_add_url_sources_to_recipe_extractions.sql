-- The shared extraction schema is owned by Supabase migrations. File scans
-- keep their document reference; webpage scans retain only their source URL.
alter table public.recipe_extractions
  add column if not exists source_url text,
  alter column recipe_document_import_id drop not null,
  drop constraint if exists recipe_extractions_source_type_check,
  drop constraint if exists recipe_extractions_source_check,
  add constraint recipe_extractions_source_type_check
    check (source_type in ('image', 'pdf', 'url')),
  add constraint recipe_extractions_source_check check (
    (
      source_type in ('image', 'pdf')
      and recipe_document_import_id is not null
      and source_url is null
    )
    or (
      source_type = 'url'
      and recipe_document_import_id is null
      and source_url is not null
      and length(trim(source_url)) between 1 and 2048
    )
  );

notify pgrst, 'reload schema';
