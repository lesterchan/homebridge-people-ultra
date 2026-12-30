import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findIp, ipToNumber, localSubnets, normalizeMac, parseArpTable, sweepAddresses } from '../src/macLookup.js';

const subnet = (address: string, prefix: number) => ({ address: ipToNumber(address), prefix });

test('normalizeMac pads, lowercases and unifies separators', () => {
  assert.equal(normalizeMac('0:1A:2b:3:4:F'), '00:1a:2b:03:04:0f');
  assert.equal(normalizeMac('00-1A-2B-03-04-0F'), '00:1a:2b:03:04:0f');
});

test('parseArpTable reads macOS output and skips incomplete rows', () => {
  assert.deepEqual(parseArpTable([
    '? (192.168.1.1) at 0:1a:2b:3:4:f on en0 ifscope [ethernet]',
    '? (192.168.1.7) at (incomplete) on en0 ifscope [ethernet]',
    '',
  ].join('\n')), [{ ip: '192.168.1.1', mac: '00:1a:2b:03:04:0f' }]);
});

test('parseArpTable reads Linux net-tools and BusyBox output', () => {
  assert.deepEqual(parseArpTable([
    '? (192.168.1.1) at 00:1a:2b:03:04:0f [ether] on eth0',
    '? (192.168.1.2) at 00:1a:2b:03:04:10 [ether]  on eth0',
    '? (192.168.1.7) at <incomplete> on eth0',
  ].join('\n')), [
    { ip: '192.168.1.1', mac: '00:1a:2b:03:04:0f' },
    { ip: '192.168.1.2', mac: '00:1a:2b:03:04:10' },
  ]);
});

test('parseArpTable reads Windows output and skips headers', () => {
  assert.deepEqual(parseArpTable([
    '',
    'Interface: 192.168.1.54 --- 0x5',
    '  Internet Address      Physical Address      Type',
    '  192.168.1.1           00-1a-2b-03-04-0f     dynamic',
  ].join('\r\n')), [{ ip: '192.168.1.1', mac: '00:1a:2b:03:04:0f' }]);
});

test('localSubnets keeps only external IPv4 addresses that are not link-local', () => {
  assert.deepEqual(localSubnets({
    lo: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', family: 'IPv4', internal: true }],
    en0: [
      { address: 'fe80::1', cidr: 'fe80::1/64', family: 'IPv6', internal: false },
      { address: '192.168.1.54', cidr: '192.168.1.54/24', family: 'IPv4', internal: false },
    ],
    eth1: [{ address: '169.254.89.7', cidr: '169.254.89.7/16', family: 'IPv4', internal: false }],
    gone: undefined,
  }), [subnet('192.168.1.54', 24)]);
});

test('sweepAddresses covers the first and last host but not itself', () => {
  const addresses = sweepAddresses([subnet('192.168.1.54', 24)]);
  assert.equal(addresses.length, 253);
  assert.equal(addresses[0], '192.168.1.1');
  assert.equal(addresses.at(-1), '192.168.1.254');
  assert.ok(!addresses.includes('192.168.1.54'));
});

test('sweepAddresses covers a whole /22 but limits larger subnets to our /24', () => {
  assert.equal(sweepAddresses([subnet('10.0.1.5', 22)]).length, 1021);
  const large = sweepAddresses([subnet('172.17.3.1', 16)]);
  assert.equal(large.length, 253);
  assert.ok(large.every((ip) => ip.startsWith('172.17.3.')));
});

test('sweepAddresses has nothing to contact on point-to-point links and removes duplicates', () => {
  assert.deepEqual(sweepAddresses([subnet('10.8.0.2', 32), subnet('10.8.0.2', 31)]), []);
  assert.equal(new Set(sweepAddresses([subnet('10.0.0.2', 24), subnet('10.0.0.3', 24)])).size, 254);
});

test('findIp matches any MAC notation and ignores addresses outside our subnets', () => {
  const entries = [
    { ip: '169.254.10.20', mac: '00:1a:2b:03:04:0f' },
    { ip: '192.168.1.20', mac: '00:1a:2b:03:04:0f' },
  ];
  const subnets = [subnet('192.168.1.54', 24)];
  assert.equal(findIp(entries, '00-1A-2B-03-04-0F', subnets), '192.168.1.20');
  assert.equal(findIp(entries, '00:1a:2b:03:04:10', subnets), undefined);
});

test('findIp accepts any address in a large subnet, not only the part we contact', () => {
  const entries = [{ ip: '10.0.200.9', mac: '00:1a:2b:03:04:0f' }];
  assert.equal(findIp(entries, '00:1a:2b:03:04:0f', [subnet('10.0.1.5', 16)]), '10.0.200.9');
});
