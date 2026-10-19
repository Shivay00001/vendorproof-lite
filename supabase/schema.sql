-- VendorProof Lite — Supabase schema
-- Run in Supabase SQL editor. Idempotent.

-- ===================== vendors =====================
create table if not exists vendors (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  contact_name text,
  contact_email text,
  contact_phone text,
  project text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_vendors_name on vendors (lower(name));

-- ===================== certificates =====================
-- One row per uploaded COI document. Status is COMPUTED from expiry_date
-- (never stored as legal truth). Human confirms all dates.
create table if not exists certificates (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references vendors(id) on delete cascade,
  policy_type text not null default 'General Liability',
  policy_number text,
  carrier text,
  expiry_date date not null,
  coverage_minimum text,              -- free-text, e.g. "$1M/$2M"
  file_url text,                      -- legacy public URL (pre-signed-download era)
  file_path text,                     -- Storage object path inside the PRIVATE coi-docs bucket (preferred)
  file_name text,
  uploaded_by text not null default 'owner',  -- 'owner' | 'vendor'
  created_at timestamptz not null default now()
);
-- idempotent migration for deployments created before file_path existed
alter table certificates add column if not exists file_path text;
create index if not exists idx_certs_vendor on certificates (vendor_id);
create index if not exists idx_certs_expiry on certificates (expiry_date);

-- ===================== reminders =====================
create table if not exists reminders (
  id uuid primary key default gen_random_uuid(),
  certificate_id uuid not null references certificates(id) on delete cascade,
  days_before int not null,           -- 60, 30, 7, or -1 (overdue), -7, -14 ...
  sent_at timestamptz not null default now(),
  channel text not null default 'email',
  recipient text,
  unique (certificate_id, days_before)
);

-- ===================== upload_tokens =====================
-- Token-based vendor self-upload links. No vendor account required.
create table if not exists upload_tokens (
  token text primary key,
  vendor_id uuid not null references vendors(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- ===================== audit_log =====================
create table if not exists audit_log (
  id uuid primary key default gen_random_uuid(),
  actor text not null,                 -- 'owner' | 'vendor:<token>'
  action text not null,               -- e.g. 'vendor.created'
  entity text not null,               -- 'vendor' | 'certificate' | 'reminder'
  entity_id text,
  details jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_audit_created on audit_log (created_at desc);

-- ===================== settings =====================
create table if not exists settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
insert into settings (key, value) values
  ('plan', '{"tier":"free","vendor_limit":10}'::jsonb)
on conflict (key) do nothing;

-- ===================== storage bucket =====================
insert into storage.buckets (id, name, public)
values ('coi-docs', 'coi-docs', false)
on conflict (id) do nothing;

-- RLS: enable with service-role-only policies (Worker uses service role key).
alter table vendors enable row level security;
alter table certificates enable row level security;
alter table reminders enable row level security;
alter table upload_tokens enable row level security;
alter table audit_log enable row level security;
alter table settings enable row level security;

-- Drop-then-create service-role policies (idempotent-ish)
do $$
begin
  if not exists (select 1 from pg_policies where policyname='service_role_all' and tablename='vendors') then
    create policy service_role_all on vendors for all to service_role using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where policyname='service_role_all' and tablename='certificates') then
    create policy service_role_all on certificates for all to service_role using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where policyname='service_role_all' and tablename='reminders') then
    create policy service_role_all on reminders for all to service_role using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where policyname='service_role_all' and tablename='upload_tokens') then
    create policy service_role_all on upload_tokens for all to service_role using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where policyname='service_role_all' and tablename='audit_log') then
    create policy service_role_all on audit_log for all to service_role using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where policyname='service_role_all' and tablename='settings') then
    create policy service_role_all on settings for all to service_role using (true) with check (true);
  end if;
end $$;
