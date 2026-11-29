import logging
import os
from datetime import datetime, timezone

import asyncpg
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ChatMemberStatus
from telegram.ext import (
    Application,
    ChatMemberHandler,
    CommandHandler,
    ContextTypes,
    CallbackQueryHandler,
)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("zelqen-referral")

BOT_TOKEN = os.environ["BOT_TOKEN"]
CHANNEL = os.getenv("CHANNEL_USERNAME", "@zelqencore")
REWARD = int(os.getenv("REWARD_UZS", "200"))
ADMIN_IDS = {
    int(value.strip())
    for value in os.getenv("ADMIN_IDS", "").split(",")
    if value.strip().isdigit()
}
DATABASE_URL = os.environ["DATABASE_URL"]

pool: asyncpg.Pool | None = None


async def init_db() -> None:
    global pool
    pool = await asyncpg.create_pool(DATABASE_URL, min_size=1, max_size=5)
    async with pool.acquire() as conn:
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS users (
                telegram_id BIGINT PRIMARY KEY,
                username TEXT,
                first_name TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                referred_by BIGINT REFERENCES users(telegram_id),
                referral_started_at TIMESTAMPTZ,
                joined_at TIMESTAMPTZ,
                balance BIGINT NOT NULL DEFAULT 0,
                referrals_count INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS referral_credits (
                id BIGSERIAL PRIMARY KEY,
                inviter_id BIGINT NOT NULL REFERENCES users(telegram_id),
                invited_id BIGINT NOT NULL UNIQUE REFERENCES users(telegram_id),
                amount BIGINT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS payout_requests (
                id BIGSERIAL PRIMARY KEY,
                user_id BIGINT NOT NULL REFERENCES users(telegram_id),
                amount BIGINT NOT NULL CHECK (amount > 0),
                status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'paid', 'rejected')),
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                processed_at TIMESTAMPTZ,
                processed_by BIGINT
            );
        """)
    log.info("Database initialized")


def is_member_status(status: str) -> bool:
    return status in (ChatMemberStatus.MEMBER, ChatMemberStatus.ADMINISTRATOR, ChatMemberStatus.CREATOR)


async def upsert_user(user, referred_by: int | None = None) -> None:
    assert pool is not None
    async with pool.acquire() as conn:
        await conn.execute("""
            INSERT INTO users (telegram_id, username, first_name)
            VALUES ($1, $2, $3)
            ON CONFLICT (telegram_id) DO UPDATE SET
                username = EXCLUDED.username,
                first_name = EXCLUDED.first_name
        """, user.id, user.username, user.first_name)

        if referred_by and referred_by != user.id:
            await conn.execute("""
                UPDATE users
                SET referred_by = $2, referral_started_at = NOW()
                WHERE telegram_id = $1
                  AND referred_by IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM referral_credits WHERE invited_id = $1
                  )
            """, user.id, referred_by)


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    if not user or not update.message:
        return

    referrer_id = None
    if context.args:
        try:
            referrer_id = int(context.args[0])
        except ValueError:
            referrer_id = None

    await upsert_user(user, referrer_id)

    me = await context.bot.get_me()
    link = f"https://t.me/{me.username}?start={user.id}"
    keyboard = InlineKeyboardMarkup([
        [InlineKeyboardButton("📢 Kanalga obuna bo‘lish", url=f"https://t.me/{CHANNEL.lstrip('@')}")],
        [InlineKeyboardButton("✅ Obunani tekshirish", callback_data="verify")],
        [InlineKeyboardButton("🔗 Taklif havolam", callback_data="my_link")],
        [InlineKeyboardButton("📊 Statistika va balans", callback_data="stats")],
    ])
    await update.message.reply_text(
        "Assalomu alaykum! Zelqen Core referral dasturiga xush kelibsiz.\n\n"
        f"Har bir tasdiqlangan yangi obuna uchun taklif qilgan foydalanuvchiga {REWARD:,} so‘m beriladi.\n"
        "Mukofot faqat bot qayd etgan yangi a’zolikdan keyin hisoblanadi.",
        reply_markup=keyboard,
    )


async def membership_update(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    change = update.chat_member
    if not change or change.chat.username != CHANNEL.lstrip("@"):
        return

    old_status = change.old_chat_member.status
    new_status = change.new_chat_member.status
    if old_status in (ChatMemberStatus.MEMBER, ChatMemberStatus.ADMINISTRATOR, ChatMemberStatus.CREATOR):
        return
    if not is_member_status(new_status):
        return

    joined_user = change.new_chat_member.user
    joined_at = change.date
    assert pool is not None

    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow("""
                SELECT referred_by, referral_started_at
                FROM users
                WHERE telegram_id = $1
                FOR UPDATE
            """, joined_user.id)

            if not row or not row["referred_by"] or not row["referral_started_at"]:
                return
            if joined_at < row["referral_started_at"]:
                return

            # Confirm the user is still a channel member before crediting.
            try:
                member = await context.bot.get_chat_member(change.chat.id, joined_user.id)
            except Exception:
                log.exception("Could not verify channel membership for %s", joined_user.id)
                return
            if not is_member_status(member.status):
                return

            inviter_id = row["referred_by"]
            inserted = await conn.fetchval("""
                INSERT INTO referral_credits (inviter_id, invited_id, amount)
                VALUES ($1, $2, $3)
                ON CONFLICT (invited_id) DO NOTHING
                RETURNING id
            """, inviter_id, joined_user.id, REWARD)

            if inserted:
                await conn.execute("""
                    UPDATE users
                    SET balance = balance + $2, referrals_count = referrals_count + 1
                    WHERE telegram_id = $1
                """, inviter_id, REWARD)
                await conn.execute("""
                    UPDATE users SET joined_at = $2 WHERE telegram_id = $1
                """, joined_user.id, joined_at)
                try:
                    await context.bot.send_message(
                        inviter_id,
                        f"🎉 Yangi taklifingiz tasdiqlandi! Balansingizga {REWARD:,} so‘m qo‘shildi.",
                    )
                except Exception:
                    log.info("Could not notify inviter %s", inviter_id)


async def verify_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    await query.answer()
    user_id = query.from_user.id
    try:
        member = await context.bot.get_chat_member(CHANNEL, user_id)
    except Exception:
        await query.message.reply_text(
            "Obunani tekshirib bo‘lmadi. Bot kanal administratori ekanini tekshiring."
        )
        return

    if is_member_status(member.status):
        await query.message.reply_text(
            "✅ Kanalga obunasiz. Agar referral orqali yangi qo‘shilgan bo‘lsangiz, "
            "Telegramning yangi a’zolik xabari kelgach mukofot hisoblanadi."
        )
    else:
        await query.message.reply_text("Avval @zelqencore kanaliga obuna bo‘ling.")


async def my_link_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    await query.answer()
    me = await context.bot.get_me()
    link = f"https://t.me/{me.username}?start={query.from_user.id}"
    await query.message.reply_text(f"🔗 Shaxsiy taklif havolangiz:\n{link}")


async def stats_text(user_id: int) -> str:
    assert pool is not None
    async with pool.acquire() as conn:
        row = await conn.fetchrow("""
            SELECT referrals_count, balance FROM users WHERE telegram_id = $1
        """, user_id)
    if not row:
        return "Avval /start buyrug‘ini yuboring."
    return (
        "📊 Sizning statistikangiz\n\n"
        f"👥 Tasdiqlangan takliflar: {row['referrals_count']} ta\n"
        f"💰 Balans: {row['balance']:,} so‘m"
    )


async def stats_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await update.message.reply_text(await stats_text(update.effective_user.id))


async def stats_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    await query.answer()
    await query.message.reply_text(await stats_text(query.from_user.id))


async def withdraw(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not update.message:
        return
    user_id = update.effective_user.id
    assert pool is not None
    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                "SELECT balance FROM users WHERE telegram_id = $1 FOR UPDATE", user_id
            )
            if not row or row["balance"] < REWARD:
                await update.message.reply_text(
                    f"Pul yechish uchun balans kamida {REWARD:,} so‘m bo‘lishi kerak."
                )
                return
            pending = await conn.fetchval("""
                SELECT EXISTS(
                    SELECT 1 FROM payout_requests
                    WHERE user_id = $1 AND status = 'pending'
                )
            """, user_id)
            if pending:
                await update.message.reply_text("Sizda ko‘rib chiqilayotgan to‘lov so‘rovi bor.")
                return
            amount = row["balance"]
            request_id = await conn.fetchval("""
                INSERT INTO payout_requests (user_id, amount)
                VALUES ($1, $2) RETURNING id
            """, user_id, amount)
            await conn.execute(
                "UPDATE users SET balance = balance - $2 WHERE telegram_id = $1",
                user_id, amount
            )
    await update.message.reply_text(
        f"✅ {amount:,} so‘m uchun so‘rov yuborildi. So‘rov raqami: #{request_id}"
    )


async def payouts(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if update.effective_user.id not in ADMIN_IDS:
        return
    assert pool is not None
    async with pool.acquire() as conn:
        rows = await conn.fetch("""
            SELECT id, user_id, amount, created_at FROM payout_requests
            WHERE status = 'pending' ORDER BY created_at
        """)
    if not rows:
        await update.message.reply_text("Kutilayotgan to‘lov so‘rovlari yo‘q.")
        return
    lines = ["📥 Kutilayotgan to‘lovlar:"]
    for row in rows:
        lines.append(
            f"#{row['id']} | user: {row['user_id']} | {row['amount']:,} so‘m"
        )
    lines.append("\nTasdiqlash: /paid ID\nRad etish: /reject ID")
    await update.message.reply_text("\n".join(lines))


async def process_payout(update: Update, context: ContextTypes.DEFAULT_TYPE, status: str) -> None:
    if update.effective_user.id not in ADMIN_IDS:
        return
    if not context.args or not context.args[0].isdigit():
        await update.message.reply_text("So‘rov ID raqamini kiriting. Masalan: /paid 12")
        return
    request_id = int(context.args[0])
    assert pool is not None
    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow("""
                SELECT id, user_id, amount FROM payout_requests
                WHERE id = $1 AND status = 'pending' FOR UPDATE
            """, request_id)
            if not row:
                await update.message.reply_text("Bunday kutilayotgan so‘rov topilmadi.")
                return
            await conn.execute("""
                UPDATE payout_requests
                SET status = $2, processed_at = NOW(), processed_by = $3
                WHERE id = $1
            """, request_id, status, update.effective_user.id)
            if status == "rejected":
                await conn.execute(
                    "UPDATE users SET balance = balance + $2 WHERE telegram_id = $1",
                    row["user_id"], row["amount"]
                )
    label = "to‘lov amalga oshirilgan deb belgilandi" if status == "paid" else "rad etildi, mablag‘ balansga qaytarildi"
    await update.message.reply_text(f"#{request_id} so‘rov {label}.")
    try:
        await context.bot.send_message(
            row["user_id"],
            f"To‘lov so‘rovingiz #{request_id}: {label}.",
        )
    except Exception:
        log.info("Could not notify payout user %s", row["user_id"])


async def paid(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await process_payout(update, context, "paid")


async def reject(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await process_payout(update, context, "rejected")


async def help_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await update.message.reply_text(
        "/start — botni boshlash\n"
        "/stats — statistika va balans\n"
        "/withdraw — to‘lov so‘rovi\n"
        "/help — yordam"
    )


async def post_init(application: Application) -> None:
    await init_db()
    try:
        chat = await application.bot.get_chat(CHANNEL)
        log.info("Connected to channel %s (%s)", chat.title, chat.id)
    except Exception:
        log.exception("Cannot access channel. Add the bot as channel administrator.")


async def post_shutdown(application: Application) -> None:
    global pool
    if pool:
        await pool.close()
        pool = None


def main() -> None:
    app = (
        Application.builder()
        .token(BOT_TOKEN)
        .post_init(post_init)
        .post_shutdown(post_shutdown)
        .build()
    )
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("stats", stats_command))
    app.add_handler(CommandHandler("withdraw", withdraw))
    app.add_handler(CommandHandler("help", help_command))
    app.add_handler(CommandHandler("payouts", payouts))
    app.add_handler(CommandHandler("paid", paid))
    app.add_handler(CommandHandler("reject", reject))
    app.add_handler(CallbackQueryHandler(verify_callback, pattern="^verify$"))
    app.add_handler(CallbackQueryHandler(my_link_callback, pattern="^my_link$"))
    app.add_handler(CallbackQueryHandler(stats_callback, pattern="^stats$"))
    app.add_handler(ChatMemberHandler(membership_update, ChatMemberHandler.CHAT_MEMBER))
    app.run_polling(allowed_updates=["message", "callback_query", "chat_member"])


if __name__ == "__main__":
    main()
