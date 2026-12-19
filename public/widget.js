/*
 * Embeddable chat widget. Add one line before </body> on any website:
 *   <script src="https://YOUR-DEPLOYMENT/widget.js" defer></script>
 * Company bot (settings from the admin page):
 *   <script src="https://YOUR-DEPLOYMENT/widget.js" data-slug="your-company" defer></script>
 * Optional attributes: data-title="..." data-color="#047857" data-greeting="..." data-api="https://.../api/chat"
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

  // Company settings (name, color, greeting, top questions) come from the admin page; without a slug, the demo bot's.
  fetch(SLUG ? API + '?slug=' + encodeURIComponent(SLUG) : API)
    .then(function (r) { return r.ok ? r.json() : {}; })
    .catch(function () { return {}; })
    .then(start);

  function start(info) {
  var COLOR = script.dataset.color || info.color || '#047857';
  var TITLE = script.dataset.title || info.business || 'Օնլայն օգնական';
  var GREETING = script.dataset.greeting || info.greeting || DEFAULT_GREETING;
  var KEY = 'rag-chat-history' + (SLUG ? ':' + SLUG : '');
  // The dialog survives page reloads and new tabs for 3 days, so an operator's reply still reaches the customer.
  var store = window.localStorage;
  try { if (Date.now() - Number(store.getItem(KEY + ':at') || 0) > 3 * 864e5) { store.removeItem(KEY); store.removeItem(KEY + ':id'); store.removeItem(KEY + ':state'); } } catch (e) { store = window.sessionStorage; }
  function newId() { return window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); }
  var CONV = store.getItem(KEY + ':id') || newId();
  store.setItem(KEY + ':id', CONV);
  var state = { status: 'bot', after: 0, contactAsked: false };
  try { state = Object.assign(state, JSON.parse(store.getItem(KEY + ':state') || '{}')); } catch (e) {}
  function saveState() { store.setItem(KEY + ':state', JSON.stringify(state)); }

  // Styles are scoped under .rc- classes so they never clash with the host site.
  var css =
    '.rc-btn,.rc-panel,.rc-panel *{box-sizing:border-box}' +
    '.rc-btn{position:fixed;right:20px;bottom:20px;height:56px;min-width:56px;padding:0 18px 0 16px;border-radius:28px;border:0;cursor:pointer;box-shadow:0 8px 24px rgba(28,25,23,.28);z-index:2147483000;display:flex;align-items:center;justify-content:center;gap:8px;color:#fff;font:600 15px/1 Inter,"Noto Sans Armenian",-apple-system,system-ui,sans-serif;transition:transform .15s ease,box-shadow .15s ease}' +
    '.rc-btn:hover{transform:translateY(-2px);box-shadow:0 12px 28px rgba(28,25,23,.32)}' +
    '.rc-btn:focus-visible{outline:3px solid #6ee7b7;outline-offset:3px}' +
    '.rc-btn svg{width:24px;height:24px;flex:0 0 auto}' +
    '.rc-btn .rc-dot{position:absolute;top:2px;right:2px;width:14px;height:14px;border-radius:50%;background:#f59e0b;border:2px solid #fff;display:none}' +
    '.rc-btn.rc-unread .rc-dot{display:block}' +
    '.rc-btn.rc-open .rc-lbl{display:none}.rc-btn.rc-open{padding:0;width:56px}' +
    '@media(max-width:520px){.rc-btn .rc-lbl{display:none}.rc-btn{padding:0;width:56px}}' +
    '.rc-panel{position:fixed;right:20px;bottom:88px;width:380px;max-width:calc(100vw - 24px);height:600px;max-height:calc(100vh - 112px);background:#fff;border-radius:20px;box-shadow:0 2px 6px rgba(28,25,23,.06),0 24px 64px rgba(28,25,23,.22);z-index:2147483000;display:none;flex-direction:column;overflow:hidden;font:15px/1.5 Inter,"Noto Sans Armenian",-apple-system,system-ui,"Segoe UI",Roboto,sans-serif;color:#1c1917;transform-origin:bottom right}' +
    '.rc-panel.open{display:flex;animation:rc-in .22s cubic-bezier(.2,.7,.2,1)}' +
    '@keyframes rc-in{from{opacity:0;transform:translateY(10px) scale(.98)}}' +
    '@media(max-width:520px){.rc-panel{right:0;bottom:0;width:100vw;max-width:100vw;height:100%;max-height:100%;border-radius:0}.rc-panel.open~.rc-btn,.rc-btn.rc-open{display:none}}' +
    '.rc-head{color:#fff;padding:14px 14px 14px 16px;display:flex;gap:11px;align-items:center}' +
    '.rc-ava{width:38px;height:38px;border-radius:50%;background:rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;flex:0 0 auto}' +
    '.rc-ava svg{width:20px;height:20px}' +
    '.rc-ht{flex:1;min-width:0}.rc-title{display:block;font-weight:650;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.rc-head small{display:flex;align-items:center;gap:6px;font-weight:500;font-size:12px}' +
    '.rc-head small:before{content:"";width:7px;height:7px;border-radius:50%;background:#4ade80;flex:0 0 auto}' +
    '.rc-x{background:rgba(255,255,255,.14);border:0;color:#fff;width:34px;height:34px;border-radius:10px;font-size:20px;cursor:pointer;line-height:1;display:flex;align-items:center;justify-content:center}' +
    '.rc-x:hover{background:rgba(255,255,255,.24)}.rc-x:focus-visible{outline:2px solid #fff}' +
    '.rc-log{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:8px;background:#faf8f6;overscroll-behavior:contain}' +
    '.rc-m{max-width:84%;padding:10px 14px;border-radius:18px;white-space:pre-wrap;word-wrap:break-word;font-size:14.5px;animation:rc-pop .2s ease}' +
    '@keyframes rc-pop{from{opacity:0;transform:translateY(4px)}}' +
    '.rc-me{align-self:flex-end;color:#fff;border-bottom-right-radius:6px}' +
    '.rc-bot{align-self:flex-start;background:#fff;border:1px solid #e9e5e1;border-bottom-left-radius:6px;box-shadow:0 1px 2px rgba(28,25,23,.05)}' +
    '.rc-src{display:block;margin-top:6px;font-size:11.5px;color:#6b6560}' +
    '.rc-hand{background:#fffaeb;border-color:#f6dc9b}' +
    '.rc-typing{display:flex;gap:4px;align-items:center;padding:13px 14px}' +
    '.rc-typing i{width:7px;height:7px;border-radius:50%;background:#a8a29e;animation:rc-b 1.2s infinite ease-in-out}' +
    '.rc-typing i:nth-child(2){animation-delay:.15s}.rc-typing i:nth-child(3){animation-delay:.3s}' +
    '@keyframes rc-b{0%,60%,100%{transform:none;opacity:.5}30%{transform:translateY(-4px);opacity:1}}' +
    '.rc-op{background:#eff5ff;border-color:#c7d9fb}' +
    '.rc-who{display:block;font-size:11px;color:#6b6560;margin-bottom:2px;font-weight:600}' +
    '.rc-sys{align-self:center;font-size:12px;color:#6b6560;background:#f4f1ee;border:0;padding:3px 10px;border-radius:99px;max-width:92%;text-align:center}' +
    '.rc-chips{display:flex;flex-wrap:wrap;gap:6px;padding:4px 0 2px;align-self:stretch}' +
    '.rc-chip{border:1px solid;background:#fff;border-radius:99px;padding:6px 12px;font:inherit;font-size:13px;cursor:pointer;text-align:left;max-width:100%}' +
    '.rc-chip:hover{filter:brightness(.97)}' +
    '.rc-contact{align-self:stretch;background:#fff;border:1px solid #e9e5e1;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px;font-size:13.5px}' +
    '.rc-contact input{border:1px solid #d8d2cc;border-radius:10px;padding:9px 10px;font:inherit;font-size:14px}' +
    '.rc-contact input:focus{outline:none;border-color:#059669;box-shadow:0 0 0 3px rgba(5,150,105,.2)}' +
    '.rc-contact button{border:0;border-radius:10px;color:#fff;padding:9px;cursor:pointer;font:inherit;font-weight:600}' +
    '.rc-form{display:flex;gap:8px;padding:12px;border-top:1px solid #e9e5e1;background:#fff;align-items:flex-end}' +
    '.rc-in{flex:1;border:1px solid #d8d2cc;border-radius:14px;padding:10px 12px;font:inherit;font-size:15px;outline:none;resize:none;max-height:120px;min-height:42px;line-height:1.4}' +
    '.rc-in:focus{border-color:#a8a29e;box-shadow:0 0 0 3px rgba(168,162,158,.2)}' +
    '.rc-send{border:0;border-radius:12px;color:#fff;width:42px;height:42px;cursor:pointer;display:flex;align-items:center;justify-content:center;flex:0 0 auto}' +
    '.rc-send svg{width:18px;height:18px}.rc-send:disabled{opacity:.45;cursor:default}' +
    '.rc-foot{font-size:11px;color:#6b6560;text-align:center;padding:0 12px 10px;background:#fff}.rc-foot a{color:#6b6560;text-decoration:underline}' +
    '@media(prefers-reduced-motion:reduce){.rc-panel.open,.rc-m,.rc-typing i{animation:none}}';
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  var btn = document.createElement('button');
  btn.className = 'rc-btn';
  btn.style.background = COLOR;
  btn.setAttribute('aria-label', TITLE);
  var CHAT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>';
  btn.innerHTML = CHAT_SVG + '<span class="rc-lbl">Հարց ունե՞ք</span><span class="rc-dot"></span>';
  btn.setAttribute('aria-expanded', 'false');

  var panel = document.createElement('div');
  panel.className = 'rc-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', TITLE);
  panel.innerHTML =
    '<div class="rc-head"><span class="rc-ava"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4M9 12v1.5M15 12v1.5"/></svg></span>' +
    '<div class="rc-ht"><span class="rc-title"></span><small>Առցանց · AI օգնական</small></div>' +
    '<button type="button" class="rc-x" aria-label="Փակել">×</button></div>' +
    '<div class="rc-log" role="log" aria-live="polite"></div>' +
    '<form class="rc-form"><textarea class="rc-in" rows="1" maxlength="1000" placeholder="Գրեք ձեր հարցը…" aria-label="Հաղորդագրություն" autocomplete="off"></textarea>' +
    '<button class="rc-send" aria-label="Ուղարկել"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 3L10 14M21 3l-7 18-4-7-7-4z"/></svg></button></form>' +
    '<div class="rc-foot">' + (SLUG ? 'AI օգնական · պատասխանները՝ ընկերության գիտելիքների բազայից' : 'Դեմո · պատասխանները՝ միայն գիտելիքների բազայից') +
    ' · <a href="' + base + '/legal/privacy" target="_blank" rel="noopener">Գաղտնիություն</a></div>';
  panel.querySelector('.rc-head').style.background = COLOR;
  panel.querySelector('.rc-send').style.background = COLOR;
  panel.querySelector('.rc-title').textContent = TITLE;
  document.body.appendChild(btn);
  document.body.appendChild(panel);

  var log = panel.querySelector('.rc-log');
  var input = panel.querySelector('.rc-in');
  var send = panel.querySelector('.rc-send');
  var history = [];
  try { history = JSON.parse(store.getItem(KEY) || '[]'); } catch (e) {}

  function render(m) {
    var d = document.createElement('div');
    if (m.typing) { d.className = 'rc-m rc-bot rc-typing'; d.setAttribute('aria-label', m.text); d.innerHTML = '<i></i><i></i><i></i>'; log.appendChild(d); log.scrollTop = log.scrollHeight; return d; }
    if (m.sys) { d.className = 'rc-m rc-sys'; d.textContent = m.text; log.appendChild(d); log.scrollTop = log.scrollHeight; return d; }
    d.className = 'rc-m ' + (m.me ? 'rc-me' : 'rc-bot') + (m.handoff ? ' rc-hand' : '') + (m.typing ? ' rc-typing' : '') + (m.op ? ' rc-op' : '');
    if (m.me) d.style.background = COLOR;
    if (m.op) { var w = document.createElement('span'); w.className = 'rc-who'; w.textContent = (m.author || 'Աշխատակից') + ' · աշխատակից'; d.appendChild(w); }
    var text = m.text, src = '';
    var cut = text.search(/\n\n(Աղբյուր|Aghbyur|Источник)/);
    if (cut > -1) { src = text.slice(cut + 2); text = text.slice(0, cut); }
    d.appendChild(document.createTextNode(text));
    if (src) { var s = document.createElement('span'); s.className = 'rc-src'; s.textContent = src; d.appendChild(s); }
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
    return d;
  }
  function add(m) {
    history.push(m);
    store.setItem(KEY, JSON.stringify(history.slice(-60)));
    store.setItem(KEY + ':at', String(Date.now()));
    return render(m);
  }

  render({ text: GREETING });
  history.forEach(render);

  // Quick replies before the first question: popular questions + "talk to a person".
  var chips = null;
  if (!history.length) {
    chips = document.createElement('div');
    chips.className = 'rc-chips';
    var qs = (info.questions || []).map(function (q) { return q.question; }).filter(Boolean).slice(0, 3);
    qs.concat(['Ուզում եմ խոսել աշխատակցի հետ']).forEach(function (q) {
      var c = document.createElement('button');
      c.type = 'button'; c.className = 'rc-chip'; c.textContent = q;
      c.style.borderColor = COLOR; c.style.color = COLOR;
      c.onclick = function () { input.value = q; panel.querySelector('form').requestSubmit ? panel.querySelector('form').requestSubmit() : panel.querySelector('form').onsubmit(new Event('submit')); };
      chips.appendChild(c);
    });
    log.appendChild(chips);
  }

  // ----- a person takes over: poll for operator replies -----
  var pollTimer = null;
  function poll() {
    pollTimer = null;
    fetch(API + '?slug=' + encodeURIComponent(SLUG) + '&conversationId=' + encodeURIComponent(CONV) + '&after=' + state.after)
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (u) {
        if (!u) return;
        (u.messages || []).forEach(function (m) {
          state.after = Math.max(state.after, m.id);
          if (m.role === 'operator') add({ text: m.text, op: true, author: m.author });
          else if (m.text === 'Диалог возвращён боту' || m.text === 'Զրույցը վերադարձվել է բոտին') add({ sys: true, text: 'Զրույցը կրկին վարում է վիրտուալ օգնականը' });
          else return; // other system notes (e.g. the customer's own contact) are for operators only
          if (!panel.classList.contains('open')) btn.classList.add('rc-unread');
        });
        state.status = u.status || 'bot';
        saveState();
      })
      .catch(function () {})
      .finally(function () { if (state.status !== 'bot') pollTimer = setTimeout(poll, 5000); });
  }
  function startPolling() { if (SLUG && !pollTimer) pollTimer = setTimeout(poll, 3000); }
  if (state.status !== 'bot') startPolling();

  function askContact() {
    if (!SLUG || state.contactAsked) return;
    state.contactAsked = true; saveState();
    var f = document.createElement('form');
    f.className = 'rc-contact';
    f.innerHTML = '<span>Թողեք ձեր հեռախոսահամարը կամ email-ը, և աշխատակիցը կկապվի ձեզ հետ։ Կարող եք նաև սպասել պատասխանին այստեղ։</span>' +
      '<input name="n" maxlength="100" placeholder="Անուն" autocomplete="name">' +
      '<input name="c" maxlength="200" placeholder="Հեռախոս կամ email" required autocomplete="tel">' +
      '<button>Ուղարկել</button>';
    f.querySelector('button').style.background = COLOR;
    f.onsubmit = function (e) {
      e.preventDefault();
      var c = f.c.value.trim();
      if (!c) return;
      f.querySelector('button').disabled = true;
      fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'contact', slug: SLUG, conversationId: CONV, name: f.n.value.trim(), contact: c }) })
        .then(function (r) { f.remove(); add({ sys: true, text: r.ok ? 'Շնորհակալություն։ Աշխատակիցը կկապվի ձեզ հետ։' : 'Չհաջողվեց ուղարկել, գրեք ձեր համարը հաղորդագրությամբ։' }); })
        .catch(function () { f.querySelector('button').disabled = false; });
    };
    log.appendChild(f);
    log.scrollTop = log.scrollHeight;
  }

  function setOpen(open) {
    panel.classList.toggle('open', open);
    btn.classList.toggle('rc-open', open);
    btn.classList.remove('rc-unread');
    btn.setAttribute('aria-expanded', String(open));
    btn.innerHTML = open ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg><span class="rc-dot"></span>'
      : CHAT_SVG + '<span class="rc-lbl">Հարց ունե՞ք</span><span class="rc-dot"></span>';
    if (open) { input.focus(); log.scrollTop = log.scrollHeight; } else btn.focus();
  }
  btn.onclick = function () { setOpen(!panel.classList.contains('open')); };
  panel.querySelector('.rc-x').onclick = function () { setOpen(false); };
  panel.addEventListener('keydown', function (e) { if (e.key === 'Escape') setOpen(false); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); panel.querySelector('form').requestSubmit ? panel.querySelector('form').requestSubmit() : panel.querySelector('form').onsubmit(new Event('submit')); }
  });
  input.addEventListener('input', function () { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; });

  panel.querySelector('form').onsubmit = function (e) {
    e.preventDefault();
    var q = input.value.trim();
    if (!q || send.disabled) return;
    input.value = ''; input.style.height = '';
    if (chips) { chips.remove(); chips = null; }
    add({ me: true, text: q });
    var typing = render({ text: 'Մտածում եմ…', typing: true });
    send.disabled = true;
    // Last turns (without the source line) so the bot understands follow-up questions.
    var past = history.slice(0, -1).filter(function (m) { return !m.sys; }).slice(-6).map(function (m) {
      return { role: m.me ? 'user' : 'assistant', content: m.text.replace(/\n\n(Աղբյուր|Aghbyur|Источник)[\s\S]*$/, '') };
    });
    fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: q, history: past, slug: SLUG || undefined, conversationId: CONV }) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (x) {
        typing.remove();
        if (!x.ok) return add({ text: x.j.error || 'Սխալ։ Փորձեք կրկին։', handoff: true });
        if (x.j.operator) { state.status = 'operator'; saveState(); startPolling(); return; }
        add({ text: x.j.answer, handoff: x.j.handoff });
        if (x.j.status === 'waiting' || (x.j.handoff && SLUG)) {
          if (state.status === 'bot') { state.status = 'waiting'; saveState(); }
          startPolling();
          askContact();
        }
      })
      .catch(function () { typing.remove(); add({ text: 'Կապի խնդիր։ Փորձեք կրկին։', handoff: true }); })
      .finally(function () { send.disabled = false; input.focus(); });
  };
  if (script.dataset.open === 'true') setOpen(true);
  }
})();
