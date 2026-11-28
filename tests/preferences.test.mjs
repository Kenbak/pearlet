import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultPreferences, parsePreferences, relockAfterMs, shouldRelock } from '../src/preferences-core.ts';

test('reads saved preferences and falls back for missing, corrupt or wrong-typed values', () => {
  assert.deepEqual(parsePreferences(null), defaultPreferences);
  assert.deepEqual(parsePreferences('not json'), defaultPreferences);
  assert.deepEqual(parsePreferences('null'), defaultPreferences);
  assert.deepEqual(
    parsePreferences(JSON.stringify({ appLock: true, hideBalance: 'yes', haptics: false, extra: true })),
    { ...defaultPreferences, appLock: true, haptics: false },
  );
});

test('re-locks only when enabled and after the background grace period', () => {
  assert.equal(shouldRelock(false, 0, relockAfterMs * 10), false);
  assert.equal(shouldRelock(true, null, relockAfterMs * 10), false);
  assert.equal(shouldRelock(true, 1_000, 1_000 + relockAfterMs - 1), false);
  assert.equal(shouldRelock(true, 1_000, 1_000 + relockAfterMs), true);
});

test('the Pearlet PIN opens everything, the decoy PIN only decoy wallets, and wrong PINs back off', async () => {
  const { createLockConfig, hashPin, isValidPin, isWeakPin, matchPin, parseLockConfig, retryDelayMs, visibleWallets } = await import('../src/lock-core.ts');
  const config = await createLockConfig('482915', new Uint8Array(16).fill(3));
  const withDecoy = { ...config, decoy: await hashPin('730264', config.salt, config.iterations) };
  assert.equal(await matchPin(withDecoy, '482915'), 'full');
  assert.equal(await matchPin(withDecoy, '730264'), 'decoy');
  assert.equal(await matchPin(withDecoy, '000001'), null);
  assert.equal(await matchPin(config, '730264'), null);
  assert.equal(await matchPin(withDecoy, '12345'), null);
  assert.equal(isValidPin('12345a'), false);
  assert.ok(isWeakPin('123456') && isWeakPin('999999') && isWeakPin('654321'));
  assert.equal(isWeakPin('482915'), false);

  assert.deepEqual([4, 5, 6, 30].map(retryDelayMs), [0, 30_000, 60_000, 3_600_000]);

  const stored = parseLockConfig(JSON.stringify({ ...withDecoy, decoyWallets: { mainnet: ['main', 'BAD', 'abc'], testnet2: 'x' } }));
  assert.deepEqual(stored.decoyWallets, { mainnet: ['main', 'abc'], testnet2: [] });
  assert.equal(parseLockConfig('{"version":1}'), null);
  assert.equal(parseLockConfig('not json'), null);

  const list = [{ id: 'main', name: 'Main' }, { id: 'abc', name: 'Spending' }];
  assert.deepEqual(visibleWallets(list, 'full', ['abc']).map(entry => entry.id), ['main', 'abc']);
  assert.deepEqual(visibleWallets(list, 'decoy', ['abc']).map(entry => entry.id), ['abc']);
  assert.deepEqual(visibleWallets(list, 'decoy', []), []);
});
