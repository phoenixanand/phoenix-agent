// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Vm} from "forge-std/Vm.sol";
import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";
import {PhoenixVaultBase} from "../PhoenixVaultBase.sol";
import {MockERC1271Wallet} from "./mocks/ReentrantAttacker.sol";

/// @notice Approvals still obey every policy check except the ceiling.
abstract contract ApprovalsPolicySuite is PhoenixVaultTestBase {
    uint256 internal constant NONCE = 9;
    uint256 internal deadline;
    uint256 internal big;

    function setUp() public virtual override {
        super.setUp();
        deadline = block.timestamp + 1 days;
        big = 150 * unit;
    }

    function _signedFor(address to, uint256 amount, bytes32 cat) internal view returns (bytes memory) {
        return _sig(vault, ownerKey, operator, to, amount, cat, NONCE, deadline);
    }

    function _expectApproved(bytes4 sel, address to, uint256 amount, bytes32 cat) internal {
        bytes memory sig = _signedFor(to, amount, cat); // valid signature: the policy check must be what fails
        vm.prank(operator);
        vm.expectRevert(sel);
        vault.payApproved(to, amount, cat, NONCE, deadline, sig);
        assertFalse(vault.approvalUsed(NONCE), "failed approval must not burn the nonce");
    }

    // ---------------------------------------------------------------- access policy

    function test_Approved_BlockedWhenFrozen_ThenWorksAfterUnfreeze() public {
        _freeze();
        _expectApproved(VaultFrozen.selector, payee, big, FOOD);
        vm.prank(owner);
        vault.unfreeze();
        _payApproved(big, FOOD, NONCE, deadline, _signedFor(payee, big, FOOD));
        assertEq(_bal(payee), big);
    }

    function test_Approved_BlockedWhenSessionExpired() public {
        vm.prank(owner);
        vault.setSessionExpiry(uint64(START + 1000));
        vm.warp(START + 1001);
        _expectApproved(SessionExpired.selector, payee, big, FOOD);
    }

    function test_Approved_SessionInclusiveAtExpiry() public {
        vm.prank(owner);
        vault.setSessionExpiry(uint64(START + 1000));
        vm.warp(START + 1000);
        _payApproved(big, FOOD, NONCE, deadline, _signedFor(payee, big, FOOD));
        assertEq(_bal(payee), big);
    }

    function test_Approved_BlockedForNonAllowlistedPayee() public {
        _expectApproved(PayeeNotAllowed.selector, stranger, big, FOOD);
        _expectApproved(PayeeNotAllowed.selector, address(vault), big, FOOD);
    }

    function test_Approved_BlockedForUnknownAndRemovedCategory() public {
        _expectApproved(UnknownCategory.selector, payee, big, keccak256("none"));
        _expectApproved(UnknownCategory.selector, payee, big, bytes32(0));
        vm.prank(owner);
        vault.removeCategory(FOOD);
        _expectApproved(UnknownCategory.selector, payee, big, FOOD);
    }

    function test_Approved_BlockedOnZeroAmount() public {
        _expectApproved(ZeroAmount.selector, payee, 0, FOOD);
    }

    // ---------------------------------------------------------------- caps

    function test_Approved_BlockedByHourlyCap() public {
        _setCaps(100 * unit, dailyCap);
        _expectApproved(HourlyCapExceeded.selector, payee, big, FOOD);
    }

    function test_Approved_BlockedByDailyCap() public {
        _setCaps(200 * unit, 250 * unit);
        _pay(100 * unit, FOOD);
        _pay(100 * unit, FOOD);
        vm.warp(START + H1);
        _expectApproved(DailyCapExceeded.selector, payee, big, FOOD);
    }

    function test_Approved_BlockedByCategoryCap() public {
        _expectApproved(CategoryCapExceeded.selector, payee, 60 * unit, TRAVEL); // travel cap is 50
    }

    function test_Approved_CountsTowardBudgets() public {
        _payApproved(big, FOOD, NONCE, deadline, _signedFor(payee, big, FOOD));
        _expectPay(HourlyCapExceeded.selector, 51 * unit, FOOD); // 150 + 51 > 200
        _pay(50 * unit, FOOD);
        (, uint128 sp) = vault.hourly();
        assertEq(sp, hourlyCap);
    }

    function test_Approved_EmitsBudgetWarningWhenCrossing() public {
        uint256 amount = 170 * unit; // 85% of the 200-unit hourly cap
        bytes memory sig = _signedFor(payee, amount, FOOD);
        vm.recordLogs();
        _payApproved(amount, FOOD, NONCE, deadline, sig);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        WarnLog[] memory w = _warnLogs(logs);
        assertEq(w.length, 1);
        assertEq(uint8(w[0].kind), uint8(WindowKind.Hourly));
        assertEq(w[0].spent, amount);
        (PaidLog memory p,) = _lastPaid(logs);
        assertTrue(p.approved);
    }

    // ---------------------------------------------------------------- ERC-1271 contract-wallet owner

    function _walletVault(address wallet) internal returns (PhoenixVaultBase v) {
        v = _deploy(wallet, operator, guardian, ceiling, expiry, hourlyCap, dailyCap);
        vm.startPrank(wallet);
        v.setAllowed(payee, true);
        v.setCategory(FOOD, foodCap);
        vm.stopPrank();
        _fundTo(v, 1000 * unit);
    }

    function test_Approved_ContractWalletOwner_Erc1271_Valid() public {
        (address signer, uint256 signerKey) = makeAddrAndKey("walletSigner");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        PhoenixVaultBase v = _walletVault(address(wallet));
        assertEq(v.owner(), address(wallet));

        bytes memory sig = _sig(v, signerKey, operator, payee, big, FOOD, NONCE, deadline);
        vm.prank(operator);
        v.payApproved(payee, big, FOOD, NONCE, deadline, sig);
        assertEq(_bal(payee), big);
        assertTrue(v.approvalUsed(NONCE));
    }

    function test_Approved_ContractWalletOwner_Erc1271_Invalid() public {
        (address signer,) = makeAddrAndKey("walletSigner");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        PhoenixVaultBase v = _walletVault(address(wallet));

        // signed by a key the wallet does not recognise
        bytes memory bad = _sig(v, ownerKey, operator, payee, big, FOOD, NONCE, deadline);
        vm.prank(operator);
        vm.expectRevert(InvalidApprovalSignature.selector);
        v.payApproved(payee, big, FOOD, NONCE, deadline, bad);

        // an empty signature is rejected as well
        vm.prank(operator);
        vm.expectRevert(InvalidApprovalSignature.selector);
        v.payApproved(payee, big, FOOD, NONCE, deadline, "");
        assertEq(_bal(payee), 0);
    }
}

contract ApprovalsPolicyErc20Test is ApprovalsPolicySuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract ApprovalsPolicyNativeTest is ApprovalsPolicySuite {
    constructor() PhoenixVaultTestBase(true) {}
}
