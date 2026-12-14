alter table public.files add column reserved_bytes bigint
  check (reserved_bytes is null or reserved_bytes >= size_bytes);

create or replace function public.total_storage_used()
returns bigint language sql stable set search_path = '' as $$
  select coalesce(sum(case when status in ('pending', 'deleting')
    then coalesce(reserved_bytes, size_bytes) else size_bytes end), 0)::bigint
    from public.files where status <> 'deleted';
$$;

create or replace function public.reserve_upload(p_file jsonb, p_quota_bytes bigint, p_upload_hash text)
returns uuid language plpgsql set search_path = '' as $$
declare
  v_file public.files := jsonb_populate_record(null::public.files, p_file);
  v_reservation bigint := coalesce(v_file.reserved_bytes, v_file.size_bytes);
  v_used bigint;
  v_id uuid;
begin
  if p_upload_hash is not null then
    perform 1 from public.upload_groups as g
      where g.token_hash = v_file.token_hash and g.upload_hash = p_upload_hash
        and g.expires_at > now() and g.finalized_count is null
      for update;
    if not found then raise exception using message = 'group_closed'; end if;
    if (select count(*) from public.files where token_hash = v_file.token_hash) >= 50 then
      raise exception using message = 'group_closed';
    end if;
  end if;

  perform pg_advisory_xact_lock(193016841, 1);
  select public.total_storage_used() into v_used;
  if v_used + v_reservation > p_quota_bytes
      or (not v_file.is_admin_upload and v_used >= p_quota_bytes * 0.97)
      or (v_file.is_admin_upload and v_used + v_reservation + 52428800 > p_quota_bytes) then
    raise exception using message = 'storage_full';
  end if;
  if not v_file.is_admin_upload and v_used >= p_quota_bytes * 0.85 and v_file.expiration_minutes <> 10 then
    raise exception using message = 'storage_near_full';
  end if;

  insert into public.files (token_hash, storage_path, original_filename, mime_type, size_bytes,
      reserved_bytes, expiration_minutes, max_downloads, is_admin_upload, uploader_ip)
    values (v_file.token_hash, v_file.storage_path, v_file.original_filename, v_file.mime_type,
      v_file.size_bytes, v_file.reserved_bytes, v_file.expiration_minutes, v_file.max_downloads,
      v_file.is_admin_upload, v_file.uploader_ip)
    returning id into v_id;
  return v_id;
end;
$$;

-- Keep the write-once object in place until its two-hour PUT URL cannot recreate it.
create or replace function public.claim_cleanup(p_limit integer)
returns table (id uuid, storage_path text)
language sql set search_path = '' as $$
  with candidates as (
    select f.id from public.files as f
    where (f.status = 'deleting'
        and (f.cleanup_claimed_at is null or f.cleanup_claimed_at < now() - interval '9 minutes'))
      or (f.status = 'pending' and f.created_at <= now() - interval '3 hours')
      or (f.status = 'active' and not f.is_permanent
        and (f.reserved_bytes is null or f.created_at <= now() - interval '3 hours')
        and (f.last_download_at is null or f.last_download_at <= now() - interval '2 minutes')
        and (f.download_count >= f.max_downloads or (
          f.expires_at <= now() and not exists (
            select 1 from public.upload_groups as g where g.token_hash = f.token_hash
              and g.expires_at > now() and g.finalized_count is null))))
    order by f.cleanup_claimed_at nulls first, f.created_at, f.id
    limit greatest(0, least(p_limit, 200))
    for update of f skip locked
  )
  update public.files as f set status = 'deleting', cleanup_claimed_at = now(),
      reserved_bytes = case when f.status = 'active' then null else f.reserved_bytes end
    from candidates as c where f.id = c.id returning f.id, f.storage_path;
$$;
