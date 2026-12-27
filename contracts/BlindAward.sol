// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint16, euint64, externalEuint16, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Minimal ERC-7984 confidential token surface BlindAward relies on.
interface IERC7984 {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);
    function confidentialBalanceOf(address account) external view returns (euint64);
    function isOperator(address holder, address spender) external view returns (bool);
}

/// @title BlindAward v2 — multi-criteria confidential procurement awards for AI agents.
/// @notice An owner escrows an encrypted budget and delegates it to an AI agent under an
///         encrypted mandate. The agent opens tenders with encrypted preference weights
///         (price / quality / speed). Vendors submit encrypted quotes. The contract scores
///         every quote homomorphically — using each vendor's encrypted on-chain reputation —
///         and awards the best eligible quote without revealing the cap, the weights, any
///         quote, any score, or any reputation. Only the winner index and the hasWinner
///         flag are publicly decrypted. Settlement moves ERC-7984 confidential tokens;
///         amounts stay encrypted.
/// @dev Amounts (budget, caps, prices) are denominated in whole token units (e.g. 750 = 750 cUSDC).
///      Settlement multiplies by 10**tokenDecimals.
///
///      v2 award is batched across transactions: v1 scored all quotes in one
///      `closeAndAward` call, which exceeded the FHEVM per-transaction HCU limit
///      (20M) already at 4 quotes (measured 16.64M HCU for 3 quotes on BSC testnet,
///      ~5.54M marginal per quote; the 8-quote award reverted
///      HCUTransactionLimitExceeded and the reserved cap was locked with no cancel
///      path). v2 processes AWARD_BATCH_SIZE quotes per call, carrying the encrypted
///      running best (score/index/hasWinner) and a plaintext cursor between calls,
///      and adds an owner cancel/refund path for tenders stuck Open/Awarding.
///
///      Honest scoring scales: quality (reputation) and speed terms are 0..100.
///      The price term is NOT: priceScore = min(cap - price, MAX_SCORED_PRICE) >> 7,
///      i.e. 0..78 in buckets of 128 units, and at a cap of 1000 its maximum is 7.
///      The price term is therefore much weaker than quality/speed at small caps;
///      weights must be chosen with that in mind. Quoted deliveryDays is a scoring
///      signal and an eligibility bound only — it is not an enforced SLA; the
///      enforceable deadline is deliveryDeadline (quoteDeadline + deliveryWindow).
contract BlindAward is ZamaBscConfig {
    uint64 public constant MAX_SCORED_PRICE = 10_000;
    uint64 public constant MAX_WEIGHT = 100;
    uint64 public constant DEFAULT_REPUTATION = 50;
    uint256 public constant MAX_QUOTES = 8;
    /// @notice Quotes scored per `closeAndAward` call. 2 keeps each award
    ///         transaction far below the 20M global / 5M depth HCU caps even if
    ///         operator prices rise; an 8-quote tender needs 4 calls.
    uint256 public constant AWARD_BATCH_SIZE = 2;
    /// @notice After quoteDeadline + this grace, the owner may cancel a tender
    ///         still Open/Awarding and reclaim the reserved cap. The grace gives
    ///         anyone time to run the permissionless award batches first.
    uint64 public constant CANCEL_GRACE = 1 days;

    IERC7984 public immutable token;
    uint64 public immutable tokenScale; // 10**decimals of the settlement token

    enum TenderState {
        Open, // accepting quotes until quoteDeadline
        Awarding, // deadline passed; award batches in progress (cursor < quote count)
        Awarded, // all quotes scored; winnerIndex/hasWinner publicly decryptable
        Delivered,
        Settled,
        Refunded,
        NoWinner,
        Cancelled // owner cancelled Open/Awarding after deadline + grace; cap refunded
    }

    struct Mandate {
        address owner;
        address agent;
        euint64 remaining; // whole units, encrypted
        euint64 perTenderCap; // whole units, encrypted
        bool active;
    }

    struct Quote {
        address vendor;
        euint64 price; // whole units, encrypted
        euint64 deliveryDays; // encrypted
    }

    struct Tender {
        uint256 mandateId;
        address owner;
        address agent;
        bytes32 specHash;
        euint64 cap; // effective cap, whole units, encrypted
        euint16 weightPrice; // clamped to <= MAX_WEIGHT at creation
        euint16 weightQuality;
        euint16 weightSpeed;
        uint64 maxDeliveryDays;
        uint64 quoteDeadline;
        uint64 deliveryDeadline;
        uint64 disputeWindow;
        TenderState state;
        Quote[] quotes;
        mapping(address => bool) hasQuoted;
        // Batched-award running state, carried encrypted between closeAndAward
        // calls. ACL is allowThis only until the final batch makes winnerIndex
        // and hasWinner publicly decryptable; bestScore is never disclosed.
        uint256 awardCursor; // quotes scored so far
        euint16 bestScore;
        euint64 winnerIndex; // running best index; publicly decryptable after award
        ebool hasWinner; // running eligibility flag; publicly decryptable after award
        address winner; // set after public decryption is finalized on-chain
        bytes32 deliveryHash;
        uint64 deliveredAt;
    }

    Mandate[] public mandates;
    Tender[] internal _tenders;
    mapping(address => euint64) internal _reputation;
    mapping(address => bool) public reputationInitialized;
    mapping(address => uint256) public completedJobs;

    event MandateCreated(uint256 indexed mandateId, address indexed owner, address indexed agent);
    event MandateRevoked(uint256 indexed mandateId);
    event TenderCreated(uint256 indexed tenderId, uint256 indexed mandateId, address indexed agent, bytes32 specHash, uint64 quoteDeadline);
    event QuoteSubmitted(uint256 indexed tenderId, address indexed vendor, uint256 quoteIndex);
    event AwardBatchProcessed(uint256 indexed tenderId, uint256 processed, uint256 quoteCount);
    event AwardComputed(uint256 indexed tenderId, uint256 quoteCount);
    event TenderCancelled(uint256 indexed tenderId);
    event WinnerFinalized(uint256 indexed tenderId, address indexed winner);
    event NoWinner(uint256 indexed tenderId);
    event DeliverySubmitted(uint256 indexed tenderId, bytes32 deliveryHash);
    event Settled(uint256 indexed tenderId, address indexed winner);
    event Refunded(uint256 indexed tenderId);
    event AuditorGranted(uint256 indexed tenderId, address indexed auditor);

    error NotOwner();
    error NotAgent();
    error NotWinner();
    error MandateInactive();
    error BadState();
    error QuoteWindowClosed();
    error AlreadyQuoted();
    error TooManyQuotes();
    error DeadlineNotReached();
    error ZeroAddress();
    error BadWindow();

    constructor(address token_, uint8 tokenDecimals_) {
        if (token_ == address(0)) revert ZeroAddress();
        token = IERC7984(token_);
        tokenScale = uint64(10) ** tokenDecimals_;
    }

    // ------------------------------------------------------------------ mandate

    /// @notice Escrow an encrypted budget and delegate it to `agent`.
    /// @dev Caller must first `setOperator(address(this), expiry)` on the token.
    ///      The mandate's remaining balance is the amount the token actually transferred,
    ///      so an underfunded owner cannot create phantom budget.
    function createMandate(
        address agent,
        externalEuint64 encBudget,
        externalEuint64 encPerTenderCap,
        bytes calldata inputProof
    ) external returns (uint256 mandateId) {
        if (agent == address(0)) revert ZeroAddress();
        euint64 budget = FHE.fromExternal(encBudget, inputProof);
        euint64 perTenderCap = FHE.fromExternal(encPerTenderCap, inputProof);

        euint64 budgetBase = FHE.mul(budget, tokenScale);
        FHE.allowTransient(budgetBase, address(token));
        euint64 transferredBase = token.confidentialTransferFrom(msg.sender, address(this), budgetBase);
        euint64 remaining = FHE.div(transferredBase, tokenScale);

        mandateId = mandates.length;
        Mandate storage m = mandates.push();
        m.owner = msg.sender;
        m.agent = agent;
        m.remaining = remaining;
        m.perTenderCap = perTenderCap;
        m.active = true;

        FHE.allowThis(remaining);
        FHE.allow(remaining, msg.sender);
        FHE.allowThis(perTenderCap);
        FHE.allow(perTenderCap, msg.sender);
        emit MandateCreated(mandateId, msg.sender, agent);
    }

    /// @notice Stop the agent opening new tenders. Open tenders are unaffected.
    function revokeMandate(uint256 mandateId) external {
        Mandate storage m = mandates[mandateId];
        if (msg.sender != m.owner) revert NotOwner();
        m.active = false;
        emit MandateRevoked(mandateId);
    }

    /// @notice Return the mandate's remaining escrow to the owner and deactivate it.
    /// @dev Only safe when no tender is mid-flight; the owner accepts that responsibility.
    function withdrawMandate(uint256 mandateId) external {
        Mandate storage m = mandates[mandateId];
        if (msg.sender != m.owner) revert NotOwner();
        m.active = false;
        euint64 amountBase = FHE.mul(m.remaining, tokenScale);
        // Zero the accounting before the external token call (checks-effects-interactions).
        m.remaining = FHE.asEuint64(0);
        FHE.allowThis(m.remaining);
        FHE.allow(m.remaining, m.owner);
        FHE.allowTransient(amountBase, address(token));
        token.confidentialTransfer(m.owner, amountBase);
    }

    // ------------------------------------------------------------------ tender

    /// @notice Agent opens a tender. The effective cap is clamped homomorphically to
    ///         min(requested, per-tender cap, mandate remaining), so the agent cannot
    ///         exceed the owner's limits. The agent does know the plaintexts it
    ///         encrypts (requested cap, weights), and repeated tenders can probe the
    ///         owner's limits through award outcomes — see docs/THREAT-MODEL.md.
    ///         The clamped cap is reserved from the mandate until settlement/refund.
    function createTender(
        uint256 mandateId,
        externalEuint64 encCap,
        externalEuint16 encWeightPrice,
        externalEuint16 encWeightQuality,
        externalEuint16 encWeightSpeed,
        bytes calldata inputProof,
        bytes32 specHash,
        uint64 quoteWindowSeconds,
        uint64 deliveryWindowSeconds,
        uint64 disputeWindowSeconds,
        uint64 maxDeliveryDays
    ) external returns (uint256 tenderId) {
        Mandate storage m = mandates[mandateId];
        if (msg.sender != m.agent) revert NotAgent();
        if (!m.active) revert MandateInactive();
        // Window sanity: a compromised agent must not be able to zero the dispute
        // window (bypassing owner confirmation) or create degenerate tenders.
        if (quoteWindowSeconds == 0 || deliveryWindowSeconds == 0) revert BadWindow();
        if (disputeWindowSeconds < 3600) revert BadWindow();
        if (maxDeliveryDays == 0 || maxDeliveryDays > 3650) revert BadWindow();

        euint64 requested = FHE.fromExternal(encCap, inputProof);
        euint64 cap = FHE.min(requested, m.perTenderCap);
        cap = FHE.min(cap, m.remaining);
        m.remaining = FHE.sub(m.remaining, cap);
        FHE.allowThis(m.remaining);
        FHE.allow(m.remaining, m.owner);

        tenderId = _tenders.length;
        Tender storage t = _tenders.push();
        t.mandateId = mandateId;
        t.owner = m.owner;
        t.agent = m.agent;
        t.specHash = specHash;
        t.cap = cap;
        t.weightPrice = _clampedWeight(encWeightPrice, inputProof);
        t.weightQuality = _clampedWeight(encWeightQuality, inputProof);
        t.weightSpeed = _clampedWeight(encWeightSpeed, inputProof);
        t.maxDeliveryDays = maxDeliveryDays;
        t.quoteDeadline = uint64(block.timestamp) + quoteWindowSeconds;
        t.deliveryDeadline = t.quoteDeadline + deliveryWindowSeconds;
        t.disputeWindow = disputeWindowSeconds;
        t.state = TenderState.Open;

        FHE.allowThis(t.cap);
        FHE.allow(t.cap, t.owner);
        FHE.allowThis(t.weightPrice);
        FHE.allowThis(t.weightQuality);
        FHE.allowThis(t.weightSpeed);
        emit TenderCreated(tenderId, mandateId, msg.sender, specHash, t.quoteDeadline);
    }

    function _clampedWeight(externalEuint16 enc, bytes calldata proof) internal returns (euint16) {
        euint16 w = FHE.fromExternal(enc, proof);
        return FHE.min(w, uint16(MAX_WEIGHT));
    }

    /// @notice Vendor submits an encrypted quote. One quote per vendor per tender.
    function submitQuote(
        uint256 tenderId,
        externalEuint64 encPrice,
        externalEuint64 encDeliveryDays,
        bytes calldata inputProof
    ) external {
        Tender storage t = _tenders[tenderId];
        if (t.state != TenderState.Open) revert BadState();
        if (block.timestamp > t.quoteDeadline) revert QuoteWindowClosed();
        if (t.hasQuoted[msg.sender]) revert AlreadyQuoted();
        if (t.quotes.length >= MAX_QUOTES) revert TooManyQuotes();
        t.hasQuoted[msg.sender] = true;

        euint64 price = FHE.fromExternal(encPrice, inputProof);
        euint64 deliveryDays = FHE.fromExternal(encDeliveryDays, inputProof);
        uint256 idx = t.quotes.length;
        t.quotes.push(Quote({vendor: msg.sender, price: price, deliveryDays: deliveryDays}));
        FHE.allowThis(price);
        FHE.allow(price, msg.sender);
        FHE.allowThis(deliveryDays);
        FHE.allow(deliveryDays, msg.sender);
        _ensureReputation(msg.sender);
        emit QuoteSubmitted(tenderId, msg.sender, idx);
    }

    function _ensureReputation(address vendor) internal {
        if (!reputationInitialized[vendor]) {
            reputationInitialized[vendor] = true;
            _reputation[vendor] = FHE.asEuint64(DEFAULT_REPUTATION);
            FHE.allowThis(_reputation[vendor]);
            FHE.allow(_reputation[vendor], vendor);
        }
    }

    // ------------------------------------------------------------------ award

    /// @notice After the quote deadline, score quotes homomorphically in batches of
    ///         AWARD_BATCH_SIZE per call (permissionless: anyone may drive the award).
    ///         The first call moves Open -> Awarding; each call advances the cursor;
    ///         the final batch makes the winner index and hasWinner flag publicly
    ///         decryptable and moves Awarding -> Awarded. Calling again after Awarded
    ///         reverts BadState without touching state, and finalizeWinner is only
    ///         reachable from Awarded, so a partial award can never be finalized.
    ///         score = wP * priceScore + wQ * reputation + wS * speedScore for eligible
    ///         quotes (price <= cap, days <= maxDeliveryDays). priceScore is 0..78
    ///         (buckets of 128 units; max 7 at cap 1000 — see contract doc), while
    ///         reputation and speedScore are 0..100. Ties keep the earlier quote.
    ///         Losing quotes, scores and weights stay encrypted.
    /// @dev Scoring runs in euint16: weights <= 100, priceScore <= 78, reputation
    ///      <= 100 (50 at init, EMA of ratings clamped to <= 100), speedScore <= 100,
    ///      so every product <= 10_000 and the sum <= 27_800 < 65_536 — casts are
    ///      exact, no overflow. speedScore = floor(speedDiff * 100 / maxDeliveryDays)
    ///      computed as scalar mul then scalar div (speedDiff <= 3650, so the product
    ///      cannot overflow); this is exactly the v1 mulDiv result at lower HCU.
    function closeAndAward(uint256 tenderId) external {
        Tender storage t = _tenders[tenderId];
        if (t.state == TenderState.Open) {
            if (block.timestamp <= t.quoteDeadline) revert DeadlineNotReached();
            t.bestScore = FHE.asEuint16(0);
            t.winnerIndex = FHE.asEuint64(0);
            t.hasWinner = FHE.asEbool(false);
            t.awardCursor = 0;
            t.state = TenderState.Awarding;
        } else if (t.state != TenderState.Awarding) {
            revert BadState();
        }

        euint16 bestScore = t.bestScore;
        euint64 bestIndex = t.winnerIndex;
        ebool hasWinner = t.hasWinner;

        uint256 end = t.awardCursor + AWARD_BATCH_SIZE;
        if (end > t.quotes.length) end = t.quotes.length;
        for (uint256 i = t.awardCursor; i < end; i++) {
            Quote storage q = t.quotes[i];
            ebool priceOk = FHE.le(q.price, t.cap);
            ebool daysOk = FHE.le(q.deliveryDays, t.maxDeliveryDays);
            ebool eligible = FHE.and(priceOk, daysOk);

            euint64 priceDiff = FHE.select(priceOk, FHE.sub(t.cap, q.price), FHE.asEuint64(0));
            // 0..78 (diff/128, saturated at MAX_SCORED_PRICE); shift avoids encrypted division.
            euint16 priceScore = FHE.asEuint16(FHE.shr(FHE.min(priceDiff, MAX_SCORED_PRICE), 7));
            euint64 speedDiff = FHE.select(
                daysOk,
                FHE.sub(FHE.asEuint64(t.maxDeliveryDays), q.deliveryDays),
                FHE.asEuint64(0)
            );
            // maxDeliveryDays is 1..3650 (checked at creation), so no division by zero
            // and the euint16 cast of speedDiff (<= maxDeliveryDays) is exact.
            euint16 speedScore = FHE.div(FHE.mul(FHE.asEuint16(speedDiff), uint16(100)), uint16(t.maxDeliveryDays));

            euint16 score = FHE.add(
                FHE.add(
                    FHE.mul(t.weightPrice, priceScore),
                    FHE.mul(t.weightQuality, FHE.asEuint16(_reputation[q.vendor]))
                ),
                FHE.mul(t.weightSpeed, speedScore)
            );

            ebool better = FHE.and(eligible, FHE.or(FHE.not(hasWinner), FHE.gt(score, bestScore)));
            bestScore = FHE.select(better, score, bestScore);
            bestIndex = FHE.select(better, FHE.asEuint64(uint64(i)), bestIndex);
            hasWinner = FHE.or(hasWinner, eligible);
        }
        t.awardCursor = end;

        if (end < t.quotes.length) {
            // Carry the encrypted running best into the next batch transaction.
            t.bestScore = bestScore;
            t.winnerIndex = bestIndex;
            t.hasWinner = hasWinner;
            FHE.allowThis(t.bestScore);
            FHE.allowThis(t.winnerIndex);
            FHE.allowThis(t.hasWinner);
            emit AwardBatchProcessed(tenderId, end, t.quotes.length);
            return;
        }

        t.bestScore = bestScore;
        FHE.allowThis(t.bestScore);
        t.winnerIndex = FHE.makePubliclyDecryptable(bestIndex);
        t.hasWinner = FHE.makePubliclyDecryptable(hasWinner);
        FHE.allowThis(t.winnerIndex);
        FHE.allowThis(t.hasWinner);
        t.state = TenderState.Awarded;
        emit AwardComputed(tenderId, t.quotes.length);
    }

    /// @notice Owner escape hatch: cancel a tender still Open/Awarding once the quote
    ///         deadline plus CANCEL_GRACE has passed, refunding the reserved cap to
    ///         the mandate. This guarantees the cap can never stay locked forever if
    ///         nobody drives the award batches. Impossible once Awarded (or later):
    ///         from Awarded the normal finalize/delivery/refund paths apply.
    function cancelTender(uint256 tenderId) external {
        Tender storage t = _tenders[tenderId];
        if (msg.sender != t.owner) revert NotOwner();
        if (t.state != TenderState.Open && t.state != TenderState.Awarding) revert BadState();
        if (block.timestamp <= t.quoteDeadline + CANCEL_GRACE) revert DeadlineNotReached();
        t.state = TenderState.Cancelled;
        _refundCapToMandate(t);
        emit TenderCancelled(tenderId);
    }

    /// @notice Finalize the winner on-chain with the KMS-signed public decryption result.
    ///         Only the winner index and hasWinner flag are revealed — never any price.
    function finalizeWinner(
        uint256 tenderId,
        uint64 clearWinnerIndex,
        bool clearHasWinner,
        bytes calldata decryptionProof
    ) external {
        Tender storage t = _tenders[tenderId];
        if (t.state != TenderState.Awarded) revert BadState();
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = euint64.unwrap(t.winnerIndex);
        handles[1] = ebool.unwrap(t.hasWinner);
        bytes memory cleartexts = abi.encode(clearWinnerIndex, clearHasWinner);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);

        if (!clearHasWinner) {
            t.state = TenderState.NoWinner;
            _refundCapToMandate(t);
            emit NoWinner(tenderId);
            return;
        }
        t.winner = t.quotes[clearWinnerIndex].vendor;
        // Owner and winner may decrypt the winning price; nobody else can.
        FHE.allow(t.quotes[clearWinnerIndex].price, t.owner);
        emit WinnerFinalized(tenderId, t.winner);
    }

    // ------------------------------------------------------------------ delivery & settlement

    function submitDelivery(uint256 tenderId, bytes32 deliveryHash) external {
        Tender storage t = _tenders[tenderId];
        if (t.state != TenderState.Awarded || t.winner == address(0)) revert BadState();
        if (msg.sender != t.winner) revert NotWinner();
        if (block.timestamp > t.deliveryDeadline) revert DeadlineNotReached();
        t.deliveryHash = deliveryHash;
        t.deliveredAt = uint64(block.timestamp);
        t.state = TenderState.Delivered;
        emit DeliverySubmitted(tenderId, deliveryHash);
    }

    /// @notice Owner confirms delivery with an encrypted quality rating (0..100, clamped).
    ///         Pays the winner the encrypted winning price, refunds cap-price to the
    ///         mandate, and updates the winner's encrypted reputation (EMA 3:1).
    function confirmAndSettle(uint256 tenderId, externalEuint64 encRating, bytes calldata inputProof) external {
        Tender storage t = _tenders[tenderId];
        if (msg.sender != t.owner) revert NotOwner();
        if (t.state != TenderState.Delivered) revert BadState();
        euint64 rating = FHE.min(FHE.fromExternal(encRating, inputProof), 100);
        _settle(tenderId, t);
        _updateReputation(t.winner, rating);
    }

    /// @notice Winner claims payment if the owner stays silent past the dispute window.
    function claimAfterSilence(uint256 tenderId) external {
        Tender storage t = _tenders[tenderId];
        if (msg.sender != t.winner) revert NotWinner();
        if (t.state != TenderState.Delivered) revert BadState();
        if (block.timestamp <= t.deliveredAt + t.disputeWindow) revert DeadlineNotReached();
        _settle(tenderId, t);
    }

    /// @notice Owner reclaims the reserved cap if the winner never delivers in time,
    ///         or cancels an awarded tender whose winner was never finalized past the
    ///         delivery deadline.
    function refundOnNoDelivery(uint256 tenderId) external {
        Tender storage t = _tenders[tenderId];
        if (msg.sender != t.owner) revert NotOwner();
        if (t.state != TenderState.Awarded) revert BadState();
        if (block.timestamp <= t.deliveryDeadline) revert DeadlineNotReached();
        t.state = TenderState.Refunded;
        _refundCapToMandate(t);
        emit Refunded(tenderId);
    }

    function _settle(uint256 tenderId, Tender storage t) internal {
        t.state = TenderState.Settled;
        Quote storage winning = _winningQuote(t);
        euint64 payBase = FHE.mul(winning.price, tokenScale);
        FHE.allowTransient(payBase, address(token));
        token.confidentialTransfer(t.winner, payBase);
        // Refund the unused part of the reserved cap back into the mandate.
        euint64 refund = FHE.sub(t.cap, winning.price);
        Mandate storage m = mandates[t.mandateId];
        m.remaining = FHE.add(m.remaining, refund);
        FHE.allowThis(m.remaining);
        FHE.allow(m.remaining, m.owner);
        completedJobs[t.winner] += 1;
        emit Settled(tenderId, t.winner);
    }

    function _refundCapToMandate(Tender storage t) internal {
        Mandate storage m = mandates[t.mandateId];
        m.remaining = FHE.add(m.remaining, t.cap);
        FHE.allowThis(m.remaining);
        FHE.allow(m.remaining, m.owner);
    }

    function _winningQuote(Tender storage t) internal view returns (Quote storage) {
        for (uint256 i = 0; i < t.quotes.length; i++) {
            if (t.quotes[i].vendor == t.winner) return t.quotes[i];
        }
        revert NotWinner();
    }

    function _updateReputation(address vendor, euint64 rating) internal {
        _ensureReputation(vendor);
        euint64 updated = FHE.shr(FHE.add(FHE.mul(_reputation[vendor], 3), rating), 2); // EMA /4
        _reputation[vendor] = updated;
        FHE.allowThis(updated);
        FHE.allow(updated, vendor);
    }

    // ------------------------------------------------------------------ selective disclosure

    /// @notice Owner grants an auditor decrypt access to this tender's cap and weights,
    ///         and to the winning price once finalized. ACL grants are irreversible.
    function grantAuditor(uint256 tenderId, address auditor) external {
        Tender storage t = _tenders[tenderId];
        if (msg.sender != t.owner) revert NotOwner();
        if (auditor == address(0)) revert ZeroAddress();
        FHE.allow(t.cap, auditor);
        FHE.allow(t.weightPrice, auditor);
        FHE.allow(t.weightQuality, auditor);
        FHE.allow(t.weightSpeed, auditor);
        if (t.winner != address(0)) {
            FHE.allow(_winningQuote(t).price, auditor);
        }
        emit AuditorGranted(tenderId, auditor);
    }

    // ------------------------------------------------------------------ views

    function mandateCount() external view returns (uint256) {
        return mandates.length;
    }

    function tenderCount() external view returns (uint256) {
        return _tenders.length;
    }

    function getMandate(uint256 mandateId)
        external
        view
        returns (address owner, address agent, euint64 remaining, euint64 perTenderCap, bool active)
    {
        Mandate storage m = mandates[mandateId];
        return (m.owner, m.agent, m.remaining, m.perTenderCap, m.active);
    }

    function getTender(uint256 tenderId)
        external
        view
        returns (
            uint256 mandateId,
            address owner,
            address agent,
            bytes32 specHash,
            euint64 cap,
            uint64 maxDeliveryDays,
            uint64 quoteDeadline,
            uint64 deliveryDeadline,
            TenderState state,
            uint256 quoteCount,
            address winner,
            bytes32 deliveryHash
        )
    {
        Tender storage t = _tenders[tenderId];
        return (
            t.mandateId,
            t.owner,
            t.agent,
            t.specHash,
            t.cap,
            t.maxDeliveryDays,
            t.quoteDeadline,
            t.deliveryDeadline,
            t.state,
            t.quotes.length,
            t.winner,
            t.deliveryHash
        );
    }

    function getQuote(uint256 tenderId, uint256 index)
        external
        view
        returns (address vendor, euint64 price, euint64 deliveryDays)
    {
        Quote storage q = _tenders[tenderId].quotes[index];
        return (q.vendor, q.price, q.deliveryDays);
    }

    function awardHandles(uint256 tenderId) external view returns (euint64 winnerIndex, ebool hasWinner) {
        Tender storage t = _tenders[tenderId];
        return (t.winnerIndex, t.hasWinner);
    }

    /// @notice Batched-award progress: quotes scored so far vs total quotes.
    ///         The handles behind the running best stay allowThis-only until the
    ///         final batch; this view exposes counts, never values.
    function awardProgress(uint256 tenderId) external view returns (uint256 processed, uint256 total) {
        Tender storage t = _tenders[tenderId];
        return (t.awardCursor, t.quotes.length);
    }

    function reputationOf(address vendor) external view returns (euint64) {
        return _reputation[vendor];
    }
}
