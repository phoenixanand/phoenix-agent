// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPhoenixVault} from "./interfaces/IPhoenixVault.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice Spending policy shared by the token and native vaults.
/// @dev The constructor owner is immutable; v1 has no ownership transfer.
abstract contract PhoenixVaultBase is IPhoenixVault, EIP712, ReentrancyGuard {
    uint256 public constant HOUR = 1 hours;
    uint256 public constant DAY = 1 days;
    uint256 public constant CATEGORY_WINDOW = 1 days;
    uint256 public constant BUDGET_WARN_BPS = 8000;
    bytes32 private constant PAYMENT_APPROVAL_TYPEHASH = keccak256(
        "PaymentApproval(address operator,address to,uint256 amount,bytes32 category,uint256 nonce,uint256 deadline)"
    );

    address public immutable owner;
    address public operator;
    address public guardian;
    uint256 public perPaymentCeiling;
    uint64 public sessionExpiry;
    bool public frozen;
    uint256 public hourlyCap;
    uint256 public dailyCap;
    mapping(address => bool) public allowed;
    mapping(bytes32 => Category) public categories;
    Window public hourly;
    Window public daily;
    mapping(uint256 => bool) public approvalUsed;

    struct ProjectedWindows {
        Window hourly;
        Window daily;
        Window category;
        bool warnHourly;
        bool warnDaily;
        bool warnCategory;
    }

    constructor(
        address owner_,
        address operator_,
        address guardian_,
        uint256 perPaymentCeiling_,
        uint64 sessionExpiry_,
        uint256 hourlyCap_,
        uint256 dailyCap_
    ) EIP712("PhoenixVault", "1") {
        if (
            owner_ == address(0) || operator_ == address(0) || guardian_ == address(0)
                || owner_ == operator_ || owner_ == guardian_ || operator_ == guardian_
        ) revert RolesNotDistinct();
        if (perPaymentCeiling_ == 0) revert ZeroAmount();
        _validateCaps(hourlyCap_, dailyCap_);
        if (sessionExpiry_ <= block.timestamp) revert InvalidSessionExpiry();
        owner = owner_;
        operator = operator_;
        guardian = guardian_;
        perPaymentCeiling = perPaymentCeiling_;
        sessionExpiry = sessionExpiry_;
        hourlyCap = hourlyCap_;
        dailyCap = dailyCap_;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @notice Change the ordinary per-payment limit.
    function setCeiling(uint256 ceiling) external onlyOwner {
        if (ceiling == 0) revert ZeroAmount();
        perPaymentCeiling = ceiling;
        emit CeilingSet(ceiling);
    }

    /// @notice Set an inclusive expiry; a past timestamp revokes the session.
    function setSessionExpiry(uint64 expiry) external onlyOwner {
        sessionExpiry = expiry;
        emit SessionExpirySet(expiry);
    }

    /// @notice Change caps without resetting accumulated spending.
    function setCaps(uint256 hourlyCap_, uint256 dailyCap_) external onlyOwner {
        _validateCaps(hourlyCap_, dailyCap_);
        hourlyCap = hourlyCap_;
        dailyCap = dailyCap_;
        emit CapsSet(hourlyCap_, dailyCap_);
    }

    /// @notice Create or update a category, retaining its existing window.
    function setCategory(bytes32 id, uint256 cap) external onlyOwner {
        if (id == bytes32(0)) revert InvalidCategory();
        if (cap == 0 || cap > type(uint128).max) revert InvalidCap();
        Category storage entry = categories[id];
        entry.exists = true;
        entry.cap = uint128(cap);
        emit CategorySet(id, cap);
    }

    /// @notice Disable a category while preserving its spending history.
    function removeCategory(bytes32 id) external onlyOwner {
        categories[id].exists = false;
        emit CategoryRemoved(id);
    }

    /// @notice Set a payee's allowlist status.
    function setAllowed(address payee, bool isAllowed) external onlyOwner {
        _validatePayee(payee);
        allowed[payee] = isAllowed;
        emit PayeeAllowed(payee, isAllowed);
    }

    /// @notice Rotate the operator, or revoke it with the zero address.
    function setOperator(address operator_) external onlyOwner {
        if (operator_ != address(0) && (operator_ == owner || operator_ == guardian)) {
            revert RolesNotDistinct();
        }
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice Rotate the guardian, or revoke it with the zero address.
    function setGuardian(address guardian_) external onlyOwner {
        if (guardian_ != address(0) && (guardian_ == owner || guardian_ == operator)) {
            revert RolesNotDistinct();
        }
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Stop operator payments.
    function freeze() external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        if (frozen) revert AlreadyFrozen();
        frozen = true;
        emit Frozen(msg.sender);
    }

    /// @notice Resume operator payments.
    function unfreeze() external onlyOwner {
        if (!frozen) revert NotFrozen();
        frozen = false;
        emit Unfrozen(msg.sender);
    }

    /// @notice Withdraw without spending limits, including while frozen.
    function withdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        _validatePayee(to);
        if (amount == 0) revert ZeroAmount();
        _validateOutgoingAmount(amount);
        emit Withdrawn(to, amount);
        _send(to, amount);
    }

    /// @notice Permanently consume an approval nonce without paying.
    function cancelApproval(uint256 nonce) external onlyOwner {
        approvalUsed[nonce] = true;
        emit ApprovalCancelled(nonce);
    }

    /// @notice Spend within the ceiling and all three budgets.
    function pay(address to, uint256 amount, bytes32 category) external nonReentrant {
        _checkPaymentAccess(to);
        if (amount == 0) revert ZeroAmount();
        if (amount > perPaymentCeiling) revert AboveCeiling();
        ProjectedWindows memory projected = _projectWindows(category, amount);
        _validateOutgoingAmount(amount);
        _commitPayment(to, amount, category, false, projected);
        _send(to, amount);
    }

    /// @notice Spend with an owner-signed ceiling exception; budgets still apply.
    function payApproved(
        address to,
        uint256 amount,
        bytes32 category,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant {
        _checkPaymentAccess(to);
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert ApprovalExpired();
        if (approvalUsed[nonce]) revert ApprovalAlreadyUsed();
        if (!SignatureChecker.isValidSignatureNow(
            owner, hashApproval(operator, to, amount, category, nonce, deadline), signature
        )) revert InvalidApprovalSignature();
        ProjectedWindows memory projected = _projectWindows(category, amount);
        _validateOutgoingAmount(amount);
        approvalUsed[nonce] = true;
        _commitPayment(to, amount, category, true, projected);
        emit ApprovalUsed(nonce, to);
        _send(to, amount);
    }

    /// @notice Return the owner-signable EIP-712 payment digest.
    function hashApproval(
        address operator_,
        address to,
        uint256 amount,
        bytes32 category,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            PAYMENT_APPROVAL_TYPEHASH, operator_, to, amount, category, nonce, deadline
        )));
    }

    /// @notice Return the current EIP-712 domain separator.
    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _checkPaymentAccess(address to) private view {
        if (msg.sender != operator) revert NotOperator();
        if (frozen) revert VaultFrozen();
        if (block.timestamp > sessionExpiry) revert SessionExpired();
        if (!allowed[to]) revert PayeeNotAllowed();
        if (to == address(this)) revert PayeeIsVault();
    }

    function _validatePayee(address to) private view {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || _isForbiddenPayee(to)) revert InvalidPayee();
    }

    function _validateCaps(uint256 hourlyCap_, uint256 dailyCap_) private pure {
        if (hourlyCap_ == 0 || dailyCap_ == 0 || hourlyCap_ > dailyCap_) revert InvalidCap();
    }

    function _projectWindows(bytes32 category, uint256 amount)
        private view returns (ProjectedWindows memory projected)
    {
        Category storage entry = categories[category];
        if (!entry.exists) revert UnknownCategory();
        (projected.hourly, projected.warnHourly) =
            _projectWindow(hourly, HOUR, amount, hourlyCap, WindowKind.Hourly);
        (projected.daily, projected.warnDaily) =
            _projectWindow(daily, DAY, amount, dailyCap, WindowKind.Daily);
        (projected.category, projected.warnCategory) =
            _projectWindow(entry.window, CATEGORY_WINDOW, amount, entry.cap, WindowKind.Category);
    }

    function _projectWindow(
        Window memory current,
        uint256 length,
        uint256 amount,
        uint256 cap,
        WindowKind kind
    ) private view returns (Window memory projected, bool warn) {
        uint256 beforeSpent;
        if (current.start == 0 || block.timestamp >= uint256(current.start) + length) {
            projected.start = uint64(block.timestamp);
        } else {
            projected.start = current.start;
            beforeSpent = current.spent;
        }
        // A window total must fit its specified uint128 storage representation.
        if (beforeSpent > cap || amount > cap - beforeSpent || amount > type(uint128).max - beforeSpent) {
            if (kind == WindowKind.Hourly) revert HourlyCapExceeded();
            if (kind == WindowKind.Daily) revert DailyCapExceeded();
            revert CategoryCapExceeded();
        }
        uint256 spent = beforeSpent + amount;
        projected.spent = uint128(spent);
        // ceil(cap * 8000 / 10000), without overflowing uint256.
        uint256 threshold = (cap / 10000) * BUDGET_WARN_BPS
            + ((cap % 10000) * BUDGET_WARN_BPS + 9999) / 10000;
        warn = beforeSpent < threshold && spent >= threshold;
    }

    function _commitPayment(
        address to,
        uint256 amount,
        bytes32 category,
        bool approved,
        ProjectedWindows memory projected
    ) private {
        hourly = projected.hourly;
        daily = projected.daily;
        categories[category].window = projected.category;
        if (projected.warnHourly) {
            emit BudgetWarning(WindowKind.Hourly, bytes32(0), projected.hourly.spent, hourlyCap, projected.hourly.start);
        }
        if (projected.warnDaily) {
            emit BudgetWarning(WindowKind.Daily, bytes32(0), projected.daily.spent, dailyCap, projected.daily.start);
        }
        if (projected.warnCategory) {
            emit BudgetWarning(
                WindowKind.Category, category, projected.category.spent, categories[category].cap, projected.category.start
            );
        }
        emit Paid(to, category, amount, approved, projected.hourly.spent, projected.daily.spent, projected.category.spent);
    }

    function _validateOutgoingAmount(uint256 amount) internal view virtual;
    function _isForbiddenPayee(address payee) internal view virtual returns (bool);
    function _send(address to, uint256 amount) internal virtual;
}
