# Zelqen Referral Bot

Telegram referral rewards bot for the **@zelqencore** channel.

## Current deployment

The production handler is a Supabase Edge Function using Telegram webhooks:

- Supabase project: `zelqen-referral-bot`
- Function: `zelqen-referral-bot`
- Function URL: `https://mkepwblmjlmzuhzqljro.supabase.co/functions/v1/zelqen-referral-bot`
- Channel: `@zelqencore`
- Reward: `200 UZS` for a verified new channel member

The original `bot.py` polling implementation is retained as a reference/alternative. Do not run polling and webhook simultaneously for the same bot token.

## Features

- Personal Telegram deep links: `?start=<inviter_telegram_id>`
- Membership verification through Telegram `getChatMember`
- New-member events through `chat_member` webhook updates
- 200 UZS reward per verified new member
- Unique invited-user constraint and atomic database crediting
- Self-referral prevention
- Referral statistics and balance
- Payout requests and admin review

## Supabase setup

The database schema and atomic operations are tracked in `supabase/migrations/`. They are already applied to the production Supabase project.

The Edge Function source is in `supabase/functions/zelqen-referral-bot/index.ts`.

### Required Edge Function secrets

Open [Supabase Function Secrets](https://supabase.com/dashboard/project/mkepwblmjlmzuhzqljro/functions/secrets) and add:

- `BOT_TOKEN`: token from BotFather for @Zelqencorerefbot. Never commit it.
- `WEBHOOK_SECRET`: generate a random 32+ character secret using letters, digits, underscore or hyphen. Keep it private.
- `ADMIN_IDS`: comma-separated numeric Telegram user IDs allowed to review payouts. Initially it can be empty; use `/myid` in the bot to find your ID, then add it here.

Optional settings:

- `CHANNEL_USERNAME`: `@zelqencore` (default)
- `REWARD_UZS`: `200` (default)
- `MIN_PAYOUT_UZS`: `200` (default)

Supabase injects `SUPABASE_URL` and the server-side service-role/secret API key into Edge Functions. Never expose those values to Telegram users or commit them to GitHub.

### Configure the Telegram webhook

1. Add the bot as an administrator of `@zelqencore`. The bot must be able to receive member updates and check channel membership.
2. In the Supabase Dashboard, open Edge Functions → `zelqen-referral-bot` → Test.
3. Send a **POST** request to the function URL with query string `?action=setup`.
4. Add request header `x-setup-secret` with the exact same value as `WEBHOOK_SECRET`.
5. The function calls Telegram `setWebhook` and subscribes to `message`, `callback_query`, and `chat_member` updates.

The setup endpoint is protected by the webhook secret. Normal Telegram updates must include Telegram's `X-Telegram-Bot-Api-Secret-Token` header, which Telegram sets after webhook registration.

Health check:

```text
GET https://mkepwblmjlmzuhzqljro.supabase.co/functions/v1/zelqen-referral-bot
```

It reports whether the required secrets are present, but never returns their values.

## Commands

User commands:

- `/start` — register and show the referral menu
- `/stats` — referrals and balance
- `/withdraw` — create a payout request
- `/myid` — show your Telegram numeric ID
- `/help` — help

Admin commands (only IDs in `ADMIN_IDS`):

- `/payouts` — list pending payout requests
- `/paid REQUEST_ID` — mark a request as paid
- `/reject REQUEST_ID` — reject a request and return the balance

## Reward verification and anti-abuse

A referral is credited only if all of these are true:

1. The invited account opens a personal referral link.
2. Before attribution, the bot checks that the account is not currently a member of `@zelqencore`.
3. Telegram sends a new-member `chat_member` update after referral attribution.
4. A fresh `getChatMember` check confirms the account is still a member.
5. The database confirms the join timestamp is after referral attribution.
6. The unique `invited_id` constraint and atomic database function prevent a second credit for the same Telegram account.

Telegram does not provide historical membership records to bots. Therefore the bot cannot prove that an account which had left the channel before referral attribution was never a member in the past. It does reject users who are already members when they open a referral link.

## Local polling alternative

The original Python implementation can be run with `python bot.py` after installing `requirements.txt` and configuring `BOT_TOKEN` and `DATABASE_URL`. Do not enable polling while the webhook is active for the same token.
