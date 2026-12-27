// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title MockConfidentialToken — LOCAL TEST STAND-IN ONLY.
/// @notice Implements the ERC-7984 surface BlindAward uses, with FHE balances, so the
///         local Hardhat FHEVM mock can exercise the full flow. On BSC testnet BlindAward
///         is wired to Zama's official cUSDCMock instead; this contract is never deployed
///         as evidence of testnet behaviour.
contract MockConfidentialToken is ZamaBscConfig {
    mapping(address => euint64) internal _balances;
    mapping(address => mapping(address => uint48)) internal _operators;

    function setOperator(address spender, uint48 until) external {
        _operators[msg.sender][spender] = until;
    }

    function isOperator(address holder, address spender) external view returns (bool) {
        return holder == spender || _operators[holder][spender] > block.timestamp;
    }

    /// @notice Test-only plaintext mint (base units).
    function mintPlain(address to, uint64 amount) external {
        euint64 bal = FHE.isInitialized(_balances[to]) ? _balances[to] : FHE.asEuint64(0);
        _balances[to] = FHE.add(bal, amount);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        return _transfer(msg.sender, to, amount);
    }

    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64) {
        require(from == msg.sender || _operators[from][msg.sender] > block.timestamp, "not operator");
        return _transfer(from, to, amount);
    }

    function _transfer(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        euint64 fromBal = FHE.isInitialized(_balances[from]) ? _balances[from] : FHE.asEuint64(0);
        transferred = FHE.select(FHE.le(amount, fromBal), amount, FHE.asEuint64(0));
        _balances[from] = FHE.sub(fromBal, transferred);
        euint64 toBal = FHE.isInitialized(_balances[to]) ? _balances[to] : FHE.asEuint64(0);
        _balances[to] = FHE.add(toBal, transferred);
        FHE.allowThis(_balances[from]);
        FHE.allow(_balances[from], from);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
        FHE.allowThis(transferred);
        FHE.allow(transferred, msg.sender);
    }
}
