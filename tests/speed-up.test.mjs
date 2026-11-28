import assert from 'node:assert/strict';
import test from 'node:test';

import { hex } from '@scure/base';
import { Transaction } from '@scure/btc-signer/transaction.js';

import { estimatePaymentVsize, openPearlWallet } from '../src/pearl-keys.ts';
import { pearlNetworks } from '../src/pearl-network.ts';
import { prepareSpeedUp } from '../src/testnet-wallet.ts';
import { deriveWalletIdentity } from '../src/wallet-backup.ts';

// Public BIP-39 test phrase; Testnet2 only.
const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const recipient = 'tprl1p90h6z3p36n9hrzy7580h5l429uwchyg8uc9sz4jwzhdtuhqdl5eql4fqfa';
const explorer = pearlNetworks.testnet2.explorer + '/api/v2';

function funding(scriptHex, amountGrains, seed) {
  const transaction = new Transaction({ version: 1 });
  transaction.addInput({ txid: seed.repeat(64), index: 0 });
  transaction.addOutput({ amount: BigInt(amountGrains), script: hex.decode(scriptHex) });
  return { txid: transaction.id, hex: transaction.hex, vout: 0, amountGrains, scriptHex };
}

function blockbookTx(raw, confirmations) {
  const transaction = Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true });
  return {
    txid: transaction.id,
    hex: raw,
    confirmations,
    vin: [{ n: 0 }],
    vout: Array.from({ length: transaction.outputsLength }, (_, n) => {
      const output = transaction.getOutput(n);
      return { n, value: String(output.amount), hex: hex.encode(output.script), addresses: [] };
    }),
  };
}

/** Serve a tiny Blockbook: chain status, fee estimate, transactions and UTXOs. */
function mockIndexer({ transactions, utxos, feePerKvB }) {
  const previous = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = String(url).slice(explorer.length);
    let body;
    if (path === '') {
      body = { blockbook: { coin: 'Pearl Testnet2', decimals: 8, bestHeight: 1000, inSync: true, inSyncMempool: true }, backend: { chain: 'testnet2' } };
    } else if (path.startsWith('/estimatefee/')) {
      body = { result: feePerKvB };
    } else if (path.startsWith('/tx/')) {
      body = transactions.get(path.slice(4));
    } else if (path.startsWith('/utxo/')) {
      body = utxos.get(path.slice(6).split('?')[0]) ?? [];
    }
    return { ok: Boolean(body), status: body ? 200 : 404, url: String(url), json: async () => body ?? { error: path.startsWith('/tx/') ? `Transaction '${path.slice(4)}' not found` : 'not found' } };
  };
  return () => {
    globalThis.fetch = previous;
  };
}

function setup({ amount, extra = 0, signal = true }) {
  const wallet = openPearlWallet(mnemonic, 'testnet2');
  const identity = { ...deriveWalletIdentity(mnemonic, 'testnet2'), receiveIndex: 3 };
  const first = funding(wallet.scriptHex(), 600_000, 'a');
  const spare = funding(wallet.scriptHex(), extra || 1, 'b');
  const oldFee = estimatePaymentVsize(1, true) * 2;
  let pendingHex;
  if (signal) {
    pendingHex = wallet.signPayment({
      inputs: [{ ...first, rawTxHex: first.hex }],
      recipient,
      amountGrains: amount,
      changeGrains: 600_000 - amount - oldFee,
      feeGrains: oldFee,
      changeIndex: 3,
      entropy: new Uint8Array(32).fill(9),
    }).hex;
  } else {
    // An older Pearlet transfer that does not signal Replace-By-Fee.
    const old = new Transaction({ version: 1 });
    old.addInput({ txid: first.txid, index: 0, sequence: 0xffffffff });
    old.addOutput({ amount: BigInt(amount), script: hex.decode(wallet.scriptHex(0, 3)) });
    pendingHex = old.hex;
  }
  const pending = blockbookTx(pendingHex, 0);
  const transactions = new Map([
    [pending.txid, pending],
    [first.txid, blockbookTx(first.hex, 10)],
    [spare.txid, blockbookTx(spare.hex, 10)],
  ]);
  const utxos = new Map(extra ? [[identity.address, [
    { txid: spare.txid, vout: 0, value: String(extra), height: 900, confirmations: 10 },
  ]]] : []);
  wallet.close();
  return { identity, pending, first, spare, oldFee, transactions, utxos };
}

test('speeding up keeps the recipient and amount, takes the higher fee from change and reuses the change address', async () => {
  const { identity, pending, first, oldFee, transactions, utxos } = setup({ amount: 400_000 });
  const restore = mockIndexer({ transactions, utxos, feePerKvB: '0.00010000' });
  try {
    const plan = await prepareSpeedUp(identity, pending.txid);
    const vsize = estimatePaymentVsize(1, true);
    assert.equal(plan.recipient, recipient);
    assert.equal(plan.amountGrains, 400_000);
    assert.deepEqual(plan.inputs.map(input => input.txid), [first.txid]);
    assert.equal(plan.feeGrains, 10 * vsize);
    assert.equal(plan.changeGrains, 600_000 - 400_000 - 10 * vsize);
    assert.equal(plan.changeIndex, 3);
    assert.deepEqual(plan.replaces, { txid: pending.txid, feeGrains: oldFee });

    // The replacement signs, spends the same coin and still signals Replace-By-Fee.
    const wallet = openPearlWallet(mnemonic, 'testnet2');
    const signed = wallet.signPayment({ ...plan, entropy: new Uint8Array(32).fill(4) });
    wallet.close();
    const replacement = Transaction.fromRaw(hex.decode(signed.hex));
    assert.equal(hex.encode(replacement.getInput(0).txid), first.txid);
    assert.equal(replacement.getInput(0).sequence, 0xfffffffd);
    assert.notEqual(signed.txid, pending.txid);
  } finally {
    restore();
  }
});

test('speeding up adds another pearl when change cannot pay the higher fee', async () => {
  const amount = 600_000 - estimatePaymentVsize(1, true) * 2 - 400;
  const { identity, pending, first, spare, transactions, utxos } = setup({ amount, extra: 250_000 });
  const restore = mockIndexer({ transactions, utxos, feePerKvB: '0.00010000' });
  try {
    const plan = await prepareSpeedUp(identity, pending.txid);
    assert.deepEqual(plan.inputs.map(input => input.txid), [first.txid, spare.txid]);
    assert.equal(plan.amountGrains, amount);
    assert.equal(plan.feeGrains + plan.changeGrains + amount, 850_000);
  } finally {
    restore();
  }
});

test('a transfer that does not signal Replace-By-Fee cannot be sped up', async () => {
  const { identity, pending, transactions, utxos } = setup({ amount: 300_000, signal: false });
  const restore = mockIndexer({ transactions, utxos, feePerKvB: '0.00010000' });
  try {
    await assert.rejects(prepareSpeedUp(identity, pending.txid), /before Pearlet could speed up/);
  } finally {
    restore();
  }
});

test('a speed-up journal entry settles when the transfer it replaced confirms instead', async () => {
  const { isPaymentIndexed } = await import('../src/testnet-wallet.ts');
  const { identity, pending, transactions, utxos } = setup({ amount: 400_000 });
  const confirmedOriginal = { ...pending, confirmations: 1 };
  transactions.set(pending.txid, confirmedOriginal);
  const restore = mockIndexer({ transactions, utxos, feePerKvB: '0.00010000' });
  try {
    const replacement = { txid: 'f'.repeat(64), hex: '00', address: identity.address, recipient, amountGrains: 400_000, feeGrains: 1, inputIds: [] };
    assert.equal(await isPaymentIndexed(replacement, identity), false);
    assert.equal(await isPaymentIndexed({ ...replacement, replacesTxid: pending.txid }, identity), true);
  } finally {
    restore();
  }
});
