import { openBrowser, profileUrl, saveBrowserSession } from './magnit.mjs';

const directory = process.env.MAGNIT_BOT_STATE;
const browser = await openBrowser(directory, false);
let saving = Promise.resolve();
browser.on('response', response => {
  if (response.url() !== new URL('/_auth/signin', profileUrl).href || !response.ok() ||
      response.request().method() !== 'POST') return;
  saving = saving.then(async () => {
    if ((await response.json()).authorized !== true) return;
    await saveBrowserSession(browser, directory);
    console.log('Сессия «Магнита» сохранена для бота.');
  }).catch(() => console.error('Не удалось сохранить сессию «Магнита».'));
});
const close = () => { void saving.then(() => browser.close()); };
process.on('SIGTERM', close);
process.on('SIGINT', close);
const closed = new Promise(resolve => browser.once('close', resolve));
const page = browser.pages()[0] ?? await browser.newPage();
await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 })
  .catch(() => console.error('Страница не загрузилась. Попробуйте обновить её в браузере.'));
await closed;
await saving;
