import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';

await pool.query('SELECT 1');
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
const app = createApp();
const server = app.listen(config.port, config.host, () => console.log(`TeaFlow for BESTBREW: http://${config.host}:${config.port}`));
async function stop() {
  server.close(async () => { await app.locals.sessionStore.close(); await pool.end(); process.exit(0); });
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
