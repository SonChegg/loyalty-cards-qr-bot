import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { MagnitSessionExpiredError } from './magnit.mjs';
import { DixyFormatError, DixyNotConfiguredError, DixySessionExpiredError, DixyUnavailableError } from './dixy.mjs';
import { LentaChallengeError, LentaNotConfiguredError, LentaSessionExpiredError, LentaUnavailableError } from './lenta.mjs';
import { X5NotConfiguredError, X5SessionExpiredError, X5UnavailableError } from './x5.mjs';

// Публичный HTTPS-адрес, по которому Telegram откроет Mini App: MINI_APP_BASE_URL=https://bot.example.com
// (nginx проксирует его путь /magnit на 127.0.0.1:48761, см. README).
const miniAppBase = process.env.MINI_APP_BASE_URL?.replace(/\/+$/, '');
if (!miniAppBase || !/^https:\/\/[^/\s]+$/.test(miniAppBase)) {
  throw new Error('Задайте MINI_APP_BASE_URL — публичный https-адрес без пути, например https://bot.example.com');
}
export const miniAppUrl = `${miniAppBase}/magnit`;
const miniAppOrigin = new URL(miniAppUrl).origin;
const initDataLifetime = 60 * 60;
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function isOwner(initData, config, key) {
  if (!initData?.startsWith('tma ') || !config.owner) return false;
  const fields = new URLSearchParams(initData.slice(4));
  if (new Set(fields.keys()).size !== fields.size) return false;
  const provided = fields.get('hash') ?? '';
  if (!/^[\da-f]{64}$/i.test(provided)) return false;
  fields.delete('hash');
  fields.sort();
  const data = [...fields].map(([name, value]) => `${name}=${value}`).join('\n');
  const expected = createHmac('sha256', key).update(data).digest();
  if (!timingSafeEqual(expected, Buffer.from(provided, 'hex'))) return false;

  const authDate = Number(fields.get('auth_date'));
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (!Number.isSafeInteger(authDate) || age < -60 || age > initDataLifetime) return false;
  try {
    return JSON.parse(fields.get('user'))?.id === config.owner;
  } catch {
    return false;
  }
}

export async function startMiniApp(config, { loadCard, loadHistory, loadPurchase, loadX5Card, loadDixyCard, loadDixyHistory, loadLentaCard, loadLentaOffers }) {
  const key = createHmac('sha256', 'WebAppData').update(config.token).digest();
  const [html, css, js] = await Promise.all(['index.html', 'style.css', 'app.js']
    .map(name => readFile(new URL(`./mini-app/${name}`, import.meta.url))));
  const page = ['text/html; charset=utf-8', html];
  const assets = new Map([
    ['/magnit', page],
    ['/magnit/', page],
    ['/magnit/style.css', ['text/css; charset=utf-8', css]],
    ['/magnit/app.js', ['text/javascript; charset=utf-8', js]],
  ]);
  const server = createServer(async (request, response) => {
    const [path, query] = request.url?.split('?', 2) ?? [];
    const send = (status, type, body) => response.writeHead(status, { ...headers, 'Content-Type': type }).end(body);
    const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body));
    const asset = assets.get(path);
    if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
      send(200, asset[0], request.method === 'HEAD' ? undefined : asset[1]);
      return;
    }

    if (request.method !== 'POST' ||
        !['/magnit/api/card', '/magnit/api/history', '/magnit/api/purchase', '/magnit/api/x5/card',
          '/magnit/api/dixy/card', '/magnit/api/dixy/history', '/magnit/api/lenta/card', '/magnit/api/lenta/offers'].includes(path)) {
      json(404, { error: 'not_found' });
      return;
    }
    if ((request.headers.origin && request.headers.origin !== miniAppOrigin) ||
        !isOwner(request.headers.authorization, config, key)) {
      json(403, { error: 'telegram_required' });
      return;
    }
    if (path === '/magnit/api/x5/card') {
      // «Пятёрочка» (X5 Клуб): свои коды ошибок, сессия «Магнита» не затрагивается.
      try {
        if (!loadX5Card) throw new X5NotConfiguredError('X5 не подключён');
        const { qr, balance, balanceError } = await loadX5Card(new URLSearchParams(query).get('force') === '1');
        json(200, { qr, balance, balanceError });
      } catch (error) {
        if (error instanceof X5SessionExpiredError) json(409, { error: 'x5_session_expired' });
        else if (error instanceof X5NotConfiguredError) json(503, { error: 'x5_not_configured' });
        else if (error instanceof X5UnavailableError && error.tunnelDown) json(503, { error: 'x5_tunnel_down' });
        else {
          console.error('Mini App: не удалось получить карту X5' +
            (error instanceof X5UnavailableError ? ': ' + error.message : ''));
          json(502, { error: 'x5_unavailable' });
        }
      }
      return;
    }
    if (path === '/magnit/api/dixy/card' || path === '/magnit/api/dixy/history') {
      // «Дикси»: свои коды ошибок, сессии «Магнита» и X5 не затрагиваются. История — отдельный запрос:
      // её ошибка карту не ломает.
      const history = path === '/magnit/api/dixy/history';
      try {
        const force = new URLSearchParams(query).get('force') === '1';
        if (history) {
          if (!loadDixyHistory) throw new DixyNotConfiguredError('Дикси не подключён');
          json(200, await loadDixyHistory(force));
          return;
        }
        if (!loadDixyCard) throw new DixyNotConfiguredError('Дикси не подключён');
        const { qr, balance, level } = await loadDixyCard(force);
        json(200, { qr, balance, level });
      } catch (error) {
        if (error instanceof DixySessionExpiredError) json(409, { error: 'dixy_session_expired' });
        else if (error instanceof DixyNotConfiguredError) json(503, { error: 'dixy_not_configured' });
        else if (error instanceof DixyUnavailableError && error.tunnelDown) json(503, { error: 'dixy_tunnel_down' });
        else {
          console.error('Mini App: не удалось получить ' + (history ? 'историю' : 'карту') + ' Дикси' +
            (error instanceof DixyUnavailableError || error instanceof DixyFormatError ? ': ' + error.message : ''));
          json(502, { error: 'dixy_unavailable' });
        }
      }
      return;
    }
    if (path === '/magnit/api/lenta/card' || path === '/magnit/api/lenta/offers') {
      // «Лента»: свои коды ошибок, остальные сессии не затрагиваются.
      const offers = path === '/magnit/api/lenta/offers';
      try {
        const load = offers ? loadLentaOffers : loadLentaCard;
        if (!load) throw new LentaNotConfiguredError('Лента не подключена');
        json(200, await load(new URLSearchParams(query).get('force') === '1'));
      } catch (error) {
        if (error instanceof LentaSessionExpiredError) json(409, { error: 'lenta_session_expired' });
        else if (error instanceof LentaChallengeError) json(409, { error: 'lenta_challenge' });
        else if (error instanceof LentaNotConfiguredError) json(503, { error: 'lenta_not_configured' });
        else if (error instanceof LentaUnavailableError && error.tunnelDown) json(503, { error: 'lenta_tunnel_down' });
        else {
          console.error('Mini App: не удалось получить ' + (offers ? 'акции' : 'карту') + ' Ленты' +
            (error instanceof LentaUnavailableError ? ': ' + error.message : ''));
          json(502, { error: 'lenta_unavailable' });
        }
      }
      return;
    }
    try {
      if (path === '/magnit/api/card') {
        json(200, await loadCard());
        return;
      }
      const params = new URLSearchParams(query);
      if (path === '/magnit/api/purchase') {
        const id = params.get('id') ?? '';
        if (!/^[1-9]\d{0,18}$/.test(id)) {
          json(400, { error: 'invalid_purchase' });
          return;
        }
        json(200, await loadPurchase(id));
        return;
      }
      const page = Number(params.get('page') ?? '1');
      if (!Number.isSafeInteger(page) || page < 1) {
        json(400, { error: 'invalid_page' });
        return;
      }
      json(200, await loadHistory(page));
    } catch (error) {
      if (error instanceof MagnitSessionExpiredError) {
        json(409, { error: 'session_expired' });
      } else {
        console.error('Mini App: не удалось обработать ' + path);
        json(502, { error: 'magnit_unavailable' });
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(48761, '127.0.0.1', resolve);
  });
  return server;
}
