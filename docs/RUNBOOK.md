# Production runbook

Как выкатывать, проверять, откатывать и восстанавливать продакшн. Стек: Vercel (сайт + функции
`/api/*`, автодеплой ветки `main`) + Supabase (Postgres, Auth, проект `armenian-rag-chatbot`,
Франкфурт) + Google Gemini API (модели) + Telegram-бот платформы.

## 1. Переменные окружения (Vercel → Settings → Environment Variables)

Секреты помечать **Sensitive**. После изменения env нужен новый деплой (Redeploy).

| Переменная | Обязательна | Что это |
|---|---|---|
| `SUPABASE_URL` | да | `https://<ref>.supabase.co` |
| `SUPABASE_PUBLISHABLE_KEY` | да | publishable (anon) ключ. **Никогда** не `service_role` |
| `PUBLIC_URL` | да | `https://<домен>` без `/` в конце: ссылки в уведомлениях, canonical, sitemap, BackURL банка |
| `LLM_PROVIDER` | да | `openai` (OpenAI-совместимый API Google) |
| `LLM_API_BASE` | да | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `LLM_API_KEY` | да | ключ Google AI Studio (sensitive) |
| `LLM_MODEL` | да | основная модель, сейчас `gemma-4-31b-it` |
| `LLM_FAST_MODEL`, `LLM_FAST_REASONING` | желательно | быстрая модель роутера (`gemini-3.5-flash-lite`, `low`) |
| `LLM_TIMEOUT_MS`, `LLM_MERGE_SYSTEM` | нет | таймаут (25000), склейка system-промпта для Gemma (`true`) |
| `EMBED_PROVIDER`, `EMBED_MODEL`, `EMBED_DIM`, `EMBED_SEND_DIMENSIONS` | да | `openai`, `gemini-embedding-001`, `768`, `true`. Смена модели = переиндексация всех баз |
| `MIN_SCORE`, `TOP_K` | нет | пороги поиска (0.6, 6) |
| `RATE_LIMIT_PER_10MIN` | нет | лимит сообщений с одного IP (60) |
| `ALLOWED_ORIGINS` | нет | CORS для демо-бота без slug (`*`) |
| `BOT_SECRET` | да | `select value from public.platform_secrets where key = 'server';` (см. миграцию 007_security) |
| `TELEGRAM_BOT_TOKEN` | желательно | бот платформы: уведомления операторам и алерты (sensitive) |
| `BILLING_SECRET` | для оплаты | 32+ случайных символа, тот же в `platform_secrets` key `billing` |
| `AMERIA_CLIENT_ID`, `AMERIA_USERNAME`, `AMERIA_PASSWORD` | для карт | доступы vPOS (sensitive) |
| `AMERIA_TEST`, `AMERIA_ORDER_OFFSET` | для теста | `1` = тестовый сервер банка; диапазон OrderID |
| `INVOICE_DETAILS` | для счетов | реквизиты в счёте |
| `WHATSAPP_SECRET` | для WhatsApp | значение из `platform_secrets` key `whatsapp` |
| `TEACHER_PROVIDER`, `TEACHER_API_BASE`, `TEACHER_API_KEY`, `TEACHER_MODEL` | нет | модель-«учитель» для библии (пусто = как LLM_*) |
| `ADMIN_MAX_DURATION` | нет | `60`, если в проекте выключен Fluid compute |
| `ALERT_TELEGRAM_CHAT_ID` | желательно | id чата/группы для алертов об ошибках (шлёт `TELEGRAM_BOT_TOKEN`) |
| `ALERT_WEBHOOK_URL` | нет | входящий вебхук Slack/Discord/Better Stack для алертов (sensitive) |
| `ALERT_DEDUP_MIN` | нет | одна и та же ошибка не чаще раза в N минут (10) |
| `ALERT_CLIENT_ERRORS` | нет | `1` = ошибки JavaScript из браузеров тоже в алерты (по умолчанию только в лог) |

Проверка после деплоя: `https://<домен>/api/health` показывает, какие настройки заданы
(`checks.config`, только true/false, без значений).

## 2. Название и реквизиты

Название продукта (`Zruyc AI` — заглушка) и реквизиты компании-оператора — **только** в
`public/brand.js`: `name`, `legalName`, `tin`, `regNumber`, `address`, `email`, `privacyEmail`,
`phone`, `bank`. Пустые поля на юридических страницах подсвечены «[լրացնել]». Сборка подставляет
название в `<title>`, meta-теги и sitemap. После проверки юристом: `draft: false` (убирает плашку
«Նախագիծ») и новая дата в `legalVersion` (она же сохраняется в профиле при регистрации).

## 3. Миграции базы

Supabase → SQL Editor, файлы из `supabase/migrations/` **строго по порядку**, каждый один раз
(все написаны так, что повторный запуск безопасен):

1. `20261208_001_multitenant.sql`
2. `20261208_002_embeddings_rpc.sql`
3. `20261208_003_router_metrics.sql`
4. `20261208_004_dialogs.sql`
5. `20261212_005_bible.sql`
6. `20261212_signup_billing.sql`
7. `20261213_006_whatsapp.sql`
8. `20261218_007_security.sql` — защита функций бота (см. `docs/security-2026-12-18.md`), затем env `BOT_SECRET` и Redeploy
9. `20261218_008_lockdown.sql` — только после шага 8 и деплоя
10. `20261218_009_launch.sql` — срок хранения (автоудаление через 12 мес.) и зарезервированные адреса

Демо-данные (не для чистого продакшна): `node scripts/seed-sql.mjs`, `npm run demo:seed`.

Для 009: сначала включить расширение **pg_cron** (Database → Extensions), иначе задача не
создастся (будет NOTICE) — тогда включить и выполнить файл ещё раз. Проверка:

```sql
select jobname, schedule, active from cron.job;                    -- retention-purge, '30 2 * * *'
select * from cron.job_run_details order by start_time desc limit 5;
select slug from public.companies                                   -- должно быть пусто
 where slug in ('legal','cookies','retention','offer','status','health','media','robots','sitemap','favicon','404','500','error');
```

Короче срок для одной компании (по её просьбе): `update public.companies set retention_months = 6 where slug = '<slug>';`

**Порядок выката изменения со схемой:** бэкап (раздел 6) → миграция → деплой кода. Миграции
пишем «вперёд-совместимыми» (новые колонки с default, новые функции рядом со старыми), чтобы
старый код продолжал работать на новой схеме — тогда откат кода не требует отката базы.

## 4. Деплой

- Обычный путь: PR → превью-деплой Vercel (ссылка в PR) → проверка → merge в `main` → прод.
- Smoke-тест после деплоя (2 минуты):
  1. `/api/health` → 200, `"ok": true`, `version` = коммит.
  2. `/` открывается, чат на лендинге отвечает.
  3. `/<slug>` демо-компании отвечает на вопрос из базы.
  4. `/admin` — вход, вкладка «Диалоги» открывается.
  5. `/legal/privacy`, `/robots.txt`, `/sitemap.xml`, несуществующий адрес `/x/y` → страница 404.

## 5. Откат

- **Код:** Vercel → Deployments → предыдущий рабочий деплой → «Instant Rollback» (или Promote to
  Production). Занимает секунды, база не трогается. Потом `git revert` плохого коммита в `main`,
  иначе следующий push вернёт ошибку.
- **База:** миграции не откатываем «назад» вручную — пишем новую исправляющую миграцию. Если
  данные испорчены — восстановление из бэкапа (раздел 6) в **новый** проект или выборочно
  (`psql` + нужные таблицы), затем сверка.
- **Режим обслуживания:** при долгой аварии — задеплоить ветку, где `public/index.html` заменён
  на `public/500.html` («Ինչ-որ բան սխալ գնաց…»), и сделать её Production; вернуть — Instant Rollback.
  Виджет на сайтах клиентов при недоступном API просто не отвечает.

## 6. Бэкапы

Бесплатный план Supabase **не делает ежедневных бэкапов** (они есть с Pro, 7 дней хранения) —
по [документации](https://supabase.com/docs/guides/platform/backups) для Free нужно выгружать
самим через CLI. До перехода на Pro:

```bash
# Mac, папка проекта; один раз: supabase login && supabase link --project-ref <ref> (пароль БД)
mkdir -p ~/Backups/zruyc && cd ~/Backups/zruyc
d=$(date +%F)
supabase db dump --linked -f roles-$d.sql --role-only
supabase db dump --linked -f schema-$d.sql
supabase db dump --linked -f data-$d.sql --use-copy --data-only
```

- Частота: минимум раз в неделю и **перед каждой миграцией**. Хранить 30 дней (так обещано на
  `/legal/retention`), старше — удалять. В дампах персональные данные: только на зашифрованном
  диске (FileVault), не в git, не в общих папках.
- Восстановление (в новый проект): `psql "<db-url>" -f roles-*.sql`, затем `schema-*.sql`, затем
  `data-*.sql`. Раз в квартал — пробное восстановление.
- После перехода на Pro: включить ежедневные бэкапы/PITR в Dashboard и сократить ручные.
- Файлы в Storage не используются (вся база знаний в таблицах), бэкап БД покрывает всё.

## 7. Мониторинг

- **Аптайм:** внешний монитор (UptimeRobot / Better Stack, бесплатно) на
  `https://<домен>/api/health`, интервал 1–5 мин, алерт при не-200. 503 = Supabase недоступен
  или не заданы обязательные env. `?deep=0` — только «функция жива», без проверки базы.
- **Ошибки сервера:** все необработанные ошибки функций (`chat`, `admin`, `billing`, `whatsapp`,
  `telegram`, `health`) пишутся в лог одной JSON-строкой `"level":"error"` (Vercel → Logs) и, если
  задан `ALERT_TELEGRAM_CHAT_ID` и/или `ALERT_WEBHOOK_URL`, уходят туда (одна и та же ошибка не чаще
  раза в 10 минут). Как узнать id чата: добавить бота платформы в группу, написать в неё, открыть
  `https://api.telegram.org/bot<TOKEN>/getUpdates` → `chat.id` (у групп отрицательный).
- **Ошибки в браузере:** `public/monitor.js` на наших страницах шлёт `POST /api/health`
  (`"where":"browser"` в логах; в алерты — только с `ALERT_CLIENT_ERRORS=1`).
- **База:** Supabase → Reports / Logs; Advisors (безопасность, индексы) — раз в месяц.
- **Квоты:** Google AI Studio (лимиты бесплатного уровня), Supabase Free (500 МБ БД, пауза проекта
  после 7 дней без запросов — аптайм-монитор с проверкой базы заодно не даёт ему уснуть).

## 8. Инциденты

1. Подтвердить: `/api/health`, Vercel → Logs (фильтр `level":"error`), Supabase → Logs.
2. Если виноват последний деплой — Instant Rollback (раздел 5), разбираться потом.
3. Модель недоступна/лимит: бот сам передаёт вопросы операторам; при долгой аварии сменить
   `LLM_FAST_MODEL`/`LLM_MODEL` на доступную модель и Redeploy.
4. Утечка данных: по закону РА — немедленно сообщить в Агентство по защите персональных данных
   и полицию, опубликовать уведомление, известить затронутые компании (см. `/legal/privacy`, §8).
   Сменить скомпрометированные ключи (Supabase, Google, Telegram, банк), выгрузить логи.
5. После — короткий разбор: что случилось, почему, что меняем.

## 9. Запросы по персональным данным

Письмо на `privacyEmail` из `brand.js`. Найти данные посетителя: SQL Editor,
`conversations` (`customer_name`, `customer_contact`, `widget_key`) + `conversation_messages`
+ `chat_log` (`conversation_id`). Удаление: `delete from public.conversations where id = '<id>';`
(сообщения удаляются каскадом) и `delete from public.chat_log where conversation_id = '<widget_key>';`.
Если запрос пришёл от посетителя напрямую — согласовать с компанией (она оператор этих данных).
Ответ — в срок, установленный законом (уточнить у юриста, см. `docs/LEGAL-REVIEW.md`).
