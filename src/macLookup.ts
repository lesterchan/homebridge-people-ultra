import { execFile } from 'node:child_process';
import { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

export interface Subnet {
  address: number;
  prefix: number;
}

export interface ArpEntry {
  ip: string;
  mac: string;
}

interface InterfaceAddress {
  address: string;
  cidr: string | null;
  family: string;
  internal: boolean;
}

const IPV4_PATTERN = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const MAC_PATTERN = /\b[0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5}\b/i;
const CONNECT_TIMEOUT_MS = 1000;
const ARP_TIMEOUT_MS = 10_000;
const SWEEP_CONCURRENCY = 256;

const execFileAsync = promisify(execFile);

/** Lowercase, colon-separated and zero-padded, because macOS prints `0:1a:...` and Windows `00-1a-...`. */
export function normalizeMac(mac: string): string {
  return mac.toLowerCase().split(/[:-]/).map((octet) => octet.padStart(2, '0')).join(':');
}

export function ipToNumber(ip: string): number {
  return ip.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

function numberToIp(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

function networkOf(address: number, prefix: number): number {
  const size = 2 ** (32 - prefix);
  return Math.floor(address / size) * size;
}

/** Ignores link-local addresses, which unplugged ports assign to themselves and devices only use as a fallback. */
export function localSubnets(interfaces: Record<string, InterfaceAddress[] | undefined>): Subnet[] {
  return Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .filter(({ address, family, internal, cidr }) => family === 'IPv4' && !internal && cidr !== null && !address.startsWith('169.254.'))
    .map(({ address, cidr }) => ({ address: ipToNumber(address), prefix: Number(cidr!.split('/')[1]) }));
}

/**
 * Lists the host addresses to contact. Subnets larger than /22 (Docker bridges are /16) are
 * limited to the /24 around our own address so that a scan stays short.
 */
export function sweepAddresses(subnets: Subnet[]): string[] {
  const addresses = new Set<string>();
  for (const { address, prefix } of subnets) {
    const sweepPrefix = prefix < 22 ? 24 : prefix;
    const network = networkOf(address, sweepPrefix);
    const broadcast = network + 2 ** (32 - sweepPrefix) - 1;
    for (let host = network + 1; host < broadcast; host++) {
      if (host !== address) {
        addresses.add(numberToIp(host));
      }
    }
  }
  return [...addresses];
}

/** Parses `arp` output from macOS, Linux (net-tools and BusyBox) and Windows. Unresolved rows have no MAC. */
export function parseArpTable(output: string): ArpEntry[] {
  return output.split(/\r?\n/).flatMap((row) => {
    const ip = IPV4_PATTERN.exec(row)?.[0];
    const mac = MAC_PATTERN.exec(row)?.[0];
    return ip && mac ? [{ ip, mac: normalizeMac(mac) }] : [];
  });
}

/** Skips entries outside our subnets, as a device can also be listed under an unreachable 169.254.x.x address. */
export function findIp(entries: ArpEntry[], mac: string, subnets: Subnet[]): string | undefined {
  const wanted = normalizeMac(mac);
  return entries.find((entry) => entry.mac === wanted && subnets.some(
    ({ address, prefix }) => networkOf(ipToNumber(entry.ip), prefix) === networkOf(address, prefix),
  ))?.ip;
}

/** The connection result is irrelevant: trying to connect makes the OS resolve the address into its ARP table. */
function touch(ip: string): Promise<void> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const done = () => {
      socket.destroy();
      resolve();
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, done);
    socket.once('error', done);
    socket.connect(80, ip, done);
  });
}

async function scan(): Promise<{ entries: ArpEntry[]; subnets: Subnet[] }> {
  const subnets = localSubnets(networkInterfaces());
  const addresses = sweepAddresses(subnets);
  for (let start = 0; start < addresses.length; start += SWEEP_CONCURRENCY) {
    await Promise.all(addresses.slice(start, start + SWEEP_CONCURRENCY).map(touch));
  }

  const { stdout } = await execFileAsync('arp', [process.platform === 'win32' ? '-a' : '-an'], { timeout: ARP_TIMEOUT_MS });
  return { entries: parseArpTable(stdout), subnets };
}

let pendingScan: ReturnType<typeof scan> | undefined;

/** Finds the local IP address of a MAC address. Concurrent lookups share one scan. */
export async function findIpByMac(mac: string): Promise<string | undefined> {
  pendingScan ??= scan().finally(() => {
    pendingScan = undefined;
  });
  const { entries, subnets } = await pendingScan;
  return findIp(entries, mac, subnets);
}
