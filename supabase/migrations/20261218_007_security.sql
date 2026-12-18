-- Security hardening before production (Dec 18 2026). Safe to run more than once.
--
-- 1. The bot's database calls (search, guide, dialog log, operator replies for the widget, contact
--    form, Telegram link) were open to anyone holding the public (publishable) key: anyone could read
--    a company's whole knowledge base and published guide, write fake dialogs, spend another company's
--    monthly message quota, and, knowing a customer's phone number, read operator replies sent to
--    that customer's WhatsApp. New bot_* functions below do the same work but need the server secret
--    (platform_secrets 'server' = Vercel env BOT_SECRET). The old open functions are closed by
--    20261218_008_lockdown.sql, which is run AFTER BOT_SECRET is set on Vercel and redeployed.
-- 2. Conversation keys: website keys can no longer look like WhatsApp keys ("wa:<number>").
-- 3. Per-company and per-visitor rate limits shared by all serverless instances (rate_limits).
-- 4. Team: an admin can no longer remove or demote the owner, and only the owner manages admins.
-- 5. Invitations are accepted only by an account whose e-mail is confirmed.
-- 6. Row limits per company (knowledge base, prices, documents ...) so one account cannot fill the database.
-- 7. Functions meant for signed-in users are no longer executable by anon; new functions are not
--    executable by anyone until granted explicitly.
--
-- After running, copy the secret into Vercel env BOT_SECRET (SQL Editor):
--   select value from public.platform_secrets where key = 'server';

-- ---------- 1. server secret ----------
insert into public.platform_secrets (key, value)
values ('server', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (key) do nothing;

create or replace function public.server_ok(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select length(coalesce(p_secret, '')) >= 32
     and exists (select 1 from public.platform_secrets s where s.key = 'server' and s.value = p_secret);
$$;
revoke execute on function public.server_ok(text) from public, anon, authenticated;

-- ---------- 2. conversation keys ----------
-- WhatsApp: "wa:<digits>"; website and test chats: the widget's random id (letters, digits, - and _).
create or replace function public.conversation_key_ok(p_channel text, p_key text)
returns boolean language sql immutable set search_path = '' as $$
  select case when p_channel = 'whatsapp' then coalesce(p_key, '') ~ '^wa:[0-9]{5,20}$'
              else coalesce(p_key, '') ~ '^[A-Za-z0-9_-]{16,100}$' end;
$$;
revoke execute on function public.conversation_key_ok(text, text) from public, anon, authenticated;

-- ---------- 3. rate limits ----------
create table if not exists public.rate_limits (
  bucket        text not null,
  window_start  timestamptz not null,
  hits          integer not null default 0,
  primary key (bucket, window_start)
);
alter table public.rate_limits enable row level security;  -- no policies: invisible to the API
revoke all on public.rate_limits from anon, authenticated;

-- Fixed window counter: true while the bucket has at most p_limit hits in the current window.
create or replace function public.rate_hit(p_bucket text, p_window_seconds integer, p_limit integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare w timestamptz; ws integer := least(greatest(coalesce(p_window_seconds, 60), 1), 86400); n integer;
begin
  w := to_timestamp(floor(extract(epoch from now()) / ws) * ws);
  insert into public.rate_limits (bucket, window_start, hits) values (left(p_bucket, 200), w, 1)
  on conflict (bucket, window_start) do update set hits = public.rate_limits.hits + 1
  returning hits into n;
  if random() < 0.01 then
    delete from public.rate_limits where window_start < now() - interval '2 days';
  end if;
  return n <= p_limit;
end $$;
revoke execute on function public.rate_hit(text, integer, integer) from public, anon, authenticated;

-- ---------- 1. the bot's functions (server secret) ----------
create or replace function public.bot_rate_hit(p_secret text, p_bucket text, p_window_seconds integer, p_limit integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  return public.rate_hit(p_bucket, p_window_seconds, p_limit);
end $$;

create or replace function public.bot_match(p_secret text, p_company uuid, p_vecs text[], p_texts text[], p_limit integer default 40)
returns table (kind text, item_id uuid, match_text text, vec real, question text, answer text,
               item text, price_amd integer, price_note text, source text, verified_at date)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  if coalesce(cardinality(p_vecs), 0) > 4 or coalesce(cardinality(p_texts), 0) > 4 then raise exception 'too many queries'; end if;
  return query select * from public.match_candidates(p_company, p_vecs, p_texts, least(greatest(coalesce(p_limit, 40), 1), 100));
end $$;

create or replace function public.bot_guide(p_secret text, p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  return public.bot_bible(p_company);
end $$;

create or replace function public.bot_inbound(p_secret text, p_company uuid, p_key text, p_text text,
  p_contact text default '', p_channel text default 'web')
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  if not public.conversation_key_ok(p_channel, p_key) then raise exception 'bad conversation key'; end if;
  return public.conversation_inbound(p_company, p_key, p_text, p_contact);
end $$;

create or replace function public.bot_record_turn(p_secret text, p_company uuid, p_channel text, p_key text, p_question text,
  p_answer text, p_handed_off boolean, p_reason text, p_top real, p_sources text[], p_latency integer,
  p_model text default null, p_contact text default '')
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  if coalesce(p_key, '') <> '' and not public.conversation_key_ok(p_channel, p_key) then raise exception 'bad conversation key'; end if;
  return public.record_turn(p_company, p_channel, p_key, p_question, p_answer, p_handed_off, p_reason, p_top,
                            p_sources, p_latency, p_model, p_contact);
end $$;

-- The widget polls operator replies: website dialogs only.
create or replace function public.bot_updates(p_secret text, p_company uuid, p_key text, p_after bigint default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  if not public.conversation_key_ok('web', p_key) then
    return jsonb_build_object('status', 'bot', 'messages', '[]'::jsonb);
  end if;
  return public.conversation_updates(p_company, p_key, p_after);
end $$;

create or replace function public.bot_contact(p_secret text, p_company uuid, p_key text, p_name text, p_contact text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  if not public.conversation_key_ok('web', p_key) then return jsonb_build_object('ok', false); end if;
  return public.conversation_contact(p_company, p_key, p_name, p_contact);
end $$;

create or replace function public.bot_telegram_link(p_secret text, p_code text, p_chat_id bigint, p_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  return public.telegram_link(p_code, p_chat_id, p_name);
end $$;

-- The last turns of any dialog (website or WhatsApp) from the database, so the model never sees a
-- "conversation so far" made up by the browser.
create or replace function public.bot_history(p_secret text, p_company uuid, p_key text, p_limit integer default 6)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.server_ok(p_secret) then raise exception 'not allowed' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('role', case when m.role = 'customer' then 'user' else 'assistant' end, 'content', m.body) order by m.id)
      from (select m.* from public.conversation_messages m join public.conversations c on c.id = m.conversation_id
             where c.company_id = p_company and c.widget_key = left(p_key, 100) and m.role in ('customer', 'bot', 'operator')
             order by m.id desc limit least(greatest(coalesce(p_limit, 6), 0), 20)) m), '[]'::jsonb);
end $$;

revoke execute on function public.bot_rate_hit(text, text, integer, integer),
  public.bot_match(text, uuid, text[], text[], integer), public.bot_guide(text, uuid),
  public.bot_inbound(text, uuid, text, text, text, text),
  public.bot_record_turn(text, uuid, text, text, text, text, boolean, text, real, text[], integer, text, text),
  public.bot_updates(text, uuid, text, bigint), public.bot_contact(text, uuid, text, text, text),
  public.bot_telegram_link(text, text, bigint, text), public.bot_history(text, uuid, text, integer)
  from public, anon, authenticated;
-- The server calls them with the publishable key (role anon) plus the secret.
grant execute on function public.bot_rate_hit(text, text, integer, integer),
  public.bot_match(text, uuid, text[], text[], integer), public.bot_guide(text, uuid),
  public.bot_inbound(text, uuid, text, text, text, text),
  public.bot_record_turn(text, uuid, text, text, text, text, boolean, text, real, text[], integer, text, text),
  public.bot_updates(text, uuid, text, bigint), public.bot_contact(text, uuid, text, text, text),
  public.bot_telegram_link(text, text, bigint, text), public.bot_history(text, uuid, text, integer)
  to anon;

-- ---------- 4. team roles ----------
-- Owners manage everyone except other owners; admins manage staff only; nobody changes their own row.
drop policy if exists members_write on public.company_members;
create policy members_write on public.company_members for all to authenticated
  using (public.is_admin(company_id) and user_id <> (select auth.uid()) and role <> 'owner'
         and (role = 'staff' or public.has_role(company_id, array['owner'])))
  with check (public.is_admin(company_id) and user_id <> (select auth.uid()) and role <> 'owner'
              and (role = 'staff' or public.has_role(company_id, array['owner'])));

drop policy if exists invites_admin on public.company_invites;
create policy invites_admin on public.company_invites for all to authenticated
  using (public.is_admin(company_id))
  with check (public.is_admin(company_id) and role <> 'owner'
              and (role = 'staff' or public.has_role(company_id, array['owner'])));

-- ---------- 5. invitations need a confirmed e-mail ----------
create or replace function public.accept_invites()
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer; mail text;
begin
  if auth.uid() is null then return 0; end if;
  select lower(u.email) into mail from auth.users u where u.id = auth.uid() and u.email_confirmed_at is not null;
  if coalesce(mail, '') = '' then return 0; end if;
  insert into public.company_members (company_id, user_id, role)
  select i.company_id, auth.uid(), i.role from public.company_invites i where i.email = mail
  on conflict (company_id, user_id) do nothing;
  get diagnostics n = row_count;
  delete from public.company_invites where email = mail;
  return n;
end $$;
revoke execute on function public.accept_invites() from public, anon;
grant execute on function public.accept_invites() to authenticated;

-- ---------- 6. row limits per company ----------
create or replace function public.enforce_company_rows() returns trigger
language plpgsql security definer set search_path = '' as $$
declare lim integer := tg_argv[0]::integer; n integer;
begin
  execute format('select count(*) from public.%I where company_id = $1', tg_table_name) into n using new.company_id;
  if n >= lim then
    raise exception 'limit reached: at most % rows in % per company', lim, tg_table_name using errcode = '54000';
  end if;
  return new;
end $$;
revoke execute on function public.enforce_company_rows() from public, anon, authenticated;

drop trigger if exists kb_entries_limit on public.kb_entries;
create trigger kb_entries_limit before insert on public.kb_entries for each row execute function public.enforce_company_rows('5000');
drop trigger if exists prices_limit on public.prices;
create trigger prices_limit before insert on public.prices for each row execute function public.enforce_company_rows('3000');
drop trigger if exists questionnaire_limit on public.questionnaire;
create trigger questionnaire_limit before insert on public.questionnaire for each row execute function public.enforce_company_rows('500');
drop trigger if exists kb_candidates_limit on public.kb_candidates;
create trigger kb_candidates_limit before insert on public.kb_candidates for each row execute function public.enforce_company_rows('5000');
drop trigger if exists company_documents_limit on public.company_documents;
create trigger company_documents_limit before insert on public.company_documents for each row execute function public.enforce_company_rows('200');
drop trigger if exists company_bibles_limit on public.company_bibles;
create trigger company_bibles_limit before insert on public.company_bibles for each row execute function public.enforce_company_rows('500');
drop trigger if exists company_telegram_limit on public.company_telegram;
create trigger company_telegram_limit before insert on public.company_telegram for each row execute function public.enforce_company_rows('30');
drop trigger if exists company_invites_limit on public.company_invites;
create trigger company_invites_limit before insert on public.company_invites for each row execute function public.enforce_company_rows('100');

-- ---------- 7. least privilege for functions ----------
-- Functions for signed-in users only (they check the role inside, but anon has no business calling them).
revoke execute on function public.operator_reply(uuid, text), public.conversation_set_status(uuid, text),
  public.telegram_new_link(uuid), public.telegram_chats_admin(uuid), public.company_subscription(uuid),
  public.choose_plan(uuid, text), public.billing_new_order(uuid, text, integer, text),
  public.whatsapp_get(uuid), public.whatsapp_save(uuid, text, text, text, text, text, boolean), public.whatsapp_delete(uuid),
  public.whatsapp_operator_target(uuid), public.bible_sources(uuid, integer),
  public.bible_save(uuid, text, text, text, text, jsonb), public.bible_publish(uuid), public.bible_unpublish(uuid),
  public.pending_embeddings(uuid, integer), public.save_embeddings(uuid, jsonb), public.list_members(uuid),
  public.create_company(text, text)
  from public, anon;
-- Internal helpers: nobody calls them through the API.
revoke execute on function public.telegram_chats(uuid), public.whatsapp_secret_ok(text) from public, anon, authenticated;

-- Supabase grants EXECUTE on every new function in "public" to anon and authenticated by default.
-- From now on those two roles get a new function only through an explicit GRANT in its migration.
-- (PostgreSQL itself still grants new functions to PUBLIC: keep writing "revoke ... from public".)
alter default privileges in schema public revoke execute on functions from anon, authenticated;
