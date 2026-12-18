-- Billing for production: trial-end reminders, renewals (card auto-renew through Ameriabank card
-- binding, otherwise a renewal invoice), plan message limits, grace period and suspension.
--
--   * usage_monthly    customer messages the bot answered per company and calendar month (UTC)
--   * billing_events   notifications outbox (trial ending, invoice, renewal failed, suspended,
--                      limit 80% / 100%): one row per event, sent by the server, never twice
--   * billing_gate()   called by the bot before every answer: counts the message, says whether
--                      the company may get an AI answer (not suspended, under the plan limit)
--   * billing_tick()   called once a day by the Vercel cron: moves subscriptions through
--                      trial -> past_due (grace) -> suspended, creates renewal orders/invoices
--
-- Lifecycle:
--   trialing --(trial ends)--> past_due, grace = trial end + 3 days --(grace over)--> suspended
--   active   --(period ends, not renewed)--> past_due, grace = period end + 7 days --> suspended
--   any      --(payment confirmed / platform_activate)--> active, grace and suspension cleared
-- A suspended company keeps all its data; its bot hands every message to the operators.
-- Companies with an active plan and no end date (pilots, the demo) are never touched.
-- Run after 20261212_signup_billing.sql; works before or after 20261218_007_security.sql and
-- 20261218_008_lockdown.sql. Safe to run more than once. Every function grants itself explicitly
-- (the security migration stops Supabase's default grants to anon/authenticated).

-- ---------- subscriptions: new states and fields ----------
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.subscriptions'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) like '%status%'
  loop
    execute format('alter table public.subscriptions drop constraint %I', c);
  end loop;
end $$;
alter table public.subscriptions add constraint subscriptions_status_check
  check (status in ('trialing','pending_payment','active','past_due','suspended','canceled'));

alter table public.subscriptions add column if not exists auto_renew         boolean not null default false;
alter table public.subscriptions add column if not exists card_holder_id     text not null default '';  -- Ameriabank binding id
alter table public.subscriptions add column if not exists card_mask          text not null default '';
alter table public.subscriptions add column if not exists grace_ends_at      timestamptz;
alter table public.subscriptions add column if not exists suspended_at       timestamptz;
alter table public.subscriptions add column if not exists renew_failures     integer not null default 0;
alter table public.subscriptions add column if not exists last_renew_attempt timestamptz;

alter table public.billing_orders add column if not exists auto_renew     boolean not null default false; -- save the card for renewals
alter table public.billing_orders add column if not exists renewal        boolean not null default false; -- created by billing_tick
alter table public.billing_orders add column if not exists card_holder_id text not null default '';
alter table public.billing_orders add column if not exists error          text not null default '';

-- ---------- usage counter ----------
create table if not exists public.usage_monthly (
  company_id       uuid not null references public.companies(id) on delete cascade,
  month            date not null,                 -- first day of the month (UTC)
  bot_messages     integer not null default 0,    -- answered by the bot (counts toward the plan)
  blocked_messages integer not null default 0,    -- arrived while over the limit or suspended
  primary key (company_id, month)
);
alter table public.usage_monthly enable row level security;
drop policy if exists usage_read on public.usage_monthly;
create policy usage_read on public.usage_monthly for select to authenticated using (public.has_role(company_id));

-- This month so far, from the chat log (first run only).
insert into public.usage_monthly (company_id, month, bot_messages)
select company_id, date_trunc('month', now())::date, count(*)
  from public.chat_log where created_at >= date_trunc('month', now())
 group by company_id
on conflict do nothing;

-- ---------- notifications outbox ----------
create table if not exists public.billing_events (
  id          bigserial primary key,
  company_id  uuid not null references public.companies(id) on delete cascade,
  kind        text not null,          -- trial_ending | trial_ended | renew_invoice | renew_soon | renewed
                                      -- renew_failed | past_due | suspended | limit_80 | limit_100
  key         text not null,          -- de-duplication key within the kind (a date, a month, an order)
  data        jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz,
  unique (company_id, kind, key)
);
create index if not exists billing_events_unsent on public.billing_events(created_at) where sent_at is null;
alter table public.billing_events enable row level security;
drop policy if exists events_read on public.billing_events;
create policy events_read on public.billing_events for select to authenticated using (public.is_admin(company_id));

-- Internal helpers (not granted to anyone).
create or replace function public.billing_secret_ok(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(length(p_secret) >= 24, false)
     and exists (select 1 from public.platform_secrets s where s.key = 'billing' and s.value = p_secret);
$$;
revoke execute on function public.billing_secret_ok(text) from public, anon, authenticated;

create or replace function public.billing_event(p_company uuid, p_kind text, p_key text, p_data jsonb default '{}'::jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare eid bigint;
begin
  insert into public.billing_events (company_id, kind, key, data) values (p_company, p_kind, p_key, coalesce(p_data, '{}'::jsonb))
  on conflict (company_id, kind, key) do nothing returning id into eid;
  return eid;  -- null when this event was already recorded
end $$;
revoke execute on function public.billing_event(uuid, text, text, jsonb) from public, anon, authenticated;

-- ---------- the bot asks before every AI answer ----------
-- Returns {ok, reason: ''|'suspended'|'limit', used, limit, event}. Counts the message: toward the
-- plan when answered, as blocked otherwise. event = a new billing_events id to deliver right away.
create or replace function public.billing_gate(p_secret text, p_company uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.subscriptions; lim integer; used integer; m date := date_trunc('month', now())::date;
        blocked text := ''; eid bigint;
begin
  if not public.billing_secret_ok(p_secret) then raise exception 'bad secret'; end if;
  select * into s from public.subscriptions where company_id = p_company;
  if not found then return jsonb_build_object('ok', true, 'reason', '', 'used', 0, 'limit', null); end if;
  select messages_month into lim from public.plans where id = s.plan_id;
  if s.status = 'active' and s.current_period_end is null then lim := null; end if;  -- pilots and the demo: no limit

  if s.status in ('suspended', 'canceled')
     or (s.status in ('past_due', 'pending_payment') and s.grace_ends_at is not null and s.grace_ends_at <= now()) then
    blocked := 'suspended';
  end if;

  insert into public.usage_monthly (company_id, month) values (p_company, m) on conflict do nothing;
  select bot_messages into used from public.usage_monthly where company_id = p_company and month = m for update;
  if blocked = '' and lim is not null and used >= lim then blocked := 'limit'; end if;

  if blocked <> '' then
    update public.usage_monthly set blocked_messages = blocked_messages + 1 where company_id = p_company and month = m;
    if blocked = 'limit' then
      eid := public.billing_event(p_company, 'limit_100', to_char(m, 'YYYY-MM'), jsonb_build_object('used', used, 'limit', lim));
    end if;
    return jsonb_build_object('ok', false, 'reason', blocked, 'used', used, 'limit', lim, 'event', eid);
  end if;

  update public.usage_monthly set bot_messages = bot_messages + 1 where company_id = p_company and month = m
  returning bot_messages into used;
  if lim is not null and used >= ceil(lim * 0.8) then
    eid := public.billing_event(p_company, 'limit_80', to_char(m, 'YYYY-MM'), jsonb_build_object('used', used, 'limit', lim));
  end if;
  return jsonb_build_object('ok', true, 'reason', '', 'used', used, 'limit', lim, 'event', eid);
end $$;
revoke execute on function public.billing_gate(text, uuid) from public;
grant execute on function public.billing_gate(text, uuid) to anon, authenticated;

-- ---------- daily run (Vercel cron -> /api/billing?cron=1) ----------
-- Returns {charges: [...card renewals to charge now...], changed: n}. Notifications are left in
-- billing_events for billing_outbox().
create or replace function public.billing_tick(p_secret text, p_trial_grace integer default 3, p_grace integer default 7,
                                               p_invoice_days integer default 7, p_max_retries integer default 3)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r record; o public.billing_orders; n integer := 0; charges jsonb := '[]'::jsonb; d integer; pl text; amt integer;
begin
  if not public.billing_secret_ok(p_secret) then raise exception 'bad secret'; end if;

  -- 1. grace over -> suspended
  for r in select * from public.subscriptions
            where status in ('past_due', 'pending_payment') and grace_ends_at is not null and grace_ends_at <= now()
            for update loop
    update public.subscriptions set status = 'suspended', suspended_at = now(), updated_at = now() where company_id = r.company_id;
    perform public.billing_event(r.company_id, 'suspended', to_char(r.grace_ends_at, 'YYYY-MM-DD'), '{}'::jsonb);
    n := n + 1;
  end loop;

  -- 2. trial over -> past_due with a short grace
  for r in select * from public.subscriptions
            where status in ('trialing', 'pending_payment') and grace_ends_at is null
              and trial_ends_at is not null and trial_ends_at <= now()
            for update loop
    update public.subscriptions set status = 'past_due', grace_ends_at = r.trial_ends_at + make_interval(days => p_trial_grace), updated_at = now()
     where company_id = r.company_id;
    perform public.billing_event(r.company_id, 'trial_ended', to_char(r.trial_ends_at, 'YYYY-MM-DD'),
      jsonb_build_object('graceUntil', r.trial_ends_at + make_interval(days => p_trial_grace)));
    n := n + 1;
  end loop;

  -- 3. paid period over -> past_due with grace
  for r in select * from public.subscriptions
            where status = 'active' and current_period_end is not null and current_period_end <= now()
            for update loop
    update public.subscriptions set status = 'past_due', grace_ends_at = r.current_period_end + make_interval(days => p_grace), updated_at = now()
     where company_id = r.company_id;
    perform public.billing_event(r.company_id, 'past_due', to_char(r.current_period_end, 'YYYY-MM-DD'),
      jsonb_build_object('graceUntil', r.current_period_end + make_interval(days => p_grace)));
    n := n + 1;
  end loop;

  -- 4. trial ending reminders: 3 days and 1 day before
  for r in select * from public.subscriptions
            where status = 'trialing' and trial_ends_at > now() and trial_ends_at <= now() + interval '3 days' loop
    d := greatest(1, ceil(extract(epoch from (r.trial_ends_at - now())) / 86400)::int);
    perform public.billing_event(r.company_id, 'trial_ending', case when d <= 1 then 'd1' else 'd3' end || ':' || to_char(r.trial_ends_at, 'YYYY-MM-DD'),
      jsonb_build_object('days', d, 'until', r.trial_ends_at, 'plan', r.plan_id));
  end loop;

  -- 5. card auto-renew: one charge a day from 1 day before the end, at most p_max_retries failures
  for r in select s.*, c.name as cname, c.slug from public.subscriptions s join public.companies c on c.id = s.company_id
            where s.status in ('active', 'past_due') and s.auto_renew and s.card_holder_id <> ''
              and s.current_period_end is not null and s.current_period_end <= now() + interval '1 day'
              and s.renew_failures < p_max_retries
              and (s.last_renew_attempt is null or s.last_renew_attempt < now() - interval '20 hours')
            for update of s loop
    pl := coalesce(r.requested_plan, r.plan_id);
    select price_amd into amt from public.plans where id = pl;
    if amt is null or amt <= 0 then continue; end if;
    insert into public.billing_orders (company_id, plan_id, months, amount_amd, method, renewal, auto_renew, card_holder_id)
    values (r.company_id, pl, 1, amt, 'card', true, true, r.card_holder_id) returning * into o;
    update public.subscriptions set last_renew_attempt = now(), updated_at = now() where company_id = r.company_id;
    charges := charges || jsonb_build_object('order', o.id, 'amount', o.amount_amd, 'cardHolderId', o.card_holder_id,
      'plan', pl, 'months', 1, 'company', r.cname, 'slug', r.slug);
  end loop;

  -- 6. no auto-renew (or the card keeps failing): renewal invoice p_invoice_days before the end
  for r in select s.* from public.subscriptions s
            where s.status in ('active', 'past_due') and s.current_period_end is not null
              and s.current_period_end <= now() + make_interval(days => p_invoice_days)
              and (not s.auto_renew or s.card_holder_id = '' or s.renew_failures >= p_max_retries) loop
    if exists (select 1 from public.billing_events e where e.company_id = r.company_id and e.kind = 'renew_invoice'
                 and e.key = to_char(r.current_period_end, 'YYYY-MM-DD')) then continue; end if;
    if exists (select 1 from public.billing_orders b where b.company_id = r.company_id and b.renewal
                 and b.method = 'invoice' and b.status = 'pending') then continue; end if;
    pl := coalesce(r.requested_plan, r.plan_id);
    select price_amd into amt from public.plans where id = pl;
    if amt is null or amt <= 0 then continue; end if;
    insert into public.billing_orders (company_id, plan_id, months, amount_amd, method, renewal)
    values (r.company_id, pl, 1, amt, 'invoice', true) returning * into o;
    perform public.billing_event(r.company_id, 'renew_invoice', to_char(r.current_period_end, 'YYYY-MM-DD'),
      jsonb_build_object('order', o.id, 'amount', o.amount_amd, 'plan', pl, 'until', r.current_period_end));
  end loop;

  -- 7. one day left on a paid period that will not renew by itself
  for r in select s.* from public.subscriptions s
            where s.status = 'active' and s.current_period_end > now() and s.current_period_end <= now() + interval '1 day'
              and (not s.auto_renew or s.card_holder_id = '' or s.renew_failures >= p_max_retries) loop
    perform public.billing_event(r.company_id, 'renew_soon', to_char(r.current_period_end, 'YYYY-MM-DD'),
      jsonb_build_object('until', r.current_period_end));
  end loop;

  return jsonb_build_object('charges', charges, 'changed', n);
end $$;
revoke execute on function public.billing_tick(text, integer, integer, integer, integer) from public;
grant execute on function public.billing_tick(text, integer, integer, integer, integer) to anon, authenticated;

-- Unsent notifications with their recipients: the company's linked Telegram chats and the emails
-- of its owners/admins. Events older than 3 days are dropped (a stale reminder is worse than none).
create or replace function public.billing_outbox(p_secret text, p_ids bigint[] default null, p_limit integer default 200)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.billing_secret_ok(p_secret) then raise exception 'bad secret'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', e.id, 'kind', e.kind, 'data', e.data, 'createdAt', e.created_at,
      'company', jsonb_build_object('id', c.id, 'slug', c.slug, 'name', c.name),
      'telegram', public.telegram_chats(c.id),
      'emails', coalesce((select jsonb_agg(distinct u.email) from public.company_members m join auth.users u on u.id = m.user_id
                           where m.company_id = c.id and m.role in ('owner', 'admin') and u.email is not null), '[]'::jsonb))
      order by e.id)
    from (select * from public.billing_events
           where sent_at is null and created_at > now() - interval '3 days' and (p_ids is null or id = any(p_ids))
           order by id limit p_limit) e
    join public.companies c on c.id = e.company_id), '[]'::jsonb);
end $$;
revoke execute on function public.billing_outbox(text, bigint[], integer) from public;
grant execute on function public.billing_outbox(text, bigint[], integer) to anon, authenticated;

create or replace function public.billing_event_sent(p_secret text, p_ids bigint[])
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.billing_secret_ok(p_secret) then raise exception 'bad secret'; end if;
  update public.billing_events set sent_at = now() where id = any(p_ids) and sent_at is null;
end $$;
revoke execute on function public.billing_event_sent(text, bigint[]) from public;
grant execute on function public.billing_event_sent(text, bigint[]) to anon, authenticated;

-- ---------- orders: optional card saving for auto-renew ----------
-- One internal body for both entry points. billing_new_order keeps its signature (other migrations
-- refer to it); card payments with auto-renew go through billing_new_card_order.
create or replace function public.billing_create_order(p_company uuid, p_plan text, p_months integer, p_method text, p_auto_renew boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.billing_orders; p public.plans; c public.companies;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  select * into p from public.plans where id = p_plan and public;
  if not found then raise exception 'unknown plan'; end if;
  if p_months not between 1 and 12 then raise exception 'months 1-12'; end if;
  if p_method not in ('card','invoice') then raise exception 'bad method'; end if;
  if (select count(*) from public.billing_orders where company_id = p_company and status = 'pending' and not renewal
        and created_at > now() - interval '1 day') >= 10 then raise exception 'too many orders, try later'; end if;
  select * into c from public.companies where id = p_company;
  insert into public.billing_orders (company_id, plan_id, months, amount_amd, method, created_by, auto_renew)
  values (p_company, p_plan, p_months, p.price_amd * p_months, p_method, auth.uid(), p_method = 'card' and coalesce(p_auto_renew, false))
  returning * into o;
  if o.auto_renew then
    -- a new binding id per card payment: paying again with another card replaces the saved card
    update public.billing_orders set card_holder_id = 'zr' || o.id || 'c' || left(replace(p_company::text, '-', ''), 8)
     where id = o.id returning * into o;
  end if;
  update public.subscriptions set requested_plan = p_plan, requested_at = now(), updated_at = now() where company_id = p_company;
  return jsonb_build_object('id', o.id, 'amount', o.amount_amd, 'plan', p.name, 'months', o.months,
    'method', o.method, 'company', c.name, 'slug', c.slug, 'cardHolderId', o.card_holder_id);
end $$;
revoke execute on function public.billing_create_order(uuid, text, integer, text, boolean) from public, anon, authenticated;

create or replace function public.billing_new_order(p_company uuid, p_plan text, p_months integer, p_method text)
returns jsonb language sql security definer set search_path = '' as $$
  select public.billing_create_order(p_company, p_plan, p_months, p_method, false);
$$;
revoke execute on function public.billing_new_order(uuid, text, integer, text) from public, anon;
grant execute on function public.billing_new_order(uuid, text, integer, text) to authenticated;

create or replace function public.billing_new_card_order(p_company uuid, p_plan text, p_months integer, p_auto_renew boolean)
returns jsonb language sql security definer set search_path = '' as $$
  select public.billing_create_order(p_company, p_plan, p_months, 'card', p_auto_renew);
$$;
revoke execute on function public.billing_new_card_order(uuid, text, integer, boolean) from public, anon;
grant execute on function public.billing_new_card_order(uuid, text, integer, boolean) to authenticated;

-- Server only: the bank confirmed the payment. Extends the subscription, clears grace/suspension,
-- saves the card for auto-renew when the payer asked for it. Idempotent.
create or replace function public.billing_mark_paid(p_secret text, p_order bigint, p_payment text, p_amount integer, p_card text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.billing_orders; s public.subscriptions;
begin
  if not public.billing_secret_ok(p_secret) then raise exception 'bad secret'; end if;
  select * into o from public.billing_orders where id = p_order for update;
  if not found then raise exception 'no order'; end if;
  if o.status = 'paid' then return jsonb_build_object('ok', true, 'already', true); end if;
  if o.amount_amd <> p_amount then raise exception 'amount mismatch'; end if;
  update public.billing_orders set status = 'paid', paid_at = now(), payment_id = left(p_payment, 80),
         card_mask = coalesce(nullif(left(p_card, 30), ''), card_mask), error = ''
   where id = o.id;
  insert into public.subscriptions (company_id, plan_id, status, current_period_end, provider, provider_ref)
  values (o.company_id, o.plan_id, 'active', now() + make_interval(months => o.months), 'ameriabank', left(p_payment, 80))
  on conflict (company_id) do update set plan_id = excluded.plan_id, status = 'active',
    current_period_end = greatest(coalesce(public.subscriptions.current_period_end, now()), now()) + make_interval(months => o.months),
    provider = 'ameriabank', provider_ref = excluded.provider_ref, requested_plan = null, requested_at = null,
    grace_ends_at = null, suspended_at = null, renew_failures = 0, last_renew_attempt = null, updated_at = now()
  returning * into s;
  if o.auto_renew and o.card_holder_id <> '' then
    update public.subscriptions set auto_renew = true, card_holder_id = o.card_holder_id,
           card_mask = coalesce(nullif(left(p_card, 30), ''), card_mask)
     where company_id = o.company_id;
  end if;
  if o.renewal then
    perform public.billing_event(o.company_id, 'renewed', o.id::text,
      jsonb_build_object('order', o.id, 'amount', o.amount_amd, 'until', s.current_period_end));
  end if;
  -- other renewal invoices for the same period are no longer needed
  update public.billing_orders set status = 'canceled'
   where company_id = o.company_id and id <> o.id and renewal and status = 'pending' and method = 'invoice';
  return jsonb_build_object('ok', true, 'until', s.current_period_end);
end $$;
revoke execute on function public.billing_mark_paid(text, bigint, text, integer, text) from public;
grant execute on function public.billing_mark_paid(text, bigint, text, integer, text) to anon, authenticated;

-- Server only: an auto-renew charge was declined.
create or replace function public.billing_renew_failed(p_secret text, p_order bigint, p_error text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.billing_orders; f integer;
begin
  if not public.billing_secret_ok(p_secret) then raise exception 'bad secret'; end if;
  update public.billing_orders set status = 'failed', error = left(coalesce(p_error, ''), 200)
   where id = p_order and status = 'pending' returning * into o;
  if not found then return jsonb_build_object('ok', false); end if;
  update public.subscriptions set renew_failures = renew_failures + 1, updated_at = now()
   where company_id = o.company_id returning renew_failures into f;
  perform public.billing_event(o.company_id, 'renew_failed', o.id::text,
    jsonb_build_object('order', o.id, 'amount', o.amount_amd, 'attempt', f, 'error', left(coalesce(p_error, ''), 120)));
  return jsonb_build_object('ok', true, 'failures', f);
end $$;
revoke execute on function public.billing_renew_failed(text, bigint, text) from public;
grant execute on function public.billing_renew_failed(text, bigint, text) to anon, authenticated;

-- Owner/admin turns auto-renew off (or back on while a saved card exists).
-- Returns the binding id that was dropped so the server can deactivate it at the bank.
create or replace function public.billing_set_auto_renew(p_company uuid, p_on boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.subscriptions;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  select * into s from public.subscriptions where company_id = p_company for update;
  if not found then raise exception 'no subscription'; end if;
  if p_on then
    if s.card_holder_id = '' then raise exception 'pay once by card with auto-renew to save a card'; end if;
    update public.subscriptions set auto_renew = true, renew_failures = 0, updated_at = now() where company_id = p_company;
    return jsonb_build_object('autoRenew', true, 'dropped', '');
  end if;
  update public.subscriptions set auto_renew = false, card_holder_id = '', card_mask = '', updated_at = now() where company_id = p_company;
  return jsonb_build_object('autoRenew', false, 'dropped', s.card_holder_id);
end $$;
revoke execute on function public.billing_set_auto_renew(uuid, boolean) from public, anon;
grant execute on function public.billing_set_auto_renew(uuid, boolean) to authenticated;

-- ---------- redefined: plan choice keeps past_due/suspended as they are ----------
create or replace function public.choose_plan(p_company uuid, p_plan text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.subscriptions;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  if not exists (select 1 from public.plans where id = p_plan and public) then raise exception 'unknown plan'; end if;
  select * into s from public.subscriptions where company_id = p_company for update;
  if not found then
    insert into public.subscriptions (company_id, plan_id, status, trial_ends_at)
    values (p_company, p_plan, 'trialing', now() + interval '14 days');
  elsif s.status = 'trialing' and s.trial_ends_at > now() then
    update public.subscriptions set plan_id = p_plan, requested_plan = null, requested_at = null, updated_at = now()
     where company_id = p_company;
  else
    update public.subscriptions set requested_plan = p_plan, requested_at = now(),
           status = case when status in ('active', 'past_due', 'suspended') then status else 'pending_payment' end, updated_at = now()
     where company_id = p_company;
  end if;
  return public.company_subscription(p_company);
end $$;
revoke execute on function public.choose_plan(uuid, text) from public, anon;
grant execute on function public.choose_plan(uuid, text) to authenticated;

-- ---------- redefined: platform activation clears grace and suspension ----------
create or replace function public.platform_activate(p_slug text, p_plan text, p_months integer default 1)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select id into cid from public.companies where slug = lower(p_slug);
  if cid is null then raise exception 'no company %', p_slug; end if;
  insert into public.subscriptions (company_id, plan_id, status, current_period_end, requested_plan, requested_at)
  values (cid, p_plan, 'active', now() + make_interval(months => p_months), null, null)
  on conflict (company_id) do update set plan_id = excluded.plan_id, status = 'active',
    current_period_end = greatest(coalesce(public.subscriptions.current_period_end, now()), now()) + make_interval(months => p_months),
    requested_plan = null, requested_at = null, grace_ends_at = null, suspended_at = null,
    renew_failures = 0, last_renew_attempt = null, updated_at = now();
  update public.billing_orders set status = 'canceled'
   where company_id = cid and renewal and status = 'pending' and method = 'invoice';
  return jsonb_build_object('slug', p_slug, 'plan', p_plan,
    'until', (select current_period_end from public.subscriptions where company_id = cid));
end $$;
revoke execute on function public.platform_activate(text, text, integer) from public, anon, authenticated;

-- Platform operator: give a company more trial days (also lifts a suspension after the trial).
--   select public.platform_extend_trial('<slug>', 7);
create or replace function public.platform_extend_trial(p_slug text, p_days integer default 7)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select id into cid from public.companies where slug = lower(p_slug);
  if cid is null then raise exception 'no company %', p_slug; end if;
  update public.subscriptions set status = 'trialing', grace_ends_at = null, suspended_at = null,
         trial_ends_at = greatest(coalesce(trial_ends_at, now()), now()) + make_interval(days => p_days), updated_at = now()
   where company_id = cid and status <> 'active';
  return (select jsonb_build_object('slug', p_slug, 'status', status, 'trialEndsAt', trial_ends_at) from public.subscriptions where company_id = cid);
end $$;
revoke execute on function public.platform_extend_trial(text, integer) from public, anon, authenticated;

-- ---------- redefined: subscription for the admin and the billing page ----------
create or replace function public.company_subscription(p_company uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'plan', s.plan_id, 'planName', p.name, 'priceAmd', p.price_amd, 'messagesMonth', p.messages_month,
    'status', case when s.status = 'trialing' and s.trial_ends_at < now() then 'trial_ended' else s.status end,
    'trialEndsAt', s.trial_ends_at, 'currentPeriodEnd', s.current_period_end,
    'daysLeft', greatest(0, ceil(extract(epoch from (coalesce(case when s.status = 'trialing' then s.trial_ends_at end, s.current_period_end) - now())) / 86400))::int,
    'requestedPlan', s.requested_plan, 'requestedAt', s.requested_at,
    'graceEndsAt', s.grace_ends_at, 'suspendedAt', s.suspended_at,
    'autoRenew', s.auto_renew and s.card_holder_id <> '', 'cardMask', s.card_mask, 'renewFailures', s.renew_failures,
    'messagesUsed', coalesce(u.bot_messages, 0), 'messagesBlocked', coalesce(u.blocked_messages, 0))
  from public.subscriptions s join public.plans p on p.id = s.plan_id
  left join public.usage_monthly u on u.company_id = s.company_id and u.month = date_trunc('month', now())::date
  where s.company_id = p_company and public.has_role(p_company);
$$;
revoke execute on function public.company_subscription(uuid) from public, anon;
grant execute on function public.company_subscription(uuid) to authenticated;
