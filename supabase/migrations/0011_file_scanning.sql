alter table public.files
  add column scan_lease_until timestamptz,
  add column scanned_at timestamptz,
  add column scan_rejection text check (scan_rejection in ('malware', 'unsupported'));
