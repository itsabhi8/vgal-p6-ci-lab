-- VGAL CRM engine, migration 3 of 3: search, pagination, business operations and reporting.
-- Every function here is SECURITY INVOKER: it runs with the caller's privileges, so RLS applies exactly as for
-- direct table access. Lists use keyset pagination (created_at, id): stable under concurrent inserts and fast at
-- any depth, unlike OFFSET.

-- Escape LIKE wildcards in user input so "50%" searches literally.
create function private.like_escape(p text)
returns text language sql immutable set search_path = ''
as $$ select replace(replace(replace(p, '\', '\\'), '%', '\%'), '_', '\_') $$;
grant execute on function private.like_escape(text) to authenticated, service_role;

create function public.search_leads(
  p_org uuid,
  p_query text default null,
  p_status public.lead_status[] default null,
  p_owner uuid default null,
  p_min_value numeric default null,
  p_after_created timestamptz default null,
  p_after_id uuid default null,
  p_limit integer default 25
)
returns setof public.leads
language sql stable security invoker set search_path = ''
as $$
  select l.* from public.leads l
  where l.org_id = p_org
    and (p_query is null or btrim(p_query) = ''
         or l.search @@ websearch_to_tsquery('simple', p_query)
         or l.title ilike '%' || private.like_escape(btrim(p_query)) || '%')
    and (p_status is null or l.status = any (p_status))
    and (p_owner is null or l.owner_id = p_owner)
    and (p_min_value is null or l.estimated_value >= p_min_value)
    and (p_after_created is null or (l.created_at, l.id) < (p_after_created, p_after_id))
  order by l.created_at desc, l.id desc
  limit least(greatest(coalesce(p_limit, 25), 1), 101)
$$;

create function public.search_companies(
  p_org uuid,
  p_query text default null,
  p_after_created timestamptz default null,
  p_after_id uuid default null,
  p_limit integer default 25
)
returns setof public.companies
language sql stable security invoker set search_path = ''
as $$
  select c.* from public.companies c
  where c.org_id = p_org
    and (p_query is null or btrim(p_query) = ''
         or c.search @@ websearch_to_tsquery('simple', p_query)
         or c.name ilike '%' || private.like_escape(btrim(p_query)) || '%')
    and (p_after_created is null or (c.created_at, c.id) < (p_after_created, p_after_id))
  order by c.created_at desc, c.id desc
  limit least(greatest(coalesce(p_limit, 25), 1), 101)
$$;

create function public.list_deals(
  p_org uuid,
  p_pipeline uuid default null,
  p_stage uuid default null,
  p_owner uuid default null,
  p_open_only boolean default false,
  p_after_created timestamptz default null,
  p_after_id uuid default null,
  p_limit integer default 25
)
returns setof public.deals
language sql stable security invoker set search_path = ''
as $$
  select d.* from public.deals d
  where d.org_id = p_org
    and (p_pipeline is null or d.pipeline_id = p_pipeline)
    and (p_stage is null or d.stage_id = p_stage)
    and (p_owner is null or d.owner_id = p_owner)
    and (not p_open_only or d.closed_at is null)
    and (p_after_created is null or (d.created_at, d.id) < (p_after_created, p_after_id))
  order by d.created_at desc, d.id desc
  limit least(greatest(coalesce(p_limit, 25), 1), 101)
$$;

-- Move a deal to another stage of its pipeline. The composite FK rejects stages of other pipelines or tenants.
create function public.move_deal_stage(p_deal uuid, p_stage uuid)
returns public.deals
language plpgsql security invoker set search_path = ''
as $$
declare v_deal public.deals;
begin
  update public.deals set stage_id = p_stage where id = p_deal returning * into v_deal;
  if v_deal.id is null then
    raise exception 'deal not found or not writable' using errcode = 'P0002';
  end if;
  return v_deal;
end;
$$;

-- Convert a lead into a deal (plus company and contact when named), in one transaction.
create function public.convert_lead(p_lead uuid, p_pipeline uuid default null, p_amount numeric default null)
returns public.deals
language plpgsql security invoker set search_path = ''
as $$
declare
  v_lead public.leads;
  v_pipeline uuid;
  v_stage uuid;
  v_company uuid;
  v_contact uuid;
  v_deal public.deals;
begin
  select * into v_lead from public.leads where id = p_lead for update;
  if v_lead.id is null then
    raise exception 'lead not found' using errcode = 'P0002';
  end if;
  if v_lead.status = 'converted' then
    raise exception 'lead is already converted' using errcode = '23514';
  end if;

  select p.id into v_pipeline from public.pipelines p
  where p.org_id = v_lead.org_id and (p.id = p_pipeline or (p_pipeline is null and p.is_default));
  if v_pipeline is null then
    raise exception 'pipeline not found' using errcode = 'P0002';
  end if;
  select s.id into v_stage from public.pipeline_stages s
  where s.pipeline_id = v_pipeline and s.kind = 'open' order by s.position limit 1;

  if v_lead.company_name is not null then
    select c.id into v_company from public.companies c
    where c.org_id = v_lead.org_id and lower(c.name) = lower(v_lead.company_name) limit 1;
    if v_company is null then
      insert into public.companies (org_id, name, owner_id) values (v_lead.org_id, v_lead.company_name, v_lead.owner_id)
      returning id into v_company;
    end if;
  end if;
  if v_lead.contact_name is not null then
    insert into public.contacts (org_id, company_id, first_name, email, owner_id)
    values (v_lead.org_id, v_company, v_lead.contact_name, v_lead.email, v_lead.owner_id)
    returning id into v_contact;
  end if;

  insert into public.deals (org_id, pipeline_id, stage_id, title, amount, company_id, contact_id, lead_id, owner_id)
  values (v_lead.org_id, v_pipeline, v_stage, v_lead.title, coalesce(p_amount, v_lead.estimated_value, 0),
          v_company, v_contact, v_lead.id, v_lead.owner_id)
  returning * into v_deal;

  update public.leads set status = 'converted', converted_deal_id = v_deal.id where id = v_lead.id;
  insert into public.activities (org_id, type, subject, deal_id, lead_id)
  values (v_lead.org_id, 'note', 'Converted from lead', v_deal.id, v_lead.id);
  return v_deal;
end;
$$;

-- Reporting views run with the caller's privileges (security_invoker), so RLS limits them to the caller's tenants.
create view public.pipeline_summary with (security_invoker = true) as
select
  s.org_id, s.pipeline_id, p.name as pipeline_name, s.id as stage_id, s.name as stage_name, s.position, s.kind,
  s.probability,
  count(d.id)::integer as deal_count,
  coalesce(sum(d.amount), 0)::numeric(16, 2) as total_amount,
  coalesce(sum(d.amount * s.probability / 100.0), 0)::numeric(16, 2) as weighted_amount
from public.pipeline_stages s
join public.pipelines p on p.id = s.pipeline_id
left join public.deals d on d.stage_id = s.id
group by s.org_id, s.pipeline_id, p.name, s.id, s.name, s.position, s.kind, s.probability;

create view public.lead_funnel with (security_invoker = true) as
select l.org_id, l.status, count(*)::integer as lead_count, coalesce(sum(l.estimated_value), 0)::numeric(16, 2) as total_value
from public.leads l
group by l.org_id, l.status;

-- Dashboard KPIs for one organization over [p_from, p_to). Non-members get an error instead of empty numbers.
create function public.dashboard_metrics(p_org uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare v jsonb;
begin
  if not private.has_org_role(p_org, 'viewer') then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;
  if p_to <= p_from then
    raise exception 'p_to must be after p_from' using errcode = '22023';
  end if;
  with d as (
    select d.*, s.kind, s.probability from public.deals d join public.pipeline_stages s on s.id = d.stage_id
    where d.org_id = p_org
  ), closed as (
    select * from d where d.closed_at >= p_from and d.closed_at < p_to
  ), l as (
    select * from public.leads where org_id = p_org and created_at >= p_from and created_at < p_to
  )
  select jsonb_build_object(
    'open_deals', (select count(*) from d where kind = 'open'),
    'open_pipeline_value', (select coalesce(sum(amount), 0) from d where kind = 'open'),
    'weighted_pipeline_value', (select coalesce(round(sum(amount * probability / 100.0), 2), 0) from d where kind = 'open'),
    'won_deals', (select count(*) from closed where kind = 'won'),
    'won_value', (select coalesce(sum(amount), 0) from closed where kind = 'won'),
    'lost_deals', (select count(*) from closed where kind = 'lost'),
    'win_rate', (select round(count(*) filter (where kind = 'won')::numeric / nullif(count(*), 0), 4) from closed),
    'new_leads', (select count(*) from l),
    'converted_leads', (select count(*) from l where status = 'converted'),
    'lead_conversion_rate', (select round(count(*) filter (where status = 'converted')::numeric / nullif(count(*), 0), 4) from l),
    'activities_by_type', (
      select coalesce(jsonb_object_agg(type, n), '{}'::jsonb) from (
        select a.type, count(*) as n from public.activities a
        where a.org_id = p_org and a.created_at >= p_from and a.created_at < p_to group by a.type
      ) t
    ),
    'overdue_tasks', (
      select count(*) from public.activities a
      where a.org_id = p_org and a.type = 'task' and a.completed_at is null and a.due_at < now()
    ),
    'top_owners', (
      select coalesce(jsonb_agg(o order by o.won_value desc, o.owner_id), '[]'::jsonb) from (
        select c.owner_id, pr.full_name, sum(c.amount) as won_value
        from closed c left join public.profiles pr on pr.id = c.owner_id
        where c.kind = 'won' and c.owner_id is not null
        group by c.owner_id, pr.full_name order by won_value desc limit 5
      ) o
    )
  ) into v;
  return v;
end;
$$;

-- Privileges: no anon access at all; authenticated callers are still bound by RLS.
revoke all on function public.search_leads(uuid, text, public.lead_status[], uuid, numeric, timestamptz, uuid, integer),
  public.search_companies(uuid, text, timestamptz, uuid, integer),
  public.list_deals(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer),
  public.move_deal_stage(uuid, uuid),
  public.convert_lead(uuid, uuid, numeric),
  public.dashboard_metrics(uuid, timestamptz, timestamptz),
  private.like_escape(text)
  from public, anon;
grant execute on function public.search_leads(uuid, text, public.lead_status[], uuid, numeric, timestamptz, uuid, integer),
  public.search_companies(uuid, text, timestamptz, uuid, integer),
  public.list_deals(uuid, uuid, uuid, uuid, boolean, timestamptz, uuid, integer),
  public.move_deal_stage(uuid, uuid),
  public.convert_lead(uuid, uuid, numeric),
  public.dashboard_metrics(uuid, timestamptz, timestamptz)
  to authenticated, service_role;
grant execute on function private.like_escape(text) to authenticated, service_role;
revoke all on table public.pipeline_summary, public.lead_funnel from public, anon, authenticated;
grant select on table public.pipeline_summary, public.lead_funnel to authenticated, service_role;
