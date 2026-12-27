// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @notice Versioned, non-upgradeable single-asset reserve. No administrator sweep or beneficiary setter.
/// @dev Human merits are adjudicated by the accepted reviewer arrangement. A digest does not prove evidence true.
contract ExitBondEscrowV1 is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;
    bytes32 public constant ACCEPT_TYPEHASH = keccak256("AgreementAcceptance(bytes32 termsHash,uint256 nonce,uint64 expiry)");
    bytes32 public constant CANCEL_TYPEHASH = keccak256("Termination(bytes32 agreementId,bytes32 termsDigest,uint64 effectiveAt,uint256 nonce,uint64 expiry)");
    address public constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    IERC20 public immutable token;
    address public immutable guardian;
    uint256 public immutable network;
    bool public paused;
    uint256 public outstandingLiabilities;

    struct Terms {
        bytes32 agreementId;
        bytes32 termsDigest;
        uint32 version;
        address vendor;
        address customer;
        address beneficiary;
        address reviewer;
        address backupReviewer;
        address decisionApprover;
        uint256 cap;
        uint64 startsAt;
        uint64 endsAt;
        uint64 noticeDeadline;
        uint64 curePeriod;
        uint64 challengePeriod;
        uint64 appealPeriod;
        uint64 reviewerTimeout;
        uint256 nonce;
        uint64 consentExpiry;
    }
    struct Reserve {
        uint256 funded;
        uint256 availableLocked;
        uint256 claimEncumbered;
        uint256 payoutCredits;
        uint256 refundCredits;
        uint256 paid;
        uint256 refunded;
    }
    enum ClaimState { None, Noticed, Proposed, ApprovedPendingAppeal, Appealed, Settled }
    struct Claim {
        bytes32 claimId;
        bytes32 evidenceCommitment;
        bytes32 challengeCommitment;
        bytes32 decisionCommitment;
        bytes32 appealCommitment;
        uint64 noticedAt;
        uint64 appealDeadline;
        uint256 proposedAmount;
        address proposedBy;
        address appealReviewer;
        ClaimState state;
        bool appealUsed;
    }
    mapping(bytes32 => Terms) private _terms;
    mapping(bytes32 => Reserve) private _reserves;
    mapping(bytes32 => Claim) private _claims;
    mapping(bytes32 => mapping(bytes32 => bool)) public usedClaimIds;
    mapping(bytes32 => uint64) public terminatedAt;
    mapping(bytes32 => uint256) public terminationNonce;

    error Unauthorized();
    error InvalidTerms();
    error InvalidState();
    error InvalidSignature();
    error Deadline();
    error Paused();
    error UnsupportedAsset();
    error UnsupportedTransfer();
    event Registered(bytes32 indexed agreementId, bytes32 indexed termsDigest, uint32 version, address vendor, address customer, address beneficiary, uint256 cap);
    event Funded(bytes32 indexed agreementId, uint256 amount);
    event Notice(bytes32 indexed agreementId, bytes32 indexed claimId, bytes32 evidenceCommitment, uint64 incidentAt, uint256 encumbered);
    event Challenged(bytes32 indexed agreementId, bytes32 indexed claimId, bytes32 commitment);
    event DecisionProposed(bytes32 indexed agreementId, bytes32 indexed claimId, uint256 amount, bytes32 commitment, address reviewer);
    event DecisionConfirmed(bytes32 indexed agreementId, bytes32 indexed claimId, uint256 amount, uint64 appealDeadline);
    event Appealed(bytes32 indexed agreementId, bytes32 indexed claimId, bytes32 commitment);
    event Credited(bytes32 indexed agreementId, bytes32 indexed claimId, uint256 payout, uint256 released);
    event PayoutWithdrawn(bytes32 indexed agreementId, address indexed beneficiary, uint256 amount);
    event RefundCredited(bytes32 indexed agreementId, uint256 amount);
    event RefundWithdrawn(bytes32 indexed agreementId, address indexed vendor, uint256 amount);
    event Terminated(bytes32 indexed agreementId, uint64 effectiveAt);
    event PauseChanged(bool paused);

    constructor(address asset, address emergencyGuardian, bool localTestMode) EIP712("ExitBondEscrow", "1") {
        if (emergencyGuardian == address(0) || asset.code.length == 0) revert InvalidTerms();
        if (block.chainid == 31337) {
            if (!localTestMode) revert UnsupportedAsset();
        } else if (localTestMode || (block.chainid != 8453 && block.chainid != 84532)
            || asset != (block.chainid == 8453 ? BASE_USDC : SEPOLIA_USDC)) revert UnsupportedAsset();
        if (IERC20Metadata(asset).decimals() != 6) revert UnsupportedAsset();
        token = IERC20(asset);
        guardian = emergencyGuardian;
        network = block.chainid;
    }

    modifier live() { if (paused) revert Paused(); _; }
    function terms(bytes32 id) external view returns (Terms memory) { return _terms[id]; }
    function reserve(bytes32 id) external view returns (Reserve memory) { return _reserves[id]; }
    function claim(bytes32 id) external view returns (Claim memory) { return _claims[id]; }

    function acceptanceDigest(Terms memory t) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(ACCEPT_TYPEHASH, keccak256(abi.encode(t)), t.nonce, t.consentExpiry)));
    }
    function register(Terms calldata t, bytes calldata vendorSignature, bytes calldata customerSignature) external live nonReentrant {
        if (_terms[t.agreementId].vendor != address(0) || t.agreementId == bytes32(0) || t.termsDigest == bytes32(0)
            || t.version == 0 || t.cap == 0 || t.vendor == address(0) || t.customer == address(0)
            || t.beneficiary == address(0) || t.beneficiary == address(this) || t.vendor == address(this)
            || t.vendor == t.customer || t.startsAt < block.timestamp || t.startsAt >= t.endsAt
            || t.noticeDeadline < t.endsAt || t.consentExpiry < block.timestamp
            || t.curePeriod == 0 || t.challengePeriod == 0 || t.appealPeriod == 0
            || uint256(t.reviewerTimeout) <= uint256(t.curePeriod) + t.challengePeriod) revert InvalidTerms();
        address[3] memory reviewers = [t.reviewer, t.backupReviewer, t.decisionApprover];
        for (uint256 i; i < 3; ++i) {
            if (reviewers[i] == address(0) || reviewers[i] == t.vendor || reviewers[i] == t.customer
                || reviewers[i] == t.beneficiary || reviewers[i] == guardian || reviewers[i] == address(this)) revert InvalidTerms();
            for (uint256 j; j < i; ++j) if (reviewers[i] == reviewers[j]) revert InvalidTerms();
        }
        bytes32 digest = acceptanceDigest(t);
        if (!SignatureChecker.isValidSignatureNow(t.vendor, digest, vendorSignature)
            || !SignatureChecker.isValidSignatureNow(t.customer, digest, customerSignature)) revert InvalidSignature();
        _terms[t.agreementId] = t;
        emit Registered(t.agreementId, t.termsDigest, t.version, t.vendor, t.customer, t.beneficiary, t.cap);
    }

    function fund(bytes32 id) external live nonReentrant {
        Terms storage t = _terms[id];
        Reserve storage r = _reserves[id];
        if (msg.sender != t.vendor) revert Unauthorized();
        if (r.funded != 0 || terminatedAt[id] != 0) revert InvalidState();
        if (block.timestamp > t.startsAt) revert Deadline();
        uint256 beforeBalance = token.balanceOf(address(this));
        uint256 beforeVendor = token.balanceOf(t.vendor);
        token.safeTransferFrom(t.vendor, address(this), t.cap);
        if (token.balanceOf(address(this)) != beforeBalance + t.cap || token.balanceOf(t.vendor) + t.cap != beforeVendor) revert UnsupportedTransfer();
        r.funded = t.cap;
        r.availableLocked = t.cap;
        outstandingLiabilities += t.cap;
        emit Funded(id, t.cap);
    }

    /// @notice Always available while paused; only the consented customer wallet can encumber funds.
    function notice(bytes32 id, bytes32 claimId, uint64 incidentAt, bytes32 evidenceCommitment) external {
        Terms storage t = _terms[id];
        Reserve storage r = _reserves[id];
        Claim storage c = _claims[id];
        if (msg.sender != t.customer) revert Unauthorized();
        if (r.funded != t.cap || r.availableLocked == 0 || (c.state != ClaimState.None && c.state != ClaimState.Settled)
            || claimId == bytes32(0) || evidenceCommitment == bytes32(0) || usedClaimIds[id][claimId]) revert InvalidState();
        uint64 end = terminatedAt[id] == 0 ? t.endsAt : terminatedAt[id];
        if (block.timestamp > t.noticeDeadline || incidentAt < t.startsAt || incidentAt >= end || incidentAt > block.timestamp) revert Deadline();
        usedClaimIds[id][claimId] = true;
        r.claimEncumbered = r.availableLocked;
        r.availableLocked = 0;
        _claims[id] = Claim(claimId, evidenceCommitment, bytes32(0), bytes32(0), bytes32(0), block.timestamp.toUint64(), 0, 0, address(0), address(0), ClaimState.Noticed, false);
        emit Notice(id, claimId, evidenceCommitment, incidentAt, r.claimEncumbered);
    }

    function challenge(bytes32 id, bytes32 commitment) external {
        Terms storage t = _terms[id]; Claim storage c = _claims[id];
        if (msg.sender != t.vendor && msg.sender != t.customer) revert Unauthorized();
        if (c.state != ClaimState.Noticed || c.challengeCommitment != bytes32(0) || commitment == bytes32(0)) revert InvalidState();
        if (block.timestamp > uint256(c.noticedAt) + t.curePeriod + t.challengePeriod) revert Deadline();
        c.challengeCommitment = commitment;
        emit Challenged(id, c.claimId, commitment);
    }

    function proposeDecision(bytes32 id, uint256 amount, bytes32 commitment) external {
        Terms storage t = _terms[id]; Claim storage c = _claims[id];
        if (c.state != ClaimState.Noticed && c.state != ClaimState.Appealed) revert InvalidState();
        if (c.appealUsed) {
            if (msg.sender != c.appealReviewer) revert Unauthorized();
        } else if (msg.sender != t.reviewer && !(msg.sender == t.backupReviewer && block.timestamp > uint256(c.noticedAt) + t.reviewerTimeout)) revert Unauthorized();
        if (block.timestamp <= uint256(c.noticedAt) + t.curePeriod + t.challengePeriod) revert Deadline();
        if (amount > _reserves[id].claimEncumbered || commitment == bytes32(0)) revert InvalidTerms();
        c.proposedAmount = amount;
        c.decisionCommitment = commitment;
        c.proposedBy = msg.sender;
        c.state = ClaimState.Proposed;
        emit DecisionProposed(id, c.claimId, amount, commitment, msg.sender);
    }

    function confirmDecision(bytes32 id, bytes32 commitment) external {
        Terms storage t = _terms[id]; Claim storage c = _claims[id];
        if (msg.sender != t.decisionApprover || msg.sender == c.proposedBy) revert Unauthorized();
        if (c.state != ClaimState.Proposed || c.decisionCommitment != commitment) revert InvalidState();
        c.state = ClaimState.ApprovedPendingAppeal;
        c.appealDeadline = (block.timestamp + t.appealPeriod).toUint64();
        emit DecisionConfirmed(id, c.claimId, c.proposedAmount, c.appealDeadline);
    }

    function appeal(bytes32 id, bytes32 commitment) external {
        Terms storage t = _terms[id]; Claim storage c = _claims[id];
        if (msg.sender != t.vendor && msg.sender != t.customer) revert Unauthorized();
        if (c.state != ClaimState.ApprovedPendingAppeal || c.appealUsed || commitment == bytes32(0)) revert InvalidState();
        if (block.timestamp > c.appealDeadline) revert Deadline();
        c.appealUsed = true;
        c.appealReviewer = c.proposedBy == t.backupReviewer ? t.reviewer : t.backupReviewer;
        c.appealCommitment = commitment;
        c.state = ClaimState.Appealed;
        c.proposedAmount = 0;
        c.proposedBy = address(0);
        emit Appealed(id, c.claimId, commitment);
    }

    function finalizeDecision(bytes32 id) external live {
        Claim storage c = _claims[id]; Reserve storage r = _reserves[id];
        if (c.state != ClaimState.ApprovedPendingAppeal) revert InvalidState();
        if (block.timestamp <= c.appealDeadline) revert Deadline();
        uint256 remainder = r.claimEncumbered - c.proposedAmount;
        r.payoutCredits += c.proposedAmount;
        r.availableLocked += remainder;
        r.claimEncumbered = 0;
        c.state = ClaimState.Settled;
        emit Credited(id, c.claimId, c.proposedAmount, remainder);
    }

    function creditRefund(bytes32 id) external live {
        Terms storage t = _terms[id]; Reserve storage r = _reserves[id]; Claim storage c = _claims[id];
        if (t.vendor == address(0) || r.availableLocked == 0 || (c.state != ClaimState.None && c.state != ClaimState.Settled)) revert InvalidState();
        if (block.timestamp <= t.noticeDeadline) revert Deadline();
        uint256 amount = r.availableLocked;
        r.availableLocked = 0;
        r.refundCredits += amount;
        emit RefundCredited(id, amount);
    }

    /// @notice Anyone may pay gas; the fixed beneficiary always receives its own credit.
    function withdrawPayout(bytes32 id) external live nonReentrant {
        Reserve storage r = _reserves[id]; uint256 amount = r.payoutCredits;
        if (amount == 0) revert InvalidState();
        r.payoutCredits = 0; r.paid += amount; outstandingLiabilities -= amount;
        _transferExact(_terms[id].beneficiary, amount);
        emit PayoutWithdrawn(id, _terms[id].beneficiary, amount);
    }
    function withdrawRefund(bytes32 id) external live nonReentrant {
        Reserve storage r = _reserves[id]; uint256 amount = r.refundCredits;
        if (amount == 0) revert InvalidState();
        r.refundCredits = 0; r.refunded += amount; outstandingLiabilities -= amount;
        _transferExact(_terms[id].vendor, amount);
        emit RefundWithdrawn(id, _terms[id].vendor, amount);
    }
    function _transferExact(address recipient, uint256 amount) private {
        uint256 beforeEscrow = token.balanceOf(address(this)); uint256 beforeRecipient = token.balanceOf(recipient);
        token.safeTransfer(recipient, amount);
        if (token.balanceOf(address(this)) + amount != beforeEscrow || token.balanceOf(recipient) != beforeRecipient + amount) revert UnsupportedTransfer();
    }

    function terminationDigest(bytes32 id, uint64 effectiveAt, uint64 expiry) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CANCEL_TYPEHASH, id, _terms[id].termsDigest, effectiveAt, terminationNonce[id], expiry)));
    }
    /// @notice Mutual termination changes only future event eligibility. Original notice tail and locked reserves survive.
    function terminate(bytes32 id, uint64 effectiveAt, uint64 expiry, bytes calldata vendorSignature, bytes calldata customerSignature) external nonReentrant {
        Terms storage t = _terms[id];
        if (t.vendor == address(0) || terminatedAt[id] != 0 || effectiveAt < block.timestamp || effectiveAt >= t.endsAt || expiry < block.timestamp) revert InvalidTerms();
        bytes32 digest = terminationDigest(id, effectiveAt, expiry);
        if (!SignatureChecker.isValidSignatureNow(t.vendor, digest, vendorSignature) || !SignatureChecker.isValidSignatureNow(t.customer, digest, customerSignature)) revert InvalidSignature();
        ++terminationNonce[id]; terminatedAt[id] = effectiveAt;
        emit Terminated(id, effectiveAt);
    }
    function setPaused(bool value) external {
        if (msg.sender != guardian) revert Unauthorized();
        paused = value; emit PauseChanged(value);
    }
}
