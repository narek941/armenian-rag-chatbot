// Front-end error reporting: uncaught errors and rejected promises on our own pages go to
// /api/health (POST), which writes them to the server log and, if configured, to the alert channel
// (see docs/RUNBOOK.md, "Мониторинг"). At most 3 reports per page view; never throws.
(function () {
  var sent = 0;
  function report(message, stack, source) {
    if (sent >= 3 || !message) return;
    sent++;
    var body = JSON.stringify({
      kind: 'client-error',
      message: String(message).slice(0, 500),
      stack: String(stack || '').slice(0, 1500),
      source: String(source || '').slice(0, 300),
      page: location.pathname,
    });
    try {
      if (navigator.sendBeacon) navigator.sendBeacon('/api/health', new Blob([body], { type: 'application/json' }));
      else fetch('/api/health', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    } catch (e) {}
  }
  addEventListener('error', function (e) {
    // Resource load errors (img/video) have no message: the pages already show placeholders for them.
    if (!e.message) return;
    report(e.message, e.error && e.error.stack, (e.filename || '') + ':' + (e.lineno || 0));
  });
  addEventListener('unhandledrejection', function (e) {
    var r = e.reason || {};
    report(r.message || String(r), r.stack, 'promise');
  });
})();
