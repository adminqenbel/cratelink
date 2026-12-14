create table public.share_codes (
  code_hash text primary key,
  token_hash text not null,
  receipt_hash text unique,
  expires_at timestamptz not null
);

create unique index share_codes_one_open_per_share on public.share_codes (token_hash)
  where receipt_hash is null;
create index share_codes_expiry on public.share_codes (expires_at);
alter table public.share_codes enable row level security;
revoke all on public.share_codes from public, anon, authenticated;
grant select, insert, update, delete on public.share_codes to service_role;

create function public.issue_share_code(p_token_hash text, p_code_hash text, p_length integer)
returns timestamptz language plpgsql set search_path = '' as $$
declare
  v_limit timestamptz;
  v_expiry timestamptz;
begin
  if p_length = 4 then v_limit := now() + interval '10 minutes';
  elsif p_length = 6 then v_limit := now() + interval '24 hours';
  else return null;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_token_hash, 50110));
  select max(case when f.is_permanent then v_limit else least(f.expires_at, v_limit) end)
    into v_expiry from public.files as f
    where f.token_hash = p_token_hash and f.status = 'active'
      and (f.is_permanent or f.expires_at > now())
      and (f.max_downloads is null or f.download_count < f.max_downloads);
  if v_expiry is null then return null; end if;

  delete from public.share_codes where token_hash = p_token_hash and receipt_hash is null;
  insert into public.share_codes (code_hash, token_hash, expires_at)
    values (p_code_hash, p_token_hash, v_expiry);
  return v_expiry;
end;
$$;

create function public.redeem_share_code(p_code_hash text, p_receipt_hash text, p_ip text, p_short boolean)
returns table (redeemed boolean, retry_after integer) language plpgsql set search_path = '' as $$
declare v_delay integer;
begin
  v_delay := public.take_request_limit('code-redeem:' || p_ip, 8, 300);
  if v_delay = 0 and p_short then
    v_delay := public.take_request_limit('code-redeem:short-global', 120, 300);
  end if;
  if v_delay > 0 then
    return query select false, v_delay;
    return;
  end if;

  update public.share_codes as c set receipt_hash = p_receipt_hash
    where c.code_hash = p_code_hash and c.receipt_hash is null and c.expires_at > now()
      and exists (select 1 from public.files as f where f.token_hash = c.token_hash
        and f.status = 'active' and (f.is_permanent or f.expires_at > now())
        and (f.max_downloads is null or f.download_count < f.max_downloads));
  return query select found, 0;
end;
$$;

create function public.consume_code_download(p_receipt_hash text, p_file_id uuid)
returns table (id uuid, storage_path text, original_filename text, mime_type text,
  download_count integer, max_downloads integer, is_permanent boolean)
language sql set search_path = '' as $$
  with valid_receipt as materialized (
    select token_hash from public.share_codes where receipt_hash = p_receipt_hash and expires_at > now()
  )
  select d.* from valid_receipt as c
    cross join lateral public.consume_download_by_id(c.token_hash, p_file_id) as d;
$$;

revoke all on function public.issue_share_code(text,text,integer),
  public.redeem_share_code(text,text,text,boolean), public.consume_code_download(text,uuid)
  from public, anon, authenticated;
grant execute on function public.issue_share_code(text,text,integer),
  public.redeem_share_code(text,text,text,boolean), public.consume_code_download(text,uuid)
  to service_role;
