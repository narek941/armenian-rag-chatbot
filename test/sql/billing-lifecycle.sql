-- Billing lifecycle checks on a scratch Postgres with every migration applied (see test/sql/README.md).
-- Runs inside a transaction and rolls back; any failed assert stops with an error.
begin;
set local client_min_messages = warning;

insert into public.platform_secrets (key, value) values ('billing', 'test-secret-0123456789abcdef')
on conflict (key) do update set value = excluded.value;
\set S '''test-secret-0123456789abcdef'''

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1', 'owner@example.am');
insert into public.companies (id, slug, name) values
  ('00000000-0000-0000-0000-000000000001', 'ttrial', 'Trial Co'),
  ('00000000-0000-0000-0000-000000000002', 'tpaid', 'Paid Co'),
  ('00000000-0000-0000-0000-000000000003', 'tauto', 'Auto Co'),
  ('00000000-0000-0000-0000-000000000004', 'tpilot', 'Pilot Co');
insert into public.company_members (company_id, user_id, role)
select id, '00000000-0000-0000-0000-0000000000a1', 'owner' from public.companies where slug like 't%';
insert into public.company_telegram (company_id, chat_id) values ('00000000-0000-0000-0000-000000000001', 111);

do $$
declare r jsonb; st text;
begin
  -- new company -> 14-day Business trial
  select status into st from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000001';
  assert st = 'trialing', 'trial starts';

  -- wrong secret is refused
  begin
    perform public.billing_gate('wrong-secret-wrong-secret-xx', '00000000-0000-0000-0000-000000000001');
    assert false, 'bad secret must fail';
  exception when raise_exception then null;
  end;
end $$;

-- ---- trial reminders, end of trial, grace, suspension ----
update public.subscriptions set trial_ends_at = now() + interval '2 days' where company_id = '00000000-0000-0000-0000-000000000001';
select public.billing_tick(:S);
select public.billing_tick(:S);  -- second run in the same day adds nothing
do $$ begin
  assert (select count(*) from public.billing_events where kind = 'trial_ending') = 1, 'one 3-day reminder';
end $$;
update public.subscriptions set trial_ends_at = now() + interval '10 hours' where company_id = '00000000-0000-0000-0000-000000000001';
select public.billing_tick(:S);
do $$ begin
  assert (select count(*) from public.billing_events where kind = 'trial_ending') = 2, 'plus a 1-day reminder';
end $$;

update public.subscriptions set trial_ends_at = now() - interval '1 hour' where company_id = '00000000-0000-0000-0000-000000000001';
select public.billing_tick(:S);
do $$ declare s public.subscriptions; g jsonb; begin
  select * into s from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000001';
  assert s.status = 'past_due', 'trial over -> past_due';
  assert s.grace_ends_at between now() + interval '2 days' and now() + interval '3 days', 'trial grace 3 days';
  g := public.billing_gate('test-secret-0123456789abcdef', s.company_id);
  assert (g->>'ok')::boolean, 'bot still answers during grace';
  assert (select count(*) from public.billing_events where kind = 'trial_ended') = 1, 'trial ended event';
end $$;

update public.subscriptions set grace_ends_at = now() - interval '1 minute' where company_id = '00000000-0000-0000-0000-000000000001';
do $$ declare g jsonb; begin
  -- the gate blocks even before the daily run catches up
  g := public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000001');
  assert not (g->>'ok')::boolean and g->>'reason' = 'suspended', 'grace over -> blocked';
end $$;
select public.billing_tick(:S);
do $$ declare s public.subscriptions; o jsonb; begin
  select * into s from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000001';
  assert s.status = 'suspended' and s.suspended_at is not null, 'suspended';
  o := public.billing_outbox('test-secret-0123456789abcdef');
  assert jsonb_array_length(o) >= 4, 'outbox has the trial events';
  assert o->0->'emails' ? 'owner@example.am', 'owner email in outbox';
  assert o->0->'telegram' @> '[111]'::jsonb, 'telegram chat in outbox';
end $$;
select public.billing_event_sent(:S, array(select id from public.billing_events));
do $$ begin
  assert jsonb_array_length(public.billing_outbox('test-secret-0123456789abcdef')) = 0, 'sent events are not repeated';
end $$;

-- ---- paying lifts the suspension ----
insert into public.billing_orders (id, company_id, plan_id, months, amount_amd, method)
values (900001, '00000000-0000-0000-0000-000000000001', 'start', 1, 9900, 'card');
select public.billing_mark_paid(:S, 900001, 'pay-1', 9900, '4111****1111');
do $$ declare s public.subscriptions; begin
  select * into s from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000001';
  assert s.status = 'active' and s.grace_ends_at is null and s.suspended_at is null and s.plan_id = 'start', 'paid -> active';
  assert s.current_period_end > now() + interval '27 days', 'one month';
  assert not s.auto_renew, 'no auto-renew without consent';
end $$;

-- ---- plan limit: Start = 1,000 answers a month ----
update public.usage_monthly set bot_messages = 799
 where company_id = '00000000-0000-0000-0000-000000000001' and month = date_trunc('month', now())::date;
do $$ declare g jsonb; begin
  g := public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000001');
  assert (g->>'ok')::boolean and (g->>'used')::int = 800 and g->>'event' is not null, '80% warning at 800';
  g := public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000001');
  assert g->>'event' is null, '80% warning only once';
  update public.usage_monthly set bot_messages = 999
   where company_id = '00000000-0000-0000-0000-000000000001' and month = date_trunc('month', now())::date;
  g := public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000001');
  assert (g->>'ok')::boolean and (g->>'used')::int = 1000, 'the 1000th answer is allowed';
  g := public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000001');
  assert not (g->>'ok')::boolean and g->>'reason' = 'limit' and g->>'event' is not null, '1001st is over the limit';
  g := public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000001');
  assert g->>'event' is null, '100% warning only once';
  assert (select blocked_messages from public.usage_monthly where company_id = '00000000-0000-0000-0000-000000000001') = 3, 'blocked counted (1 while suspended + 2 over the limit)';
end $$;

-- ---- paid period without auto-renew: invoice 7 days before, reminder, past_due, suspension ----
select public.platform_activate('tpaid', 'business', 1);
update public.subscriptions set current_period_end = now() + interval '5 days' where company_id = '00000000-0000-0000-0000-000000000002';
select public.billing_tick(:S);
select public.billing_tick(:S);
do $$ begin
  assert (select count(*) from public.billing_orders where company_id = '00000000-0000-0000-0000-000000000002'
            and renewal and method = 'invoice' and status = 'pending' and amount_amd = 24900) = 1, 'one renewal invoice';
  assert (select count(*) from public.billing_events where company_id = '00000000-0000-0000-0000-000000000002' and kind = 'renew_invoice') = 1, 'invoice event';
end $$;
update public.subscriptions set current_period_end = now() + interval '5 hours' where company_id = '00000000-0000-0000-0000-000000000002';
select public.billing_tick(:S);
do $$ begin
  assert (select count(*) from public.billing_events where company_id = '00000000-0000-0000-0000-000000000002' and kind = 'renew_soon') = 1, 'last-day reminder';
end $$;
update public.subscriptions set current_period_end = now() - interval '1 hour' where company_id = '00000000-0000-0000-0000-000000000002';
select public.billing_tick(:S);
do $$ declare s public.subscriptions; begin
  select * into s from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000002';
  assert s.status = 'past_due' and s.grace_ends_at > now() + interval '6 days', 'paid period over -> 7-day grace';
end $$;
-- invoice paid by transfer: the platform marks it, the subscription is active again
select public.platform_invoice_paid((select id from public.billing_orders where company_id = '00000000-0000-0000-0000-000000000002' and renewal));
do $$ declare s public.subscriptions; begin
  select * into s from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000002';
  assert s.status = 'active' and s.grace_ends_at is null, 'invoice paid -> active';
end $$;

-- ---- card auto-renew ----
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);
do $$ declare o jsonb; begin
  o := public.billing_new_card_order('00000000-0000-0000-0000-000000000003', 'pro', 1, true);
  assert o->>'cardHolderId' like 'zr%', 'binding id for auto-renew';
  perform public.billing_mark_paid('test-secret-0123456789abcdef', (o->>'id')::bigint, 'pay-2', 59900, '5555****4444');
  assert (select auto_renew and card_holder_id = o->>'cardHolderId' from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000003'), 'card saved';
  o := public.billing_new_order('00000000-0000-0000-0000-000000000003', 'pro', 1, 'invoice');
  assert o->>'cardHolderId' = '', 'invoices never save a card';
  o := public.billing_new_card_order('00000000-0000-0000-0000-000000000003', 'pro', 1, false);
  assert o->>'cardHolderId' = '', 'no card saved without consent';
end $$;
update public.subscriptions set current_period_end = now() + interval '10 hours' where company_id = '00000000-0000-0000-0000-000000000003';
do $$ declare t jsonb; c jsonb; begin
  t := public.billing_tick('test-secret-0123456789abcdef');
  c := (select x from jsonb_array_elements(t->'charges') x where x->>'slug' = 'tauto');
  assert c is not null and (c->>'amount')::int = 59900 and c->>'cardHolderId' like 'zr%', 'renewal charge planned';
  t := public.billing_tick('test-secret-0123456789abcdef');
  assert not exists (select 1 from jsonb_array_elements(t->'charges') x where x->>'slug' = 'tauto'), 'one charge a day';
  assert not exists (select 1 from public.billing_orders where company_id = '00000000-0000-0000-0000-000000000003' and renewal and method = 'invoice'), 'no invoice while auto-renew works';
  -- declined 3 times -> falls back to an invoice
  perform public.billing_renew_failed('test-secret-0123456789abcdef', (c->>'order')::bigint, 'insufficient funds');
  update public.subscriptions set renew_failures = 3, last_renew_attempt = now() - interval '1 day' where company_id = '00000000-0000-0000-0000-000000000003';
  t := public.billing_tick('test-secret-0123456789abcdef');
  assert not exists (select 1 from jsonb_array_elements(t->'charges') x where x->>'slug' = 'tauto'), 'no more retries';
  assert exists (select 1 from public.billing_orders where company_id = '00000000-0000-0000-0000-000000000003' and renewal and method = 'invoice'), 'invoice fallback';
end $$;
-- a later successful charge renews and resets the counter
update public.subscriptions set renew_failures = 0, last_renew_attempt = null where company_id = '00000000-0000-0000-0000-000000000003';
do $$ declare t jsonb; c jsonb; before timestamptz; s public.subscriptions; begin
  select current_period_end into before from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000003';
  t := public.billing_tick('test-secret-0123456789abcdef');
  c := (select x from jsonb_array_elements(t->'charges') x where x->>'slug' = 'tauto');
  perform public.billing_mark_paid('test-secret-0123456789abcdef', (c->>'order')::bigint, 'pay-3', 59900, '');
  select * into s from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000003';
  assert s.current_period_end > before + interval '27 days', 'extended from the old end, not from today';
  assert s.auto_renew and s.card_mask = '5555****4444', 'card kept';
  assert exists (select 1 from public.billing_events where company_id = s.company_id and kind = 'renewed'), 'receipt event';
  assert not exists (select 1 from public.billing_orders where company_id = s.company_id and renewal and method = 'invoice' and status = 'pending'), 'open renewal invoice canceled';
  -- owner turns auto-renew off: the binding id comes back for deactivation
  assert public.billing_set_auto_renew(s.company_id, false)->>'dropped' = s.card_holder_id, 'binding dropped';
end $$;

-- ---- pilots (active, no end date) are never touched; trial extension works ----
do $$ declare st text; begin
  update public.subscriptions set status = 'active', plan_id = 'pro', trial_ends_at = null, current_period_end = null
   where company_id = '00000000-0000-0000-0000-000000000004';
  perform public.billing_tick('test-secret-0123456789abcdef');
  select status into st from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000004';
  assert st = 'active', 'pilot untouched';
  insert into public.usage_monthly (company_id, month, bot_messages) values ('00000000-0000-0000-0000-000000000004', date_trunc('month', now())::date, 50000);
  assert (public.billing_gate('test-secret-0123456789abcdef', '00000000-0000-0000-0000-000000000004')->>'ok')::boolean, 'pilot answers, no limit';
  update public.subscriptions set status = 'suspended' where company_id = '00000000-0000-0000-0000-000000000001';
  perform public.platform_extend_trial('ttrial', 7);
  select status into st from public.subscriptions where company_id = '00000000-0000-0000-0000-000000000001';
  assert st = 'trialing', 'trial extended';
end $$;

select 'billing lifecycle: all checks passed' as result;
rollback;
