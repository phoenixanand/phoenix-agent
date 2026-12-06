// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";
import {PhoenixVaultBase} from "../PhoenixVaultBase.sol";
import {PhoenixVaultErc20} from "../PhoenixVaultErc20.sol";
import {PhoenixVaultNative} from "../PhoenixVaultNative.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

/// @notice The only surface the invariant fuzzer drives. It plays operator / owner / funder,
///         advances time, and keeps ghost totals plus per-window payment sums that are
///         independent of the vault's own bookkeeping.
contract PhoenixHandler is Test {
    bytes32 internal constant FOOD = keccak256("food");
    bytes32 internal constant TRAVEL = keccak256("travel");
    bytes32 internal constant UNKNOWN = keccak256("unknown");

    PhoenixVaultBase public immutable vault;
    MockUSDC public immutable token;
    bool public immutable isNative;
    address public immutable operator;
    address public immutable owner;
    uint256 public immutable ownerKey;
    address public immutable payee;
    address public immutable sink = address(0xA11CE);
    uint256 public immutable step;
    uint256 public immutable ceilingSteps;

    uint256 public totalFunded;
    uint256 public totalPaid;
    uint256 public totalWithdrawn;
    uint256 public successfulPays;
    uint256 internal nonce;

    // payments summed by window start, independent of the vault's counters
    mapping(uint64 => uint256) public paidInHourly;
    mapping(uint64 => uint256) public paidInDaily;
    mapping(bytes32 => mapping(uint64 => uint256)) public paidInCategory;
    uint64[] internal hourlyStarts;
    uint64[] internal dailyStarts;
    uint64[] internal foodStarts;
    uint64[] internal travelStarts;

    constructor(
        PhoenixVaultBase vault_,
        MockUSDC token_,
        bool isNative_,
        address operator_,
        address owner_,
        uint256 ownerKey_,
        address payee_,
        uint256 step_,
        uint256 ceiling_
    ) {
        vault = vault_;
        token = token_;
        isNative = isNative_;
        operator = operator_;
        owner = owner_;
        ownerKey = ownerKey_;
        payee = payee_;
        step = step_;
        ceilingSteps = ceiling_ / step_;
        totalFunded = _vaultBal();
    }

    function _vaultBal() internal view returns (uint256) {
        return isNative ? address(vault).balance : token.balanceOf(address(vault));
    }

    function _cat(uint256 seed) internal pure returns (bytes32) {
        uint256 m = seed % 3;
        return m == 0 ? FOOD : m == 1 ? TRAVEL : UNKNOWN;
    }

    function _advance(uint256 dt) internal {
        uint256 pick = dt % 4;
        uint256 d = pick == 0 ? 0 : pick == 1 ? dt % 600 : pick == 2 ? dt % 4 hours : dt % 2 days;
        vm.warp(block.timestamp + d);
    }

    function _record(uint256 amount, bytes32 cat) internal {
        totalPaid += amount;
        successfulPays++;
        (uint64 hs,) = vault.hourly();
        (uint64 ds,) = vault.daily();
        (, , PhoenixVaultBase.Window memory cw) = vault.categories(cat);
        if (paidInHourly[hs] == 0) hourlyStarts.push(hs);
        if (paidInDaily[ds] == 0) dailyStarts.push(ds);
        if (paidInCategory[cat][cw.start] == 0) {
            if (cat == FOOD) foodStarts.push(cw.start);
            else travelStarts.push(cw.start);
        }
        paidInHourly[hs] += amount;
        paidInDaily[ds] += amount;
        paidInCategory[cat][cw.start] += amount;
    }

    // ---------------------------------------------------------------- actions

    function pay(uint256 amountSeed, uint256 catSeed, uint256 dt) external {
        _advance(dt);
        uint256 amount = bound(amountSeed, 1, ceilingSteps) * step;
        bytes32 cat = _cat(catSeed);
        vm.prank(operator);
        try vault.pay(payee, amount, cat) {
            _record(amount, cat);
        } catch {}
    }

    function payApproved(uint256 amountSeed, uint256 catSeed, uint256 dt) external {
        _advance(dt);
        uint256 amount = bound(amountSeed, 1, 3 * ceilingSteps) * step; // may exceed the ceiling
        bytes32 cat = _cat(catSeed);
        uint256 n = ++nonce;
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = vault.hashApproval(operator, payee, amount, cat, n, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        vm.prank(operator);
        try vault.payApproved(payee, amount, cat, n, deadline, abi.encodePacked(r, s, v)) {
            _record(amount, cat);
        } catch {}
    }

    function withdraw(uint256 amountSeed) external {
        uint256 bal = _vaultBal();
        if (bal < step) return;
        uint256 amount = bound(amountSeed, 1, bal / step) * step;
        vm.prank(owner);
        vault.withdraw(sink, amount);
        totalWithdrawn += amount;
    }

    function fund(uint256 amountSeed) external {
        uint256 amount = bound(amountSeed, 1, 5000) * step;
        if (isNative) {
            vm.deal(address(this), amount);
            PhoenixVaultNative(payable(address(vault))).fund{value: amount}();
        } else {
            token.mint(address(this), amount);
            token.approve(address(vault), amount);
            PhoenixVaultErc20(payable(address(vault))).fund(amount);
        }
        totalFunded += amount;
    }

    function toggleFreeze() external {
        vm.startPrank(owner);
        if (vault.frozen()) vault.unfreeze();
        else vault.freeze();
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- views for invariants

    function maxHourlyWindowSum() external view returns (uint256 m) {
        for (uint256 i; i < hourlyStarts.length; i++) {
            if (paidInHourly[hourlyStarts[i]] > m) m = paidInHourly[hourlyStarts[i]];
        }
    }

    function maxDailyWindowSum() external view returns (uint256 m) {
        for (uint256 i; i < dailyStarts.length; i++) {
            if (paidInDaily[dailyStarts[i]] > m) m = paidInDaily[dailyStarts[i]];
        }
    }

    function maxCategoryWindowSum(bytes32 cat) external view returns (uint256 m) {
        uint64[] storage starts = cat == FOOD ? foodStarts : travelStarts;
        for (uint256 i; i < starts.length; i++) {
            if (paidInCategory[cat][starts[i]] > m) m = paidInCategory[cat][starts[i]];
        }
    }
}

abstract contract InvariantsSuite is PhoenixVaultTestBase {
    PhoenixHandler internal handler;

    function setUp() public virtual override {
        super.setUp();
        handler = new PhoenixHandler(vault, token, IS_NATIVE, operator, owner, ownerKey, payee, step, ceiling);
        bytes4[] memory sels = new bytes4[](5);
        sels[0] = PhoenixHandler.pay.selector;
        sels[1] = PhoenixHandler.payApproved.selector;
        sels[2] = PhoenixHandler.withdraw.selector;
        sels[3] = PhoenixHandler.fund.selector;
        sels[4] = PhoenixHandler.toggleFreeze.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: sels}));
    }

    /// @dev total funded == total paid + total withdrawn + remaining balance
    function invariant_FundsAreConserved() public view {
        assertEq(handler.totalFunded(), handler.totalPaid() + handler.totalWithdrawn() + _bal(address(vault)));
    }

    function invariant_PayeeHoldsExactlyWhatWasPaid() public view {
        assertEq(_bal(payee), handler.totalPaid());
    }

    /// @dev the operator can never move more than the daily cap within one 24h window
    function invariant_OperatorNeverMovesMoreThanDailyCapPerDailyWindow() public view {
        assertLe(handler.maxDailyWindowSum(), vault.dailyCap());
    }

    function invariant_OperatorNeverMovesMoreThanHourlyCapPerHourlyWindow() public view {
        assertLe(handler.maxHourlyWindowSum(), vault.hourlyCap());
    }

    function invariant_CategoryWindowsNeverExceedCategoryCaps() public view {
        (, uint128 foodC,) = vault.categories(FOOD);
        (, uint128 travelC,) = vault.categories(TRAVEL);
        assertLe(handler.maxCategoryWindowSum(FOOD), foodC);
        assertLe(handler.maxCategoryWindowSum(TRAVEL), travelC);
    }

    /// @dev the vault's live window counters agree with the independent per-window sums
    function invariant_VaultWindowCountersMatchIndependentSums() public view {
        (uint64 hs, uint128 hsp) = vault.hourly();
        (uint64 ds, uint128 dsp) = vault.daily();
        assertEq(hsp, handler.paidInHourly(hs));
        assertEq(dsp, handler.paidInDaily(ds));
        (uint64 fs, uint128 fsp) = _catWin(FOOD);
        (uint64 ts_, uint128 tsp) = _catWin(TRAVEL);
        assertEq(fsp, handler.paidInCategory(FOOD, fs));
        assertEq(tsp, handler.paidInCategory(TRAVEL, ts_));
    }
}

contract InvariantsErc20Test is InvariantsSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract InvariantsNativeTest is InvariantsSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
