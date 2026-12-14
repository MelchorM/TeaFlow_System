import { pool } from '../src/db.js';

try {
  await pool.query(`CREATE TABLE IF NOT EXISTS tf_user_favorites (
    user_id INT UNSIGNED NOT NULL,
    product_id INT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(user_id,product_id),
    FOREIGN KEY(user_id) REFERENCES tf_users(id) ON DELETE CASCADE,
    FOREIGN KEY(product_id) REFERENCES tf_products(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  const [columns] = await pool.query("SHOW COLUMNS FROM tf_order_items LIKE 'variant_id'");
  if (!columns.length) await pool.query('ALTER TABLE tf_order_items ADD COLUMN variant_id INT UNSIGNED NULL AFTER order_id');
  console.log('Customer feature database migration complete.');
} finally {
  await pool.end();
}
