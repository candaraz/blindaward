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
exceed the owner's encrypted limits even though it never learns them. Scores
are computed transiently inside `closeAndAward` and are never stored or granted
to anyone. ACL grants in FHEVM are irreversible; the UI warns before granting
auditor access. Auditor grant covers cap + weights, plus the winning price if
granted after the winner is finalized (grant again after finalization to include it).

## What leaks (honest limits)
- Participant addresses, timing, number of quotes, tender spec hash/metadata,
  winner identity, and the fact/timing of settlement are public.
- Correlation of address + timing can reveal participation, not values.
- The agent knows plaintexts it encrypts on the owner's behalf; run the agent
  inside the owner's trust boundary. The contract bounds its spending power.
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
  delivery → winner claims after dispute window.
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

## Out of scope (testnet prototype)
Mainnet deployment, audited custody, legal enforceability of delivery,
Sybil resistance for vendor identities, metadata privacy (mixing/relayers
for sender anonymity).

## Operator approval (ERC-7984)
Funding a mandate uses `setOperator(BlindAward, expiry)` on cUSDCMock. Operator
approval is uncapped while active — BlindAward could in principle move the
owner's whole confidential balance until expiry. Mitigations: scripts/UI set a
1-hour expiry, owners should keep only working balances in the funding wallet,
and expiry can be reset to 0 to revoke. A future version should fund via
`confidentialTransferAndCall` custody instead of standing operator approval.

## Token trust assumptions
cUSDCMock is Zama's official testnet wrapper. Wrapper denylist/observer roles
(if configured by the wrapper owner) are outside BlindAward's control and are a
trust assumption of the settlement token, on testnet and mainnet alike.
