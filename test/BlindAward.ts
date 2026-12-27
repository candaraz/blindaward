import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers, fhevm } = await network.connect();

const UNIT = 1_000_000n; // token base units per whole cUSDC (6 decimals)

async function enc(
  contractAddress: string,
  userAddress: string,
  values: Array<{ type: string; value: number | bigint }>,
) {
  const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
    values,
    contractAddress,
    userAddress,
  });
  return { handles: encryptedValues as unknown as string[], inputProof };
}

async function increaseTime(seconds: number) {
  await ethers.provider.send('evm_increaseTime', [seconds]);
  await ethers.provider.send('evm_mine', []);
}

describe('BlindAward (local FHEVM mock — simulation, not testnet evidence)', function () {
  let owner: any, agent: any, vendorA: any, vendorB: any, vendorC: any, stranger: any, auditor: any;
  let token: any, award: any, awardAddr: string;

  beforeEach(async function () {
    [owner, agent, vendorA, vendorB, vendorC, stranger, auditor] = await ethers.getSigners();
    token = await ethers.deployContract('MockConfidentialToken');
    award = await ethers.deployContract('BlindAward', [await token.getAddress(), 6]);
    awardAddr = await award.getAddress();
    await token.mintPlain(owner.address, 10_000n * UNIT);
    const expiry = Math.floor(Date.now() / 1000) + 86_400 * 365;
    await token.connect(owner).setOperator(awardAddr, expiry);
  });

  async function createMandate(budget = 5000, perTenderCap = 1000) {
    const { handles, inputProof } = await enc(awardAddr, owner.address, [
      { type: 'euint64', value: budget },
      { type: 'euint64', value: perTenderCap },
    ]);
    await (await award.connect(owner).createMandate(agent.address, handles[0], handles[1], inputProof)).wait();
    return 0n;
  }

  async function createTender(
    mandateId: bigint,
    cap: number,
    wP: number,
    wQ: number,
    wS: number,
    maxDays = 30,
    quoteWindow = 3600,
  ) {
    const { handles, inputProof } = await enc(awardAddr, agent.address, [
      { type: 'euint64', value: cap },
      { type: 'euint16', value: wP },
      { type: 'euint16', value: wQ },
      { type: 'euint16', value: wS },
    ]);
    const specHash = ethers.keccak256(ethers.toUtf8Bytes('spec: 1000 API credits'));
    await (
      await award
        .connect(agent)
        .createTender(mandateId, handles[0], handles[1], handles[2], handles[3], inputProof, specHash, quoteWindow, 86_400, 3600, maxDays)
    ).wait();
    return (await award.tenderCount()) - 1n;
  }

  async function quote(tenderId: bigint, vendor: any, price: number, days: number) {
    const { handles, inputProof } = await enc(awardAddr, vendor.address, [
      { type: 'euint64', value: price },
      { type: 'euint64', value: days },
    ]);
    await (await award.connect(vendor).submitQuote(tenderId, handles[0], handles[1], inputProof)).wait();
  }

  async function awardAndFinalize(tenderId: bigint) {
    await increaseTime(3601);
    // v2: award is batched (2 quotes/tx); drive batches until Awarded (state 2).
    for (let i = 0; i < 10; i++) {
      const t = await award.getTender(tenderId);
      if (Number(t.state) === 2) break;
      await (await award.closeAndAward(tenderId)).wait();
    }
    expect(Number((await award.getTender(tenderId)).state)).to.eq(2);
    const [idxHandle, hasHandle] = await award.awardHandles(tenderId);
    const res = await fhevm.client.decryptPublicValuesWithSignatures({
      encryptedValues: [idxHandle, hasHandle],
    });
    const idx = Number(res.clearValues[0].value);
    const has = Boolean(res.clearValues[1].value);
    await (
      await award.finalizeWinner(tenderId, idx, has, res.checkSignaturesArgs.decryptionProof)
    ).wait();
    return { idx, has };
  }

  async function decrypt64(handle: string, user: any) {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress: awardAddr, userAddress: user.address });
  }

  it('escrows the mandate and clamps the tender cap to the per-tender cap homomorphically', async function () {
    const mandateId = await createMandate(5000, 1000);
    const tenderId = await createTender(mandateId, 2000, 10, 10, 80); // agent asks 2000 > cap 1000
    const t = await award.getTender(tenderId);
    expect(await decrypt64(t.cap, owner)).to.eq(1000n);
    const m = await award.getMandate(mandateId);
    expect(await decrypt64(m.remaining, owner)).to.eq(4000n);
  });

  it('awards best multi-criteria score, not the cheapest quote; over-cap quote is ineligible', async function () {
    const mandateId = await createMandate();
    // speed-heavy weights: faster-but-pricier B must beat cheaper A; C is over cap.
    const tenderId = await createTender(mandateId, 1000, 10, 10, 80);
    await quote(tenderId, vendorA, 800, 10);
    await quote(tenderId, vendorB, 900, 5);
    await quote(tenderId, vendorC, 1200, 1);
    const { idx, has } = await awardAndFinalize(tenderId);
    expect(has).to.eq(true);
    expect(idx).to.eq(1); // vendorB
    const t = await award.getTender(tenderId);
    expect(t.winner).to.eq(vendorB.address);
  });

  it('awards the cheapest quote when price weight dominates', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(tenderId, vendorA, 800, 10);
    await quote(tenderId, vendorB, 900, 5);
    const { idx } = await awardAndFinalize(tenderId);
    expect(idx).to.eq(0);
  });

  it('settles encrypted payment, refunds cap-price to mandate, updates encrypted reputation', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 10, 10, 80);
    await quote(tenderId, vendorA, 800, 10);
    await quote(tenderId, vendorB, 900, 5);
    await awardAndFinalize(tenderId);
    await (await award.connect(vendorB).submitDelivery(tenderId, ethers.keccak256(ethers.toUtf8Bytes('delivered')))).wait();
    const { handles, inputProof } = await enc(awardAddr, owner.address, [{ type: 'euint64', value: 90 }]);
    await (await award.connect(owner).confirmAndSettle(tenderId, handles[0], inputProof)).wait();

    const balHandle = await token.confidentialBalanceOf(vendorB.address);
    const bal = await fhevm.helpers.decryptUint64({
      euint64: balHandle,
      contractAddress: await token.getAddress(),
      userAddress: vendorB.address,
    });
    expect(bal).to.eq(900n * UNIT);
    const m = await award.getMandate(mandateId);
    expect(await decrypt64(m.remaining, owner)).to.eq(4100n); // 5000 - 1000 + 100
    expect(await decrypt64(await award.reputationOf(vendorB.address), vendorB)).to.eq(60n); // (50*3+90)/4
    expect(await award.completedJobs(vendorB.address)).to.eq(1n);
  });

  it('enforces ACL: strangers and owner cannot decrypt losing quotes; vendor decrypts its own', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 10, 10, 80);
    await quote(tenderId, vendorA, 800, 10);
    await quote(tenderId, vendorB, 900, 5);
    await awardAndFinalize(tenderId); // B wins; owner gets winning-price access only
    const losing = await award.getQuote(tenderId, 0);
    const winning = await award.getQuote(tenderId, 1);
    expect(await decrypt64(losing.price, vendorA)).to.eq(800n);
    expect(await decrypt64(winning.price, owner)).to.eq(900n);
    let ownerFailed = false;
    try {
      await decrypt64(losing.price, owner);
    } catch {
      ownerFailed = true;
    }
    expect(ownerFailed).to.eq(true);
    let strangerFailed = false;
    try {
      await decrypt64(winning.price, stranger);
    } catch {
      strangerFailed = true;
    }
    expect(strangerFailed).to.eq(true);
  });

  it('auditor selective disclosure: granted auditor decrypts cap, ungranted cannot', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 10, 10, 80);
    const t = await award.getTender(tenderId);
    let failed = false;
    try {
      await decrypt64(t.cap, auditor);
    } catch {
      failed = true;
    }
    expect(failed).to.eq(true);
    await (await award.connect(owner).grantAuditor(tenderId, auditor.address)).wait();
    expect(await decrypt64(t.cap, auditor)).to.eq(1000n);
  });

  it('no eligible quote -> NoWinner and full cap refunded to mandate', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 50, 25, 25);
    await quote(tenderId, vendorA, 1500, 5);
    const { has } = await awardAndFinalize(tenderId);
    expect(has).to.eq(false);
    const m = await award.getMandate(mandateId);
    expect(await decrypt64(m.remaining, owner)).to.eq(5000n);
  });

  it('rejects double quotes, late quotes, and tenders from a revoked mandate', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 50, 25, 25);
    await quote(tenderId, vendorA, 800, 5);
    let doubleFailed = false;
    try {
      await quote(tenderId, vendorA, 700, 5);
    } catch {
      doubleFailed = true;
    }
    expect(doubleFailed).to.eq(true);
    await increaseTime(3601);
    let lateFailed = false;
    try {
      await quote(tenderId, vendorB, 700, 5);
    } catch {
      lateFailed = true;
    }
    expect(lateFailed).to.eq(true);
    await (await award.connect(owner).revokeMandate(mandateId)).wait();
    let revokedFailed = false;
    try {
      await createTender(mandateId, 500, 50, 25, 25);
    } catch {
      revokedFailed = true;
    }
    expect(revokedFailed).to.eq(true);
  });

  it('winner claims after owner silence past the dispute window', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(tenderId, vendorA, 800, 5);
    await awardAndFinalize(tenderId);
    await (await award.connect(vendorA).submitDelivery(tenderId, ethers.keccak256(ethers.toUtf8Bytes('done')))).wait();
    await increaseTime(3601);
    await (await award.connect(vendorA).claimAfterSilence(tenderId)).wait();
    const balHandle = await token.confidentialBalanceOf(vendorA.address);
    const bal = await fhevm.helpers.decryptUint64({
      euint64: balHandle,
      contractAddress: await token.getAddress(),
      userAddress: vendorA.address,
    });
    expect(bal).to.eq(800n * UNIT);
  });

  it('owner refunds reserved cap when winner never delivers', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(tenderId, vendorA, 800, 5);
    await awardAndFinalize(tenderId);
    await increaseTime(86_401);
    await (await award.connect(owner).refundOnNoDelivery(tenderId)).wait();
    const m = await award.getMandate(mandateId);
    expect(await decrypt64(m.remaining, owner)).to.eq(5000n);
  });

  it('adversarial: agent cannot zero the dispute window or use degenerate windows', async function () {
    const mandateId = await createMandate();
    const { handles, inputProof } = await enc(awardAddr, agent.address, [
      { type: 'euint64', value: 1000 },
      { type: 'euint16', value: 10 },
      { type: 'euint16', value: 10 },
      { type: 'euint16', value: 80 },
    ]);
    const specHash = ethers.keccak256(ethers.toUtf8Bytes('spec'));
    // disputeWindow 0 would let the winner claim instantly, bypassing owner confirmation.
    await expect(
      award.connect(agent).createTender(mandateId, handles[0], handles[1], handles[2], handles[3], inputProof, specHash, 3600, 86_400, 0, 30),
    ).to.be.revertedWithCustomError(award, 'BadWindow');
    await expect(
      award.connect(agent).createTender(mandateId, handles[0], handles[1], handles[2], handles[3], inputProof, specHash, 0, 86_400, 3600, 30),
    ).to.be.revertedWithCustomError(award, 'BadWindow');
    await expect(
      award.connect(agent).createTender(mandateId, handles[0], handles[1], handles[2], handles[3], inputProof, specHash, 3600, 86_400, 3600, 0),
    ).to.be.revertedWithCustomError(award, 'BadWindow');
  });

  it('adversarial: cap clamps to mandate remaining, not just per-tender cap', async function () {
    const mandateId = await createMandate(500, 1000); // budget 500 < per-tender cap 1000
    const tenderId = await createTender(mandateId, 1000, 10, 10, 80);
    const t = await award.getTender(tenderId);
    expect(await decrypt64(t.cap, owner)).to.eq(500n);
    const m = await award.getMandate(mandateId);
    expect(await decrypt64(m.remaining, owner)).to.eq(0n);
  });

  it('adversarial: late delivery reverts; owner then refunds', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(tenderId, vendorA, 800, 5);
    await awardAndFinalize(tenderId);
    await increaseTime(86_401); // past delivery deadline (quote 3600 + delivery 86400)
    await expect(
      award.connect(vendorA).submitDelivery(tenderId, ethers.keccak256(ethers.toUtf8Bytes('late'))),
    ).to.be.revertedWithCustomError(award, 'DeadlineNotReached');
    await (await award.connect(owner).refundOnNoDelivery(tenderId)).wait();
    const m = await award.getMandate(mandateId);
    expect(await decrypt64(m.remaining, owner)).to.eq(5000n);
  });

  it('adversarial: bogus finalize proof and non-owner auditor grant revert', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(tenderId, vendorA, 800, 5);
    await increaseTime(3601);
    await (await award.closeAndAward(tenderId)).wait();
    let failed = false;
    try {
      await (await award.connect(stranger).finalizeWinner(tenderId, 0, true, '0x1234')).wait();
    } catch {
      failed = true;
    }
    expect(failed).to.eq(true);
    await expect(award.connect(stranger).grantAuditor(tenderId, auditor.address)).to.be.revertedWithCustomError(
      award,
      'NotOwner',
    );
  });

  it('owner withdraws remaining escrow; mandate deactivates', async function () {
    const mandateId = await createMandate(5000, 1000);
    await (await award.connect(owner).withdrawMandate(mandateId)).wait();
    const m = await award.getMandate(mandateId);
    expect(m.active).to.eq(false);
    expect(await decrypt64(m.remaining, owner)).to.eq(0n);
    const balHandle = await token.confidentialBalanceOf(owner.address);
    const bal = await fhevm.helpers.decryptUint64({
      euint64: balHandle,
      contractAddress: await token.getAddress(),
      userAddress: owner.address,
    });
    expect(bal).to.eq(10_000n * UNIT); // 5000 left in wallet + 5000 withdrawn
  });

  // ---------------------------------------------------------- v2 batched award

  it('v2: 8-quote award completes in 4 batches of 2, winner correct, strangers may drive batches', async function () {
    const signers = await ethers.getSigners();
    const vendors = signers.slice(2, 10); // 8 distinct vendor wallets
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 50, 20, 30);
    // Same plaintexts as the v1 eight-quote testnet attempt (cap 1000, weights
    // 50/20/30, reputation 50): v1 reverted HCUTransactionLimitExceeded; the
    // expected winner under the documented scoring formula is index 6 (920/4d).
    const quotes: Array<[number, number]> = [
      [950, 20], [700, 25], [850, 7], [1200, 2],
      [600, 35], [780, 10], [920, 4], [500, 28],
    ];
    for (let i = 0; i < 8; i++) await quote(tenderId, vendors[i], quotes[i][0], quotes[i][1]);

    // Award cannot start before the quote deadline.
    await expect(award.closeAndAward(tenderId)).to.be.revertedWithCustomError(award, 'DeadlineNotReached');
    await increaseTime(3601);

    const drivers = [stranger, agent, stranger, owner]; // permissionless, any caller
    for (let batch = 0; batch < 4; batch++) {
      await (await award.connect(drivers[batch]).closeAndAward(tenderId)).wait();
      const [processed, total] = await award.awardProgress(tenderId);
      expect(processed).to.eq(BigInt((batch + 1) * 2));
      expect(total).to.eq(8n);
      const state = Number((await award.getTender(tenderId)).state);
      expect(state).to.eq(batch < 3 ? 1 : 2); // Awarding until final batch, then Awarded
      if (batch === 0) {
        // Partial award must not be finalizable, and the running best must not
        // be publicly decryptable yet.
        await expect(
          award.finalizeWinner(tenderId, 0, true, '0x1234'),
        ).to.be.revertedWithCustomError(award, 'BadState');
        const [idxHandle, hasHandle] = await award.awardHandles(tenderId);
        let decryptFailed = false;
        try {
          await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [idxHandle, hasHandle] });
        } catch {
          decryptFailed = true;
        }
        expect(decryptFailed).to.eq(true);
      }
    }
    // Extra batch calls after Awarded are harmless reverts, state untouched.
    await expect(award.connect(stranger).closeAndAward(tenderId)).to.be.revertedWithCustomError(award, 'BadState');
    expect(Number((await award.getTender(tenderId)).state)).to.eq(2);

    const [idxHandle, hasHandle] = await award.awardHandles(tenderId);
    const res = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [idxHandle, hasHandle] });
    expect(Number(res.clearValues[0].value)).to.eq(6);
    expect(Boolean(res.clearValues[1].value)).to.eq(true);
    await (await award.finalizeWinner(tenderId, 6, true, res.checkSignaturesArgs.decryptionProof)).wait();
    expect((await award.getTender(tenderId)).winner).to.eq(vendors[6].address);
  });

  it('v2: zero-quote tender awards immediately to NoWinner with cap refunded', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 50, 25, 25);
    const { has } = await awardAndFinalize(tenderId);
    expect(has).to.eq(false);
    expect(await decrypt64((await award.getMandate(mandateId)).remaining, owner)).to.eq(5000n);
  });

  it('v2: owner cancels stuck Open tender after deadline + grace; cap refunded; early/non-owner cancel reverts', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 50, 25, 25);
    await quote(tenderId, vendorA, 800, 5);
    // Before deadline + grace: even the owner cannot cancel.
    await expect(award.connect(owner).cancelTender(tenderId)).to.be.revertedWithCustomError(
      award, 'DeadlineNotReached',
    );
    await increaseTime(3601); // past quote deadline, still inside grace
    await expect(award.connect(owner).cancelTender(tenderId)).to.be.revertedWithCustomError(
      award, 'DeadlineNotReached',
    );
    await increaseTime(86_400); // past deadline + 1-day grace
    await expect(award.connect(stranger).cancelTender(tenderId)).to.be.revertedWithCustomError(award, 'NotOwner');
    await (await award.connect(owner).cancelTender(tenderId)).wait();
    expect(Number((await award.getTender(tenderId)).state)).to.eq(7); // Cancelled
    expect(await decrypt64((await award.getMandate(mandateId)).remaining, owner)).to.eq(5000n);
    // Cancelled is terminal: no second cancel, no award.
    await expect(award.connect(owner).cancelTender(tenderId)).to.be.revertedWithCustomError(award, 'BadState');
    await expect(award.closeAndAward(tenderId)).to.be.revertedWithCustomError(award, 'BadState');
  });

  it('v2: owner cancels mid-Awarding tender after grace; cancel after Awarded reverts', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 50, 25, 25);
    await quote(tenderId, vendorA, 800, 5);
    await quote(tenderId, vendorB, 900, 5);
    await quote(tenderId, vendorC, 700, 5);
    await increaseTime(3601);
    await (await award.connect(stranger).closeAndAward(tenderId)).wait(); // batch 1 of 2
    expect(Number((await award.getTender(tenderId)).state)).to.eq(1); // Awarding
    await increaseTime(86_400);
    await (await award.connect(owner).cancelTender(tenderId)).wait();
    expect(Number((await award.getTender(tenderId)).state)).to.eq(7);
    expect(await decrypt64((await award.getMandate(mandateId)).remaining, owner)).to.eq(5000n);

    // A fully awarded tender can no longer be cancelled, even after grace.
    const tender2 = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(tender2, vendorA, 800, 5);
    await awardAndFinalize(tender2);
    await increaseTime(86_400 * 2);
    await expect(award.connect(owner).cancelTender(tender2)).to.be.revertedWithCustomError(award, 'BadState');
  });

  it('v2 scoring edges: speedScore exact at bounds; priceScore bucket of 128', async function () {
    const mandateId = await createMandate();
    // Speed-only weights: days=maxDays -> speedScore 0; days=0 -> speedScore 100.
    const t1 = await createTender(mandateId, 1000, 0, 0, 100);
    await quote(t1, vendorA, 500, 30);
    await quote(t1, vendorB, 990, 0);
    const r1 = await awardAndFinalize(t1);
    expect(r1.idx).to.eq(1);
    // Price-only weights at cap 1000: 900 -> priceScore 0, 872 -> priceScore 1.
    const t2 = await createTender(mandateId, 1000, 100, 0, 0);
    await quote(t2, vendorA, 900, 5);
    await quote(t2, vendorB, 872, 5);
    const r2 = await awardAndFinalize(t2);
    expect(r2.idx).to.eq(1);
  });

  it('adversarial F-01 documented: hasWinner oracle binary-searches the encrypted cap', async function () {
    // Known design limit (FINAL-SECURITY-AUDIT F-01): award outcomes leak a
    // predicate. An agent + Sybil vendor probing with requested=X, quote=X
    // learns X <= perTenderCap from hasWinner alone. This test pins the leak
    // so docs stay honest; it is NOT a confidentiality guarantee.
    const mandateId = await createMandate(5000, 777); // secret per-tender cap 777
    let lo = 1;
    let hi = 2000;
    let probes = 0;
    while (lo < hi && probes < 12) {
      const mid = Math.floor((lo + hi + 1) / 2);
      const tenderId = await createTender(mandateId, mid, 10, 10, 80);
      await quote(tenderId, stranger, mid, 5); // Sybil quote at requested cap
      const { has } = await awardAndFinalize(tenderId);
      probes++;
      if (has) lo = mid;
      else hi = mid - 1;
      // NoWinner refunds the cap; a winning probe escrows it until refunded
      // after the delivery window, so top the mandate back up via new mandate
      // is unnecessary: remaining 5000 covers <=12 probes of <=2000 only if
      // refunded — winning probes lock mid units, so break early is fine.
      if (probes >= 6) break;
    }
    // After <=6 probes the agent brackets the secret cap within 2000/64 = 32.
    expect(hi - lo).to.be.lessThan(64);
    expect(lo).to.be.lessThanOrEqual(777);
    expect(hi).to.be.greaterThanOrEqual(777);
  });

  it('adversarial: double settle, claim after settle, and non-winner delivery revert', async function () {
    const mandateId = await createMandate();
    const tenderId = await createTender(mandateId, 1000, 10, 10, 80);
    await quote(tenderId, vendorA, 800, 10);
    await quote(tenderId, vendorB, 900, 5);
    const { idx } = await awardAndFinalize(tenderId);
    expect(idx).to.eq(1);
    const hash = ethers.keccak256(ethers.toUtf8Bytes('done'));
    // Loser cannot submit delivery; owner cannot settle before delivery.
    await expect(award.connect(vendorA).submitDelivery(tenderId, hash)).to.be.revertedWithCustomError(award, 'NotWinner');
    const { handles, inputProof } = await enc(awardAddr, owner.address, [
      { type: 'euint64', value: 90 },
    ]);
    await expect(
      award.connect(owner).confirmAndSettle(tenderId, handles[0], inputProof),
    ).to.be.revertedWithCustomError(award, 'BadState');
    await (await award.connect(vendorB).submitDelivery(tenderId, hash)).wait();
    // Non-owner cannot settle.
    await expect(
      award.connect(stranger).confirmAndSettle(tenderId, handles[0], inputProof),
    ).to.be.revertedWithCustomError(award, 'NotOwner');
    await (await award.connect(owner).confirmAndSettle(tenderId, handles[0], inputProof)).wait();
    // Second settle and late claim both revert: no double payment path.
    await expect(
      award.connect(owner).confirmAndSettle(tenderId, handles[0], inputProof),
    ).to.be.revertedWithCustomError(award, 'BadState');
    await increaseTime(7200);
    await expect(award.connect(vendorB).claimAfterSilence(tenderId)).to.be.revertedWithCustomError(award, 'BadState');
    await expect(award.connect(owner).refundOnNoDelivery(tenderId)).to.be.revertedWithCustomError(award, 'BadState');
  });

  it('underfunded mandate escrows only what the token actually transferred', async function () {
    // owner holds 10_000 units; ask for a 20_000 budget
    const mandateId = await createMandate(20_000, 1000);
    const m = await award.getMandate(mandateId);
    // Mock token transfers 0 when amount > balance (ERC-7984 style), so remaining is 0,
    // never a phantom 20_000.
    expect(await decrypt64(m.remaining, owner)).to.eq(0n);
  });
});
