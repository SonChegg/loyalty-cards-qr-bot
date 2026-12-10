const webApp = window.Telegram?.WebApp;
const authorized = Boolean(webApp?.initData);
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
// Сколько код считается действующим, если сервер не сообщил срок (у «Ленты» срок приходит в ttl).
const codeLifeMs = 60_000;
// Автообновление — не чаще, чем живёт кэш на сервере (45 с).
const autoRefreshMs = 50_000;
const offersFreshMs = 5 * 60_000;
// Последние успешные данные каждой карты; при смене состава данных меняем версию ключа.
const cachePrefix = 'loyalty-cache-v1:';
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const clockDay = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const history = document.getElementById('history');
const historyLink = document.getElementById('history-link');
const purchases = document.getElementById('purchases');
const historyStatus = document.getElementById('history-status');
const more = document.getElementById('more');
const day = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' });
const receiptTime = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });
const rubles = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
const units = { piece: 'шт.', kg: 'кг', kilogram: 'кг', g: 'г', gram: 'г', liter: 'л', l: 'л' };
const dialog = document.getElementById('purchase-dialog');
const purchaseTitle = document.getElementById('purchase-title');
const purchaseContent = document.getElementById('purchase-content');
let nextPage = 1;
let receiptRequest;

const title = document.getElementById('title');
const tabs = [...document.querySelectorAll('#tabs [role="tab"]')];
const panels = {
  magnit: document.getElementById('panel-magnit'),
  x5: document.getElementById('panel-x5'),
  dixy: document.getElementById('panel-dixy'),
  lenta: document.getElementById('panel-lenta'),
};
const titles = { magnit: 'Карта «Магнит»', x5: 'Карта «Пятёрочка»', dixy: 'Карта «Дикси»', lenta: 'Карта «Лента»' };
// Карты магазинов: одна логика, свои элементы, адрес и тексты ошибок. У «Магнита» элементы без префикса.
function store(name, path, fallback, errors, extra = {}) {
  const node = id => document.getElementById((name === 'magnit' ? '' : name + '-') + id);
  return {
    card: node('card'),
    qr: node('qr'),
    balance: node('balance'),
    level: node('level'),
    status: node('status'),
    hint: node('hint'),
    refresh: node('refresh'),
    notice: node('notice'),
    noticeText: node('notice-text'),
    retry: node('retry'),
    path,
    fallback,
    errors: { ...errors, telegram_required: 'Закройте карту и снова откройте её в чате бота.' },
    // dataAt — когда получены данные, которые сейчас на экране (0 — данных нет); fetchedAt — последнее успешное
    // обновление в этом сеансе; triedAt, failures, halted — для пауз между повторами после ошибок.
    dataAt: 0,
    fetchedAt: 0,
    triedAt: 0,
    failures: 0,
    halted: false,
    fromCache: false,
    loading: false,
    codeLifeMs,
    refreshMs: autoRefreshMs,
    // auto — обновлять по таймеру; expires — код на экране со временем перестаёт действовать; force — сервер понимает ?force=1.
    auto: true,
    expires: true,
    force: true,
    loadingText: 'Загружаем QR-код…',
    // Что кладём в кэш: только то, что и так показывается на вкладке.
    keep: ['qr', 'balance'],
    ...extra,
  };
}
const stores = {
  // TOTP «Магнита» обновляем при открытии и по кнопке, как раньше: срок его действия сервер не сообщает.
  magnit: store('magnit', '/magnit/api/card', '«Магнит» не ответил. Попробуйте ещё раз.', {
    session_expired: 'Сессия истекла. Войдите в «Магнит» на сервере.',
  }, { auto: false, expires: false, force: false }),
  x5: store('x5', '/magnit/api/x5/card', 'x5club.ru не ответил. Попробуйте ещё раз.', {
    x5_session_expired: 'Сессия X5 Клуба истекла. Нужна повторная авторизация на x5club.ru — бот пришлёт инструкцию.',
    x5_tunnel_down: 'Нет связи с x5club.ru: туннель на сервере не поднят. Попробуйте позже.',
    x5_not_configured: 'Карта «Пятёрочка» не настроена на сервере.',
  }),
  dixy: store('dixy', '/magnit/api/dixy/card', 'dixy.ru не ответил. Попробуйте ещё раз.', {
    dixy_session_expired: 'Сессия Дикси истекла. Нужен повторный вход на dixy.ru — бот пришлёт инструкцию.',
    dixy_tunnel_down: 'Нет связи с dixy.ru: туннель на сервере не поднят. Попробуйте позже.',
    dixy_not_configured: 'Карта «Дикси» не настроена на сервере.',
  }, { keep: ['qr', 'balance', 'level'] }),
  lenta: store('lenta', '/magnit/api/lenta/card', 'lenta.com не ответил. Попробуйте ещё раз.', {
    lenta_session_expired: 'Сессия Ленты истекла. Нужен повторный вход на lenta.com — бот пришлёт инструкцию.',
    lenta_challenge: 'Лента просит проверку браузера (защита сайта). Нужна свежая выгрузка сессии — бот пришлёт инструкцию.',
    lenta_tunnel_down: 'Нет связи с lenta.com: туннель на сервере не поднят. Попробуйте позже.',
    lenta_not_configured: 'Карта «Лента» не настроена на сервере.',
  }, {
    loadingText: 'Загружаем код карты…',
    render: renderLenta,
    keep: ['barcode', 'qr', 'ttl', 'cardNumber', 'points', 'pointsToExpire', 'pointsExpiry', 'stamps', 'stampsExpiry', 'level'],
  }),
};
const lenta = {
  code: document.getElementById('lenta-code'),
  stamps: document.getElementById('lenta-stamps'),
  pointsNote: document.getElementById('lenta-points-note'),
  stampsNote: document.getElementById('lenta-stamps-note'),
  level: document.getElementById('lenta-level'),
  levelTitle: document.getElementById('lenta-level-title'),
  levelBar: document.getElementById('lenta-level-bar'),
  levelNote: document.getElementById('lenta-level-note'),
  switch: document.getElementById('lenta-switch'),
  images: null,
  kind: 'barcode',
};
const offers = {
  section: document.getElementById('lenta-offers'),
  status: document.getElementById('lenta-offers-status'),
  retry: document.getElementById('lenta-offers-retry'),
  promotions: document.getElementById('lenta-promotions'),
  promotionsList: document.getElementById('lenta-promotions-list'),
  promotionsCount: document.getElementById('lenta-promotions-count'),
  more: document.getElementById('lenta-promotions-more'),
  coupons: document.getElementById('lenta-coupons'),
  couponsList: document.getElementById('lenta-coupons-list'),
  couponsCount: document.getElementById('lenta-coupons-count'),
  items: [],
  loadedAt: 0,
  triedAt: 0,
  loading: false,
};
// «Дикси»: история монет и наклеек, экономия за год.
const dixyHistory = {
  section: document.getElementById('dixy-history'),
  refresh: document.getElementById('dixy-history-refresh'),
  status: document.getElementById('dixy-history-status'),
  retry: document.getElementById('dixy-history-retry'),
  economy: document.getElementById('dixy-economy'),
  economyLabel: document.getElementById('dixy-economy-label'),
  economyTotal: document.getElementById('dixy-economy-total'),
  economyTop: document.getElementById('dixy-economy-top'),
  economyParts: document.getElementById('dixy-economy-parts'),
  lists: {
    coins: { title: 'Монеты', items: [] },
    stickers: { title: 'Наклейки', items: [] },
  },
  dataAt: 0,
  loadedAt: 0,
  triedAt: 0,
  loading: false,
};
for (const [name, list] of Object.entries(dixyHistory.lists)) {
  list.fold = document.getElementById('dixy-' + name);
  list.list = document.getElementById('dixy-' + name + '-list');
  list.count = document.getElementById('dixy-' + name + '-count');
  list.more = document.getElementById('dixy-' + name + '-more');
}
const dixyHistoryCacheKey = cachePrefix + 'dixy-history';
const historyPreview = 10;
const offersPreview = 10;
const couponKinds = { promo: 'Промокод', receipt: 'Купон', scratch: 'Скретч-карта' };
const lentaKindKey = 'lenta-code-kind';
try {
  if (localStorage.getItem(lentaKindKey) === 'qr') lenta.kind = 'qr';
} catch {
  // Хранилище недоступно — показываем штрихкод.
}
const shortDay = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
const tabKey = 'loyalty-tab';
let activeTab = 'magnit';
let refreshTimer = 0;

// Оформление: следуем теме Telegram и красим его шапку/фон в цвет страницы.
function syncTheme() {
  if (!authorized) return;
  try {
    if (webApp.colorScheme) document.documentElement.dataset.theme = webApp.colorScheme;
    if (webApp.isVersionAtLeast?.('6.1')) {
      webApp.setHeaderColor('secondary_bg_color');
      webApp.setBackgroundColor('secondary_bg_color');
    }
    if (webApp.isVersionAtLeast?.('7.10')) webApp.setBottomBarColor?.('secondary_bg_color');
  } catch {
    // Оформление не должно мешать работе карты.
  }
}

syncTheme();
try {
  webApp?.onEvent?.('themeChanged', syncTheme);
} catch {
  // Старый клиент без событий темы.
}
webApp?.ready();
webApp?.expand();

function request(path, signal) {
  const timeout = AbortSignal.timeout(25_000);
  return fetch(path, {
    method: 'POST',
    headers: { Authorization: 'tma ' + webApp.initData },
    signal: signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

// «Лента»: на сайте карта — это PDF417 со строкой кода; QR с той же строкой показываем по желанию.
function showLentaCode() {
  if (!lenta.images) return;
  const kind = lenta.kind;
  stores.lenta.qr.src = 'data:image/png;base64,' + lenta.images[kind];
  lenta.code.dataset.kind = kind;
  lenta.switch.textContent = kind === 'qr' ? 'Показать штрихкод' : 'Показать QR-код';
  lenta.switch.hidden = false;
}

function expiryNote(node, text) {
  node.hidden = !text;
  node.textContent = text;
}

function renderLenta(view, data) {
  view.balance.textContent = Number.isFinite(data.points) ? number.format(data.points) : '—';
  lenta.stamps.textContent = Number.isFinite(data.stamps) ? number.format(data.stamps) : '—';
  const pointsDate = Date.parse(data.pointsExpiry);
  expiryNote(lenta.pointsNote, data.pointsToExpire > 0
    ? number.format(data.pointsToExpire) + (Number.isFinite(pointsDate) ? ' сгорит ' + shortDay.format(pointsDate) : ' скоро сгорит')
    : '');
  const stampsDate = Date.parse(data.stampsExpiry);
  expiryNote(lenta.stampsNote, data.stamps > 0 && Number.isFinite(stampsDate) ? 'сгорят ' + shortDay.format(stampsDate) : '');
  const level = data.level;
  lenta.level.hidden = !(level && level.target > 0);
  if (!lenta.level.hidden) {
    lenta.levelTitle.textContent = 'Потрачено ' + number.format(level.spent) + ' из ' + number.format(level.target) + ' ₽' +
      (level.month ? ' в ' + level.month : '');
    lenta.levelBar.value = Math.max(0, Math.min(100, Math.round(level.spent / level.target * 100)));
    expiryNote(lenta.levelNote, level.left > 0
      ? 'Ещё ' + number.format(level.left) + ' ₽ до ' + (Number.isFinite(level.next) ? level.next + '-й категории кешбэка' : 'следующего уровня')
      : 'Уровень месяца достигнут');
  }
  lenta.images = { barcode: data.barcode, qr: data.qr };
  showLentaCode();
  view.hint.textContent = 'Покажите код на кассе «Ленты»' + (data.cardNumber ? ' · карта ' + data.cardNumber : '');
  // Код одноразовый: сервер сообщает, сколько секунд он ещё действует. Обновляем чуть раньше истечения,
  // но не раньше, чем на сервере устареет кэш (45 с), иначе получим тот же код.
  const ttl = Number.isFinite(data.ttl) && data.ttl > 0 ? data.ttl : codeLifeMs / 1000;
  view.refreshMs = Math.max(10_000, ttl > 55 ? (ttl - 8) * 1000 : ttl * 1000 + 1_500);
}

function readCache(name) {
  try {
    const saved = JSON.parse(localStorage.getItem(cachePrefix + name));
    return saved && Number.isFinite(saved.at) && saved.at <= Date.now() + 60_000 &&
      /^[A-Za-z\d+/=]+$/.test(saved.data?.qr ?? '') ? saved : null;
  } catch {
    return null;
  }
}

function writeCache(name, at, data) {
  try {
    localStorage.setItem(cachePrefix + name, JSON.stringify({
      at,
      data: Object.fromEntries(stores[name].keep.map(key => [key, data[key]])),
    }));
  } catch {
    // Хранилище недоступно или переполнено — работаем без кэша.
  }
}

function stamp(time) {
  return (new Date(time).toDateString() === new Date().toDateString() ? clock : clockDay).format(time);
}

const appVisible = () => !document.hidden && webApp?.isActive !== false;

// Код из кэша (а у карт с одноразовым кодом — и код на экране) старше срока годности за рабочий не выдаём.
function expired(view) {
  return view.dataAt > 0 && (view.expires || view.fromCache) && Date.now() - view.dataAt > view.codeLifeMs;
}

function showValidity(view) {
  if (!view.dataAt) return;
  const stale = expired(view);
  view.card.toggleAttribute('data-stale', stale);
  view.status.hidden = !stale;
  view.hint.hidden = stale;
  if (stale) view.status.textContent = view.loading ? 'Обновляется…' : 'Код устарел — обновите его перед показом на кассе.';
}

// Рисует данные карты: свежие с сервера или последние успешные из кэша (at — когда они получены).
function paint(view, data, at) {
  const previous = view.qr.getAttribute('src');
  if (view.render) view.render(view, data);
  else {
    view.balance.textContent = Number.isFinite(data.balance) ? number.format(data.balance) : 'Недоступен';
    if (view.level) {
      view.level.hidden = !data.level;
      view.level.textContent = data.level ? 'Уровень: ' + data.level : '';
    }
    view.qr.src = 'data:image/png;base64,' + data.qr;
  }
  view.dataAt = at;
  view.codeLifeMs = Number.isFinite(data.ttl) && data.ttl > 0 ? data.ttl * 1000 : codeLifeMs;
  if (previous && view.qr.getAttribute('src') !== previous) {
    // Новый код проявляется поверх старого, без пустого экрана.
    view.qr.classList.remove('swap');
    void view.qr.offsetWidth;
    view.qr.classList.add('swap');
  }
  view.qr.hidden = false;
  view.card.dataset.state = 'ready';
  showValidity(view);
}

// Ошибка обновления. Если на экране есть данные, оставляем их с неброской пометкой; иначе показываем ошибку.
function fail(view, message, { reason = false, halt = false } = {}) {
  view.failures += 1;
  view.halted = halt;
  if (!view.dataAt) {
    view.qr.hidden = true;
    view.hint.hidden = true;
    view.status.hidden = false;
    view.card.dataset.state = 'error';
    view.status.textContent = message;
    return;
  }
  view.noticeText.textContent = 'Данные от ' + stamp(view.dataAt) + ', обновить не удалось' + (reason ? '. ' + message : '');
  view.notice.hidden = false;
}

// Через сколько пора обновлять карту: после ошибок — с растущей паузой, после отказа в доступе — только вручную.
function dueIn(view, now) {
  if (view.halted) return Infinity;
  if (view.failures) return view.triedAt + Math.min(30_000 * 2 ** (view.failures - 1), 300_000) - now;
  return view.fetchedAt ? view.fetchedAt + view.refreshMs - now : 0;
}

// Один таймер на всё приложение и только для открытой видимой вкладки: будит к обновлению кода
// или к моменту, когда код на экране перестанет действовать.
function arm() {
  clearTimeout(refreshTimer);
  const view = stores[activeTab];
  if (!authorized || !appVisible() || view.loading) return;
  const now = Date.now();
  const flip = view.dataAt && !expired(view) && (view.expires || view.fromCache) ? view.dataAt + view.codeLifeMs - now + 50 : Infinity;
  const wait = Math.min(view.auto ? dueIn(view, now) : Infinity, flip);
  if (wait === Infinity) return;
  refreshTimer = setTimeout(() => {
    showValidity(view);
    if (view === stores[activeTab] && view.auto && appVisible() && dueIn(view, Date.now()) <= 0) void loadStoreCard(activeTab);
    else arm();
  }, Math.max(wait, 250));
}

// Открыли вкладку или вернулись в приложение: обновляем, если пришло время, иначе просто заводим таймер.
function refreshIfDue() {
  const view = stores[activeTab];
  if (!authorized || !appVisible()) return;
  const now = Date.now();
  if (view.halted ? now - view.triedAt > 60_000 : dueIn(view, now) <= 0) void loadStoreCard(activeTab);
  else {
    showValidity(view);
    arm();
  }
}

// Данные на экране (в том числе из кэша) остаются, пока не придут новые; force — по кнопке «Обновить».
async function loadStoreCard(name, force = false) {
  const view = stores[name];
  if (view.loading) return;
  view.loading = true;
  view.triedAt = Date.now();
  view.refresh.disabled = true;
  view.retry.disabled = true;
  view.card.setAttribute('aria-busy', 'true');
  if (view.dataAt) showValidity(view);
  else {
    view.qr.hidden = true;
    view.hint.hidden = true;
    view.status.hidden = false;
    view.status.textContent = view.loadingText;
    view.card.dataset.state = 'loading';
  }
  try {
    const response = await request(view.path + (force && view.force ? '?force=1' : ''));
    const data = await response.json();
    if (!response.ok) {
      fail(view, view.errors[data.error] ?? view.fallback, {
        reason: Boolean(view.errors[data.error]),
        halt: response.status === 403 || response.status === 409 || /_not_configured$/.test(data.error ?? ''),
      });
      return;
    }
    const at = Date.now();
    view.fetchedAt = at;
    view.failures = 0;
    view.halted = false;
    view.fromCache = false;
    view.notice.hidden = true;
    paint(view, data, at);
    writeCache(name, at, data);
  } catch {
    fail(view, 'Не удалось загрузить карту. Попробуйте ещё раз.');
  } finally {
    view.loading = false;
    view.card.removeAttribute('aria-busy');
    view.refresh.disabled = false;
    view.retry.disabled = false;
    showValidity(view);
    arm();
  }
}

function offerRow(name, value, details) {
  const item = document.createElement('li');
  const row = element('div', '', 'purchase offer');
  row.append(
    element('span', name, 'purchase-name'),
    element('span', value, 'purchase-amount'),
    element('span', details.filter(Boolean).join(' · '), 'purchase-details'),
  );
  item.append(row);
  return item;
}

// Срок приходит как «2026-12-16 23:59:59» (или ISO): берём дату как есть, без пересчёта поясов.
function until(date) {
  const [, , month, dayOfMonth] = /^(\d{4})-(\d{2})-(\d{2})/.exec(date ?? '') ?? [];
  return month ? 'до ' + dayOfMonth + '.' + month : '';
}

function showPromotions(all) {
  const items = all ? offers.items : offers.items.slice(0, offersPreview);
  offers.promotionsList.replaceChildren(...items.map(item => offerRow(item.title || 'Акция', item.discount ?? '',
    [item.type === 'delivery' ? 'доставка' : '', item.restriction, until(item.until), item.code ? 'код ' + item.code : ''])));
  offers.more.hidden = all || offers.items.length <= offersPreview;
  offers.more.textContent = 'Показать все · ' + offers.items.length;
}

function renderOffers(data) {
  offers.items = Array.isArray(data.promotions) ? data.promotions : [];
  offers.promotions.hidden = false;
  offers.promotionsCount.textContent = offers.items.length ? String(offers.items.length) : 'нет';
  showPromotions(false);
  const coupons = Array.isArray(data.coupons) ? data.coupons : [];
  offers.coupons.hidden = false;
  offers.couponsCount.textContent = data.couponsError ? 'недоступны' : coupons.length ? String(coupons.length) : 'нет';
  offers.couponsList.replaceChildren(...coupons.map(item => offerRow(item.title || couponKinds[item.kind] || 'Купон', item.discount ?? '',
    [item.title ? couponKinds[item.kind] : '', item.text, until(item.until), item.code ? 'код ' + item.code : ''])));
}

// «Лента»: персональные акции и купоны. Загружаются при открытии вкладки, не чаще раза в 5 минут.
async function loadOffers(manual = false) {
  const now = Date.now();
  if (offers.loading || (!manual && now - Math.max(offers.loadedAt, offers.triedAt) < (offers.loadedAt >= offers.triedAt ? offersFreshMs : 60_000))) return;
  offers.loading = true;
  offers.triedAt = now;
  offers.retry.hidden = true;
  if (!offers.loadedAt) {
    offers.status.hidden = false;
    offers.status.textContent = 'Загружаем акции…';
  }
  try {
    const response = await request('/magnit/api/lenta/offers');
    const data = await response.json();
    if (!response.ok) throw new Error('Offers request failed');
    renderOffers(data);
    offers.loadedAt = Date.now();
    offers.status.hidden = true;
  } catch {
    if (!offers.loadedAt) {
      offers.status.textContent = 'Не удалось загрузить акции.';
      offers.retry.hidden = false;
    }
  } finally {
    offers.loading = false;
  }
}

function showEntries(list, all) {
  const items = all ? list.items : list.items.slice(0, historyPreview);
  list.list.replaceChildren(...items.map(item => {
    const row = element('div', '', 'purchase entry');
    const spent = item.amount < 0;
    row.append(
      element('span', item.title || 'Операция', 'purchase-name'),
      element('span', (spent ? '−' : '+') + number.format(Math.abs(item.amount)), 'purchase-amount ' + (spent ? 'spent' : 'gain')),
      element('span', item.date ?? '', 'purchase-details'),
    );
    const line = document.createElement('li');
    line.append(row);
    return line;
  }));
  list.more.hidden = all || list.items.length <= historyPreview;
  list.more.textContent = 'Показать все · ' + list.items.length;
}

const entryOk = item => item && typeof item.title === 'string' && typeof item.date === 'string' && Number.isFinite(item.amount);

// Рисует историю «Дикси»: свежую с сервера или последнюю успешную из кэша (at — когда она получена).
function renderDixyHistory(data, at) {
  const economy = data.economy && Number.isFinite(data.economy.total) ? data.economy : null;
  dixyHistory.economy.hidden = false;
  dixyHistory.economyLabel.textContent = economy
    ? 'Сэкономлено ' + (economy.periodLabel || (economy.year ? 'в ' + economy.year : 'за год'))
    : 'Экономия за год сейчас недоступна';
  dixyHistory.economyTotal.hidden = !economy;
  dixyHistory.economyTotal.textContent = economy ? number.format(economy.total) + ' ₽' : '';
  dixyHistory.economyTop.hidden = !economy?.topCategory;
  dixyHistory.economyTop.textContent = economy?.topCategory ? 'Чаще всего: ' + economy.topCategory : '';
  const parts = economy ? [['По товарам', economy.byGoods],
    ['Клуб Друзей', economy.fromKb], ['Прочее', economy.other]].filter(([, value]) => Number.isFinite(value) && value > 0) : [];
  dixyHistory.economyParts.hidden = !parts.length;
  dixyHistory.economyParts.replaceChildren(...parts.map(([name, value]) => {
    const part = document.createElement('div');
    part.append(element('dt', name), element('dd', number.format(value) + ' ₽'));
    return part;
  }));
  for (const [name, list] of Object.entries(dixyHistory.lists)) {
    const expanded = list.items.length > historyPreview && list.more.hidden;
    list.items = Array.isArray(data[name]) ? data[name].filter(entryOk) : [];
    list.fold.hidden = false;
    list.count.textContent = !Array.isArray(data[name]) ? 'недоступны' : list.items.length ? String(list.items.length) : 'нет';
    // Раскрытый список при фоновом обновлении не сворачиваем.
    showEntries(list, expanded);
  }
  dixyHistory.dataAt = at;
  dixyHistory.status.hidden = true;
  dixyHistory.retry.hidden = true;
  dixyHistory.refresh.hidden = false;
}

function readDixyHistoryCache() {
  try {
    const saved = JSON.parse(localStorage.getItem(dixyHistoryCacheKey));
    return saved && Number.isFinite(saved.at) && saved.at <= Date.now() + 60_000 && saved.data && typeof saved.data === 'object'
      ? saved : null;
  } catch {
    return null;
  }
}

// «Дикси»: история и экономия. Загружаются при открытии вкладки (после карты), при возврате в приложение
// и по кнопке; не чаще раза в 5 минут. Таймера нет. Ошибка истории карту не затрагивает.
async function loadDixyHistory(manual = false) {
  const now = Date.now();
  const state = dixyHistory;
  if (state.loading || (!manual && now - Math.max(state.loadedAt, state.triedAt) < (state.loadedAt >= state.triedAt ? offersFreshMs : 60_000))) return;
  state.loading = true;
  state.triedAt = now;
  state.retry.hidden = true;
  state.refresh.disabled = true;
  state.refresh.setAttribute('aria-busy', 'true');
  if (state.dataAt) state.status.hidden = true;
  else {
    state.status.hidden = false;
    state.status.textContent = 'Загружаем историю…';
    state.section.toggleAttribute('data-loading', true);
  }
  let message = 'Не удалось загрузить историю. Попробуйте ещё раз.';
  try {
    const response = await request('/magnit/api/dixy/history' + (manual ? '?force=1' : ''));
    const data = await response.json();
    if (!response.ok) {
      if (stores.dixy.errors[data.error]) message = stores.dixy.errors[data.error];
      throw new Error('History request failed');
    }
    const at = Date.now();
    renderDixyHistory(data, at);
    state.loadedAt = at;
    try {
      localStorage.setItem(dixyHistoryCacheKey, JSON.stringify({ at, data }));
    } catch {
      // Хранилище недоступно или переполнено — работаем без кэша.
    }
  } catch {
    state.status.hidden = false;
    if (state.dataAt) state.status.textContent = 'Данные от ' + stamp(state.dataAt) + ', обновить не удалось.';
    else {
      state.status.textContent = message;
      state.retry.hidden = false;
    }
  } finally {
    state.loading = false;
    state.section.removeAttribute('data-loading');
    state.refresh.disabled = false;
    state.refresh.removeAttribute('aria-busy');
  }
}

function selectTab(name, { focus = false, remember = true } = {}) {
  if (!panels[name]) name = 'magnit';
  activeTab = name;
  for (const tab of tabs) {
    const selected = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected && focus) tab.focus();
    if (selected) tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== name;
  title.textContent = titles[name];
  // История покупок есть только у «Магнита», акции и купоны — только у «Ленты», история и экономия — у «Дикси».
  dixyHistory.section.hidden = !authorized || name !== 'dixy';
  history.hidden = !authorized || name !== 'magnit';
  historyLink.hidden = history.hidden;
  offers.section.hidden = !authorized || name !== 'lenta';
  if (remember) {
    try {
      localStorage.setItem(tabKey, name);
    } catch {
      // Хранилище недоступно — просто не запоминаем выбор.
    }
  }
  refreshIfDue();
  if (authorized && name === 'lenta') void loadOffers();
  if (authorized && name === 'dixy') void loadDixyHistory();
}

function savedTab() {
  try {
    return localStorage.getItem(tabKey);
  } catch {
    return null;
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab.dataset.tab));
  tab.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    selectTab(next.dataset.tab, { focus: true });
  });
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function purchaseRow({ id, label, date, amount, store }) {
  const item = document.createElement('li');
  const row = element(id ? 'button' : 'div', '', 'purchase');
  if (id) {
    row.type = 'button';
    row.setAttribute('aria-haspopup', 'dialog');
    row.addEventListener('click', () => openPurchase(id, label));
  }
  const timestamp = Date.parse(date);
  const details = [Number.isFinite(timestamp) ? day.format(timestamp) : '', store].filter(Boolean).join(' · ');
  row.append(
    element('span', label || 'Покупка', 'purchase-name'),
    element('span', amount, 'purchase-amount'),
    element('span', details, 'purchase-details'),
  );
  item.append(row);
  return item;
}

function addReceiptLines(target, title, rows, subtitle) {
  if (!rows.length) return;
  const section = element('section', '', 'receipt-section');
  if (title) section.append(element('h3', title));
  if (subtitle) section.append(element('p', subtitle, 'receipt-meta'));
  const list = element('dl', '', 'receipt-lines');
  for (const { name, value, description } of rows) {
    const term = element('dt', name);
    if (description) term.append(element('p', description, 'receipt-meta'));
    list.append(term, element('dd', value));
  }
  section.append(list);
  target.append(section);
}

function renderPurchase(purchase) {
  const receiptDate = purchase.date ?? '';
  const timestamp = Date.parse(/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(receiptDate) ? receiptDate + 'Z' : receiptDate);
  const summary = element('div', '', 'receipt-summary');
  summary.append(element('p', purchase.total, 'receipt-total'));
  if (Number.isFinite(timestamp)) summary.append(element('p', receiptTime.format(timestamp), 'receipt-meta'));
  if (purchase.store) summary.append(element('p', purchase.store));
  if (purchase.storeCode) summary.append(element('p', 'Магазин № ' + purchase.storeCode, 'receipt-meta'));
  purchaseContent.replaceChildren(summary);

  const products = element('section', '', 'receipt-section');
  products.append(element('h3', 'Товары'));
  if (purchase.products.length) {
    const list = element('ul', '', 'products');
    for (const product of purchase.products) {
      const row = element('li', '', 'product');
      const quantity = Number.isFinite(product.quantity)
        ? [number.format(product.quantity), units[product.unit] ?? product.unit].filter(Boolean).join(' ')
        : '';
      const unitPrice = Number.isFinite(product.unitPrice) ? rubles.format(product.unitPrice / 100) : '';
      const info = [[quantity, unitPrice].filter(Boolean).join(' × '), product.code ? 'Артикул ' + product.code : '']
        .filter(Boolean).join(' · ');
      row.append(
        element('span', product.name, 'product-name'),
        element('span', Number.isFinite(product.totalPrice) ? rubles.format(product.totalPrice / 100) : '', 'product-price'),
        element('span', info, 'product-meta'),
      );
      list.append(row);
    }
    products.append(list);
  } else {
    products.append(element('p', 'Список товаров недоступен.', 'receipt-meta'));
  }
  purchaseContent.append(products);
  if (purchase.fullPrice && purchase.fullPrice !== purchase.total) {
    addReceiptLines(purchaseContent, 'Сумма покупки', [
      { name: 'Полная стоимость', value: purchase.fullPrice },
      { name: 'Итого', value: purchase.total },
    ]);
  }
  addReceiptLines(purchaseContent, 'Начислено', purchase.benefitsAdded);
  addReceiptLines(purchaseContent, 'Списано', purchase.benefitsSpent);
  for (const group of purchase.bonusDetails) {
    const rows = group.items.length ? group.items : group.total ? [{ name: 'Итого', value: group.total }] : [];
    addReceiptLines(purchaseContent, group.title, rows, group.subtitle);
  }
  if (purchase.receiptUrl) {
    const link = element('a', 'Открыть электронный чек', 'receipt-link');
    link.href = purchase.receiptUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (webApp?.openLink) {
      link.addEventListener('click', event => {
        event.preventDefault();
        webApp.openLink(purchase.receiptUrl);
      });
    }
    purchaseContent.append(link);
  }
}

async function openPurchase(id, label) {
  receiptRequest?.abort();
  const controller = new AbortController();
  receiptRequest = controller;
  purchaseTitle.textContent = label || 'Покупка';
  purchaseContent.replaceChildren(element('p', 'Загружаем покупку…', 'receipt-meta receipt-loading'));
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  webApp.BackButton?.show();
  try {
    const response = await request('/magnit/api/purchase?id=' + encodeURIComponent(id), controller.signal);
    const purchase = await response.json();
    if (!response.ok) throw new Error('Purchase request failed');
    if (!controller.signal.aborted) {
      purchaseTitle.textContent = purchase.title || label || 'Покупка';
      renderPurchase(purchase);
    }
  } catch {
    if (!controller.signal.aborted) {
      const retry = element('button', 'Повторить');
      retry.type = 'button';
      retry.addEventListener('click', () => openPurchase(id, label));
      purchaseContent.replaceChildren(element('p', 'Не удалось загрузить покупку.', 'history-status'), retry);
    }
  }
}

async function loadHistory() {
  if (nextPage === null || more.disabled) return;
  more.disabled = true;
  historyStatus.hidden = false;
  historyStatus.textContent = 'Загружаем покупки…';
  history.toggleAttribute('data-loading', purchases.childElementCount === 0);
  try {
    const response = await request('/magnit/api/history?page=' + nextPage);
    if (!response.ok) throw new Error('History request failed');
    const data = await response.json();
    for (const purchase of data.purchases) purchases.append(purchaseRow(purchase));
    nextPage = data.nextPage;
    historyStatus.hidden = purchases.childElementCount > 0;
    historyStatus.textContent = nextPage === null ? 'Покупок пока нет.' : 'На этой странице покупок нет.';
    more.hidden = nextPage === null;
    more.textContent = 'Ещё покупки';
  } catch {
    historyStatus.textContent = 'Не удалось загрузить покупки.';
    more.hidden = false;
    more.textContent = 'Повторить';
  } finally {
    history.removeAttribute('data-loading');
    more.disabled = false;
  }
}

if (authorized) {
  for (const [name, view] of Object.entries(stores)) {
    view.refresh.addEventListener('click', () => loadStoreCard(name, true));
    view.retry.addEventListener('click', () => loadStoreCard(name, true));
    // Сразу показываем последние успешные данные; свежие подтянутся, когда вкладку откроют.
    const saved = readCache(name);
    if (!saved) continue;
    try {
      view.fromCache = true;
      paint(view, saved.data, saved.at);
    } catch {
      view.dataAt = 0;
      view.fromCache = false;
      view.qr.hidden = true;
      view.card.dataset.state = 'loading';
    }
  }
  lenta.switch.addEventListener('click', () => {
    lenta.kind = lenta.kind === 'qr' ? 'barcode' : 'qr';
    try {
      localStorage.setItem(lentaKindKey, lenta.kind);
    } catch {
      // Хранилище недоступно — выбор действует до закрытия.
    }
    showLentaCode();
  });
  offers.more.addEventListener('click', () => showPromotions(true));
  offers.retry.addEventListener('click', () => loadOffers(true));
  for (const list of Object.values(dixyHistory.lists)) list.more.addEventListener('click', () => showEntries(list, true));
  dixyHistory.refresh.addEventListener('click', () => loadDixyHistory(true));
  dixyHistory.retry.addEventListener('click', () => loadDixyHistory(true));
  // Последняя успешная история — сразу из кэша; свежая подтянется, когда откроют вкладку.
  const savedHistory = readDixyHistoryCache();
  if (savedHistory) {
    try {
      renderDixyHistory(savedHistory.data, savedHistory.at);
    } catch {
      dixyHistory.dataAt = 0;
    }
  }
  // Вернулись в Mini App — код мог устареть; ушли — таймер не нужен.
  const resume = () => {
    if (appVisible()) {
      refreshIfDue();
      if (activeTab === 'dixy') void loadDixyHistory();
    } else clearTimeout(refreshTimer);
  };
  document.addEventListener('visibilitychange', resume);
  try {
    webApp.onEvent?.('activated', resume);
    webApp.onEvent?.('deactivated', resume);
    webApp.onEvent?.('viewportChanged', event => { if (event?.isStateStable !== false) resume(); });
  } catch {
    // Старый клиент без этих событий: хватает visibilitychange.
  }
  selectTab(savedTab() ?? 'magnit', { remember: false });
  historyLink.addEventListener('click', () => history.scrollIntoView());
  more.addEventListener('click', loadHistory);
  document.getElementById('close-purchase').addEventListener('click', () => dialog.close());
  webApp.BackButton?.onClick(() => { if (dialog.open) dialog.close(); });
  dialog.addEventListener('close', () => {
    receiptRequest?.abort();
    purchaseContent.replaceChildren();
    webApp.BackButton?.hide();
  });
  void loadHistory();
} else {
  for (const view of Object.values(stores)) {
    view.status.textContent = 'Откройте карту через кнопку «Карта и баллы» в Telegram.';
    view.refresh.hidden = true;
    view.card.dataset.state = 'idle';
  }
  selectTab(savedTab() ?? 'magnit', { remember: false });
}
