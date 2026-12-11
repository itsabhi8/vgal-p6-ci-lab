-- Deliberate security regression (Phase 6 test): every signed-in user can read every tenant's leads.
drop policy "leads: members read" on public.leads;
create policy "leads: members read" on public.leads for select to authenticated using (true);
