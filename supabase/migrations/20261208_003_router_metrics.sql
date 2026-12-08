-- Router metrics and answer cache support.
-- chat_log.model: which model wrote the answer (NULL = instant answer without a model, "cache" = from cache).
alter table public.chat_log add column if not exists model text;

drop function if exists public.log_chat(uuid, text, text, text, text, boolean, text, real, text[], integer);
create or replace function public.log_chat(p_company uuid, p_channel text, p_conversation text, p_question text,
  p_answer text, p_handed_off boolean, p_reason text, p_top real, p_sources text[], p_latency integer, p_model text default null)
returns void language sql security definer set search_path = '' as $$
  insert into public.chat_log (company_id, channel, conversation_id, question, answer, handed_off, reason, top_score, sources, latency_ms, model)
  select c.id, left(p_channel, 20), left(p_conversation, 100), left(p_question, 1000), left(p_answer, 4000),
         p_handed_off, left(p_reason, 40), p_top, p_sources[1:20], p_latency, left(p_model, 80)
    from public.companies c where c.id = p_company and c.active;
$$;
revoke execute on function public.log_chat(uuid, text, text, text, text, boolean, text, real, text[], integer, text) from public;
grant execute on function public.log_chat(uuid, text, text, text, text, boolean, text, real, text[], integer, text) to anon, authenticated;

-- kbVersion changes whenever the company's knowledge base, prices or name change: the server's
-- answer cache keys on it, so an edit in the admin invalidates cached answers.
create or replace function public.public_company(p_slug text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'slug', c.slug, 'name', c.name, 'about', c.about, 'greeting', c.greeting,
    'color', c.color, 'handoffText', c.handoff_text, 'contactPhone', c.contact_phone,
    'contactEmail', c.contact_email, 'allowedOrigins', c.allowed_origins,
    'kbVersion', md5(concat_ws('|', c.name,
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from public.kb_entries e where e.company_id = c.id),
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') from public.prices p where p.company_id = c.id))),
    'prices', coalesce((select jsonb_agg(jsonb_build_object('item', p.item, 'priceAmd', p.price_amd, 'note', p.price_note) order by p.item)
                          from public.prices p where p.company_id = c.id), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('topic', e.topic, 'question', e.question) order by e.topic, e.question)
                          from public.kb_entries e where e.company_id = c.id), '[]'::jsonb))
  from public.companies c where c.slug = lower(p_slug) and c.active;
$$;
