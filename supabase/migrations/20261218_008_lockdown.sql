-- Closes the bot's old open functions (see 20261218_007_security.sql).
-- Run ONLY AFTER: 007 is applied, Vercel env BOT_SECRET is set to
--   select value from public.platform_secrets where key = 'server';
-- and the site is redeployed. Before that the deployed bot still uses these functions.
-- Undo (if something breaks): grant the same functions back to anon, authenticated.

revoke execute on function
  public.match_candidates(uuid, text[], text[], integer),
  public.bot_bible(uuid),
  public.log_chat(uuid, text, text, text, text, boolean, text, real, text[], integer, text),
  public.record_turn(uuid, text, text, text, text, boolean, text, real, text[], integer, text, text),
  public.conversation_inbound(uuid, text, text, text),
  public.conversation_updates(uuid, text, bigint),
  public.conversation_contact(uuid, text, text, text),
  public.telegram_link(text, bigint, text),
  public.chatwoot_config(text, text),
  public.record_operator_reply(text, text, text, text, text)
from public, anon, authenticated;

-- Check: every function anon can still call (expected: public_company, slug_available,
-- whatsapp_verify_token_ok, bot_*, billing_* and whatsapp_* that need a secret).
-- select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--  where n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute') order by 1;
