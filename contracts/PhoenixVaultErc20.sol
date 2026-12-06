// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultBase} from "./PhoenixVaultBase.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice ERC-20 spending vault; amounts use the token's smallest unit.
/// @dev Owner is immutable. Arc's native view is never used for accounting.
contract PhoenixVaultErc20 is PhoenixVaultBase {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;

    constructor(
        address owner_,
        address operator_,
        address guardian_,
        uint256 perPaymentCeiling_,
        uint64 sessionExpiry_,
        uint256 hourlyCap_,
        uint256 dailyCap_,
        IERC20 token_
    ) PhoenixVaultBase(
        owner_, operator_, guardian_, perPaymentCeiling_, sessionExpiry_, hourlyCap_, dailyCap_
    ) {
        if (address(token_) == address(0)) revert ZeroAddress();
        if (address(token_).code.length == 0) revert InvalidToken();
        token = token_;
    }

    /// @notice Pull approved tokens into the vault.
    function fund(uint256 amount) external nonReentrant {
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    /// @notice Return only the ERC-20 balance.
    function balance() external view returns (uint256) {
        return token.balanceOf(address(this));
    }

    receive() external payable {
        revert NativeNotAccepted();
    }

    fallback() external payable {
        revert NativeNotAccepted();
    }

    function _validateOutgoingAmount(uint256) internal pure override {}

    function _isForbiddenPayee(address payee) internal view override returns (bool) {
        return payee == address(token);
    }

    function _send(address to, uint256 amount) internal override {
        token.safeTransfer(to, amount);
    }
}
