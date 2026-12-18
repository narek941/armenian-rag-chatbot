// The product's name and the operator's legal details: the ONE place to change them.
// "Zruyc AI" is a placeholder name. Every page, the legal texts and the build (titles, meta tags,
// sitemap) read these values. Fields left empty show a highlighted "[լրացնել]" (fill in) mark on
// the legal pages, so nothing goes live with a silently missing detail.
// Loaded by every page BEFORE the i18n files: <script src="/brand.js"></script>
(function () {
  var BRAND = {
    name: 'Zruyc AI',                 // product name (placeholder)
    legalName: '',                    // operator, e.g. «Զրույց ԱյԱյ» ՍՊԸ
    tin: '',                          // ՀՎՀՀ (taxpayer number)
    regNumber: '',                    // state registration number
    address: '',                      // legal address
    email: '',                        // general contact, e.g. hello@example.am
    privacyEmail: '',                 // requests about personal data (empty = email)
    phone: '',
    bank: '',                         // bank and account for invoices
    legalVersion: '2026-12-18',       // date of the current legal texts (bump when they change)
    draft: true,                      // true = the legal texts show a "draft, under legal review" banner
  };
  window.BRAND = BRAND;

  // Fill <span data-brand="name|legalName|...">; empty values get a visible placeholder.
  function fill() {
    document.querySelectorAll('[data-brand]').forEach(function (e) {
      var key = e.getAttribute('data-brand') || 'name';
      var v = BRAND[key] || (key === 'privacyEmail' ? BRAND.email : '');
      if (v) {
        e.textContent = v;
        if (e.tagName === 'A' && /mail/i.test(key)) e.href = 'mailto:' + v;
      } else {
        e.textContent = '[լրացնել]';
        e.classList.add('todo');
      }
    });
    if (document.title.indexOf('%BRAND%') >= 0) document.title = document.title.replace(/%BRAND%/g, BRAND.name);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fill);
  else fill();
})();
