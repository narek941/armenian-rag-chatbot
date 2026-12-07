# armenian-rag-chatbot

Чат-бот поддержки для армянского бизнеса: **Chatwoot** (виджет, inbox, каналы) + **собственный RAG-сервис** на TypeScript.
Всё работает локально: Postgres + pgvector, эмбеддинги BGE-M3 и модель Gemma 4 через Ollama. Никаких внешних API.

```
Клиент ──► виджет Chatwoot ──► Agent Bot webhook ──► RAG-сервис (этот репозиторий, :8787)
                                                         │  1. эмбеддинг вопроса (bge-m3, Ollama)
                                                         │  2. поиск в Postgres/pgvector (Q&A + цены)
                                                         │  3. ничего похожего? → «не знаю» + оператор
                                                         │  4. Gemma 4 отвечает ТОЛЬКО по найденному
                                                         │  5. проверка: каждое число есть в базе
                                                         ▼
                              ответ + «Աղբյուր՝ …» ──► Chatwoot API  (или статус open → оператор)
```

**Цель первой недели:** вопрос на армянском в простом чате получает правильный ответ из базы. Для этого есть страница `http://localhost:8787` — Chatwoot для неё не нужен.

## Что внутри

| Путь | Что это |
|---|---|
| `src/rag/` | поиск, промпт, ответ, защита от выдуманных чисел, определение языка (hy / латиница / ru) |
| `src/llm/` | адаптеры моделей. Модель меняется одной строкой в `.env`; можно добавить vLLM или API |
| `src/chatwoot/` | webhook Agent Bot, ответ клиенту, передача оператору (`toggle_status → open`) + приватная заметка |
| `scripts/ingest.ts` | загрузка базы из CSV или Google Sheet |
| `scripts/eval.ts` | прогон контрольных вопросов и отчёт о точности |
| `data/` | демо-база: бухгалтерская компания «Hashvapah Pro» в Ереване (вымышленная) |
| `docker-compose.yml` | Postgres (pgvector) + Redis + Chatwoot Community Edition |

## Запуск на Mac

### 1. Поставить инструменты

- [Docker Desktop](https://www.docker.com/products/docker-desktop/) (или OrbStack)
- Node.js 20+: `brew install node`
- [Ollama](https://ollama.com/download) — **нативно, не в Docker** (в Docker на Mac нет доступа к GPU Apple)

```bash
ollama pull bge-m3          # эмбеддинги, ~1.2 GB
ollama pull gemma4:31b      # основная модель, ~20 GB, нужно 32+ GB RAM (лучше 64 GB)
```

На Mac с 16 GB возьмите для начала меньший вариант Gemma 4 со страницы [ollama.com/library/gemma4](https://ollama.com/library/gemma4) и поставьте его в `LLM_MODEL`. Качество армянского будет ниже, но конвейер проверить можно.

### 2. Поднять Postgres и Chatwoot

```bash
cp .env.docker.example .env.docker
# в .env.docker замените SECRET_KEY_BASE (openssl rand -hex 64) и пароли

docker compose up -d postgres redis
docker compose run --rm chatwoot bundle exec rails db:chatwoot_prepare   # один раз
docker compose up -d
```

Chatwoot: <http://localhost:3000> (первый вход создаёт администратора). База `rag` для бота создаётся автоматически.
Если на Mac уже запущен свой Postgres на порту 5432, остановите его (`brew services stop postgresql`) или поменяйте порт.

### 3. Запустить RAG-сервис

```bash
npm install
cp .env.example .env        # если меняли POSTGRES_PASSWORD, поправьте DATABASE_URL
npm run migrate             # создаёт таблицы
npm run ingest              # загружает data/kb.csv и data/prices.csv
npm run dev                 # http://localhost:8787
```

Откройте <http://localhost:8787> и спросите, например, «Քանիսի՞ն եք բացվում» или «Inchqan arzhe atamneri maqrumy?».
Из терминала: `npm run ask -- "Сколько стоит пломба?"` (покажет, что нашлось и с каким score).

### 4. Проверить качество

```bash
npm run eval -- --retrieval-only   # только поиск, без LLM, за секунды
npm run eval                       # полный прогон с Gemma
```

Отчёт сохраняется в `reports/`. Порог запуска из плана: **≥85% правильных и 0 опасных ответов** (неверный ответ или ответ там, где нужно было звать человека). Лишняя передача оператору безопасна, но стоит времени.

`MIN_SCORE` в `.env` — главный регулятор. Выше → бот чаще зовёт человека, ниже → чаще отвечает сам. Подбирайте его по `--retrieval-only`: смотрите на score правильных вопросов и вопросов «HANDOFF».

### 5. Подключить к Chatwoot

1. В Chatwoot: **Settings → Inboxes → Add Inbox → Website**. Это виджет для сайта.
2. Создайте бота: **Settings → Bots → Add Bot** (если пункта нет — Super Admin `http://localhost:3000/super_admin` → Agent Bots).
   Webhook URL: `http://host.docker.internal:8787/webhooks/chatwoot?secret=<WEBHOOK_SECRET из .env>`
3. Скопируйте access token бота в `CHATWOOT_BOT_TOKEN` в `.env` и перезапустите `npm run dev`.
4. **Settings → Inboxes → ваш inbox → Bot Configuration** → выберите бота.
5. Откройте виджет (в настройках inbox есть код и превью) и напишите вопрос.

Как это работает: новый разговор с ботом имеет статус *pending*. Бот отвечает, пока статус pending. Когда бот не знает ответ, он пишет клиенту «сейчас подключу сотрудника», оставляет оператору приватную заметку и ставит статус *open*: разговор появляется у операторов, бот замолкает.

## База знаний

Источник правды — таблица (Google Sheet или CSV). Строки, удалённые из таблицы, удаляются и из базы при следующем `ingest`.

**Вопросы-ответы** (`data/kb.csv`):

| Колонка | Пример |
|---|---|
| `id` | `hours` — постоянный, латиницей |
| `topic` | Ժամանակացույց |
| `question` | Ո՞րն է ձեր աշխատանքային ժամանակացույցը։ |
| `phrasings` | 3–10 вариантов через `\|`: армянский, армянский латиницей, русский |
| `answer` | единственный текст, на который бот может опираться |
| `source` | откуда факт (страница сайта, документ, сотрудник) — бот показывает его клиенту |
| `verified_at` | `2026-12-01` — когда человек последний раз проверил |

**Цены** — отдельная таблица (`data/prices.csv`): `id, item, aliases, price_amd, price_note, source, verified_at`. Пустой `price_amd` = «цена после консультации». Бот цитирует цену как есть и ничего не считает; ответ с числом, которого нет в базе, автоматически превращается в передачу оператору.

**Из Google Sheet:** два листа (Q&A и цены) с такими же колонками → *File → Share → Publish to web* → каждый лист как CSV → 

```bash
npm run ingest -- --kb "https://docs.google.com/.../pub?gid=0&output=csv" --prices "https://docs.google.com/.../pub?gid=123&output=csv"
```

(или пропишите `KB_CSV` и `PRICES_CSV` в `.env`).

**Контрольные вопросы** (`data/eval.csv`): `question, expected, must_contain, lang`. `expected` — id записи, `price:<id>` или `HANDOFF`. Добавляйте сюда реальные вопросы клиентов из таблицы `chat_log` — так набор дорастёт до 100 вопросов из плана.

## Тест через API (без Ollama)

Пока нет мощного Mac или GPU, те же открытые модели можно гонять через API. Никакого ChatGPT/Claude: Gemma 4 остаётся моделью ответа.

**Вариант A: Google AI Studio (бесплатный ключ, проще всего).** Ключ: <https://aistudio.google.com/apikey>. Gemma 4 31B для ответов, `gemini-embedding-001` для поиска (это не BGE-M3, поэтому score и `MIN_SCORE` будут другими).

**Вариант B: DeepInfra (оплата по факту, центы).** Ровно та же связка, что и локально: Gemma 4 + BGE-M3. Ключ: <https://deepinfra.com/dash/api_keys>.

Готовые блоки настроек для обоих вариантов есть в `.env.example`. Раскомментируйте нужный, вставьте ключ в `.env` (файл не попадает в git) и выполните:

```bash
npm run migrate -- --reset   # размерность эмбеддингов поменялась: пересоздать таблицы базы знаний
npm run ingest
npm run eval
```

Чтобы вернуться на Ollama, верните `LLM_PROVIDER=ollama`, `EMBED_PROVIDER=ollama`, `EMBED_DIM=1024` и повторите эти три команды.

## Чат на сайте (виджет)

Одна строка перед `</body>` на любом сайте:

```html
<script src="https://armenian-rag-chatbot.vercel.app/widget.js" defer></script>
```

Настройки атрибутами: `data-title`, `data-color="#0f766e"`, `data-greeting`, `data-api`. Демо-страница: <https://armenian-rag-chatbot.vercel.app> (название, цены и вопросы берутся из `data/*.csv`).

**Публичное демо (Vercel)** работает без Postgres: база из `data/*.csv` встраивается в функцию `/api/chat` и ищется в памяти (`src/vercel/chat.ts`, сборка `scripts/build-vercel.mjs`). Настройки — те же переменные, что в `.env`, в Vercel → Project → Settings → Environment Variables. Ограничение: 20 вопросов за 10 минут с одного IP (`RATE_LIMIT_PER_10MIN`), домены сайтов можно ограничить через `ALLOWED_ORIGINS`.

## Смена модели

```bash
LLM_MODEL=gemma4:31b    # любая модель из `ollama list`
```

Другой движок (vLLM, API) — новый класс с интерфейсом `LlmAdapter` в `src/llm/` и строка в `src/llm/index.ts`.
Если меняете модель эмбеддингов на модель с другой размерностью, поменяйте `EMBED_DIM` и пересоздайте таблицы (`DROP TABLE kb_phrasings, prices; npm run migrate && npm run ingest`).

## Разработка без Ollama

```bash
LLM_PROVIDER=fake EMBED_PROVIDER=fake EMBED_DIM=256 MIN_SCORE=0.35 npm run migrate   # и далее ingest / dev
npm test
```

Fake-адаптеры проверяют только «трубы» (база, webhook, передача оператору), не качество.

## Лицензии

- Chatwoot: используется образ `chatwoot/chatwoot:latest-ce` — его собирает сам Chatwoot **без папки `enterprise/`**, то есть только MIT-ядро. Для продакшена закрепите конкретную версию `vX.Y.Z-ce`.
- Gemma 4 — Apache 2.0. BGE-M3 — MIT.
