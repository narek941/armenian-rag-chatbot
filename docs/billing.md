# Биллинг: жизненный цикл, лимиты, автопродление

Миграция: `supabase/migrations/20261218_009_billing_lifecycle.sql` (после `20261212_signup_billing.sql`).
Код: `src/saas/billing.ts` (лимиты, ежедневный прогон, уведомления), `src/saas/ameria.ts`
(привязка карты), `src/vercel/billing.ts` (API и cron), `src/saas/turn.ts` (проверка перед ответом бота).

## Состояния подписки

```
trialing ──(конец триала)──▶ past_due, grace 3 дня ──(grace истёк)──▶ suspended
active   ──(период кончился, не продлён)──▶ past_due, grace 7 дней ──▶ suspended
любое    ──(оплата подтверждена / platform_activate)──▶ active, grace и блокировка снимаются
```

- **suspended**: данные не удаляются; бот не отвечает с помощью AI, каждое сообщение клиента
  получает вежливый ответ «сотрудник скоро ответит» + телефон компании и уходит операторам
  в «Диалоги» с уведомлением в Telegram. Клиент компании не видит слов «не оплачено».
- Компании с `active` без даты окончания (демо, пилоты) не трогаются никогда и не имеют лимита сообщений.
- Сроки меняются env: `BILLING_TRIAL_GRACE_DAYS` (3), `BILLING_GRACE_DAYS` (7),
  `BILLING_INVOICE_DAYS` (7), `BILLING_MAX_RETRIES` (3).

## Лимиты тарифов

| Тариф | Цена | Ответов бота в месяц |
|---|---|---|
| Start | 9 900 ֏ | 1 000 |
| Business | 24 900 ֏ | 5 000 |
| Pro | 59 900 ֏ | 20 000 |

`billing_gate()` вызывается перед каждым ответом (сайт, WhatsApp, тест): считает сообщение в
`usage_monthly` (календарный месяц UTC). На 80% и при исчерпании — уведомление владельцу (один раз
в месяц). Сверх лимита сообщения не теряются: они идут операторам как хэнд-офф, а в
`blocked_messages` копится «упущенный спрос» — аргумент для перехода на тариф выше.
Если `BILLING_SECRET` не задан или база недоступна — бот отвечает как раньше (fail-open).

## Продление

**Картой с автопродлением.** При оплате картой владелец ставит галочку «списывать каждый месяц».
Тогда `InitPayment` уходит с `CardHolderID`, банк сохраняет карту. Cron за сутки до конца периода
создаёт заказ и вызывает `MakeBindingPayment` (PaymentType 6). Ответ проверяется так же строго,
как обычный платёж (`verifyPaid`: код 00, сумма, валюта, номер заказа). Если банк просит 3-D Secure
или отказывает — заказ `failed`, владелец получает уведомление, повтор через сутки, максимум 3
попытки, потом — счёт. Отключение автопродления в `/billing/<slug>` вызывает `DeactivateBinding`.

> Привязка карт у Ameriabank включается **только по заявке**: директор подаёт заявление через
> интернет/мобильный банкинг, банк одобряет. До этого держите `AMERIA_BINDING` пустым: галочка
> не показывается, автосписаний нет, продление идёт счетами.

**Счётом.** Без автопродления за 7 дней до конца периода cron создаёт заказ-счёт
(`billing_orders.renewal = true`, method `invoice`) и шлёт номер, сумму и реквизиты
(`INVOICE_DETAILS`). После перевода: `select public.platform_invoice_paid(<номер>);`.

## Уведомления

Таблица `billing_events` — очередь (каждое событие один раз): `trial_ending`, `trial_ended`,
`renew_invoice`, `renew_soon`, `renewed`, `renew_failed`, `past_due`, `suspended`, `limit_80`,
`limit_100`. Получатели — привязанные Telegram-чаты операторов компании и email владельцев/админов
(Resend). Событие, которое не удалось отправить ни в один канал, повторяется до 3 дней.

## Cron

Vercel cron `0 6 * * *` (10:00 по Еревану) → `/api/billing-cron` → `/api/billing?cron=1`.
Vercel сам добавляет `Authorization: Bearer $CRON_SECRET`. Ручной запуск:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://<домен>/api/billing-cron
```

## Команды оператора платформы (SQL Editor)

```sql
select public.platform_invoice_paid(123);              -- счёт оплачен переводом
select public.platform_activate('acme', 'business', 1); -- включить тариф вручную
select public.platform_extend_trial('acme', 7);         -- продлить триал (снимает блокировку)
select * from public.usage_monthly order by month desc; -- расход по компаниям
select * from public.billing_events order by id desc limit 50;
```

## Проверка

- `npm test` — unit-тесты (`test/billing-lifecycle.test.ts`).
- `test/sql/billing-lifecycle.sql` — сценарии на чистом Postgres со всеми миграциями
  (триал → grace → блокировка → оплата, лимит 80/100%, счёт, автопродление, отказ карты,
  пилоты). Запуск описан в `test/sql/README.md`.
