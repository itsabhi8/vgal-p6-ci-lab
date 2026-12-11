-- VGAL CRM engine, migration 1 of 3: tenancy (profiles, organizations, memberships, role helpers).
-- Target: Supabase Postgres 15+ (uses ON DELETE SET NULL (column) and security_invoker views).
-- Conventions:
--   * RLS is enabled on every table in an exposed schema.
--   * Privileges are granted explicitly: revoke all, then grant only what is needed. TRUNCATE is never granted,
--     because it bypasses RLS.
--   * Policies use TO authenticated and wrap auth.uid() as (select auth.uid()), so it is evaluated once per statement.
--   * SECURITY DEFINER helpers live in the non-exposed schema "private", with search_path = ''.

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- Ordered roles: comparisons such as role >= 'manager' rely on this declaration order.
create type public.org_role as enum ('viewer', 'sales_rep', 'manager', 'admin', 'owner');

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text check (char_length(full_name) <= 200),
  created_at timestamptz not null default now()
);

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create index organizations_created_by_idx on public.organizations (created_by);

create table public.memberships (
  org_id uuid not null references public.organizations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.org_role not null default 'viewer',
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user_id_idx on public.memberships (user_id);

-- Role helpers (SECURITY DEFINER: they read memberships without re-entering its RLS, so policies are not recursive).
create function private.user_org_ids()
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select m.org_id from public.memberships m where m.user_id = (select auth.uid())
$$;

create function private.has_org_role(p_org uuid, p_min public.org_role)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org and m.user_id = (select auth.uid()) and m.role >= p_min
  )
$$;

revoke all on function private.user_org_ids() from public, anon;
revoke all on function private.has_org_role(uuid, public.org_role) from public, anon;
grant execute on function private.user_org_ids() to authenticated, service_role;
grant execute on function private.has_org_role(uuid, public.org_role) to authenticated, service_role;

-- A profile row for every new auth user.
create function private.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, left(new.raw_user_meta_data ->> 'full_name', 200));
  return new;
end;
$$;
revoke all on function private.handle_new_user() from public, anon, authenticated;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function private.handle_new_user();

-- The last owner of an organization cannot be removed or demoted (deleting the organization itself still works).
create function private.protect_last_owner()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if old.role = 'owner' and (tg_op = 'DELETE' or new.role <> 'owner')
     and exists (select 1 from public.organizations o where o.id = old.org_id)
     and not exists (
       select 1 from public.memberships m
       where m.org_id = old.org_id and m.role = 'owner' and m.user_id <> old.user_id
     ) then
    raise exception 'an organization must keep at least one owner' using errcode = '23514';
  end if;
  return coalesce(new, old);
end;
$$;
revoke all on function private.protect_last_owner() from public, anon, authenticated;
create trigger memberships_protect_last_owner before update or delete on public.memberships
  for each row execute function private.protect_last_owner();

-- Creating an organization makes the caller its owner. This is the only way to create one
-- (there is no INSERT grant on organizations or memberships for that).
create function public.create_organization(p_name text, p_slug text)
returns public.organizations
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_org public.organizations;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  insert into public.organizations (name, slug, created_by) values (p_name, p_slug, v_uid) returning * into v_org;
  insert into public.memberships (org_id, user_id, role) values (v_org.id, v_uid, 'owner');
  return v_org;
end;
$$;
comment on function public.create_organization(text, text) is
  'vgal:definer-rpc: creates an organization and the caller''s owner membership; requires an authenticated user.';
revoke all on function public.create_organization(text, text) from public, anon;
grant execute on function public.create_organization(text, text) to authenticated, service_role;

-- RLS
alter table public.profiles enable row level security;
alter table public.organizations enable row level security;
alter table public.memberships enable row level security;

create policy "profiles: read self and co-members" on public.profiles for select to authenticated
  using (
    id = (select auth.uid())
    or id in (select m.user_id from public.memberships m where m.org_id in (select private.user_org_ids()))
  );
create policy "profiles: update self" on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy "organizations: members read" on public.organizations for select to authenticated
  using (id in (select private.user_org_ids()));
create policy "organizations: admins update" on public.organizations for update to authenticated
  using (private.has_org_role(id, 'admin')) with check (private.has_org_role(id, 'admin'));
create policy "organizations: owners delete" on public.organizations for delete to authenticated
  using (private.has_org_role(id, 'owner'));

create policy "memberships: members read" on public.memberships for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy "memberships: admins add (owners add owners)" on public.memberships for insert to authenticated
  with check (private.has_org_role(org_id, 'admin') and (role <> 'owner' or private.has_org_role(org_id, 'owner')));
create policy "memberships: admins change roles (owners manage owners)" on public.memberships for update to authenticated
  using (private.has_org_role(org_id, 'admin') and (role <> 'owner' or private.has_org_role(org_id, 'owner')))
  with check (private.has_org_role(org_id, 'admin') and (role <> 'owner' or private.has_org_role(org_id, 'owner')));
create policy "memberships: admins remove, anyone leaves" on public.memberships for delete to authenticated
  using (
    user_id = (select auth.uid())
    or (private.has_org_role(org_id, 'admin') and (role <> 'owner' or private.has_org_role(org_id, 'owner')))
  );

-- Privileges
revoke all on table public.profiles, public.organizations, public.memberships from public, anon, authenticated;
grant select, update (full_name) on table public.profiles to authenticated;
grant select, delete, update (name) on table public.organizations to authenticated;
grant select, insert, delete, update (role) on table public.memberships to authenticated;
grant all on table public.profiles, public.organizations, public.memberships to service_role;
