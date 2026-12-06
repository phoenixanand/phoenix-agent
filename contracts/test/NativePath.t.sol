// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";
import {PhoenixVaultNative} from "../PhoenixVaultNative.sol";
import {ReentrantAttacker, RejectingPayee} from "./mocks/ReentrantAttacker.sol";

/// @notice Native-currency specific behaviour, unit scale and re-entrancy.
contract NativePathTest is PhoenixVaultTestBase(true) {
    PhoenixVaultNative internal nv;
    bytes4 internal REENTRANT = ReentrancyGuard.ReentrancyGuardReentrantCall.selector;
    uint256 internal constant CUSTOM_SCALE = 1000; // independent of env, forces non-trivial rounding

    function setUp() public override {
        super.setUp();
        nv = PhoenixVaultNative(payable(address(vault)));
    }

    function _nativeVault(address o, address op, address g, uint256 scale) internal returns (PhoenixVaultNative v) {
        v = new PhoenixVaultNative(o, op, g, ceiling, expiry, hourlyCap, dailyCap, scale);
        vm.startPrank(o);
        v.setAllowed(payee, true);
        v.setCategory(FOOD, foodCap);
        vm.stopPrank();
        vm.deal(address(v), 1000 * unit);
    }

    // ---------------------------------------------------------------- config

    function test_Env_UnitScaleIsConsistentWithDecimals() public view {
        assertEq(nv.unitScale(), unitScale);
        if (nativeDecimals >= sdkDecimals) assertEq(unitScale, 10 ** (nativeDecimals - sdkDecimals));
        assertEq(unit % unitScale, 0, "one whole native unit is a multiple of the scale");
    }

    function test_Constructor_RevertsInvalidUnitScale() public {
        vm.expectRevert(InvalidUnitScale.selector);
        new PhoenixVaultNative(owner, operator, guardian, ceiling, expiry, hourlyCap, dailyCap, 0);
    }

    // ---------------------------------------------------------------- pay / withdraw move msg.value

    function test_Pay_SendsNativeValue() public {
        uint256 before = address(vault).balance;
        _pay(12 * unit, FOOD);
        assertEq(payee.balance, 12 * unit);
        assertEq(address(vault).balance, before - 12 * unit);
        assertEq(nv.balance(), before - 12 * unit);
    }

    function test_Withdraw_SendsNative_EvenWhenFrozenAndAboveLimits() public {
        _freeze();
        uint256 amount = 5000 * unit;
        vm.expectEmit(true, false, false, true, address(vault));
        emit Withdrawn(stranger, amount);
        vm.prank(owner);
        vault.withdraw(stranger, amount);
        assertEq(stranger.balance, amount);
    }

    function test_Withdraw_Reverts() public {
        vm.startPrank(owner);
        vm.expectRevert(ZeroAmount.selector);
        vault.withdraw(stranger, 0);
        vm.expectRevert(ZeroAddress.selector);
        vault.withdraw(address(0), unit);
        vm.expectRevert(InvalidPayee.selector);
        vault.withdraw(address(vault), unit);
        uint256 over = address(vault).balance + unitScale;
        vm.expectRevert(TransferFailed.selector);
        vault.withdraw(stranger, over);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- funding

    function test_Fund_AcceptsValue_EmitsFunded() public {
        vm.deal(stranger, 10 * unit);
        uint256 before = address(vault).balance;
        vm.expectEmit(true, false, false, true, address(vault));
        emit Funded(stranger, 4 * unit);
        vm.prank(stranger);
        nv.fund{value: 4 * unit}();
        assertEq(address(vault).balance, before + 4 * unit);
    }

    function test_Fund_ZeroValueRevertsZeroAmount() public {
        vm.prank(stranger);
        vm.expectRevert(ZeroAmount.selector);
        nv.fund();
    }

    function test_Receive_AcceptsPlainSend_EmitsFunded() public {
        vm.deal(stranger, 10 * unit);
        uint256 before = address(vault).balance;
        vm.expectEmit(true, false, false, true, address(vault));
        emit Funded(stranger, 3 * unit);
        vm.prank(stranger);
        (bool ok,) = address(vault).call{value: 3 * unit}("");
        assertTrue(ok);
        assertEq(address(vault).balance, before + 3 * unit);
    }

    function test_Fallback_UnknownSelectorReverts() public {
        vm.deal(stranger, 1);
        vm.prank(stranger);
        (bool ok,) = address(vault).call{value: 1}(abi.encodeWithSignature("doesNotExist()"));
        assertFalse(ok);
    }

    // ---------------------------------------------------------------- unit scale

    /// @dev With the env scale: a non-multiple reverts when scale > 1; when scale == 1 every wei is whole.
    function test_EnvScale_NonMultiple_PayPayApprovedWithdraw() public {
        uint256 odd = 10 * unit + 1;
        uint256 dl = block.timestamp + 1 days;
        bytes memory sig = _ownerSig(odd, FOOD, 77, dl);
        if (unitScale > 1) {
            _expectPay(AmountNotWholeUnit.selector, odd, FOOD);
            vm.prank(operator);
            vm.expectRevert(AmountNotWholeUnit.selector);
            vault.payApproved(payee, odd, FOOD, 77, dl, sig);
            vm.prank(owner);
            vm.expectRevert(AmountNotWholeUnit.selector);
            vault.withdraw(stranger, odd);
            assertEq(payee.balance, 0);
            assertFalse(vault.approvalUsed(77));
        } else {
            _pay(odd, FOOD);
            assertEq(payee.balance, odd);
        }
    }

    function test_EnvScale_Multiples_Succeed() public {
        _pay(unitScale, FOOD);
        _pay(3 * unitScale, FOOD);
        assertEq(payee.balance, 4 * unitScale);
        vm.prank(owner);
        vault.withdraw(stranger, 2 * unitScale);
        assertEq(stranger.balance, 2 * unitScale);
    }

    function test_CustomScale_NonMultipleRevertsOnPayPayApprovedWithdraw() public {
        PhoenixVaultNative v = _nativeVault(owner, operator, guardian, CUSTOM_SCALE);
        uint256 dl = block.timestamp + 1 days;
        uint256 odd = 5 * CUSTOM_SCALE + 1;

        vm.prank(operator);
        vm.expectRevert(AmountNotWholeUnit.selector);
        v.pay(payee, odd, FOOD);

        bytes memory sig = _sig(v, ownerKey, operator, payee, odd, FOOD, 5, dl);
        vm.prank(operator);
        vm.expectRevert(AmountNotWholeUnit.selector);
        v.payApproved(payee, odd, FOOD, 5, dl, sig);
        assertFalse(v.approvalUsed(5), "reverted approval keeps its nonce");

        vm.prank(owner);
        vm.expectRevert(AmountNotWholeUnit.selector);
        v.withdraw(stranger, odd);

        // nothing moved, no window started
        assertEq(payee.balance, 0);
        (uint64 hs,) = v.hourly();
        assertEq(hs, 0);

        // exact multiples go through on all three
        vm.prank(operator);
        v.pay(payee, 5 * CUSTOM_SCALE, FOOD);
        bytes memory sig2 = _sig(v, ownerKey, operator, payee, 6 * CUSTOM_SCALE, FOOD, 6, dl);
        vm.prank(operator);
        v.payApproved(payee, 6 * CUSTOM_SCALE, FOOD, 6, dl, sig2);
        vm.prank(owner);
        v.withdraw(stranger, 7 * CUSTOM_SCALE);
        assertEq(payee.balance, 11 * CUSTOM_SCALE);
        assertEq(stranger.balance, 7 * CUSTOM_SCALE);
    }

    function test_CustomScale_CheckOrder_CeilingAndCapsBeforeWholeUnit() public {
        PhoenixVaultNative v = _nativeVault(owner, operator, guardian, CUSTOM_SCALE);
        // above ceiling + non-multiple -> AboveCeiling
        vm.prank(operator);
        vm.expectRevert(AboveCeiling.selector);
        v.pay(payee, ceiling + 1, FOOD);
        // over the hourly cap + non-multiple -> HourlyCapExceeded
        vm.prank(owner);
        v.setCaps(1500, 5000);
        vm.prank(operator);
        vm.expectRevert(HourlyCapExceeded.selector);
        v.pay(payee, 2001, FOOD);
        // within caps + non-multiple -> AmountNotWholeUnit
        vm.prank(operator);
        vm.expectRevert(AmountNotWholeUnit.selector);
        v.pay(payee, 1001, FOOD);
    }

    function testFuzz_CustomScale_PayOnlyAcceptsMultiples(uint256 amount, bool whole) public {
        PhoenixVaultNative v = _nativeVault(owner, operator, guardian, CUSTOM_SCALE);
        amount = bound(amount, 1, ceiling);
        if (whole) amount = (amount < CUSTOM_SCALE ? 1 : amount / CUSTOM_SCALE) * CUSTOM_SCALE;
        vm.prank(operator);
        if (amount % CUSTOM_SCALE != 0) vm.expectRevert(AmountNotWholeUnit.selector);
        v.pay(payee, amount, FOOD);
        assertEq(payee.balance, amount % CUSTOM_SCALE != 0 ? 0 : amount);
    }

    // ---------------------------------------------------------------- failing payee

    function test_Pay_PayeeRevertsOnReceive_TransferFailed_StateUnchanged() public {
        RejectingPayee bad = new RejectingPayee();
        vm.prank(owner);
        vault.setAllowed(address(bad), true);
        uint256 vaultBal = address(vault).balance;

        vm.prank(operator);
        vm.expectRevert(TransferFailed.selector);
        vault.pay(address(bad), unit, FOOD);

        (uint64 hs, uint128 hsp) = vault.hourly();
        (uint64 ds, uint128 dsp) = vault.daily();
        (uint64 cs, uint128 csp) = _catWin(FOOD);
        assertEq(hs + ds + cs, 0);
        assertEq(hsp + dsp + csp, 0);
        assertEq(address(vault).balance, vaultBal);
    }

    function test_PayApproved_PayeeRevertsOnReceive_TransferFailed_NonceKept() public {
        RejectingPayee bad = new RejectingPayee();
        vm.prank(owner);
        vault.setAllowed(address(bad), true);
        uint256 dl = block.timestamp + 1 days;
        bytes memory sig = _sig(vault, ownerKey, operator, address(bad), unit, FOOD, 1, dl);
        vm.prank(operator);
        vm.expectRevert(TransferFailed.selector);
        vault.payApproved(address(bad), unit, FOOD, 1, dl, sig);
        assertFalse(vault.approvalUsed(1));
    }

    function test_Withdraw_ToRejectingAddress_TransferFailed() public {
        RejectingPayee bad = new RejectingPayee();
        vm.prank(owner);
        vm.expectRevert(TransferFailed.selector);
        vault.withdraw(address(bad), unit);
    }

    // ---------------------------------------------------------------- re-entrancy by a malicious allowlisted payee

    function _attackerAsOperatorAndPayee() internal returns (PhoenixVaultNative v, ReentrantAttacker atk) {
        atk = new ReentrantAttacker();
        v = _nativeVault(owner, address(atk), guardian, unitScale);
        vm.prank(owner);
        v.setAllowed(address(atk), true);
    }

    function test_Reentrancy_PayWithinPay_Blocked_NoDoubleSpend() public {
        (PhoenixVaultNative v, ReentrantAttacker atk) = _attackerAsOperatorAndPayee();
        atk.arm(address(v), abi.encodeCall(v.pay, (address(atk), unit, FOOD)));
        atk.exec(address(v), abi.encodeCall(v.pay, (address(atk), 3 * unit, FOOD)), 0);

        assertTrue(atk.reenterAttempted());
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), REENTRANT);
        assertEq(address(atk).balance, 3 * unit, "paid once");
        assertEq(atk.observedHourlySpent(), 3 * unit, "state committed before the send");
        (, uint128 sp) = v.hourly();
        assertEq(sp, 3 * unit);
    }

    function test_Reentrancy_PayApprovedWithinPay_Blocked() public {
        (PhoenixVaultNative v, ReentrantAttacker atk) = _attackerAsOperatorAndPayee();
        uint256 dl = block.timestamp + 1 days;
        bytes memory sig = _sig(v, ownerKey, address(atk), address(atk), 150 * unit, FOOD, 11, dl);
        atk.arm(address(v), abi.encodeCall(v.payApproved, (address(atk), 150 * unit, FOOD, 11, dl, sig)));
        atk.exec(address(v), abi.encodeCall(v.pay, (address(atk), unit, FOOD)), 0);

        assertTrue(atk.reenterAttempted());
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), REENTRANT);
        assertFalse(v.approvalUsed(11));
        assertEq(address(atk).balance, unit);
    }

    function test_Reentrancy_PayWithinPayApproved_Blocked() public {
        (PhoenixVaultNative v, ReentrantAttacker atk) = _attackerAsOperatorAndPayee();
        uint256 dl = block.timestamp + 1 days;
        bytes memory sig = _sig(v, ownerKey, address(atk), address(atk), 150 * unit, FOOD, 12, dl);
        atk.arm(address(v), abi.encodeCall(v.pay, (address(atk), unit, FOOD)));
        atk.exec(address(v), abi.encodeCall(v.payApproved, (address(atk), 150 * unit, FOOD, 12, dl, sig)), 0);

        assertEq(bytes4(atk.reenterReturn()), REENTRANT);
        assertEq(address(atk).balance, 150 * unit);
        assertTrue(v.approvalUsed(12));
    }

    function test_Reentrancy_WithdrawWithinWithdraw_Blocked_OwnerContract() public {
        ReentrantAttacker atk = new ReentrantAttacker(); // is the OWNER and the recipient
        PhoenixVaultNative v = _nativeVault(address(atk), operator, guardian, unitScale);
        atk.arm(address(v), abi.encodeCall(v.withdraw, (address(atk), 5 * unit)));
        atk.exec(address(v), abi.encodeCall(v.withdraw, (address(atk), 5 * unit)), 0);

        assertTrue(atk.reenterAttempted());
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), REENTRANT);
        assertEq(address(atk).balance, 5 * unit, "withdrawn once");
        assertEq(address(v).balance, 995 * unit);
    }

    function test_Reentrancy_PayWithinWithdraw_Blocked_OwnerContract() public {
        ReentrantAttacker atk = new ReentrantAttacker();
        PhoenixVaultNative v = _nativeVault(address(atk), operator, guardian, unitScale);
        atk.arm(address(v), abi.encodeCall(v.pay, (payee, unit, FOOD)));
        atk.exec(address(v), abi.encodeCall(v.withdraw, (address(atk), 5 * unit)), 0);
        // pay() is nonReentrant and its guard modifier runs before the operator check
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), REENTRANT);
        assertEq(payee.balance, 0);
    }

    function test_Reentrancy_UnprivilegedPayeeCannotFreezeOrUnfreeze() public {
        ReentrantAttacker atk = new ReentrantAttacker();
        vm.prank(owner);
        vault.setAllowed(address(atk), true);

        atk.arm(address(vault), abi.encodeCall(vault.freeze, ()));
        vm.prank(operator);
        vault.pay(address(atk), unit, FOOD);
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), NotOwnerOrGuardian.selector);
        assertFalse(vault.frozen());

        _freeze();
        atk.arm(address(vault), abi.encodeCall(vault.unfreeze, ()));
        vm.prank(owner);
        vault.withdraw(address(atk), unit);
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), NotOwner.selector);
        assertTrue(vault.frozen());
    }

    /// @dev freeze() is intentionally not nonReentrant: a guardian contract that is also a
    ///      payee may freeze mid-payment. It cannot double-spend: the payment still settles once.
    function test_Reentrancy_GuardianPayeeMayFreezeMidPay_NoDoubleSpend() public {
        ReentrantAttacker atk = new ReentrantAttacker();
        PhoenixVaultNative v = _nativeVault(owner, operator, address(atk), unitScale);
        vm.prank(owner);
        v.setAllowed(address(atk), true);
        atk.arm(address(v), abi.encodeCall(v.freeze, ()));

        vm.prank(operator);
        v.pay(address(atk), 2 * unit, FOOD);

        assertTrue(atk.reenterSuccess());
        assertTrue(v.frozen());
        assertEq(address(atk).balance, 2 * unit);
        (, uint128 sp) = v.hourly();
        assertEq(sp, 2 * unit);
    }
}
