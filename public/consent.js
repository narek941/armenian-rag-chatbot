// Small, non-blocking notice about browser storage on our own pages (landing, signup, legal).
// We set no advertising or analytics cookies, so this informs instead of asking; it is never shown
// inside the chat widget on customers' sites. Hidden for good after "OK" (localStorage flag).
(function () {
  var KEY = 'storage-notice-v1';
  try { if (localStorage.getItem(KEY)) return; } catch (e) { return; }
  function show() {
    var bar = document.createElement('div');
    bar.className = 'notice-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Տեղեկացում');
    var p = document.createElement('p');
    p.append('Մենք չենք օգտագործում գովազդային կամ վերլուծական cookie-ներ, միայն կայքի աշխատանքի համար անհրաժեշտ տվյալներ։ ');
    var a = document.createElement('a'); a.href = '/legal/cookies'; a.textContent = 'Մանրամասն';
    p.append(a);
    var b = document.createElement('button'); b.type = 'button'; b.className = 'btn s'; b.textContent = 'Հասկանալի է';
    b.onclick = function () { try { localStorage.setItem(KEY, new Date().toISOString()); } catch (e) {} bar.remove(); };
    bar.append(p, b);
    document.body.append(bar);
  }
  var css = document.createElement('style');
  css.textContent = '.notice-bar{position:fixed;left:16px;bottom:16px;z-index:50;max-width:480px;display:flex;gap:14px;align-items:center;background:#fff;color:#3f3a36;border:1px solid #e9e5e1;border-radius:16px;padding:12px 14px 12px 16px;box-shadow:0 2px 6px rgba(28,25,23,.06),0 18px 48px rgba(28,25,23,.16);font-size:13.5px;line-height:1.45}' +
    '.notice-bar p{margin:0}.notice-bar a{color:#047857}.notice-bar .btn{flex:0 0 auto;white-space:nowrap}' +
    '@media(max-width:560px){.notice-bar{left:10px;right:86px;bottom:12px;max-width:none;flex-direction:column;align-items:flex-start;gap:8px}}' +
    '@media print{.notice-bar{display:none}}';
  document.head.append(css);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show); else show();
})();
