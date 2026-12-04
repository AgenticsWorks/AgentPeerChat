import {parentPort} from 'node:worker_threads';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function contentType(path) {
  if (path.endsWith('.html')) return 'text/html';
  if (path.endsWith('.js') || path.endsWith('.mjs')) return 'text/javascript';
  if (path.endsWith('.css')) return 'text/css';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webmanifest')) return 'application/manifest+json';
  return 'application/octet-stream';
}

function createCaches() {
  const stores = new Map();
  return {
    stores,
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const bucket = stores.get(name);
      return {
        async put(key, response) {
          const clone = response.clone();
          bucket.set(String(key), {body: await clone.arrayBuffer(), headers: [...clone.headers.entries()], status: clone.status});
        },
        async match(key) {
          const hit = bucket.get(String(key));
          if (!hit) return undefined;
          return new Response(hit.body, {status: hit.status, headers: hit.headers});
        },
        async delete(key) { return bucket.delete(String(key)); },
        async keys() { return [...bucket.keys()]; }
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); }
  };
}

function network(badPath) {
  return async input => {
    const path = new URL(typeof input === 'string' ? input : input.url).pathname;
    if (path === badPath) return new Response('<html>portal</html>', {status: 200, headers: {'content-type': 'text/html'}});
    return new Response('fresh:' + path, {status: 200, headers: {'content-type': contentType(path)}});
  };
}

function boot(fetchImpl) {
  const listeners = {};
  const state = {skipped: false};
  const caches = createCaches();
  const context = {
    caches,
    fetch: fetchImpl,
    URL, Response, Request, AbortSignal, Headers, console,
    self: {
      addEventListener(type, handler) { (listeners[type] ||= []).push(handler); },
      location: {origin: 'https://chat.test'},
      skipWaiting() { state.skipped = true; return Promise.resolve(); },
      clients: {claim() { return Promise.resolve(); }, matchAll() { return Promise.resolve([]); }}
    }
  };
  context.importScripts = url => {
    const name = String(url).replace(/^\//, '');
    const code = readFileSync(join(root, 'public', name), 'utf8').replace(/^const (PWA_CACHE|PWA_ASSETS)/gm, '$1');
    vm.runInContext(code, context);
  };
  vm.createContext(context);
  vm.runInContext(readFileSync(join(root, 'public', 'sw.js'), 'utf8'), context);
  return {listeners, caches, context, state};
}

async function emit(listeners, type, fields) {
  let response;
  const tasks = [];
  const event = {...fields, waitUntil(promise) { tasks.push(promise); }, respondWith(promise) { response = promise; }};
  for (const handler of listeners[type] || []) handler(event);
  if (!response) return Promise.all(tasks).then(() => undefined);
  const result = await response;
  await Promise.all(tasks.map(task => Promise.resolve(task).catch(() => {})));
  return result;
}

async function readyCache(caches) {
  const found = [];
  for (const name of await caches.keys()) {
    if (name.includes('-staging-')) continue;
    const cache = await caches.open(name);
    if (await cache.match('/_shell-ready')) found.push({name, cache});
  }
  return found;
}

async function readCached(cache, path) {
  const response = await cache.match(path);
  return {body: response ? await response.text() : null, type: response ? response.headers.get('content-type') : null};
}

async function seed(caches, name, assets) {
  const cache = await caches.open(name);
  for (const path of assets) await cache.put(path, new Response('old:' + path, {headers: {'content-type': contentType(path)}}));
  await cache.put('/_shell-ready', new Response('ok', {headers: {'content-type': 'text/plain'}}));
}

async function run() {
  const installed = boot(network(''));
  await emit(installed.listeners, 'install', {});
  const ready = await readyCache(installed.caches);
  const app = await readCached(ready[0].cache, '/app.js');
  const style = await readCached(ready[0].cache, '/style.css');
  const install = {
    skipped: installed.state.skipped,
    shells: ready.length,
    assets: installed.context.PWA_ASSETS.length,
    cached: (await ready[0].cache.keys()).filter(key => key !== '/_shell-ready').length,
    appBody: app.body,
    appType: app.type,
    styleType: style.type
  };

  const rejected = boot(network('/style.css'));
  await seed(rejected.caches, rejected.context.PWA_CACHE, rejected.context.PWA_ASSETS);
  const served = await emit(rejected.listeners, 'fetch', {request: new Request('https://chat.test/app.js')});
  const kept = await readyCache(rejected.caches);
  const keptApp = await readCached(kept[0].cache, '/app.js');
  const keptStyle = await readCached(kept[0].cache, '/style.css');
  const reject = {
    skipped: rejected.state.skipped,
    served: await served.text(),
    shells: kept.map(item => item.name),
    staging: (await rejected.caches.keys()).filter(name => name.includes('-staging-') || name.includes('-next-')),
    appBody: keptApp.body,
    appType: keptApp.type,
    styleBody: keptStyle.body
  };

  const typed = boot(network('/app.js'));
  await seed(typed.caches, typed.context.PWA_CACHE, typed.context.PWA_ASSETS);
  const portal = await emit(typed.listeners, 'fetch', {request: new Request('https://chat.test/app.js')});
  const still = await readyCache(typed.caches);
  const stillApp = await readCached(still[0].cache, '/app.js');
  const type = {served: await portal.text(), shells: still.length, appBody: stillApp.body, appType: stillApp.type};
  return {install, reject, type};
}

run().then(report => parentPort.postMessage(report), error => parentPort.postMessage({error: error.stack || String(error)}));
