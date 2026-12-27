// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Unmistakable disposable local simulation asset. Never native USDC.
contract LocalSimulationUSDC is ERC20 {
    constructor(address fixtureVendor) ERC20("ExitBond LOCAL SIMULATION ONLY", "TESTUSDC") {
        require(block.chainid == 31337, "LOCAL_SIMULATION_CHAIN_ONLY");
        _mint(fixtureVendor, 1_000_000 * 10 ** 6);
    }
    function decimals() public pure override returns (uint8) { return 6; }
}
