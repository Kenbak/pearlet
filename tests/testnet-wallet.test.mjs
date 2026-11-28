import assert from 'node:assert/strict';
import test from 'node:test';

import { broadcastTestnetTransaction } from '../src/pearl-indexer.ts';
import { estimatePaymentVsize } from '../src/pearl-keys.ts';
import { createMnemonic, openPearlWallet } from '../src/pearl-keys.ts';
import { changeTarget, formatPrl, parseSendAmount, selectPayment, selectSendAll } from '../src/testnet-wallet.ts';
import { supportTipGrains } from '../src/support.ts';

test('converts decimal PRL to exact grains and rejects dust or excess precision', () => {
  assert.equal(parseSendAmount('.01234567'), 1_234_567);
  assert.equal(parseSendAmount('0.00000333'), 333);
  assert.equal(formatPrl(100_000_001, 2), '1.00000001');
  assert.throws(() => parseSendAmount('0.00000332'), /at least/);
  assert.throws(() => parseSendAmount('1.000000001'), /up to 8/);
  assert.throws(() => parseSendAmount('1e-4'), /up to 8/);
  assert.throws(() => parseSendAmount('1000000000'), /too large/);
});

test('coin selection includes the vsize fee and amounts below the change dust threshold', () => {
  const rate = 6;
  const noChangeFee = estimatePaymentVsize(1, false) * rate;
  const withChangeFee = estimatePaymentVsize(1, true) * rate;

  assert.equal(selectPayment([10_000 + noChangeFee - 1], 10_000, rate), null);
  assert.deepEqual(selectPayment([10_000 + noChangeFee], 10_000, rate),
    { count: 1, feeGrains: noChangeFee, changeGrains: 0 });
  assert.deepEqual(selectPayment([10_000 + withChangeFee + 332], 10_000, rate),
    { count: 1, feeGrains: withChangeFee + 332, changeGrains: 0 });
  assert.deepEqual(selectPayment([10_000 + withChangeFee + 333], 10_000, rate),
    { count: 1, feeGrains: withChangeFee, changeGrains: 333 });
  assert.equal(selectPayment([7_500, 7_500], 10_000, rate).count, 2);
  assert.throws(() => selectPayment([20_000], 10_000, Number.MAX_SAFE_INTEGER), /fee rate/);
});

test('send everything takes the fee and tip out of the amount and leaves no change', () => {
  const rate = 6;
  const fee = estimatePaymentVsize(2, false) * rate;
  assert.deepEqual(selectSendAll([60_000_000, 40_000_000], rate, 'mainnet'),
    { count: 2, amountGrains: 100_000_000 - fee, tipGrains: 0, feeGrains: fee });

  const tipped = selectSendAll([100_000_000], rate, 'mainnet', true);
  const tipFee = estimatePaymentVsize(1, false, 1) * rate;
  assert.equal(tipped.tipGrains, supportTipGrains(tipped.amountGrains));
  assert.equal(tipped.amountGrains + tipped.tipGrains + tipped.feeGrains, 100_000_000);
  assert.ok(tipped.feeGrains >= tipFee && tipped.feeGrains < tipFee + 3);
  assert.ok(tipped.amountGrains + 1 + supportTipGrains(tipped.amountGrains + 1) > 100_000_000 - tipFee);

  // Too small to tip: everything goes to the recipient without a tip output.
  const small = selectSendAll([20_000], rate, 'mainnet', true);
  assert.equal(small.tipGrains, 0);
  assert.equal(small.amountGrains, 20_000 - estimatePaymentVsize(1, false) * rate);
  assert.equal(selectSendAll([estimatePaymentVsize(1, false) * rate + 332], rate), null);
  assert.equal(selectSendAll([], rate), null);
});

const origin = 'https://blockbook.testnet2.pearlnetwork.net/api/v2';
const txid = 'ab'.repeat(32);
const status = {
  blockbook: { coin: 'Pearl Testnet2', decimals: 8, bestHeight: 153000, inSync: true, inSyncMempool: true },
  backend: { chain: 'testnet2' },
};

test('the relay requires a verified Testnet2 endpoint before posting bytes', async context => {
  const request = context.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, origin);
    return Response.json({ ...status, backend: { chain: 'mainnet' } });
  });
  await assert.rejects(broadcastTestnetTransaction('baba', txid), /Testnet2/);
  assert.equal(request.mock.callCount(), 1);
});

test('a disconnected relay and an absent tx never trigger a second POST', async context => {
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(options.method + ' ' + url);
    if (url === origin) return Response.json(status);
    if (options.method === 'POST') throw new TypeError('Network interrupted');
    return Response.json({ error: "Transaction '" + txid + "' not found" }, { status: 400 });
  });
  assert.equal((await broadcastTestnetTransaction('baba', txid)).status, 'unknown');
  assert.deepEqual(calls, ['GET ' + origin, 'POST ' + origin + '/sendtx/', 'GET ' + origin + '/tx/' + txid]);
});

test('change goes to the address after the newest one issued', () => {
  const wallet = openPearlWallet(createMnemonic(new Uint8Array(16).fill(3)), 'testnet2');
  try {
    const identity = { network: 'testnet2', address: wallet.address(), scriptHex: wallet.scriptHex(), watchKey: wallet.watchKey() };
    assert.deepEqual(changeTarget(identity), { index: 2, address: wallet.address(0, 2) });
    assert.deepEqual(changeTarget({ ...identity, receiveIndex: 7 }), { index: 8, address: wallet.address(0, 8) });
    // An older profile without a watch key cannot derive addresses.
    assert.deepEqual(changeTarget({ ...identity, watchKey: undefined, receiveIndex: 0 }), { index: 0, address: wallet.address() });
  } finally {
    wallet.close();
  }
});

test('a speed-up pays a strictly higher rate and covers its own relay fee on top of the old fee', async () => {
  const { replacementFee, selectReplacement } = await import('../src/testnet-wallet.ts');
  const vsize = estimatePaymentVsize(1, true);
  // Rate target far above the old fee: the target wins.
  assert.equal(replacementFee(vsize, 20, 154, vsize), 20 * vsize);
  // Rate target at the old rate: needs old fee plus 1 grain per vbyte.
  assert.equal(replacementFee(vsize, 1, vsize, vsize), 2 * vsize);
  // Integer per-kvB comparison must end strictly higher.
  const fee = replacementFee(150, 1, 1000, 100);
  assert.ok(Math.floor(fee * 1000 / 150) > Math.floor(1000 * 1000 / 100));
  assert.ok(fee >= 1000 + 150);

  // Change absorbs the higher fee: the same single input, smaller change.
  const oldFee = vsize;
  const change = selectReplacement([1_000_000], 1, 500_000, 5, oldFee, vsize);
  assert.deepEqual(change, { count: 1, feeGrains: 5 * vsize, changeGrains: 1_000_000 - 500_000 - 5 * vsize });

  // No room in the original input: add the next one.
  const tight = 500_000 + estimatePaymentVsize(1, false);
  const more = selectReplacement([tight, 100_000], 1, 500_000, 5, estimatePaymentVsize(1, false), estimatePaymentVsize(1, false));
  assert.equal(more.count, 2);
  assert.equal(more.changeGrains, tight + 100_000 - 500_000 - more.feeGrains);

  // Nothing else to add: no replacement.
  assert.equal(selectReplacement([tight], 1, 500_000, 5, estimatePaymentVsize(1, false), estimatePaymentVsize(1, false)), null);
});

test('mining earnings count every payout by block time, with a daily average over what the history covers', async () => {
  const { summarizePayouts } = await import('../src/pearls.ts');
  const now = 1_800_000_000;
  const hour = 3600;
  const payout = (txid, amountGrains, ago) => ({ txid, amountGrains, blockTime: ago === null ? null : now - ago, confirmations: ago === null ? 0 : 5 });
  const twoDays = summarizePayouts([
    payout('a', 100, 2 * hour),
    payout('b', 300, 30 * hour),
    payout('c', 50, null),
  ], now);
  assert.equal(twoDays.last24hGrains, 100);
  assert.equal(twoDays.last24hCount, 1);
  assert.equal(twoDays.last7dGrains, 400);
  assert.equal(twoDays.averageDays, 2);
  assert.equal(twoDays.dailyAverageGrains, 200);
  assert.deepEqual(twoDays.recent.map(item => item.txid), ['c', 'a', 'b']);

  // An older payout means the whole week is covered.
  const week = summarizePayouts([payout('a', 700, hour), payout('old', 999, 9 * 24 * hour)], now);
  assert.equal(week.averageDays, 7);
  assert.equal(week.dailyAverageGrains, 100);
  assert.equal(summarizePayouts([], now).dailyAverageGrains, 0);
});
