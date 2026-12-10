// Карта «Лента»: код карты, баллы, фишки и уровень кешбэка с lenta.com (api-gateway).
// Сайт закрыт Qrator: cookie проверки браузера (qrator_jsid) привязана к IP, с которого её получили,
// поэтому запросы идут с того же адреса — через локальный SSH-туннель (ru-tunnel.service):
// 127.0.0.1:<порт> -> lenta.com:443. Без LENTA_TUNNEL_PORT клиент ходит на lenta.com напрямую.
// TLS проверяется как обычно (servername = lenta.com). Секреты в логи не пишутся.
// Заголовки и cookie берутся из файла {url, headers} (заголовки запроса loyalty/profile из браузера).
// Access-токен живёт час и обновляется так же, как это делает сайт:
// POST /api-gateway/v1/auth/passport/token/refresh {refreshToken}; новые токены приходят в Set-Cookie.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { gunzipSync } from 'node:zlib';
import bwipjs from 'bwip-js/node';
import QRCode from 'qrcode';

const host = 'lenta.com';
const api = '/api-gateway/v1';
const requestTimeoutMs = 12_000;
const maxBody = 1024 * 1024;
const cacheMs = 45_000;
const minForceIntervalMs = 5_000;
const refreshMarginMs = 60_000;
const minRetryRefreshIntervalMs = 10 * 60_000;
// Акции и купоны меняются редко: кэш длиннее, а принудительное обновление — не чаще раза в полминуты.
const offersCacheMs = 5 * 60_000;
const minOffersForceIntervalMs = 30_000;
const maxOffers = 100;
// Эти заголовки формируем сами (или они относятся к соединению браузера).
const ownHeaders = new Set(['host', 'connection', 'accept-encoding', 'content-length', 'content-type', 'te', 'cookie',
  'traceparent', 'x-trace-id', 'x-span-id', 'sentry-trace', 'baggage', 'origin']);

export class LentaSessionExpiredError extends Error {}
export class LentaChallengeError extends Error {}
export class LentaNotConfiguredError extends Error {}
export class LentaFormatError extends Error {}
export class LentaUnavailableError extends Error {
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
    let foreign = false;
    const removed = !value || attributes.some(attribute => {
      const [key, raw = ''] = attribute.trim().split('=');
      if (/^domain$/i.test(key)) foreign ||= !/^\.?lenta\.com$/i.test(raw.trim());
      if (/^max-age$/i.test(key)) return Number(raw) <= 0;
      if (/^expires$/i.test(key)) return Date.parse(attribute.trim().slice(8)) <= Date.now();
      return false;
    });
    if (foreign) continue;
    if (removed) changed = jar.delete(name) || changed;
    else if (jar.get(name) !== value) {
      jar.set(name, value);
      changed = true;
    }
  }
  return changed;
}

// Срок действия JWT (мс) из его полезной нагрузки; 0 — токена нет или он не разобран.
function jwtExpiry(token) {
  try {
    const exp = JSON.parse(Buffer.from((token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')).exp;
    return Number.isFinite(exp) ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

// Файл с заголовками запроса из браузера: {url, headers: {..., Cookie}}.
function readConfig(path) {
  if (!path) return null;
  try {
    const text = readFileSync(path, 'utf8');
    const headers = {};
    let cookie = '';
    for (const [name, value] of Object.entries(JSON.parse(text)?.headers ?? {})) {
      if (typeof value !== 'string' || /[\r\n]/.test(value) || !/^[\w!#$%&'*+.^`|~-]+$/.test(name)) continue;
      if (name.toLowerCase() === 'cookie') cookie = value;
      else if (!ownHeaders.has(name.toLowerCase())) headers[name] = value;
    }
    const jar = parseCookieHeader(cookie);
    if (!headers['User-Agent'] || !(jar.get('PassportRefreshToken') || jar.get('PassportAccessToken'))) return null;
    return { headers, jar, seed: createHash('sha256').update(text).digest('hex') };
  } catch {
    return null;
  }
}

const finite = value => (Number.isFinite(value) ? value : null);
const isoDate = value => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

// Ответы loyalty/profile, loyalty/achievements и bonuscards -> только то, что нужно интерфейсу.
// Сайт рисует код карты как PDF417 из строки cardCode целиком («P<номер>;<одноразовая часть>»),
// а номер карты получает как cardCode.substring(1).split(/[; ,]+/)[0]; timeInterval — сколько секунд код ещё действует.
export function parseLentaCard(profile, achievements, cards) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(cards?.cards)) {
    throw new LentaFormatError('lenta.com: неожиданный состав ответа (формат изменился)');
  }
  const card = cards.cards.find(item => item?.cardType !== 'pro' && item?.cardCode) ?? cards.cards.find(item => item?.cardCode);
  const code = typeof card?.cardCode === 'string' ? card.cardCode : '';
  if (!/^[\x20-\x7e]{8,120}$/.test(code)) throw new LentaFormatError('lenta.com: в ответе нет кода карты (формат изменился)');
  const number = code.slice(1).split(/[; ,]+/)[0] ?? '';
  const ttl = Number(cards.timeInterval);
  const firstName = typeof profile.firstName === 'string' ? profile.firstName.trim().slice(0, 40) : '';
  const month = typeof achievements?.monthName === 'string' ? achievements.monthName.trim().slice(0, 20) : '';
  return {
    code,
    ttl: Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 3600) : null,
    active: card.cardStatus === 'active',
    cardNumber: /^\d{8,24}$/.test(number) ? '•••• ' + number.slice(-4) : null,
    points: finite(profile.bonus?.points),
    pointsToExpire: finite(profile.bonus?.pointsToExpire),
    pointsExpiry: isoDate(profile.bonus?.expirationDate),
    stamps: finite(profile.stamps?.points),
    stampsCourse: finite(profile.stamps?.stampsCourse),
    stampsExpiry: isoDate(profile.stamps?.expirationDate),
    level: achievements && typeof achievements === 'object' && Number.isFinite(achievements.levelSpentMoney)
      ? {
          current: finite(achievements.currentMonthLoyaltyLevel),
          next: finite(achievements.nextLoyaltyLevel),
          spent: achievements.levelSpentMoney,
          target: finite(achievements.nextLevelMoney),
          left: finite(achievements.levelNeedToSpendMoney),
          month: month || null,
        }
      : null,
    name: firstName || null,
  };
}

// Короткая строка для интерфейса: текст без переводов строк либо число; всё остальное — null.
function label(value, max = 200) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim()
    : Number.isFinite(value) ? String(value) : '';
  return text ? text.slice(0, max) : null;
}

function firstLabel(item, names, max) {
  for (const name of names) {
    const text = label(item?.[name], max);
    if (text) return text;
  }
  return null;
}

function firstDate(item, names) {
  for (const name of names) {
    const date = isoDate(item?.[name]);
    if (date) return date;
  }
  return null;
}

// Раньше заканчивающиеся — выше; без срока — в конце.
const byEnd = (a, b) => (a.until ? Date.parse(a.until) : Infinity) - (b.until ? Date.parse(b.until) : Infinity);
const unknownCoupons = new Set();
// Имена и типы полей объекта (значения не раскрываются) — для сообщения о смене формата.
function fieldNames(item, depth = 0) {
  return Object.entries(item).slice(0, 40).map(([name, value]) => (/^\w{1,40}$/.test(name) ? name : '?') + ':' +
    (Array.isArray(value) ? 'array' : value === null ? 'null'
      : typeof value === 'object' && depth < 2 ? `{${fieldNames(value, depth + 1)}}` : typeof value)).join(', ');
}
const endDates = ['validityEndDate', 'endDate', 'expirationDate', 'dateEnd', 'validTo', 'expireDate', 'expiresAt'];

// Ответы users/promotions?type=all и users/coupons -> только то, что нужно интерфейсу (картинки не передаём).
// coupons === null — купоны получить не удалось (акции при этом показываем).
export function parseLentaOffers(promotions, coupons) {
  if (!Array.isArray(promotions?.promotions)) {
    throw new LentaFormatError('lenta.com: неожиданный состав ответа с акциями (формат изменился)');
  }
  const code = item => {
    const text = firstLabel(item, ['promoCode', 'code', 'barcode', 'number'], 64);
    return text && /^[\x20-\x7e]+$/.test(text) ? text : null;
  };
  const kinds = [['promo', coupons?.promoCodes], ['receipt', coupons?.receiptCoupons], ['scratch', coupons?.scratchCards]];
  return {
    promotions: promotions.promotions
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        title: firstLabel(item, ['title', 'name']),
        discount: firstLabel(item, ['discount', 'discountText'], 40),
        restriction: firstLabel(item, ['restriction', 'description']),
        until: firstDate(item, endDates),
        type: firstLabel(item, ['offerType'], 40),
        code: code({ barcode: item.barcode }),
      }))
      .filter(item => item.title || item.discount)
      .sort(byEnd)
      .slice(0, maxOffers),
    coupons: kinds.flatMap(([kind, items]) => (Array.isArray(items) ? items : [])
      .filter(item => item && typeof item === 'object')
      .map(item => {
        // У промокодов данные лежат в data.promo; для прочих видов ищем вложенный объект с названием или кодом.
        const nested = item.data && typeof item.data === 'object' ? item.data : {};
        const body = [...Object.values(nested), nested, item].find(candidate => candidate && typeof candidate === 'object' &&
          !Array.isArray(candidate) && (firstLabel(candidate, ['title', 'name', 'header']) || code(candidate))) ?? item;
        const title = firstLabel(body, ['title', 'name', 'header', 'description']);
        const text = firstLabel(body, ['subtitle', 'description', 'restriction', 'conditions']);
        // Состав купонов у сайта не описан: если знакомых полей нет, один раз пишем в журнал имена полей (без значений).
        if (!title && !code(body) && !unknownCoupons.has(kind)) {
          unknownCoupons.add(kind);
          console.error(`Lenta: купон «${kind}» с незнакомым составом полей: ` + fieldNames(item));
        }
        return {
          kind,
          title,
          text: text === title ? null : text,
          discount: firstLabel(body, ['discountValue', 'discount'], 40),
          until: firstDate(body, endDates),
          code: body.hidePromoCode === true ? null : code(body),
        };
      }))
      .filter(item => item.title || item.code)
      .sort(byEnd)
      .slice(0, maxOffers),
    couponsError: !coupons || typeof coupons !== 'object',
  };
}

export function createLenta(directory, { env = process.env, onExpired, onChallenge } = {}) {
  const config = readConfig(env.LENTA_CONFIG || (env.CREDENTIALS_DIRECTORY ? `${env.CREDENTIALS_DIRECTORY}/lenta` : ''));
  const port = Number(env.LENTA_TUNNEL_PORT ?? 0);
  const configured = Boolean(config);
  const statePath = `${directory}/lenta-session.json`;
  let state;
  let cache;
  let lastForce = 0;
  let lastRefresh = 0;
  let offersCache;
  let lastOffersForce = 0;
  let queue = Promise.resolve();

  async function loadState() {
    if (state) return state;
    let saved = null;
    try {
      saved = JSON.parse(await readFile(statePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Lenta: файл сессии не прочитан, используются cookie из файла настроек');
    }
    // Новый .lenta.json (после повторного входа) сбрасывает сохранённую сессию.
    state = saved?.seed === config.seed && saved.cookies && typeof saved.cookies === 'object'
      ? {
          seed: config.seed,
          jar: new Map(Object.entries(saved.cookies)),
          lastOkAt: saved.lastOkAt ?? null,
          expiredNotified: Boolean(saved.expiredNotified),
          challengeNotified: Boolean(saved.challengeNotified),
        }
      : { seed: config.seed, jar: new Map(config.jar), lastOkAt: null, expiredNotified: false, challengeNotified: false };
    return state;
  }

  async function saveState() {
    const temporary = `${statePath}.${randomBytes(8).toString('hex')}`;
    await writeFile(temporary, JSON.stringify({
      seed: state.seed,
      cookies: Object.fromEntries(state.jar),
      lastOkAt: state.lastOkAt,
      expiredNotified: state.expiredNotified,
      challengeNotified: state.challengeNotified,
    }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, statePath);
  }

  // Запрос к api-gateway с заголовками браузера; идентификаторы трассировки — свежие на каждый запрос.
  function request(method, path, json) {
    return new Promise((resolve, reject) => {
      const fail = error => {
        clearTimeout(timer);
        const code = error?.code ?? error?.message ?? 'unknown';
        const tunnelDown = Boolean(port) && code === 'ECONNREFUSED';
        reject(new LentaUnavailableError(tunnelDown ? 'туннель до lenta.com не поднят' : `нет связи с lenta.com (${code})`, tunnelDown));
      };
      const trace = randomBytes(16).toString('hex');
      const span = randomBytes(8).toString('hex');
      const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
      const request = https.request({
        host: port ? '127.0.0.1' : host,
        port: port || 443,
        servername: host,
        method,
        path,
        agent: false,
        headers: {
          Host: host,
          ...config.headers,
          'Accept-Encoding': 'gzip',
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length, Origin: `https://${host}` } : {}),
          traceparent: `00-${trace}-${span}-01`,
          'x-trace-id': trace,
          'x-span-id': span,
          Cookie: [...state.jar].map(([name, value]) => `${name}=${value}`).join('; '),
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

  // Qrator вместо ответа API отдаёт 401 с HTML-страницей проверки браузера: cookie qrator_jsid
  // не подходит к адресу, с которого идёт запрос, или устарела. Обойти это запросами нельзя.
  async function call(method, path, json) {
    const response = await request(method, path, json);
    const html = /text\/html/i.test(response.headers['content-type'] ?? '');
    if ((response.status === 401 || response.status === 403) && html) {
      throw new LentaChallengeError('lenta.com: Qrator требует проверку браузера');
    }
    // Cookie из ответа (в т.ч. продлённая qrator_jsid) запоминаем только при успехе.
    if (response.status === 200 && applySetCookie(state.jar, response.headers['set-cookie'])) state.dirty = true;
    return response;
  }

  function parseJson(response) {
    try {
      return JSON.parse(response.body);
    } catch {
      throw new LentaFormatError('lenta.com вернул не JSON (формат изменился)');
    }
  }

  function accessExpiry() {
    return jwtExpiry(state.jar.get('PassportAccessToken')) || Number(state.jar.get('PassportExpiresIn')) || 0;
  }

  // Обновление токенов, как на сайте. Новые токены сохраняем сразу: refresh-токен может быть одноразовым.
  async function refreshTokens() {
    const refreshToken = state.jar.get('PassportRefreshToken');
    if (!refreshToken) throw new LentaSessionExpiredError('lenta.com: нет refresh-токена, требуется вход');
    lastRefresh = Date.now();
    const response = await call('POST', `${api}/auth/passport/token/refresh`, { refreshToken });
    if (response.status !== 200) {
      if (response.status >= 500 || response.status === 429) throw new LentaUnavailableError(`lenta.com ответил HTTP ${response.status} на обновление токена`);
      throw new LentaSessionExpiredError('lenta.com: refresh-токен отклонён, требуется вход');
    }
    // Новые токены приходят в Set-Cookie (их уже применил call) либо, как у гостевых сессий, в теле ответа.
    const data = parseJson(response);
    const isJwt = value => typeof value === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);
    if (isJwt(data?.accessToken)) state.jar.set('PassportAccessToken', data.accessToken);
    if (isJwt(data?.refreshToken)) state.jar.set('PassportRefreshToken', data.refreshToken);
    const expiry = jwtExpiry(state.jar.get('PassportAccessToken'));
    if (expiry - Date.now() < refreshMarginMs) {
      throw new LentaFormatError('lenta.com: после обновления нет свежего access-токена (формат изменился)');
    }
    state.jar.set('PassportExpiresIn', String(expiry));
    await saveState();
    state.dirty = false;
    const until = jwtExpiry(state.jar.get('PassportRefreshToken'));
    console.log('Lenta: токен обновлён' + (until ? `, вход действует до ${new Date(until).toISOString().slice(0, 16)}Z` : ''));
  }

  async function getJson(path) {
    for (let attempt = 0; ; attempt += 1) {
      if (accessExpiry() - Date.now() < refreshMarginMs) await refreshTokens();
      const response = await call('GET', api + path);
      if (response.status === 200) return parseJson(response);
      if (response.status === 401) {
        // Токен отклонён раньше срока: пробуем обновить один раз, но не чаще, чем раз в 10 минут.
        if (attempt === 0 && Date.now() - lastRefresh >= minRetryRefreshIntervalMs) {
          await refreshTokens();
          continue;
        }
        throw new LentaSessionExpiredError('lenta.com: требуется вход');
      }
      throw new LentaUnavailableError(`lenta.com ответил HTTP ${response.status}`);
    }
  }

  async function succeeded() {
    const notified = state.expiredNotified || state.challengeNotified;
    state.lastOkAt = Date.now();
    state.expiredNotified = false;
    state.challengeNotified = false;
    if (state.dirty || notified) {
      state.dirty = false;
      await saveState().catch(() => console.error('Lenta: не удалось сохранить сессию'));
    }
  }

  // Уведомление владельцу — один раз на эпизод (до следующего успешного запроса).
  async function failed(error) {
    cache = undefined;
    offersCache = undefined;
    const challenge = error instanceof LentaChallengeError;
    const flag = challenge ? 'challengeNotified' : 'expiredNotified';
    if (!state[flag]) {
      state[flag] = true;
      await saveState().catch(() => {});
      console.error(challenge
        ? 'Lenta: Qrator требует проверку браузера, нужна свежая выгрузка заголовков'
        : 'Lenta: сессия lenta.com истекла, нужен повторный вход');
      try {
        await (challenge ? onChallenge : onExpired)?.();
      } catch {
        console.error('Lenta: не удалось отправить уведомление');
      }
    }
    return error;
  }

  function serialized(operation) {
    const result = queue.then(async () => {
      if (!configured) throw new LentaNotConfiguredError('файл настроек Ленты не задан или не разобран');
      await loadState();
      try {
        return await operation();
      } catch (error) {
        throw error instanceof LentaSessionExpiredError || error instanceof LentaChallengeError ? await failed(error) : error;
      }
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    configured,
    // Код карты (PDF417, как на сайте, и QR с той же строкой — PNG в base64), баллы, фишки, уровень.
    // Код одноразовый и живёт ttl секунд, поэтому кэш не длиннее этого срока.
    loadCard: ({ force = false } = {}) => serialized(async () => {
      const now = Date.now();
      const mayForce = force && now - lastForce >= minForceIntervalMs;
      if (cache && now < cache.until && !mayForce) {
        return { ...cache.data, ttl: cache.ttl === null ? null : Math.max(1, Math.round(cache.ttl - (now - cache.at) / 1000)) };
      }
      if (mayForce) lastForce = now;
      // Первый запрос заодно обновляет токен; остальные идут уже с готовым.
      const profile = await getJson('/users/loyalty/profile');
      const [achievements, cards] = await Promise.all([
        getJson('/users/loyalty/achievements').catch(error => {
          if (error instanceof LentaSessionExpiredError || error instanceof LentaChallengeError) throw error;
          return null;
        }),
        getJson('/users/bonuscards'),
      ]);
      const { code, ttl, ...card } = parseLentaCard(profile, achievements, cards);
      const [barcode, qr] = await Promise.all([
        bwipjs.toBuffer({
          bcid: 'pdf417', text: code, columns: 3, eclevel: 2, rowmult: 4, scale: 4,
          paddingwidth: 8, paddingheight: 8, backgroundcolor: 'FFFFFF',
        }),
        QRCode.toBuffer(code, { type: 'png', errorCorrectionLevel: 'M', scale: 8, margin: 4 }),
      ]);
      await succeeded();
      const data = { barcode: barcode.toString('base64'), qr: qr.toString('base64'), ...card };
      const at = Date.now();
      cache = { at, until: at + Math.min(cacheMs, ttl === null ? cacheMs : ttl * 1000), ttl, data };
      return { ...data, ttl };
    }),
    // Персональные акции и купоны. Купоны необязательны: если не получены только они, акции всё равно отдаём.
    loadOffers: ({ force = false } = {}) => serialized(async () => {
      const now = Date.now();
      const mayForce = force && now - lastOffersForce >= minOffersForceIntervalMs;
      if (offersCache && now - offersCache.at < offersCacheMs && !mayForce) return offersCache.data;
      if (mayForce) lastOffersForce = now;
      const promotions = await getJson('/users/promotions?type=all');
      const coupons = await getJson('/users/coupons').catch(error => {
        if (error instanceof LentaSessionExpiredError || error instanceof LentaChallengeError) throw error;
        return null;
      });
      const data = parseLentaOffers(promotions, coupons);
      await succeeded();
      offersCache = { at: Date.now(), data };
      return data;
    }),
    // Плановая проверка: продлевает cookie Qrator и токены, замечает протухание.
    checkSession: () => serialized(async () => {
      await getJson('/users/loyalty/profile');
      await succeeded();
    }),
  };
}
