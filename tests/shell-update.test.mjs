import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createShellReload, shouldReloadForShellUpdate } from '../public/shell-update.js';
import { statusCornerReserve } from '../public/pwa.js';

test('a wide sideways phone reserves the top-right corner and a computer does not', () => {
  const phone = {coarse: true, landscape: true, wide: true, short: true};
  assert.equal(statusCornerReserve(phone), 96);
  assert.equal(statusCornerReserve({...phone, coarse: false}), 0);
  assert.equal(statusCornerReserve({...phone, landscape: false}), 0);
  assert.equal(statusCornerReserve({...phone, wide: false}), 0);
  assert.equal(statusCornerReserve({...phone, short: false}), 0);
});

test('an installed app reloads for a new shell and the first visit does not', () => {
  assert.equal(shouldReloadForShellUpdate({hadController: true, refreshing: false, online: true}), true);
  assert.equal(shouldReloadForShellUpdate({hadController: false, refreshing: false, online: true}), false);
  assert.equal(shouldReloadForShellUpdate({hadController: true, refreshing: true, online: true}), false);
  assert.equal(shouldReloadForShellUpdate({hadController: true, refreshing: false, online: false}), false);
});

test('the service worker revalidates the shell and carries a stable stamp', async () => {
  const sw = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /\/\* shell:[0-9a-f]{16} \*\//);
  assert.match(sw, /cache:'no-cache'/);
  assert.doesNotMatch(sw, /cache:'no-store'/);
  assert.doesNotMatch(sw, /return\(await cache\.match\(url\.pathname\)\)\|\|fetch\(request\)/);
});

async function loadWorker(network) {
  const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  const stored = new Map(), handlers = {}, requests = [];
  const cache = {put: async (key, response) => { stored.set(key, await response.text()); }, match: async key => stored.has(key) ? new Response(stored.get(key)) : undefined, addAll: async () => {}};
  const scope = {
    self: {addEventListener: (type, handler) => { handlers[type] = handler; }, location: {origin: 'https://chat.test'}},
    importScripts: () => {}, PWA_CACHE: 'agentpeerchat-shell-test', PWA_ASSETS: ['/app.js', '/index.html', '/style.css', '/icon-192.png', '/manifest.webmanifest'],
    caches: {open: async () => cache}, fetch: async (request, init) => { requests.push({url: request.url, init}); return network(request, init); },
    URL, Response, AbortSignal
  };
  new Function(...Object.keys(scope), source)(...Object.values(scope));
  const visit = async (path, mode = 'no-cors') => { let reply; handlers.fetch({request: {method: 'GET', url: 'https://chat.test' + path, mode}, respondWith: promise => { reply = promise; }}); return reply && (await reply).text(); };
  return {stored, requests, visit};
}
const reply = (body, extra = {}) => {
  const {headers, status, ...rest} = extra;
  const init = {};
  if (headers) init.headers = headers;
  if (status) init.status = status;
  return Object.assign(new Response(body, init), rest);
};

test('only the app page refreshes the cached shell page', async () => {
  const worker = await loadWorker(request => reply(new URL(request.url).pathname, {headers: {'Content-Type': 'text/html; charset=utf-8'}}));
  for (const page of ['/deployment.html', '/server-deployment.html', '/product.html', '/protocol.html']) await worker.visit(page, 'navigate');
  assert.equal(worker.stored.has('/index.html'), false);
  await worker.visit('/', 'navigate');
  assert.equal(worker.stored.get('/index.html'), '/');
});

test('a plain HTML login page is not cached as the app script', async () => {
  const worker = await loadWorker(() => reply('<html>login</html>', {headers: {'Content-Type': 'text/html'}}));
  worker.stored.set('/app.js', 'cached app');
  assert.equal(await worker.visit('/app.js'), '<html>login</html>');
  assert.equal(worker.stored.get('/app.js'), 'cached app');
});

test('a javascript response is cached for the app script', async () => {
  const worker = await loadWorker(() => reply('export const ready = true;', {headers: {'Content-Type': 'text/javascript; charset=utf-8'}}));
  assert.equal(await worker.visit('/app.js'), 'export const ready = true;');
  assert.equal(worker.stored.get('/app.js'), 'export const ready = true;');
});

test('other shell files are cached only when the content type matches', async () => {
  const types = {'/style.css': 'text/css', '/icon-192.png': 'image/png', '/manifest.webmanifest': 'application/manifest+json'};
  const worker = await loadWorker(request => reply('asset', {headers: {'Content-Type': types[new URL(request.url).pathname]}}));
  for (const path of Object.keys(types)) {
    assert.equal(await worker.visit(path), 'asset');
    assert.equal(worker.stored.get(path), 'asset');
  }
  const portal = await loadWorker(() => reply('<html>login</html>', {headers: {'Content-Type': 'text/html'}}));
  for (const path of Object.keys(types)) {
    assert.equal(await portal.visit(path), '<html>login</html>');
    assert.equal(portal.stored.has(path), false);
  }
});

test('a navigation is cached only when the page is HTML', async () => {
  const worker = await loadWorker(() => reply('not a page', {headers: {'Content-Type': 'text/plain'}}));
  assert.equal(await worker.visit('/', 'navigate'), 'not a page');
  assert.equal(worker.stored.has('/index.html'), false);
});

test('shell files revalidate with a timeout and a redirected portal page is never stored', async () => {
  const worker = await loadWorker(() => reply('<html>portal</html>', {redirected: true}));
  worker.stored.set('/app.js', 'cached app');
  assert.equal(await worker.visit('/app.js'), 'cached app');
  assert.equal(worker.stored.get('/app.js'), 'cached app');
  assert.equal(worker.requests[0].init.cache, 'no-cache');
  assert.ok(worker.requests[0].init.signal instanceof AbortSignal);
});

test('the first worker does not reload, and a later one waits out typing, sending, and offline', () => {
  const loads = [];
  let online = true, sending = false, typing = false, hidden = false;
  const first = createShellReload({controlled: false, online: () => online, sending: () => sending, typing: () => typing, hidden: () => hidden, reload: () => loads.push('first')});
  assert.equal(first.controllerChanged(), false);
  assert.equal(first.controllerChanged(), true);
  assert.deepEqual(loads, ['first']);

  loads.length = 0;
  typing = true;
  const later = createShellReload({controlled: true, online: () => online, sending: () => sending, typing: () => typing, hidden: () => hidden, reload: () => loads.push('later')});
  assert.equal(later.controllerChanged(), false);
  hidden = true;
  assert.equal(later.retry(), true);
  assert.equal(later.retry(), false);

  loads.length = 0;
  hidden = false; sending = true; typing = false; online = false;
  const held = createShellReload({controlled: true, online: () => online, sending: () => sending, typing: () => typing, hidden: () => hidden, reload: () => loads.push('held')});
  assert.equal(held.controllerChanged(), false);
  online = true;
  assert.equal(held.retry(), false);
  sending = false;
  assert.equal(held.retry(), true);
  assert.deepEqual(loads, ['held']);
});

test('a shell file that times out falls back to the cached copy', async () => {
  const worker = await loadWorker((request, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))));
  worker.stored.set('/app.js', 'cached app');
  const started = Date.now(), hold = setTimeout(() => {}, 6000);
  try { assert.equal(await worker.visit('/app.js'), 'cached app'); } finally { clearTimeout(hold); }
  assert.ok(Date.now() - started < 6000);
});
