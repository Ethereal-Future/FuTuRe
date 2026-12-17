/**
 * Observes `location.pathname` changes without depending on a router.
 *
 * The browser only emits `popstate` for back/forward navigation, so
 * pushState/replaceState are wrapped (once, on first subscription) to cover
 * programmatic navigation too. Any router built on the History API is therefore
 * picked up automatically.
 */
const listeners = new Set();
let installed = false;
let currentPathname = null;

function notifyIfChanged() {
  const { pathname } = window.location;
  if (pathname === currentPathname) return;
  currentPathname = pathname;
  [...listeners].forEach((listener) => listener(pathname));
}

function install() {
  if (installed) return;
  installed = true;
  currentPathname = window.location.pathname;

  for (const method of ['pushState', 'replaceState']) {
    const original = window.history[method];
    window.history[method] = function patchedHistoryMethod(...args) {
      const result = original.apply(this, args);
      notifyIfChanged();
      return result;
    };
  }
  window.addEventListener('popstate', notifyIfChanged);
}

/**
 * @param {(pathname: string) => void} listener - called after the pathname changes
 * @returns {() => void} unsubscribe
 */
export function subscribeToPathname(listener) {
  install();
  listeners.add(listener);
  return () => listeners.delete(listener);
}
