// Reload only when an already-installed app receives a new service worker.
// The first install must not refresh the page out from under the user.
export function shouldReloadForShellUpdate({hadController, refreshing, online}) {
  return !!hadController && !refreshing && online !== false;
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'time', 'month', 'week', 'color']);

function elementTag(element) {
  return String(element?.tagName || '').toUpperCase();
}

function contentEditable(element) {
  if (element.isContentEditable === true) return true;
  const value = element.getAttribute?.('contenteditable');
  if (value == null) return false;
  const state = String(value).toLowerCase();
  return state === '' || state === 'true';
}

function languageSwitch(element) {
  return element.matches?.('[data-language-switch]') === true || !!element.closest?.('[data-language-switch]');
}

export function isTextControl(element) {
  if (!element || !element.tagName) return false;
  if (contentEditable(element)) return true;
  const tag = elementTag(element);
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return tag === 'INPUT' && TEXT_INPUT_TYPES.has(String(element.type || 'text').toLowerCase());
}

function dirtyControl(element) {
  if (languageSwitch(element)) return false;
  if (contentEditable(element)) {
    const baseline = element.getAttribute?.('data-shell-baseline');
    if (baseline == null) return false;
    return (element.textContent || '') !== baseline;
  }
  if (elementTag(element) === 'SELECT') return [...(element.options || [])].some(option => !!option.selected !== !!option.defaultSelected);
  return 'value' in element && 'defaultValue' in element && element.value !== element.defaultValue;
}

// A focused or unsaved text field, textarea, select, or contenteditable holds the
// reload. The language menu is excluded once it loses focus so choosing a language
// does not pin the page. Blur plus a clean value means the control is idle.
export function textControlBusy(doc) {
  if (!doc?.querySelectorAll) return false;
  const active = doc.activeElement || null;
  const seen = new Set();
  for (const element of [...doc.querySelectorAll('input, textarea, select, [contenteditable]'), active]) {
    if (!element || seen.has(element) || !isTextControl(element)) continue;
    seen.add(element);
    if (element === active || dirtyControl(element)) return true;
  }
  return false;
}

// A replaced shell reloads once, but never mid-send and not while the reader is
// typing on screen. A skipped reload waits for the next visibility change or for
// the send to settle; it is never dropped and never retried on a timer.
export function createShellReload({controlled, online, sending, typing, hidden, reload}) {
  let hadController = !!controlled, pending = false, refreshing = false;
  const retry = () => {
    if (!pending || !shouldReloadForShellUpdate({hadController, refreshing, online: online()})) return false;
    if (sending() || (typing() && !hidden())) return false;
    refreshing = true; reload(); return true;
  };
  return {
    controllerChanged() { if (!hadController) { hadController = true; return false; } pending = true; return retry(); },
    retry
  };
}
