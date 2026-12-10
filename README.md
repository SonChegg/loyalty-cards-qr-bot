# Loyalty cards QR bot

Личный Telegram-бот и Mini App, которые показывают QR-коды и баланс карт лояльности в одном месте:

| Магазин | Что показывает |
|---|---|
| **Магнит** | QR карты, баланс, история покупок с чеками |
| **Пятёрочка** (X5 Клуб) | QR, баланс баллов |
| **Дикси** (Клуб Друзей) | QR, баланс, уровень, история монет и наклеек, экономия за год |
| **Лента** | штрихкод/QR карты, баллы, фишки, уровень кешбэка, акции и купоны |

Бот работает **только для одного владельца** (ваш Telegram ID): остальным он не отвечает, а API Mini App проверяет подпись Telegram `initData`.

> ⚠️ **Неофициальный проект.** Он не связан с магазинами и использует вашу собственную авторизованную сессию так же, как её использует браузер. Пользуйтесь только своими картами и учтите пользовательские соглашения сайтов. Вы запускаете это на свой риск.

## Как это устроено

```
Telegram ──► bot.mjs (long polling)         ┌─ magnit.ru   (Playwright/Chromium, сессия в файле)
                │                           ├─ x5club.ru   (cookie из браузера)
Telegram Mini App ─► nginx ─► mini-app.mjs ─┼─ dixy.ru     (cookie PHPSESSID)
   (HTTPS, /magnit)  127.0.0.1:48761        └─ lenta.com   (заголовки+cookie из браузера)
```

- Node.js ≥ 22, зависимости: `qrcode`, `bwip-js`, `playwright` (только для «Магнита»).
- «Пятёрочка», «Дикси» и «Лента» работают по cookie, которые вы один раз копируете из браузера. Когда сессия истекает, бот сам пишет вам в Telegram, что делать.
- Если эти сайты блокируют IP вашего сервера (бывает у зарубежных VPS), запросы идут через SSH-туннель на любой сервер в РФ (см. ниже). С российским сервером туннель не нужен.
- Магазины подключаются независимо: не заданы cookie — вкладка просто не работает.

## Что понадобится

- Linux-сервер с systemd, Node.js 22+.
- Домен с HTTPS (Mini App в Telegram открывается только по `https://`) и nginx или другой reverse proxy.
- Telegram-бот от [@BotFather](https://t.me/BotFather) и ваш числовой Telegram ID (например, от [@TGDataRaw_Bot](https://t.me/TGDataRaw_Bot)).
- Для «Магнита»: `xvfb`, `x11vnc`, VNC-клиент (разово, для входа).

## Установка

### 1. Код и зависимости

```bash
useradd --system --home /var/lib/magnit-qr-bot --shell /usr/sbin/nologin magnitqr
git clone <URL этого репозитория> /opt/magnit-qr-bot
cd /opt/magnit-qr-bot
npm ci
PLAYWRIGHT_BROWSERS_PATH=/opt/magnit-qr-bot/browsers npx playwright install --with-deps chromium   # нужен только для «Магнита»
chmod +x login setup vnc-login
```

Пути `/opt/magnit-qr-bot`, `/var/lib/magnit-qr-bot` и пользователь `magnitqr` зашиты в скриптах `setup`, `login` и в unit-файле. Если меняете их, правьте везде.

### 2. Сервис

```bash
cp deploy/magnit-qr-bot.service /etc/systemd/system/
$EDITOR /etc/systemd/system/magnit-qr-bot.service     # поправьте MINI_APP_BASE_URL (ваш https-адрес без пути)
systemctl daemon-reload
```

### 3. Токен бота и владелец

```bash
./setup
```

Скрипт спросит Telegram ID владельца и токен бота (ввод скрыт), сохранит их в `/var/lib/magnit-qr-bot/config.json` (права 600) и включит сервис. Затем откройте бота в Telegram и отправьте `/start`.

### 4. HTTPS для Mini App

Добавьте в nginx-сервер с вашим сертификатом (`deploy/nginx.conf.example`):

```nginx
location /magnit {
    proxy_pass http://127.0.0.1:48761;
    proxy_set_header Host $host;
}
```

В боте появится кнопка «Карта и баллы» и команда `/app`. Адрес Mini App: `<MINI_APP_BASE_URL>/magnit`.
У бота в BotFather оставьте включённой настройку «Same-Origin Restriction» (по умолчанию).

### 5. Подключаем магазины

Каждый шаг необязателен, делайте только нужные. Файлы с секретами создавайте с правами `600`, владелец `root` (их читает systemd, не пользователь бота).

**Магнит.** Запустите `./login`: сервис остановится, на сервере откроется Chromium в виртуальном экране и выведется пароль VNC. Пробросьте порт и подключитесь VNC-клиентом:

```bash
ssh -L 45981:127.0.0.1:45981 root@<сервер>
# затем VNC-клиент → localhost:45981, пароль из вывода
```

Войдите в magnit.ru, дождитесь сообщения «Сессия сохранена» и закройте окно браузера, сервис стартует сам. Сессия обновляется ботом раз в сутки.

**Пятёрочка.** Войдите на x5club.ru в браузере, откройте DevTools → Application → Cookies и скопируйте cookie (обязательно `__keycloak_session`, остальные: `__id_token_hint`, `__visitor_id`). Создайте `/opt/magnit-qr-bot/.x5.env` по образцу `deploy/x5.env.example` (номер карты и строка cookie).

**Дикси.** Войдите на dixy.ru (по звонку), скопируйте cookie `PHPSESSID`. Создайте `/opt/magnit-qr-bot/.dixy.env` по образцу `deploy/dixy.env.example`.

**Лента.** Войдите на lenta.com, откройте `lenta.com/my-account/loyalty/`. В DevTools → Network найдите запрос `/api-gateway/v1/users/loyalty/profile` и скопируйте его заголовки. Либо сохраните HAR и возьмите их из него. Положите их в `/opt/magnit-qr-bot/.lenta.json` по образцу `deploy/lenta.json.example`. Из аккаунта в браузере не выходите, просто закройте вкладку.

После изменения файлов:

```bash
systemctl restart magnit-qr-bot
journalctl -u magnit-qr-bot -f
```

Файл, которого нет, не страшен: в unit-файле `EnvironmentFile=-…`. Если не нужна Лента, уберите строку `LoadCredential=` из unit-файла.

### 6. (Опционально) Туннель через российский сервер

Нужен, если сайты отдают 403/Qrator-проверку зарубежному IP. Принцип: на RU-сервере создаётся ограниченный пользователь, у которого есть только проброс портов к трём сайтам; сервис `ru-tunnel` на вашем сервере держит SSH-соединение.

На российском сервере:

```bash
useradd --system --create-home --shell /usr/sbin/nologin rutunnel
install -d -m 700 -o rutunnel -g rutunnel /home/rutunnel/.ssh
# ключ берётся из шага ниже (id_ed25519.pub), IP — адрес вашего основного сервера
echo 'restrict,port-forwarding,permitopen="x5club.ru:443",permitopen="dixy.ru:443",permitopen="lenta.com:443",from="IP_ОСНОВНОГО_СЕРВЕРА" ssh-ed25519 AAAA... ' \
  > /home/rutunnel/.ssh/authorized_keys
chown rutunnel:rutunnel /home/rutunnel/.ssh/authorized_keys && chmod 600 /home/rutunnel/.ssh/authorized_keys
```

На основном сервере:

```bash
useradd --system --home /var/lib/ru-tunnel --create-home --shell /usr/sbin/nologin rutunnel
install -d -m 700 -o rutunnel -g rutunnel /var/lib/ru-tunnel/.ssh
runuser -u rutunnel -- ssh-keygen -t ed25519 -N '' -f /var/lib/ru-tunnel/.ssh/id_ed25519   # .pub вставьте на RU-сервер
runuser -u rutunnel -- sh -c 'ssh-keyscan -t ed25519 RU_SERVER_IP >> /var/lib/ru-tunnel/.ssh/known_hosts'
cp deploy/ru-tunnel.service /etc/systemd/system/ && sed -i 's/RU_SERVER_IP/<IP RU-сервера>/' /etc/systemd/system/ru-tunnel.service
systemctl daemon-reload && systemctl enable --now ru-tunnel
```

Порты `X5_TUNNEL_PORT` / `DIXY_TUNNEL_PORT` / `LENTA_TUNNEL_PORT` в unit-файле должны совпадать с `-L` в `ru-tunnel.service`. Без этих переменных (по умолчанию) бот ходит на сайты напрямую.

**Особенность Ленты:** Qrator привязывает cookie проверки браузера к IP. Заходите на lenta.com через тот же RU-сервер, откуда ходит бот: `ssh -D 1080 user@RU_SERVER_IP` и SOCKS5 `127.0.0.1:1080` в настройках браузера (лучше отдельный профиль/приватное окно). Иначе бот получит `lenta_challenge`.

## Сессии и что делать, когда они истекают

| Магазин | Срок жизни | Как продлить |
|---|---|---|
| Магнит | продлевается ботом | `./login` |
| Пятёрочка | около недели | заново скопировать cookie в `.x5.env` |
| Дикси | пока есть активность | заново скопировать `PHPSESSID` в `.dixy.env` |
| Лента | refresh-токен ~90 дней, cookie Qrator несколько часов | заново сохранить заголовки в `.lenta.json` |

Бот периодически проверяет сессии и один раз присылает сообщение, когда магазин требует нового входа. После правки файла: `systemctl restart magnit-qr-bot`.

## Безопасность

- Бот реагирует только на личный чат владельца. API Mini App проверяет подпись `initData` Telegram, `Origin` и время жизни подписи.
- Секреты (cookie, токен бота) лежат в файлах с правами 600. Не коммитьте `.env`, `.lenta.json`, `config.json` и HAR-файлы: они в `.gitignore`.
- Сервис работает от отдельного пользователя с `ProtectSystem=strict`, `NoNewPrivileges` и т. д.
- QR из Mini App живут недолго и обновляются автоматически.
- Если токен бота или cookie утекли, отзовите токен в BotFather (`/revoke`) и выйдите из аккаунтов магазинов на сайтах.

## Устранение неполадок

- `journalctl -u magnit-qr-bot -n 100` — журнал; в нём нет секретов.
- Mini App не открывается: проверьте HTTPS, `curl -I https://<домен>/magnit` и что `MINI_APP_BASE_URL` совпадает с реальным адресом.
- Бот пишет «туннель не поднят»: `systemctl status ru-tunnel`.
- `getUpdates: ошибка соединения` на сервере без IPv6: оставьте флаги `--no-network-family-autoselection --dns-result-order=ipv4first` из unit-файла.
- Сайты могут менять разметку и API: парсеры в `x5.mjs`, `dixy.mjs`, `lenta.mjs`, `magnit.mjs` могут перестать работать. Присылайте PR.

## Структура

| Файл | Назначение |
|---|---|
| `bot.mjs` | Telegram-бот, `setup`, плановые проверки сессий, уведомления |
| `mini-app.mjs` | HTTP-сервер Mini App и API, проверка подписи Telegram |
| `mini-app/` | фронтенд (HTML/CSS/JS без сборки) |
| `magnit.mjs`, `login.mjs` | «Магнит»: Playwright, вход и чтение данных |
| `x5.mjs`, `dixy.mjs`, `lenta.mjs` | клиенты Пятёрочки, Дикси, Ленты |
| `setup`, `login`, `vnc-login` | вспомогательные скрипты установки и входа |
| `deploy/` | примеры unit-файлов, nginx и файлов с секретами |
