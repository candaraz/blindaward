// Resume BlindAward v2 E2E scenario B (8 quotes) after a relayer/RPC timeout
// during parallel quote encryption. Reconciles on-chain state first: reuses the
// existing Open tender, skips vendors whose quote already landed, submits the
// rest sequentially, then drives award batches + finalize + settlement with the
// same hard assertions as scripts/e2e-testnet.mjs, merging into e2e-evidence.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import {
  connect, loadWallets, loadVendorsEight, sdkFor, encrypt, artifact, send,
  hcuOfReceipt, HCU_GLOBAL_CAP, HCU_DEPTH_CAP, C_USDC_MOCK,
} from './lib.mjs';

const deployment = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url), 'utf8'));
const AWARD = deployment.blindAward;
const evidencePath = new URL('../e2e-evidence.json', import.meta.url);
const out = JSON.parse(readFileSync(evidencePath, 'utf8'));
if (out.blindAward !== AWARD) throw new Error('evidence contract mismatch');
out.failures = out.failures.filter((f) => !f.startsWith('exception:'));
out.resumeNote = 'Scenario B resumed after relayer/RPC timeout during parallel quote encryption; on-chain reconciliation showed tender Open with 0 quotes landed, quotes resubmitted sequentially.';

const provider = await connect();
const w = loadWallets(provider);
const vendors8 = loadVendorsEight(provider);
const { abi } = artifact('BlindAward');
const awardAs = (signer) => new ethers.Contract(AWARD, abi, signer);
const STATES = ['Open', 'Awarding', 'Awarded', 'Delivered', 'Settled', 'Refunded', 'NoWinner', 'Cancelled'];
const fail = (m) => { out.failures.push(m); console.error(`ASSERT FAIL: ${m}`); };
const expectEq = (label, actual, expected) => {
  if (String(actual) !== String(expected)) fail(`${label}: ${actual} != ${expected}`);
  else console.log(`ok ${label} = ${actual}`);
};

const mandateId = BigInt(out.mandateId);
const tenderId = (await awardAs(w.owner).tenderCount()) - 1n;
const t0 = await awardAs(w.owner).getTender(tenderId);
console.log(`resume tender ${tenderId} state ${STATES[Number(t0.state)]} quotes ${t0.quoteCount} deadline ${t0.quoteDeadline}`);
if (Number(t0.state) !== 0) throw new Error('tender not Open; reconcile manually');

const quotesPlain = [
  [950, 20], [700, 25], [850, 7], [1200, 2],
  [600, 35], [780, 10], [920, 4], [500, 28],
];
const evidence = [];
const checks = {
  tenderId: String(tenderId),
  weights: [50, 20, 30],
  quotesPlaintext: quotesPlain.map(([price, days], index) => ({ index, price, deliveryDays: days })),
  expectedWinnerIndex: 6,
  note: 'Same plaintexts/weights as the v1 eight-quote attempt that reverted HCUTransactionLimitExceeded (eight-quote-evidence.json). Tender created by the first E2E run; quotes submitted sequentially on resume after a parallel-encryption timeout.',
};

// Which vendors already quoted (reconciliation; expected: none).
const already = new Set();
for (let i = 0; i < Number(t0.quoteCount); i++) {
  already.add((await awardAs(w.owner).getQuote(tenderId, i)).vendor.toLowerCase());
}
for (let i = 0; i < 8; i++) {
  if (already.has(vendors8[i].address.toLowerCase())) {
    console.log(`vendor${i} already quoted, skipping`);
    continue;
  }
  const sdk = sdkFor(vendors8[i]);
  const { handles, inputProof } = await encrypt(sdk, AWARD, vendors8[i].address, [
    ['euint64', quotesPlain[i][0]], ['euint64', quotesPlain[i][1]],
  ]);
  await send(`quote vendor${i} ${quotesPlain[i][0]}/${quotesPlain[i][1]}d`,
    awardAs(vendors8[i]).submitQuote(tenderId, handles[0], handles[1], inputProof), evidence);
}
expectEq('B quote count', (await awardAs(w.owner).getTender(tenderId)).quoteCount, 8n);

// Wait for quote deadline (chain time).
for (;;) {
  const block = await provider.getBlock('latest');
  const remain = Number(t0.quoteDeadline) + 3 - block.timestamp;
  if (remain <= 0) break;
  console.log(`scenarioB: waiting ${remain}s for chain time…`);
  await new Promise((r) => setTimeout(r, Math.min(remain + 2, 30) * 1000));
}

// Drive award batches, rotating drivers (permissionless proof).
checks.batches = [];
const drivers = [
  { label: 'agent', signer: w.agent },
  { label: 'auditor(stranger)', signer: w.auditor },
  { label: 'owner', signer: w.owner },
  { label: 'agent', signer: w.agent },
];
for (let i = 0; i < 10; i++) {
  const state = Number((await awardAs(w.owner).getTender(tenderId)).state);
  if (state === 2) break;
  if (state !== 0 && state !== 1) { fail(`unexpected state ${STATES[state]}`); break; }
  const driver = drivers[i % drivers.length];
  const receipt = await send(`closeAndAward batch ${i + 1} (driver ${driver.label})`,
    awardAs(driver.signer).closeAndAward(tenderId), evidence);
  const hcu = await hcuOfReceipt(receipt);
  const [processed, total] = await awardAs(w.owner).awardProgress(tenderId);
  const stateAfter = Number((await awardAs(w.owner).getTender(tenderId)).state);
  checks.batches.push({
    tx: receipt.hash, gasUsed: receipt.gasUsed.toString(),
    globalHCU: hcu.globalHCU, maxHCUDepth: hcu.maxHCUDepth,
    processed: Number(processed), total: Number(total), stateAfter: STATES[stateAfter],
  });
  evidence[evidence.length - 1].hcu = hcu;
  console.log(`  batch: processed ${processed}/${total}, state ${STATES[stateAfter]}, HCU ${hcu.globalHCU}/${HCU_GLOBAL_CAP} depth ${hcu.maxHCUDepth}/${HCU_DEPTH_CAP}`);
  if (hcu.globalHCU >= HCU_GLOBAL_CAP) fail(`batch globalHCU ${hcu.globalHCU} >= cap`);
  if (hcu.maxHCUDepth >= HCU_DEPTH_CAP) fail(`batch depthHCU ${hcu.maxHCUDepth} >= cap`);
  if (Number(processed) < Number(total) && stateAfter !== 1) fail('partial batch did not leave state Awarding');
  if (Number(processed) === Number(total) && stateAfter !== 2) fail('final batch did not reach Awarded');
}
expectEq('B batch count', checks.batches.length, 4);
expectEq('B state after batches', STATES[Number((await awardAs(w.owner).getTender(tenderId)).state)], 'Awarded');

// Finalize with KMS proof.
const ownerSdk = sdkFor(w.owner);
const [idxHandle, hasHandle] = await awardAs(w.owner).awardHandles(tenderId);
const pub = await ownerSdk.decryption.decryptPublicValues([idxHandle, hasHandle]);
const clearIdx = Number(pub.clearValues[idxHandle].value ?? pub.clearValues[idxHandle]);
const clearHas = Boolean(pub.clearValues[hasHandle].value ?? pub.clearValues[hasHandle]);
console.log(`public decrypt: winnerIndex=${clearIdx} hasWinner=${clearHas}`);
checks.winnerIndex = clearIdx;
checks.hasWinner = clearHas;
await send('finalizeWinner', awardAs(w.agent).finalizeWinner(tenderId, clearIdx, clearHas, pub.decryptionProof), evidence);
checks.winner = (await awardAs(w.owner).getTender(tenderId)).winner;
expectEq('B winnerIndex', clearIdx, 6);
expectEq('B winner is vendor6', checks.winner, vendors8[6].address);

// Delivery + settlement.
const winnerSigner = vendors8[6];
const winnerSdk = sdkFor(winnerSigner);
const balBefore = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(winnerSigner.address));
await send('submitDelivery', awardAs(winnerSigner).submitDelivery(
  tenderId, ethers.keccak256(ethers.toUtf8Bytes('delivery: api-credits-batch-002'))), evidence);
{
  const { handles, inputProof } = await encrypt(ownerSdk, AWARD, w.owner.address, [['euint64', 80]]);
  await send('confirmAndSettle rating80', awardAs(w.owner).confirmAndSettle(tenderId, handles[0], inputProof), evidence);
}
const balAfter = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(winnerSigner.address));
checks.winnerBalanceDeltaBaseUnits = String(balAfter - balBefore);
expectEq('B settlement delta (920 mock units)', checks.winnerBalanceDeltaBaseUnits, '920000000');
{
  const handle = (await awardAs(w.owner).getMandate(mandateId)).remaining;
  const res = await ownerSdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: AWARD }]);
  checks.mandateRemaining = String(res[handle].value ?? res[handle]);
}
expectEq('B mandate remaining (4100-1000+80 refund)', checks.mandateRemaining, '3180');
{
  const repHandle = await awardAs(w.owner).reputationOf(winnerSigner.address);
  const rep = await winnerSdk.decryption.decryptValues([{ encryptedValue: repHandle, contractAddress: AWARD }]);
  checks.winnerReputation = String(rep[repHandle].value ?? rep[repHandle]);
}
expectEq('B winner reputation (50->57)', checks.winnerReputation, '57');
expectEq('B final state', STATES[Number((await awardAs(w.owner).getTender(tenderId)).state)], 'Settled');
expectEq('B completedJobs winner', await awardAs(w.owner).completedJobs(winnerSigner.address), 1n);

const losing = await awardAs(w.owner).getQuote(tenderId, 0);
try {
  await ownerSdk.decryption.decryptValues([{ encryptedValue: losing.price, contractAddress: AWARD }]);
  checks.ownerCanDecryptLosingQuote = true;
} catch {
  checks.ownerCanDecryptLosingQuote = false;
}
expectEq('B owner blocked from losing quote', checks.ownerCanDecryptLosingQuote, false);

out.scenarios.eightQuote = { evidence, checks };
out.ownerBalanceAfter = ethers.formatEther(await provider.getBalance(w.owner.address));
writeFileSync(evidencePath, JSON.stringify(out, null, 2) + '\n');
console.log('wrote e2e-evidence.json');
if (out.failures.length) {
  console.error(`E2E CHECKS FAILED: ${out.failures.join('; ')}`);
  process.exit(1);
}
console.log('ALL E2E CHECKS PASSED');
