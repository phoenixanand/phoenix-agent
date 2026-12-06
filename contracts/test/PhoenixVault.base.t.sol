// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PhoenixVaultBase} from "../PhoenixVaultBase.sol";
import {PhoenixVaultErc20} from "../PhoenixVaultErc20.sol";
import {PhoenixVaultNative} from "../PhoenixVaultNative.sol";
import {IPhoenixVault} from "../interfaces/IPhoenixVault.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

/// @notice Shared fixture. Every suite is an abstract contract on top of this
///         base and is instantiated twice (ERC-20 vault / native vault).
///         Network parameters come from env vars with Arc defaults.
abstract contract PhoenixVaultTestBase is Test, IPhoenixVault {
    bytes32 internal constant FOOD = keccak256("food");
    bytes32 internal constant TRAVEL = keccak256("travel");
    uint256 internal constant START = 1_700_000_000;
    uint256 internal constant H1 = 1 hours;
    uint256 internal constant D1 = 1 days;

    bool internal immutable IS_NATIVE;

    // ---- env-driven network parameters ----
    string internal network;
    uint256 internal stableDecimals;
    uint256 internal nativeDecimals;
    uint256 internal sdkDecimals;
    uint256 internal unitScale;
    /// @dev one whole unit of the asset the vault under test pays out
    uint256 internal unit;
    /// @dev smallest legal payment granularity (unitScale for native, 1 for ERC-20)
    uint256 internal step;

    // ---- actors ----
    address internal owner;
    uint256 internal ownerKey;
    address internal operator = makeAddr("operator");
    address internal guardian = makeAddr("guardian");
    address internal stranger = makeAddr("stranger");
    address internal payee = makeAddr("payee");
    address internal payee2 = makeAddr("payee2");

    // ---- default policy ----
    uint256 internal ceiling;
    uint256 internal hourlyCap;
    uint256 internal dailyCap;
    uint256 internal foodCap;
    uint256 internal travelCap;
    uint64 internal expiry;

    PhoenixVaultBase internal vault;
    MockUSDC internal token;

    struct PaidLog {
        address to;
        bytes32 category;
        uint256 amount;
        bool approved;
        uint256 hourlySpent;
        uint256 dailySpent;
        uint256 categorySpent;
    }

    struct WarnLog {
        WindowKind kind;
        bytes32 category;
        uint256 spent;
        uint256 cap;
        uint64 windowStart;
    }

    constructor(bool isNative_) {
        IS_NATIVE = isNative_;
    }

    function setUp() public virtual {
        network = vm.envOr("PHOENIX_NETWORK", string("arc-testnet"));
        stableDecimals = vm.envOr("PHOENIX_STABLECOIN_DECIMALS", uint256(6));
        nativeDecimals = vm.envOr("PHOENIX_NATIVE_DECIMALS", uint256(18));
        sdkDecimals = vm.envOr("PHOENIX_SDK_DECIMALS", uint256(18));
        unitScale = vm.envOr("PHOENIX_UNIT_SCALE", uint256(1));
        unit = IS_NATIVE ? 10 ** nativeDecimals : 10 ** stableDecimals;
        step = IS_NATIVE ? unitScale : 1;
        require(unit % step == 0, "env: unit must be a multiple of unit scale");

        vm.warp(START);
        (owner, ownerKey) = makeAddrAndKey("owner");
        token = new MockUSDC(uint8(stableDecimals));

        ceiling = 100 * unit;
        hourlyCap = 200 * unit;
        dailyCap = 1000 * unit;
        foodCap = 500 * unit;
        travelCap = 50 * unit;
        expiry = uint64(START + 3650 days);

        vault = _deploy(owner, operator, guardian, ceiling, expiry, hourlyCap, dailyCap);
        vm.startPrank(owner);
        vault.setAllowed(payee, true);
        vault.setAllowed(payee2, true);
        vault.setCategory(FOOD, foodCap);
        vault.setCategory(TRAVEL, travelCap);
        vm.stopPrank();
        _fundTo(vault, 1_000_000 * unit);
    }

    // ------------------------------------------------------------------
    // deployment / funding
    // ------------------------------------------------------------------

    function _deploy(address o, address op, address g, uint256 c, uint64 exp, uint256 h, uint256 d)
        internal
        returns (PhoenixVaultBase v)
    {
        if (IS_NATIVE) v = new PhoenixVaultNative(o, op, g, c, exp, h, d, unitScale);
        else v = new PhoenixVaultErc20(o, op, g, c, exp, h, d, IERC20(address(token)));
    }

    function _fundTo(PhoenixVaultBase v, uint256 amount) internal {
        if (IS_NATIVE) vm.deal(address(v), address(v).balance + amount);
        else token.mint(address(v), amount);
    }

    function _bal(address who) internal view returns (uint256) {
        return IS_NATIVE ? who.balance : token.balanceOf(who);
    }

    // ------------------------------------------------------------------
    // owner / operator actions
    // ------------------------------------------------------------------

    function _setCaps(uint256 h, uint256 d) internal {
        vm.prank(owner);
        vault.setCaps(h, d);
    }

    function _setCat(bytes32 id, uint256 cap) internal {
        vm.prank(owner);
        vault.setCategory(id, cap);
    }

    function _setCeiling(uint256 c) internal {
        vm.prank(owner);
        vault.setCeiling(c);
    }

    function _freeze() internal {
        vm.prank(owner);
        vault.freeze();
    }

    function _pay(uint256 amount, bytes32 cat) internal {
        vm.prank(operator);
        vault.pay(payee, amount, cat);
    }

    function _payAt(uint256 ts, uint256 amount, bytes32 cat) internal {
        vm.warp(ts);
        _pay(amount, cat);
    }

    /// @dev pay() while recording logs; returns the vault's logs.
    function _payRec(uint256 amount, bytes32 cat) internal returns (Vm.Log[] memory) {
        vm.recordLogs();
        _pay(amount, cat);
        return vm.getRecordedLogs();
    }

    function _expectPay(bytes4 sel, uint256 amount, bytes32 cat) internal {
        vm.prank(operator);
        vm.expectRevert(sel);
        vault.pay(payee, amount, cat);
    }

    // ------------------------------------------------------------------
    // approvals
    // ------------------------------------------------------------------

    function _sig(
        PhoenixVaultBase v,
        uint256 pk,
        address op,
        address to,
        uint256 amount,
        bytes32 cat,
        uint256 nonce,
        uint256 deadline
    ) internal view returns (bytes memory) {
        bytes32 digest = v.hashApproval(op, to, amount, cat, nonce, deadline);
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, vv);
    }

    /// @dev owner-signed approval bound to the current operator and `payee`
    function _ownerSig(uint256 amount, bytes32 cat, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return _sig(vault, ownerKey, operator, payee, amount, cat, nonce, deadline);
    }

    function _payApproved(uint256 amount, bytes32 cat, uint256 nonce, uint256 deadline, bytes memory sig) internal {
        vm.prank(operator);
        vault.payApproved(payee, amount, cat, nonce, deadline, sig);
    }

    // ------------------------------------------------------------------
    // window readers
    // ------------------------------------------------------------------

    function _catWin(bytes32 id) internal view returns (uint64 start, uint128 spent) {
        (,, Window memory w) = vault.categories(id);
        return (w.start, w.spent);
    }

    /// @dev window of `kind`; category kind reads FOOD
    function _win(WindowKind kind) internal view returns (uint64 start, uint128 spent) {
        if (kind == WindowKind.Hourly) return vault.hourly();
        if (kind == WindowKind.Daily) return vault.daily();
        return _catWin(FOOD);
    }

    function _len(WindowKind kind) internal pure returns (uint256) {
        return kind == WindowKind.Hourly ? H1 : D1;
    }

    function _capErr(WindowKind kind) internal pure returns (bytes4) {
        if (kind == WindowKind.Hourly) return HourlyCapExceeded.selector;
        if (kind == WindowKind.Daily) return DailyCapExceeded.selector;
        return CategoryCapExceeded.selector;
    }

    /// @dev Make `cap` the binding cap of `kind` (FOOD for category) while the
    ///      other two budgets are far above it.
    function _isolateCap(WindowKind kind, uint256 cap) internal {
        if (kind == WindowKind.Hourly) {
            _setCaps(cap, 20 * cap);
            _setCat(FOOD, 20 * cap);
        } else if (kind == WindowKind.Daily) {
            _setCaps(cap, cap);
            _setCat(FOOD, 20 * cap);
        } else {
            _setCaps(20 * cap, 20 * cap);
            _setCat(FOOD, cap);
        }
        _setCeiling(20 * cap);
    }

    // ------------------------------------------------------------------
    // log decoding
    // ------------------------------------------------------------------

    function _lastPaid(Vm.Log[] memory logs) internal view returns (PaidLog memory p, uint256 count) {
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(vault) || logs[i].topics[0] != Paid.selector) continue;
            count++;
            p.to = address(uint160(uint256(logs[i].topics[1])));
            p.category = logs[i].topics[2];
            (p.amount, p.approved, p.hourlySpent, p.dailySpent, p.categorySpent) =
                abi.decode(logs[i].data, (uint256, bool, uint256, uint256, uint256));
        }
    }

    function _warnLogs(Vm.Log[] memory logs) internal view returns (WarnLog[] memory out) {
        uint256 n;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == BudgetWarning.selector) n++;
        }
        out = new WarnLog[](n);
        n = 0;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(vault) || logs[i].topics[0] != BudgetWarning.selector) continue;
            (uint256 spent, uint256 cap, uint64 ws) = abi.decode(logs[i].data, (uint256, uint256, uint64));
            out[n++] = WarnLog(
                WindowKind(uint8(uint256(logs[i].topics[1]))), logs[i].topics[2], spent, cap, ws
            );
        }
    }

    function _countWarn(Vm.Log[] memory logs, WindowKind kind) internal view returns (uint256 c) {
        WarnLog[] memory w = _warnLogs(logs);
        for (uint256 i; i < w.length; i++) {
            if (w[i].kind == kind) c++;
        }
    }

    // ------------------------------------------------------------------
    // threshold math (independent of the contract: full-precision mulDiv)
    // ------------------------------------------------------------------

    function _threshold(uint256 cap) internal pure returns (uint256) {
        return Math.mulDiv(cap, 8000, 10000, Math.Rounding.Ceil);
    }

    /// @dev largest legal payment total strictly below `t`
    function _below(uint256 t) internal view returns (uint256) {
        return ((t - 1) / step) * step;
    }

    /// @dev smallest legal payment total at or above `t`
    function _atLeast(uint256 t) internal view returns (uint256) {
        return ((t + step - 1) / step) * step;
    }
}
