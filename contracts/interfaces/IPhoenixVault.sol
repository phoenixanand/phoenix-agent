// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Shared PhoenixVault types, events and errors.
interface IPhoenixVault {
    enum WindowKind { Hourly, Daily, Category }

    struct Window {
        uint64 start;
        uint128 spent;
    }

    struct Category {
        bool exists;
        uint128 cap;
        Window window;
    }

    error NotOwner();
    error NotOperator();
    error NotOwnerOrGuardian();
    error RolesNotDistinct();
    error VaultFrozen();
    error AlreadyFrozen();
    error NotFrozen();
    error SessionExpired();
    error InvalidSessionExpiry();
    error PayeeNotAllowed();
    error PayeeIsVault();
    error ZeroAmount();
    error AboveCeiling();
    error UnknownCategory();
    error InvalidCategory();
    error HourlyCapExceeded();
    error DailyCapExceeded();
    error CategoryCapExceeded();
    error ApprovalExpired();
    error ApprovalAlreadyUsed();
    error InvalidApprovalSignature();
    error ZeroAddress();
    error InvalidPayee();
    error InvalidCap();
    error InvalidToken();
    error InvalidUnitScale();
    error TransferFailed();
    error AmountNotWholeUnit();
    error NativeNotAccepted();

    event Paid(
        address indexed to,
        bytes32 indexed category,
        uint256 amount,
        bool approved,
        uint256 hourlySpent,
        uint256 dailySpent,
        uint256 categorySpent
    );
    event BudgetWarning(
        WindowKind indexed kind,
        bytes32 indexed category,
        uint256 spent,
        uint256 cap,
        uint64 windowStart
    );
    event Frozen(address indexed by);
    event Unfrozen(address indexed by);
    event ApprovalUsed(uint256 indexed nonce, address indexed to);
    event ApprovalCancelled(uint256 indexed nonce);
    event Funded(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event OperatorSet(address indexed operator);
    event GuardianSet(address indexed guardian);
    event CeilingSet(uint256 ceiling);
    event SessionExpirySet(uint64 expiry);
    event CapsSet(uint256 hourlyCap, uint256 dailyCap);
    event CategorySet(bytes32 indexed category, uint256 cap);
    event CategoryRemoved(bytes32 indexed category);
    event PayeeAllowed(address indexed payee, bool allowed);
}
