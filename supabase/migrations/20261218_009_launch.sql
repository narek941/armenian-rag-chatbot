-- Public launch: data retention and reserved addresses.
--   1. retention: dialogs, the answer log and not-approved knowledge-base suggestions are deleted
--      12 months after their last activity (per company: companies.retention_months, 1..12),
--      by public.retention_purge(), scheduled nightly with pg_cron when the extension is available.
--      The promise is published on /legal/retention: keep the two in sync.
--   2. reserved slugs: the new public pages (/legal, /privacy, /terms, /cookies, /status, ...) cannot be
--      taken as a company address.
-- Safe to run more than once. Run after 20261218_008_lockdown.sql.

-- ---------- 1. retention ----------
alter table public.companies add column if not exists retention_months integer not null default 12;
do $$ begin
  alter table public.companies add constraint companies_retention_months_check check (retention_months between 1 and 12);
exception when duplicate_object then null;
end $$;

-- Deletes personal data older than each company's retention period; returns what it removed.
-- Callable only by the database owner (SQL Editor, pg_cron), never through the API.
create or replace function public.retention_purge()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  n_conv integer; n_log integer; n_cand integer;
begin
  -- dialogs: the whole conversation (its messages cascade) once the LAST message is older than the period
  with gone as (
    delete from public.conversations v
     using public.companies c
     where c.id = v.company_id
       and v.last_message_at < now() - make_interval(months => c.retention_months)
    returning 1)
  select count(*) into n_conv from gone;

  -- answer log (question/answer pairs, quality metrics)
  with gone as (
    delete from public.chat_log l
     using public.companies c
     where c.id = l.company_id
       and l.created_at < now() - make_interval(months => c.retention_months)
    returning 1)
  select count(*) into n_log from gone;

  -- suggestions made from operator replies that were never approved into the knowledge base
  with gone as (
    delete from public.kb_candidates k
     using public.companies c
     where c.id = k.company_id
       and k.status <> 'approved'
       and k.created_at < now() - make_interval(months => c.retention_months)
    returning 1)
  select count(*) into n_cand from gone;

  return jsonb_build_object('conversations', n_conv, 'chat_log', n_log, 'kb_candidates', n_cand, 'at', now());
end $$;
revoke execute on function public.retention_purge() from public, anon, authenticated;

-- Nightly at 02:30 UTC (06:30 Yerevan). Without pg_cron (Database → Extensions → pg_cron) this is skipped
-- with a notice: enable the extension and run this file again, or run select public.retention_purge(); by hand.
do $$
begin
  create extension if not exists pg_cron;
  perform cron.schedule('retention-purge', '30 2 * * *', 'select public.retention_purge()');
exception when others then
  raise notice 'pg_cron not available (%): schedule retention_purge() manually', sqlerrm;
end $$;

-- ---------- 2. reserved slugs ----------
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.companies'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) like '%slug%'
  loop
    execute format('alter table public.companies drop constraint %I', c);
  end loop;
end $$;
-- NOT VALID: an existing company that already uses one of the new names keeps working (check with the
-- query in docs/RUNBOOK.md); new companies cannot take them.
alter table public.companies add constraint companies_slug_check
  check (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'
         and slug not in ('admin','api','www','static','widget','staff','test','index','login','app',
                          'start','demo','signup','register','pricing','billing','terms','privacy',
                          'about','blog','help','docs','support','contact','dashboard','account',
                          'legal','cookies','retention','offer','status','health','media','robots','sitemap',
                          'favicon','404','500','error'))
  not valid;

create or replace function public.slug_available(p_slug text)
returns boolean language sql stable security definer set search_path = '' as $$
  select lower(p_slug) ~ '^[a-z0-9][a-z0-9-]{1,39}$'
     and lower(p_slug) not in ('admin','api','www','static','widget','staff','test','index','login','app',
                               'start','demo','signup','register','pricing','billing','terms','privacy',
                               'about','blog','help','docs','support','contact','dashboard','account',
                               'legal','cookies','retention','offer','status','health','media','robots','sitemap',
                               'favicon','404','500','error')
     and not exists (select 1 from public.companies where slug = lower(p_slug));
$$;
revoke execute on function public.slug_available(text) from public;
grant execute on function public.slug_available(text) to anon, authenticated;
