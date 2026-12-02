# MCity — Сервер 1 (Основной бэкенд сайта)

Отвечает за сайт, пользователей, профили, карты, Алтарь Шута, Лавку, чат, шлюз Supabase и раздачу картинок (`/api/proxy-image` с поддержкой 4 ботов).
Все тяжёлые загрузки (`/api/upload-page`, `/api/upload-animation`, `/api/manga-hub/*`, VK/Yamiko импорт) прозрачно перенаправляются на **Сервер 2**.

## Переменные окружения на Render (Сервер 1)
- `DATABASE_URL` — строка подключения PostgreSQL (Supabase)
- `UPLOAD_WORKER_URL` — адрес Сервера 2 (например, `https://mcity-uploader.onrender.com`)
- `WORKER_SECRET` — секретный ключ (такой же, как на Сервере 2)
- `TELEGRAM_BOT_TOKEN` — токен Бота №1 (основной)
- `TELEGRAM_BOT_TOKEN_2` — токен Бота №2
- `TELEGRAM_BOT_TOKEN_3` — токен Бота №3
- `TELEGRAM_BOT_TOKEN_4` — токен Бота №4
- `TELEGRAM_STORAGE_CHAT_ID` — ID канала-хранилища (резерв)
- `BREVO_API_KEY`, `BREVO_SENDER_EMAIL` — для сброса пароля (как и раньше)
