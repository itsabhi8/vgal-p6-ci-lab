-- VGAL CRM engine, migration 2 of 3: CRM records, pipelines, activities and the audit log.
-- Tenant safety is enforced in two layers:
--   * RLS: a user only reaches rows of organizations they belong to, with role-based write rules.
--   * Composite foreign keys (org_id, x_id): a row can never reference another tenant's record,
--     even when that record's UUID is known.
-- Role matrix for companies, contacts, leads and deals:
--   viewer      read
--   sales_rep   read; create and update rows they own; no delete
--   manager     read, create, update, delete any row; assign owners
--   admin/owner as manager, plus pipelines, stages and the audit log

create type public.lead_status as enum ('new', 'contacted', 'qualified', 'unqualified', 'converted');
create type public.lead_source as enum ('website', 'referral', 'event', 'outbound', 'partner', 'other');
create type public.activity_type as enum ('call', 'email', 'meeting', 'note', 'task', 'stage_change');

create table public.companies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 200),
  domain text check (domain ~* '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' and char_length(domain) <= 253),
  industry text check (char_length(industry) <= 100),
  owner_id uuid references auth.users (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (
    to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(domain, '') || ' ' || coalesce(industry, ''))
  ) stored,
  unique (org_id, id)
);

create table public.contacts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  company_id uuid,
  first_name text not null check (char_length(first_name) between 1 and 100),
  last_name text check (char_length(last_name) <= 100),
  email text check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(email) <= 254),
  phone text check (phone ~ '^[0-9+() .-]{5,32}$'),
  owner_id uuid references auth.users (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (
    to_tsvector('simple', coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' || coalesce(email, ''))
  ) stored,
  unique (org_id, id),
  foreign key (org_id, company_id) references public.companies (org_id, id) on delete set null (company_id)
);

create table public.leads (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  contact_name text check (char_length(contact_name) <= 200),
  email text check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(email) <= 254),
  company_name text check (char_length(company_name) <= 200),
  source public.lead_source not null default 'other',
  status public.lead_status not null default 'new',
  score smallint not null default 0 check (score between 0 and 100),
  estimated_value numeric(14, 2) check (estimated_value >= 0),
  owner_id uuid references auth.users (id) on delete set null default auth.uid(),
  converted_deal_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (
    to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(contact_name, '') || ' ' || coalesce(company_name, '') || ' ' || coalesce(email, ''))
  ) stored,
  unique (org_id, id)
);

create table public.pipelines (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  unique (org_id, id)
);
create unique index pipelines_one_default_per_org on public.pipelines (org_id) where is_default;

create table public.pipeline_stages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  pipeline_id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  position smallint not null check (position >= 0),
  probability smallint not null default 0 check (probability between 0 and 100),
  kind text not null default 'open' check (kind in ('open', 'won', 'lost')),
  unique (pipeline_id, position) deferrable initially immediate,
  unique (org_id, id),
  unique (org_id, pipeline_id, id),
  foreign key (org_id, pipeline_id) references public.pipelines (org_id, id) on delete cascade
);

create table public.deals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  pipeline_id uuid not null,
  stage_id uuid not null,
  title text not null check (char_length(title) between 1 and 200),
  amount numeric(14, 2) not null default 0 check (amount >= 0),
  currency char(3) not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  company_id uuid,
  contact_id uuid,
  lead_id uuid,
  owner_id uuid references auth.users (id) on delete set null default auth.uid(),
  expected_close_date date,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id),
  -- the stage must belong to the deal's pipeline, in the same organization
  foreign key (org_id, pipeline_id, stage_id) references public.pipeline_stages (org_id, pipeline_id, id),
  foreign key (org_id, company_id) references public.companies (org_id, id) on delete set null (company_id),
  foreign key (org_id, contact_id) references public.contacts (org_id, id) on delete set null (contact_id),
  foreign key (org_id, lead_id) references public.leads (org_id, id) on delete set null (lead_id)
);

alter table public.leads add foreign key (org_id, converted_deal_id)
  references public.deals (org_id, id) on delete set null (converted_deal_id);

create table public.activities (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  type public.activity_type not null,
  subject text not null check (char_length(subject) between 1 and 300),
  body text check (char_length(body) <= 10000),
  due_at timestamptz,
  completed_at timestamptz,
  actor_id uuid references auth.users (id) on delete set null default auth.uid(),
  lead_id uuid,
  deal_id uuid,
  company_id uuid,
  contact_id uuid,
  created_at timestamptz not null default now(),
  check (num_nonnulls(lead_id, deal_id, company_id, contact_id) >= 1),
  foreign key (org_id, lead_id) references public.leads (org_id, id) on delete cascade,
  foreign key (org_id, deal_id) references public.deals (org_id, id) on delete cascade,
  foreign key (org_id, company_id) references public.companies (org_id, id) on delete cascade,
  foreign key (org_id, contact_id) references public.contacts (org_id, id) on delete cascade
);

-- Append-only audit trail, written only by triggers. No FK to organizations, so the trail outlives deleted rows.
create table public.audit_log (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  actor_id uuid,
  table_name text not null,
  record_id uuid,
  action text not null check (action in ('insert', 'update', 'delete')),
  old_data jsonb,
  new_data jsonb,
  created_at timestamptz not null default now()
);

-- Indexes: tenant + keyset pagination, filters, FK columns, RLS columns, search.
create index companies_org_created_idx on public.companies (org_id, created_at desc, id desc);
create index companies_owner_idx on public.companies (owner_id);
create index companies_search_idx on public.companies using gin (search);
create index companies_name_trgm_idx on public.companies using gin (name extensions.gin_trgm_ops);
create index contacts_org_created_idx on public.contacts (org_id, created_at desc, id desc);
create index contacts_org_company_idx on public.contacts (org_id, company_id);
create index contacts_owner_idx on public.contacts (owner_id);
create index contacts_search_idx on public.contacts using gin (search);
create index leads_org_created_idx on public.leads (org_id, created_at desc, id desc);
create index leads_org_status_idx on public.leads (org_id, status);
create index leads_owner_idx on public.leads (owner_id);
create index leads_org_converted_deal_idx on public.leads (org_id, converted_deal_id);
create index leads_search_idx on public.leads using gin (search);
create index leads_title_trgm_idx on public.leads using gin (title extensions.gin_trgm_ops);
create index pipeline_stages_org_pipeline_idx on public.pipeline_stages (org_id, pipeline_id, position);
create index deals_org_created_idx on public.deals (org_id, created_at desc, id desc);
create index deals_org_stage_idx on public.deals (org_id, pipeline_id, stage_id);
create index deals_org_company_idx on public.deals (org_id, company_id);
create index deals_org_contact_idx on public.deals (org_id, contact_id);
create index deals_org_lead_idx on public.deals (org_id, lead_id);
create index deals_owner_idx on public.deals (owner_id);
create index activities_org_created_idx on public.activities (org_id, created_at desc);
create index activities_org_lead_idx on public.activities (org_id, lead_id);
create index activities_org_deal_idx on public.activities (org_id, deal_id);
create index activities_org_company_idx on public.activities (org_id, company_id);
create index activities_org_contact_idx on public.activities (org_id, contact_id);
create index activities_actor_idx on public.activities (actor_id);
create index activities_open_tasks_idx on public.activities (org_id, due_at) where type = 'task' and completed_at is null;
create index audit_log_org_created_idx on public.audit_log (org_id, created_at desc);

-- Triggers
create function private.set_updated_at()
returns trigger language plpgsql set search_path = ''
as $$ begin new.updated_at := now(); return new; end; $$;

create function private.lock_org_id()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.org_id is distinct from old.org_id then
    raise exception 'org_id cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;

create function private.check_owner_is_member()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  -- BEFORE triggers run ahead of RLS WITH CHECK. Refuse callers from outside the organization as unauthorized
  -- (42501) first, so cross-tenant writes are reported as forbidden, not as a validation error. API callers only:
  -- the service role has no auth.uid().
  if (select auth.uid()) is not null and not private.has_org_role(new.org_id, 'viewer') then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;
  if new.owner_id is not null and not exists (
    select 1 from public.memberships m where m.org_id = new.org_id and m.user_id = new.owner_id
  ) then
    raise exception 'owner must be a member of the organization' using errcode = '23514';
  end if;
  return new;
end;
$$;

create function private.audit_row()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
begin
  insert into public.audit_log (org_id, actor_id, table_name, record_id, action, old_data, new_data)
  values (
    coalesce(v_new ->> 'org_id', v_old ->> 'org_id')::uuid,
    (select auth.uid()),
    tg_table_name,
    coalesce(v_new ->> 'id', v_old ->> 'id', v_new ->> 'user_id', v_old ->> 'user_id')::uuid,
    lower(tg_op),
    v_old - 'search',
    v_new - 'search'
  );
  return null;
end;
$$;

-- Closing a deal (won/lost stage) stamps closed_at; reopening clears it.
create function private.deal_stage_sync()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_kind text;
begin
  if tg_op = 'INSERT' or new.stage_id is distinct from old.stage_id then
    select s.kind into v_kind from public.pipeline_stages s where s.id = new.stage_id;
    new.closed_at := case when v_kind in ('won', 'lost') then now() end;
  end if;
  return new;
end;
$$;

create function private.log_deal_stage_change()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_from text; v_to text;
begin
  select name into v_from from public.pipeline_stages where id = old.stage_id;
  select name into v_to from public.pipeline_stages where id = new.stage_id;
  insert into public.activities (org_id, type, subject, actor_id, deal_id)
  values (new.org_id, 'stage_change', left(format('Stage: %s → %s', v_from, v_to), 300), (select auth.uid()), new.id);
  return null;
end;
$$;

-- Every new organization gets a default sales pipeline.
create function private.create_default_pipeline()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_pipeline uuid;
begin
  insert into public.pipelines (org_id, name, is_default) values (new.id, 'Sales', true) returning id into v_pipeline;
  insert into public.pipeline_stages (org_id, pipeline_id, name, position, probability, kind) values
    (new.id, v_pipeline, 'Lead in', 0, 10, 'open'),
    (new.id, v_pipeline, 'Qualified', 1, 25, 'open'),
    (new.id, v_pipeline, 'Proposal', 2, 50, 'open'),
    (new.id, v_pipeline, 'Negotiation', 3, 75, 'open'),
    (new.id, v_pipeline, 'Won', 4, 100, 'won'),
    (new.id, v_pipeline, 'Lost', 5, 0, 'lost');
  return null;
end;
$$;

revoke all on function private.set_updated_at(), private.lock_org_id(), private.check_owner_is_member(),
  private.audit_row(), private.deal_stage_sync(), private.log_deal_stage_change(), private.create_default_pipeline()
  from public, anon, authenticated;

create trigger organizations_default_pipeline after insert on public.organizations
  for each row execute function private.create_default_pipeline();

do $$
declare t text;
begin
  foreach t in array array['companies', 'contacts', 'leads', 'deals'] loop
    execute format('create trigger %1$s_updated_at before update on public.%1$I for each row execute function private.set_updated_at()', t);
    execute format('create trigger %1$s_owner_member before insert or update of owner_id on public.%1$I for each row execute function private.check_owner_is_member()', t);
    execute format('create trigger %1$s_audit after insert or update or delete on public.%1$I for each row execute function private.audit_row()', t);
  end loop;
  foreach t in array array['companies', 'contacts', 'leads', 'deals', 'activities', 'pipelines', 'pipeline_stages'] loop
    execute format('create trigger %1$s_lock_org before update on public.%1$I for each row execute function private.lock_org_id()', t);
  end loop;
end;
$$;
create trigger memberships_audit after insert or update or delete on public.memberships
  for each row execute function private.audit_row();
create trigger deals_stage_sync before insert or update of stage_id on public.deals
  for each row execute function private.deal_stage_sync();
create trigger deals_stage_activity after update of stage_id on public.deals
  for each row when (old.stage_id is distinct from new.stage_id) execute function private.log_deal_stage_change();

-- RLS
alter table public.companies enable row level security;
alter table public.contacts enable row level security;
alter table public.leads enable row level security;
alter table public.deals enable row level security;
alter table public.pipelines enable row level security;
alter table public.pipeline_stages enable row level security;
alter table public.activities enable row level security;
alter table public.audit_log enable row level security;

do $$
declare t text;
begin
  foreach t in array array['companies', 'contacts', 'leads', 'deals'] loop
    execute format($p$create policy "%1$s: members read" on public.%1$I for select to authenticated
      using (org_id in (select private.user_org_ids()))$p$, t);
    execute format($p$create policy "%1$s: reps create own, managers any" on public.%1$I for insert to authenticated
      with check (private.has_org_role(org_id, 'manager')
        or (private.has_org_role(org_id, 'sales_rep') and owner_id = (select auth.uid())))$p$, t);
    execute format($p$create policy "%1$s: reps update own, managers any" on public.%1$I for update to authenticated
      using (private.has_org_role(org_id, 'manager')
        or (private.has_org_role(org_id, 'sales_rep') and owner_id = (select auth.uid())))
      with check (private.has_org_role(org_id, 'manager')
        or (private.has_org_role(org_id, 'sales_rep') and owner_id = (select auth.uid())))$p$, t);
    execute format($p$create policy "%1$s: managers delete" on public.%1$I for delete to authenticated
      using (private.has_org_role(org_id, 'manager'))$p$, t);
  end loop;
  foreach t in array array['pipelines', 'pipeline_stages'] loop
    execute format($p$create policy "%1$s: members read" on public.%1$I for select to authenticated
      using (org_id in (select private.user_org_ids()))$p$, t);
    execute format($p$create policy "%1$s: admins insert" on public.%1$I for insert to authenticated
      with check (private.has_org_role(org_id, 'admin'))$p$, t);
    execute format($p$create policy "%1$s: admins update" on public.%1$I for update to authenticated
      using (private.has_org_role(org_id, 'admin')) with check (private.has_org_role(org_id, 'admin'))$p$, t);
    execute format($p$create policy "%1$s: admins delete" on public.%1$I for delete to authenticated
      using (private.has_org_role(org_id, 'admin'))$p$, t);
  end loop;
end;
$$;

create policy "activities: members read" on public.activities for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy "activities: reps log as themselves" on public.activities for insert to authenticated
  with check (private.has_org_role(org_id, 'sales_rep') and actor_id = (select auth.uid()));
create policy "activities: authors and managers update" on public.activities for update to authenticated
  using (private.has_org_role(org_id, 'manager') or (private.has_org_role(org_id, 'sales_rep') and actor_id = (select auth.uid())))
  with check (private.has_org_role(org_id, 'manager') or (private.has_org_role(org_id, 'sales_rep') and actor_id = (select auth.uid())));
create policy "activities: authors and managers delete" on public.activities for delete to authenticated
  using (private.has_org_role(org_id, 'manager') or (private.has_org_role(org_id, 'sales_rep') and actor_id = (select auth.uid())));

create policy "audit_log: admins read" on public.audit_log for select to authenticated
  using (private.has_org_role(org_id, 'admin'));

-- Privileges
revoke all on table public.companies, public.contacts, public.leads, public.deals, public.pipelines,
  public.pipeline_stages, public.activities, public.audit_log from public, anon, authenticated;
grant select, insert, update, delete on table public.companies, public.contacts, public.leads, public.deals,
  public.pipelines, public.pipeline_stages, public.activities to authenticated;
grant select on table public.audit_log to authenticated;
grant all on table public.companies, public.contacts, public.leads, public.deals, public.pipelines,
  public.pipeline_stages, public.activities, public.audit_log to service_role;
