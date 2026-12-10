import { randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DixySessionExpiredError, createDixy } from './dixy.mjs';
import { LentaChallengeError, LentaSessionExpiredError, createLenta } from './lenta.mjs';
import { MagnitSessionExpiredError, readBalance, readCard, readPurchase, readPurchases, refreshSessionIfDue, sessionRefreshIntervalMs } from './magnit.mjs';
import { miniAppUrl, startMiniApp } from './mini-app.mjs';
import { X5SessionExpiredError, createX5 } from './x5.mjs';

const directory = process.env.MAGNIT_BOT_STATE ?? '/var/lib/magnit-qr-bot';
const configPath = `${directory}/config.json`;
const dixyCheckIntervalMs = 6 * 60 * 60_000;
// Опрос «Ленты» продлевает cookie Qrator (живёт несколько часов) и часовой access-токен.
const lentaCheckIntervalMs = 30 * 60_000;

function isTelegramUserId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function makeTelegram(token) {
  return async (method, body, timeout = 15_000) => {
    let response;
    try {
      const multipart = body instanceof FormData;
      response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
        headers: multipart ? undefined : { 'content-type': 'application/json' },
        body: multipart ? body : JSON.stringify(body),
      });
      const result = await response.json();
      if (response.ok && result.ok) return result.result;
    } catch {
      throw new Error(`Telegram ${method}: ошибка соединения`);
    }
    throw new Error(`Telegram ${method}: HTTP ${response.status}`);
  };
}

async function save(config) {
  const temporary = `${configPath}.${randomBytes(8).toString('hex')}`;
  await writeFile(temporary, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  await rename(temporary, configPath);
}

async function setup() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const token = Buffer.concat(chunks).toString().trim();
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('Некорректный формат токена');
  const owner = Number(process.env.MAGNIT_BOT_OWNER_ID);
  if (!isTelegramUserId(owner)) throw new Error('Укажите Telegram ID владельца через MAGNIT_BOT_OWNER_ID');
  const current = await readFile(configPath, 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (current?.owner) throw new Error('Бот уже привязан к личному чату');
  const me = await makeTelegram(token)('getMe', {});
  await save({ token, username: me.username, owner });
  console.log(`Бот настроен. Откройте https://t.me/${me.username} и отправьте /start`);
}

async function run() {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (!isTelegramUserId(config.owner)) throw new Error('Telegram ID владельца бота не задан');
  const api = makeTelegram(config.token);
  let offset;
  let lastRequest = 0;
  let nextRefreshCheck = 0;
  let sessionQueue = Promise.resolve();
  const withSession = operation => {
    const result = sessionQueue.then(operation);
    sessionQueue = result.catch(() => {});
    return result;
  };
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; });
  process.on('SIGINT', () => { stopping = true; });

  // «Пятёрочка» (X5 Клуб): X5_CARD / X5_COOKIE приходят из .x5.env через systemd EnvironmentFile.
  const x5 = createX5(directory, {
    onExpired: () => api('sendMessage', {
      chat_id: config.owner,
      text: 'Сессия X5 Клуба («Пятёрочка») истекла: QR и баланс недоступны. ' +
        'Войдите на x5club.ru в браузере, запишите новую cookie в X5_COOKIE в файле /opt/magnit-qr-bot/.x5.env ' +
        'на сервере и перезапустите сервис: systemctl restart magnit-qr-bot.',
    }),
  });
  // Дочерним процессам (браузер «Магнита») секреты X5 не нужны.
  delete process.env.X5_COOKIE;
  delete process.env.X5_CARD;
  if (!x5.configured) console.error('X5: X5_CARD / X5_COOKIE не заданы, карта «Пятёрочка» отключена');
  let nextX5Check = Date.now() + 30_000;
  const checkX5 = async () => {
    try {
      await x5.checkSession();
      nextX5Check = Date.now() + 6 * 60 * 60_000;
    } catch (error) {
      const expired = error instanceof X5SessionExpiredError;
      nextX5Check = Date.now() + (expired ? 6 * 60 * 60_000 : 15 * 60_000);
      if (!expired) console.error('X5: плановая проверка сессии не удалась');
    }
  };

  // «Дикси»: DIXY_CARD / DIXY_COOKIE приходят из .dixy.env через systemd EnvironmentFile.
  const dixy = createDixy(directory, {
    onExpired: () => api('sendMessage', {
      chat_id: config.owner,
      text: 'Сессия Дикси истекла: QR и баланс недоступны. ' +
        'Войдите на dixy.ru в браузере (вход по звонку), скопируйте значение cookie PHPSESSID, запишите его ' +
        'в DIXY_COOKIE (в виде PHPSESSID=значение) в файле /opt/magnit-qr-bot/.dixy.env на сервере ' +
        'и перезапустите сервис: systemctl restart magnit-qr-bot.',
    }),
  });
  delete process.env.DIXY_COOKIE;
  delete process.env.DIXY_CARD;
  if (!dixy.configured) console.error('Dixy: DIXY_CARD / DIXY_COOKIE не заданы, карта «Дикси» отключена');
  // Вход на dixy.ru — только по звонку, поэтому сессию бережём: опрос заодно держит её «живой».
  let nextDixyCheck = Date.now() + 45_000;
  const checkDixy = async () => {
    try {
      await dixy.checkSession();
      nextDixyCheck = Date.now() + dixyCheckIntervalMs;
    } catch (error) {
      const expired = error instanceof DixySessionExpiredError;
      nextDixyCheck = Date.now() + (expired ? dixyCheckIntervalMs : 15 * 60_000);
      if (!expired) console.error('Dixy: плановая проверка сессии не удалась');
    }
  };

  // «Лента»: заголовки и cookie браузера лежат в .lenta.json, сервису файл передаёт systemd (LoadCredential),
  // поэтому в окружение процесса и его потомков секреты не попадают.
  const lentaHowTo = 'Откройте lenta.com в браузере через тот же российский сервер, что и туннель бота ' +
    '(ssh -D 1080 user@ваш-ру-сервер, в браузере SOCKS5 127.0.0.1:1080 — запросы бота идут с этого же адреса), войдите, откройте ' +
    'lenta.com/my-account/loyalty/ и сохраните заголовки запроса /api-gateway/v1/users/loyalty/profile ' +
    'в /opt/magnit-qr-bot/.lenta.json на сервере в виде {"url": "...", "headers": {...}} (права 600). ' +
    'Затем перезапустите сервис: systemctl restart magnit-qr-bot. Из аккаунта в браузере не выходите — просто закройте окно.';
  const lenta = createLenta(directory, {
    onExpired: () => api('sendMessage', {
      chat_id: config.owner,
      text: 'Сессия Ленты истекла: карта, баллы и фишки недоступны. ' + lentaHowTo,
    }),
    onChallenge: () => api('sendMessage', {
      chat_id: config.owner,
      text: 'Лента недоступна: защита сайта (Qrator) требует проверку браузера — её cookie привязана к IP-адресу ' +
        'и живёт ограниченное время. ' + lentaHowTo,
    }),
  });
  if (!lenta.configured) console.error('Lenta: .lenta.json не задан или не разобран, карта «Лента» отключена');
  let nextLentaCheck = Date.now() + 60_000;
  const checkLenta = async () => {
    try {
      await lenta.checkSession();
      nextLentaCheck = Date.now() + lentaCheckIntervalMs;
    } catch (error) {
      const needsLogin = error instanceof LentaSessionExpiredError || error instanceof LentaChallengeError;
      nextLentaCheck = Date.now() + (needsLogin ? 6 * 60 * 60_000 : 15 * 60_000);
      if (!needsLogin) console.error('Lenta: плановая проверка сессии не удалась');
    }
  };

  const miniApp = await startMiniApp(config, {
    loadLentaCard: lenta.configured ? force => lenta.loadCard({ force }) : undefined,
    loadLentaOffers: lenta.configured ? force => lenta.loadOffers({ force }) : undefined,
    loadDixyCard: dixy.configured ? force => dixy.loadCard({ force }) : undefined,
    loadDixyHistory: dixy.configured ? force => dixy.loadHistory({ force }) : undefined,
    loadX5Card: x5.configured ? force => x5.loadCard({ force }) : undefined,
    loadCard: () => withSession(async () => {
      const qr = await readCard(directory);
      const balance = await readBalance(directory).catch(() => null);
      return { qr: qr.toString('base64'), balance };
    }),
    loadHistory: page => withSession(() => readPurchases(directory, page)),
    loadPurchase: id => withSession(() => readPurchase(directory, id)),
  });
  void setMiniAppMenu(config.owner);

  while (!stopping) {
    // The Mini App can call in while Telegram is polling, so it shares the same session queue.
    if (Date.now() >= nextRefreshCheck) {
      try {
        const { refreshed, nextAt } = await withSession(() => refreshSessionIfDue(directory));
        nextRefreshCheck = nextAt;
        if (refreshed) console.log('Плановое обновление сессии «Магнита» выполнено');
      } catch (error) {
        const expired = error instanceof MagnitSessionExpiredError;
        nextRefreshCheck = Date.now() + (expired ? sessionRefreshIntervalMs : 15 * 60_000);
        console.error(expired
          ? 'Плановое обновление: требуется вход в «Магнит»'
          : 'Плановое обновление сессии «Магнита» не удалось');
      }
    }
    if (stopping) break;
    if (x5.configured && Date.now() >= nextX5Check) {
      // Не ждём ответа x5club: опрос Telegram и «Магнит» от него не зависят.
      nextX5Check = Date.now() + 15 * 60_000;
      void checkX5();
    }
    if (dixy.configured && Date.now() >= nextDixyCheck) {
      nextDixyCheck = Date.now() + 15 * 60_000;
      void checkDixy();
    }
    if (lenta.configured && Date.now() >= nextLentaCheck) {
      nextLentaCheck = Date.now() + 15 * 60_000;
      void checkLenta();
    }

    try {
      const updates = await api('getUpdates', {
        offset, timeout: 20, limit: 25, allowed_updates: ['message'],
      }, 27_000);
      for (const update of updates) {
        if (stopping) break;
        offset = update.update_id + 1;
        try {
          await handle(update.message);
        } catch {
          console.error('Ошибка обработки команды');
        }
      }
    } catch (error) {
      console.error(error.message);
      await delay(4_000);
    }
  }
  miniApp.close();

  async function setMiniAppMenu(chatId) {
    try {
      await api('setChatMenuButton', {
        chat_id: chatId,
        menu_button: { type: 'web_app', text: 'Карта и баллы', web_app: { url: miniAppUrl } },
      });
    } catch (error) {
      console.error(error.message);
    }
  }

  async function handle(message) {
    const chat = message?.chat;
    if (chat?.type !== 'private' || chat.id !== config.owner || message.from?.id !== config.owner ||
        !message.text || Date.now() / 1000 - message.date > 90) return;
    const [target] = message.text.trim().split(/\s+/, 1);
    const [command, username] = target.split('@', 2);
    if (username && username.toLowerCase() !== config.username.toLowerCase()) return;

    if (command === '/start' || command === '/app') {
      await api('sendMessage', {
        chat_id: chat.id,
        text: 'Откройте карту, чтобы увидеть QR, баланс баллов и историю покупок.',
        reply_markup: {
          inline_keyboard: [[{ text: 'Открыть карту', web_app: { url: miniAppUrl } }]],
        },
      });
      return;
    }
    if (command !== '/qr' || Date.now() - lastRequest < 4_000) return;
    lastRequest = Date.now();

    let photo;
    try {
      photo = await withSession(() => readCard(directory));
    } catch (error) {
      const expired = error instanceof MagnitSessionExpiredError;
      console.error(expired ? 'Требуется вход в «Магнит»' : 'Не получен свежий QR от «Магнита»');
      await api('sendMessage', {
        chat_id: chat.id,
        text: expired
          ? 'Сессия «Магнита» истекла. Войдите в «Магнит» на сервере и снова отправьте /qr.'
          : 'Не удалось получить свежий QR. Попробуйте ещё раз. Если ошибка повторится, проверьте вход в «Магнит» на сервере.',
      });
      return;
    }
    const form = new FormData();
    form.set('chat_id', String(chat.id));
    form.set('protect_content', 'true');
    form.set('photo', new Blob([photo], { type: 'image/png' }), 'magnit-qr.png');
    await api('sendPhoto', form);
  }
}

try {
  await (process.argv[2] === 'setup' ? setup() : run());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
