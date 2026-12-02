'use strict';

// Electron can settle loadURL while the old page's beforeunload is still
// pending. Observe the requested main-frame document, rather than treating
// that Promise as proof that navigation has committed.
function navigateAndWait(contents, url, { timeoutMs = 20000, trace = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    let committed = false;
    let finished = false;
    let settled = false;
    let currentNavigation = null;
    const matches = value => value === url;
    const cleanup = () => {
      clearTimeout(timer);
      contents.removeListener('did-start-navigation', starting);
      contents.removeListener('did-navigate', navigated);
      contents.removeListener('did-navigate-in-page', navigatedInPage);
      contents.removeListener('did-finish-load', loaded);
      contents.removeListener('did-fail-load', failed);
      contents.removeListener('did-fail-provisional-load', failed);
      contents.removeListener('did-stop-loading', stopped);
      contents.removeListener('render-process-gone', rendererGone);
      contents.removeListener('destroyed', destroyed);
    };
    const settle = error => {
      if (settled) return;
      settled = true;
      cleanup();
      error ? reject(error) : resolve();
    };
    const check = () => { if (committed && finished && matches(contents.getURL())) settle(); };
    function starting(details, legacyURL, inPlace, mainFrame) {
      if ((details?.isMainFrame ?? mainFrame) && !(details?.isSameDocument ?? inPlace)) {
        currentNavigation = {url:details?.url || legacyURL};
      }
    }
    function navigated(_event, actual) {
      if (!matches(actual)) return;
      committed = true;
      trace('main-frame-committed', { url: actual });
      check();
    }
    function navigatedInPage(_event, actual, isMainFrame) {
      if (!isMainFrame || !matches(actual)) return;
      committed = true;
      finished = true;
      check();
    }
    function loaded() {
      if (!matches(contents.getURL())) return;
      finished = true;
      trace('main-frame-loaded', { url: contents.getURL() });
      check();
    }
    function failed(_event, code, description, actual, isMainFrame) {
      if (isMainFrame && matches(actual)) settle(new Error(`Local page failed to load (${code}): ${description}`));
    }
    function stopped() {
      const navigation = currentNavigation;
      if (!matches(navigation?.url)) return;
      setImmediate(() => {
        if (settled || committed || currentNavigation !== navigation || contents.isDestroyed() || contents.isLoadingMainFrame()) return;
        settle(new Error('Local page navigation was cancelled'));
      });
    }
    function destroyed() { settle(new Error('Local application window was closed during navigation')); }
    function rendererGone() {
      settle(Object.assign(new Error('Local renderer exited during navigation'), { code: 'LOCAL_RENDERER_GONE' }));
    }
    const timer = setTimeout(() => settle(new Error('Local page navigation timed out')), timeoutMs);
    contents.on('did-start-navigation', starting);
    contents.on('did-navigate', navigated);
    contents.on('did-navigate-in-page', navigatedInPage);
    contents.on('did-finish-load', loaded);
    contents.on('did-fail-load', failed);
    contents.on('did-fail-provisional-load', failed);
    contents.on('did-stop-loading', stopped);
    contents.once('render-process-gone', rendererGone);
    contents.once('destroyed', destroyed);
    try {
      Promise.resolve(contents.loadURL(url)).catch(error => settle(error));
    } catch (error) { settle(error); }
  });
}

function createLocalNavigationQueue(navigate) {
  let pending = null;
  return url => {
    if (pending?.url === url) return pending.operation;
    const previous = pending?.operation ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(() => navigate(url));
    pending = { url, operation };
    const clear = () => { if (pending?.operation === operation) pending = null; };
    operation.then(clear, clear);
    return operation;
  };
}

module.exports = { navigateAndWait, createLocalNavigationQueue };
