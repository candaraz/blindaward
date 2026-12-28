# BlindAward

**The best bid wins. Nobody sees the bids.**

Multi-criteria confidential procurement awards for AI agents, built with the
[Zama Protocol](https://docs.zama.org/protocol) (FHE) on **BNB Smart Chain testnet**.

An owner delegates an encrypted budget to an AI procurement agent. Vendors submit
encrypted quotes. The contract scores every quote homomorphically — price, quality
(vendor reputation) and speed, weighted by the agent's encrypted preference weights —
and awards the best eligible quote. Settlement moves ERC-7984 confidential tokens.
**The only values publicly decrypted are the winner index and whether a winner
exists** (the winning price is decryptable by owner and winner only).

## Why confidentiality is the product

| If this were public… | …this breaks |
|---|---|
| Owner's preference weights | Vendors game the scoring formula instead of competing honestly |
| Budget cap | Every quote anchors just under the cap |
| Vendor quotes | Quotes anchor to rivals, front-running, no honest pricing |
| Vendor reputation | A vendor's whole business history leaks; good vendors stay away |
| Settlement amount | Competitors infer pricing from every payment |

Without FHE, all of this requires trusting a platform operator who sees everything.
With FHE, the contract itself is the neutral auctioneer.

## How it works

1. **Mandate** — Owner escrows an encrypted budget (ERC-7984 `cUSDCMock`) and sets an
   encrypted per-tender cap for an agent address. The mandate balance is whatever the
   token actually transferred, so phantom budget is impossible.
2. **Tender** — The agent opens a tender with an encrypted cap and encrypted weights
   (price / quality / speed). The contract clamps the cap homomorphically to
   `min(requested, per-tender cap, mandate remaining)`, so the agent cannot exceed the
   owner's limits. The agent does know the plaintexts it encrypts (requested cap,
   weights), and repeated tenders can probe the owner's limits through award outcomes
   (see Honest limits).
3. **Quotes** — Vendors submit encrypted price + delivery days (max 8 quotes).
   Quoted days are a scoring signal and eligibility bound, not an enforced SLA;
   the enforceable deadline is `quoteDeadline + deliveryWindow`
   (UI/MCP set `deliveryWindow = maxDeliveryDays × 86400`).
4. **Award (v2, batched)** — `score = wP·priceScore + wQ·reputation + wS·speedScore`
   computed on ciphertexts for eligible quotes (price ≤ cap, days ≤ max), **2 quotes
   per transaction**: `closeAndAward` is permissionless, carries the encrypted running
   best + cursor between calls (Open → Awarding → Awarded), and only the final batch
   makes `winnerIndex` + `hasWinner` publicly decryptable, finalized on-chain with the
   KMS proof (`FHE.checkSignatures`). Ties keep the earlier quote. Scoring scales are
   not uniform: quality/speed terms are 0..100, but
   `priceScore = min(cap − price, 10000) >> 7` is 0..78 in buckets of 128 units
   (maximum 7 at a 1000 cap), so the price term is weak at small caps.
5. **Delivery & settlement** — Winner submits a delivery hash. Owner confirms with an
   encrypted quality rating: the winner is paid the encrypted winning price, the unused
   cap is refunded to the mandate, and the winner's encrypted reputation updates (EMA).
   The dispute window is a confirmation window, not arbitration: if the owner stays
   silent past it, the winner claims full payment. If the winner never delivers, the
   owner reclaims the cap after the delivery deadline. If nobody drives the award
   batches, the owner can cancel an Open/Awarding tender after the quote deadline
   + 1-day grace and reclaim the reserved cap.
6. **Selective disclosure** — Owner can grant an auditor ACL access to a tender's cap,
   weights and (once finalized) winning price. Grants are irreversible, with no
   revoke; the demo's Manage tab exposes the grant with an irreversibility
   warning — treat any grant as permanent and double-check the address.

Reputation starts at an encrypted 50 for new vendors and is only decryptable by the
vendor itself. Losing quotes are decryptable by nobody except their own vendor —
not even the owner.

## Honest limits

Addresses, timing, quote count, tender metadata and the winner are public.
FHE hides values, not outcome predicates: **repeated tenders are an oracle** —
a single-quote tender reveals `price ≤ effective cap` via `hasWinner`, so an
agent with a Sybil vendor can binary-search the owner's encrypted limits at gas
cost. The agent knows the plaintexts it encrypts; run it inside the owner's
trust boundary — the contract bounds its spending total, not its tender count.
Off-chain collusion is not prevented. Reputation can be farmed (self-tenders,
rating 100) or reset (fresh address = 50), quote slots can be Sybil-filled,
quoted delivery days carry no late penalty, and there is no dispute mechanism
beyond the confirmation window. ERC-7984 operator approval is uncapped while
active (the only pull path is the owner signing `createMandate` themselves),
so the UI/scripts use a 1-hour expiry. Full analysis:
[docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

This is a testnet prototype with mock tokens. Unaudited. Not for mainnet funds.
`cUSDCMock`/`USDCMock` are Zama's official BSC-testnet mock tokens — they are
not USDC or cUSDT and have no monetary value; the "900" settlement below is
900 mock testnet units. The mainnet path swaps in a production ERC-7984
confidential token; no contract logic changes.

## Mainnet path & limits

Not mainnet-ready today: no external audit, and the Zama Protocol on BNB
Chain is testnet-only as of Dec 2026 (mainnet planned Q1 2027). The
production path is a chain-56 deployment wired to a production ERC-7984
confidential token (constructor token/decimals swap; award logic
unchanged), plus fixing or explicitly accepting the blockers above —
oracle probing, no dispute mechanism, reputation farming/Sybil slots,
delivery days not an SLA, public metadata, and unwrap amount leakage.
Full runbook, honest blockers, and prerequisites checklist:
[docs/MAINNET-READINESS.md](docs/MAINNET-READINESS.md). Until then:
testnet prototype, mock tokens, unaudited, not for mainnet funds.

## Repository layout

```
contracts/BlindAward.sol          FHE award engine (ZamaBscConfig, chain 97 + local)
contracts/MockConfidentialToken.sol  local-test ERC-7984 stand-in (never testnet evidence)
test/BlindAward.ts                23 FHE tests on the local Hardhat FHEVM mock
scripts/deploy.mjs                deploy to BSC testnet (official cUSDCMock)
scripts/e2e-testnet.mjs           full multi-wallet testnet proof (3-quote + 8-quote), records tx + HCU evidence
deployment.json / e2e-evidence.json   v2 deployment + E2E evidence
deployment-v1.json / e2e-evidence-v1.json / eight-quote-evidence.json   v1 history (incl. the HCU failure)
mcp/server.mjs                    MCP server: agent/vendor tools over stdio
frontend/                         Vite web app (judge read-only view + wallet flows)
docs/THREAT-MODEL.md              confidentiality design + leakage analysis
docs/MAINNET-READINESS.md         mainnet path, runbook, blockers, checklist
```

## Run it

```bash
npm install
npm test                 # local FHEVM mock tests (simulation, labelled as such)
npm run build:frontend   # static demo build
```

Testnet (needs a dedicated testnet wallet with tBNB; keys live outside the repo):

```bash
npm run deploy:testnet   # writes deployment.json
npm run e2e:testnet      # mandate -> tender -> quotes -> award -> settle, writes e2e-evidence.json
BLINDAWARD_ROLE=agent npm run mcp
```

## Stack (pinned)

Hardhat 3.25 · `@fhevm/solidity` 0.14.9 · `@fhevm/hardhat-plugin-v3` 0.14.2 ·
`@fhevm/sdk` 0.14.10 · `@zama-fhe/sdk` 3.10.0 (bscTestnet preset) · ethers 6 ·
Solidity 0.8.27 (cancun, viaIR). Settlement token: Zama's official BSC-testnet
`cUSDCMock` `0xbD875FBC6048461f703691793049Da082CeF9e78` (ERC-7984, 6 decimals),
underlying `USDCMock` `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`.

Amounts are denominated in whole token units (750 = 750 cUSDC); settlement
multiplies by 10^decimals. The price score saturates at 10,000 units and is
bucketed by 128 (`>> 7`): 0..78 at most, and at most 7 when the cap is 1000 —
not comparable to the 0..100 quality/speed terms.

## Status

- ✅ Contract compiles; 23/23 local FHE tests pass (multi-criteria award, clamp,
  settlement, ACL enforcement, auditor grant, timeouts, underfunded mandate,
  adversarial windows/late delivery/bogus proof, plus v2: 8-quote award in
  4 batches with correct winner, finalize-before-complete reverts, running best
  not publicly decryptable mid-award, cancel/refund from Open and Awarding,
  cancel after Awarded reverts, scoring edges, F-01 oracle-probing leak pinned,
  double-settle/non-winner-delivery reverts). Local mock = simulation.
- ✅ **v2 live on BSC testnet (chain 97)** — BlindAward
  [`0x620D9870af88C231F5DAcB9447676c5F30e0d7E7`](https://testnet.bscscan.com/address/0x620D9870af88C231F5DAcB9447676c5F30e0d7E7),
  deploy tx
  [`0x82cc06dd…7a5d`](https://testnet.bscscan.com/tx/0x82cc06dde479277546d8ff7a7ff25f0e7bbb0115a72ef88b1cf5a6776dea7a5d)
  (block 150883769). Full multi-wallet E2E with real Zama FHE passed
  every hard assertion on 27 Dec 2026 (`deployment.json` + `e2e-evidence.json`,
  32 transactions verified `status 0x1`):
  - **3-quote tender** (weights 10/10/80): quotes 800/10d, 900/5d, 1200 over-cap →
    award in 2 batches → winner index 1 → settlement of exactly 900 mock units,
    mandate remaining 4100 (100 cap refunded), winner reputation 50→60, owner
    blocked from decrypting the losing quote, auditor blocked before grant and
    able to decrypt the cap (1000) after the owner's grant.
  - **8-quote tender** (MAX_QUOTES, weights 50/20/30, same plaintexts that failed
    on v1): award in **4 batches of 2**, each batch ≈5.05M HCU global /
    ≈1.40M depth (caps 20M / 5M), gas ≈1.19–1.30M per batch, batches driven by
    agent, a stranger, and owner → winner index 6 (920/4d) → settlement of
    exactly 920 mock units, mandate remaining 3180 (80 refunded), winner
    reputation 50→57, owner blocked from decrypting a losing quote.
  - **Extra scenarios** (`scenarios-evidence.json`, 19 tx, 27 Dec 2026):
    all-over-cap tender → `hasWinner=false`, NoWinner, full 1000 cap refunded
    (remaining 2180→3180); identical quotes (100/10d vs 900/5d, equal
    reputation 50) flip winner with weights — speed-dominant 10/10/80 picks
    900/5d, price-dominant 80/10/10 picks 100/10d — both settled in mock
    units, mandate remaining 2180 after paying 900 + 100.
  - One honest hiccup: the first E2E run timed out encrypting quotes in
    parallel (relayer/RPC); on-chain reconciliation showed 0 quotes landed, so
    scenario B was resumed sequentially on the same tender
    (`scripts/e2e-resume-b.mjs`, noted in the evidence file).
- 📜 **v1 history (why v2 exists)**: v1
  [`0x63D189d0144C36d6c18CBe8aADC58aa00E090D85`](https://testnet.bscscan.com/address/0x63D189d0144C36d6c18CBe8aADC58aa00E090D85)
  passed the 3-quote E2E (`e2e-evidence-v1.json`) but its single-transaction
  award measured 16.64M HCU for 3 quotes (83% of the 20M cap, ~5.54M marginal
  per quote), so the 8-quote award reverted `HCUTransactionLimitExceeded`
  (tx `0xa354ec…0425`) — even 4 quotes would have reverted — and the reserved
  cap 1000 stayed locked with no cancel path (`eight-quote-evidence.json`).
  v2 fixes this with the batched award, cheaper exact scoring arithmetic
  (euint16 terms, scalar mul+div instead of mulDiv: ~2.53M HCU/quote), and the
  owner cancel/refund escape hatch. Design limits that remain (oracle probing,
  delivery-days not an SLA, no dispute, reputation farming, Sybil slots,
  coarse price score) are documented in Honest limits above and
  [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) — they are not claimed as fixed.
- ✅ Frontend builds with the v2 contract + evidence panel; MCP server drives
  batched awards and sets `deliveryWindow = maxDeliveryDays × 86400`.

Built for the BNB Chain Privacy Hackathon — Zama track (confidential onchain finance).
