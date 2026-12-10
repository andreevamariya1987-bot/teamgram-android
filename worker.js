// KayzoGram server — Cloudflare Worker (D1: env.DB, бот: env.BOT_TOKEN)
// Бот: выдаёт номер KayzoGram, присылает коды входа и продаёт товары за Telegram Stars.
// После обновления один раз открыть: https://<worker>/tg-setup

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const CODE_TTL = 5 * 60 * 1000;
const CODE_RESEND = 30 * 1000;
const MAX_ATTEMPTS = 5;
const START_STARS = 1000;
const DAY = 24 * 60 * 60 * 1000;
let botNameCache = null;
let schemaReady = false;

// ====== ТОВАРЫ МАГАЗИНА (цена в Telegram Stars) ======
const PRODUCTS = {
  stars_1000:  { cat: "stars",  title: "⭐ 1 000 звёзд",  desc: "1 000 звёзд на твой аккаунт KayzoGram",  price: 10,  give: { stars: 1000 } },
  stars_5000:  { cat: "stars",  title: "⭐ 5 000 звёзд",  desc: "5 000 звёзд на твой аккаунт KayzoGram",  price: 40, give: { stars: 5000 } },
  stars_20000: { cat: "stars",  title: "⭐ 20 000 звёзд", desc: "20 000 звёзд на твой аккаунт KayzoGram", price: 140, give: { stars: 20000 } },
  gram_100:    { cat: "gram",   title: "💎 100 грамм",    desc: "100 грамм на твой аккаунт KayzoGram",    price: 20,  give: { gram: 100 } },
  gram_500:    { cat: "gram",   title: "💎 500 грамм",    desc: "500 грамм на твой аккаунт KayzoGram",    price: 75, give: { gram: 500 } },
  gram_2000:   { cat: "gram",   title: "💎 2 000 грамм",  desc: "2 000 грамм на твой аккаунт KayzoGram",  price: 250, give: { gram: 2000 } },
  verify:      { cat: "status", title: "✅ Верификация",  desc: "Галочка верификации в профиле KayzoGram навсегда", price: 50, give: { verified: true } },
  video:       { cat: "status", title: "🎬 За видео",     desc: "Галочка «За видео» в профиле KayzoGram навсегда — для тех, кто снимает видео", price: 50, give: { video: true } },
  seller:      { cat: "status", title: "💼 Продажи",      desc: "Галочка «Продажи» в профиле KayzoGram навсегда — для продавцов", price: 50, give: { seller: true } },
  major:       { cat: "status", title: "👑 Мажор",        desc: "Статус «Мажор» на 30 дней: золотой ник и корона", price: 50, give: { major_days: 30 } },
  premium:     { cat: "status", title: "🚀 Premium",      desc: "KayzoGram Premium на 30 дней", price: 35, give: { premium_days: 30 } },
  frame_rainbow: { cat: "status", title: "🌈 Радужная рамка", desc: "Переливающаяся радужная рамка вокруг аватарки в KayzoGram навсегда", price: 25, give: { frame: "rainbow" } },
};

const ABOUT = `ℹ️ <b>KayzoGram</b> — приватный мессенджер в стиле Telegram.

🔒 Свой сервер, свои аккаунты
📱 Номер для входа выдаёт этот бот
⭐ Звёзды и 💎 граммы — внутренняя валюта
✅ Галочки: верификация, 🎬 за видео, 💼 продажи и 👑 «Мажор»
🎁 Каждый новый пользователь получает ${START_STARS} звёзд

Покупки оплачиваются Telegram Stars и зачисляются на твой аккаунт сразу.
Вопросы и возвраты: /paysupport`;

const TERMS = `<b>Условия покупок</b>

• Все товары цифровые и зачисляются на аккаунт KayzoGram, привязанный к этому чату.
• Оплата только через Telegram Stars.
• Если что-то не зачислилось — напиши /paysupport, мы зачислим или вернём звёзды.`;

const KB_MAIN = {
  keyboard: [
    [{ text: "👤 Профиль" }, { text: "📱 Мои номера" }],
    [{ text: "🛒 Магазин" }, { text: "📦 Каталог" }],
    [{ text: "🎁 Бонус дня" }, { text: "👥 Рефералы" }],
    [{ text: "🎟 Промокод" }, { text: "💸 Перевод" }],
    [{ text: "❓ Как зайти" }, { text: "💰 Баланс" }, { text: "ℹ️ О нас" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8" },
  });
}
const fail = (error, status = 400) => json({ error }, status);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randomDigits(n) {
  const a = new Uint32Array(n);
  crypto.getRandomValues(a);
  return [...a].map((x) => String(x % 10)).join("");
}
function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const digitsOnly = (s) => String(s || "").replace(/\D/g, "");
function formatNumber(num) {
  return `+${num.slice(0, 3)} ${num.slice(3, 7)} ${num.slice(7)}`;
}
async function webhookSecret(env) {
  return (await sha256hex("kayzogram:" + env.BOT_TOKEN)).slice(0, 48);
}
async function tg(env, method, body) {
  const r = await fetch(`${env.TG_API || "https://api.telegram.org"}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return r.json().catch(() => ({ ok: false }));
}
const say = (env, chat_id, text, reply_markup) =>
  tg(env, "sendMessage", { chat_id, text, parse_mode: "HTML", reply_markup, disable_web_page_preview: true });
async function botName(env) {
  if (botNameCache) return botNameCache;
  const me = await tg(env, "getMe");
  if (me.ok) botNameCache = me.result.username;
  return botNameCache || "";
}

// Новые колонки и таблица покупок (добавляются один раз, старые данные не трогаются)
async function ensureSchema(env) {
  if (schemaReady) return;
  const alters = [
    "ALTER TABLE users ADD COLUMN gram INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN verified INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN major_until INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN premium_until INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'user'",
    "ALTER TABLE users ADD COLUMN perms TEXT",
    "ALTER TABLE users ADD COLUMN dev INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN banned INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN ban_reason TEXT",
    "ALTER TABLE users ADD COLUMN major INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN frame TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN video INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN seller INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN main_id INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN anon INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN last_bonus INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN ref_by INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN ref_earned INTEGER DEFAULT 0",
  ];
  for (const sql of alters) {
    try { await env.DB.prepare(sql).run(); } catch (e) { // колонка уже есть
    }
  }
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS purchases (charge_id TEXT PRIMARY KEY, user_id INTEGER, tg_user_id INTEGER, product TEXT, price INTEGER, ts INTEGER, refunded INTEGER DEFAULT 0)"
  ).run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_log (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER, action TEXT, target_id INTEGER, details TEXT, ts INTEGER)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS applications (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, answers TEXT, created INTEGER, status TEXT DEFAULT 'pending', decided_by INTEGER, comment TEXT, wanted TEXT DEFAULT 'moderator')").run();
  try { await env.DB.prepare("ALTER TABLE applications ADD COLUMN wanted TEXT DEFAULT 'moderator'").run(); } catch (e) { // уже есть
  }
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS promos (code TEXT PRIMARY KEY, kind TEXT, value INTEGER, max_uses INTEGER DEFAULT 0, uses INTEGER DEFAULT 0, expires INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_by INTEGER, created INTEGER)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS promo_uses (code TEXT, user_id INTEGER, ts INTEGER, PRIMARY KEY (code, user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS transfers (id INTEGER PRIMARY KEY AUTOINCREMENT, from_id INTEGER, to_id INTEGER, amount INTEGER, ts INTEGER)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS nft_usernames (username TEXT PRIMARY KEY, price INTEGER, owner_id INTEGER DEFAULT 0, bought INTEGER DEFAULT 0)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS numbers_sale (number TEXT PRIMARY KEY, price INTEGER, sold INTEGER DEFAULT 0)").run();
  const seeded = await env.DB.prepare("SELECT v FROM settings WHERE k = 'seed:market'").first();
  if (!seeded) {
    for (const [u, pr] of NFT_SEED) {
      const taken = await env.DB.prepare("SELECT id FROM users WHERE lower(username) = ?").bind(u).first();
      if (!taken) await env.DB.prepare("INSERT OR IGNORE INTO nft_usernames (username, price) VALUES (?, ?)").bind(u, pr).run();
    }
    for (const [n, pr] of NUM_SEED) {
      const taken = await env.DB.prepare("SELECT id FROM users WHERE number = ?").bind(n).first();
      if (!taken) await env.DB.prepare("INSERT OR IGNORE INTO numbers_sale (number, price) VALUES (?, ?)").bind(n, pr).run();
    }
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('seed:market', '1')").run();
  }
  schemaReady = true;
}

const majorOn = (u) => (u.major_until || 0) > Date.now() || (!!u.major && !u.major_until);

function meUser(u) {
  const p = publicUser(u);
  if (p) p.number = formatNumber(u.number);
  if (p) p.stars = u.stars == null ? START_STARS : u.stars;
  if (p) p.gram = u.gram || 0;
  return p;
}
function publicUser(u, withNumber = true) {
  if (!u) return null;
  const now = Date.now();
  return {
    id: u.id,
    name: u.name || "",
    username: u.username || "",
    bio: u.bio || "",
    number: withNumber && !u.anon ? formatNumber(u.number) : "",
    last_seen: u.last_seen || 0,
    verified: !!u.verified,
    major: majorOn(u),
    premium: (u.premium_until || 0) > now,
    dev: !!u.dev,
    video: !!u.video,
    seller: !!u.seller,
    role: u.role || "user",
    frame: u.frame || "",
  };
}

// ====== БОТ ======
async function userByChat(env, chatId) {
  return env.DB.prepare("SELECT * FROM users WHERE tg_chat_id = ? AND COALESCE(main_id, 0) = 0 ORDER BY id LIMIT 1").bind(chatId).first();
}

async function getOrCreateUser(env, chatId) {
  let user = await userByChat(env, chatId);
  if (user) return { user, isNew: false };
  for (let i = 0; i < 15 && !user; i++) {
    const num = "999" + String(1 + Math.floor(Math.random() * 9)) + randomDigits(7);
    const exists = await env.DB.prepare("SELECT id FROM users WHERE number = ?").bind(num).first();
    if (exists) continue;
    await env.DB.prepare("INSERT INTO users (number, tg_chat_id, created, stars) VALUES (?, ?, ?, ?)")
      .bind(num, chatId, Date.now(), START_STARS).run();
    user = await userByChat(env, chatId);
  }
  return { user, isNew: !!user };
}

function numberText(user, isNew) {
  return (isNew ? `🎉 Готово! Тебе выдан номер KayzoGram и ${START_STARS} ⭐ на старт:\n\n` : "📱 Твой номер KayzoGram:\n\n") +
    `<code>${formatNumber(user.number)}</code>\n\n` +
    "Открой приложение KayzoGram и введи этот номер — код для входа придёт сюда, в этот чат.\n\n" +
    "<i>Номер работает только внутри KayzoGram, это не настоящий телефонный номер.</i>\n\n" +
    "👤 Профиль · 📱 Мои номера · 📦 Каталог (+888, NFT-юзернеймы) · 🎁 Бонус дня · 👥 Рефералы — всё в меню внизу.";
}

function balanceText(u) {
  const now = Date.now();
  const d = (t) => new Date(t).toLocaleDateString("ru-RU");
  const lines = [
    `💰 <b>Баланс</b> аккаунта <code>${formatNumber(u.number)}</code>`,
    "",
    `⭐ Звёзды: <b>${u.stars == null ? START_STARS : u.stars}</b>`,
    `💎 Граммы: <b>${u.gram || 0}</b>`,
    `✅ Верификация: ${u.verified ? "есть" : "нет"}`,
    `🎬 За видео: ${u.video ? "есть" : "нет"}`,
    `💼 Продажи: ${u.seller ? "есть" : "нет"}`,
    `⚒ Разработчик KayzoGram: ${u.dev ? "есть" : "нет"}`,
    `👑 Мажор: ${(u.major_until || 0) > now ? "до " + d(u.major_until) : (majorOn(u) ? "навсегда" : "нет")}`,
    `🚀 Premium: ${(u.premium_until || 0) > now ? "до " + d(u.premium_until) : "нет"}`,
    `🖼 Рамка: ${u.frame === "rainbow" ? "🌈 радужная" : "нет"}`,
  ];
  return lines.join("\n");
}

const shopMenu = {
  inline_keyboard: [
    [{ text: "⭐ Звёзды", callback_data: "cat:stars" }, { text: "💎 Граммы", callback_data: "cat:gram" }],
    [{ text: "☑️ Галочки — по 50 ⭐", callback_data: "cat:status_badges" }],
    [{ text: "🚀 Premium — 35 ⭐", callback_data: "buy:premium" }],
    [{ text: "🌈 Радужная рамка — 25 ⭐", callback_data: "buy:frame_rainbow" }],
    [{ text: "🧾 Мои покупки", callback_data: "history" }],
  ],
};
const badgesText = "☑️ <b>Галочки KayzoGram</b> — каждая по 50 ⭐\n\n✅ <b>Верификация</b> — обычная галочка, как в Telegram\n👑 <b>Мажор</b> — золотой ник и корона на 30 дней\n🎬 <b>За видео</b> — для тех, кто снимает видео\n💼 <b>Продажи</b> — для продавцов\n\n⚒ <b>Разработчик KayzoGram</b> — не продаётся, выдаётся только команде.";
const badgesMenu = {
  inline_keyboard: [
    [{ text: "✅ Верификация — 50 ⭐", callback_data: "buy:verify" }, { text: "👑 Мажор — 50 ⭐", callback_data: "buy:major" }],
    [{ text: "🎬 За видео — 50 ⭐", callback_data: "buy:video" }, { text: "💼 Продажи — 50 ⭐", callback_data: "buy:seller" }],
    [{ text: "⚒ Разработчик — не продаётся", callback_data: "devinfo" }],
    [{ text: "⬅️ Назад", callback_data: "shop" }],
  ],
};
const shopText = "🛒 <b>Магазин KayzoGram</b>\n\nОплата — Telegram Stars. Товар зачисляется на твой аккаунт сразу после оплаты.\n\n🎟 Есть промокод на скидку? Сначала активируй его кнопкой «🎟 Промокод».";
const backBtn = { inline_keyboard: [[{ text: "⬅️ Назад", callback_data: "shop" }]] };

function categoryMenu(cat) {
  const rows = Object.entries(PRODUCTS)
    .filter(([, p]) => p.cat === cat)
    .map(([id, p]) => [{ text: `${p.title} — ${p.price} ⭐`, callback_data: `buy:${id}` }]);
  rows.push([{ text: "⬅️ Назад", callback_data: "shop" }]);
  return { inline_keyboard: rows };
}

async function sendInvoice(env, chatId, user, pid) {
  const p = PRODUCTS[pid];
  const disc = await getDiscount(env, user.id);
  const price = disc ? Math.max(1, Math.round((p.price * (100 - disc.pct)) / 100)) : p.price;
  return tg(env, "sendInvoice", {
    chat_id: chatId,
    title: p.title.slice(2).trim().slice(0, 32) || "KayzoGram",
    description: `${p.desc}${disc ? `\n🏷 Скидка ${disc.pct}% по промокоду ${disc.code}` : ""}\nАккаунт: ${formatNumber(user.number)}`.slice(0, 255),
    payload: JSON.stringify({ p: pid, u: user.id, d: disc ? disc.pct : 0 }),
    provider_token: "",
    currency: "XTR",
    prices: [{ label: p.title.slice(0, 32), amount: price }],
  });
}

// ====== ПРОМОКОДЫ ======
const PROMO_KINDS = { verify: "✅ Галочка верификации", video: "🎬 Галочка «За видео»", seller: "💼 Галочка «Продажи»", stars: "⭐ Звёзды", gram: "💎 Граммы", major: "👑 Мажор (дней)", premium: "🚀 Premium (дней)", discount: "🏷 Скидка на 1 покупку (%)", discount_forever: "♾ Скидка навсегда (%)" };
const PROMO_MAX = { verify: 1, video: 1, seller: 1, stars: 1000000, gram: 100000, major: 3650, premium: 3650, discount: 90, discount_forever: 90 };
const normCode = (s) => String(s || "").trim().toUpperCase().replace(/[^A-Z0-9А-ЯЁ_-]/g, "").slice(0, 32);

async function getDiscount(env, userId) {
  const r = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(`promo:disc:${userId}`).first();
  if (!r) return null;
  try { return JSON.parse(r.v); } catch (e) { return null; }
}

async function redeemPromo(env, user, raw) {
  const code = normCode(raw);
  if (!code) return "Отправь промокод текстом, например <code>KAYZO2026</code>.";
  const p = await env.DB.prepare("SELECT * FROM promos WHERE code = ?").bind(code).first();
  if (!p || !p.active) return "❌ Такого промокода нет. Проверь, правильно ли он написан.";
  const now = Date.now();
  if (p.expires && p.expires < now) return "⌛ Срок действия этого промокода закончился.";
  if (p.max_uses && p.uses >= p.max_uses) return "😔 Этот промокод уже закончился.";
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO promo_uses (code, user_id, ts) VALUES (?, ?, ?)").bind(code, user.id, now).run();
  if (ins.meta && ins.meta.changes === 0) return "Ты уже активировал этот промокод 😉";
  const upd = await env.DB.prepare("UPDATE promos SET uses = uses + 1 WHERE code = ? AND (COALESCE(max_uses, 0) = 0 OR uses < max_uses)").bind(code).run();
  if (upd.meta && upd.meta.changes === 0) {
    await env.DB.prepare("DELETE FROM promo_uses WHERE code = ? AND user_id = ?").bind(code, user.id).run();
    return "😔 Этот промокод уже закончился.";
  }
  const v = p.value;
  let got = "";
  if (p.kind === "stars") {
    await env.DB.prepare("UPDATE users SET stars = COALESCE(stars, ?) + ? WHERE id = ?").bind(START_STARS, v, user.id).run();
    got = `${v} ⭐`;
  } else if (p.kind === "gram") {
    await env.DB.prepare("UPDATE users SET gram = COALESCE(gram, 0) + ? WHERE id = ?").bind(v, user.id).run();
    got = `${v} 💎`;
  } else if (p.kind === "major") {
    await env.DB.prepare("UPDATE users SET major_until = CASE WHEN COALESCE(major, 0) = 1 AND COALESCE(major_until, 0) = 0 THEN 0 ELSE MAX(COALESCE(major_until, 0), ?) + ? END, major = 1 WHERE id = ?").bind(now, v * DAY, user.id).run();
    got = `👑 «Мажор» на ${v} дн.`;
  } else if (p.kind === "verify" || p.kind === "video" || p.kind === "seller") {
    const col = p.kind === "verify" ? "verified" : p.kind;
    await env.DB.prepare(`UPDATE users SET ${col} = 1 WHERE id = ?`).bind(user.id).run();
    got = { verify: "✅ галочку верификации", video: "🎬 галочку «За видео»", seller: "💼 галочку «Продажи»" }[p.kind];
  } else if (p.kind === "premium") {
    await env.DB.prepare("UPDATE users SET premium_until = MAX(COALESCE(premium_until, 0), ?) + ? WHERE id = ?").bind(now, v * DAY, user.id).run();
    got = `🚀 Premium на ${v} дн.`;
  } else if (p.kind === "discount" || p.kind === "discount_forever") {
    const forever = p.kind === "discount_forever";
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind(`promo:disc:${user.id}`, JSON.stringify({ code, pct: v, forever })).run();
    got = forever ? `♾ скидку ${v}% навсегда на все покупки в 🛒 Магазине` : `🏷 скидку ${v}% на следующую покупку в 🛒 Магазине`;
  }
  return `🎉 Промокод <b>${esc(code)}</b> активирован!\n\nТы получил: <b>${got}</b>`;
}

async function applyProduct(env, userId, pid, sign) {
  const g = PRODUCTS[pid].give;
  const now = Date.now();
  if (g.stars) await env.DB.prepare("UPDATE users SET stars = MAX(0, COALESCE(stars, ?) + ?) WHERE id = ?").bind(START_STARS, sign * g.stars, userId).run();
  if (g.gram) await env.DB.prepare("UPDATE users SET gram = MAX(0, COALESCE(gram, 0) + ?) WHERE id = ?").bind(sign * g.gram, userId).run();
  if (g.verified) await env.DB.prepare("UPDATE users SET verified = ? WHERE id = ?").bind(sign > 0 ? 1 : 0, userId).run();
  if (g.video) await env.DB.prepare("UPDATE users SET video = ? WHERE id = ?").bind(sign > 0 ? 1 : 0, userId).run();
  if (g.seller) await env.DB.prepare("UPDATE users SET seller = ? WHERE id = ?").bind(sign > 0 ? 1 : 0, userId).run();
  if (g.major_days) await env.DB.prepare("UPDATE users SET major = 1 WHERE id = ?").bind(userId).run();
  if (g.frame) await env.DB.prepare("UPDATE users SET frame = ? WHERE id = ?").bind(sign > 0 ? g.frame : "", userId).run();
  for (const [days, col] of [[g.major_days, "major_until"], [g.premium_days, "premium_until"]]) {
    if (!days) continue;
    if (sign > 0) {
      await env.DB.prepare(`UPDATE users SET ${col} = MAX(COALESCE(${col}, 0), ?) + ? WHERE id = ?`).bind(now, days * DAY, userId).run();
    } else {
      await env.DB.prepare(`UPDATE users SET ${col} = MAX(0, COALESCE(${col}, 0) - ?) WHERE id = ?`).bind(days * DAY, userId).run();
    }
  }
  if (g.major_days && sign < 0) await env.DB.prepare("UPDATE users SET major = CASE WHEN major_until > ? THEN 1 ELSE 0 END WHERE id = ?").bind(now, userId).run();
}

// ====== ПРОФИЛЬ, НОМЕРА, КАТАЛОГ, БОНУС, РЕФЕРАЛЫ ======
let ORIGIN = "https://kayzogram.vitekavelon.workers.dev";
const CFG_DEFAULT = { rnd999: 300, rnd888: 1500, max_numbers: 10, ref_bonus: 200, ref_welcome: 100, bonus_min: 20, bonus_max: 100 };
const CFG_TITLES = { rnd999: "Случайный номер +999, ⭐", rnd888: "Случайный анонимный +888, ⭐", max_numbers: "Максимум номеров у одного человека", ref_bonus: "Награда за приглашённого друга, ⭐", ref_welcome: "Бонус новичку по приглашению, ⭐", bonus_min: "Бонус дня — минимум, ⭐", bonus_max: "Бонус дня — максимум, ⭐" };
const RANDOM_PRICE = { "999": 300, "888": 1500 };
let MAX_NUMBERS = 10, REF_BONUS = 200, REF_WELCOME = 100, BONUS_MIN = 20, BONUS_MAX = 100;
let CFG = { ...CFG_DEFAULT };
async function loadCfg(env) {
  let c = {};
  try { const r = await env.DB.prepare("SELECT v FROM settings WHERE k = 'cfg:market'").first(); if (r) c = JSON.parse(r.v) || {}; } catch (e) {}
  CFG = { ...CFG_DEFAULT };
  for (const k of Object.keys(CFG_DEFAULT)) if (Number.isFinite(c[k]) && c[k] >= 0) CFG[k] = Math.floor(c[k]);
  RANDOM_PRICE["999"] = CFG.rnd999; RANDOM_PRICE["888"] = CFG.rnd888;
  MAX_NUMBERS = CFG.max_numbers; REF_BONUS = CFG.ref_bonus; REF_WELCOME = CFG.ref_welcome;
  BONUS_MIN = Math.min(CFG.bonus_min, CFG.bonus_max); BONUS_MAX = Math.max(CFG.bonus_min, CFG.bonus_max);
}
const NFT_SEED = [
  ["kayzo", 10000], ["gram", 5000], ["vip", 3000], ["king", 3000], ["boss", 2500], ["gold", 2500],
  ["top", 1500], ["star", 2000], ["money", 2000], ["crypto", 2000], ["nft", 1500], ["wolf", 1000],
  ["fox", 1000], ["cat", 800], ["dog", 800], ["neo", 1200],
];
const NUM_SEED = [
  ["99977777777", 5000], ["99900000000", 4000], ["99911111111", 3000], ["99912345678", 2500], ["99955555555", 3000],
  ["88888888888", 25000], ["88877777777", 20000], ["88812345678", 10000], ["88800000001", 8000], ["88866666666", 15000],
];

const pluralNum = (n) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? "номер" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "номера" : "номеров"}`;

async function spendStars(env, userId, price) {
  const r = await env.DB.prepare("UPDATE users SET stars = COALESCE(stars, ?) - ? WHERE id = ? AND COALESCE(stars, ?) >= ?")
    .bind(START_STARS, price, userId, START_STARS, price).run();
  return !(r.meta && r.meta.changes === 0);
}
const refundStars = (env, userId, price) =>
  env.DB.prepare("UPDATE users SET stars = COALESCE(stars, ?) + ? WHERE id = ?").bind(START_STARS, price, userId).run();

function badgesLine(u) {
  const b = [];
  if (u.verified) b.push("✅ верификация");
  if (majorOn(u)) b.push("👑 мажор");
  if (u.video) b.push("🎬 за видео");
  if (u.seller) b.push("💼 продажи");
  if (u.dev) b.push("⚒ разработчик");
  if ((u.premium_until || 0) > Date.now()) b.push("🚀 premium");
  if (u.frame === "rainbow") b.push("🌈 рамка");
  return b.length ? b.join(", ") : "нет";
}

async function sendProfile(env, chatId, user) {
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  const nums = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE tg_chat_id = ?").bind(chatId).first();
  const nfts = await env.DB.prepare("SELECT username FROM nft_usernames WHERE owner_id = ?").bind(u.id).all();
  const refs = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE ref_by = ?").bind(u.id).first();
  const nftList = (nfts.results || []).map((x) => "@" + x.username);
  const isNft = u.username && nftList.includes("@" + u.username);
  const caption = [
    "👤 <b>Профиль KayzoGram</b>",
    "",
    `Имя: <b>${u.name ? esc(u.name) : "не задано"}</b>`,
    `Номер: <code>${formatNumber(u.number)}</code>`,
    `Юзернейм: ${u.username ? "@" + esc(u.username) + (isNft ? " 💠 NFT" : "") : "нет"}`,
    `Галочки: ${badgesLine(u)}`,
    "",
    `⭐ Звёзды: <b>${starsOf(u)}</b> · 💎 Граммы: <b>${u.gram || 0}</b>`,
    `📱 Номеров: <b>${(nums && nums.c) || 1}</b> · 💠 NFT-юзернеймов: <b>${nftList.length}</b>`,
    `👥 Приглашено друзей: <b>${(refs && refs.c) || 0}</b>`,
    nftList.length ? `\n💠 Мои NFT: ${nftList.map(esc).join(", ")}` : "",
    "",
    "<i>Имя и аватарку меняй в приложении KayzoGram.</i>",
  ].filter((x) => x !== null).join("\n");
  const markup = { inline_keyboard: [
    [{ text: "📱 Мои номера", callback_data: "m:nums" }, { text: "📦 Каталог", callback_data: "m:cat" }],
    [{ text: "🎁 Бонус дня", callback_data: "m:bonus" }, { text: "👥 Рефералы", callback_data: "m:ref" }],
    ...(nftList.length ? [[{ text: "💠 Мои NFT-юзернеймы", callback_data: "m:mynft" }]] : []),
  ] };
  const r = await tg(env, "sendPhoto", { chat_id: chatId, photo: `${ORIGIN}/banner.jpg`, caption, parse_mode: "HTML", reply_markup: markup });
  if (!r.ok) return say(env, chatId, caption, markup);
  return r;
}

async function myNumbersText(env, chatId, user) {
  const rows = (await env.DB.prepare("SELECT id, number, main_id, anon FROM users WHERE tg_chat_id = ? ORDER BY COALESCE(main_id, 0), id").bind(chatId).all()).results || [];
  const lines = rows.map((r) => {
    const kind = !r.main_id ? "🆓 основной, бесплатный" : r.anon ? "🕶 анонимный" : "💰 купленный";
    return `• <code>${formatNumber(r.number)}</code> — ${kind}`;
  });
  return `📱 <b>Мои номера</b> (${pluralNum(rows.length)})\n\n${lines.join("\n")}\n\n` +
    "С любым номером можно войти в KayzoGram — код придёт сюда, в этого бота. Каждый номер — отдельный аккаунт.\n\n" +
    `🎲 Случайный +999 — ${RANDOM_PRICE["999"]} ⭐ · 🕶 случайный анонимный +888 — ${RANDOM_PRICE["888"]} ⭐\n` +
    "Красивые номера — в «📦 Каталог».";
}
const myNumbersMenu = () => ({ inline_keyboard: [
  [{ text: "🆓 Бесплатный номер", callback_data: "m:free" }],
  [{ text: `🎲 Купить +999 — ${RANDOM_PRICE["999"]} ⭐`, callback_data: "m:rnd:999" }],
  [{ text: `🕶 Анонимный +888 — ${RANDOM_PRICE["888"]} ⭐`, callback_data: "m:rnd:888" }],
  [{ text: "💎 Красивые номера", callback_data: "m:list:p999" }, { text: "🕶 Красивые +888", callback_data: "m:list:p888" }],
] });

const catalogText = "📦 <b>Каталог KayzoGram</b>\n\nВсё покупается за ⭐ звёзды KayzoGram с твоего баланса.\nЗвёзды можно получить в 🎁 Бонус дня, за 👥 рефералов или купить в 🛒 Магазине.\n\n" +
  "💠 <b>NFT-юзернеймы</b> — короткие редкие @имена, принадлежат только тебе\n" +
  "💎 <b>Красивые номера +999</b>\n" +
  "🕶 <b>Анонимные номера +888</b> — номер не виден другим и его нельзя найти поиском\n" +
  "☑️ <b>Галочки</b> — в 🛒 Магазине";
const catalogMenu = () => ({ inline_keyboard: [
  [{ text: "💠 NFT-юзернеймы", callback_data: "m:list:nft" }],
  [{ text: "💎 Красивые +999", callback_data: "m:list:p999" }, { text: "🕶 Анонимные +888", callback_data: "m:list:p888" }],
  [{ text: `🎲 Случайный +999 — ${RANDOM_PRICE["999"]} ⭐`, callback_data: "m:rnd:999" }],
  [{ text: `🎲 Случайный +888 — ${RANDOM_PRICE["888"]} ⭐`, callback_data: "m:rnd:888" }],
  [{ text: "☑️ Галочки и статусы", callback_data: "cat:status_badges" }],
] });
const backCat = (extra = []) => ({ inline_keyboard: [...extra, [{ text: "⬅️ Каталог", callback_data: "m:cat" }]] });

async function newAccountNumber(env, main, chatId, number, anon) {
  await env.DB.prepare("INSERT INTO users (number, tg_chat_id, created, stars, main_id, anon) VALUES (?, ?, ?, 0, ?, ?)")
    .bind(number, chatId, Date.now(), main.id, anon ? 1 : 0).run();
}
async function canAddNumber(env, chatId) {
  const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE tg_chat_id = ?").bind(chatId).first();
  return ((c && c.c) || 0) < MAX_NUMBERS;
}
const boughtNumberText = (n, price, anon) =>
  `🎉 Номер <code>${formatNumber(n)}</code> теперь твой!${anon ? "\n🕶 Он анонимный: другие его не видят и не найдут поиском." : ""}\n\n` +
  `Списано: ${price} ⭐\n\nЧтобы войти: открой KayzoGram, введи этот номер — код придёт сюда. Это отдельный аккаунт.`;

async function sendReceipt(env, chatId, user, what, price) {
  const fresh = await env.DB.prepare("SELECT stars FROM users WHERE id = ?").bind(user.id).first();
  await say(env, chatId, `✅ <b>Оплата оформлена!</b>\n\nТовар: ${what}\nСписано: <b>${price}</b> ⭐\nОстаток: <b>${starsOf(fresh || {})}</b> ⭐`, KB_MAIN);
  await notifyStaff(env, `🛒 <b>Покупка в каталоге</b>: ${what} — ${price} ⭐ KayzoGram\nАккаунт: <code>${formatNumber(user.number)}</code>${user.username ? " @" + esc(user.username) : ""}`);
}

async function marketCallback(env, chatId, user, data, edit) {
  const parts = data.split(":");
  const act = parts[1];
  const arg = parts.slice(2).join(":");
  if (act === "cat") return edit(catalogText, catalogMenu());
  if (act === "nums") return say(env, chatId, await myNumbersText(env, chatId, user), myNumbersMenu());
  if (act === "bonus") return say(env, chatId, await dailyBonus(env, user), KB_MAIN);
  if (act === "ref") return say(env, chatId, await referralText(env, user), KB_MAIN);
  if (act === "free") {
    return say(env, chatId, `🆓 <b>Бесплатный номер</b>\n\nКаждому выдаётся один бесплатный номер +999 — твой: <code>${formatNumber(user.number)}</code>\n\nНужно больше? Купи ещё номер или анонимный +888 в «📱 Мои номера» и «📦 Каталог».`, KB_MAIN);
  }
  if (act === "list") {
    if (arg === "nft") {
      const rows = (await env.DB.prepare("SELECT username, price FROM nft_usernames WHERE COALESCE(owner_id, 0) = 0 ORDER BY price DESC LIMIT 20").all()).results || [];
      if (!rows.length) return edit("💠 Все NFT-юзернеймы раскуплены. Загляни позже!", backCat());
      const kb = [];
      for (let i = 0; i < rows.length; i += 2) kb.push(rows.slice(i, i + 2).map((x) => ({ text: `@${x.username} — ${x.price} ⭐`, callback_data: `m:bn:${x.username}` })));
      return edit("💠 <b>NFT-юзернеймы</b>\n\nКороткое редкое @имя только для тебя. После покупки оно сразу ставится на твой аккаунт и отмечается значком 💠 NFT.", backCat(kb));
    }
    const pfx = arg === "p888" ? "888" : "999";
    const rows = (await env.DB.prepare("SELECT number, price FROM numbers_sale WHERE sold = 0 AND number LIKE ? ORDER BY price DESC LIMIT 20").bind(pfx + "%").all()).results || [];
    const kb = rows.map((x) => [{ text: `${formatNumber(x.number)} — ${x.price} ⭐`, callback_data: `m:bs:${x.number}` }]);
    kb.push([{ text: `🎲 Случайный +${pfx} — ${RANDOM_PRICE[pfx]} ⭐`, callback_data: `m:rnd:${pfx}` }]);
    return edit(pfx === "888"
      ? "🕶 <b>Анонимные номера +888</b>\n\nНомер не виден другим людям и его нельзя найти поиском. Отдельный аккаунт, вход — с кодом в этого бота."
      : "💎 <b>Красивые номера +999</b>\n\nОтдельный аккаунт с красивым номером, вход — с кодом в этого бота." + (rows.length ? "" : "\n\nСейчас красивых номеров нет, но можно взять случайный."), backCat(kb));
  }
  // экраны подтверждения
  if (act === "rnd" && RANDOM_PRICE[arg]) {
    return edit(`Купить случайный номер <b>+${arg}</b> за <b>${RANDOM_PRICE[arg]}</b> ⭐?\nУ тебя: ${starsOf(user)} ⭐`, backCat([[{ text: "✅ Купить", callback_data: `m:okr:${arg}` }]]));
  }
  if (act === "bn") {
    const n = await env.DB.prepare("SELECT * FROM nft_usernames WHERE username = ?").bind(arg).first();
    if (!n || n.owner_id) return edit("Этот юзернейм уже купили 😔", backCat());
    return edit(`Купить NFT-юзернейм <b>@${esc(n.username)}</b> за <b>${n.price}</b> ⭐?\nУ тебя: ${starsOf(user)} ⭐\n\nОн сразу встанет на твой основной аккаунт.`, backCat([[{ text: "✅ Купить", callback_data: `m:okn:${n.username}` }]]));
  }
  if (act === "bs") {
    const n = await env.DB.prepare("SELECT * FROM numbers_sale WHERE number = ?").bind(arg).first();
    if (!n || n.sold) return edit("Этот номер уже купили 😔", backCat());
    return edit(`Купить номер <b>${formatNumber(n.number)}</b> за <b>${n.price}</b> ⭐?\nУ тебя: ${starsOf(user)} ⭐`, backCat([[{ text: "✅ Купить", callback_data: `m:oks:${n.number}` }]]));
  }
  const noMoney = (price) => edit(`😔 Не хватает звёзд: нужно ${price} ⭐, у тебя ${starsOf(user)} ⭐.\n\nЗвёзды: 🎁 Бонус дня, 👥 Рефералы или 🛒 Магазин.`, backCat());
  // покупки
  if (act === "okr" && RANDOM_PRICE[arg]) {
    if (!(await canAddNumber(env, chatId))) return edit(`У тебя уже ${MAX_NUMBERS} номеров — это максимум.`, backCat());
    const price = RANDOM_PRICE[arg];
    if (!(await spendStars(env, user.id, price))) return noMoney(price);
    let num = null;
    for (let i = 0; i < 20 && !num; i++) {
      const cand = arg + String(1 + Math.floor(Math.random() * 9)) + randomDigits(7);
      const a = await env.DB.prepare("SELECT id FROM users WHERE number = ?").bind(cand).first();
      const b = await env.DB.prepare("SELECT number FROM numbers_sale WHERE number = ?").bind(cand).first();
      if (!a && !b) num = cand;
    }
    if (!num) { await refundStars(env, user.id, price); return edit("Не получилось подобрать номер, звёзды вернул. Попробуй ещё раз.", backCat()); }
    await newAccountNumber(env, user, chatId, num, arg === "888");
    await edit(boughtNumberText(num, price, arg === "888"), backCat());
    return sendReceipt(env, chatId, user, `${arg === "888" ? "🕶 анонимный номер" : "📱 номер"} <code>${formatNumber(num)}</code>`, price);
  }
  if (act === "oks") {
    const n = await env.DB.prepare("SELECT * FROM numbers_sale WHERE number = ?").bind(arg).first();
    if (!n || n.sold) return edit("Этот номер уже купили 😔", backCat());
    if (!(await canAddNumber(env, chatId))) return edit(`У тебя уже ${MAX_NUMBERS} номеров — это максимум.`, backCat());
    if (!(await spendStars(env, user.id, n.price))) return noMoney(n.price);
    const upd = await env.DB.prepare("UPDATE numbers_sale SET sold = 1 WHERE number = ? AND sold = 0").bind(n.number).run();
    if (upd.meta && upd.meta.changes === 0) { await refundStars(env, user.id, n.price); return edit("Номер только что купили 😔 Звёзды вернул.", backCat()); }
    await newAccountNumber(env, user, chatId, n.number, n.number.startsWith("888"));
    await edit(boughtNumberText(n.number, n.price, n.number.startsWith("888")), backCat());
    return sendReceipt(env, chatId, user, `${n.number.startsWith("888") ? "🕶 анонимный номер" : "💎 номер"} <code>${formatNumber(n.number)}</code>`, n.price);
  }
  if (act === "okn") {
    const n = await env.DB.prepare("SELECT * FROM nft_usernames WHERE username = ?").bind(arg).first();
    if (!n || n.owner_id) return edit("Этот юзернейм уже купили 😔", backCat());
    if (!(await spendStars(env, user.id, n.price))) return noMoney(n.price);
    const upd = await env.DB.prepare("UPDATE nft_usernames SET owner_id = ?, bought = ? WHERE username = ? AND COALESCE(owner_id, 0) = 0").bind(user.id, Date.now(), n.username).run();
    if (upd.meta && upd.meta.changes === 0) { await refundStars(env, user.id, n.price); return edit("Юзернейм только что купили 😔 Звёзды вернул.", backCat()); }
    await env.DB.prepare("UPDATE users SET username = ? WHERE id = ?").bind(n.username, user.id).run();
    await edit(`🎉 NFT-юзернейм <b>@${esc(n.username)}</b> теперь твой и уже стоит на аккаунте!`, backCat());
    return sendReceipt(env, chatId, user, `💠 NFT-юзернейм @${esc(n.username)}`, n.price);
  }
  if (act === "mynft") {
    const rows = (await env.DB.prepare("SELECT username FROM nft_usernames WHERE owner_id = ?").bind(user.id).all()).results || [];
    const kb = rows.map((x) => [{ text: (user.username === x.username ? "✅ " : "") + "@" + x.username, callback_data: `m:use:${x.username}` }]);
    return say(env, chatId, "💠 <b>Мои NFT-юзернеймы</b>\n\nНажми, чтобы поставить юзернейм на аккаунт.", { inline_keyboard: kb });
  }
  if (act === "use") {
    const n = await env.DB.prepare("SELECT * FROM nft_usernames WHERE username = ? AND owner_id = ?").bind(arg, user.id).first();
    if (!n) return say(env, chatId, "Это не твой NFT-юзернейм.");
    await env.DB.prepare("UPDATE users SET username = ? WHERE id = ?").bind(n.username, user.id).run();
    return say(env, chatId, `✅ Теперь твой юзернейм — @${esc(n.username)}`, KB_MAIN);
  }
}

async function dailyBonus(env, user) {
  const now = Date.now();
  const u = await env.DB.prepare("SELECT last_bonus, stars FROM users WHERE id = ?").bind(user.id).first();
  const last = (u && u.last_bonus) || 0;
  if (now - last < DAY) {
    const left = DAY - (now - last);
    const mins = Math.ceil(left / 60000), h = Math.floor(mins / 60), m = mins % 60;
    return `🎁 Бонус уже получен сегодня.\nСледующий — через <b>${h} ч ${m} мин</b>.`;
  }
  const amount = BONUS_MIN + Math.floor(Math.random() * (BONUS_MAX - BONUS_MIN + 1));
  const r = await env.DB.prepare("UPDATE users SET last_bonus = ?, stars = COALESCE(stars, ?) + ? WHERE id = ? AND COALESCE(last_bonus, 0) = ?")
    .bind(now, START_STARS, amount, user.id, last).run();
  if (r.meta && r.meta.changes === 0) return "🎁 Бонус уже получен сегодня.";
  return `🎁 <b>Бонус дня: +${amount} ⭐</b>\n\nБаланс: <b>${starsOf(u) + amount}</b> ⭐\nПриходи завтра за новым бонусом!`;
}

async function applyReferral(env, user, text) {
  const m = /^\/start\s+ref_(\d+)/.exec(text || "");
  if (!m) return;
  const refId = parseInt(m[1], 10);
  if (!refId || refId === user.id) return;
  const ref = await env.DB.prepare("SELECT * FROM users WHERE id = ? AND COALESCE(main_id, 0) = 0").bind(refId).first();
  if (!ref || ref.banned || ref.tg_chat_id === user.tg_chat_id) return;
  const r = await env.DB.prepare("UPDATE users SET ref_by = ?, stars = COALESCE(stars, ?) + ? WHERE id = ? AND COALESCE(ref_by, 0) = 0").bind(ref.id, START_STARS, REF_WELCOME, user.id).run();
  if (r.meta && r.meta.changes === 0) return;
  await env.DB.prepare("UPDATE users SET stars = COALESCE(stars, ?) + ?, ref_earned = COALESCE(ref_earned, 0) + ? WHERE id = ?").bind(START_STARS, REF_BONUS, REF_BONUS, ref.id).run();
  if (ref.tg_chat_id) await say(env, ref.tg_chat_id, `👥 По твоей ссылке пришёл новый друг! Тебе <b>+${REF_BONUS}</b> ⭐`);
  await say(env, user.tg_chat_id, `🎁 Ты пришёл по приглашению — тебе бонус <b>+${REF_WELCOME}</b> ⭐`);
}

async function referralText(env, user) {
  const bot = await botName(env);
  const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE ref_by = ?").bind(user.id).first();
  const u = await env.DB.prepare("SELECT ref_earned FROM users WHERE id = ?").bind(user.id).first();
  return `👥 <b>Рефералы</b>\n\nПриглашай друзей по своей ссылке:\n<code>https://t.me/${bot}?start=ref_${user.id}</code>\n\n` +
    `За каждого друга — <b>+${REF_BONUS}</b> ⭐ тебе и <b>+${REF_WELCOME}</b> ⭐ другу.\n\n` +
    `Приглашено: <b>${(c && c.c) || 0}</b>\nЗаработано: <b>${(u && u.ref_earned) || 0}</b> ⭐`;
}

function loginHelpText(user) {
  return "❓ <b>Как зайти в KayzoGram</b>\n\n" +
    `1. Открой приложение KayzoGram или веб-версию: ${ORIGIN}/web\n` +
    `2. Введи свой номер: <code>${formatNumber(user.number)}</code>\n` +
    "3. Нажми «Далее» — код для входа придёт сюда, в этого бота\n" +
    "4. Введи код — готово!\n\n" +
    "Купленные номера и анонимные +888 входят так же — код тоже придёт сюда. Все свои номера смотри в «📱 Мои номера».\n\n" +
    "<i>Никому не сообщай код входа.</i>";
}

// ====== ПЕРЕВОД ЗВЁЗД ======
const starsOf = (u) => (u.stars == null ? START_STARS : u.stars);
const MENU_TEXTS = ["📱 Мой номер", "🛒 Магазин", "💰 Баланс", "ℹ️ О нас", "🎟 Промокод", "💸 Перевод", "👤 Профиль", "📱 Мои номера", "📦 Каталог", "🎁 Бонус дня", "👥 Рефералы", "❓ Как зайти"];
async function findRecipient(env, raw) {
  const t = String(raw || "").trim();
  if (t.startsWith("@")) return env.DB.prepare("SELECT * FROM users WHERE lower(username) = lower(?)").bind(t.slice(1)).first();
  let d = digitsOnly(t);
  if (d.length === 8) d = "999" + d;
  if (d.length < 8) return null;
  return env.DB.prepare("SELECT * FROM users WHERE number = ?").bind(d).first();
}
const whoText = (u) => esc(u.name || formatNumber(u.number)) + (u.username ? " @" + esc(u.username) : "");
async function transferStars(env, from, toId, amount) {
  if (!(amount >= 1)) return "Напиши число звёзд, например <code>100</code>.";
  if (amount > 1000000) return "За один раз можно перевести не больше 1 000 000 ⭐.";
  const to = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(toId).first();
  if (!to || to.banned) return "Получатель не найден или заблокирован.";
  if (to.id === from.id) return "Себе переводить нельзя 🙂";
  const r = await env.DB.prepare("UPDATE users SET stars = COALESCE(stars, ?) - ? WHERE id = ? AND COALESCE(stars, ?) >= ?")
    .bind(START_STARS, amount, from.id, START_STARS, amount).run();
  if (r.meta && r.meta.changes === 0) {
    const cur = await env.DB.prepare("SELECT stars FROM users WHERE id = ?").bind(from.id).first();
    return `😔 Не хватает звёзд. У тебя ${starsOf(cur || {})} ⭐`;
  }
  await env.DB.prepare("UPDATE users SET stars = COALESCE(stars, ?) + ? WHERE id = ?").bind(START_STARS, amount, to.id).run();
  await env.DB.prepare("INSERT INTO transfers (from_id, to_id, amount, ts) VALUES (?, ?, ?, ?)").bind(from.id, to.id, amount, Date.now()).run();
  if (to.tg_chat_id) await say(env, to.tg_chat_id, `💸 Тебе перевели <b>${amount}</b> ⭐\nОт: ${whoText(from)}`);
  const fresh = await env.DB.prepare("SELECT stars FROM users WHERE id = ?").bind(from.id).first();
  return `✅ Переведено <b>${amount}</b> ⭐\nКому: ${whoText(to)}\n\nОстаток: <b>${starsOf(fresh || {})}</b> ⭐`;
}

async function staffChats(env) {
  const r = await env.DB.prepare("SELECT tg_chat_id FROM users WHERE role IN ('owner', 'admin') AND tg_chat_id IS NOT NULL").all();
  const ids = (r.results || []).map((x) => x.tg_chat_id);
  if (env.ADMIN_ID && !ids.map(String).includes(String(env.ADMIN_ID))) ids.push(env.ADMIN_ID);
  return ids;
}
async function notifyStaff(env, text) {
  for (const id of await staffChats(env)) await say(env, id, text);
}

async function onPayment(env, msg, user) {
  const sp = msg.successful_payment;
  let payload = {};
  try { payload = JSON.parse(sp.invoice_payload); } catch (e) {}
  const p = PRODUCTS[payload.p];
  const userId = payload.u || (user && user.id);
  if (!p || !userId) {
    await say(env, msg.chat.id, "Оплата получена, но товар не распознан. Напиши /paysupport — разберёмся.");
    return;
  }
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO purchases (charge_id, user_id, tg_user_id, product, price, ts) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(sp.telegram_payment_charge_id, userId, msg.from.id, payload.p, sp.total_amount, Date.now()).run();
  if (!ins.meta || ins.meta.changes > 0) await applyProduct(env, userId, payload.p, 1);
  if (payload.d) {
    const dd = await getDiscount(env, userId);
    if (dd && !dd.forever) await env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(`promo:disc:${userId}`).run();
  }
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first();
  await say(env, msg.chat.id, `✅ <b>Оплата оформлена!</b>\n\nТовар: <b>${esc(p.title)}</b> — ${sp.total_amount} ⭐ Telegram Stars\nУже зачислено на аккаунт.\n\n` + balanceText(fresh), KB_MAIN);
  {
    await notifyStaff(env,
      `🛒 <b>Покупка</b>: ${esc(p.title)} — ${sp.total_amount} ⭐\nАккаунт: <code>${formatNumber(fresh.number)}</code> ${fresh.username ? "@" + esc(fresh.username) : ""}\nОт: ${esc(msg.from.first_name)} (tg ${msg.from.id})\n\nВозврат: <code>/refund ${esc(sp.telegram_payment_charge_id)}</code>`);
  }
}

async function onCallback(env, cq) {
  const chatId = cq.message.chat.id;
  const msgId = cq.message.message_id;
  const data = cq.data || "";
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  const user = await userByChat(env, chatId);
  if (!user) return say(env, chatId, "Сначала получи номер: /start");
  const edit = async (text, markup) => {
    const r = await tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, text, parse_mode: "HTML", reply_markup: markup, disable_web_page_preview: true });
    return r && r.ok ? r : say(env, chatId, text, markup);
  };

  if (data === "shop") return edit(shopText, shopMenu);
  if (data === "cat:status_badges") return edit(badgesText, badgesMenu);
  if (data.startsWith("m:")) return marketCallback(env, chatId, user, data, edit);
  if (data === "devinfo") return say(env, chatId, "⚒ Галочка <b>«Разработчик KayzoGram»</b> не продаётся — её выдаёт только команда KayzoGram тем, кто делает проект.");
  if (data.startsWith("cat:")) {
    const names = { stars: "⭐ Звёзды KayzoGram", gram: "💎 Граммы KayzoGram" };
    return edit(`<b>${names[data.slice(4)] || "Товары"}</b>\nВыбери пакет:`, categoryMenu(data.slice(4)));
  }
  if (data === "history") {
    const rows = await env.DB.prepare("SELECT * FROM purchases WHERE user_id = ? ORDER BY ts DESC LIMIT 10").bind(user.id).all();
    const list = rows.results || [];
    const text = list.length
      ? "🧾 <b>Мои покупки</b>\n\n" + list.map((x) => `• ${esc((PRODUCTS[x.product] || {}).title || x.product)} — ${x.price} ⭐ (${new Date(x.ts).toLocaleDateString("ru-RU")})${x.refunded ? " — возврат" : ""}`).join("\n")
      : "Покупок пока нет.";
    return edit(text, backBtn);
  }
  if (data.startsWith("buy:")) {
    const pid = data.slice(4);
    const owned = { verify: "verified", video: "video", seller: "seller" }[pid];
    if (owned && user[owned]) return say(env, chatId, `У тебя уже есть ${PRODUCTS[pid].title} — она навсегда, покупать ещё раз не нужно 😉`);
    if (PRODUCTS[pid]) return sendInvoice(env, chatId, user, pid);
  }
}

async function onMessage(env, msg) {
  const chatId = msg.chat.id;
  let text = (msg.text || "").trim();
  const DEEP = { shop: "🛒 Магазин", catalog: "📦 Каталог", numbers: "📱 Мои номера", ref: "👥 Рефералы", bonus: "🎁 Бонус дня", transfer: "💸 Перевод", profile: "👤 Профиль", login: "❓ Как зайти" };
  const dl = /^\/start\s+([a-z]+)$/.exec(text);
  if (dl && DEEP[dl[1]]) text = DEEP[dl[1]];
  const { user, isNew } = await getOrCreateUser(env, chatId);
  if (!user) {
    await say(env, chatId, "Не получилось выдать номер, попробуй ещё раз: /start");
    return;
  }
  if (msg.successful_payment) return onPayment(env, msg, user);
  if (isNew) await applyReferral(env, user, text);
  if (user.banned) {
    return say(env, chatId, "⛔ Твой аккаунт KayzoGram заблокирован." + (user.ban_reason ? "\nПричина: " + esc(user.ban_reason) : "") + "\n\nЕсли это ошибка — /paysupport");
  }

  if (text === "/owner") {
    const has = await env.DB.prepare("SELECT id FROM users WHERE role = 'owner'").first();
    if (has) return say(env, chatId, has.id === user.id ? "👑 Ты уже владелец KayzoGram." : "Владелец уже назначен.");
    await env.DB.prepare("UPDATE users SET role = 'owner', perms = '' WHERE id = ?").bind(user.id).run();
    await adminLog(env, user.id, "owner", user.id, "стал владельцем");
    return say(env, chatId, "👑 Готово! Ты владелец KayzoGram.\n\nПанель: войди по своему номеру <code>" + formatNumber(user.number) + "</code> на странице /admin сервера.");
  }

  // заявка в модераторы: вопросы по очереди
  const appKey = `st:app:${chatId}`;
  if (text === "/apply" || text === "📝 Стать модератором") {
    const pend = await env.DB.prepare("SELECT id FROM applications WHERE user_id = ? AND status = 'pending'").bind(user.id).first();
    if (pend) return say(env, chatId, "Твоя заявка уже на рассмотрении ⏳");
    if (user.role && user.role !== "user") return say(env, chatId, "Ты уже в команде KayzoGram 👍");
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind(appKey, JSON.stringify({ step: 0, answers: [] })).run();
    return say(env, chatId, "📝 <b>Заявка в модераторы</b>\n\n" + APPLY_QUESTIONS[0] + "\n\n<i>Отменить: /cancel</i>");
  }
  if (text === "/cancel") {
    await env.DB.prepare("DELETE FROM settings WHERE k IN (?, ?, ?, ?)").bind(appKey, `st:sup:${chatId}`, `st:promo:${chatId}`, `st:pay:${chatId}`).run();
    return say(env, chatId, "Отменено.", KB_MAIN);
  }

  // промокоды: «🎟 Промокод» → следующее сообщение = код, или сразу /promo КОД
  const promoKey = `st:promo:${chatId}`;
  if (text === "🎟 Промокод" || text === "/promo") {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, '1')").bind(promoKey).run();
    return say(env, chatId, "🎟 Отправь промокод одним сообщением.\n\n<i>Отменить: /cancel</i>");
  }
  if (text.startsWith("/promo ")) return say(env, chatId, await redeemPromo(env, user, text.slice(7)), KB_MAIN);
  if (text && !text.startsWith("/")) {
    const ps = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(promoKey).first();
    if (ps) {
      await env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(promoKey).run();
      return say(env, chatId, await redeemPromo(env, user, text), KB_MAIN);
    }
  }

  // перевод звёзд: «💸 Перевод» → номер или @юзернейм → сумма; или сразу /send НОМЕР СУММА
  const payKey = `st:pay:${chatId}`;
  if (text === "💸 Перевод" || text === "/send") {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind(payKey, JSON.stringify({ step: 1 })).run();
    return say(env, chatId, `💸 <b>Перевод звёзд</b>\nУ тебя: <b>${starsOf(user)}</b> ⭐\n\nОтправь номер KayzoGram получателя (например <code>+999 1234 5678</code>) или его @юзернейм.\n\n<i>Отменить: /cancel</i>`);
  }
  if (text.startsWith("/send ")) {
    const parts = text.slice(6).trim().split(/\s+/);
    const amount = parseInt(parts.pop(), 10);
    const to = await findRecipient(env, parts.join(" "));
    if (!to) return say(env, chatId, "Не нашёл получателя. Пример: <code>/send +999 1234 5678 100</code>", KB_MAIN);
    return say(env, chatId, await transferStars(env, user, to.id, amount), KB_MAIN);
  }
  if (text && !text.startsWith("/")) {
    const pst = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(payKey).first();
    if (pst && MENU_TEXTS.includes(text)) {
      await env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(payKey).run();
    } else if (pst) {
      const st = JSON.parse(pst.v);
      if (st.step === 1) {
        const to = await findRecipient(env, text);
        if (!to) return say(env, chatId, "Не нашёл такого пользователя 🤔 Проверь номер или @юзернейм и отправь ещё раз.\n\n<i>Отменить: /cancel</i>");
        if (to.id === user.id) return say(env, chatId, "Себе переводить нельзя 🙂 Отправь номер другого человека.");
        if (to.banned) return say(env, chatId, "Этот аккаунт заблокирован, перевести ему нельзя.");
        await env.DB.prepare("UPDATE settings SET v = ? WHERE k = ?").bind(JSON.stringify({ step: 2, to: to.id }), payKey).run();
        return say(env, chatId, `Получатель: <b>${whoText(to)}</b>\n\nСколько звёзд перевести? У тебя ${starsOf(user)} ⭐`);
      }
      const amount = parseInt(digitsOnly(text), 10);
      if (!amount) return say(env, chatId, "Напиши число звёзд, например <code>100</code>.");
      await env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(payKey).run();
      return say(env, chatId, await transferStars(env, user, st.to, amount), KB_MAIN);
    }
  }
  if (text && !text.startsWith("/")) {
    const st = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(appKey).first();
    if (st) {
      const a = JSON.parse(st.v);
      a.answers.push(text.slice(0, 500));
      a.step++;
      if (a.step < APPLY_QUESTIONS.length) {
        await env.DB.prepare("UPDATE settings SET v = ? WHERE k = ?").bind(JSON.stringify(a), appKey).run();
        return say(env, chatId, APPLY_QUESTIONS[a.step]);
      }
      await env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(appKey).run();
      await env.DB.prepare("INSERT INTO applications (user_id, answers, created) VALUES (?, ?, ?)").bind(user.id, JSON.stringify(a.answers), Date.now()).run();
      await notifyStaff(env, `📝 Новая заявка в модераторы от <code>${formatNumber(user.number)}</code> ${user.name ? esc(user.name) : ""}. Посмотри в панели → «Заявки».`);
      return say(env, chatId, "✅ Заявка отправлена! Ответ придёт сюда.", KB_MAIN);
    }
  }

  // поддержка: следующее сообщение после /paysupport уходит админу
  const supKey = `st:sup:${chatId}`;
  if (text === "/paysupport") {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, '1')").bind(supKey).run();
    return say(env, chatId, "🆘 Опиши проблему одним сообщением — ответ придёт сюда. Для возврата укажи, какую покупку вернуть.");
  }
  if (text && !text.startsWith("/")) {
    let st = null;
    try { st = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(supKey).first(); } catch (e) {}
    if (st) {
      await env.DB.prepare("DELETE FROM settings WHERE k = ?").bind(supKey).run();
      {
        await notifyStaff(env, `🆘 <b>Поддержка</b> от ${esc(msg.from.first_name)} (tg ${msg.from.id}), аккаунт <code>${formatNumber(user.number)}</code>:\n\n${esc(text)}\n\nОтветить: <code>/reply ${chatId} текст</code>`);
      }
      return say(env, chatId, "Сообщение отправлено, ответ придёт сюда 👌", KB_MAIN);
    }
  }

  if (text.startsWith("/help")) {
    return say(env, chatId,
      "ℹ️ <b>KayzoGram</b>\n\n📱 Мой номер — показать номер для входа\n🛒 Магазин — звёзды, граммы, статусы\n💰 Баланс — что есть на аккаунте\n🎟 Промокод — активировать промокод\n💸 Перевод — отправить звёзды другу\n/paysupport — поддержка и возвраты\n/terms — условия покупок\n/apply — стать модератором\n\nКак войти:\n1. Открой приложение KayzoGram\n2. Введи свой номер\n3. Код для входа придёт сюда",
      KB_MAIN);
  }
  if (text === "👤 Профиль" || text === "/profile") return sendProfile(env, chatId, user);
  if (text === "📱 Мои номера" || text === "/numbers") return say(env, chatId, await myNumbersText(env, chatId, user), myNumbersMenu());
  if (text === "📦 Каталог" || text === "/catalog") return say(env, chatId, catalogText, catalogMenu());
  if (text === "🎁 Бонус дня" || text === "/bonus") return say(env, chatId, await dailyBonus(env, user), KB_MAIN);
  if (text === "👥 Рефералы" || text === "/ref") return say(env, chatId, await referralText(env, user), KB_MAIN);
  if (text === "❓ Как зайти" || text === "/login") return say(env, chatId, loginHelpText(user), KB_MAIN);
  if (text === "🛒 Магазин" || text === "/shop") return say(env, chatId, shopText, shopMenu);
  if (text === "💰 Баланс" || text === "/balance") return say(env, chatId, balanceText(user), KB_MAIN);
  if (text === "ℹ️ О нас" || text === "/about") return say(env, chatId, ABOUT, KB_MAIN);
  if (text === "/terms") return say(env, chatId, TERMS, KB_MAIN);

  // ----- команды админа -----
  if (user.role === "owner" || user.role === "admin") {
    if (text === "/server") {
      const g = (k) => ociGet(env, k);
      const done = await g("oci:done");
      const pause = Number((await g("oci:pause_until")) || 0);
      const last = (await g("oci:last")) || "ещё не было";
      const lastT = last.replace(/^(\S+Z)/, (m) => new Date(m).toLocaleTimeString("ru-RU", { timeZone: "Asia/Almaty" }));
      return say(env, chatId, done
        ? `🎉 Сервер готов! IP: <code>${esc(done)}</code>`
        : `🔎 <b>Поиск сервера Oracle</b>\n\nКлюч: ${env.OCI_KEY ? "✅" : "❌ нет"}\nПопыток: <b>${Number((await g("oci:n")) || 0)}</b>${pause > Date.now() ? "\n⏸ Пауза до " + new Date(pause).toLocaleTimeString("ru-RU", { timeZone: "Asia/Almaty" }) : ""}\n\nПоследняя: ${esc(lastT)}`);
    }
    if (text.startsWith("/addnft ")) {
      const [, raw, pr] = text.split(/\s+/);
      const u = String(raw || "").replace(/^@/, "").toLowerCase();
      const price = parseInt(pr, 10);
      if (!/^[a-z0-9_]{2,32}$/.test(u) || !(price > 0)) return say(env, chatId, "Пример: <code>/addnft kayzo 5000</code>");
      const taken = await env.DB.prepare("SELECT id FROM users WHERE lower(username) = ?").bind(u).first();
      if (taken) return say(env, chatId, "Этот юзернейм уже занят пользователем.");
      await env.DB.prepare("INSERT OR REPLACE INTO nft_usernames (username, price, owner_id, bought) VALUES (?, ?, 0, 0)").bind(u, price).run();
      return say(env, chatId, `✅ NFT-юзернейм @${esc(u)} выставлен за ${price} ⭐`);
    }
    if (text.startsWith("/delnft ")) {
      const u = text.slice(8).trim().replace(/^@/, "").toLowerCase();
      await env.DB.prepare("DELETE FROM nft_usernames WHERE username = ? AND COALESCE(owner_id, 0) = 0").bind(u).run();
      return say(env, chatId, "Снято с продажи (если не было куплено).");
    }
    if (text.startsWith("/addnum ")) {
      const parts = text.slice(8).trim().split(/\s+/);
      const price = parseInt(parts.pop(), 10);
      const n = digitsOnly(parts.join(""));
      if (!/^(999|888)\d{8}$/.test(n) || !(price > 0)) return say(env, chatId, "Пример: <code>/addnum +888 7777 7777 20000</code>");
      const taken = await env.DB.prepare("SELECT id FROM users WHERE number = ?").bind(n).first();
      if (taken) return say(env, chatId, "Этот номер уже у кого-то есть.");
      await env.DB.prepare("INSERT OR REPLACE INTO numbers_sale (number, price, sold) VALUES (?, ?, 0)").bind(n, price).run();
      return say(env, chatId, `✅ Номер ${formatNumber(n)} выставлен за ${price} ⭐`);
    }
    if (text.startsWith("/reply ")) {
      const [, to, ...rest] = text.split(" ");
      await say(env, to, `💬 <b>Поддержка KayzoGram:</b>\n${esc(rest.join(" "))}`);
      return say(env, chatId, "Отправлено ✅");
    }
    if (text.startsWith("/refund ")) {
      const charge = text.slice(8).trim();
      const pr = await env.DB.prepare("SELECT * FROM purchases WHERE charge_id = ?").bind(charge).first();
      if (!pr) return say(env, chatId, "Покупка не найдена");
      if (pr.refunded) return say(env, chatId, "Уже возвращено");
      const r = await tg(env, "refundStarPayment", { user_id: pr.tg_user_id, telegram_payment_charge_id: charge });
      if (!r.ok) return say(env, chatId, `Ошибка: ${esc(r.description)}`);
      await env.DB.prepare("UPDATE purchases SET refunded = 1 WHERE charge_id = ?").bind(charge).run();
      if (PRODUCTS[pr.product]) await applyProduct(env, pr.user_id, pr.product, -1);
      await say(env, pr.tg_user_id, "↩️ Звёзды за покупку возвращены, товар снят с аккаунта.");
      return say(env, chatId, "Возврат сделан ✅");
    }
  }

  // /start, /number, «Мой номер» и всё остальное — показываем номер
  return say(env, chatId, numberText(user, isNew), KB_MAIN);
}

async function handleTelegram(req, env) {
  const secret = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (secret !== (await webhookSecret(env))) return new Response("forbidden", { status: 403 });
  const update = await req.json().catch(() => null);
  if (!update) return new Response("ok");
  try {
    await ensureSchema(env);
    await loadCfg(env);
    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;
      let ok = false;
      try { ok = !!PRODUCTS[JSON.parse(q.invoice_payload).p]; } catch (e) {}
      await tg(env, "answerPreCheckoutQuery", ok
        ? { pre_checkout_query_id: q.id, ok: true }
        : { pre_checkout_query_id: q.id, ok: false, error_message: "Товар не найден, попробуй ещё раз" });
    } else if (update.callback_query && update.callback_query.message && update.callback_query.message.chat.type === "private") {
      await onCallback(env, update.callback_query);
    } else if (update.message && update.message.chat && update.message.chat.type === "private") {
      await onMessage(env, update.message);
    }
  } catch (e) {
    console.log("bot error", e && e.stack);
  }
  return new Response("ok");
}

async function tgSetup(url, env) {
  const res = {};
  res.webhook = await tg(env, "setWebhook", {
    url: `${url.origin}/tg`,
    secret_token: await webhookSecret(env),
    allowed_updates: ["message", "callback_query", "pre_checkout_query"],
  });
  res.commands = await tg(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Главное меню" },
      { command: "profile", description: "Мой профиль" },
      { command: "numbers", description: "Мои номера" },
      { command: "catalog", description: "Каталог: номера, +888, NFT-юзернеймы" },
      { command: "bonus", description: "Бонус дня" },
      { command: "ref", description: "Рефералы" },
      { command: "login", description: "Как зайти в KayzoGram" },
      { command: "shop", description: "Магазин" },
      { command: "balance", description: "Баланс" },
      { command: "promo", description: "Активировать промокод" },
      { command: "send", description: "Перевести звёзды" },
      { command: "about", description: "О нас" },
      { command: "terms", description: "Условия покупок" },
      { command: "paysupport", description: "Поддержка и возвраты" },
    ],
  });
  res.short = await tg(env, "setMyShortDescription", {
    short_description: "KayzoGram: бесплатный номер, анонимные +888, NFT-юзернеймы, галочки, бонус дня 🎁",
  });
  return json(res);
}

// ====== АДМИНКА (роли и права) ======
const ALL_PERMS = [
  { key: "users.view", title: "Видеть пользователей и сводку" },
  { key: "users.ban", title: "Банить и разбанивать" },
  { key: "users.delete", title: "Удалять аккаунты" },
  { key: "stars", title: "Выдавать и забирать звёзды" },
  { key: "verify", title: "Галочки (✅ 🎬 💼), значок ⚒ и «Мажор»" },
  { key: "broadcast", title: "Рассылка всем через бота" },
  { key: "roles", title: "Назначать роли, права и разбирать заявки" },
  { key: "promo", title: "Создавать промокоды" },
  { key: "market", title: "Маркет: номера, NFT-юзернеймы, цены и бонусы" },
];
const ROLE_TITLES = { owner: "Владелец", admin: "Админ", moderator: "Модератор", user: "Пользователь" };
const ROLE_RANK = { user: 0, moderator: 1, admin: 2, owner: 3 };
const DEFAULT_PERMS = {
  owner: ALL_PERMS.map((p) => p.key),
  admin: ["users.view", "users.ban", "stars", "verify", "broadcast", "promo", "market"],
  moderator: ["users.view", "users.ban"],
  user: [],
};
const APPLY_QUESTIONS = [
  "1/3. Почему ты хочешь в команду KayzoGram?",
  "2/3. Сколько времени в день готов уделять модерации?",
  "3/3. Был ли у тебя опыт модерации чатов или каналов? Расскажи коротко.",
];

function permsOf(u) {
  const role = u.role || "user";
  if (role === "owner") return DEFAULT_PERMS.owner.slice();
  if (u.perms) {
    try {
      const list = u.perms.trim().startsWith("[") ? JSON.parse(u.perms) : u.perms.split(",").map((x) => x.trim());
      if (Array.isArray(list)) return list.filter((k) => ALL_PERMS.some((p) => p.key === k));
    } catch (e) {}
  }
  return (DEFAULT_PERMS[role] || []).slice();
}

async function adminLog(env, actorId, action, targetId, details) {
  await env.DB.prepare("INSERT INTO admin_log (actor_id, action, target_id, details, ts) VALUES (?, ?, ?, ?, ?)")
    .bind(actorId, action, targetId || null, String(details || "").slice(0, 300), Date.now()).run();
}

function adminUser(u) {
  const now = Date.now();
  return {
    id: u.id,
    name: u.name || "",
    username: u.username || "",
    number: formatNumber(u.number),
    stars: u.stars == null ? START_STARS : u.stars,
    gram: u.gram || 0,
    last_seen: u.last_seen || 0,
    role: u.role || "user",
    perms: permsOf(u),
    custom_perms: !!u.perms && (u.role || "user") !== "owner",
    verified: !!u.verified,
    dev: !!u.dev,
    video: !!u.video,
    seller: !!u.seller,
    major: majorOn(u),
    major_until: u.major_until || 0,
    banned: !!u.banned,
    ban_reason: u.ban_reason || "",
    frame: u.frame || "",
    main_id: u.main_id || 0,
    anon: !!u.anon,
    ref_by: u.ref_by || 0,
    ref_earned: u.ref_earned || 0,
    last_bonus: u.last_bonus || 0,
  };
}

async function adminApi(req, url, env, me) {
  const path = url.pathname;
  const role = me.role || "user";
  if (role === "user") return fail("Нет доступа к панели: ты не в команде KayzoGram", 403);
  const perms = permsOf(me);
  const need = (p) => perms.includes(p);
  const now = Date.now();

  if (path === "/api/admin/me") {
    return json({ me: { id: me.id, name: me.name || formatNumber(me.number), role, perms }, all_perms: ALL_PERMS, role_titles: ROLE_TITLES });
  }

  if (path === "/api/admin/stats") {
    if (!need("users.view")) return fail("Нет права смотреть сводку", 403);
    const one = async (sql, ...b) => ((await env.DB.prepare(sql).bind(...b).first()) || {}).c || 0;
    return json({
      users: await one("SELECT COUNT(*) AS c FROM users"),
      online: await one("SELECT COUNT(*) AS c FROM users WHERE last_seen > ?", now - 60000),
      active: await one("SELECT COUNT(*) AS c FROM users WHERE last_seen > ?", now - DAY),
      staff: await one("SELECT COUNT(*) AS c FROM users WHERE role IS NOT NULL AND role != 'user'"),
      banned: await one("SELECT COUNT(*) AS c FROM users WHERE banned = 1"),
      messages: await one("SELECT COUNT(*) AS c FROM messages"),
      messages_day: await one("SELECT COUNT(*) AS c FROM messages WHERE ts > ?", now - DAY),
      stars: await one("SELECT COALESCE(SUM(COALESCE(stars, ?)), 0) AS c FROM users", START_STARS),
      main_accounts: await one("SELECT COUNT(*) AS c FROM users WHERE COALESCE(main_id, 0) = 0"),
      paid_numbers: await one("SELECT COUNT(*) AS c FROM users WHERE COALESCE(main_id, 0) > 0"),
      anon_numbers: await one("SELECT COUNT(*) AS c FROM users WHERE anon = 1"),
      nft_sold: await one("SELECT COUNT(*) AS c FROM nft_usernames WHERE COALESCE(owner_id, 0) > 0"),
      nft_free: await one("SELECT COUNT(*) AS c FROM nft_usernames WHERE COALESCE(owner_id, 0) = 0"),
      nums_free: await one("SELECT COUNT(*) AS c FROM numbers_sale WHERE sold = 0"),
      referrals: await one("SELECT COUNT(*) AS c FROM users WHERE COALESCE(ref_by, 0) > 0"),
      bonus_day: await one("SELECT COUNT(*) AS c FROM users WHERE last_bonus > ?", now - DAY),
      purchases: await one("SELECT COUNT(*) AS c FROM purchases WHERE COALESCE(refunded, 0) = 0"),
      xtr: await one("SELECT COALESCE(SUM(price), 0) AS c FROM purchases WHERE COALESCE(refunded, 0) = 0"),
    });
  }

  if (path === "/api/admin/users") {
    if (!need("users.view")) return fail("Нет права смотреть пользователей", 403);
    let rows;
    if (url.searchParams.get("only") === "staff") {
      rows = await env.DB.prepare("SELECT * FROM users WHERE role IS NOT NULL AND role != 'user' ORDER BY id").all();
    } else {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) {
        rows = await env.DB.prepare("SELECT * FROM users ORDER BY id DESC LIMIT 100").all();
      } else {
        const d = digitsOnly(q);
        const t = "%" + q.replace(/^@/, "").toLowerCase().replace(/[%_]/g, "") + "%";
        rows = await env.DB.prepare(
          "SELECT * FROM users WHERE lower(COALESCE(name, '')) LIKE ? OR lower(COALESCE(username, '')) LIKE ? OR (? != '' AND number LIKE ?) ORDER BY id DESC LIMIT 100"
        ).bind(t, t, d, "%" + d + "%").all();
      }
    }
    const list = (rows.results || []).map(adminUser);
    for (const u of list) {
      const raw = (rows.results || []).find((x) => x.id === u.id);
      if (raw && raw.tg_chat_id) {
        const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE tg_chat_id = ?").bind(raw.tg_chat_id).first();
        u.numbers = (c && c.c) || 1;
      } else u.numbers = 1;
      const nf = await env.DB.prepare("SELECT username FROM nft_usernames WHERE owner_id = ?").bind(u.id).all();
      u.nfts = (nf.results || []).map((x) => x.username);
      const rc = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE ref_by = ?").bind(u.id).first();
      u.refs = (rc && rc.c) || 0;
    }
    return json({ users: list });
  }

  if (path === "/api/admin/action" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const t = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(parseInt(b.id, 10)).first();
    if (!t) return fail("Пользователь не найден", 404);
    const trole = t.role || "user";
    if (t.id !== me.id && role !== "owner" && ROLE_RANK[trole] >= ROLE_RANK[role]) return fail("Нельзя трогать того, кто не ниже тебя по роли", 403);
    if (trole === "owner" && b.action !== "stars" && b.action !== "verified" && b.action !== "dev" && b.action !== "video" && b.action !== "seller" && b.action !== "major") return fail("Владельца менять нельзя", 403);
    const a = b.action;
    const notify = (text) => (t.tg_chat_id ? say(env, t.tg_chat_id, text) : null);

    if (a === "ban" || a === "unban") {
      if (!need("users.ban")) return fail("Нет права банить", 403);
      if (t.id === me.id) return fail("Себя банить нельзя", 400);
      const reason = String(b.reason || "").trim().slice(0, 200);
      await env.DB.prepare("UPDATE users SET banned = ?, ban_reason = ? WHERE id = ?").bind(a === "ban" ? 1 : 0, a === "ban" ? reason : "", t.id).run();
      if (a === "ban") await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(t.id).run();
      await adminLog(env, me.id, a, t.id, reason);
      await notify(a === "ban" ? "⛔ Твой аккаунт KayzoGram заблокирован." + (reason ? "\nПричина: " + esc(reason) : "") : "✅ Твой аккаунт KayzoGram разблокирован.");
      return json({ ok: true });
    }
    if (a === "stars") {
      if (!need("stars")) return fail("Нет права выдавать звёзды", 403);
      const n = parseInt(b.value, 10);
      if (!n || Math.abs(n) > 10000000) return fail("Укажи число звёзд");
      await env.DB.prepare("UPDATE users SET stars = MAX(0, COALESCE(stars, ?) + ?) WHERE id = ?").bind(START_STARS, n, t.id).run();
      await adminLog(env, me.id, "stars", t.id, (n > 0 ? "+" : "") + n);
      if (n > 0) await notify(`🎁 Тебе начислено ${n} ⭐ от команды KayzoGram!`);
      return json({ ok: true });
    }
    if (a === "verified" || a === "dev" || a === "video" || a === "seller") {
      if (!need("verify")) return fail("Нет права выдавать значки", 403);
      const v = b.value === true || b.value === "true" ? 1 : 0;
      await env.DB.prepare(`UPDATE users SET ${a} = ? WHERE id = ?`).bind(v, t.id).run();
      await adminLog(env, me.id, a, t.id, v ? "выдан" : "снят");
      if (v) await notify({ verified: "✅ Твой аккаунт KayzoGram верифицирован!", dev: "⚒ Тебе выдан значок разработчика KayzoGram!", video: "🎬 Тебе выдана галочка «За видео»!", seller: "💼 Тебе выдана галочка «Продажи»!" }[a]);
      return json({ ok: true });
    }
    if (a === "major") {
      if (!need("verify")) return fail("Нет права выдавать «Мажор»", 403);
      const days = parseInt(b.value, 10) || 0;
      const until = days > 0 ? Math.max(now, t.major_until || 0) + days * DAY : 0;
      await env.DB.prepare("UPDATE users SET major_until = ?, major = ? WHERE id = ?").bind(until, days > 0 ? 1 : 0, t.id).run();
      await adminLog(env, me.id, "major", t.id, days > 0 ? `+${days} дн.` : "снят");
      if (days > 0) await notify(`👑 Тебе выдан статус «Мажор» на ${days} дн.!`);
      return json({ ok: true });
    }
    if (a === "role") {
      if (!need("roles")) return fail("Нет права назначать роли", 403);
      const nr = String(b.value);
      if (!["user", "moderator", "admin"].includes(nr)) return fail("Неизвестная роль");
      if (t.id === me.id) return fail("Свою роль менять нельзя", 400);
      if (role !== "owner" && ROLE_RANK[nr] >= ROLE_RANK[role]) return fail("Назначать роль не ниже своей может только владелец", 403);
      await env.DB.prepare("UPDATE users SET role = ?, perms = '' WHERE id = ?").bind(nr, t.id).run();
      await adminLog(env, me.id, "role", t.id, ROLE_TITLES[nr]);
      await notify(nr === "user" ? "Ты больше не в команде KayzoGram." : `🎉 Тебя назначили: <b>${ROLE_TITLES[nr]}</b> KayzoGram. Панель — на странице /admin сервера, вход по своему номеру.`);
      return json({ ok: true });
    }
    if (a === "perms") {
      if (!need("roles")) return fail("Нет права менять права", 403);
      if (t.id === me.id) return fail("Свои права менять нельзя", 400);
      const list = (Array.isArray(b.value) ? b.value : []).filter((k) => ALL_PERMS.some((p) => p.key === k));
      const extra = list.filter((k) => !perms.includes(k));
      if (extra.length) return fail("Нельзя выдать право, которого нет у тебя", 403);
      await env.DB.prepare("UPDATE users SET perms = ? WHERE id = ?").bind(JSON.stringify(list), t.id).run();
      await adminLog(env, me.id, "perms", t.id, list.join(", "));
      return json({ ok: true });
    }
    if (a === "delete") {
      if (!need("users.delete")) return fail("Нет права удалять", 403);
      if (t.id === me.id) return fail("Себя удалять нельзя", 400);
      await env.DB.prepare("DELETE FROM messages WHERE from_id = ? OR to_id = ?").bind(t.id, t.id).run();
      await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(t.id).run();
      await env.DB.prepare("DELETE FROM codes WHERE number = ?").bind(t.number).run();
      await env.DB.prepare("DELETE FROM applications WHERE user_id = ?").bind(t.id).run();
      await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(t.id).run();
      await adminLog(env, me.id, "delete", t.id, formatNumber(t.number));
      return json({ ok: true });
    }
    return fail("Неизвестное действие");
  }

  if (path === "/api/admin/broadcast" && req.method === "POST") {
    if (!need("broadcast")) return fail("Нет права на рассылку", 403);
    const b = await req.json().catch(() => ({}));
    const text = String(b.text || "").trim().slice(0, 3500);
    if (!text) return fail("Пустой текст");
    const rows = await env.DB.prepare("SELECT tg_chat_id FROM users WHERE tg_chat_id IS NOT NULL AND COALESCE(banned, 0) = 0").all();
    let sent = 0, failed = 0;
    // бесплатный Cloudflare даёт ~50 внешних запросов на один вызов — шлём первым 40
    for (const r of (rows.results || []).slice(0, 40)) {
      const res = await say(env, r.tg_chat_id, "📢 <b>KayzoGram</b>\n\n" + esc(text));
      if (res && res.ok) sent++; else failed++;
    }
    failed += Math.max(0, (rows.results || []).length - 40);
    await adminLog(env, me.id, "broadcast", null, text.slice(0, 100));
    return json({ sent, failed });
  }

  if (path === "/api/admin/applications") {
    const status = ["pending", "approved", "rejected"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "pending";
    const rows = await env.DB.prepare(
      "SELECT a.*, u.name, u.username, u.number, u.role, d.name AS decided_name FROM applications a JOIN users u ON u.id = a.user_id LEFT JOIN users d ON d.id = a.decided_by WHERE a.status = ? ORDER BY a.id DESC LIMIT 100"
    ).bind(status).all();
    const pending = ((await env.DB.prepare("SELECT COUNT(*) AS c FROM applications WHERE status = 'pending'").first()) || {}).c || 0;
    return json({
      questions: APPLY_QUESTIONS.map((q) => q.slice(5)),
      pending,
      applications: (rows.results || []).map((a) => {
        let answers = [];
        try { answers = JSON.parse(a.answers); } catch (e) {}
        return { id: a.id, name: a.name || "", username: a.username || "", number: formatNumber(a.number), role: a.role || "user", wanted: a.wanted || "moderator", created: a.created, status: a.status, answers, comment: a.comment || "", decided_name: a.decided_name || "" };
      }),
    });
  }

  if (path === "/api/admin/application" && req.method === "POST") {
    if (!need("roles")) return fail("Нет права разбирать заявки", 403);
    const b = await req.json().catch(() => ({}));
    const app = await env.DB.prepare("SELECT * FROM applications WHERE id = ?").bind(parseInt(b.id, 10)).first();
    if (!app || app.status !== "pending") return fail("Заявка не найдена или уже разобрана", 404);
    const ok = b.decision === "approve";
    const wanted = app.wanted === "admin" ? "admin" : "moderator";
    if (ok && wanted === "admin" && role !== "owner") return fail("Принять в админы может только владелец", 403);
    const comment = String(b.comment || "").trim().slice(0, 300);
    await env.DB.prepare("UPDATE applications SET status = ?, decided_by = ?, comment = ? WHERE id = ?").bind(ok ? "approved" : "rejected", me.id, comment, app.id).run();
    const t = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(app.user_id).first();
    if (ok && t && ROLE_RANK[t.role || "user"] < ROLE_RANK[wanted]) await env.DB.prepare("UPDATE users SET role = ?, perms = '' WHERE id = ?").bind(wanted, t.id).run();
    await adminLog(env, me.id, ok ? "заявка: принята" : "заявка: отклонена", app.user_id, comment);
    if (t && t.tg_chat_id) {
      await say(env, t.tg_chat_id, ok
        ? "🎉 Твою заявку приняли! Теперь ты <b>" + ROLE_TITLES[wanted] + "</b> KayzoGram. Панель — на странице /admin сервера." + (comment ? "\n\n" + esc(comment) : "")
        : "Твою заявку в команду KayzoGram отклонили." + (comment ? "\nПричина: " + esc(comment) : ""));
    }
    return json({ ok: true });
  }

  if (path === "/api/admin/promos") {
    if (!need("promo")) return fail("Нет права на промокоды", 403);
    if (req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (b.action === "create") {
        const kind = String(b.kind || "");
        if (!PROMO_KINDS[kind]) return fail("Выбери, что даёт промокод");
        const value = parseInt(b.value, 10);
        if (!(value >= 1 && value <= PROMO_MAX[kind])) return fail(`Значение должно быть от 1 до ${PROMO_MAX[kind]}`);
        const code = normCode(b.code) || "KG" + randomHex(3).toUpperCase();
        if (code.length < 3) return fail("Промокод минимум из 3 символов");
        const maxUses = Math.max(0, parseInt(b.max_uses, 10) || 0);
        const days = Math.max(0, parseInt(b.days, 10) || 0);
        if (await env.DB.prepare("SELECT code FROM promos WHERE code = ?").bind(code).first()) return fail("Такой промокод уже есть");
        await env.DB.prepare("INSERT INTO promos (code, kind, value, max_uses, uses, expires, active, created_by, created) VALUES (?, ?, ?, ?, 0, ?, 1, ?, ?)")
          .bind(code, kind, value, maxUses, days ? now + days * DAY : 0, me.id, now).run();
        await adminLog(env, me.id, "промокод создан", null, `${code}: ${PROMO_KINDS[kind]} ${value}, активаций ${maxUses || "∞"}`);
        return json({ ok: true, code });
      }
      const code = normCode(b.code);
      if (!(await env.DB.prepare("SELECT code FROM promos WHERE code = ?").bind(code).first())) return fail("Промокод не найден", 404);
      if (b.action === "toggle") {
        await env.DB.prepare("UPDATE promos SET active = 1 - COALESCE(active, 1) WHERE code = ?").bind(code).run();
        await adminLog(env, me.id, "промокод вкл/выкл", null, code);
        return json({ ok: true });
      }
      if (b.action === "delete") {
        await env.DB.prepare("DELETE FROM promos WHERE code = ?").bind(code).run();
        await env.DB.prepare("DELETE FROM promo_uses WHERE code = ?").bind(code).run();
        await adminLog(env, me.id, "промокод удалён", null, code);
        return json({ ok: true });
      }
      return fail("Неизвестное действие");
    }
    const rows = await env.DB.prepare("SELECT p.*, u.name AS author FROM promos p LEFT JOIN users u ON u.id = p.created_by ORDER BY p.created DESC LIMIT 200").all();
    return json({ kinds: PROMO_KINDS, promos: rows.results || [] });
  }

  if (path === "/api/admin/market") {
    if (!need("market")) return fail("Нет права на маркет", 403);
    await loadCfg(env);
    if (req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const a = String(b.action || "");
      const price = parseInt(b.price, 10);
      if (a === "cfg") {
        const c = {};
        for (const k of Object.keys(CFG_DEFAULT)) {
          const v = parseInt(b.cfg && b.cfg[k], 10);
          if (!(v >= 0 && v <= 10000000)) return fail("Неверное значение: " + CFG_TITLES[k]);
          c[k] = v;
        }
        if (c.max_numbers < 1) return fail("Максимум номеров — хотя бы 1");
        await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('cfg:market', ?)").bind(JSON.stringify(c)).run();
        await adminLog(env, me.id, "маркет: цены и бонусы", null, Object.entries(c).map(([k, v]) => k + "=" + v).join(", "));
        return json({ ok: true });
      }
      if (a === "nft_add") {
        const u = String(b.username || "").trim().replace(/^@/, "").toLowerCase();
        if (!/^[a-z0-9_]{2,32}$/.test(u)) return fail("Юзернейм: 2–32 символа, латиница, цифры, _");
        if (!(price > 0)) return fail("Укажи цену в ⭐");
        if (await env.DB.prepare("SELECT id FROM users WHERE lower(username) = ?").bind(u).first()) return fail("Этот юзернейм уже занят пользователем");
        if (await env.DB.prepare("SELECT username FROM nft_usernames WHERE username = ?").bind(u).first()) return fail("Такой NFT-юзернейм уже есть");
        await env.DB.prepare("INSERT INTO nft_usernames (username, price, owner_id, bought) VALUES (?, ?, 0, 0)").bind(u, price).run();
        await adminLog(env, me.id, "NFT-юзернейм выставлен", null, `@${u} за ${price} ⭐`);
        return json({ ok: true });
      }
      if (a === "nft_price" || a === "nft_delete" || a === "nft_revoke") {
        const u = String(b.username || "").toLowerCase();
        const n = await env.DB.prepare("SELECT * FROM nft_usernames WHERE username = ?").bind(u).first();
        if (!n) return fail("Не найден", 404);
        if (a === "nft_price") {
          if (!(price > 0)) return fail("Укажи цену в ⭐");
          await env.DB.prepare("UPDATE nft_usernames SET price = ? WHERE username = ?").bind(price, u).run();
          await adminLog(env, me.id, "NFT-юзернейм: цена", null, `@${u} → ${price} ⭐`);
        } else if (a === "nft_delete") {
          if (n.owner_id) return fail("Он уже куплен — сначала заберите его у владельца");
          await env.DB.prepare("DELETE FROM nft_usernames WHERE username = ?").bind(u).run();
          await adminLog(env, me.id, "NFT-юзернейм снят с продажи", null, "@" + u);
        } else {
          if (!n.owner_id) return fail("Он ещё не куплен");
          await env.DB.prepare("UPDATE nft_usernames SET owner_id = 0, bought = 0 WHERE username = ?").bind(u).run();
          await env.DB.prepare("UPDATE users SET username = NULL WHERE id = ? AND username = ?").bind(n.owner_id, u).run();
          const ow = await env.DB.prepare("SELECT tg_chat_id FROM users WHERE id = ?").bind(n.owner_id).first();
          if (b.refund) await refundStars(env, n.owner_id, n.price);
          if (ow && ow.tg_chat_id) await say(env, ow.tg_chat_id, `💠 NFT-юзернейм @${esc(u)} забран командой KayzoGram.` + (b.refund ? ` Возвращено ${n.price} ⭐.` : ""));
          await adminLog(env, me.id, "NFT-юзернейм забран", n.owner_id, "@" + u + (b.refund ? `, возврат ${n.price} ⭐` : ""));
        }
        return json({ ok: true });
      }
      if (a === "num_add") {
        const n = digitsOnly(b.number);
        if (!/^(999|888)\d{8}$/.test(n)) return fail("Номер: +999 XXXX XXXX или +888 XXXX XXXX");
        if (!(price > 0)) return fail("Укажи цену в ⭐");
        if (await env.DB.prepare("SELECT id FROM users WHERE number = ?").bind(n).first()) return fail("Этот номер уже у кого-то есть");
        await env.DB.prepare("INSERT OR REPLACE INTO numbers_sale (number, price, sold) VALUES (?, ?, 0)").bind(n, price).run();
        await adminLog(env, me.id, "номер выставлен", null, `${formatNumber(n)} за ${price} ⭐`);
        return json({ ok: true });
      }
      if (a === "num_price" || a === "num_delete") {
        const n = digitsOnly(b.number);
        const row = await env.DB.prepare("SELECT * FROM numbers_sale WHERE number = ?").bind(n).first();
        if (!row) return fail("Не найден", 404);
        if (row.sold) return fail("Номер уже продан");
        if (a === "num_price") {
          if (!(price > 0)) return fail("Укажи цену в ⭐");
          await env.DB.prepare("UPDATE numbers_sale SET price = ? WHERE number = ?").bind(price, n).run();
          await adminLog(env, me.id, "номер: цена", null, `${formatNumber(n)} → ${price} ⭐`);
        } else {
          await env.DB.prepare("DELETE FROM numbers_sale WHERE number = ?").bind(n).run();
          await adminLog(env, me.id, "номер снят с продажи", null, formatNumber(n));
        }
        return json({ ok: true });
      }
      return fail("Неизвестное действие");
    }
    const nfts = await env.DB.prepare("SELECT n.*, u.name AS owner_name, u.number AS owner_number FROM nft_usernames n LEFT JOIN users u ON u.id = n.owner_id ORDER BY (COALESCE(n.owner_id, 0) > 0), n.price DESC").all();
    const nums = await env.DB.prepare("SELECT * FROM numbers_sale ORDER BY sold, number").all();
    const bought = await env.DB.prepare("SELECT u.id, u.number, u.anon, u.created, m.name AS main_name, m.number AS main_number FROM users u LEFT JOIN users m ON m.id = u.main_id WHERE COALESCE(u.main_id, 0) > 0 ORDER BY u.id DESC LIMIT 100").all();
    return json({
      cfg: CFG, cfg_titles: CFG_TITLES,
      nfts: (nfts.results || []).map((x) => ({ ...x, owner_number: x.owner_number ? formatNumber(x.owner_number) : "" })),
      numbers: (nums.results || []).map((x) => ({ ...x, pretty: formatNumber(x.number) })),
      bought: (bought.results || []).map((x) => ({ ...x, number: formatNumber(x.number), main_number: x.main_number ? formatNumber(x.main_number) : "" })),
    });
  }

  if (path === "/api/admin/log") {
    const rows = await env.DB.prepare(
      "SELECT l.*, u.name AS actor_name FROM admin_log l LEFT JOIN users u ON u.id = l.actor_id ORDER BY l.id DESC LIMIT 100"
    ).all();
    return json({ log: rows.results || [] });
  }

  return fail("Не найдено", 404);
}

// ====== ЗАЯВКИ С САЙТА ======
async function applyApi(req, env, me) {
  const last = await env.DB.prepare("SELECT * FROM applications WHERE user_id = ? ORDER BY id DESC LIMIT 1").bind(me.id).first();
  if (req.method !== "POST") {
    return json({
      name: me.name || "",
      number: formatNumber(me.number),
      role: me.role || "user",
      role_title: ROLE_TITLES[me.role || "user"],
      questions: APPLY_QUESTIONS.map((q) => q.slice(5)),
      application: last ? { status: last.status, wanted: last.wanted || "moderator", comment: last.comment || "" } : null,
    });
  }
  if ((me.role || "user") !== "user") return fail("Ты уже в команде KayzoGram");
  if (last && last.status === "pending") return fail("Твоя заявка уже на рассмотрении");
  const b = await req.json().catch(() => ({}));
  const wanted = b.role === "admin" ? "admin" : "moderator";
  const answers = (Array.isArray(b.answers) ? b.answers : []).slice(0, APPLY_QUESTIONS.length).map((a) => String(a || "").trim().slice(0, 500));
  if (answers.length < APPLY_QUESTIONS.length || answers.some((a) => a.length < 2)) return fail("Ответь на все вопросы");
  await env.DB.prepare("INSERT INTO applications (user_id, answers, created, wanted) VALUES (?, ?, ?, ?)").bind(me.id, JSON.stringify(answers), Date.now(), wanted).run();
  await notifyStaff(env, `📝 Новая заявка с сайта: <b>${ROLE_TITLES[wanted]}</b> от <code>${formatNumber(me.number)}</code> ${me.name ? esc(me.name) : ""}. Посмотри в панели → «Заявки».`);
  if (me.tg_chat_id) await say(env, me.tg_chat_id, `📝 Твоя заявка на должность «${ROLE_TITLES[wanted]}» отправлена! Ответ придёт сюда.`);
  return json({ ok: true });
}

// ====== API ПРИЛОЖЕНИЯ ======
async function authSend(req, env) {
  const body = await req.json().catch(() => ({}));
  const num = digitsOnly(body.number);
  if (!/^(999|888)\d{8}$/.test(num)) return fail("Номер должен быть в формате +999 XXXX XXXX или +888 XXXX XXXX");
  const bot = await botName(env);
  const user = await env.DB.prepare("SELECT id, tg_chat_id FROM users WHERE number = ?").bind(num).first();
  if (!user) return fail(`Такого номера нет. Получи номер в боте @${bot}`, 404);
  const full = await env.DB.prepare("SELECT banned, ban_reason FROM users WHERE id = ?").bind(user.id).first();
  if (full && full.banned) return fail("Аккаунт заблокирован" + (full.ban_reason ? ": " + full.ban_reason : ""), 403);
  const now = Date.now();
  const prev = await env.DB.prepare("SELECT created FROM codes WHERE number = ?").bind(num).first();
  if (prev && now - prev.created < CODE_RESEND) {
    const wait = Math.ceil((CODE_RESEND - (now - prev.created)) / 1000);
    return fail(`Подожди ${wait} сек. перед новым кодом`, 429);
  }
  const code = randomDigits(5);
  await env.DB.prepare("INSERT OR REPLACE INTO codes (number, code, created, expires, attempts) VALUES (?, ?, ?, ?, 0)")
    .bind(num, code, now, now + CODE_TTL).run();
  const sent = await tg(env, "sendMessage", {
    chat_id: user.tg_chat_id,
    parse_mode: "HTML",
    text: `🔐 Код для входа в KayzoGram: <code>${code}</code>\n\nНикому не сообщай этот код. Если ты не входил — просто проигнорируй сообщение.`,
  });
  if (!sent.ok) {
    await env.DB.prepare("DELETE FROM codes WHERE number = ?").bind(num).run();
    return fail(`Не удалось отправить код. Напиши боту @${bot} команду /start`, 502);
  }
  return json({ ok: true, bot, number: formatNumber(num) });
}

// Код входа для приложения на сервере Teamgram: сервер присылает номер и код, бот отправляет код владельцу
async function teamgramCode(req, env) {
  const b = await req.json().catch(() => ({}));
  const num = digitsOnly(b.number);
  const code = String(b.code || "");
  if (!/^(999|888)\d{8}$/.test(num) || !/^\d{5}$/.test(code)) return fail("bad request");
  const u = await env.DB.prepare("SELECT id, tg_chat_id, banned FROM users WHERE number = ?").bind(num).first();
  if (!u || !u.tg_chat_id) return fail("not found", 404);
  if (u.banned) return fail("banned", 403);
  const key = `tgc:${num}`;
  const now = Date.now();
  const last = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(key).first();
  if (last && now - Number(last.v) < 20000) return fail("flood", 429);
  await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind(key, String(now)).run();
  const sent = await tg(env, "sendMessage", {
    chat_id: u.tg_chat_id,
    parse_mode: "HTML",
    text: `🔐 Код для входа в приложение KayzoGram: <code>${code}</code>\nНомер: <code>${formatNumber(num)}</code>\n\nНикому не сообщай этот код. Если ты не входил — просто проигнорируй сообщение.`,
  });
  if (!sent.ok) return fail("send failed", 502);
  return json({ ok: true });
}

async function authVerify(req, env) {
  const body = await req.json().catch(() => ({}));
  const num = digitsOnly(body.number);
  const code = digitsOnly(body.code);
  const now = Date.now();
  const row = await env.DB.prepare("SELECT * FROM codes WHERE number = ?").bind(num).first();
  if (!row || row.expires < now) return fail("Код истёк, запроси новый");
  if (row.attempts >= MAX_ATTEMPTS) {
    await env.DB.prepare("DELETE FROM codes WHERE number = ?").bind(num).run();
    return fail("Слишком много попыток, запроси новый код");
  }
  if (row.code !== code) {
    await env.DB.prepare("UPDATE codes SET attempts = attempts + 1 WHERE number = ?").bind(num).run();
    return fail("Неверный код");
  }
  await env.DB.prepare("DELETE FROM codes WHERE number = ?").bind(num).run();
  const user = await env.DB.prepare("SELECT * FROM users WHERE number = ?").bind(num).first();
  if (!user) return fail("Аккаунт не найден", 404);
  const token = randomHex(32);
  await env.DB.prepare("INSERT INTO sessions (token, user_id, created) VALUES (?, ?, ?)")
    .bind(await sha256hex(token), user.id, now).run();
  await tg(env, "sendMessage", {
    chat_id: user.tg_chat_id,
    text: "✅ Выполнен вход в KayzoGram. Если это был не ты — напиши /start и сразу смени устройство.",
  });
  return json({ token, me: meUser(user) });
}

async function getUserByToken(req, env) {
  const h = req.headers.get("Authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const hash = await sha256hex(token);
  const user = await env.DB.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?").bind(hash).first();
  if (!user || user.banned) return null;
  user._token = hash;
  const now = Date.now();
  if (now - (user.last_seen || 0) > 20000) {
    await env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(now, user.id).run();
    user.last_seen = now;
  }
  return user;
}

async function updateMe(req, env, me) {
  const body = await req.json().catch(() => ({}));
  const sets = [];
  const vals = [];
  if (body.name !== undefined) {
    const name = String(body.name).trim().slice(0, 64);
    if (!name) return fail("Имя не может быть пустым");
    sets.push("name = ?");
    vals.push(name);
  }
  if (body.username !== undefined) {
    let u = String(body.username).trim().replace(/^@/, "").toLowerCase();
    if (u === "") {
      sets.push("username = NULL");
    } else {
      const nft = await env.DB.prepare("SELECT owner_id FROM nft_usernames WHERE username = ?").bind(u).first();
      if (nft && nft.owner_id !== me.id) return fail(nft.owner_id ? "Это NFT-юзернейм другого владельца" : "Это NFT-юзернейм — его можно купить в боте в «📦 Каталог»");
      if (!nft && !/^[a-z][a-z0-9_]{3,31}$/.test(u)) return fail("Юзернейм: 4–32 символа, латиница, цифры и _, начинается с буквы");
      const taken = await env.DB.prepare("SELECT id FROM users WHERE username = ? AND id != ?").bind(u, me.id).first();
      if (taken) return fail("Этот юзернейм уже занят");
      sets.push("username = ?");
      vals.push(u);
    }
  }
  if (body.bio !== undefined) {
    sets.push("bio = ?");
    vals.push(String(body.bio).trim().slice(0, 140));
  }
  if (sets.length) {
    vals.push(me.id);
    await env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).bind(...vals).run();
  }
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(me.id).first();
  return json({ me: meUser(fresh) });
}

async function search(url, env, me) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return json({ users: [] });
  const d = digitsOnly(q);
  let rows;
  if (/^[+\d\s()-]+$/.test(q) && d.length >= 3) {
    const prefix = d.startsWith("999") ? d : "999" + d;
    rows = await env.DB.prepare("SELECT * FROM users WHERE number LIKE ? AND name IS NOT NULL LIMIT 20").bind(prefix + "%").all();
  } else {
    const t = q.replace(/^@/, "").toLowerCase().replace(/[%_]/g, "");
    if (t.length < 2) return json({ users: [] });
    rows = await env.DB.prepare("SELECT * FROM users WHERE name IS NOT NULL AND (username LIKE ? OR lower(name) LIKE ?) LIMIT 20")
      .bind(t + "%", "%" + t + "%").all();
  }
  return json({ users: (rows.results || []).map((u) => publicUser(u)) });
}

async function getUser(url, env) {
  const id = parseInt(url.searchParams.get("id"), 10);
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
  if (!u) return fail("Пользователь не найден", 404);
  return json({ user: publicUser(u) });
}

async function chats(env, me) {
  const last = await env.DB.prepare(`
    SELECT m.*, CASE WHEN m.from_id = ?1 THEN m.to_id ELSE m.from_id END AS peer
    FROM messages m
    WHERE m.id IN (
      SELECT MAX(id) FROM messages
      WHERE from_id = ?1 OR to_id = ?1
      GROUP BY CASE WHEN from_id = ?1 THEN to_id ELSE from_id END
    )
    ORDER BY m.id DESC LIMIT 100`).bind(me.id).all();
  const list = last.results || [];
  const unread = await env.DB.prepare(
    "SELECT from_id, COUNT(*) AS c FROM messages WHERE to_id = ? AND read = 0 AND from_id != to_id GROUP BY from_id"
  ).bind(me.id).all();
  const unreadMap = {};
  for (const r of unread.results || []) unreadMap[r.from_id] = r.c;
  const ids = [...new Set(list.map((m) => m.peer))];
  const users = {};
  if (ids.length) {
    const ph = ids.map(() => "?").join(",");
    const us = await env.DB.prepare(`SELECT * FROM users WHERE id IN (${ph})`).bind(...ids).all();
    for (const u of us.results || []) users[u.id] = publicUser(u);
  }
  return json({
    chats: list.map((m) => ({
      peer: users[m.peer] || { id: m.peer, name: "Удалённый аккаунт" },
      last: { id: m.id, from_id: m.from_id, text: m.text, ts: m.ts, read: m.read },
      unread: unreadMap[m.peer] || 0,
    })),
  });
}

async function messages(url, env, me) {
  const peer = parseInt(url.searchParams.get("peer"), 10);
  const after = parseInt(url.searchParams.get("after") || "0", 10);
  const before = parseInt(url.searchParams.get("before") || "0", 10);
  if (!peer) return fail("Нет собеседника");
  const where = "((from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1))";
  let rows;
  if (after) {
    rows = await env.DB.prepare(`SELECT * FROM messages WHERE ${where} AND id > ?3 ORDER BY id ASC LIMIT 200`).bind(me.id, peer, after).all();
    rows = rows.results || [];
  } else {
    rows = await env.DB.prepare(`SELECT * FROM messages WHERE ${where} ${before ? "AND id < ?3" : ""} ORDER BY id DESC LIMIT 60`)
      .bind(...(before ? [me.id, peer, before] : [me.id, peer])).all();
    rows = (rows.results || []).reverse();
  }
  const readUpto = await env.DB.prepare("SELECT MAX(id) AS r FROM messages WHERE from_id = ? AND to_id = ? AND read = 1").bind(me.id, peer).first();
  const p = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(peer).first();
  return json({
    messages: rows.map((m) => ({ id: m.id, from_id: m.from_id, text: m.text, ts: m.ts })),
    read_upto: (readUpto && readUpto.r) || 0,
    peer: publicUser(p),
  });
}

async function send(req, env, me) {
  const body = await req.json().catch(() => ({}));
  const peer = parseInt(body.peer, 10);
  const text = String(body.text || "").replace(/\s+$/, "").slice(0, 4096);
  if (!text.trim()) return fail("Пустое сообщение");
  const p = await env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(peer).first();
  if (!p) return fail("Пользователь не найден", 404);
  const now = Date.now();
  const r = await env.DB.prepare("INSERT INTO messages (from_id, to_id, text, ts, read) VALUES (?, ?, ?, ?, ?)")
    .bind(me.id, peer, text, now, peer === me.id ? 1 : 0).run();
  return json({ message: { id: r.meta.last_row_id, from_id: me.id, text, ts: now } });
}

async function markRead(req, env, me) {
  const body = await req.json().catch(() => ({}));
  const peer = parseInt(body.peer, 10);
  await env.DB.prepare("UPDATE messages SET read = 1 WHERE to_id = ? AND from_id = ? AND read = 0").bind(me.id, peer).run();
  return json({ ok: true });
}

// ====== ORACLE: автопоиск бесплатного сервера (cron раз в минуту) ======
const OCI = {
  region: "eu-frankfurt-1",
  tenancy: "ocid1.tenancy.oc1..aaaaaaaa5xcldnncy7qcstmmkeeds4iwgggezohyjdwcpeeogc7wmz7uy4zq",
  user: "ocid1.user.oc1..aaaaaaaacy4dvpssyynkzcpu3a64bbnnzxfiejqap3ep3wo6egk5lwoz7sia",
  fingerprint: "3b:97:65:88:fd:01:41:fb:e6:ee:51:46:14:24:09:26",
};
// токен для /oci/* берётся из секрета Cloudflare OCI_TOKEN (в коде не хранится)
function derLen(n) { if (n < 128) return [n]; const b = []; while (n > 0) { b.unshift(n & 255); n >>= 8; } return [0x80 | b.length, ...b]; }
function pemToPkcs8(pem) {
  const pkcs1 = /BEGIN RSA PRIVATE KEY/.test(pem);
  const m = /-----BEGIN[^-]*-----([\s\S]*?)-----END/.exec(String(pem));
  const raw = Uint8Array.from(atob((m ? m[1] : String(pem)).replace(/[^A-Za-z0-9+/=]/g, "")), (c) => c.charCodeAt(0));
  if (!pkcs1) return raw;
  const head = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00, 0x04, ...derLen(raw.length)];
  const total = head.length + raw.length;
  const pre = [0x30, ...derLen(total), ...head];
  const out = new Uint8Array(pre.length + raw.length);
  out.set(pre); out.set(raw, pre.length);
  return out;
}
let ociKeyCache = null;
async function ociKey(env) {
  if (!ociKeyCache) ociKeyCache = await crypto.subtle.importKey("pkcs8", pemToPkcs8(env.OCI_KEY), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  return ociKeyCache;
}
const b64buf = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
async function oci(env, method, service, path, body) {
  const host = `${service}.${OCI.region}.oraclecloud.com`;
  const headers = { "x-date": new Date().toUTCString(), host };
  let names = ["(request-target)", "x-date", "host"];
  let data;
  if (body !== undefined) {
    data = JSON.stringify(body);
    const bytes = new TextEncoder().encode(data);
    headers["x-content-sha256"] = b64buf(await crypto.subtle.digest("SHA-256", bytes));
    headers["content-type"] = "application/json";
    headers["content-length"] = String(bytes.length);
    names = names.concat(["x-content-sha256", "content-type", "content-length"]);
  }
  const signing = names.map((n) => (n === "(request-target)" ? `(request-target): ${method.toLowerCase()} ${path}` : `${n}: ${headers[n]}`)).join("\n");
  const sig = b64buf(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await ociKey(env), new TextEncoder().encode(signing)));
  const h = { ...headers, authorization: `Signature version="1",keyId="${OCI.tenancy}/${OCI.user}/${OCI.fingerprint}",algorithm="rsa-sha256",headers="${names.join(" ")}",signature="${sig}"` };
  delete h.host;
  const r = await fetch(`https://${host}${path}`, { method, headers: h, body: data });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, data: json, text };
}
async function ociGet(env, k) { const r = await env.DB.prepare("SELECT v FROM settings WHERE k = ?").bind(k).first(); return r ? r.v : null; }
async function ociSet(env, k, v) { await env.DB.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)").bind(k, String(v)).run(); }
async function ociFinish(env, inst) {
  const q = encodeURIComponent;
  const va = await oci(env, "GET", "iaas", `/20160918/vnicAttachments?compartmentId=${q(OCI.tenancy)}&instanceId=${q(inst.id)}`);
  const vnicId = va.data && va.data[0] && va.data[0].vnicId;
  if (!vnicId) return { wait: "vnic" };
  const v = await oci(env, "GET", "iaas", `/20160918/vnics/${vnicId}`);
  const ip = v.data && v.data.publicIp;
  if (!ip) return { wait: "ip" };
  await ociSet(env, "oci:done", ip);
  await notifyStaff(env, `🎉 <b>Сервер KayzoGram готов!</b>\n\nIP: <code>${ip}</code>\nOracle, Франкфурт, 1 ядро / 6 ГБ.\n\nНапиши Claude — он поставит Teamgram.`);
  return { done: ip };
}
async function ociTick(env) {
  if (!env.OCI_KEY) return { skip: "нет секрета OCI_KEY" };
  await ensureSchema(env);
  const done = await ociGet(env, "oci:done");
  if (done) return { done };
  const now = Date.now();
  if (Number((await ociGet(env, "oci:pause_until")) || 0) > now) return { pause: true };
  const q = encodeURIComponent, c = OCI.tenancy;
  const ex = await oci(env, "GET", "iaas", `/20160918/instances?compartmentId=${q(c)}`);
  if (ex.status !== 200) {
    await ociSet(env, "oci:last", `${new Date().toISOString()} список серверов → ${ex.status} ${ex.text.slice(0, 200)}`);
    if (ex.status === 401 && !(await ociGet(env, "oci:authwarn"))) {
      await ociSet(env, "oci:authwarn", "1");
      await notifyStaff(env, "⚠️ Oracle не принял API-ключ (401). Проверь секрет OCI_KEY в Cloudflare.");
    }
    return { status: ex.status };
  }
  const alive = (ex.data || []).find((i) => ["PROVISIONING", "STARTING", "RUNNING"].includes(i.lifecycleState));
  if (alive) return alive.lifecycleState === "RUNNING" ? await ociFinish(env, alive) : { provisioning: true };
  let cfg = JSON.parse((await ociGet(env, "oci:cfg")) || "null");
  if (!cfg) {
    const ads = await oci(env, "GET", "identity", `/20160918/availabilityDomains?compartmentId=${q(c)}`);
    const sub = await oci(env, "GET", "iaas", `/20160918/subnets?compartmentId=${q(c)}`);
    const img = await oci(env, "GET", "iaas", `/20160918/images?compartmentId=${q(c)}&operatingSystem=${q("Canonical Ubuntu")}&operatingSystemVersion=22.04&shape=VM.Standard.A1.Flex&sortBy=TIMECREATED&sortOrder=DESC`);
    if (ads.status !== 200 || sub.status !== 200 || img.status !== 200 || !(sub.data || []).length || !(img.data || []).length) {
      await ociSet(env, "oci:last", `${new Date().toISOString()} настройка → ${ads.status}/${sub.status}/${img.status} ${(ads.text + " " + sub.text + " " + img.text).slice(0, 300)}`);
      return { setup: "fail" };
    }
    cfg = { ads: ads.data.map((a) => a.name), subnet: sub.data[0].id, image: img.data[0].id };
    await ociSet(env, "oci:cfg", JSON.stringify(cfg));
  }
  const n = Number((await ociGet(env, "oci:n")) || 0) + 1;
  await ociSet(env, "oci:n", n);
  const ad = cfg.ads[n % cfg.ads.length];
  const sshKey = (await ociGet(env, "oci:sshkey")) || "";
  const r = await oci(env, "POST", "iaas", "/20160918/instances", {
    availabilityDomain: ad, compartmentId: c, shape: "VM.Standard.A1.Flex", shapeConfig: { ocpus: 1, memoryInGBs: 6 },
    displayName: "kayzogram", sourceDetails: { sourceType: "image", imageId: cfg.image },
    createVnicDetails: { subnetId: cfg.subnet, assignPublicIp: true }, metadata: sshKey ? { ssh_authorized_keys: sshKey } : {},
  });
  const msg = (r.data && (r.data.message || r.data.code)) || r.text.slice(0, 200);
  await ociSet(env, "oci:last", `${new Date().toISOString()} #${n} ${ad.split("-").pop()} → ${r.status} ${msg}`);
  if (r.status === 429) await ociSet(env, "oci:pause_until", now + 5 * 60000);
  if (r.status === 200) await notifyStaff(env, "🚀 Oracle начал создавать сервер KayzoGram! Через пару минут пришлю IP.");
  return { n, status: r.status, msg };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    ORIGIN = url.origin;
    if (path === "/banner.jpg") { const br = await fetch("https://raw.githubusercontent.com/andreevamariya1987-bot/teamgram-android/teamgram2/kayzo-banner.jpg", { cf: { cacheTtl: 86400, cacheEverything: true } }); return new Response(br.body, { status: br.status, headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" } }); }
    if (path === "/logo.jpg" || path === "/logo.png") { const png = path === "/logo.png"; const lr = await fetch("https://raw.githubusercontent.com/andreevamariya1987-bot/teamgram-android/teamgram2/" + (png ? "kayzo-logo-512.png" : "kayzo-logo.jpg"), { cf: { cacheTtl: 86400, cacheEverything: true } }); return new Response(lr.body, { status: lr.status, headers: { "content-type": png ? "image/png" : "image/jpeg", "cache-control": "public, max-age=86400", "access-control-allow-origin": "*" } }); }
    try {
      if (path === "/tg" || path.startsWith("/api/")) await ensureSchema(env);
      if (path === "/web" || path === "/web/" || path === "/app") return new Response(WEB_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/admin" || path === "/admin/") return new Response(ADMIN_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/tg" && req.method === "POST") return await handleTelegram(req, env);
      if (path === "/tg-setup") return await tgSetup(url, env);
      if (path === "/" || path === "/team") return new Response(SITE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/oci/status") {
        await ensureSchema(env);
        const g = (k) => ociGet(env, k);
        return json({ key: !!env.OCI_KEY, ssh: !!(await g("oci:sshkey")), tries: Number((await g("oci:n")) || 0), last: await g("oci:last"), done: await g("oci:done") });
      }
      if (path === "/oci/sshkey" && req.method === "POST") {
        if (!env.OCI_TOKEN || req.headers.get("x-kg-token") !== env.OCI_TOKEN) return fail("forbidden", 403);
        const k = (await req.text()).trim();
        if (!/^ssh-(rsa|ed25519) /.test(k)) return fail("не похоже на ssh-ключ");
        await ensureSchema(env);
        await ociSet(env, "oci:sshkey", k);
        return json({ ok: true });
      }
      if (path === "/oci/tick") {
        if (!env.OCI_TOKEN || url.searchParams.get("t") !== env.OCI_TOKEN) return fail("forbidden", 403);
        return json(await ociTick(env));
      }
      if (path === "/health") return new Response("KayzoGram server работает ✅", { headers: { "content-type": "text/plain; charset=utf-8" } });
      if (path === "/api/info") return json({ bot: await botName(env), version: 2 });
      if (path === "/api/auth/send" && req.method === "POST") return await authSend(req, env);
      if (path === "/api/teamgram/code" && req.method === "POST") return await teamgramCode(req, env);
      if (path === "/api/auth/verify" && req.method === "POST") return await authVerify(req, env);
      if (path.startsWith("/api/")) {
        const me = await getUserByToken(req, env);
        if (!me) return fail("Нужно войти заново", 401);
        if (path === "/api/me" && req.method === "GET") return json({ me: meUser(me) });
        if (path === "/api/me" && req.method === "POST") return await updateMe(req, env, me);
        if (path === "/api/logout" && req.method === "POST") {
          await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(me._token).run();
          return json({ ok: true });
        }
        if (path.startsWith("/api/admin/")) return await adminApi(req, url, env, me);
        if (path === "/api/apply") return await applyApi(req, env, me);
        if (path === "/api/numbers") {
          const rows = me.tg_chat_id ? ((await env.DB.prepare("SELECT id, number, main_id, anon FROM users WHERE tg_chat_id = ? ORDER BY COALESCE(main_id, 0), id").bind(me.tg_chat_id).all()).results || []) : [me];
          return json({ numbers: rows.map((r) => ({ number: formatNumber(r.number), main: !r.main_id, anon: !!r.anon, current: r.id === me.id })) });
        }
        if (path === "/api/search") return await search(url, env, me);
        if (path === "/api/user") return await getUser(url, env);
        if (path === "/api/chats") return await chats(env, me);
        if (path === "/api/messages") return await messages(url, env, me);
        if (path === "/api/send" && req.method === "POST") return await send(req, env, me);
        if (path === "/api/read" && req.method === "POST") return await markRead(req, env, me);
      }
      return fail("Не найдено", 404);
    } catch (e) {
      return fail("Ошибка сервера: " + (e && e.message ? e.message : e), 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(ociTick(env).catch((e) => console.log("oci error", e && e.stack)));
  },
};

const ADMIN_HTML = String.raw`<!DOCTYPE html>
<html lang="ru"><head>
<meta charset="utf-8"><link rel="icon" href="/logo.jpg"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>KayzoGram — панель</title>
<style>
:root{--bg:#0f1420;--panel:#171d2b;--panel2:#1e2638;--line:#252e43;--text:#eef1f7;--muted:#8a94ab;--accent:#7b61ff;--ok:#4fd18b;--bad:#ff5d6c;--gold:#ffd257}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 -apple-system,Roboto,"Segoe UI",sans-serif}
a{color:#9d8bff}button{font:inherit;color:inherit;cursor:pointer;border:0;border-radius:10px;padding:8px 13px;background:var(--panel2)}
button:active{opacity:.8}button[disabled]{opacity:.45;cursor:default}
.btn{background:var(--accent);color:#fff;font-weight:600}.btn.red{background:#4a2430;color:var(--bad)}
input,textarea,select{font:inherit;color:var(--text);background:var(--panel);border:1.5px solid var(--line);border-radius:10px;padding:10px 12px;outline:0;width:100%}
input:focus,textarea:focus,select:focus{border-color:var(--accent)}
.hidden{display:none!important}.muted{color:var(--muted)}.err{color:var(--bad);min-height:22px;font-size:14px}
.wrap{max-width:1000px;margin:0 auto;padding:16px}
.login{max-width:380px;margin:12vh auto;text-align:center;padding:20px}
.logo{width:84px;height:84px;margin:0 auto 14px;border-radius:50%;background:linear-gradient(135deg,#9d8bff,#5a3df0);display:flex;align-items:center;justify-content:center;font-size:44px;font-weight:800}
header{display:flex;align-items:center;gap:12px;padding:12px 16px;background:var(--panel);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5;flex-wrap:wrap}
header h1{font-size:18px;margin:0;flex:1}
.tag{font-size:12px;padding:3px 9px;border-radius:20px;background:var(--panel2);color:var(--muted)}
.tag.owner{background:#3a2a10;color:var(--gold)}.tag.admin{background:#2a2250;color:#9d8bff}.tag.moderator{background:#10322a;color:var(--ok)}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:14px 0}
.tabs button.on{background:var(--accent);color:#fff}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px}
.card b{display:block;font-size:26px}
.row{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:10px}
.row .top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.name{font-weight:600}.sub{color:var(--muted);font-size:13.5px;margin-top:3px}
.acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
.perm{display:flex;align-items:center;gap:8px;padding:5px 0;font-size:14.5px}
.perm input{width:auto}
.bar{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}.bar input{flex:1;min-width:180px}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#283046;padding:10px 18px;border-radius:20px;font-size:14px;max-width:90%;text-align:center}
</style></head><body>

<section id="login" class="login">
  <div class="logo" style="background:url(/logo.jpg) center/cover;font-size:0">K</div>
  <h2>Панель KayzoGram</h2>
  <p class="muted">Вход по твоему номеру — код придёт в бота</p>
  <div id="step1">
    <input id="num" inputmode="numeric" placeholder="+999 1234 5678" autocomplete="off">
    <div id="e1" class="err"></div>
    <button class="btn" style="width:100%" onclick="sendCode()">Далее</button>
  </div>
  <div id="step2" class="hidden">
    <input id="code" inputmode="numeric" maxlength="5" placeholder="Код из бота" style="text-align:center;letter-spacing:8px;font-size:22px">
    <div id="e2" class="err"></div>
    <button class="btn" style="width:100%" onclick="verify()">Войти</button>
  </div>
</section>

<div id="app" class="hidden">
  <header>
    <h1>KayzoGram</h1>
    <span id="who" class="tag"></span>
    <button onclick="logout()">Выйти</button>
  </header>
  <div class="wrap">
    <div class="tabs">
      <button data-tab="stats" class="on" onclick="tab('stats')">Сводка</button>
      <button data-tab="users" onclick="tab('users')">Пользователи</button>
      <button data-tab="staff" onclick="tab('staff')">Команда</button>
      <button data-tab="cast" onclick="tab('cast')">Рассылка</button>
      <button data-tab="apps" onclick="tab('apps')">Заявки <span id="appcount"></span></button>
      <button data-tab="promo" onclick="tab('promo')">Промокоды</button>
      <button data-tab="market" onclick="tab('market')">Маркет</button>
      <button data-tab="log" onclick="tab('log')">Журнал</button>
    </div>

    <div id="t-stats"><div class="cards" id="stats"></div></div>

    <div id="t-users" class="hidden">
      <div class="bar">
        <input id="q" placeholder="Имя, @юзернейм или номер" oninput="loadUsers()">
        <button onclick="document.getElementById('q').value='';loadUsers()">Сброс</button>
      </div>
      <div id="users"></div>
    </div>

    <div id="t-staff" class="hidden"><div id="staff"></div></div>

    <div id="t-cast" class="hidden">
      <p class="muted">Сообщение придёт всем в Telegram-бота.</p>
      <textarea id="cast" rows="5" placeholder="Текст рассылки"></textarea>
      <div id="ecast" class="err"></div>
      <button class="btn" onclick="broadcast()">Отправить всем</button>
    </div>

    <div id="t-apps" class="hidden">
      <div class="tabs">
        <button id="ast-pending" class="on" onclick="setAppStatus('pending')">Новые</button>
        <button id="ast-approved" onclick="setAppStatus('approved')">Принятые</button>
        <button id="ast-rejected" onclick="setAppStatus('rejected')">Отклонённые</button>
      </div>
      <div id="apps"></div>
    </div>

    <div id="t-promo" class="hidden">
      <div class="row">
        <div class="name" style="margin-bottom:8px">Новый промокод</div>
        <div class="bar"><input id="pcode" placeholder="Код (пусто — придумаю сам)" style="text-transform:uppercase">
          <select id="pkind" style="width:auto;min-width:200px" onchange="promoHint()"></select></div>
        <div class="bar"><input id="pval" inputmode="numeric" placeholder="Сколько">
          <input id="pmax" inputmode="numeric" placeholder="Активаций (пусто — без лимита)">
          <input id="pdays" inputmode="numeric" placeholder="Действует дней (пусто — всегда)"></div>
        <div id="ephint" class="muted" style="font-size:13px;margin-bottom:6px"></div>
        <div id="epromo" class="err"></div>
        <button class="btn" onclick="createPromo()">Создать</button>
      </div>
      <div id="promos"></div>
    </div>

    <div id="t-market" class="hidden">
      <div class="tabs">
        <button id="mk-nft" class="on" onclick="mkSub('nft')">💠 NFT-юзернеймы</button>
        <button id="mk-num" onclick="mkSub('num')">📱 Номера на продажу</button>
        <button id="mk-bought" onclick="mkSub('bought')">🧾 Купленные номера</button>
        <button id="mk-cfg" onclick="mkSub('cfg')">⚙️ Цены и бонусы</button>
      </div>
      <div id="mks-nft">
        <div class="row"><div class="name" style="margin-bottom:8px">Выставить NFT-юзернейм</div>
          <div class="bar"><input id="nftu" placeholder="юзернейм без @, например kayzo"><input id="nftp" inputmode="numeric" placeholder="Цена в ⭐ KayzoGram"></div>
          <div id="enft" class="err"></div><button class="btn" onclick="nftAdd()">Выставить</button></div>
        <div id="nfts"></div>
      </div>
      <div id="mks-num" class="hidden">
        <div class="row"><div class="name" style="margin-bottom:8px">Выставить красивый номер</div>
          <div class="bar"><input id="numn" inputmode="numeric" placeholder="+999 7777 7777 или +888 1234 5678"><input id="nump" inputmode="numeric" placeholder="Цена в ⭐ KayzoGram"></div>
          <div id="enum" class="err"></div><button class="btn" onclick="numAdd()">Выставить</button></div>
        <div id="nums"></div>
      </div>
      <div id="mks-bought" class="hidden"><div id="bought"></div></div>
      <div id="mks-cfg" class="hidden"><div class="row"><div id="cfgf"></div><div id="ecfg" class="err"></div><button class="btn" onclick="cfgSave()">Сохранить</button></div></div>
    </div>

    <div id="t-log" class="hidden"><div id="log"></div></div>
  </div>
</div>

<div id="toast" class="toast hidden"></div>

<script>
(function () {
  var KEY = 'kg_admin_server';
  var saved = localStorage.getItem(KEY) || '';
  if (/^https?:$/.test(location.protocol) && /\/admin\/?$/.test(location.pathname)) { saved = location.origin; }
  var q = (location.search.match(/[?&]server=([^&]+)/) || [])[1];
  if (q) { saved = decodeURIComponent(q); localStorage.setItem(KEY, saved); }
  if (!saved) {
    var v = prompt('Адрес сервера KayzoGram\n(например https://kayzogram.xxx.workers.dev)', 'https://');
    if (v) { saved = v.trim().replace(/\/+$/, ''); localStorage.setItem(KEY, saved); }
  }
  window.KG_SERVER = saved || '';
  window.KG_RESET_SERVER = function () { localStorage.removeItem(KEY); location.reload(); };
})();
</script>
<script>
var T = localStorage.getItem('kg_admin') || '', ME = null, ALL = [], TITLES = {};
var SRV = (window.KG_SERVER || '').replace(/\/+$/, '');
var $ = function(i){ return document.getElementById(i); };
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
var tt;
function toast(m){ var t=$('toast'); t.textContent=m; t.classList.remove('hidden'); clearTimeout(tt); tt=setTimeout(function(){t.classList.add('hidden');},2600); }
function api(p, body){
  var o = { method: body ? 'POST' : 'GET', headers: {} };
  if (body) { o.headers['Content-Type']='application/json'; o.body=JSON.stringify(body); }
  if (T) o.headers['Authorization']='Bearer '+T;
  return fetch(SRV+p,o).then(function(r){ return r.json().then(function(d){ if(!r.ok) throw new Error(d.error||('Ошибка '+r.status)); return d; }); });
}
function fmtDate(ts){ if(!ts) return '—'; var d=new Date(ts); return ('0'+d.getDate()).slice(-2)+'.'+('0'+(d.getMonth()+1)).slice(-2)+'.'+d.getFullYear()+' '+('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2); }

function sendCode(){
  var n = $('num').value.replace(/\D/g,''); if(n.length===8) n='999'+n;
  $('e1').textContent='';
  api('/api/auth/send',{number:n}).then(function(){ window.__n=n; $('step1').classList.add('hidden'); $('step2').classList.remove('hidden'); $('code').focus(); })
    .catch(function(e){ $('e1').textContent=e.message; });
}
function verify(){
  $('e2').textContent='';
  api('/api/auth/verify',{number:window.__n, code:$('code').value.replace(/\D/g,'')}).then(function(d){
    T=d.token; localStorage.setItem('kg_admin',T); start();
  }).catch(function(e){ $('e2').textContent=e.message; $('code').value=''; });
}
function logout(){ localStorage.removeItem('kg_admin'); T=''; location.reload(); }
$('code').addEventListener('input',function(e){ e.target.value=e.target.value.replace(/\D/g,''); if(e.target.value.length===5) verify(); });

function tab(n){
  ['stats','users','staff','cast','apps','promo','market','log'].forEach(function(x){ $('t-'+x).classList.toggle('hidden', x!==n); });
  document.querySelectorAll('.tabs button').forEach(function(b){ b.classList.toggle('on', b.dataset.tab===n); });
  if(n==='stats') loadStats(); if(n==='users') loadUsers(); if(n==='staff') loadStaff(); if(n==='log') loadLog(); if(n==='apps') loadApps(); if(n==='promo') loadPromos(); if(n==='market') loadMarket();
}

function start(){
  api('/api/admin/me').then(function(d){
    ME=d.me; ALL=d.all_perms; TITLES=d.role_titles;
    $('login').classList.add('hidden'); $('app').classList.remove('hidden');
    $('who').textContent=(ME.name||'')+' · '+TITLES[ME.role]; $('who').className='tag '+ME.role;
    ['users','staff','cast','promo','market','log'].forEach(function(x){
      var need = x==='cast' ? 'broadcast' : (x==='staff' ? 'roles' : (x==='promo' ? 'promo' : (x==='market' ? 'market' : 'users.view')));
      if(x!=='log' && ME.perms.indexOf(need)<0) document.querySelector('[data-tab="'+x+'"]').classList.add('hidden');
    });
    loadStats(); loadApps(true);
  }).catch(function(e){ localStorage.removeItem('kg_admin'); T=''; $('login').classList.remove('hidden'); $('app').classList.add('hidden'); if(e.message.indexOf('панел')>=0) $('e1').textContent=e.message; });
}

var APP_STATUS='pending', QS=[];
function setAppStatus(st){
  APP_STATUS=st;
  ['pending','approved','rejected'].forEach(function(x){ $('ast-'+x).classList.toggle('on', x===st); });
  loadApps();
}
function loadApps(onlyCount){
  api('/api/admin/applications?status='+(onlyCount?'pending':APP_STATUS)).then(function(d){
    QS=d.questions;
    $('appcount').textContent = d.pending ? '('+d.pending+')' : '';
    if(onlyCount) return;
    $('apps').innerHTML = d.applications.length ? d.applications.map(function(a){
      var h='<div class="row"><div class="top"><span class="name">'+esc(a.name||'без имени')+'</span>'+
        (a.role!=='user'?'<span class="tag '+a.role+'">'+TITLES[a.role]+'</span>':'')+
        '<span class="tag '+(a.wanted||'moderator')+'">хочет: '+TITLES[a.wanted||'moderator']+'</span>'+
        '<span class="muted" style="font-size:13px">'+fmtDate(a.created)+'</span></div>'+
        '<div class="sub">'+esc(a.number)+(a.username?' · @'+esc(a.username):'')+'</div>';
      h+='<div style="margin-top:8px">'+a.answers.map(function(ans,i){
        return '<div style="margin-bottom:7px"><div class="muted" style="font-size:13px">'+esc(QS[i]||('Вопрос '+(i+1)))+'</div>'+esc(ans)+'</div>';
      }).join('')+'</div>';
      if(a.status==='pending' && ME.perms.indexOf('roles')>=0){
        h+='<div class="acts"><button class="btn" onclick="decide('+a.id+',\'approve\')">Принять: '+TITLES[a.wanted||'moderator']+'</button>'+
           '<button class="red" onclick="decide('+a.id+',\'reject\')">Отклонить</button></div>';
      } else if(a.status!=='pending'){
        h+='<div class="sub">'+(a.status==='approved'?'✅ Принята':'❌ Отклонена')+(a.decided_name?' · '+esc(a.decided_name):'')+(a.comment?' · '+esc(a.comment):'')+'</div>';
      }
      return h+'</div>';
    }).join('') : '<p class="muted">Заявок нет</p>';
  }).catch(function(e){ if(!onlyCount) $('apps').innerHTML='<p class="err">'+esc(e.message)+'</p>'; });
}
function decide(id, decision){
  var c = prompt(decision==='approve'?'Можно добавить пару слов новому модератору (необязательно):':'Причина отказа (необязательно):','');
  if(c===null) return;
  api('/api/admin/application',{id:id,decision:decision,comment:c}).then(function(){ toast('Готово'); loadApps(); })
    .catch(function(e){ toast(e.message); });
}


var MK={}, MKS='nft';
function mkSub(x){ MKS=x; ['nft','num','bought','cfg'].forEach(function(k){ $('mks-'+k).classList.toggle('hidden',k!==x); $('mk-'+k).classList.toggle('on',k===x); }); }
function loadMarket(){
  api('/api/admin/market').then(function(d){
    MK=d;
    $('nfts').innerHTML = d.nfts.length ? d.nfts.map(function(n){
      var sold = n.owner_id>0;
      return '<div class="row"><div class="top"><span class="name">@'+esc(n.username)+'</span><span class="tag">'+n.price+' ⭐</span>'+(sold?'<span class="tag" style="background:#103a24;color:#4fd18b">куплен</span>':'<span class="tag">в продаже</span>')+'</div>'+
        (sold?'<div class="sub">Владелец: '+esc(n.owner_name||'без имени')+' · '+esc(n.owner_number)+' · #'+n.owner_id+' · '+fmtDate(n.bought)+'</div>':'')+
        '<div class="acts"><button onclick="nftPrice(\''+n.username+'\','+n.price+')">Цена</button>'+
        (sold?'<button class="red" onclick="nftRevoke(\''+n.username+'\')">Забрать</button>':'<button class="red" onclick="mkAct({action:\'nft_delete\',username:\''+n.username+'\'},\'Снять @'+n.username+' с продажи?\')">Снять</button>')+'</div></div>';
    }).join('') : '<p class="muted">NFT-юзернеймов пока нет</p>';
    $('nums').innerHTML = d.numbers.length ? d.numbers.map(function(n){
      return '<div class="row"><div class="top"><span class="name">'+esc(n.pretty)+'</span>'+(n.number.indexOf('888')===0?'<span class="tag">🕶 анонимный</span>':'')+'<span class="tag">'+n.price+' ⭐</span>'+(n.sold?'<span class="tag" style="background:#103a24;color:#4fd18b">продан</span>':'<span class="tag">в продаже</span>')+'</div>'+
        (n.sold?'':'<div class="acts"><button onclick="numPrice(\''+n.number+'\','+n.price+')">Цена</button><button class="red" onclick="mkAct({action:\'num_delete\',number:\''+n.number+'\'},\'Снять номер с продажи?\')">Снять</button></div>')+'</div>';
    }).join('') : '<p class="muted">Номеров на продаже нет</p>';
    $('bought').innerHTML = d.bought.length ? d.bought.map(function(b){
      return '<div class="row"><div class="top"><span class="name">'+esc(b.number)+'</span>'+(b.anon?'<span class="tag">🕶 анонимный</span>':'<span class="tag">💰 купленный</span>')+'</div><div class="sub">Хозяин: '+esc(b.main_name||'без имени')+' · '+esc(b.main_number)+' · куплен '+fmtDate(b.created)+'</div></div>';
    }).join('') : '<p class="muted">Пока никто не покупал номера</p>';
    $('cfgf').innerHTML = Object.keys(d.cfg_titles).map(function(k){ return '<div class="field" style="margin-bottom:8px"><label class="muted" style="font-size:13px">'+esc(d.cfg_titles[k])+'</label><input id="cfg_'+k+'" inputmode="numeric" value="'+d.cfg[k]+'"></div>'; }).join('');
  }).catch(function(e){ toast(e.message); });
}
function mkAct(body, confirmText){ if(confirmText && !confirm(confirmText)) return; api('/api/admin/market', body).then(function(){ toast('Готово'); loadMarket(); }).catch(function(e){ toast(e.message); }); }
function nftAdd(){ $('enft').textContent=''; api('/api/admin/market',{action:'nft_add',username:$('nftu').value,price:$('nftp').value}).then(function(){ $('nftu').value=''; $('nftp').value=''; toast('Выставлено'); loadMarket(); }).catch(function(e){ $('enft').textContent=e.message; }); }
function numAdd(){ $('enum').textContent=''; api('/api/admin/market',{action:'num_add',number:$('numn').value,price:$('nump').value}).then(function(){ $('numn').value=''; $('nump').value=''; toast('Выставлено'); loadMarket(); }).catch(function(e){ $('enum').textContent=e.message; }); }
function nftPrice(u,p){ var v=prompt('Новая цена для @'+u+' (⭐)',p); if(v===null) return; mkAct({action:'nft_price',username:u,price:v}); }
function numPrice(n,p){ var v=prompt('Новая цена номера (⭐)',p); if(v===null) return; mkAct({action:'num_price',number:n,price:v}); }
function nftRevoke(u){ if(!confirm('Забрать @'+u+' у владельца? Он снова появится в продаже.')) return; var refund=confirm('Вернуть владельцу звёзды за покупку?\nОК — вернуть, Отмена — не возвращать'); mkAct({action:'nft_revoke',username:u,refund:refund}); }
function cfgSave(){ $('ecfg').textContent=''; var c={}; Object.keys(MK.cfg_titles).forEach(function(k){ c[k]=$('cfg_'+k).value; }); api('/api/admin/market',{action:'cfg',cfg:c}).then(function(){ toast('Сохранено'); loadMarket(); }).catch(function(e){ $('ecfg').textContent=e.message; }); }
function loadStats(){
  api('/api/admin/stats').then(function(s){
    var items=[['Людей (основных аккаунтов)',s.main_accounts],['Купленных номеров',s.paid_numbers],['Из них анонимных +888',s.anon_numbers],['NFT-юзернеймов продано',s.nft_sold],['NFT-юзернеймов в продаже',s.nft_free],['Номеров в продаже',s.nums_free],['Пришли по рефералке',s.referrals],['Взяли бонус за сутки',s.bonus_day],['Покупок за Telegram Stars',s.purchases],['Заработано Telegram Stars',s.xtr],['Пользователей',s.users],['Сейчас в сети',s.online],['Активны за сутки',s.active],['В команде',s.staff],['Забанено',s.banned],['Сообщений',s.messages],['Сообщений за сутки',s.messages_day],['Звёзд у всех',s.stars]];
    $('stats').innerHTML=items.map(function(i){ return '<div class="card"><b>'+i[1]+'</b><span class="muted">'+i[0]+'</span></div>'; }).join('');
  }).catch(function(e){ toast(e.message); });
}

function userRow(u, withPerms){
  var badges=(u.verified?' <span class="tag" style="background:#10324a;color:#6cc8ff">✓ верифицирован</span>':'')+(u.dev?' <span class="tag" style="background:#3a2a10;color:#ffd257">⚒ разработчик</span>':'')+(u.video?' <span class="tag" style="background:#3a1030;color:#ff8bd0">🎬 за видео</span>':'')+(u.seller?' <span class="tag" style="background:#103a24;color:#4fd18b">💼 продажи</span>':'')+(u.major?' <span class="tag" style="background:#3a2a10;color:#ffd257">👑 мажор</span>':'')+(u.frame==='rainbow'?' <span class="tag" style="background:linear-gradient(90deg,#ff5d6c,#ffd257,#4fd18b,#6cc8ff,#9d8bff);color:#111">🌈 рамка</span>':'')+(u.banned?' <span class="tag" style="background:#4a2430;color:#ff5d6c">забанен</span>':'');
  var h='<div class="row" id="u'+u.id+'"><div class="top"><span class="name">'+esc(u.name||'без имени')+'</span>'+
    (u.role!=='user'?'<span class="tag '+u.role+'">'+TITLES[u.role]+'</span>':'')+badges+'</div>'+
    '<div class="sub">'+esc(u.number)+(u.anon?' 🕶 анонимный':'')+(u.main_id?' · доп. номер аккаунта #'+u.main_id:'')+(u.username?' · @'+esc(u.username):'')+' · ⭐ '+u.stars+' · был(а) '+fmtDate(u.last_seen)+'</div>'+
    '<div class="sub">'+(u.numbers>1?'📱 номеров: '+u.numbers+' · ':'')+(u.nfts&&u.nfts.length?'💠 NFT: '+u.nfts.map(function(x){return '@'+esc(x);}).join(', ')+' · ':'')+'👥 рефералов: '+(u.refs||0)+(u.ref_earned?' (+'+u.ref_earned+' ⭐)':'')+(u.ref_by?' · пришёл от #'+u.ref_by:'')+' · 🎁 бонус: '+fmtDate(u.last_bonus)+'</div>'+
    (u.ban_reason?'<div class="sub">Причина бана: '+esc(u.ban_reason)+'</div>':'')+'<div class="acts">';
  if(ME.perms.indexOf('users.ban')>=0) h+= u.banned?'<button onclick="act('+u.id+',\'unban\')">Разбанить</button>':'<button class="red" onclick="banUser('+u.id+')">Забанить</button>';
  if(ME.perms.indexOf('stars')>=0) h+='<button onclick="giveStars('+u.id+')">⭐ Звёзды</button>';
  if(ME.perms.indexOf('verify')>=0) h+='<button onclick="act('+u.id+',\'verified\','+(u.verified?'false':'true')+')">'+(u.verified?'Снять галочку':'Дать галочку')+'</button>'+
    '<button onclick="act('+u.id+',\'dev\','+(u.dev?'false':'true')+')">'+(u.dev?'Снять ⚒':'Значок ⚒')+'</button>'+
    '<button onclick="act('+u.id+',\'video\','+(u.video?'false':'true')+')">'+(u.video?'Снять 🎬':'🎬 За видео')+'</button>'+
    '<button onclick="act('+u.id+',\'seller\','+(u.seller?'false':'true')+')">'+(u.seller?'Снять 💼':'💼 Продажи')+'</button>'+
    '<button onclick="giveMajor('+u.id+','+(u.major?'true':'false')+')">'+(u.major?'Снять 👑':'👑 Мажор')+'</button>';
  if(ME.perms.indexOf('roles')>=0 && u.role!=='owner'){
    h+='<select style="width:auto" onchange="act('+u.id+',\'role\',this.value)">'+
      ['user','moderator','admin'].map(function(r){ return '<option value="'+r+'"'+(u.role===r?' selected':'')+'>'+TITLES[r]+'</option>'; }).join('')+'</select>';
  }
  if(ME.perms.indexOf('users.delete')>=0) h+='<button class="red" onclick="delUser('+u.id+')">Удалить</button>';
  h+='</div>';
  if(withPerms && u.role!=='user' && ME.perms.indexOf('roles')>=0){
    h+='<div style="margin-top:10px;border-top:1px solid var(--line);padding-top:8px"><div class="muted" style="font-size:13px;margin-bottom:4px">Права'+(u.custom_perms?'':' (по умолчанию для роли)')+':</div>';
    h+=ALL.map(function(p){
      var dis = ME.perms.indexOf(p.key)<0 ? ' disabled' : '';
      return '<label class="perm"><input type="checkbox" data-u="'+u.id+'" value="'+p.key+'"'+(u.perms.indexOf(p.key)>=0?' checked':'')+dis+'>'+p.title+'</label>';
    }).join('');
    h+='<button class="btn" style="margin-top:6px" onclick="savePerms('+u.id+')">Сохранить права</button></div>';
  }
  return h+'</div>';
}

function loadUsers(){
  api('/api/admin/users?q='+encodeURIComponent($('q').value)).then(function(d){
    $('users').innerHTML = d.users.length ? d.users.map(function(u){ return userRow(u,false); }).join('') : '<p class="muted">Никого не нашли</p>';
  }).catch(function(e){ $('users').innerHTML='<p class="err">'+esc(e.message)+'</p>'; });
}
function loadStaff(){
  api('/api/admin/users?only=staff').then(function(d){
    $('staff').innerHTML = '<p class="muted">Чтобы назначить нового — найди человека во вкладке «Пользователи» и выбери роль.</p>'+
      d.users.map(function(u){ return userRow(u,true); }).join('');
  }).catch(function(e){ $('staff').innerHTML='<p class="err">'+esc(e.message)+'</p>'; });
}
function loadLog(){
  api('/api/admin/log').then(function(d){
    $('log').innerHTML = d.log.length ? d.log.map(function(l){
      return '<div class="row"><div class="top"><span class="name">'+esc(l.actor_name||('#'+l.actor_id))+'</span><span class="tag">'+esc(l.action)+'</span></div><div class="sub">'+(l.target_id?'над #'+l.target_id+' · ':'')+esc(l.details||'')+' · '+fmtDate(l.ts)+'</div></div>';
    }).join('') : '<p class="muted">Пока пусто</p>';
  }).catch(function(e){ $('log').innerHTML='<p class="err">'+esc(e.message)+'</p>'; });
}

function refresh(){ if(!$('t-staff').classList.contains('hidden')) loadStaff(); else loadUsers(); }
function act(id, action, value, reason){
  api('/api/admin/action',{id:id,action:action,value:value,reason:reason}).then(function(){ toast('Готово'); refresh(); }).catch(function(e){ toast(e.message); refresh(); });
}
function banUser(id){ var r=prompt('Причина бана (можно оставить пустым):',''); if(r===null) return; act(id,'ban',null,r); }
function giveStars(id){ var v=prompt('Сколько звёзд? Можно с минусом, чтобы забрать:','100'); if(v===null) return; act(id,'stars',parseInt(v,10)); }
function giveMajor(id, has){ if(has){ act(id,'major',0); return; } var v=prompt('На сколько дней дать «Мажор»?','30'); if(v===null) return; act(id,'major',parseInt(v,10)||30); }
function delUser(id){ if(!confirm('Удалить аккаунт #'+id+' вместе со всеми его сообщениями? Это навсегда.')) return; act(id,'delete'); }
function savePerms(id){
  var list=[]; document.querySelectorAll('input[data-u="'+id+'"]:checked').forEach(function(c){ list.push(c.value); });
  api('/api/admin/action',{id:id,action:'perms',value:list}).then(function(){ toast('Права сохранены'); loadStaff(); }).catch(function(e){ toast(e.message); });
}
var PKINDS={};
var PHINT={stars:'Сколько звёзд получит каждый, кто введёт код',gram:'Сколько грамм получит каждый',major:'На сколько дней даётся «Мажор»',premium:'На сколько дней даётся Premium',discount:'Скидка в процентах на одну следующую покупку в магазине (1–90)',discount_forever:'Скидка в процентах на все покупки навсегда (1–90)'};
function promoHint(){ $('ephint').textContent=PHINT[$('pkind').value]||''; }
function loadPromos(){
  api('/api/admin/promos').then(function(d){
    PKINDS=d.kinds;
    if(!$('pkind').options.length){ $('pkind').innerHTML=Object.keys(d.kinds).map(function(k){ return '<option value="'+k+'">'+esc(d.kinds[k])+'</option>'; }).join(''); promoHint(); }
    var now=Date.now();
    $('promos').innerHTML = d.promos.length ? d.promos.map(function(p){
      var dead = !p.active || (p.expires && p.expires<now) || (p.max_uses && p.uses>=p.max_uses);
      return '<div class="row"'+(dead?' style="opacity:.6"':'')+'><div class="top"><span class="name" style="font-family:monospace;font-size:17px">'+esc(p.code)+'</span>'+
        '<span class="tag">'+esc(d.kinds[p.kind]||p.kind)+': '+p.value+'</span>'+
        (!p.active?'<span class="tag" style="background:#4a2430;color:#ff5d6c">выключен</span>':'')+
        (p.expires && p.expires<now?'<span class="tag">истёк</span>':'')+'</div>'+
        '<div class="sub">Активаций: '+p.uses+(p.max_uses?' из '+p.max_uses:' (без лимита)')+(p.expires?' · до '+fmtDate(p.expires):'')+' · создал '+esc(p.author||('#'+p.created_by))+'</div>'+
        '<div class="acts"><button onclick="promoAct(\''+esc(p.code)+'\',\'toggle\')">'+(p.active?'Выключить':'Включить')+'</button>'+
        '<button class="red" onclick="promoAct(\''+esc(p.code)+'\',\'delete\')">Удалить</button></div></div>';
    }).join('') : '<p class="muted">Промокодов пока нет</p>';
  }).catch(function(e){ $('promos').innerHTML='<p class="err">'+esc(e.message)+'</p>'; });
}
function createPromo(){
  $('epromo').textContent='';
  api('/api/admin/promos',{action:'create',code:$('pcode').value,kind:$('pkind').value,value:$('pval').value,max_uses:$('pmax').value,days:$('pdays').value})
    .then(function(d){ toast('Создан промокод '+d.code); $('pcode').value='';$('pval').value='';$('pmax').value='';$('pdays').value=''; loadPromos(); })
    .catch(function(e){ $('epromo').textContent=e.message; });
}
function promoAct(code, action){
  if(action==='delete' && !confirm('Удалить промокод '+code+'?')) return;
  api('/api/admin/promos',{action:action,code:code}).then(function(){ toast('Готово'); loadPromos(); }).catch(function(e){ toast(e.message); });
}
function broadcast(){
  var t=$('cast').value.trim(); if(!t) return;
  if(!confirm('Отправить это сообщение всем пользователям?')) return;
  $('ecast').textContent='';
  api('/api/admin/broadcast',{text:t}).then(function(d){ toast('Отправлено: '+d.sent+', не дошло: '+d.failed); $('cast').value=''; }).catch(function(e){ $('ecast').textContent=e.message; });
}

if(T) start();
</script></body></html>`;

const WEB_HTML = String.raw`<!DOCTYPE html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<link rel="icon" href="/logo.jpg">
<title>KayzoGram</title>
<meta name="theme-color" content="#517da2">
<style>
:root{
  --head:#517da2;--head2:#5b87ad;--headText:#fff;--bg:#fff;--text:#222;--muted:#8a8a8a;--line:#e8e8e8;--hover:#f2f2f2;
  --link:#3a8dd0;--accent:#50a2e9;--fab:#65a9e0;--unread:#4ecc5e;--unreadMuted:#c7c7c7;--check:#4fae4e;
  --wall:#c9d9b7;--inBg:#fff;--outBg:#effdde;--inTime:#a1aab3;--outTime:#6cb36a;--inputBg:#fff;--drawerTop:#5c8ab3;
  --chip:rgba(0,0,0,.25);--sheet:#fff;--danger:#e15050;
}
.dark{
  --head:#212d3b;--head2:#2b3a4c;--headText:#fff;--bg:#1d2733;--text:#fff;--muted:#7d8b99;--line:#141c26;--hover:#232f3d;
  --link:#62b0ec;--accent:#5ea7e6;--fab:#3c97e0;--unread:#4ecc5e;--unreadMuted:#3f4d5c;--check:#5fc0ff;
  --wall:#0e1621;--inBg:#182533;--outBg:#2b5278;--inTime:#6d7f8f;--outTime:#7da8d3;--inputBg:#17212b;--drawerTop:#232e3c;
  --chip:rgba(0,0,0,.35);--sheet:#1d2733;
}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html,body{height:100%;overflow:hidden}
body{font:15px/1.35 Roboto,"Segoe UI",-apple-system,Helvetica,Arial,sans-serif;color:var(--text);background:var(--bg)}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
input,textarea{font:inherit;color:var(--text);background:transparent;border:0;outline:0}
.hidden{display:none!important}
.app{position:fixed;inset:0;max-width:520px;margin:0 auto;background:var(--bg);overflow:hidden}
@media(min-width:521px){body{background:#8fa9c0}.dark body,body.dark{background:#0b121a}.app{box-shadow:0 0 30px rgba(0,0,0,.25)}}
.screen{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);transition:transform .22s cubic-bezier(.2,.8,.2,1)}
.screen.off{transform:translateX(100%);visibility:hidden;transition:transform .22s cubic-bezier(.2,.8,.2,1),visibility 0s .22s}
.bar{height:56px;flex:none;display:flex;align-items:center;gap:6px;padding:0 6px;background:var(--head);color:var(--headText);box-shadow:0 1px 3px rgba(0,0,0,.18);position:relative;z-index:2}
.bar .title{flex:1;min-width:0;font-size:19px;font-weight:500;padding-left:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ib{width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none}
.ib:active{background:rgba(255,255,255,.15)}
.ib svg{width:24px;height:24px;fill:currentColor}
.scroll{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch}
/* avatars */
.av{flex:none;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:500;position:relative;overflow:hidden;user-select:none}
.av img{width:100%;height:100%;object-fit:cover}
.av.ring{padding:2px;background:conic-gradient(#ff6f59,#ffd23f,#3ddc84,#2aa6ff,#a66bff,#ff6f59)}
.av.ring>span{width:100%;height:100%;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid var(--bg)}
.online-dot{position:absolute;right:1px;bottom:1px;width:13px;height:13px;border-radius:50%;background:#4fce5d;border:2.5px solid var(--bg)}
.c0{background:linear-gradient(#ff885e,#ff516a)}.c1{background:linear-gradient(#ffcd6a,#ffa85c)}.c2{background:linear-gradient(#82b1ff,#665fff)}
.c3{background:linear-gradient(#a0de7e,#54cb68)}.c4{background:linear-gradient(#53edd6,#28c9b7)}.c5{background:linear-gradient(#72d5fd,#2a9ef1)}.c6{background:linear-gradient(#e0a2f3,#d669ed)}
.saved{background:linear-gradient(#72d5fd,#2a9ef1)}
/* badges */
.badges{display:inline-flex;align-items:center;gap:3px;margin-left:4px;vertical-align:-2px;flex:none}
.badges svg{width:17px;height:17px}
.badges .e{font-size:14px;line-height:1}
/* chat list */
.row{display:flex;align-items:center;gap:12px;padding:8px 12px 8px 10px;cursor:pointer;position:relative}
.row:active{background:var(--hover)}
.row .av{width:54px;height:54px;font-size:21px}
.row .mid{flex:1;min-width:0;border-bottom:1px solid var(--line);align-self:stretch;display:flex;flex-direction:column;justify-content:center;padding-right:2px;margin-bottom:-8px;padding-bottom:8px}
.row:last-child .mid{border-bottom:0}
.l1,.l2{display:flex;align-items:center;gap:6px}
.nm{flex:1;min-width:0;font-weight:500;font-size:16.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center}
.nm>span:first-child{overflow:hidden;text-overflow:ellipsis}
.tm{font-size:13px;color:var(--muted);flex:none;display:flex;align-items:center;gap:3px}
.tm svg{width:17px;height:17px;fill:var(--check)}
.pv{flex:1;min-width:0;color:var(--muted);font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:3px}
.pv b{color:var(--link);font-weight:400}
.cnt{min-width:23px;height:23px;padding:0 7px;border-radius:12px;background:var(--unread);color:#fff;font-size:13px;font-weight:500;display:flex;align-items:center;justify-content:center;margin-top:3px}
.empty{padding:60px 30px;text-align:center;color:var(--muted)}
.empty .big{font-size:56px;margin-bottom:12px}
.fab{position:absolute;right:16px;bottom:16px;width:58px;height:58px;border-radius:50%;background:var(--fab);color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 3px 8px rgba(0,0,0,.25);z-index:3}
.fab svg{width:26px;height:26px;fill:#fff}
/* drawer */
.shade{position:absolute;inset:0;background:rgba(0,0,0,.5);z-index:20;opacity:0;pointer-events:none;transition:opacity .2s}
.shade.on{opacity:1;pointer-events:auto}
.drawer{position:absolute;top:0;bottom:0;left:0;width:82%;max-width:320px;background:var(--bg);z-index:21;transform:translateX(-100%);transition:transform .22s cubic-bezier(.2,.8,.2,1);display:flex;flex-direction:column}
.drawer.on{transform:none}
.dtop{background:var(--drawerTop);color:#fff;padding:20px 16px 12px;position:relative}
.dtop .av{width:66px;height:66px;font-size:26px;margin-bottom:14px}
.dtop .n{font-weight:500;font-size:16px;display:flex;align-items:center}
.dtop .p{font-size:14px;opacity:.85;margin-top:2px}
.dtop .moon{position:absolute;right:10px;top:14px}
.ditem{display:flex;align-items:center;gap:26px;padding:0 20px;height:48px;font-size:15.5px;width:100%;text-align:left}
.ditem:active{background:var(--hover)}
.ditem svg{width:24px;height:24px;fill:var(--muted);flex:none}
.ditem .val{margin-left:auto;color:var(--muted);font-size:14px}
.dsep{height:1px;background:var(--line);margin:6px 0}
/* chat */
.chatbar .av{width:42px;height:42px;font-size:17px}
.chatbar .who{flex:1;min-width:0;padding-left:4px;cursor:pointer}
.chatbar .who .n{font-size:17.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center}
.chatbar .who .s{font-size:13.5px;opacity:.75;white-space:nowrap}
.wall{flex:1;overflow-y:auto;background-color:var(--wall);background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Cg fill='none' stroke='%23000' stroke-opacity='.06' stroke-width='2'%3E%3Ccircle cx='20' cy='20' r='7'/%3E%3Cpath d='M70 15l8 8-8 8-8-8z'/%3E%3Cpath d='M100 60c6 0 10 4 10 10'/%3E%3Crect x='15' y='70' width='14' height='14' rx='3'/%3E%3Cpath d='M55 85l12 0M61 79l0 12'/%3E%3Ccircle cx='95' cy='105' r='4'/%3E%3Cpath d='M30 45q8-8 16 0'/%3E%3C/g%3E%3C/svg%3E");padding:8px 8px 4px}
.dark .wall{background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Cg fill='none' stroke='%23fff' stroke-opacity='.04' stroke-width='2'%3E%3Ccircle cx='20' cy='20' r='7'/%3E%3Cpath d='M70 15l8 8-8 8-8-8z'/%3E%3Cpath d='M100 60c6 0 10 4 10 10'/%3E%3Crect x='15' y='70' width='14' height='14' rx='3'/%3E%3Cpath d='M55 85l12 0M61 79l0 12'/%3E%3Ccircle cx='95' cy='105' r='4'/%3E%3Cpath d='M30 45q8-8 16 0'/%3E%3C/g%3E%3C/svg%3E")}
.day{text-align:center;margin:8px 0}
.day span{display:inline-block;background:var(--chip);color:#fff;font-size:13.5px;font-weight:500;padding:3px 10px;border-radius:12px}
.msg{display:flex;margin:2px 0}
.msg.out{justify-content:flex-end}
.bub{position:relative;max-width:82%;padding:6px 9px 7px 10px;border-radius:14px;background:var(--inBg);box-shadow:0 1px .5px rgba(0,0,0,.13);word-wrap:break-word;white-space:pre-wrap;font-size:16px;line-height:1.32}
.out .bub{background:var(--outBg)}
.msg.tail .bub{border-bottom-left-radius:4px}
.msg.out.tail .bub{border-bottom-left-radius:14px;border-bottom-right-radius:4px}
.msg.tail .bub::before{content:"";position:absolute;bottom:0;left:-7px;width:9px;height:14px;background:var(--inBg);clip-path:path("M9 0 V14 H0 C4 13 8 9 9 0 Z")}
.msg.out.tail .bub::before{left:auto;right:-7px;background:var(--outBg);clip-path:path("M0 0 V14 H9 C5 13 1 9 0 0 Z")}
.meta{float:right;margin:6px 0 -5px 10px;font-size:12.5px;color:var(--inTime);display:flex;align-items:center;gap:2px;white-space:nowrap;position:relative;top:3px}
.out .meta{color:var(--outTime)}
.meta svg{width:17px;height:17px;fill:currentColor}
.out .meta.read svg{fill:var(--check)}
.bub a{color:var(--link)}
.inbar{flex:none;display:flex;align-items:flex-end;gap:4px;background:var(--inputBg);padding:5px 4px;border-top:1px solid var(--line)}
.inbar .ib{color:var(--muted)}
.inbar textarea{flex:1;resize:none;max-height:140px;padding:11px 4px;font-size:17px;line-height:1.3}
.inbar textarea::placeholder{color:var(--muted)}
.sendb{color:var(--accent)!important}
/* profile */
.phead{background:var(--head);color:#fff;padding:0 0 16px;position:relative}
.phead .bar{box-shadow:none}
.pinfo{display:flex;align-items:center;gap:18px;padding:4px 20px 0}
.pinfo .av{width:74px;height:74px;font-size:30px}
.pinfo .n{font-size:20px;font-weight:500;display:flex;align-items:center;flex-wrap:wrap}
.pinfo .s{opacity:.75;font-size:14.5px;margin-top:2px}
.sect{background:var(--bg);padding:10px 0}
.sect h4{color:var(--link);font-weight:500;font-size:15px;padding:6px 20px}
.irow{padding:10px 20px;display:flex;gap:20px;align-items:center}
.irow svg{width:24px;height:24px;fill:var(--muted);flex:none}
.irow .v{font-size:16px;word-break:break-word}
.irow .k{font-size:13.5px;color:var(--muted);margin-top:1px}
.gap{height:10px;background:var(--line)}
.bigbtn{display:block;margin:14px 20px;padding:13px;border-radius:10px;background:var(--accent);color:#fff;text-align:center;font-weight:500;width:calc(100% - 40px)}
.bigbtn.ghost{background:transparent;color:var(--link);border:1.5px solid var(--line)}
.tagline{display:flex;flex-wrap:wrap;gap:8px;padding:4px 20px 10px}
.tag{padding:5px 11px;border-radius:14px;background:var(--hover);font-size:14px}
/* login */
.login{padding:0 24px;display:flex;flex-direction:column;flex:1;overflow:auto}
.login h2{font-size:22px;font-weight:500;text-align:center;margin:34px 0 10px}
.login p.d{color:var(--muted);text-align:center;font-size:15px;line-height:1.45;margin-bottom:26px}
.lf{border:1.5px solid var(--line);border-radius:10px;padding:0 14px;height:58px;display:flex;align-items:center;gap:10px;margin-bottom:16px;position:relative;cursor:pointer}
.lf:focus-within{border-color:var(--accent)}
.lf .lab{position:absolute;top:-10px;left:10px;background:var(--bg);color:var(--muted);font-size:13px;padding:0 5px}
.lf:focus-within .lab{color:var(--accent)}
.lf input{flex:1;font-size:19px;letter-spacing:.5px;height:100%}
.lf .cc{font-size:19px;padding-right:10px;border-right:1px solid var(--line);color:var(--text)}
.err{color:var(--danger);text-align:center;font-size:14.5px;min-height:20px;margin:4px 0}
.loginfab{position:absolute;right:20px;bottom:20px}
.hint{color:var(--muted);font-size:14px;text-align:center;margin-top:10px}
.hint a{color:var(--link);text-decoration:none}
.logo-big{width:110px;height:110px;border-radius:50%;margin:36px auto 0;overflow:hidden;box-shadow:0 4px 18px rgba(0,0,0,.15)}
.logo-big img{width:100%;height:100%;object-fit:cover}
/* sheets */
.sheetwrap{position:absolute;inset:0;z-index:30;background:rgba(0,0,0,.45);display:flex;align-items:flex-end}
.sheet{width:100%;background:var(--sheet);border-radius:14px 14px 0 0;max-height:85%;overflow:auto;padding-bottom:10px;animation:up .2s ease}
@keyframes up{from{transform:translateY(40px);opacity:.4}}
.sheet h3{font-size:18px;font-weight:500;padding:18px 20px 8px}
.opt{display:flex;align-items:center;gap:16px;padding:13px 20px;width:100%;text-align:left;font-size:16px}
.opt:active{background:var(--hover)}
.opt .f{font-size:22px;width:30px;text-align:center}
.opt .c{margin-left:auto;color:var(--muted)}
.toast{position:absolute;left:50%;bottom:90px;transform:translateX(-50%);background:rgba(0,0,0,.8);color:#fff;padding:10px 16px;border-radius:20px;font-size:14.5px;z-index:50;max-width:85%;text-align:center}
.stars-hero{text-align:center;padding:26px 20px 12px}
.stars-hero .s{font-size:64px;line-height:1}
.stars-hero .v{font-size:38px;font-weight:600;margin-top:10px}
.stars-hero .t{color:var(--muted);margin-top:4px}
.field2{margin:6px 20px 14px;border-bottom:2px solid var(--accent)}
.field2 input,.field2 textarea{width:100%;font-size:17px;padding:10px 0}
.field2 .lab{color:var(--link);font-size:13px}
.search{flex:1;font-size:18px;color:#fff}
.search::placeholder{color:rgba(255,255,255,.6)}
</style>
</head>
<body>
<div class="app" id="app">

<!-- ЛОГИН: номер -->
<div class="screen" id="sNum">
  <div class="login">
    <div class="logo-big"><img src="/logo.jpg" alt=""></div>
    <h2>Ваш номер телефона</h2>
    <p class="d">Выберите код страны и введите номер KayzoGram.<br>Номер выдаёт бот <a id="botLink" style="color:var(--link)" href="#">@kayzogram_bot</a></p>
    <div class="lf" onclick="pickCountry()"><span class="lab">Страна</span><span id="cFlag" style="font-size:22px">🔷</span><span id="cName" style="flex:1;font-size:17px">KayzoGram</span><svg width="20" height="20" viewBox="0 0 24 24" style="fill:var(--muted)"><path d="M9 6l6 6-6 6"/></svg></div>
    <div class="lf"><span class="lab">Номер телефона</span><span class="cc" id="cCode">+999</span><input id="num" inputmode="numeric" autocomplete="off" placeholder="0000 0000" maxlength="9"></div>
    <div class="err" id="eNum"></div>
    <p class="hint">Нет номера? Открой <a id="botLink2" href="#">@kayzogram_bot</a> — он выдаст бесплатный номер +999</p>
  </div>
  <button class="fab loginfab" id="numGo" onclick="sendCode()"><svg viewBox="0 0 24 24"><path d="M12 4l-1.4 1.4 5.6 5.6H4v2h12.2l-5.6 5.6L12 20l8-8z"/></svg></button>
</div>

<!-- ЛОГИН: код -->
<div class="screen off" id="sCode">
  <div class="bar" style="background:var(--bg);color:var(--text);box-shadow:none"><button class="ib" onclick="show('sNum')"><svg viewBox="0 0 24 24"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z"/></svg></button></div>
  <div class="login">
    <div style="font-size:64px;text-align:center;margin-top:10px">💬</div>
    <h2 id="codeTitle">+999 0000 0000</h2>
    <p class="d">Мы отправили код в бот <b id="botName3">@kayzogram_bot</b> в Telegram.<br>Откройте бота и введите код сюда.</p>
    <div class="lf"><span class="lab">Код</span><input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="5" placeholder="•••••" style="letter-spacing:10px;text-align:center"></div>
    <div class="err" id="eCode"></div>
    <p class="hint"><a href="#" onclick="openBot();return false">Открыть бота</a> · <a href="#" onclick="sendCode(true);return false">Отправить ещё раз</a></p>
  </div>
  <button class="fab loginfab" onclick="verify()"><svg viewBox="0 0 24 24"><path d="M12 4l-1.4 1.4 5.6 5.6H4v2h12.2l-5.6 5.6L12 20l8-8z"/></svg></button>
</div>

<!-- СПИСОК ЧАТОВ -->
<div class="screen off" id="sList">
  <div class="bar" id="listBar">
    <button class="ib" onclick="drawer(true)"><svg viewBox="0 0 24 24"><path d="M3 6h18v2H3zm0 5h18v2H3zm0 5h18v2H3z"/></svg></button>
    <div class="title">KayzoGram</div>
    <button class="ib" onclick="openSearch()"><svg viewBox="0 0 24 24"><path d="M15.5 14h-.8l-.3-.3A6.5 6.5 0 1 0 9.5 16a6.5 6.5 0 0 0 4.2-1.6l.3.3v.8l5 5 1.5-1.5-5-5zm-6 0a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z"/></svg></button>
  </div>
  <div class="bar hidden" id="searchBar">
    <button class="ib" onclick="closeSearch()"><svg viewBox="0 0 24 24"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z"/></svg></button>
    <input class="search" id="q" placeholder="Поиск" oninput="doSearch()">
  </div>
  <div class="scroll" id="list"></div>
  <button class="fab" onclick="openSearch()"><svg viewBox="0 0 24 24"><path d="M3 17.3V21h3.8L17.8 9.9l-3.7-3.7L3 17.3zM20.7 7a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.7 3.7L20.7 7z"/></svg></button>
  <div class="shade" id="shade" onclick="drawer(false)"></div>
  <div class="drawer" id="drawer">
    <div class="dtop">
      <button class="ib moon" onclick="toggleDark()"><svg viewBox="0 0 24 24" style="fill:#fff"><path d="M12 3a9 9 0 1 0 9 9c0-.5 0-1-.1-1.4A5.5 5.5 0 0 1 12.4 3.1L12 3z"/></svg></button>
      <div id="dAv"></div>
      <div class="n" id="dName"></div>
      <div class="p" id="dPhone"></div>
    </div>
    <div class="scroll">
      <button class="ditem" onclick="openProfile(ME.id)"><svg viewBox="0 0 24 24"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z"/></svg>Мой профиль</button>
      <button class="ditem" onclick="openNumbers()"><svg viewBox="0 0 24 24"><path d="M17 1H7a2 2 0 0 0-2 2v18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2zm0 18H7V5h10v14z"/></svg>Мои номера</button>
      <button class="ditem" onclick="openStars()"><svg viewBox="0 0 24 24" style="fill:#f5b100"><path d="M12 2l3.1 6.6 7.2.8-5.4 4.9 1.5 7.1L12 17.8 5.6 21.4l1.5-7.1L1.7 9.4l7.2-.8z"/></svg>Мои звёзды<span class="val" id="dStars"></span></button>
      <button class="ditem" onclick="openChat(ME.id)"><svg viewBox="0 0 24 24"><path d="M17 3H7a2 2 0 0 0-2 2v16l7-3 7 3V5a2 2 0 0 0-2-2z"/></svg>Избранное</button>
      <div class="dsep"></div>
      <button class="ditem" onclick="openBot('shop')"><svg viewBox="0 0 24 24"><path d="M7 18a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM1 2v2h2l3.6 7.6L5.2 14A2 2 0 0 0 7 17h12v-2H7.4l1.1-2h7.5a2 2 0 0 0 1.7-1l3.6-6.5A1 1 0 0 0 20.5 4H5.2l-.9-2H1zm16 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>Магазин и галочки</button>
      <button class="ditem" onclick="openBot('catalog')"><svg viewBox="0 0 24 24"><path d="M20 6h-2.2A3 3 0 0 0 12 4.4 3 3 0 0 0 6.2 6H4a2 2 0 0 0-2 2v3h20V8a2 2 0 0 0-2-2zM3 13v7a1 1 0 0 0 1 1h7v-8H3zm10 8h7a1 1 0 0 0 1-1v-7h-8v8z"/></svg>NFT-юзернеймы и номера</button>
      <button class="ditem" onclick="invite()"><svg viewBox="0 0 24 24"><path d="M15 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z"/></svg>Пригласить друзей</button>
      <button class="ditem" onclick="openSettings()"><svg viewBox="0 0 24 24"><path d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.3 7.3 0 0 0-1.7-1L15 3h-4l-.4 2.7a7.3 7.3 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1L11 21h4l.4-2.7c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5L19.4 13zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/></svg>Настройки</button>
      <div class="dsep"></div>
      <button class="ditem" onclick="logout()"><svg viewBox="0 0 24 24"><path d="M10 17l1.4-1.4L8.8 13H20v-2H8.8l2.6-2.6L10 7l-5 5 5 5zM4 5h8V3H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8v-2H4V5z"/></svg>Выйти</button>
      <div style="color:var(--muted);font-size:12.5px;padding:14px 20px">KayzoGram для веба и Android · версия 2.0</div>
    </div>
  </div>
</div>

<!-- ЧАТ -->
<div class="screen off" id="sChat">
  <div class="bar chatbar">
    <button class="ib" onclick="closeChat()"><svg viewBox="0 0 24 24"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z"/></svg></button>
    <div id="cAv"></div>
    <div class="who" onclick="openProfile(PEER)"><div class="n" id="cName2"></div><div class="s" id="cStatus"></div></div>
    <button class="ib" onclick="openProfile(PEER)"><svg viewBox="0 0 24 24"><path d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg></button>
  </div>
  <div class="wall" id="msgs"></div>
  <div class="inbar">
    <button class="ib" onclick="emojiSheet()"><svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm-3.5-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm7 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM12 17.5a5.5 5.5 0 0 0 5.1-3.5H6.9a5.5 5.5 0 0 0 5.1 3.5z"/></svg></button>
    <textarea id="txt" rows="1" placeholder="Сообщение" oninput="grow()" onkeydown="if(event.key==='Enter'&&!event.shiftKey&&!isTouch){event.preventDefault();sendMsg()}"></textarea>
    <button class="ib sendb" id="sendBtn" onclick="sendMsg()"><svg viewBox="0 0 24 24"><path d="M2 21l21-9L2 3v7l15 2-15 2z"/></svg></button>
  </div>
</div>

<!-- ПРОФИЛЬ -->
<div class="screen off" id="sProfile">
  <div class="phead">
    <div class="bar"><button class="ib" onclick="back('sProfile')"><svg viewBox="0 0 24 24"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z"/></svg></button><div class="title"></div><button class="ib hidden" id="pEdit" onclick="openSettings()"><svg viewBox="0 0 24 24"><path d="M3 17.3V21h3.8L17.8 9.9l-3.7-3.7L3 17.3zM20.7 7a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.7 3.7L20.7 7z"/></svg></button></div>
    <div class="pinfo"><div id="pAv"></div><div style="min-width:0"><div class="n" id="pName"></div><div class="s" id="pStatus"></div></div></div>
  </div>
  <div class="scroll" id="pBody"></div>
  <button class="fab hidden" id="pMsg" onclick="openChat(PROFILE)"><svg viewBox="0 0 24 24"><path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2z"/></svg></button>
</div>

<!-- ПРОСТЫЕ СТРАНИЦЫ -->
<div class="screen off" id="sPage">
  <div class="bar"><button class="ib" onclick="back('sPage')"><svg viewBox="0 0 24 24"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z"/></svg></button><div class="title" id="pgTitle"></div><button class="ib hidden" id="pgOk"><svg viewBox="0 0 24 24"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg></button></div>
  <div class="scroll" id="pgBody"></div>
</div>

</div>
<script>
var API = '';
var T = localStorage.getItem('kg_token') || '';
var ME = null, PEER = 0, PROFILE = 0, CHATS = [], MSGS = [], READ_UPTO = 0, LAST_ID = 0, BOT = 'kayzogram_bot', USERS = {};
var COUNTRY = { code: '999', name: 'KayzoGram', flag: '🔷' };
var isTouch = 'ontouchstart' in window;
var timers = {};
function $(id) { return document.getElementById(id); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function linkify(s) { return esc(s).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>').replace(/(^|\s)@([a-zA-Z0-9_]{2,32})/g, '$1<a href="#" onclick="openUsername(\'$2\');return false">@$2</a>'); }
function toast(t) { var d = document.createElement('div'); d.className = 'toast'; d.textContent = t; $('app').appendChild(d); setTimeout(function () { d.remove(); }, 2400); }

function api(path, body) {
  var o = { method: body ? 'POST' : 'GET', headers: {} };
  if (T) o.headers.Authorization = 'Bearer ' + T;
  if (body) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
  return fetch(API + path, o).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (d) {
      if (r.status === 401 && T) { T = ''; localStorage.removeItem('kg_token'); show('sNum'); }
      if (!r.ok || d.error) { var e = new Error(d.error || ('Ошибка ' + r.status)); e.status = r.status; throw e; }
      return d;
    });
  });
}

/* ---------- темы ---------- */
function applyTheme() { var d = localStorage.getItem('kg_dark'); var on = d === '1' || (d === null && matchMedia('(prefers-color-scheme: dark)').matches); document.body.classList.toggle('dark', on); document.documentElement.classList.toggle('dark', on); document.querySelector('meta[name=theme-color]').content = on ? '#212d3b' : '#517da2'; }
function toggleDark() { localStorage.setItem('kg_dark', document.body.classList.contains('dark') ? '0' : '1'); applyTheme(); }
applyTheme();

/* ---------- экраны ---------- */
var STACK = [];
function show(id) { ['sNum', 'sCode', 'sList'].forEach(function (s) { $(s).classList.toggle('off', s !== id); }); ['sChat', 'sProfile', 'sPage'].forEach(function (s) { $(s).classList.add('off'); }); STACK = []; }
function push(id) { $(id).classList.remove('off'); $(id).style.zIndex = 5 + STACK.length; STACK.push(id); history.pushState({ s: id }, ''); }
function back(id) { var i = STACK.lastIndexOf(id); if (i < 0) return; $(id).classList.add('off'); STACK.splice(i, 1); if (id === 'sChat') { PEER = 0; loadChats(); } }
window.addEventListener('popstate', function () { var sh = document.querySelector('.sheetwrap'); if (sh) { sh.remove(); return; } if ($('drawer').classList.contains('on')) { drawer(false); return; } if (STACK.length) back(STACK[STACK.length - 1]); });
function goBack() { if (STACK.length) history.back(); }

/* ---------- аватарки и значки ---------- */
function initials(u) { var n = (u && (u.name || u.username)) || '?'; var p = n.trim().split(/\s+/); return ((p[0] || '?')[0] + (p[1] ? p[1][0] : '')).toUpperCase(); }
function avatar(u, size, withOnline) {
  if (!u) u = {};
  if (ME && u.id === ME.id && size !== 66 && size !== 74 && PEER === ME.id && size === 42) return '<div class="av saved" style="width:' + size + 'px;height:' + size + 'px"><svg viewBox="0 0 24 24" width="' + (size * .5) + '" height="' + (size * .5) + '" style="fill:#fff"><path d="M17 3H7a2 2 0 0 0-2 2v16l7-3 7 3V5a2 2 0 0 0-2-2z"/></svg></div>';
  var c = 'c' + (Math.abs(u.id || 0) % 7);
  var fs = Math.round(size * .4);
  var on = withOnline && isOnline(u) ? '<span class="online-dot"></span>' : '';
  if (u.frame === 'rainbow') return '<div class="av ring" style="width:' + size + 'px;height:' + size + 'px;font-size:' + fs + 'px"><span class="' + c + '">' + esc(initials(u)) + '</span>' + on + '</div>';
  return '<div class="av ' + c + '" style="width:' + size + 'px;height:' + size + 'px;font-size:' + fs + 'px">' + esc(initials(u)) + on + '</div>';
}
var SVG_VERIFIED = '<svg viewBox="0 0 24 24"><path fill="#4ea4f6" d="M12 1.5l2.6 1.9 3.2-.1 1 3.1 2.6 1.9-1 3.1 1 3.1-2.6 1.9-1 3.1-3.2-.1L12 22.5l-2.6-1.9-3.2.1-1-3.1-2.6-1.9 1-3.1-1-3.1 2.6-1.9 1-3.1 3.2.1z"/><path fill="#fff" d="M10.6 15.6l-3.2-3.2 1.4-1.4 1.8 1.8 4.6-4.6 1.4 1.4z"/></svg>';
var SVG_PREMIUM = '<svg viewBox="0 0 24 24"><defs><linearGradient id="pg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b93ff"/><stop offset=".5" stop-color="#976fff"/><stop offset="1" stop-color="#e46ace"/></linearGradient></defs><path fill="url(#pg)" d="M12 2l3.1 6.6 7.2.8-5.4 4.9 1.5 7.1L12 17.8 5.6 21.4l1.5-7.1L1.7 9.4l7.2-.8z"/></svg>';
function badges(u, white) {
  if (!u) return '';
  var b = '';
  if (u.verified) b += SVG_VERIFIED;
  if (u.premium) b += SVG_PREMIUM;
  if (u.major) b += '<span class="e" title="Мажор">👑</span>';
  if (u.video) b += '<span class="e" title="За видео">🎬</span>';
  if (u.seller) b += '<span class="e" title="Продажи">💼</span>';
  if (u.dev) b += '<span class="e" title="Разработчик KayzoGram">⚒️</span>';
  return b ? '<span class="badges">' + b + '</span>' : '';
}
function displayName(u) { if (!u) return 'Удалённый аккаунт'; if (ME && u.id === ME.id && PEER === ME.id) return 'Избранное'; return u.name || (u.username ? '@' + u.username : (u.number || 'Без имени')); }
function isOnline(u) { return u && u.last_seen && Date.now() - u.last_seen < 70000; }
function seen(u) {
  if (!u) return '';
  if (isOnline(u)) return 'в сети';
  if (!u.last_seen) return 'был(а) давно';
  var d = new Date(u.last_seen), now = new Date(), diff = (now - d) / 60000;
  if (diff < 60) return 'был(а) ' + Math.max(1, Math.round(diff)) + ' мин. назад';
  if (d.toDateString() === now.toDateString()) return 'был(а) в ' + hm(u.last_seen);
  var y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'был(а) вчера в ' + hm(u.last_seen);
  return 'был(а) ' + d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
}
function hm(ts) { var d = new Date(ts); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
function listTime(ts) { var d = new Date(ts), now = new Date(); if (d.toDateString() === now.toDateString()) return hm(ts); if (now - d < 6 * 864e5) return ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'][d.getDay()]; return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' }); }
function dayLabel(ts) { var d = new Date(ts), now = new Date(); if (d.toDateString() === now.toDateString()) return 'Сегодня'; var y = new Date(now); y.setDate(y.getDate() - 1); if (d.toDateString() === y.toDateString()) return 'Вчера'; return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' }); }
var TICK1 = '<svg viewBox="0 0 24 24"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>';
var TICK2 = '<svg viewBox="0 0 24 24"><path d="M18 7l-1.4-1.4-6.3 6.3 1.4 1.4L18 7zm4.2-1.4L11.7 16.2 7.5 12l-1.4 1.4 5.6 5.6 12-12-1.5-1.4zM.4 13.4L6 19l1.4-1.4L1.8 12 .4 13.4z"/></svg>';

/* ---------- вход ---------- */
var COUNTRIES = [{ code: '999', name: 'KayzoGram', flag: '🔷' }, { code: '888', name: 'Анонимные номера', flag: '🕶️' }];
function pickCountry() {
  sheet('<h3>Выберите страну</h3>' + COUNTRIES.map(function (c, i) { return '<button class="opt" onclick="setCountry(' + i + ')"><span class="f">' + c.flag + '</span>' + c.name + '<span class="c">+' + c.code + '</span></button>'; }).join(''));
}
function setCountry(i) { COUNTRY = COUNTRIES[i]; $('cFlag').textContent = COUNTRY.flag; $('cName').textContent = COUNTRY.name; $('cCode').textContent = '+' + COUNTRY.code; closeSheet(); $('num').focus(); }
$('num').addEventListener('input', function () {
  var d = this.value.replace(/\D/g, '');
  if (d.length === 11 && (d.indexOf('999') === 0 || d.indexOf('888') === 0)) { setCountry(d.indexOf('888') === 0 ? 1 : 0); d = d.slice(3); }
  d = d.slice(0, 8); this.value = d.length > 4 ? d.slice(0, 4) + ' ' + d.slice(4) : d;
  if (d.length === 8) sendCode();
});
$('num').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendCode(); });
var PHONE = '';
var sending = false;
function sendCode(again) {
  if (sending) return;
  var d = again ? PHONE : COUNTRY.code + $('num').value.replace(/\D/g, '');
  $('eNum').textContent = ''; $('eCode').textContent = '';
  if (d.length !== 11) { $('eNum').textContent = 'Введите 8 цифр номера'; return; }
  sending = true;
  api('/api/auth/send', { number: d }).then(function () {
    PHONE = d; $('codeTitle').textContent = '+' + d.slice(0, 3) + ' ' + d.slice(3, 7) + ' ' + d.slice(7);
    if (again) toast('Код отправлен ещё раз'); else { $('sCode').classList.remove('off'); $('code').value = ''; setTimeout(function () { $('code').focus(); }, 250); }
  }).catch(function (e) { (again ? $('eCode') : $('eNum')).textContent = e.message; }).then(function () { sending = false; });
}
$('code').addEventListener('input', function () { this.value = this.value.replace(/\D/g, '').slice(0, 5); if (this.value.length === 5) verify(); });
function verify() {
  var c = $('code').value;
  if (c.length !== 5) { $('eCode').textContent = 'Введите 5 цифр кода'; return; }
  api('/api/auth/verify', { number: PHONE, code: c }).then(function (d) {
    T = d.token; localStorage.setItem('kg_token', T); ME = d.me;
    if (!ME.name) return firstName();
    start();
  }).catch(function (e) { $('eCode').textContent = e.message; $('code').value = ''; });
}
function firstName() {
  page('Ваше имя', '<div class="empty" style="padding:30px 20px 10px"><div class="big">👋</div>Как вас зовут? Это имя увидят собеседники.</div><div class="field2"><div class="lab">Имя</div><input id="fn" maxlength="64"></div>', function () {
    var n = $('fn').value.trim(); if (!n) return toast('Введите имя');
    api('/api/me', { name: n }).then(function (d) { ME = d.me || ME; ME.name = n; back('sPage'); start(); }).catch(function (e) { toast(e.message); });
  });
  show('sList'); push('sPage');
  setTimeout(function () { $('fn').focus(); }, 300);
}
function logout() { if (!confirm('Выйти из аккаунта?')) return; api('/api/logout', {}).catch(function () {}); T = ''; localStorage.removeItem('kg_token'); ME = null; drawer(false); show('sNum'); }

/* ---------- главный экран ---------- */
function start() {
  show('sList'); renderDrawer(); loadChats();
  clearInterval(timers.list); timers.list = setInterval(function () { if (!PEER) loadChats(); refreshMe(); }, 5000);
}
function refreshMe() { api('/api/me').then(function (d) { if (d.me) { ME = d.me; renderDrawer(); } }).catch(function () {}); }
function renderDrawer() {
  if (!ME) return;
  $('dAv').innerHTML = avatar(ME, 66);
  $('dName').innerHTML = '<span>' + esc(ME.name || 'Без имени') + '</span>' + badges(ME);
  $('dPhone').textContent = ME.number || '';
  $('dStars').textContent = (ME.stars != null ? ME.stars : '') + ' ⭐';
}
function drawer(on) { $('drawer').classList.toggle('on', on); $('shade').classList.toggle('on', on); if (on) history.pushState({ d: 1 }, ''); }
function loadChats() {
  if (!T) return;
  api('/api/chats').then(function (d) { CHATS = d.chats || []; CHATS.forEach(function (c) { if (c.peer) USERS[c.peer.id] = c.peer; }); if (!$('q').value.trim()) renderList(); }).catch(function () {});
}
function renderList() {
  var h = '';
  if (!CHATS.some(function (c) { return c.peer && ME && c.peer.id === ME.id; })) {
    h += row({ id: ME.id, saved: true }, 'Избранное', '<span style="color:var(--muted)">Сохраняйте сообщения здесь</span>', '', '', 0);
  }
  CHATS.forEach(function (c) {
    var p = c.peer || {}; var mine = ME && c.last.from_id === ME.id; var self = ME && p.id === ME.id;
    var nm = self ? 'Избранное' : displayName(p);
    var prev = (mine && !self ? '<b>Вы: </b>' : '') + esc(c.last.text || '');
    var tick = mine && !self ? (c.last.read ? TICK2 : TICK1) : '';
    h += row(self ? { id: p.id, saved: true } : p, nm, prev, listTime(c.last.ts), tick, c.unread);
  });
  if (!CHATS.length) h += '<div class="empty"><div class="big">💬</div>Здесь пока пусто.<br>Нажмите ✏️, чтобы найти собеседника по имени, @юзернейму или номеру.</div>';
  $('list').innerHTML = h;
}
function row(u, nm, prev, time, tick, unread) {
  var av = u.saved ? '<div class="av saved" style="width:54px;height:54px"><svg viewBox="0 0 24 24" width="27" height="27" style="fill:#fff"><path d="M17 3H7a2 2 0 0 0-2 2v16l7-3 7 3V5a2 2 0 0 0-2-2z"/></svg></div>' : avatar(u, 54, true);
  return '<div class="row" onclick="openChat(' + u.id + ')">' + av + '<div class="mid"><div class="l1"><div class="nm"><span>' + esc(nm) + '</span>' + (u.saved ? '' : badges(u)) + '</div><div class="tm">' + tick + time + '</div></div><div class="l2"><div class="pv">' + prev + '</div>' + (unread ? '<div class="cnt">' + unread + '</div>' : '') + '</div></div></div>';
}

/* ---------- поиск ---------- */
function openSearch() { $('listBar').classList.add('hidden'); $('searchBar').classList.remove('hidden'); $('q').value = ''; $('q').focus(); $('list').innerHTML = '<div class="empty">Введите имя, @юзернейм или номер</div>'; }
function closeSearch() { $('searchBar').classList.add('hidden'); $('listBar').classList.remove('hidden'); $('q').value = ''; renderList(); }
var sTimer;
function doSearch() {
  clearTimeout(sTimer); var q = $('q').value.trim();
  if (!q) { $('list').innerHTML = '<div class="empty">Введите имя, @юзернейм или номер</div>'; return; }
  sTimer = setTimeout(function () {
    api('/api/search?q=' + encodeURIComponent(q)).then(function (d) {
      var us = d.users || [];
      $('list').innerHTML = us.length ? '<div style="padding:10px 16px 4px;color:var(--link);font-weight:500;font-size:14.5px">Глобальный поиск</div>' + us.map(function (u) { USERS[u.id] = u; return row(u, displayName(u), (u.username ? '@' + esc(u.username) : esc(u.number || '')), '', '', 0); }).join('') : '<div class="empty">Ничего не найдено</div>';
    }).catch(function (e) { $('list').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
  }, 300);
}
function openUsername(un) { api('/api/search?q=' + encodeURIComponent('@' + un)).then(function (d) { var u = (d.users || []).filter(function (x) { return (x.username || '').toLowerCase() === un.toLowerCase(); })[0]; if (u) openProfile(u.id); else toast('Пользователь не найден'); }); }

/* ---------- чат ---------- */
function openChat(id) {
  drawer(false); if ($('searchBar').classList.contains('hidden') === false) closeSearch();
  PEER = id; MSGS = []; LAST_ID = 0; READ_UPTO = 0;
  var u = USERS[id] || (ME && ME.id === id ? ME : { id: id });
  renderChatHead(u);
  $('msgs').innerHTML = '';
  if (STACK.indexOf('sChat') < 0) push('sChat'); else $('sChat').classList.remove('off');
  if (STACK.indexOf('sProfile') >= 0) back('sProfile');
  loadMsgs(true);
  clearInterval(timers.chat); timers.chat = setInterval(function () { if (PEER) loadMsgs(false); }, 2000);
  if (!isTouch) setTimeout(function () { $('txt').focus(); }, 250);
}
function renderChatHead(u) {
  var self = ME && u.id === ME.id;
  $('cAv').innerHTML = avatar(u, 42);
  $('cName2').innerHTML = '<span style="overflow:hidden;text-overflow:ellipsis">' + esc(self ? 'Избранное' : displayName(u)) + '</span>' + (self ? '' : badges(u));
  $('cStatus').textContent = self ? '' : seen(u);
}
function closeChat() { clearInterval(timers.chat); goBack(); }
function loadMsgs(first) {
  var peer = PEER;
  api('/api/messages?peer=' + peer + (LAST_ID && !first ? '&after=' + LAST_ID : '')).then(function (d) {
    if (peer !== PEER) return;
    if (d.peer) { USERS[d.peer.id] = d.peer; renderChatHead(d.peer); }
    var nw = (d.messages || []).filter(function (m) { return m.id > LAST_ID; });
    var changed = d.read_upto !== READ_UPTO; READ_UPTO = d.read_upto || 0;
    if (nw.length) { MSGS = MSGS.concat(nw); LAST_ID = MSGS[MSGS.length - 1].id; }
    if (nw.length || changed || first) renderMsgs(first || nw.length);
    if (nw.some(function (m) { return m.from_id !== ME.id; }) || first) api('/api/read', { peer: peer }).catch(function () {});
  }).catch(function () {});
}
function renderMsgs(scroll) {
  var box = $('msgs'); var atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  var h = '', lastDay = '';
  if (!MSGS.length) h = '<div class="day" style="margin-top:40%"><span style="padding:12px 18px;border-radius:16px;font-weight:400;line-height:1.5">' + (PEER === ME.id ? 'Избранное<br><span style="opacity:.8">Пересылайте сюда заметки и файлы</span>' : 'Сообщений пока нет…<br><span style="opacity:.8">Напишите что-нибудь 👋</span>') + '</span></div>';
  MSGS.forEach(function (m, i) {
    var dl = dayLabel(m.ts); if (dl !== lastDay) { h += '<div class="day"><span>' + dl + '</span></div>'; lastDay = dl; }
    var out = m.from_id === ME.id; var nx = MSGS[i + 1];
    var tail = !nx || nx.from_id !== m.from_id || dayLabel(nx.ts) !== dl;
    var read = out && (PEER === ME.id || m.id <= READ_UPTO);
    var tick = out ? (read ? TICK2 : TICK1) : '';
    h += '<div class="msg' + (out ? ' out' : '') + (tail ? ' tail' : '') + '" style="' + (tail ? 'margin-bottom:6px' : '') + '"><div class="bub">' + linkify(m.text) + '<span class="meta' + (read ? ' read' : '') + '">' + hm(m.ts) + tick + '</span></div></div>';
  });
  box.innerHTML = h;
  if (scroll || atBottom) box.scrollTop = box.scrollHeight;
}
function grow() { var t = $('txt'); t.style.height = 'auto'; t.style.height = Math.min(140, t.scrollHeight) + 'px'; }
function sendMsg() {
  var t = $('txt'); var text = t.value.replace(/\s+$/, ''); if (!text.trim()) return;
  t.value = ''; grow();
  var tmp = { id: LAST_ID + 0.5, from_id: ME.id, text: text, ts: Date.now(), pending: true };
  MSGS.push(tmp); renderMsgs(true);
  api('/api/send', { peer: PEER, text: text }).then(function (d) {
    MSGS = MSGS.filter(function (m) { return m !== tmp; });
    if (d.message && d.message.id > LAST_ID) { MSGS.push(d.message); LAST_ID = d.message.id; }
    renderMsgs(true);
  }).catch(function (e) { MSGS = MSGS.filter(function (m) { return m !== tmp; }); renderMsgs(true); t.value = text; toast(e.message); });
}
var EMOJI = '😀😂🤣😍😘😎🤔😴😢😭😡👍👎👏🙏💪🔥❤️💔💯✨🎉🎁⭐️👑💎🚀🌈😈👀🤝🫡🥶🤡💀🙈🍕🍔☕️⚽️🎮🎧📱💸'.match(/(\p{Extended_Pictographic}(️)?)/gu) || [];
function emojiSheet() { sheet('<h3>Эмодзи</h3><div style="display:grid;grid-template-columns:repeat(8,1fr);padding:0 10px 10px">' + EMOJI.map(function (e) { return '<button style="font-size:28px;padding:8px 0" onclick="addEmoji(\'' + e + '\')">' + e + '</button>'; }).join('') + '</div>'); }
function addEmoji(e) { $('txt').value += e; grow(); }

/* ---------- профиль ---------- */
function openProfile(id) {
  drawer(false); PROFILE = id;
  var self = ME && id === ME.id;
  var fill = function (u) {
    USERS[u.id] = u;
    $('pAv').innerHTML = avatar(u, 74);
    $('pName').innerHTML = '<span>' + esc(u.name || 'Без имени') + '</span>' + badges(u);
    $('pStatus').textContent = self ? 'в сети' : seen(u);
    var b = '';
    b += '<div class="sect"><h4>Информация</h4>';
    if (u.number) b += '<div class="irow"><svg viewBox="0 0 24 24"><path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.2 11.4 11.4 0 0 0 3.6.6 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.2.2 2.5.6 3.6a1 1 0 0 1-.3 1l-2.2 2.2z"/></svg><div><div class="v">' + esc(u.number) + '</div><div class="k">Телефон</div></div></div>';
    else b += '<div class="irow"><svg viewBox="0 0 24 24"><path d="M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5zm0 12.5a5 5 0 1 1 0-10 5 5 0 0 1 0 10z"/></svg><div><div class="v">Номер скрыт</div><div class="k">Анонимный номер +888</div></div></div>';
    if (u.username) b += '<div class="irow"><svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 4.5 18.9l-.9-1.8A8 8 0 1 1 20 12v1.4c0 .9-.7 1.6-1.6 1.6s-1.4-.7-1.4-1.6V12a5 5 0 1 0-1.5 3.6 3.5 3.5 0 0 0 6.5-1.2V12A10 10 0 0 0 12 2zm0 13a3 3 0 1 1 0-6 3 3 0 0 1 0 6z"/></svg><div><div class="v">@' + esc(u.username) + '</div><div class="k">Имя пользователя</div></div></div>';
    if (u.bio) b += '<div class="irow"><svg viewBox="0 0 24 24"><path d="M11 7h2v2h-2zm0 4h2v6h-2zm1-9a10 10 0 1 0 0 20 10 10 0 0 0 0-20z"/></svg><div><div class="v">' + linkify(u.bio) + '</div><div class="k">О себе</div></div></div>';
    b += '</div>';
    var tags = [];
    if (u.verified) tags.push('✅ Верифицирован');
    if (u.premium) tags.push('🚀 Premium');
    if (u.major) tags.push('👑 Мажор');
    if (u.video) tags.push('🎬 За видео');
    if (u.seller) tags.push('💼 Продажи');
    if (u.dev) tags.push('⚒️ Разработчик KayzoGram');
    if (u.frame === 'rainbow') tags.push('🌈 Радужная рамка');
    if (tags.length) b += '<div class="gap"></div><div class="sect"><h4>Значки</h4><div class="tagline">' + tags.map(function (t) { return '<span class="tag">' + t + '</span>'; }).join('') + '</div></div>';
    if (self) {
      b += '<div class="gap"></div><div class="sect"><button class="ditem" onclick="openStars()"><svg viewBox="0 0 24 24" style="fill:#f5b100"><path d="M12 2l3.1 6.6 7.2.8-5.4 4.9 1.5 7.1L12 17.8 5.6 21.4l1.5-7.1L1.7 9.4l7.2-.8z"/></svg>Звёзды<span class="val">' + (ME.stars || 0) + ' ⭐</span></button>';
      b += '<button class="ditem" onclick="openNumbers()"><svg viewBox="0 0 24 24"><path d="M17 1H7a2 2 0 0 0-2 2v18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V3a2 2 0 0 0-2-2zm0 18H7V5h10v14z"/></svg>Мои номера</button>';
      b += '<button class="ditem" onclick="openSettings()"><svg viewBox="0 0 24 24"><path d="M3 17.3V21h3.8L17.8 9.9l-3.7-3.7L3 17.3z"/></svg>Изменить профиль</button></div>';
    } else {
      b += '<button class="bigbtn" onclick="openChat(' + u.id + ')">Написать сообщение</button>';
      b += '<button class="bigbtn ghost" onclick="openBot(\'transfer\')">⭐ Подарить звёзды</button>';
    }
    $('pBody').innerHTML = b;
    $('pEdit').classList.toggle('hidden', !self);
    $('pMsg').classList.toggle('hidden', self);
  };
  if (self) fill(ME); else if (USERS[id]) fill(USERS[id]); else { $('pName').textContent = ''; $('pBody').innerHTML = ''; }
  if (STACK.indexOf('sProfile') < 0) push('sProfile');
  if (self) api('/api/me').then(function (d) { if (d.me) { ME = d.me; fill(ME); } });
  else api('/api/user?id=' + id).then(function (d) { if (d.user) fill(d.user); }).catch(function (e) { toast(e.message); });
}

/* ---------- страницы ---------- */
function page(title, html, onOk) {
  $('pgTitle').textContent = title; $('pgBody').innerHTML = html;
  $('pgOk').classList.toggle('hidden', !onOk); $('pgOk').onclick = onOk || null;
  if (STACK.indexOf('sPage') < 0) push('sPage');
}
function openSettings() {
  drawer(false);
  page('Изменить профиль', '<div style="text-align:center;padding:20px 0 6px">' + avatar(ME, 90) + '</div>' +
    '<div class="field2"><div class="lab">Имя</div><input id="eName" maxlength="64" value="' + esc(ME.name || '') + '"></div>' +
    '<div class="field2"><div class="lab">Имя пользователя</div><input id="eUser" maxlength="32" placeholder="@username" value="' + esc(ME.username ? '@' + ME.username : '') + '"></div>' +
    '<div class="field2"><div class="lab">О себе</div><textarea id="eBio" rows="2" maxlength="140">' + esc(ME.bio || '') + '</textarea></div>' +
    '<p style="color:var(--muted);font-size:13.5px;padding:0 20px">Короткие NFT-юзернеймы (например @gold) покупаются в боте в разделе «📦 Каталог».</p>' +
    '<div class="gap" style="margin-top:14px"></div><button class="ditem" onclick="toggleDark()"><svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9c0-.5 0-1-.1-1.4A5.5 5.5 0 0 1 12.4 3.1L12 3z"/></svg>Ночная тема</button>',
    function () {
      var un = $('eUser').value.trim().replace(/^@/, '');
      api('/api/me', { name: $('eName').value, username: un, bio: $('eBio').value }).then(function (d) { if (d.me) ME = d.me; renderDrawer(); toast('Сохранено'); goBack(); }).catch(function (e) { toast(e.message); });
    });
}
function openStars() {
  drawer(false);
  api('/api/me').then(function (d) { if (d.me) { ME = d.me; renderDrawer(); } }).catch(function () {}).then(function () {
    page('Звёзды', '<div class="stars-hero"><div class="s">⭐️</div><div class="v">' + (ME.stars || 0) + '</div><div class="t">Ваш баланс звёзд KayzoGram</div></div>' +
      (ME.gram != null ? '<div style="text-align:center;color:var(--muted);margin-bottom:10px">💎 Граммы: ' + (ME.gram || 0) + '</div>' : '') +
      '<button class="bigbtn" onclick="openBot(\'shop\')">Купить звёзды</button>' +
      '<button class="bigbtn ghost" onclick="openBot(\'bonus\')">🎁 Бонус дня</button>' +
      '<button class="bigbtn ghost" onclick="openBot(\'transfer\')">💸 Перевести другу</button>' +
      '<p style="color:var(--muted);font-size:13.5px;padding:6px 22px 20px;text-align:center">Звёздами оплачиваются номера, анонимные +888, NFT-юзернеймы и галочки.</p>');
  });
}
function openNumbers() {
  drawer(false);
  api('/api/numbers').then(function (d) {
    var rows = (d.numbers || []).map(function (n) { return '<div class="irow"><span style="font-size:24px">' + (n.main ? '🆓' : (n.anon ? '🕶️' : '💰')) + '</span><div style="flex:1"><div class="v">' + esc(n.number) + (n.current ? ' <span style="color:var(--link);font-size:13px">· этот аккаунт</span>' : '') + '</div><div class="k">' + (n.main ? 'Основной, бесплатный' : (n.anon ? 'Анонимный' : 'Купленный')) + '</div></div></div>'; }).join('');
    page('Мои номера', '<div class="sect">' + rows + '</div><p style="color:var(--muted);font-size:14px;padding:4px 20px 10px">Каждый номер — отдельный аккаунт. Чтобы войти с другим номером, выйдите и введите его на экране входа — код придёт в бота.</p>' +
      '<button class="bigbtn" onclick="openBot(\'numbers\')">🎲 Купить номер +999</button><button class="bigbtn ghost" onclick="openBot(\'numbers\')">🕶️ Анонимный номер +888</button>');
  }).catch(function (e) { toast(e.message); });
}
function invite() { drawer(false); openBot('ref'); }
function openBot(what) { var start = { shop: 'shop', catalog: 'catalog', numbers: 'numbers', ref: 'ref', bonus: 'bonus', transfer: 'transfer' }[what]; window.open('https://t.me/' + BOT + (start ? '?start=' + start : ''), '_blank'); }

/* ---------- шторки ---------- */
function sheet(html) { closeSheet(); var w = document.createElement('div'); w.className = 'sheetwrap'; w.onclick = function (e) { if (e.target === w) closeSheet(); }; w.innerHTML = '<div class="sheet">' + html + '</div>'; $('app').appendChild(w); history.pushState({ sh: 1 }, ''); }
function closeSheet() { var s = document.querySelector('.sheetwrap'); if (s) s.remove(); }

/* ---------- старт ---------- */
api('/api/info').then(function (d) { if (d.bot) { BOT = d.bot; ['botLink', 'botLink2'].forEach(function (i) { $(i).textContent = '@' + BOT; $(i).href = 'https://t.me/' + BOT; }); $('botName3').textContent = '@' + BOT; } }).catch(function () {});
if (T) { api('/api/me').then(function (d) { ME = d.me; if (!ME.name) firstName(); else start(); }).catch(function () { show('sNum'); }); } else show('sNum');
document.addEventListener('visibilitychange', function () { if (!document.hidden && T && ME) { loadChats(); if (PEER) loadMsgs(false); } });
</script>
</body></html>
`;

const SITE_HTML = String.raw`<!DOCTYPE html>
<html lang="ru"><head>
<meta charset="utf-8"><link rel="icon" href="/logo.jpg"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>KayzoGram — приватный мессенджер</title>
<meta name="description" content="KayzoGram — приватный мессенджер в стиле Telegram. Свой сервер, звёзды, подарки и статусы.">
<meta name="theme-color" content="#17212b">
<style>
:root{--bg:#0e1621;--bg2:#17212b;--card:#1c2733;--line:#26323f;--text:#f2f5f8;--muted:#8b9aab;--blue:#2ea6ff;--blue2:#1a86d8;--ok:#4fd18b;--bad:#ff6b6b;--gold:#ffd257}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--blue);text-decoration:none}
.wrap{max-width:980px;margin:0 auto;padding:0 20px}
nav{position:sticky;top:0;z-index:10;background:rgba(14,22,33,.85);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
nav .wrap{display:flex;align-items:center;gap:12px;height:60px}
nav .brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;color:var(--text);flex:1}
nav .links a{color:var(--muted);margin-left:18px;font-size:15px}
nav .links a:hover{color:var(--text)}
.logo{width:36px;height:36px}
.hero{padding:70px 0 50px;text-align:center;background:radial-gradient(ellipse at top,rgba(46,166,255,.18),transparent 60%)}
.hero .logo{width:120px;height:120px;margin-bottom:18px;filter:drop-shadow(0 12px 30px rgba(46,166,255,.35))}
.hero h1{font-size:44px;line-height:1.1;margin:0 0 14px}
.hero p{color:var(--muted);font-size:19px;max-width:620px;margin:0 auto 28px}
.btn{display:inline-block;background:linear-gradient(180deg,var(--blue),var(--blue2));color:#fff;font-weight:600;border:0;border-radius:12px;padding:13px 24px;font-size:16px;cursor:pointer;font-family:inherit}
.btn.ghost{background:var(--card);color:var(--text);border:1px solid var(--line)}
.btn:disabled{opacity:.5;cursor:default}
.btns{display:flex;gap:12px;justify-content:center;flex-wrap:wrap}
section{padding:56px 0}
h2{font-size:30px;margin:0 0 8px;text-align:center}
.sub{color:var(--muted);text-align:center;margin:0 auto 34px;max-width:600px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px}
.card .ic{font-size:30px;margin-bottom:8px}
.card h3{margin:0 0 6px;font-size:18px}
.card p{margin:0;color:var(--muted);font-size:15px}
.steps{counter-reset:s;display:grid;gap:12px;max-width:640px;margin:0 auto}
.step{display:flex;gap:16px;align-items:flex-start;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px}
.step:before{counter-increment:s;content:counter(s);flex:none;width:34px;height:34px;border-radius:50%;background:var(--blue);display:flex;align-items:center;justify-content:center;font-weight:700}
.step b{display:block}.step span{color:var(--muted);font-size:15px}
.roles{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;margin-bottom:26px}
.role{background:var(--card);border:2px solid var(--line);border-radius:18px;padding:20px;cursor:pointer;transition:border-color .15s}
.role.on{border-color:var(--blue)}
.role h3{margin:0 0 4px}.role .tag{font-size:12px;padding:3px 9px;border-radius:20px;background:#10322a;color:var(--ok);margin-left:6px}
.role.admin .tag{background:#2a2250;color:#a99bff}
.role ul{margin:10px 0 0;padding-left:18px;color:var(--muted);font-size:14.5px}
.form{background:var(--bg2);border:1px solid var(--line);border-radius:20px;padding:24px;max-width:640px;margin:0 auto}
.form label{display:block;font-size:14px;color:var(--muted);margin:14px 0 6px}
input,textarea{width:100%;font:inherit;color:var(--text);background:var(--card);border:1.5px solid var(--line);border-radius:12px;padding:12px 14px;outline:0}
input:focus,textarea:focus{border-color:var(--blue)}
textarea{min-height:84px;resize:vertical}
.err{color:var(--bad);font-size:14px;min-height:20px;margin-top:8px}
.okbox{text-align:center;padding:10px 0}
.okbox .big{font-size:54px}
.hidden{display:none!important}
.muted{color:var(--muted)}
details{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin-bottom:10px}
summary{cursor:pointer;font-weight:600}
details p{color:var(--muted);margin:10px 0 0}
footer{border-top:1px solid var(--line);padding:30px 0;color:var(--muted);font-size:14px;text-align:center}
@media (max-width:640px){.hero h1{font-size:34px}nav .links{display:none}section{padding:44px 0}}
</style></head><body>

<svg width="0" height="0" style="position:absolute"><defs>
<symbol id="kg" viewBox="0 0 1024 1024">
<linearGradient id="g1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#41BCF5"/><stop offset="1" stop-color="#1A86D8"/></linearGradient>
<linearGradient id="g2" gradientUnits="userSpaceOnUse" x1="0" y1="352" x2="0" y2="608"><stop offset="0" stop-color="#2FA9EE"/><stop offset="1" stop-color="#1878CC"/></linearGradient>
<circle cx="512" cy="512" r="512" fill="url(#g1)"/>
<path fill="#fff" d="M512 210c178 0 322 120 322 268s-144 268-322 268c-38 0-74-5-108-15L262 806l38-128c-52-48-84-113-84-200 0-148 118-268 296-268z"/>
<path fill="url(#g2)" stroke="url(#g2)" stroke-width="14" stroke-linejoin="round" d="M411 359 H475 V470 L594 359 H686 L556 488 L690 601 H598 L475 497 V601 H411 Z"/>
</symbol></defs></svg>

<nav><div class="wrap">
  <a class="brand" href="#"><img class="logo" src="/logo.jpg" alt="" style="border-radius:24%">KayzoGram</a>
  <div class="links"><a href="#about">О нас</a><a href="#start">Как начать</a><a href="#team">Команда</a><a href="#faq">Вопросы</a></div>
</div></nav>

<header class="hero"><div class="wrap">
  <img class="logo" src="/logo.jpg" alt="" style="border-radius:24%">
  <h1>KayzoGram</h1>
  <p>Приватный мессенджер в стиле Telegram. Свой сервер, свои аккаунты, звёзды, статусы и подарки.</p>
  <div class="btns">
    <a class="btn" href="https://t.me/kayzogram_bot" target="_blank" rel="noopener">Получить номер</a>
    <a class="btn ghost" href="#team">Вступить в команду</a>
  </div>
</div></header>

<section id="about"><div class="wrap">
  <h2>О нас</h2>
  <p class="sub">KayzoGram — это не настоящий Telegram, а свой мессенджер со своим сервером. Мы делаем его для своих: удобно, красиво и с фишками, которых нет в обычных чатах.</p>
  <div class="grid">
    <div class="card"><div class="ic">🔒</div><h3>Свой сервер</h3><p>Аккаунты и переписка хранятся на сервере KayzoGram, а не у чужих компаний.</p></div>
    <div class="card"><div class="ic">📱</div><h3>Номер без SIM-карты</h3><p>Номер +999 выдаёт наш бот, код для входа тоже приходит в бот. Настоящий телефон не нужен.</p></div>
    <div class="card"><div class="ic">⭐</div><h3>Звёзды и граммы</h3><p>Внутренняя валюта. Каждый новый пользователь сразу получает 1 000 звёзд.</p></div>
    <div class="card"><div class="ic">👑</div><h3>Статусы</h3><p>Галочка верификации, статус «Мажор», Premium и значок разработчика для команды.</p></div>
  </div>
</div></section>

<section id="start"><div class="wrap">
  <h2>Как начать</h2>
  <p class="sub">Три шага, и ты в KayzoGram.</p>
  <div class="steps">
    <div class="step"><div><b>Открой бота <a href="https://t.me/kayzogram_bot" target="_blank" rel="noopener">@kayzogram_bot</a></b><span>Нажми «Старт» — бот сразу выдаст тебе номер +999.</span></div></div>
    <div class="step"><div><b>Открой приложение KayzoGram</b><span>Введи свой номер +999.</span></div></div>
    <div class="step"><div><b>Введи код из бота</b><span>Код для входа придёт в чат с ботом. Готово!</span></div></div>
  </div>
</div></section>

<section id="team"><div class="wrap">
  <h2>Вступить в команду</h2>
  <p class="sub">Хочешь помогать KayzoGram? Выбери должность и заполни заявку. Ответ придёт тебе в бота.</p>

  <div class="roles">
    <div class="role on" data-role="moderator" onclick="pickRole('moderator')">
      <h3>Модератор <span class="tag">помощь</span></h3>
      <ul><li>Следит за порядком</li><li>Банит нарушителей</li><li>Помогает новичкам</li></ul>
    </div>
    <div class="role admin" data-role="admin" onclick="pickRole('admin')">
      <h3>Админ <span class="tag">управление</span></h3>
      <ul><li>Всё, что модератор</li><li>Выдаёт звёзды и значки</li><li>Делает рассылки</li></ul>
    </div>
  </div>

  <div class="form">
    <div id="s1">
      <label>Твой номер KayzoGram</label>
      <input id="num" inputmode="numeric" placeholder="+999 1234 5678" autocomplete="off">
      <div class="err" id="e1"></div>
      <button class="btn" style="width:100%" onclick="sendCode()">Получить код в бота</button>
      <p class="muted" style="font-size:14px;margin:12px 0 0">Нет номера? Возьми его в <a href="https://t.me/kayzogram_bot" target="_blank" rel="noopener">@kayzogram_bot</a>.</p>
    </div>
    <div id="s2" class="hidden">
      <label>Код из бота</label>
      <input id="code" inputmode="numeric" maxlength="5" placeholder="•••••" style="text-align:center;letter-spacing:10px;font-size:22px">
      <div class="err" id="e2"></div>
      <button class="btn" style="width:100%" onclick="verify()">Войти</button>
    </div>
    <div id="s3" class="hidden">
      <p style="margin:0">Заявка от <b id="who"></b> на должность <b id="rname"></b></p>
      <div id="qs"></div>
      <div class="err" id="e3"></div>
      <button class="btn" style="width:100%" id="sendBtn" onclick="submitApp()">Отправить заявку</button>
    </div>
    <div id="s4" class="hidden okbox">
      <div class="big" id="okIcon">✅</div>
      <h3 id="okTitle" style="margin:6px 0">Заявка отправлена!</h3>
      <p class="muted" id="okText" style="margin:0">Мы рассмотрим её и ответим тебе в бота.</p>
    </div>
  </div>
</div></section>

<section id="faq"><div class="wrap" style="max-width:720px">
  <h2>Вопросы</h2>
  <p class="sub">Коротко о главном.</p>
  <details><summary>Это настоящий Telegram?</summary><p>Нет. KayzoGram — отдельный мессенджер со своим сервером. Он похож на Telegram внешне, но аккаунты в нём свои.</p></details>
  <details><summary>Номер +999 — это настоящий номер?</summary><p>Нет, он работает только внутри KayzoGram. Звонить или писать SMS на него нельзя.</p></details>
  <details><summary>Как купить звёзды или верификацию?</summary><p>В боте @kayzogram_bot нажми «🛒 Магазин». Оплата — Telegram Stars, товар зачисляется сразу.</p></details>
  <details><summary>Сколько ждать ответа на заявку?</summary><p>Обычно от нескольких часов до пары дней. Ответ придёт в бота.</p></details>
</div></section>

<footer><div class="wrap">
  <img class="logo" src="/logo.jpg" alt="" style="width:28px;height:28px;vertical-align:middle;border-radius:24%">
  KayzoGram · <a href="https://t.me/kayzogram_bot" target="_blank" rel="noopener">@kayzogram_bot</a><span id="chan"></span>
</div></footer>

<div id="toast"></div>
<script>
var CHANNEL = '';
if (CHANNEL) document.getElementById('chan').innerHTML = ' · <a href="https://t.me/' + CHANNEL + '" target="_blank" rel="noopener">Канал @' + CHANNEL + '</a>';
var ROLE = 'moderator', T = localStorage.getItem('kg_site') || '', QS = [], NUM = '';
var NAMES = { moderator: 'Модератор', admin: 'Админ' };
var $ = function (i) { return document.getElementById(i); };
function show(id) { ['s1', 's2', 's3', 's4'].forEach(function (x) { $(x).classList.toggle('hidden', x !== id); }); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function api(p, body) {
  var o = { method: body ? 'POST' : 'GET', headers: {} };
  if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
  if (T) o.headers['Authorization'] = 'Bearer ' + T;
  return fetch(p, o).then(function (r) { return r.json().then(function (d) { if (!r.ok) { var e = new Error(d.error || ('Ошибка ' + r.status)); e.status = r.status; throw e; } return d; }); });
}
function pickRole(r) {
  ROLE = r;
  document.querySelectorAll('.role').forEach(function (el) { el.classList.toggle('on', el.dataset.role === r); });
  if (!$('s3').classList.contains('hidden')) $('rname').textContent = NAMES[r];
}
function sendCode() {
  var n = $('num').value.replace(/\D/g, ''); if (n.length === 8) n = '999' + n;
  $('e1').textContent = '';
  api('/api/auth/send', { number: n }).then(function () { NUM = n; show('s2'); $('code').focus(); })
    .catch(function (e) { $('e1').textContent = e.message; });
}
function verify() {
  $('e2').textContent = '';
  api('/api/auth/verify', { number: NUM, code: $('code').value.replace(/\D/g, '') }).then(function (d) {
    T = d.token; localStorage.setItem('kg_site', T); loadForm();
  }).catch(function (e) { $('e2').textContent = e.message; $('code').value = ''; });
}
$('code').addEventListener('input', function (e) { e.target.value = e.target.value.replace(/\D/g, ''); if (e.target.value.length === 5) verify(); });
function done(icon, title, text) { $('okIcon').textContent = icon; $('okTitle').textContent = title; $('okText').textContent = text; show('s4'); }
function loadForm() {
  api('/api/apply').then(function (d) {
    QS = d.questions;
    if (d.role && d.role !== 'user') return done('🎉', 'Ты уже в команде!', 'Твоя роль: ' + (d.role_title || d.role) + '. Панель — на странице /admin.');
    if (d.application && d.application.status === 'pending') return done('⏳', 'Заявка на рассмотрении', 'Ты уже отправил заявку на должность «' + (NAMES[d.application.wanted] || d.application.wanted) + '». Ответ придёт в бота.');
    $('who').textContent = d.name || d.number;
    $('rname').textContent = NAMES[ROLE];
    var last = d.application && d.application.status === 'rejected' ? '<p class="muted" style="font-size:14px">Прошлую заявку отклонили' + (d.application.comment ? ': ' + esc(d.application.comment) : '') + '. Можно подать снова.</p>' : '';
    $('qs').innerHTML = last + QS.map(function (q, i) { return '<label>' + esc(q) + '</label><textarea id="a' + i + '" maxlength="500"></textarea>'; }).join('');
    show('s3');
  }).catch(function (e) {
    if (e.status === 401) { T = ''; localStorage.removeItem('kg_site'); show('s1'); return; }
    show('s1'); $('e1').textContent = e.message;
  });
}
function submitApp() {
  var answers = QS.map(function (q, i) { return $('a' + i).value.trim(); });
  if (answers.some(function (a) { return a.length < 2; })) { $('e3').textContent = 'Ответь, пожалуйста, на все вопросы'; return; }
  $('e3').textContent = ''; $('sendBtn').disabled = true;
  api('/api/apply', { role: ROLE, answers: answers }).then(function () {
    done('✅', 'Заявка отправлена!', 'Должность: ' + NAMES[ROLE] + '. Мы рассмотрим её и ответим тебе в бота.');
  }).catch(function (e) { $('e3').textContent = e.message; }).then(function () { $('sendBtn').disabled = false; });
}
if (T) loadForm();
</script>
</body></html>
`;
