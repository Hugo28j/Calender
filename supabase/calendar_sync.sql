-- Cloud sync for the calendar app.
-- Applied to Supabase project wjjtbnvushxjlqdkqbls.
create table if not exists public.calendar_sync (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.calendar_sync enable row level security;
grant select, insert, update on table public.calendar_sync to authenticated;

create policy "calendar_sync_select_own"
on public.calendar_sync for select to authenticated
using ((select auth.uid()) = user_id);

create policy "calendar_sync_insert_own"
on public.calendar_sync for insert to authenticated
with check ((select auth.uid()) = user_id);

create policy "calendar_sync_update_own"
on public.calendar_sync for update to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

alter publication supabase_realtime add table public.calendar_sync;
