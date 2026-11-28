import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hex } from '@scure/base';

/**
 * Pearlet PIN with an optional decoy PIN. The PIN opens every wallet; the
 * decoy PIN opens only the wallets marked as decoy, and the others stay
 * hidden. Pearlet still asks for device authentication to send or to show a
 * recovery phrase.
 */
export type LockMode = 'full' | 'decoy';

export type LockNetwork = 'mainnet' | 'testnet2';

export type LockConfig = {
  version: 1;
  salt: string;
  iterations: number;
  pin: string;
  decoy: string | null;
  /** Wallet ids the decoy PIN opens, per network. */
  decoyWallets: Record<LockNetwork, string[]>;
  /** Wrong PINs in a row, and the time before the next attempt is allowed. */
  failures: number;
  retryAt: number;
};

export const pinLength = 6;
// A 6-digit PIN is protected by the keychain and the wrong-PIN delays, not by hashing cost:
// JavaScript PBKDF2 is slow on phones, so keep unlocking quick.
export const pinIterations = 1_000;
const freeAttempts = 5;
const walletIdPattern = /^[a-z0-9]{1,24}$/;

export function isValidPin(pin: string): boolean {
  return new RegExp(`^[0-9]{${pinLength}}$`).test(pin);
}

/** A PIN anyone would guess first. */
export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;
  const ascending = '01234567890';
  const descending = '09876543210';
  return ascending.includes(pin) || descending.includes(pin);
}

export async function hashPin(pin: string, salt: string, iterations = pinIterations): Promise<string> {
  if (!isValidPin(pin)) throw new Error('Enter ' + pinLength + ' digits.');
  const key = await pbkdf2Async(sha256, pin, hex.decode(salt), { c: iterations, dkLen: 32 });
  return hex.encode(key);
}

function sameHash(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

/** Which mode a PIN opens, or null when it is wrong. */
export async function matchPin(config: LockConfig, pin: string): Promise<LockMode | null> {
  if (!isValidPin(pin)) return null;
  const hash = await hashPin(pin, config.salt, config.iterations);
  // Compare against both so the time taken does not tell them apart.
  const full = sameHash(hash, config.pin);
  const decoy = config.decoy !== null && sameHash(hash, config.decoy);
  return full ? 'full' : decoy ? 'decoy' : null;
}

/** Wait before the next attempt: none for the first five, then 30 s doubling up to an hour. */
export function retryDelayMs(failures: number): number {
  if (failures < freeAttempts) return 0;
  return Math.min(60 * 60_000, 30_000 * 2 ** (failures - freeAttempts));
}

export async function createLockConfig(pin: string, salt: Uint8Array): Promise<LockConfig> {
  if (salt.length !== 16) throw new Error('Could not create the PIN.');
  const saltHex = hex.encode(salt);
  return {
    version: 1,
    salt: saltHex,
    iterations: pinIterations,
    pin: await hashPin(pin, saltHex),
    decoy: null,
    decoyWallets: { mainnet: [], testnet2: [] },
    failures: 0,
    retryAt: 0,
  };
}

export function parseLockConfig(raw: string | null): LockConfig | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<LockConfig> | null;
    const hash = /^[0-9a-f]{64}$/;
    if (!value || value.version !== 1 || typeof value.salt !== 'string' || !/^[0-9a-f]{32}$/.test(value.salt)
      || typeof value.pin !== 'string' || !hash.test(value.pin)
      || (value.decoy !== null && (typeof value.decoy !== 'string' || !hash.test(value.decoy)))
      || !Number.isSafeInteger(value.iterations) || (value.iterations ?? 0) < 1000) {
      return null;
    }
    const ids = (list: unknown) => Array.isArray(list)
      ? [...new Set(list.filter((id): id is string => typeof id === 'string' && walletIdPattern.test(id)))].slice(0, 20)
      : [];
    return {
      version: 1,
      salt: value.salt,
      iterations: value.iterations as number,
      pin: value.pin,
      decoy: value.decoy ?? null,
      decoyWallets: { mainnet: ids(value.decoyWallets?.mainnet), testnet2: ids(value.decoyWallets?.testnet2) },
      failures: Number.isSafeInteger(value.failures) && (value.failures ?? 0) >= 0 ? value.failures as number : 0,
      retryAt: Number.isSafeInteger(value.retryAt) && (value.retryAt ?? 0) >= 0 ? value.retryAt as number : 0,
    };
  } catch {
    return null;
  }
}

/** The wallets a mode may see: all of them, or only the decoy ones. */
export function visibleWallets<T extends { id: string }>(list: readonly T[], mode: LockMode, decoyIds: readonly string[]): T[] {
  return mode === 'full' ? [...list] : list.filter(entry => decoyIds.includes(entry.id));
}
