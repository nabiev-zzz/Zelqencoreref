import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.95.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
  (() => {
    try {
      return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default ?? "";
    } catch {
      return "";
    }
  })();

const BOT_TOKEN = Deno.env.get("BOT_TOKEN") ?? "";
const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET") ?? "";
const CHANNEL = (Deno.env.get("CHANNEL_USERNAME") ?? "@zelqencore").replace(/^@/, "");
const REWARD = Math.max(1, Number.parseInt(Deno.env.get("REWARD_UZS") ?? "200", 10) || 200);
const MIN_PAYOUT = Math.max(REWARD, Number.parseInt(Deno.env.get("MIN_PAYOUT_UZS") ?? String(REWARD), 10) || REWARD);
const ADMIN_IDS = new Set(
  (Deno.env.get("ADMIN_IDS") ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v)),
);

const db = SUPABASE_URL && SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;

type TgUser = { id: number; username?: string; first_name?: string };
type TgChat = { id: number; username?: string; type?: string };
type TgMessage = { message_id: number; chat: TgChat; from?: TgUser; text?: string };
type TgCallback = { id: string; from: TgUser; data?: string; message?: TgMessage };
type TgMember = { status: string; user: TgUser; is_member?: boolean };
type TgChatMemberUpdate = {
  chat: TgChat;
  date: number;
  old_chat_member: TgMember;
  new_chat_member: TgMember;
};
type TgUpdate = {
  message?: TgMessage;
  callback_query?: TgCallback;
  chat_member?: TgChatMemberUpdate;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function telegram<T>(method: string, body?: Record<string, unknown>): Promise<T> {
  if (!BOT_TOKEN) throw new Error("BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram API ${method} failed: ${result.description ?? response.status}`);
  }
  return result.result as T;
}

async function sendMessage(chatId: number | string, text: string, replyMarkup?: unknown): Promise<void> {
  await telegram("sendMessage", {
    chat_id: chatId,
    text,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    disable_web_page_preview: true,
  });
}

async function answerCallback(id: string, text?: string): Promise<void> {
  if (!id) return;
  try {
    await telegram("answerCallbackQuery", {
      callback_query_id: id,
      ...(text ? { text } : {}),
      show_alert: false,
    });
  } catch (error) {
    console.warn("Callback acknowledgement skipped:", error instanceof Error ? error.message : String(error));
  }
}

function isMember(member?: TgMember | null): boolean {
  if (!member) return false;
  return member.status === "member" ||
    member.status === "administrator" ||
    member.status === "creator" ||
    (member.status === "restricted" && member.is_member === true);
}

async function getChannelMember(userId: number): Promise<TgMember> {
  return await telegram<TgMember>("getChatMember", {
    chat_id: `@${CHANNEL}`,
    user_id: userId,
  });
}

async function botUsername(): Promise<string> {
  const me = await telegram<TgUser & { username: string }>("getMe");
  return me.username;
}

async function mainMenu(): Promise<unknown> {
  return {
    inline_keyboard: [
      [{ text: "📢 Kanalga obuna bo‘lish", url: `https://t.me/${CHANNEL}` }],
      [{ text: "✅ Obunani tekshirish", callback_data: "verify" }],
      [{ text: "🔗 Taklif havolam", callback_data: "my_link" }],
      [{ text: "📊 Statistika va balans", callback_data: "stats" }],
      [{ text: "💸 Pul yechish", callback_data: "withdraw" }],
    ],
  };
}

async function configureTelegramMenu(chatId: number): Promise<void> {
  await telegram("setMyCommands", {
    commands: [
      { command: "start", description: "Botni boshlash" },
      { command: "stats", description: "Statistika va balans" },
      { command: "withdraw", description: "Pul yechish" },
      { command: "help", description: "Yordam" },
    ],
  });
  await telegram("setChatMenuButton", {
    menu_button: { type: "commands" },
  });
  await telegram("setChatMenuButton", {
    chat_id: chatId,
    menu_button: { type: "commands" },
  });
}

async function handleStart(message: TgMessage, args: string): Promise<void> {
  const user = message.from;
  if (!user) return;

  // Telegram chatidagi to‘rt kvadratli Menu tugmasini buyruqlar menyusiga sozlaymiz.
  try {
    await configureTelegramMenu(message.chat.id);
  } catch (error) {
    console.error("Telegram menu configuration failed", error);
  }

  const { error: upsertError } = await db!.from("users").upsert(
    {
      telegram_id: user.id,
      username: user.username ?? null,
      first_name: user.first_name ?? null,
    },
    { onConflict: "telegram_id" },
  );
  if (upsertError) throw upsertError;

  const referrerId = /^\d{1,20}$/.test(args.trim()) ? Number(args.trim()) : null;
  if (referrerId && referrerId !== user.id) {
    const { data: referrer } = await db!
      .from("users")
      .select("telegram_id")
      .eq("telegram_id", referrerId)
      .maybeSingle();

    if (referrer) {
      let alreadyMember = false;
      try {
        alreadyMember = isMember(await getChannelMember(user.id));
      } catch (error) {
        console.error("Membership pre-check failed", error);
        await sendMessage(message.chat.id, "Obunani tekshirishda vaqtinchalik xatolik. Birozdan keyin /start ni qayta yuboring.");
        return;
      }

      if (!alreadyMember) {
        const { error } = await db!
          .from("users")
          .update({
            referred_by: referrerId,
            referral_started_at: new Date().toISOString(),
          })
          .eq("telegram_id", user.id)
          .is("referred_by", null);
        if (error) throw error;
      }
    }
  }

  await sendMessage(
    message.chat.id,
    "Assalomu alaykum! Zelqen Core referral dasturiga xush kelibsiz.\n\n" +
      `Har bir tasdiqlangan yangi obuna uchun taklif qilgan foydalanuvchiga ${REWARD.toLocaleString("en-US")} so‘m beriladi.\n` +
      "Mukofot faqat bot qayd etgan yangi a’zolikdan keyin hisoblanadi.",
    await mainMenu(),
  );
}

async function statsText(userId: number): Promise<string> {
  const { data, error } = await db!
    .from("users")
    .select("referrals_count,balance")
    .eq("telegram_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return "Avval /start buyrug‘ini yuboring.";
  return "📊 Sizning statistikangiz\n\n" +
    `👥 Tasdiqlangan takliflar: ${data.referrals_count} ta\n` +
    `💰 Balans: ${Number(data.balance).toLocaleString("en-US")} so‘m`;
}

async function handleWithdraw(chatId: number, userId: number): Promise<void> {
  const { data: user, error } = await db!.from("users").select("balance").eq("telegram_id", userId).maybeSingle();
  if (error) throw error;
  if (!user) {
    await sendMessage(chatId, "Avval /start buyrug‘ini yuboring.");
    return;
  }
  if (Number(user.balance) < MIN_PAYOUT) {
    await sendMessage(chatId, `Pul yechish uchun balansingiz kamida ${MIN_PAYOUT.toLocaleString("en-US")} so‘m bo‘lishi kerak. Joriy balans: ${Number(user.balance).toLocaleString("en-US")} so‘m.`);
    return;
  }
  const { error: sessionError } = await db!.from("payout_card_sessions").upsert({
    user_id: userId, chat_id: chatId, step: "card", card_number: null,
    created_at: new Date().toISOString(), completed_at: null, payout_request_id: null,
  }, { onConflict: "user_id" });
  if (sessionError) throw sessionError;
  await sendMessage(chatId, "💳 Pul qabul qiladigan karta raqamingizni kiriting (12–19 ta raqam).");
}

async function handlePayoutInput(message: TgMessage): Promise<boolean> {
  if (!message.from || !message.text || message.text.trim().startsWith("/")) return false;
  const { data: session, error } = await db!.from("payout_card_sessions")
    .select("user_id,chat_id,step,card_number")
    .eq("user_id", message.from.id).maybeSingle();
  if (error) throw error;
  if (!session) return false;
  const value = message.text.replace(/[\s-]/g, "");
  if (session.step === "card") {
    if (!/^\d{12,19}$/.test(value)) {
      await sendMessage(message.chat.id, "❌ Karta raqami noto‘g‘ri. Faqat 12–19 ta raqam kiriting.");
      return true;
    }
    const { error: updateError } = await db!.from("payout_card_sessions")
      .update({ card_number: value, step: "amount" }).eq("user_id", message.from.id);
    if (updateError) throw updateError;
    await sendMessage(message.chat.id, "💰 Qancha pul yechmoqchisiz? Summani so‘mda kiriting. Masalan: 10000");
    return true;
  }
  if (session.step === "amount") {
    if (!/^\d+$/.test(value)) {
      await sendMessage(message.chat.id, "❌ Summani faqat raqam bilan kiriting. Masalan: 10000");
      return true;
    }
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < MIN_PAYOUT) {
      await sendMessage(message.chat.id, `❌ Minimal yechish summasi ${MIN_PAYOUT.toLocaleString("en-US")} so‘m.`);
      return true;
    }
    const { data: user, error: userError } = await db!.from("users")
      .select("balance,first_name,username").eq("telegram_id", message.from.id).maybeSingle();
    if (userError) throw userError;
    if (!user || Number(user.balance) < amount) {
      await sendMessage(message.chat.id, `❌ Balansingizda yetarli mablag‘ yo‘q. Joriy balans: ${Number(user?.balance ?? 0).toLocaleString("en-US")} so‘m.`);
      return true;
    }
    const { data: requestIdData, error: rpcError } = await db!.rpc("create_payout_request", {
      p_user_id: message.from.id, p_min_amount: MIN_PAYOUT,
      p_card_number: session.card_number, p_amount: amount,
    });
    if (rpcError) throw rpcError;
    const requestId = Number(requestIdData);
    if (requestId === -1) {
      await sendMessage(message.chat.id, "Sizda allaqachon ko‘rib chiqilayotgan to‘lov so‘rovi bor.");
      await db!.from("payout_card_sessions").delete().eq("user_id", message.from.id);
      return true;
    }
    if (requestId === 0) {
      await sendMessage(message.chat.id, "❌ Balans yetarli emas yoki so‘rov summasi minimal talabdan kam.");
      return true;
    }
    const { error: finishError } = await db!.from("payout_card_sessions")
      .update({ step: "done", completed_at: new Date().toISOString(), payout_request_id: requestId })
      .eq("user_id", message.from.id);
    if (finishError) throw finishError;
    const name = [user.first_name ?? "", user.username ? "@" + user.username : ""].filter(Boolean).join(" ");
    const adminMarkup = { inline_keyboard: [[
      { text: "✅ To‘landi", callback_data: `payout_paid:${requestId}` },
      { text: "❌ Rad etish", callback_data: `payout_reject:${requestId}` },
    ]] };
    // Karta raqami maxfiy: uni ommaviy kanalga emas, faqat adminlarning botdagi shaxsiy chatiga yuboramiz.
    for (const adminId of ADMIN_IDS) {
      try {
        await sendMessage(Number(adminId),
          `🔐 MAXFIY TO‘LOV MA’LUMOTI #${requestId}\n\n👤 Foydalanuvchi: ${name || "Noma’lum"}\n🆔 Telegram ID: ${message.from.id}\n💳 Karta: ${session.card_number}\n💰 Summa: ${amount.toLocaleString("en-US")} so‘m`,
          adminMarkup,
        );
      } catch (error) {
        console.error("Admin payout DM failed:", adminId, error);
      }
    }
    // Ommaviy kanalga karta raqami va Telegram ID chiqarilmaydi.
    await sendMessage("@zelqencoretolov",
      `💸 YANGI PUL YECHISH SO‘ROVI #${requestId}\n\n💰 Summa: ${amount.toLocaleString("en-US")} so‘m\n🔒 Karta ma’lumoti adminga shaxsiy yuborildi.`,
      adminMarkup,
    );
    await sendMessage(message.chat.id, `✅ ${amount.toLocaleString("en-US")} so‘m uchun so‘rovingiz qabul qilindi. Admin tekshiruvidan so‘ng to‘lov amalga oshiriladi.`);
    return true;
  }
  return false;
}

async function listPayouts(chatId: number): Promise<void> {
  const { data, error } = await db!
    .from("payout_requests")
    .select("id,user_id,amount,card_number,created_at")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(30);
  if (error) throw error;
  if (!data?.length) {
    await sendMessage(chatId, "Kutilayotgan to‘lov so‘rovlari yo‘q.");
    return;
  }
  const lines = ["📥 Kutilayotgan to‘lovlar:"];
  for (const row of data) {
    lines.push(`#${row.id} | user: ${row.user_id} | ${Number(row.amount).toLocaleString("en-US")} so‘m | karta: ${row.card_number ?? "eski so‘rovda yo‘q"}`);
  }
  lines.push("\nTasdiqlash: /paid ID\nRad etish: /reject ID");
  await sendMessage(chatId, lines.join("\n"));
}

async function processPayout(chatId: number, adminId: number, requestIdText: string, status: "paid" | "rejected"): Promise<void> {
  if (!/^\d+$/.test(requestIdText)) {
    await sendMessage(chatId, "So‘rov ID raqamini kiriting. Masalan: /paid 12");
    return;
  }
  const { data, error } = await db!.rpc("process_payout_request", {
    p_request_id: Number(requestIdText),
    p_status: status,
    p_admin_id: adminId,
  });
  if (error) throw error;
  if (!data) {
    await sendMessage(chatId, "Bunday kutilayotgan so‘rov topilmadi.");
    return;
  }
  const label = status === "paid"
    ? "to‘lov amalga oshirilgan deb belgilandi"
    : "rad etildi, mablag‘ balansga qaytarildi";
  await sendMessage(chatId, `#${data.id} so‘rov ${label}.`);
  try {
    await sendMessage(Number(data.user_id), `To‘lov so‘rovingiz #${data.id}: ${label}.`);
  } catch (error) {
    console.error("Payout notification failed", error);
  }
}

async function handleMessage(message: TgMessage): Promise<void> {
  if (!message.from || !message.text) return;
  const text = message.text.trim();
  const [commandWithBot, ...args] = text.split(/\s+/);
  const command = commandWithBot.split("@")[0].toLowerCase();
  const arg = args[0] ?? "";
  const userId = message.from.id;

  if (await handlePayoutInput(message)) return;

  // Eski Reply Keyboard tugmalari yuboradigan matnlarni ham taniymiz.
  const menuText = text.toLocaleLowerCase("uz").trim();
  const menuActions: Record<string, string> = {
    "taklif havolam": "my_link",
    "statistika": "stats",
    "statistika va balans": "stats",
    "balansim": "stats",
    "pul yechish": "withdraw",
    "qo‘llanma": "help",
    "qo'llanma": "help",
    "yordam": "help",
  };
  const menuAction = menuActions[menuText] ?? Object.entries(menuActions).find(([label]) => menuText.endsWith(label))?.[1];
  if (menuAction) {
    if (menuAction === "help") {
      return await sendMessage(message.chat.id,
        "📖 ZELQEN CORE — QO‘LLANMA\\n\\n" +
        "👥 Taklif havolam — shaxsiy havolangizni oling va do‘stlaringizga yuboring.\\n" +
        "📊 Statistika — tasdiqlangan takliflar va balansni ko‘ring.\\n" +
        "💰 Balansim — joriy mablag‘ingizni ko‘ring.\\n" +
        "💸 Pul yechish — balansingiz belgilangan minimumga yetganda so‘rov yuboring.\\n\\n" +
        "Har bir tasdiqlangan yangi obuna uchun " + REWARD.toLocaleString("en-US") + " so‘m beriladi. " +
        "Pul yechish minimumi: " + MIN_PAYOUT.toLocaleString("en-US") + " so‘m.");
    }
    return await handleCallback({ id: "", from: message.from, data: menuAction, message });
  }

  if (command === "/start") return await handleStart(message, arg);
  if (command === "/help") {
    return await sendMessage(message.chat.id,
      "/start — botni boshlash\n/stats — statistika va balans\n/withdraw — pul yechish\n/myid — Telegram ID\n/help — yordam");
  }
  if (command === "/myid") return await sendMessage(message.chat.id, `Sizning Telegram ID: ${userId}`);
  if (command === "/stats") return await sendMessage(message.chat.id, await statsText(userId));
  if (command === "/withdraw") return await handleWithdraw(message.chat.id, userId);

  if (command === "/payouts" || command === "/paid" || command === "/reject") {
    if (!ADMIN_IDS.has(String(userId))) return;
    if (command === "/payouts") return await listPayouts(message.chat.id);
    return await processPayout(
      message.chat.id,
      userId,
      arg,
      command === "/paid" ? "paid" : "rejected",
    );
  }
}

async function handleCallback(callback: TgCallback): Promise<void> {
  if (!callback.message) {
    await answerCallback(callback.id);
    return;
  }
  const userId = callback.from.id;
  const chatId = callback.message.chat.id;
  const action = callback.data ?? "";

  const payoutAction = action.match(/^payout_(paid|reject):(\\d+)$/);
  if (payoutAction) {
    if (!ADMIN_IDS.has(String(userId))) {
      await answerCallback(callback.id, "Bu amal faqat admin uchun.");
      return;
    }
    await answerCallback(callback.id);
    await processPayout(chatId, userId, payoutAction[2], payoutAction[1] === "paid" ? "paid" : "rejected");
    return;
  }

  if (action === "verify") {
    await answerCallback(callback.id);
    try {
      const member = await getChannelMember(userId);
      await sendMessage(chatId, isMember(member)
        ? "✅ Kanalga obunasiz. Yangi qo‘shilgan bo‘lsangiz, Telegram a’zolik xabari kelgach mukofot hisoblanadi."
        : "Avval @zelqencore kanaliga obuna bo‘ling, so‘ng qayta tekshiring.");
    } catch (error) {
      console.error("Verify membership failed", error);
      await sendMessage(chatId, "Obunani tekshirib bo‘lmadi. Bot kanal administratori ekanini tekshiring.");
    }
    return;
  }

  if (action === "my_link") {
    await answerCallback(callback.id);
    const username = await botUsername();
    const referralLink = `https://t.me/${username}?start=${userId}`;
    const shareText =
      "🎁 ZELQEN CORE’ga qo‘shiling!\n\n" +
      "👥 Do‘stlaringizni taklif qiling va mukofot oling.\n" +
      "💰 Har bir tasdiqlangan yangi obuna uchun 200 so‘m.\n" +
      "💳 Pul yechish minimumi: 10 000 so‘m.\n\n" +
      "📌 Mukofot do‘stingiz shaxsiy havolangiz orqali botga kirib, @zelqencore kanaliga yangi obuna bo‘lib, obunasi tasdiqlangandan keyin beriladi.\n\n" +
      "🔗 Mening taklif havolam:";
    const shareUrl = "https://t.me/share/url?url=" + encodeURIComponent(referralLink) +
      "&text=" + encodeURIComponent(shareText);
    await sendMessage(chatId, "🔗 Taklif havolangiz:\n" + referralLink, {
      inline_keyboard: [[
        { text: "📋 Nusxalash", copy_text: { text: referralLink } },
        { text: "📤 Uzatish", url: shareUrl },
      ]],
    });
    return;
  }
  if (action === "stats") {
    await answerCallback(callback.id);
    await sendMessage(chatId, await statsText(userId));
    return;
  }

  if (action === "withdraw") {
    await answerCallback(callback.id);
    await handleWithdraw(chatId, userId);
    return;
  }

  await answerCallback(callback.id);
}

async function handleMembershipUpdate(change: TgChatMemberUpdate): Promise<void> {
  if (change.chat.username !== CHANNEL) return;
  if (isMember(change.old_chat_member) || !isMember(change.new_chat_member)) return;

  const invited = change.new_chat_member.user;
  let currentMember: TgMember;
  try {
    currentMember = await getChannelMember(invited.id);
  } catch (error) {
    console.error("Current membership confirmation failed", error);
    return;
  }
  if (!isMember(currentMember)) return;

  const { data: user, error } = await db!
    .from("users")
    .select("referred_by,referral_started_at")
    .eq("telegram_id", invited.id)
    .maybeSingle();
  if (error) throw error;
  if (!user?.referred_by || !user.referral_started_at) return;

  const joinedAt = new Date(change.date * 1000);
  if (joinedAt.getTime() < new Date(user.referral_started_at).getTime()) return;

  const { data: credited, error: creditError } = await db!.rpc("credit_referral", {
    p_inviter_id: user.referred_by,
    p_invited_id: invited.id,
    p_amount: REWARD,
    p_joined_at: joinedAt.toISOString(),
  });
  if (creditError) throw creditError;

  if (credited) {
    try {
      await sendMessage(
        Number(user.referred_by),
        `🎉 Yangi taklifingiz tasdiqlandi! Balansingizga ${REWARD.toLocaleString("en-US")} so‘m qo‘shildi.`,
      );
    } catch (error) {
      console.error("Inviter notification failed", error);
    }
  }
}

async function setTelegramWebhook(): Promise<Response> {
  const endpoint = `${SUPABASE_URL}/functions/v1/zelqen-referral-bot`;
  const me = await telegram<TgUser & { username: string }>("getMe");
  const result = await telegram<boolean>("setWebhook", {
    url: endpoint,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query", "chat_member"],
    drop_pending_updates: false,
    max_connections: 40,
  });
  const info = await telegram<{ url: string; pending_update_count: number }>("getWebhookInfo");
  return json({ ok: Boolean(result), bot_username: me.username, webhook: info });
}

Deno.serve(async (req: Request) => {
  if (req.method === "GET") {
    return json({
      ok: true,
      service: "zelqen-referral-bot",
      configured: Boolean(BOT_TOKEN && WEBHOOK_SECRET && db),
    });
  }

  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!BOT_TOKEN || !WEBHOOK_SECRET || !db) {
    return json({ error: "Function secrets are not configured" }, 503);
  }

  const url = new URL(req.url);
  if (url.searchParams.get("action") === "setup") {
    if (req.headers.get("x-setup-secret") !== WEBHOOK_SECRET) {
      return json({ error: "Unauthorized" }, 401);
    }
    try {
      return await setTelegramWebhook();
    } catch (error) {
      console.error("Webhook setup failed", error);
      return json({ error: "Could not configure Telegram webhook" }, 502);
    }
  }

  if (req.headers.get("x-telegram-bot-api-secret-token") !== WEBHOOK_SECRET) {
    return json({ error: "Unauthorized" }, 401);
  }

  let update: TgUpdate;
  try {
    update = await req.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  try {
    if (update.message) await handleMessage(update.message);
    if (update.callback_query) await handleCallback(update.callback_query);
    if (update.chat_member) await handleMembershipUpdate(update.chat_member);
    return json({ ok: true });
  } catch (error) {
    console.error("Update processing failed", error);
    return json({ error: "Update processing failed" }, 500);
  }
});
