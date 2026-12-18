import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';
import request from 'supertest';

// Every test run gets its own database. No production orders or stock are altered.
const dbName = `teaflow_test_${randomUUID().replaceAll('-', '')}`;
process.env.NODE_ENV = 'test';
process.env.DB_NAME = dbName;
process.env.SESSION_SECRET = 'test-session-secret-that-is-long-enough-1234567890';
process.env.CASHIER_DEVICE_KEY = '19d9b9713bf6b3ed3174f9586e00b3163af3bacc7c59f56ed27037209db3ce59';
process.env.KITCHEN_DEVICE_KEY = '6feb27a3e1a0aba652ec1739f5a51dacd9d50b5c90f7c8c83f2f1ca98ddc39d1';
execFileSync(process.execPath, [path.resolve('scripts/setup.js')], { env: process.env, stdio: 'pipe' });
const { pool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createApp } = await import('../src/app.js');
const { passwordHash, verifyPassword } = await import('../src/security.js');
const { createOrder, confirmPayment, dailySummary, dashboardOperations, inventoryRisks, loyaltyRewardPoints, loyaltySummary, salesReport, updateStatus } = await import('../src/orders.js');
const { activeCashierShift, openCashierShift } = await import('../src/shifts.js');
const app = createApp();
const agents = {};
let variant, secondVariant, ingredientId, addon;
let deviceToken;
let loyaltyLoginAddress = 1;
async function terminalLogin(role = 'cashier', password = 'testing-password-123') {
  return request(app).post('/api/iot/auth/login').set('X-Device-Key', config.cashierKey)
    .send({ email: `${role}@tests.local`, password });
}

function csrf(response) {
  const match = response.text.match(/name="csrf-token" content="([^"]+)"/);
  assert.ok(match, `CSRF token missing: HTTP ${response.status}`);
  return match[1];
}
async function post(agent, url, data, page = '/') {
  const token = csrf(await agent.get(page));
  return agent.post(url).type('form').send({ ...data, _csrf: token });
}
async function newCustomer() {
  const email = `loyalty-${randomUUID()}@tests.local`, password = 'testing-password-123';
  const [created] = await pool.execute('INSERT INTO tf_users (name,email,password_hash,role) VALUES (?,?,?,?)',
    ['Loyalty Test Customer', email, await passwordHash(password), 'customer']);
  const agent = request.agent(app);
  const page = await agent.get('/login');
  const login = await agent.post('/login').set('X-Forwarded-For', `198.51.100.${loyaltyLoginAddress++}`)
    .type('form').send({ email, password, _csrf: csrf(page) });
  assert.equal(login.status, 302);
  return { id: created.insertId, agent };
}
function orderData(quantity = 1) {
  return { customer_name: 'Test Customer', request_key: randomUUID(), lines: [{ variant_id: variant, quantity, sugar: 50, ice: 'light', addon_ids: [] }] };
}
async function stock() { const [[row]] = await pool.execute('SELECT stock_milli FROM tf_ingredients WHERE id=?', [ingredientId]); return row.stock_milli; }

before(async () => {
  const [[v]] = await pool.query("SELECT id FROM tf_variants WHERE size='Small' ORDER BY id LIMIT 1");
  variant = v.id;
  const [[v2]] = await pool.query("SELECT id FROM tf_variants WHERE size='Large' ORDER BY id LIMIT 1"); secondVariant = v2.id;
  const [[base]] = await pool.query("SELECT id FROM tf_ingredients WHERE name='Drink base (sample)'"); ingredientId = base.id;
  const [[a]] = await pool.query('SELECT * FROM tf_addons ORDER BY id LIMIT 1'); addon = a;
  for (const role of ['admin', 'cashier', 'kitchen', 'customer']) {
    const email = `${role}@tests.local`;
    await pool.execute('INSERT INTO tf_users (name,email,password_hash,role) VALUES (?,?,?,?)', [`Test ${role}`, email, await passwordHash('testing-password-123'), role]);
    agents[role] = request.agent(app);
    const result = await post(agents[role], '/login', { email, password: 'testing-password-123' }, '/login');
    assert.equal(result.status, 302);
  }
  const terminal = await terminalLogin();
  assert.equal(terminal.status, 200);
  deviceToken = terminal.body.token;
  await openCashierShift((await pool.execute("SELECT id FROM tf_users WHERE email='cashier@tests.local'"))[0][0].id, 50000);
});

after(async () => {
  await app.locals.sessionStore.close();
  await pool.end();
  const mysql = (await import('mysql2/promise')).default;
  const connection = await mysql.createConnection(config.mysql);
  try {
    assert.match(dbName, /^teaflow_test_[a-f0-9]{32}$/);
    await connection.query(`DROP DATABASE \`${dbName}\``);
  } finally { await connection.end(); }
});

test('staff can change their password and revoke other signed-in sessions', async () => {
  const email = `password-change-${randomUUID()}@tests.local`;
  const [created] = await pool.execute('INSERT INTO tf_users (name,email,password_hash,role) VALUES (?,?,?,?)',
    ['Password Change Test', email, await passwordHash('testing-password-123'), 'admin']);
  const ownerSession = request.agent(app);
  const ownerLogin = await post(ownerSession, '/login', { email, password: 'testing-password-123' }, '/login');
  assert.equal(ownerLogin.status, 302);
  const otherSessionId = `password-change-test-${randomUUID()}`;
  await pool.execute('INSERT INTO tf_sessions (session_id,expires,data) VALUES (?,?,?)',
    [otherSessionId, Date.now() + 3600000, JSON.stringify({ userId: created.insertId, cookie: {} })]);

  const incorrect = await post(ownerSession, '/account/password', {
    current_password: 'incorrect-password', password: 'replacement-password-456', confirm_password: 'replacement-password-456',
  });
  assert.equal(incorrect.status, 401);

  const changed = await post(ownerSession, '/account/password', {
    current_password: 'testing-password-123', password: 'replacement-password-456', confirm_password: 'replacement-password-456',
  });
  assert.equal(changed.status, 302);
  assert.equal(changed.headers.location, '/account/password');
  assert.equal((await ownerSession.get('/staff/overview')).status, 200);
  const [[saved]] = await pool.execute('SELECT password_hash FROM tf_users WHERE id=?', [created.insertId]);
  assert.equal(await verifyPassword('testing-password-123', saved.password_hash), false);
  assert.equal(await verifyPassword('replacement-password-456', saved.password_hash), true);
  const [[revoked]] = await pool.execute('SELECT session_id FROM tf_sessions WHERE session_id=?', [otherSessionId]);
  assert.equal(revoked, undefined);
});

test('sign-in, registration, change, and reset forms expose accessible password toggles', async () => {
  const pages = [
    { response: await request(app).get('/login'), ids: ['auth-password'] },
    { response: await request(app).get('/register'), ids: ['auth-password', 'auth-confirm-password'] },
    { response: await agents.admin.get('/account/password'), ids: ['current-password', 'new-password', 'confirm-new-password'] },
    { response: await request(app).get('/reset-password'), ids: ['reset-new-password', 'reset-confirm-password'] },
  ];

  for (const { response, ids } of pages) {
    assert.equal(response.status, 200);
    for (const id of ids) {
      assert.match(response.text, new RegExp(`id="${id}"[^>]*type="password"`));
      assert.match(response.text, new RegExp(`data-password-toggle[^>]*aria-controls="${id}"`));
    }
  }
  assert.match(pages[0].response.text, /data-login-form/);
  assert.match(pages[0].response.text, /data-login-error-dialog/);

  const loginAgent = request.agent(app);
  const loginPage = await loginAgent.get('/login');
  for (const [email, password] of [
    [`missing-${randomUUID()}@tests.local`, 'testing-password-123'],
    ['admin@tests.local', 'wrong-password-123'],
  ]) {
    const response = await loginAgent.post('/login')
      .set('X-Forwarded-For', '198.51.100.251')
      .set('Accept', 'application/json')
      .type('form')
      .send({ email, password, _csrf: csrf(loginPage) });
    assert.equal(response.status, 401);
    assert.equal(response.headers.location, undefined);
    assert.deepEqual(response.body, { error: 'The email or password is incorrect.' });
  }
});

test('landing best sellers auto-rotate and show only a drink name and price', async () => {
  const result = await request(app).get('/');
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.text, /class="landing-rating"/);
  assert.match(result.text, /Wintermelon/);
  assert.doesNotMatch(result.text, /Customize this drink|class="best-seller-category"|class="best-seller-rank"/);
  assert.doesNotMatch(result.text, /View full menu|See all drinks|Browse the menu/);
  assert.equal((result.text.match(/class="landing-category /g) ?? []).length, 3);
  assert.match(result.text, /class="button landing-primary" href="\/menu">Explore the menu/);
  assert.doesNotMatch(result.text, /data-best-sellers-(?:prev|next)|Previous best sellers|Next best sellers/);
  assert.match(result.text, /class="best-seller-info"><h3>Wintermelon<\/h3><strong>[^<]+<\/strong><\/div>/);
  const featuredLink = result.text.match(/href="(\/drinks\/\d+)" aria-label="View/);
  assert.ok(featuredLink, 'featured drink image should open its drink page');
  const drink = await request(app).get(featuredLink[1]);
  assert.equal(drink.status, 200);
  assert.match(drink.text, /name="sugar"/);
  assert.match(drink.text, /name="ice"/);
  assert.match(drink.text, /Crushed Oreo/);
  assert.ok(result.headers['content-security-policy']);
  assert.equal((result.text.match(/class="landing-category [^"]+" href="\/menu"/g) ?? []).length, 3);

  const script = await request(app).get('/assets/best-sellers.js');
  assert.equal(script.status, 200);
  const cards = Array.from({ length: 3 }, () => ({ dataset: {}, setAttribute() {}, inert: false }));
  const track = {
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    querySelectorAll: () => cards,
    addEventListener() {},
    matches: () => false,
    contains: () => false,
  };
  const intervals = [];
  vm.runInNewContext(script.text, {
    document: {
      hidden: false,
      activeElement: null,
      querySelector: () => track,
    },
    window: {
      matchMedia: () => ({ matches: false }),
      setInterval: (callback, delay) => intervals.push({ callback, delay }),
      setTimeout() {},
    },
  });
  assert.equal(intervals.length, 1, 'best sellers should start autoplay');
  assert.equal(intervals[0].delay, 2000);
  intervals[0].callback();
  assert.deepEqual(cards.map(card => card.dataset.position), ['left-1', 'center', 'right-1']);
});

test('drink detail page shows customization options and add to cart', async () => {
  const [[product]] = await pool.execute('SELECT product_id FROM tf_variants WHERE id=?', [variant]);
  const result = await request(app).get(`/drinks/${product.product_id}`);
  assert.equal(result.status, 200);
  assert.match(result.text, /Add-ons/);
  assert.match(result.text, /name="sugar"/);
  assert.match(result.text, /name="ice"/);
  assert.match(result.text, /Add to cart/);
  assert.equal((await request(app).get('/drinks/999999999')).status, 404);
});

test('daily sales use Manila payment boundaries, all channels and completed orders without multiplying money', async () => {
  const sample = orderData(2);
  sample.lines.push({ variant_id: secondVariant, quantity: 3, sugar: 100, ice: 'regular', addon_ids: [addon.id] });
  const first = await createOrder(sample, 'test:daily', 'cashier');
  const second = await createOrder(orderData(4), 'test:daily', 'web');
  const beforeDay = await createOrder(orderData(7), 'test:daily', 'cashier');
  const afterDay = await createOrder(orderData(8), 'test:daily', 'cashier');
  const unpaid = await createOrder(orderData(9), 'test:daily', 'cashier');
  // These fixtures belong exclusively to this run's temporary database.
  for (const [order, at, status] of [
    [first, '2001-04-01 16:00:00', 'completed'],
    [second, '2001-04-02 15:59:59', 'queued'],
    [beforeDay, '2001-04-01 15:59:59', 'completed'],
    [afterDay, '2001-04-02 16:00:00', 'queued'],
  ]) await pool.execute('UPDATE tf_orders SET paid_at=?,status=? WHERE id=?', [at, status, order.id]);
  const expected = { day: '2001-04-02', timezone: 'Asia/Manila', paid_orders: 2,
    drinks_sold: 9, total_cents: first.total_cents + second.total_cents };
  for (const instant of ['2001-04-01T16:00:00Z', '2001-04-02T15:59:59Z']) {
    const { generated_at, ...actual } = await dailySummary(new Date(instant));
    assert.equal(generated_at, instant.replace('Z', '.000Z'));
    assert.deepEqual(actual, expected);
  }
  const empty = await dailySummary(new Date('2001-03-01T00:00:00Z'));
  assert.equal(empty.paid_orders, 0); assert.equal(empty.drinks_sold, 0); assert.equal(empty.total_cents, 0);
  assert.equal((await pool.execute('SELECT paid_at FROM tf_orders WHERE id=?', [unpaid.id]))[0][0].paid_at, null);
  const report = await salesReport({ range: 7, now: new Date('2001-04-02T15:59:59Z') });
  assert.equal(report.start_day, '2001-03-27');
  assert.equal(report.end_day, '2001-04-02');
  assert.equal(report.paid_orders, 3);
  assert.equal(report.drinks_sold, 16);
  assert.equal(report.total_cents, first.total_cents + second.total_cents + beforeDay.total_cents);
  assert.deepEqual([report.previous.start_day, report.previous.end_day], ['2001-03-20', '2001-03-26']);
  assert.equal(report.channels.reduce((sum, channel) => sum + channel.total_cents, 0), report.total_cents);
  assert.equal(report.top_products.reduce((sum, product) => sum + product.drinks_sold, 0), report.drinks_sold);
  const reportByDay = Object.fromEntries(report.days.map(day => [day.day, day]));
  assert.equal(reportByDay['2001-04-01'].total_cents, beforeDay.total_cents);
  assert.equal(reportByDay['2001-04-02'].total_cents, first.total_cents + second.total_cents);
  assert.equal(reportByDay['2001-04-03'], undefined);
});

test('daily summary is cashier-only, authenticated and never cached', async () => {
  assert.equal((await request(app).get('/api/iot/summary')).status, 401);
  assert.equal((await request(app).get('/api/iot/summary').set('X-Device-Key', config.kitchenKey)).status, 403);
  const response = await request(app).get('/api/iot/summary').set('X-Device-Key', config.cashierKey);
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.body.timezone, 'Asia/Manila');
  assert.match(response.body.day, /^\d{4}-\d{2}-\d{2}$/);
  for (const field of ['paid_orders', 'drinks_sold', 'total_cents']) assert.ok(Number.isSafeInteger(response.body[field]));
});

test('overview kitchen timing and inventory runway use recorded operational data', async () => {
  const order = await createOrder(orderData(), 'dashboard-operations-test', 'cashier');
  const paidAt = new Date(Math.floor(Date.now() / 60000) * 60000 - 60 * 60000);
  const readyAt = new Date(paidAt.getTime() + 8 * 60000);
  await pool.execute("UPDATE tf_orders SET paid_at=?,status='preparing' WHERE id=?", [paidAt, order.id]);
  await pool.execute("INSERT INTO tf_order_events (order_id,type,created_at) VALUES (?,'ready',?)", [order.id, readyAt]);
  const operations = await dashboardOperations(new Date(paidAt.getTime() - 60000), new Date(paidAt.getTime() + 60000));
  assert.equal(operations.ready_orders, 1);
  assert.equal(operations.average_ready_seconds, 480);
  assert.ok(operations.overdue_orders.some(item => item.code === `BB-${String(order.id).padStart(5, '0')}` && item.wait_minutes >= 15));

  const [[ingredient]] = await pool.execute('SELECT stock_milli FROM tf_ingredients WHERE id=?', [ingredientId]);
  const addedUse = Math.max(1000, Number(ingredient.stock_milli) * 5);
  await pool.execute('INSERT INTO tf_stock_movements (ingredient_id,order_id,delta_milli,reason) VALUES (?,?,?,?)',
    [ingredientId, order.id, -addedUse, 'Dashboard runway test']);
  const risk = (await inventoryRisks()).find(item => item.id === ingredientId);
  assert.ok(risk);
  assert.ok(risk.order_use_milli >= addedUse);
  if (Number(ingredient.stock_milli) > 0) assert.ok(risk.days_remaining <= 7);
});

test('all staff pages render for the owner', async () => {
  for (const route of ['/staff/overview', '/staff/orders', '/staff/kitchen', '/staff/inventory', '/staff/products', '/staff/devices', '/staff/accounts', '/staff/shifts']) {
    const result = await agents.admin.get(route);
    assert.equal(result.status, 200, route);
  }
});

test('cashier shifts reconcile cash and GCash sales from staff and terminal payments', async () => {
  assert.equal((await agents.kitchen.get('/staff/shifts')).status, 403);
  const initialShift = await activeCashierShift();
  assert.ok(initialShift);
  assert.equal(initialShift.opening_cash_cents, 50000);
  const shiftsPage = await agents.cashier.get('/staff/shifts');
  assert.equal(shiftsPage.status, 200);
  assert.match(shiftsPage.text, /Expected drawer cash/);
  assert.equal((await post(agents.admin, '/staff/shifts/open', { opening_cash: '100.00' }, '/staff/shifts')).status, 409);

  const webOrder = await createOrder(orderData(), `shift-web:${randomUUID()}`, 'cashier');
  const webPayment = await post(agents.cashier, `/staff/orders/${webOrder.id}/pay`, { payment_method: 'gcash' }, '/staff/orders');
  assert.equal(webPayment.status, 302);
  const [[savedWebPayment]] = await pool.execute('SELECT shift_id,payment_method FROM tf_orders WHERE id=?', [webOrder.id]);
  assert.equal(Number(savedWebPayment.shift_id), Number(initialShift.id));
  assert.equal(savedWebPayment.payment_method, 'gcash');

  const terminalOrder = await createOrder(orderData(), `shift-device:${randomUUID()}`, 'cashier');
  const terminalPayment = await request(app).post(`/api/iot/orders/${terminalOrder.id}/pay`)
    .set('X-Device-Key', config.cashierKey).set('X-Operator-Token', deviceToken).send({ payment_method: 'cash' });
  assert.equal(terminalPayment.status, 200);
  const [[savedTerminalPayment]] = await pool.execute('SELECT shift_id,payment_method FROM tf_orders WHERE id=?', [terminalOrder.id]);
  assert.equal(Number(savedTerminalPayment.shift_id), Number(initialShift.id));
  assert.equal(savedTerminalPayment.payment_method, 'cash');

  const [[totals]] = await pool.execute(`SELECT
    SUM(CASE WHEN payment_method='cash' THEN total_cents ELSE 0 END) AS cash_sales,
    SUM(CASE WHEN payment_method='gcash' THEN total_cents ELSE 0 END) AS gcash_sales
    FROM tf_orders WHERE shift_id=?`, [initialShift.id]);
  const countedCash = Number(initialShift.opening_cash_cents) + Number(totals.cash_sales) - 125;
  const close = await post(agents.cashier, `/staff/shifts/${initialShift.id}/close`, {
    counted_cash: (countedCash / 100).toFixed(2), closing_note: 'Counted drawer after service',
  }, '/staff/shifts');
  assert.equal(close.status, 302);
  const [[closed]] = await pool.execute('SELECT closed_by,opening_cash_cents,counted_cash_cents,cash_sales_cents,gcash_sales_cents,variance_cents,closing_note FROM tf_cashier_shifts WHERE id=?', [initialShift.id]);
  assert.equal(Number(closed.opening_cash_cents) + Number(closed.cash_sales_cents) + Number(closed.variance_cents), Number(closed.counted_cash_cents));
  assert.equal(Number(closed.gcash_sales_cents), Number(totals.gcash_sales));
  assert.equal(Number(closed.variance_cents), -125);
  assert.equal(closed.closing_note, 'Counted drawer after service');

  const unpaid = await createOrder(orderData(), `shift-closed:${randomUUID()}`, 'cashier');
  const rejectedPayment = await request(app).post(`/api/iot/orders/${unpaid.id}/pay`)
    .set('X-Device-Key', config.cashierKey).send({ payment_method: 'cash' });
  assert.equal(rejectedPayment.status, 409);

  const ordersWithoutShift = await agents.cashier.get('/staff/orders');
  assert.match(ordersWithoutShift.text, /class="button secondary" href="\/staff\/shifts">Open cashier shift/);
  assert.match(ordersWithoutShift.text, /href="\/staff\/shifts">Open shift to confirm payment/);

  const openNew = await post(agents.admin, '/staff/shifts/open', { opening_cash: '100.50' }, '/staff/shifts');
  assert.equal(openNew.status, 302);
  const [[nextShift]] = await pool.query('SELECT id,opened_by,opening_cash_cents FROM tf_cashier_shifts WHERE closed_at IS NULL');
  assert.equal(Number(nextShift.opened_by), Number((await pool.execute("SELECT id FROM tf_users WHERE email='admin@tests.local'"))[0][0].id));
  assert.equal(Number(nextShift.opening_cash_cents), 10050);
});

test('admins can create, update, reset, and deactivate staff accounts', async () => {
  assert.equal((await agents.cashier.get('/staff/accounts')).status, 403);
  assert.equal((await agents.customer.get('/staff/accounts')).status, 403);
  const page = await agents.admin.get('/staff/accounts');
  assert.match(page.text, /Staff accounts/);
  assert.match(page.text, /href="\/staff\/accounts"/);

  const email = `managed-${randomUUID()}@tests.local`;
  const created = await post(agents.admin, '/staff/accounts', { name: 'Managed Cashier', email, role: 'cashier' }, '/staff/accounts');
  assert.equal(created.status, 302);
  const accountPage = await agents.admin.get('/staff/accounts');
  const initialPassword = accountPage.text.match(/Temporary password: ([A-Za-z0-9_-]+)\./)?.[1];
  assert.ok(initialPassword, 'A one-time temporary password is shown after account creation');
  assert.doesNotMatch((await agents.admin.get('/staff/accounts')).text, new RegExp(initialPassword));
  const [[account]] = await pool.execute('SELECT id,role,active FROM tf_users WHERE email=?', [email]);
  assert.equal(account.role, 'cashier');
  assert.equal(account.active, 1);
  const forbiddenDelete = await post(agents.cashier, `/staff/accounts/${account.id}/delete`, {}, '/staff/orders');
  assert.equal(forbiddenDelete.status, 403);

  const staff = request.agent(app);
  const loginPage = await staff.get('/login');
  const login = await staff.post('/login').type('form').send({ email, password: initialPassword, _csrf: csrf(loginPage) });
  assert.equal(login.status, 302);
  assert.equal(login.headers.location, '/staff/orders');
  const deviceLogin = await request(app).post('/api/iot/auth/login').set('X-Device-Key', config.cashierKey).send({ email, password: initialPassword });
  assert.equal(deviceLogin.status, 200);

  const updatedEmail = `managed-kitchen-${randomUUID()}@tests.local`;
  const updated = await post(agents.admin, `/staff/accounts/${account.id}`, {
    name: 'Managed Kitchen', email: updatedEmail, role: 'kitchen', active: '1',
  }, '/staff/accounts');
  assert.equal(updated.status, 302);
  assert.equal((await staff.get('/staff/orders')).headers.location, '/login');
  const deviceState = await request(app).get('/api/iot/state').set('X-Device-Key', config.cashierKey).set('X-Operator-Token', deviceLogin.body.token);
  assert.equal(deviceState.status, 401);
  const [[updatedAccount]] = await pool.execute('SELECT name,role,active FROM tf_users WHERE id=?', [account.id]);
  assert.equal(updatedAccount.name, 'Managed Kitchen');
  assert.equal(updatedAccount.role, 'kitchen');
  assert.equal(updatedAccount.active, 1);

  const reset = await post(agents.admin, `/staff/accounts/${account.id}/reset-password`, {}, '/staff/accounts');
  assert.equal(reset.status, 302);
  const resetPage = await agents.admin.get('/staff/accounts');
  const temporaryPassword = resetPage.text.match(/Temporary password generated: ([A-Za-z0-9_-]+)\./)?.[1];
  assert.ok(temporaryPassword, 'A one-time password is shown after reset');
  const invalidLoginPage = await request(app).get('/login');
  const oldPasswordLogin = await request(app).post('/login').type('form').send({ email: updatedEmail, password: initialPassword, _csrf: csrf(invalidLoginPage) });
  assert.equal(oldPasswordLogin.status, 401);
  const replacement = request.agent(app);
  const replacementLoginPage = await replacement.get('/login');
  const replacementLogin = await replacement.post('/login').type('form').send({ email: updatedEmail, password: temporaryPassword, _csrf: csrf(replacementLoginPage) });
  assert.equal(replacementLogin.status, 302);
  assert.equal(replacementLogin.headers.location, '/staff/kitchen');

  const deactivated = await post(agents.admin, `/staff/accounts/${account.id}`, {
    name: 'Managed Kitchen', email: updatedEmail, role: 'kitchen', active: '0',
  }, '/staff/accounts');
  assert.equal(deactivated.status, 302);
  assert.equal((await replacement.get('/staff/kitchen')).headers.location, '/login');
  const [[inactiveAccount]] = await pool.execute('SELECT active FROM tf_users WHERE id=?', [account.id]);
  assert.equal(inactiveAccount.active, 0);
  const inactiveLoginPage = await request(app).get('/login');
  const inactiveLogin = await request(app).post('/login').type('form').send({ email: updatedEmail, password: temporaryPassword, _csrf: csrf(inactiveLoginPage) });
  assert.equal(inactiveLogin.status, 401);
  const deleted = await post(agents.admin, `/staff/accounts/${account.id}/delete`, {}, '/staff/accounts');
  assert.equal(deleted.status, 302);
  const [[deletedAccount]] = await pool.execute('SELECT id FROM tf_users WHERE id=?', [account.id]);
  assert.equal(deletedAccount, undefined);

  const [[admin]] = await pool.execute("SELECT id FROM tf_users WHERE email='admin@tests.local'");
  const selfEdit = await post(agents.admin, `/staff/accounts/${admin.id}`, {
    name: 'Changed Admin', email: 'changed-admin@tests.local', role: 'cashier', active: '1',
  }, '/staff/accounts');
  assert.equal(selfEdit.status, 403);
  const selfDelete = await post(agents.admin, `/staff/accounts/${admin.id}/delete`, {}, '/staff/accounts');
  assert.equal(selfDelete.status, 403);

  const protectedEmail = `staff-history-${randomUUID()}@tests.local`;
  const [protectedInsert] = await pool.execute('INSERT INTO tf_users (name,email,password_hash,role) VALUES (?,?,?,?)',
    ['Staff With History', protectedEmail, await passwordHash('testing-password-123'), 'cashier']);
  await pool.execute('INSERT INTO tf_stock_movements (ingredient_id,user_id,delta_milli,reason) VALUES (?,?,0,?)',
    [ingredientId, protectedInsert.insertId, 'Deletion guard test']);
  const protectedDelete = await post(agents.admin, `/staff/accounts/${protectedInsert.insertId}/delete`, {}, '/staff/accounts');
  assert.equal(protectedDelete.status, 409);
  assert.match(protectedDelete.text, /cannot be permanently deleted/i);
  const [[protectedAccount]] = await pool.execute('SELECT id FROM tf_users WHERE id=?', [protectedInsert.insertId]);
  assert.equal(protectedAccount.id, protectedInsert.insertId);
});

test('admin and cashier overview shows 7-day and 30-day sales reports', async () => {
  const weekly = await agents.admin.get('/staff/overview');
  assert.equal(weekly.status, 200);
  assert.equal(weekly.headers['cache-control'], 'no-store');
  assert.match(weekly.text, /Sales report/);
  assert.match(weekly.text, /Paid sales · last 7 days/);
  assert.equal((weekly.text.match(/class="sales-chart-day"/g) || []).length, 7);
  const monthly = await agents.cashier.get('/staff/overview?range=30');
  assert.equal(monthly.status, 200);
  assert.match(monthly.text, /Paid sales · last 30 days/);
  assert.equal((monthly.text.match(/class="sales-chart-day"/g) || []).length, 30);
  assert.match(weekly.text, /Top drinks/);
  assert.match(weekly.text, /Sales channels/);
  assert.match(weekly.text, /Payment to ready/);
  assert.match(weekly.text, /Stock runway alerts/);
  assert.match(weekly.text, /Actionable alerts/);
  assert.match(weekly.text, /actionable-alert urgent/);
  assert.match(weekly.text, /href="\/staff\/kitchen"/);
  assert.match(weekly.text, /href="\/staff\/inventory"/);
  assert.match(weekly.text, /href="\/staff\/devices"/);
  const custom = await agents.admin.get('/staff/overview?from=2001-04-01&to=2001-04-02');
  assert.equal(custom.status, 200);
  assert.match(custom.text, /Paid sales · custom period/);
  assert.equal((custom.text.match(/class="sales-chart-day"/g) || []).length, 2);
  assert.equal((await agents.admin.get('/staff/overview?from=2025-02-30&to=2025-03-01')).status, 400);
  assert.equal((await agents.admin.get('/staff/overview?from=2024-01-01&to=2025-01-02')).status, 400);
  const csv = await agents.cashier.get('/staff/overview/export.csv?from=2001-04-01&to=2001-04-02');
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['content-disposition'], /bestbrew-dashboard-report\.csv/);
  assert.match(csv.text, /Daily sales/);
  assert.match(csv.text, /Website/);
  assert.equal((await agents.kitchen.get('/staff/overview')).status, 403);
});

test('IoT status page records authenticated device contact and firmware telemetry', async () => {
  const response = await request(app).get('/api/iot/state?firmware=status-page-test&uptime_ms=12345&rssi=-55&request_failures=2&pending_updates=1&poll_gap_ms=80&request_ms=50&setup_ms=4&http_ms=35&body_ms=11')
    .set('X-Device-Key', config.cashierKey);
  assert.equal(response.status, 200);
  const status = await agents.admin.get('/api/staff/devices');
  assert.equal(status.status, 200);
  assert.equal(status.headers['cache-control'], 'no-store');
  const cashier = status.body.devices.find(device => device.role === 'cashier');
  assert.equal(cashier.state, 'recent-request');
  assert.equal(cashier.firmware, 'status-page-test');
  assert.equal(cashier.rssi, -55);
  assert.equal(cashier.pending_updates, 1);
  assert.equal(cashier.setup_ms, 4);
  assert.equal(cashier.http_ms, 35);
  assert.equal(cashier.body_ms, 11);
  assert.equal((await agents.customer.get('/staff/devices')).status, 403);
  const page = await agents.admin.get('/staff/devices');
  assert.match(page.text, /Cashier terminal/);
  assert.match(page.text, /status-page-test/);
});

test('web checkout requires login and state changes require CSRF', async () => {
  assert.equal((await request(app).post('/cart/add').type('form').send({ variant_id: variant })).status, 419);
  assert.equal((await request(app).get('/staff/orders')).status, 302);
  assert.equal((await agents.customer.get('/staff/orders')).status, 403);
  const guest = request.agent(app), cart = await guest.get('/cart');
  const checkout = await guest.post('/checkout').type('form').send({ _csrf: csrf(cart) });
  assert.equal(checkout.status, 302);
  assert.equal(checkout.headers.location, '/login');
  assert.equal((await guest.get('/staff/qr-code')).status, 404);
});

test('registration always creates a customer even if an admin role is submitted', async () => {
  const agent = request.agent(app);
  agents.otherCustomer = agent;
  const result = await post(agent, '/register', { name: 'New Customer', email: 'new@tests.local', password: 'long-password-123', confirm_password: 'long-password-123', role: 'admin' }, '/register');
  assert.equal(result.status, 302);
  const [[row]] = await pool.execute('SELECT role,password_hash FROM tf_users WHERE email=?', ['new@tests.local']);
  assert.equal(row.role, 'customer'); assert.notEqual(row.password_hash, 'long-password-123');
});

test('customer cart, checkout, private tracking and history form one complete flow', async () => {
  const add = await post(agents.customer, '/cart/add', { variant_id: variant, quantity: 2, sugar: 25, ice: 'none', addon_ids: addon.id, unit_cents: 1 });
  assert.equal(add.status, 302);
  const page = await agents.customer.get('/cart'); assert.equal(page.status, 200);
  const key = page.text.match(/name="request_key" value="([^"]+)"/)[1];
  const total = page.text.match(/name="quoted_total_cents" value="(\d+)"/)[1];
  const checkout = await agents.customer.post('/checkout').type('form').send({ _csrf: csrf(page), request_key: key, quoted_total_cents: total, customer_name: 'Pickup Customer', total_cents: 1 });
  assert.equal(checkout.status, 302); assert.match(checkout.headers.location, /^\/orders\//);
  const track = await agents.customer.get(checkout.headers.location); assert.equal(track.status, 200);
  assert.match(track.text, /25% sugar/); assert.match(track.text, /none ice/); assert.match(track.text, /Awaiting payment/);
  const receipt = await agents.cashier.get(checkout.headers.location); assert.equal(receipt.status, 200);
  assert.equal((await agents.otherCustomer.get(checkout.headers.location)).status, 404);
  const duplicate = await agents.customer.post('/checkout').type('form').send({ _csrf: csrf(page), request_key: key, quoted_total_cents: total, customer_name: 'Pickup Customer' });
  assert.equal(duplicate.headers.location, checkout.headers.location);
  const [[count]] = await pool.execute('SELECT COUNT(*) AS count FROM tf_orders WHERE request_key=?', [key]); assert.equal(count.count, 1);
  assert.equal((await agents.customer.get('/my-orders')).status, 200);
  assert.equal((await request(app).get(checkout.headers.location)).status, 302);
});

test('loyalty points are earned once after a signed-in customer order is paid', async () => {
  const customer = await newCustomer();
  const order = await createOrder(orderData(2), `loyalty:${randomUUID()}`, 'web', customer.id);
  assert.equal((await loyaltySummary(customer.id)).balance, 0);
  await confirmPayment(order.id);
  const earned = Math.floor(order.total_cents / 1000);
  assert.ok(earned > 0);
  assert.deepEqual(await loyaltySummary(customer.id), { balance: earned, reserved: 0, available: earned });
  await confirmPayment(order.id);
  const [[entry]] = await pool.execute("SELECT COUNT(*) AS count FROM tf_loyalty_ledger WHERE order_id=? AND entry_type='earned'", [order.id]);
  assert.equal(entry.count, 1);
  const rewards = await customer.agent.get('/account/rewards');
  assert.equal(rewards.status, 200);
  assert.match(rewards.text, /href="\/account\/rewards" class="nav-item"><svg aria-hidden="true" focusable="false"/);
  assert.match(rewards.text, /<svg class="loyalty-award-icon"/);
  assert.doesNotMatch(rewards.text, /more points until your next free small drink/i);
  assert.equal((await agents.admin.get('/account/rewards')).status, 403);
});

test('customers cannot redeem loyalty points before earning enough', async () => {
  const customer = await newCustomer();
  await assert.rejects(
    createOrder({ ...orderData(), redeem_points: '100', reward_item_index: '0' }, `loyalty-insufficient:${randomUUID()}`, 'web', customer.id),
    error => error.status === 409,
  );
});

test('customer reward redemption reserves 100 points, grants a free small drink, and cancellation releases reservation', async () => {
  const customer = await newCustomer();
  const anchor = await createOrder(orderData(), `loyalty-anchor:${randomUUID()}`, 'cashier');
  await confirmPayment(anchor.id);
  await pool.execute("INSERT INTO tf_loyalty_ledger (user_id,order_id,points_delta,entry_type) VALUES (?,?,100,'earned')", [customer.id, anchor.id]);
  assert.equal((await loyaltySummary(customer.id)).available, loyaltyRewardPoints);

  await post(customer.agent, '/cart/add', { variant_id: variant, quantity: 1, sugar: 50, ice: 'light', addon_ids: [] }, '/menu');
  let page = await customer.agent.get('/cart');
  assert.match(page.text, /Redeem 100 points for one free small drink/);
  assert.match(page.text, /class="loyalty-award-icon"/);
  let key = page.text.match(/name="request_key" value="([^"]+)"/)[1];
  let total = page.text.match(/name="quoted_total_cents" value="(\d+)"/)[1];
  let checkout = await customer.agent.post('/checkout').type('form').send({
    _csrf: csrf(page), request_key: key, quoted_total_cents: total, customer_name: 'Loyalty Test',
    redeem_points: '100', reward_item_index: '0',
  });
  assert.equal(checkout.status, 302);
  let [[reservedOrder]] = await pool.execute('SELECT id,loyalty_points_used,total_cents FROM tf_orders WHERE tracking_token=?', [checkout.headers.location.split('/').at(-1)]);
  assert.equal(reservedOrder.loyalty_points_used, loyaltyRewardPoints);
  assert.equal((await loyaltySummary(customer.id)).available, 0);
  let [[rewardItem]] = await pool.execute('SELECT quantity,unit_cents,size FROM tf_order_items WHERE order_id=? AND unit_cents=0', [reservedOrder.id]);
  assert.deepEqual({ quantity: rewardItem.quantity, unit_cents: rewardItem.unit_cents, size: rewardItem.size }, { quantity: 1, unit_cents: 0, size: 'Small' });

  const cancelled = await post(customer.agent, `/orders/${reservedOrder.id}/cancel`, {}, '/my-orders');
  assert.equal(cancelled.status, 302);
  assert.equal((await loyaltySummary(customer.id)).available, loyaltyRewardPoints);
  const [[cancelledOrder]] = await pool.execute('SELECT status FROM tf_orders WHERE id=?', [reservedOrder.id]);
  assert.equal(cancelledOrder.status, 'cancelled');

  await post(customer.agent, '/cart/add', { variant_id: variant, quantity: 1, sugar: 50, ice: 'light', addon_ids: [] }, '/menu');
  page = await customer.agent.get('/cart');
  key = page.text.match(/name="request_key" value="([^"]+)"/)[1];
  total = page.text.match(/name="quoted_total_cents" value="(\d+)"/)[1];
  checkout = await customer.agent.post('/checkout').type('form').send({
    _csrf: csrf(page), request_key: key, quoted_total_cents: total, customer_name: 'Loyalty Test',
    redeem_points: '100', reward_item_index: '0',
  });
  assert.equal(checkout.status, 302);
  const [[paidOrder]] = await pool.execute('SELECT id,total_cents FROM tf_orders WHERE tracking_token=?', [checkout.headers.location.split('/').at(-1)]);
  await confirmPayment(paidOrder.id);
  const earnedOnPaidOrder = Math.floor(paidOrder.total_cents / 1000);
  assert.equal((await loyaltySummary(customer.id)).balance, earnedOnPaidOrder);
  const [[pointRows]] = await pool.execute('SELECT COUNT(*) AS count FROM tf_loyalty_ledger WHERE order_id=?', [paidOrder.id]);
  assert.equal(pointRows.count, 2);
});

test('customers can privately submit and update feedback only for their own paid website orders', async () => {
  const customer = await newCustomer(), otherCustomer = await newCustomer();
  const order = await createOrder(orderData(), `feedback:${randomUUID()}`, 'web', customer.id);
  const feedbackPath = `/orders/${order.id}/feedback`;
  assert.equal((await customer.agent.get(feedbackPath)).status, 404);
  const walkIn = await createOrder(orderData(), `feedback-walkin:${randomUUID()}`, 'cashier');
  await confirmPayment(walkIn.id);
  assert.equal((await customer.agent.get(`/orders/${walkIn.id}/feedback`)).status, 404);
  await confirmPayment(order.id);

  const form = await customer.agent.get(feedbackPath);
  assert.equal(form.status, 200);
  assert.match(form.text, /private to the shop/i);
  assert.match(form.text, /rating is included anonymously/i);
  assert.equal((await otherCustomer.agent.get(feedbackPath)).status, 404);
  assert.equal((await post(otherCustomer.agent, feedbackPath, { rating: '5' }, '/my-orders')).status, 404);
  assert.equal((await post(customer.agent, feedbackPath, { rating: '6' }, '/my-orders')).status, 422);
  assert.equal((await post(customer.agent, feedbackPath, { rating: '5', comment_text: 'x'.repeat(1001) }, '/my-orders')).status, 422);

  const maxLength = await post(customer.agent, feedbackPath, { rating: '5', comment_text: 'x'.repeat(1000) }, '/my-orders');
  assert.equal(maxLength.status, 302);
  const [[savedLength]] = await pool.execute('SELECT CHAR_LENGTH(comment_text) AS length FROM tf_customer_feedback WHERE order_id=?', [order.id]);
  assert.equal(savedLength.length, 1000);
  const first = await post(customer.agent, feedbackPath, { rating: '5', comment_text: 'Great tea!' }, '/my-orders');
  assert.equal(first.status, 302);
  const [[saved]] = await pool.execute('SELECT rating,comment_text FROM tf_customer_feedback WHERE order_id=?', [order.id]);
  assert.deepEqual(saved, { rating: 5, comment_text: 'Great tea!' });

  const noComment = await post(customer.agent, feedbackPath, { rating: '3' }, '/my-orders');
  assert.equal(noComment.status, 302);
  const [[withoutComment]] = await pool.execute('SELECT rating,comment_text FROM tf_customer_feedback WHERE order_id=?', [order.id]);
  assert.deepEqual(withoutComment, { rating: 3, comment_text: '' });
  const update = await post(customer.agent, feedbackPath, { rating: '4', comment_text: 'Still enjoyed it.' }, '/my-orders');
  assert.equal(update.status, 302);
  const [[updated]] = await pool.execute('SELECT rating,comment_text FROM tf_customer_feedback WHERE order_id=?', [order.id]);
  assert.deepEqual(updated, { rating: 4, comment_text: 'Still enjoyed it.' });
  const [[count]] = await pool.execute('SELECT COUNT(*) AS count FROM tf_customer_feedback WHERE order_id=?', [order.id]);
  assert.equal(count.count, 1);
  const staffPage = await agents.admin.get('/staff/feedback');
  assert.equal(staffPage.status, 200);
  assert.match(staffPage.text, /Still enjoyed it\./);
  assert.match(staffPage.text, new RegExp(`BB-${String(order.id).padStart(5, '0')}`));
  assert.equal((await agents.cashier.get('/staff/feedback')).status, 200);
  assert.equal((await agents.kitchen.get('/staff/feedback')).status, 403);
  assert.equal((await customer.agent.get('/staff/feedback')).status, 403);
  const landing = await request(app).get('/');
  assert.match(landing.text, /4\.0 out of 5 stars/);
  assert.match(landing.text, /Based on 1 customer rating/);
  assert.doesNotMatch(landing.text, /Still enjoyed it\./);
});

test('server pricing ignores supplied item totals and records toppings', async () => {
  const data = orderData(2); data.lines[0].addon_ids = [addon.id]; data.lines[0].unit_cents = 1;
  const [[price]] = await pool.execute('SELECT price_cents FROM tf_variants WHERE id=?', [variant]);
  const order = await createOrder(data, 'test:price', 'cashier');
  assert.equal(order.total_cents, 2 * (price.price_cents + addon.price_cents));
  assert.equal(order.items[0].addons[0].name, addon.name);
});

test('creating an unpaid order neither deducts stock nor exposes it to kitchen', async () => {
  const before = await stock();
  const order = await createOrder(orderData(), 'test:unpaid', 'cashier');
  assert.equal(await stock(), before);
  const state = await request(app).get('/api/iot/state').set('X-Device-Key', config.kitchenKey);
  assert.equal(state.status, 200); assert.ok(!state.body.orders.some(row => row.id === order.id));
});

test('concurrent creation retries produce one order and conflicting payloads are rejected', async () => {
  const data = orderData();
  const [a, b] = await Promise.all([createOrder(data, 'test:retry', 'cashier'), createOrder(data, 'test:retry', 'cashier')]);
  assert.equal(a.id, b.id);
  await assert.rejects(createOrder({ ...data, customer_name: 'Other' }, 'test:retry', 'cashier'), error => error.status === 409);
});

test('simultaneous payment retries deduct once and publish one paid event', async () => {
  const order = await createOrder(orderData(2), 'test:payment', 'cashier');
  const before = await stock();
  const [a, b] = await Promise.all([confirmPayment(order.id), confirmPayment(order.id)]);
  assert.equal(a.status, 'queued'); assert.equal(b.status, 'queued'); assert.equal(await stock(), before - 2000);
  const [[event]] = await pool.execute("SELECT COUNT(*) AS count FROM tf_order_events WHERE order_id=? AND type='paid'", [order.id]); assert.equal(event.count, 1);
  const [[movement]] = await pool.execute('SELECT COUNT(*) AS count FROM tf_stock_movements WHERE order_id=? AND ingredient_id=?', [order.id, ingredientId]); assert.equal(movement.count, 1);
});

test('insufficient stock rolls back payment and all ingredient deductions', async () => {
  const order = await createOrder(orderData(2), 'test:insufficient', 'cashier');
  const saved = await stock(); await pool.execute('UPDATE tf_ingredients SET stock_milli=1000 WHERE id=?', [ingredientId]);
  try {
    await assert.rejects(confirmPayment(order.id), error => error.status === 409);
    assert.equal(await stock(), 1000);
    const [[paid]] = await pool.execute('SELECT status,paid_at FROM tf_orders WHERE id=?', [order.id]); assert.equal(paid.status, 'unpaid'); assert.equal(paid.paid_at, null);
    const [[movements]] = await pool.execute('SELECT COUNT(*) AS count FROM tf_stock_movements WHERE order_id=?', [order.id]); assert.equal(movements.count, 0);
  } finally { await pool.execute('UPDATE tf_ingredients SET stock_milli=? WHERE id=?', [saved, ingredientId]); }
});

test('kitchen and cashier roles enforce the status sequence and harmless retries', async () => {
  const order = await createOrder(orderData(), 'test:status', 'cashier');
  await assert.rejects(updateStatus(order.id, 'preparing', 'kitchen'), error => error.status === 409);
  await confirmPayment(order.id);
  await assert.rejects(updateStatus(order.id, 'ready', 'kitchen'), error => error.status === 409);
  await assert.rejects(updateStatus(order.id, 'preparing', 'cashier'), error => error.status === 403);
  await updateStatus(order.id, 'preparing', 'kitchen'); await updateStatus(order.id, 'preparing', 'kitchen');
  await updateStatus(order.id, 'ready', 'kitchen');
  await assert.rejects(updateStatus(order.id, 'completed', 'kitchen'), error => error.status === 403);
  await updateStatus(order.id, 'completed', 'cashier');
  const state = await request(app).get('/api/iot/state').set('X-Device-Key', config.kitchenKey);
  assert.ok(!state.body.orders.some(row => row.id === order.id));
});

test('device credentials and roles protect creation and payment endpoints', async () => {
  assert.equal((await request(app).get('/api/iot/state')).status, 401);
  assert.equal((await request(app).post('/api/iot/orders').set('X-Device-Key', config.kitchenKey).send(orderData())).status, 403);
  const created = await request(app).post('/api/iot/orders').set('X-Device-Key', config.cashierKey).set('X-Operator-Token', deviceToken).send(orderData()); assert.equal(created.status, 201);
  assert.equal((await request(app).post(`/api/iot/orders/${created.body.id}/pay`).set('X-Device-Key', config.kitchenKey).send({})).status, 403);
  const paid = await request(app).post(`/api/iot/orders/${created.body.id}/pay`).set('X-Device-Key', config.cashierKey).set('X-Operator-Token', deviceToken).send({}); assert.equal(paid.status, 200);
  const [[audit]] = await pool.execute('SELECT o.paid_by,u.email FROM tf_orders o JOIN tf_users u ON u.id=o.paid_by WHERE o.id=?', [created.body.id]);
  assert.equal(audit.email, 'cashier@tests.local');
});

test('device timing uses the original UTC payment time and ready orders stay visible until handover', async () => {
  const order = await createOrder(orderData(), 'test:device-timing', 'cashier');
  const readState = key => request(app).get('/api/iot/state').set('X-Device-Key', key);
  let response = await readState(config.cashierKey);
  assert.equal(response.body.orders.find(row => row.id === order.id).paid_at_unix, null);
  await confirmPayment(order.id);
  // Backdate only this isolated test database, never shop orders.
  await pool.execute('UPDATE tf_orders SET paid_at=DATE_SUB(UTC_TIMESTAMP(), INTERVAL 10 MINUTE) WHERE id=?', [order.id]);
  const [[saved]] = await pool.execute('SELECT paid_at FROM tf_orders WHERE id=?', [order.id]);
  const paidAt = Math.floor(saved.paid_at.getTime() / 1000);
  response = await readState(config.kitchenKey);
  assert.equal(response.status, 200);
  assert.equal(response.body.orders.find(row => row.id === order.id).paid_at_unix, paidAt);
  assert.equal(response.body.server_unix, Math.floor(Date.parse(response.body.server_time) / 1000));
  assert.ok(response.body.server_unix - paidAt >= 600 && response.body.server_unix - paidAt < 610);
  await updateStatus(order.id, 'preparing', 'kitchen');
  await updateStatus(order.id, 'ready', 'kitchen');
  for (const key of [config.kitchenKey, config.cashierKey]) {
    for (let i = 0; i < 2; ++i) {
      const snapshot = (await readState(key)).body.orders.find(row => row.id === order.id);
      assert.equal(snapshot.status, 'ready'); assert.equal(snapshot.paid, true);
      assert.equal(snapshot.paid_at_unix, paidAt);
    }
  }
  await updateStatus(order.id, 'completed', 'cashier');
  for (const key of [config.kitchenKey, config.cashierKey])
    assert.ok(!(await readState(key)).body.orders.some(row => row.id === order.id));
});

test('cashier terminal can load, create, pay and replay with its device key and no account login', async () => {
  const headers = { 'X-Device-Key': config.cashierKey };
  assert.equal((await request(app).get('/api/iot/menu').set(headers)).status, 200);
  assert.equal((await request(app).get('/api/iot/state').set(headers)).status, 200);
  const data = orderData();
  const created = await request(app).post('/api/iot/orders').set(headers).send(data);
  assert.equal(created.status, 201);
  const replay = await request(app).post('/api/iot/orders').set(headers).send(data);
  assert.equal(replay.body.id, created.body.id);
  const paid = await request(app).post(`/api/iot/orders/${created.body.id}/pay`).set(headers).send({});
  assert.equal(paid.status, 200);
  const [[audit]] = await pool.execute('SELECT paid_by FROM tf_orders WHERE id=?', [created.body.id]);
  assert.equal(audit.paid_by, null, 'Device-only operation must not invent an account attribution');
  assert.equal((await request(app).post('/api/iot/auth/logout').set(headers).send({})).status, 401);
});

test('terminal sign-in rejects wrong passwords and non-cashier accounts', async () => {
  assert.equal((await terminalLogin('cashier', 'wrong')).status, 401);
  assert.equal((await terminalLogin('customer')).status, 403);
  assert.equal((await terminalLogin('kitchen')).status, 403);
  assert.equal((await request(app).post('/api/iot/auth/login').send({ email: 'admin@tests.local', password: 'testing-password-123' })).status, 401);
  assert.equal((await request(app).get('/api/iot/state').set('X-Device-Key', config.cashierKey).set('X-Operator-Token', 'invalid')).status, 401);
});

test('terminal logout revokes the session and switching to admin preserves submission retries', async () => {
  const login = await terminalLogin(); assert.equal(login.status, 200);
  const headers = { 'X-Device-Key': config.cashierKey, 'X-Operator-Token': login.body.token };
  const data = orderData();
  const created = await request(app).post('/api/iot/orders').set(headers).send(data); assert.equal(created.status, 201);
  assert.equal((await request(app).post('/api/iot/auth/logout').set(headers).send({})).status, 200);
  assert.equal((await request(app).get('/api/iot/state').set(headers)).status, 401);
  const admin = await terminalLogin('admin'); assert.equal(admin.status, 200); assert.equal(admin.body.user.role, 'admin');
  const nextHeaders = { 'X-Device-Key': config.cashierKey, 'X-Operator-Token': admin.body.token };
  const replay = await request(app).post('/api/iot/orders').set(nextHeaders).send(data);
  assert.equal(replay.status, 201); assert.equal(replay.body.id, created.body.id);
  const paid = await request(app).post(`/api/iot/orders/${created.body.id}/pay`).set(nextHeaders).send({}); assert.equal(paid.status, 200);
  const [[audit]] = await pool.execute('SELECT u.email FROM tf_orders o JOIN tf_users u ON u.id=o.paid_by WHERE o.id=?', [created.body.id]);
  assert.equal(audit.email, 'admin@tests.local');
  assert.equal((await request(app).post('/api/iot/auth/logout').set(nextHeaders).send({})).status, 200);
});

test('expired, differently bound, and demoted terminal sessions cannot access orders', async () => {
  const login = await terminalLogin('admin');
  const sid = `device:${createHash('sha256').update(login.body.token).digest('hex')}`;
  const headers = { 'X-Device-Key': config.cashierKey, 'X-Operator-Token': login.body.token };
  const [[saved]] = await pool.execute('SELECT data FROM tf_sessions WHERE session_id=?', [sid]);
  assert.ok(!saved.data.includes(login.body.token), 'Store a token hash, not its usable value');
  const altered = JSON.parse(saved.data); altered.deviceKey = 'different-device';
  await pool.execute('UPDATE tf_sessions SET data=? WHERE session_id=?', [JSON.stringify(altered), sid]);
  assert.equal((await request(app).get('/api/iot/state').set(headers)).status, 401);
  await pool.execute('UPDATE tf_sessions SET data=? WHERE session_id=?', [saved.data, sid]);
  await pool.execute("UPDATE tf_users SET role='customer' WHERE email='admin@tests.local'");
  try { assert.equal((await request(app).get('/api/iot/state').set(headers)).status, 403); }
  finally { await pool.execute("UPDATE tf_users SET role='admin' WHERE email='admin@tests.local'"); }
  await pool.execute('UPDATE tf_sessions SET expires=? WHERE session_id=?', [Date.now() - 1, sid]);
  assert.equal((await request(app).get('/api/iot/state').set(headers)).status, 401);
});

test('invalid sugar, quantity, and ice values are rejected', async () => {
  for (const patch of [{ sugar: 99 }, { quantity: -1 }, { ice: 'bad' }, { addon_ids: [addon.id, addon.id] }]) {
    const data = orderData(); Object.assign(data.lines[0], patch);
    await assert.rejects(createOrder(data, 'test:invalid', 'cashier'), error => error.status === 422);
  }
});

test('recipe edits do not alter requirements for already submitted orders', async () => {
  const order = await createOrder(orderData(), 'test:snapshot', 'cashier');
  await pool.execute('UPDATE tf_recipes SET amount_milli=2000 WHERE variant_id=? AND ingredient_id=?', [variant, ingredientId]);
  try { const before = await stock(); await confirmPayment(order.id); assert.equal(await stock(), before - 1000); }
  finally { await pool.execute('UPDATE tf_recipes SET amount_milli=1000 WHERE variant_id=? AND ingredient_id=?', [variant, ingredientId]); }
});

test('low-stock notices use inclusive thresholds and refreshes keep the same event ID', async () => {
  const previous = await stock(); await pool.execute('UPDATE tf_ingredients SET stock_milli=low_milli WHERE id=?', [ingredientId]);
  try {
    const a = await request(app).get('/api/iot/state').set('X-Device-Key', config.kitchenKey);
    const b = await request(app).get('/api/iot/state').set('X-Device-Key', config.kitchenKey);
    assert.equal(a.body.low_stock, true); assert.ok(a.body.low_stock_items.some(row => row.id === ingredientId)); assert.equal(a.body.event_id, b.body.event_id);
  } finally { await pool.execute('UPDATE tf_ingredients SET stock_milli=? WHERE id=?', [previous, ingredientId]); }
});

test('staff restocks are audited and customers cannot adjust stock', async () => {
  assert.equal((await post(agents.customer, `/staff/inventory/${ingredientId}`, { kind: 'restock', quantity: '2', low_limit: '10', reason: 'Test restock' })).status, 403);
  const before = await stock();
  const result = await post(agents.cashier, `/staff/inventory/${ingredientId}`, { kind: 'restock', quantity: '2', low_limit: '10', reason: 'Test restock' }); assert.equal(result.status, 302); assert.equal(await stock(), before + 2000);
  execFileSync(process.execPath, [path.resolve('scripts/setup.js')], { env: process.env, stdio: 'pipe' });
  assert.equal(await stock(), before + 2000, 'Re-running setup must not reset recorded stock');
  const [[movement]] = await pool.execute('SELECT reason FROM tf_stock_movements WHERE ingredient_id=? ORDER BY id DESC LIMIT 1', [ingredientId]); assert.equal(movement.reason, 'Test restock');
});

test('owner can create, edit and remove a drink while cashier cannot manage products', async () => {
  const forbidden = await post(agents.cashier, '/staff/products', { name: 'Forbidden', category: 'Milktea', small: '29', large: '39' }); assert.equal(forbidden.status, 403);
  assert.equal((await post(agents.admin, '/staff/products', { name: 'Owner Test Drink', category: 'Milktea', small: '29', large: '39' })).status, 302);
  const [[product]] = await pool.query("SELECT id FROM tf_products WHERE name='Owner Test Drink'");
  assert.equal((await post(agents.admin, `/staff/products/${product.id}`, { name: 'Updated Drink', category: 'Milktea', small: '30', large: '40', active: '1' })).status, 302);
  const imagePage = await agents.admin.get('/staff/products');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const replacement = await agents.admin.post(`/staff/products/${product.id}/image`)
    .field('_csrf', csrf(imagePage))
    .attach('image', png, { filename: 'test-upload.png', contentType: 'image/png' });
  assert.equal(replacement.status, 302);
  const [[saved]] = await pool.query('SELECT image FROM tf_products WHERE id=?', [product.id]);
  assert.match(saved.image, /^images\/menu\/.+\.png$/);
  const invalid = await agents.admin.post(`/staff/products/${product.id}/image`)
    .field('_csrf', csrf(imagePage))
    .attach('image', Buffer.from('not an image'), { filename: 'invalid.txt', contentType: 'text/plain' });
  assert.equal(invalid.status, 422);
  assert.equal((await post(agents.admin, `/staff/products/${product.id}`, { action: 'delete' })).status, 302);
  const [[deleted]] = await pool.execute('SELECT active,archived FROM tf_products WHERE id=?', [product.id]); assert.equal(deleted.active, 0); assert.equal(deleted.archived, 1);
});

test('recipe quantities follow configured sugar and ice rules', async () => {
  const before = await stock();
  await pool.execute("UPDATE tf_recipes SET option_basis='sugar' WHERE variant_id=? AND ingredient_id=?", [variant, ingredientId]);
  try {
    const order = await createOrder(orderData(2), 'test:sugar', 'cashier');
    await confirmPayment(order.id);
    assert.equal(await stock(), before - 1000);
    await pool.execute("UPDATE tf_recipes SET option_basis='ice' WHERE variant_id=? AND ingredient_id=?", [variant, ingredientId]);
    const noIce = orderData(); noIce.lines[0].ice = 'none';
    const other = await createOrder(noIce, 'test:ice', 'cashier');
    await confirmPayment(other.id);
    assert.equal(await stock(), before - 1000);
  } finally { await pool.execute("UPDATE tf_recipes SET option_basis='fixed' WHERE variant_id=? AND ingredient_id=?", [variant, ingredientId]); }
});

test('Flask forwards real device requests to Express and reports backend outages', async () => {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const portProbe = net.createServer(); portProbe.listen(0, '127.0.0.1'); await once(portProbe, 'listening');
  const flaskPort = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const python = spawn(path.resolve('../../.tools/python/python.exe'), [path.resolve('../../iot/api/app.py')], {
    env: { ...process.env, EXPRESS_BASE_URL: `http://127.0.0.1:${server.address().port}`, FLASK_HOST: '127.0.0.1', FLASK_PORT: String(flaskPort) },
    windowsHide: true, stdio: 'pipe',
  });
  const base = `http://127.0.0.1:${flaskPort}`;
  const headers = { 'X-Device-Key': config.cashierKey, 'Content-Type': 'application/json' };
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { const response = await fetch(`${base}/iot/state`, { headers: { 'X-Device-Key': config.kitchenKey } }); if (response.ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, 'Flask relay did not become ready');
    const signedIn = await fetch(`${base}/auth/login`, { method: 'POST', headers, body: JSON.stringify({ email: 'admin@tests.local', password: 'testing-password-123' }) });
    assert.equal(signedIn.status, 200);
    headers['X-Operator-Token'] = (await signedIn.json()).token;
    const created = await fetch(`${base}/orders`, { method: 'POST', headers, body: JSON.stringify(orderData()) }); assert.equal(created.status, 201);
    const order = await created.json();
    const paid = await fetch(`${base}/orders/${order.id}/pay`, { method: 'POST', headers, body: '{}' }); assert.equal(paid.status, 200);
    const state = await fetch(`${base}/iot/state`, { headers: { 'X-Device-Key': config.kitchenKey } });
    assert.ok((await state.json()).orders.some(row => row.id === order.id));
    assert.equal((await fetch(`${base}/auth/logout`, { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/iot/state`, { headers })).status, 401);
    await new Promise(resolve => server.close(resolve));
    assert.equal((await fetch(`${base}/iot/state`, { headers })).status, 503);
  } finally {
    python.kill();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await once(python, 'exit').catch(() => {});
  }
});

test('stored names are escaped in staff views and logout removes session access', async () => {
  const data = orderData(); data.customer_name = '<script>alert(1)</script>';
  await createOrder(data, 'test:escaping', 'cashier');
  const page = await agents.cashier.get('/staff/orders'); assert.match(page.text, /&lt;script&gt;/); assert.ok(!page.text.includes('<script>alert(1)</script>'));
  const customer = agents.customer;
  assert.equal((await post(customer, '/logout', {})).status, 302);
  assert.equal((await customer.get('/my-orders')).status, 302);
});
