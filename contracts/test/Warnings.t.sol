// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Vm} from "forge-std/Vm.sol";
import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";

/// @notice BudgetWarning (80% threshold) and Paid event contents.
abstract contract WarningsSuite is PhoenixVaultTestBase {
    // Caps deliberately NOT multiples of 10000 so the ceil() rounding matters.
    uint256 internal constant ODD_H = 7;
    uint256 internal constant ODD_D = 13;
    uint256 internal constant ODD_C = 11;

    uint256 internal hCap;
    uint256 internal dCap;
    uint256 internal cCap;

    function _warnSetup(uint256 hUnits, uint256 dUnits, uint256 cUnits) internal {
        hCap = hUnits * unit + ODD_H;
        dCap = dUnits * unit + ODD_D;
        cCap = cUnits * unit + ODD_C;
        assertTrue(hCap % 10000 != 0 && dCap % 10000 != 0 && cCap % 10000 != 0);
        _setCaps(hCap, dCap);
        _setCat(FOOD, cCap);
        _setCeiling(10_000 * unit);
    }

    // ---------------------------------------------------------------- hourly

    function test_Warning_Hourly_OnceAtThreshold_NotBelow_NotTwice_AgainNextWindow() public {
        _warnSetup(1000, 5000, 4500);
        uint256 t = _threshold(hCap);
        uint256 a = _below(t);
        uint256 b = _atLeast(t) - a;

        Vm.Log[] memory logs = _payRec(a, FOOD);
        assertEq(_warnLogs(logs).length, 0, "below 80%: no warning");

        logs = _payRec(b, FOOD);
        WarnLog[] memory w = _warnLogs(logs);
        assertEq(w.length, 1, "exactly one warning");
        assertEq(uint8(w[0].kind), uint8(WindowKind.Hourly));
        assertEq(w[0].category, bytes32(0));
        assertEq(w[0].spent, a + b);
        assertEq(w[0].cap, hCap);
        assertEq(w[0].windowStart, uint64(START));

        logs = _payRec(step, FOOD);
        assertEq(_warnLogs(logs).length, 0, "not emitted twice in same window");

        // next window: warns again with the new window start
        vm.warp(START + H1);
        logs = _payRec(a, FOOD);
        assertEq(_warnLogs(logs).length, 0);
        logs = _payRec(b, FOOD);
        w = _warnLogs(logs);
        assertEq(w.length, 1);
        assertEq(uint8(w[0].kind), uint8(WindowKind.Hourly));
        assertEq(w[0].windowStart, uint64(START + H1));
        assertEq(w[0].spent, a + b);
    }

    // ---------------------------------------------------------------- daily

    /// @dev four 900-unit payments (one per hour) then cross the daily threshold
    function _driveDaily(uint256 base) internal returns (Vm.Log[] memory logs, uint256 spentAtCross) {
        uint256 t = _threshold(dCap);
        for (uint256 i; i < 4; i++) {
            vm.warp(base + i * H1);
            logs = _payRec(900 * unit, FOOD);
            assertEq(_countWarn(logs, WindowKind.Daily), 0, "daily below threshold");
        }
        vm.warp(base + 4 * H1);
        uint256 below = _below(t);
        logs = _payRec(below - 3600 * unit, FOOD);
        assertEq(_countWarn(logs, WindowKind.Daily), 0, "just below threshold");
        logs = _payRec(_atLeast(t) - below, FOOD);
        spentAtCross = _atLeast(t);
    }

    function test_Warning_Daily_OnceAtThreshold_NotTwice_AgainNextWindow() public {
        _warnSetup(1000, 5000, 10_000);
        (Vm.Log[] memory logs, uint256 spent) = _driveDaily(START);
        WarnLog[] memory w = _warnLogs(logs);
        uint256 n;
        for (uint256 i; i < w.length; i++) {
            if (w[i].kind != WindowKind.Daily) continue;
            n++;
            assertEq(w[i].category, bytes32(0));
            assertEq(w[i].spent, spent);
            assertEq(w[i].cap, dCap);
            assertEq(w[i].windowStart, uint64(START));
        }
        assertEq(n, 1, "daily warns exactly once");

        logs = _payRec(step, FOOD);
        assertEq(_countWarn(logs, WindowKind.Daily), 0, "not twice in the same window");

        // next daily window warns again
        (logs, spent) = _driveDaily(START + D1);
        w = _warnLogs(logs);
        n = 0;
        for (uint256 i; i < w.length; i++) {
            if (w[i].kind != WindowKind.Daily) continue;
            n++;
            assertEq(w[i].windowStart, uint64(START + D1));
            assertEq(w[i].spent, spent);
        }
        assertEq(n, 1, "daily warns again in next window");
    }

    // ---------------------------------------------------------------- category

    function test_Warning_Category_PerCategory_OnceAtThreshold_AgainNextWindow() public {
        _warnSetup(5000, 5000, 2000);
        uint256 t = _threshold(cCap);
        uint256 a = _below(t);
        uint256 b = _atLeast(t) - a;
        // spread across hours so the hourly cap never interferes
        Vm.Log[] memory logs = _payRec(a / 2 / step * step, FOOD);
        assertEq(_warnLogs(logs).length, 0);
        logs = _payRec(a - a / 2 / step * step, FOOD);
        assertEq(_warnLogs(logs).length, 0, "below 80%: no warning");

        logs = _payRec(b, FOOD);
        WarnLog[] memory w = _warnLogs(logs);
        assertEq(w.length, 1);
        assertEq(uint8(w[0].kind), uint8(WindowKind.Category));
        assertEq(w[0].category, FOOD);
        assertEq(w[0].spent, a + b);
        assertEq(w[0].cap, cCap);
        assertEq(w[0].windowStart, uint64(START));

        logs = _payRec(step, FOOD);
        assertEq(_warnLogs(logs).length, 0, "not twice");

        // TRAVEL (cap 50 units) has its own 80% threshold
        logs = _payRec(40 * unit - step, TRAVEL);
        assertEq(_countWarn(logs, WindowKind.Category), 0);
        logs = _payRec(step, TRAVEL);
        w = _warnLogs(logs);
        assertEq(w.length, 1);
        assertEq(w[0].category, TRAVEL);
        assertEq(w[0].spent, 40 * unit);
        assertEq(w[0].cap, travelCap);

        // next category window warns again
        vm.warp(START + D1);
        logs = _payRec(a, FOOD);
        assertEq(_countWarn(logs, WindowKind.Category), 0);
        logs = _payRec(b, FOOD);
        w = _warnLogs(logs);
        assertEq(w.length, 1);
        assertEq(w[0].category, FOOD);
        assertEq(w[0].windowStart, uint64(START + D1));
    }

    // ---------------------------------------------------------------- misc thresholds

    function test_Warning_ExactlyAtThreshold_Emits() public {
        _setCaps(1250 * unit, 1250 * unit);
        _setCat(FOOD, 2000 * unit);
        _setCeiling(10_000 * unit);
        // threshold is exactly 1000 units, a legal payment total
        assertEq(_threshold(1250 * unit), 1000 * unit);
        Vm.Log[] memory logs = _payRec(1000 * unit - step, FOOD);
        assertEq(_countWarn(logs, WindowKind.Hourly), 0);
        logs = _payRec(step, FOOD);
        assertEq(_countWarn(logs, WindowKind.Hourly), 1, "spent == threshold warns");
        assertEq(_countWarn(logs, WindowKind.Daily), 1, "daily shares the same cap");
    }

    function test_Warning_SingleLargePaymentCrossingEmitsHourlyThenDaily() public {
        _setCaps(1000 * unit, 1000 * unit);
        _setCat(FOOD, 1000 * unit);
        _setCeiling(10_000 * unit);
        Vm.Log[] memory logs = _payRec(1000 * unit, FOOD); // 0 -> 100% in one go
        WarnLog[] memory w = _warnLogs(logs);
        assertEq(w.length, 3);
        assertEq(uint8(w[0].kind), uint8(WindowKind.Hourly));
        assertEq(uint8(w[1].kind), uint8(WindowKind.Daily));
        assertEq(uint8(w[2].kind), uint8(WindowKind.Category));
        assertEq(w[2].category, FOOD);
    }

    // ---------------------------------------------------------------- Paid

    function test_Paid_CarriesPostPaymentTotalsAndApprovedFlag() public {
        _pay(10 * unit, FOOD);
        vm.expectEmit(true, true, false, true, address(vault));
        emit Paid(payee, TRAVEL, 20 * unit, false, 30 * unit, 30 * unit, 20 * unit);
        vm.prank(operator);
        vault.pay(payee, 20 * unit, TRAVEL);

        vm.expectEmit(true, true, false, true, address(vault));
        emit Paid(payee, FOOD, 5 * unit, false, 35 * unit, 35 * unit, 15 * unit);
        _pay(5 * unit, FOOD);
    }

    function test_Paid_ExactlyOnePaidEventPerPayment() public {
        (, uint256 count) = _lastPaid(_payRec(unit, FOOD));
        assertEq(count, 1);
    }

    // ---------------------------------------------------------------- fuzz

    function testFuzz_Warning_ThresholdEqualsCeilMulDiv(uint256 cap, uint256 p1, uint256 p2) public {
        cap = bound(cap, 4 * step, type(uint112).max);
        _setCaps(cap, cap);
        _setCeiling(type(uint256).max);
        _setCat(FOOD, type(uint128).max);
        _fundTo(vault, cap);

        uint256 t = _threshold(cap);
        p1 = bound(p1, 1, cap / step) * step; // legal payment, <= cap
        Vm.Log[] memory logs = _payRec(p1, FOOD);
        assertEq(_countWarn(logs, WindowKind.Hourly), p1 >= t ? 1 : 0, "hourly warn on first");
        assertEq(_countWarn(logs, WindowKind.Daily), p1 >= t ? 1 : 0, "daily warn on first");

        uint256 room = (cap - p1) / step;
        if (room == 0) return;
        p2 = bound(p2, 1, room) * step;
        logs = _payRec(p2, FOOD);
        uint256 expected = (p1 < t && p1 + p2 >= t) ? 1 : 0;
        assertEq(_countWarn(logs, WindowKind.Hourly), expected, "hourly warn on second");
        assertEq(_countWarn(logs, WindowKind.Daily), expected, "daily warn on second");
        // no category warning: its cap is astronomically larger than the spend
        assertEq(_countWarn(logs, WindowKind.Category), 0);
    }
}

contract WarningsErc20Test is WarningsSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract WarningsNativeTest is WarningsSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
