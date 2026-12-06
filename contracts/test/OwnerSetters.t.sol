// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";

/// @notice Owner setters: happy path + events + validation.
abstract contract OwnerSettersSuite is PhoenixVaultTestBase {
    // ---------------------------------------------------------------- ceiling

    function test_SetCeiling_UpdatesAndEmits() public {
        vm.expectEmit(false, false, false, true, address(vault));
        emit CeilingSet(300 * unit);
        vm.prank(owner);
        vault.setCeiling(300 * unit);
        assertEq(vault.perPaymentCeiling(), 300 * unit);
        // newly allowed payment size is within the ceiling (caps permitting)
        _setCaps(400 * unit, dailyCap);
        _setCat(FOOD, 400 * unit);
        _pay(300 * unit, FOOD);
        _expectPay(AboveCeiling.selector, 300 * unit + step, FOOD);
    }

    function test_SetCeiling_RevertsZero() public {
        vm.prank(owner);
        vm.expectRevert(ZeroAmount.selector);
        vault.setCeiling(0);
    }

    // ---------------------------------------------------------------- session

    function test_SetSessionExpiry_UpdatesAndEmits() public {
        uint64 newExpiry = uint64(START + 5 days);
        vm.expectEmit(false, false, false, true, address(vault));
        emit SessionExpirySet(newExpiry);
        vm.prank(owner);
        vault.setSessionExpiry(newExpiry);
        assertEq(vault.sessionExpiry(), newExpiry);
    }

    function test_SetSessionExpiry_PastValueRevokesSessionImmediately() public {
        vm.prank(owner);
        vault.setSessionExpiry(uint64(START - 1));
        _expectPay(SessionExpired.selector, unit, FOOD);
        // owner can re-open the session
        vm.prank(owner);
        vault.setSessionExpiry(uint64(START + 1 days));
        _pay(unit, FOOD);
    }

    // ---------------------------------------------------------------- caps

    function test_SetCaps_UpdatesEmitsAndKeepsSpent() public {
        _pay(10 * unit, FOOD);
        (uint64 hs, uint128 hsp) = vault.hourly();
        vm.expectEmit(false, false, false, true, address(vault));
        emit CapsSet(300 * unit, 600 * unit);
        _setCaps(300 * unit, 600 * unit);
        assertEq(vault.hourlyCap(), 300 * unit);
        assertEq(vault.dailyCap(), 600 * unit);
        (uint64 hs2, uint128 hsp2) = vault.hourly();
        assertEq(hs2, hs);
        assertEq(hsp2, hsp);
    }

    function test_SetCaps_RevertsInvalid() public {
        vm.startPrank(owner);
        vm.expectRevert(InvalidCap.selector);
        vault.setCaps(0, dailyCap);
        vm.expectRevert(InvalidCap.selector);
        vault.setCaps(hourlyCap, 0);
        vm.expectRevert(InvalidCap.selector);
        vault.setCaps(0, 0);
        vm.expectRevert(InvalidCap.selector);
        vault.setCaps(dailyCap + 1, dailyCap);
        vault.setCaps(dailyCap, dailyCap); // equal is fine
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- categories

    function test_SetCategory_CreatesAndEmits() public {
        bytes32 id = keccak256("rent");
        vm.expectEmit(true, false, false, true, address(vault));
        emit CategorySet(id, 70 * unit);
        _setCat(id, 70 * unit);
        (bool exists, uint128 cap,) = vault.categories(id);
        assertTrue(exists);
        assertEq(cap, 70 * unit);
        _pay(70 * unit, id);
    }

    function test_SetCategory_UpdateKeepsWindow() public {
        _pay(10 * unit, FOOD);
        (uint64 s, uint128 sp) = _catWin(FOOD);
        _setCat(FOOD, 900 * unit);
        (uint64 s2, uint128 sp2) = _catWin(FOOD);
        assertEq(s2, s);
        assertEq(sp2, sp);
        (, uint128 cap,) = vault.categories(FOOD);
        assertEq(cap, 900 * unit);
    }

    function test_SetCategory_RevertsInvalidIdAndCap() public {
        vm.startPrank(owner);
        vm.expectRevert(InvalidCategory.selector);
        vault.setCategory(bytes32(0), unit);
        vm.expectRevert(InvalidCap.selector);
        vault.setCategory(FOOD, 0);
        vm.expectRevert(InvalidCap.selector);
        vault.setCategory(FOOD, uint256(type(uint128).max) + 1);
        vault.setCategory(FOOD, type(uint128).max); // the maximum is accepted
        vm.stopPrank();
        (, uint128 cap,) = vault.categories(FOOD);
        assertEq(cap, type(uint128).max);
    }

    function test_RemoveCategory_EmitsAndBlocksPay() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit CategoryRemoved(FOOD);
        vm.prank(owner);
        vault.removeCategory(FOOD);
        (bool exists,,) = vault.categories(FOOD);
        assertFalse(exists);
        _expectPay(UnknownCategory.selector, unit, FOOD);
    }

    // ---------------------------------------------------------------- allowlist

    function test_SetAllowed_AddsRemovesAndEmits() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit PayeeAllowed(stranger, true);
        vm.prank(owner);
        vault.setAllowed(stranger, true);
        assertTrue(vault.allowed(stranger));
        vm.prank(operator);
        vault.pay(stranger, unit, FOOD);
        assertEq(_bal(stranger), unit);

        vm.expectEmit(true, false, false, true, address(vault));
        emit PayeeAllowed(stranger, false);
        vm.prank(owner);
        vault.setAllowed(stranger, false);
        assertFalse(vault.allowed(stranger));
    }

    function test_SetAllowed_RevertsZeroAddressAndVault() public {
        vm.startPrank(owner);
        vm.expectRevert(ZeroAddress.selector);
        vault.setAllowed(address(0), true);
        vm.expectRevert(ZeroAddress.selector);
        vault.setAllowed(address(0), false);
        vm.expectRevert(InvalidPayee.selector);
        vault.setAllowed(address(vault), true);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- cancelApproval

    function test_CancelApproval_ConsumesNonce() public {
        assertFalse(vault.approvalUsed(42));
        vm.expectEmit(true, false, false, false);
        emit ApprovalCancelled(42);
        vm.prank(owner);
        vault.cancelApproval(42);
        assertTrue(vault.approvalUsed(42));
        assertFalse(vault.approvalUsed(43));
    }
}

contract OwnerSettersErc20Test is OwnerSettersSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract OwnerSettersNativeTest is OwnerSettersSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
