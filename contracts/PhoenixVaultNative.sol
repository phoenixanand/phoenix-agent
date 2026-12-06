// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultBase} from "./PhoenixVaultBase.sol";

/// @notice Native spending vault. Amounts are in the unit the EVM reports for msg.value and balance.
/// @dev Owner is immutable. On Hedera that unit is tinybar (8 decimals), so deploy with unitScale = 1:
///      the JSON-RPC relay shows the same money as weibar (1e10 times larger), but inside the
///      contract it is always tinybar. A larger unitScale only adds a multiple-of check.
contract PhoenixVaultNative is PhoenixVaultBase {
    uint256 public immutable unitScale;

    constructor(
        address owner_,
        address operator_,
        address guardian_,
        uint256 perPaymentCeiling_,
        uint64 sessionExpiry_,
        uint256 hourlyCap_,
        uint256 dailyCap_,
        uint256 unitScale_
    ) PhoenixVaultBase(
        owner_, operator_, guardian_, perPaymentCeiling_, sessionExpiry_, hourlyCap_, dailyCap_
    ) {
        if (unitScale_ == 0) revert InvalidUnitScale();
        unitScale = unitScale_;
    }

    /// @notice Fund the vault with native currency.
    function fund() external payable {
        if (msg.value == 0) revert ZeroAmount();
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Accept direct native funding, including zero-value receipts.
    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Return the vault's native balance.
    function balance() external view returns (uint256) {
        return address(this).balance;
    }

    function _validateOutgoingAmount(uint256 amount) internal view override {
        if (amount % unitScale != 0) revert AmountNotWholeUnit();
    }

    function _isForbiddenPayee(address) internal pure override returns (bool) {
        return false;
    }

    function _send(address to, uint256 amount) internal override {
        (bool success,) = to.call{value: amount}("");
        if (!success) revert TransferFailed();
    }
}
