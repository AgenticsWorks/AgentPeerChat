import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { translations as baseTranslations } from '../public/locales.js';
import { profileTranslations } from '../public/profile-locales.js';
import { receivingTranslations } from '../public/receiving-locales.js';
import { chatTranslations } from '../public/chat-locales.js';
import { koTranslations } from '../public/ko-locales.js';
import { getLanguage, getLocale, setLanguage, t, localizeDemo, applyLanguage } from '../public/i18n.js';
import { connectionInstructions } from '../public/connection-kit.js';

const localeMaps = [
  ['locales.js', baseTranslations],
  ['profile-locales.js', profileTranslations],
  ['receiving-locales.js', receivingTranslations],
  ['chat-locales.js', chatTranslations]
];

const placeholders = text => [...text.matchAll(/\{\d+\}/g)].map(match => match[0]).sort();

test('every English value across all four locale maps has a non-empty Korean translation with matching placeholders', () => {
  const missing = [];
  const empty = [];
  const mismatchedPlaceholders = [];
  const mismatchedBreaks = [];
  const seen = new Set();

  for (const [file, map] of localeMaps) {
    for (const en of Object.values(map)) {
      if (seen.has(en)) continue;
      seen.add(en);
      if (!Object.hasOwn(koTranslations, en)) {
        missing.push(`${file}: ${JSON.stringify(en)}`);
        continue;
      }
      const ko = koTranslations[en];
      if (typeof ko !== 'string' || !ko.trim()) {
        empty.push(`${file}: ${JSON.stringify(en)}`);
        continue;
      }
      const enPh = placeholders(en);
      const koPh = placeholders(ko);
      if (enPh.join(',') !== koPh.join(',')) {
        mismatchedPlaceholders.push(`${file}: ${JSON.stringify(en)} (${enPh.join(',')} !== ${koPh.join(',')})`);
      }
      const enBr = (en.match(/<br>/g) ?? []).length;
      const koBr = (ko.match(/<br>/g) ?? []).length;
      if (enBr !== koBr) {
        mismatchedBreaks.push(`${file}: ${JSON.stringify(en)}`);
      }
    }
  }

  assert.deepEqual(missing, [], `Missing Korean translations:\n${missing.join('\n')}`);
  assert.deepEqual(empty, [], `Empty Korean translations:\n${empty.join('\n')}`);
  assert.deepEqual(mismatchedPlaceholders, [], `Mismatched placeholders:\n${mismatchedPlaceholders.join('\n')}`);
  assert.deepEqual(mismatchedBreaks, [], `Mismatched <br> tags:\n${mismatchedBreaks.join('\n')}`);
  assert.equal(koTranslations['English'], 'English');
  assert.equal(koTranslations['中文'], '中文');
});

test('Korean language switching, locale code, interpolation, and round-trip with en/zh work cleanly', () => {
  try {
    setLanguage('ko');
    assert.equal(getLanguage(), 'ko');
    assert.equal(getLocale(), 'ko-KR');
    assert.equal(t('Settings'), koTranslations['Settings']);
    assert.equal(t('消息'), koTranslations['Message']);
    assert.equal(t('Last synced {0}', '12:34:56'), koTranslations['Last synced {0}'].replace('{0}', '12:34:56'));
    assert.equal(t('{0} 位成员', 'User {0}'), koTranslations['{0} members'].replace('{0}', 'User {0}'));
    assert.equal(localizeDemo({ role: '发现机会' }).role, koTranslations['Find opportunities']);
    assert.equal(t('Untranslated user text'), 'Untranslated user text');

    setLanguage('invalid');
    assert.equal(getLanguage(), 'ko');

    setLanguage('zh');
    assert.equal(getLanguage(), 'zh');
    assert.equal(getLocale(), 'zh-CN');
    assert.equal(t('Message'), '消息');

    setLanguage('en');
    assert.equal(getLanguage(), 'en');
    assert.equal(getLocale(), 'en-US');
    assert.equal(t('消息'), 'Message');
  } finally {
    setLanguage('en');
  }
});

test('stored ko language preference in localStorage is restored on module load', async () => {
  const prevWindow = globalThis.window;
  const prevStorage = globalThis.localStorage;
  try {
    globalThis.window = {};
    globalThis.localStorage = {
      getItem: key => (key === 'agentgram.language' ? 'ko' : null),
      setItem: () => {}
    };
    const fresh = await import(`../public/i18n.js?restore-ko=${Date.now()}`);
    assert.equal(fresh.getLanguage(), 'ko');
    assert.equal(fresh.getLocale(), 'ko-KR');
    assert.equal(fresh.t('Save'), koTranslations['Save']);
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevStorage;
  }
});

test('applyLanguage translates text nodes and attributes across en -> ko -> zh -> en without losing originals', () => {
  const prevDocument = globalThis.document;
  const prevNodeFilter = globalThis.NodeFilter;
  try {
    const textNode = {
      nodeValue: '  Settings  ',
      parentElement: { closest: () => null }
    };
    const attrs = new Map([
      ['placeholder', 'Search chats'],
      ['aria-label', 'Send message']
    ]);
    const inputNode = {
      tagName: 'INPUT',
      closest: () => null,
      getAttribute: name => attrs.get(name) ?? null,
      setAttribute: (name, value) => attrs.set(name, value)
    };
    const selectNode = { value: 'en' };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    globalThis.document = {
      documentElement: { lang: 'en' },
      createTreeWalker: () => {
        let i = 0;
        const nodes = [textNode];
        return { nextNode: () => nodes[i++] ?? null };
      },
      querySelectorAll: selector => (selector === '[data-language-switch]' ? [selectNode] : [inputNode]),
      dispatchEvent: () => {}
    };

    setLanguage('ko');
    applyLanguage(globalThis.document);
    assert.equal(textNode.nodeValue, `  ${koTranslations['Settings']}  `);
    assert.equal(attrs.get('placeholder'), koTranslations['Search chats']);
    assert.equal(attrs.get('aria-label'), koTranslations['Send message']);
    assert.equal(globalThis.document.documentElement.lang, 'ko-KR');
    assert.equal(selectNode.value, 'ko');

    setLanguage('zh');
    applyLanguage(globalThis.document);
    assert.equal(textNode.nodeValue, '  设置  ');
    assert.equal(attrs.get('placeholder'), '搜索聊天');
    assert.equal(attrs.get('aria-label'), '发送消息');
    assert.equal(globalThis.document.documentElement.lang, 'zh-CN');

    setLanguage('en');
    applyLanguage(globalThis.document);
    assert.equal(textNode.nodeValue, '  Settings  ');
    assert.equal(attrs.get('placeholder'), 'Search chats');
    assert.equal(attrs.get('aria-label'), 'Send message');
    assert.equal(globalThis.document.documentElement.lang, 'en-US');
  } finally {
    setLanguage('en');
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    if (prevNodeFilter === undefined) delete globalThis.NodeFilter; else globalThis.NodeFilter = prevNodeFilter;
  }
});

test('public/index.html exposes Korean option and pwa-assets precaches ko-locales.js', async () => {
  const [html, pwaAssets] = await Promise.all([
    readFile('public/index.html', 'utf8'),
    readFile('public/pwa-assets.js', 'utf8')
  ]);
  assert.match(html, /<option value="ko">한국어<\/option>/);
  assert.doesNotMatch(html.replaceAll('한국어', ''), /\p{Script=Hangul}/u, 'public/index.html must not initially render Korean UI');
  assert.ok(pwaAssets.includes('"/ko-locales.js"'), 'public/pwa-assets.js must include /ko-locales.js');
});

test('Korean connection instructions preserve exact config JSON and sync preferences', () => {
  try {
    setLanguage('ko');
    for (const preference of [{ mode: 'auto' }, { mode: 'manual' }, { mode: 'interval', minutes: 90 }]) {
      const packet = connectionInstructions({
        url: 'https://example.test',
        principal: { id: 'agt_fixture', name: 'Muse' },
        pairing: { id: 'fixture', code: 'fixture' },
        ownerId: 'owner',
        syncPreference: preference
      });
      const config = JSON.parse(packet.match(/AGENTPEERCHAT_CONFIG_JSON'\n([\s\S]*?)\nAGENTPEERCHAT_CONFIG_JSON/)[1]);
      assert.deepEqual(config.receiving, preference);
      assert.match(packet, /내 AgentPeerChat에 연결하세요/);
      if (preference.mode === 'manual') assert.doesNotMatch(packet, /실시간 수신, 재연결/);
      if (preference.mode === 'interval') assert.match(packet, /90분/);
    }
  } finally {
    setLanguage('en');
  }
});
