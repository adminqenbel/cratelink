alter table public.files add column cleanup_claimed_at timestamptz;

create or replace function public.claim_cleanup(p_limit integer)
returns table (id uuid, storage_path text)
language sql set search_path = '' as $$
  with candidates as (
    select f.id from public.files as f
    where (f.status = 'deleting'
        and (f.cleanup_claimed_at is null or f.cleanup_claimed_at < now() - interval '9 minutes'))
      or (f.status = 'pending' and f.created_at <= now() - interval '3 hours')
      or (f.status = 'active' and not f.is_permanent
        and (f.last_download_at is null or f.last_download_at <= now() - interval '2 minutes')
        and (f.download_count >= f.max_downloads or (
          f.expires_at <= now() and not exists (
            select 1 from public.upload_groups as g where g.token_hash = f.token_hash
              and g.expires_at > now() and g.finalized_count is null))))
    order by f.cleanup_claimed_at nulls first, f.created_at, f.id
    limit greatest(0, least(p_limit, 200))
    for update of f skip locked
  )
  update public.files as f set status = 'deleting', cleanup_claimed_at = now()
    from candidates as c where f.id = c.id returning f.id, f.storage_path;
$$;
