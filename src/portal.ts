/**
 * Parental Pre-Registration Portal: a single self-contained HTML page served
 * from the Worker. No external CDNs, fonts, scripts or build step.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderPortal(hotlineNumber?: string): string {
  const number = hotlineNumber?.trim();
  const callBlock = number
    ? '<p class="call">Call the North Pole at <a href="tel:' + escapeHtml(number.replace(/[^\d+]/g, "")) + '"><strong>' + escapeHtml(number) + "</strong></a></p>"
    : '<p class="call muted">The North Pole phone number will be posted here soon.</p>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>North Pole Hotline: Parent Pre-Registration</title>
<style>
  :root { --red:#b3202a; --green:#1f6b45; --cream:#fff8ec; --gold:#d9a441; --ink:#2b2118; --muted:#6f6257; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-rounded, "Nunito", "Segoe UI", system-ui, sans-serif; background: linear-gradient(180deg,#0f2f24 0%, #1f6b45 60%, #2f855a 100%); color: var(--ink); min-height:100vh; }
  .snow { text-align:center; color:#fff; padding: 28px 16px 8px; }
  .snow h1 { margin: 6px 0; font-size: 1.9rem; letter-spacing:.3px; }
  .snow p { margin: 4px 0; opacity:.92; }
  main { max-width: 560px; margin: 12px auto 40px; padding: 0 14px; }
  .card { background: var(--cream); border-radius: 18px; padding: 22px 18px; box-shadow: 0 10px 30px rgba(0,0,0,.25); border-top: 6px solid var(--red); }
  .card h2 { margin: 0 0 6px; color: var(--red); font-size: 1.3rem; }
  label { display:block; font-weight: 600; margin: 14px 0 6px; }
  input[type=tel], input[type=text], select { width:100%; padding: 12px; font-size: 1rem; border: 2px solid #e6d7bf; border-radius: 10px; background:#fff; }
  input:focus, select:focus { outline: none; border-color: var(--gold); }
  .child { border: 2px dashed #e6d7bf; border-radius: 12px; padding: 10px 12px 14px; margin-top: 12px; background: #fffdf7; }
  .child .head { display:flex; justify-content: space-between; align-items:center; font-weight:700; color: var(--green); }
  .hint { color: var(--muted); font-size: .88rem; margin: 4px 0 0; }
  .row-actions { display:flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
  button { cursor: pointer; font: inherit; border-radius: 999px; padding: 12px 18px; border: 0; font-weight: 700; }
  .primary { background: var(--red); color: #fff; width: 100%; margin-top: 18px; font-size: 1.05rem; }
  .secondary { background: #f1e6d2; color: var(--ink); }
  .link { background: none; color: var(--red); padding: 4px 6px; font-weight: 600; }
  .consent { display:flex; gap: 10px; align-items: flex-start; margin-top: 16px; font-weight: 500; }
  .consent input { width: 22px; height: 22px; margin-top: 2px; flex: none; }
  .call { text-align:center; background:#fff; border-radius: 12px; padding: 10px; margin: 12px 0 4px; font-size: 1.05rem; }
  .call a { color: var(--green); text-decoration: none; }
  .muted { color: var(--muted); }
  .privacy { font-size: .9rem; color: var(--muted); margin-top: 18px; border-top: 1px solid #eadcc6; padding-top: 12px; }
  .msg { margin-top: 14px; padding: 12px; border-radius: 10px; display:none; }
  .msg.error { display:block; background:#fde8e8; color:#8a1c1c; }
  .msg.ok { display:block; background:#e4f5ea; color:#155c36; }
  .confirm { text-align:center; }
  .confirm .big { font-size: 3rem; }
  footer { text-align:center; color:#fff; opacity:.85; font-size:.85rem; padding-bottom: 24px; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div class="snow">
  <div aria-hidden="true" style="font-size:2rem">❄️ 🎅 ❄️</div>
  <h1>North Pole Hotline</h1>
  <p>Parent Pre-Registration</p>
</div>
<main>
  <section class="card" id="formCard">
    <h2>Help Santa know who's calling 🎄</h2>
    <p>Register your phone number and your children's first names before you call. When your child calls from this number, the North Pole can greet them by name.</p>
    ${callBlock}
    <form id="regForm" novalidate>
      <label for="phone">Your phone number (the one your child will call from)</label>
      <input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(555) 123-4567" required>

      <div id="children"></div>
      <div class="row-actions">
        <button type="button" class="secondary" id="addChild">+ Add another child</button>
      </div>
      <p class="hint">First names only, please. Please don't include last names, addresses, schools, or other personal details.</p>

      <label for="ttl">Remember us for</label>
      <select id="ttl" name="ttl">
        <option value="24h" selected>24 hours</option>
        <option value="7d">7 days</option>
      </select>

      <label class="consent"><input type="checkbox" id="consent" name="consent"> <span>I am the parent or legal guardian, and I agree to the North Pole Hotline remembering this phone number and these first names for the time I chose.</span></label>

      <button type="submit" class="primary" id="submitBtn">Register with the North Pole</button>
      <div class="msg" id="formMsg" role="alert"></div>
    </form>

    <div class="privacy">
      <strong>Our privacy promise:</strong> we never store your phone number itself, only a scrambled (hashed) code made from it. We only keep first names and optional notes, and everything is deleted automatically when the time you chose runs out. You can delete it sooner below.
      <div class="row-actions"><button type="button" class="link" id="showForget">Forget my number</button></div>
      <form id="forgetForm" hidden>
        <label for="forgetPhone">Phone number to forget</label>
        <input id="forgetPhone" type="tel" inputmode="tel" placeholder="(555) 123-4567">
        <div class="row-actions"><button type="submit" class="secondary">Delete my registration</button></div>
        <div class="msg" id="forgetMsg" role="status"></div>
      </form>
    </div>
  </section>

  <section class="card confirm" id="confirmCard" hidden>
    <div class="big" aria-hidden="true">🎁</div>
    <h2>You're on the list!</h2>
    <p id="confirmText"></p>
    ${callBlock}
    <button type="button" class="secondary" id="again">Register another number</button>
  </section>
</main>
<footer>North Pole Hotline · Made with holiday magic</footer>
<script>
(function () {
  var childrenEl = document.getElementById('children');
  var addBtn = document.getElementById('addChild');
  var form = document.getElementById('regForm');
  var formMsg = document.getElementById('formMsg');
  var count = 0;

  function addChild() {
    if (count >= 3) return;
    count++;
    var div = document.createElement('div');
    div.className = 'child';
    div.innerHTML = '<div class="head"><span>Child ' + count + '</span>' + (count > 1 ? '<button type="button" class="link remove">Remove</button>' : '') + '</div>' +
      '<label>First name</label><input type="text" class="firstName" maxlength="30" autocomplete="off" placeholder="e.g. Maya">' +
      '<label>Santa\\'s secret note <span class="muted">(optional)</span></label><input type="text" class="secretNote" maxlength="160" autocomplete="off" placeholder="e.g. Loves dinosaurs and has a dog named Biscuit">' +
      '<p class="hint">Santa or an elf may mention this warmly during the call.</p>';
    childrenEl.appendChild(div);
    var rm = div.querySelector('.remove');
    if (rm) rm.addEventListener('click', function () { div.remove(); renumber(); });
    addBtn.hidden = count >= 3;
  }
  function renumber() {
    var rows = childrenEl.querySelectorAll('.child');
    count = rows.length;
    rows.forEach(function (r, i) { r.querySelector('.head span').textContent = 'Child ' + (i + 1); });
    addBtn.hidden = count >= 3;
  }
  addBtn.addEventListener('click', addChild);
  addChild();

  function show(el, kind, text) { el.className = 'msg ' + kind; el.textContent = text; }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    formMsg.className = 'msg';
    var children = [];
    childrenEl.querySelectorAll('.child').forEach(function (r) {
      var firstName = r.querySelector('.firstName').value.trim();
      var secretNote = r.querySelector('.secretNote').value.trim();
      if (firstName || secretNote) children.push({ firstName: firstName, secretNote: secretNote });
    });
    var payload = {
      phone: document.getElementById('phone').value,
      children: children,
      ttl: document.getElementById('ttl').value,
      consent: document.getElementById('consent').checked
    };
    var btn = document.getElementById('submitBtn');
    btn.disabled = true;
    fetch('/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (r) {
        btn.disabled = false;
        if (!r.ok || !r.data.ok) { show(formMsg, 'error', r.data.error || 'Something went wrong. Please try again.'); return; }
        var when = new Date(r.data.expiresAt);
        var n = r.data.childrenCount;
        document.getElementById('confirmText').textContent = 'We saved ' + n + (n === 1 ? ' child' : ' children') + ' for your number until ' + when.toLocaleString() + '.';
        document.getElementById('formCard').hidden = true;
        document.getElementById('confirmCard').hidden = false;
        window.scrollTo(0, 0);
      })
      .catch(function () { btn.disabled = false; show(formMsg, 'error', 'Network problem. Please try again.'); });
  });

  document.getElementById('again').addEventListener('click', function () {
    form.reset();
    document.getElementById('confirmCard').hidden = true;
    document.getElementById('formCard').hidden = false;
  });

  document.getElementById('showForget').addEventListener('click', function () {
    var f = document.getElementById('forgetForm');
    f.hidden = !f.hidden;
  });
  document.getElementById('forgetForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var msg = document.getElementById('forgetMsg');
    fetch('/api/register', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: document.getElementById('forgetPhone').value }) })
      .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (r) {
        if (!r.ok || !r.data.ok) { show(msg, 'error', 'Please check the phone number.'); return; }
        show(msg, 'ok', 'Done! If that number was registered, it has been forgotten.');
      })
      .catch(function () { show(msg, 'error', 'Network problem. Please try again.'); });
  });
})();
</script>
</body>
</html>`;
}

export function portalResponse(hotlineNumber?: string): Response {
  return new Response(renderPortal(hotlineNumber), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'",
    },
  });
}
