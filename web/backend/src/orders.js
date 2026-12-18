import { createHash, randomUUID } from 'node:crypto';
import { pool, transaction } from './db.js';
import { AppError, id, requireValue } from './errors.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const orderCode = value => `BB-${String(value).padStart(5, '0')}`;
export const json = value => typeof value === 'string' ? JSON.parse(value) : value;
export const loyaltyRewardPoints = 100;
export const loyaltyPointsPerTenPesos = 1;

export async function loyaltySummary(userId, db = pool) {
  const [[row]] = await db.execute(`SELECT
    COALESCE((SELECT SUM(points_delta) FROM tf_loyalty_ledger WHERE user_id=?),0) AS balance,
    COALESCE((SELECT SUM(loyalty_points_used) FROM tf_orders WHERE customer_id=? AND status='unpaid'),0) AS reserved`,
  [userId, userId]);
  const balance = Number(row.balance), reserved = Number(row.reserved);
  requireValue(Number.isSafeInteger(balance) && balance >= 0 && Number.isSafeInteger(reserved) && reserved >= 0,
    'Loyalty points are outside the supported range.', 500);
  return { balance, reserved, available: Math.max(0, balance - reserved) };
}

export function validateLines(input) {
  requireValue(Array.isArray(input) && input.length > 0 && input.length <= 30, 'Choose between 1 and 30 cart items.');
  return input.map(line => {
    const quantity = Number(line.quantity), sugar = Number(line.sugar);
    requireValue(Number.isInteger(quantity) && quantity >= 1 && quantity <= 20, 'Quantity must be between 1 and 20.');
    requireValue([0, 25, 50, 75, 100].includes(sugar), 'Choose a valid sugar level.');
    requireValue(['none', 'light', 'regular'].includes(line.ice), 'Choose a valid ice level.');
    requireValue(Array.isArray(line.addon_ids) && line.addon_ids.length <= 4, 'Choose up to four toppings.');
    const addons = line.addon_ids.map(id).sort((a, b) => a - b);
    requireValue(new Set(addons).size === addons.length, 'A topping can only be selected once per drink.');
    return { variant_id: id(line.variant_id), quantity, sugar, ice: line.ice, addon_ids: addons };
  });
}

export async function quote(input, db = pool) {
  const lines = validateLines(input), items = [], requirements = new Map();
  let total = 0;
  for (const line of lines) {
    const [variants] = await db.execute('SELECT v.*, p.name, p.active, p.archived FROM tf_variants v JOIN tf_products p ON p.id=v.product_id WHERE v.id=?', [line.variant_id]);
    const variant = variants[0];
    requireValue(variant && variant.active && !variant.archived, 'A drink is unavailable. Remove it from your cart.');
    const [recipes] = await db.execute('SELECT * FROM tf_recipes WHERE variant_id=? ORDER BY ingredient_id', [variant.id]);
    requireValue(recipes.length, `${variant.name} has no recipe configured and is currently unavailable.`);
    let unit = variant.price_cents;
    const addons = [];
    for (const addonId of line.addon_ids) {
      const [rows] = await db.execute('SELECT * FROM tf_addons WHERE id=?', [addonId]);
      const addon = rows[0];
      requireValue(addon && addon.active, 'A topping is unavailable. Remove it from your cart.');
      unit += addon.price_cents;
      addons.push({ id: addon.id, name: addon.name, price_cents: addon.price_cents });
      requirements.set(addon.ingredient_id, (requirements.get(addon.ingredient_id) || 0) + addon.amount_milli * line.quantity);
    }
    for (const recipe of recipes) {
      const percent = recipe.option_basis === 'sugar' ? line.sugar : recipe.option_basis === 'ice' ? ({ none: 0, light: 50, regular: 100 })[line.ice] : 100;
      const used = Math.round(recipe.amount_milli * percent / 100) * line.quantity;
      if (used) requirements.set(recipe.ingredient_id, (requirements.get(recipe.ingredient_id) || 0) + used);
    }
    items.push({ ...line, product_name: variant.name, size: variant.size, base_cents: variant.price_cents, unit_cents: unit, addons });
    total += unit * line.quantity;
  }
  return { items, requirements, total_cents: total };
}

export async function getOrder(orderId, db = pool) {
  const [orders] = await db.execute('SELECT * FROM tf_orders WHERE id=?', [id(orderId)]);
  requireValue(orders.length, 'Order not found.', 404);
  const order = orders[0];
  const [items] = await db.execute('SELECT * FROM tf_order_items WHERE order_id=? ORDER BY id', [order.id]);
  return { ...order, code: orderCode(order.id), items: items.map(item => ({ ...item, addons: json(item.addons) })) };
}

export async function createOrder(data, actor, source, customerId = null) {
  requireValue(typeof data.customer_name === 'string' && data.customer_name.trim().length >= 1 && data.customer_name.trim().length <= 80, 'Enter a customer name of up to 80 characters.');
  requireValue(uuidPattern.test(data.request_key || ''), 'Your checkout has expired. Reload the cart.');
  const lines = validateLines(data.lines), name = data.customer_name.trim();
  const redeemPoints = data.redeem_points === true || data.redeem_points === String(loyaltyRewardPoints);
  requireValue(data.redeem_points === undefined || redeemPoints, 'Choose a valid loyalty reward.');
  const rewardItemIndex = redeemPoints && typeof data.reward_item_index === 'string' && /^\d+$/.test(data.reward_item_index)
    ? Number(data.reward_item_index) : null;
  requireValue(!redeemPoints || (source === 'web' && customerId && Number.isInteger(rewardItemIndex)
    && rewardItemIndex >= 0 && rewardItemIndex < lines.length), 'Choose a small drink in your cart to redeem your reward.');
  const hash = createHash('sha256').update(JSON.stringify([actor, source, name, lines, redeemPoints, rewardItemIndex])).digest('hex');
  const replay = existing => {
    requireValue(existing.actor === actor && existing.request_hash === hash, 'This checkout identifier belongs to a different order.', 409);
    return getOrder(existing.id);
  };
  try {
    const result = await transaction(async db => {
      const [existing] = await db.execute('SELECT * FROM tf_orders WHERE request_key=?', [data.request_key]);
      if (existing.length) {
        requireValue(existing[0].actor === actor && existing[0].request_hash === hash, 'This checkout identifier belongs to a different order.', 409);
        return existing[0].id;
      }
      if (redeemPoints) {
        const [[user]] = await db.execute("SELECT id FROM tf_users WHERE id=? AND role='customer' FOR UPDATE", [customerId]);
        requireValue(user, 'Only customer accounts can redeem loyalty rewards.', 403);
        const loyalty = await loyaltySummary(customerId, db);
        requireValue(loyalty.available >= loyaltyRewardPoints, 'You do not have enough available points for this reward.', 409);
      }
      const priced = await quote(lines, db);
      let rewardItem = null;
      if (redeemPoints) {
        const selected = priced.items[rewardItemIndex];
        requireValue(selected?.size === 'Small', 'Choose a small drink in your cart to redeem your reward.');
        const rewardQuote = await quote([{ ...lines[rewardItemIndex], quantity: 1, addon_ids: [] }], db);
        rewardItem = rewardQuote.items[0];
        for (const [ingredientId, quantity] of rewardQuote.requirements) {
          priced.requirements.set(ingredientId, (priced.requirements.get(ingredientId) || 0) + quantity);
        }
      }
      if (data.quoted_total_cents !== undefined) requireValue(Number(data.quoted_total_cents) === priced.total_cents, 'Menu prices changed. Review your cart total before submitting.');
      const [insert] = await db.execute('INSERT INTO tf_orders (request_key,request_hash,tracking_token,customer_id,customer_name,actor,source,total_cents,loyalty_points_used) VALUES (?,?,?,?,?,?,?,?,?)', [data.request_key, hash, randomUUID(), customerId, name, actor, source, priced.total_cents, redeemPoints ? loyaltyRewardPoints : 0]);
      for (const item of priced.items) {
        await db.execute('INSERT INTO tf_order_items (order_id,variant_id,product_name,size,sugar,ice,quantity,unit_cents,addons) VALUES (?,?,?,?,?,?,?,?,?)', [insert.insertId, item.variant_id, item.product_name, item.size, item.sugar, item.ice, item.quantity, item.unit_cents, JSON.stringify(item.addons)]);
      }
      if (rewardItem) {
        await db.execute('INSERT INTO tf_order_items (order_id,variant_id,product_name,size,sugar,ice,quantity,unit_cents,addons) VALUES (?,?,?,?,?,?,?,?,?)',
          [insert.insertId, rewardItem.variant_id, rewardItem.product_name, rewardItem.size, rewardItem.sugar, rewardItem.ice, 1, 0, JSON.stringify([])]);
      }
      for (const [ingredientId, quantity] of priced.requirements) {
        await db.execute('INSERT INTO tf_requirements (order_id,ingredient_id,amount_milli) VALUES (?,?,?)', [insert.insertId, ingredientId, quantity]);
      }
      return insert.insertId;
    });
    return getOrder(result);
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      const [existing] = await pool.execute('SELECT * FROM tf_orders WHERE request_key=?', [data.request_key]);
      if (existing.length) return replay(existing[0]);
    }
    throw error;
  }
}

export async function confirmPayment(orderId, paidBy = null, paymentMethod = null) {
  await transaction(async db => {
    const [orders] = await db.execute('SELECT * FROM tf_orders WHERE id=? FOR UPDATE', [id(orderId)]);
    requireValue(orders.length, 'Order not found.', 404);
    const order = orders[0];
    if (order.paid_at) return;
    requireValue(order.status === 'unpaid', 'This order cannot be paid.', 409);
    let shiftId = null;
    if (paymentMethod !== null) {
      requireValue(['cash', 'gcash'].includes(paymentMethod), 'Choose Cash or GCash as the payment method.');
      const [[shift]] = await db.execute('SELECT id FROM tf_cashier_shifts WHERE closed_at IS NULL FOR UPDATE');
      requireValue(shift, 'Open the cashier shift before confirming payment.', 409);
      shiftId = shift.id;
    }
    const [needs] = await db.execute('SELECT * FROM tf_requirements WHERE order_id=? ORDER BY ingredient_id', [order.id]);
    requireValue(needs.length, 'This order has no ingredient requirements.', 409);
    const locked = [];
    for (const need of needs) {
      const [ingredients] = await db.execute('SELECT * FROM tf_ingredients WHERE id=? FOR UPDATE', [need.ingredient_id]);
      const ingredient = ingredients[0];
      requireValue(ingredient && ingredient.stock_milli >= need.amount_milli, `Insufficient stock: ${ingredient?.name || 'missing ingredient'}. Payment was not confirmed.`, 409);
      locked.push([need, ingredient]);
    }
    for (const [need, ingredient] of locked) {
      await db.execute('UPDATE tf_ingredients SET stock_milli=stock_milli-? WHERE id=?', [need.amount_milli, ingredient.id]);
      await db.execute('INSERT INTO tf_stock_movements (ingredient_id,order_id,user_id,delta_milli,reason) VALUES (?,?,?,?,?)', [ingredient.id, order.id, paidBy, -need.amount_milli, `Payment confirmed: ${orderCode(order.id)}`]);
    }
    if (order.customer_id) {
      const [[customer]] = await db.execute("SELECT id FROM tf_users WHERE id=? AND role='customer' FOR UPDATE", [order.customer_id]);
      if (customer) {
        if (order.loyalty_points_used) {
          const loyalty = await loyaltySummary(customer.id, db);
          requireValue(loyalty.balance >= order.loyalty_points_used, 'Reserved loyalty points are no longer available. Payment was not confirmed.', 409);
          await db.execute("INSERT INTO tf_loyalty_ledger (user_id,order_id,points_delta,entry_type) VALUES (?,?,?,'redeemed')",
            [customer.id, order.id, -order.loyalty_points_used]);
        }
        const pointsEarned = Math.floor(Number(order.total_cents) / 1000) * loyaltyPointsPerTenPesos;
        if (pointsEarned > 0) {
          await db.execute("INSERT INTO tf_loyalty_ledger (user_id,order_id,points_delta,entry_type) VALUES (?,?,?,'earned')",
            [customer.id, order.id, pointsEarned]);
        }
      }
    }
    await db.execute("UPDATE tf_orders SET status='queued',paid_at=UTC_TIMESTAMP(),paid_by=?,shift_id=?,payment_method=? WHERE id=?",
      [paidBy, shiftId, paymentMethod, order.id]);
    await db.execute("INSERT INTO tf_order_events (order_id,type) VALUES (?,'paid')", [order.id]);
  });
  return getOrder(orderId);
}

export async function cancelUnpaidOrder(orderId, customerId) {
  await transaction(async db => {
    const [orders] = await db.execute('SELECT * FROM tf_orders WHERE id=? FOR UPDATE', [id(orderId)]);
    requireValue(orders.length && Number(orders[0].customer_id) === Number(customerId), 'Order not found.', 404);
    requireValue(orders[0].status === 'unpaid', 'Only unpaid orders can be cancelled.', 409);
    await db.execute("UPDATE tf_orders SET status='cancelled' WHERE id=?", [orders[0].id]);
    await db.execute("INSERT INTO tf_order_events (order_id,type) VALUES (?,'cancelled')", [orders[0].id]);
  });
}

export async function updateStatus(orderId, target, role) {
  const allowed = { admin: ['preparing', 'ready', 'completed'], kitchen: ['preparing', 'ready'], cashier: ['completed'] };
  requireValue(allowed[role]?.includes(target), 'Your role cannot perform this action.', 403);
  await transaction(async db => {
    const [orders] = await db.execute('SELECT * FROM tf_orders WHERE id=? FOR UPDATE', [id(orderId)]);
    requireValue(orders.length, 'Order not found.', 404);
    const order = orders[0];
    requireValue(order.paid_at, 'Payment must be confirmed first.', 409);
    if (order.status === target) return;
    const next = { queued: 'preparing', preparing: 'ready', ready: 'completed' };
    requireValue(next[order.status] === target, 'This order cannot move to that status. Refresh and try again.', 409);
    await db.execute('UPDATE tf_orders SET status=? WHERE id=?', [target, order.id]);
    await db.execute('INSERT INTO tf_order_events (order_id,type) VALUES (?,?)', [order.id, target]);
  });
  return getOrder(orderId);
}

export async function listOrders({ kitchen = false, completed = false, customerId } = {}) {
  let sql = 'SELECT id FROM tf_orders WHERE 1=1'; const parameters = [];
  if (customerId) { sql += ' AND customer_id=?'; parameters.push(customerId); }
  if (kitchen) sql += " AND paid_at IS NOT NULL AND status IN ('queued','preparing','ready')";
  else if (completed) sql += " AND status='completed'";
  else sql += " AND status NOT IN ('completed','cancelled')";
  sql += kitchen ? ' ORDER BY paid_at,id LIMIT 100' : ' ORDER BY id DESC LIMIT 100';
  const [rows] = await pool.execute(sql, parameters);
  return Promise.all(rows.map(row => getOrder(row.id)));
}

function historyWhere({ search = '', from = '', to = '' } = {}) {
  let where = "o.status='completed'";
  const parameters = [];
  if (search) {
    const match = `%${search}%`;
    where += " AND (CONCAT('BB-',LPAD(o.id,5,'0')) LIKE ? OR o.customer_name LIKE ? OR EXISTS (SELECT 1 FROM tf_order_items i WHERE i.order_id=o.id AND i.product_name LIKE ?))";
    parameters.push(match, match, match);
  }
  if (from) { where += ' AND o.created_at>=?'; parameters.push(new Date(`${from}T00:00:00+08:00`)); }
  if (to) {
    where += ' AND o.created_at<?';
    const end = new Date(`${to}T00:00:00+08:00`); end.setUTCDate(end.getUTCDate() + 1); parameters.push(end);
  }
  return { where, parameters };
}

export async function orderHistory({ search = '', from = '', to = '', offset = 0, limit = 12 } = {}) {
  const { where, parameters } = historyWhere({ search, from, to });
  const [[count]] = await pool.execute(`SELECT COUNT(*) AS total FROM tf_orders o WHERE ${where}`, parameters);
  const [rows] = await pool.execute(`SELECT o.id FROM tf_orders o WHERE ${where} ORDER BY o.id DESC LIMIT ? OFFSET ?`, [...parameters, limit, offset]);
  return { orders: await Promise.all(rows.map(row => getOrder(row.id))), total: Number(count.total) };
}

export async function exportOrderHistory({ search = '', from = '', to = '' } = {}) {
  const { where, parameters } = historyWhere({ search, from, to });
  const [rows] = await pool.execute(`SELECT o.id FROM tf_orders o WHERE ${where} ORDER BY o.id DESC LIMIT 5000`, parameters);
  return Promise.all(rows.map(row => getOrder(row.id)));
}

export async function lowStock(db = pool) {
  const [rows] = await db.execute('SELECT * FROM tf_ingredients WHERE stock_milli<=low_milli ORDER BY name');
  return rows;
}

export async function paidEventId() {
  const [[row]] = await pool.query("SELECT COALESCE(MAX(id),0) AS id FROM tf_order_events WHERE type='paid'");
  return String(row.id);
}

// Payments are stored in UTC. A Manila business day starts at 16:00 UTC
// on the preceding date. Aggregate every paid order, including handovers.
export async function dailySummary(now = new Date()) {
  const offset = 8 * 3600 * 1000;
  const day = new Date(now.getTime() + offset).toISOString().slice(0, 10);
  const start = new Date(Date.parse(`${day}T00:00:00Z`) - offset);
  const end = new Date(start.getTime() + 86400000);
  // One statement gives a consistent snapshot. Count item quantities in a
  // scalar subquery so multi-line orders cannot multiply the sales total.
  const [[row]] = await pool.execute(`SELECT COUNT(*) AS paid_orders,
    COALESCE(SUM(o.total_cents),0) AS total_cents,
    COALESCE(SUM((SELECT COALESCE(SUM(i.quantity),0) FROM tf_order_items i WHERE i.order_id=o.id)),0) AS drinks_sold
    FROM tf_orders o WHERE o.paid_at>=? AND o.paid_at<?`, [start, end]);
  const totals = Object.fromEntries(['paid_orders', 'total_cents', 'drinks_sold'].map(field => [field, Number(row[field])]));
  requireValue(Object.values(totals).every(value => Number.isSafeInteger(value) && value >= 0), 'Sales totals are outside the supported range.', 500);
  return { day, timezone: 'Asia/Manila', ...totals, generated_at: now.toISOString() };
}

const reportDayMs = 86400000;
const manilaOffsetMs = 8 * 3600000;
const emptySales = () => ({ paid_orders: 0, total_cents: 0, drinks_sold: 0 });
function shiftDateKey(day, amount) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}
function validDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (value < '1000-01-01' || value > '9998-12-31') return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function manilaBoundary(day) {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - manilaOffsetMs);
}
function safeSalesTotals(values) {
  requireValue(Object.values(values).every(value => Number.isSafeInteger(value) && value >= 0),
    'Sales report totals are outside the supported range.', 500);
  return values;
}

export async function salesReport({ range = 7, from = '', to = '', now = new Date() } = {}) {
  requireValue(range === 7 || range === 30, 'Choose a 7-day or 30-day sales report.', 400);
  requireValue(now instanceof Date && Number.isFinite(now.getTime()), 'Sales report time is invalid.', 500);
  const hasCustomRange = from !== '' || to !== '';
  if (hasCustomRange) {
    requireValue(validDateKey(from) && validDateKey(to), 'Choose valid start and end dates.', 400);
    requireValue(from <= to, 'The start date must be on or before the end date.', 400);
  } else {
    to = new Date(now.getTime() + manilaOffsetMs).toISOString().slice(0, 10);
    from = shiftDateKey(to, -(range - 1));
  }
  const dayCount = Math.floor((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / reportDayMs) + 1;
  requireValue(dayCount >= 1 && dayCount <= 366, 'Choose a date range of 366 days or fewer.', 400);

  const previousStartDay = shiftDateKey(from, -dayCount);
  const nextDay = shiftDateKey(to, 1);
  requireValue(validDateKey(previousStartDay) && validDateKey(nextDay), 'Choose dates within the supported calendar range.', 400);
  const currentStart = manilaBoundary(from), currentEnd = manilaBoundary(nextDay);
  const previousStart = new Date(currentStart.getTime() - dayCount * reportDayMs);
  const [dailyRows, channelRows, productRows] = await Promise.all([
    pool.execute(`SELECT DATE(DATE_ADD(o.paid_at, INTERVAL 8 HOUR)) AS sales_day,
      COUNT(*) AS paid_orders,
      COALESCE(SUM(o.total_cents),0) AS total_cents,
      COALESCE(SUM((SELECT COALESCE(SUM(i.quantity),0) FROM tf_order_items i WHERE i.order_id=o.id)),0) AS drinks_sold
      FROM tf_orders o
      WHERE o.paid_at>=? AND o.paid_at<?
      GROUP BY DATE(DATE_ADD(o.paid_at, INTERVAL 8 HOUR))
      ORDER BY sales_day`, [previousStart, currentEnd]),
    pool.execute(`SELECT o.source, COUNT(*) AS paid_orders,
      COALESCE(SUM(o.total_cents),0) AS total_cents,
      COALESCE(SUM((SELECT COALESCE(SUM(i.quantity),0) FROM tf_order_items i WHERE i.order_id=o.id)),0) AS drinks_sold
      FROM tf_orders o
      WHERE o.paid_at>=? AND o.paid_at<?
      GROUP BY o.source`, [currentStart, currentEnd]),
    pool.execute(`SELECT i.product_name, SUM(i.quantity) AS drinks_sold,
      COALESCE(SUM(i.quantity*i.unit_cents),0) AS sales_cents
      FROM tf_order_items i JOIN tf_orders o ON o.id=i.order_id
      WHERE o.paid_at>=? AND o.paid_at<?
      GROUP BY i.product_name
      ORDER BY drinks_sold DESC, sales_cents DESC, i.product_name
      LIMIT 5`, [currentStart, currentEnd]),
  ]);
  const byDay = new Map(dailyRows[0].map(row => {
    const day = row.sales_day instanceof Date ? row.sales_day.toISOString().slice(0, 10) : String(row.sales_day).slice(0, 10);
    return [day, safeSalesTotals({
      paid_orders: Number(row.paid_orders),
      total_cents: Number(row.total_cents),
      drinks_sold: Number(row.drinks_sold),
    })];
  }));
  const daysFor = (startDay, count) => Array.from({ length: count }, (_, index) => {
    const day = shiftDateKey(startDay, index);
    const date = new Date(`${day}T00:00:00Z`);
    return {
      day,
      label: new Intl.DateTimeFormat('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date),
      ...(byDay.get(day) || emptySales()),
    };
  });
  const days = daysFor(from, dayCount);
  const previousDays = daysFor(previousStartDay, dayCount);
  const sumDays = records => safeSalesTotals(records.reduce((sum, day) => ({
    paid_orders: sum.paid_orders + day.paid_orders,
    total_cents: sum.total_cents + day.total_cents,
    drinks_sold: sum.drinks_sold + day.drinks_sold,
  }), emptySales()));
  const totals = sumDays(days), previousTotals = sumDays(previousDays);
  const percentChange = (current, previous) => previous ? Math.round((current - previous) / previous * 1000) / 10 : current ? null : 0;
  const channels = [
    { source: 'web', label: 'Website', ...emptySales() },
    { source: 'cashier', label: 'Walk-in', ...emptySales() },
  ];
  for (const row of channelRows[0]) {
    const channel = channels.find(item => item.source === row.source);
    if (channel) Object.assign(channel, safeSalesTotals({
      paid_orders: Number(row.paid_orders),
      total_cents: Number(row.total_cents),
      drinks_sold: Number(row.drinks_sold),
    }));
  }
  const topProducts = productRows[0].map(row => {
    const drinksSold = Number(row.drinks_sold), salesCents = Number(row.sales_cents);
    requireValue(Number.isSafeInteger(drinksSold) && drinksSold >= 0 && Number.isSafeInteger(salesCents) && salesCents >= 0,
      'Product sales are outside the supported range.', 500);
    return { product_name: row.product_name, drinks_sold: drinksSold, sales_cents: salesCents };
  });
  const previous = {
    start_day: previousDays[0].day,
    end_day: previousDays[previousDays.length - 1].day,
    ...previousTotals,
  };
  return {
    start_day: from,
    end_day: to,
    day_count: dayCount,
    days,
    ...totals,
    previous,
    revenue_change_pct: percentChange(totals.total_cents, previousTotals.total_cents),
    orders_change_pct: percentChange(totals.paid_orders, previousTotals.paid_orders),
    drinks_change_pct: percentChange(totals.drinks_sold, previousTotals.drinks_sold),
    channels,
    top_products: topProducts,
    start_at: currentStart,
    end_at: currentEnd,
  };
}

export async function dashboardOperations(startAt, endAt) {
  requireValue(startAt instanceof Date && endAt instanceof Date && startAt < endAt,
    'Choose a valid report period.', 400);
  const [[performance]] = await pool.execute(`SELECT COUNT(*) AS ready_orders,
    AVG(TIMESTAMPDIFF(SECOND,o.paid_at,e.created_at)) AS average_ready_seconds
    FROM tf_orders o JOIN tf_order_events e ON e.order_id=o.id AND e.type='ready'
    WHERE o.paid_at>=? AND o.paid_at<?`, [startAt, endAt]);
  const [overdueRows] = await pool.execute(`SELECT CONCAT('BB-',LPAD(id,5,'0')) AS code, customer_name, status,
    TIMESTAMPDIFF(MINUTE,paid_at,UTC_TIMESTAMP()) AS wait_minutes
    FROM tf_orders
    WHERE status IN ('queued','preparing') AND paid_at<=UTC_TIMESTAMP()-INTERVAL 15 MINUTE
    ORDER BY paid_at,id LIMIT 8`);
  const readyOrders = Number(performance.ready_orders);
  const averageReadySeconds = performance.average_ready_seconds === null ? null : Number(performance.average_ready_seconds);
  requireValue(Number.isSafeInteger(readyOrders) && readyOrders >= 0
    && (averageReadySeconds === null || Number.isFinite(averageReadySeconds) && averageReadySeconds >= 0),
  'Kitchen performance metrics are outside the supported range.', 500);
  return {
    ready_orders: readyOrders,
    average_ready_seconds: averageReadySeconds,
    overdue_orders: overdueRows.map(row => ({
      code: row.code,
      customer_name: row.customer_name,
      status: row.status,
      wait_minutes: Number(row.wait_minutes),
    })),
  };
}

export async function inventoryRisks() {
  const [rows] = await pool.query(`SELECT i.id, i.name, i.unit, i.stock_milli, i.low_milli,
    COALESCE(SUM(-sm.delta_milli),0) AS order_use_milli
    FROM tf_ingredients i
    LEFT JOIN tf_stock_movements sm ON sm.ingredient_id=i.id AND sm.order_id IS NOT NULL
      AND sm.delta_milli<0 AND sm.created_at>=UTC_TIMESTAMP()-INTERVAL 30 DAY
    GROUP BY i.id,i.name,i.unit,i.stock_milli,i.low_milli
    ORDER BY i.name`);
  const risks = [];
  for (const row of rows) {
    const stockMilli = Number(row.stock_milli), lowMilli = Number(row.low_milli), orderUseMilli = Number(row.order_use_milli);
    requireValue([stockMilli, lowMilli, orderUseMilli].every(value => Number.isSafeInteger(value) && value >= 0),
      'Inventory values are outside the supported range.', 500);
    const averageDailyUseMilli = orderUseMilli / 30;
    const daysRemaining = averageDailyUseMilli > 0 ? stockMilli / averageDailyUseMilli : null;
    if (stockMilli <= lowMilli || daysRemaining !== null && daysRemaining <= 7) {
      risks.push({
        id: Number(row.id),
        name: row.name,
        unit: row.unit,
        stock_milli: stockMilli,
        low_milli: lowMilli,
        order_use_milli: orderUseMilli,
        days_remaining: daysRemaining === null ? null : Math.round(daysRemaining * 10) / 10,
        below_low: stockMilli <= lowMilli,
      });
    }
  }
  risks.sort((a, b) => Number(b.below_low) - Number(a.below_low)
    || (a.days_remaining ?? Number.POSITIVE_INFINITY) - (b.days_remaining ?? Number.POSITIVE_INFINITY));
  return risks;
}

export function deviceOrder(order) {
  // mysql2 reads DATETIME as UTC (config.mysql.timezone). Send an absolute
  // payment time so terminal restarts and reconnects do not reset waiting time.
  const paidAt = order.paid_at ? Math.floor(new Date(order.paid_at).getTime() / 1000) : null;
  return { id: order.id, code: order.code, customer_name: order.customer_name, status: order.status, paid: !!order.paid_at, paid_at_unix: Number.isFinite(paidAt) ? paidAt : null, total_cents: order.total_cents, item: order.items.map(item => item.product_name).join(', '), qty: order.items.reduce((total, item) => total + item.quantity, 0), items: order.items };
}
