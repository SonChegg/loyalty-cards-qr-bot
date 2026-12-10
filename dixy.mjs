// Карта «Дикси» (Клуб Друзей): QR и баланс с dixy.ru.
// Если сайт недоступен с сервера напрямую (403 по IP), задайте DIXY_TUNNEL_PORT: запросы пойдут через локальный
// SSH-туннель (ru-tunnel.service): 127.0.0.1:<порт> -> dixy.ru:443.
// TLS проверяется как обычно (servername = dixy.ru). Секреты в логи не пишутся.
// Вход на сайт — по звонку, автоматизировать его нельзя: бот только пользуется готовой
// сессией (cookie PHPSESSID) и сообщает, когда она истекла.
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { gunzipSync } from 'node:zlib';
import QRCode from 'qrcode';

const host = 'dixy.ru';
const origin = `https://${host}`;
const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';
const requestTimeoutMs = 12_000;
const maxBody = 1024 * 1024;
const cacheMs = 45_000;
const minForceIntervalMs = 5_000;
// История монет/наклеек и экономия за год: меняются редко, поэтому кэш длинный.
const historyCacheMs = 5 * 60_000;
const historyPartialCacheMs = 60_000;
const minHistoryForceIntervalMs = 30_000;
const historyLimit = 30;
const transientCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'TIMEOUT', 'ECONNABORTED', 'EAI_AGAIN']);

export class DixySessionExpiredError extends Error {}
export class DixyNotConfiguredError extends Error {}
export class DixyFormatError extends Error {}
export class DixyUnavailableError extends Error {
  constructor(message, tunnelDown = false) {
    super(message);
    this.tunnelDown = tunnelDown;
  }
}

function parseCookieHeader(header) {
  const jar = new Map();
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return jar;
}

function applySetCookie(jar, setCookie) {
  let changed = false;
  for (const line of setCookie ?? []) {
    const [pair, ...attributes] = line.split(';');
    const index = pair.indexOf('=');
    if (index < 1) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    const removed = !value || attributes.some(attribute => {
      const [key, raw = ''] = attribute.trim().split('=');
      if (/^max-age$/i.test(key)) return Number(raw) <= 0;
      if (/^expires$/i.test(key)) return Date.parse(attribute.trim().slice(8)) <= Date.now();
      return false;
    });
    if (removed) changed = jar.delete(name) || changed;
    else if (jar.get(name) !== value) {
      jar.set(name, value);
      changed = true;
    }
  }
  return changed;
}

// Ответ ajax.php на action=personal_main_menu: {success, template: {balance, level_name, card, QR, ...}}.
// В QR лежит строка JSON {"id":"<карта>","t":<unix-время запроса>,"h":"<подпись>"} — её и кодируем как есть.
export function parseDixyMenu(text, card) {
  let data;
  try {
    data = JSON.parse(text.trim());
  } catch {
    throw new DixyFormatError('dixy.ru вернул не JSON (формат изменился)');
  }
  const template = data?.template;
  if (data?.success !== true || !template || typeof template !== 'object' || Array.isArray(template) || !template.QR) {
    throw new DixySessionExpiredError('dixy.ru: в ответе нет данных карты, требуется вход');
  }
  const payload = String(template.QR);
  let code;
  try {
    code = JSON.parse(payload);
  } catch {
    throw new DixyFormatError('dixy.ru: строка QR не разобрана (формат изменился)');
  }
  if (payload.length > 300 || !/^\d{10,24}$/.test(String(code?.id ?? '')) ||
      !Number.isSafeInteger(code.t) || !/^[\da-f]{16,128}$/i.test(String(code.h ?? ''))) {
    throw new DixyFormatError('dixy.ru: неожиданный состав строки QR (формат изменился)');
  }
  if (String(code.id) !== card) throw new DixyFormatError('dixy.ru: сессия принадлежит другой карте, не DIXY_CARD');
  const level = typeof template.level_name === 'string' ? template.level_name.trim().slice(0, 40) : '';
  return {
    payload,
    issuedAt: code.t,
    balance: Number.isFinite(template.balance) ? template.balance : null,
    level: level || null,
  };
}

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', minus: '−', ndash: '–', mdash: '—' };
function plainText(html) {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,8}));/gi, (match, decimal, hex, name) => {
      if (name) return entities[name.toLowerCase()] ?? ' ';
      const point = decimal ? Number(decimal) : parseInt(hex, 16);
      return point > 31 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}
// Имена классов разметки — для журнала при изменении формата: сами значения (даты, суммы) туда не попадают.
function classNames(html) {
  const names = new Set();
  for (const [, list] of html.matchAll(/\bclass\s*=\s*["']([^"']*)["']/g)) {
    for (const name of list.split(/\s+/)) if (/^[\w-]{1,40}$/.test(name)) names.add(name);
    if (names.size >= 40) break;
  }
  return [...names].slice(0, 40).join(' ') || '(классов нет)';
}
// Текст первого элемента с классом name внутри фрагмента: до ближайшего закрывающего </div> (или </span>).
function classText(chunk, name) {
  const open = new RegExp(`<(div|span|p)\\b[^>]*\\bclass\\s*=\\s*["'][^"']*(?<![\\w-])${name}(?![\\w-])[^"']*["'][^>]*>`, 'i').exec(chunk);
  if (!open) return null;
  const from = open.index + open[0].length;
  const close = chunk.indexOf(`</${open[1].toLowerCase()}`, from);
  return plainText(chunk.slice(from, close < 0 ? undefined : close));
}
function moscowDay(shiftDays = 0) {
  const [year, month, day] = new Date(Date.now() + 3 * 3_600_000 - shiftDays * 86_400_000).toISOString().slice(0, 10).split('-');
  return `${day}.${month}.${year}`;
}
// История монет и наклеек приходит готовой вёрсткой: <div class="item …"> с .item__head (в наклейках внутри
// ещё .item__title), .item__date («ДД.ММ.ГГГГ» или «Сегодня») и .item__amount («<span>+</span> <span>4.56</span>»).
// Списания помечены классом write-off и знаком «-». Возвращает последние записи: [{title, date, amount}].
export function parseDixyHistory(html, limit = historyLimit) {
  if (typeof html !== 'string') throw new DixyFormatError('dixy.ru: история пришла не в виде разметки (формат изменился)');
  const starts = [];
  for (const match of html.matchAll(/<div\b[^>]*\bclass\s*=\s*["']([^"']*)["'][^>]*>/gi)) {
    if (match[1].split(/\s+/).includes('item')) starts.push({ at: match.index, classes: match[1] });
  }
  if (!starts.length) {
    if (!plainText(html)) return [];
    console.error('Dixy: в истории нет элементов .item, классы разметки: ' + classNames(html));
    throw new DixyFormatError('dixy.ru: разметка истории не разобрана (формат изменился)');
  }
  const items = [];
  let unknown = null;
  for (let index = 0; index < starts.length && items.length < limit; index += 1) {
    const chunk = html.slice(starts[index].at, starts[index + 1]?.at);
    const title = (classText(chunk, 'item__title') || classText(chunk, 'item__head') || '').slice(0, 60);
    const rawDate = classText(chunk, 'item__date') ?? '';
    const date = /^\d{2}\.\d{2}\.\d{4}$/.test(rawDate) ? rawDate
      : /^сегодня$/i.test(rawDate) ? moscowDay() : /^вчера$/i.test(rawDate) ? moscowDay(1) : null;
    const amount = /^([+\-−–]?)\s*(\d{1,7}(?:[.,]\d{1,4})?)$/.exec(classText(chunk, 'item__amount') ?? classText(chunk, 'item__count') ?? '');
    if (!title || !date || !amount) {
      unknown ??= chunk;
      continue;
    }
    const value = Number(amount[2].replace(',', '.'));
    const spent = amount[1] ? amount[1] !== '+' : starts[index].classes.split(/\s+/).includes('write-off');
    items.push({ title, date, amount: spent && value ? -value : value });
  }
  if (unknown !== null) {
    console.error('Dixy: запись истории с незнакомой разметкой, классы: ' + classNames(unknown));
    if (!items.length) throw new DixyFormatError('dixy.ru: записи истории не разобраны (формат изменился)');
  }
  return items;
}
// GET /ajax/user-economy-stat.php?year=ГГГГ: суммы скидок за год строками-числами.
export function parseDixyEconomy(text, year) {
  let data;
  try {
    data = JSON.parse(text.trim());
  } catch {
    throw new DixyFormatError('dixy.ru: статистика экономии пришла не в JSON (формат изменился)');
  }
  const sum = value => {
    const amount = typeof value === 'number' || (typeof value === 'string' && /^\s*\d/.test(value)) ? Number(value) : NaN;
    return Number.isFinite(amount) && amount >= 0 && amount < 1e9 ? Math.round(amount * 100) / 100 : null;
  };
  const label = (value, length) => (typeof value === 'string' ? plainText(value).slice(0, length) : '') || null;
  if (!data || typeof data !== 'object' || Array.isArray(data) || sum(data.summ_disc_all) === null) {
    console.error('Dixy: незнакомый состав статистики экономии, поля: ' +
      (data && typeof data === 'object' ? Object.keys(data).filter(key => /^[\w-]{1,40}$/.test(key)).slice(0, 20).join(' ') : typeof data));
    throw new DixyFormatError('dixy.ru: статистика экономии не разобрана (формат изменился)');
  }
  return {
    year,
    total: sum(data.summ_disc_all),
    byGoods: sum(data.summ_disc_like_goods),
    byCategory: sum(data.summ_disc_like_category),
    fromKb: sum(data.summ_disc_kb),
    other: sum(data.summ_disc_also),
    topCategory: label(data.most_popular_good_category, 60),
    periodLabel: label(data.economy_period_string, 24),
  };
}
export function createDixy(directory, { env = process.env, onExpired } = {}) {
  const card = (env.DIXY_CARD ?? '').trim();
  const seedCookie = (env.DIXY_COOKIE ?? '').trim();
  const port = Number(env.DIXY_TUNNEL_PORT ?? 0);
  const configured = /^\d{10,24}$/.test(card) && /(^|;\s*)PHPSESSID=[^;\s]+/.test(seedCookie);
  const seed = createHash('sha256').update(card + '\n' + seedCookie).digest('hex');
  const statePath = `${directory}/dixy-session.json`;
  let state;
  let cache;
  let lastForce = 0;
  let historyCache;
  let lastHistoryForce = 0;
  let queue = Promise.resolve();

  async function loadState() {
    if (state) return state;
    let saved = null;
    try {
      saved = JSON.parse(await readFile(statePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Dixy: файл сессии не прочитан, используется cookie из окружения');
    }
    // Новая cookie в .dixy.env (после повторного входа) сбрасывает сохранённую сессию.
    state = saved?.seed === seed && saved.cookies && typeof saved.cookies === 'object'
      ? {
          seed,
          jar: new Map(Object.entries(saved.cookies)),
          firstOkAt: saved.firstOkAt ?? null,
          lastOkAt: saved.lastOkAt ?? null,
          expiredNotified: Boolean(saved.expiredNotified),
        }
      : { seed, jar: parseCookieHeader(seedCookie), firstOkAt: null, lastOkAt: null, expiredNotified: false };
    return state;
  }

  async function saveState() {
    const temporary = `${statePath}.${randomBytes(8).toString('hex')}`;
    await writeFile(temporary, JSON.stringify({
      seed: state.seed,
      cookies: Object.fromEntries(state.jar),
      firstOkAt: state.firstOkAt,
      lastOkAt: state.lastOkAt,
      expiredNotified: state.expiredNotified,
    }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, statePath);
  }

  // POST /ajax/ajax.php, multipart/form-data с одним полем action — как это делает сайт.
  const post = (action, jar) => send('POST', '/ajax/ajax.php', action, jar);

  // Запросы только на чтение (история, статистика) при обрыве соединения повторяем один раз.
  async function read(method, path, action, jar) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send(method, path, action, jar);
      } catch (error) {
        const code = /\(([A-Z_]+)\)\s*$/.exec(error?.message ?? '')?.[1];
        if (!(error instanceof DixyUnavailableError) || !transientCodes.has(code) || attempt >= 1) throw error;
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    }
  }

  function send(method, path, action, jar) {
    return new Promise((resolve, reject) => {
      const fail = error => {
        clearTimeout(timer);
        const code = error?.code ?? error?.message ?? 'unknown';
        reject(new DixyUnavailableError(
          port && code === 'ECONNREFUSED' ? 'туннель до dixy.ru не поднят' : `нет связи с dixy.ru (${code})`,
          Boolean(port) && code === 'ECONNREFUSED',
        ));
      };
      const boundary = '----formboundary' + randomBytes(16).toString('hex');
      const body = action ? Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="action"\r\n\r\n${action}\r\n--${boundary}--\r\n`) : null;
      const request = https.request({
        host: port ? '127.0.0.1' : host,
        port: port || 443,
        servername: host,
        method,
        path,
        agent: false,
        headers: {
          Host: host,
          'User-Agent': userAgent,
          Accept: '*/*',
          'Accept-Language': 'ru-RU,ru;q=0.9',
          'Accept-Encoding': 'gzip',
          ...(body ? { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } : {}),
          Origin: origin,
          Referer: origin + '/',
          Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        },
      }, response => {
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > maxBody) request.destroy(Object.assign(new Error('too large'), { code: 'BODY_TOO_LARGE' }));
          else chunks.push(chunk);
        });
        response.on('error', fail);
        response.on('end', () => {
          clearTimeout(timer);
          try {
            let content = Buffer.concat(chunks);
            if (response.headers['content-encoding'] === 'gzip') content = gunzipSync(content, { maxOutputLength: maxBody });
            resolve({ status: response.statusCode, headers: response.headers, body: content.toString('utf8') });
          } catch {
            fail({ code: 'BAD_ENCODING' });
          }
        });
      });
      const timer = setTimeout(() => request.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), requestTimeoutMs);
      request.on('error', fail);
      request.end(body ?? undefined);
    });
  }

  // Личное меню: баланс, уровень и свежая строка QR. Cookie из Set-Cookie сохраняются только при успехе.
  async function fetchMenu() {
    const jar = new Map(state.jar);
    const session = jar.get('PHPSESSID');
    const response = await post('personal_main_menu', jar);
    const changed = applySetCookie(jar, response.headers['set-cookie']);
    if (response.status === 200) return { ...parseDixyMenu(response.body, card), jar, changed };
    throw failure(response, jar, session);
  }

  // Ответ не 200: истёкшая сессия или недоступность сайта.
  function failure(response, jar, session) {
    // Без входа сайт отвечает 500 «…BaseController::$sessionId…», а мёртвую PHPSESSID заменяет новой анонимной.
    const replaced = jar.get('PHPSESSID') !== session;
    if (response.status === 401 || [301, 302, 303, 307, 308].includes(response.status) ||
        (response.status === 500 && (replaced || /\$sessionId|BaseController/.test(response.body)))) {
      return new DixySessionExpiredError('dixy.ru: требуется вход');
    }
    // 403 — это блокировка адреса/клиента защитой сайта, а не истёкшая сессия.
    return new DixyUnavailableError(`dixy.ru ответил HTTP ${response.status}`);
  }

  // Запрос на чтение с текущими cookie. Новые cookie из ответа сохраняются только при успехе.
  async function fetchRead(method, path, action) {
    const jar = new Map(state.jar);
    const session = jar.get('PHPSESSID');
    const response = await read(method, path, action, jar);
    const changed = applySetCookie(jar, response.headers['set-cookie']);
    if (response.status !== 200) throw failure(response, jar, session);
    // Сайт заменил PHPSESSID — возможно, сессия истекла: такие cookie не сохраняем, а проверяем вход по меню карты.
    if (jar.get('PHPSESSID') !== session) await refreshMenu();
    else if (changed) {
      state.jar = jar;
      await saveState().catch(() => console.error('Dixy: не удалось сохранить сессию'));
    }
    return response.body;
  }

  // Одна из историй (монеты или наклейки): {success: true, template: '<разметка>'}.
  async function fetchHistory(action) {
    const text = await fetchRead('POST', '/ajax/ajax.php', action);
    let data;
    try {
      data = JSON.parse(text.trim());
    } catch {
      throw new DixyFormatError('dixy.ru вернул не JSON (формат изменился)');
    }
    if (data?.success !== true || typeof data.template !== 'string') {
      // Так может выглядеть и ответ без входа: меню карты отличает истёкшую сессию от смены формата.
      await refreshMenu();
      throw new DixyFormatError('dixy.ru: в ответе нет истории (формат изменился)');
    }
    return parseDixyHistory(data.template);
  }

  async function refreshMenu() {
    const menu = await fetchMenu();
    const now = Date.now();
    state.jar = menu.jar;
    state.firstOkAt ??= now;
    state.lastOkAt = now;
    state.expiredNotified = false;
    await saveState().catch(() => console.error('Dixy: не удалось сохранить сессию'));
    if (menu.changed) console.log('Dixy: сервер обновил cookie, новые значения сохранены');
    return menu;
  }

  async function expired(error) {
    cache = undefined;
    historyCache = undefined;
    if (!state.expiredNotified) {
      state.expiredNotified = true;
      await saveState().catch(() => {});
      // Замер для подбора интервала опроса: сколько сессия прожила и сколько простояла без запросов.
      const now = Date.now();
      const lived = state.firstOkAt ? ` (прожила не менее ${((state.lastOkAt - state.firstOkAt) / 3_600_000).toFixed(1)} ч, ` +
        `без запросов перед этим ${Math.round((now - state.lastOkAt) / 60_000)} мин)` : ' (ни одного успешного запроса)';
      console.error('Dixy: сессия dixy.ru истекла, нужен повторный вход' + lived);
      try {
        await onExpired?.();
      } catch {
        console.error('Dixy: не удалось отправить уведомление об истёкшей сессии');
      }
    }
    return error;
  }

  function serialized(operation) {
    const result = queue.then(async () => {
      if (!configured) throw new DixyNotConfiguredError('DIXY_CARD / DIXY_COOKIE не заданы');
      await loadState();
      try {
        return await operation();
      } catch (error) {
        throw error instanceof DixySessionExpiredError ? await expired(error) : error;
      }
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    configured,
    // QR (PNG в base64), баланс и уровень. QR подписан временем запроса, поэтому кэш короткий.
    loadCard: ({ force = false } = {}) => serialized(async () => {
      const now = Date.now();
      const mayForce = force && now - lastForce >= minForceIntervalMs;
      if (cache && now - cache.at < cacheMs && !mayForce) return cache.data;
      if (mayForce) lastForce = now;
      const menu = await refreshMenu();
      const qr = await QRCode.toBuffer(menu.payload, {
        type: 'png', errorCorrectionLevel: 'Q', scale: 8, margin: 4,
      });
      const data = { qr: qr.toString('base64'), balance: menu.balance, level: menu.level };
      cache = { at: Date.now(), data };
      return data;
    }),
    // История монет и наклеек (последние записи) и экономия за текущий год. Только чтение.
    // Части независимы: если не получена одна, остальные отдаём, а на её месте null и флаг ошибки.
    loadHistory: ({ force = false } = {}) => serialized(async () => {
      const now = Date.now();
      const mayForce = force && now - lastHistoryForce >= minHistoryForceIntervalMs;
      if (historyCache && now < historyCache.until && !mayForce) return historyCache.data;
      if (mayForce) lastHistoryForce = now;
      let firstError;
      const part = async (name, load) => {
        try {
          return await load();
        } catch (error) {
          if (error instanceof DixySessionExpiredError) throw error;
          firstError ??= error;
          console.error(`Dixy: не получена часть истории (${name})` +
            (error instanceof DixyUnavailableError || error instanceof DixyFormatError ? ': ' + error.message : ''));
          return null;
        }
      };
      const year = Number(moscowDay().slice(6));
      const coins = await part('монеты', () => fetchHistory('personal_cashbacks_history'));
      // Туннель не поднят — остальные запросы тоже не пройдут.
      if (firstError?.tunnelDown) throw firstError;
      const stickers = await part('наклейки', () => fetchHistory('personal_stickers_history'));
      const economy = await part('экономия', async () =>
        parseDixyEconomy(await fetchRead('GET', `/ajax/user-economy-stat.php?year=${year}`), year));
      if (!coins && !stickers && !economy) throw firstError;
      const data = { coins, stickers, economy, coinsError: !coins, stickersError: !stickers, economyError: !economy };
      historyCache = { until: Date.now() + (firstError ? historyPartialCacheMs : historyCacheMs), data };
      return data;
    }),
    // Плановая проверка: держит PHP-сессию «живой» и замечает протухание.
    checkSession: () => serialized(async () => {
      await refreshMenu();
    }),
  };
}
