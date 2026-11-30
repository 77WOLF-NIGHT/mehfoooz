-- =====================================================================
-- MEHFOOZ — initial schema (8 core tables + rate_limits)
-- Reporters never touch tables directly: Edge Functions (service_role)
-- do inserts. Staff use RLS. Nothing is exposed to anon except the
-- public organization list.
-- =====================================================================

-- ---------- 1. TABLES ------------------------------------------------

create table public.organizations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 2 and 120),
  slug        text not null unique check (slug ~ '^[a-z0-9-]+$'),
  type        text not null check (type in ('university','community','cyber')),
  is_demo     boolean not null default true,
  created_at  timestamptz not null default now()
);

create table public.profiles (
  id             uuid primary key references auth.users(id) on delete cascade,
  full_name      text not null default '',
  is_super_admin boolean not null default false,
  created_at     timestamptz not null default now()
);

create table public.memberships (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.organizations(id) on delete cascade,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  role       text not null default 'reviewer' check (role in ('reviewer','org_admin')),
  created_at timestamptz not null default now(),
  unique (org_id, user_id)
);

create table public.departments (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.organizations(id) on delete cascade,
  name       text not null check (char_length(name) between 2 and 120),
  categories text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (org_id, name)
);

create table public.reports (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references public.organizations(id),
  department_id       uuid references public.departments(id),
  tracking_token_hash text not null unique,          -- SHA-256 hex of the secret token
  category            text not null check (category in ('campus','community','cyber')),
  subcategory         text not null check (char_length(subcategory) between 2 and 80),
  description         text not null check (char_length(description) between 10 and 4000),
  incident_at         timestamptz not null,
  location_text       text check (char_length(location_text) <= 300),
  latitude            numeric(9,6) check (latitude between -90 and 90),
  longitude           numeric(9,6) check (longitude between -180 and 180),
  is_anonymous        boolean not null default true,
  contact             text check (char_length(contact) <= 120),
  reporter_urgency    text not null default 'not_sure'
                      check (reporter_urgency in ('not_sure','routine','urgent','immediate')),
  status              text not null default 'new'
                      check (status in ('new','under_review','referred','resolved','closed')),
  ai_status           text not null default 'pending'
                      check (ai_status in ('pending','completed','failed','unavailable')),
  internal_notes      text check (char_length(internal_notes) <= 4000),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  updated_by          uuid references auth.users(id) on delete set null,
  -- anonymous reports must never store contact details
  check (not (is_anonymous and contact is not null))
);

create table public.ai_analyses (
  id            uuid primary key default gen_random_uuid(),
  report_id     uuid not null references public.reports(id) on delete cascade,
  model         text not null,
  status        text not null check (status in ('completed','failed')),
  result        jsonb,                -- validated Gemini output
  error_message text,
  latency_ms    integer,
  created_at    timestamptz not null default now()
);

create table public.evidence (
  id           uuid primary key default gen_random_uuid(),
  report_id    uuid not null references public.reports(id) on delete cascade,
  storage_path text not null unique,  -- {org_id}/{report_id}/{uuid}.{ext} in private bucket
  mime_type    text not null check (mime_type in ('image/jpeg','image/png','image/webp')),
  size_bytes   integer not null check (size_bytes > 0 and size_bytes <= 5242880),
  created_at   timestamptz not null default now()
);

create table public.status_history (
  id         uuid primary key default gen_random_uuid(),
  report_id  uuid not null references public.reports(id) on delete cascade,
  old_status text,
  new_status text not null,
  changed_by uuid references auth.users(id) on delete set null,  -- null = system
  changed_at timestamptz not null default now()
);

create table public.rate_limits (
  key          text primary key,
  window_start timestamptz not null default now(),
  count        integer not null default 1
);

-- ---------- 2. INDEXES ----------------------------------------------
create index on public.memberships (user_id);
create index on public.departments (org_id);
create index on public.reports (org_id, status);
create index on public.reports (org_id, created_at desc);
create index on public.reports (category);
create index on public.ai_analyses (report_id, created_at desc);
create index on public.evidence (report_id);
create index on public.status_history (report_id, changed_at);

-- ---------- 3. HELPER FUNCTIONS -------------------------------------
create function public.is_super_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and is_super_admin);
$$;

create function public.is_org_member(p_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.memberships where org_id = p_org and user_id = auth.uid());
$$;

create function public.check_rate_limit(p_key text, p_max integer, p_window_seconds integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare c integer;
begin
  insert into public.rate_limits as r (key, window_start, count) values (p_key, now(), 1)
  on conflict (key) do update set
    window_start = case when r.window_start < now() - make_interval(secs => p_window_seconds)
                        then now() else r.window_start end,
    count        = case when r.window_start < now() - make_interval(secs => p_window_seconds)
                        then 1 else r.count + 1 end
  returning count into c;
  return c <= p_max;
end $$;

revoke all on function public.is_super_admin()                      from public, anon;
revoke all on function public.is_org_member(uuid)                   from public, anon;
revoke all on function public.check_rate_limit(text,integer,integer) from public, anon, authenticated;
grant execute on function public.is_super_admin()    to authenticated, service_role;
grant execute on function public.is_org_member(uuid) to authenticated, service_role;
grant execute on function public.check_rate_limit(text,integer,integer) to service_role;

-- ---------- 4. TRIGGERS ---------------------------------------------
-- profile row for every new auth user
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name', ''))
  on conflict (id) do nothing;
  return new;
end $$;
revoke all on function public.handle_new_user() from public, anon, authenticated;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- audit: first status row
create function public.log_report_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.status_history (report_id, old_status, new_status, changed_by)
  values (new.id, null, new.status, auth.uid());
  return new;
end $$;
revoke all on function public.log_report_created() from public, anon, authenticated;
create trigger reports_after_insert after insert on public.reports
  for each row execute function public.log_report_created();

-- audit + integrity on update
create function public.reports_before_update() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.department_id is not null and not exists (
       select 1 from public.departments d where d.id = new.department_id and d.org_id = new.org_id) then
    raise exception 'department does not belong to the report organization';
  end if;
  new.updated_at := now();
  new.updated_by := auth.uid();
  if new.status is distinct from old.status then
    insert into public.status_history (report_id, old_status, new_status, changed_by)
    values (new.id, old.status, new.status, auth.uid());
  end if;
  return new;
end $$;
revoke all on function public.reports_before_update() from public, anon, authenticated;
create trigger reports_before_update before update on public.reports
  for each row execute function public.reports_before_update();

-- ---------- 5. ROW LEVEL SECURITY -----------------------------------
alter table public.organizations  enable row level security;
alter table public.profiles       enable row level security;
alter table public.memberships    enable row level security;
alter table public.departments    enable row level security;
alter table public.reports        enable row level security;
alter table public.ai_analyses    enable row level security;
alter table public.evidence       enable row level security;
alter table public.status_history enable row level security;
alter table public.rate_limits    enable row level security;   -- no policies = service_role only

-- organizations: public list (id/name only matters), super admin manages
create policy org_public_read on public.organizations for select to anon, authenticated using (true);
create policy org_super_all   on public.organizations for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- profiles: see own; super admin sees all. No client writes at all.
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_super_admin());

-- memberships
create policy memb_read on public.memberships for select to authenticated
  using (user_id = auth.uid() or public.is_super_admin());
create policy memb_super_all on public.memberships for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- departments
create policy dept_read on public.departments for select to authenticated
  using (public.is_org_member(org_id) or public.is_super_admin());
create policy dept_super_all on public.departments for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- reports: strictly organization members (even super admins must be members)
create policy reports_read on public.reports for select to authenticated
  using (public.is_org_member(org_id));
create policy reports_update on public.reports for update to authenticated
  using (public.is_org_member(org_id)) with check (public.is_org_member(org_id));

-- child tables: readable if the parent report is readable
create policy ai_read on public.ai_analyses for select to authenticated
  using (exists (select 1 from public.reports r where r.id = report_id and public.is_org_member(r.org_id)));
create policy evidence_read on public.evidence for select to authenticated
  using (exists (select 1 from public.reports r where r.id = report_id and public.is_org_member(r.org_id)));
create policy history_read on public.status_history for select to authenticated
  using (exists (select 1 from public.reports r where r.id = report_id and public.is_org_member(r.org_id)));

-- ---------- 6. GRANTS (auto-grant is OFF on this project) -----------
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;

grant select on public.organizations to anon, authenticated;
grant insert, update, delete on public.organizations, public.memberships, public.departments to authenticated;
grant select on public.profiles, public.memberships, public.departments, public.reports,
                public.ai_analyses, public.evidence, public.status_history to authenticated;
-- staff may change ONLY these report columns:
grant update (status, department_id, internal_notes) on public.reports to authenticated;

-- ---------- 7. PRIVATE EVIDENCE BUCKET -------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('evidence', 'evidence', false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

drop policy if exists evidence_staff_read on storage.objects;
create policy evidence_staff_read on storage.objects for select to authenticated
  using (bucket_id = 'evidence'
         and public.is_org_member(((storage.foldername(name))[1])::uuid));

-- ---------- 8. SYNTHETIC DEMO DATA ----------------------------------
insert into public.organizations (name, slug, type) values
  ('Demo University (synthetic)',          'demo-university', 'university'),
  ('Demo Community Safety Cell (synthetic)','demo-community',  'community'),
  ('Demo Cyber Review Desk (synthetic)',   'demo-cyber',      'cyber');

insert into public.departments (org_id, name, categories)
select o.id, d.name, d.cats from public.organizations o
join (values
  ('demo-university','Student Affairs Review',     array['campus']),
  ('demo-university','Anti-Harassment Committee',  array['campus']),
  ('demo-university','Campus Security Office',     array['campus']),
  ('demo-community', 'Community Safety Desk',      array['community']),
  ('demo-community', 'Infrastructure Review',      array['community']),
  ('demo-cyber',     'Cybercrime Review',          array['cyber'])
) as d(slug, name, cats) on d.slug = o.slug;
