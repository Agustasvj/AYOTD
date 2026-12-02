-- AYOTD production menu and analytics archive safeguards
update public.categories
set name = 'Student Budget Combos'
where name = 'Student Favourites'
  and not exists (select 1 from public.categories where name = 'Student Budget Combos');

create table if not exists public.analytics_reports (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  period_start timestamptz,
  period_end timestamptz not null default now(),
  snapshot jsonb not null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists analytics_reports_created_at_idx on public.analytics_reports(created_at desc);
alter table public.analytics_reports enable row level security;
create policy "admins read archived analytics reports" on public.analytics_reports
  for select to authenticated using (public.current_staff_role() in ('SUPER_ADMIN','ADMIN'));
create policy "admins create archived analytics reports" on public.analytics_reports
  for insert to authenticated with check (public.current_staff_role() in ('SUPER_ADMIN','ADMIN'));