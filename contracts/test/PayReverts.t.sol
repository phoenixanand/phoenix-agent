// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";

/// @notice Every revert path of pay() plus the precedence between checks.
abstract contract PayRevertsSuite is PhoenixVaultTestBase {
    // ---------------------------------------------------------------- happy path

    function test_Pay_MovesExactAmountAndEmitsPaid() public {
        uint256 amount = 10 * unit;
        uint256 vaultBefore = _bal(address(vault));
        vm.expectEmit(true, true, false, true, address(vault));
        emit Paid(payee, FOOD, amount, false, amount, amount, amount);
        _pay(amount, FOOD);
        assertEq(_bal(payee), amount);
        assertEq(_bal(address(vault)), vaultBefore - amount);
    }

    // ---------------------------------------------------------------- single reverts

    function test_Pay_RevertsNotOperator_ForOwnerGuardianStranger() public {
        address[3] memory callers = [owner, guardian, stranger];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(NotOperator.selector);
            vault.pay(payee, unit, FOOD);
        }
    }

    function test_Pay_RevertsNotOperator_AfterOperatorRevoked() public {
        vm.prank(owner);
        vault.setOperator(address(0));
        _expectPay(NotOperator.selector, unit, FOOD);
    }

    function test_Pay_RevertsVaultFrozen() public {
        _freeze();
        _expectPay(VaultFrozen.selector, unit, FOOD);
    }

    function test_Pay_SessionExpiry_InclusiveAtExpiryFailsAfter() public {
        uint64 exp = uint64(START + 1000);
        vm.prank(owner);
        vault.setSessionExpiry(exp);

        vm.warp(exp);
        _pay(unit, FOOD); // block.timestamp == sessionExpiry still allowed
        assertEq(_bal(payee), unit);

        vm.warp(uint256(exp) + 1);
        _expectPay(SessionExpired.selector, unit, FOOD);
        assertEq(_bal(payee), unit);
    }

    function test_Pay_RevertsSessionExpired_WhenOwnerRevokesWithPastExpiry() public {
        vm.prank(owner);
        vault.setSessionExpiry(uint64(START - 1));
        _expectPay(SessionExpired.selector, unit, FOOD);
    }

    function test_Pay_RevertsPayeeNotAllowed_ForUnlistedAndRemoved() public {
        vm.prank(operator);
        vm.expectRevert(PayeeNotAllowed.selector);
        vault.pay(stranger, unit, FOOD);

        vm.prank(owner);
        vault.setAllowed(payee, false);
        _expectPay(PayeeNotAllowed.selector, unit, FOOD);
    }

    function test_Pay_PayeeIsVault_UnreachableBecauseVaultCannotBeAllowlisted() public {
        vm.prank(owner);
        vm.expectRevert(InvalidPayee.selector);
        vault.setAllowed(address(vault), true);

        vm.prank(operator);
        vm.expectRevert(PayeeNotAllowed.selector);
        vault.pay(address(vault), unit, FOOD);
    }

    function test_Pay_RevertsZeroAmount() public {
        _expectPay(ZeroAmount.selector, 0, FOOD);
    }

    function test_Pay_Ceiling_AtCeilingOkAbovefails() public {
        _pay(ceiling, FOOD);
        assertEq(_bal(payee), ceiling);
        _expectPay(AboveCeiling.selector, ceiling + 1, FOOD);
        _expectPay(AboveCeiling.selector, ceiling + step, FOOD);
        assertEq(_bal(payee), ceiling);
    }

    function test_Pay_RevertsUnknownCategory_Never() public {
        _expectPay(UnknownCategory.selector, unit, keccak256("never-set"));
    }

    function test_Pay_RevertsUnknownCategory_ZeroId() public {
        _expectPay(UnknownCategory.selector, unit, bytes32(0));
    }

    function test_Pay_RevertsUnknownCategory_Removed() public {
        _pay(unit, FOOD);
        vm.prank(owner);
        vault.removeCategory(FOOD);
        _expectPay(UnknownCategory.selector, unit, FOOD);
        // re-adding restores it, keeping the old window
        _setCat(FOOD, foodCap);
        _pay(unit, FOOD);
        (, uint128 spent) = _catWin(FOOD);
        assertEq(spent, 2 * unit);
    }

    function test_Pay_RevertsHourlyCapExceeded_ExactCapOk() public {
        _setCaps(150 * unit, dailyCap);
        _pay(100 * unit, FOOD);
        _expectPay(HourlyCapExceeded.selector, 50 * unit + step, FOOD);
        _pay(50 * unit, FOOD); // exactly at cap
        _expectPay(HourlyCapExceeded.selector, step, FOOD);
    }

    function test_Pay_RevertsDailyCapExceeded() public {
        _setCaps(200 * unit, 250 * unit);
        _pay(100 * unit, FOOD);
        _pay(100 * unit, FOOD);
        vm.warp(START + H1); // new hourly window, same day
        _pay(50 * unit, FOOD); // daily total == cap exactly
        _expectPay(DailyCapExceeded.selector, step, FOOD);
    }

    function test_Pay_RevertsCategoryCapExceeded() public {
        _pay(travelCap, TRAVEL);
        _expectPay(CategoryCapExceeded.selector, step, TRAVEL);
        _pay(step, FOOD); // other categories unaffected
    }

    // ---------------------------------------------------------------- precedence

    function test_Order_OperatorBeforeFrozen() public {
        _freeze();
        vm.prank(stranger);
        vm.expectRevert(NotOperator.selector);
        vault.pay(payee, unit, FOOD);
    }

    function test_Order_FrozenBeforeSession() public {
        _freeze();
        vm.warp(uint256(expiry) + 1);
        _expectPay(VaultFrozen.selector, unit, FOOD);
    }

    function test_Order_SessionBeforeAllowlist() public {
        vm.warp(uint256(expiry) + 1);
        vm.prank(operator);
        vm.expectRevert(SessionExpired.selector);
        vault.pay(stranger, unit, FOOD);
    }

    function test_Order_AllowlistBeforeZeroAmount() public {
        vm.prank(operator);
        vm.expectRevert(PayeeNotAllowed.selector);
        vault.pay(stranger, 0, FOOD);
    }

    function test_Order_ZeroAmountBeforeCategory() public {
        _expectPay(ZeroAmount.selector, 0, bytes32(0));
    }

    function test_Order_CeilingBeforeCategory() public {
        _expectPay(AboveCeiling.selector, ceiling + step, keccak256("never-set"));
    }

    function test_Order_CategoryBeforeHourly() public {
        _setCaps(50 * unit, dailyCap);
        _expectPay(UnknownCategory.selector, 60 * unit, keccak256("never-set"));
    }

    function test_Order_HourlyBeforeDaily() public {
        _setCaps(50 * unit, 60 * unit);
        _expectPay(HourlyCapExceeded.selector, 70 * unit, FOOD);
    }

    function test_Order_HourlyBeforeCategoryCap() public {
        _setCaps(50 * unit, dailyCap);
        _expectPay(HourlyCapExceeded.selector, 60 * unit, TRAVEL); // travel cap is 50
    }

    function test_Order_DailyBeforeCategoryCap() public {
        _setCaps(200 * unit, 250 * unit);
        _pay(100 * unit, FOOD);
        _pay(100 * unit, FOOD);
        vm.warp(START + H1);
        // hourly fine (fresh window); daily 260 > 250 and travel 60 > 50 both fail
        _expectPay(DailyCapExceeded.selector, 60 * unit, TRAVEL);
    }

    // ---------------------------------------------------------------- fuzz

    /// @dev amount <= ceiling pays; above ceiling reverts AboveCeiling
    function testFuzz_Pay_CeilingBoundary(uint256 amount) public {
        _setCaps(20 * ceiling, 20 * ceiling);
        _setCat(FOOD, 20 * ceiling);
        amount = bound(amount, 1, 2 * ceiling);
        amount = (amount / step) * step;
        if (amount == 0) amount = step;
        if (amount > ceiling) {
            _expectPay(AboveCeiling.selector, amount, FOOD);
        } else {
            _pay(amount, FOOD);
            assertEq(_bal(payee), amount);
        }
    }
}

contract PayRevertsErc20Test is PayRevertsSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract PayRevertsNativeTest is PayRevertsSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
