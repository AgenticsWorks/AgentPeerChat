import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createShellReload, shouldReloadForShellUpdate, textControlBusy } from '../public/shell-update.js';
import { statusCornerReserve } from '../public/pwa.js';

test('a sideways phone reserves the top-right corner and a small tablet does not', () => {
  const phone = {coarse: true, landscape: true, width: 844, height: 390};
  assert.equal(statusCornerReserve(phone), 96);
  assert.equal(statusCornerReserve({...phone, height: 500}), 96);
  assert.equal(statusCornerReserve({...phone, height: 501}), 0);
  assert.equal(statusCornerReserve({...phone, width: 1024, height: 768}), 0);
  assert.equal(statusCornerReserve({...phone, coarse: false}), 0);
  assert.equal(statusCornerReserve({...phone, landscape: false}), 0);
  assert.equal(statusCornerReserve({...phone, width: 800}), 0);
});

test('the fold layout stays in CSS and the corner reserve is not a tall landscape rule', async () => {
  const css = await readFile(new URL('../public/chat-workspace.css', import.meta.url), 'utf8');
  assert.match(css, /@media\(horizontal-viewport-segments:2\) and \(vertical-viewport-segments:1\)/);
  assert.match(css, /@media\(vertical-viewport-segments:2\) and \(horizontal-viewport-segments:1\)/);
  assert.doesNotMatch(css, /max-height:\s*800px/);
  assert.doesNotMatch(css, /orientation:\s*landscape/);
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

const SHELL_FILES = ['/app.js', '/index.html', '/style.css', '/icon-192.png', '/manifest.webmanifest'];
function contentType(path) {
  if (path === '/' || path.endsWith('.html')) return 'text/html';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'text/javascript';
  if (path.endsWith('.css')) return 'text/css';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webmanifest')) return 'application/manifest+json';
  return 'application/octet-stream';
}
function readyNames(worker) {
  return [...worker.stores.keys()].filter(name => worker.stores.get(name).has('/_shell-ready')).sort();
}
async function loadWorker(network) {
  const source = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  const stores = new Map(), handlers = {}, requests = [];
  let skipped = false;
  const bucket = name => { if (!stores.has(name)) stores.set(name, new Map()); return stores.get(name); };
  const stored = bucket('agentpeerchat-shell-test');
  const cacheApi = name => ({
    put: async (key, response) => { storedFor(name).set(String(key), await response.text()); },
    match: async key => storedFor(name).has(String(key)) ? new Response(storedFor(name).get(String(key))) : undefined,
    delete: async key => storedFor(name).delete(String(key))
  });
  const storedFor = name => bucket(name);
  const scope = {
    self: {
      addEventListener: (type, handler) => { handlers[type] = handler; },
      location: {origin: 'https://chat.test'},
      skipWaiting: async () => { skipped = true; },
      clients: {claim: async () => {}, matchAll: async () => []}
    },
    importScripts: () => {}, PWA_CACHE: 'agentpeerchat-shell-test', PWA_ASSETS: SHELL_FILES,
    caches: {
      open: async name => cacheApi(name),
      keys: async () => [...stores.keys()],
      delete: async name => stores.delete(name)
    },
    fetch: async (request, init) => { requests.push({url: request.url, init}); return network(request, init); },
    URL, Response, Request, AbortSignal
  };
  new Function(...Object.keys(scope), source)(...Object.values(scope));
  const background = [];
  const visit = async (path, mode = 'no-cors') => {
    let reply;
    handlers.fetch({request: {method: 'GET', url: 'https://chat.test' + path, mode}, respondWith: promise => { reply = promise; }, waitUntil: promise => { background.push(Promise.resolve(promise).catch(() => {})); }});
    return reply && (await reply).text();
  };
  const settle = () => Promise.all(background);
  const install = async () => { let done; handlers.install({waitUntil: promise => { done = promise; }}); await done; };
  const activate = async () => { let done; handlers.activate({waitUntil: promise => { done = promise; }}); await done; };
  return {stored, requests, visit, settle, install, activate, stores, skipped: () => skipped};
}
const reply = (body, extra = {}) => {
  const {headers, status, ...rest} = extra;
  const init = {};
  if (headers) init.headers = headers;
  if (status) init.status = status;
  return Object.assign(new Response(body, init), rest);
};

test('only the app page refreshes the cached shell page', async () => {
  const worker = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    return reply(path, {headers: {'Content-Type': contentType(path) + '; charset=utf-8'}});
  });
  for (const page of ['/deployment.html', '/server-deployment.html', '/product.html', '/protocol.html']) await worker.visit(page, 'navigate');
  assert.equal(worker.stored.has('/index.html'), false);
  assert.equal(await worker.visit('/', 'navigate'), '/');
  await worker.settle();
  assert.equal(readyNames(worker).length, 1);
  assert.equal(worker.stores.get(readyNames(worker)[0]).get('/index.html'), '/index.html');
});

test('a plain HTML login page is not cached as the app script', async () => {
  const worker = await loadWorker(() => reply('<html>login</html>', {headers: {'Content-Type': 'text/html'}}));
  worker.stored.set('/app.js', 'cached app');
  assert.equal(await worker.visit('/app.js'), '<html>login</html>');
  assert.equal(worker.stored.get('/app.js'), 'cached app');
});

test('a complete shell is cached together when every content type matches', async () => {
  const worker = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    return reply(path === '/app.js' ? 'export const ready = true;' : 'asset ' + path, {headers: {'Content-Type': contentType(path) + '; charset=utf-8'}});
  });
  for (const path of SHELL_FILES) worker.stored.set(path, 'old ' + path);
  worker.stored.set('/_shell-ready', 'ok');
  assert.equal(await worker.visit('/app.js'), 'export const ready = true;');
  await worker.settle();
  assert.equal(worker.stores.has('agentpeerchat-shell-test'), false);
  const shell = worker.stores.get(readyNames(worker)[0]);
  assert.equal(shell.get('/app.js'), 'export const ready = true;');
  for (const path of SHELL_FILES) if (path !== '/app.js') assert.equal(shell.get(path), 'asset ' + path);
  assert.equal([...shell.keys()].filter(key => key.startsWith('old ')).length, 0);
});

test('other shell files are cached only when the content type matches', async () => {
  const worker = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    return reply('asset', {headers: {'Content-Type': contentType(path)}});
  });
  assert.equal(await worker.visit('/style.css'), 'asset');
  await worker.settle();
  const shell = worker.stores.get(readyNames(worker)[0]);
  for (const path of ['/style.css', '/icon-192.png', '/manifest.webmanifest']) assert.equal(shell.get(path), 'asset');
  const portal = await loadWorker(() => reply('<html>login</html>', {headers: {'Content-Type': 'text/html'}}));
  for (const path of ['/style.css', '/icon-192.png', '/manifest.webmanifest']) {
    assert.equal(await portal.visit(path), '<html>login</html>');
    assert.equal(portal.stored.has(path), false);
    assert.equal(readyNames(portal).length, 0);
  }
});

test('a failed shell file keeps the previous shell and drops the temporary cache', async () => {
  const worker = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    if (path === '/style.css') return reply('<html>login</html>', {headers: {'Content-Type': 'text/html'}});
    return reply('new ' + path, {headers: {'Content-Type': contentType(path)}});
  });
  for (const path of SHELL_FILES) worker.stored.set(path, 'old ' + path);
  worker.stored.set('/_shell-ready', 'ok');
  assert.equal(await worker.visit('/app.js'), 'new /app.js');
  await worker.settle();
  for (const path of SHELL_FILES) assert.equal(worker.stored.get(path), 'old ' + path);
  assert.deepEqual(readyNames(worker), ['agentpeerchat-shell-test']);
  assert.equal([...worker.stores.keys()].some(name => name.includes('-staging-') || name.includes('-next-')), false);
});

test('install switches to the new shell only after every file is accepted', async () => {
  const good = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    return reply('installed ' + path, {headers: {'Content-Type': contentType(path)}});
  });
  good.stores.set('agentpeerchat-shell-old', new Map(SHELL_FILES.map(path => [path, 'previous ' + path]).concat([['/_shell-ready', 'ok']])));
  await good.install();
  assert.equal(good.skipped(), true);
  assert.equal(good.stores.has('agentpeerchat-shell-old'), true);
  const installed = good.stores.get(readyNames(good).find(name => name.startsWith('agentpeerchat-shell-test-next-')));
  for (const path of SHELL_FILES) assert.equal(installed.get(path), 'installed ' + path);
  await good.activate();
  const fetchesAfterInstall = good.requests.length;
  assert.equal(await good.visit('/app.js'), 'installed /app.js');
  await good.settle();
  assert.equal(good.requests.length, fetchesAfterInstall + 1);
  assert.equal(good.stores.has('agentpeerchat-shell-old'), false);
  assert.equal(readyNames(good).length, 1);

  const flaky = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    if (path === '/icon-192.png') throw Object.assign(new Error('offline'), {name: 'TypeError'});
    return reply('new ' + path, {headers: {'Content-Type': contentType(path)}});
  });
  for (const path of SHELL_FILES) flaky.stored.set(path, 'kept ' + path);
  flaky.stored.set('/_shell-ready', 'ok');
  await assert.rejects(flaky.install());
  assert.equal(flaky.skipped(), false);
  for (const path of SHELL_FILES) assert.equal(flaky.stored.get(path), 'kept ' + path);
  assert.deepEqual(readyNames(flaky), ['agentpeerchat-shell-test']);
});

test('one page load commits the shell once and asset responses do not wait for it', async () => {
  let releaseCommit;
  const gate = new Promise(resolve => { releaseCommit = resolve; });
  const counts = new Map();
  const worker = await loadWorker(request => {
    const path = new URL(request.url).pathname;
    counts.set(path, (counts.get(path) || 0) + 1);
    const response = reply('body ' + path, {headers: {'Content-Type': contentType(path)}});
    if (request instanceof Request) return gate.then(() => response);
    return response;
  });
  const body = await Promise.race([
    worker.visit('/app.js'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('asset response waited on the shell commit')), 300))
  ]);
  assert.equal(body, 'body /app.js');
  assert.equal(await worker.visit('/', 'navigate'), 'body /');
  for (const path of SHELL_FILES) if (path !== '/app.js') assert.equal(await worker.visit(path), 'body ' + path);
  for (const path of SHELL_FILES) assert.equal(counts.get(path), 2);
  assert.equal(counts.get('/'), 1);
  releaseCommit();
  await worker.settle();
  assert.equal(readyNames(worker).length, 1);
  const again = counts.get('/app.js');
  assert.equal(await worker.visit('/app.js'), 'body /app.js');
  await worker.settle();
  assert.equal(counts.get('/app.js'), again + 1);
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

function control(fields) {
  const element = {
    tagName: fields.tag,
    type: fields.type,
    value: fields.value ?? '',
    defaultValue: fields.defaultValue ?? '',
    textContent: fields.text ?? '',
    isContentEditable: fields.editable === true,
    options: fields.options,
    getAttribute(name) {
      if (name === 'contenteditable') return fields.contentEditable ?? null;
      if (name === 'data-shell-baseline') return fields.baseline ?? null;
      return null;
    },
    matches: selector => selector === '[data-language-switch]' && fields.language === true,
    closest: selector => selector === '[data-language-switch]' && fields.language === true ? element : null
  };
  return element;
}
function page(active, ...fields) {
  return {activeElement: active, querySelectorAll: () => fields};
}

test('a reload waits for any focused or dirty text control and runs once it is idle', () => {
  const composer = control({tag: 'TEXTAREA', value: 'draft', defaultValue: ''});
  const search = control({tag: 'INPUT', type: 'search', value: '', defaultValue: ''});
  const choice = control({tag: 'SELECT', options: [{selected: true, defaultSelected: false}]});
  const note = control({tag: 'DIV', editable: true, text: 'edited', baseline: ''});
  const language = control({tag: 'SELECT', language: true, options: [{selected: true, defaultSelected: false}]});
  const checkbox = control({tag: 'INPUT', type: 'checkbox', value: 'on', defaultValue: 'on'});
  const idle = control({tag: 'BODY'});
  assert.equal(textControlBusy(page(idle, composer)), true);
  assert.equal(textControlBusy(page(search, search)), true);
  assert.equal(textControlBusy(page(idle, search)), false);
  assert.equal(textControlBusy(page(idle, choice)), true);
  assert.equal(textControlBusy(page(idle, note)), true);
  note.textContent = '';
  assert.equal(textControlBusy(page(note, note)), true);
  assert.equal(textControlBusy(page(idle, note)), false);
  assert.equal(textControlBusy(page(idle, language)), false);
  assert.equal(textControlBusy(page(language, language)), true);
  assert.equal(textControlBusy(page(checkbox, checkbox)), false);

  const loads = [];
  const doc = page(idle, composer);
  const reload = createShellReload({controlled: true, online: () => true, sending: () => false, typing: () => textControlBusy(doc), hidden: () => false, reload: () => loads.push('now')});
  assert.equal(reload.controllerChanged(), false);
  composer.value = '';
  assert.equal(reload.retry(), true);
  assert.deepEqual(loads, ['now']);
  assert.equal(reload.retry(), false);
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
