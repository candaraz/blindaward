// BlindAward end-to-end proof on BSC testnet (chain 97) with real Zama FHE.
// Roles are separate testnet wallets. Every step records its tx hash as evidence.
// Scenario: speed-heavy weights -> vendorB (900, 5d) beats vendorA (800, 10d);
// vendorC (1200) is over the encrypted cap and ineligible. Only the winner
// index is publicly decrypted; prices/cap/weights/scores stay encrypted.
import { readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import {
  connect, loadWallets, sdkFor, encrypt, artifact, send,
  C_USDC_MOCK, USDC_MOCK, UNIT, ERC20_ABI, WRAPPER_ABI,
} from './lib.mjs';

const deployment = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url), 'utf8'));
const AWARD = deployment.blindAward;
const evidence = [];
const checks = {};

const provider = await connect();
const w = loadWallets(provider);
const { abi } = artifact('BlindAward');
const awardAs = (signer) => new ethers.Contract(AWARD, abi, signer);
const usdc = new ethers.Contract(USDC_MOCK, ERC20_ABI, w.owner);
const cusdc = new ethers.Contract(C_USDC_MOCK, WRAPPER_ABI, w.owner);

// 1. Gas for roles (small tBNB transfers from owner; BSC testnet gas is ~0.1 gwei,
//    so 0.002 tBNB per role covers many FHE transactions).
for (const role of ['agent', 'vendorA', 'vendorB', 'vendorC', 'auditor']) {
  if (!w[role]) continue;
  const bal = await provider.getBalance(w[role].address);
  if (bal < ethers.parseEther('0.001')) {
    await send(`fund ${role}`, w.owner.sendTransaction({ to: w[role].address, value: ethers.parseEther('0.002') }), evidence);
  }
}

// 2. Owner mints mock USDC and shields it into cUSDCMock.
await send('mint USDCMock', usdc.mint(w.owner.address, 10_000n * UNIT), evidence);
await send('approve wrapper', usdc.approve(C_USDC_MOCK, 10_000n * UNIT), evidence);
await send('wrap to cUSDCMock', cusdc.wrap(w.owner.address, 10_000n * UNIT), evidence);

// 3. Short-lived operator approval (1h) so BlindAward can escrow the mandate.
const expiry = Math.floor(Date.now() / 1000) + 3600;
await send('setOperator 1h', cusdc.setOperator(AWARD, expiry), evidence);

// 4. Mandate: budget 5000, per-tender cap 1000 (both encrypted).
const ownerSdk = sdkFor(w.owner);
{
  const { handles, inputProof } = await encrypt(ownerSdk, AWARD, w.owner.address, [
    ['euint64', 5000], ['euint64', 1000],
  ]);
  await send('createMandate', awardAs(w.owner).createMandate(w.agent.address, handles[0], handles[1], inputProof), evidence);
}
const mandateId = (await awardAs(w.owner).mandateCount()) - 1n;

// 5. Agent opens tender: cap 1000, weights price/quality/speed = 10/10/80, max 30 days.
const agentSdk = sdkFor(w.agent);
const specHash = ethers.keccak256(ethers.toUtf8Bytes('BlindAward demo: 1000 API credits, delivery proof by hash'));
{
  const { handles, inputProof } = await encrypt(agentSdk, AWARD, w.agent.address, [
    ['euint64', 1000], ['euint16', 10], ['euint16', 10], ['euint16', 80],
  ]);
  await send('createTender', awardAs(w.agent).createTender(
    mandateId, handles[0], handles[1], handles[2], handles[3], inputProof,
    specHash, 150, 86_400, 3600, 30,
  ), evidence);
}
const tenderId = (await awardAs(w.owner).tenderCount()) - 1n;

// 6. Vendor quotes (encrypted price + delivery days).
for (const [role, price, days] of [['vendorA', 800, 10], ['vendorB', 900, 5], ['vendorC', 1200, 1]]) {
  const sdk = sdkFor(w[role]);
  const { handles, inputProof } = await encrypt(sdk, AWARD, w[role].address, [
    ['euint64', price], ['euint64', days],
  ]);
  await send(`quote ${role}`, awardAs(w[role]).submitQuote(tenderId, handles[0], handles[1], inputProof), evidence);
}

// 7. Wait for quote deadline, compute award homomorphically.
console.log('waiting for quote deadline…');
await new Promise((r) => setTimeout(r, 160_000));
await send('closeAndAward', awardAs(w.agent).closeAndAward(tenderId), evidence);

// 8. Public-decrypt ONLY winner index + hasWinner, finalize with KMS proof.
const [idxHandle, hasHandle] = await awardAs(w.owner).awardHandles(tenderId);
const pub = await ownerSdk.decryption.decryptPublicValues([idxHandle, hasHandle]);
const clearIdx = Number(pub.clearValues[idxHandle].value ?? pub.clearValues[idxHandle]);
const clearHas = Boolean(pub.clearValues[hasHandle].value ?? pub.clearValues[hasHandle]);
console.log(`public decrypt: winnerIndex=${clearIdx} hasWinner=${clearHas}`);
checks.winnerIndex = clearIdx;
checks.hasWinner = clearHas;
await send('finalizeWinner', awardAs(w.agent).finalizeWinner(tenderId, clearIdx, clearHas, pub.decryptionProof), evidence);
const tender = await awardAs(w.owner).getTender(tenderId);
checks.winner = tender.winner;
console.log(`winner: ${tender.winner} (expected vendorB ${w.vendorB.address})`);

// 9. Winner delivers; owner confirms with encrypted rating 90 -> settlement.
const deliveryHash = ethers.keccak256(ethers.toUtf8Bytes('delivery: api-credits-batch-001'));
await send('submitDelivery', awardAs(w.vendorB).submitDelivery(tenderId, deliveryHash), evidence);
{
  const { handles, inputProof } = await encrypt(ownerSdk, AWARD, w.owner.address, [['euint64', 90]]);
  await send('confirmAndSettle', awardAs(w.owner).confirmAndSettle(tenderId, handles[0], inputProof), evidence);
}

// 10. Verification decrypts (ACL-scoped).
const mandate = await awardAs(w.owner).getMandate(mandateId);
const remaining = await ownerSdk.decryption.decryptValues([
  { encryptedValue: mandate.remaining, contractAddress: AWARD },
]);
checks.mandateRemaining = String(remaining[mandate.remaining].value ?? remaining[mandate.remaining]);
console.log(`mandate remaining (owner decrypt): ${checks.mandateRemaining} (expected 4100)`);

const winnerSdk = sdkFor(w.vendorB);
const winnerToken = winnerSdk.createToken(C_USDC_MOCK);
checks.winnerBalanceBaseUnits = String(await winnerToken.balanceOf(w.vendorB.address));
console.log(`winner cUSDCMock balance: ${checks.winnerBalanceBaseUnits} (expected 900000000)`);

const repHandle = await awardAs(w.owner).reputationOf(w.vendorB.address);
const rep = await winnerSdk.decryption.decryptValues([
  { encryptedValue: repHandle, contractAddress: AWARD },
]);
checks.winnerReputation = String(rep[repHandle].value ?? rep[repHandle]);
console.log(`winner reputation (self decrypt): ${checks.winnerReputation} (expected 60)`);

// Owner must NOT be able to decrypt the losing quote.
const losing = await awardAs(w.owner).getQuote(tenderId, 0);
try {
  await ownerSdk.decryption.decryptValues([{ encryptedValue: losing.price, contractAddress: AWARD }]);
  checks.ownerCanDecryptLosingQuote = true;
} catch {
  checks.ownerCanDecryptLosingQuote = false;
}
console.log(`owner decrypt losing quote blocked: ${!checks.ownerCanDecryptLosingQuote}`);

// 11. Auditor selective disclosure: ungranted auditor cannot decrypt the cap;
//     after the owner's irreversible grant, the auditor can.
if (w.auditor) {
  const auditorSdk = sdkFor(w.auditor);
  const tenderNow = await awardAs(w.owner).getTender(tenderId);
  try {
    await auditorSdk.decryption.decryptValues([{ encryptedValue: tenderNow.cap, contractAddress: AWARD }]);
    checks.auditorDecryptCapBeforeGrant = true;
  } catch {
    checks.auditorDecryptCapBeforeGrant = false;
  }
  await send('grantAuditor', awardAs(w.owner).grantAuditor(tenderId, w.auditor.address), evidence);
  const capDec = await auditorSdk.decryption.decryptValues([
    { encryptedValue: tenderNow.cap, contractAddress: AWARD },
  ]);
  checks.auditorCapAfterGrant = String(capDec[tenderNow.cap].value ?? capDec[tenderNow.cap]);
  console.log(`auditor cap decrypt before grant blocked: ${!checks.auditorDecryptCapBeforeGrant}; after grant: ${checks.auditorCapAfterGrant} (expected 1000)`);
}

// Hard assertions — the script fails loudly instead of recording a false pass.
const failures = [];
if (checks.winnerIndex !== 1) failures.push(`winnerIndex ${checks.winnerIndex} != 1`);
if (checks.hasWinner !== true) failures.push('hasWinner != true');
if (checks.winner !== w.vendorB.address) failures.push(`winner ${checks.winner} != vendorB`);
if (checks.mandateRemaining !== '4100') failures.push(`mandateRemaining ${checks.mandateRemaining} != 4100`);
if (checks.winnerBalanceBaseUnits !== '900000000') failures.push(`winnerBalance ${checks.winnerBalanceBaseUnits} != 900000000`);
if (checks.winnerReputation !== '60') failures.push(`winnerReputation ${checks.winnerReputation} != 60`);
if (checks.ownerCanDecryptLosingQuote !== false) failures.push('owner could decrypt losing quote');
if (w.auditor && checks.auditorDecryptCapBeforeGrant !== false) failures.push('auditor could decrypt cap before grant');
if (w.auditor && checks.auditorCapAfterGrant !== '1000') failures.push(`auditorCapAfterGrant ${checks.auditorCapAfterGrant} != 1000`);
checks.failures = failures;

const out = { at: new Date().toISOString(), chainId: 97, blindAward: AWARD, mandateId: String(mandateId), tenderId: String(tenderId), evidence, checks };
writeFileSync(new URL('../e2e-evidence.json', import.meta.url), JSON.stringify(out, null, 2) + '\n');
console.log('wrote e2e-evidence.json');
if (failures.length) {
  console.error(`E2E CHECKS FAILED: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('ALL E2E CHECKS PASSED');
