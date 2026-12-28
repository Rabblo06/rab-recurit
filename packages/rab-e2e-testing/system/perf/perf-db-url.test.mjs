// node --test packages/rab-e2e-testing/system/perf/perf-db-url.test.mjs  (#590 review L1)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loopbackPgConfig } from './perf-db-url.mjs';

test('a plain loopback URL passes, as explicit fields', () => {
  assert.deepEqual(loopbackPgConfig('postgres://admin:p%40ss@127.0.0.1:55432/crewflow?sslmode=disable'), {
    host: '127.0.0.1', port: 55432, user: 'admin', password: 'p@ss', database: 'crewflow', ssl: undefined,
  });
  assert.equal(loopbackPgConfig('postgresql://admin:x@[::1]/crewflow').host, '::1');
  assert.equal(loopbackPgConfig('postgres://admin:x@localhost/crewflow').port, 5432);
});

test('the ?host= / ?hostaddr= bypass is refused, before any connection', () => {
  for (const q of ['host=db.example.com', 'hostaddr=192.0.2.1', 'HOST=db.example.com', 'sslmode=disable&host=db.example.com', 'options=-c%20role%3Dx', 'port=6543', 'user=other']) {
    assert.throws(() => loopbackPgConfig(`postgres://admin:secret@127.0.0.1:5432/crewflow?${q}`), (e) => {
      assert.match(e.message, /^refusing: PERF_ADMIN_URL carries connection parameter/);
      assert.doesNotMatch(e.message, /secret|example\.com|192\.0\.2\.1/); // names the parameter, never a value
      return true;
    });
  }
});

test('a non-loopback authority, another scheme or no database is refused', () => {
  assert.throws(() => loopbackPgConfig('postgres://admin:x@db.example.com/crewflow'), /not a loopback host/);
  assert.throws(() => loopbackPgConfig('postgres://admin:x@127.0.0.2/crewflow'), /not a loopback host/);
  assert.throws(() => loopbackPgConfig('mysql://admin:x@127.0.0.1/crewflow'), /not a postgres/);
  assert.throws(() => loopbackPgConfig('postgres://admin:x@127.0.0.1/'), /no single database/);
  assert.throws(() => loopbackPgConfig('postgres://127.0.0.1/crewflow'), /no user/);
  assert.throws(() => loopbackPgConfig(''), /not a valid URL/);
  assert.throws(() => loopbackPgConfig(undefined), /not a valid URL/);
});

test('TLS comes only from the CA argument', () => {
  assert.deepEqual(loopbackPgConfig('postgres://a:b@127.0.0.1/db?sslmode=verify-full', { ca: 'PEM' }).ssl, { ca: 'PEM', rejectUnauthorized: true });
});
