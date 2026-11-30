require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : undefined,
});

const TG_BOT_TOKEN = String(
  process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || ''
).trim();
const TG_STORAGE_CHAT_ID = String(
  process.env.TELEGRAM_STORAGE_CHAT_ID || process.env.TELEGRAM_CHAT_ID || process.env.CHAT_ID || ''
).trim();

const SUPABASE_GATEWAY_URL = String(
  process.env.SUPABASE_URL || 'https://frxftmxdmjttldtrplmh.supabase.co'
).replace(/\/+$/, '');
const SUPABASE_GATEWAY_KEY = String(
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZyeGZ0bXhkbWp0dGxkdHJwbG1oIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQwNTI0NjksImV4cCI6MjEwOTYyODQ2OX0.bPTHLP1_rETAwjlrlDEX9eX-vyqxfuDAqWy1H1UcTVA'
).trim();

const tgMediaDir = path.join(__dirname, 'uploads', 'tg-media');
fs.mkdirSync(tgMediaDir, { recursive: true });

// Задержки (в мс), чтобы не перегружать yamiko.me
const DELAY_BETWEEN_CHAPTERS_MS = Number(process.env.YAMIKO_CHAPTER_DELAY_MS || 1800);
const DELAY_BETWEEN_PAGES_MS = Number(process.env.YAMIKO_PAGE_DELAY_MS || 450);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (baseMs) => sleep(baseMs + Math.floor(Math.random() * 450));

function toAbsUrl(baseUrl, raw) {
  if (!raw) return '';
  const cleaned = String(raw).trim().replace(/&amp;/g, '&');
  if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('blob:')) return '';
  try {
    return new URL(cleaned, baseUrl).href;
  } catch {
    return '';
  }
}

/**
 * Жёсткая нормализация названия манги для поиска дублей
 */
function normalizeMangaTitleKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Жёсткая нормализация названия главы для поиска дублей
 */
function normalizeChapterTitleKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\b(?:глава|главы|гл\.?|chapter|ch\.?|том|vol\.?)\b/gi, ' ')
    .replace(/[^a-zа-я0-9.]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseChapterNumberFromText(text) {
  const m = String(text || '').match(/(?:глав[аые]?|гл\.?|ch(?:apter)?)\s*[#№:.-]?\s*(\d+(?:[.,]\d+)?)/i);
  if (m) {
    const val = parseFloat(m[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  const fallback = String(text || '').match(/(?:^|\s|#|№)(\d+(?:[.,]\d+)?)(?:\s|$|:|-)/);
  if (fallback) {
    const val = parseFloat(fallback[1].replace(',', '.'));
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

function buildPagesSignature(pages) {
  const arr = Array.isArray(pages) ? pages.filter(Boolean) : [];
  if (!arr.length) return '';
  const first = String(arr[0]).split('?')[0];
  const last = String(arr[arr.length - 1]).split('?')[0];
  return `${arr.length}:${first}:${last}`;
}

async function fetchText(url, referer = 'https://yamiko.me/') {
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
      'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      'Referer': referer,
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} при запросе ${url}`);
  }
  return res.text();
}

async function uploadBufferToTelegram(buffer, fileName, mimeType) {
  if (!TG_BOT_TOKEN || !TG_STORAGE_CHAT_ID) return null;

  const form = new FormData();
  form.append('chat_id', TG_STORAGE_CHAT_ID);
  const blob = new Blob([buffer], { type: mimeType || 'image/jpeg' });
  form.append('photo', blob, fileName || 'page.jpg');

  const tgRes = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto`, {
    method: 'POST',
    body: form,
  });
  const tgJson = await tgRes.json().catch(() => null);
  if (!tgRes.ok || !tgJson || !tgJson.ok || !tgJson.result) {
    throw new Error((tgJson && tgJson.description) || 'Telegram sendPhoto error');
  }

  const photos = tgJson.result.photo;
  return Array.isArray(photos) && photos.length > 0 ? photos[photos.length - 1].file_id : null;
}

async function mirrorImage(imageUrl, fileTag, referer = 'https://yamiko.me/') {
  if (!imageUrl) return '';
  if (imageUrl.startsWith('/api/proxy-image') || imageUrl.startsWith('/uploads/')) {
    return imageUrl;
  }

  const res = await fetch(imageUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Referer': referer,
      'Accept': 'image/webp,image/png,image/jpeg,image/*,*/*',
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} при скачивании картинки ${imageUrl}`);
  }

  const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) {
    throw new Error(`Пустой файл изображения ${imageUrl}`);
  }

  const ext =
    mimeType === 'image/png' ? 'png' :
    mimeType === 'image/webp' ? 'webp' :
    mimeType === 'image/gif' ? 'gif' : 'jpg';

  const safeName = `${String(fileTag || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_')}.${ext}`;

  if (TG_BOT_TOKEN && TG_STORAGE_CHAT_ID) {
    const fileId = await uploadBufferToTelegram(buffer, safeName, mimeType);
    if (fileId) {
      return `/api/proxy-image?file_id=${encodeURIComponent(fileId)}`;
    }
  }

  const diskName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safeName}`;
  await fs.promises.writeFile(path.join(tgMediaDir, diskName), buffer);
  return `/uploads/tg-media/${diskName}`;
}

/**
 * Парсинг страницы манги на yamiko.me: метаданные + ссылки на главы
 */
async function parseMangaPage(mangaUrl) {
  const html = await fetchText(mangaUrl, 'https://yamiko.me/catalog');
  const $ = cheerio.load(html);

  const title =
    $('h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    'Без названия';

  const description =
    $('[class*="description"], [class*="synopsis"], [itemprop="description"]')
      .first()
      .text()
      .trim() ||
    $('meta[property="og:description"]').attr('content')?.trim() ||
    '';

  const coverRaw =
    $('meta[property="og:image"]').attr('content') ||
    $('[class*="cover"] img, [class*="poster"] img, main img').first().attr('data-src') ||
    $('[class*="cover"] img, [class*="poster"] img, main img').first().attr('src');
  const coverUrl = toAbsUrl(mangaUrl, coverRaw);

  const author =
    $('[class*="author"], [itemprop="author"]').first().text().trim() || 'Yamiko';

  const tags = [];
  $('[class*="genre"] a, [class*="tag"] a, a[href*="/genre"], a[href*="/tag"]').each((_, el) => {
    const t = $(el).text().trim().replace(/^#/, '');
    if (t && t.length <= 32 && !tags.includes(t)) {
      tags.push(t);
    }
  });

  const chaptersByKey = new Map();
  $('a[href*="/chapter/"]').each((_, el) => {
    const href = $(el).attr('href');
    const absUrl = toAbsUrl(mangaUrl, href);
    if (!absUrl || !absUrl.includes('/chapter/')) return;

    const label = $(el).text().trim().replace(/\s+/g, ' ');
    const num = parseChapterNumberFromText(label) ?? parseChapterNumberFromText(absUrl);
    const normTitle = normalizeChapterTitleKey(label);
    const dedupKey = num !== null ? `num:${num}` : `title:${normTitle || absUrl}`;

    if (!chaptersByKey.has(dedupKey)) {
      chaptersByKey.set(dedupKey, {
        url: absUrl,
        num,
        normTitle,
        title: label || (num !== null ? `Глава ${num}` : 'Глава'),
      });
    }
  });

  const chapters = Array.from(chaptersByKey.values()).sort((a, b) => {
    if (a.num !== null && b.num !== null && a.num !== b.num) return a.num - b.num;
    return 0;
  });

  const slugPart = new URL(mangaUrl).pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const candidateId = `ym_${slugPart || crypto.createHash('md5').update(mangaUrl).digest('hex').slice(0, 10)}`;

  return {
    manga: {
      candidateId,
      title,
      normTitle: normalizeMangaTitleKey(title),
      author,
      coverRaw: coverUrl,
      description,
      tags: tags.length > 0 ? tags : ['Yamiko'],
      sourceUrl: mangaUrl,
    },
    chapters,
  };
}

/**
 * Парсинг страниц конкретной главы на yamiko.me
 */
async function parseChapterImages(chapterUrl) {
  const html = await fetchText(chapterUrl, chapterUrl);
  const $ = cheerio.load(html);

  const images = [];
  const seen = new Set();

  const pushImg = (raw) => {
    const abs = toAbsUrl(chapterUrl, raw);
    if (!abs || seen.has(abs)) return;
    const lower = abs.toLowerCase();
    if (
      lower.includes('avatar') ||
      lower.includes('logo') ||
      lower.includes('icon') ||
      lower.includes('banner') ||
      lower.includes('emoji') ||
      lower.endsWith('.svg')
    ) {
      return;
    }
    seen.add(abs);
    images.push(abs);
  };

  $('img').each((_, el) => {
    const cand =
      $(el).attr('data-src') ||
      $(el).attr('data-original') ||
      $(el).attr('data-lazy-src') ||
      $(el).attr('src');
    if (cand && /\.(jpe?g|png|webp)(\?|$)/i.test(cand)) {
      pushImg(cand);
    }
  });

  if (images.length === 0) {
    const jsonMatches = html.match(/https?:\/\/[^"'\\\s]+\.(?:jpe?g|png|webp)(?:\?[^"'\\\s]*)?/gi) || [];
    for (const u of jsonMatches) {
      if (!/cover|poster|avatar|logo|icon/i.test(u)) {
        pushImg(u);
      }
    }
  }

  return images;
}

async function syncToSupabaseRest(table, rows) {
  if (!SUPABASE_GATEWAY_URL || !SUPABASE_GATEWAY_KEY || !rows.length) return;
  try {
    await fetch(`${SUPABASE_GATEWAY_URL}/rest/v1/${table}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_GATEWAY_KEY,
        Authorization: `Bearer ${SUPABASE_GATEWAY_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates',
      },
      body: JSON.stringify(rows),
    });
  } catch (err) {
    console.warn(`[Supabase sync ${table}]:`, err.message || err);
  }
}

/**
 * Жёсткий поиск уже существующего тайтла в БД (по ID или нормализованному названию)
 */
async function resolveCanonicalManga(parsedManga, chaptersCount) {
  const { rows: allMangas } = await pool.query(
    'SELECT id, title, cover, author, description, tags, chapters_count FROM public.mangas'
  );

  const byId = new Map();
  const byNormTitle = new Map();

  for (const row of allMangas) {
    if (row.id) byId.set(String(row.id), row);
    const norm = normalizeMangaTitleKey(row.title);
    if (norm && !byNormTitle.has(norm)) {
      byNormTitle.set(norm, row);
    }
  }

  const existing =
    byId.get(parsedManga.candidateId) ||
    (parsedManga.normTitle ? byNormTitle.get(parsedManga.normTitle) : null) ||
    null;

  if (existing) {
    console.log(`Тайтл уже существует в БД: "${existing.title}" (ID: ${existing.id}) — дубль тайтла не создаётся`);
    return {
      mangaId: String(existing.id),
      existingRow: existing,
      isDuplicateManga: true,
    };
  }

  let coverUrl = '';
  if (parsedManga.coverRaw) {
    try {
      coverUrl = await mirrorImage(parsedManga.coverRaw, `${parsedManga.candidateId}_cover`, parsedManga.sourceUrl);
    } catch (err) {
      console.warn(`Не удалось пересохранить обложку, оставляю исходный URL: ${err.message}`);
      coverUrl = parsedManga.coverRaw;
    }
  }

  const mangaRow = {
    id: parsedManga.candidateId,
    title: parsedManga.title,
    author: parsedManga.author,
    cover: coverUrl,
    description: parsedManga.description,
    is_hidden: false,
    tags: parsedManga.tags,
    chapters_count: chaptersCount,
  };

  await pool.query(
    `INSERT INTO public.mangas (id, title, author, cover, description, is_hidden, tags, chapters_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (id) DO NOTHING`,
    [
      mangaRow.id,
      mangaRow.title,
      mangaRow.author,
      mangaRow.cover,
      mangaRow.description,
      mangaRow.is_hidden,
      JSON.stringify(mangaRow.tags),
      mangaRow.chapters_count,
    ]
  );

  await syncToSupabaseRest('mangas', [mangaRow]);
  console.log(`Новый тайтл добавлен в БД: "${mangaRow.title}" (ID: ${mangaRow.id})`);

  return {
    mangaId: mangaRow.id,
    existingRow: mangaRow,
    isDuplicateManga: false,
  };
}

/**
 * Загрузка индексов существующих глав тайтла для жёсткой проверки на дубликаты
 */
async function loadExistingChapterIndexes(mangaId) {
  const { rows } = await pool.query(
    'SELECT chapter_number, title, pages FROM public.chapters WHERE manga_id = $1',
    [String(mangaId)]
  );

  const existingNumbers = new Set();
  const existingNormTitles = new Set();
  const existingPageSigs = new Set();
  let maxSeq = 0;

  for (const row of rows) {
    const seq = Number(row.chapter_number);
    if (Number.isFinite(seq)) {
      existingNumbers.add(seq);
      if (seq > maxSeq) maxSeq = seq;
    }

    const normTitle = normalizeChapterTitleKey(row.title);
    if (normTitle) {
      existingNormTitles.add(normTitle);
    }

    const parsedNumFromTitle = parseChapterNumberFromText(row.title);
    if (parsedNumFromTitle !== null) {
      existingNumbers.add(parsedNumFromTitle);
    }

    let pagesArr = row.pages;
    if (typeof pagesArr === 'string') {
      try { pagesArr = JSON.parse(pagesArr); } catch { pagesArr = []; }
    }
    const sig = buildPagesSignature(pagesArr);
    if (sig) {
      existingPageSigs.add(sig);
    }
  }

  return {
    existingNumbers,
    existingNormTitles,
    existingPageSigs,
    maxSeq,
  };
}

async function mirrorYamikoManga(mangaUrl, maxChapters = Infinity, processedMangaIdsInRun = new Set()) {
  console.log(`Парсинг тайтла: ${mangaUrl}`);
  const { manga, chapters } = await parseMangaPage(mangaUrl);

  const { mangaId } = await resolveCanonicalManga(manga, chapters.length);

  if (processedMangaIdsInRun.has(mangaId)) {
    console.warn(`Пропуск тайтла "${manga.title}" (${mangaId}): уже обработан в текущем запуске.`);
    return;
  }
  processedMangaIdsInRun.add(mangaId);

  const idx = await loadExistingChapterIndexes(mangaId);
  const seenInRunKeys = new Set();
  let savedCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < chapters.length; i++) {
    if (savedCount >= maxChapters) break;
    const ch = chapters[i];

    const normTitle = ch.normTitle || normalizeChapterTitleKey(ch.title);
    const numKey = ch.num !== null && Number.isFinite(ch.num) ? `num:${ch.num}` : null;
    const titleKey = normTitle ? `title:${normTitle}` : null;

    const dupInRun =
      (numKey && seenInRunKeys.has(numKey)) ||
      (titleKey && seenInRunKeys.has(titleKey));

    const dupInDb =
      (ch.num !== null && idx.existingNumbers.has(Number(ch.num))) ||
      (normTitle && idx.existingNormTitles.has(normTitle));

    if (dupInRun || dupInDb) {
      skippedCount += 1;
      console.log(`Пропуск дубля главы: "${ch.title}"`);
      continue;
    }

    if (numKey) seenInRunKeys.add(numKey);
    if (titleKey) seenInRunKeys.add(titleKey);

    await jitter(DELAY_BETWEEN_CHAPTERS_MS);

    try {
      console.log(`Загрузка главы: ${ch.title} (${ch.url})`);
      const rawPages = await parseChapterImages(ch.url);
      if (!rawPages.length) {
        console.warn(`Страницы не найдены для "${ch.title}"`);
        continue;
      }

      const rawSig = buildPagesSignature(rawPages);
      if (rawSig && idx.existingPageSigs.has(rawSig)) {
        skippedCount += 1;
        console.log(`Пропуск дубля главы по совпадению страниц: "${ch.title}"`);
        continue;
      }

      const storedPages = [];
      for (let p = 0; p < rawPages.length; p++) {
        const pageTag = `${mangaId}_ch${ch.num ?? i + 1}_p${p + 1}`;
        const savedPageUrl = await mirrorImage(rawPages[p], pageTag, ch.url);
        if (savedPageUrl) {
          storedPages.push(savedPageUrl);
        }
        await sleep(DELAY_BETWEEN_PAGES_MS);
      }

      if (!storedPages.length) {
        console.warn(`Не удалось сохранить ни одной страницы для "${ch.title}"`);
        continue;
      }

      const storedSig = buildPagesSignature(storedPages);
      if (storedSig && idx.existingPageSigs.has(storedSig)) {
        skippedCount += 1;
        console.log(`Пропуск дубля сохранённой главы: "${ch.title}"`);
        continue;
      }

      // Выбираем уникальный номер главы без перезаписи чужих/существующих глав
      let chapterSeq;
      if (ch.num !== null && Number.isFinite(ch.num) && !idx.existingNumbers.has(Number(ch.num))) {
        chapterSeq = Number(ch.num);
      } else {
        idx.maxSeq += 1;
        while (idx.existingNumbers.has(idx.maxSeq)) {
          idx.maxSeq += 1;
        }
        chapterSeq = idx.maxSeq;
      }

      await pool.query(
        `INSERT INTO public.chapters (manga_id, chapter_number, title, pages, source_library)
         VALUES ($1, $2, $3, $4::jsonb, 'Yamiko')
         ON CONFLICT (manga_id, chapter_number) DO NOTHING`,
        [mangaId, chapterSeq, ch.title, JSON.stringify(storedPages)]
      );

      await syncToSupabaseRest('chapters', [
        {
          manga_id: mangaId,
          chapter_number: chapterSeq,
          title: ch.title,
          pages: storedPages,
          source_library: 'Yamiko',
        },
      ]);

      idx.existingNumbers.add(chapterSeq);
      if (ch.num !== null) idx.existingNumbers.add(Number(ch.num));
      if (normTitle) idx.existingNormTitles.add(normTitle);
      if (rawSig) idx.existingPageSigs.add(rawSig);
      if (storedSig) idx.existingPageSigs.add(storedSig);
      if (chapterSeq > idx.maxSeq) idx.maxSeq = chapterSeq;

      savedCount += 1;
      console.log(`Сохранена новая глава "${ch.title}" (#${chapterSeq}) — страниц: ${storedPages.length}`);
    } catch (err) {
      console.error(`Ошибка при обработке главы "${ch.title}":`, err.message);
    }
  }

  await pool
    .query(
      'UPDATE public.mangas SET chapters_count = (SELECT COUNT(*)::int FROM public.chapters WHERE manga_id = $1) WHERE id = $1',
      [mangaId]
    )
    .catch(() => {});

  console.log(`Готово для "${manga.title}": добавлено новых глав: ${savedCount}, пропущено дублей: ${skippedCount}`);
}

async function main() {
  const args = process.argv.slice(2);
  const urls = args.filter((a) => a.startsWith('http'));
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const maxChapters = limitArg ? Math.max(1, Number(limitArg.split('=')[1]) || 10) : Infinity;

  if (!urls.length) {
    console.error('Пример запуска: node mirror-yamiko.js https://yamiko.me/manga/НАЗВАНИЕ --limit=5');
    process.exit(1);
  }

  const processedMangaIdsInRun = new Set();
  for (const mangaUrl of urls) {
    await mirrorYamikoManga(mangaUrl, maxChapters, processedMangaIdsInRun);
    await jitter(DELAY_BETWEEN_CHAPTERS_MS);
  }
}

main()
  .catch((err) => {
    console.error('Критическая ошибка:', err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());