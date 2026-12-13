-- WhatsApp channel (Cloud API): customers write to the company's WhatsApp number, the bot answers
-- from the published guide ("bible") + knowledge base, the dialog lands in the admin inbox and an
-- operator can answer the customer from there. Works the same with Meta and with a local mock of the
-- Cloud API (ama4devs whatsapp-mock): only graph_url differs.
-- Also: the system messages the dialogs write are now in Armenian.
--
-- The server proves it is the platform with a shared secret, like billing. This file creates a random
-- one; copy it into Vercel env WHATSAPP_SECRET (SQL Editor: select value from public.platform_secrets where key = 'whatsapp').

insert into public.platform_secrets (key, value)
values ('whatsapp', encode(extensions.gen_random_bytes(24), 'hex'))
on conflict (key) do nothing;

create table if not exists public.company_whatsapp (
  company_id       uuid primary key references public.companies(id) on delete cascade,
  phone_number_id  text not null unique check (phone_number_id ~ '^[0-9]{5,30}$'),
  display_phone    text not null default '',
  graph_url        text not null default 'https://graph.facebook.com/v23.0' check (graph_url ~ '^https?://'),
  access_token     text not null default '',
  app_secret       text not null default '',
  verify_token     text not null default encode(extensions.gen_random_bytes(12), 'hex'),
  enabled          boolean not null default true,
  updated_at       timestamptz not null default now()
);
alter table public.company_whatsapp enable row level security;  -- no policies: tokens never reach the browser

create or replace function public.whatsapp_secret_ok(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_secrets s where s.key = 'whatsapp' and s.value = p_secret and length(coalesce(p_secret, '')) >= 24);
$$;
revoke execute on function public.whatsapp_secret_ok(text) from public, anon, authenticated;

-- ---------- admin (owner/admin of the company) ----------
-- Settings without the secrets: the admin sees only whether a token is set.
create or replace function public.whatsapp_get(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare w public.company_whatsapp;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  select * into w from public.company_whatsapp where company_id = p_company;
  if not found then return null; end if;
  return jsonb_build_object('phone_number_id', w.phone_number_id, 'display_phone', w.display_phone, 'graph_url', w.graph_url,
    'verify_token', w.verify_token, 'enabled', w.enabled, 'has_token', w.access_token <> '', 'has_app_secret', w.app_secret <> '');
end $$;

-- Empty p_token / p_app_secret keep the stored value.
create or replace function public.whatsapp_save(p_company uuid, p_phone_number_id text, p_display_phone text, p_graph_url text,
  p_token text, p_app_secret text, p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  insert into public.company_whatsapp (company_id, phone_number_id, display_phone, graph_url, access_token, app_secret, enabled)
  values (p_company, trim(p_phone_number_id), left(coalesce(p_display_phone, ''), 40),
          coalesce(nullif(trim(p_graph_url), ''), 'https://graph.facebook.com/v23.0'), coalesce(p_token, ''), coalesce(p_app_secret, ''), coalesce(p_enabled, true))
  on conflict (company_id) do update set
    phone_number_id = excluded.phone_number_id, display_phone = excluded.display_phone, graph_url = excluded.graph_url,
    access_token = case when coalesce(p_token, '') = '' then company_whatsapp.access_token else excluded.access_token end,
    app_secret = case when coalesce(p_app_secret, '') = '' then company_whatsapp.app_secret else excluded.app_secret end,
    enabled = excluded.enabled, updated_at = now();
  return public.whatsapp_get(p_company);
end $$;

create or replace function public.whatsapp_delete(p_company uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin(p_company) then raise exception 'not allowed'; end if;
  delete from public.company_whatsapp where company_id = p_company;
end $$;

-- ---------- server (platform secret) ----------
-- Webhook: which company owns this number, with the credentials to answer.
create or replace function public.whatsapp_route(p_secret text, p_phone_number_id text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  if not public.whatsapp_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  select jsonb_build_object('company_id', w.company_id, 'slug', c.slug, 'phone_number_id', w.phone_number_id, 'graph_url', w.graph_url,
           'access_token', w.access_token, 'app_secret', w.app_secret, 'verify_token', w.verify_token, 'enabled', w.enabled and c.active)
    into r
    from public.company_whatsapp w join public.companies c on c.id = w.company_id
   where w.phone_number_id = p_phone_number_id;
  return r;
end $$;

-- Webhook verification (GET hub.challenge): is this verify token one of ours?
create or replace function public.whatsapp_verify_token_ok(p_token text)
returns boolean language sql stable security definer set search_path = '' as $$
  select length(coalesce(p_token, '')) >= 8 and exists (select 1 from public.company_whatsapp where verify_token = p_token);
$$;

-- The last turns of a WhatsApp dialog, so the bot understands follow-up questions.
create or replace function public.whatsapp_history(p_secret text, p_company uuid, p_key text, p_limit integer default 6)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.whatsapp_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('role', case when m.role = 'customer' then 'user' else 'assistant' end, 'content', m.body) order by m.id)
      from (select m.* from public.conversation_messages m join public.conversations c on c.id = m.conversation_id
             where c.company_id = p_company and c.widget_key = left(p_key, 100) and m.role in ('customer', 'bot', 'operator')
             order by m.id desc limit least(greatest(p_limit, 0), 20)) m), '[]'::jsonb);
end $$;

-- An operator answers a WhatsApp customer from the inbox: stores the reply (like operator_reply, as the
-- signed-in user) and returns where to send it. Called by /api/admin with the user's JWT.
create or replace function public.whatsapp_operator_target(p_conversation uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare c public.conversations;
begin
  select * into c from public.conversations where id = p_conversation;
  if not found or not public.has_role(c.company_id) then raise exception 'not allowed'; end if;
  if c.channel <> 'whatsapp' then return null; end if;
  return jsonb_build_object('company_id', c.company_id, 'to', regexp_replace(c.widget_key, '^wa:', ''));
end $$;

-- Credentials for sending (server only).
create or replace function public.whatsapp_credentials(p_secret text, p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  if not public.whatsapp_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  select jsonb_build_object('phone_number_id', phone_number_id, 'graph_url', graph_url, 'access_token', access_token, 'enabled', enabled)
    into r from public.company_whatsapp where company_id = p_company;
  return r;
end $$;

-- The customer's WhatsApp profile name and number on the dialog (first message).
create or replace function public.whatsapp_customer(p_secret text, p_company uuid, p_key text, p_name text, p_phone text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.whatsapp_secret_ok(p_secret) then raise exception 'not allowed'; end if;
  update public.conversations
     set customer_name = case when customer_name = '' then left(coalesce(p_name, ''), 100) else customer_name end,
         customer_contact = case when customer_contact = '' then left(coalesce(p_phone, ''), 200) else customer_contact end
   where company_id = p_company and widget_key = left(p_key, 100);
end $$;

revoke execute on function public.whatsapp_get(uuid), public.whatsapp_save(uuid, text, text, text, text, text, boolean), public.whatsapp_delete(uuid),
  public.whatsapp_route(text, text), public.whatsapp_verify_token_ok(text), public.whatsapp_history(text, uuid, text, integer),
  public.whatsapp_operator_target(uuid), public.whatsapp_credentials(text, uuid), public.whatsapp_customer(text, uuid, text, text, text) from public;
grant execute on function public.whatsapp_get(uuid), public.whatsapp_save(uuid, text, text, text, text, text, boolean), public.whatsapp_delete(uuid),
  public.whatsapp_operator_target(uuid) to authenticated;
grant execute on function public.whatsapp_route(text, text), public.whatsapp_verify_token_ok(text), public.whatsapp_history(text, uuid, text, integer),
  public.whatsapp_credentials(text, uuid), public.whatsapp_customer(text, uuid, text, text, text) to anon, authenticated;

-- ---------- Armenian system messages in dialogs ----------
create or replace function public.conversation_set_status(p_conversation uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare comp uuid;
begin
  select company_id into comp from public.conversations where id = p_conversation;
  if comp is null or not public.has_role(comp) then raise exception 'not allowed'; end if;
  if p_status not in ('bot', 'waiting', 'operator') then raise exception 'bad status'; end if;
  update public.conversations set status = p_status where id = p_conversation;
  if p_status = 'bot' then
    insert into public.conversation_messages (conversation_id, company_id, role, body)
    values (p_conversation, comp, 'system', 'Զրույցը վերադարձվել է բոտին');
  end if;
end $$;

create or replace function public.conversation_contact(p_company uuid, p_key text, p_name text, p_contact text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  update public.conversations set customer_name = left(coalesce(p_name, ''), 100),
         customer_contact = left(coalesce(p_contact, ''), 200), last_message_at = now()
   where company_id = p_company and widget_key = left(p_key, 100)
  returning id into cid;
  if cid is null then return jsonb_build_object('ok', false); end if;
  insert into public.conversation_messages (conversation_id, company_id, role, body)
  values (cid, p_company, 'system', left('Հաճախորդի կոնտակտը՝ ' || coalesce(nullif(p_name, '') || ', ', '') || p_contact, 4000));
  return jsonb_build_object('ok', true, 'conversation', cid, 'notify', public.telegram_chats(p_company));
end $$;
