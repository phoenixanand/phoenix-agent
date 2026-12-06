// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultTestBase} from "./PhoenixVault.base.t.sol";
import {PhoenixVaultBase} from "../PhoenixVaultBase.sol";

/// @notice payApproved(): signature validity, binding and replay protection.
abstract contract ApprovalsSuite is PhoenixVaultTestBase {
    uint256 internal constant NONCE = 1;
    uint256 internal deadline;
    uint256 internal big; // above the ordinary ceiling, inside every cap

    function setUp() public virtual override {
        super.setUp();
        deadline = block.timestamp + 1 hours;
        big = 150 * unit;
    }

    function _call(
        address caller,
        address to,
        uint256 amount,
        bytes32 cat,
        uint256 nonce,
        uint256 dl,
        bytes memory sig
    ) internal {
        vm.prank(caller);
        vault.payApproved(to, amount, cat, nonce, dl, sig);
    }

    function _expectApproved(bytes4 sel, address to, uint256 amount, bytes32 cat, uint256 nonce, uint256 dl, bytes memory sig)
        internal
    {
        vm.prank(operator);
        vm.expectRevert(sel);
        vault.payApproved(to, amount, cat, nonce, dl, sig);
    }

    // ---------------------------------------------------------------- happy path

    function test_Approved_PaysAboveCeiling_SetsApprovedFlag_EmitsApprovalUsed() public {
        assertGt(big, ceiling);
        _expectPay(AboveCeiling.selector, big, FOOD); // plain pay cannot

        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        uint256 vaultBefore = _bal(address(vault));

        vm.expectEmit(true, true, false, true, address(vault));
        emit Paid(payee, FOOD, big, true, big, big, big);
        vm.expectEmit(true, true, false, false, address(vault));
        emit ApprovalUsed(NONCE, payee);
        _payApproved(big, FOOD, NONCE, deadline, sig);

        assertEq(_bal(payee), big);
        assertEq(_bal(address(vault)), vaultBefore - big);
        assertTrue(vault.approvalUsed(NONCE));
    }

    function test_Approved_BelowCeilingAlsoFlaggedApproved() public {
        bytes memory sig = _ownerSig(unit, FOOD, NONCE, deadline);
        vm.recordLogs();
        _payApproved(unit, FOOD, NONCE, deadline, sig);
        (PaidLog memory p, uint256 n) = _lastPaid(vm.getRecordedLogs());
        assertEq(n, 1);
        assertTrue(p.approved);
        assertEq(p.amount, unit);
    }

    function test_Approved_UsesWindowsLikeNormalPayments() public {
        _pay(50 * unit, FOOD);
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        vm.recordLogs();
        _payApproved(big, FOOD, NONCE, deadline, sig);
        (PaidLog memory p,) = _lastPaid(vm.getRecordedLogs());
        assertEq(p.hourlySpent, 50 * unit + big);
        assertEq(p.dailySpent, 50 * unit + big);
        assertEq(p.categorySpent, 50 * unit + big);
        (, uint128 sp) = vault.hourly();
        assertEq(sp, 50 * unit + big);
    }

    // ---------------------------------------------------------------- replay / cancel

    function test_Approved_ReplayRevertsApprovalAlreadyUsed() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _payApproved(big, FOOD, NONCE, deadline, sig);
        _expectApproved(ApprovalAlreadyUsed.selector, payee, big, FOOD, NONCE, deadline, sig);
        assertEq(_bal(payee), big, "paid exactly once");
    }

    function test_Approved_CancelApprovalBlocksIt() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        vm.prank(owner);
        vault.cancelApproval(NONCE);
        _expectApproved(ApprovalAlreadyUsed.selector, payee, big, FOOD, NONCE, deadline, sig);
        assertEq(_bal(payee), 0);
    }

    function test_Approved_FailedAttemptDoesNotConsumeNonce() public {
        _setCaps(100 * unit, dailyCap); // 150 > hourly cap
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(HourlyCapExceeded.selector, payee, big, FOOD, NONCE, deadline, sig);
        assertFalse(vault.approvalUsed(NONCE));
        _setCaps(hourlyCap, dailyCap);
        _payApproved(big, FOOD, NONCE, deadline, sig); // same signature now works
        assertTrue(vault.approvalUsed(NONCE));
    }

    // ---------------------------------------------------------------- signature binding

    function test_Approved_WrongSignerReverts() public {
        (, uint256 otherKey) = makeAddrAndKey("not-the-owner");
        bytes memory sig = _sig(vault, otherKey, operator, payee, big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE, deadline, sig);
    }

    function test_Approved_MalformedSignatureReverts() public {
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE, deadline, "");
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE, deadline, new bytes(64));
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE, deadline, new bytes(65));
    }

    function test_Approved_TamperedToReverts() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee2, big, FOOD, NONCE, deadline, sig);
    }

    function test_Approved_TamperedAmountReverts() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big + step, FOOD, NONCE, deadline, sig);
        _expectApproved(InvalidApprovalSignature.selector, payee, big - step, FOOD, NONCE, deadline, sig);
    }

    function test_Approved_TamperedCategoryReverts() public {
        _setCat(TRAVEL, 1000 * unit);
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big, TRAVEL, NONCE, deadline, sig);
    }

    function test_Approved_TamperedNonceReverts() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE + 1, deadline, sig);
    }

    function test_Approved_TamperedDeadlineReverts() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE, deadline + 1, sig);
    }

    function test_Approved_SignatureBoundToAnotherOperatorReverts() public {
        bytes memory sig = _sig(vault, ownerKey, stranger, payee, big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big, FOOD, NONCE, deadline, sig);
    }

    function test_Approved_RotatingOperatorInvalidatesOldApprovals() public {
        bytes memory oldSig = _ownerSig(big, FOOD, NONCE, deadline);
        address newOp = makeAddr("newOp");
        vm.prank(owner);
        vault.setOperator(newOp);

        _expectApproved(NotOperator.selector, payee, big, FOOD, NONCE, deadline, oldSig); // old operator
        vm.prank(newOp);
        vm.expectRevert(InvalidApprovalSignature.selector);
        vault.payApproved(payee, big, FOOD, NONCE, deadline, oldSig); // new operator, old signature

        bytes memory newSig = _sig(vault, ownerKey, newOp, payee, big, FOOD, NONCE, deadline);
        _call(newOp, payee, big, FOOD, NONCE, deadline, newSig);
        assertEq(_bal(payee), big);
    }

    function test_Approved_NonOperatorCannotCall() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        address[3] memory callers = [owner, guardian, stranger];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(NotOperator.selector);
            vault.payApproved(payee, big, FOOD, NONCE, deadline, sig);
        }
    }

    // ---------------------------------------------------------------- deadline

    function test_Approved_DeadlineInclusive_ExpiredAfter() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        vm.warp(deadline);
        _payApproved(big, FOOD, NONCE, deadline, sig); // OK at deadline exactly

        bytes memory sig2 = _ownerSig(big, FOOD, NONCE + 1, deadline);
        vm.warp(deadline + 1);
        _expectApproved(ApprovalExpired.selector, payee, big, FOOD, NONCE + 1, deadline, sig2);
    }

    // ---------------------------------------------------------------- check ordering inside payApproved

    function test_Approved_Order_ZeroAmountBeforeDeadline() public {
        bytes memory sig = _ownerSig(0, FOOD, NONCE, deadline);
        vm.warp(deadline + 1);
        _expectApproved(ZeroAmount.selector, payee, 0, FOOD, NONCE, deadline, sig);
    }

    function test_Approved_Order_DeadlineBeforeUsed() public {
        vm.prank(owner);
        vault.cancelApproval(NONCE);
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        vm.warp(deadline + 1);
        _expectApproved(ApprovalExpired.selector, payee, big, FOOD, NONCE, deadline, sig);
    }

    function test_Approved_Order_UsedBeforeSignature() public {
        vm.prank(owner);
        vault.cancelApproval(NONCE);
        _expectApproved(ApprovalAlreadyUsed.selector, payee, big, FOOD, NONCE, deadline, "");
    }

    function test_Approved_Order_SignatureBeforeCategory() public {
        // invalid signature AND unknown category: signature error first
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        _expectApproved(InvalidApprovalSignature.selector, payee, big, keccak256("none"), NONCE, deadline, sig);
    }

    // ---------------------------------------------------------------- EIP-712 encoding

    function test_HashApproval_MatchesEip712Spec() public view {
        bytes32 typehash = keccak256(
            "PaymentApproval(address operator,address to,uint256 amount,bytes32 category,uint256 nonce,uint256 deadline)"
        );
        bytes32 structHash = keccak256(abi.encode(typehash, operator, payee, big, FOOD, NONCE, deadline));
        bytes32 domainTypehash =
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
        bytes32 domain = keccak256(
            abi.encode(domainTypehash, keccak256("PhoenixVault"), keccak256("1"), block.chainid, address(vault))
        );
        assertEq(vault.DOMAIN_SEPARATOR(), domain);
        assertEq(
            vault.hashApproval(operator, payee, big, FOOD, NONCE, deadline),
            keccak256(abi.encodePacked("\x19\x01", domain, structHash))
        );
    }

    function test_Approval_NotReplayableAcrossVaults() public {
        bytes memory sig = _ownerSig(big, FOOD, NONCE, deadline);
        PhoenixVaultBase other = _deploy(owner, operator, guardian, ceiling, expiry, hourlyCap, dailyCap);
        vm.startPrank(owner);
        other.setAllowed(payee, true);
        other.setCategory(FOOD, foodCap);
        vm.stopPrank();
        _fundTo(other, 1000 * unit);
        vm.prank(operator);
        vm.expectRevert(InvalidApprovalSignature.selector);
        other.payApproved(payee, big, FOOD, NONCE, deadline, sig);
        // still valid on the vault it was signed for
        _payApproved(big, FOOD, NONCE, deadline, sig);
    }
}

contract ApprovalsErc20Test is ApprovalsSuite {
    constructor() PhoenixVaultTestBase(false) {}
}

contract ApprovalsNativeTest is ApprovalsSuite {
    constructor() PhoenixVaultTestBase(true) {}
}
