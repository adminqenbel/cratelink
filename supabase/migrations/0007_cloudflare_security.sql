create table public.upload_groups (
  token_hash text primary key,
  upload_hash text not null,
  expires_at timestamptz not null default (now() + interval '1 hour'),
  finalized_expires_at timestamptz,
  finalized_count integer
);

create index upload_groups_expires_at_idx on public.upload_groups (expires_at);
alter table public.upload_groups enable row level security;
revoke all on public.upload_groups from public, anon, authenticated;
grant select, insert, update, delete on public.upload_groups to service_role;

alter table public.files drop constraint files_status_check;
alter table public.files add constraint files_status_check
  check (status in ('pending', 'active', 'deleting', 'deleted'));
alter table public.files add column last_download_at timestamptz;

-- The quota is shared by all hosts and Workers isolates. Serialize reservations only.
create function public.reserve_upload(p_file jsonb, p_quota_bytes bigint, p_upload_hash text)
returns uuid language plpgsql set search_path = '' as $$
declare
  v_file public.files := jsonb_populate_record(null::public.files, p_file);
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
  if v_used + v_file.size_bytes > p_quota_bytes
      or (not v_file.is_admin_upload and v_used >= p_quota_bytes * 0.97)
      or (v_file.is_admin_upload and v_used + v_file.size_bytes + 52428800 > p_quota_bytes) then
    raise exception using message = 'storage_full';
  end if;
  if not v_file.is_admin_upload and v_used >= p_quota_bytes * 0.85 and v_file.expiration_minutes <> 10 then
    raise exception using message = 'storage_near_full';
  end if;

  insert into public.files (token_hash, storage_path, original_filename, mime_type, size_bytes,
      expiration_minutes, max_downloads, is_admin_upload, uploader_ip)
    values (v_file.token_hash, v_file.storage_path, v_file.original_filename, v_file.mime_type,
      v_file.size_bytes, v_file.expiration_minutes, v_file.max_downloads, v_file.is_admin_upload,
      v_file.uploader_ip)
    returning id into v_id;
  return v_id;
end;
$$;

create function public.finalize_upload_group(p_token_hash text, p_upload_hash text)
returns table (expires_at timestamptz, file_count integer)
language plpgsql set search_path = '' as $$
declare
  v_group public.upload_groups;
  v_expiry timestamptz;
  v_count integer;
begin
  select * into v_group from public.upload_groups as g
    where g.token_hash = p_token_hash and g.upload_hash = p_upload_hash and g.expires_at > now()
    for update;
  if not found then return; end if;
  if v_group.finalized_count is not null then
    return query select v_group.finalized_expires_at, v_group.finalized_count;
    return;
  end if;

  select now() + make_interval(mins => max(f.expiration_minutes), secs => 60)
    into v_expiry from public.files as f
    where f.token_hash = p_token_hash and f.status = 'active' and not f.is_permanent;
  if v_expiry is null then return; end if;

  update public.files as f set expires_at = v_expiry
    where f.token_hash = p_token_hash and f.status = 'active' and not f.is_permanent;
  get diagnostics v_count = row_count;
  if v_count = 0 then return; end if;

  update public.upload_groups set finalized_expires_at = v_expiry, finalized_count = v_count
    where token_hash = p_token_hash;
  return query select v_expiry, v_count;
end;
$$;

-- Claim before deleting bytes so a confirmation or promotion cannot race the deletion.
create function public.claim_cleanup(p_limit integer)
returns table (id uuid, storage_path text)
language sql set search_path = '' as $$
  with candidates as (
    select f.id from public.files as f
    where f.status = 'deleting'
      or (f.status = 'pending' and f.created_at <= now() - interval '3 hours')
      or (f.status = 'active' and not f.is_permanent
        and (f.last_download_at is null or f.last_download_at <= now() - interval '2 minutes')
        and (f.download_count >= f.max_downloads or (
          f.expires_at <= now() and not exists (
            select 1 from public.upload_groups as g where g.token_hash = f.token_hash
              and g.expires_at > now() and g.finalized_count is null))))
    order by f.created_at, f.id
    limit greatest(0, least(p_limit, 200))
    for update of f skip locked
  )
  update public.files as f set status = 'deleting'
    from candidates as c where f.id = c.id returning f.id, f.storage_path;
$$;

create or replace function public.consume_download_by_id(p_token_hash text, p_file_id uuid)
returns table (id uuid, storage_path text, original_filename text, mime_type text,
  download_count integer, max_downloads integer, is_permanent boolean)
language sql set search_path = '' as $$
  update public.files as f set download_count = f.download_count + 1, last_download_at = now()
    where f.token_hash = p_token_hash and f.id = p_file_id and f.status = 'active'
      and (f.is_permanent or f.expires_at > now())
      and (f.max_downloads is null or f.download_count < f.max_downloads)
    returning f.id, f.storage_path, f.original_filename, f.mime_type, f.download_count,
      f.max_downloads, f.is_permanent;
$$;

create table public.request_limits (
  key text primary key,
  hits integer not null,
  reset_at timestamptz not null
);
create index request_limits_reset_at_idx on public.request_limits (reset_at);
alter table public.request_limits enable row level security;
revoke all on public.request_limits from public, anon, authenticated;
grant select, insert, update, delete on public.request_limits to service_role;

create function public.take_request_limit(p_key text, p_limit integer, p_window_seconds integer)
returns integer language plpgsql set search_path = '' as $$
declare
  v_result public.request_limits;
begin
  insert into public.request_limits as limits (key, hits, reset_at)
    values (p_key, 1, now() + make_interval(secs => p_window_seconds))
    on conflict (key) do update set
      hits = case when limits.reset_at <= now() then 1 else least(limits.hits + 1, p_limit + 1) end,
      reset_at = case when limits.reset_at <= now() then excluded.reset_at else limits.reset_at end
    returning * into v_result;
  if v_result.hits <= p_limit then return 0; end if;
  return greatest(1, ceil(extract(epoch from v_result.reset_at - now()))::integer);
end;
$$;

revoke all on function public.reserve_upload(jsonb,bigint,text), public.finalize_upload_group(text,text),
  public.claim_cleanup(integer), public.consume_download_by_id(text,uuid),
  public.take_request_limit(text,integer,integer) from public, anon, authenticated;
grant execute on function public.reserve_upload(jsonb,bigint,text), public.finalize_upload_group(text,text),
  public.claim_cleanup(integer), public.consume_download_by_id(text,uuid),
  public.take_request_limit(text,integer,integer) to service_role;
grant select, insert, update, delete on public.files, public.abuse_ips to service_role;
grant execute on function public.total_storage_used(), public.consume_download(text),
  public.record_strike(text,integer,integer,integer,integer) to service_role;
