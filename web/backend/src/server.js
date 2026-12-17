import { createApp } from './app.js';
import { backendRoot, config } from './config.js';
import { pool } from './db.js';
import fs from 'node:fs/promises';
import path from 'node:path';

async function start() {
  await pool.query('SELECT 1');
  const schema = await fs.readFile(path.join(backendRoot, 'src/schema.sql'), 'utf8');
  for (const statement of schema.split(';').map(value => value.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
  await import('../scripts/setup.js');
  await pool.query(`CREATE TABLE IF NOT EXISTS tf_password_resets (
    email VARCHAR(190) PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    code_hash CHAR(64) NOT NULL,
    expires_at DATETIME NOT NULL,
    attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
    last_sent_at DATETIME NOT NULL,
    INDEX(expires_at),
    FOREIGN KEY(user_id) REFERENCES tf_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tf_device_health (
    role ENUM('cashier','kitchen') PRIMARY KEY,
    last_seen DATETIME(3) NOT NULL,
    last_queue_fetch DATETIME(3) NULL,
    last_status_write DATETIME(3) NULL,
    last_order_id INT UNSIGNED NULL,
    last_status VARCHAR(20) NULL,
    firmware VARCHAR(64) NULL,
    uptime_ms INT UNSIGNED NULL,
    rssi SMALLINT NULL,
    request_failures INT UNSIGNED NULL,
    pending_updates INT UNSIGNED NULL,
    poll_gap_ms INT UNSIGNED NULL,
    request_ms INT UNSIGNED NULL,
    setup_ms INT UNSIGNED NULL,
    http_ms INT UNSIGNED NULL,
    body_ms INT UNSIGNED NULL
  ) ENGINE=InnoDB`);
  const app = createApp();
  const server = app.listen(config.port, config.host, () => console.log(`TeaFlow for BESTBREW: http://${config.host}:${config.port}`));
  process.once('SIGINT', () => stop(server, app));
  process.once('SIGTERM', () => stop(server, app));
}

async function stop(server, app) {
  server.close(async () => {
    await app.locals.sessionStore.close();
    await pool.end();
    process.exit(0);
  });
}

start().catch(error => {
  console.error('TeaFlow startup failed:', error);
  process.exit(1);
});
