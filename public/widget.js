/*
 * Embeddable chat widget. Add one line before </body> on any website:
 *   <script src="https://YOUR-DEPLOYMENT/widget.js" defer></script>
 * Company bot (settings from the admin page):
 *   <script src="https://YOUR-DEPLOYMENT/widget.js" data-slug="your-company" defer></script>
 * Optional attributes: data-title="..." data-color="#0f766e" data-greeting="..." data-api="https://.../api/chat"
 * data-open="true" opens the chat right away (used on the company's own bot page).
 */
(function () {
  if (window.__ragChatLoaded) return;
  window.__ragChatLoaded = true;

  var script = document.currentScript || document.querySelector('script[src*="widget.js"]');
  var base = new URL(script.src, location.href).origin;
  var API = script.dataset.api || base + '/api/chat';
  var SLUG = (script.dataset.slug || '').toLowerCase();
  var DEFAULT_GREETING = 'Բարև ձեզ 👋 Ես վիրտուալ օգնականն եմ։ Գրեք ձեր հարցը հայերեն, լատինատառ կամ ռուսերեն։';

  if (!SLUG) return start({});
  // Company settings (name, color, greeting) come from the admin page.
  fetch(API + '?slug=' + encodeURIComponent(SLUG))
    .then(function (r) { return r.ok ? r.json() : {}; })
    .catch(function () { return {}; })
    .then(start);

  function start(info) {
  var COLOR = script.dataset.color || info.color || '#0f766e';
  var TITLE = script.dataset.title || info.business || 'Օնլայն օգնական';
  var GREETING = script.dataset.greeting || info.greeting || DEFAULT_GREETING;
  var KEY = 'rag-chat-history' + (SLUG ? ':' + SLUG : '');
  var CONV = sessionStorage.getItem(KEY + ':id') || (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
  sessionStorage.setItem(KEY + ':id', CONV);

  var css =
    '.rc-btn{position:fixed;right:20px;bottom:20px;width:60px;height:60px;border-radius:50%;border:0;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25);z-index:2147483000;display:flex;align-items:center;justify-content:center}' +
    '.rc-btn svg{width:28px;height:28px;fill:#fff}' +
    '.rc-panel{position:fixed;right:20px;bottom:92px;width:370px;max-width:calc(100vw - 24px);height:560px;max-height:calc(100vh - 120px);background:#fff;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.25);z-index:2147483000;display:none;flex-direction:column;overflow:hidden;font:15px/1.45 -apple-system,system-ui,"Segoe UI",Roboto,sans-serif;color:#1d1d1b}' +
    '.rc-panel.open{display:flex}' +
    '.rc-head{color:#fff;padding:14px 16px;font-weight:600;display:flex;justify-content:space-between;align-items:center}' +
    '.rc-head small{display:block;font-weight:400;opacity:.85;font-size:12px}' +
    '.rc-x{background:none;border:0;color:#fff;font-size:22px;cursor:pointer;line-height:1}' +
    '.rc-log{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:8px;background:#f6f7f8}' +
    '.rc-m{max-width:85%;padding:9px 12px;border-radius:14px;white-space:pre-wrap;word-wrap:break-word}' +
    '.rc-me{align-self:flex-end;color:#fff;border-bottom-right-radius:4px}' +
    '.rc-bot{align-self:flex-start;background:#fff;border:1px solid #e3e5e8;border-bottom-left-radius:4px}' +
    '.rc-src{display:block;margin-top:6px;font-size:12px;color:#6b7280}' +
    '.rc-hand{background:#fff8ea;border-color:#f3d28b}' +
    '.rc-typing{color:#6b7280;font-style:italic}' +
    '.rc-form{display:flex;gap:8px;padding:10px;border-top:1px solid #e3e5e8}' +
    '.rc-in{flex:1;border:1px solid #d1d5db;border-radius:10px;padding:10px;font:inherit;outline:none}' +
    '.rc-send{border:0;border-radius:10px;color:#fff;padding:0 14px;cursor:pointer;font-size:18px}' +
    '.rc-send:disabled{opacity:.5}' +
    '.rc-foot{font-size:11px;color:#9ca3af;text-align:center;padding:0 0 8px}';
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  var btn = document.createElement('button');
  btn.className = 'rc-btn';
  btn.style.background = COLOR;
  btn.setAttribute('aria-label', TITLE);
  btn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2z"/></svg>';

  var panel = document.createElement('div');
  panel.className = 'rc-panel';
  panel.innerHTML =
    '<div class="rc-head"><div><span class="rc-title"></span><small>Պատասխանում է ԱԲ-ն · հարկ եղած դեպքում՝ աշխատակիցը</small></div><button class="rc-x" aria-label="close">×</button></div>' +
    '<div class="rc-log"></div>' +
    '<form class="rc-form"><input class="rc-in" maxlength="1000" placeholder="Գրեք ձեր հարցը…" autocomplete="off"><button class="rc-send">➤</button></form>' +
    '<div class="rc-foot">' + (SLUG ? 'Պատասխանները՝ միայն ընկերության գիտելիքների բազայից' : 'Դեմո · ответы только из базы знаний') + '</div>';
  panel.querySelector('.rc-head').style.background = COLOR;
  panel.querySelector('.rc-send').style.background = COLOR;
  panel.querySelector('.rc-title').textContent = TITLE;
  document.body.appendChild(btn);
  document.body.appendChild(panel);

  var log = panel.querySelector('.rc-log');
  var input = panel.querySelector('.rc-in');
  var send = panel.querySelector('.rc-send');
  var history = [];
  try { history = JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch (e) {}

  function render(m) {
    var d = document.createElement('div');
    d.className = 'rc-m ' + (m.me ? 'rc-me' : 'rc-bot') + (m.handoff ? ' rc-hand' : '') + (m.typing ? ' rc-typing' : '');
    if (m.me) d.style.background = COLOR;
    var text = m.text, src = '';
    var cut = text.search(/\n\n(Աղբյուր|Aghbyur|Источник)/);
    if (cut > -1) { src = text.slice(cut + 2); text = text.slice(0, cut); }
    d.textContent = text;
    if (src) { var s = document.createElement('span'); s.className = 'rc-src'; s.textContent = src; d.appendChild(s); }
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  }
  function add(m) { history.push(m); sessionStorage.setItem(KEY, JSON.stringify(history.slice(-40))); return render(m); }

  render({ text: GREETING });
  history.forEach(render);

  btn.onclick = function () { panel.classList.toggle('open'); if (panel.classList.contains('open')) input.focus(); };
  panel.querySelector('.rc-x').onclick = function () { panel.classList.remove('open'); };

  panel.querySelector('form').onsubmit = function (e) {
    e.preventDefault();
    var q = input.value.trim();
    if (!q || send.disabled) return;
    input.value = '';
    add({ me: true, text: q });
    var typing = render({ text: 'Մտածում եմ…', typing: true });
    send.disabled = true;
    // Last turns (without the source line) so the bot understands follow-up questions.
    var past = history.slice(0, -1).slice(-6).map(function (m) {
      return { role: m.me ? 'user' : 'assistant', content: m.text.replace(/\n\n(Աղբյուր|Aghbyur|Источник)[\s\S]*$/, '') };
    });
    fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: q, history: past, slug: SLUG || undefined, conversationId: CONV }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        typing.remove();
        if (!x.ok) return add({ text: x.j.error || 'Սխալ։ Փորձեք կրկին։', handoff: true });
        add({ text: x.j.answer, handoff: x.j.handoff });
      })
      .catch(function () { typing.remove(); add({ text: 'Կապի խնդիր։ Փորձեք կրկին։', handoff: true }); })
      .finally(function () { send.disabled = false; input.focus(); });
  };
  if (script.dataset.open === 'true') { panel.classList.add('open'); }
  }
})();
