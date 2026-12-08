-- Multi-tenant schema for Supabase: every company (tenant) has a slug, its own knowledge base,
-- prices, staff questionnaire, review queue and chat log. Company members manage only their own
-- company (Row Level Security). The public chat reads through SECURITY DEFINER functions below.
create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;

-- ---------- tenants ----------
create table public.companies (
  id               uuid primary key default gen_random_uuid(),
  slug             text not null unique
                   check (slug ~ '^[a-z0-9][a-z0-9-]{1,39}$'
                          and slug not in ('admin','api','www','static','widget','staff','test','index','login','app')),
  name             text not null check (length(name) between 1 and 120),
  about            text not null default '',  -- one or two sentences shown on the bot page
  greeting         text not null default '',  -- first message of the chat (empty = default)
  color            text not null default '#0f766e' check (color ~ '^#[0-9a-fA-F]{6}$'),
  handoff_text     text not null default '',  -- added when the bot hands off (e.g. "call +374 ...")
  contact_phone    text not null default '',
  contact_email    text not null default '',
  allowed_origins  text not null default '*', -- comma separated sites allowed to embed the widget
  active           boolean not null default true,
  created_at       timestamptz not null default now()
);

create table public.company_members (
  company_id  uuid not null references public.companies(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  role        text not null default 'staff' check (role in ('owner','admin','staff')),
  created_at  timestamptz not null default now(),
  primary key (company_id, user_id)
);
create index company_members_user on public.company_members(user_id);

-- Invitations by e-mail: joined automatically when that person signs in (accept_invites()).
create table public.company_invites (
  company_id  uuid not null references public.companies(id) on delete cascade,
  email       text not null check (email = lower(email)),
  role        text not null default 'staff' check (role in ('owner','admin','staff')),
  created_at  timestamptz not null default now(),
  primary key (company_id, email)
);

-- Secrets for the Chatwoot hand-off. Only owners/admins can read or change them.
create table public.company_secrets (
  company_id          uuid primary key references public.companies(id) on delete cascade,
  chatwoot_url        text not null default '',
  chatwoot_bot_token  text not null default '',
  webhook_secret      text not null default encode(extensions.gen_random_bytes(16), 'hex')
);

-- ---------- knowledge base ----------
create table public.kb_entries (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  topic        text not null default '',
  question     text not null check (length(question) between 1 and 1000),
  phrasings    text not null default '',     -- "|" separated: Armenian, Latin-script, Russian ...
  answer       text not null check (length(answer) between 1 and 4000),
  source       text not null default '',
  verified_at  date,
  updated_at   timestamptz not null default now()
);
create index kb_entries_company on public.kb_entries(company_id);

-- Every phrasing gets its own vector. Rows are rebuilt by a trigger when an entry changes;
-- embedding stays NULL until the server fills it (POST /api/admin {action:"reindex"}).
create table public.kb_phrasings (
  id          bigserial primary key,
  company_id  uuid not null references public.companies(id) on delete cascade,
  entry_id    uuid not null references public.kb_entries(id) on delete cascade,
  text        text not null,
  embedding   extensions.vector(768)
);
create index kb_phrasings_company on public.kb_phrasings(company_id);
create index kb_phrasings_entry on public.kb_phrasings(entry_id);
create index kb_phrasings_trgm on public.kb_phrasings using gin (text extensions.gin_trgm_ops);

create table public.prices (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  item         text not null check (length(item) between 1 and 300),
  aliases      text not null default '',
  price_amd    integer check (price_amd is null or price_amd >= 0),  -- NULL = after consultation
  price_note   text not null default '',
  source       text not null default '',
  verified_at  date,
  embedding    extensions.vector(768),
  updated_at   timestamptz not null default now()
);
create index prices_company on public.prices(company_id);

-- ---------- learning loop ----------
create table public.questionnaire (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.companies(id) on delete cascade,
  topic        text not null default '',
  question     text not null,
  question_ru  text not null default '',
  sort         integer not null default 0
);
create index questionnaire_company on public.questionnaire(company_id);

create table public.kb_candidates (
  id            bigserial primary key,
  company_id    uuid not null references public.companies(id) on delete cascade,
  origin        text not null check (origin in ('operator','questionnaire','manual')),
  question      text not null,
  alt_question  text not null default '',
  answer        text not null check (length(answer) between 1 and 4000),
  author        text not null default '',
  topic         text not null default '',
  ref           text,
  status        text not null default 'pending' check (status in ('pending','approved','rejected')),
  kb_entry_id   uuid references public.kb_entries(id) on delete set null,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  reviewed_at   timestamptz
);
create index kb_candidates_company_status on public.kb_candidates(company_id, status);
create unique index kb_candidates_operator_ref on public.kb_candidates(company_id, ref) where origin = 'operator';

create table public.chat_log (
  id               bigserial primary key,
  company_id       uuid not null references public.companies(id) on delete cascade,
  channel          text not null,
  conversation_id  text,
  question         text not null,
  answer           text not null,
  handed_off       boolean not null,
  reason           text,
  top_score        real,
  sources          text[] not null default '{}',
  latency_ms       integer,
  created_at       timestamptz not null default now()
);
create index chat_log_company_time on public.chat_log(company_id, created_at desc);

-- Default questionnaire every new company starts with (editable per company afterwards).
create table public.questionnaire_template (
  sort         integer primary key,
  topic        text not null,
  question     text not null,
  question_ru  text not null default ''
);

-- ---------- membership helpers (SECURITY DEFINER avoids RLS recursion) ----------
create or replace function public.has_role(p_company uuid, p_roles text[] default array['owner','admin','staff'])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.company_members m
                  where m.company_id = p_company and m.user_id = (select auth.uid()) and m.role = any(p_roles));
$$;
create or replace function public.is_admin(p_company uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select public.has_role(p_company, array['owner','admin']);
$$;

-- ---------- triggers ----------
create or replace function public.kb_entry_rebuild_phrasings() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.question = old.question and new.phrasings = old.phrasings and new.answer = old.answer then
    return new;
  end if;
  delete from public.kb_phrasings where entry_id = new.id;
  -- canonical question + every phrasing + the answer itself (so words that only appear in it match)
  insert into public.kb_phrasings (company_id, entry_id, text)
  select distinct new.company_id, new.id, t
    from unnest(array[new.question, new.answer] || string_to_array(new.phrasings, '|')) as u(raw),
         lateral (select btrim(u.raw) as t) x
   where t <> '';
  return new;
end $$;
create trigger kb_entries_phrasings after insert or update on public.kb_entries
  for each row execute function public.kb_entry_rebuild_phrasings();

create or replace function public.touch_updated_at() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;
create trigger kb_entries_touch before update on public.kb_entries for each row execute function public.touch_updated_at();

create or replace function public.price_reset_embedding() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.item is distinct from old.item or new.aliases is distinct from old.aliases then
    new.embedding = null;
  end if;
  new.updated_at = now();
  return new;
end $$;
create trigger prices_reset before insert or update on public.prices for each row execute function public.price_reset_embedding();

create or replace function public.company_after_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.company_secrets (company_id) values (new.id) on conflict do nothing;
  return new;
end $$;
create trigger companies_after_insert after insert on public.companies
  for each row execute function public.company_after_insert();

-- ---------- RLS ----------
alter table public.companies       enable row level security;
alter table public.company_members enable row level security;
alter table public.company_invites enable row level security;
alter table public.company_secrets enable row level security;
alter table public.kb_entries      enable row level security;
alter table public.kb_phrasings    enable row level security;
alter table public.prices          enable row level security;
alter table public.questionnaire   enable row level security;
alter table public.kb_candidates   enable row level security;
alter table public.chat_log        enable row level security;
alter table public.questionnaire_template enable row level security;

create policy companies_read   on public.companies for select to authenticated using (public.has_role(id));
create policy companies_update on public.companies for update to authenticated using (public.is_admin(id)) with check (public.is_admin(id));
-- creating a company goes through create_company(); deleting is not offered in the UI

create policy members_read  on public.company_members for select to authenticated using (public.has_role(company_id));
create policy members_write on public.company_members for all to authenticated
  using (public.is_admin(company_id) and user_id <> (select auth.uid()))
  with check (public.is_admin(company_id) and user_id <> (select auth.uid()) and role <> 'owner');

create policy invites_admin on public.company_invites for all to authenticated
  using (public.is_admin(company_id)) with check (public.is_admin(company_id) and role <> 'owner');

create policy secrets_admin on public.company_secrets for all to authenticated
  using (public.is_admin(company_id)) with check (public.is_admin(company_id));

-- Staff may read the knowledge base; owners/admins change it.
create policy kb_read  on public.kb_entries for select to authenticated using (public.has_role(company_id));
create policy kb_write on public.kb_entries for all to authenticated using (public.is_admin(company_id)) with check (public.is_admin(company_id));
create policy ph_read  on public.kb_phrasings for select to authenticated using (public.has_role(company_id));
create policy ph_write on public.kb_phrasings for update to authenticated using (public.is_admin(company_id)) with check (public.is_admin(company_id));
create policy pr_read  on public.prices for select to authenticated using (public.has_role(company_id));
create policy pr_write on public.prices for all to authenticated using (public.is_admin(company_id)) with check (public.is_admin(company_id));
create policy qn_read  on public.questionnaire for select to authenticated using (public.has_role(company_id));
create policy qn_write on public.questionnaire for all to authenticated using (public.is_admin(company_id)) with check (public.is_admin(company_id));
create policy qt_read on public.questionnaire_template for select to authenticated using (true);

-- Staff send questionnaire answers into the queue; admins review them.
create policy cand_read   on public.kb_candidates for select to authenticated
  using (public.is_admin(company_id) or created_by = (select auth.uid()));
create policy cand_insert on public.kb_candidates for insert to authenticated
  with check (public.has_role(company_id) and status = 'pending' and created_by = (select auth.uid()));
create policy cand_review on public.kb_candidates for update to authenticated using (public.is_admin(company_id)) with check (public.is_admin(company_id));
create policy cand_delete on public.kb_candidates for delete to authenticated using (public.is_admin(company_id));

create policy log_read on public.chat_log for select to authenticated using (public.is_admin(company_id));

-- ---------- RPC for the admin ----------
create or replace function public.create_company(p_slug text, p_name text)
returns public.companies language plpgsql security definer set search_path = '' as $$
declare c public.companies;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if (select count(*) from public.company_members where user_id = auth.uid() and role = 'owner') >= 5 then
    raise exception 'too many companies';
  end if;
  insert into public.companies (slug, name) values (lower(btrim(p_slug)), btrim(p_name)) returning * into c;
  insert into public.company_members (company_id, user_id, role) values (c.id, auth.uid(), 'owner');
  -- start with the default questionnaire template
  insert into public.questionnaire (company_id, topic, question, question_ru, sort)
  select c.id, t.topic, t.question, t.question_ru, t.sort from public.questionnaire_template t;
  return c;
end $$;

create or replace function public.accept_invites()
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if auth.uid() is null then return 0; end if;
  insert into public.company_members (company_id, user_id, role)
  select i.company_id, auth.uid(), i.role from public.company_invites i
   where i.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  on conflict (company_id, user_id) do nothing;
  get diagnostics n = row_count;
  delete from public.company_invites where email = lower(coalesce(auth.jwt() ->> 'email', ''));
  return n;
end $$;

-- Members with their e-mails (auth.users is not exposed to the API).
create or replace function public.list_members(p_company uuid)
returns table (user_id uuid, email text, role text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select m.user_id, u.email::text, m.role, m.created_at
    from public.company_members m join auth.users u on u.id = m.user_id
   where m.company_id = p_company and public.has_role(p_company)
   order by m.created_at;
$$;

-- ---------- RPC for the public chat (anon) ----------
create or replace function public.public_company(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'slug', c.slug, 'name', c.name, 'about', c.about, 'greeting', c.greeting,
    'color', c.color, 'handoffText', c.handoff_text, 'contactPhone', c.contact_phone,
    'contactEmail', c.contact_email, 'allowedOrigins', c.allowed_origins,
    'prices', coalesce((select jsonb_agg(jsonb_build_object('item', p.item, 'priceAmd', p.price_amd, 'note', p.price_note) order by p.item)
                          from public.prices p where p.company_id = c.id), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('topic', e.topic, 'question', e.question) order by e.topic, e.question)
                          from public.kb_entries e where e.company_id = c.id), '[]'::jsonb))
  from public.companies c where c.slug = lower(p_slug) and c.active;
$$;

-- Candidates for retrieval: nearest phrasings for each query vector, keyword matches (pg_trgm),
-- and all prices of the company. Final hybrid ranking happens in the server (src/rag/retrieve.ts).
create or replace function public.match_candidates(p_company uuid, p_vecs text[], p_texts text[], p_limit integer default 40)
returns table (kind text, item_id uuid, match_text text, vec real, question text, answer text,
               item text, price_amd integer, price_note text, source text, verified_at date)
language sql stable security definer set search_path = public, extensions as $$
  with q as (select v::extensions.vector(768) as v from unnest(p_vecs) as v),
  cand as (
    select x.id from q cross join lateral (
      select p.id from public.kb_phrasings p
       where p.company_id = p_company and p.embedding is not null
       order by p.embedding <=> q.v limit least(p_limit, 100)) x
    union
    select p.id from public.kb_phrasings p, unnest(p_texts) as t
     where p.company_id = p_company and t <% p.text
  )
  select 'kb'::text, e.id, p.text,
         coalesce((select max(1 - (p.embedding <=> q.v)) from q), 0)::real,
         e.question, e.answer, null::text, null::integer, null::text, e.source, e.verified_at
    from cand join public.kb_phrasings p on p.id = cand.id join public.kb_entries e on e.id = p.entry_id
  union all
  select 'price'::text, pr.id, pr.item || ' ' || pr.aliases,
         coalesce((select max(1 - (pr.embedding <=> q.v)) from q), 0)::real,
         null::text, null::text, pr.item, pr.price_amd, pr.price_note, pr.source, pr.verified_at
    from public.prices pr where pr.company_id = p_company;
$$;

create or replace function public.log_chat(p_company uuid, p_channel text, p_conversation text, p_question text,
  p_answer text, p_handed_off boolean, p_reason text, p_top real, p_sources text[], p_latency integer)
returns void language sql security definer set search_path = '' as $$
  insert into public.chat_log (company_id, channel, conversation_id, question, answer, handed_off, reason, top_score, sources, latency_ms)
  select c.id, left(p_channel, 20), left(p_conversation, 100), left(p_question, 1000), left(p_answer, 4000),
         p_handed_off, left(p_reason, 40), p_top, p_sources[1:20], p_latency
    from public.companies c where c.id = p_company and c.active;
$$;

-- Chatwoot webhook: the per-company secret in the webhook URL unlocks that company's bot token.
create or replace function public.chatwoot_config(p_slug text, p_secret text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('companyId', c.id, 'url', s.chatwoot_url, 'token', s.chatwoot_bot_token)
    from public.companies c join public.company_secrets s on s.company_id = c.id
   where c.slug = lower(p_slug) and c.active and length(p_secret) >= 16 and s.webhook_secret = p_secret;
$$;

create or replace function public.record_operator_reply(p_slug text, p_secret text, p_conversation text, p_answer text, p_author text)
returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid; lg record;
begin
  select c.id into cid from public.companies c join public.company_secrets s on s.company_id = c.id
   where c.slug = lower(p_slug) and length(p_secret) >= 16 and s.webhook_secret = p_secret;
  if cid is null then raise exception 'forbidden'; end if;
  select l.id, l.question into lg from public.chat_log l
   where l.company_id = cid and l.channel = 'chatwoot' and l.conversation_id = p_conversation and l.handed_off
   order by l.created_at desc limit 1;
  if lg.id is null then return; end if;
  insert into public.kb_candidates (company_id, origin, question, answer, author, ref, created_by)
  values (cid, 'operator', lg.question, left(p_answer, 4000), left(p_author, 100), 'chat_log:' || lg.id, null)
  on conflict do nothing;
end $$;

-- ---------- grants ----------
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.public_company(text), public.match_candidates(uuid, text[], text[], integer),
  public.log_chat(uuid, text, text, text, text, boolean, text, real, text[], integer),
  public.chatwoot_config(text, text), public.record_operator_reply(text, text, text, text, text) to anon, authenticated;
grant execute on function public.create_company(text, text), public.accept_invites(), public.list_members(uuid),
  public.has_role(uuid, text[]), public.is_admin(uuid) to authenticated;
