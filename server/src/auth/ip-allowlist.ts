import { BlockList, isIP } from 'node:net';
import { deleteSetting, getSetting, setSetting, type Db } from '../db/index.ts';

/**
 * Optional restriction of the panel to known addresses. An empty list means no
 * restriction. The list is read from the database on every check, so a change made
 * with the `openvps allow-ip` command applies to the running panel at once.
 */
const KEY = 'security.ip_allowlist';
export const MAX_ENTRIES = 50;

export class AllowlistError extends Error {}

const family = (ip: string): 'ipv4' | 'ipv6' => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');

export const stripMapped = (ip: string): string => ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');

/** Validates "203.0.113.7" or "203.0.113.0/24" (IPv4 or IPv6) and returns it in a tidy form. */
export function normaliseEntry(input: string): string {
  const text = input.trim().toLowerCase();
  const slash = text.indexOf('/');
  const address = stripMapped(slash < 0 ? text : text.slice(0, slash));
  const version = isIP(address);
  if (!version || address.includes('%')) throw new AllowlistError(`"${input.trim()}" is not an IP address or range.`);
  if (slash < 0) return address;
  const bits = text.slice(slash + 1);
  const max = version === 4 ? 32 : 128;
  if (!/^\d{1,3}$/.test(bits) || Number(bits) < 1 || Number(bits) > max) {
    throw new AllowlistError(`"${input.trim()}" has an invalid prefix length (use 1 to ${max}).`);
  }
  return Number(bits) === max ? address : `${address}/${Number(bits)}`;
}

export function normaliseEntries(input: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string' || item.length > 64) throw new AllowlistError('Each entry must be an IP address or range.');
    if (item.trim()) out.add(normaliseEntry(item));
  }
  if (out.size > MAX_ENTRIES) throw new AllowlistError(`At most ${MAX_ENTRIES} entries are allowed.`);
  return [...out];
}

function compile(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, bits] = entry.split('/') as [string, string?];
    if (bits === undefined) list.addAddress(address, family(address));
    else list.addSubnet(address, Number(bits), family(address));
  }
  return list;
}

export function matches(entries: readonly string[], ip: string): boolean {
  const address = stripMapped(ip);
  return isIP(address) !== 0 && compile(entries).check(address, family(address));
}

export class IpAllowlist {
  private readonly db: Db;
  private cache: { raw: string; entries: string[]; list: BlockList } | null = null;

  constructor(db: Db) {
    this.db = db;
  }

  entries(): string[] {
    return [...this.load().entries];
  }

  /** True when there is no restriction, or the address is on the list. */
  allows(ip: string): boolean {
    const { entries, list } = this.load();
    if (entries.length === 0) return true;
    const address = stripMapped(ip);
    return isIP(address) !== 0 && list.check(address, family(address));
  }

  set(entries: readonly string[]): void {
    if (entries.length === 0) deleteSetting(this.db, KEY);
    else setSetting(this.db, KEY, JSON.stringify(entries));
  }

  private load(): { entries: string[]; list: BlockList } {
    const raw = getSetting(this.db, KEY) ?? '[]';
    if (this.cache?.raw !== raw) {
      // A damaged value must not silently open the panel: this throws, and the request fails.
      const entries = normaliseEntries(JSON.parse(raw) as unknown[]);
      this.cache = { raw, entries, list: compile(entries) };
    }
    return this.cache;
  }
}
