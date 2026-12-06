// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";
import {PhoenixVaultErc20} from "../PhoenixVaultErc20.sol";
import {MockUSDC, MockBadToken, MockHookToken} from "./mocks/MockUSDC.sol";
import {ReentrantAttacker} from "./mocks/ReentrantAttacker.sol";

/// @notice ERC-20 specific behaviour (token handling, no native currency).
contract Erc20PathTest is PhoenixVaultTestBase(false) {
    PhoenixVaultErc20 internal ev;

    function setUp() public override {
        super.setUp();
        ev = PhoenixVaultErc20(payable(address(vault)));
    }

    function _vaultFor(address token_, address op) internal returns (PhoenixVaultErc20 v) {
        v = new PhoenixVaultErc20(owner, op, guardian, ceiling, expiry, hourlyCap, dailyCap, IERC20(token_));
        vm.startPrank(owner);
        v.setAllowed(payee, true);
        v.setCategory(FOOD, foodCap);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- basics

    function test_Env_TokenDecimalsComeFromConfig() public view {
        assertEq(uint256(token.decimals()), stableDecimals);
        assertEq(address(ev.token()), address(token));
    }

    function test_Pay_TransfersExactTokenAmount_NoNativeMoved() public {
        uint256 amount = 12 * unit + 345;
        uint256 vaultBefore = token.balanceOf(address(vault));
        _pay(amount, FOOD);
        assertEq(token.balanceOf(payee), amount);
        assertEq(token.balanceOf(address(vault)), vaultBefore - amount);
        assertEq(payee.balance, 0);
        assertEq(address(vault).balance, 0);
    }

    function testFuzz_Pay_ExactAmount(uint256 amount) public {
        amount = bound(amount, 1, ceiling);
        uint256 before = token.balanceOf(address(vault));
        _pay(amount, FOOD);
        assertEq(token.balanceOf(payee), amount);
        assertEq(token.balanceOf(address(vault)), before - amount);
    }

    function test_Fund_PullsWithAllowance_EmitsFunded_BalanceReflects() public {
        address funder = makeAddr("funder");
        token.mint(funder, 100 * unit);
        vm.prank(funder);
        token.approve(address(vault), 60 * unit);
        uint256 before = ev.balance();

        vm.expectEmit(true, false, false, true, address(vault));
        emit Funded(funder, 40 * unit);
        vm.prank(funder);
        ev.fund(40 * unit);

        assertEq(ev.balance(), before + 40 * unit);
        assertEq(token.balanceOf(funder), 60 * unit);
        assertEq(token.allowance(funder, address(vault)), 20 * unit);
    }

    function test_Fund_RevertsWithoutAllowanceOrBalance() public {
        address funder = makeAddr("funder");
        token.mint(funder, unit);
        vm.prank(funder);
        vm.expectRevert(); // ERC20InsufficientAllowance
        ev.fund(unit);

        vm.startPrank(funder);
        token.approve(address(vault), 2 * unit);
        vm.expectRevert(); // ERC20InsufficientBalance
        ev.fund(2 * unit);
        vm.stopPrank();
    }

    function test_Balance_IgnoresNativeCurrency() public {
        uint256 before = ev.balance();
        vm.deal(address(vault), 5); // forced native currency (e.g. selfdestruct-style)
        assertEq(ev.balance(), before);
    }

    // ---------------------------------------------------------------- native currency refused

    function test_PlainNativeSend_RevertsNativeNotAccepted() public {
        vm.deal(stranger, 10);
        vm.prank(stranger);
        vm.expectRevert(NativeNotAccepted.selector);
        (bool ok,) = address(vault).call{value: 1}("");
        ok;
        assertEq(address(vault).balance, 0);
        assertEq(stranger.balance, 10);
    }

    function test_FallbackCall_RevertsNativeNotAccepted() public {
        vm.deal(stranger, 10);
        vm.prank(stranger);
        vm.expectRevert(NativeNotAccepted.selector);
        (bool ok,) = address(vault).call(abi.encodeWithSignature("doesNotExist()"));
        ok;
        vm.prank(stranger);
        vm.expectRevert(NativeNotAccepted.selector);
        (ok,) = address(vault).call{value: 1}(abi.encodeWithSignature("doesNotExist()"));
        vm.prank(stranger);
        vm.expectRevert(NativeNotAccepted.selector);
        (ok,) = address(vault).call{value: 0}("");
    }

    // ---------------------------------------------------------------- token address is not a payee

    function test_TokenAddress_CannotBeAllowlisted() public {
        vm.startPrank(owner);
        vm.expectRevert(InvalidPayee.selector);
        vault.setAllowed(address(token), true);
        vm.expectRevert(InvalidPayee.selector);
        vault.setAllowed(address(token), false);
        vm.stopPrank();
        vm.prank(operator);
        vm.expectRevert(PayeeNotAllowed.selector);
        vault.pay(address(token), unit, FOOD);
    }

    function test_TokenAddress_CannotBeWithdrawnTo() public {
        vm.prank(owner);
        vm.expectRevert(InvalidPayee.selector);
        vault.withdraw(address(token), unit);
    }

    // ---------------------------------------------------------------- withdraw

    function test_Withdraw_MovesTokensToAnyValidAddress_IgnoresLimitsAndFreeze() public {
        _freeze();
        uint256 amount = 5000 * unit; // far above ceiling and every cap
        uint256 before = token.balanceOf(address(vault));
        vm.expectEmit(true, false, false, true, address(vault));
        emit Withdrawn(stranger, amount);
        vm.prank(owner);
        vault.withdraw(stranger, amount); // stranger is not allowlisted
        assertEq(token.balanceOf(stranger), amount);
        assertEq(token.balanceOf(address(vault)), before - amount);
        (uint64 s,) = vault.hourly();
        assertEq(s, 0, "withdraw does not touch windows");
    }

    function test_Withdraw_RevertsZeroAmountZeroAddressVaultAndOverdraw() public {
        vm.startPrank(owner);
        vm.expectRevert(ZeroAmount.selector);
        vault.withdraw(stranger, 0);
        vm.expectRevert(ZeroAddress.selector);
        vault.withdraw(address(0), unit);
        vm.expectRevert(InvalidPayee.selector);
        vault.withdraw(address(vault), unit);
        uint256 bal = ev.balance();
        vm.expectRevert(); // ERC20InsufficientBalance
        vault.withdraw(stranger, bal + 1);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- constructor

    function test_Constructor_TokenValidation() public {
        vm.expectRevert(ZeroAddress.selector);
        new PhoenixVaultErc20(owner, operator, guardian, ceiling, expiry, hourlyCap, dailyCap, IERC20(address(0)));
        vm.expectRevert(InvalidToken.selector);
        new PhoenixVaultErc20(owner, operator, guardian, ceiling, expiry, hourlyCap, dailyCap, IERC20(stranger));
    }

    // ---------------------------------------------------------------- failing tokens

    function test_Pay_TokenReturnsFalse_RevertsAndLeavesStateUnchanged() public {
        MockBadToken bad = new MockBadToken(uint8(stableDecimals));
        PhoenixVaultErc20 v = _vaultFor(address(bad), operator);
        bad.mint(address(v), 1000 * unit);
        bad.setMode(MockBadToken.Mode.ReturnFalse);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(bad)));
        v.pay(payee, unit, FOOD);

        _assertUntouched(v, bad);
    }

    function test_Pay_TokenReverts_RevertsAndLeavesStateUnchanged() public {
        MockBadToken bad = new MockBadToken(uint8(stableDecimals));
        PhoenixVaultErc20 v = _vaultFor(address(bad), operator);
        bad.mint(address(v), 1000 * unit);
        bad.setMode(MockBadToken.Mode.Revert);

        vm.prank(operator);
        vm.expectRevert(bytes("transfer disabled"));
        v.pay(payee, unit, FOOD);

        _assertUntouched(v, bad);
    }

    function test_PayApproved_TokenFails_DoesNotBurnNonce() public {
        MockBadToken bad = new MockBadToken(uint8(stableDecimals));
        PhoenixVaultErc20 v = _vaultFor(address(bad), operator);
        bad.mint(address(v), 1000 * unit);
        bad.setMode(MockBadToken.Mode.ReturnFalse);
        uint256 dl = block.timestamp + 1 days;
        bytes memory sig = _sig(v, ownerKey, operator, payee, 150 * unit, FOOD, 3, dl);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SafeERC20.SafeERC20FailedOperation.selector, address(bad)));
        v.payApproved(payee, 150 * unit, FOOD, 3, dl, sig);
        assertFalse(v.approvalUsed(3));
        _assertUntouched(v, bad);

        bad.setMode(MockBadToken.Mode.Normal); // token recovers: same approval now succeeds
        vm.prank(operator);
        v.payApproved(payee, 150 * unit, FOOD, 3, dl, sig);
        assertEq(bad.balanceOf(payee), 150 * unit);
    }

    function _assertUntouched(PhoenixVaultErc20 v, MockBadToken bad) internal view {
        (uint64 hs, uint128 hsp) = v.hourly();
        (uint64 ds, uint128 dsp) = v.daily();
        (,, Window memory cw) = v.categories(FOOD);
        assertEq(hs, 0);
        assertEq(hsp, 0);
        assertEq(ds, 0);
        assertEq(dsp, 0);
        assertEq(cw.start, 0);
        assertEq(cw.spent, 0);
        assertEq(bad.balanceOf(payee), 0);
        assertEq(bad.balanceOf(address(v)), 1000 * unit);
    }

    // ---------------------------------------------------------------- checks-effects-interactions

    function _hookVault(address op) internal returns (PhoenixVaultErc20 v, MockHookToken ht, ReentrantAttacker atk) {
        ht = new MockHookToken(uint8(stableDecimals));
        atk = new ReentrantAttacker();
        v = _vaultFor(address(ht), op);
        ht.mint(address(v), 1000 * unit);
        ht.setHook(address(atk));
    }

    function test_Pay_StateIsCommittedBeforeTokenTransfer() public {
        (PhoenixVaultErc20 v,, ReentrantAttacker atk) = _hookVault(operator);
        // during the token transfer the hook tries to re-enter pay()
        atk.arm(address(v), abi.encodeCall(v.pay, (payee, unit, FOOD)));

        vm.prank(operator);
        v.pay(payee, 7 * unit, FOOD);

        assertTrue(atk.reenterAttempted());
        assertEq(atk.observedHourlySpent(), 7 * unit, "hourly updated before transfer");
        assertEq(atk.observedDailySpent(), 7 * unit, "daily updated before transfer");
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        (, uint128 sp) = v.hourly();
        assertEq(sp, 7 * unit);
    }

    function test_Pay_OperatorContractReenteringFromTokenHook_CannotDoubleSpend() public {
        (PhoenixVaultErc20 v, MockHookToken ht, ReentrantAttacker atk) = _hookVault(address(0xBEEF));
        // make the attacker the operator, so re-entrancy is blocked by the guard and not by auth
        vm.prank(owner);
        v.setOperator(address(atk));
        atk.arm(address(v), abi.encodeCall(v.pay, (payee, unit, FOOD)));

        atk.exec(address(v), abi.encodeCall(v.pay, (payee, 3 * unit, FOOD)), 0);

        assertTrue(atk.reenterAttempted());
        assertFalse(atk.reenterSuccess());
        assertEq(bytes4(atk.reenterReturn()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        assertEq(ht.balanceOf(payee), 3 * unit, "paid exactly once");
        (, uint128 sp) = v.hourly();
        assertEq(sp, 3 * unit);
    }

    function test_Fund_ReentrancyFromTokenHookBlocked() public {
        (PhoenixVaultErc20 v, MockHookToken ht, ReentrantAttacker atk) = _hookVault(operator);
        atk.arm(address(v), abi.encodeCall(v.fund, (1)));
        ht.mint(address(this), unit);
        ht.approve(address(v), unit);
        // transferFrom(this -> vault) moves tokens "from" this contract: the hook fires mid-fund
        v.fund(unit);
        assertTrue(atk.reenterAttempted());
        assertEq(bytes4(atk.reenterReturn()), ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
    }
}
