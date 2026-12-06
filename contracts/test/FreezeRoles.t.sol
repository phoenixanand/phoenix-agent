// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";
import {PhoenixVaultBase} from "../PhoenixVaultBase.sol";

/// @notice Freeze / unfreeze, role rotation and constructor validation.
abstract contract FreezeRolesSuite is PhoenixVaultTestBase {
    // ---------------------------------------------------------------- freeze

    function test_Freeze_OwnerCanFreeze_EmitsFrozenWithCaller() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit Frozen(owner);
        vm.prank(owner);
        vault.freeze();
        assertTrue(vault.frozen());
    }

    function test_Freeze_GuardianCanFreeze_EmitsFrozenWithCaller() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit Frozen(guardian);
        vm.prank(guardian);
        vault.freeze();
        assertTrue(vault.frozen());
    }

    function test_Freeze_OperatorAndStrangerCannotFreeze() public {
        address[2] memory callers = [operator, stranger];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(NotOwnerOrGuardian.selector);
            vault.freeze();
        }
        assertFalse(vault.frozen());
    }

    function test_Freeze_RevertsAlreadyFrozen() public {
        vm.prank(guardian);
        vault.freeze();
        vm.prank(owner);
        vm.expectRevert(AlreadyFrozen.selector);
        vault.freeze();
        vm.prank(guardian);
        vm.expectRevert(AlreadyFrozen.selector);
        vault.freeze();
    }

    function test_Freeze_RevokedGuardianCannotFreeze() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit GuardianSet(address(0));
        vm.prank(owner);
        vault.setGuardian(address(0));

        vm.prank(guardian);
        vm.expectRevert(NotOwnerOrGuardian.selector);
        vault.freeze();

        // nobody can impersonate the zero guardian, owner still can freeze
        vm.prank(stranger);
        vm.expectRevert(NotOwnerOrGuardian.selector);
        vault.freeze();
        _freeze();
        assertTrue(vault.frozen());
    }

    function test_Freeze_RotatedGuardianReplacesOldOne() public {
        address newGuardian = makeAddr("newGuardian");
        vm.prank(owner);
        vault.setGuardian(newGuardian);
        vm.prank(guardian);
        vm.expectRevert(NotOwnerOrGuardian.selector);
        vault.freeze();
        vm.prank(newGuardian);
        vault.freeze();
        assertTrue(vault.frozen());
    }

    // ---------------------------------------------------------------- unfreeze

    function test_Unfreeze_OwnerCanUnfreeze_EmitsUnfrozenWithCaller() public {
        vm.prank(guardian);
        vault.freeze();
        vm.expectEmit(true, false, false, true, address(vault));
        emit Unfrozen(owner);
        vm.prank(owner);
        vault.unfreeze();
        assertFalse(vault.frozen());
        _pay(unit, FOOD); // payments resume
    }

    function test_Unfreeze_GuardianOperatorStrangerCannot() public {
        _freeze();
        address[3] memory callers = [guardian, operator, stranger];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(NotOwner.selector);
            vault.unfreeze();
        }
        assertTrue(vault.frozen());
    }

    function test_Unfreeze_RevertsNotFrozen() public {
        vm.prank(owner);
        vm.expectRevert(NotFrozen.selector);
        vault.unfreeze();
    }

    function test_Frozen_BlocksPayAndPayApproved_ButNotWithdraw() public {
        bytes memory sig = _ownerSig(unit, FOOD, 1, block.timestamp + 1 days);
        _freeze();
        _expectPay(VaultFrozen.selector, unit, FOOD);
        vm.prank(operator);
        vm.expectRevert(VaultFrozen.selector);
        vault.payApproved(payee, unit, FOOD, 1, block.timestamp + 1 days, sig);

        uint256 before = _bal(stranger);
        vm.expectEmit(true, false, false, true, address(vault));
        emit Withdrawn(stranger, 5 * unit);
        vm.prank(owner);
        vault.withdraw(stranger, 5 * unit);
        assertEq(_bal(stranger), before + 5 * unit);
    }

    // ---------------------------------------------------------------- operator / guardian rotation

    function test_SetOperator_RotatesAndEmits() public {
        address newOp = makeAddr("newOp");
        vm.expectEmit(true, false, false, true, address(vault));
        emit OperatorSet(newOp);
        vm.prank(owner);
        vault.setOperator(newOp);
        assertEq(vault.operator(), newOp);

        _expectPay(NotOperator.selector, unit, FOOD); // old operator is out
        vm.prank(newOp);
        vault.pay(payee, unit, FOOD);
        assertEq(_bal(payee), unit);
    }

    function test_SetOperator_ZeroRevokes() public {
        vm.expectEmit(true, false, false, true, address(vault));
        emit OperatorSet(address(0));
        vm.prank(owner);
        vault.setOperator(address(0));
        assertEq(vault.operator(), address(0));
        _expectPay(NotOperator.selector, unit, FOOD);
        // owner can set a fresh operator afterwards
        vm.prank(owner);
        vault.setOperator(operator);
        _pay(unit, FOOD);
    }

    function test_SetOperator_RevertsWhenEqualToOwnerOrGuardian() public {
        vm.startPrank(owner);
        vm.expectRevert(RolesNotDistinct.selector);
        vault.setOperator(owner);
        vm.expectRevert(RolesNotDistinct.selector);
        vault.setOperator(guardian);
        vm.stopPrank();
    }

    function test_SetGuardian_RotatesAndEmits() public {
        address newG = makeAddr("newG");
        vm.expectEmit(true, false, false, true, address(vault));
        emit GuardianSet(newG);
        vm.prank(owner);
        vault.setGuardian(newG);
        assertEq(vault.guardian(), newG);
    }

    function test_SetGuardian_RevertsWhenEqualToOwnerOrOperator() public {
        vm.startPrank(owner);
        vm.expectRevert(RolesNotDistinct.selector);
        vault.setGuardian(owner);
        vm.expectRevert(RolesNotDistinct.selector);
        vault.setGuardian(operator);
        vm.stopPrank();
    }

    function test_SetOperatorToRevokedGuardianAddress_AllowedAfterGuardianRevoked() public {
        vm.startPrank(owner);
        vault.setGuardian(address(0));
        vault.setOperator(guardian); // old guardian address is now free
        vm.stopPrank();
        assertEq(vault.operator(), guardian);
    }

    // ---------------------------------------------------------------- constructor

    function test_Constructor_StoresConfiguration() public view {
        assertEq(vault.owner(), owner);
        assertEq(vault.operator(), operator);
        assertEq(vault.guardian(), guardian);
        assertEq(vault.perPaymentCeiling(), ceiling);
        assertEq(vault.sessionExpiry(), expiry);
        assertEq(vault.hourlyCap(), hourlyCap);
        assertEq(vault.dailyCap(), dailyCap);
        assertFalse(vault.frozen());
    }

    function test_Constructor_RolesNotDistinct_EachEqualPair() public {
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(owner, owner, guardian, ceiling, expiry, hourlyCap, dailyCap);
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(owner, operator, owner, ceiling, expiry, hourlyCap, dailyCap);
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(owner, operator, operator, ceiling, expiry, hourlyCap, dailyCap);
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(owner, owner, owner, ceiling, expiry, hourlyCap, dailyCap);
    }

    function test_Constructor_RolesNotDistinct_ZeroAddresses() public {
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(address(0), operator, guardian, ceiling, expiry, hourlyCap, dailyCap);
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(owner, address(0), guardian, ceiling, expiry, hourlyCap, dailyCap);
        vm.expectRevert(RolesNotDistinct.selector);
        _deploy(owner, operator, address(0), ceiling, expiry, hourlyCap, dailyCap);
    }

    function test_Constructor_RevertsZeroCeiling() public {
        vm.expectRevert(ZeroAmount.selector);
        _deploy(owner, operator, guardian, 0, expiry, hourlyCap, dailyCap);
    }

    function test_Constructor_RevertsInvalidCaps() public {
        vm.expectRevert(InvalidCap.selector);
        _deploy(owner, operator, guardian, ceiling, expiry, 0, dailyCap);
        vm.expectRevert(InvalidCap.selector);
        _deploy(owner, operator, guardian, ceiling, expiry, hourlyCap, 0);
        vm.expectRevert(InvalidCap.selector);
        _deploy(owner, operator, guardian, ceiling, expiry, dailyCap + 1, dailyCap);
        // hourly == daily is allowed
        PhoenixVaultBase v = _deploy(owner, operator, guardian, ceiling, expiry, dailyCap, dailyCap);
        assertEq(v.hourlyCap(), dailyCap);
    }

    function test_Constructor_RevertsPastOrCurrentExpiry() public {
        vm.expectRevert(InvalidSessionExpiry.selector);
        _deploy(owner, operator, guardian, ceiling, uint64(block.timestamp), hourlyCap, dailyCap);
        vm.expectRevert(InvalidSessionExpiry.selector);
        _deploy(owner, operator, guardian, ceiling, uint64(block.timestamp - 1), hourlyCap, dailyCap);
        vm.expectRevert(InvalidSessionExpiry.selector);
        _deploy(owner, operator, guardian, ceiling, 0, hourlyCap, dailyCap);
        PhoenixVaultBase v =
            _deploy(owner, operator, guardian, ceiling, uint64(block.timestamp + 1), hourlyCap, dailyCap);
        assertEq(v.sessionExpiry(), block.timestamp + 1);
    }
}

contract FreezeRolesErc20Test is FreezeRolesSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract FreezeRolesNativeTest is FreezeRolesSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
