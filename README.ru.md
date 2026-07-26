# Vyce-Proxy

> Локальный OpenAI-совместимый API-прокси с ротацией ключей, переключением при сбое (failover) и системным треем Electron.

![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC%20BY--NC%204.0-red.svg)
![Electron](https://img.shields.io/badge/Electron-33-blue.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg)
![Node](https://img.shields.io/badge/Node-%3E%3D18.17-green.svg)
![Tests: vitest](https://img.shields.io/badge/Tests-vitest-6E9F18.svg)

Локальный прокси-движок для Vyce AI. Открывает OpenAI-совместимый интерфейс (`/v1/models`, `/v1/chat/completions`, `/v1/messages`), управляет пулом API-ключей, переключается между ними по кругу и автоматически переходит к следующему ключу при мягких сбоях (429/401/403/5xx), применяя нужный откат. Жёсткие/фатальные ошибки 4xx возвращаются клиенту без сжигания ключа. У бэкенда нет собственного UI; состояние ротации доступно через localhost-only JSON admin API, который использует интерфейс Electron.

Прокси-сервер использует встроенный `node:http` Node.js — без сторонних HTTP-фреймворков.

## Возможности

- OpenAI-совместимые эндпоинты (`/v1/models`, `/v1/chat/completions`, `/v1/messages`, `/health`)
- Пул ключей с round-robin ротацией
- Автоматический failover между ключами при мягких сбоях (429/401/403/5xx) — никогда не отдаёт первую ошибку клиенту
- Перключателей-aware кулдауны: `Retry-After` для 429, 7 дней для 401/403, 15s для 5xx, 60s для сетевых ошибок
- Жёсткие-фатальные (400/404/422 / `model_disabled`) возвращаются сразу, без сжигания ключа
- Сквозная SSE-стриминг-передача (без буферизации) для `stream:true` chat completions
- Localhost-only admin JSON API для UI Electron: CRUD ключей, состояние, логи, запуск/пауза, патчи конфигурации, здоровье моделей
- Electron-приложение с иконкой системного трея (5 визуальных состояний: idle/running/cooling/error/paused); close-to-tray
- Жёсткая граница безопасности: только `127.0.0.1`, без TLS, без токенной авторизации — admin API доступен только локально

## Быстрый старт

```bash
# 1. Установить зависимости
npm install

# 2. Настроить API-ключи (НИКОГДА не коммитьте keys.json)
cp keys.example.json keys.json
# Отредактируйте keys.json — впишите реальные ключи Vyce (sk-...) в поля apiKey

# 3. Запустить Electron-приложение (рекомендуется — UI + прокси-движок в одном процессе на 127.0.0.1:12004)
npm run build           # esbuild: сборка electron/main.ts + preload.ts -> dist/electron/
npm run electron:dev    # запуск десктоп-приложения

# Или запустить standalone headless-прокси (без UI)
npm run dev             # tsx watch (горячая перезагрузка при разработке)
npm start               # node dist/index.js (после сборки)
npm test                # vitest run
```

### Запуск на Windows

- **Обычный запуск:** двойной клик по `vyceai-launcher.vbs` (или ярлыку к нему). Запускает без видимого окна терминала.
- **Диагностика:** запустите `vyceai-launcher.bat` напрямую из Explorer или терминала. В этом режиме ошибки остаются на экране, и при сбое запуск ставится на паузу.
- **Лог главного процесса:** санитизованные диагностики необработанных исключений главного процесса Electron дописываются в `%APPDATA%\vyce-proxy\main-process-errors.log`.
- Закрытие окна VyceAI крестиком **X** сворачивает UI в системный трей, оставляя бэкенд запущенным. Чтобы выключить полностью — выберите **Quit** в меню трея.

## Конфигурация

### Переменные окружения

| Var                | Default                  | Описание |
|--------------------|--------------------------|----------|
| `VYCE_PORT`        | `12004`                 | Порт. |
| `VYCE_HOST`        | `127.0.0.1`             | Хост бинда (держите `127.0.0.1` — это граница безопасности). |
| `VYCE_UPSTREAM`    | `https://vyceai.com/v1` | Базовый URL Vyce-апстрима. |
| `VYCE_TIMEOUT_MS`  | `30000`                 | Тайм-аут на апстрим-вызов (мс). |
| `VYCE_KEYS`        | *(unset)*                | Опционально: JSON-массив `VyceKey` для перезаписи `keys.json` при старте. |

### keys.json

Хранилище ключей читает/пишет статический JSON-массив `VyceKey`:

```json
[
  { "id": "primary",     "apiKey": "sk-...",  "enabled": true, "priority": 1 },
  { "id": "free-tier-1", "apiKey": "sk-...", "enabled": true, "priority": 5 }
]
```

Расположение файла зависит от точки входа:

| Режим | Путь | Примечания |
|-------|------|------------|
| Electron-приложение | `%APPDATA%\vyce-proxy\keys.json` | `electron/main.ts` определяет через `app.getPath("userData")`; стабильно между запусками. При первом запуске копирует `keys.json` из корня проекта в `userData` (one-way). |
| Standalone-прокси | `<cwd>/keys.json` | `src/index.ts` передаёт литерал `keys.json` в store; резолвится относительно `process.cwd()`. |

`VYCE_KEYS` (env) перезаписывает загруженный список при старте в обоих режимах и имеет приоритет над `keys.json`.

### Пример admin API (curl)

```bash
# Добавить ключ
curl -X POST http://127.0.0.1:12004/admin/keys \
  -H 'content-type: application/json' \
  -d '{"id":"free-tier-2","apiKey":"sk-XXXX","priority":10}'

# Посмотреть состояние ротации
curl http://127.0.0.1:12004/admin/state

# Сбросить кулдаун ключа
curl -X POST http://127.0.0.1:12004/admin/keys/free-tier-2/reset
```

## Архитектура

| Файл | Роль |
|------|------|
| `src/config.ts`                  | Типы, константы (`DEFAULT_CONFIG`, `UPSTREAM_MODELS`, `QUOTA_REASON_MARKERS`), чистые хелперы (`normalizeKey`, `maskKey`, `resolveConfig`). |
| `src/store/keys.ts`              | `KeysStore`: атомарное JSON-хранилище статического списка `VyceKey[]` (`load`/`save`/`add`/`remove`/`update`). |
| `src/store/state.ts`             | `RotationState`: in-memory состояние (текущий индекс, кулдауны, счётчики успеха, ring-buffer лог). |
| `src/proxy/rotation.ts`          | Чистые примитивы ротации: `moveToNextIndex`, `pickCurrentIndex`, `pickNextEnabled`. |
| `src/proxy/errors.ts`            | `classifySwitch`: HTTP-статус + тело -> `{shouldSwitch, cooldownMs, reason, fatal}`. |
| `src/proxy/upstream.ts`          | `callVyceUpstream`: тонкая обёртка над fetch (Authorization + Content-Type, `AbortSignal.timeout`, SSE-aware). |
| `src/proxy/failover.ts`          | `forwardWithFailover`: цикл ротации+failover (никогда не отдаёт первую ошибку; ring-buffer лог). |
| `src/proxy/admin.ts`             | `handleAdmin`: JSON control API для UI Electron (CRUD ключей, состояние, логи, run/pause, конфиг, models/health). |
| `src/proxy/server.ts`            | `startProxyServer`: Node HTTP-сервер, маршрутизация `/v1/*`, `/admin/*`, `/health`. |
| `src/index.ts`                   | Standalone-вход: резолвит конфиг (env overrides), строит `KeysStore` (cwd-relative) + `RotationState`, запускает сервер; `SIGINT`/`SIGTERM`. |
| `electron/main.ts`               | Главный процесс Electron: lifecycle окна, трей, single-instance lock, запуск прокси in-process, one-way миграция `keys.json`, close-to-tray, `SIGINT`/`SIGTERM`. |
| `electron/preload.ts`            | `contextBridge` preload (contextIsolation on, nodeIntegration off). Открывает `window.vyceNative = { backendUrl, quit(), platform, electronVersion }`. |
| `electron/tray.ts`               | Системный трей с 5 визуальными состояниями (idle/running/cooling/error/paused). |
| `renderer/index.html`, `renderer/app.js` | Однофайловый HTML+CSS+JS рендерер. Опрашивает admin API каждые 1500 мс. |
| `vyceai-launcher.vbs` / `vyceai-launcher.bat` | Обычный (hidden) и диагностический (visible) Windows-лаунчеры. |
| `scripts/bundle-electron.mjs`    | Скрипт сборки esbuild (`npm run build`): бандлит `electron/main.ts` -> `dist/electron/main.js`, `electron/preload.ts` -> `dist/electron/preload.js`. |

### Таблица кулдаунов

| Триггер | Кулдаун | Reason slug |
|---------|--------|-------------|
| `429` | `Retry-After` (макс 60s), иначе 60s | `status_429` |
| `401` / `403` | 7 дней | `status_401`/`status_403` |
| `5xx` | 15s | `status_<code>` |
| `503` + `model_disabled` | 0 (фатально) | `model_disabled` |
| тело "insufficient credits" / "weekly usage limit" | 7 дней | `body_<marker>` |
| `network_error` | 60s | `network_error` |

## Сценарии использования

- Локальный OpenAI-совместимый прокси к апстриму Vyce AI с десктопа
- Ротация ключей для обхода пер-ключевых лимитов (429)
- Автоматический failover по пулу free-tier ключей без написания собственной логики retry
- Десктоп-UI для просмотра состояния ротации, управления ключами и чтения логов (трей Electron)
- Санитизованные логи ошибок для небольшой локальной fleet прокси

## Известные ограничения

- **mid-stream retry не поддерживается.** Если стримящийся апстрим падает ПОСЛЕ отправки заголовков — прокси не может перемотать и переключиться на следующий ключ; он отдаёт статус апстрима и доигрывает частичный поток. Non-streaming запросы ретраятся.
- **Без TLS, без токенной авторизации в admin API.** Граница безопасности — только `127.0.0.1` биндинг + same-origin проверка admin-запросов. Не биндить ни на что, кроме `127.0.0.1`.
- **Миграция keys.json односторонняя (копирование, не перемещение).** Когда Electron копирует `keys.json` из корня проекта в `userData`, оригинал в корне остаётся. Правки оригинала после первой миграции не влияют на запущенное Electron-приложение — редактируйте копию `%APPDATA%\vyce-proxy\keys.json`.

## Roadmap

См. [GitHub Issues](https://github.com/susmnavorasem/Vyce-Proxy/issues) для запланированных работ и известных задач.

## Лицензия

Релиз под **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)**. Полный текст — в [LICENSE](./LICENSE).

Коммерческое использование — интеграция в коммерческие продукты, SaaS, платные сервисы, внутренние бизнес-инструменты или распространение в составе платного пакета — требует **коммерческой лицензии**. См. [COMMERCIAL-LICENSING.md](./COMMERCIAL-LICENSING.md) или напишите на `susmnavorasem@gmail.com`.

## Вклад

Pull requests приветствуются для некоммерческого использования. По вопросам коммерческого лицензирования — напишите на `susmnavorasem@gmail.com` перед отправкой коммерческих контрибуций.

- Баги: [GitHub Issues](https://github.com/susmnavorasem/Vyce-Proxy/issues)
- Исходник: https://github.com/susmnavorasem/Vyce-Proxy
