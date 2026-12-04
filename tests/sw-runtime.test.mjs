import test from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';

test('the service worker installs, rejects a partial update, and keeps a mismatched type out of the cache', async () => {
  const worker = new Worker(new URL('./sw-harness.mjs', import.meta.url));
  const report = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('service worker harness timed out')), 8000);
    worker.once('message', message => { clearTimeout(timer); resolve(message); });
    worker.once('error', error => { clearTimeout(timer); reject(error); });
  });
  assert.equal(report.error, undefined, report.error);
  assert.equal(report.install.skipped, true);
  assert.equal(report.install.shells, 1);
  assert.equal(report.install.cached, report.install.assets);
  assert.ok(report.install.assets > 10);
  assert.equal(report.install.appBody, 'fresh:/app.js');
  assert.equal(report.install.appType, 'text/javascript');
  assert.equal(report.install.styleType, 'text/css');

  assert.equal(report.reject.skipped, false);
  assert.equal(report.reject.served, 'fresh:/app.js');
  assert.deepEqual(report.reject.staging, []);
  assert.equal(report.reject.shells.length, 1);
  assert.equal(report.reject.appBody, 'old:/app.js');
  assert.equal(report.reject.appType, 'text/javascript');
  assert.equal(report.reject.styleBody, 'old:/style.css');

  assert.equal(report.type.served, '<html>portal</html>');
  assert.equal(report.type.shells, 1);
  assert.equal(report.type.appBody, 'old:/app.js');
  assert.equal(report.type.appType, 'text/javascript');
});
