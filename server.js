const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// --- Подключение к PostgreSQL / Supabase ---
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : undefined,
});

// --- Папка для загруженных баннеров и статика ---
const uploadsRoot = path.join(__dirname, 'uploads');
const bannersDir = path.join(uploadsRoot, 'banners');
fs.mkdirSync(bannersDir, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

pool.query(` CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, url TEXT, type TEXT, updated_at TIMESTAMPTZ DEFAULT NOW() ) `).catch((err) => console.error('Ошибка создания таблицы settings:', err));

pool.query(` CREATE TABLE IF NOT EXISTS public.shop_banner ( id text PRIMARY KEY DEFAULT 'active', url text, mime_type text NOT NULL DEFAULT 'image/gif', updated_at timestamptz NOT NULL DEFAULT now() ) `).catch((err) => console.error('Ошибка создания таблицы shop_banner:', err));

app.use('/uploads', express.static(uploadsRoot));

// Заглушки для дефолтных аватара и баннера (убирают 404 ошибки в консоли браузера)
const DEFAULT_AVATAR_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e293b"/><stop offset="100%" stop-color="#0f172a"/></linearGradient></defs><rect width="120" height="120" fill="url(#g)"/><circle cx="60" cy="46" r="22" fill="#ef4444" fill-opacity="0.85"/><path d="M24 106c4-22 20-34 36-34s32 12 36 34" fill="#ef4444" fill-opacity="0.7"/></svg>';
const DEFAULT_BANNER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 200"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0f172a"/><stop offset="50%" stop-color="#2a0a18"/><stop offset="100%" stop-color="#090b12"/></linearGradient></defs><rect width="600" height="200" fill="url(#bg)"/></svg>';
app.get('/avatars/default.png', (_req, res) => {
  res.set('Content-Type', 'image/svg+xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=604800');
  res.send(DEFAULT_AVATAR_SVG);
});
app.get('/banners/default.png', (_req, res) => {
  res.set('Content-Type', 'image/svg+xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=604800');
  res.send(DEFAULT_BANNER_SVG);
});

// --- Настройка Multer ---
const ALLOWED_MIMES = {
  'image/gif': 'gif',
  'image/webp': 'image',
  'image/png': 'image',
  'image/jpeg': 'image',
  'video/mp4': 'video',
  'video/webm': 'video',
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, bannersDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIMES[file.mimetype]) {
      cb(null, true);
    } else {
      cb(new Error('Допускаются только GIF, изображения (PNG/JPG/WEBP) и видео (MP4/WEBM)'));
    }
  },
});

function uploadBannerMiddleware(req, res, next) {
  upload.single('bannerFile')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Файл слишком большой (максимум 25 МБ)' });
      }
      return res.status(400).json({ error: `Ошибка загрузки файла: ${err.message}` });
    }
    return res.status(400).json({ error: err.message || 'Ошибка загрузки файла' });
  });
}

// --- Проверка статуса сервиса ---
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      ok: true,
      role: 'main-site',
      botsCount: TG_ACTIVE_BOTS.length,
      workerConfigured: Boolean(UPLOAD_WORKER_URL),
      browserProxyConfigured: Boolean(BROWSER_PROXY_URL),
    });
  } catch (err) {
    console.error('GET /health:', err);
    res.status(500).json({ ok: false, error: 'Database connection error' });
  }
});


// --- Синхронизация друзей и заявок из таблицы friends / friend_requests ---
let friendsTablesReady = false;
async function ensureFriendsTables() {
  if (friendsTablesReady) return;
  try {
    await pool.query(` CREATE TABLE IF NOT EXISTS public.friends ( id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL, friend_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  } catch (e) {
    console.warn('ensureFriendsTables friends:', e.message || e);
  }
  try {
    await pool.query(` CREATE TABLE IF NOT EXISTS public.friend_requests ( id BIGSERIAL PRIMARY KEY, sender_id TEXT NOT NULL, sender_nickname TEXT DEFAULT 'Пользователь', sender_avatar TEXT DEFAULT '', sender_public_id TEXT DEFAULT '', receiver_id TEXT NOT NULL, receiver_nickname TEXT DEFAULT 'Пользователь', receiver_avatar TEXT DEFAULT '', receiver_public_id TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  } catch (e) {
    console.warn('ensureFriendsTables friend_requests:', e.message || e);
  }
  friendsTablesReady = true;
}

app.get('/api/friends', async (req, res) => {
  try {
    await ensureFriendsTables();
    let userId = String(req.query.userId || '').trim();
    if (!userId && (req.query.email || req.query.publicId)) {
      const found = await findAuthUserAcrossTables({
        email: req.query.email,
        publicId: req.query.publicId,
      });
      if (found && found.id) userId = String(found.id);
    }
    if (!userId) {
      return res.json({ success: true, friends: [], friendIds: [], incoming: [], outgoing: [] });
    }

    const friendsRes = await pool.query(
      `SELECT user_id, friend_id, created_at FROM public.friends WHERE user_id::text = $1 OR friend_id::text = $1 ORDER BY created_at DESC NULLS LAST`,
      [userId]
    );

    const friendIds = Array.from(
      new Set(
        friendsRes.rows
          .map((row) =>
            String(row.user_id) === userId ? String(row.friend_id) : String(row.user_id)
          )
          .filter((id) => id && id !== userId)
      )
    );

    try {
      const acceptedReqRes = await pool.query(
        `SELECT sender_id, receiver_id FROM public.friend_requests WHERE (sender_id::text = $1 OR receiver_id::text = $1) AND status = 'accepted'`,
        [userId]
      );
      for (const r of acceptedReqRes.rows) {
        const otherId = String(r.sender_id) === userId ? String(r.receiver_id) : String(r.sender_id);
        if (otherId && otherId !== userId && !friendIds.includes(otherId)) {
          friendIds.push(otherId);
        }
      }
    } catch (_) {}

    const friendsDetailed = [];
    for (const fid of friendIds) {
      try {
        const u = await findAuthUserAcrossTables({ userId: fid });
        friendsDetailed.push({
          userId: fid,
          nickname: (u && (u.nickname || u.username)) || 'Пользователь',
          avatar: (u && u.avatar) || '',
          banner: (u && u.banner) || '',
          publicId: (u && u.publicId) || '',
        });
      } catch (_) {
        friendsDetailed.push({
          userId: fid,
          nickname: 'Пользователь',
          avatar: '',
          banner: '',
          publicId: '',
        });
      }
    }

    let incomingRows = [];
    let outgoingRows = [];
    try {
      const incomingRes = await pool.query(
        `SELECT id, sender_id, sender_nickname, sender_avatar, sender_public_id, receiver_id, receiver_nickname, receiver_avatar, receiver_public_id, status, created_at FROM public.friend_requests WHERE receiver_id::text = $1 AND status = 'pending' ORDER BY created_at DESC NULLS LAST`,
        [userId]
      );
      incomingRows = incomingRes.rows || [];

      const outgoingRes = await pool.query(
        `SELECT id, sender_id, sender_nickname, sender_avatar, sender_public_id, receiver_id, receiver_nickname, receiver_avatar, receiver_public_id, status, created_at FROM public.friend_requests WHERE sender_id::text = $1 AND status = 'pending' ORDER BY created_at DESC NULLS LAST`,
        [userId]
      );
      outgoingRows = outgoingRes.rows || [];
    } catch (_) {}

    return res.json({
      success: true,
      friends: friendsDetailed,
      friendIds,
      incoming: incomingRows,
      outgoing: outgoingRows,
    });
  } catch (err) {
    console.error('GET /api/friends:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки списка друзей' });
  }
});

app.post('/api/friends/accept', async (req, res) => {
  try {
    await ensureFriendsTables();
    const body = req.body || {};
    let myId = String(body.userId || body.id || '').trim();
    if (!myId && (body.email || body.publicId)) {
      const found = await findAuthUserAcrossTables({ email: body.email, publicId: body.publicId });
      if (found && found.id) myId = String(found.id);
    }
    const friendId = String(body.friendId || body.senderId || body.sender_id || '').trim();
    const requestId = body.requestId ? String(body.requestId).trim() : '';

    if (!myId || !friendId) {
      return res.status(400).json({ success: false, error: 'Не указаны идентификаторы пользователей' });
    }
    if (myId === friendId) {
      return res.status(400).json({ success: false, error: 'Нельзя добавить самого себя в друзья' });
    }

    const existsRes = await pool.query(
      `SELECT 1 FROM public.friends WHERE (user_id::text = $1 AND friend_id::text = $2) OR (user_id::text = $2 AND friend_id::text = $1) LIMIT 1`,
      [myId, friendId]
    );

    if (existsRes.rows.length === 0) {
      await pool.query(
        `INSERT INTO public.friends (user_id, friend_id, created_at) VALUES ($1, $2, NOW())`,
        [myId, friendId]
      );
    }

    try {
      if (requestId) {
        await pool.query(
          `UPDATE public.friend_requests SET status = 'accepted' WHERE id::text = $1`,
          [requestId]
        );
      }
      await pool.query(
        `UPDATE public.friend_requests SET status = 'accepted' WHERE (sender_id::text = $1 AND receiver_id::text = $2) OR (sender_id::text = $2 AND receiver_id::text = $1)`,
        [friendId, myId]
      );
    } catch (e) {
      console.warn('POST /api/friends/accept update friend_requests:', e.message || e);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('POST /api/friends/accept:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка подтверждения дружбы' });
  }
});

app.delete('/api/friends/:targetId', async (req, res) => {
  try {
    await ensureFriendsTables();
    const targetId = String(req.params.targetId || '').trim();
    const body = req.body || {};
    let myId = String(body.userId || body.id || req.query.userId || '').trim();
    if (!myId && (body.email || body.publicId)) {
      const found = await findAuthUserAcrossTables({ email: body.email, publicId: body.publicId });
      if (found && found.id) myId = String(found.id);
    }

    if (!myId || !targetId) {
      return res.status(400).json({ success: false, error: 'Не указаны идентификаторы пользователей' });
    }

    await pool.query(
      `DELETE FROM public.friends WHERE (user_id::text = $1 AND friend_id::text = $2) OR (user_id::text = $2 AND friend_id::text = $1)`,
      [myId, targetId]
    );

    try {
      await pool.query(
        `DELETE FROM public.friend_requests WHERE (sender_id::text = $1 AND receiver_id::text = $2) OR (sender_id::text = $2 AND receiver_id::text = $1)`,
        [myId, targetId]
      );
    } catch (_) {}

    return res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/friends/:targetId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка удаления из друзей' });
  }
});

// --- Пул из 6 Telegram-ботов (Round-Robin + привязка file_id к боту через &bot=N) ---
const TG_BOT_TOKENS = [
  process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '',
  process.env.TELEGRAM_BOT_TOKEN_2 || '',
  process.env.TELEGRAM_BOT_TOKEN_3 || '',
  process.env.TELEGRAM_BOT_TOKEN_4 || '',
  process.env.TELEGRAM_BOT_TOKEN_5 || process.env.TELEGRAM_LINK_BOT_TOKEN_1 || '',
  process.env.TELEGRAM_BOT_TOKEN_6 || process.env.TELEGRAM_LINK_BOT_TOKEN_2 || '',
].map((t) => String(t || '').trim());

const TG_ACTIVE_BOTS = TG_BOT_TOKENS
  .map((token, idx) => ({ botIndex: idx + 1, token }))
  .filter((b) => Boolean(b.token));

const TG_BOT_TOKEN = TG_ACTIVE_BOTS[0]?.token || '';
const TG_STORAGE_CHAT_ID = String(
  process.env.TELEGRAM_STORAGE_CHAT_ID || process.env.TELEGRAM_CHAT_ID || process.env.CHAT_ID || ''
).trim();
const tgMediaDir = path.join(uploadsRoot, 'tg-media');
fs.mkdirSync(tgMediaDir, { recursive: true });

let tgBotRoundRobinCursor = 0;

function getTelegramBotTokenByIndex(botIndex) {
  const idx = Math.max(1, Math.min(TG_BOT_TOKENS.length, Number(botIndex) || 1));
  return TG_BOT_TOKENS[idx - 1] || TG_BOT_TOKEN || '';
}

function pickTelegramBot(preferredSlot = null) {
  if (TG_ACTIVE_BOTS.length === 0) return null;
  if (preferredSlot != null && Number.isFinite(Number(preferredSlot))) {
    const slot = ((Math.floor(Number(preferredSlot)) % TG_ACTIVE_BOTS.length) + TG_ACTIVE_BOTS.length) % TG_ACTIVE_BOTS.length;
    return TG_ACTIVE_BOTS[slot];
  }
  const picked = TG_ACTIVE_BOTS[tgBotRoundRobinCursor % TG_ACTIVE_BOTS.length];
  tgBotRoundRobinCursor = (tgBotRoundRobinCursor + 1) % 1000000;
  return picked;
}

function buildTelegramProxyUrl(fileId, botIndex = 1) {
  const fid = encodeURIComponent(String(fileId || ''));
  return Number(botIndex) > 1
    ? `/api/proxy-image?file_id=${fid}&bot=${Number(botIndex)}`
    : `/api/proxy-image?file_id=${fid}`;
}

function parseBase64Payload(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const match = raw.match(/^data:([^;]+);base64,(.+)$/s);
  if (match) {
    return {
      mimeType: match[1].trim(),
      buffer: Buffer.from(match[2], 'base64'),
    };
  }
  return {
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(raw, 'base64'),
  };
}

async function uploadBufferToTelegram(buffer, fileName, mimeType, options = {}) {
  if (TG_ACTIVE_BOTS.length === 0 || !TG_STORAGE_CHAT_ID) return null;

  const forceDocument = Boolean(options && options.asDocument);
  const isVideo = !forceDocument && (/^video\//i.test(mimeType || '') || /\.(mp4|webm|mov)$/i.test(fileName || ''));
  const isImage = !forceDocument && /^image\//i.test(mimeType || '') && !/gif/i.test(mimeType || '');
  const endpoint = forceDocument ? 'sendDocument' : (isVideo ? 'sendVideo' : (isImage ? 'sendPhoto' : 'sendDocument'));
  const fieldName = forceDocument ? 'document' : (isVideo ? 'video' : (isImage ? 'photo' : 'document'));

  const safeUploadName = forceDocument
    ? String(fileName || 'page.jpg').replace(/\.webp$/i, '.jpg')
    : (fileName || 'upload.bin');
  const uploadMime = forceDocument
    ? (String(mimeType || '').toLowerCase() === 'image/webp' ? 'image/jpeg' : (mimeType || 'image/jpeg'))
    : (mimeType || 'application/octet-stream');

  const firstBot = pickTelegramBot(options?.botSlot ?? null);
  const attempts = [firstBot];
  if (TG_ACTIVE_BOTS.length > 1) {
    for (const b of TG_ACTIVE_BOTS) {
      if (b.botIndex !== firstBot.botIndex) attempts.push(b);
    }
  }

  let lastErr = null;
  for (let a = 0; a < Math.min(2, attempts.length); a++) {
    const bot = attempts[a];
    const form = new FormData();
    form.append('chat_id', TG_STORAGE_CHAT_ID);
    const blob = new Blob([buffer], { type: uploadMime });
    form.append(fieldName, blob, safeUploadName);

    const tgRes = await fetch(`https://api.telegram.org/bot${bot.token}/${endpoint}`, {
      method: 'POST',
      body: form,
    });
    const tgJson = await tgRes.json().catch(() => null);
    if (tgRes.ok && tgJson && tgJson.ok && tgJson.result) {
      const r = tgJson.result;
      const fid =
        (r.video && r.video.file_id) ||
        (r.document && r.document.file_id) ||
        (r.animation && r.animation.file_id) ||
        (Array.isArray(r.photo) && r.photo.length > 0 ? r.photo[r.photo.length - 1].file_id : null);
      if (fid) return { fileId: fid, botIndex: bot.botIndex };
      return null;
    }

    const desc = (tgJson && tgJson.description) || `Telegram ${endpoint} failed (HTTP ${tgRes.status})`;
    lastErr = new Error(`[Bot #${bot.botIndex}] ${desc}`);
    // При 429 / Too Many Requests пробуем следующего бота из пула
    if (tgRes.status === 429 || /too many requests|retry after/i.test(desc)) {
      continue;
    }
    throw lastErr;
  }

  if (lastErr) throw lastErr;
  return null;
}

// Кэш file_path из Telegram на 30 минут, чтобы не дёргать getFile на каждый просмотр страницы
const tgFilePathCache = new Map();
const TG_FILE_PATH_TTL_MS = 30 * 60 * 1000;

async function resolveTelegramFilePath(botToken, botIndex, rawFileId) {
  const cacheKey = `${botIndex}:${rawFileId}`;
  const cached = tgFilePathCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, filePath: cached.filePath };
  }
  const infoRes = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(rawFileId)}`);
  const infoJson = await infoRes.json().catch(() => null);
  if (!infoRes.ok || !infoJson || !infoJson.ok || !infoJson.result || !infoJson.result.file_path) {
    return { ok: false, description: (infoJson && infoJson.description) || undefined };
  }
  if (tgFilePathCache.size > 5000) {
    const firstKey = tgFilePathCache.keys().next().value;
    if (firstKey) tgFilePathCache.delete(firstKey);
  }
  tgFilePathCache.set(cacheKey, {
    filePath: infoJson.result.file_path,
    expiresAt: Date.now() + TG_FILE_PATH_TTL_MS,
  });
  return { ok: true, filePath: infoJson.result.file_path };
}

// --- Связка с вспомогательным сервером загрузок (Сервер 2) и Browser Proxy (Playwright VPS) ---
const UPLOAD_WORKER_URL = String(process.env.UPLOAD_WORKER_URL || '').trim().replace(/\/+$/, '');
const WORKER_SECRET = String(process.env.WORKER_SECRET || '').trim();
const BROWSER_PROXY_URL = String(process.env.BROWSER_PROXY_URL || '').trim().replace(/\/+$/, '');
const BROWSER_PROXY_SECRET = String(process.env.BROWSER_PROXY_SECRET || '').trim();

async function forwardToUploadWorker(req, res) {
  if (!UPLOAD_WORKER_URL) {
    return res.status(503).json({
      success: false,
      error: 'Вспомогательный сервер загрузок не подключён (задайте UPLOAD_WORKER_URL в переменных окружения Сервера 1)',
    });
  }

  const targetUrl = `${UPLOAD_WORKER_URL}${req.originalUrl}`;
  const isLongTask = /\/(?:social-import|vk-import|yamiko-import|repair-chapters|cleanup-non-russian|check-now)/i.test(req.originalUrl);
  const timeoutMs = isLongTask ? 180000 : 45000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = {};
    if (WORKER_SECRET) headers['X-Worker-Secret'] = WORKER_SECRET;
    if (req.headers['accept']) headers['Accept'] = String(req.headers['accept']);

    const fetchOpts = {
      method: req.method,
      headers,
      signal: controller.signal,
    };

    if (!['GET', 'HEAD'].includes(req.method.toUpperCase())) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(req.body ?? {});
    }

    const upstream = await fetch(targetUrl, fetchOpts);
    const contentType = upstream.headers.get('content-type') || 'application/json';
    const cacheControl = upstream.headers.get('cache-control');
    const arrBuf = await upstream.arrayBuffer();

    res.status(upstream.status);
    res.set('Content-Type', contentType);
    if (cacheControl) res.set('Cache-Control', cacheControl);
    return res.send(Buffer.from(arrBuf));
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    console.error(`[Worker Proxy ${req.method} ${req.originalUrl}]:`, err.message || err);
    return res.status(isAbort ? 504 : 502).json({
      success: false,
      error: isAbort
        ? 'Вспомогательный сервер загрузок отвечает слишком долго (таймаут)'
        : `Ошибка связи со вспомогательным сервером загрузок: ${err.message || err}`,
    });
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/upload-page', async (req, res) => {
  if (UPLOAD_WORKER_URL) {
    return forwardToUploadWorker(req, res);
  }
  try {
    const { imageBase64, fileName, asDocument, sendAsDocument } = req.body || {};
    if (!imageBase64) return res.status(400).json({ error: 'Missing imageBase64' });

    const parsed = parseBase64Payload(imageBase64);
    if (!parsed || !parsed.buffer || parsed.buffer.length === 0) {
      return res.status(400).json({ error: 'Invalid imageBase64 data' });
    }

    let safeName = path.basename(String(fileName || `media_${Date.now()}.png`)).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (parsed.mimeType === 'image/png' && !/\.png$/i.test(safeName)) safeName = `${safeName}.png`;
    else if (parsed.mimeType === 'image/webp' && !/\.webp$/i.test(safeName)) safeName = `${safeName}.webp`;

    const shouldSendAsDocument =
      Boolean(asDocument || sendAsDocument) ||
      /^(gift|avatar_frame|card_frame|frame)_/i.test(safeName);

    let uploaded = null;
    if (TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID) {
      try {
        uploaded = await uploadBufferToTelegram(parsed.buffer, safeName, parsed.mimeType, {
          asDocument: shouldSendAsDocument,
        });
      } catch (tgErr) {
        console.warn('POST /api/upload-page Telegram fallback:', tgErr.message || tgErr);
      }
    }

    if (uploaded && uploaded.fileId) {
      return res.json({
        success: true,
        file_id: uploaded.fileId,
        fileId: uploaded.fileId,
        botIndex: uploaded.botIndex,
        fileName: safeName,
        url: buildTelegramProxyUrl(uploaded.fileId, uploaded.botIndex),
      });
    }

    const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safeName}`;
    await fs.promises.writeFile(path.join(tgMediaDir, diskName), parsed.buffer);
    return res.json({ success: true, fileName: diskName, url: `/uploads/tg-media/${diskName}` });
  } catch (err) {
    console.error('POST /api/upload-page:', err);
    return res.status(500).json({ error: err.message || 'Ошибка загрузки файла' });
  }
});

app.post('/api/upload-animation', async (req, res) => {
  if (UPLOAD_WORKER_URL) {
    return forwardToUploadWorker(req, res);
  }
  try {
    const body = req.body || {};
    const rawData = body.animationBase64 || body.imageBase64 || body.videoBase64 || body.fileBase64 || '';
    const fileName = body.fileName || body.name || `anim_${Date.now()}.mp4`;
    if (!rawData) return res.status(400).json({ error: 'Missing animationBase64 / imageBase64' });

    const parsed = parseBase64Payload(rawData);
    if (!parsed || !parsed.buffer || parsed.buffer.length === 0) {
      return res.status(400).json({ error: 'Invalid animation data' });
    }

    const safeName = path.basename(String(fileName)).replace(/[^a-zA-Z0-9._-]/g, '_');
    let uploaded = null;
    if (TG_ACTIVE_BOTS.length > 0 && TG_STORAGE_CHAT_ID) {
      try {
        uploaded = await uploadBufferToTelegram(parsed.buffer, safeName, parsed.mimeType);
      } catch (tgErr) {
        console.warn('POST /api/upload-animation Telegram fallback:', tgErr.message || tgErr);
      }
    }

    if (uploaded && uploaded.fileId) {
      return res.json({
        success: true,
        file_id: uploaded.fileId,
        fileId: uploaded.fileId,
        botIndex: uploaded.botIndex,
        fileName: safeName,
        url: buildTelegramProxyUrl(uploaded.fileId, uploaded.botIndex),
      });
    }

    const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safeName}`;
    await fs.promises.writeFile(path.join(tgMediaDir, diskName), parsed.buffer);
    return res.json({ success: true, fileName: diskName, url: `/uploads/tg-media/${diskName}` });
  } catch (err) {
    console.error('POST /api/upload-animation:', err);
    return res.status(500).json({ error: err.message || 'Ошибка загрузки анимации' });
  }
});

app.get('/api/proxy-image', async (req, res) => {
  try {
    const rawFileId = String(req.query.file_id || req.query.url || '').trim();
    if (!rawFileId) {
      return res.status(400).json({ error: 'Missing file_id parameter' });
    }

    if (rawFileId.startsWith('/uploads/')) {
      const rel = rawFileId.replace(/^\/uploads\//, '');
      const resolvedRoot = path.resolve(uploadsRoot);
      const fullPath = path.resolve(uploadsRoot, rel);
      if (fullPath.startsWith(resolvedRoot + path.sep) && fs.existsSync(fullPath)) {
        return res.sendFile(fullPath);
      }
      if (UPLOAD_WORKER_URL) {
        const upRes = await fetch(`${UPLOAD_WORKER_URL}${rawFileId}`);
        if (upRes.ok) {
          res.set('Content-Type', upRes.headers.get('content-type') || 'application/octet-stream');
          res.set('Cache-Control', 'public, max-age=86400');
          return res.send(Buffer.from(await upRes.arrayBuffer()));
        }
      }
      return res.status(404).json({ error: 'Local file not found' });
    }

    const requestedBotIdx = Math.max(1, Math.min(TG_BOT_TOKENS.length, Number(req.query.bot) || 1));
    const botToken = getTelegramBotTokenByIndex(requestedBotIdx);
    if (!botToken) {
      return res.status(404).json({ error: 'Telegram bot token is not configured on backend' });
    }

    const resolved = await resolveTelegramFilePath(botToken, requestedBotIdx, rawFileId);
    if (!resolved.ok) {
      return res.status(404).json({
        error: 'File not found in Telegram',
        botIndex: requestedBotIdx,
        description: resolved.description,
      });
    }

    const tgFileUrl = `https://api.telegram.org/file/bot${botToken}/${resolved.filePath}`;
    const fileRes = await fetch(tgFileUrl);
    if (!fileRes.ok) {
      tgFilePathCache.delete(`${requestedBotIdx}:${rawFileId}`);
      return res.status(404).json({ error: 'Failed to download file from Telegram' });
    }

    let contentType = fileRes.headers.get('content-type') || 'application/octet-stream';
    if (!contentType || contentType === 'application/octet-stream') {
      const ext = path.extname(String(resolved.filePath || '')).toLowerCase();
      const extMimeMap = {
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.svg': 'image/svg+xml',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
      };
      if (extMimeMap[ext]) contentType = extMimeMap[ext];
    }
    const arrBuf = await fileRes.arrayBuffer();
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    return res.send(Buffer.from(arrBuf));
  } catch (err) {
    console.error('GET /api/proxy-image:', err);
    return res.status(502).json({ error: 'Proxy image error' });
  }
});

// --- Согласование users + profiles и авторизация ---
function hashPasswordServer(plain) {
  return crypto.createHash('sha256').update(String(plain || '')).digest('hex');
}

function generatePublicIdServer(seed) {
  const h = crypto.createHash('sha256').update(String(seed || Date.now())).digest('hex');
  const num = parseInt(h.slice(0, 8), 16) % 900000;
  return 'MC-' + String(100000 + num);
}

function normalizeUserAuthRecord(row) {
  if (!row) return null;
  const uid = String(row.id || row.user_id || '');
  const nick = row.nickname || row.username || (row.email ? String(row.email).split('@')[0] : 'Пользователь');
  return {
    id: uid,
    userId: uid,
    username: row.username || nick,
    nickname: nick,
    email: row.email || '',
    publicId: row.public_id || generatePublicIdServer(uid || row.email),
    avatar: row.avatar_url || row.avatar || '/avatars/default.png',
    banner: row.banner_url || row.banner || '/banners/default.png',
    bio: row.bio || '',
    favoriteTitles: row.favorite_titles || '',
    role: row.role || 'user',
    likesCount: Number(row.likes_count || 0),
    equippedAvatarFrameId: row.equipped_avatar_frame || 'auto',
    avatarFrameShape: row.avatar_frame_shape || 'circle',
    cards: Array.isArray(row.cards) ? row.cards : [],
    showcase: Array.isArray(row.showcase) ? row.showcase : [],
    _passwordHash: row.password_hash || row.password || null,
    _sourceTable: row._sourceTable || 'users',
  };
}

async function safeSelectOne(queryText, params, tableName) {
  try {
    const { rows } = await pool.query(queryText, params);
    if (rows && rows[0]) {
      return { ...rows[0], _sourceTable: tableName };
    }
    return null;
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) {
      return null;
    }
    throw err;
  }
}

async function findAuthUserAcrossTables({ email, username, nickname, userId, publicId }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanUser = String(username || '').trim().toLowerCase();
  const cleanNick = String(nickname || '').trim().replace(/^@+/, '');
  const cleanUid = String(userId || '').trim();
  const cleanPubId = String(publicId || '').trim();

  const candidates = [];

  if (cleanEmail) {
    const u1 = await safeSelectOne('SELECT * FROM public.users WHERE lower(email) = $1 LIMIT 1', [cleanEmail], 'users');
    if (u1) candidates.push(u1);
    const p1 = await safeSelectOne('SELECT * FROM public.profiles WHERE lower(email) = $1 LIMIT 1', [cleanEmail], 'profiles');
    if (p1) candidates.push(p1);
  }

  if (cleanUid) {
    const u2 = await safeSelectOne('SELECT * FROM public.users WHERE id::text = $1 LIMIT 1', [cleanUid], 'users');
    if (u2 && !candidates.some((c) => String(c.id) === String(u2.id) && c._sourceTable === 'users')) candidates.push(u2);
    const p2 = await safeSelectOne('SELECT * FROM public.profiles WHERE id::text = $1 LIMIT 1', [cleanUid], 'profiles');
    if (p2 && !candidates.some((c) => String(c.id) === String(p2.id) && c._sourceTable === 'profiles')) candidates.push(p2);
  }

  if (cleanPubId) {
    const uPub = await safeSelectOne('SELECT * FROM public.users WHERE public_id::text = $1 LIMIT 1', [cleanPubId], 'users');
    if (uPub) candidates.push(uPub);
    const pPub = await safeSelectOne('SELECT * FROM public.profiles WHERE public_id::text = $1 LIMIT 1', [cleanPubId], 'profiles');
    if (pPub) candidates.push(pPub);
  }

  if (cleanUser || cleanNick) {
    if (cleanUser) {
      const u3 = await safeSelectOne('SELECT * FROM public.users WHERE lower(username) = $1 LIMIT 1', [cleanUser], 'users');
      if (u3) candidates.push(u3);
    }
    if (cleanNick) {
      const u4 = await safeSelectOne('SELECT * FROM public.users WHERE lower(nickname) = lower($1) LIMIT 1', [cleanNick], 'users');
      if (u4) candidates.push(u4);
      const p3 = await safeSelectOne('SELECT * FROM public.profiles WHERE lower(nickname) = lower($1) LIMIT 1', [cleanNick], 'profiles');
      if (p3) candidates.push(p3);
    }
  }

  if (cleanEmail) {
    const au = await safeSelectOne(
      'SELECT id, email, raw_user_meta_data FROM auth.users WHERE lower(email) = $1 LIMIT 1',
      [cleanEmail],
      'auth.users'
    );
    if (au) {
      const meta = au.raw_user_meta_data && typeof au.raw_user_meta_data === 'object' ? au.raw_user_meta_data : {};
      candidates.push({
        id: au.id,
        email: au.email,
        nickname: meta.nickname || meta.username || cleanEmail.split('@')[0],
        username: meta.username || meta.nickname || cleanEmail.split('@')[0],
        public_id: meta.publicId || meta.public__id || generatePublicIdServer(au.id),
        _sourceTable: 'auth.users',
      });
    }
  }

  if (candidates.length === 0) return null;

  const fromUsers = candidates.find((c) => c._sourceTable === 'users');
  const fromProfiles = candidates.find((c) => c._sourceTable === 'profiles');
  const fromAuth = candidates.find((c) => c._sourceTable === 'auth.users');

  const merged = {
    ...(fromAuth || {}),
    ...(fromProfiles || {}),
    ...(fromUsers || {}),
    id: (fromUsers && fromUsers.id) || (fromProfiles && fromProfiles.id) || (fromAuth && fromAuth.id),
    email: (fromUsers && fromUsers.email) || (fromProfiles && fromProfiles.email) || (fromAuth && fromAuth.email) || cleanEmail,
    nickname: (fromUsers && fromUsers.nickname) || (fromProfiles && fromProfiles.nickname) || (fromAuth && fromAuth.nickname),
    username: (fromUsers && fromUsers.username) || (fromProfiles && fromProfiles.nickname) || (fromAuth && fromAuth.username),
    public_id: (fromUsers && fromUsers.public_id) || (fromProfiles && fromProfiles.public_id) || (fromAuth && fromAuth.public_id),
    avatar_url: (fromUsers && fromUsers.avatar_url) || (fromProfiles && fromProfiles.avatar_url),
    banner_url: (fromUsers && fromUsers.banner_url) || (fromProfiles && fromProfiles.banner_url),
    cards: (Array.isArray(fromUsers?.cards) && fromUsers.cards.length > 0)
      ? fromUsers.cards
      : (Array.isArray(fromProfiles?.cards) ? fromProfiles.cards : []),
    showcase: Array.isArray(fromProfiles?.showcase) ? fromProfiles.showcase : [],
    password_hash: (fromUsers && fromUsers.password_hash) || (fromProfiles && fromProfiles.password_hash) || null,
    _sourceTable: fromUsers ? 'users' : (fromProfiles ? 'profiles' : 'auth.users'),
  };

  return normalizeUserAuthRecord(merged);
}

function verifyPasswordMatch(plainPassword, storedHash) {
  if (!storedHash) return true;
  const plain = String(plainPassword || '');
  const stored = String(storedHash).trim();
  if (stored === plain) return true;
  const sha256Hex = hashPasswordServer(plain);
  if (stored.toLowerCase() === sha256Hex.toLowerCase()) return true;
  return false;
}

async function syncUserAndProfileRecord(baseRec, plainPassword) {
  const uid = String(baseRec.id || baseRec.userId || crypto.randomUUID()).trim();
  const cleanEmail = String(baseRec.email || '').trim().toLowerCase();
  const cleanNick = String(
    baseRec.nickname || baseRec.username || (cleanEmail ? cleanEmail.split('@')[0] : 'Пользователь')
  ).trim();
  const baseUser = String(baseRec.username || cleanNick)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '_') || 'user';
  const username = baseUser.slice(0, 46);
  const publicId = String(baseRec.publicId || baseRec.public_id || generatePublicIdServer(uid || cleanEmail)).trim();

  const existingUsers = await safeSelectOne('SELECT * FROM public.users WHERE id::text = $1 LIMIT 1', [uid], 'users');
  const existingProfiles = await safeSelectOne('SELECT * FROM public.profiles WHERE id::text = $1 LIMIT 1', [uid], 'profiles');

  const passwordHash =
    baseRec._passwordHash ||
    existingUsers?.password_hash ||
    existingProfiles?.password_hash ||
    (plainPassword ? hashPasswordServer(plainPassword) : hashPasswordServer(crypto.randomUUID()));

  const avatarUrl =
    baseRec.avatar ||
    baseRec.avatar_url ||
    existingUsers?.avatar_url ||
    existingProfiles?.avatar_url ||
    '/avatars/default.png';

  const bannerUrl =
    baseRec.banner ||
    baseRec.banner_url ||
    existingUsers?.banner_url ||
    existingProfiles?.banner_url ||
    '/banners/default.png';

  const bio = baseRec.bio !== undefined ? String(baseRec.bio) : (existingProfiles?.bio || '');
  const favoriteTitles =
    baseRec.favoriteTitles !== undefined
      ? String(baseRec.favoriteTitles)
      : (existingProfiles?.favorite_titles || '');
  const equippedFrame =
    baseRec.equippedAvatarFrameId !== undefined
      ? String(baseRec.equippedAvatarFrameId)
      : (existingProfiles?.equipped_avatar_frame || 'auto');
  const avatarShape =
    baseRec.avatarFrameShape !== undefined
      ? String(baseRec.avatarFrameShape)
      : (existingProfiles?.avatar_frame_shape || 'circle');

  const cardsArr = Array.isArray(baseRec.cards)
    ? baseRec.cards
    : (Array.isArray(existingUsers?.cards) && existingUsers.cards.length > 0
      ? existingUsers.cards
      : (Array.isArray(existingProfiles?.cards) ? existingProfiles.cards : []));

  const showcaseArr = Array.isArray(baseRec.showcase)
    ? baseRec.showcase
    : (Array.isArray(existingProfiles?.showcase) ? existingProfiles.showcase : []);

  const likesCount =
    typeof baseRec.likesCount === 'number'
      ? baseRec.likesCount
      : Number(existingUsers?.likes_count || 0);

  const role = baseRec.role || existingUsers?.role || 'user';

  let savedUserRow = null;
  try {
    const uRes = await pool.query(
      `INSERT INTO public.users (id, username, email, password_hash, avatar_url, banner_url, role, likes_count, nickname, public_id, cards) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb) ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, email = COALESCE(NULLIF(EXCLUDED.email, ''), public.users.email), password_hash = COALESCE(NULLIF(EXCLUDED.password_hash, ''), public.users.password_hash), avatar_url = EXCLUDED.avatar_url, banner_url = EXCLUDED.banner_url, role = COALESCE(NULLIF(EXCLUDED.role, ''), public.users.role), likes_count = EXCLUDED.likes_count, nickname = EXCLUDED.nickname, public_id = COALESCE(NULLIF(EXCLUDED.public_id, ''), public.users.public_id), cards = EXCLUDED.cards RETURNING *`,
      [uid, username, cleanEmail, passwordHash, avatarUrl, bannerUrl, role, likesCount, cleanNick, publicId, JSON.stringify(cardsArr)]
    );
    savedUserRow = uRes.rows[0] || null;
  } catch (e) {
    console.warn('syncUserAndProfileRecord users upsert:', e.message || e);
  }

  let savedProfileRow = null;
  try {
    if (!global.__mcityProfilesEmailColChecked) {
      global.__mcityProfilesEmailColChecked = true;
      await pool.query(`ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS email TEXT`).catch(() => {});
    }
    const pRes = await pool.query(
      `INSERT INTO public.profiles (id, nickname, email, avatar_url, banner_url, bio, favorite_titles, equipped_avatar_frame, avatar_frame_shape, cards, showcase) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb) ON CONFLICT (id) DO UPDATE SET nickname = EXCLUDED.nickname, email = COALESCE(NULLIF(EXCLUDED.email, ''), public.profiles.email), avatar_url = EXCLUDED.avatar_url, banner_url = EXCLUDED.banner_url, bio = EXCLUDED.bio, favorite_titles = EXCLUDED.favorite_titles, equipped_avatar_frame = EXCLUDED.equipped_avatar_frame, avatar_frame_shape = EXCLUDED.avatar_frame_shape, cards = EXCLUDED.cards, showcase = EXCLUDED.showcase RETURNING *`,
      [uid, cleanNick, cleanEmail || null, avatarUrl, bannerUrl, bio, favoriteTitles, equippedFrame, avatarShape, JSON.stringify(cardsArr), JSON.stringify(showcaseArr)]
    );
    savedProfileRow = pRes.rows[0] || null;
  } catch (e) {
    if (e && e.code === '42703') {
      try {
        const pResFallback = await pool.query(
          `INSERT INTO public.profiles (id, nickname, avatar_url, banner_url, bio, favorite_titles, equipped_avatar_frame, avatar_frame_shape, cards, showcase) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb) ON CONFLICT (id) DO UPDATE SET nickname = EXCLUDED.nickname, avatar_url = EXCLUDED.avatar_url, banner_url = EXCLUDED.banner_url, bio = EXCLUDED.bio, favorite_titles = EXCLUDED.favorite_titles, equipped_avatar_frame = EXCLUDED.equipped_avatar_frame, avatar_frame_shape = EXCLUDED.avatar_frame_shape, cards = EXCLUDED.cards, showcase = EXCLUDED.showcase RETURNING *`,
          [uid, cleanNick, avatarUrl, bannerUrl, bio, favoriteTitles, equippedFrame, avatarShape, JSON.stringify(cardsArr), JSON.stringify(showcaseArr)]
        );
        savedProfileRow = pResFallback.rows[0] || null;
      } catch (e2) {
        if (e2 && e2.code !== '42P01') {
          console.warn('syncUserAndProfileRecord profiles fallback upsert:', e2.message || e2);
        }
      }
    } else if (e && e.code !== '42P01') {
      console.warn('syncUserAndProfileRecord profiles upsert:', e.message || e);
    }
  }

  return normalizeUserAuthRecord({
    ...(savedProfileRow || {}),
    ...(savedUserRow || {}),
    id: uid,
    username: savedUserRow?.username || username,
    nickname: savedUserRow?.nickname || savedProfileRow?.nickname || cleanNick,
    email: savedUserRow?.email || savedProfileRow?.email || cleanEmail,
    public_id: savedUserRow?.public_id || publicId,
    avatar_url: savedUserRow?.avatar_url || savedProfileRow?.avatar_url || avatarUrl,
    banner_url: savedUserRow?.banner_url || savedProfileRow?.banner_url || bannerUrl,
    bio: savedProfileRow?.bio ?? bio,
    favorite_titles: savedProfileRow?.favorite_titles ?? favoriteTitles,
    equipped_avatar_frame: savedProfileRow?.equipped_avatar_frame ?? equippedFrame,
    avatar_frame_shape: savedProfileRow?.avatar_frame_shape ?? avatarShape,
    cards: Array.isArray(savedUserRow?.cards) ? savedUserRow.cards : (Array.isArray(savedProfileRow?.cards) ? savedProfileRow.cards : cardsArr),
    showcase: Array.isArray(savedProfileRow?.showcase) ? savedProfileRow.showcase : showcaseArr,
    password_hash: savedUserRow?.password_hash || passwordHash,
  });
}

function toPublicSessionUser(rec) {
  if (!rec) return null;
  const { _passwordHash, _sourceTable, ...pub } = rec;
  return pub;
}

app.post('/api/register', async (req, res) => {
  try {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const rawNick = String(body.nickname || body.username || '').trim().replace(/^@+/, '');

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Укажите email и пароль' });
    }

    const nickname = rawNick || email.split('@')[0];
    const username = (String(body.username || nickname).toLowerCase().replace(/[^a-z0-9_.-]/g, '_') || ('user_' + Date.now())).slice(0, 46);

    const existing = await findAuthUserAcrossTables({ email, username, nickname });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: 'Пользователь с такими данными уже зарегистрирован',
      });
    }

    const uid = crypto.randomUUID();
    const publicId = 'MC-' + Math.floor(100000 + Math.random() * 900000);
    const passwordHash = hashPasswordServer(password);

    const synced = await syncUserAndProfileRecord(
      {
        id: uid,
        username,
        email,
        nickname,
        publicId,
        avatar: '/avatars/default.png',
        banner: '/banners/default.png',
        role: 'user',
        likesCount: 0,
        cards: [],
        showcase: [],
        _passwordHash: passwordHash,
      },
      password
    );

    return res.status(201).json({
      success: true,
      user: toPublicSessionUser(synced),
    });
  } catch (err) {
    console.error('POST /api/register:', err);
    if (err && err.code === '23505') {
      return res.status(409).json({ success: false, error: 'Пользователь уже существует' });
    }
    return res.status(500).json({ success: false, error: err.message || 'Ошибка регистрации' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const body = req.body || {};
    const loginInput = String(body.email || body.login || body.username || '').trim();
    const password = String(body.password || '');

    if (!loginInput || !password) {
      return res.status(400).json({ success: false, error: 'Введите email/логин и пароль' });
    }

    const isEmail = loginInput.includes('@');
    const found = await findAuthUserAcrossTables({
      email: isEmail ? loginInput.toLowerCase() : '',
      username: !isEmail ? loginInput.toLowerCase() : '',
      nickname: !isEmail ? loginInput : '',
    });

    if (!found) {
      return res.status(404).json({
        success: false,
        code: 'USER_NOT_FOUND',
        error: 'Пользователь с таким email/логином не найден',
      });
    }

    if (!verifyPasswordMatch(password, found._passwordHash)) {
      return res.status(401).json({
        success: false,
        code: 'INVALID_PASSWORD',
        error: 'Неверный пароль',
      });
    }

    const syncedUser = await syncUserAndProfileRecord(found, password);
    return res.json({
      success: true,
      user: toPublicSessionUser(syncedUser),
    });
  } catch (err) {
    console.error('POST /api/login:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка входа' });
  }
});

app.get('/api/user', async (req, res) => {
  try {
    const row = await findAuthUserAcrossTables(req.query || {});
    if (!row) {
      return res.status(200).json({
        success: false,
        user: null,
        notFound: true,
        error: 'User profile not found',
      });
    }
    const pub = toPublicSessionUser(row);
    try {
      const inv = await getUserInventoryRecord(pub.id || pub.userId);
      if (inv) {
        pub.jesterCoins = inv.jesterCoins;
        pub.bonusLevel = inv.bonusLevel;
        pub.purchasedFrames = inv.purchasedFrames;
        pub.purchasedShapes = inv.purchasedShapes;
        pub.purchasedBgs = inv.purchasedBgs;
        pub.equippedProfileBgId = inv.equippedProfileBgId;
      }
    } catch (_) {}
    try {
      const bmRec = await getUserBookmarksRecord(pub.id || pub.userId);
      if (bmRec) {
        pub.favorites = bmRec.favorites;
        pub.bookmarkCategories = bmRec.categories;
      }
    } catch (_) {}
    return res.json({ success: true, user: pub });
  } catch (err) {
    console.error('GET /api/user:', err);
    return res.status(500).json({ success: false, error: 'Database error loading user' });
  }
});

app.get('/api/users', async (_req, res) => {
  try {
    const byId = new Map();

    try {
      const { rows: uRows } = await pool.query('SELECT * FROM public.users ORDER BY created_at DESC NULLS LAST LIMIT 200');
      for (const r of uRows) {
        const norm = normalizeUserAuthRecord({ ...r, _sourceTable: 'users' });
        if (norm && norm.id) byId.set(String(norm.id), norm);
      }
    } catch (_) {}

    try {
      const { rows: pRows } = await pool.query('SELECT * FROM public.profiles ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 200');
      for (const r of pRows) {
        const uid = String(r.id || '');
        if (!uid) continue;
        const prev = byId.get(uid);
        if (prev) {
          byId.set(uid, {
            ...prev,
            nickname: prev.nickname || r.nickname || prev.username,
            avatar: (prev.avatar && prev.avatar !== '/avatars/default.png') ? prev.avatar : (r.avatar_url || prev.avatar),
            banner: (prev.banner && prev.banner !== '/banners/default.png') ? prev.banner : (r.banner_url || prev.banner),
            bio: r.bio || prev.bio || '',
            favoriteTitles: r.favorite_titles || prev.favoriteTitles || '',
            equippedAvatarFrameId: r.equipped_avatar_frame || prev.equippedAvatarFrameId || 'auto',
            avatarFrameShape: r.avatar_frame_shape || prev.avatarFrameShape || 'circle',
            cards: (Array.isArray(prev.cards) && prev.cards.length > 0) ? prev.cards : (Array.isArray(r.cards) ? r.cards : []),
            showcase: Array.isArray(r.showcase) ? r.showcase : (prev.showcase || []),
          });
        } else {
          byId.set(uid, normalizeUserAuthRecord({ ...r, _sourceTable: 'profiles' }));
        }
      }
    } catch (_) {}

    let invMap = new Map();
    try {
      await ensureUserInventoryTable();
      const { rows: invRows } = await pool.query('SELECT * FROM public.user_inventory');
      for (const r of invRows) {
        if (r && r.user_id) invMap.set(String(r.user_id), normalizeInventoryRow(r));
      }
    } catch (_) {}

    let coinsMap = new Map();
    try {
      await ensureUserCoinsTable();
      const { rows: cRows } = await pool.query('SELECT user_id, coins FROM public.user_coins');
      for (const r of cRows) {
        if (r && r.user_id) coinsMap.set(String(r.user_id), Math.max(0, Math.floor(Number(r.coins || 0))));
      }
    } catch (_) {}

    const resultList = Array.from(byId.values()).map((u) => {
      const pub = toPublicSessionUser(u);
      const uid = String(pub.id || pub.userId);
      const inv = invMap.get(uid);
      const hasCoinRow = coinsMap.has(uid);
      if (inv) {
        pub.jesterCoins = hasCoinRow ? coinsMap.get(uid) : inv.jesterCoins;
        pub.bonusLevel = inv.bonusLevel;
        pub.purchasedFrames = inv.purchasedFrames;
        pub.purchasedShapes = inv.purchasedShapes;
        pub.purchasedBgs = inv.purchasedBgs;
        pub.equippedProfileBgId = inv.equippedProfileBgId;
      } else {
        pub.jesterCoins = hasCoinRow ? coinsMap.get(uid) : Number(pub.jesterCoins || 0);
        pub.bonusLevel = Number(pub.bonusLevel || 0);
        pub.purchasedFrames = Array.isArray(pub.purchasedFrames) ? pub.purchasedFrames : [];
        pub.purchasedShapes = Array.isArray(pub.purchasedShapes) ? pub.purchasedShapes : [];
        pub.purchasedBgs = Array.isArray(pub.purchasedBgs) ? pub.purchasedBgs : [];
        pub.equippedProfileBgId = pub.equippedProfileBgId || 'none';
      }
      return pub;
    });

    return res.json(resultList);
  } catch (err) {
    console.error('GET /api/users:', err);
    return res.json([]);
  }
});

app.patch('/api/profile', async (req, res) => {
  try {
    const body = req.body || {};
    const uid = String(body.userId || body.id || '').trim();
    const existing = await findAuthUserAcrossTables({ userId: uid, publicId: body.publicId, email: body.email });
    const targetId = existing ? existing.id : uid;
    if (!targetId) return res.status(400).json({ error: 'Missing userId' });

    const synced = await syncUserAndProfileRecord({
      ...(existing || {}),
      id: targetId,
      nickname: body.nickname !== undefined ? String(body.nickname) : (existing?.nickname || 'Пользователь'),
      email: body.email !== undefined ? String(body.email) : (existing?.email || ''),
      avatar: (body.avatarUrl !== undefined ? body.avatarUrl : body.avatar) ?? (existing?.avatar || '/avatars/default.png'),
      banner: (body.bannerUrl !== undefined ? body.bannerUrl : body.banner) ?? (existing?.banner || '/banners/default.png'),
      bio: body.bio !== undefined ? String(body.bio) : (existing?.bio || ''),
      favoriteTitles: body.favoriteTitles !== undefined ? String(body.favoriteTitles) : (existing?.favoriteTitles || ''),
      equippedAvatarFrameId: body.equippedAvatarFrameId !== undefined ? String(body.equippedAvatarFrameId) : (existing?.equippedAvatarFrameId || 'auto'),
      avatarFrameShape: body.avatarFrameShape !== undefined ? String(body.avatarFrameShape) : (existing?.avatarFrameShape || 'circle'),
      cards: Array.isArray(body.cards) ? body.cards : (existing?.cards || []),
      showcase: Array.isArray(body.showcase) ? body.showcase : (existing?.showcase || []),
    });

    return res.json({ success: true, user: toPublicSessionUser(synced) });
  } catch (err) {
    console.error('PATCH /api/profile:', err);
    return res.status(500).json({ error: err.message || 'Ошибка обновления профиля' });
  }
});

app.post('/api/profile/:targetId/like', async (req, res) => {
  try {
    const targetId = String(req.params.targetId || '').trim();
    if (!targetId) return res.status(400).json({ error: 'Missing targetId' });
    const upd = await pool.query(
      `UPDATE public.users SET likes_count = COALESCE(likes_count, 0) + 1 WHERE id::text = $1 RETURNING likes_count`,
      [targetId]
    );
    return res.json({ success: true, likesCount: upd.rows[0] ? Number(upd.rows[0].likes_count || 0) : 1 });
  } catch (err) {
    console.error('POST /api/profile/:targetId/like:', err);
    return res.status(500).json({ error: 'Ошибка постановки лайка' });
  }
});

// --- Получить текущий баннер для лавки и админки ---
app.get('/api/shop/banner', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, media_type, media_url, link_url, is_active, updated_at FROM shop_banners WHERE is_active = true ORDER BY id DESC LIMIT 1`
    );
    res.json(rows[0] || null);
  } catch (err) {
    console.error('GET /api/shop/banner:', err);
    res.status(500).json({ error: 'Ошибка загрузки баннера' });
  }
});

// --- Обновить баннер из админки ---
app.put(
  '/api/admin/shop/banner',
  uploadBannerMiddleware,
  async (req, res) => {
    try {
      const linkUrl = String(req.body?.linkUrl ?? '').trim();

      const currentRes = await pool.query(
        `SELECT id, media_type, media_url FROM shop_banners WHERE is_active = true ORDER BY id DESC LIMIT 1`
      );
      const current = currentRes.rows[0];

      let mediaType = current?.media_type || 'image';
      let mediaUrl = current?.media_url || '';

      if (req.file) {
        mediaType = ALLOWED_MIMES[req.file.mimetype];
        mediaUrl = `/uploads/banners/${req.file.filename}`;

        if (current?.media_url && current.media_url.startsWith('/uploads/banners/')) {
          const relativeFile = current.media_url.replace(/^\/uploads\/banners\//, '');
          const resolvedBannersDir = path.resolve(bannersDir);
          const oldPath = path.resolve(bannersDir, relativeFile);
          if (oldPath.startsWith(resolvedBannersDir + path.sep)) {
            fs.promises.unlink(oldPath).catch(() => {});
          }
        }
      }

      if (!mediaUrl) {
        return res.status(400).json({ error: 'Сначала загрузите GIF, картинку или видео' });
      }

      let saved;
      if (current) {
        const upd = await pool.query(
          `UPDATE shop_banners SET media_type = $1, media_url = $2, link_url = $3, updated_at = NOW() WHERE id = $4 RETURNING id, media_type, media_url, link_url, is_active, updated_at`,
          [mediaType, mediaUrl, linkUrl, current.id]
        );
        saved = upd.rows[0];
      } else {
        const ins = await pool.query(
          `INSERT INTO shop_banners (media_type, media_url, link_url, is_active) VALUES ($1, $2, $3, true) RETURNING id, media_type, media_url, link_url, is_active, updated_at`,
          [mediaType, mediaUrl, linkUrl]
        );
        saved = ins.rows[0];
      }

      res.json(saved);
    } catch (err) {
      console.error('PUT /api/admin/shop/banner:', err);
      res.status(400).json({ error: err.message || 'Ошибка сохранения баннера' });
    }
  }
);

// 1. Получение текущего баннера лавки
app.get('/api/shop-banner', async (_req, res) => {
  try {
    const sbRes = await safeSelectOne(
      "SELECT url, mime_type AS type FROM public.shop_banner WHERE id = 'active' LIMIT 1",
      [],
      'shop_banner'
    );
    if (sbRes && sbRes.url) {
      return res.json({ url: sbRes.url, type: sbRes.type || 'image/gif' });
    }

    const { rows } = await pool.query(
      "SELECT url, type FROM public.settings WHERE key = 'shop_banner' LIMIT 1"
    );

    if (!rows[0]) {
      return res.json({ url: null, type: null });
    }
    res.json({ url: rows[0].url, type: rows[0].type });
  } catch (err) {
    console.error('GET /api/shop-banner:', err);
    res.status(500).json({ error: 'Ошибка получения баннера' });
  }
});

// 2. Сохранение нового баннера из админки
app.post('/api/admin/shop-banner', async (req, res) => {
  try {
    const { fileData, mimeType } = req.body || {};

    if (!fileData || !mimeType) {
      return res.status(400).json({ error: 'Файл не передан' });
    }

    try {
      await pool.query(
        `INSERT INTO public.shop_banner (id, url, mime_type, updated_at) VALUES ('active', $1, $2, NOW()) ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, mime_type = EXCLUDED.mime_type, updated_at = NOW()`,
        [fileData, mimeType]
      );
    } catch (_) {}

    await pool.query(
      `INSERT INTO public.settings (key, url, type, updated_at) VALUES ('shop_banner', $1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET url = EXCLUDED.url, type = EXCLUDED.type, updated_at = NOW()`,
      [fileData, mimeType]
    );

    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/admin/shop-banner:', err);
    res.status(500).json({ error: 'Ошибка сохранения баннера в БД' });
  }
});

// --- Безопасный сброс пароля с подтверждением по 6-значному коду через Brevo API ---
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;

const BREVO_API_KEY = String(process.env.BREVO_API_KEY || '').trim();
const BREVO_SENDER_EMAIL = String(
  process.env.BREVO_SENDER_EMAIL || process.env.MAIL_FROM_EMAIL || process.env.GMAIL_USER || ''
).trim();
const BREVO_SENDER_NAME = String(process.env.BREVO_SENDER_NAME || 'Mcity').trim();

function parseSenderFromEnv() {
  const rawFrom = String(process.env.MAIL_FROM || '').trim();
  const match = rawFrom.match(/^"?([^"<]+?)"?\s*<([^>]+)>$/);
  if (match) {
    return {
      name: BREVO_SENDER_NAME || match[1].trim() || 'Mcity',
      email: BREVO_SENDER_EMAIL || match[2].trim(),
    };
  }
  return {
    name: BREVO_SENDER_NAME || 'Mcity',
    email: BREVO_SENDER_EMAIL || rawFrom,
  };
}

async function sendResetCodeViaBrevo(toEmail, code) {
  if (!BREVO_API_KEY) {
    throw new Error('Brevo не настроен: укажите BREVO_API_KEY в переменных окружения');
  }

  const sender = parseSenderFromEnv();
  if (!sender.email || !sender.email.includes('@')) {
    throw new Error('Не указан email отправителя: задайте BREVO_SENDER_EMAIL (подтверждённый отправитель в Brevo)');
  }

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': BREVO_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({
      sender: {
        name: sender.name,
        email: sender.email,
      },
      to: [{ email: toEmail }],
      subject: 'Код подтверждения сброса пароля — Mcity',
      textContent: `Ваш код подтверждения для смены пароля на Mcity: ${code}\n\nКод действителен 15 минут. Если вы не запрашивали сброс пароля, просто проигнорируйте это письмо.`,
      htmlContent: ` <div style="font-family: Inter, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; background: #0f172a; color: #f8fafc; border-radius: 16px;"> <h2 style="margin: 0 0 12px; color: #ef4444; font-size: 20px;">Mcity — Сброс пароля</h2> <p style="margin: 0 0 16px; color: #cbd5e1; font-size: 14px; line-height: 1.5;"> Вы запросили восстановление пароля. Введите этот 6-значный код подтверждения в окне на сайте: </p> <div style="font-size: 28px; font-weight: 800; letter-spacing: 6px; text-align: center; padding: 14px; margin: 16px 0; background: #1e293b; border: 1px solid #334155; border-radius: 12px; color: #fbbf24;"> ${code} </div> <p style="margin: 0; color: #94a3b8; font-size: 12px; line-height: 1.5;"> Код действует <strong>15 минут</strong>. Если это были не вы — просто проигнорируйте письмо. </p> </div> `,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || data.error || `Ошибка Brevo API (${response.status})`);
  }
}

async function ensurePasswordResetTable() {
  await pool.query(` CREATE TABLE IF NOT EXISTS public.password_reset_tokens ( id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, user_id text, code_hash text NOT NULL, expires_at timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0, used boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now() ) `);
}

async function dispatchResetCodeToTelegramIfEnabled(email, code) {
  const tgToken = String(process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
  const tgChat = String(process.env.TELEGRAM_STORAGE_CHAT_ID || process.env.TELEGRAM_CHAT_ID || process.env.CHAT_ID || '').trim();
  if (tgToken && tgChat && process.env.SEND_RESET_CODE_TO_TG === 'true') {
    try {
      await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: tgChat,
          text: `🔐 Код подтверждения сброса пароля для ${email}: ${code} (действует 15 мин)`,
        }),
      });
    } catch (_) {}
  }
}

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    await ensurePasswordResetTable();
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Введите корректный email' });
    }

    const found = await findAuthUserAcrossTables({ email });
    if (!found) {
      return res.status(404).json({
        success: false,
        code: 'USER_NOT_FOUND',
        error: 'Аккаунт с таким email не найден',
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashPasswordServer(code);
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MS).toISOString();

    await sendResetCodeViaBrevo(email, code);

    await pool.query(
      `UPDATE public.password_reset_tokens SET used = true WHERE lower(email) = $1 AND used = false`,
      [email]
    );

    await pool.query(
      `INSERT INTO public.password_reset_tokens (email, user_id, code_hash, expires_at, attempts, used) VALUES ($1, $2, $3, $4, 0, false)`,
      [email, String(found.id || found.userId || ''), codeHash, expiresAt]
    );

    await dispatchResetCodeToTelegramIfEnabled(email, code);

    const responsePayload = {
      success: true,
      message: 'Код подтверждения отправлен на ваш email (действует 15 минут)',
      expiresInSeconds: 900,
    };
    if (process.env.RESET_CODE_DEBUG === 'true') {
      responsePayload.debugCode = code;
    }

    return res.json(responsePayload);
  } catch (err) {
    console.error('POST /api/auth/forgot-password:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Ошибка отправки кода подтверждения на email',
    });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    await ensurePasswordResetTable();
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    const newPassword = String(body.newPassword || body.password || '');

    if (!email || !code || !newPassword) {
      return res.status(400).json({ success: false, error: 'Укажите email, код подтверждения и новый пароль' });
    }
    if (newPassword.length < 4) {
      return res.status(400).json({ success: false, error: 'Новый пароль должен быть не короче 4 символов' });
    }

    const tokenRes = await pool.query(
      `SELECT * FROM public.password_reset_tokens WHERE lower(email) = $1 AND used = false ORDER BY created_at DESC LIMIT 1`,
      [email]
    );

    const tokenRow = tokenRes.rows[0];
    if (!tokenRow) {
      return res.status(400).json({ success: false, error: 'Активный код не найден. Запросите код заново.' });
    }

    if (new Date(tokenRow.expires_at).getTime() < Date.now()) {
      await pool.query('UPDATE public.password_reset_tokens SET used = true WHERE id = $1', [tokenRow.id]);
      return res.status(400).json({ success: false, error: 'Срок действия кода истёк. Запросите новый код.' });
    }

    if (Number(tokenRow.attempts || 0) >= RESET_MAX_ATTEMPTS) {
      await pool.query('UPDATE public.password_reset_tokens SET used = true WHERE id = $1', [tokenRow.id]);
      return res.status(429).json({ success: false, error: 'Превышено количество попыток. Запросите новый код.' });
    }

    if (String(tokenRow.code_hash) !== hashPasswordServer(code)) {
      const nextAttempts = Number(tokenRow.attempts || 0) + 1;
      await pool.query('UPDATE public.password_reset_tokens SET attempts = $1 WHERE id = $2', [nextAttempts, tokenRow.id]);
      return res.status(401).json({
        success: false,
        error: `Неверный код подтверждения. Осталось попыток: ${Math.max(0, RESET_MAX_ATTEMPTS - nextAttempts)}`,
      });
    }

    const found = await findAuthUserAcrossTables({ email, userId: tokenRow.user_id });
    if (!found) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден' });
    }

    const newPasswordHash = hashPasswordServer(newPassword);
    await pool.query('UPDATE public.password_reset_tokens SET used = true WHERE id = $1', [tokenRow.id]);

    try {
      await pool.query(
        'UPDATE public.users SET password_hash = $1 WHERE id::text = $2 OR lower(email) = $3',
        [newPasswordHash, String(found.id), email]
      );
    } catch (_) {}

    try {
      await pool.query(
        `INSERT INTO public.profiles (id, nickname, email, avatar_url, banner_url, cards, showcase) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb) ON CONFLICT (id) DO UPDATE SET nickname = COALESCE(NULLIF(EXCLUDED.nickname, ''), public.profiles.nickname), email = COALESCE(NULLIF(EXCLUDED.email, ''), public.profiles.email)`,
        [
          String(found.id),
          found.nickname || found.username || email.split('@')[0],
          email,
          found.avatar || '/avatars/default.png',
          found.banner || '/banners/default.png',
          JSON.stringify(found.cards || []),
          JSON.stringify(found.showcase || []),
        ]
      );
    } catch (_) {}

    return res.json({
      success: true,
      message: 'Пароль успешно изменён! Теперь вы можете войти с новым паролем.',
    });
  } catch (err) {
    console.error('POST /api/auth/reset-password:', err);
    return res.status(500).json({ success: false, error: 'Ошибка смены пароля' });
  }
});

// --- Синхронизация закладок пользователей через БД (public.user_bookmarks) ---
let userBookmarksTableReady = false;
async function ensureUserBookmarksTable() {
  if (userBookmarksTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.user_bookmarks (
      user_id TEXT NOT NULL,
      manga_id TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Читаю',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, manga_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_user_bookmarks_user_updated
    ON public.user_bookmarks (user_id, updated_at DESC)
  `);
  userBookmarksTableReady = true;
}

const VALID_BOOKMARK_CATEGORIES = new Set(['Читаю', 'В планах', 'Прочитано', 'Брошено']);
function normalizeBookmarkCategory(cat) {
  const s = String(cat || '').trim();
  return VALID_BOOKMARK_CATEGORIES.has(s) ? s : 'Читаю';
}

async function getUserBookmarksRecord(userId) {
  const uid = String(userId || '').trim();
  if (!uid || uid === 'guest' || uid === 'default_user') {
    return { userId: uid, favorites: [], categories: {}, bookmarks: [] };
  }
  await ensureUserBookmarksTable();
  const { rows } = await pool.query(
    `SELECT manga_id, category, created_at, updated_at
     FROM public.user_bookmarks
     WHERE user_id = $1
     ORDER BY updated_at DESC, created_at DESC`,
    [uid]
  );

  // Одноразовая мягкая миграция из legacy-колонки profiles.favorites, если user_bookmarks пуста
  if (rows.length === 0) {
    try {
      const legacy = await safeSelectOne(
        'SELECT favorites FROM public.profiles WHERE id::text = $1 LIMIT 1',
        [uid],
        'profiles'
      );
      if (legacy && Array.isArray(legacy.favorites) && legacy.favorites.length > 0) {
        const cleanIds = Array.from(new Set(legacy.favorites.map((x) => String(x || '').trim()).filter(Boolean)));
        for (const mid of cleanIds) {
          await pool.query(
            `INSERT INTO public.user_bookmarks (user_id, manga_id, category, created_at, updated_at)
             VALUES ($1, $2, 'Читаю', NOW(), NOW())
             ON CONFLICT (user_id, manga_id) DO NOTHING`,
            [uid, mid]
          );
        }
        const migrated = await pool.query(
          `SELECT manga_id, category, created_at, updated_at
           FROM public.user_bookmarks
           WHERE user_id = $1
           ORDER BY updated_at DESC, created_at DESC`,
          [uid]
        );
        rows.push(...migrated.rows);
      }
    } catch (_) {}
  }

  const favorites = [];
  const categories = {};
  const bookmarks = [];
  for (const r of rows) {
    const mid = String(r.manga_id || '').trim();
    if (!mid) continue;
    const cat = normalizeBookmarkCategory(r.category);
    favorites.push(mid);
    categories[mid] = cat;
    bookmarks.push({
      mangaId: mid,
      category: cat,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    });
  }
  return { userId: uid, favorites, categories, bookmarks };
}

app.get('/api/bookmarks/:userId', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid || uid === 'guest' || uid === 'default_user') {
      return res.json({ success: true, userId: uid, favorites: [], categories: {}, bookmarks: [] });
    }
    const rec = await getUserBookmarksRecord(uid);
    return res.json({ success: true, ...rec });
  } catch (err) {
    console.error('GET /api/bookmarks/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки закладок из БД' });
  }
});

app.put('/api/bookmarks/:userId', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid || uid === 'guest' || uid === 'default_user') {
      return res.status(400).json({ success: false, error: 'Некорректный userId' });
    }
    await ensureUserBookmarksTable();
    const body = req.body || {};
    const rawFavs = Array.isArray(body.favorites) ? body.favorites : [];
    const catsMap = body.categories && typeof body.categories === 'object' ? body.categories : {};
    const cleanIds = Array.from(new Set(rawFavs.map((x) => String(x || '').trim()).filter(Boolean)));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (cleanIds.length === 0) {
        await client.query('DELETE FROM public.user_bookmarks WHERE user_id = $1', [uid]);
      } else {
        await client.query(
          'DELETE FROM public.user_bookmarks WHERE user_id = $1 AND NOT (manga_id = ANY($2::text[]))',
          [uid, cleanIds]
        );
        for (const mid of cleanIds) {
          const cat = normalizeBookmarkCategory(catsMap[mid]);
          await client.query(
            `INSERT INTO public.user_bookmarks (user_id, manga_id, category, created_at, updated_at)
             VALUES ($1, $2, $3, NOW(), NOW())
             ON CONFLICT (user_id, manga_id)
             DO UPDATE SET category = EXCLUDED.category, updated_at = NOW()`,
            [uid, mid, cat]
          );
        }
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    const rec = await getUserBookmarksRecord(uid);
    return res.json({ success: true, ...rec });
  } catch (err) {
    console.error('PUT /api/bookmarks/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка синхронизации закладок в БД' });
  }
});

app.post('/api/bookmarks/:userId/toggle', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    const body = req.body || {};
    const mangaId = String(body.mangaId || body.manga_id || '').trim();
    const action = String(body.action || '').trim().toLowerCase();
    const category = normalizeBookmarkCategory(body.category);

    if (!uid || uid === 'guest' || uid === 'default_user' || !mangaId) {
      return res.status(400).json({ success: false, error: 'Не указаны userId или mangaId' });
    }
    await ensureUserBookmarksTable();

    if (action === 'remove' || action === 'delete') {
      await pool.query(
        'DELETE FROM public.user_bookmarks WHERE user_id = $1 AND manga_id = $2',
        [uid, mangaId]
      );
    } else if (action === 'add' || action === 'upsert') {
      await pool.query(
        `INSERT INTO public.user_bookmarks (user_id, manga_id, category, created_at, updated_at)
         VALUES ($1, $2, $3, NOW(), NOW())
         ON CONFLICT (user_id, manga_id)
         DO UPDATE SET category = EXCLUDED.category, updated_at = NOW()`,
        [uid, mangaId, category]
      );
    } else {
      const exists = await pool.query(
        'SELECT 1 FROM public.user_bookmarks WHERE user_id = $1 AND manga_id = $2 LIMIT 1',
        [uid, mangaId]
      );
      if (exists.rows.length > 0) {
        await pool.query(
          'DELETE FROM public.user_bookmarks WHERE user_id = $1 AND manga_id = $2',
          [uid, mangaId]
        );
      } else {
        await pool.query(
          `INSERT INTO public.user_bookmarks (user_id, manga_id, category, created_at, updated_at)
           VALUES ($1, $2, $3, NOW(), NOW())`,
          [uid, mangaId, category]
        );
      }
    }

    const rec = await getUserBookmarksRecord(uid);
    return res.json({ success: true, ...rec });
  } catch (err) {
    console.error('POST /api/bookmarks/:userId/toggle:', err);
    return res.status(500).json({ success: false, error: 'Ошибка обновления закладки в БД' });
  }
});

app.patch('/api/bookmarks/:userId/category', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    const body = req.body || {};
    const mangaId = String(body.mangaId || body.manga_id || '').trim();
    const category = normalizeBookmarkCategory(body.category);

    if (!uid || uid === 'guest' || uid === 'default_user' || !mangaId) {
      return res.status(400).json({ success: false, error: 'Не указаны userId или mangaId' });
    }
    await ensureUserBookmarksTable();

    await pool.query(
      `INSERT INTO public.user_bookmarks (user_id, manga_id, category, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())
       ON CONFLICT (user_id, manga_id)
       DO UPDATE SET category = EXCLUDED.category, updated_at = NOW()`,
      [uid, mangaId, category]
    );

    const rec = await getUserBookmarksRecord(uid);
    return res.json({ success: true, ...rec });
  } catch (err) {
    console.error('PATCH /api/bookmarks/:userId/category:', err);
    return res.status(500).json({ success: false, error: 'Ошибка обновления категории закладки' });
  }
});

// --- Синхронизация подарков пользователей через БД (public.user_gifts) ---
let userGiftsTableReady = false;
async function ensureUserGiftsTable() {
  if (userGiftsTableReady) return;
  await pool.query(` CREATE TABLE IF NOT EXISTS public.user_gifts ( id TEXT PRIMARY KEY, target_user_id TEXT NOT NULL, from_user_id TEXT DEFAULT '', from_nickname TEXT DEFAULT 'Читатель', item JSONB NOT NULL DEFAULT '{}'::jsonb, note TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  await pool.query(` CREATE INDEX IF NOT EXISTS idx_user_gifts_target_created ON public.user_gifts (target_user_id, created_at DESC) `);
  userGiftsTableReady = true;
}

function normalizeGiftRow(row) {
  if (!row) return null;
  let itemObj = row.item;
  if (typeof itemObj === 'string') {
    try { itemObj = JSON.parse(itemObj); } catch (_) { itemObj = {}; }
  }
  return {
    id: String(row.id),
    targetUserId: String(row.target_user_id || ''),
    fromUserId: String(row.from_user_id || ''),
    fromNickname: row.from_nickname || 'Читатель',
    item: (itemObj && typeof itemObj === 'object') ? itemObj : {},
    note: row.note || '',
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  };
}

app.get('/api/gifts/:userId', async (req, res) => {
  try {
    await ensureUserGiftsTable();
    const userId = String(req.params.userId || '').trim();
    if (!userId) {
      return res.json({ success: true, gifts: [] });
    }
    const { rows } = await pool.query(
      `SELECT id, target_user_id, from_user_id, from_nickname, item, note, created_at FROM public.user_gifts WHERE target_user_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [userId]
    );
    return res.json({
      success: true,
      gifts: rows.map(normalizeGiftRow).filter(Boolean),
    });
  } catch (err) {
    console.error('GET /api/gifts/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки подарков пользователя' });
  }
});

app.post('/api/gifts', async (req, res) => {
  try {
    await ensureUserGiftsTable();
    const body = req.body || {};
    const targetUserId = String(body.targetUserId || body.target_user_id || '').trim();
    const fromUserId = String(body.fromUserId || body.from_user_id || '').trim();
    const fromNickname = String(body.fromNickname || body.from_nickname || 'Читатель').trim();
    const item = body.item && typeof body.item === 'object' ? body.item : null;
    const note = String(body.note || '').trim().slice(0, 300);
    const id = String(body.id || `gift_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`).trim();
    const createdAt = body.createdAt || body.created_at || new Date().toISOString();

    if (!targetUserId || !item) {
      return res.status(400).json({ success: false, error: 'Не указан получатель или предмет подарка' });
    }

    const { rows } = await pool.query(
      `INSERT INTO public.user_gifts (id, target_user_id, from_user_id, from_nickname, item, note, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ON CONFLICT (id) DO UPDATE SET item = EXCLUDED.item, note = EXCLUDED.note RETURNING id, target_user_id, from_user_id, from_nickname, item, note, created_at`,
      [id, targetUserId, fromUserId, fromNickname, JSON.stringify(item), note, createdAt]
    );

    return res.status(201).json({
      success: true,
      gift: normalizeGiftRow(rows[0]),
    });
  } catch (err) {
    console.error('POST /api/gifts:', err);
    return res.status(500).json({ success: false, error: 'Ошибка сохранения подарка в БД' });
  }
});

app.delete('/api/gifts/:giftId', async (req, res) => {
  try {
    await ensureUserGiftsTable();
    const giftId = String(req.params.giftId || '').trim();
    if (!giftId) return res.status(400).json({ success: false, error: 'Missing giftId' });
    await pool.query('DELETE FROM public.user_gifts WHERE id = $1', [giftId]);
    return res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/gifts/:giftId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка удаления подарка' });
  }
});

// --- Синхронизация рамок аватара (включая форму avatar_shape, цену price и флаг) ---
let avatarFramesTableReady = false;
async function ensureAvatarFramesTable() {
  if (avatarFramesTableReady) return;
  await pool.query(` CREATE TABLE IF NOT EXISTS public.avatar_frames ( id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT 'Рамка', category TEXT NOT NULL DEFAULT 'levels', min_level INTEGER NOT NULL DEFAULT 1, rule TEXT DEFAULT '', badge TEXT DEFAULT '', image_url TEXT DEFAULT '', frame_class TEXT DEFAULT '', vfx_html TEXT DEFAULT '', avatar_shape TEXT DEFAULT '', price INTEGER NOT NULL DEFAULT 0, flag TEXT DEFAULT '', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  try { await pool.query(`ALTER TABLE public.avatar_frames ADD COLUMN IF NOT EXISTS avatar_shape TEXT DEFAULT ''`); } catch (_) {}
  try { await pool.query(`ALTER TABLE public.avatar_frames ADD COLUMN IF NOT EXISTS price INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
  try { await pool.query(`ALTER TABLE public.avatar_frames ADD COLUMN IF NOT EXISTS flag TEXT DEFAULT ''`); } catch (_) {}
  avatarFramesTableReady = true;
}

app.get('/api/avatar-frames', async (_req, res) => {
  try {
    await ensureAvatarFramesTable();
    const { rows } = await pool.query(
      `SELECT id, title, category, min_level, rule, badge, image_url, frame_class, vfx_html, avatar_shape, price, flag, updated_at FROM public.avatar_frames ORDER BY min_level ASC, id ASC`
    );
    let initialized = false;
    try {
      const initRes = await pool.query("SELECT url FROM public.settings WHERE key = 'avatar_frames_initialized' LIMIT 1");
      initialized = Boolean(initRes.rows[0] && initRes.rows[0].url === 'true');
    } catch (_) {}

    const validShapes = new Set(['', 'circle', 'heart', 'square', 'cat']);
    return res.json({
      success: true,
      initialized,
      frames: rows.map((row) => ({
        id: String(row.id),
        title: row.title || 'Рамка',
        category: row.category || 'levels',
        minLevel: Number(row.min_level || 1),
        rule: row.rule || '',
        badge: row.badge || '',
        image: row.image_url || '',
        frameClass: row.frame_class || '',
        vfxHTML: row.vfx_html || '',
        avatarShape: validShapes.has(String(row.avatar_shape || '')) ? String(row.avatar_shape || '') : '',
        price: Math.max(0, Math.floor(Number(row.price || 0))),
        flag: row.flag || '',
      })),
    });
  } catch (err) {
    console.error('GET /api/avatar-frames:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки рамок аватара' });
  }
});

app.put('/api/admin/avatar-frames', async (req, res) => {
  try {
    await ensureAvatarFramesTable();
    const frames = Array.isArray(req.body?.frames) ? req.body.frames : [];
    const validShapes = new Set(['', 'circle', 'heart', 'square', 'cat']);
    const cleanRows = frames
      .filter((f) => f && f.id && String(f.id) !== 'auto')
      .map((fr) => {
        const shape = validShapes.has(String(fr.avatarShape || '')) ? String(fr.avatarShape || '') : '';
        return {
          id: String(fr.id),
          title: String(fr.title || 'Рамка').trim(),
          category: String(fr.category || 'levels').trim(),
          min_level: Math.max(1, Math.min(100, Number(fr.minLevel || 1))),
          rule: String(fr.rule || '').trim(),
          badge: String(fr.badge || '').trim(),
          image_url: String(fr.image || '').trim(),
          frame_class: String(fr.frameClass || '').trim(),
          vfx_html: String(fr.vfxHTML || ''),
          avatar_shape: shape,
          price: Math.max(0, Math.floor(Number(fr.price || 0))),
          flag: String(fr.flag || '').trim(),
        };
      });

    const keepIds = cleanRows.map((r) => r.id);
    if (keepIds.length > 0) {
      await pool.query('DELETE FROM public.avatar_frames WHERE NOT (id = ANY($1::text[]))', [keepIds]);
    } else {
      await pool.query('DELETE FROM public.avatar_frames');
    }

    for (const r of cleanRows) {
      await pool.query(
        `INSERT INTO public.avatar_frames (id, title, category, min_level, rule, badge, image_url, frame_class, vfx_html, avatar_shape, price, flag, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW()) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, category = EXCLUDED.category, min_level = EXCLUDED.min_level, rule = EXCLUDED.rule, badge = EXCLUDED.badge, image_url = EXCLUDED.image_url, frame_class = EXCLUDED.frame_class, vfx_html = EXCLUDED.vfx_html, avatar_shape = EXCLUDED.avatar_shape, price = EXCLUDED.price, flag = EXCLUDED.flag, updated_at = NOW()`,
        [r.id, r.title, r.category, r.min_level, r.rule, r.badge, r.image_url, r.frame_class, r.vfx_html, r.avatar_shape, r.price, r.flag]
      );
    }

    try {
      await pool.query(
        `INSERT INTO public.settings (key, url, type, updated_at) VALUES ('avatar_frames_initialized', 'true', 'flag', NOW()) ON CONFLICT (key) DO UPDATE SET url = 'true', updated_at = NOW()`
      );
    } catch (_) {}

    return res.json({ success: true, count: cleanRows.length });
  } catch (err) {
    console.error('PUT /api/admin/avatar-frames:', err);
    return res.status(500).json({ success: false, error: 'Ошибка сохранения рамок аватара в БД' });
  }
});

// --- Синхронизация инвентаря, монет, бонусного уровня, купленных/выданных рамок и форм (public.user_inventory) ---
let userInventoryTableReady = false;
async function ensureUserInventoryTable() {
  if (userInventoryTableReady) return;
  await pool.query(` CREATE TABLE IF NOT EXISTS public.user_inventory ( user_id TEXT PRIMARY KEY, jester_coins INTEGER NOT NULL DEFAULT 0, bonus_level INTEGER NOT NULL DEFAULT 0, purchased_frames JSONB NOT NULL DEFAULT '[]'::jsonb, purchased_shapes JSONB NOT NULL DEFAULT '[]'::jsonb, purchased_bgs JSONB NOT NULL DEFAULT '[]'::jsonb, equipped_profile_bg TEXT NOT NULL DEFAULT 'none', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  userInventoryTableReady = true;
}

function parseJsonStringArray(val) {
  let arr = val;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch (_) { arr = []; }
  }
  if (!Array.isArray(arr)) return [];
  return Array.from(new Set(arr.map((x) => String(x || '').trim()).filter(Boolean)));
}

function normalizeInventoryRow(row, fallbackUserId = '') {
  const validNonDefaultShapes = new Set(['heart', 'square', 'cat']);
  if (!row) {
    return {
      userId: String(fallbackUserId || ''),
      jesterCoins: 0,
      bonusLevel: 0,
      purchasedFrames: [],
      purchasedShapes: [],
      purchasedBgs: [],
      equippedProfileBgId: 'none',
    };
  }
  return {
    userId: String(row.user_id || fallbackUserId || ''),
    jesterCoins: Math.max(0, Math.floor(Number(row.jester_coins || 0))),
    bonusLevel: Math.max(0, Math.min(100, Math.floor(Number(row.bonus_level || 0)))),
    purchasedFrames: parseJsonStringArray(row.purchased_frames),
    purchasedShapes: parseJsonStringArray(row.purchased_shapes).filter((s) => validNonDefaultShapes.has(s)),
    purchasedBgs: parseJsonStringArray(row.purchased_bgs),
    equippedProfileBgId: String(row.equipped_profile_bg || 'none'),
  };
}

// --- Выделенная таблица хранения и синхронизации монет пользователей (public.user_coins) ---
let userCoinsTableReady = false;
async function ensureUserCoinsTable() {
  if (userCoinsTableReady) return;
  await pool.query(` CREATE TABLE IF NOT EXISTS public.user_coins ( user_id TEXT PRIMARY KEY, coins INTEGER NOT NULL DEFAULT 0 CHECK (coins >= 0), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  try {
    await pool.query('ALTER PUBLICATION supabase_realtime ADD TABLE public.user_coins');
  } catch (_) {}
  userCoinsTableReady = true;
}

async function getUserCoinsRecord(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return { userId: '', coins: 0, updatedAt: null };
  await ensureUserCoinsTable();
  const { rows } = await pool.query(
    'SELECT user_id, coins, updated_at FROM public.user_coins WHERE user_id = $1 LIMIT 1',
    [uid]
  );
  if (rows[0]) {
    return {
      userId: String(rows[0].user_id),
      coins: Math.max(0, Math.floor(Number(rows[0].coins || 0))),
      updatedAt: rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : new Date().toISOString(),
    };
  }
  let initialCoins = 0;
  try {
    await ensureUserInventoryTable();
    const invRes = await pool.query('SELECT jester_coins FROM public.user_inventory WHERE user_id = $1 LIMIT 1', [uid]);
    if (invRes.rows[0]) {
      initialCoins = Math.max(0, Math.floor(Number(invRes.rows[0].jester_coins || 0)));
    }
  } catch (_) {}
  const ins = await pool.query(
    `INSERT INTO public.user_coins (user_id, coins, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET coins = public.user_coins.coins RETURNING user_id, coins, updated_at`,
    [uid, initialCoins]
  );
  return {
    userId: uid,
    coins: Math.max(0, Math.floor(Number(ins.rows[0]?.coins || initialCoins))),
    updatedAt: ins.rows[0]?.updated_at ? new Date(ins.rows[0].updated_at).toISOString() : new Date().toISOString(),
  };
}

async function setUserCoinsRecord(userId, exactCoins) {
  const uid = String(userId || '').trim();
  if (!uid) throw new Error('Missing userId');
  await ensureUserCoinsTable();
  const safeCoins = Math.max(0, Math.floor(Number(exactCoins) || 0));
  const { rows } = await pool.query(
    `INSERT INTO public.user_coins (user_id, coins, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET coins = EXCLUDED.coins, updated_at = NOW() RETURNING user_id, coins, updated_at`,
    [uid, safeCoins]
  );
  try {
    await ensureUserInventoryTable();
    await pool.query(
      `INSERT INTO public.user_inventory (user_id, jester_coins, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET jester_coins = EXCLUDED.jester_coins, updated_at = NOW()`,
      [uid, safeCoins]
    );
  } catch (_) {}
  return {
    userId: uid,
    coins: Math.max(0, Math.floor(Number(rows[0]?.coins ?? safeCoins))),
    updatedAt: rows[0]?.updated_at ? new Date(rows[0].updated_at).toISOString() : new Date().toISOString(),
  };
}

async function adjustUserCoinsRecord(userId, delta, requireSufficient = false) {
  const uid = String(userId || '').trim();
  if (!uid) throw new Error('Missing userId');
  const d = Math.floor(Number(delta) || 0);
  const current = await getUserCoinsRecord(uid);
  if (d === 0) return { ...current, insufficient: false };
  if (requireSufficient && d < 0 && current.coins + d < 0) {
    return { ...current, insufficient: true };
  }
  const { rows } = await pool.query(
    `INSERT INTO public.user_coins (user_id, coins, updated_at) VALUES ($1, GREATEST(0, $2::integer), NOW()) ON CONFLICT (user_id) DO UPDATE SET coins = GREATEST(0, public.user_coins.coins + $2::integer), updated_at = NOW() RETURNING user_id, coins, updated_at`,
    [uid, d]
  );
  const finalCoins = Math.max(0, Math.floor(Number(rows[0]?.coins ?? 0)));
  try {
    await ensureUserInventoryTable();
    await pool.query(
      `INSERT INTO public.user_inventory (user_id, jester_coins, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id) DO UPDATE SET jester_coins = EXCLUDED.jester_coins, updated_at = NOW()`,
      [uid, finalCoins]
    );
  } catch (_) {}
  return {
    userId: uid,
    coins: finalCoins,
    updatedAt: rows[0]?.updated_at ? new Date(rows[0].updated_at).toISOString() : new Date().toISOString(),
    insufficient: false,
  };
}

app.get('/api/coins/:userId', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'Missing userId' });
    const rec = await getUserCoinsRecord(uid);
    return res.json({ success: true, ...rec });
  } catch (err) {
    console.error('GET /api/coins/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки баланса монет из БД' });
  }
});

app.put('/api/coins/:userId', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'Missing userId' });
    const rawCoins = req.body?.coins !== undefined ? req.body.coins : req.body?.jesterCoins;
    if (rawCoins === undefined || rawCoins === null || Number.isNaN(Number(rawCoins))) {
      return res.status(400).json({ success: false, error: 'Некорректное количество монет' });
    }
    const rec = await setUserCoinsRecord(uid, rawCoins);
    return res.json({ success: true, ...rec });
  } catch (err) {
    console.error('PUT /api/coins/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка сохранения баланса монет в БД' });
  }
});

app.post('/api/coins/:userId/adjust', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'Missing userId' });
    const delta = Math.floor(Number(req.body?.delta || 0));
    const requireSufficient = Boolean(req.body?.requireSufficient);
    const rec = await adjustUserCoinsRecord(uid, delta, requireSufficient);
    if (rec.insufficient) {
      return res.status(400).json({
        success: false,
        code: 'INSUFFICIENT_COINS',
        error: 'Недостаточно монет на балансе',
        coins: rec.coins,
      });
    }
    return res.json({ success: true, userId: rec.userId, coins: rec.coins, updatedAt: rec.updatedAt });
  } catch (err) {
    console.error('POST /api/coins/:userId/adjust:', err);
    return res.status(500).json({ success: false, error: 'Ошибка изменения баланса монет в БД' });
  }
});

async function getUserInventoryRecord(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return normalizeInventoryRow(null, '');
  await ensureUserInventoryTable();
  const { rows } = await pool.query('SELECT * FROM public.user_inventory WHERE user_id = $1 LIMIT 1', [uid]);
  const inv = normalizeInventoryRow(rows[0] || null, uid);
  try {
    const coinRec = await getUserCoinsRecord(uid);
    inv.jesterCoins = coinRec.coins;
  } catch (_) {}
  return inv;
}

async function upsertUserInventoryRecord(userId, patch = {}) {
  const uid = String(userId || '').trim();
  if (!uid) throw new Error('Missing userId');
  await ensureUserInventoryTable();
  const prev = await getUserInventoryRecord(uid);
  const validNonDefaultShapes = new Set(['heart', 'square', 'cat']);

  const nextCoins = patch.jesterCoins !== undefined
    ? Math.max(0, Math.floor(Number(patch.jesterCoins || 0)))
    : prev.jesterCoins;
  const nextBonusLevel = patch.bonusLevel !== undefined
    ? Math.max(0, Math.min(100, Math.floor(Number(patch.bonusLevel || 0))))
    : prev.bonusLevel;
  const nextFrames = patch.purchasedFrames !== undefined
    ? parseJsonStringArray(patch.purchasedFrames)
    : prev.purchasedFrames;
  const nextShapes = patch.purchasedShapes !== undefined
    ? parseJsonStringArray(patch.purchasedShapes).filter((s) => validNonDefaultShapes.has(s))
    : prev.purchasedShapes;
  const nextBgs = patch.purchasedBgs !== undefined
    ? parseJsonStringArray(patch.purchasedBgs)
    : prev.purchasedBgs;
  const nextBgId = patch.equippedProfileBgId !== undefined
    ? String(patch.equippedProfileBgId || 'none')
    : prev.equippedProfileBgId;

  const { rows } = await pool.query(
    `INSERT INTO public.user_inventory (user_id, jester_coins, bonus_level, purchased_frames, purchased_shapes, purchased_bgs, equipped_profile_bg, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, NOW()) ON CONFLICT (user_id) DO UPDATE SET jester_coins = EXCLUDED.jester_coins, bonus_level = EXCLUDED.bonus_level, purchased_frames = EXCLUDED.purchased_frames, purchased_shapes = EXCLUDED.purchased_shapes, purchased_bgs = EXCLUDED.purchased_bgs, equipped_profile_bg = EXCLUDED.equipped_profile_bg, updated_at = NOW() RETURNING *`,
    [uid, nextCoins, nextBonusLevel, JSON.stringify(nextFrames), JSON.stringify(nextShapes), JSON.stringify(nextBgs), nextBgId]
  );

  if (patch.jesterCoins !== undefined) {
    try {
      await setUserCoinsRecord(uid, nextCoins);
    } catch (_) {}
  }

  return normalizeInventoryRow(rows[0], uid);
}

app.get('/api/user-inventory/:userId', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'Missing userId' });
    const inv = await getUserInventoryRecord(uid);
    return res.json({ success: true, inventory: inv });
  } catch (err) {
    console.error('GET /api/user-inventory/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки инвентаря пользователя' });
  }
});

app.patch('/api/user-inventory/:userId', async (req, res) => {
  try {
    const uid = String(req.params.userId || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'Missing userId' });
    const inv = await upsertUserInventoryRecord(uid, req.body || {});
    return res.json({ success: true, inventory: inv });
  } catch (err) {
    console.error('PATCH /api/user-inventory/:userId:', err);
    return res.status(500).json({ success: false, error: 'Ошибка сохранения инвентаря пользователя' });
  }
});

app.post('/api/admin/user-grant', async (req, res) => {
  try {
    const body = req.body || {};
    const uid = String(body.userId || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'Не указан userId пользователя' });

    const currentInv = await getUserInventoryRecord(uid);
    const patch = {};

    if (body.setCoins !== undefined && body.setCoins !== null) {
      patch.jesterCoins = Math.max(0, Math.floor(Number(body.setCoins) || 0));
    } else if (body.addCoins !== undefined && body.addCoins !== null) {
      patch.jesterCoins = Math.max(0, currentInv.jesterCoins + Math.floor(Number(body.addCoins) || 0));
    }

    if (body.setBonusLevel !== undefined && body.setBonusLevel !== null) {
      patch.bonusLevel = Math.max(0, Math.min(100, Math.floor(Number(body.setBonusLevel) || 0)));
    } else if (body.addLevel !== undefined && body.addLevel !== null) {
      patch.bonusLevel = Math.max(0, Math.min(100, currentInv.bonusLevel + Math.floor(Number(body.addLevel) || 0)));
    }

    const framesSet = new Set(currentInv.purchasedFrames);
    if (body.grantFrameId) framesSet.add(String(body.grantFrameId).trim());
    if (body.revokeFrameId) framesSet.delete(String(body.revokeFrameId).trim());
    if (Array.isArray(body.purchasedFrames)) {
      patch.purchasedFrames = body.purchasedFrames;
    } else if (body.grantFrameId || body.revokeFrameId) {
      patch.purchasedFrames = Array.from(framesSet);
    }

    const shapesSet = new Set(currentInv.purchasedShapes);
    if (body.grantShapeId) shapesSet.add(String(body.grantShapeId).trim());
    if (body.revokeShapeId) shapesSet.delete(String(body.revokeShapeId).trim());
    if (Array.isArray(body.purchasedShapes)) {
      patch.purchasedShapes = body.purchasedShapes;
    } else if (body.grantShapeId || body.revokeShapeId) {
      patch.purchasedShapes = Array.from(shapesSet);
    }

    const updatedInv = await upsertUserInventoryRecord(uid, patch);

    let updatedCards = null;
    if (body.grantCard && typeof body.grantCard === 'object') {
      const existingUser = await findAuthUserAcrossTables({
        userId: uid,
        email: body.userHint?.email,
        publicId: body.userHint?.publicId,
      });
      const currentCards = Array.isArray(existingUser?.cards)
        ? [...existingUser.cards]
        : (Array.isArray(body.currentCards) ? [...body.currentCards] : []);

      const newCardInstance = {
        ...body.grantCard,
        uid: body.grantCard.uid || `admin_grant_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      };
      currentCards.push(newCardInstance);

      await syncUserAndProfileRecord({
        ...(existingUser || {}),
        id: uid,
        nickname: existingUser?.nickname || body.userHint?.nickname || 'Пользователь',
        email: existingUser?.email || body.userHint?.email || '',
        publicId: existingUser?.publicId || body.userHint?.publicId || generatePublicIdServer(uid),
        avatar: existingUser?.avatar || body.userHint?.avatar || '/avatars/default.png',
        banner: existingUser?.banner || body.userHint?.banner || '/banners/default.png',
        cards: currentCards,
      });
      updatedCards = currentCards;
    }

    return res.json({
      success: true,
      inventory: updatedInv,
      cards: updatedCards,
    });
  } catch (err) {
    console.error('POST /api/admin/user-grant:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка выдачи наград пользователю' });
  }
});

// --- Конфигурация цен Лавки (формы аватара и фоны профиля) ---
let shopConfigTableReady = false;
async function ensureShopConfigTable() {
  if (shopConfigTableReady) return;
  await pool.query(` CREATE TABLE IF NOT EXISTS public.shop_config ( key TEXT PRIMARY KEY, data JSONB NOT NULL DEFAULT '{}'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW() ) `);
  try {
    await pool.query(`ALTER TABLE public.shop_config ADD COLUMN IF NOT EXISTS key TEXT`);
    await pool.query(`ALTER TABLE public.shop_config ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await pool.query(`ALTER TABLE public.shop_config ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_config_key_unique ON public.shop_config (key) WHERE key IS NOT NULL`);
  } catch (e) {
    console.warn('ensureShopConfigTable alter:', e.message || e);
  }
  shopConfigTableReady = true;
}

async function readShopConfigByKeys(keysList = null) {
  await ensureShopConfigTable();
  const cfg = {};
  try {
    const query = Array.isArray(keysList) && keysList.length > 0
      ? 'SELECT key, data FROM public.shop_config WHERE key = ANY($1::text[])'
      : 'SELECT key, data FROM public.shop_config WHERE key IS NOT NULL';
    const params = Array.isArray(keysList) && keysList.length > 0 ? [keysList] : [];
    const { rows } = await pool.query(query, params);
    for (const r of rows) {
      let parsed = r.data;
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) { parsed = null; }
      }
      cfg[String(r.key)] = parsed;
    }
  } catch (err) {
    if (err && (err.code === '42703' || err.code === '42P01')) {
      console.warn('shop_config fallback due to schema mismatch:', err.message || err.code);
      return cfg;
    }
    throw err;
  }
  return cfg;
}

async function upsertShopConfigEntry(keyName, valueObj) {
  await ensureShopConfigTable();
  const payload = JSON.stringify(valueObj);
  try {
    await pool.query(
      `INSERT INTO public.shop_config (key, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [keyName, payload]
    );
  } catch (err) {
    if (err && err.code === '42P10') {
      const upd = await pool.query(
        `UPDATE public.shop_config SET data = $2::jsonb, updated_at = NOW() WHERE key = $1`,
        [keyName, payload]
      );
      if (upd.rowCount === 0) {
        await pool.query(
          `INSERT INTO public.shop_config (key, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
          [keyName, payload]
        );
      }
      return;
    }
    throw err;
  }
}

app.get('/api/shop-config', async (_req, res) => {
  try {
    const cfg = await readShopConfigByKeys(['shape_prices', 'backgrounds']);
    return res.json({
      success: true,
      shapePrices: cfg.shape_prices || null,
      backgrounds: Array.isArray(cfg.backgrounds) ? cfg.backgrounds : null,
    });
  } catch (err) {
    console.error('GET /api/shop-config:', err);
    return res.json({ success: true, shapePrices: null, backgrounds: null });
  }
});

app.put('/api/admin/shop-config', async (req, res) => {
  try {
    const body = req.body || {};

    if (body.shapePrices && typeof body.shapePrices === 'object') {
      const cleanPrices = {
        circle: 0,
        heart: Math.max(0, Math.floor(Number(body.shapePrices.heart ?? 150) || 0)),
        square: Math.max(0, Math.floor(Number(body.shapePrices.square ?? 100) || 0)),
        cat: Math.max(0, Math.floor(Number(body.shapePrices.cat ?? 200) || 0)),
      };
      await upsertShopConfigEntry('shape_prices', cleanPrices);
    }

    if (Array.isArray(body.backgrounds)) {
      await upsertShopConfigEntry('backgrounds', body.backgrounds);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('PUT /api/admin/shop-config:', err);
    return res.status(500).json({ success: false, error: 'Ошибка сохранения конфигурации Лавки' });
  }
});

// --- Конфигурация уровней и внешности титулов ---
app.get('/api/level-config', async (_req, res) => {
  try {
    const cfg = await readShopConfigByKeys(['level_settings', 'level_titles']);
    return res.json({
      success: true,
      levelSettings: cfg.level_settings || null,
      levelTitles: Array.isArray(cfg.level_titles) ? cfg.level_titles : null,
    });
  } catch (err) {
    console.error('GET /api/level-config:', err);
    return res.json({ success: true, levelSettings: null, levelTitles: null });
  }
});

app.put('/api/admin/level-config', async (req, res) => {
  try {
    const body = req.body || {};

    if (body.levelSettings && typeof body.levelSettings === 'object') {
      await upsertShopConfigEntry('level_settings', body.levelSettings);
    }

    if (Array.isArray(body.levelTitles)) {
      await upsertShopConfigEntry('level_titles', body.levelTitles);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('PUT /api/admin/level-config:', err);
    return res.status(500).json({ success: false, error: 'Ошибка сохранения настроек уровней' });
  }
});

// --- Управление администраторами (назначение и снятие роли admin) ---
const PRIMARY_OWNER_EMAIL = 'rozavetoga@gmail.com';

async function getAdminUsersConfig() {
  await ensureShopConfigTable();
  const emailsSet = new Set([PRIMARY_OWNER_EMAIL]);
  const userIdsSet = new Set();

  try {
    const { rows } = await pool.query("SELECT data FROM public.shop_config WHERE key = 'admin_users' LIMIT 1");
    if (rows[0] && rows[0].data) {
      let parsed = rows[0].data;
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch (_) { parsed = {}; }
      }
      if (Array.isArray(parsed.emails)) {
        parsed.emails.forEach((e) => {
          const clean = String(e || '').trim().toLowerCase();
          if (clean) emailsSet.add(clean);
        });
      }
      if (Array.isArray(parsed.userIds)) {
        parsed.userIds.forEach((id) => {
          const clean = String(id || '').trim();
          if (clean) userIdsSet.add(clean);
        });
      }
    }
  } catch (_) {}

  try {
    const { rows: adminRows } = await pool.query("SELECT id, email FROM public.users WHERE lower(role) = 'admin'");
    for (const r of adminRows) {
      if (r.id) userIdsSet.add(String(r.id));
      if (r.email) emailsSet.add(String(r.email).trim().toLowerCase());
    }
  } catch (_) {}

  return {
    emails: Array.from(emailsSet),
    userIds: Array.from(userIdsSet),
  };
}

async function saveAdminUsersConfig(cfg) {
  await ensureShopConfigTable();
  const emails = Array.from(new Set([
    PRIMARY_OWNER_EMAIL,
    ...(Array.isArray(cfg.emails) ? cfg.emails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean) : []),
  ]));
  const userIds = Array.from(new Set(
    Array.isArray(cfg.userIds) ? cfg.userIds.map((id) => String(id || '').trim()).filter(Boolean) : []
  ));
  await pool.query(
    `INSERT INTO public.shop_config (key, data, updated_at) VALUES ('admin_users', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
    [JSON.stringify({ emails, userIds })]
  );
  return { emails, userIds };
}

app.get('/api/admin/admins', async (_req, res) => {
  try {
    const cfg = await getAdminUsersConfig();
    return res.json({ success: true, ...cfg });
  } catch (err) {
    console.error('GET /api/admin/admins:', err);
    return res.status(500).json({ success: false, error: 'Ошибка загрузки списка администраторов' });
  }
});

app.post('/api/admin/set-role', async (req, res) => {
  try {
    const body = req.body || {};
    const targetRole = String(body.role || 'user').trim().toLowerCase() === 'admin' ? 'admin' : 'user';
    const rawUserId = String(body.userId || body.id || '').trim();
    const rawEmail = String(body.email || '').trim().toLowerCase();
    const rawQuery = String(body.query || body.nickname || body.publicId || '').trim();

    let found = null;
    if (rawUserId || rawEmail || rawQuery) {
      found = await findAuthUserAcrossTables({
        userId: rawUserId,
        email: rawEmail || (rawQuery.includes('@') ? rawQuery.toLowerCase() : ''),
        publicId: /^MC-/i.test(rawQuery) ? rawQuery : '',
        nickname: (!rawQuery.includes('@') && !/^MC-/i.test(rawQuery)) ? rawQuery : '',
        username: (!rawQuery.includes('@') && !/^MC-/i.test(rawQuery)) ? rawQuery.toLowerCase() : '',
      });
    }

    const finalUid = String((found && found.id) || rawUserId || '').trim();
    const finalEmail = String((found && found.email) || rawEmail || (rawQuery.includes('@') ? rawQuery.toLowerCase() : '')).trim().toLowerCase();

    if (!finalUid && !finalEmail) {
      return res.status(404).json({ success: false, error: 'Пользователь не найден. Укажите корректный email, ник или ID.' });
    }

    if (finalEmail === PRIMARY_OWNER_EMAIL && targetRole !== 'admin') {
      return res.status(400).json({ success: false, error: 'Нельзя снять права у главного администратора.' });
    }

    try {
      if (finalUid && finalEmail) {
        await pool.query(
          'UPDATE public.users SET role = $1 WHERE id::text = $2 OR lower(email) = $3',
          [targetRole, finalUid, finalEmail]
        );
      } else if (finalUid) {
        await pool.query('UPDATE public.users SET role = $1 WHERE id::text = $2', [targetRole, finalUid]);
      } else if (finalEmail) {
        await pool.query('UPDATE public.users SET role = $1 WHERE lower(email) = $2', [targetRole, finalEmail]);
      }
    } catch (e) {
      console.warn('POST /api/admin/set-role users update:', e.message || e);
    }

    const cfg = await getAdminUsersConfig();
    const emailsSet = new Set(cfg.emails);
    const idsSet = new Set(cfg.userIds);

    if (targetRole === 'admin') {
      if (finalEmail) emailsSet.add(finalEmail);
      if (finalUid) idsSet.add(finalUid);
    } else {
      if (finalEmail && finalEmail !== PRIMARY_OWNER_EMAIL) emailsSet.delete(finalEmail);
      if (finalUid) idsSet.delete(finalUid);
    }

    const savedCfg = await saveAdminUsersConfig({
      emails: Array.from(emailsSet),
      userIds: Array.from(idsSet),
    });

    return res.json({
      success: true,
      role: targetRole,
      userId: finalUid,
      email: finalEmail,
      nickname: found?.nickname || '',
      admins: savedCfg,
    });
  } catch (err) {
    console.error('POST /api/admin/set-role:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка изменения роли пользователя' });
  }
});

// ============================================================================
// ПРОКСИ-ШЛЮЗ ДЛЯ ОБРАЩЕНИЯ К ТАБЛИЦАМ SUPABASE ЧЕРЕЗ БЭКЕНД
// ============================================================================
const SUPABASE_GATEWAY_URL = String(
  process.env.SUPABASE_URL || 'https://frxftmxdmjttldtrplmh.supabase.co'
).replace(/\/+$/, '');
const SUPABASE_GATEWAY_KEY = String(
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZyeGZ0bXhkbWp0dGxkdHJwbG1oIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQwNTI0NjksImV4cCI6MjEwOTYyODQ2OX0.bPTHLP1_rETAwjlrlDEX9eX-vyqxfuDAqWy1H1UcTVA'
).trim();

const ALLOWED_SUPABASE_TABLES = new Set([
  'profiles',
  'users',
  'user_coins',
  'user_gifts',
  'user_bookmarks',
  'avatar_frames',
  'profile_achievements',
  'profile_badges',
  'gift_items',
  'cards',
  'mangas',
  'chapters',
  'friend_requests',
  'friends',
  'messages',
  'shop_banner',
  'jester_stage_animations',
  'manga_comments',
]);

function buildPostgrestFilterString(filters) {
  if (!Array.isArray(filters) || filters.length === 0) return '';
  const parts = [];
  for (const flt of filters) {
    if (!flt || !flt.col) continue;
    const col = String(flt.col).replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!col) continue;
    const op = String(flt.op || 'eq').toLowerCase();
    const val = flt.val;

    if (op === 'eq') {
      parts.push(`${col}=eq.${encodeURIComponent(String(val ?? ''))}`);
    } else if (op === 'is') {
      const normIs = val === null || val === undefined ? 'null' : String(val);
      parts.push(`${col}=is.${encodeURIComponent(normIs)}`);
    } else if (op === 'gt') {
      parts.push(`${col}=gt.${encodeURIComponent(String(val ?? ''))}`);
    } else if (op === 'like') {
      parts.push(`${col}=like.${encodeURIComponent(String(val ?? ''))}`);
    } else if (op === 'or' && typeof val === 'string' && val.trim()) {
      parts.push(`or=${encodeURIComponent(val.trim())}`);
    }
  }
  return parts.join('&');
}

app.post('/api/db/query', async (req, res) => {
  try {
    const body = req.body || {};
    const table = String(body.table || '').trim();
    const action = String(body.action || 'select').trim().toLowerCase();

    if (!ALLOWED_SUPABASE_TABLES.has(table)) {
      return res.status(403).json({ data: null, error: { message: 'Table access not allowed' } });
    }
    if (!SUPABASE_GATEWAY_URL || !SUPABASE_GATEWAY_KEY) {
      return res.status(500).json({ data: null, error: { message: 'Supabase credentials not configured on backend' } });
    }

    const queryParts = [];
    if (body.select && typeof body.select === 'string') {
      queryParts.push(`select=${encodeURIComponent(body.select.trim())}`);
    }
    const filterStr = buildPostgrestFilterString(body.filters);
    if (filterStr) queryParts.push(filterStr);

    if (body.order && body.order.col) {
      const ordCol = String(body.order.col).replace(/[^a-zA-Z0-9_.-]/g, '');
      const dir = body.order.ascending === false ? 'desc' : 'asc';
      if (ordCol) queryParts.push(`order=${encodeURIComponent(`${ordCol}.${dir}`)}`);
    }
    if (body.limit !== undefined && body.limit !== null) {
      const lim = Math.max(1, Math.min(500, Number(body.limit) || 100));
      queryParts.push(`limit=${lim}`);
    }

    const qs = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
    const endpoint = `${SUPABASE_GATEWAY_URL}/rest/v1/${encodeURIComponent(table)}${qs}`;

    let httpMethod = 'GET';
    let requestBody = undefined;
    const preferTokens = [];

    if (action === 'select') {
      httpMethod = 'GET';
      if (body.single || body.maybeSingle) {
        preferTokens.push('return=representation');
      }
    } else if (action === 'insert') {
      httpMethod = 'POST';
      requestBody = JSON.stringify(body.payload ?? {});
      if (body.select) preferTokens.push('return=representation');
    } else if (action === 'update') {
      httpMethod = 'PATCH';
      requestBody = JSON.stringify(body.payload ?? {});
      if (body.select) preferTokens.push('return=representation');
    } else if (action === 'upsert') {
      httpMethod = 'POST';
      requestBody = JSON.stringify(body.payload ?? {});
      preferTokens.push('resolution=merge-duplicates');
      if (body.select) preferTokens.push('return=representation');
    } else if (action === 'delete') {
      httpMethod = 'DELETE';
      if (body.select) preferTokens.push('return=representation');
    } else {
      return res.status(400).json({ data: null, error: { message: 'Unsupported action' } });
    }

    const headers = {
      'apikey': SUPABASE_GATEWAY_KEY,
      'Authorization': `Bearer ${SUPABASE_GATEWAY_KEY}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };
    if (preferTokens.length > 0) {
      headers['Prefer'] = preferTokens.join(',');
    }
    if (body.single) {
      headers['Accept'] = 'application/vnd.pgrst.object+json';
    }

    const upstream = await fetch(endpoint, {
      method: httpMethod,
      headers,
      body: requestBody,
    });

    const rawText = await upstream.text();
    let parsedJson = null;
    try {
      parsedJson = rawText ? JSON.parse(rawText) : null;
    } catch (_) {
      parsedJson = rawText;
    }

    if (!upstream.ok) {
      if (body.maybeSingle && upstream.status === 406) {
        return res.json({ data: null, error: null });
      }
      const errObj =
        parsedJson && typeof parsedJson === 'object'
          ? parsedJson
          : { message: String(parsedJson || `HTTP ${upstream.status}`), code: String(upstream.status) };
      return res.json({ data: null, error: errObj });
    }

    if (table === 'mangas' && action === 'select' && Array.isArray(parsedJson) && parsedJson.length > 0) {
      try {
        const cntRes = await pool.query('SELECT manga_id::text AS mid, COUNT(*)::int AS cnt FROM public.chapters GROUP BY manga_id::text');
        const countMap = new Map(cntRes.rows.map((r) => [String(r.mid), Number(r.cnt || 0)]));
        const mismatched = [];
        for (const row of parsedJson) {
          if (!row || !row.id) continue;
          const mid = String(row.id);
          const realCnt = countMap.get(mid) || 0;
          if (Number(row.chapters_count || 0) !== realCnt) {
            row.chapters_count = realCnt;
            mismatched.push({ id: mid, cnt: realCnt });
          }
        }
        if (mismatched.length > 0) {
          setImmediate(() => {
            Promise.allSettled(
              mismatched.slice(0, 80).map((it) =>
                pool.query('UPDATE public.mangas SET chapters_count = $2 WHERE id::text = $1', [it.id, it.cnt])
              )
            ).catch(() => {});
          });
        }
      } catch (_) {}
    }

    if (body.maybeSingle && Array.isArray(parsedJson)) {
      return res.json({ data: parsedJson[0] || null, error: null });
    }

    return res.json({ data: parsedJson, error: null });
  } catch (err) {
    console.error('POST /api/db/query:', err);
    return res.json({
      data: null,
      error: { message: err.message || 'Backend database gateway error' },
    });
  }
});

// ============================================================================
// ИМПОРТ ГЛАВЫ ИЛИ ВСЕГО ТАЙТЛА (АВТО-СВЕРКА С БД И ДОКАЧКА НЕДОСТАЮЩИХ ГЛАВ)
// ============================================================================
function looksLikeMangaTitleUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const lowerPath = u.pathname.replace(/\/+$/, '').toLowerCase();
    const qs = u.search.toLowerCase();

    // Если в URL явно есть признаки конкретной главы — обрабатываем как одиночную главу
    if (
      /\/(?:chapter|chapters|ch|glava|read|reader|episode|ep)[\/_-]?[^/]+/i.test(lowerPath) ||
      /\/v\d+\/c\d+/i.test(lowerPath) ||
      /\/c\d+(?:[.-]\d+)?$/i.test(lowerPath) ||
      /(?:^|[?&])(?:chapter|ch|glava|episode)=/i.test(qs)
    ) {
      return false;
    }

    // Признаки ссылки на страницу самого тайтла (/manga/<slug>, /title/<slug>, /comics/<slug> и т.д.)
    return /^\/(?:manga|title|titles|comics|comic|manhwa|manhua|book|series|work|ru)\/[^/]+$/i.test(lowerPath);
  } catch (_) {
    return false;
  }
}

app.post('/api/import-chapter', async (req, res) => {
  try {
    const targetUrl = String(req.body?.url || '').trim();
    if (!targetUrl) {
      return res.status(400).json({ success: false, error: 'Не указан url главы или тайтла' });
    }

    // Если в строку «добавить главу» вставили ссылку на ТАЙТЛ — отправляем его в mcity-uploader
    // на автоматический поиск глав, сверку с БД и фоновую докачку всех недостающих глав ботами #4-#6
    if (looksLikeMangaTitleUrl(targetUrl) && UPLOAD_WORKER_URL) {
      const workerHeaders = { 'Content-Type': 'application/json' };
      if (WORKER_SECRET) workerHeaders['X-Worker-Secret'] = WORKER_SECRET;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 75000);
      let workerRes;
      try {
        workerRes = await fetch(`${UPLOAD_WORKER_URL}/api/manga-hub/downloads/enqueue`, {
          method: 'POST',
          headers: workerHeaders,
          body: JSON.stringify({
            sourceUrl: targetUrl,
            url: targetUrl,
            mangaId: req.body?.mangaId || req.body?.manga_id || '',
            autoSync: true,
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const enqueueData = await workerRes.json().catch(() => null);
      if (!workerRes.ok || !enqueueData || !enqueueData.success) {
        return res.status(workerRes.status || 502).json({
          success: false,
          error: enqueueData?.error || `Ошибка постановки тайтла в авто-докачку (HTTP ${workerRes.status})`,
        });
      }

      const job = Array.isArray(enqueueData.jobs) ? enqueueData.jobs[0] : null;
      const manga = Array.isArray(enqueueData.mangas) ? enqueueData.mangas[0] : null;
      const titleLabel = manga?.title || job?.title || targetUrl;
      console.log(`[Import-Chapter -> Title Sync] Тайтл «${titleLabel}» (${targetUrl}) поставлен в очередь докачки недостающих глав (job=${job?.id || 'none'})`);

      return res.json({
        success: true,
        mode: 'title-auto-sync',
        queued: true,
        manga,
        job,
        pages: [],
        message: `Тайтл «${titleLabel}» поставлен в авто-докачку недостающих глав. Боты #4–#6 сверят главы с БД и загрузят отсутствующие в фоне.`,
      });
    }

    if (!BROWSER_PROXY_URL) {
      return res.status(503).json({
        success: false,
        error: 'BROWSER_PROXY_URL не задан в переменных окружения сервера',
      });
    }

    const headers = { 'Content-Type': 'application/json' };
    if (BROWSER_PROXY_SECRET) headers['X-Proxy-Secret'] = BROWSER_PROXY_SECRET;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 75000);
    let proxyRes;
    try {
      proxyRes = await fetch(`${BROWSER_PROXY_URL}/api/import-chapter`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url: targetUrl }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const data = await proxyRes.json().catch(() => null);
    if (!proxyRes.ok || !data) {
      return res.status(proxyRes.status || 502).json({
        success: false,
        error: data?.error || `Ошибка прокси-контейнера (HTTP ${proxyRes.status})`,
      });
    }
    return res.json(data);
  } catch (err) {
    console.error('POST /api/import-chapter:', err.message || err);
    return res.status(500).json({
      success: false,
      error: err.name === 'AbortError'
        ? 'Превышено время ожидания (75с)'
        : (err.message || 'Ошибка связи с сервером импорта'),
    });
  }
});

// ============================================================================
// ПРОЗРАЧНОЕ ПЕРЕНАПРАВЛЕНИЕ ВСЕХ ЗАГРУЗОК И ОЧЕРЕДЕЙ НА СЕРВЕР 2 (UPLOAD WORKER)
// ============================================================================
// --- Обращения пользователей к модерации из читалки ---
let moderationReportsTableInit = null;
async function ensureModerationReportsTable() {
  if (!moderationReportsTableInit) {
    moderationReportsTableInit = pool.query(`
      CREATE TABLE IF NOT EXISTS public.moderation_reports (
        id TEXT PRIMARY KEY,
        manga_id TEXT NOT NULL,
        manga_title TEXT NOT NULL DEFAULT '',
        chapter_number INTEGER NOT NULL DEFAULT 1,
        chapter_title TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        user_id TEXT DEFAULT '',
        user_nickname TEXT DEFAULT 'Гость',
        status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS moderation_reports_created_idx ON public.moderation_reports(created_at DESC);
    `).catch((err) => { moderationReportsTableInit = null; throw err; });
  }
  await moderationReportsTableInit;
}

app.get('/api/moderation-reports', async (_req, res) => {
  try {
    await ensureModerationReportsTable();
    const q = await pool.query(`SELECT * FROM public.moderation_reports ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 200`);
    return res.json({ success: true, reports: q.rows });
  } catch (err) {
    console.error('GET /api/moderation-reports:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка загрузки обращений' });
  }
});

app.post('/api/moderation-reports', async (req, res) => {
  try {
    await ensureModerationReportsTable();
    const body = req.body || {};
    const mangaId = String(body.mangaId || body.manga_id || '').trim();
    const mangaTitle = String(body.mangaTitle || body.manga_title || '').trim().slice(0, 200);
    const chapterNumber = Math.max(0, Number(body.chapterNumber ?? body.chapter_number ?? 1) || 1);
    const chapterTitle = String(body.chapterTitle || body.chapter_title || `Глава ${chapterNumber}`).trim().slice(0, 160);
    const message = String(body.message || '').trim().slice(0, 100);
    const userId = String(body.userId || body.user_id || '').trim().slice(0, 120);
    const userNickname = String(body.userNickname || body.user_nickname || 'Гость').trim().slice(0, 80);

    if (!mangaId) return res.status(400).json({ success: false, error: 'Не указан тайтл' });
    if (!message) return res.status(400).json({ success: false, error: 'Введите текст сообщения' });

    const id = 'rep_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const ins = await pool.query(
      `INSERT INTO public.moderation_reports (id, manga_id, manga_title, chapter_number, chapter_title, message, user_id, user_nickname, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open')
       RETURNING *`,
      [id, mangaId, mangaTitle, chapterNumber, chapterTitle, message, userId, userNickname]
    );
    return res.json({ success: true, report: ins.rows[0] });
  } catch (err) {
    console.error('POST /api/moderation-reports:', err);
    return res.status(500).json({ success: false, error: err.message || 'Ошибка отправки обращения' });
  }
});

app.patch('/api/moderation-reports/:id', async (req, res) => {
  try {
    await ensureModerationReportsTable();
    const id = String(req.params.id || '').trim();
    const status = String(req.body?.status || 'resolved').trim() === 'open' ? 'open' : 'resolved';
    const upd = await pool.query('UPDATE public.moderation_reports SET status = $2 WHERE id = $1 RETURNING *', [id, status]);
    return res.json({ success: true, report: upd.rows[0] || null });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Ошибка обновления статуса' });
  }
});

app.delete('/api/moderation-reports/:id', async (req, res) => {
  try {
    await ensureModerationReportsTable();
    const id = String(req.params.id || '').trim();
    await pool.query('DELETE FROM public.moderation_reports WHERE id = $1', [id]);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message || 'Ошибка удаления обращения' });
  }
});

app.all('/api/manga-hub', forwardToUploadWorker);
app.all('/api/manga-hub/*', forwardToUploadWorker);
app.all('/api/admin/vk-import', forwardToUploadWorker);
app.all('/api/admin/vk-import/*', forwardToUploadWorker);
app.all('/api/admin/yamiko-import', forwardToUploadWorker);
app.all('/api/admin/yamiko-import/*', forwardToUploadWorker);
app.post('/api/admin/cleanup-non-russian', forwardToUploadWorker);

// Поддержание Сервера 2 в активном состоянии (пинг /health каждые 10 минут для Render Free)
if (UPLOAD_WORKER_URL) {
  const keepAliveTimer = setInterval(() => {
    fetch(`${UPLOAD_WORKER_URL}/health`, { method: 'GET' }).catch(() => {});
  }, 10 * 60 * 1000);
  if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();
}

// --- JSON 404 для всех неизвестных /api/* маршрутов ---
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// --- Глобальный обработчик ошибок в JSON ---
app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`[Server 1 Main] Listening on port ${PORT} | TG bots: ${TG_ACTIVE_BOTS.length} | Worker: ${UPLOAD_WORKER_URL || 'not configured'} | BrowserProxy: ${BROWSER_PROXY_URL || 'not configured'}`);
});
