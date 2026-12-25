'use strict'
/* eslint-disable @typescript-eslint/no-require-imports */
// node --test web/tests/  — LAN guard: address classification and config validation.
process.env.SYSDECK_LAN_GUARD_NO_INSTALL = '1'
const test = require('node:test')
const assert = require('node:assert')
const g = require('../lan-guard.cjs')

test('default list accepts only private, loopback, link-local and ULA peers', () => {
  const { list } = g.allowList('')
  for (const a of ['127.0.0.1', '192.168.4.20', '10.1.2.3', '172.31.0.1', '169.254.3.3', '::1', 'fe80::1%eth0', 'fd00::5', '::ffff:192.168.1.9']) {
    assert.ok(g.isAllowed(list, a), a)
  }
  for (const a of ['8.8.8.8', '172.32.0.1', '11.0.0.1', '100.64.0.1', '2001:db8::1', '::ffff:8.8.8.8', '', null, 'garbage']) {
    assert.ok(!g.isAllowed(list, a), String(a))
  }
})

test('a narrower SYSDECK_ALLOW_NETS narrows the list', () => {
  const { list } = g.allowList('192.168.1.0/24, fd12::/16')
  assert.ok(g.isAllowed(list, '192.168.1.77'))
  assert.ok(g.isAllowed(list, 'fd12::9'))
  assert.ok(!g.isAllowed(list, '192.168.2.1'))
  assert.ok(!g.isAllowed(list, '127.0.0.1'))
})

test('public or malformed entries are refused', () => {
  for (const bad of ['0.0.0.0/0', '10.0.0.0/7', '8.8.8.8', '192.168.0.0/15', '::/0', 'fc00::/6', '1.2.3.4/33', 'abc', '192.168.1.0/24/1', '192.168.1.0/x']) {
    assert.throws(() => g.allowList(bad), undefined, bad)
  }
  assert.equal(g.lastAddress(g.parseCidr('10.0.0.0/7')), '11.255.255.255')
  assert.equal(g.lastAddress(g.parseCidr('fd00::/8')), 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
})
