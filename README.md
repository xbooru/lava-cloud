# Lava Cloud

Репозиторий: <https://github.com/xbooru/lava-cloud>

Серверное ядро Lava на **TypeScript API** + устанавливаемый **PWA-клиент**: аккаунты, личные заметки с поиском, загрузка фото и видео с телефона, просмотр и удаление файлов.

Это самостоятельный учебно-рабочий MVP, а не копия локального ядра Lava. Сервер — источник правды; телефон/браузер — тонкий клиент.

## Стек

- **Server:** TypeScript 5.6, Node.js 26, встроенные `node:http` и `node:sqlite`, сессии в HttpOnly cookie, `scrypt` для паролей, загрузка файлов через `multipart/form-data`, Range-ответы для видео.
- **Client:** Vite + чистый TypeScript (без React), мобильный интерфейс, manifest и service worker для установки как PWA.
- **Storage:** SQLite (`data/lava.sqlite`) для пользователей/сессий/заметок/метаданных; файлы — `data/uploads/`.
- Runtime-зависимостей у сервера нет: только Node.js 26+.

## Запуск

```bash
npm install
npm run build
npm start
# http://127.0.0.1:8899
```

Для разработки:

```bash
npm run dev:server   # API :8899
npm run dev:client   # Vite :5173, проксирует /api
```

Переменные окружения:

| Переменная | Назначение |
|---|---|
| `PORT` | порт API (по умолчанию 8899) |
| `LAVA_DATA_DIR` | каталог SQLite и uploads (по умолчанию `./data`) |
| `LAVA_DB_PATH` | явный путь к SQLite-файлу |
| `LAVA_UPLOADS_DIR` | каталог загруженных файлов |
| `LAVA_PUBLIC_DIR` | каталог собранного PWA |
| `LAVA_MAX_UPLOAD_MB` | лимит файла, по умолчанию 100 МБ |
| `LAVA_COOKIE_SECURE=1` | принудительный `Secure` для cookie за HTTPS-прокси |

## API

Все ответы — JSON; ошибки — `{ "error": "..." }`. Аутентификация — cookie `lava_session` (HttpOnly, SameSite=Lax) или `Authorization: Bearer <token>`.

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/health` | проверка сервера |
| POST | `/api/auth/register` | `{email,password,name?}` → пользователь + cookie |
| POST | `/api/auth/login` | `{email,password}` |
| POST | `/api/auth/logout` | завершить сессию |
| GET | `/api/auth/me` | текущий пользователь или `{user:null}` |
| GET | `/api/notes?q=` | список/поиск своих заметок |
| POST | `/api/notes` | `{title,text}` |
| GET/PATCH/DELETE | `/api/notes/:id` | чтение/изменение/удаление своей заметки |
| GET | `/api/attachments` | список своих файлов |
| POST | `/api/attachments` | `multipart/form-data`, поле `file` (image/* или video/*) |
| DELETE | `/api/attachments/:id` | удалить свой файл |
| GET/HEAD | `/api/files/:id` | отдать файл владельцу; поддержка Range |

Данные изолированы по `user_id`: чужую заметку/файл нельзя прочитать или удалить (проверяется в тестах).

## Проверка

```bash
npm run typecheck
npm run build
npm test
```

`npm test` поднимает собранный сервер на временной БД и проверяет: здоровье, регистрацию, создание/поиск/обновление/удаление заметки, загрузку фото, отдачу файла и Range, изоляцию данных двух пользователей, выход из сессии.

## Структура

```
client/
  index.html
  public/manifest.webmanifest, sw.js, icons/
  src/main.ts, src/style.css
server/
  src/index.ts          # API + статика
  public/               # собранный PWA (не коммитить)
  dist/                 # собранный TS (не коммитить)
tests/api.test.mjs
```

## Важно про GitHub Pages и «много пользователей»

- **GitHub Pages — только статический хостинг.** Он не запускает TypeScript API. В репозитории лежит серверное ядро и PWA; для работы нужен Node-хостинг с HTTPS (VPS / контейнер / serverless с адаптацией). Клиент и API должны быть на одном origin; так же устроен демонстрационный запуск за HTTPS-туннелем.
- SQLite + файлы на диске — одно-нодовый вариант для демо и небольшой нагрузки. Для многих пользователей и медиа следующий слой: **PostgreSQL** для метаданных, **S3-совместимое объектное хранилище** для оригиналов/превью, **CDN** и подписанные URL, очередь фоновой обработки, бэкапы.
- Не хранить видео как base64 в SQLite/IndexedDB; клиент грузит превью и оригинал по требованию.
- Демо-безопасность: пароли хешируются scrypt, сессии — HttpOnly cookie, загрузки валидируются по MIME/размеру, но нет rate limiting, антивируса, подтверждения e-mail и восстановления пароля — перед публичным запуском добавить.

## Демонстрация

Локальный сервер: `http://127.0.0.1:8899`. Для телефона отдаётся через HTTPS-туннель, чтобы работали установка PWA и service worker. Ссылка и актуальный статус — в переписке/памяти сессии.
