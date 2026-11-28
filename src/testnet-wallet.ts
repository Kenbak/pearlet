import {
  getAddressUtxos,
  getFeeRate,
  getPearlTip,
  getTransaction,
  getWalletAddressState,
  hasAddressHistory,
  PearlTransactionNotFoundError,
  type PearlActivity,
  type PearlTransaction,
  type PearlUtxo,
} from './pearl-indexer.ts';
import { bech32m, hex } from '@scure/base';
import { Transaction } from '@scure/btc-signer/transaction.js';

import {
  estimatePaymentVsize,
  pearlAddressScriptHex,
  replaceableSequence,
  validatePearlAddress,
  verifyPearlPrevout,
  watchKeyAddress,
  type PearlSpendInput,
} from './pearl-keys.ts';
import { pearlNetworks, type PearlNetwork } from './pearl-network.ts';
import { supportAddress, supportTipBasisPoints, supportTipGrains } from './support.ts';
import { describePearls, summarizeMining, type MiningSummary, type WalletPearl } from './pearls.ts';

const grainsPerPrl = 100_000_000;
const dustGrains = 333;
const maxStandardVsize = 100_000;

export type WalletActivity = {
  id: string;
  kind: 'send' | 'receive' | 'self';
  title: string;
  subtitle: string;
  amountGrains: number;
  feeGrains?: number;
  recipient?: string;
  /** False while the transfer waits in the mempool. */
  confirmed: boolean;
};

export type PreparedSend = {
  recipient: string;
  amountGrains: number;
  feeGrains: number;
  /** Optional tip to Pearlet, paid as a second output. */
  tipGrains?: number;
  /** Speed up: the pending transfer this one replaces, and the fee it paid. */
  replaces?: { txid: string; feeGrains: number };
};

export type PendingSend = PreparedSend & { txid: string };

export type SendOutcome =
  | { status: 'accepted' | 'unknown'; txid: string }
  | { status: 'rejected'; message: string };

export type WalletSnapshot = {
  balanceGrains: number;
  unconfirmedGrains: number;
  spendableGrains: number | null;
  activity: WalletActivity[];
  networkReady: boolean;
  /** Wallet addresses that have any history. */
  usedAddresses: string[];
  /** Confirmed unspent outputs, largest first. */
  pearls: WalletPearl[];
  /** Mainnet only: payouts, ripening coinbase and network difficulty. */
  mining: MiningSummary | null;
};

export type WalletIdentity = {
  network: PearlNetwork;
  address: string;
  scriptHex: string;
  miningAddress?: string;
  miningScriptHex?: string;
  /** Account public key; derives fresh receive addresses at index 2 and up. */
  watchKey?: string;
  /** Highest receive index issued (0 when only the first address is in use). */
  receiveIndex?: number;
  watchOnly?: boolean;
};

/** BIP 44's usual gap limit: restore stops after this many unused addresses in a row. */
export const receiveGapLimit = 20;
/** The first fresh receive index; index 1 is the mining payout address. */
export const firstFreshIndex = 2;

export type SpendPlan = PreparedSend & {
  identity: WalletIdentity;
  address: string;
  changeGrains: number;
  /** Where change returns: a fresh address when the wallet can derive one, else index 0. */
  changeIndex: number;
  changeAddress: string;
  inputs: readonly PearlSpendInput[];
  tip?: { address: string; amountGrains: number };
};

export type StoredPayment = PendingSend & {
  hex: string;
  address: string;
  /** Set when change returns to a fresh address instead of `address`. */
  changeAddress?: string;
  inputIds: string[];
  /** A speed-up: the transfer it replaces. If that one confirms instead, this entry is settled. */
  replacesTxid?: string;
};

export { pearlTestnetExplorer } from './pearl-indexer.ts';

export function formatPrl(grains: number, minimumFractionDigits = 0): string {
  const magnitude = Math.abs(grains);
  const remainder = magnitude % grainsPerPrl;
  const whole = (magnitude - remainder) / grainsPerPrl;
  const decimals = String(remainder).padStart(8, '0').replace(/0+$/, '').padEnd(minimumFractionDigits, '0');
  return (grains < 0 ? '−' : '') + whole.toLocaleString('en-US') + (decimals ? '.' + decimals : '');
}

function toSafeGrains(value: bigint): number {
  const grains = Number(value);
  if (!Number.isSafeInteger(grains)) throw new Error('The indexer returned an amount outside the supported range.');
  return grains;
}

function toActivity(activity: PearlActivity): WalletActivity {
  const direction = { send: 'Sent PRL', receive: 'Received PRL', self: 'Self transfer' };
  const date = activity.blockTime ? new Date(activity.blockTime * 1000).toLocaleDateString() : 'Unconfirmed';
  return {
    id: activity.txid,
    kind: activity.kind,
    title: direction[activity.kind],
    subtitle: activity.confirmations > 0 ? date : 'Unconfirmed',
    amountGrains: toSafeGrains(activity.amountGrains),
    feeGrains: activity.kind === 'receive' ? undefined : toSafeGrains(activity.feeGrains),
    recipient: activity.counterparty ?? undefined,
    confirmed: activity.confirmations > 0,
  };
}

export function outpointId(input: { txid: string; vout: number }): string {
  return input.txid + ':' + input.vout;
}

const derivedAddresses = new Map<string, { address: string; scriptHex: string }>();

/** A fresh receive address derived from the wallet's watch key (cached). */
export function freshAddress(identity: WalletIdentity, index: number): { address: string; scriptHex: string } {
  if (!identity.watchKey) throw new Error('This wallet cannot derive new addresses yet.');
  const id = identity.network + ':' + identity.watchKey + ':' + index;
  let derived = derivedAddresses.get(id);
  if (!derived) {
    derived = watchKeyAddress(identity.watchKey, identity.network, index);
    derivedAddresses.set(id, derived);
  }
  return derived;
}

/** The receive address to show now. */
export function currentReceiveAddress(identity: WalletIdentity): string {
  const index = identity.receiveIndex ?? 0;
  return index >= firstFreshIndex ? freshAddress(identity, index).address : identity.address;
}

/**
 * Change goes to the address after the newest one issued, so a send does not
 * tie the first address to the rest of the wallet. Older profiles without a
 * watch key keep using the first address.
 */
export function changeTarget(identity: WalletIdentity): { index: number; address: string } {
  if (!identity.watchKey) return { index: 0, address: identity.address };
  const index = Math.max(firstFreshIndex, (identity.receiveIndex ?? 0) + 1);
  return { index, address: freshAddress(identity, index).address };
}

export function walletAddresses(identity: WalletIdentity) {
  const { network, address, scriptHex, miningAddress, miningScriptHex } = identity;
  const addresses = [{ address, scriptHex, index: 0 }];
  if (network === 'mainnet' && !(identity.watchOnly && !miningAddress)) {
    if (!miningAddress || !miningScriptHex || address === miningAddress) {
      throw new Error('This wallet has no mining payout address.');
    }
    addresses.push({ address: miningAddress, scriptHex: miningScriptHex, index: 1 });
  }
  for (let index = firstFreshIndex; index <= (identity.receiveIndex ?? 0); index += 1) {
    addresses.push({ ...freshAddress(identity, index), index });
  }

  for (const owned of addresses) {
    if (pearlAddressScriptHex(owned.address, network) !== owned.scriptHex) {
      throw new Error('The wallet address does not match its output script.');
    }
  }

  return addresses;
}

async function getWalletUtxos(identity: WalletIdentity, signal?: AbortSignal) {
  const groups = await Promise.all(walletAddresses(identity).map(async owned => {
    const utxos = await getAddressUtxos(owned.address, signal, identity.network);
    return utxos.map(utxo => ({ ...utxo, index: owned.index, scriptHex: owned.scriptHex }));
  }));
  const utxos = groups.flat();
  if (new Set(utxos.map(outpointId)).size !== utxos.length) {
    throw new Error('The indexer returned duplicate spendable outputs.');
  }
  return utxos;
}

function confirmedUtxos<T extends PearlUtxo>(utxos: readonly T[]): T[] {
  return utxos.filter(utxo => utxo.confirmations > 0 && utxo.valueGrains > 0n);
}

function isMature(utxo: PearlUtxo, coinbase: boolean, network: PearlNetwork) {
  return !coinbase || utxo.confirmations >= pearlNetworks[network].coinbaseMaturity;
}

export async function loadWalletSnapshot(
  identity: WalletIdentity,
  signal?: AbortSignal,
  activityLimit?: number,
): Promise<WalletSnapshot> {
  const { network } = identity;
  const addresses = walletAddresses(identity).map(owned => owned.address);
  const [state, tip, utxos] = await Promise.all([
    getWalletAddressState(network, addresses, signal, activityLimit),
    getPearlTip(network, signal),
    getWalletUtxos(identity, signal),
  ]);
  const networkReady = tip.inSync && tip.inSyncMempool;
  const confirmed = confirmedUtxos(utxos);
  let spendableGrains: number | null = null;
  const coinbaseByTxid = new Map<string, boolean>();

  if (networkReady) {
    const recentIds = [...new Set(confirmed
      .filter(utxo => utxo.confirmations < pearlNetworks[network].coinbaseMaturity)
      .map(utxo => utxo.txid))];
    const recentParents = new Map<string, PearlTransaction>();

    try {
      for (let offset = 0; offset < recentIds.length; offset += 5) {
        const parents = await Promise.all(recentIds.slice(offset, offset + 5)
          .map(txid => getTransaction(txid, signal, network)));
        for (const parent of parents) recentParents.set(parent.txid, parent);
      }
      for (const parent of recentParents.values()) coinbaseByTxid.set(parent.txid, parent.coinbase);
      spendableGrains = toSafeGrains(confirmed.reduce((total, utxo) => {
        const parent = recentParents.get(utxo.txid);
        if (parent && (parent.confirmations < 1 || !isMature(utxo, parent.coinbase, network))) return total;
        return total + utxo.valueGrains;
      }, 0n));
    } catch {
      if (signal?.aborted) throw new Error('Wallet refresh cancelled.');
    }
  }

  const pearls = describePearls(confirmed, coinbaseByTxid, pearlNetworks[network].coinbaseMaturity);
  return {
    balanceGrains: toSafeGrains(state.balanceGrains),
    unconfirmedGrains: toSafeGrains(state.unconfirmedGrains),
    spendableGrains,
    activity: state.activity.map(toActivity),
    networkReady,
    usedAddresses: state.usedAddresses,
    pearls,
    mining: network === 'mainnet' ? summarizeMining(pearls, tip.height, tip.difficulty) : null,
  };
}

export function parseSendAmount(value: string): number {
  const decimal = value.trim();
  if (!/^(?:[0-9]{1,16}(?:\.[0-9]{0,8})?|\.[0-9]{1,8})$/.test(decimal)) {
    throw new Error('Enter a PRL amount with up to 8 decimal places.');
  }
  const [whole, fraction = ''] = decimal.split('.');
  const grains = BigInt(whole || '0') * BigInt(grainsPerPrl) + BigInt(fraction.padEnd(8, '0'));
  if (grains > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('This PRL amount is too large.');
  if (grains < BigInt(dustGrains)) throw new Error('Enter at least ' + formatPrl(dustGrains) + ' PRL.');
  return Number(grains);
}

export function selectPayment(
  amounts: readonly number[],
  amountGrains: number,
  feeRate: number,
  network: PearlNetwork = 'testnet2',
  extraOutputs = 0,
): { count: number; feeGrains: number; changeGrains: number } | null {
  if (!Number.isSafeInteger(feeRate) || feeRate < 1 || feeRate > pearlNetworks[network].maxFeeRate) {
    throw new Error('The indexer returned an unexpected fee rate. Refresh and try again.');
  }

  let total = 0;
  for (const [index, value] of amounts.entries()) {
    total += value;
    if (!Number.isSafeInteger(total)) throw new Error('The total inputs exceed the supported amount range.');
    const count = index + 1;
    const withChange = estimatePaymentVsize(count, true, extraOutputs);
    if (withChange > maxStandardVsize) break;

    const changeGrains = total - amountGrains - withChange * feeRate;
    if (changeGrains >= dustGrains) {
      return { count, feeGrains: withChange * feeRate, changeGrains };
    }
    const remaining = total - amountGrains;
    if (remaining >= estimatePaymentVsize(count, false, extraOutputs) * feeRate) {
      return { count, feeGrains: remaining, changeGrains: 0 };
    }
  }
  return null;
}

/**
 * Send everything: spend every given input with no change output and take the network fee
 * (and the optional tip) out of the amount. Any leftover grains from rounding go to the fee.
 */
export function selectSendAll(
  amounts: readonly number[],
  feeRate: number,
  network: PearlNetwork = 'testnet2',
  withTip = false,
): { count: number; amountGrains: number; tipGrains: number; feeGrains: number } | null {
  if (!Number.isSafeInteger(feeRate) || feeRate < 1 || feeRate > pearlNetworks[network].maxFeeRate) {
    throw new Error('The indexer returned an unexpected fee rate. Refresh and try again.');
  }
  let count = 0;
  let total = 0;
  for (const value of amounts) {
    if (estimatePaymentVsize(count + 1, false, withTip ? 1 : 0) > maxStandardVsize) break;
    total += value;
    if (!Number.isSafeInteger(total)) throw new Error('The total inputs exceed the supported amount range.');
    count += 1;
  }
  if (!count) return null;

  if (withTip) {
    const available = total - estimatePaymentVsize(count, false, 1) * feeRate;
    let amountGrains = Math.floor((available * 10_000) / (10_000 + supportTipBasisPoints));
    while (amountGrains + 1 + supportTipGrains(amountGrains + 1) <= available) amountGrains += 1;
    const tipGrains = supportTipGrains(amountGrains);
    if (tipGrains && amountGrains >= dustGrains) {
      return { count, amountGrains, tipGrains, feeGrains: total - amountGrains - tipGrains };
    }
  }
  const amountGrains = total - estimatePaymentVsize(count, false, 0) * feeRate;
  if (amountGrains < dustGrains) return null;
  return { count, amountGrains, tipGrains: 0, feeGrains: total - amountGrains };
}

/** How soon the transfer should confirm; picks Blockbook's fee estimate target. */
export type FeeSpeed = 'slow' | 'normal' | 'fast';
export const feeSpeedBlocks: Record<FeeSpeed, 1 | 2 | 6> = { fast: 1, normal: 2, slow: 6 };

export async function preparePayment(
  identity: WalletIdentity,
  recipientInput: string,
  amountInput: string,
  signal?: AbortSignal,
  speed: FeeSpeed = 'normal',
  chosenPearls?: readonly string[],
  withTip = false,
  sendAll = false,
  frozenPearls: readonly string[] = [],
): Promise<SpendPlan> {
  const { address, network, miningAddress } = identity;
  const { label, hrp, coinbaseMaturity } = pearlNetworks[network];
  const recipient = validatePearlAddress(recipientInput, network);
  if (!recipient) throw new Error(`Enter a valid Pearl ${label} address beginning with ${hrp}1.`);
  if (identity.watchOnly) throw new Error('This is a watch-only wallet. Send from the wallet that holds its recovery phrase.');
  if (walletAddresses(identity).some(owned => owned.address === recipient)) {
    throw new Error(`Choose another ${label} wallet as the recipient.`);
  }
  const amountGrains = sendAll ? 0 : parseSendAmount(amountInput);
  const tipGrains = sendAll ? 0 : withTip && network === 'mainnet' && recipient !== supportAddress ? supportTipGrains(amountGrains) : 0;
  const tipOutput = tipGrains ? { address: supportAddress, amountGrains: tipGrains } : undefined;
  const outputTotal = amountGrains + tipGrains;
  const tipAllowed = withTip && network === 'mainnet' && recipient !== supportAddress;
  const extraOutputs = tipOutput ? 1 : 0;
  const [tip, utxos, feeRate] = await Promise.all([
    getPearlTip(network, signal),
    getWalletUtxos(identity, signal),
    getFeeRate(signal, network, feeSpeedBlocks[speed]),
  ]);
  if (!tip.inSync || !tip.inSyncMempool) throw new Error(`The ${label} indexer is still syncing. Try again shortly.`);

  const chosen = chosenPearls?.length ? new Set(chosenPearls) : null;
  const frozen = new Set(frozenPearls);
  if (chosen && [...chosen].some(id => frozen.has(id))) throw new Error('Unfreeze a pearl before choosing it.');
  const candidates = confirmedUtxos(utxos)
    .filter(utxo => isMature(utxo, utxo.coinbase, network))
    .filter(utxo => !frozen.has(outpointId(utxo)))
    .filter(utxo => !chosen || chosen.has(outpointId(utxo)))
    .sort((left, right) => left.valueGrains === right.valueGrains
      ? outpointId(left).localeCompare(outpointId(right))
      : left.valueGrains > right.valueGrains ? -1 : 1);
  const parents = new Map<string, PearlTransaction>();
  const change = changeTarget(identity);
  if (change.address === recipient) throw new Error(`Choose another ${label} wallet as the recipient.`);
  const inputs: PearlSpendInput[] = [];
  const amounts: number[] = [];

  if (chosen && candidates.length !== chosen.size) {
    throw new Error('Some chosen pearls are no longer spendable. Choose again.');
  }
  if (sendAll) {
    if (!selectSendAll(candidates.map(utxo => toSafeGrains(utxo.valueGrains)), feeRate, network, tipAllowed)) {
      throw new Error(`Your spendable ${label} balance is too small to cover the network fee.`);
    }
  } else if (!selectPayment(candidates.map(utxo => toSafeGrains(utxo.valueGrains)), outputTotal, feeRate, network, extraOutputs)) {
    throw new Error(chosen
      ? 'The chosen pearls cannot cover the amount and fee.'
      : `Your ${label} balance cannot cover this amount plus the network fee. Tap Max to send everything, fee included.`);
  }

  for (const candidate of candidates) {
    let parent = parents.get(candidate.txid);
    if (!parent) {
      parent = await getTransaction(candidate.txid, signal, network);
      parents.set(parent.txid, parent);
    }

    const input = {
      txid: candidate.txid,
      vout: candidate.vout,
      amountGrains: toSafeGrains(candidate.valueGrains),
      scriptHex: candidate.scriptHex,
      rawTxHex: parent.hex,
      index: candidate.index,
    };
    const { coinbase } = verifyPearlPrevout(input);
    const confirmations = Math.min(candidate.confirmations, parent.confirmations);
    if (confirmations < 1 || (coinbase && confirmations < coinbaseMaturity)) continue;

    inputs.push(input);
    amounts.push(input.amountGrains);
    if (sendAll) continue;
    const selection = selectPayment(amounts, outputTotal, feeRate, network, extraOutputs);
    if (selection) return {
      identity,
      address,
      recipient,
      amountGrains,
      ...(tipOutput ? { tip: tipOutput, tipGrains } : {}),
      feeGrains: selection.feeGrains,
      changeGrains: selection.changeGrains,
      changeIndex: change.index,
      changeAddress: change.address,
      inputs,
    };
  }
  if (sendAll) {
    const selection = selectSendAll(amounts, feeRate, network, tipAllowed);
    if (selection) {
      const sweepTip = selection.tipGrains ? { address: supportAddress, amountGrains: selection.tipGrains } : undefined;
      return {
        identity,
        address,
        recipient,
        amountGrains: selection.amountGrains,
        ...(sweepTip ? { tip: sweepTip, tipGrains: selection.tipGrains } : {}),
        feeGrains: selection.feeGrains,
        changeGrains: 0,
        changeIndex: change.index,
        changeAddress: change.address,
        inputs: inputs.slice(0, selection.count),
      };
    }
  }
  throw new Error(`Your spendable ${label} balance cannot cover the amount and fee.`);
}

/** The Pearl address for a Taproot (v1) or Merkle-root (v2) output script, or null for anything else. */
export function scriptAddress(scriptHex: string, network: PearlNetwork): string | null {
  const script = hex.decode(scriptHex);
  if (script.length !== 34 || (script[0] !== 0x51 && script[0] !== 0x52) || script[1] !== 32) return null;
  const address = bech32m.encode(pearlNetworks[network].hrp, [script[0] - 0x50, ...bech32m.toWords(script.subarray(2))]);
  return validatePearlAddress(address, network);
}

/** Pearl's minimum relay fee: a replacement pays for its own size on top of the fee it replaces. */
const minRelayGrainsPerVbyte = 1;

/** The fee a replacement needs: the target rate, its own relay fee on top of the old fee, and a strictly higher rate. */
export function replacementFee(vsize: number, feeRate: number, oldFeeGrains: number, oldVsize: number): number {
  let fee = Math.max(feeRate * vsize, oldFeeGrains + minRelayGrainsPerVbyte * vsize);
  // The node compares rates per 1,000 vbytes with integer division.
  const oldRate = Math.floor((oldFeeGrains * 1000) / oldVsize);
  while (Math.floor((fee * 1000) / vsize) <= oldRate) fee += 1;
  return fee;
}

/**
 * Choose a replacement for a pending transfer: keep every original input, the
 * recipient amount and the tip, and pay the higher fee from change. Add more
 * inputs only when change cannot cover it.
 */
export function selectReplacement(
  amounts: readonly number[],
  originalCount: number,
  outputTotal: number,
  feeRate: number,
  oldFeeGrains: number,
  oldVsize: number,
  network: PearlNetwork = 'testnet2',
  extraOutputs = 0,
): { count: number; feeGrains: number; changeGrains: number } | null {
  if (!Number.isSafeInteger(feeRate) || feeRate < 1 || feeRate > pearlNetworks[network].maxFeeRate) {
    throw new Error('The indexer returned an unexpected fee rate. Refresh and try again.');
  }
  let total = amounts.slice(0, originalCount).reduce((sum, value) => sum + value, 0);
  for (let count = originalCount; count <= amounts.length; count += 1) {
    if (count > originalCount) total += amounts[count - 1];
    if (!Number.isSafeInteger(total)) throw new Error('The total inputs exceed the supported amount range.');
    const withChange = estimatePaymentVsize(count, true, extraOutputs);
    if (withChange > maxStandardVsize) break;
    const changeFee = replacementFee(withChange, feeRate, oldFeeGrains, oldVsize);
    const changeGrains = total - outputTotal - changeFee;
    if (changeGrains >= dustGrains) return { count, feeGrains: changeFee, changeGrains };
    const without = estimatePaymentVsize(count, false, extraOutputs);
    const remaining = total - outputTotal;
    if (remaining >= replacementFee(without, feeRate, oldFeeGrains, oldVsize)) {
      return { count, feeGrains: remaining, changeGrains: 0 };
    }
  }
  return null;
}

/**
 * Speed up a pending transfer this wallet sent: build a replacement that pays
 * the same recipient the same amount at the fast fee rate (Replace-By-Fee).
 */
export async function prepareSpeedUp(
  identity: WalletIdentity,
  txid: string,
  signal?: AbortSignal,
  frozenPearls: readonly string[] = [],
): Promise<SpendPlan> {
  const { network, address } = identity;
  const { label, coinbaseMaturity } = pearlNetworks[network];
  if (identity.watchOnly) throw new Error('This is a watch-only wallet. Speed it up from the wallet that holds its recovery phrase.');
  const [pending, tip, feeRate] = await Promise.all([
    getTransaction(txid, signal, network),
    getPearlTip(network, signal),
    getFeeRate(signal, network, feeSpeedBlocks.fast),
  ]);
  if (!tip.inSync || !tip.inSyncMempool) throw new Error(`The ${label} indexer is still syncing. Try again shortly.`);
  if (pending.confirmations > 0) throw new Error('This transfer has already confirmed.');

  const raw = Transaction.fromRaw(hex.decode(pending.hex), { allowUnknownOutputs: true });
  const signalsReplacement = Array.from({ length: raw.inputsLength }, (_, index) => raw.getInput(index))
    .some(input => (input.sequence ?? 0xffffffff) <= replaceableSequence);
  if (!signalsReplacement) {
    throw new Error('This transfer was sent before Pearlet could speed up transfers. It will still confirm on its own.');
  }

  const owned = new Map(walletAddresses(identity).map(entry => [entry.scriptHex, entry]));
  const inputs: PearlSpendInput[] = [];
  for (let position = 0; position < raw.inputsLength; position += 1) {
    const input = raw.getInput(position);
    if (!input.txid || input.index === undefined) throw new Error('This transfer could not be read.');
    const parent = await getTransaction(hex.encode(input.txid), signal, network);
    const output = parent.outputs.find(candidate => candidate.n === input.index);
    const ownedInput = output && owned.get(output.scriptHex);
    if (!output || !ownedInput) throw new Error('Only transfers sent from this wallet can be sped up.');
    const spend = {
      txid: parent.txid,
      vout: input.index,
      amountGrains: toSafeGrains(output.valueGrains),
      scriptHex: output.scriptHex,
      rawTxHex: parent.hex,
      index: ownedInput.index,
    };
    verifyPearlPrevout(spend);
    inputs.push(spend);
  }

  const tipScript = network === 'mainnet' ? pearlAddressScriptHex(supportAddress, network) : null;
  let recipient: { address: string; amountGrains: number } | null = null;
  let tipOutput: { address: string; amountGrains: number } | null = null;
  let change: { index: number; address: string } | null = null;
  const outputs = Array.from({ length: raw.outputsLength }, (_, index) => raw.getOutput(index));
  for (const output of outputs) {
    if (!output.script || output.amount === undefined) throw new Error('This transfer could not be read.');
    const scriptHex = hex.encode(output.script);
    const amountGrains = toSafeGrains(output.amount);
    const ownedOutput = owned.get(scriptHex);
    const outputAddress = scriptAddress(scriptHex, network);
    if (ownedOutput && !change) change = { index: ownedOutput.index, address: ownedOutput.address };
    else if (!recipient && outputAddress && !ownedOutput) recipient = { address: outputAddress, amountGrains };
    else if (!tipOutput && scriptHex === tipScript && outputAddress) tipOutput = { address: outputAddress, amountGrains };
    else throw new Error('Pearlet can only speed up a transfer it created.');
  }
  if (!recipient) throw new Error('Pearlet can only speed up a transfer it created.');
  if (change && change.index === 1) throw new Error('Pearlet can only speed up a transfer it created.');

  const inputTotal = inputs.reduce((total, input) => total + input.amountGrains, 0);
  const outputSum = outputs.reduce((total, output) => total + toSafeGrains(output.amount ?? 0n), 0);
  const oldFeeGrains = inputTotal - outputSum;
  const oldVsize = raw.vsize;
  const outputTotal = recipient.amountGrains + (tipOutput?.amountGrains ?? 0);

  // More inputs, only if change cannot pay the higher fee: confirmed, ripe, not frozen.
  const frozen = new Set(frozenPearls);
  const spent = new Set(inputs.map(outpointId));
  const extras = confirmedUtxos(await getWalletUtxos(identity, signal))
    .filter(utxo => isMature(utxo, utxo.coinbase, network) && !frozen.has(outpointId(utxo)) && !spent.has(outpointId(utxo)))
    .sort((left, right) => left.valueGrains > right.valueGrains ? -1 : left.valueGrains < right.valueGrains ? 1
      : outpointId(left).localeCompare(outpointId(right)));
  const amounts = [...inputs.map(input => input.amountGrains), ...extras.map(utxo => toSafeGrains(utxo.valueGrains))];
  const selection = selectReplacement(amounts, inputs.length, outputTotal, feeRate, oldFeeGrains, oldVsize, network, tipOutput ? 1 : 0);
  if (!selection) throw new Error(`Your spendable ${label} balance cannot cover a higher fee for this transfer.`);

  for (const extra of extras.slice(0, selection.count - inputs.length)) {
    const parent = await getTransaction(extra.txid, signal, network);
    const input = {
      txid: extra.txid,
      vout: extra.vout,
      amountGrains: toSafeGrains(extra.valueGrains),
      scriptHex: extra.scriptHex,
      rawTxHex: parent.hex,
      index: extra.index,
    };
    const { coinbase } = verifyPearlPrevout(input);
    if (Math.min(extra.confirmations, parent.confirmations) < (coinbase ? coinbaseMaturity : 1)) {
      throw new Error('The spendable coins changed. Try again.');
    }
    inputs.push(input);
  }

  const target = change ?? changeTarget(identity);
  return {
    identity,
    address,
    recipient: recipient.address,
    amountGrains: recipient.amountGrains,
    ...(tipOutput ? { tip: tipOutput, tipGrains: tipOutput.amountGrains } : {}),
    feeGrains: selection.feeGrains,
    changeGrains: selection.changeGrains,
    changeIndex: target.index,
    changeAddress: target.address,
    inputs,
    replaces: { txid, feeGrains: oldFeeGrains },
  };
}

/** Before signing a replacement: the transfer it replaces is still pending and any added inputs are unspent. */
export async function verifyReplacementStillValid(plan: SpendPlan, signal?: AbortSignal): Promise<void> {
  const replaced = plan.replaces;
  if (!replaced) throw new Error('This review does not replace a transfer.');
  const { identity } = plan;
  let pending: PearlTransaction;
  try {
    pending = await getTransaction(replaced.txid, signal, identity.network);
  } catch (error) {
    if (error instanceof PearlTransactionNotFoundError) throw new Error('The original transfer is no longer pending. Refresh Activity.');
    throw error;
  }
  if (pending.confirmations > 0) throw new Error('The original transfer has already confirmed.');
  const raw = Transaction.fromRaw(hex.decode(pending.hex), { allowUnknownOutputs: true });
  const original = new Set(Array.from({ length: raw.inputsLength }, (_, index) => {
    const input = raw.getInput(index);
    return hex.encode(input.txid ?? new Uint8Array()) + ':' + input.index;
  }));
  const added = plan.inputs.filter(input => !original.has(outpointId(input)));
  if (!added.length) return;
  const available = new Set(confirmedUtxos(await getWalletUtxos(identity, signal)).map(outpointId));
  if (added.some(input => !available.has(outpointId(input)))) {
    throw new Error('The spendable coins changed. Create a new review before sending.');
  }
}

export async function verifyInputsStillAvailable(plan: SpendPlan, signal?: AbortSignal): Promise<void> {
  const { identity } = plan;
  const { network } = identity;
  const [tip, utxos] = await Promise.all([
    getPearlTip(network, signal),
    getWalletUtxos(identity, signal),
  ]);
  if (!tip.inSync || !tip.inSyncMempool) {
    throw new Error(`The ${pearlNetworks[network].label} indexer is still syncing. Try again shortly.`);
  }
  const available = new Map(confirmedUtxos(utxos).map(input => [outpointId(input), input]));
  for (const input of plan.inputs) {
    const current = available.get(outpointId(input));
    const { coinbase } = verifyPearlPrevout(input);
    if (!current || current.valueGrains !== BigInt(input.amountGrains)
        || current.scriptHex !== input.scriptHex || current.index !== (input.index ?? 0)
        || !isMature(current, coinbase, network)) {
      throw new Error('The spendable coins changed. Create a new review before sending.');
    }
  }
}

export async function isPaymentIndexed(
  payment: StoredPayment,
  identity: WalletIdentity,
  signal?: AbortSignal,
): Promise<boolean> {
  if (payment.address !== identity.address) throw new Error('This transfer belongs to another wallet.');
  try {
    const tx = await getTransaction(payment.txid, signal, identity.network);
    if (tx.hex.toLowerCase() !== payment.hex) return await replacedTransferConfirmed(payment, identity, signal);
    if (tx.confirmations > 0) return true;
    const utxos = await getWalletUtxos(identity, signal);
    const available = new Set(utxos.map(outpointId));
    return payment.inputIds.every(id => !available.has(id));
  } catch (error) {
    if (error instanceof PearlTransactionNotFoundError) return replacedTransferConfirmed(payment, identity, signal);
    throw error;
  }
}

/** A speed-up whose original transfer confirmed first can never confirm itself: it is settled. */
async function replacedTransferConfirmed(payment: StoredPayment, identity: WalletIdentity, signal?: AbortSignal): Promise<boolean> {
  if (!payment.replacesTxid) return false;
  try {
    return (await getTransaction(payment.replacesTxid, signal, identity.network)).confirmations > 0;
  } catch (error) {
    if (error instanceof PearlTransactionNotFoundError) return false;
    throw error;
  }
}

/**
 * Restore scan: check fresh receive addresses from index 2 until
 * `receiveGapLimit` unused ones in a row, and return the highest used index
 * (0 when none are used).
 */
export async function discoverReceiveIndex(identity: WalletIdentity, signal?: AbortSignal): Promise<number> {
  if (!identity.watchKey) return 0;
  let highest = 0;
  let index = firstFreshIndex;
  const batch = 5;
  // Keep going until the last `receiveGapLimit` checked addresses are all unused.
  while (index <= Math.max(highest, firstFreshIndex - 1) + receiveGapLimit) {
    const indices = Array.from({ length: batch }, (_, offset) => index + offset);
    const used = await Promise.all(indices.map(i =>
      hasAddressHistory(identity.network, freshAddress(identity, i).address, signal)));
    used.forEach((wasUsed, offset) => {
      if (wasUsed) highest = indices[offset];
    });
    index += batch;
    if (index > 100_000) break;
  }
  return highest;
}
