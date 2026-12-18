import { pool, transaction } from './db.js';
import { requireValue } from './errors.js';

async function shiftSales(db, shiftId) {
  const [[sales]] = await db.execute(`SELECT
    COALESCE(SUM(CASE WHEN payment_method='cash' THEN total_cents ELSE 0 END),0) AS cash_sales_cents,
    COALESCE(SUM(CASE WHEN payment_method='gcash' THEN total_cents ELSE 0 END),0) AS gcash_sales_cents,
    COUNT(*) AS paid_orders
    FROM tf_orders WHERE shift_id=? AND paid_at IS NOT NULL`, [shiftId]);
  return {
    cash_sales_cents: Number(sales.cash_sales_cents),
    gcash_sales_cents: Number(sales.gcash_sales_cents),
    paid_orders: Number(sales.paid_orders),
  };
}

export async function activeCashierShift(db = pool) {
  const [[shift]] = await db.execute(`SELECT s.*,u.name AS opened_by_name
    FROM tf_cashier_shifts s JOIN tf_users u ON u.id=s.opened_by
    WHERE s.closed_at IS NULL`);
  if (!shift) return null;
  const sales = await shiftSales(db, shift.id);
  return {
    ...shift,
    ...sales,
    opening_cash_cents: Number(shift.opening_cash_cents),
    expected_cash_cents: Number(shift.opening_cash_cents) + sales.cash_sales_cents,
  };
}

export async function cashierShiftPageData(user, db = pool) {
  const activeShift = await activeCashierShift(db);
  const [history] = await db.execute(`SELECT s.*,opened.name AS opened_by_name,closed.name AS closed_by_name,
      COALESCE(SUM(CASE WHEN o.payment_method='cash' THEN o.total_cents ELSE 0 END),0) AS cash_sales_cents,
      COALESCE(SUM(CASE WHEN o.payment_method='gcash' THEN o.total_cents ELSE 0 END),0) AS gcash_sales_cents,
      COUNT(o.id) AS paid_orders
    FROM tf_cashier_shifts s
    JOIN tf_users opened ON opened.id=s.opened_by
    LEFT JOIN tf_users closed ON closed.id=s.closed_by
    LEFT JOIN tf_orders o ON o.shift_id=s.id AND o.paid_at IS NOT NULL
    ${user.role === 'admin' ? '' : 'WHERE s.opened_by=?'}
    GROUP BY s.id
    ORDER BY s.id DESC
    LIMIT 20`, user.role === 'admin' ? [] : [user.id]);
  return {
    activeShift,
    canClose: Boolean(activeShift && (user.role === 'admin' || Number(activeShift.opened_by) === Number(user.id))),
    history: history.map(shift => ({
      ...shift,
      opening_cash_cents: Number(shift.opening_cash_cents),
      counted_cash_cents: shift.counted_cash_cents === null ? null : Number(shift.counted_cash_cents),
      cash_sales_cents: Number(shift.cash_sales_cents),
      gcash_sales_cents: Number(shift.gcash_sales_cents),
      expected_cash_cents: Number(shift.opening_cash_cents) + Number(shift.cash_sales_cents),
      variance_cents: shift.variance_cents === null ? null : Number(shift.variance_cents),
      paid_orders: Number(shift.paid_orders),
    })),
  };
}

export async function openCashierShift(userId, openingCashCents) {
  requireValue(Number.isSafeInteger(openingCashCents) && openingCashCents >= 0, 'Enter a valid opening cash amount.');
  try {
    const [result] = await pool.execute(
      'INSERT INTO tf_cashier_shifts (opened_by,opened_at,opening_cash_cents) VALUES (?,UTC_TIMESTAMP(),?)',
      [userId, openingCashCents],
    );
    return result.insertId;
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') requireValue(false, 'A cashier shift is already open. Close it before opening another.', 409);
    throw error;
  }
}

export async function closeCashierShift({ shiftId, userId, role, countedCashCents, note = '' }) {
  requireValue(Number.isSafeInteger(countedCashCents) && countedCashCents >= 0, 'Enter a valid counted cash amount.');
  requireValue(typeof note === 'string' && note.length <= 500, 'The closing note must be 500 characters or fewer.');
  return transaction(async db => {
    const [[shift]] = await db.execute('SELECT * FROM tf_cashier_shifts WHERE id=? FOR UPDATE', [shiftId]);
    requireValue(shift && !shift.closed_at, 'This cashier shift is already closed or unavailable.', 409);
    requireValue(role === 'admin' || Number(shift.opened_by) === Number(userId),
      'Only the shift opener or an admin can close this shift.', 403);
    const sales = await shiftSales(db, shift.id);
    const expectedCashCents = Number(shift.opening_cash_cents) + sales.cash_sales_cents;
    const varianceCents = countedCashCents - expectedCashCents;
    await db.execute(`UPDATE tf_cashier_shifts SET closed_by=?,closed_at=UTC_TIMESTAMP(),
      counted_cash_cents=?,cash_sales_cents=?,gcash_sales_cents=?,variance_cents=?,closing_note=?
      WHERE id=? AND closed_at IS NULL`,
    [userId, countedCashCents, sales.cash_sales_cents, sales.gcash_sales_cents, varianceCents, note.trim() || null, shift.id]);
    return { ...sales, opening_cash_cents: Number(shift.opening_cash_cents), expected_cash_cents: expectedCashCents, counted_cash_cents: countedCashCents, variance_cents: varianceCents };
  });
}
