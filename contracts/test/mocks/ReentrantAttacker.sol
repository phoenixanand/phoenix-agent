// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PhoenixVaultBase} from "../../PhoenixVaultBase.sol";

/// @notice Generic attacker. It can hold any vault role (operator / owner /
///         guardian) and be an allowlisted payee. When armed, the first native
///         receipt (or token hook callback) re-enters the target with `data`.
contract ReentrantAttacker {
    address public target;
    bytes public reenterData;
    bool public armed;

    bool public reenterAttempted;
    bool public reenterSuccess;
    bytes public reenterReturn;
    uint256 public observedHourlySpent;
    uint256 public observedDailySpent;

    /// @dev Forward an arbitrary call so the attacker can act as owner/operator.
    function exec(address t, bytes calldata data, uint256 value) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = t.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    function arm(address t, bytes calldata data) external {
        target = t;
        reenterData = data;
        armed = true;
    }

    receive() external payable {
        _react();
    }

    function onTokenMove() external {
        _react();
    }

    function _react() internal {
        if (!armed) return;
        armed = false;
        reenterAttempted = true;
        (, uint128 hs) = PhoenixVaultBase(target).hourly();
        (, uint128 ds) = PhoenixVaultBase(target).daily();
        observedHourlySpent = hs;
        observedDailySpent = ds;
        (bool ok, bytes memory ret) = target.call(reenterData);
        reenterSuccess = ok;
        reenterReturn = ret;
    }
}

/// @notice Payee that rejects native currency.
contract RejectingPayee {
    receive() external payable {
        revert("no thanks");
    }
}

/// @notice ERC-1271 wallet that accepts signatures made by `signer`.
contract MockERC1271Wallet {
    bytes4 private constant MAGIC = 0x1626ba7e;
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (signature.length != 65) return 0xffffffff;
        bytes32 r = bytes32(signature[0:32]);
        bytes32 s = bytes32(signature[32:64]);
        uint8 v = uint8(signature[64]);
        address rec = ecrecover(hash, v, r, s);
        return rec != address(0) && rec == signer ? MAGIC : bytes4(0xffffffff);
    }
}
