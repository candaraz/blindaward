# BlindAward — Mainnet Path & Readiness

**Verdict: not mainnet-ready today.** BlindAward v2 is a BSC **testnet**
prototype (chain 97) settling in Zama's official `cUSDCMock` mock token,
which has no monetary value and is not USDC or cUSDT. It has had internal
static audits only — **no external audit** — and several design limits
(below) must be fixed or explicitly accepted before real funds. This
document is the honest path from the testnet prototype to a production
deployment; it is not a claim that the current contract should hold
mainnet value.

One external blocker comes first: as of December 2026 the Zama Protocol
is live on BNB Smart Chain **testnet**, with BSC mainnet planned for
Q1 2027 ([Zama announcement](https://www.zama.org/post/zama-is-now-multichain-bringing-confidentiality-to-the-bnb-chain-ecosystem)).
A production deployment therefore also waits on Zama's BSC mainnet
protocol contracts, relayer/KMS availability, and a production
ERC-7984 confidential token (e.g. a wrapped stablecoin) existing on
chain 56. Re-verify all of that against official Zama addresses at
deploy time; do not trust addresses copied from this repo.

## What changes / what does not

The settlement token is wired at construction and is immutable:

```solidity
constructor(address token_, uint8 tokenDecimals_)
```

`BlindAward` only relies on a minimal ERC-7984 surface
(`confidentialTransfer`, `confidentialTransferFrom`,
`confidentialBalanceOf`, `isOperator`) and inherits `ZamaBscConfig`,
which selects the Zama coprocessor/ACL/KMS-verifier addresses by
`block.chainid` (56 mainnet, 97 testnet, 31337 local; it reverts on
other chains).

**Changes for mainnet (configuration, not award logic):**

- Deploy on chain 56 with the production ERC-7984 token address and its
  real `tokenDecimals`. Token and scale are immutable per deployment —
  a wrong token or decimals value means redeploy, and escrow in the old
  deployment must be wound down via the existing refund/withdraw paths.
- Point frontend/scripts/MCP at chain 56, the production token, and
  Zama's mainnet SDK preset/relayer. Note the Zama-hosted **mainnet**
  relayer requires an API key (the testnet preset needs none); key
  handling and rate limits become an operational dependency.
- Re-check amount denomination: budgets/caps/prices are **whole token
  units** and settlement multiplies by `10**tokenDecimals`. With a
  6-decimal stablecoin wrapper this matches the testnet behaviour
  (900 = 900 tokens). A token with very different decimals changes what
  "1 unit" means for the price-score buckets (128-unit granularity,
  saturating at 10,000 units) and for dust: `transferredBase / scale`
  truncates sub-unit remainders, which stay locked in the contract.
  Extreme budgets can also wrap `budget * tokenScale` in euint64 —
  that only under-funds the owner's own mandate, but a production UI
  must bound inputs.
- Re-validate the production token's semantics before trusting it:
  operator approval behaviour, partial/zero transfer behaviour when
  balance is insufficient or an account is denylisted/paused,
  wrapper denylist/observer roles, upgradeability of the token proxy,
  and underlying-asset freeze risk. BlindAward ignores the returned
  `transferred` amount in settlement/withdraw (see blockers), so a
  token that silently transfers less than requested would underpay
  silently. Token trust assumptions are part of the product's security.

**Does not change:** mandate escrow/clamp accounting, batched
homomorphic award (2 quotes/tx), ACL layout (only `winnerIndex` +
`hasWinner` publicly decryptable), settlement/refund/cancel paths, and
every design limit listed below. Swapping the token does not fix any
of them.

## Deployment runbook (production)

1. **Preconditions.** External audit complete (see checklist); Zama BSC
   mainnet protocol + production ERC-7984 token verified live from
   official sources; compiler/settings pinned exactly as tested
   (Solidity 0.8.27, cancun, viaIR, optimizer 200 runs in this repo).
2. **Chain guard.** Scripts/frontend must refuse to sign unless
   `eth_chainId == 56` — checked immediately before **every**
   transaction, not only at connect, and re-checked on
   `chainChanged`/`accountsChanged`. (Today's testnet tooling guards
   chain 97; a stale 97-guard or a missing guard is how a mainnet
   `setOperator` ends up signed against the wrong network/token.)
   Display chain, token address, and contract address in the signing UI.
3. **Deploy + verify source.** Deploy from a dedicated deployer key,
   record address/tx/block, then verify source on BscScan (and
   Sourcify) with the exact standard-JSON input/build-info so anyone
   can match bytecode ↔ source. Publish the deployment record; never
   reuse the testnet address in mainnet material.
4. **Operator approval hygiene.** Funding uses ERC-7984
   `setOperator(BlindAward, expiry)`, which is **uncapped while
   active**. The only pull path in this contract is
   `confidentialTransferFrom(msg.sender, …)` inside `createMandate`,
   so only the owner can pull from themselves, in a transaction they
   sign — but while approval is live, a tricked second `createMandate`
   signature needs no fresh approval prompt. Mitigations, all required
   in production UX: short expiry (this repo uses 1 hour; shorter is
   better), fund from a wallet holding only working balance, show
   agent address + budget prominently before signing, and offer
   one-click revoke (reset expiry to 0) after funding. A future
   version should fund via `confidentialTransferAndCall` custody
   instead of standing operator approval.
5. **Key management.** Owner, agent, vendor, and deployer keys are
   separate, always. The agent key lives inside the owner's trust
   boundary (the agent knows the plaintexts it encrypts) but must
   never be the owner key: a compromised agent is bounded by the
   mandate total/per-tender cap, while a compromised owner key is
   total loss. Owner key in hardware/multisig custody for real
   budgets; agent key scoped, rotatable via `revokeMandate` + a new
   mandate; no role keys in the repo, in MCP host logs, or in a
   single file that a process parses wholesale. MCP/plaintext tool
   arguments (caps, weights, prices) must be treated as sensitive
   logs.
6. **Monitoring stuck awards.** Award batches are permissionless
   (`closeAndAward`, 2 quotes/tx), but nobody is obligated to drive
   them. Production operation needs a watcher (anyone can run it;
   it needs no privileged key) that tracks tenders past
   `quoteDeadline` in Open/Awarding, drives remaining batches,
   finalizes with the KMS proof, and alerts on: batches not
   progressing, finalize not submitted, winner not delivering as
   `deliveryDeadline` approaches, and delivered tenders approaching
   dispute-window expiry without owner confirmation. Watch HCU/gas
   per batch against current FHEVM limits — v1's single-transaction
   award reverted over the HCU cap at 8 quotes; v2 batches measured
   ≈5.05M HCU global per 2-quote batch on testnet (cap 20M), but
   operator pricing can change.
7. **Cancel / refund operations.** Know the escape hatches and their
   clocks before funding:
   - Nobody drives the award → owner `cancelTender` after
     `quoteDeadline + 1 day` grace (Open/Awarding only) refunds the
     reserved cap to the mandate.
   - No eligible quote → `finalizeWinner` with `hasWinner=false`
     refunds the full cap.
   - Winner never delivers → owner `refundOnNoDelivery` after
     `deliveryDeadline`.
   - Owner silent after delivery → winner `claimAfterSilence` after
     the dispute (confirmation) window; owner confirmation is the
     only path that updates reputation.
   - `revokeMandate` stops new tenders; open tenders continue.
     `withdrawMandate` returns unreserved remainder; reserved caps
     settle/refund back into the mandate and can be withdrawn after.
   There is no admin pause, upgrade, or rescue function — by design
   nobody can move escrow except through these paths, which also
   means operational mistakes are not recoverable by an operator.

## Honest blockers before mainnet

These are design limits of the current contract, documented in
[THREAT-MODEL.md](THREAT-MODEL.md). None is fixed by the token swap.

- **No external audit.** Internal static audits found no third-party
  escrow-theft, double-settle, or ACL-bypass path, but that is not a
  substitute for an independent audit of the exact production
  bytecode, token integration, and frontend signing flows.
- **F-01 oracle probing.** FHE hides values, not outcome predicates.
  A single-quote tender reveals `price ≤ effective cap` via the
  publicly decrypted `hasWinner`, so an agent with a Sybil vendor can
  binary-search the owner's encrypted per-tender cap / remaining
  budget over repeated tenders at gas cost; vendors similarly learn
  score inequalities per award. The contract bounds total spending,
  not tender count or probing. Mitigations (tender quotas, vendor
  bonds/allowlist, minimum quote counts) raise probe cost; none is
  in the current contract.
- **F-03 no dispute mechanism.** The dispute window is a confirmation
  window. Any delivery hash is accepted; if the owner judges delivery
  worthless and stays silent, the winner claims full payment after
  the window (and claiming skips the reputation update). Real
  procurement needs escrow split/arbitration or an explicit
  acceptance that payment is effectively unconditional after delivery
  is claimed.
- **F-04 reputation farming / Sybil.** Reputation is farmable
  (self-tenders with rating 100, funds rotating to oneself, gas-only
  cost), resettable (fresh address = 50), and owner-biased (rating 0
  with no recourse). Quote slots (max 8, one per address, no bond)
  can be Sybil-filled to force NoWinner. Identity/stake/bond design
  is required before reputation or slot allocation carries economic
  weight.
- **F-02 `deliveryDays` is not an SLA.** Quoted days affect
  eligibility/score only; the enforceable deadline is
  `quoteDeadline + deliveryWindow`. A vendor can quote 1 day, deliver
  on the last allowed day, and be paid in full with no late penalty.
- **Public metadata.** Addresses, timing, quote count/order, tender
  spec hash, deadlines, winner identity, `completedJobs`, and
  settlement timing are public. Unsalted `keccak256(text)` spec/
  delivery hashes are dictionary-attackable for low-entropy text.
  FHE hides values, not participation.
- **Unwrap leaks amounts.** Confidential balances/amounts stay
  encrypted inside ERC-7984, but wrapping/unwrapping to the
  underlying ERC-20 is public in amount: a winner unwrapping the
  settlement amount reveals it, and wrap amounts reveal funding size.
  Timing correlation makes this worse.
- **Smaller known gaps** (see threat model): ignored transfer return
  values in settle/withdraw (silent underpay if the token transfers
  partially), no upper bounds on tender windows (a compromised agent
  can lock reserved cap for very long windows), coarse price score
  (128-unit buckets; max 7 at cap 1000 vs 0..100 quality/speed),
  ties keep the earlier quote, zero-price/zero-weight degenerate
  tenders accepted, irreversible auditor grants, and agent
  self-dealing within the mandate total.

## Mainnet prerequisites checklist

- [ ] Zama Protocol live on BSC mainnet (chain 56) and production
      ERC-7984 token verified from official sources; relayer/KMS
      availability + API-key terms confirmed.
- [ ] Independent external audit of final contract + token
      integration; findings fixed or formally accepted. (Internal
      audits and 21/21 local FHEVM-mock tests are not this.)
- [ ] F-01 probing mitigated or explicitly accepted with tender
      quotas / vendor admission policy; agent run inside owner trust
      boundary with separate keys.
- [ ] Dispute/acceptance model decided (F-03) and delivery-SLA
      semantics decided (F-02) — contract change + re-audit if
      enforced on-chain.
- [ ] Sybil/reputation policy (F-04/F-05): vendor identity, stake or
      bond, slot allocation; reputation not load-bearing until then.
- [ ] Token due diligence: decimals/denomination, partial-transfer
      and denylist/pause behaviour, wrapper roles, upgradeability,
      underlying freeze risk; settle/withdraw handling of partial
      transfers fixed or proven unreachable with that token.
- [ ] Window bounds, degenerate-input guards, and price-score
      calibration reviewed for production cap sizes.
- [ ] Chain-56 guards before every signature; operator-approval UX
      (short expiry, revoke, working-balance wallet); salted spec/
      delivery hashes; auditor-grant UX with irreversible-grant
      warning.
- [ ] Source verified on BscScan + Sourcify; deployment record,
      incident/cancel/refund runbook, and stuck-award watcher live
      before first real mandate.
- [ ] Legal/compliance review for the operating jurisdiction
      (procurement, sanctions/KYT on public addresses, tax/records
      for selective disclosure) — outside this repo's scope.

Until every box is checked, the correct statement is the one in the
README: **testnet prototype, mock tokens, unaudited, not for mainnet
funds.**
