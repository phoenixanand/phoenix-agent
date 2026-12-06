// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Vm} from "forge-std/Vm.sol";
import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";

/// @notice Hourly / daily / category window boundary behaviour.
abstract contract WindowsSuite is PhoenixVaultTestBase {
    function _kindSpent(PaidLog memory p, WindowKind kind) internal pure returns (uint256) {
        if (kind == WindowKind.Hourly) return p.hourlySpent;
        if (kind == WindowKind.Daily) return p.dailySpent;
        return p.categorySpent;
    }

    // ---------------------------------------------------------------- boundaries

    function test_Boundary_Hourly() public {
        uint256 cap = 100 * unit;
        _setCaps(cap, 20 * cap);
        _setCat(FOOD, 20 * cap);
        _setCeiling(20 * cap);
        uint256 t0 = START + 1000;

        _payAt(t0, 60 * unit, FOOD);
        (uint64 s, uint128 sp) = vault.hourly();
        assertEq(s, t0);
        assertEq(sp, 60 * unit);

        // last second of the old window: still the old window
        vm.warp(t0 + H1 - 1);
        (PaidLog memory p,) = _lastPaid(_payRec(40 * unit, FOOD));
        (s, sp) = vault.hourly();
        assertEq(s, t0, "still old window");
        assertEq(sp, cap);
        assertEq(p.hourlySpent, cap);
        _expectPay(HourlyCapExceeded.selector, step, FOOD);

        // exactly start + length: a NEW window
        vm.warp(t0 + H1);
        (p,) = _lastPaid(_payRec(70 * unit, FOOD));
        (s, sp) = vault.hourly();
        assertEq(s, t0 + H1, "new window starts at block.timestamp");
        assertEq(sp, 70 * unit, "spent reset");
        assertEq(p.hourlySpent, 70 * unit, "Paid shows only the new amount");
        assertEq(p.dailySpent, 170 * unit, "daily window is not reset by the hourly reset");

        // cap is available again, and binding again
        _pay(30 * unit, FOOD);
        _expectPay(HourlyCapExceeded.selector, step, FOOD);
    }

    function test_Boundary_Daily() public {
        _boundaryLong(WindowKind.Daily);
    }

    function test_Boundary_Category() public {
        _boundaryLong(WindowKind.Category);
    }

    function _boundaryLong(WindowKind kind) internal {
        uint256 cap = 100 * unit;
        _isolateCap(kind, cap);
        uint256 t0 = START + 1000;
        uint256 len = _len(kind);

        _payAt(t0, 60 * unit, FOOD);
        (uint64 s, uint128 sp) = _win(kind);
        assertEq(s, t0);
        assertEq(sp, 60 * unit);

        _payAt(t0 + 2 * H1, 30 * unit, FOOD); // fresh hourly window, same long window
        (s, sp) = _win(kind);
        assertEq(s, t0);
        assertEq(sp, 90 * unit);

        // last second of the old window
        vm.warp(t0 + len - 1);
        (PaidLog memory p,) = _lastPaid(_payRec(10 * unit, FOOD));
        (s, sp) = _win(kind);
        assertEq(s, t0, "still old window");
        assertEq(sp, cap);
        assertEq(_kindSpent(p, kind), cap);
        _expectPay(_capErr(kind), step, FOOD);

        // exactly start + length: a NEW window
        vm.warp(t0 + len);
        (p,) = _lastPaid(_payRec(70 * unit, FOOD));
        (s, sp) = _win(kind);
        assertEq(s, t0 + len, "new window starts at block.timestamp");
        assertEq(sp, 70 * unit, "spent reset");
        assertEq(_kindSpent(p, kind), 70 * unit, "Paid shows only the new amount");

        // cap available again after the reset, then binding again
        _payAt(t0 + len + H1, 30 * unit, FOOD);
        (s, sp) = _win(kind);
        assertEq(s, t0 + len);
        assertEq(sp, cap);
        _expectPay(_capErr(kind), step, FOOD);
    }

    // ---------------------------------------------------------------- start / independence

    function test_Window_NoPriorPayment_StartsAtPaymentTime() public {
        (uint64 s, uint128 sp) = vault.hourly();
        assertEq(s, 0);
        assertEq(sp, 0);
        (s, sp) = vault.daily();
        assertEq(s, 0);
        (s, sp) = _catWin(FOOD);
        assertEq(s, 0);

        uint256 ts = START + 12_345;
        _payAt(ts, 10 * unit, FOOD);
        (s, sp) = vault.hourly();
        assertEq(s, ts);
        assertEq(sp, 10 * unit);
        (s, sp) = vault.daily();
        assertEq(s, ts);
        (s, sp) = _catWin(FOOD);
        assertEq(s, ts);
        (s, sp) = _catWin(TRAVEL);
        assertEq(s, 0, "untouched category has no window");
    }

    function test_Window_AfterLongIdle_StartsAtNewPaymentTime() public {
        _payAt(START + 5, 10 * unit, FOOD);
        uint256 later = START + 5 + 10 * D1 + 77;
        _payAt(later, 10 * unit, FOOD);
        (uint64 s, uint128 sp) = vault.hourly();
        assertEq(s, later);
        assertEq(sp, 10 * unit);
        (s, sp) = vault.daily();
        assertEq(s, later);
        assertEq(sp, 10 * unit);
        (s, sp) = _catWin(FOOD);
        assertEq(s, later);
        assertEq(sp, 10 * unit);
    }

    function test_Window_HourlyAndDailyResetIndependently() public {
        uint256 t0 = START + 1000;
        _payAt(t0, 100 * unit, FOOD);
        _payAt(t0 + H1, 100 * unit, FOOD);

        (uint64 hs, uint128 hsp) = vault.hourly();
        (uint64 ds, uint128 dsp) = vault.daily();
        assertEq(hs, t0 + H1);
        assertEq(hsp, 100 * unit);
        assertEq(ds, t0, "daily keeps its start");
        assertEq(dsp, 200 * unit);

        // daily rolls over at t0 + 1 day; the hourly window (started later) also elapsed
        _payAt(t0 + D1, 10 * unit, FOOD);
        (ds, dsp) = vault.daily();
        assertEq(ds, t0 + D1);
        assertEq(dsp, 10 * unit);
    }

    function test_Window_CategoryWindowsAreIndependent() public {
        uint256 t0 = START + 1000;
        _payAt(t0, 50 * unit, TRAVEL);
        _payAt(t0 + 10 * H1, 10 * unit, FOOD);

        (uint64 ts_, uint128 tsp) = _catWin(TRAVEL);
        (uint64 fs, uint128 fsp) = _catWin(FOOD);
        assertEq(ts_, t0);
        assertEq(tsp, 50 * unit);
        assertEq(fs, t0 + 10 * H1, "FOOD window starts at its own first payment");
        assertEq(fsp, 10 * unit);

        // TRAVEL window elapses at t0 + 1 day; FOOD window is still live
        _payAt(t0 + D1, 50 * unit, TRAVEL);
        _pay(10 * unit, FOOD);
        (ts_, tsp) = _catWin(TRAVEL);
        (fs, fsp) = _catWin(FOOD);
        assertEq(ts_, t0 + D1);
        assertEq(tsp, 50 * unit);
        assertEq(fs, t0 + 10 * H1);
        assertEq(fsp, 20 * unit);
    }

    // ---------------------------------------------------------------- caps lowered / raised

    function test_CapLowered_Hourly_RevertsAndDoesNotResetSpent() public {
        _pay(100 * unit, FOOD);
        _setCaps(50 * unit, dailyCap);
        _expectPay(HourlyCapExceeded.selector, step, FOOD);
        (, uint128 sp) = vault.hourly();
        assertEq(sp, 100 * unit, "spent preserved");
        // once the window elapses the lowered cap applies to a fresh window
        vm.warp(START + H1);
        _pay(50 * unit, FOOD);
        (, sp) = vault.hourly();
        assertEq(sp, 50 * unit);
    }

    function test_CapLowered_Daily_RevertsAndDoesNotResetSpent() public {
        _pay(100 * unit, FOOD);
        vm.warp(START + H1); // fresh hourly window
        _setCaps(50 * unit, 50 * unit);
        _expectPay(DailyCapExceeded.selector, step, FOOD);
        (, uint128 sp) = vault.daily();
        assertEq(sp, 100 * unit);
    }

    function test_CapLowered_Category_RevertsAndDoesNotResetSpent() public {
        _pay(100 * unit, FOOD);
        _setCat(FOOD, 50 * unit);
        _expectPay(CategoryCapExceeded.selector, step, FOOD);
        (, uint128 sp) = _catWin(FOOD);
        assertEq(sp, 100 * unit);
        // lowering the cap leaves other categories alone
        _pay(step, TRAVEL);
    }

    function test_CapRaised_MidWindowAllowsMoreSpending() public {
        _setCaps(100 * unit, dailyCap);
        _pay(100 * unit, FOOD);
        _expectPay(HourlyCapExceeded.selector, step, FOOD);
        _setCaps(150 * unit, dailyCap);
        _pay(50 * unit, FOOD);
        (, uint128 sp) = vault.hourly();
        assertEq(sp, 150 * unit);
    }

    function test_FailedPay_LeavesWindowsAndBalancesUntouched() public {
        _pay(100 * unit, FOOD);
        _setCaps(100 * unit, dailyCap);
        (uint64 hs, uint128 hsp) = vault.hourly();
        (uint64 ds, uint128 dsp) = vault.daily();
        (uint64 cs, uint128 csp) = _catWin(FOOD);
        uint256 vaultBal = _bal(address(vault));
        uint256 payeeBal = _bal(payee);

        _expectPay(HourlyCapExceeded.selector, step, FOOD);

        (uint64 hs2, uint128 hsp2) = vault.hourly();
        (uint64 ds2, uint128 dsp2) = vault.daily();
        (uint64 cs2, uint128 csp2) = _catWin(FOOD);
        assertEq(hs2, hs);
        assertEq(hsp2, hsp);
        assertEq(ds2, ds);
        assertEq(dsp2, dsp);
        assertEq(cs2, cs);
        assertEq(csp2, csp);
        assertEq(_bal(address(vault)), vaultBal);
        assertEq(_bal(payee), payeeBal);
    }

    // ---------------------------------------------------------------- fuzz

    /// @dev window spent resets exactly when elapsed >= length (and not before)
    function testFuzz_WindowResetsExactlyWhenElapsedGeLength(uint256 gap) public {
        gap = bound(gap, 0, 3 * D1);
        _setCaps(1000 * unit, 1000 * unit);
        _setCat(FOOD, 1000 * unit);
        uint256 t0 = START + 100;
        _payAt(t0, 10 * unit, FOOD);
        _payAt(t0 + gap, 10 * unit, FOOD);

        (uint64 hs, uint128 hsp) = vault.hourly();
        (uint64 ds, uint128 dsp) = vault.daily();
        (uint64 cs, uint128 csp) = _catWin(FOOD);

        assertEq(hsp, gap >= H1 ? 10 * unit : 20 * unit, "hourly");
        assertEq(hs, gap >= H1 ? t0 + gap : t0);
        assertEq(dsp, gap >= D1 ? 10 * unit : 20 * unit, "daily");
        assertEq(ds, gap >= D1 ? t0 + gap : t0);
        assertEq(csp, gap >= D1 ? 10 * unit : 20 * unit, "category");
        assertEq(cs, gap >= D1 ? t0 + gap : t0);
    }
}

contract WindowsErc20Test is WindowsSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract WindowsNativeTest is WindowsSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
