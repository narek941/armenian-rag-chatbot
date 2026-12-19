-- Each company's own Telegram bot (customer channel): the company makes a bot with @BotFather and
-- pastes its token in the admin («Ալիքներ» → Telegram). The server checks it (getMe), stores it here
-- and sets the bot's webhook to /api/tgbot?bot=<bot id> with a random secret. Customers' messages are
-- answered by the same pipeline as the website chat; dialogs land in the inbox, operators answer from
-- there and the reply goes back through the company's bot.
-- (The platform bot that only notifies operators stays as it was: table company_telegram, /api/telegram.)
--
-- The server proves it is the platform with a shared secret, like WhatsApp. This file creates a random
-- one; copy it into Vercel env TELEGRAM_SECRET (SQL Editor: select value from public.platform_secrets where key = 'telegram').

insert into public.platform_secrets (key, value)
values ('telegram', encode(extensions.gen_random_bytes(24), 'hex'))
on conflict (key) do nothing;

create table if not exists public.company_tgbot (
  company_id      uuid primary key references public.companies(id) on delete cascade,
  bot_id          bigint not null unique check (bot_id > 0),
  username        text not null default '',
  token           text not null check (token ~ '^[0-9]{5,15}:[A-Za-z0-9_-]{30,50}$'),
  webhook_secret  text not null check (length(webhook_secret) between 16 and 256),
  enabled         boolean not null default true,
  connected_at    timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
alter table public.company_tgbot enable row level security;  -- no policies: the token never reaches the browser

create or replace function public.tgbot_secret_ok(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_secrets s where s.key = 'telegram' and s.value = p_secret and length(coalesce(p_secret, '')) >= 24);
$$;
revoke execute on function public.tgbot_secret_ok(text) from public, anon, authenticated;

-- ---------- admin ----------
-- Settings without the token: what the admin page shows.
create or replace function public.tgbot_get(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare b public.company_tgbot;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  select * into b from public.company_tgbot where company_id = p_company;
  if not found then return null; end if;
  return jsonb_build_object('bot_id', b.bot_id, 'username', b.username, 'enabled', b.enabled, 'connected_at', b.connected_at,
    'dialogs', (select count(*) from public.conversations c where c.company_id = p_company and c.channel = 'telegram'));
end $$;

-- Called by /api/admin with the admin's JWT AND the platform secret, after getMe checked the token:
-- the browser alone cannot store a token it has not proven.
create or replace function public.tgbot_save(p_secret text, p_company uuid, p_bot_id bigint, p_username text, p_token text, p_webhook_secret text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.tgbot_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  if exists (select 1 from public.company_tgbot where bot_id = p_bot_id and company_id <> p_company) then
    raise exception 'bot already connected to another company';
  end if;
  insert into public.company_tgbot (company_id, bot_id, username, token, webhook_secret)
  values (p_company, p_bot_id, left(coalesce(p_username, ''), 64), p_token, p_webhook_secret)
  on conflict (company_id) do update set bot_id = excluded.bot_id, username = excluded.username, token = excluded.token,
    webhook_secret = excluded.webhook_secret, enabled = true, connected_at = now(), updated_at = now();
  return public.tgbot_get(p_company);
end $$;

create or replace function public.tgbot_set_enabled(p_company uuid, p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  update public.company_tgbot set enabled = coalesce(p_enabled, true), updated_at = now() where company_id = p_company;
  return public.tgbot_get(p_company);
end $$;

-- Disconnect: returns the token once more so the server can remove the webhook at Telegram.
create or replace function public.tgbot_delete(p_secret text, p_company uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare t text;
begin
  if not public.tgbot_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  delete from public.company_tgbot where company_id = p_company returning token into t;
  return t;
end $$;

-- ---------- server (platform secret) ----------
-- Webhook: which company owns this bot, with the token to answer and the secret to check.
create or replace function public.tgbot_route(p_secret text, p_bot_id bigint)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  if not public.tgbot_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  select jsonb_build_object('company_id', b.company_id, 'slug', c.slug, 'bot_id', b.bot_id, 'username', b.username, 'token', b.token,
           'webhook_secret', b.webhook_secret, 'enabled', b.enabled and c.active)
    into r
    from public.company_tgbot b join public.companies c on c.id = b.company_id
   where b.bot_id = p_bot_id;
  return r;
end $$;

-- The last turns of a Telegram dialog, so the bot understands follow-up questions.
create or replace function public.tgbot_history(p_secret text, p_company uuid, p_key text, p_limit integer default 6)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.tgbot_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('role', case when m.role = 'customer' then 'user' else 'assistant' end, 'content', m.body) order by m.id)
      from (select m.* from public.conversation_messages m join public.conversations c on c.id = m.conversation_id
             where c.company_id = p_company and c.widget_key = left(p_key, 100) and m.role in ('customer', 'bot', 'operator')
             order by m.id desc limit least(greatest(p_limit, 0), 20)) m), '[]'::jsonb);
end $$;

-- The customer's Telegram name and @username on the dialog.
create or replace function public.tgbot_customer(p_secret text, p_company uuid, p_key text, p_name text, p_username text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.tgbot_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  update public.conversations
     set customer_name = case when customer_name = '' then left(coalesce(p_name, ''), 100) else customer_name end,
         customer_contact = case when customer_contact = '' and coalesce(p_username, '') <> '' then left('@' || p_username, 200) else customer_contact end
   where company_id = p_company and widget_key = left(p_key, 100);
end $$;

-- An operator answers a Telegram customer from the inbox: where to send it (any role of the company).
create or replace function public.tgbot_operator_target(p_conversation uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare c public.conversations;
begin
  select * into c from public.conversations where id = p_conversation;
  if not found or not public.has_role(c.company_id) then raise exception 'not allowed'; end if;
  if c.channel <> 'telegram' or c.widget_key !~ '^tg:-?[0-9]+$' then return null; end if;
  return jsonb_build_object('company_id', c.company_id, 'chat_id', substr(c.widget_key, 4)::bigint);
end $$;

-- The token for sending (server only).
create or replace function public.tgbot_credentials(p_secret text, p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  if not public.tgbot_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  select jsonb_build_object('bot_id', bot_id, 'username', username, 'token', token, 'enabled', enabled)
    into r from public.company_tgbot where company_id = p_company;
  return r;
end $$;

revoke execute on function public.tgbot_get(uuid), public.tgbot_save(text, uuid, bigint, text, text, text), public.tgbot_set_enabled(uuid, boolean),
  public.tgbot_delete(text, uuid), public.tgbot_route(text, bigint), public.tgbot_history(text, uuid, text, integer),
  public.tgbot_customer(text, uuid, text, text, text), public.tgbot_operator_target(uuid), public.tgbot_credentials(text, uuid) from public;
grant execute on function public.tgbot_get(uuid), public.tgbot_save(text, uuid, bigint, text, text, text), public.tgbot_set_enabled(uuid, boolean),
  public.tgbot_delete(text, uuid), public.tgbot_operator_target(uuid) to authenticated;
grant execute on function public.tgbot_route(text, bigint), public.tgbot_history(text, uuid, text, integer),
  public.tgbot_customer(text, uuid, text, text, text), public.tgbot_credentials(text, uuid) to anon, authenticated;
