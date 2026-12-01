-- Release with the December 1 privacy policy. Preserve existing acceptance
-- history and the unchanged terms-of-service version; only future signups
-- acknowledge the revised privacy policy.
create or replace function public.record_new_user_legal_document_acceptance()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.legal_document_acceptances (
    user_id,
    document,
    document_version,
    action,
    source
  )
  values
    (new.id, 'terms_of_service', '2026-07-15', 'agreed', 'account_creation'),
    (new.id, 'privacy_policy', '2026-12-01', 'acknowledged', 'account_creation');

  return new;
end;
$$;

revoke all on function public.record_new_user_legal_document_acceptance()
  from public, anon, authenticated, service_role;
