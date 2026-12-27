// BlindAward v2 extra on-chain scenarios on BSC testnet (chain 97), real Zama FHE.
// Complements e2e-testnet.mjs (3-quote + 8-quote awards) with:
//   A. No-winner refund: every quote over the encrypted cap -> hasWinner=false
//      -> state NoWinner -> reserved cap returns to the mandate in full.
//   B. Weight flip: identical quotes from the same two vendors in two tenders;
//      speed-dominant weights (10/10/80) pick the fast expensive vendor,
//      price-dominant weights (80/10/10) pick the cheap slower vendor.
//      Both tenders are settled after both awards finalize, so the reputation
//      update from settlement cannot contaminate the second award's scoring.
//
// Reuses mandate 0 from the v2 E2E (remaining/perTenderCap decrypted and
// asserted before anything is sent; peak reservation is 2000 of the remaining
// budget). Mock tokens only, no value. Evidence is rewritten after every tx so
// a mid-run failure leaves receipts for reconciliation; never blindly re-run —
// reconcile tender/mandate state first (guard below refuses a plain re-run).
//
// Scoring (contracts/BlindAward.sol closeAndAward):
//   priceScore = min(cap - price, 10000) >> 7      (buckets of 128; max 7 @ cap 1000)
//   speedScore = floor((maxDays - days) * 100 / maxDays)
//   score      = wPrice*priceScore + wQuality*reputation + wSpeed*speedScore
// Quotes chosen for a deterministic flip despite the coarse priceScore (F-08):
//   vendorA 100/10d: priceScore 7, speedScore 66; vendorC 900/5d: 0 / 83.
//   Both reputations 50 (decrypted + asserted before sending).
//   10/10/80: A 70+500+5280=5850   C 0+500+6640=7140  -> C wins (margin 1290)
//   80/10/10: A 560+500+660=1720   C 0+500+830=1330   -> A wins (margin 390)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import {
  connect, loadWallets, sdkFor, encrypt, artifact, send,
  hcuOfReceipt, HCU_GLOBAL_CAP, HCU_DEPTH_CAP, C_USDC_MOCK,
} from './lib.mjs';

const deployment = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url), 'utf8'));
const AWARD = deployment.blindAward;
const evidencePath = new URL('../scenarios-evidence.json', import.meta.url);
if (existsSync(evidencePath) && process.env.FORCE_SCENARIOS !== '1') {
  console.error('scenarios-evidence.json already exists. Reconcile on-chain state (tender count, receipts in the file) before any re-run; set FORCE_SCENARIOS=1 only after that.');
  process.exit(2);
}

const MANDATE_ID = 0n; // v2 E2E mandate; remaining asserted below before use
const CAP = 1000;
const MAX_DAYS = 30;
const QUOTE_WINDOW = 150; // seconds; sequential quote encryption fits easily
const STATES = ['Open', 'Awarding', 'Awarded', 'Delivered', 'Settled', 'Refunded', 'NoWinner', 'Cancelled'];

const provider = await connect(); // asserts chainId 97 before anything is signed
const w = loadWallets(provider);
const { abi } = artifact('BlindAward');
const awardAs = (signer) => new ethers.Contract(AWARD, abi, signer);
const award = awardAs(w.owner);

const out = {
  version: 'v2-scenarios-extra',
  at: new Date().toISOString(),
  chainId: 97,
  blindAward: AWARD,
  deployTx: deployment.deployTx,
  mandateId: String(MANDATE_ID),
  mandateNote: 'Reuses the v2 E2E mandate (id 0); remaining and perTenderCap decrypted by owner and asserted before the first tx. Mock cUSDCMock only, no monetary value.',
  balancesBefore: {},
  setupEvidence: [],
  scenarios: {},
  failures: [],
};
const save = () => writeFileSync(evidencePath, JSON.stringify(out, null, 2) + '\n');
const fail = (msg) => { out.failures.push(msg); console.error(`ASSERT FAIL: ${msg}`); save(); };
const expectEq = (label, actual, expected) => {
  if (String(actual) !== String(expected)) fail(`${label}: ${actual} != ${expected}`);
  else console.log(`ok ${label} = ${actual}`);
};
async function tx(label, txPromise, evidence) {
  const receipt = await send(label, txPromise, evidence);
  save(); // partial evidence on disk after every mined tx, for reconciliation
  return receipt;
}
async function balances() {
  const b = {};
  for (const role of ['owner', 'agent', 'vendorA', 'vendorC', 'auditor']) {
    b[role] = ethers.formatEther(await provider.getBalance(w[role].address));
  }
  return b;
}
async function decryptAs(signer, handle) {
  const sdk = sdkFor(signer);
  const res = await sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: AWARD }]);
  return String(res[handle].value ?? res[handle]);
}
const mandateRemaining = async () => decryptAs(w.owner, (await award.getMandate(MANDATE_ID)).remaining);
async function waitUntil(unixSeconds, label) {
  for (;;) {
    const block = await provider.getBlock('latest');
    const remain = unixSeconds - block.timestamp;
    if (remain <= 0) return;
    console.log(`${label}: waiting ${remain}s for chain time…`);
    await new Promise((r) => setTimeout(r, Math.min(remain + 2, 30) * 1000));
  }
}

/// Exact replica of the contract scoring, for pre-flight expectation + evidence.
function scoreMath(weights, quotes) {
  return quotes.map((q) => {
    const eligible = q.price <= CAP && q.days <= MAX_DAYS;
    const priceScore = eligible && q.price <= CAP ? Math.min(CAP - q.price, 10_000) >> 7 : 0;
    const speedScore = q.days <= MAX_DAYS ? Math.floor(((MAX_DAYS - q.days) * 100) / MAX_DAYS) : 0;
    const score = weights[0] * priceScore + weights[1] * q.reputation + weights[2] * speedScore;
    return { ...q, eligible, priceScore, speedScore, score };
  });
}
function expectedWinner(scored) {
  let best = -1;
  let bestScore = -1;
  scored.forEach((q, i) => {
    if (q.eligible && q.score > bestScore) { best = i; bestScore = q.score; } // ties keep earlier, as on-chain
  });
  return best;
}

const agentSdk = sdkFor(w.agent);
async function createTender(label, weights, evidence) {
  const { handles, inputProof } = await encrypt(agentSdk, AWARD, w.agent.address, [
    ['euint64', CAP], ['euint16', weights[0]], ['euint16', weights[1]], ['euint16', weights[2]],
  ]);
  const specHash = ethers.keccak256(ethers.toUtf8Bytes(`BlindAward v2 scenarios-extra ${label}: mock procurement, delivery proof by hash`));
  await tx(`createTender ${label}`, awardAs(w.agent).createTender(
    MANDATE_ID, handles[0], handles[1], handles[2], handles[3], inputProof,
    specHash, QUOTE_WINDOW, MAX_DAYS * 86_400, 3600, MAX_DAYS,
  ), evidence);
  return (await award.tenderCount()) - 1n;
}
async function quote(role, tenderId, price, days, evidence) {
  const signer = w[role];
  const sdk = sdkFor(signer);
  const { handles, inputProof } = await encrypt(sdk, AWARD, signer.address, [
    ['euint64', price], ['euint64', days],
  ]);
  await tx(`quote ${role} ${price}/${days}d`, awardAs(signer).submitQuote(tenderId, handles[0], handles[1], inputProof), evidence);
}
async function driveAward(tenderId, driver, evidence, checks) {
  checks.batches = [];
  for (let i = 0; i < 10; i++) {
    const state = Number((await award.getTender(tenderId)).state);
    if (state === 2) break;
    if (state !== 0 && state !== 1) { fail(`driveAward tender ${tenderId}: unexpected state ${STATES[state]}`); break; }
    const receipt = await tx(`closeAndAward batch ${i + 1} (driver ${driver.label})`,
      awardAs(driver.signer).closeAndAward(tenderId), evidence);
    const hcu = await hcuOfReceipt(receipt);
    const [processed, total] = await award.awardProgress(tenderId);
    const stateAfter = Number((await award.getTender(tenderId)).state);
    checks.batches.push({
      tx: receipt.hash, gasUsed: receipt.gasUsed.toString(),
      globalHCU: hcu.globalHCU, maxHCUDepth: hcu.maxHCUDepth,
      processed: Number(processed), total: Number(total), stateAfter: STATES[stateAfter],
    });
    evidence[evidence.length - 1].hcu = hcu;
    save();
    console.log(`  batch: processed ${processed}/${total}, state ${STATES[stateAfter]}, HCU ${hcu.globalHCU}/${HCU_GLOBAL_CAP} depth ${hcu.maxHCUDepth}/${HCU_DEPTH_CAP}`);
    if (hcu.globalHCU >= HCU_GLOBAL_CAP) fail(`batch globalHCU ${hcu.globalHCU} >= cap`);
    if (hcu.maxHCUDepth >= HCU_DEPTH_CAP) fail(`batch depthHCU ${hcu.maxHCUDepth} >= cap`);
  }
  expectEq(`tender ${tenderId} state after award batches`, STATES[Number((await award.getTender(tenderId)).state)], 'Awarded');
}
async function finalize(tenderId, evidence, checks) {
  const [idxHandle, hasHandle] = await award.awardHandles(tenderId);
  const pub = await sdkFor(w.owner).decryption.decryptPublicValues([idxHandle, hasHandle]);
  const clearIdx = Number(pub.clearValues[idxHandle].value ?? pub.clearValues[idxHandle]);
  const clearHas = Boolean(pub.clearValues[hasHandle].value ?? pub.clearValues[hasHandle]);
  console.log(`public decrypt tender ${tenderId}: winnerIndex=${clearIdx} hasWinner=${clearHas}`);
  checks.winnerIndex = clearIdx;
  checks.hasWinner = clearHas;
  await tx('finalizeWinner', awardAs(w.agent).finalizeWinner(tenderId, clearIdx, clearHas, pub.decryptionProof), evidence);
  const tender = await award.getTender(tenderId);
  checks.winner = tender.winner;
  checks.stateAfterFinalize = STATES[Number(tender.state)];
  return { clearIdx, clearHas, winner: tender.winner };
}
async function runTender({ key, label, weights, quotes, driver, expectedIdx, expectedHas }) {
  const evidence = [];
  const checks = {
    weights,
    quotesPlaintext: quotes.map((q, index) => ({ index, vendor: q.role, price: q.price, deliveryDays: q.days })),
    expectedWinnerIndex: expectedIdx,
    expectedHasWinner: expectedHas,
  };
  out.scenarios[key] = { evidence, checks };
  checks.mandateRemainingBefore = await mandateRemaining();
  const tenderId = await createTender(label, weights, evidence);
  checks.tenderId = String(tenderId);
  console.log(`${label}: tender ${tenderId}`);
  checks.tenderCapDecryptedByOwner = await decryptAs(w.owner, (await award.getTender(tenderId)).cap);
  expectEq(`${label} effective cap (not clamped)`, checks.tenderCapDecryptedByOwner, CAP);
  checks.mandateRemainingAfterReserve = await mandateRemaining();
  expectEq(`${label} remaining after reserve`, checks.mandateRemainingAfterReserve,
    String(BigInt(checks.mandateRemainingBefore) - BigInt(CAP)));
  for (const q of quotes) await quote(q.role, tenderId, q.price, q.days, evidence); // sequential: parallel encryption timed out in E2E run 1
  expectEq(`${label} quote count`, (await award.getTender(tenderId)).quoteCount, quotes.length);
  await waitUntil(Number((await award.getTender(tenderId)).quoteDeadline) + 3, label);
  await driveAward(tenderId, driver, evidence, checks);
  const { clearIdx, clearHas } = await finalize(tenderId, evidence, checks);
  expectEq(`${label} hasWinner`, clearHas, expectedHas);
  if (expectedHas) expectEq(`${label} winnerIndex`, clearIdx, expectedIdx);
  checks.mandateRemainingAfterFinalize = await mandateRemaining();
  save();
  return { tenderId, checks };
}

try {
  out.balancesBefore = await balances();
  console.log('balances before', out.balancesBefore);

  // ---- Pre-flight: mandate, reputations, score math. Abort before any tx if
  // the deterministic expectations do not hold on live state.
  const mandate = await award.getMandate(MANDATE_ID);
  if (!mandate.active) throw new Error('mandate 0 inactive; aborting before any tx');
  if (mandate.owner !== w.owner.address || mandate.agent !== w.agent.address) {
    throw new Error('mandate 0 owner/agent do not match project wallets; aborting');
  }
  const remaining0 = BigInt(await mandateRemaining());
  const perTenderCap = BigInt(await decryptAs(w.owner, mandate.perTenderCap));
  out.mandateRemainingBefore = String(remaining0);
  out.mandatePerTenderCap = String(perTenderCap);
  out.tenderCountBefore = String(await award.tenderCount());
  console.log(`mandate 0 remaining=${remaining0} perTenderCap=${perTenderCap} tenderCount=${out.tenderCountBefore}`);
  if (perTenderCap < BigInt(CAP)) throw new Error(`perTenderCap ${perTenderCap} < ${CAP}; cap would clamp, aborting`);
  if (remaining0 < 2100n) throw new Error(`remaining ${remaining0} < 2100 needed for peak reservation; aborting`);

  const repA = Number(await decryptAs(w.vendorA, await award.reputationOf(w.vendorA.address)));
  const repC = Number(await decryptAs(w.vendorC, await award.reputationOf(w.vendorC.address)));
  out.reputationsBefore = { vendorA: repA, vendorC: repC };
  console.log(`reputations vendorA=${repA} vendorC=${repC}`);

  const flipQuotes = [
    { role: 'vendorA', price: 100, days: 10, reputation: repA },
    { role: 'vendorC', price: 900, days: 5, reputation: repC },
  ];
  const speedScored = scoreMath([10, 10, 80], flipQuotes);
  const priceScored = scoreMath([80, 10, 10], flipQuotes);
  const speedWinner = expectedWinner(speedScored);
  const priceWinner = expectedWinner(priceScored);
  const margin = (s) => Math.abs(s[0].score - s[1].score);
  out.scoreMath = {
    formula: 'score = wPrice*(min(cap-price,10000)>>7) + wQuality*reputation + wSpeed*floor((maxDays-days)*100/maxDays); eligible iff price<=cap and days<=maxDays; ties keep earlier quote',
    cap: CAP, maxDeliveryDays: MAX_DAYS,
    identicalQuotes: flipQuotes,
    speedDominant: { weights: [10, 10, 80], scored: speedScored, expectedWinnerIndex: speedWinner, margin: margin(speedScored) },
    priceDominant: { weights: [80, 10, 10], scored: priceScored, expectedWinnerIndex: priceWinner, margin: margin(priceScored) },
    note: 'priceScore is coarse (F-08): max 7 at cap 1000 vs speedScore 0..100. Flip made deterministic with a wide price gap (100 vs 900 -> priceScore 7 vs 0) and a narrow speed gap (10d vs 5d -> speedScore 66 vs 83), equal reputations.',
  };
  console.log('scoreMath speed', JSON.stringify(speedScored), 'winner', speedWinner);
  console.log('scoreMath price', JSON.stringify(priceScored), 'winner', priceWinner);
  if (speedWinner !== 1 || priceWinner !== 0 || margin(speedScored) < 100 || margin(priceScored) < 100) {
    throw new Error('score math does not give a deterministic flip with margin >=100; aborting before any tx');
  }
  save();

  // ---- Gas top-up only if a role is nearly empty (recorded; normally none).
  for (const role of ['agent', 'vendorA', 'vendorC', 'auditor']) {
    const bal = await provider.getBalance(w[role].address);
    if (bal < ethers.parseEther('0.0004')) {
      await tx(`fund ${role}`, w.owner.sendTransaction({ to: w[role].address, value: ethers.parseEther('0.001') }), out.setupEvidence);
    }
  }

  // ---- A. No-winner refund: both quotes over cap.
  const a = await runTender({
    key: 'noWinnerRefund',
    label: 'no-winner-refund',
    weights: [50, 20, 30],
    quotes: [
      { role: 'vendorA', price: 1200, days: 5 },
      { role: 'vendorC', price: 1500, days: 3 },
    ],
    driver: { label: 'auditor(stranger)', signer: w.auditor },
    expectedIdx: 0,
    expectedHas: false,
  });
  a.checks.note = 'Both quotes over the 1000 cap (1200, 1500); delivery days within maxDays, so price alone makes them ineligible.';
  expectEq('A state after finalize', a.checks.stateAfterFinalize, 'NoWinner');
  expectEq('A winner is zero address', a.checks.winner, ethers.ZeroAddress);
  expectEq('A remaining fully refunded to before-tender value',
    a.checks.mandateRemainingAfterFinalize, a.checks.mandateRemainingBefore);
  expectEq('A remaining equals pre-run remaining', a.checks.mandateRemainingAfterFinalize, String(remaining0));

  // ---- B1. Speed-dominant weights, identical quotes -> fast vendorC (index 1).
  const b1 = await runTender({
    key: 'weightFlipSpeedDominant',
    label: 'weight-flip-speed',
    weights: [10, 10, 80],
    quotes: flipQuotes.map(({ role, price, days }) => ({ role, price, days })),
    driver: { label: 'agent', signer: w.agent },
    expectedIdx: 1,
    expectedHas: true,
  });
  expectEq('B1 winner is vendorC', b1.checks.winner, w.vendorC.address);
  expectEq('B1 state after finalize', b1.checks.stateAfterFinalize, 'Awarded');
  expectEq('B1 remaining still reserved after finalize',
    b1.checks.mandateRemainingAfterFinalize, String(remaining0 - BigInt(CAP)));

  // ---- B2. Price-dominant weights, identical quotes -> cheap vendorA (index 0).
  const b2 = await runTender({
    key: 'weightFlipPriceDominant',
    label: 'weight-flip-price',
    weights: [80, 10, 10],
    quotes: flipQuotes.map(({ role, price, days }) => ({ role, price, days })),
    driver: { label: 'owner', signer: w.owner },
    expectedIdx: 0,
    expectedHas: true,
  });
  expectEq('B2 winner is vendorA', b2.checks.winner, w.vendorA.address);
  expectEq('B2 state after finalize', b2.checks.stateAfterFinalize, 'Awarded');
  expectEq('B2 remaining after both reserves',
    b2.checks.mandateRemainingAfterFinalize, String(remaining0 - 2n * BigInt(CAP)));
  out.flipProven = b1.checks.winnerIndex !== b2.checks.winnerIndex
    && b1.checks.winner !== b2.checks.winner;
  expectEq('B winner flips with weights on identical quotes', out.flipProven, true);

  // ---- Settlement of both flip tenders (only now, after both awards, so the
  // reputation EMA cannot affect either score). Rating 90 for both winners.
  const settleEvidence = [];
  const settleChecks = {};
  out.scenarios.settlement = { evidence: settleEvidence, checks: settleChecks };
  const rating = 90;
  for (const [tag, run, role, price] of [
    ['B1', b1, 'vendorC', 900],
    ['B2', b2, 'vendorA', 100],
  ]) {
    const winnerSdk = sdkFor(w[role]);
    const balBefore = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(w[role].address));
    const deliveryHash = ethers.keccak256(ethers.toUtf8Bytes(`delivery: scenarios-extra ${tag}`));
    await tx(`${tag} submitDelivery`, awardAs(w[role]).submitDelivery(run.tenderId, deliveryHash), settleEvidence);
    const { handles, inputProof } = await encrypt(sdkFor(w.owner), AWARD, w.owner.address, [['euint64', rating]]);
    await tx(`${tag} confirmAndSettle rating${rating}`, awardAs(w.owner).confirmAndSettle(run.tenderId, handles[0], inputProof), settleEvidence);
    const balAfter = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(w[role].address));
    const repBefore = role === 'vendorA' ? repA : repC;
    const repAfter = Number(await decryptAs(w[role], await award.reputationOf(w[role].address)));
    settleChecks[tag] = {
      tenderId: String(run.tenderId), winner: role, price,
      winnerBalanceDeltaBaseUnits: String(balAfter - balBefore),
      mandateRemainingAfter: await mandateRemaining(),
      reputationBefore: repBefore, reputationAfter: repAfter,
      completedJobs: String(await award.completedJobs(w[role].address)),
      state: STATES[Number((await award.getTender(run.tenderId)).state)],
    };
    expectEq(`${tag} settlement delta (${price} mock units)`, settleChecks[tag].winnerBalanceDeltaBaseUnits, String(BigInt(price) * 1_000_000n));
    expectEq(`${tag} final state`, settleChecks[tag].state, 'Settled');
    expectEq(`${tag} reputation EMA`, repAfter, Math.floor((repBefore * 3 + rating) / 4));
    save();
  }
  expectEq('final remaining = before - 900 - 100 paid out',
    settleChecks.B2.mandateRemainingAfter, String(remaining0 - 1000n));
} catch (err) {
  out.failures.push(`exception: ${err.shortMessage ?? err.message}`);
  console.error(err);
}

out.balancesAfter = await balances();
out.tenderCountAfter = String(await award.tenderCount());
let totalGas = 0n;
for (const list of [out.setupEvidence, ...Object.values(out.scenarios).map((s) => s.evidence)]) {
  for (const e of list) totalGas += BigInt(e.gasUsed);
}
out.totalGasUsed = String(totalGas);
save();
console.log('balances after', out.balancesAfter);
console.log(`total gas ${totalGas}, wrote scenarios-evidence.json`);
if (out.failures.length) {
  console.error(`SCENARIO CHECKS FAILED: ${out.failures.join('; ')}`);
  process.exit(1);
}
console.log('ALL SCENARIO CHECKS PASSED');
process.exit(0); // SDK/provider handles otherwise keep the process alive after completion
