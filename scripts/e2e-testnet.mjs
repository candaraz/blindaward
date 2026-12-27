// BlindAward v2 end-to-end proof on BSC testnet (chain 97) with real Zama FHE.
// Roles are separate testnet wallets. Every step records its tx hash as evidence;
// award batch txs also record measured HCU (executor operator events, vendored
// prices — validated against the v1 measurement).
//
// Scenario A (3 quotes, equivalent to v1): speed-heavy weights -> vendorB
// (900, 5d) beats vendorA (800, 10d); vendorC (1200) is over the encrypted cap.
// Scenario B (8 quotes = MAX_QUOTES, the case that reverted on v1 with
// HCUTransactionLimitExceeded): same plaintexts as the v1 attempt, weights
// 50/20/30, expected winner index 6 (920, 4d). Award runs in 4 batches of 2.
// Only winnerIndex + hasWinner are publicly decrypted; prices/cap/weights/
// scores/reputation stay encrypted (ACL checks assert this).
//
// Re-running creates a fresh mandate/tenders on the same contract; if a run
// fails midway, reconcile on-chain state (mandate/tender counts, receipts in
// the partial evidence) before retrying — never blindly resubmit.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import {
  connect, loadWallets, loadVendorsEight, sdkFor, encrypt, artifact, send,
  hcuOfReceipt, HCU_GLOBAL_CAP, HCU_DEPTH_CAP,
  C_USDC_MOCK, USDC_MOCK, UNIT, ERC20_ABI, WRAPPER_ABI,
} from './lib.mjs';

const deployment = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url), 'utf8'));
const AWARD = deployment.blindAward;
const evidencePath = new URL('../e2e-evidence.json', import.meta.url);
if (existsSync(evidencePath) && process.env.FORCE_E2E !== '1') {
  const prev = JSON.parse(readFileSync(evidencePath, 'utf8'));
  if (prev.blindAward === AWARD && prev.version === 'v2' && prev.failures?.length === 0) {
    console.error('e2e-evidence.json already records a passing v2 run for this contract. Set FORCE_E2E=1 to re-run.');
    process.exit(2);
  }
}

const provider = await connect(); // asserts chainId 97 before anything is signed
const w = loadWallets(provider);
const vendors8 = loadVendorsEight(provider);
const { abi } = artifact('BlindAward');
const awardAs = (signer) => new ethers.Contract(AWARD, abi, signer);
const usdc = new ethers.Contract(USDC_MOCK, ERC20_ABI, w.owner);
const cusdc = new ethers.Contract(C_USDC_MOCK, WRAPPER_ABI, w.owner);
const STATES = ['Open', 'Awarding', 'Awarded', 'Delivered', 'Settled', 'Refunded', 'NoWinner', 'Cancelled'];

const out = {
  version: 'v2',
  at: new Date().toISOString(),
  chainId: 97,
  blindAward: AWARD,
  deployTx: deployment.deployTx,
  ownerBalanceBefore: ethers.formatEther(await provider.getBalance(w.owner.address)),
  scenarios: {},
  failures: [],
};
const fail = (msg) => { out.failures.push(msg); console.error(`ASSERT FAIL: ${msg}`); };
const expectEq = (label, actual, expected) => {
  if (String(actual) !== String(expected)) fail(`${label}: ${actual} != ${expected}`);
  else console.log(`ok ${label} = ${actual}`);
};

async function waitUntil(unixSeconds, label) {
  for (;;) {
    const block = await provider.getBlock('latest');
    const remain = unixSeconds - block.timestamp;
    if (remain <= 0) return;
    console.log(`${label}: waiting ${remain}s for chain time…`);
    await new Promise((r) => setTimeout(r, Math.min(remain + 2, 30) * 1000));
  }
}

/// Drive award batches (rotating drivers to prove permissionless) until Awarded.
/// Asserts cursor progression and per-batch HCU under both caps.
async function driveAward(tenderId, drivers, evidence, checks) {
  checks.batches = [];
  for (let i = 0; i < 10; i++) {
    const t = await awardAs(w.owner).getTender(tenderId);
    const state = Number(t.state);
    if (state === 2) break;
    if (state !== 0 && state !== 1) { fail(`driveAward: unexpected state ${STATES[state]}`); break; }
    const driver = drivers[i % drivers.length];
    const receipt = await send(
      `closeAndAward batch ${i + 1} (driver ${driver.label})`,
      awardAs(driver.signer).closeAndAward(tenderId),
      evidence,
    );
    const hcu = await hcuOfReceipt(receipt);
    const [processed, total] = await awardAs(w.owner).awardProgress(tenderId);
    const stateAfter = Number((await awardAs(w.owner).getTender(tenderId)).state);
    const entry = {
      tx: receipt.hash,
      gasUsed: receipt.gasUsed.toString(),
      globalHCU: hcu.globalHCU,
      maxHCUDepth: hcu.maxHCUDepth,
      processed: Number(processed),
      total: Number(total),
      stateAfter: STATES[stateAfter],
    };
    checks.batches.push(entry);
    evidence[evidence.length - 1].hcu = hcu;
    console.log(`  batch: processed ${processed}/${total}, state ${STATES[stateAfter]}, HCU ${hcu.globalHCU}/${HCU_GLOBAL_CAP} depth ${hcu.maxHCUDepth}/${HCU_DEPTH_CAP}`);
    if (hcu.globalHCU >= HCU_GLOBAL_CAP) fail(`batch globalHCU ${hcu.globalHCU} >= cap`);
    if (hcu.maxHCUDepth >= HCU_DEPTH_CAP) fail(`batch depthHCU ${hcu.maxHCUDepth} >= cap`);
    if (Number(processed) < Number(total) && stateAfter !== 1) fail('partial batch did not leave state Awarding');
    if (Number(processed) === Number(total) && stateAfter !== 2) fail('final batch did not reach Awarded');
  }
  const finalState = Number((await awardAs(w.owner).getTender(tenderId)).state);
  expectEq('state after award batches', STATES[finalState], 'Awarded');
}

async function finalize(tenderId, evidence, checks) {
  const [idxHandle, hasHandle] = await awardAs(w.owner).awardHandles(tenderId);
  const ownerSdk = sdkFor(w.owner);
  const pub = await ownerSdk.decryption.decryptPublicValues([idxHandle, hasHandle]);
  const clearIdx = Number(pub.clearValues[idxHandle].value ?? pub.clearValues[idxHandle]);
  const clearHas = Boolean(pub.clearValues[hasHandle].value ?? pub.clearValues[hasHandle]);
  console.log(`public decrypt: winnerIndex=${clearIdx} hasWinner=${clearHas}`);
  checks.winnerIndex = clearIdx;
  checks.hasWinner = clearHas;
  await send('finalizeWinner', awardAs(w.agent).finalizeWinner(tenderId, clearIdx, clearHas, pub.decryptionProof), evidence);
  const tender = await awardAs(w.owner).getTender(tenderId);
  checks.winner = tender.winner;
  return { clearIdx, clearHas, winner: tender.winner };
}

async function decryptOwner(handle) {
  const sdk = sdkFor(w.owner);
  const res = await sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: AWARD }]);
  return String(res[handle].value ?? res[handle]);
}

try {
  // 1. Gas for roles if needed (0.002 tBNB covers many FHE txs at ~0.1 gwei).
  const allRoles = [
    ...Object.entries(w).filter(([role]) => role !== 'owner').map(([role, s]) => [role, s]),
    ...vendors8.map((s, i) => [`vendor${i}`, s]),
  ];
  const setupEvidence = [];
  for (const [role, signer] of allRoles) {
    const bal = await provider.getBalance(signer.address);
    if (bal < ethers.parseEther('0.001')) {
      await send(`fund ${role}`, w.owner.sendTransaction({ to: signer.address, value: ethers.parseEther('0.002') }), setupEvidence);
    }
  }
  out.setupEvidence = setupEvidence;

  // 2. Owner mints mock USDC and shields it into cUSDCMock.
  await send('mint USDCMock', usdc.mint(w.owner.address, 10_000n * UNIT), setupEvidence);
  await send('approve wrapper', usdc.approve(C_USDC_MOCK, 10_000n * UNIT), setupEvidence);
  await send('wrap to cUSDCMock', cusdc.wrap(w.owner.address, 10_000n * UNIT), setupEvidence);

  // 3. Short-lived operator approval (1h) so BlindAward can escrow the mandate.
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  await send('setOperator 1h', cusdc.setOperator(AWARD, expiry), setupEvidence);

  // 4. Mandate: budget 5000, per-tender cap 1000 (both encrypted).
  const ownerSdk = sdkFor(w.owner);
  {
    const { handles, inputProof } = await encrypt(ownerSdk, AWARD, w.owner.address, [
      ['euint64', 5000], ['euint64', 1000],
    ]);
    await send('createMandate', awardAs(w.owner).createMandate(w.agent.address, handles[0], handles[1], inputProof), setupEvidence);
  }
  const mandateId = (await awardAs(w.owner).mandateCount()) - 1n;
  out.mandateId = String(mandateId);
  console.log(`mandate ${mandateId}`);

  const agentSdk = sdkFor(w.agent);
  async function createTender(label, weights, quoteWindowSeconds, evidence) {
    const { handles, inputProof } = await encrypt(agentSdk, AWARD, w.agent.address, [
      ['euint64', 1000], ['euint16', weights[0]], ['euint16', weights[1]], ['euint16', weights[2]],
    ]);
    const specHash = ethers.keccak256(ethers.toUtf8Bytes(`BlindAward v2 ${label}: 1000 API credits, delivery proof by hash`));
    const maxDays = 30;
    await send(`createTender ${label}`, awardAs(w.agent).createTender(
      mandateId, handles[0], handles[1], handles[2], handles[3], inputProof,
      specHash, quoteWindowSeconds, maxDays * 86_400, 3600, maxDays,
    ), evidence);
    return (await awardAs(w.owner).tenderCount()) - 1n;
  }

  async function quote(signer, label, tenderId, price, days, evidence) {
    const sdk = sdkFor(signer);
    const { handles, inputProof } = await encrypt(sdk, AWARD, signer.address, [
      ['euint64', price], ['euint64', days],
    ]);
    await send(`quote ${label} ${price}/${days}d`, awardAs(signer).submitQuote(tenderId, handles[0], handles[1], inputProof), evidence);
  }

  // ------------------------------------------------ Scenario A: 3 quotes
  {
    const evidence = [];
    const checks = { weights: [10, 10, 80], quotes: [['vendorA', 800, 10], ['vendorB', 900, 5], ['vendorC', 1200, 1]] };
    const tenderId = await createTender('scenarioA-3quote', [10, 10, 80], 180, evidence);
    checks.tenderId = String(tenderId);
    for (const [role, price, days] of checks.quotes) {
      await quote(w[role], role, tenderId, price, days, evidence);
    }
    const t = await awardAs(w.owner).getTender(tenderId);
    await waitUntil(Number(t.quoteDeadline) + 3, 'scenarioA');
    await driveAward(tenderId, [
      { label: 'agent', signer: w.agent },
      { label: 'auditor(stranger)', signer: w.auditor },
    ], evidence, checks);
    expectEq('A batch count', checks.batches.length, 2);
    const { clearIdx, winner } = await finalize(tenderId, evidence, checks);
    expectEq('A winnerIndex', clearIdx, 1);
    expectEq('A winner is vendorB', winner, w.vendorB.address);

    const winnerSdk = sdkFor(w.vendorB);
    const balBefore = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(w.vendorB.address));
    const deliveryHash = ethers.keccak256(ethers.toUtf8Bytes('delivery: api-credits-batch-001'));
    await send('submitDelivery', awardAs(w.vendorB).submitDelivery(tenderId, deliveryHash), evidence);
    {
      const { handles, inputProof } = await encrypt(ownerSdk, AWARD, w.owner.address, [['euint64', 90]]);
      await send('confirmAndSettle rating90', awardAs(w.owner).confirmAndSettle(tenderId, handles[0], inputProof), evidence);
    }
    const balAfter = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(w.vendorB.address));
    checks.winnerBalanceDeltaBaseUnits = String(balAfter - balBefore);
    expectEq('A settlement delta (900 mock units)', checks.winnerBalanceDeltaBaseUnits, '900000000');
    checks.mandateRemaining = await decryptOwner((await awardAs(w.owner).getMandate(mandateId)).remaining);
    expectEq('A mandate remaining (5000-1000+100 refund)', checks.mandateRemaining, '4100');
    const repHandle = await awardAs(w.owner).reputationOf(w.vendorB.address);
    const rep = await winnerSdk.decryption.decryptValues([{ encryptedValue: repHandle, contractAddress: AWARD }]);
    checks.winnerReputation = String(rep[repHandle].value ?? rep[repHandle]);
    expectEq('A winner reputation (50->60)', checks.winnerReputation, '60');
    expectEq('A final state', STATES[Number((await awardAs(w.owner).getTender(tenderId)).state)], 'Settled');

    // ACL: owner must NOT decrypt the losing quote.
    const losing = await awardAs(w.owner).getQuote(tenderId, 0);
    try {
      await ownerSdk.decryption.decryptValues([{ encryptedValue: losing.price, contractAddress: AWARD }]);
      checks.ownerCanDecryptLosingQuote = true;
    } catch {
      checks.ownerCanDecryptLosingQuote = false;
    }
    expectEq('A owner blocked from losing quote', checks.ownerCanDecryptLosingQuote, false);

    // Auditor selective disclosure on this tender.
    const auditorSdk = sdkFor(w.auditor);
    const capHandle = (await awardAs(w.owner).getTender(tenderId)).cap;
    try {
      await auditorSdk.decryption.decryptValues([{ encryptedValue: capHandle, contractAddress: AWARD }]);
      checks.auditorDecryptCapBeforeGrant = true;
    } catch {
      checks.auditorDecryptCapBeforeGrant = false;
    }
    expectEq('A auditor blocked before grant', checks.auditorDecryptCapBeforeGrant, false);
    await send('grantAuditor', awardAs(w.owner).grantAuditor(tenderId, w.auditor.address), evidence);
    const capDec = await auditorSdk.decryption.decryptValues([{ encryptedValue: capHandle, contractAddress: AWARD }]);
    checks.auditorCapAfterGrant = String(capDec[capHandle].value ?? capDec[capHandle]);
    expectEq('A auditor cap after grant', checks.auditorCapAfterGrant, '1000');

    out.scenarios.threeQuote = { evidence, checks };
  }

  // ------------------------------------------------ Scenario B: 8 quotes
  {
    const evidence = [];
    const quotesPlain = [
      [950, 20], [700, 25], [850, 7], [1200, 2],
      [600, 35], [780, 10], [920, 4], [500, 28],
    ];
    const checks = {
      weights: [50, 20, 30],
      quotesPlaintext: quotesPlain.map(([price, days], index) => ({ index, price, deliveryDays: days })),
      expectedWinnerIndex: 6,
      note: 'Same plaintexts/weights as the v1 eight-quote attempt that reverted HCUTransactionLimitExceeded (eight-quote-evidence.json).',
    };
    const tenderId = await createTender('scenarioB-8quote', [50, 20, 30], 420, evidence);
    checks.tenderId = String(tenderId);
    // Quotes sequentially: 4 parallel SDK encryptions timed out against the
    // relayer/RPC in the first v2 run (see e2e-resume-b.mjs). Sequential
    // quotes take ~21s each, well inside the 420s window.
    for (let i = 0; i < 8; i++) {
      await quote(vendors8[i], `vendor${i}`, tenderId, quotesPlain[i][0], quotesPlain[i][1], evidence);
    }
    expectEq('B quote count', (await awardAs(w.owner).getTender(tenderId)).quoteCount, 8n);
    const t = await awardAs(w.owner).getTender(tenderId);
    await waitUntil(Number(t.quoteDeadline) + 3, 'scenarioB');
    await driveAward(tenderId, [
      { label: 'agent', signer: w.agent },
      { label: 'auditor(stranger)', signer: w.auditor },
      { label: 'owner', signer: w.owner },
      { label: 'agent', signer: w.agent },
    ], evidence, checks);
    expectEq('B batch count', checks.batches.length, 4);
    const { clearIdx, winner } = await finalize(tenderId, evidence, checks);
    expectEq('B winnerIndex', clearIdx, 6);
    expectEq('B winner is vendor6', winner, vendors8[6].address);

    const winnerSigner = vendors8[6];
    const winnerSdk = sdkFor(winnerSigner);
    const balBefore = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(winnerSigner.address));
    const deliveryHash = ethers.keccak256(ethers.toUtf8Bytes('delivery: api-credits-batch-002'));
    await send('submitDelivery', awardAs(winnerSigner).submitDelivery(tenderId, deliveryHash), evidence);
    {
      const { handles, inputProof } = await encrypt(ownerSdk, AWARD, w.owner.address, [['euint64', 80]]);
      await send('confirmAndSettle rating80', awardAs(w.owner).confirmAndSettle(tenderId, handles[0], inputProof), evidence);
    }
    const balAfter = BigInt(await winnerSdk.createToken(C_USDC_MOCK).balanceOf(winnerSigner.address));
    checks.winnerBalanceDeltaBaseUnits = String(balAfter - balBefore);
    expectEq('B settlement delta (920 mock units)', checks.winnerBalanceDeltaBaseUnits, '920000000');
    checks.mandateRemaining = await decryptOwner((await awardAs(w.owner).getMandate(mandateId)).remaining);
    expectEq('B mandate remaining (4100-1000+80 refund)', checks.mandateRemaining, '3180');
    const repHandle = await awardAs(w.owner).reputationOf(winnerSigner.address);
    const rep = await winnerSdk.decryption.decryptValues([{ encryptedValue: repHandle, contractAddress: AWARD }]);
    checks.winnerReputation = String(rep[repHandle].value ?? rep[repHandle]);
    expectEq('B winner reputation (50->57)', checks.winnerReputation, '57');
    expectEq('B final state', STATES[Number((await awardAs(w.owner).getTender(tenderId)).state)], 'Settled');
    expectEq('B completedJobs winner', await awardAs(w.owner).completedJobs(winnerSigner.address), 1n);

    // ACL: owner must NOT decrypt a losing quote in the 8-quote tender either.
    const losing = await awardAs(w.owner).getQuote(tenderId, 0);
    try {
      await ownerSdk.decryption.decryptValues([{ encryptedValue: losing.price, contractAddress: AWARD }]);
      checks.ownerCanDecryptLosingQuote = true;
    } catch {
      checks.ownerCanDecryptLosingQuote = false;
    }
    expectEq('B owner blocked from losing quote', checks.ownerCanDecryptLosingQuote, false);

    out.scenarios.eightQuote = { evidence, checks };
  }
} catch (err) {
  out.failures.push(`exception: ${err.shortMessage ?? err.message}`);
  console.error(err);
}

out.ownerBalanceAfter = ethers.formatEther(await provider.getBalance(w.owner.address));
writeFileSync(evidencePath, JSON.stringify(out, null, 2) + '\n');
console.log('wrote e2e-evidence.json');
if (out.failures.length) {
  console.error(`E2E CHECKS FAILED: ${out.failures.join('; ')}`);
  process.exit(1);
}
console.log('ALL E2E CHECKS PASSED');
