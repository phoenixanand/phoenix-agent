// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";

/// @notice The operator (and a guardian / stranger) can call NONE of the
///         owner functions; freeze needs owner-or-guardian.
abstract contract OperatorRestrictionsSuite is PhoenixVaultTestBase {
    function _assertOnlyOwner(bytes memory data) internal {
        address[3] memory callers = [operator, guardian, stranger];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(NotOwner.selector);
            (bool ok,) = address(vault).call(data);
            ok; // the revert is asserted by expectRevert
        }
        _assertPolicyUntouched();
    }

    function _assertPolicyUntouched() internal view {
        assertEq(vault.perPaymentCeiling(), ceiling);
        assertEq(vault.sessionExpiry(), expiry);
        assertEq(vault.hourlyCap(), hourlyCap);
        assertEq(vault.dailyCap(), dailyCap);
        assertEq(vault.operator(), operator);
        assertEq(vault.guardian(), guardian);
        assertFalse(vault.frozen());
        assertFalse(vault.allowed(stranger));
        assertTrue(vault.allowed(payee));
        (bool exists, uint128 cap,) = vault.categories(FOOD);
        assertTrue(exists);
        assertEq(cap, foodCap);
    }

    function test_Operator_CannotSetCeiling() public {
        _assertOnlyOwner(abi.encodeCall(vault.setCeiling, (type(uint128).max)));
    }

    function test_Operator_CannotSetSessionExpiry() public {
        _assertOnlyOwner(abi.encodeCall(vault.setSessionExpiry, (type(uint64).max)));
    }

    function test_Operator_CannotSetCaps() public {
        _assertOnlyOwner(abi.encodeCall(vault.setCaps, (type(uint128).max, type(uint128).max)));
    }

    function test_Operator_CannotSetCategory() public {
        _assertOnlyOwner(abi.encodeCall(vault.setCategory, (FOOD, type(uint128).max)));
    }

    function test_Operator_CannotRemoveCategory() public {
        _assertOnlyOwner(abi.encodeCall(vault.removeCategory, (FOOD)));
    }

    function test_Operator_CannotSetAllowed() public {
        _assertOnlyOwner(abi.encodeCall(vault.setAllowed, (stranger, true)));
    }

    function test_Operator_CannotSetOperator() public {
        _assertOnlyOwner(abi.encodeCall(vault.setOperator, (stranger)));
    }

    function test_Operator_CannotSetGuardian() public {
        _assertOnlyOwner(abi.encodeCall(vault.setGuardian, (stranger)));
    }

    function test_Operator_CannotUnfreeze() public {
        _freeze();
        address[3] memory callers = [operator, guardian, stranger];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(NotOwner.selector);
            vault.unfreeze();
        }
        assertTrue(vault.frozen());
    }

    function test_Operator_CannotWithdraw() public {
        uint256 vaultBal = _bal(address(vault));
        _assertOnlyOwner(abi.encodeCall(vault.withdraw, (operator, unit)));
        assertEq(_bal(address(vault)), vaultBal);
        assertEq(_bal(operator), 0);
    }

    function test_Operator_CannotCancelApproval() public {
        _assertOnlyOwner(abi.encodeCall(vault.cancelApproval, (7)));
        assertFalse(vault.approvalUsed(7));
    }

    function test_Operator_CannotFreeze_NotOwnerOrGuardian() public {
        vm.prank(operator);
        vm.expectRevert(NotOwnerOrGuardian.selector);
        vault.freeze();
        vm.prank(stranger);
        vm.expectRevert(NotOwnerOrGuardian.selector);
        vault.freeze();
        assertFalse(vault.frozen());
    }

    function test_Operator_CanOnlyPay_Pay() public {
        // positive control: the operator's one power
        _pay(unit, FOOD);
        assertEq(_bal(payee), unit);
    }

    function test_OwnerHoldsNoOperatorPower() public {
        vm.prank(owner);
        vm.expectRevert(NotOperator.selector);
        vault.pay(payee, unit, FOOD);
        bytes memory sig = _ownerSig(unit, FOOD, 1, block.timestamp + 1);
        vm.prank(owner);
        vm.expectRevert(NotOperator.selector);
        vault.payApproved(payee, unit, FOOD, 1, block.timestamp + 1, sig);
    }
}

contract OperatorRestrictionsErc20Test is OperatorRestrictionsSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract OperatorRestrictionsNativeTest is OperatorRestrictionsSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
