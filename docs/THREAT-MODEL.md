# BlindAward — Threat Model

## What is encrypted (FHE, Zama Protocol on BSC testnet)
- Owner mandate: total budget escrowed, per-tender cap, remaining balance.
- Per tender: effective cap, preference weights (price / quality / speed).
- Per quote: price, delivery days.
- Vendor reputation score and owner quality ratings.
- Settlement and refund amounts (ERC-7984 confidential token transfers).

## Who can decrypt what
| Data | Owner | Agent | Vendor (self) | Vendor (others) | Auditor (granted) | Public |
|---|---|---|---|---|---|---|
| Mandate budget / remaining | yes | no | no | no | no | no |
| Tender cap | yes | no* | no | no | optional grant | no |
| Tender weights | no | no* | no | no | optional grant | no |
| Own quote | no | no | yes | no | no | no |
| Winning price | yes (grant at award) | no | winner only | no | optional grant | no |
| Scores | no | no | no | no | no | no |
| Reputation | no | no | yes | no | no | no |
| Winner index + hasWinner | yes | yes | yes | yes | yes | **yes (public decrypt)** |

*The agent creates the tender with encrypted inputs it generated, so the agent
knows the requested cap and weights it submitted (weights are the agent's
operating preferences under the owner's mandate, not a secret from the agent);
the contract clamps the cap to the mandate homomorphically, so the agent cannot
exceed the owner's encrypted limits. It cannot read those limits directly, but
award outcomes leak predicates over them (see oracle probing below). In v2 the
running best score is stored encrypted between award batches (`allowThis`
only) and is never granted to anyone; only the final winnerIndex + hasWinner
are made publicly decryptable. ACL grants in FHEVM are irreversible and there
is no revoke; the demo UI has no grant function, so grants are made via
contract calls/scripts and must be treated as permanent disclosure. Auditor
grant covers cap + weights, plus the winning price if granted after the winner
is finalized (grant again after finalization to include it). The auditor never
receives losing quotes, scores, reputation, or the mandate limits, so a grant
cannot fully re-verify the award scoring.

## What leaks (honest limits)
- Participant addresses, timing, number of quotes, tender spec hash/metadata,
  winner identity, and the fact/timing of settlement are public. Spec/delivery
  hashes are unsalted keccak256 of text in the UI/MCP, so low-entropy text can
  be dictionary-attacked; use high-entropy documents or a salted hash shared
  off-chain.
- Correlation of address + timing can reveal participation, not values.
  Unwrapping confidential tokens to the underlying ERC-20 is public in amount.
- The agent knows plaintexts it encrypts on the owner's behalf; run the agent
  inside the owner's trust boundary. The contract bounds its spending power,
  but not its tender count or velocity: it can open many tenders up to the
  mandate total, including to a colluding vendor.
- **Oracle probing**: FHE hides values, not outcome predicates. A single-quote
  tender reveals `price <= effective cap` via hasWinner, so an agent (with a
  Sybil vendor) can binary-search the owner's encrypted limits over repeated
  tenders at gas cost; vendors similarly learn score inequalities per award.
  This is a design limit of public winner decryption, not fixed in v2.
- **Delivery days are not an SLA**: quoted days affect eligibility/score only.
  The enforceable deadline is `quoteDeadline + deliveryWindow` (UI/MCP set
  deliveryWindow = maxDeliveryDays × 86400). A vendor can quote 1 day and
  deliver on the last allowed day with no penalty.
- **No dispute mechanism**: the dispute window is a confirmation window. Any
  delivery hash is accepted; after the window the winner can claim full
  payment even if the owner judges the delivery worthless (and claiming skips
  the reputation update). Owner protection is the rating, when they confirm.
- **Reputation is farmable**: self-tenders with rating 100 raise reputation
  toward 100 at gas cost; owners can tank a vendor with rating 0; a fresh
  address resets to 50. Reputation is a weak signal, not identity.
- **Quote slots are Sybil-able**: 8 slots, one per address, no bond/allowlist.
  An attacker can fill slots with ineligible quotes to force NoWinner.
- **Price score is coarse**: `priceScore = min(cap-price, 10000) >> 7` is
  0..78 in buckets of 128 units — at cap 1000 the maximum is 7, versus 0..100
  quality/speed terms. Ties (common with coarse scores) keep the earlier quote.
- FHE proves computation over submitted numbers, not that a quote/rating is
  truthful. Delivery quality remains an owner attestation.
- Quote count is public; a tender with one quote reveals that vendor won if awarded.

## Adversaries considered
- **Curious vendor**: cannot read rival quotes, cap, weights, or reputations;
  cannot game weights it cannot see.
- **Curious owner**: cannot read losing quotes or vendor reputations.
- **Compromised agent key**: spending bounded by encrypted mandate + per-tender
  cap enforced homomorphically; owner can revoke the mandate for future tenders.
- **Front-running / MEV**: quotes are ciphertexts; copying a quote ciphertext
  is bound to the original sender by the input proof, and identical prices do
  not reveal value.
- **Griefing**: winner no-delivery → refund after deadline; owner silence after
  delivery → winner claims after dispute window. Award batches are
  permissionless (anyone can drive `closeAndAward`, 2 quotes/tx in v2), and if
  nobody does, the owner can cancel an Open/Awarding tender after the quote
  deadline + 1-day grace to reclaim the reserved cap — escrow cannot lock
  forever. (In v1 the single-tx award reverted over the HCU cap at 8 quotes
  and the cap had no recovery path; that failure is why v2 exists.)
- **Overflow**: weights (≤100) and rating (≤100) are clamped homomorphically;
  reputation stays ≤100 by EMA construction; score terms are bounded
  (≤100·78 + 100·100 + 100·100) far below euint64 limits. Cap is clamped to
  mandate remaining, which is derived from the amount the token actually
  transferred, so settlement can never exceed escrowed funds.
- **Degenerate windows**: tender creation enforces quote/delivery windows > 0,
  dispute window ≥ 1 hour, and max delivery days in 1..3650, so a compromised
  agent cannot bypass owner confirmation with a zero dispute window. Delivery
  after the delivery deadline reverts.
- **Reputation Sybil**: a vendor can abandon a bad reputation by using a fresh
  address (starts at 50). Identity/staking is out of scope for the prototype.

## Additional known gaps (final audit, still true in v2)
- **No upper bounds on windows**: quote/delivery/dispute windows have
  minimums but no maximums, so a compromised agent can reserve cap for
  years-long windows or set a delivery window too short to ever deliver.
  Revoking the mandate does not cancel already-open tenders.
- **Agent self-dealing**: nothing stops the agent (or owner) also being a
  vendor, directly or via Sybil addresses; there is no tender-count or
  velocity limit, so the agent can drain the mandate total to a colluding
  vendor in per-tender-cap-sized tenders, including all-zero weights
  (first eligible quote wins) — bounded only by the mandate total.
- **Degenerate inputs accepted**: zero-price / zero-day quotes and
  all-zero weights are valid; reputation is read at award time, so a
  settlement landing between quote and award changes scores.
- **Silent partial transfer**: settlement/withdraw ignore the token's
  returned `transferred` amount. If the token ever transfers less than
  requested (insufficient balance semantics, denylist/pause), the tender
  still settles and the winner is underpaid with no retry path.
  `createMandate` does use the actual transferred amount, so phantom
  budget is not possible.
- **Finalize/refund races**: `finalizeWinner` can be repeated while the
  tender stays Awarded (idempotent; same winner), and after the delivery
  deadline the owner can refund an Awarded tender whose winner was never
  finalized — a slow finalizer loses the job. `completedJobs` and
  `reputationInitialized` are public per address, so business volume is
  visible even though reputation values are encrypted.
- **Grant target is unrestricted**: the owner may grant auditor access to
  any address, including themselves (the only way an owner can read the
  agent's weights) — or, by mistake, to the agent/vendor. Grants are
  permanent; there is no expiry or revoke.

## Out of scope (testnet prototype)
Mainnet deployment (see [MAINNET-READINESS.md](MAINNET-READINESS.md) for
the path and blockers), audited custody, legal enforceability of delivery,
Sybil resistance for vendor identities, metadata privacy (mixing/relayers
for sender anonymity).

## Operator approval (ERC-7984)
Funding a mandate uses `setOperator(BlindAward, expiry)` on cUSDCMock. Operator
approval is uncapped while active. The only pull path in this contract is
`confidentialTransferFrom(msg.sender, …)` in `createMandate`, so only the owner
can pull from themselves, in a transaction they sign; the residual risk is
being tricked into signing a second, larger mandate while approval is live.
Mitigations: scripts/UI set a
1-hour expiry, owners should keep only working balances in the funding wallet,
and expiry can be reset to 0 to revoke. A future version should fund via
`confidentialTransferAndCall` custody instead of standing operator approval.

## Token trust assumptions
cUSDCMock is Zama's official testnet wrapper. Wrapper denylist/observer roles
(if configured by the wrapper owner) are outside BlindAward's control and are a
trust assumption of the settlement token, on testnet and mainnet alike.
