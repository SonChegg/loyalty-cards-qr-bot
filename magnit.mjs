import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import QRCode from 'qrcode';

export const profileUrl = 'https://magnit.ru/profile';
export const sessionRefreshIntervalMs = 24 * 60 * 60_000;
const origin = new URL(profileUrl).origin;
const cookieNames = ['__Secure-mg_r', '__Secure-mg_s'];
const sessionPath = directory => `${directory}/magnit-session.json`;

export class MagnitSessionExpiredError extends Error {}

export async function openBrowser(stateDirectory, headless = true) {
  const { chromium } = await import('playwright');
  return chromium.launchPersistentContext(`${stateDirectory}/browser`, {
    headless,
    locale: 'ru-RU',
    viewport: { width: 1100, height: 850 },
  });
}

async function loadSession(directory) {
  const contents = await readFile(sessionPath(directory), 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new MagnitSessionExpiredError('Magnit sign-in required');
    throw error;
  });
  const stored = JSON.parse(contents);
  return stored.cookies ? stored : { cookies: stored, refreshedAt: 0 };
}

async function saveSession(directory, session) {
  const target = sessionPath(directory);
  const temporary = `${target}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(session), { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function saveBrowserSession(browser, directory) {
  const cookies = {};
  for (const { name, value, domain, path, secure, expires } of await browser.cookies(origin)) {
    if (cookieNames.includes(name) && domain.replace(/^\./, '') === 'magnit.ru' && path === '/' && secure) {
      cookies[name] = { value, expiresAt: expires > 0 ? expires * 1000 : null };
    }
  }
  if (!cookieNames.every(name => cookies[name]?.value)) {
    throw new MagnitSessionExpiredError('Magnit sign-in required');
  }
  await saveSession(directory, { cookies, refreshedAt: Date.now() });
}

function updateCookies(cookies, headers, now) {
  let changed = false;
  for (const line of headers.getSetCookie()) {
    const [pair, ...fields] = line.split(';');
    const separator = pair.indexOf('=');
    if (separator < 0) continue;
    const name = pair.slice(0, separator).trim();
    if (!cookieNames.includes(name)) continue;

    const attributes = new Map(fields.map(field => {
      const [key, ...value] = field.trim().split('=');
      return [key.toLowerCase(), value.join('=')];
    }));
    const domain = (attributes.get('domain') ?? 'magnit.ru').replace(/^\./, '').toLowerCase();
    if (!attributes.has('secure') || domain !== 'magnit.ru' || attributes.get('path') !== '/') continue;

    const value = pair.slice(separator + 1).trim();
    const maxAge = attributes.get('max-age') ?? '';
    const expiration = /^-?\d+$/.test(maxAge) ? now + Number(maxAge) * 1000 : Date.parse(attributes.get('expires'));
    const expiresAt = Number.isFinite(expiration) ? expiration : null;
    if (!value || (expiresAt !== null && expiresAt <= now)) {
      delete cookies[name];
    } else {
      cookies[name] = { value, expiresAt };
    }
    changed = true;
  }
  return changed;
}

function magnitRequest(cookies, path, method, headers) {
  const now = Date.now();
  const cookie = cookieNames.flatMap(name => {
    const entry = cookies[name];
    if (!entry || (entry.expiresAt !== null && entry.expiresAt <= now) ||
        typeof entry.value !== 'string' || !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(entry.value)) {
      return [];
    }
    return [`${name}=${entry.value}`];
  }).join('; ');

  return fetch(origin + path, {
    method,
    headers: { 'x-magnit-bff': '1', ...(cookie ? { cookie } : {}), ...headers },
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
}

async function refreshSession(directory, session) {
  const response = await magnitRequest(session.cookies, '/_auth/refresh', 'POST', {
    'content-type': 'application/json',
  });
  if (response.status === 401) throw new MagnitSessionExpiredError('Magnit sign-in required');
  if (!response.ok) throw new Error(`Magnit refresh: HTTP ${response.status}`);
  const result = await response.json().catch(() => null);
  const now = Date.now();
  const changed = updateCookies(session.cookies, response.headers, now);
  if (result?.authorized === true) session.refreshedAt = now;
  if (changed || result?.authorized === true) await saveSession(directory, session);
  if (result?.authorized === false) throw new MagnitSessionExpiredError('Magnit sign-in required');
  if (result?.authorized !== true) throw new Error('Unexpected Magnit refresh response');
}

export async function refreshSessionIfDue(directory) {
  const session = await loadSession(directory);
  const dueAt = session.refreshedAt + sessionRefreshIntervalMs;
  if (dueAt > Date.now()) return { refreshed: false, nextAt: dueAt };

  await refreshSession(directory, session);
  return { refreshed: true, nextAt: session.refreshedAt + sessionRefreshIntervalMs };
}

async function readLoyaltyData(directory, path) {
  const session = await loadSession(directory);
  // The site sends a flag to the BFF under this header name.
  const getData = () => magnitRequest(session.cookies, path, 'GET', {
    'x-permissions-jwt': 'true',
  });
  let response = await getData();
  if (response.status === 401) {
    await response.body?.cancel();
    await refreshSession(directory, session);
    response = await getData();
  }

  if (!response.ok) throw new Error(`Magnit loyalty API: HTTP ${response.status}`);
  if (updateCookies(session.cookies, response.headers, Date.now())) await saveSession(directory, session);
  return response.json();
}

export async function readBalance(directory) {
  const { totalPointBalance } = await readLoyaltyData(directory, '/webgate/v3/user/balance');
  if (!Number.isFinite(totalPointBalance)) throw new Error('Invalid balance response');
  return totalPointBalance;
}

export async function readPurchases(directory, page) {
  const query = new URLSearchParams({ page: String(page), deviceDate: new Date().toISOString() });
  const { monthlyTotals, nextPage } = await readLoyaltyData(directory, `/webgate/v5/user/transactions?${query}`);
  if (!Array.isArray(monthlyTotals)) throw new Error('Invalid purchase history response');
  const purchases = monthlyTotals.flatMap(group => (group.transactions ?? [])
    .filter(transaction => transaction.type === 'purchase')
    .map(transaction => ({
      id: transaction.actionType === 'detail' && /^[1-9]\d{0,18}$/.test(String(transaction.id))
        ? String(transaction.id)
        : null,
      date: transaction.date,
      label: transaction.header,
      amount: transaction.money?.[0]?.value,
      store: transaction.location,
    })));
  return { purchases, nextPage: Number.isSafeInteger(nextPage) && nextPage > page ? nextPage : null };
}

function benefitLines(entries) {
  return (Array.isArray(entries) ? entries : []).map(({ name, value, description }) => ({ name, value, description }));
}

export async function readPurchase(directory, id) {
  const query = new URLSearchParams({ deviceDate: new Date().toISOString() });
  const detail = await readLoyaltyData(directory, `/webgate/v4/user/transactions/${id}?${query}`);
  if (!Array.isArray(detail.products)) throw new Error('Invalid purchase details response');

  let receiptUrl = null;
  if (detail.digitalReceiptStatus === 'received' && URL.canParse(detail.digitalReceiptUrl)) {
    const url = new URL(detail.digitalReceiptUrl);
    if (url.origin === 'https://middle-api.magnit.ru' && url.pathname === '/v1/receipt' &&
        url.searchParams.get('receiptId') && !url.username && !url.password) {
      receiptUrl = url.href;
    }
  }
  const bonusDetails = Object.values(detail.benefitDetails ?? {})
    .filter(group => group?.listTitle || group?.items?.length)
    .map(group => ({
      title: group.listTitle,
      subtitle: group.listSubtitle,
      total: group.total,
      items: benefitLines(group.items),
    }));

  return {
    title: detail.headerTitle,
    date: detail.dateTime,
    store: detail.storeAddress,
    storeCode: detail.storeCode,
    total: detail.totalValue,
    fullPrice: detail.fullPrice,
    products: detail.products.map(({ name, quantity, unit, unitPrice, totalPrice, code }) => ({
      name, quantity, unit, unitPrice, totalPrice, code,
    })),
    benefitsAdded: benefitLines(detail.benefitsAdded),
    benefitsSpent: benefitLines(detail.benefitsSpend),
    bonusDetails,
    receiptUrl,
  };
}

export async function readCard(directory) {
  const { identifier, totp } = await readLoyaltyData(directory, '/webgate/v1/user/totp');
  if (!/^[0-9]{6,32}$/.test(String(identifier ?? '')) ||
      !/^[0-9]{4,12}$/.test(String(totp ?? ''))) {
    throw new Error('Invalid card response');
  }
  return QRCode.toBuffer(`E${identifier}T${totp}`, {
    type: 'png', errorCorrectionLevel: 'Q', scale: 12, margin: 4,
  });
}
