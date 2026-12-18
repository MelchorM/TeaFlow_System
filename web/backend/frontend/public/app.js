const money = cents => `₱${(cents / 100).toFixed(2)}`;
const currentPath = window.location.pathname.replace(/\/$/, '') || '/';
document.querySelectorAll('[data-password-toggle]').forEach(button => {
  const input = document.getElementById(button.getAttribute('aria-controls'));
  if (!input) return;
  const label = button.dataset.passwordLabel || 'password';
  button.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? 'Hide' : 'Show';
    button.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} ${label}`);
    button.setAttribute('aria-pressed', String(show));
  });
});
const loginForm = document.querySelector('[data-login-form]');
const loginDialog = document.querySelector('[data-login-error-dialog]');
const loginErrorMessage = document.querySelector('[data-login-error-message]');
const showLoginError = message => {
  if (!loginDialog || !loginErrorMessage || typeof loginDialog.showModal !== 'function') {
    window.alert(message);
    return;
  }
  loginErrorMessage.textContent = message;
  if (!loginDialog.open) loginDialog.showModal();
};
loginForm?.addEventListener('submit', async event => {
  event.preventDefault();
  if (loginForm.dataset.submitting === 'true') return;
  loginForm.dataset.submitting = 'true';
  loginForm.setAttribute('aria-busy', 'true');
  const submitButton = loginForm.querySelector('button[type="submit"]');
  if (submitButton) submitButton.disabled = true;
  try {
    const response = await fetch(loginForm.action, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams(new FormData(loginForm)),
      credentials: 'same-origin',
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      showLoginError(result?.error || (response.status === 429
        ? 'Too many sign-in attempts. Please wait before trying again.'
        : 'Unable to sign in. Please check your details and try again.'));
      return;
    }
    if (typeof result?.redirectTo !== 'string') throw new Error('The sign-in response was incomplete.');
    const destination = new URL(result.redirectTo, window.location.origin);
    if (destination.origin !== window.location.origin) throw new Error('The sign-in response destination was invalid.');
    window.location.assign(destination.href);
  } catch {
    showLoginError('Unable to sign in right now. Check your connection and try again.');
  } finally {
    loginForm.dataset.submitting = 'false';
    loginForm.removeAttribute('aria-busy');
    if (submitButton) submitButton.disabled = false;
  }
});
document.querySelector('[data-login-error-close]')?.addEventListener('click', () => loginDialog?.close());
loginDialog?.addEventListener('close', () => loginForm?.querySelector('[name="email"]')?.focus());
document.querySelectorAll('.main-nav a[href], .staff-nav a[href]').forEach(link => {
  const linkPath = new URL(link.href, window.location.origin).pathname.replace(/\/$/, '') || '/';
  const matches = linkPath === currentPath || (linkPath !== '/' && currentPath.startsWith(`${linkPath}/`));
  if (matches) link.setAttribute('aria-current', 'page');
});
document.querySelectorAll('input[name=small],input[name=large],input[name=price]').forEach(input => input.max = '9999.99');
document.querySelectorAll('[data-image-input]').forEach(input => {
  const form = input.form, preview = form.querySelector('[data-image-preview]'), placeholder = form.querySelector('[data-image-placeholder]');
  let previewUrl;
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.setCustomValidity(file && file.size > 8 * 1024 * 1024 ? 'Choose an image smaller than 8 MB.' : '');
    if (!file || file.size > 8 * 1024 * 1024) return;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(file);
    preview.src = previewUrl; preview.hidden = false;
    if (placeholder) placeholder.hidden = true;
  });
});
let category = 'all';
const search = document.querySelector('#menu-search');
function filterMenu() {
  const value = (search?.value || '').trim().toLowerCase();
  let count = 0;
  document.querySelectorAll('.product-card').forEach(card => {
    const matchesCategory = category === 'all' || (category === 'popular' ? card.dataset.popular === 'true' : category === 'favorites' ? card.dataset.favorite === 'true' : card.dataset.category === category);
    const visible = matchesCategory && card.dataset.search.includes(value);
    card.hidden = !visible; if (visible) count++;
  });
  const empty = document.querySelector('#menu-empty'); if (empty) empty.hidden = count > 0;
}
search?.addEventListener('input', filterMenu);
document.querySelectorAll('button.category-tab').forEach(button => button.addEventListener('click', () => {
  category = button.dataset.category;
  document.querySelectorAll('button.category-tab').forEach(tab => { const active = tab === button; tab.classList.toggle('selected', active); tab.setAttribute('aria-pressed', String(active)); });
  filterMenu();
}));
const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';
const addHidden = (form, name, value) => { const input = document.createElement('input'); input.type = 'hidden'; input.name = name; input.value = value; form.append(input); };
if (currentPath === '/cart') {
  document.querySelector('.checkout-panel a[href="/login"]')?.setAttribute('href', '/login?returnTo=%2Fcart');
  document.querySelector('.checkout-panel a[href="/register"]')?.setAttribute('href', '/register?returnTo=%2Fcart');
  document.querySelectorAll('.cart-line').forEach((line, index) => {
    const end = line.querySelector('.cart-line-end'), removeForm = end?.querySelector('form');
    const quantity = Number.parseInt(line.querySelector('p')?.textContent || '', 10);
    if (!end || !removeForm || !Number.isInteger(quantity)) return;
    const form = document.createElement('form'); form.action = `/cart/${index}/quantity`; form.method = 'post'; form.className = 'cart-quantity-form';
    addHidden(form, '_csrf', csrfToken);
    const step = (delta, label, text) => { const button = document.createElement('button'); button.className = 'quantity-step'; button.type = 'submit'; button.name = 'delta'; button.value = String(delta); button.textContent = text; button.setAttribute('aria-label', label); button.disabled = delta < 0 ? quantity <= 1 : quantity >= 20; return button; };
    const count = document.createElement('output'); count.setAttribute('aria-label', 'Quantity'); count.textContent = String(quantity);
    form.append(step(-1, 'Remove one drink', '−'), count, step(1, 'Add one drink', '+'));
    end.insertBefore(form, removeForm);
  });
}
document.querySelectorAll('.order-card').forEach(card => {
  const viewOrder = card.querySelector('a[href^="/orders/"]'), status = card.querySelector('.order-status.completed');
  const code = card.querySelector('.order-card-heading h2')?.textContent.trim(), match = code?.match(/^BB-(\d+)$/);
  if (!viewOrder || !status || !match) return;
  const form = document.createElement('form'); form.method = 'post'; form.action = `/orders/${Number(match[1])}/reorder`; form.className = 'reorder-form';
  addHidden(form, '_csrf', csrfToken);
  const button = document.createElement('button'); button.type = 'submit'; button.className = 'button secondary full'; button.textContent = 'Reorder to cart'; form.append(button); card.append(form);
});
function addManagementSearch(list, labelText, id) {
  if (!list || list.querySelector('[data-filter-item]') === null) return;
  const label = document.createElement('label'); label.className = 'management-search'; label.textContent = labelText;
  const input = document.createElement('input'); input.type = 'search'; input.className = 'form-control'; input.dataset.listFilter = id; input.placeholder = `Search ${labelText.toLowerCase()}...`; label.append(input);
  if (list.classList.contains('management-section')) list.querySelector('h2')?.after(label); else list.before(label);
  const empty = document.createElement('p'); empty.className = 'empty-message'; empty.dataset.filterEmpty = ''; empty.hidden = true; empty.textContent = `No ${labelText.toLowerCase()} match that search.`; list.append(empty);
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase(); let visible = 0;
    list.querySelectorAll('[data-filter-item]').forEach(item => { const matches = item.textContent.toLowerCase().includes(query); item.hidden = !matches; if (matches) visible++; });
    empty.hidden = visible > 0;
  });
}
if (currentPath === '/staff/inventory') {
  const list = document.querySelector('.inventory-grid');
  list?.querySelectorAll(':scope > article').forEach(item => item.dataset.filterItem = '');
  addManagementSearch(list, 'Ingredients', 'inventory-list');
}
if (currentPath === '/staff/products') {
  const toppings = document.querySelector('.inventory-grid');
  toppings?.querySelectorAll(':scope > .panel').forEach(item => item.dataset.filterItem = '');
  addManagementSearch(toppings, 'Toppings', 'topping-list');
  const products = [...document.querySelectorAll('.management-section')].at(-1);
  products?.querySelectorAll('.product-editor').forEach(item => item.dataset.filterItem = '');
  addManagementSearch(products, 'Products', 'product-list');
}
document.querySelectorAll('.drink-form').forEach(form => {
  function price() {
    let total = Number(form.querySelector('[name=variant_id]').selectedOptions[0]?.dataset.price || 0);
    form.querySelectorAll('[name=addon_ids]:checked').forEach(addon => total += Number(addon.dataset.price));
    total *= Number(form.querySelector('[name=quantity]').value || 1);
    form.querySelector('.drink-total').textContent = money(total);
  }
  form.addEventListener('input', price); form.addEventListener('change', price); price();
});
let submitting = false;
window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
document.addEventListener('submit', event => {
  if (event.defaultPrevented) return;
  const form = event.target;
  if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) { event.preventDefault(); return; }
  submitting = true;
  form.querySelectorAll('button[type=submit]').forEach(button => { button.disabled = true; });
});
document.querySelector('[data-back]')?.addEventListener('click', () => window.history.length > 1 ? window.history.back() : window.location.assign('/'));

let audio, soundEnabled = false;
document.querySelector('#enable-sound')?.addEventListener('click', async event => {
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    await audio.resume(); soundEnabled = !soundEnabled;
    event.target.textContent = soundEnabled ? 'Order sound enabled' : 'Enable order sound';
  } catch { event.target.textContent = 'Sound unavailable'; }
});
function beep() {
  if (!soundEnabled || !audio) return;
  const oscillator = audio.createOscillator(), gain = audio.createGain();
  oscillator.frequency.value = 880; gain.gain.value = 0.12;
  oscillator.connect(gain); gain.connect(audio.destination);
  oscillator.start(); oscillator.stop(audio.currentTime + 0.15);
}
function updateWaitTimes() {
  const now = Date.now();
  document.querySelectorAll('[data-wait-start]').forEach(label => {
    const started = Number(label.dataset.waitStart);
    if (!Number.isFinite(started) || started <= 0) return;
    const minutes = Math.floor(Math.max(0, now - started) / 60000);
    const ready = label.dataset.waitStatus === 'ready';
    label.textContent = minutes < 1 ? (ready ? 'Just paid' : 'Waiting less than a minute') : `${ready ? 'Since payment' : 'Waiting'} ${minutes} min`;
    label.classList.toggle('wait-time-warn', !ready && minutes >= 10 && minutes < 20);
    label.classList.toggle('wait-time-late', !ready && minutes >= 20);
  });
}
updateWaitTimes();
setInterval(updateWaitTimes, 30000);
let pane = document.querySelector('[data-poll]');
let lastEvent = pane?.dataset.eventId;
const pollInterval = Math.max(3000, Number(pane?.dataset.pollInterval) || 3000);
function sync(message, offline) {
  document.querySelectorAll('.sync-status').forEach(label => { label.textContent = message; label.classList.toggle('offline', offline); });
  pane?.querySelectorAll('button[type=submit]').forEach(button => { button.disabled = offline; });
}
async function poll() {
  if (!pane || submitting) return;
  try {
    const response = await fetch(window.location.href, { cache: 'no-store', headers: { 'X-Refresh': '1' }, signal: AbortSignal.timeout(5000) });
    if (response.redirected && response.url.includes('/login')) { window.location.assign('/login'); return; }
    if (!response.ok) throw new Error('Refresh failed');
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const fresh = doc.getElementById(pane.id); if (!fresh) throw new Error('Missing order data');
    const event = fresh.dataset.eventId;
    if (event && lastEvent !== undefined && event !== lastEvent) beep();
    if (event) lastEvent = event;
    pane.innerHTML = fresh.innerHTML; if (event) pane.dataset.eventId = event;
    updateWaitTimes();
    sync(`Updated just now · refreshes every ${Math.round(pollInterval / 1000)} seconds`, false);
  } catch { sync('Connection lost · displayed orders may be outdated', true); }
  if (!submitting) setTimeout(poll, pollInterval);
}
if (pane) { sync('Connecting…', false); setTimeout(poll, 0); }
