import express from 'express';
import session from 'express-session';
import { MysqlSessionStore } from './session-store.js';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import formidable from 'formidable';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { config, root, webRoot, backendRoot } from './config.js';
import { pool, transaction } from './db.js';
import { emailDeliveryConfigured, sendEmail } from './email.js';
import { AppError, amount, id, requireValue } from './errors.js';
import { equalSecret, passwordHash, regenerate, save, verifyPassword } from './security.js';
import { catalog } from './catalog.js';
import { deviceLogin, deviceLogout, optionalDeviceOperator } from './device-auth.js';
import { cancelUnpaidOrder, confirmPayment, createOrder, dailySummary, dashboardOperations, deviceOrder, exportOrderHistory, getOrder, inventoryRisks, listOrders, loyaltyRewardPoints, loyaltySummary, lowStock, orderHistory, paidEventId, quote, salesReport, updateStatus, validateLines } from './orders.js';
import { activeCashierShift, cashierShiftPageData, closeCashierShift, openCashierShift } from './shifts.js';

const deployedFrontendRoot = path.join(backendRoot, 'frontend');
const frontendRoot = fsSync.existsSync(path.join(deployedFrontendRoot, 'views'))
  ? deployedFrontendRoot
  : path.join(webRoot, 'frontend');
const deployedSharedRoot = path.join(backendRoot, 'shared');
const sharedRoot = fsSync.existsSync(deployedSharedRoot)
  ? deployedSharedRoot
  : root;
const cashCents = value => {
  requireValue(typeof value === 'string' && /^\d{1,8}(?:\.\d{1,2})?$/.test(value), 'Enter a valid cash amount.');
  const [whole, fraction = ''] = value.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  requireValue(Number.isSafeInteger(cents), 'Enter a valid cash amount.');
  return cents;
};

async function saveMenuImage(upload) {
  requireValue(upload?.filepath, 'Choose a JPG, PNG, or WebP image.');
  requireValue(upload.size <= 8 * 1024 * 1024, 'Choose an image smaller than 8 MB.', 413);
  let header;
  try {
    const handle = await fs.open(upload.filepath, 'r');
    try { header = Buffer.alloc(12); await handle.read(header, 0, header.length, 0); }
    finally { await handle.close(); }
  } catch {
    throw new AppError('The image could not be read. Choose a JPG, PNG, or WebP image.', 422);
  }
  let extension;
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) extension = '.jpg';
  else if (header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) extension = '.png';
  else if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') extension = '.webp';
  requireValue(extension, 'Use a valid JPG, PNG, or WebP image.');
  const filename = `${randomUUID()}${extension}`;
  const directory = path.join(sharedRoot, 'assets/menu');
  const destination = path.join(directory, filename);
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.copyFile(upload.filepath, destination);
  } catch {
    throw new AppError('The image could not be saved. Check the server folder permissions and try again.', 422);
  }
  return { image: `images/menu/${filename}`, destination };
}

function validHistoryDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : '';
}

function historyFilters(query = {}) {
  const search = typeof query.q === 'string' ? query.q.trim().slice(0, 80) : '';
  const from = validHistoryDate(query.from), to = validHistoryDate(query.to);
  return { search, from: from && to && from > to ? to : from, to: from && to && from > to ? from : to };
}

function dashboardFilters(query = {}) {
  requireValue(query.range === undefined || query.range === '7' || query.range === '30',
    'Choose a 7-day or 30-day sales report.', 400);
  requireValue((query.from === undefined || typeof query.from === 'string')
    && (query.to === undefined || typeof query.to === 'string'), 'Choose valid start and end dates.', 400);
  const range = query.range === '30' ? 30 : 7;
  const from = typeof query.from === 'string' ? query.from : '';
  const to = typeof query.to === 'string' ? query.to : '';
  return { range, from, to };
}

async function overviewReport(filters) {
  const report = await salesReport(filters);
  const [operations, inventory, deviceHealth] = await Promise.all([
    dashboardOperations(report.start_at, report.end_at),
    inventoryRisks(),
    deviceStatuses(),
  ]);
  const alerts = [
    ...operations.overdue_orders.map(order => ({
      severity: 'urgent',
      category: 'Overdue order',
      title: `${order.code} waiting ${order.wait_minutes} minutes`,
      detail: `${order.status} · ${order.customer_name}`,
      href: '/staff/kitchen',
      action: 'Open kitchen queue',
    })),
    ...inventory.map(item => ({
      severity: item.below_low ? 'urgent' : 'warning',
      category: 'Stock attention',
      title: item.name,
      detail: [
        item.below_low ? 'Below low-stock limit' : '',
        item.days_remaining === null ? 'Runway unknown' : `${item.days_remaining} days of stock`,
      ].filter(Boolean).join(' · '),
      href: '/staff/inventory',
      action: 'Review inventory',
    })),
    ...deviceHealth.devices.filter(device => device.state !== 'recent-request').map(device => ({
      severity: 'warning',
      category: 'IoT device',
      title: `${device.role === 'cashier' ? 'Cashier' : 'Kitchen'} terminal ${device.state === 'stale' ? 'has no recent contact' : 'has never checked in'}`,
      detail: device.state === 'stale' ? 'No successful queue request in the last 30 seconds.' : 'No successful queue request has been recorded.',
      href: '/staff/devices',
      action: 'Check device status',
    })),
  ];
  return { report, operations, inventory, alerts };
}

function csvCell(value) { return `"${String(value ?? '').replace(/"/g, '""')}"`; }
function reportCsvCell(value) {
  const text = String(value ?? '');
  return csvCell(/^[\u0000-\u0020]*[=+\-@]/.test(text) ? `'${text}` : text);
}
function safeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\r\n]/.test(value)) return '';
  try {
    const parsed = new URL(value, 'http://bestbrew.local');
    return parsed.origin === 'http://bestbrew.local' ? `${parsed.pathname}${parsed.search}${parsed.hash}` : '';
  } catch { return ''; }
}

function deviceTelemetry(query) {
  const firmware = typeof query.firmware === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(query.firmware) ? query.firmware : null;
  const limits = {
    uptime_ms: [0, 4294967295], rssi: [-127, 0], request_failures: [0, 4294967295],
    pending_updates: [0, 100], poll_gap_ms: [0, 4294967295], request_ms: [0, 4294967295],
    setup_ms: [0, 4294967295], http_ms: [0, 4294967295], body_ms: [0, 4294967295],
  };
  const values = Object.entries(limits).map(([name, [min, max]]) => {
    const raw = query[name];
    if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
  });
  return [firmware, ...values];
}

async function deviceStatuses() {
  const [rows] = await pool.query(`SELECT role,
    DATE_FORMAT(last_seen,'%Y-%m-%dT%H:%i:%s.%fZ') AS last_seen,
    DATE_FORMAT(last_queue_fetch,'%Y-%m-%dT%H:%i:%s.%fZ') AS last_queue_fetch,
    DATE_FORMAT(last_status_write,'%Y-%m-%dT%H:%i:%s.%fZ') AS last_status_write,
    last_order_id,last_status,firmware,uptime_ms,rssi,request_failures,pending_updates,
    poll_gap_ms,request_ms,setup_ms,http_ms,body_ms
    FROM tf_device_health`);
  const now = Date.now();
  return {
    generated_at: new Date(now).toISOString(),
    devices: ['cashier', 'kitchen'].map(role => {
      const row = rows.find(device => device.role === role);
      const seenAt = row ? Date.parse(row.last_seen) : NaN;
      return {
        role,
        ...(row || {}),
        state: !row ? 'never-seen' : Number.isFinite(seenAt) && now - seenAt <= 30000 ? 'recent-request' : 'stale',
      };
    }),
  };
}

export function createApp() {
  requireValue(config.sessionSecret?.length >= 32, 'Run setup to create the session secret.', 500);
  const app = express();
  app.set('trust proxy', 1);
  if (process.env.TRUST_PROXY_HOPS !== undefined) {
    const proxyHops = Number(process.env.TRUST_PROXY_HOPS);
    requireValue(Number.isInteger(proxyHops) && proxyHops >= 0, 'TRUST_PROXY_HOPS must be a non-negative integer.', 500);
    if (proxyHops > 0) app.set('trust proxy', proxyHops);
  }
  Object.assign(app.locals, { user: null, csrf: '', flash: null, cartCount: 0 });
  const store = new MysqlSessionStore();
  app.locals.sessionStore = store;
  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(frontendRoot, 'views'));
  app.set('view cache', false);
  app.use(helmet({ contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': null } }, crossOriginEmbedderPolicy: false }));
  app.use('/assets', express.static(path.join(frontendRoot, 'public'), { index: false }));
  app.use('/images/menu', express.static(path.join(sharedRoot, 'assets/menu'), { index: false }));
  app.get('/vendor/bootstrap.css', (req, res) => res.sendFile(path.join(backendRoot, 'node_modules/bootstrap/dist/css/bootstrap.min.css')));
  app.get('/vendor/bootstrap.js', (req, res) => res.sendFile(path.join(backendRoot, 'node_modules/bootstrap/dist/js/bootstrap.bundle.min.js')));
  app.get('/up', async (req, res) => { await pool.query('SELECT 1'); res.json({ status: 'ok' }); });
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(express.json({ limit: '100kb' }));

  const device = (req, res, next) => {
    const key = req.get('X-Device-Key');
    req.deviceRole = equalSecret(key, config.cashierKey) ? 'cashier' : equalSecret(key, config.kitchenKey) ? 'kitchen' : null;
    if (!req.deviceRole) return res.status(401).json({ message: 'Unauthorized device.' });
    next();
  };
  const deviceRate = rateLimit({ windowMs: 60000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
  app.use('/api/iot', deviceRate, device);
  app.use('/api/iot', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const deviceAuthRate = rateLimit({ windowMs: 60000, limit: 8, skipSuccessfulRequests: true,
    standardHeaders: 'draft-8', legacyHeaders: false, message: { message: 'Too many sign-in attempts. Wait one minute.' } });
  app.post('/api/iot/auth/login', deviceAuthRate, deviceLogin);
  app.use('/api/iot', optionalDeviceOperator);
  app.post('/api/iot/auth/logout', deviceLogout);
  app.get('/api/iot/menu', async (req, res) => {
    const data = await catalog();
    res.json({ products: data.products.filter(p => p.active), addons: data.addons.filter(a => a.active && a.in_stock) });
  });
  app.get('/api/iot/state', async (req, res) => {
    const orders = await listOrders({ kitchen: req.deviceRole === 'kitchen' });
    const low = await lowStock();
    const [[base]] = await pool.query("SELECT stock_milli FROM tf_ingredients WHERE name='Drink base (sample)'");
    const eventId = await paidEventId();
    const now = new Date();
    const telemetry = deviceTelemetry(req.query);
    await pool.execute(`INSERT INTO tf_device_health
      (role,last_seen,last_queue_fetch,firmware,uptime_ms,rssi,request_failures,pending_updates,poll_gap_ms,request_ms,setup_ms,http_ms,body_ms)
      VALUES (?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),?,?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE last_seen=UTC_TIMESTAMP(3),last_queue_fetch=UTC_TIMESTAMP(3),
      firmware=IF(VALUES(firmware) IS NULL,firmware,VALUES(firmware)),
      uptime_ms=IF(VALUES(firmware) IS NULL,uptime_ms,VALUES(uptime_ms)),
      rssi=IF(VALUES(firmware) IS NULL,rssi,VALUES(rssi)),
      request_failures=IF(VALUES(firmware) IS NULL,request_failures,VALUES(request_failures)),
      pending_updates=IF(VALUES(firmware) IS NULL,pending_updates,VALUES(pending_updates)),
      poll_gap_ms=IF(VALUES(firmware) IS NULL,poll_gap_ms,VALUES(poll_gap_ms)),
      request_ms=IF(VALUES(firmware) IS NULL,request_ms,VALUES(request_ms)),
      setup_ms=IF(VALUES(firmware) IS NULL,setup_ms,VALUES(setup_ms)),
      http_ms=IF(VALUES(firmware) IS NULL,http_ms,VALUES(http_ms)),
      body_ms=IF(VALUES(firmware) IS NULL,body_ms,VALUES(body_ms))`,
    [req.deviceRole, ...telemetry]);
    res.set('Cache-Control', 'no-store').json({ orders: orders.map(deviceOrder), low_stock: !!low.length, low_stock_items: low, stock: base ? base.stock_milli / 1000 : null, event_id: eventId, server_time: now.toISOString(), server_unix: Math.floor(now.getTime() / 1000) });
  });
  app.get('/api/iot/summary', async (req, res) => {
    requireValue(req.deviceRole === 'cashier', 'Only the cashier device can view sales totals.', 403);
    res.json(await dailySummary());
  });
  app.post('/api/iot/orders', async (req, res) => {
    requireValue(req.deviceRole === 'cashier', 'Only the cashier device can create orders.', 403);
    res.status(201).json(deviceOrder(await createOrder(req.body, 'device:cashier', 'cashier')));
  });
  app.post('/api/iot/orders/:id/pay', async (req, res) => {
    requireValue(req.deviceRole === 'cashier', 'Only the cashier device can confirm payment.', 403);
    res.json(deviceOrder(await confirmPayment(req.params.id, req.operator?.id ?? null, req.body.payment_method || 'cash')));
  });
  app.post('/api/iot/orders/:id/status', async (req, res) => {
    const order = await updateStatus(req.params.id, req.body.status, req.deviceRole);
    await pool.execute(`INSERT INTO tf_device_health (role,last_seen,last_status_write,last_order_id,last_status)
      VALUES (?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),?,?)
      ON DUPLICATE KEY UPDATE last_seen=UTC_TIMESTAMP(3),last_status_write=UTC_TIMESTAMP(3),
      last_order_id=VALUES(last_order_id),last_status=VALUES(last_status)`,
    [req.deviceRole, order.id, order.status]);
    res.json(deviceOrder(order));
  });

  app.use(session({ name: 'teaflow.sid', secret: config.sessionSecret, store, resave: false, saveUninitialized: true,
    proxy: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 8 * 3600 * 1000 } }));
  app.use(async (req, res, next) => {
    if (req.session.userId) {
      const [[user]] = await pool.execute('SELECT id,name,email,role FROM tf_users WHERE id=? AND active=TRUE', [req.session.userId]);
      if (user) req.user = user;
      else delete req.session.userId;
    }
    req.session.csrf ||= randomBytes(32).toString('hex');
    Object.assign(res.locals, { user: req.user, csrf: req.session.csrf, flash: req.session.flash,
      money: cents => `₱${(Number(cents) / 100).toFixed(2)}`,
      stock: milli => (Number(milli) / 1000).toLocaleString('en-PH', { maximumFractionDigits: 3 }),
      when: date => new Date(date).toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' }),
      sampleRecipes: config.sampleRecipes, cartCount: (req.session.cart || []).reduce((sum, line) => sum + Number(line.quantity), 0), debug: null,
    });
    delete req.session.flash;
    if (req.method === 'POST' && /^\/staff\/products(?:\/\d+\/image)?$/.test(req.path) && req.is('multipart/form-data')) {
      requireValue(req.user?.role === 'admin', 'You do not have access to this page.', 403);
      const form = formidable({ uploadDir: os.tmpdir(), maxFiles: 1, maxFileSize: 8 * 1024 * 1024, maxFields: 5,
        maxFieldsSize: 4096, allowEmptyFiles: false, minFileSize: 1 });
      try {
        const [fields, files] = await form.parse(req);
        req.body = Object.fromEntries(Object.entries(fields).map(([name, values]) => [name, values.at(-1)]));
        req.productImageUpload = Array.isArray(files.image) ? files.image[0] : files.image;
        req.uploadedTempFiles = Object.values(files).flat().filter(Boolean);
        if (req.uploadedTempFiles.length) res.on('finish', () => Promise.all(req.uploadedTempFiles.map(file => fs.unlink(file.filepath).catch(() => {}))));
      } catch (error) {
        if (error.filepath) await fs.unlink(error.filepath).catch(() => {});
        if (error.code === 1009 || error.httpCode === 413) throw new AppError('Choose an image smaller than 8 MB.', 413);
        throw new AppError('The image could not be read. Choose a JPG, PNG, or WebP image.', 422);
      }
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !equalSecret(req.session.csrf, req.body._csrf)) return next(new AppError('Your session has expired. Reload the page and try again.', 419));
    next();
  });
  const login = (req, res, next) => {
    if (!req.user) { req.session.flash = { type: 'info', message: 'Please sign in to continue.' }; return res.redirect('/login'); }
    next();
  };
  const roles = (...allowed) => (req, res, next) => {
    if (!req.user) return res.redirect('/login');
    if (!allowed.includes(req.user.role)) return next(new AppError('You do not have access to this page.', 403));
    next();
  };
  const flash = (req, message) => { req.session.flash = { type: 'success', message }; };
  const staffRoles = ['admin', 'cashier', 'kitchen'];
  const staffAccountDetails = body => {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const role = body.role;
    requireValue(name.length > 0 && name.length <= 80, 'Enter a staff name (up to 80 characters).');
    requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 190, 'Enter a valid staff email.');
    requireValue(staffRoles.includes(role), 'Choose an admin, cashier, or kitchen role.');
    return { name, email, role };
  };
  const revokeUserSessions = async (db, userId) => {
    await db.execute(`DELETE FROM tf_sessions WHERE JSON_VALID(data)
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(data,'$.userId')) AS UNSIGNED)=?`, [userId]);
  };
  const authRate = rateLimit({ windowMs: 60000, limit: 8, standardHeaders: 'draft-8', legacyHeaders: false });
  const passwordChangeRate = rateLimit({ windowMs: 60000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false });
  const recoveryRequestRate = rateLimit({ windowMs: 15 * 60000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false,
    message: 'Too many recovery requests. Please wait before trying again.' });
  const recoveryVerifyRate = rateLimit({ windowMs: 15 * 60000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false,
    message: 'Too many code attempts. Please wait before trying again.' });
  const recoveryCodeHash = (email, code) => createHmac('sha256', config.sessionSecret).update(`${email}:${code}`).digest('hex');
  app.get('/login', (req, res) => res.render('auth', { mode: 'login', title: 'Sign in', returnTo: safeReturnPath(req.query.returnTo) }));
  app.get('/register', (req, res) => res.render('auth', { mode: 'register', title: 'Create an account', returnTo: safeReturnPath(req.query.returnTo) }));
  app.get('/forgot-password', (req, res) => res.render('forgot-password', { title: 'Forgot password' }));
  app.post('/forgot-password', recoveryRequestRate, async (req, res) => {
    requireValue(typeof req.body.email === 'string' && req.body.email.length <= 190
      && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.body.email), 'Enter a valid email.');
    if (!emailDeliveryConfigured()) throw new AppError('Password recovery email is not configured yet. Please contact BESTBREW staff.', 503);
    const email = req.body.email.trim().toLowerCase();
    const [[user]] = await pool.execute('SELECT id FROM tf_users WHERE email=? AND active=TRUE', [email]);
    if (user) {
      const [[recent]] = await pool.execute('SELECT last_sent_at FROM tf_password_resets WHERE email=?', [email]);
      const canSend = !recent || Date.now() - new Date(recent.last_sent_at).getTime() >= 60000;
      if (canSend) {
        const code = randomInt(0, 100000000).toString().padStart(8, '0');
        await pool.execute(`INSERT INTO tf_password_resets (email,user_id,code_hash,expires_at,attempts,last_sent_at)
          VALUES (?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE),0,UTC_TIMESTAMP())
          ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),code_hash=VALUES(code_hash),expires_at=VALUES(expires_at),attempts=0,last_sent_at=VALUES(last_sent_at)`,
        [email, user.id, recoveryCodeHash(email, code)]);
        setImmediate(() => sendEmail({ to: email, subject: 'Your BESTBREW password reset code',
          text: `Your BESTBREW password reset code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.` })
          .catch(() => console.error('Password recovery email delivery failed.')));
      }
    }
    req.session.flash = { type: 'info', message: 'If an account uses that email, a reset code has been sent. It expires in 10 minutes.' };
    res.redirect(`/reset-password?email=${encodeURIComponent(email)}`);
  });
  app.get('/reset-password', (req, res) => {
    const email = typeof req.query.email === 'string' && req.query.email.length <= 190 ? req.query.email : '';
    res.render('reset-password', { title: 'Reset password', email });
  });
  app.post('/reset-password', recoveryVerifyRate, async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    const password = req.body.password;
    requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 190, 'Enter a valid email.');
    requireValue(/^\d{8}$/.test(code), 'Enter the 8-digit code from your email.');
    requireValue(typeof password === 'string' && password.length >= 8 && password.length <= 128
      && password === req.body.confirm_password, 'Passwords must match and contain 8 to 128 characters.');
    const result = await transaction(async connection => {
      const [rows] = await connection.execute('SELECT user_id,code_hash,expires_at,attempts FROM tf_password_resets WHERE email=? FOR UPDATE', [email]);
      const reset = rows[0];
      if (!reset || reset.attempts >= 5 || new Date(reset.expires_at).getTime() <= Date.now()) return false;
      const expected = Buffer.from(reset.code_hash, 'hex');
      const supplied = Buffer.from(recoveryCodeHash(email, code), 'hex');
      if (!timingSafeEqual(expected, supplied)) {
        await connection.execute('UPDATE tf_password_resets SET attempts=attempts+1 WHERE email=?', [email]);
        return false;
      }
      const nextHash = await passwordHash(password);
      await connection.execute('UPDATE tf_users SET password_hash=? WHERE id=?', [nextHash, reset.user_id]);
      await connection.execute('DELETE FROM tf_password_resets WHERE email=?', [email]);
      await connection.execute(`DELETE FROM tf_sessions WHERE JSON_VALID(data)
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(data,'$.userId')) AS UNSIGNED)=?`, [reset.user_id]);
      return true;
    });
    if (!result) {
      req.session.flash = { type: 'warning', message: 'That code is invalid or expired. Request a new code and try again.' };
      return res.redirect(`/reset-password?email=${encodeURIComponent(email)}`);
    }
    setImmediate(() => sendEmail({ to: email, subject: 'Your BESTBREW password was changed',
      text: 'Your BESTBREW password was changed. If you did not make this change, contact BESTBREW staff.' })
      .catch(() => console.error('Password change notification email delivery failed.')));
    req.session.flash = { type: 'success', message: 'Your password was reset. Please sign in with the new password.' };
    res.redirect('/login');
  });
  app.get('/account/password', login, (req, res) => res.render('change-password', { title: 'Change password' }));
  app.post('/account/password', login, passwordChangeRate, async (req, res) => {
    const currentPassword = req.body.current_password;
    const password = req.body.password;
    requireValue(typeof currentPassword === 'string' && currentPassword.length <= 128
      && typeof password === 'string' && password.length >= 8 && password.length <= 128
      && password === req.body.confirm_password && password !== currentPassword,
    'Choose a different password with 8 to 128 characters and make sure both entries match.');
    const [[user]] = await pool.execute('SELECT password_hash FROM tf_users WHERE id=?', [req.user.id]);
    requireValue(user && await verifyPassword(currentPassword, user.password_hash), 'Your current password is incorrect.', 401);
    const nextHash = await passwordHash(password);
    await transaction(async connection => {
      await connection.execute('UPDATE tf_users SET password_hash=? WHERE id=?', [nextHash, req.user.id]);
      await connection.execute(`DELETE FROM tf_sessions WHERE session_id<>? AND JSON_VALID(data)
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(data,'$.userId')) AS UNSIGNED)=?`, [req.sessionID, req.user.id]);
    });
    setImmediate(() => sendEmail({ to: req.user.email, subject: 'Your BESTBREW password was changed',
      text: 'Your BESTBREW password was changed. If you did not make this change, contact BESTBREW staff.' })
      .catch(() => console.error('Password change notification email delivery failed.')));
    flash(req, 'Your password was changed. Other signed-in sessions have been logged out.');
    res.redirect('/account/password');
  });
  app.post('/register', authRate, async (req, res) => {
    requireValue(typeof req.body.name === 'string' && req.body.name.trim().length >= 1 && req.body.name.trim().length <= 80, 'Enter your name (up to 80 characters).');
    requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.body.email || '') && req.body.email.length <= 190, 'Enter a valid email.');
    requireValue(typeof req.body.password === 'string' && req.body.password.length >= 8 && req.body.password.length <= 128 && req.body.password === req.body.confirm_password, 'Passwords must match and contain 8 to 128 characters.');
    const email = req.body.email.trim().toLowerCase();
    const [[existing]] = await pool.execute('SELECT id FROM tf_users WHERE email=?', [email]);
    requireValue(!existing, 'An account already uses that email.');
    const [result] = await pool.execute("INSERT INTO tf_users (name,email,password_hash,role) VALUES (?,?,?,'customer')", [req.body.name.trim(), email, await passwordHash(req.body.password)]);
    const cart = req.session.cart || [];
    await regenerate(req.session);
    req.session.userId = result.insertId; req.session.cart = cart;
    flash(req, 'Welcome to BESTBREW. Your account is ready.');
    res.redirect(safeReturnPath(req.body.returnTo) || '/');
  });
  app.post('/login', authRate, async (req, res) => {
    requireValue(typeof req.body.email === 'string' && req.body.email.length <= 190 && typeof req.body.password === 'string' && req.body.password.length <= 128, 'Enter your email and password.');
    const [[user]] = await pool.execute('SELECT * FROM tf_users WHERE email=? AND active=TRUE', [req.body.email.trim().toLowerCase()]);
    if (!user || !(await verifyPassword(req.body.password, user.password_hash))) {
      const error = 'The email or password is incorrect.';
      if (req.accepts('json')) return res.status(401).json({ error });
      requireValue(false, error, 401);
    }
    const cart = req.session.cart || [];
    await regenerate(req.session);
    req.session.userId = user.id; req.session.cart = cart;
    const redirectTo = user.role === 'customer' ? safeReturnPath(req.body.returnTo) || '/' : user.role === 'kitchen' ? '/staff/kitchen' : '/staff/orders';
    if (req.accepts('json')) return res.json({ redirectTo });
    res.redirect(redirectTo);
  });
  app.post('/logout', async (req, res) => {
    await new Promise((resolve, reject) => req.session.destroy(error => error ? reject(error) : resolve()));
    res.clearCookie('teaflow.sid'); res.redirect('/');
  });

  app.get('/', async (req, res) => {
    const { products } = await catalog();
    const [sales] = await pool.query(`SELECT i.product_name, SUM(i.quantity) AS quantity
      FROM tf_order_items i JOIN tf_orders o ON o.id=i.order_id
      WHERE o.paid_at>=UTC_TIMESTAMP()-INTERVAL 30 DAY
      GROUP BY i.product_name ORDER BY quantity DESC, i.product_name LIMIT 100`);
    const [[ratingSummary]] = await pool.query(`SELECT COUNT(*) AS rating_count, ROUND(AVG(f.rating),1) AS average_rating
      FROM tf_customer_feedback f JOIN tf_orders o ON o.id=f.order_id WHERE o.source='web'`);
    const findProduct = name => products.find(product => product.name === (name === 'Strawberrry' ? 'Strawberry' : name));
    const soldProducts = sales.map(row => findProduct(row.product_name)).filter(product => product?.active && product.variants.some(variant => variant.available));
    const availableProducts = products.filter(product => product.active && product.variants.some(variant => variant.available));
    const rankedProducts = [...soldProducts, ...availableProducts.filter(product => !soldProducts.includes(product))];
    const bestSellers = rankedProducts.map(product => ({ ...product, isBestSeller: soldProducts.includes(product), startingPrice: Math.min(...product.variants.filter(variant => variant.available).map(variant => variant.price_cents)) }));
    const ratingCount = Number(ratingSummary.rating_count);
    const averageRating = ratingSummary.average_rating === null ? null : Number(ratingSummary.average_rating);
    res.render('landing', { title: 'BESTBREW | Sip something good', bestSellers, hasSales: soldProducts.length > 0, ratingCount, averageRating });
  });
  app.get('/menu', async (req, res) => {
    const data = await catalog();
    const [sales] = await pool.query(`SELECT i.product_name, SUM(i.quantity) AS quantity
      FROM tf_order_items i JOIN tf_orders o ON o.id=i.order_id
      WHERE o.paid_at>=UTC_TIMESTAMP()-INTERVAL 30 DAY
      GROUP BY i.product_name ORDER BY quantity DESC, i.product_name LIMIT 5`);
    const popularNames = sales.map(row => row.product_name === 'Strawberrry' ? 'Strawberry' : row.product_name);
    const [favorites] = req.user?.role === 'customer'
      ? await pool.execute('SELECT product_id FROM tf_user_favorites WHERE user_id=?', [req.user.id])
      : [[]];
    res.render('menu', { ...data, popularNames, favoriteIds: favorites.map(row => Number(row.product_id)), title: 'Your everyday favorite' });
  });
  app.get('/drinks/:id', async (req, res) => {
    const productId = id(req.params.id);
    const { products, addons } = await catalog();
    const product = products.find(item => Number(item.id) === productId);
    requireValue(product, 'Drink not found.', 404);
    res.render('drink', {
      product,
      addons: addons.filter(addon => addon.active && addon.in_stock),
      available: product.variants.some(variant => variant.available),
      title: product.name,
    });
  });
  app.post('/favorites/:id', roles('customer'), async (req, res) => {
    const productId = id(req.params.id);
    const [[product]] = await pool.execute('SELECT id FROM tf_products WHERE id=? AND active=TRUE AND archived=FALSE', [productId]);
    requireValue(product, 'Drink not found.', 404);
    const [[favorite]] = await pool.execute('SELECT product_id FROM tf_user_favorites WHERE user_id=? AND product_id=?', [req.user.id, productId]);
    if (favorite) await pool.execute('DELETE FROM tf_user_favorites WHERE user_id=? AND product_id=?', [req.user.id, productId]);
    else await pool.execute('INSERT INTO tf_user_favorites (user_id,product_id) VALUES (?,?)', [req.user.id, productId]);
    flash(req, favorite ? 'Removed from favorites.' : 'Added to favorites.');
    res.redirect('/menu');
  });
  app.post('/cart/add', async (req, res) => {
    const addons = req.body.addon_ids === undefined ? [] : Array.isArray(req.body.addon_ids) ? req.body.addon_ids : [req.body.addon_ids];
    const line = validateLines([{ ...req.body, addon_ids: addons }])[0];
    const cart = [...(req.session.cart || []), line];
    requireValue(cart.length <= 30, 'Your cart is full. Please check out first.');
    await quote(cart);
    req.session.cart = cart; delete req.session.checkoutKey;
    flash(req, 'Drink added to your cart.'); res.redirect('/menu');
  });
  app.post('/cart/:index/remove', (req, res) => {
    const index = Number(req.params.index);
    requireValue(Number.isInteger(index) && index >= 0, 'Invalid cart item.');
    req.session.cart = (req.session.cart || []).filter((_, position) => position !== index);
    delete req.session.checkoutKey; res.redirect('/cart');
  });
  app.post('/cart/:index/quantity', (req, res) => {
    const index = Number(req.params.index), cart = req.session.cart || [];
    requireValue(Number.isInteger(index) && index >= 0 && index < cart.length, 'Invalid cart item.');
    const delta = Number(req.body.delta);
    requireValue(delta === -1 || delta === 1, 'Choose a valid quantity adjustment.');
    const quantity = Number(cart[index].quantity) + delta;
    requireValue(Number.isInteger(quantity) && quantity >= 1 && quantity <= 20, 'Quantity must be between 1 and 20.');
    cart[index] = { ...cart[index], quantity };
    req.session.cart = cart; delete req.session.checkoutKey;
    res.redirect('/cart');
  });
  app.get('/cart', async (req, res) => {
    const items = []; let total = 0, available = true;
    for (const line of req.session.cart || []) {
      try {
        const priced = await quote([line]); items.push(priced.items[0]); total += priced.total_cents;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        available = false; items.push({ ...line, product_name: 'Unavailable item', size: '', addons: [], unit_cents: 0, error: error.message });
      }
    }
    const loyalty = req.user?.role === 'customer' ? await loyaltySummary(req.user.id) : null;
    const rewardCandidates = items.flatMap((item, index) => !item.error && item.size === 'Small'
      ? [{ index, product_name: item.product_name, quantity: item.quantity }] : []);
    req.session.checkoutKey ||= randomUUID();
    res.render('cart', { title: 'Your cart', items, total, available, loyalty, rewardCandidates, rewardPoints: loyaltyRewardPoints, requestKey: req.session.checkoutKey });
  });
  app.post('/checkout', login, async (req, res) => {
    requireValue(['customer', 'admin', 'cashier'].includes(req.user.role), 'This account cannot place orders.', 403);
    const last = req.session.lastCheckout;
    if (last?.key === req.body.request_key && last.userId === req.user.id) {
      requireValue(last.name === req.body.customer_name?.trim(), 'This checkout was already used for another order.', 409);
      return res.redirect(`/orders/${last.token}`);
    }
    requireValue(req.session.checkoutKey && equalSecret(req.session.checkoutKey, req.body.request_key), 'Your checkout has expired. Reload the cart.', 419);
    requireValue(/^\d+$/.test(String(req.body.quoted_total_cents)), 'Review your cart total.');
    const source = req.session.walkIn && ['admin', 'cashier'].includes(req.user.role) ? 'cashier' : 'web';
    const customerId = source === 'web' && req.user.role === 'customer' ? req.user.id : null;
    const order = await createOrder({ ...req.body, lines: req.session.cart || [] }, `user:${req.user.id}`, source, customerId);
    req.session.lastCheckout = { key: req.body.request_key, token: order.tracking_token, name: req.body.customer_name.trim(), userId: req.user.id };
    req.session.cart = []; delete req.session.checkoutKey; delete req.session.walkIn;
    await save(req.session);
    res.redirect(`/orders/${order.tracking_token}`);
  });
  app.get('/orders/:token', login, async (req, res) => {
    const [[row]] = await pool.execute('SELECT id,customer_id FROM tf_orders WHERE tracking_token=?', [req.params.token]);
    requireValue(row && (row.customer_id === req.user.id || ['admin', 'cashier', 'kitchen'].includes(req.user.role)), 'Order not found.', 404);
    const order = await getOrder(row.id);
    let prepEstimate = null;
    if (['queued', 'preparing'].includes(order.status)) {
      const [[{ ahead }]] = await pool.execute(`SELECT COUNT(*) AS ahead FROM tf_orders
        WHERE paid_at IS NOT NULL AND status IN ('queued','preparing') AND (paid_at<? OR (paid_at=? AND id<?))`, [order.paid_at, order.paid_at, order.id]);
      const position = Number(ahead);
      prepEstimate = order.status === 'preparing' ? Math.max(3, position * 5) : (position + 1) * 5;
    }
    res.set('Cache-Control', 'no-store').render('track', { title: 'Your order', order, prepEstimate });
  });
  app.get('/my-orders', roles('customer'), async (req, res) => {
    const [ids] = await pool.execute('SELECT id FROM tf_orders WHERE customer_id=? ORDER BY id DESC LIMIT 100', [req.user.id]);
    res.render('orders', { title: 'My orders', orders: await Promise.all(ids.map(row => getOrder(row.id))), history: true, customerView: true });
  });
  app.get('/orders/:id/feedback', roles('customer'), async (req, res) => {
    const orderId = id(req.params.id);
    const [[orderRow]] = await pool.execute(`SELECT id FROM tf_orders
      WHERE id=? AND customer_id=? AND source='web' AND paid_at IS NOT NULL`, [orderId, req.user.id]);
    requireValue(orderRow, 'Feedback is available only for your own paid website orders.', 404);
    const [[feedback]] = await pool.execute('SELECT rating,comment_text FROM tf_customer_feedback WHERE order_id=? AND user_id=?', [orderId, req.user.id]);
    res.set('Cache-Control', 'no-store').render('feedback-form', {
      title: 'Order feedback', order: await getOrder(orderId), feedback,
    });
  });
  app.post('/orders/:id/feedback', roles('customer'), async (req, res) => {
    const orderId = id(req.params.id);
    requireValue(typeof req.body.rating === 'string' && /^[1-5]$/.test(req.body.rating), 'Choose a rating from 1 to 5.');
    const commentText = req.body.comment_text ?? '';
    requireValue(typeof commentText === 'string', 'Enter a valid comment.');
    const normalizedComment = commentText.trim();
    requireValue(normalizedComment.length <= 1000, 'Comments must be 1,000 characters or fewer.');
    const [[orderRow]] = await pool.execute(`SELECT id FROM tf_orders
      WHERE id=? AND customer_id=? AND source='web' AND paid_at IS NOT NULL`, [orderId, req.user.id]);
    requireValue(orderRow, 'Feedback is available only for your own paid website orders.', 404);
    await pool.execute(`INSERT INTO tf_customer_feedback (order_id,user_id,rating,comment_text)
      VALUES (?,?,?,?)
      ON DUPLICATE KEY UPDATE rating=VALUES(rating),comment_text=VALUES(comment_text),updated_at=CURRENT_TIMESTAMP`,
    [orderId, req.user.id, Number(req.body.rating), normalizedComment]);
    flash(req, 'Feedback saved. Thank you for helping us improve.');
    res.redirect('/my-orders');
  });
  app.post('/orders/:id/cancel', roles('customer'), async (req, res) => {
    await cancelUnpaidOrder(req.params.id, req.user.id);
    flash(req, 'Your unpaid order was cancelled. Any reserved loyalty points are available again.');
    res.redirect('/my-orders');
  });
  app.get('/account/rewards', roles('customer'), async (req, res) => {
    const loyalty = await loyaltySummary(req.user.id);
    const [entries] = await pool.execute(`SELECT l.points_delta,l.entry_type,l.created_at,o.id AS order_id
      FROM tf_loyalty_ledger l JOIN tf_orders o ON o.id=l.order_id
      WHERE l.user_id=? ORDER BY l.id DESC LIMIT 100`, [req.user.id]);
    res.set('Cache-Control', 'no-store').render('rewards', { title: 'Loyalty rewards', loyalty, entries, rewardPoints: loyaltyRewardPoints });
  });
  app.post('/orders/:id/reorder', roles('customer'), async (req, res) => {
    const orderId = id(req.params.id);
    const [[owned]] = await pool.execute('SELECT id FROM tf_orders WHERE id=? AND customer_id=? AND status=\'completed\'', [orderId, req.user.id]);
    requireValue(owned, 'Completed order not found.', 404);
    const order = await getOrder(owned.id), repeat = [];
    for (const item of order.items) {
      const [variants] = item.variant_id
        ? await pool.execute(`SELECT v.id,v.price_cents FROM tf_variants v JOIN tf_products p ON p.id=v.product_id
            WHERE v.id=? AND p.active=TRUE AND p.archived=FALSE`, [item.variant_id])
        : await pool.execute(`SELECT v.id,v.price_cents FROM tf_variants v JOIN tf_products p ON p.id=v.product_id
            WHERE p.name=? AND p.active=TRUE AND p.archived=FALSE AND v.size=?`, [item.product_name, item.size]);
      const addonIds = (Array.isArray(item.addons) ? item.addons : []).map(addon => Number(addon.id));
      const historicalBasePrice = Number(item.unit_cents) - (Array.isArray(item.addons) ? item.addons.reduce((sum, addon) => sum + Number(addon.price_cents || 0), 0) : 0);
      const variant = variants.find(candidate => Number(candidate.price_cents) === historicalBasePrice) || (variants.length === 1 ? variants[0] : null);
      requireValue(variant, `${item.product_name} is no longer available in ${item.size}.`, 409);
      repeat.push({ variant_id: variant.id, quantity: Number(item.quantity), sugar: Number(item.sugar), ice: item.ice,
        addon_ids: addonIds });
    }
    const cart = [...(req.session.cart || []), ...repeat];
    requireValue(cart.length <= 30, 'Your cart is full. Check out before reordering.');
    await quote(cart);
    req.session.cart = cart; delete req.session.checkoutKey;
    flash(req, 'Your previous order is back in the cart. Review current prices and availability.');
    res.redirect('/cart');
  });

  app.get('/staff', roles('admin', 'cashier', 'kitchen'), (req, res) => res.redirect(req.user.role === 'kitchen' ? '/staff/kitchen' : '/staff/overview'));
  app.get('/staff/shifts', roles('admin', 'cashier'), async (req, res) => {
    res.set('Cache-Control', 'no-store').render('shifts', { title: 'Cashier shifts', ...(await cashierShiftPageData(req.user)) });
  });
  app.post('/staff/shifts/open', roles('admin', 'cashier'), async (req, res) => {
    await openCashierShift(req.user.id, cashCents(req.body.opening_cash));
    flash(req, 'Cashier shift opened. Cash and GCash payments will be included in this shift.');
    res.redirect('/staff/shifts');
  });
  app.post('/staff/shifts/:id/close', roles('admin', 'cashier'), async (req, res) => {
    const note = req.body.closing_note ?? '';
    requireValue(typeof note === 'string', 'Enter a valid closing note.');
    const result = await closeCashierShift({
      shiftId: id(req.params.id),
      userId: req.user.id,
      role: req.user.role,
      countedCashCents: cashCents(req.body.counted_cash),
      note,
    });
    const difference = result.variance_cents === 0
      ? 'till balances exactly.'
      : `cash variance: ${result.variance_cents > 0 ? '+' : '-'}₱${(Math.abs(result.variance_cents) / 100).toFixed(2)}.`;
    flash(req, `Shift closed; ${difference}`);
    res.redirect('/staff/shifts');
  });
  app.get('/staff/accounts', roles('admin'), async (req, res) => {
    const [accounts] = await pool.query(`SELECT id,name,email,role,active,created_at FROM tf_users
      WHERE role IN ('admin','cashier','kitchen') ORDER BY role,name,email`);
    res.set('Cache-Control', 'no-store').render('staff-accounts', { title: 'Staff accounts', accounts });
  });
  app.post('/staff/accounts', roles('admin'), async (req, res) => {
    const { name, email, role } = staffAccountDetails(req.body);
    const temporaryPassword = randomBytes(18).toString('base64url');
    await pool.execute('INSERT INTO tf_users (name,email,password_hash,role,active) VALUES (?,?,?,?,TRUE)',
      [name, email, await passwordHash(temporaryPassword), role]);
    flash(req, `Staff account created. Temporary password: ${temporaryPassword}. Share it securely and ask the staff member to change it after signing in.`);
    res.redirect('/staff/accounts');
  });
  app.post('/staff/accounts/:id', roles('admin'), async (req, res) => {
    const accountId = id(req.params.id);
    requireValue(accountId !== Number(req.user.id), 'Your own account cannot be changed here.', 403);
    const { name, email, role } = staffAccountDetails(req.body);
    requireValue(req.body.active === '0' || req.body.active === '1', 'Choose an account status.');
    const active = req.body.active === '1';
    await transaction(async db => {
      const [activeAdmins] = await db.execute("SELECT id FROM tf_users WHERE role='admin' AND active=TRUE ORDER BY id FOR UPDATE");
      const [[actor]] = await db.execute("SELECT id FROM tf_users WHERE id=? AND role='admin' AND active=TRUE FOR UPDATE", [req.user.id]);
      requireValue(actor, 'Your admin access is no longer active.', 403);
      const [[account]] = await db.execute('SELECT id,role,active FROM tf_users WHERE id=? FOR UPDATE', [accountId]);
      requireValue(account && staffRoles.includes(account.role), 'Staff account not found.', 404);
      const [[openShift]] = await db.execute('SELECT id FROM tf_cashier_shifts WHERE opened_by=? AND closed_at IS NULL FOR UPDATE', [accountId]);
      requireValue(!openShift || (active && role === account.role),
        'Close this staff member’s cashier shift before deactivating the account or changing its role.', 409);
      if (account.role === 'admin' && account.active && (!active || role !== 'admin')) {
        requireValue(activeAdmins.length > 1, 'At least one active admin account must remain.', 409);
      }
      await db.execute('UPDATE tf_users SET name=?,email=?,role=?,active=? WHERE id=?',
        [name, email, role, active, accountId]);
      if (!active || role !== account.role) await revokeUserSessions(db, accountId);
      if (!active) await db.execute('DELETE FROM tf_password_resets WHERE user_id=?', [accountId]);
    });
    flash(req, active ? 'Staff account updated.' : 'Staff account deactivated and signed out.');
    res.redirect('/staff/accounts');
  });
  app.post('/staff/accounts/:id/reset-password', roles('admin'), async (req, res) => {
    const accountId = id(req.params.id);
    requireValue(accountId !== Number(req.user.id), 'You cannot reset your own password here.', 403);
    const [[account]] = await pool.execute('SELECT id,role FROM tf_users WHERE id=?', [accountId]);
    requireValue(account && staffRoles.includes(account.role), 'Staff account not found.', 404);
    const temporaryPassword = randomBytes(18).toString('base64url');
    const nextPasswordHash = await passwordHash(temporaryPassword);
    await transaction(async db => {
      await db.execute('UPDATE tf_users SET password_hash=? WHERE id=?', [nextPasswordHash, accountId]);
      await db.execute('DELETE FROM tf_password_resets WHERE user_id=?', [accountId]);
      await revokeUserSessions(db, accountId);
    });
    flash(req, `Temporary password generated: ${temporaryPassword}. Share it securely and ask the staff member to change it after signing in.`);
    res.redirect('/staff/accounts');
  });
  app.post('/staff/accounts/:id/delete', roles('admin'), async (req, res) => {
    const accountId = id(req.params.id);
    requireValue(accountId !== Number(req.user.id), 'You cannot delete your own account.', 403);
    await transaction(async db => {
      const [activeAdmins] = await db.execute("SELECT id FROM tf_users WHERE role='admin' AND active=TRUE ORDER BY id FOR UPDATE");
      const [[actor]] = await db.execute("SELECT id FROM tf_users WHERE id=? AND role='admin' AND active=TRUE FOR UPDATE", [req.user.id]);
      requireValue(actor, 'Your admin access is no longer active.', 403);
      const [[account]] = await db.execute('SELECT id,role,active FROM tf_users WHERE id=? FOR UPDATE', [accountId]);
      requireValue(account && staffRoles.includes(account.role), 'Staff account not found.', 404);
      if (account.role === 'admin' && account.active) {
        requireValue(activeAdmins.length > 1, 'At least one active admin account must remain.', 409);
      }
      const [[references]] = await db.execute(`SELECT
        EXISTS(SELECT 1 FROM tf_orders WHERE customer_id=? OR paid_by=? OR actor=?) OR
        EXISTS(SELECT 1 FROM tf_stock_movements WHERE user_id=?) OR
        EXISTS(SELECT 1 FROM tf_user_favorites WHERE user_id=?) OR
        EXISTS(SELECT 1 FROM tf_loyalty_ledger WHERE user_id=?) OR
        EXISTS(SELECT 1 FROM tf_customer_feedback WHERE user_id=?) OR
        EXISTS(SELECT 1 FROM tf_cashier_shifts WHERE opened_by=? OR closed_by=?) AS has_references`,
      [accountId, accountId, `user:${accountId}`, accountId, accountId, accountId, accountId, accountId, accountId]);
      requireValue(Number(references.has_references) === 0,
        'This account has order, stock, or other history and cannot be permanently deleted. Deactivate it instead.', 409);
      await revokeUserSessions(db, accountId);
      await db.execute('DELETE FROM tf_users WHERE id=?', [accountId]);
    });
    flash(req, 'Staff account permanently deleted.');
    res.redirect('/staff/accounts');
  });
  app.get('/staff/overview/export.csv', roles('admin', 'cashier'), async (req, res) => {
    const filters = dashboardFilters(req.query);
    const { report, operations, inventory } = await overviewReport(filters);
    const rows = [
      ['Section', 'Metric', 'Value', 'Details'],
      ['Period', 'From', report.start_day, 'Philippines time'],
      ['Period', 'To', report.end_day, 'Philippines time'],
      ['Sales', 'Revenue (PHP)', (report.total_cents / 100).toFixed(2), 'Selected period'],
      ['Sales', 'Paid orders', report.paid_orders, 'Selected period'],
      ['Sales', 'Drinks sold', report.drinks_sold, 'Selected period'],
      ['Comparison', 'Previous period', `${report.previous.start_day} to ${report.previous.end_day}`, 'Equal-length period'],
      ['Comparison', 'Revenue change (%)', report.revenue_change_pct ?? 'N/A', ''],
      ['Comparison', 'Paid orders change (%)', report.orders_change_pct ?? 'N/A', ''],
      ['Comparison', 'Drinks sold change (%)', report.drinks_change_pct ?? 'N/A', ''],
      ...report.days.map(day => ['Daily sales', day.day, (day.total_cents / 100).toFixed(2), `${day.paid_orders} paid orders; ${day.drinks_sold} drinks`]),
      ...report.channels.map(channel => ['Channel', channel.label, (channel.total_cents / 100).toFixed(2), `${channel.paid_orders} paid orders; ${channel.drinks_sold} drinks`]),
      ...report.top_products.map(product => ['Top product', product.product_name, product.drinks_sold, `${(product.sales_cents / 100).toFixed(2)} PHP sales`]),
      ['Kitchen', 'Average payment-to-ready (minutes)', operations.average_ready_seconds === null ? 'N/A' : (operations.average_ready_seconds / 60).toFixed(1), `${operations.ready_orders} ready orders`],
      ...operations.overdue_orders.map(order => ['Kitchen overdue', order.code, order.wait_minutes, `${order.status}; ${order.customer_name}`]),
      ...inventory.map(item => ['Inventory risk', item.name, item.days_remaining ?? 'Unknown', `${item.stock_milli / 1000} ${item.unit}; last 30-day order use ${item.order_use_milli / 1000} ${item.unit}${item.below_low ? '; below low-stock limit' : ''}`]),
    ];
    res.set('Cache-Control', 'no-store');
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="bestbrew-dashboard-report.csv"')
      .send(rows.map(row => row.map(reportCsvCell).join(',')).join('\r\n'));
  });
  app.get('/staff/overview', roles('admin', 'cashier'), async (req, res) => {
    const filters = dashboardFilters(req.query);
    const reportRange = filters.range;
    const [[counts]] = await pool.query(`SELECT
      COALESCE(SUM(status='unpaid'),0) AS waiting_payment,
      COALESCE(SUM(status IN ('queued','preparing','ready')),0) AS kitchen_queue
      FROM tf_orders WHERE status!='completed'`);
    const [summary, dashboard] = await Promise.all([dailySummary(), overviewReport(filters)]);
    res.set('Cache-Control', 'no-store').render('overview', {
      title: 'Staff overview', summary, ...dashboard, reportRange,
      customRange: Boolean(filters.from || filters.to), from: filters.from, to: filters.to,
      waitingPayment: Number(counts.waiting_payment), kitchenQueue: Number(counts.kitchen_queue),
    });
  });
  app.get('/api/staff/devices', roles('admin', 'cashier', 'kitchen'), async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await deviceStatuses());
  });
  app.get('/staff/devices', roles('admin', 'cashier', 'kitchen'), async (req, res) => {
    res.set('Cache-Control', 'no-store').render('devices', { title: 'IoT device status', ...(await deviceStatuses()) });
  });
  app.get('/staff/feedback', roles('admin', 'cashier'), async (req, res) => {
    const [[summary]] = await pool.query(`SELECT COUNT(*) AS total_count, ROUND(AVG(rating),1) AS average_rating
      FROM tf_customer_feedback`);
    const [feedback] = await pool.query(`SELECT f.order_id,f.rating,f.comment_text,f.updated_at,o.customer_name
      FROM tf_customer_feedback f JOIN tf_orders o ON o.id=f.order_id
      WHERE o.source='web' ORDER BY f.updated_at DESC,f.id DESC LIMIT 100`);
    res.set('Cache-Control', 'no-store').render('feedback', { title: 'Customer feedback', summary, feedback });
  });
  app.get('/staff/orders', roles('admin', 'cashier'), async (req, res) => {
    const history = req.query.history === '1', filters = history ? historyFilters(req.query) : { search: '', from: '', to: '' };
    const currentShift = await activeCashierShift();
    const pageSize = 12;
    const requestedPage = Number(req.query.page);
    let orders = [], total = 0, page = 1;
    if (history) {
      const firstPage = await orderHistory({ ...filters, offset: 0, limit: pageSize });
      total = firstPage.total;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, totalPages) : 1;
      orders = page === 1 ? firstPage.orders : (await orderHistory({ ...filters, offset: (page - 1) * pageSize, limit: pageSize })).orders;
      res.render('orders', { title: 'Cashier orders', orders, history, currentShift, customerView: false, low: await lowStock(), filters, page, total, totalPages });
      return;
    }
    orders = await listOrders();
    res.render('orders', { title: 'Cashier orders', orders, history, currentShift, customerView: false, low: await lowStock(), filters, page, total, totalPages: 1 });
  });
  app.get('/staff/orders/export.csv', roles('admin', 'cashier'), async (req, res) => {
    const orders = await exportOrderHistory(historyFilters(req.query));
    const dateText = value => value ? new Date(value).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) : '';
    const rows = [['Order', 'Customer', 'Channel', 'Created', 'Paid', 'Items', 'Total PHP'], ...orders.map(order => [
      order.code, order.customer_name, order.source === 'web' ? 'Website' : 'Walk-in', dateText(order.created_at), dateText(order.paid_at),
      order.items.map(item => `${item.quantity} x ${item.product_name} (${item.size})${item.addons?.length ? ` + ${item.addons.map(addon => addon.name).join(', ')}` : ''}`).join('; '),
      (order.total_cents / 100).toFixed(2),
    ])];
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="bestbrew-order-history.csv"');
    res.send(`\uFEFF${rows.map(row => row.map(csvCell).join(',')).join('\r\n')}`);
  });
  app.post('/staff/walk-in', roles('admin', 'cashier'), (req, res) => { req.session.walkIn = true; flash(req, 'Walk-in order started. Choose drinks, then check out.'); res.redirect('/menu'); });
  app.post('/staff/orders/:id/pay', roles('admin', 'cashier'), async (req, res) => {
    requireValue(['cash', 'gcash'].includes(req.body.payment_method), 'Choose Cash or GCash as the payment method.');
    await confirmPayment(req.params.id, req.user.id, req.body.payment_method);
    flash(req, `Payment recorded as ${req.body.payment_method === 'cash' ? 'Cash' : 'GCash'}. The order is in the kitchen queue.`);
    res.redirect('/staff/orders');
  });
  app.post('/staff/orders/:id/status', roles('admin', 'cashier', 'kitchen'), async (req, res) => {
    await updateStatus(req.params.id, req.body.status, req.user.role); flash(req, 'Order status updated.');
    res.redirect(req.body.status === 'completed' ? '/staff/orders' : '/staff/kitchen');
  });
  app.get('/staff/kitchen', roles('admin', 'kitchen'), async (req, res) => res.render('kitchen', { title: 'Kitchen queue', orders: await listOrders({ kitchen: true }), eventId: await paidEventId(), low: await lowStock() }));
  app.get('/staff/inventory', roles('admin', 'cashier'), async (req, res) => {
    const [ingredients] = await pool.query('SELECT * FROM tf_ingredients ORDER BY name');
    const [movements] = await pool.query('SELECT s.*, i.name, i.unit FROM tf_stock_movements s JOIN tf_ingredients i ON i.id=s.ingredient_id ORDER BY s.id DESC LIMIT 30');
    res.render('inventory', { title: 'Inventory', ingredients, movements });
  });
  app.post('/staff/ingredients', roles('admin', 'cashier'), async (req, res) => {
    requireValue(req.body.name?.trim().length > 0 && req.body.name.length <= 100 && req.body.unit?.trim().length > 0 && req.body.unit.length <= 30, 'Enter an ingredient name and stock unit.');
    await pool.execute('INSERT INTO tf_ingredients (name,unit) VALUES (?,?)', [req.body.name.trim(), req.body.unit.trim()]);
    flash(req, 'Ingredient added. Record its stock before using it.'); res.redirect('/staff/inventory');
  });
  app.post('/staff/inventory/:id', roles('admin', 'cashier'), async (req, res) => {
    requireValue(['restock', 'count'].includes(req.body.kind) && req.body.reason?.trim().length >= 3 && req.body.reason.length <= 200, 'Choose an adjustment type and give a reason.');
    const value = amount(req.body.quantity, 3), low = amount(req.body.low_limit, 3);
    await transaction(async db => {
      const [[ingredient]] = await db.execute('SELECT * FROM tf_ingredients WHERE id=? FOR UPDATE', [id(req.params.id)]);
      requireValue(ingredient, 'Ingredient not found.', 404);
      const delta = req.body.kind === 'restock' ? value : value - ingredient.stock_milli;
      await db.execute('UPDATE tf_ingredients SET stock_milli=stock_milli+?,low_milli=? WHERE id=?', [delta, low, ingredient.id]);
      await db.execute('INSERT INTO tf_stock_movements (ingredient_id,user_id,delta_milli,reason) VALUES (?,?,?,?)', [ingredient.id, req.user.id, delta, req.body.reason.trim()]);
    });
    flash(req, 'Stock updated and recorded.'); res.redirect('/staff/inventory');
  });
  app.get('/staff/products', roles('admin'), async (req, res) => res.render('products', { ...(await catalog()), title: 'Products & recipes' }));
  app.post('/staff/products', roles('admin'), async (req, res) => {
    requireValue(req.body.name?.trim().length > 0 && req.body.name.length <= 100 && req.body.category?.trim().length > 0 && req.body.category.length <= 100, 'Enter the product name and category.');
    const small = amount(req.body.small), large = amount(req.body.large);
    let savedImage;
    try {
      if (req.productImageUpload?.filepath) savedImage = await saveMenuImage(req.productImageUpload);
      await transaction(async db => {
        const [result] = await db.execute('INSERT INTO tf_products (name,category,image,active) VALUES (?,?,?,FALSE)', [req.body.name.trim(), req.body.category.trim(), savedImage?.image ?? null]);
        await db.execute("INSERT INTO tf_variants (product_id,size,price_cents) VALUES (?,'Small',?),(?,'Large',?)", [result.insertId, small, result.insertId, large]);
      });
    } catch (error) {
      if (savedImage) await fs.unlink(savedImage.destination).catch(() => {});
      throw error;
    }
    flash(req, 'Product added. Configure its recipes, then enable availability.'); res.redirect('/staff/products');
  });
  app.post('/staff/products/:id', roles('admin'), async (req, res) => {
    const productId = id(req.params.id);
    if (req.body.action === 'delete') {
      await pool.execute('UPDATE tf_products SET active=FALSE,archived=TRUE WHERE id=?', [productId]);
      flash(req, 'Product removed from the menu. Existing order records are preserved.');
    } else {
      requireValue(req.body.name?.trim().length > 0 && req.body.name.length <= 100 && req.body.category?.trim().length > 0 && req.body.category.length <= 100, 'Enter the product name and category.');
      const small = amount(req.body.small), large = amount(req.body.large);
      await transaction(async db => {
        await db.execute('UPDATE tf_products SET name=?,category=?,active=? WHERE id=? AND archived=FALSE', [req.body.name.trim(), req.body.category.trim(), req.body.active === '1', productId]);
        await db.execute("UPDATE tf_variants SET price_cents=? WHERE product_id=? AND size='Small'", [small, productId]);
        await db.execute("UPDATE tf_variants SET price_cents=? WHERE product_id=? AND size='Large'", [large, productId]);
      });
      flash(req, 'Product updated.');
    }
    res.redirect('/staff/products');
  });
  app.post('/staff/products/:id/image', roles('admin'), async (req, res) => {
    const productId = id(req.params.id), upload = req.productImageUpload;
    const savedImage = await saveMenuImage(upload);
    try {
      const [result] = await pool.execute('UPDATE tf_products SET image=? WHERE id=? AND archived=FALSE', [savedImage.image, productId]);
      requireValue(result.affectedRows === 1, 'Drink not found.', 404);
    } catch (error) {
      await fs.unlink(savedImage.destination).catch(() => {});
      throw error;
    }
    flash(req, 'Drink image replaced.'); res.redirect('/staff/products');
  });
  app.post('/staff/addons/:id', roles('admin'), async (req, res) => {
    const price = amount(req.body.price), quantity = amount(req.body.amount, 3);
    requireValue(quantity > 0, 'A topping recipe quantity must be greater than zero.');
    await pool.execute('UPDATE tf_addons SET price_cents=?,active=?,ingredient_id=?,amount_milli=? WHERE id=?', [price, req.body.active === '1', id(req.body.ingredient_id), quantity, id(req.params.id)]);
    flash(req, 'Topping price and recipe updated.'); res.redirect('/staff/products');
  });
  app.post('/staff/recipes/:id', roles('admin'), async (req, res) => {
    const quantity = amount(req.body.amount, 3), variant = id(req.params.id), ingredient = id(req.body.ingredient_id);
    const basis = req.body.option_basis || 'fixed';
    requireValue(['fixed', 'sugar', 'ice'].includes(basis), 'Choose how the ingredient quantity changes with drink options.');
    if (quantity === 0) await pool.execute('DELETE FROM tf_recipes WHERE variant_id=? AND ingredient_id=?', [variant, ingredient]);
    else await pool.execute('INSERT INTO tf_recipes (variant_id,ingredient_id,amount_milli,option_basis) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE amount_milli=?,option_basis=?', [variant, ingredient, quantity, basis, quantity, basis]);
    flash(req, 'Recipe updated for newly submitted orders.'); res.redirect('/staff/products');
  });

  app.use((req, res, next) => next(new AppError('Page not found.', 404)));
  app.use((error, req, res, next) => {
    const status = error.status || (['ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW_2'].includes(error.code) ? 422 : 500);
    const message = status === 500 ? 'Something went wrong. Please try again.' : error.code === 'ER_DUP_ENTRY' ? 'That record already exists.' : error.code === 'ER_NO_REFERENCED_ROW_2' ? 'The selected record is unavailable.' : error.message;
    if (status === 500) console.error(`[TeaFlow] ${req.method} ${req.originalUrl}`, error);
    if (req.path.startsWith('/api/')) return res.status(status).json({ message });
    const debug = process.env.NODE_ENV === 'production' ? null : {
      path: req.path,
      message: error.message,
      code: error.code || error.errno || '',
    };
    res.status(status).render('error', { title: 'Please check your request', message, status, debug });
  });
  return app;
}
