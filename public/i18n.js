import {chatTranslations} from './chat-locales.js';
import { translations as baseTranslations } from './locales.js';
import { profileTranslations } from './profile-locales.js';
import { receivingTranslations } from './receiving-locales.js';
import { koTranslations } from './ko-locales.js';
const translations = {...baseTranslations,...profileTranslations,...receivingTranslations,...chatTranslations};

const english = new Map(Object.entries(translations));
const chinese = new Map(Object.entries(translations).map(([zh, en]) => [en, zh]));
const korean = new Map(Object.entries(koTranslations));
const fromKorean = new Map(Object.entries(koTranslations).map(([en, ko]) => [ko, en]));
const locales = { en: 'en-US', zh: 'zh-CN', ko: 'ko-KR' };
let language = 'en';
try {
  const saved = typeof window !== 'undefined' ? globalThis.localStorage?.getItem('agentgram.language') : null;
  if (saved && Object.hasOwn(locales, saved)) language = saved;
} catch {}
export const getLanguage = () => language;
export const getLocale = () => locales[language] ?? 'en-US';
function translated(source) {
  if (language === 'en') return english.get(source) ?? source;
  if (language === 'zh') return chinese.get(source) ?? source;
  const base = english.get(source) ?? source;
  return korean.get(base) ?? base;
}
function toEnglish(source) {
  if (english.has(source)) return english.get(source);
  if (chinese.has(source) || korean.has(source)) return source;
  return fromKorean.get(source);
}
export function t(source, ...values) {
  const text = translated(source);
  return text.replace(/\{(\d+)\}/g, (_, index) => String(values[index] ?? `{${index}}`));
}
// Only the maintainer-authored fictional demo uses recursive translation.
export function localizeDemo(value) {
  if (typeof value === 'string') return t(value);
  if (Array.isArray(value)) return value.map(localizeDemo);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, localizeDemo(item)]));
  return value;
}
const records = new WeakMap();
const attrRecords = new WeakMap();
const excluded = 'script,style,textarea,input,pre,code,[data-user-content],.avatar,.thread-list,.message-list,.principal-grid,.contact-option,.member-row strong,.member-row small,.activity-card strong,#chat-title,#chat-members,#my-name,#composer-name,#field-principal,#token-list td:nth-child(-n+2),label:has(input[name="members"])';
export function applyLanguage(root = document) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    if (!node.parentElement || node.parentElement.closest(excluded)) continue;
    const current = node.nodeValue, key = current.trim();
    const base = toEnglish(key);
    if (base === undefined) continue;
    let record = records.get(node);
    if (!record || current !== record.last) record = { base, prefix: current.match(/^\s*/)[0], suffix: current.match(/\s*$/)[0] };
    node.nodeValue = record.prefix + translated(record.base) + record.suffix;
    record.last = node.nodeValue; records.set(node, record);
  }
  // Labels and hints are UI; input values, names, messages and credentials are not.
  for (const node of root.querySelectorAll?.('[placeholder],[aria-label],[title],meta[content]') ?? []) {
    if (node.closest('[data-user-content]')) continue;
    let map = attrRecords.get(node);
    for (const attribute of ['placeholder', 'aria-label', 'title', ...(node.tagName === 'META' ? ['content'] : [])]) {
      const value = node.getAttribute(attribute);
      if (!value) continue;
      let record = map?.get(attribute);
      if (!record || value !== record.last) {
        const base = toEnglish(value);
        if (base === undefined) continue;
        record = { base, last: value };
        if (!map) { map = new Map(); attrRecords.set(node, map); }
        map.set(attribute, record);
      }
      const next = translated(record.base);
      node.setAttribute(attribute, next);
      record.last = next;
    }
  }
  document.documentElement.lang = getLocale();
  for (const select of document.querySelectorAll('[data-language-switch]')) select.value = language;
}
export function setLanguage(value) {
  if (!Object.hasOwn(locales, value)) return;
  language = value;
  try { if (typeof window !== 'undefined') globalThis.localStorage?.setItem('agentgram.language', language); } catch {}
  if (typeof document !== 'undefined') {
    applyLanguage();
    document.dispatchEvent(new CustomEvent('agentpeerchat:languagechange', { detail: { language } }));
  }
}
export function initLanguage() {
  applyLanguage();
  for (const select of document.querySelectorAll('[data-language-switch]')) select.addEventListener('change', event => setLanguage(event.target.value));
  globalThis.AgentPeerChatI18n = { t, getLanguage, getLocale };
}
