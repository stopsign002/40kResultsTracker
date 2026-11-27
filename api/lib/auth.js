// @ts-check
import bcrypt from 'bcrypt';
import { pool } from './db.js';

const SALT_ROUNDS = 12;

/** @param {string} plain @returns {Promise<string>} */
export async function hashPassword(plain) {
  return bcrypt.hash(plain, SALT_ROUNDS);
}

/** @param {string} plain @param {string} hash @returns {Promise<boolean>} */
export async function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

export async function ensureBootstrapAdmin() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.warn('No users exist and ADMIN_PASSWORD not set — skipping bootstrap admin.');
    return;
  }
  const hash = await hashPassword(password);
  await pool.query(
    `INSERT INTO users (username, display_name, password_hash, role, is_active)
     VALUES ($1, $1, $2, 'admin', TRUE)`,
    [username, hash]
  );
  console.log(`Bootstrapped admin user "${username}".`);
}

// The session only proves WHO signed in. Role and is_active are re-read from
// `users` on every gated request, so deactivating or demoting someone applies
// on their next request rather than when their 30-day cookie expires. The
// fresh role is written back to req.session.role because route handlers
// (images.js, drafts.js) check it directly.
async function currentUser(req) {
  const { rows } = await pool.query(
    'SELECT role, is_active FROM users WHERE id = $1', [req.session.userId]);
  const u = rows[0];
  if (!u || !u.is_active) return null;
  if (req.session.role !== u.role) req.session.role = u.role;
  return u;
}

export async function requireAuth(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ error: 'unauthorized' });
  try {
    if (!(await currentUser(req))) return res.status(401).json({ error: 'unauthorized' });
  } catch (err) {
    return next(err);
  }
  next();
}

export async function requireAdmin(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ error: 'unauthorized' });
  let u;
  try {
    u = await currentUser(req);
  } catch (err) {
    return next(err);
  }
  if (!u) return res.status(401).json({ error: 'unauthorized' });
  if (u.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
  next();
}
