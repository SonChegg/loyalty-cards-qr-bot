// Карта «Пятёрочка» (X5 Клуб): QR и баланс с x5club.ru.
// Если сайт недоступен с сервера напрямую (гео-блокировка), задайте X5_TUNNEL_PORT: запросы пойдут через локальный
// SSH-туннель (ru-tunnel.service): 127.0.0.1:<порт> -> x5club.ru:443.
// TLS проверяется как обычно (servername = x5club.ru). Секреты в логи не пишутся.
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { gunzipSync } from 'node:zlib';

const host = 'x5club.ru';
const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0';
const requestTimeoutMs = 12_000;
const maxBody = 4 * 1024 * 1024;
const cacheMs = 45_000;
const minForceIntervalMs = 5_000;
const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class X5SessionExpiredError extends Error {}
export class X5NotConfiguredError extends Error {}
export class X5FormatError extends Error {}
export class X5UnavailableError extends Error {
  constructor(message, tunnelDown = false) {
    super(message);
    this.tunnelDown = tunnelDown;
  }
}

// Разбор потока React Router (turbo-stream), встроенного в SSR-HTML:
// общий плоский массив значений, объекты вида {"_<индекс ключа>": <индекс значения>}.
export function parseX5Page(html) {
  let text = '';
  for (const match of html.matchAll(/streamController\.enqueue\(("(?:[^"\\]|\\.)*")\)/g)) {
    try {
      text += JSON.parse(match[1]);
    } catch {
      throw new X5FormatError('Не удалось прочитать поток данных страницы x5club');
    }
  }
  if (!text) throw new X5FormatError('В странице x5club нет потока данных (формат изменился)');
  const values = [];
  for (const line of text.split('\n')) {
    const body = values.length === 0 ? line : /^[A-Z]\d+:(\[.*)$/s.exec(line)?.[1];
    if (!body || body[0] !== '[') continue;
    let chunk;
    try {
      chunk = JSON.parse(body);
    } catch {
      throw new X5FormatError('Не удалось разобрать поток данных страницы x5club');
    }
    if (Array.isArray(chunk)) values.push(...chunk);
  }
  const balances = new Set();
  let expiresAt = null;
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = {};
    for (const [key, reference] of Object.entries(value)) {
      const name = values[Number(key.slice(1))];
      if (key[0] === '_' && typeof name === 'string' && Number.isInteger(reference) && reference >= 0) {
        record[name] = values[reference];
      }
    }
    if ('idCurrency' in record && Number.isFinite(record.balance)) balances.add(record.balance);
    if ('x5id' in record && Number.isFinite(record.expiresAt)) expiresAt = record.expiresAt;
  }
  if (balances.size !== 1) {
    throw new X5FormatError(balances.size
      ? 'В странице x5club несколько разных балансов (формат изменился)'
      : 'В странице x5club не найден баланс (формат изменился)');
  }
  return { balance: [...balances][0], expiresAt };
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

export function createX5(directory, { env = process.env, onExpired } = {}) {
  const card = (env.X5_CARD ?? '').trim();
  const seedCookie = (env.X5_COOKIE ?? '').trim();
  const port = Number(env.X5_TUNNEL_PORT ?? 0);
  const configured = /^\d{10,24}$/.test(card) && seedCookie.includes('__keycloak_session=');
  const seed = createHash('sha256').update(card + '\n' + seedCookie).digest('hex');
  const statePath = `${directory}/x5-session.json`;
  let state;
  let cache;
  let lastForce = 0;
  let queue = Promise.resolve();

  async function loadState() {
    if (state) return state;
    let saved = null;
    try {
      saved = JSON.parse(await readFile(statePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('X5: файл сессии не прочитан, используется cookie из окружения');
    }
    // Новая cookie в .x5.env (после повторного входа) сбрасывает сохранённую сессию.
    state = saved?.seed === seed && saved.cookies && typeof saved.cookies === 'object'
      ? { seed, jar: new Map(Object.entries(saved.cookies)), expiresAt: saved.expiresAt ?? null, expiredNotified: Boolean(saved.expiredNotified) }
      : { seed, jar: parseCookieHeader(seedCookie), expiresAt: null, expiredNotified: false };
    return state;
  }

  async function saveState() {
    const temporary = `${statePath}.${randomBytes(8).toString('hex')}`;
    await writeFile(temporary, JSON.stringify({
      seed: state.seed,
      cookies: Object.fromEntries(state.jar),
      expiresAt: state.expiresAt,
      expiredNotified: state.expiredNotified,
    }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, statePath);
  }

  // x5club (через туннель) периодически сбрасывает свежее соединение: для идемпотентных GET делаем до 2 повторов.
  const transientCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'TIMEOUT', 'ECONNABORTED', 'EAI_AGAIN', 'UND_ERR_SOCKET']);
  async function get(path, jar, accept) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await getOnce(path, jar, accept);
      } catch (error) {
        const code = /\(([A-Z_]+)\)\s*$/.exec(error?.message ?? '')?.[1];
        if (!(error instanceof X5UnavailableError) || !transientCodes.has(code) || attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
  }

  function getOnce(path, jar, accept) {
    return new Promise((resolve, reject) => {
      const fail = error => {
        clearTimeout(timer);
        const code = error?.code ?? error?.message ?? 'unknown';
        reject(new X5UnavailableError(
          port && code === 'ECONNREFUSED' ? 'туннель до x5club не поднят' : `нет связи с x5club (${code})`,
          Boolean(port) && code === 'ECONNREFUSED',
        ));
      };
      const request = https.request({
        host: port ? '127.0.0.1' : host,
        port: port || 443,
        servername: host,
        method: 'GET',
        path,
        agent: false,
        headers: {
          Host: host,
          'User-Agent': userAgent,
          Accept: accept,
          'Accept-Language': 'ru-RU,ru;q=0.9',
          'Accept-Encoding': 'gzip',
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
            let body = Buffer.concat(chunks);
            if (response.headers['content-encoding'] === 'gzip') body = gunzipSync(body, { maxOutputLength: maxBody });
            resolve({ status: response.statusCode, headers: response.headers, body });
          } catch {
            fail({ code: 'BAD_ENCODING' });
          }
        });
      });
      const timer = setTimeout(() => request.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), requestTimeoutMs);
      request.on('error', fail);
      request.end();
    });
  }

  // Страница карты. Идём по редиректам только внутри x5club.ru; уход на id.x5.ru = нужен вход.
  // Cookie из Set-Cookie (в т.ч. обновлённая сервером сессия) сохраняются только при успехе.
  async function fetchPage() {
    const jar = new Map(state.jar);
    let path = `/lk/cards/${card}`;
    let changed = false;
    for (let hop = 0; hop < 5; hop += 1) {
      const response = await get(path, jar, 'text/html,application/xhtml+xml');
      changed = applySetCookie(jar, response.headers['set-cookie']) || changed;
      if (response.status === 401 || response.status === 403) throw new X5SessionExpiredError('x5club: требуется вход');
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        let target;
        try {
          target = new URL(response.headers.location ?? '', `https://${host}`);
        } catch {
          throw new X5UnavailableError('x5club: некорректный редирект');
        }
        if (target.hostname !== host || /^\/(auth\/)?(login|logout)/.test(target.pathname)) {
          throw new X5SessionExpiredError('x5club: требуется вход');
        }
        path = target.pathname + target.search;
        continue;
      }
      if (response.status !== 200) throw new X5UnavailableError(`x5club ответил HTTP ${response.status}`);
      const page = parseX5Page(response.body.toString('utf8'));
      return { ...page, jar, changed };
    }
    throw new X5SessionExpiredError('x5club: вход не завершился');
  }

  async function fetchQr() {
    const response = await get(`/qrcode/${card}`, state.jar, 'image/png,image/*;q=0.8');
    if (response.status === 401 || response.status === 403 || [301, 302, 303, 307].includes(response.status)) {
      throw new X5SessionExpiredError('x5club: QR требует входа');
    }
    if (response.status !== 200) throw new X5UnavailableError(`x5club ответил HTTP ${response.status} на запрос QR`);
    if (response.body.length < 100 || !response.body.subarray(0, 8).equals(pngMagic)) {
      throw new X5FormatError('x5club вернул не PNG вместо QR');
    }
    return response.body;
  }

  async function refreshPage() {
    const page = await fetchPage();
    const renewed = page.changed && page.jar.get('__keycloak_session') !== state.jar.get('__keycloak_session');
    const dirty = page.changed || page.expiresAt !== state.expiresAt || state.expiredNotified;
    state.jar = page.jar;
    state.expiresAt = page.expiresAt;
    state.expiredNotified = false;
    if (dirty) await saveState().catch(() => console.error('X5: не удалось сохранить сессию'));
    if (renewed) console.log('X5: сервер обновил сессию, новая cookie сохранена');
    return page;
  }

  async function expired(error) {
    cache = undefined;
    if (!state.expiredNotified) {
      state.expiredNotified = true;
      await saveState().catch(() => {});
      console.error('X5: сессия x5club истекла, нужен повторный вход');
      try {
        await onExpired?.();
      } catch {
        console.error('X5: не удалось отправить уведомление об истёкшей сессии');
      }
    }
    return error;
  }

  function serialized(operation) {
    const result = queue.then(async () => {
      if (!configured) throw new X5NotConfiguredError('X5_CARD / X5_COOKIE не заданы');
      await loadState();
      try {
        return await operation();
      } catch (error) {
        throw error instanceof X5SessionExpiredError ? await expired(error) : error;
      }
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    configured,
    // QR (PNG в base64) и баланс. Баланс может быть null, если не разобрался только он.
    loadCard: ({ force = false } = {}) => serialized(async () => {
      const now = Date.now();
      const mayForce = force && now - lastForce >= minForceIntervalMs;
      if (cache && now - cache.at < cacheMs && !mayForce) return cache.data;
      if (mayForce) lastForce = now;
      const [pageResult, qrResult] = await Promise.allSettled([refreshPage(), fetchQr()]);
      if (pageResult.reason instanceof X5SessionExpiredError) throw pageResult.reason;
      let qr = qrResult.value;
      if (!qr) {
        // Страница могла только что обновить сессию — тогда QR получится со второй попытки.
        if (qrResult.reason instanceof X5SessionExpiredError && pageResult.status === 'fulfilled') qr = await fetchQr();
        else throw qrResult.reason;
      }
      if (pageResult.status === 'rejected') {
        console.error('X5: баланс не получен: ' + (pageResult.reason instanceof X5FormatError || pageResult.reason instanceof X5UnavailableError
          ? pageResult.reason.message : 'внутренняя ошибка'));
      }
      const data = {
        qr: qr.toString('base64'),
        balance: pageResult.status === 'fulfilled' ? pageResult.value.balance : null,
        balanceError: pageResult.status === 'fulfilled' ? null
          : pageResult.reason instanceof X5FormatError ? 'format' : 'unavailable',
        sessionExpiresAt: state.expiresAt,
      };
      cache = { at: Date.now(), data };
      return data;
    }),
    // Плановая проверка: продлевает сессию, если сервер выдаёт новую cookie, и замечает протухание.
    checkSession: () => serialized(async () => {
      const page = await refreshPage();
      return { expiresAt: page.expiresAt };
    }),
  };
}
