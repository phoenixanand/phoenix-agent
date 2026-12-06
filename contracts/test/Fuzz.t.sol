// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";

/// @notice Randomised payment sequences checked against an independent window model.
abstract contract FuzzSuite is PhoenixVaultTestBase {
    struct Win {
        uint256 start;
        uint256 spent;
    }

    /// @dev window as seen by a payment at `now_`: reset when elapsed >= length
    function _live(Win memory w, uint256 len) internal view returns (uint256 start, uint256 spent) {
        if (w.start == 0 || block.timestamp >= w.start + len) return (block.timestamp, 0);
        return (w.start, w.spent);
    }

    function _gap(uint256 r) internal pure returns (uint256) {
        uint256 pick = (r >> 4) % 8;
        if (pick == 0) return 0;
        if (pick == 1) return H1 - 1;
        if (pick == 2) return H1;
        if (pick == 3) return D1 - 1;
        if (pick == 4) return D1;
        if (pick == 5) return 1;
        return (r >> 32) % (2 * D1);
    }

    // ---- independent model state (storage keeps the test function's stack small) ----
    Win internal mh;
    Win internal md;
    Win[2] internal mc; // 0 = FOOD, 1 = TRAVEL
    uint256 internal paidTotal;
    uint256 internal fundedTotal;
    uint256 internal mHCap;
    uint256 internal mDCap;
    uint256 internal mFCap;

    function _catId(uint256 ci) internal pure returns (bytes32) {
        return ci == 0 ? FOOD : TRAVEL;
    }

    function _expectedErr(uint256 amount, uint256 ci) internal view returns (bytes4) {
        (, uint256 hsp) = _live(mh, H1);
        (, uint256 dsp) = _live(md, D1);
        (, uint256 csp) = _live(mc[ci], D1);
        if (amount == 0) return ZeroAmount.selector;
        if (amount > ceiling) return AboveCeiling.selector;
        if (hsp + amount > mHCap) return HourlyCapExceeded.selector;
        if (dsp + amount > mDCap) return DailyCapExceeded.selector;
        if (csp + amount > (ci == 0 ? mFCap : travelCap)) return CategoryCapExceeded.selector;
        return bytes4(0);
    }

    function _applyModel(uint256 amount, uint256 ci) internal {
        (uint256 hs, uint256 hsp) = _live(mh, H1);
        (uint256 ds, uint256 dsp) = _live(md, D1);
        (uint256 cs, uint256 csp) = _live(mc[ci], D1);
        mh = Win(hs, hsp + amount);
        md = Win(ds, dsp + amount);
        mc[ci] = Win(cs, csp + amount);
    }

    function _checkAgainstModel(uint256 ci) internal view {
        (uint64 vhs, uint128 vhsp) = vault.hourly();
        (uint64 vds, uint128 vdsp) = vault.daily();
        (uint64 vcs, uint128 vcsp) = _catWin(_catId(ci));
        assertEq(vhs, mh.start, "hourly start");
        assertEq(vhsp, mh.spent, "hourly spent");
        assertEq(vds, md.start, "daily start");
        assertEq(vdsp, md.spent, "daily spent");
        assertEq(vcs, mc[ci].start, "category start");
        assertEq(vcsp, mc[ci].spent, "category spent");
        // live spent never exceeds the caps
        assertLe(vhsp, mHCap);
        assertLe(vdsp, mDCap);
        assertLe(vcsp, ci == 0 ? mFCap : travelCap);
        // conservation: paid out + remaining == funded
        assertEq(_bal(address(vault)) + paidTotal, fundedTotal, "funded == paid + remaining");
        assertEq(_bal(payee), paidTotal);
    }

    function testFuzz_PaymentSequence_WindowsCapsAndConservation(uint256 seed) public {
        mHCap = 150 * unit;
        mDCap = 400 * unit;
        mFCap = 250 * unit;
        _setCaps(mHCap, mDCap);
        _setCat(FOOD, mFCap);
        fundedTotal = _bal(address(vault));

        for (uint256 i; i < 28; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            vm.warp(block.timestamp + _gap(r));
            uint256 span = (r >> 12) % 10 == 0 ? (2 * ceiling) / step : (40 * unit) / step;
            uint256 amount = ((r >> 16) % (span + 1)) * step;
            uint256 ci = (r >> 40) % 2;

            bytes4 err = _expectedErr(amount, ci);
            if (err != bytes4(0)) {
                _expectPay(err, amount, _catId(ci));
            } else {
                _pay(amount, _catId(ci));
                paidTotal += amount;
                _applyModel(amount, ci);
            }
            _checkAgainstModel(ci);
        }
    }

    /// @dev A payment after exactly `gap` seconds resets the hourly window iff gap >= 1 hour.
    function testFuzz_HourlyResetIffElapsedAtLeastLength(uint256 gap, uint256 a, uint256 b) public {
        gap = bound(gap, 0, 2 * H1);
        a = bound(a, 1, 60 * unit / step) * step;
        b = bound(b, 1, 60 * unit / step) * step;
        _setCaps(200 * unit, 1000 * unit);
        _setCat(FOOD, 1000 * unit);
        _payAt(START + 10, a, FOOD);
        _payAt(START + 10 + gap, b, FOOD);
        (uint64 s, uint128 sp) = vault.hourly();
        if (gap >= H1) {
            assertEq(s, START + 10 + gap);
            assertEq(sp, b);
        } else {
            assertEq(s, START + 10);
            assertEq(sp, a + b);
        }
    }

    /// @dev Session expiry is inclusive for any expiry/time pair.
    function testFuzz_SessionInclusiveExpiry(uint256 offset, uint256 delta) public {
        offset = bound(offset, 1, 30 * D1);
        delta = bound(delta, 0, 2);
        vm.prank(owner);
        vault.setSessionExpiry(uint64(START + offset));
        vm.warp(START + offset - 1 + delta); // offset-1, offset, offset+1
        if (delta <= 1) {
            _pay(step, FOOD);
            assertEq(_bal(payee), step);
        } else {
            _expectPay(SessionExpired.selector, step, FOOD);
        }
    }
}

contract FuzzErc20Test is FuzzSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract FuzzNativeTest is FuzzSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
