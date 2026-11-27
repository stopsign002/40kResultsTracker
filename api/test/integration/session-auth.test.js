// Session trust boundary (issue #23).
//
// The session cookie proves who signed in and nothing else: requireAuth and
// requireAdmin re-read role and is_active from `users` on every request, so a
// deactivation or a demotion applies at once instead of after the 30-day
// cookie runs out. And every sign-in gets a fresh session id, so a cookie
// planted before login (session fixation) never becomes an authenticated one.
//
// Everything here is created through the harness, so cleanup() can find it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, PASSWORD, pool, createUser, login, cleanup, closePool } from './_harness.js';

before(async () => { await cleanup(); });
after(async () => { await cleanup(); await closePool(); });

const setActive = (id, on) => pool.query('UPDATE users SET is_active = $1 WHERE id = $2', [on, id]);
const setRole = (id, role) => pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, id]);

test('deactivating a user locks out their live session at once', async () => {
  const u = await createUser({ label: 'sess_deact' });
  const c = await login(u);
  assert.equal((await c.patch('/auth/me', {})).status, 200);
  await setActive(u.id, false);
  assert.equal((await c.patch('/auth/me', {})).status, 401, 'gated write still allowed');
  assert.equal((await c.get('/auth/me')).status, 401, '/auth/me still reports signed in');
  await setActive(u.id, true);
  assert.equal((await c.patch('/auth/me', {})).status, 200, 'reactivation should restore access');
});

test('demoting an admin removes admin access from their live session', async () => {
  const u = await createUser({ label: 'sess_demote', role: 'admin' });
  const c = await login(u);
  assert.equal((await c.get('/admin/users')).status, 200);
  await setRole(u.id, 'user');
  assert.equal((await c.get('/admin/users')).status, 403, 'demoted admin still reaches /admin');
  assert.equal((await c.get('/auth/me')).data.role, 'user');
});

test('promoting a user grants admin without a re-login', async () => {
  const u = await createUser({ label: 'sess_promote' });
  const c = await login(u);
  assert.equal((await c.get('/admin/users')).status, 403);
  await setRole(u.id, 'admin');
  assert.equal((await c.get('/admin/users')).status, 200);
});

test('login issues a new session id and kills the one it was sent with', async () => {
  const u = await createUser({ label: 'sess_fix' });
  const headers = (cookie) => ({
    'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https',
    'X-Forwarded-For': '10.250.0.1', ...(cookie ? { Cookie: cookie } : {}),
  });
  const signIn = async (cookie) => {
    const res = await fetch(`${BASE}/auth/login`, {
      method: 'POST', headers: headers(cookie),
      body: JSON.stringify({ username: u.username, password: PASSWORD }),
    });
    await res.text(); // the last body byte gates the session write (see _harness.js login())
    assert.equal(res.status, 200);
    return (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  };
  const first = await signIn(null);
  assert.ok(first);
  const second = await signIn(first);
  assert.ok(second, 'second login set no cookie');
  assert.notEqual(second, first, 'session id was not regenerated on login');
  const me = (cookie) => fetch(`${BASE}/auth/me`, { headers: headers(cookie) }).then((r) => r.status);
  assert.equal(await me(first), 401, 'pre-login session id still authenticates');
  assert.equal(await me(second), 200);
});
