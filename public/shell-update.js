// Reload only when an already-installed app receives a new service worker.
// The first install must not refresh the page out from under the user.
export function shouldReloadForShellUpdate({hadController, refreshing, online}) {
  return !!hadController && !refreshing && online !== false;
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
