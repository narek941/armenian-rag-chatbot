-- «Библия» компании: a structured guide (facts, prices, rules, FAQ, tone, hand-off rules) that the
-- "teacher" model compiles from the company's own data. The customer-facing model answers from the
-- PUBLISHED version. Every generation or manual edit is a new version, so nothing is ever lost.
--
-- company_documents: extra material for the teacher (price sheets, rules, chat exports, any text).
-- company_bibles:    versions; at most one is 'published' per company.

create table if not exists public.company_documents (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id) on delete cascade,
  title       text not null check (length(title) between 1 and 200),
  kind        text not null default 'text' check (kind in ('text', 'csv', 'chat')),
  content     text not null check (length(content) between 1 and 200000),
  created_by  uuid default auth.uid() references auth.users(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists company_documents_company on public.company_documents(company_id, created_at desc);

create table if not exists public.company_bibles (
  id            uuid primary key default gen_random_uuid(),
  company_id    uuid not null references public.companies(id) on delete cascade,
  version       integer not null,
  status        text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  origin        text not null default 'teacher' check (origin in ('teacher', 'manual')),
  content       text not null check (length(content) between 1 and 60000),
  model         text not null default '',
  notes         text not null default '',      -- warnings from the generator (numbers not found in the sources ...)
  sources       jsonb not null default '{}',   -- what the teacher read: counts per source type
  created_by    uuid default auth.uid() references auth.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  published_at  timestamptz,
  unique (company_id, version)
);
create unique index if not exists company_bibles_one_published on public.company_bibles(company_id) where status = 'published';

alter table public.company_documents enable row level security;
alter table public.company_bibles enable row level security;

drop policy if exists docs_read on public.company_documents;
create policy docs_read on public.company_documents for select to authenticated using (public.is_admin(company_id));
drop policy if exists docs_write on public.company_documents;
create policy docs_write on public.company_documents for all to authenticated
  using (public.is_admin(company_id)) with check (public.is_admin(company_id));
drop policy if exists bible_read on public.company_bibles;
create policy bible_read on public.company_bibles for select to authenticated using (public.has_role(company_id));
-- Versions are created and published only through the functions below; drafts can be deleted.
drop policy if exists bible_delete on public.company_bibles;
create policy bible_delete on public.company_bibles for delete to authenticated
  using (public.is_admin(company_id) and status = 'draft');

-- Everything the teacher reads, in one call (admins only).
create or replace function public.bible_sources(p_company uuid, p_days integer default 120)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed' using errcode = '42501'; end if;
  select jsonb_build_object(
    'company', (select jsonb_build_object('name', c.name, 'about', c.about, 'greeting', c.greeting,
                  'handoffText', c.handoff_text, 'phone', c.contact_phone, 'email', c.contact_email)
                  from public.companies c where c.id = p_company),
    'kb', coalesce((select jsonb_agg(jsonb_build_object('topic', e.topic, 'question', e.question, 'answer', e.answer, 'source', e.source)
                      order by e.topic, e.question) from public.kb_entries e where e.company_id = p_company), '[]'),
    'prices', coalesce((select jsonb_agg(jsonb_build_object('item', p.item, 'priceAmd', p.price_amd, 'note', p.price_note)
                      order by p.item) from public.prices p where p.company_id = p_company), '[]'),
    'documents', coalesce((select jsonb_agg(jsonb_build_object('title', d.title, 'kind', d.kind, 'content', d.content)
                      order by d.created_at) from public.company_documents d where d.company_id = p_company), '[]'),
    -- Real dialogs where an operator answered: the best source of tone and of answers the base lacks.
    'dialogs', coalesce((select jsonb_agg(x.msgs order by x.at desc) from (
                  select cv.last_message_at as at,
                         (select jsonb_agg(jsonb_build_object('role', m.role, 'text', left(m.body, 600)) order by m.id)
                            from public.conversation_messages m where m.conversation_id = cv.id) as msgs
                    from public.conversations cv
                   where cv.company_id = p_company and cv.last_message_at > now() - make_interval(days => p_days)
                     and exists (select 1 from public.conversation_messages m2 where m2.conversation_id = cv.id and m2.role = 'operator')
                   order by cv.last_message_at desc limit 60) x), '[]'),
    -- Questions the bot could not answer: the teacher lists them as gaps for the company to fill.
    'unanswered', coalesce((select jsonb_agg(q) from (
                  select distinct on (lower(l.question)) l.question as q
                    from public.chat_log l
                   where l.company_id = p_company and l.handed_off and l.reason not in ('human_request', 'error')
                     and l.created_at > now() - make_interval(days => p_days)
                   order by lower(l.question), l.created_at desc limit 80) u), '[]'))
  into r;
  return r;
end $$;

-- Saves a new version (draft). Returns its id and number.
create or replace function public.bible_save(p_company uuid, p_content text, p_origin text default 'manual',
  p_model text default '', p_notes text default '', p_sources jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v integer; new_id uuid;
begin
  if not public.is_admin(p_company) then raise exception 'not allowed' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtext('bible:' || p_company::text));
  select coalesce(max(version), 0) + 1 into v from public.company_bibles where company_id = p_company;
  insert into public.company_bibles (company_id, version, origin, content, model, notes, sources)
  values (p_company, v, case when p_origin = 'teacher' then 'teacher' else 'manual' end,
          p_content, left(coalesce(p_model, ''), 120), left(coalesce(p_notes, ''), 4000), coalesce(p_sources, '{}'))
  returning id into new_id;
  return jsonb_build_object('id', new_id, 'version', v);
end $$;

-- Publishes one version: the bot starts answering from it; the previous published one is archived.
create or replace function public.bible_publish(p_bible uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select company_id into cid from public.company_bibles where id = p_bible;
  if cid is null or not public.is_admin(cid) then raise exception 'not allowed' using errcode = '42501'; end if;
  update public.company_bibles set status = 'archived' where company_id = cid and status = 'published' and id <> p_bible;
  update public.company_bibles set status = 'published', published_at = now() where id = p_bible;
end $$;

-- Turns the bible off: the bot goes back to answering from the knowledge base only.
create or replace function public.bible_unpublish(p_company uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin(p_company) then raise exception 'not allowed' using errcode = '42501'; end if;
  update public.company_bibles set status = 'archived' where company_id = p_company and status = 'published';
end $$;

-- The published bible for the public chat (server side).
create or replace function public.bot_bible(p_company uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', b.id, 'version', b.version, 'content', b.content)
    from public.company_bibles b join public.companies c on c.id = b.company_id
   where b.company_id = p_company and b.status = 'published' and c.active;
$$;

-- kbVersion now also changes when another bible version is published (answer cache key).
create or replace function public.public_company(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'slug', c.slug, 'name', c.name, 'about', c.about, 'greeting', c.greeting,
    'color', c.color, 'handoffText', c.handoff_text, 'contactPhone', c.contact_phone,
    'contactEmail', c.contact_email, 'allowedOrigins', c.allowed_origins,
    'kbVersion', md5(concat_ws('|', c.name,
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from public.kb_entries e where e.company_id = c.id),
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from public.prices p where p.company_id = c.id),
        (select b.id::text from public.company_bibles b where b.company_id = c.id and b.status = 'published'))),
    'prices', coalesce((select jsonb_agg(jsonb_build_object('item', p.item, 'priceAmd', p.price_amd, 'note', p.price_note) order by p.item)
                          from public.prices p where p.company_id = c.id), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('topic', e.topic, 'question', e.question) order by e.topic, e.question)
                          from public.kb_entries e where e.company_id = c.id), '[]'::jsonb))
  from public.companies c where c.slug = lower(p_slug) and c.active;
$$;

revoke execute on function public.bible_sources(uuid, integer), public.bible_save(uuid, text, text, text, text, jsonb),
  public.bible_publish(uuid), public.bible_unpublish(uuid), public.bot_bible(uuid) from public, anon, authenticated;
grant execute on function public.bible_sources(uuid, integer), public.bible_save(uuid, text, text, text, text, jsonb),
  public.bible_publish(uuid), public.bible_unpublish(uuid) to authenticated;
grant execute on function public.bot_bible(uuid) to anon, authenticated;
grant execute on function public.public_company(text) to anon, authenticated;
