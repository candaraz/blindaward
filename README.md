# BlindAward

**The best bid wins. Nobody sees the bids.**

Multi-criteria confidential procurement awards for AI agents, built with the
[Zama Protocol](https://docs.zama.org/protocol) (FHE) on **BNB Smart Chain testnet**.

An owner delegates an encrypted budget to an AI procurement agent. Vendors submit
encrypted quotes. The contract scores every quote homomorphically — price, quality
(vendor reputation) and speed, weighted by the owner's encrypted preferences — and
awards the best eligible quote. Settlement moves ERC-7984 confidential tokens.
**Only the winner's identity is ever revealed.**

## Why confidentiality is the product

| If this were public… | …this breaks |
|---|---|
| Owner's preference weights | Vendors game the scoring formula instead of competing honestly |
| Budget cap | Every quote anchors just under the cap |
| Vendor quotes | Collusion, front-running, no honest pricing |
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
   `min(requested, per-tender cap, mandate remaining)` — the agent never learns the
   owner's limits and cannot exceed them.
3. **Quotes** — Vendors submit encrypted price + delivery days (max 8 quotes; HCU depth bound).
4. **Award** — `score = wP·priceScore + wQ·reputation + wS·speedScore` computed on
   ciphertexts for eligible quotes (price ≤ cap, days ≤ max). Ties keep the earlier quote.
   Only `winnerIndex` + `hasWinner` are made publicly decryptable and finalized on-chain
   with the KMS proof (`FHE.checkSignatures`).
5. **Delivery & settlement** — Winner submits a delivery hash. Owner confirms with an
   encrypted quality rating: the winner is paid the encrypted winning price, the unused
   cap is refunded to the mandate, and the winner's encrypted reputation updates (EMA).
   Timeout paths protect both sides (no-delivery refund, silent-owner claim).
6. **Selective disclosure** — Owner can grant an auditor ACL access to a tender's cap,
   weights and winning price. Grants are irreversible; the UI warns first.

Reputation starts at an encrypted 50 for new vendors and is only decryptable by the
vendor itself. Losing quotes are decryptable by nobody except their own vendor —
not even the owner.

## Honest limits

Addresses, timing, quote count, tender metadata and the winner are public.
Correlation can reveal participation, not values. FHE proves computation over
submitted numbers, not that a quote or rating is truthful. The agent knows the
plaintexts it encrypts on the owner's behalf — run it inside the owner's trust
boundary; the contract bounds its spending power. ERC-7984 operator approval is
uncapped while active, so the UI/scripts use a 1-hour expiry. Full analysis:
[docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

This is a testnet prototype with mock tokens. Unaudited. Not for mainnet funds.

## Repository layout

```
contracts/BlindAward.sol          FHE award engine (ZamaBscConfig, chain 97 + local)
contracts/MockConfidentialToken.sol  local-test ERC-7984 stand-in (never testnet evidence)
test/BlindAward.ts                16 FHE tests on the local Hardhat FHEVM mock
scripts/deploy.mjs                deploy to BSC testnet (official cUSDCMock)
scripts/e2e-testnet.mjs           full multi-wallet testnet proof, records tx evidence
mcp/server.mjs                    MCP server: agent/vendor tools over stdio
frontend/                         Vite web app (judge read-only view + wallet flows)
docs/THREAT-MODEL.md              confidentiality design + leakage analysis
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
multiplies by 10^decimals. The price score saturates at 10,000 units so the
three score terms share a comparable scale.

## Status

- ✅ Contract compiles; 16/16 local FHE tests pass (multi-criteria award, clamp,
  settlement, ACL enforcement, auditor grant, timeouts, underfunded mandate,
  adversarial windows/late delivery/bogus proof). Local mock = simulation.
- ✅ Frontend builds; MCP server implemented. Security audit + fixes applied
  before any testnet execution (window sanity, late-delivery revert, CEI
  withdraw, frontend chain-97 signing guard, single-role MCP key loading).
- ✅ **Live on BSC testnet (chain 97)** — BlindAward
  [`0x63D189d0144C36d6c18CBe8aADC58aa00E090D85`](https://testnet.bscscan.com/address/0x63D189d0144C36d6c18CBe8aADC58aa00E090D85),
  deploy tx
  [`0x0b8575…a028a`](https://testnet.bscscan.com/tx/0x0b8575f2027c7558c4dfbc153e76cbaf41aac9f9b31cc54ae1180682df5a028a)
  (block 150872184). Full multi-wallet E2E with real Zama FHE passed every
  hard assertion on 27 Dec 2026 (`deployment.json` + `e2e-evidence.json`):
  encrypted mandate 5000 / cap 1000 → tender (weights 10/10/80) → 3 encrypted
  quotes (800/10d, 900/5d, 1200 over-cap) → homomorphic award → public
  decrypt of winner index only (1) + KMS-proof finalize → delivery →
  settlement of exactly 900 cUSDCMock to the winner, mandate remaining 4100
  (unused cap refunded), winner reputation 50→60, owner blocked from
  decrypting the losing quote, auditor blocked before grant and able to
  decrypt the cap (1000) after the owner's grant. All 24 testnet transactions
  (deploy, role funding, mint/wrap, mandate, tender, quotes, award, settle,
  grant) verified `status 0x1` on-chain; total gas cost ≈0.0011 tBNB.

Built for the BNB Chain Privacy Hackathon — Zama track (confidential onchain finance).
