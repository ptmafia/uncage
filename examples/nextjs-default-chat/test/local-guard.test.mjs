// The hub proxy's Host / Origin allowlist (node --test; Node strips the types of the .ts file).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localGuard } from '../app/uncage/local-guard.ts';

const ok = (host, origin = null) => assert.equal(localGuard({ host, origin }, '3000'), null, `${host} ${origin}`);
const refused = (status, host, origin = null) => assert.equal(localGuard({ host, origin }, '3000')?.status, status, `${host} ${origin}`);

test('this app on 127.0.0.1 or localhost, with or without its own Origin, passes', () => {
  ok('127.0.0.1:3000');
  ok('localhost:3000');
  ok('LOCALHOST:3000');
  ok('127.0.0.1:3000', 'http://127.0.0.1:3000');
  ok('localhost:3000', 'http://localhost:3000');
  ok('127.0.0.1:3000', 'http://localhost:3000');
});

test('another Host (DNS rebinding, a LAN address, another port, none) is 421', () => {
  refused(421, 'attacker.example:3000', 'http://attacker.example:3000');
  refused(421, 'attacker.example:3000');
  refused(421, '192.168.1.20:3000');
  refused(421, '0.0.0.0:3000');
  refused(421, '127.0.0.1:4000');
  refused(421, '127.0.0.1');
  refused(421, 'localhost');
  refused(421, null);
  refused(421, '127.0.0.1.attacker.example:3000');
});

test('a foreign Origin is 403, even on the right Host', () => {
  refused(403, '127.0.0.1:3000', 'https://evil.example');
  refused(403, '127.0.0.1:3000', 'http://localhost:8080');
  refused(403, '127.0.0.1:3000', 'http://127.0.0.1:4000');
  refused(403, '127.0.0.1:3000', 'https://127.0.0.1:3000');
  refused(403, '127.0.0.1:3000', 'null');
  refused(403, 'localhost:3000', 'http://attacker.example:3000');
});

test('the port comes from the caller', () => {
  assert.equal(localGuard({ host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000' }, '4000'), null);
  assert.equal(localGuard({ host: '127.0.0.1:3000', origin: null }, '4000')?.status, 421);
});
