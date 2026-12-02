const crypto = require("crypto");
const express = require("express");

function createTelegramMiniAppRouter({
  pool,
  findAuthUserAcrossTables,
  verifyPasswordMatch,
  toPublicSessionUser,
}) {
  const router = express.Router();
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || "").trim();
  let schemaReady = false;

  async function ensureSchema() {
    if (schemaReady) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.telegram_accounts (
        telegram_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE,
        telegram_username TEXT DEFAULT '',
        first_name TEXT DEFAULT '',
        last_name TEXT DEFAULT '',
        photo_url TEXT DEFAULT '',
        linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    schemaReady = true;
  }

  function validateInitData(initData) {
    if (!botToken) {
      const error = new Error("Telegram bot token is not configured on the server");
      error.status = 503;
      throw error;
    }
    const raw = String(initData || "");
    if (!raw || raw.length > 16384) {
      const error = new Error("Telegram initData is missing or invalid");
      error.status = 400;
      throw error;
    }
    const params = new URLSearchParams(raw);
    const receivedHash = params.get("hash");
    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
      const error = new Error("Invalid Telegram signature");
      error.status = 401;
      throw error;
    }
    const entries = [];
    for (const [key, value] of params.entries()) {
      if (key !== "hash") entries.push([key, value]);
    }
    entries.sort((a, b) => a[0].localeCompare(b[0]));
    const dataCheckString = entries.map(([key, value]) => key + "=" + value).join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
    const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    const a = Buffer.from(calculatedHash, "hex");
    const b = Buffer.from(receivedHash, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      const error = new Error("Telegram signature verification failed");
      error.status = 401;
      throw error;
    }
    const authDate = Number(params.get("auth_date") || 0);
    const now = Math.floor(Date.now() / 1000);
    if (!authDate || authDate > now + 60 || now - authDate > 86400) {
      const error = new Error("Telegram authorization data has expired. Reopen the app.");
      error.status = 401;
      throw error;
    }
    let tgUser;
    try {
      tgUser = JSON.parse(params.get("user") || "null");
    } catch (_) {
      tgUser = null;
    }
    if (!tgUser || tgUser.id === undefined || tgUser.id === null) {
      const error = new Error("Telegram user data is missing");
      error.status = 400;
      throw error;
    }
    return { user: tgUser, authDate };
  }

  async function getVerifiedTelegramUser(req) {
    const initData = (req.body && req.body.initData) ||
      req.get("x-telegram-init-data") ||
      "";
    return validateInitData(initData);
  }

  router.post("/auth", async (req, res) => {
    try {
      const { user: tgUser } = await getVerifiedTelegramUser(req);
      await ensureSchema();
      const telegramId = String(tgUser.id);
      const mapping = await pool.query(
        "SELECT user_id FROM public.telegram_accounts WHERE telegram_id = $1 LIMIT 1",
        [telegramId]
      );
      if (!mapping.rows[0]) {
        return res.json({
          success: true,
          linked: false,
          code: "TELEGRAM_ACCOUNT_NOT_LINKED",
          telegram: {
            id: telegramId,
            username: tgUser.username || "",
            firstName: tgUser.first_name || "",
            lastName: tgUser.last_name || "",
            photoUrl: tgUser.photo_url || "",
          },
        });
      }
      const account = await findAuthUserAcrossTables({ userId: mapping.rows[0].user_id });
      if (!account) {
        return res.status(404).json({
          success: false,
          linked: false,
          error: "Связанный аккаунт Mcity не найден. Обратитесь в поддержку.",
        });
      }
      return res.json({ success: true, linked: true, user: toPublicSessionUser(account) });
    } catch (err) {
      console.error("POST /api/telegram/auth:", err);
      return res.status(err.status || 500).json({
        success: false,
        error: err.message || "Ошибка авторизации Telegram",
      });
    }
  });

  router.post("/link", async (req, res) => {
    try {
      const { user: tgUser } = await getVerifiedTelegramUser(req);
      const login = String(req.body?.login || req.body?.email || req.body?.username || "").trim();
      const password = String(req.body?.password || "");
      if (!login || !password) {
        return res.status(400).json({
          success: false,
          error: "Введите логин или email и пароль от существующего аккаунта Mcity",
        });
      }
      const isEmail = login.includes("@");
      const account = await findAuthUserAcrossTables({
        email: isEmail ? login.toLowerCase() : "",
        username: !isEmail ? login.toLowerCase() : "",
        nickname: !isEmail ? login : "",
      });
      if (!account || !account._passwordHash || !verifyPasswordMatch(password, account._passwordHash)) {
        return res.status(401).json({
          success: false,
          error: "Неверный логин или пароль Mcity",
        });
      }

      await ensureSchema();
      const telegramId = String(tgUser.id);
      const existingTelegram = await pool.query(
        "SELECT user_id FROM public.telegram_accounts WHERE telegram_id = $1 LIMIT 1",
        [telegramId]
      );
      if (existingTelegram.rows[0] && String(existingTelegram.rows[0].user_id) !== String(account.id)) {
        return res.status(409).json({
          success: false,
          error: "Этот Telegram уже связан с другим аккаунтом Mcity",
        });
      }
      const existingAccount = await pool.query(
        "SELECT telegram_id FROM public.telegram_accounts WHERE user_id = $1 LIMIT 1",
        [String(account.id)]
      );
      if (existingAccount.rows[0] && String(existingAccount.rows[0].telegram_id) !== telegramId) {
        return res.status(409).json({
          success: false,
          error: "Этот аккаунт Mcity уже связан с другим Telegram",
        });
      }

      await pool.query(
        `INSERT INTO public.telegram_accounts
          (telegram_id, user_id, telegram_username, first_name, last_name, photo_url, linked_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (telegram_id) DO UPDATE SET
          user_id = EXCLUDED.user_id,
          telegram_username = EXCLUDED.telegram_username,
          first_name = EXCLUDED.first_name,
          last_name = EXCLUDED.last_name,
          photo_url = EXCLUDED.photo_url,
          linked_at = NOW()`,
        [
          telegramId,
          String(account.id),
          tgUser.username || "",
          tgUser.first_name || "",
          tgUser.last_name || "",
          tgUser.photo_url || "",
        ]
      );
      return res.json({
        success: true,
        linked: true,
        user: toPublicSessionUser(account),
      });
    } catch (err) {
      console.error("POST /api/telegram/link:", err);
      return res.status(err.status || 500).json({
        success: false,
        error: err.message || "Не удалось связать аккаунты",
      });
    }
  });

  router.post("/unlink", async (req, res) => {
    try {
      const { user: tgUser } = await getVerifiedTelegramUser(req);
      const telegramId = String(tgUser.id);
      await ensureSchema();
      const result = await pool.query(
        "DELETE FROM public.telegram_accounts WHERE telegram_id = $1 RETURNING telegram_id",
        [telegramId]
      );
      return res.json({ success: true, unlinked: result.rowCount > 0 });
    } catch (err) {
      console.error("POST /api/telegram/unlink:", err);
      return res.status(err.status || 500).json({
        success: false,
        error: err.message || "Не удалось отвязать Telegram",
      });
    }
  });

  return router;
}

module.exports = { createTelegramMiniAppRouter };
