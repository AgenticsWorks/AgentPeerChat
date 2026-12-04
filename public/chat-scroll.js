// Decide where the message list should sit after a render. A hidden list has no
// measurable height, so a refresh must not treat it as "scrolled to the latest".
export function nextMessageScroll({scrollTop, scrollHeight, clientHeight, previousCount, nextCount, forceScroll}) {
  if (clientHeight <= 0) return {pin: false, top: scrollTop, showJump: false};
  const atBottom = !!forceScroll || scrollHeight - scrollTop - clientHeight < 100;
  if (atBottom) return {pin: true, top: scrollTop, showJump: false};
  return {pin: false, top: scrollTop, showJump: nextCount > previousCount};
}

// Show the control only when new messages arrive away from the latest one.
// Hide it only when this view is pinned to the latest message. Any other
// refresh, such as a language change or a poll, leaves it as the reader left it.
export function jumpLatestHidden(hidden, {pin, showJump}) {
  if (pin) return true;
  if (showJump) return false;
  return hidden;
}

// Keep the reader at the latest message across a viewport resize. One resize fires
// window and visualViewport events in the same frame; only the first may measure,
// because the second already sees the shrunk list and would cancel the pin.
export function createResizePin({atEnd, pin, frame}) {
  let pinned = true, pending = 0;
  return apply => {
    if (!pending) { const end = atEnd(); if (end !== null) pinned = end; }
    apply();
    if (pinned && !pending) pending = frame(() => { pending = 0; if (pinned) pin(); }) || 1;
  };
}
