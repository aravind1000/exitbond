// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;
import {ExitBondEscrowV1} from "../src/ExitBondEscrowV1.sol";
interface DeployVm {
    function envAddress(string calldata) external returns(address);
    function startBroadcast() external;
    function stopBroadcast() external;
}
/// @notice Runs as a simulation unless the human operator supplies Forge --broadcast.
/// @dev Mainnet deliberately unavailable until G6 review replaces this block in a reviewed release.
contract Deploy {
    DeployVm private constant vm=DeployVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    function run() external returns(ExitBondEscrowV1 deployment) {
        require(block.chainid==84532,"MAINNET_AND_UNKNOWN_NETWORK_DEPLOYMENT_DISABLED");
        address guardian=vm.envAddress("EXITBOND_EMERGENCY_MULTISIG");
        require(guardian.code.length>0,"MULTISIG_CONTRACT_REQUIRED");
        vm.startBroadcast();
        deployment=new ExitBondEscrowV1(0x036CbD53842c5426634e7929541eC2318f3dCF7e,guardian,false);
        vm.stopBroadcast();
    }
}
