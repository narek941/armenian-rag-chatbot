-- Self-serve signup and subscriptions (landing page + /start wizard).
--   * plans: the public price list (shown on the landing page and in the wizard)
--   * subscriptions: one row per company; every new company starts a 14-day trial
--   * companies.onboarding_step: where the owner left the /start wizard
-- Payment is manual for now: the owner picks a plan, the platform activates it after payment with
--   select public.platform_activate('<slug>', '<plan>', <months>);   -- run in the SQL Editor
-- Safe to run more than once.

-- ---------- reserved slugs: new public pages must not be taken by a company ----------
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
alter table public.companies add constraint companies_slug_check
  check (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'
         and slug not in ('admin','api','www','static','widget','staff','test','index','login','app',
                          'start','demo','signup','register','pricing','billing','terms','privacy',
                          'about','blog','help','docs','support','contact','dashboard','account'));

alter table public.companies add column if not exists onboarding_step integer not null default 0;  -- 0 = finished or never started
alter table public.companies add column if not exists business_type text not null default '';

-- ---------- plans ----------
create table if not exists public.plans (
  id              text primary key check (id ~ '^[a-z0-9-]{2,30}$'),
  name            text not null,
  price_amd       integer not null check (price_amd >= 0),   -- per month
  messages_month  integer,                                   -- NULL = unlimited
  operators       integer,                                   -- NULL = unlimited
  features        jsonb not null default '[]'::jsonb,        -- keys translated on the landing page
  sort            integer not null default 0,
  public          boolean not null default true
);
alter table public.plans enable row level security;
drop policy if exists plans_read on public.plans;
create policy plans_read on public.plans for select to anon, authenticated using (public);

insert into public.plans (id, name, price_amd, messages_month, operators, features, sort) values
  ('start',    'Start',    9900,  1000,  1,    '["widget","kb","inbox","telegram_alerts"]', 1),
  ('business', 'Business', 24900, 5000,  3,    '["widget","kb","inbox","telegram_alerts","socials","learning"]', 2),
  ('pro',      'Pro',      59900, 20000, null, '["widget","kb","inbox","telegram_alerts","socials","learning","bible","priority"]', 3)
on conflict (id) do update set name = excluded.name, price_amd = excluded.price_amd, messages_month = excluded.messages_month,
  operators = excluded.operators, features = excluded.features, sort = excluded.sort;

-- ---------- subscriptions ----------
create table if not exists public.subscriptions (
  company_id          uuid primary key references public.companies(id) on delete cascade,
  plan_id             text not null references public.plans(id) default 'business',
  status              text not null default 'trialing'
                      check (status in ('trialing','pending_payment','active','past_due','canceled')),
  trial_ends_at       timestamptz,
  current_period_end  timestamptz,
  provider            text not null default 'manual',   -- manual | ameriabank | idram | stripe ...
  provider_ref        text not null default '',
  requested_plan      text references public.plans(id), -- plan the owner chose and has not paid yet
  requested_at        timestamptz,
  updated_at          timestamptz not null default now()
);
alter table public.subscriptions enable row level security;
drop policy if exists subs_read on public.subscriptions;
create policy subs_read on public.subscriptions for select to authenticated using (public.has_role(company_id));
-- no write policies: changes go through the functions below

-- Every new company gets a 14-day trial of the Business plan.
create or replace function public.company_start_trial() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.subscriptions (company_id, plan_id, status, trial_ends_at)
  values (new.id, 'business', 'trialing', now() + interval '14 days')
  on conflict do nothing;
  return new;
end $$;
drop trigger if exists companies_start_trial on public.companies;
create trigger companies_start_trial after insert on public.companies
  for each row execute function public.company_start_trial();

-- Companies that existed before billing: active on Pro, no end date (the demo and pilots).
insert into public.subscriptions (company_id, plan_id, status, provider)
select c.id, 'pro', 'active', 'manual' from public.companies c
on conflict do nothing;

-- Subscription with the plan and the days left, for the wizard and the admin.
create or replace function public.company_subscription(p_company uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'plan', s.plan_id, 'planName', p.name, 'priceAmd', p.price_amd, 'messagesMonth', p.messages_month,
    'status', case when s.status = 'trialing' and s.trial_ends_at < now() then 'trial_ended' else s.status end,
    'trialEndsAt', s.trial_ends_at, 'currentPeriodEnd', s.current_period_end,
    'daysLeft', greatest(0, ceil(extract(epoch from (coalesce(case when s.status = 'trialing' then s.trial_ends_at end, s.current_period_end) - now())) / 86400))::int,
    'requestedPlan', s.requested_plan, 'requestedAt', s.requested_at,
    'messagesUsed', (select count(*) from public.chat_log l where l.company_id = s.company_id and l.created_at >= date_trunc('month', now())))
  from public.subscriptions s join public.plans p on p.id = s.plan_id
  where s.company_id = p_company and public.has_role(p_company);
$$;
revoke execute on function public.company_subscription(uuid) from public;
grant execute on function public.company_subscription(uuid) to authenticated;

-- The owner/admin picks a plan. During the trial it switches the trial's plan; otherwise it is
-- recorded as a request that the platform activates after payment.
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
           status = case when status = 'active' then status else 'pending_payment' end, updated_at = now()
     where company_id = p_company;
  end if;
  return public.company_subscription(p_company);
end $$;
revoke execute on function public.choose_plan(uuid, text) from public;
grant execute on function public.choose_plan(uuid, text) to authenticated;

-- Platform operator only (SQL Editor / service role): activate a paid plan for N months.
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
    requested_plan = null, requested_at = null, updated_at = now();
  return jsonb_build_object('slug', p_slug, 'plan', p_plan,
    'until', (select current_period_end from public.subscriptions where company_id = cid));
end $$;
revoke execute on function public.platform_activate(text, text, integer) from public, anon, authenticated;

-- Is the slug free? For the wizard's live check (anon may call it: it says nothing else).
create or replace function public.slug_available(p_slug text)
returns boolean language sql stable security definer set search_path = '' as $$
  select lower(p_slug) ~ '^[a-z0-9][a-z0-9-]{1,39}$'
     and lower(p_slug) not in ('admin','api','www','static','widget','staff','test','index','login','app',
                               'start','demo','signup','register','pricing','billing','terms','privacy',
                               'about','blog','help','docs','support','contact','dashboard','account')
     and not exists (select 1 from public.companies where slug = lower(p_slug));
$$;
revoke execute on function public.slug_available(text) from public;
grant execute on function public.slug_available(text) to anon, authenticated;

-- ---------- card payments (Ameriabank vPOS) and invoices ----------
-- The server proves it is the platform with a shared secret: put the same random value in
-- Vercel env BILLING_SECRET and here (run once in the SQL Editor, value never committed):
--   insert into public.platform_secrets (key, value) values ('billing', '<random 32+ chars>')
--   on conflict (key) do update set value = excluded.value;
create table if not exists public.platform_secrets (
  key    text primary key,
  value  text not null
);
alter table public.platform_secrets enable row level security;  -- no policies: invisible to the API

create table if not exists public.billing_orders (
  id           bigserial primary key,          -- sent to the bank as OrderID (plus AMERIA_ORDER_OFFSET)
  company_id   uuid not null references public.companies(id) on delete cascade,
  plan_id      text not null references public.plans(id),
  months       integer not null check (months between 1 and 12),
  amount_amd   integer not null check (amount_amd > 0),
  method       text not null check (method in ('card','invoice')),
  status       text not null default 'pending' check (status in ('pending','paid','failed','canceled')),
  payment_id   text not null default '',        -- bank's PaymentID
  card_mask    text not null default '',
  created_by   uuid references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  paid_at      timestamptz
);
create index if not exists billing_orders_company on public.billing_orders(company_id, created_at desc);
alter table public.billing_orders enable row level security;
drop policy if exists orders_read on public.billing_orders;
create policy orders_read on public.billing_orders for select to authenticated using (public.is_admin(company_id));

-- Owner/admin creates an order for a plan; the amount is computed here, never by the browser.
create or replace function public.billing_new_order(p_company uuid, p_plan text, p_months integer, p_method text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.billing_orders; p public.plans; c public.companies;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  select * into p from public.plans where id = p_plan and public;
  if not found then raise exception 'unknown plan'; end if;
  if p_months not between 1 and 12 then raise exception 'months 1-12'; end if;
  if p_method not in ('card','invoice') then raise exception 'bad method'; end if;
  -- at most 10 open orders a day per company
  if (select count(*) from public.billing_orders where company_id = p_company and status = 'pending'
        and created_at > now() - interval '1 day') >= 10 then raise exception 'too many orders, try later'; end if;
  select * into c from public.companies where id = p_company;
  insert into public.billing_orders (company_id, plan_id, months, amount_amd, method, created_by)
  values (p_company, p_plan, p_months, p.price_amd * p_months, p_method, auth.uid()) returning * into o;
  update public.subscriptions set requested_plan = p_plan, requested_at = now(), updated_at = now() where company_id = p_company;
  return jsonb_build_object('id', o.id, 'amount', o.amount_amd, 'plan', p.name, 'months', o.months,
    'method', o.method, 'company', c.name, 'slug', c.slug);
end $$;
revoke execute on function public.billing_new_order(uuid, text, integer, text) from public;
grant execute on function public.billing_new_order(uuid, text, integer, text) to authenticated;

-- Server only (needs the secret): the order the bank reports on.
create or replace function public.billing_get_order(p_secret text, p_order bigint)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', o.id, 'amount', o.amount_amd, 'status', o.status, 'slug', c.slug, 'paymentId', o.payment_id)
    from public.billing_orders o join public.companies c on c.id = o.company_id
   where o.id = p_order
     and exists (select 1 from public.platform_secrets s where s.key = 'billing' and s.value = p_secret and length(p_secret) >= 24);
$$;
revoke execute on function public.billing_get_order(text, bigint) from public;
grant execute on function public.billing_get_order(text, bigint) to anon, authenticated;

-- Server only: remember the bank's PaymentID right after InitPayment.
create or replace function public.billing_set_payment(p_secret text, p_order bigint, p_payment text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.platform_secrets s where s.key = 'billing' and s.value = p_secret and length(p_secret) >= 24) then
    raise exception 'bad secret';
  end if;
  update public.billing_orders set payment_id = left(p_payment, 80) where id = p_order and status = 'pending';
end $$;
revoke execute on function public.billing_set_payment(text, bigint, text) from public;
grant execute on function public.billing_set_payment(text, bigint, text) to anon, authenticated;

-- Server only: the bank confirmed the payment (amount already verified with GetPaymentDetails).
-- Marks the order paid once and extends the subscription by its months. Idempotent.
create or replace function public.billing_mark_paid(p_secret text, p_order bigint, p_payment text, p_amount integer, p_card text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.billing_orders;
begin
  if not exists (select 1 from public.platform_secrets s where s.key = 'billing' and s.value = p_secret and length(p_secret) >= 24) then
    raise exception 'bad secret';
  end if;
  select * into o from public.billing_orders where id = p_order for update;
  if not found then raise exception 'no order'; end if;
  if o.status = 'paid' then return jsonb_build_object('ok', true, 'already', true); end if;
  if o.amount_amd <> p_amount then raise exception 'amount mismatch'; end if;
  update public.billing_orders set status = 'paid', paid_at = now(), payment_id = left(p_payment, 80), card_mask = left(p_card, 30)
   where id = o.id;
  insert into public.subscriptions (company_id, plan_id, status, current_period_end, provider, provider_ref)
  values (o.company_id, o.plan_id, 'active', now() + make_interval(months => o.months), 'ameriabank', left(p_payment, 80))
  on conflict (company_id) do update set plan_id = excluded.plan_id, status = 'active',
    current_period_end = greatest(coalesce(public.subscriptions.current_period_end, now()), now()) + make_interval(months => o.months),
    provider = 'ameriabank', provider_ref = excluded.provider_ref, requested_plan = null, requested_at = null, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;
revoke execute on function public.billing_mark_paid(text, bigint, text, integer, text) from public;
grant execute on function public.billing_mark_paid(text, bigint, text, integer, text) to anon, authenticated;

create or replace function public.billing_mark_failed(p_secret text, p_order bigint)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.platform_secrets s where s.key = 'billing' and s.value = p_secret and length(p_secret) >= 24) then
    raise exception 'bad secret';
  end if;
  update public.billing_orders set status = 'failed' where id = p_order and status = 'pending' and method = 'card';
end $$;
revoke execute on function public.billing_mark_failed(text, bigint) from public;
grant execute on function public.billing_mark_failed(text, bigint) to anon, authenticated;

-- Platform operator: an invoice was paid by bank transfer.
--   select public.platform_invoice_paid(<order id>);
create or replace function public.platform_invoice_paid(p_order bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.billing_orders;
begin
  select * into o from public.billing_orders where id = p_order and status = 'pending';
  if not found then raise exception 'no pending order %', p_order; end if;
  update public.billing_orders set status = 'paid', paid_at = now() where id = o.id;
  return public.platform_activate((select slug from public.companies where id = o.company_id), o.plan_id, o.months);
end $$;
revoke execute on function public.platform_invoice_paid(bigint) from public, anon, authenticated;
