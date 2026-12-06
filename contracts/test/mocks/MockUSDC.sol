// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Fee-less ERC-20 whose decimals are chosen by the test (from env).
contract MockUSDC is ERC20 {
    uint8 private immutable _decimals;

    constructor(uint8 decimals_) ERC20("Mock USDC", "mUSDC") {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice Token whose transfer() can be switched to return false or revert.
contract MockBadToken is MockUSDC {
    enum Mode { Normal, ReturnFalse, Revert }

    Mode public mode;

    constructor(uint8 decimals_) MockUSDC(decimals_) {}

    function setMode(Mode m) external {
        mode = m;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (mode == Mode.ReturnFalse) return false;
        if (mode == Mode.Revert) revert("transfer disabled");
        return super.transfer(to, value);
    }
}

interface IMoveHook {
    function onTokenMove() external;
}

/// @notice Token that calls back into a hook whenever tokens leave an account
///         (mid-transfer), used to observe vault state during the payout.
contract MockHookToken is MockUSDC {
    address public hook;

    constructor(uint8 decimals_) MockUSDC(decimals_) {}

    function setHook(address h) external {
        hook = h;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (hook != address(0) && from != address(0)) IMoveHook(hook).onTokenMove();
    }
}
