-- The server (POST /api/admin, action "reindex") embeds new/changed phrasings and prices and saves
-- the vectors through these functions, acting as the signed-in admin (no service key needed).
create or replace function public.pending_embeddings(p_company uuid, p_limit integer default 300)
returns table (kind text, id text, text text)
language sql stable security definer set search_path = '' as $$
  select * from (
    select 'kb'::text, p.id::text, p.text from public.kb_phrasings p
     where p.company_id = p_company and p.embedding is null
    union all
    select 'price'::text, pr.id::text,
           concat_ws(' | ', pr.item, nullif(pr.aliases, ''), 'գին', 'gin', 'цена')
      from public.prices pr where pr.company_id = p_company and pr.embedding is null
  ) x
  where public.is_admin(p_company)
  limit least(p_limit, 500);
$$;

-- p_items: [{"kind":"kb"|"price","id":"...","e":"[0.1,0.2,...]"}]
create or replace function public.save_embeddings(p_company uuid, p_items jsonb)
returns integer language plpgsql security definer set search_path = public, extensions as $$
declare n integer := 0; m integer;
begin
  if not public.is_admin(p_company) then raise exception 'forbidden'; end if;
  update public.kb_phrasings p set embedding = (x->>'e')::extensions.vector(768)
    from jsonb_array_elements(p_items) x
   where x->>'kind' = 'kb' and p.id = (x->>'id')::bigint and p.company_id = p_company;
  get diagnostics m = row_count; n := n + m;
  update public.prices p set embedding = (x->>'e')::extensions.vector(768)
    from jsonb_array_elements(p_items) x
   where x->>'kind' = 'price' and p.id = (x->>'id')::uuid and p.company_id = p_company;
  get diagnostics m = row_count; n := n + m;
  return n;
end $$;

-- the price trigger must not wipe the vector that save_embeddings just wrote
create or replace function public.price_reset_embedding() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.embedding = null;
  elsif new.item is distinct from old.item or new.aliases is distinct from old.aliases then
    new.embedding = null;
  end if;
  new.updated_at = now();
  return new;
end $$;

revoke execute on function public.pending_embeddings(uuid, integer), public.save_embeddings(uuid, jsonb) from public, anon;
grant execute on function public.pending_embeddings(uuid, integer), public.save_embeddings(uuid, jsonb) to authenticated;
