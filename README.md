# Zelqen Referral Bot

Telegram referral bot for the @zelqencore channel.

## Features
- Personal referral links
- New channel-member verification using Telegram `chat_member` updates
- 200 UZS reward per verified new member
- Duplicate and self-referral protection
- Balance, referral statistics and payout requests
- Admin payout review commands

## Requirements
- Python 3.11+
- Telegram bot token
- PostgreSQL database
- Bot must be an administrator in @zelqencore with permission to manage chat members.
- Enable member updates by running the bot with polling (already configured in this project).

## Environment variables
Set these in Railway Variables (do not commit real secrets):
- `BOT_TOKEN`: token from BotFather
- `CHANNEL_USERNAME`: default `@zelqencore`
- `REWARD_UZS`: default `200`
- `ADMIN_IDS`: comma-separated Telegram numeric user IDs
- `DATABASE_URL`: Railway PostgreSQL connection URL

## Run locally
```bash
python -m pip install -r requirements.txt
python bot.py
```

## User commands
- `/start` — create personal referral link
- `/stats` — referrals and balance
- `/withdraw` — request payout
- `/help` — help

## Admin commands
- `/payouts` — list pending payout requests
- `/paid REQUEST_ID` — mark a payout as paid
- `/reject REQUEST_ID` — reject a payout request

## Important verification rule
A referral is credited only when the bot receives a channel membership update showing that the referred user newly joined after starting with a referral link, and a follow-up Telegram membership check confirms they are still a member. A manual membership check alone is not treated as proof of a new join.
