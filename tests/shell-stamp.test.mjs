import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {shellFingerprint} from '../scripts/build-pwa.mjs';

test('the service worker stamp is the build hash of the current shell files', async () => {
  const current = await shellFingerprint();
  const sw = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  const assets = await readFile(new URL('../public/pwa-assets.js', import.meta.url), 'utf8');
  const stamp = '/\\* shell:' + current.id + ' \\*/';
  assert.match(sw, new RegExp(stamp));
  assert.match(assets, new RegExp('agentpeerchat-shell-' + current.id));

  const app = await readFile(new URL('../public/app.js', import.meta.url));
  const touched = Buffer.concat([app, Buffer.from('SHELL_TOUCHED')]);
  const overrides = new Map();
  overrides.set('/app.js', touched);
  const changed = await shellFingerprint({overrides});
  assert.notEqual(changed.id, current.id);

  const style = await readFile(new URL('../public/style.css', import.meta.url));
  const styleOverrides = new Map();
  styleOverrides.set('/style.css', Buffer.concat([style, Buffer.from('x')]));
  const restyled = await shellFingerprint({overrides: styleOverrides});
  assert.notEqual(restyled.id, current.id);
  assert.notEqual(restyled.id, changed.id);
});
