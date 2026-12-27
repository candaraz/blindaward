// Shared helpers for BlindAward BSC-testnet scripts.
// Testnet only: every entry point asserts chainId 97 before signing anything.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { ethers } from 'ethers';
import { ZamaSDK } from '@zama-fhe/sdk';
import { createConfig } from '@zama-fhe/sdk/ethers';
import { node } from '@zama-fhe/sdk/node';
import { bscTestnet } from '@zama-fhe/sdk/chains';

export const RPC = process.env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com';
export const C_USDC_MOCK = '0xbD875FBC6048461f703691793049Da082CeF9e78'; // official Zama registry, chain 97
export const USDC_MOCK = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC'; // underlying, mintable mock
export const UNIT = 1_000_000n;
// Zama FHEVMExecutor on BSC testnet (operator events are HCU-priced; address
// recorded in eight-quote-evidence.json from the v1 HCU investigation).
export const FHEVM_EXECUTOR = '0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08';
export const HCU_GLOBAL_CAP = 20_000_000;
export const HCU_DEPTH_CAP = 5_000_000;

function readWalletFile() {
  const path =
    process.env.BLINDAWARD_WALLETS ?? `${homedir()}/.private/bnb-privacy-zama/wallets.json`;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadWallets(provider) {
  const raw = readWalletFile();
  const wallets = {};
  for (const [role, w] of Object.entries(raw)) {
    wallets[role] = new ethers.Wallet(w.privateKey, provider);
  }
  return wallets;
}

/// Load a single role's key so long-lived processes (MCP server) never hold
/// the other roles' keys in memory.
export function loadWallet(provider, role) {
  const raw = readWalletFile();
  if (!raw[role]) throw new Error(`Unknown wallet role ${role}`);
  return new ethers.Wallet(raw[role].privateKey, provider);
}

export async function connect() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== 97n) {
    throw new Error(`Refusing to run: chainId ${network.chainId} is not BSC testnet (97)`);
  }
  return provider;
}

export function sdkFor(signer) {
  const config = createConfig({
    chains: [bscTestnet],
    signer,
    relayers: { [bscTestnet.id]: node() },
  });
  return new ZamaSDK(config);
}

export async function encrypt(sdk, contractAddress, userAddress, values) {
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: values.map(([type, value]) => ({ type, value: BigInt(value) })),
    contractAddress,
    userAddress,
  });
  return { handles: encryptedValues, inputProof };
}

export function artifact(name) {
  return JSON.parse(readFileSync(new URL(`../artifacts/contracts/${name}.sol/${name}.json`, import.meta.url), 'utf8'));
}

export const ERC20_ABI = [
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
];
export const WRAPPER_ABI = [
  'function wrap(address,uint256)',
  'function setOperator(address,uint48)',
  'function isOperator(address,address) view returns (bool)',
  'function confidentialBalanceOf(address) view returns (bytes32)',
  'function decimals() view returns (uint8)',
];

/// Load the 8 dedicated vendor wallets for the MAX_QUOTES scenario
/// (file outside the repo, same handling as wallets.json; keys never logged).
export function loadVendorsEight(provider) {
  const path =
    process.env.BLINDAWARD_VENDORS_EIGHT ?? `${homedir()}/.private/bnb-privacy-zama/vendors-eight.json`;
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return Object.keys(raw)
    .sort()
    .map((role) => new ethers.Wallet(raw[role].privateKey, provider));
}

/// HCU consumed by a mined receipt, priced from FHEVMExecutor operator events
/// with the vendored operator prices (validated: reproduces the v1 3-quote
/// closeAndAward measurement 16,641,486 global / 3,664,032 depth exactly).
export async function hcuOfReceipt(receipt) {
  // Pinned dependency; subpath is not in the package "exports", so import by
  // relative path (validated against the v1 measurement, see above).
  const { computeReceiptHCU } = await import(
    new URL(
      '../node_modules/@fhevm/hardhat-plugin-v3/_esm/internal/hcu/hcu.js',
      import.meta.url,
    ).href
  );
  const abiJson = JSON.parse(
    readFileSync(
      new URL(
        '../node_modules/@fhevm/host-contracts-cleartext/abi/CleartextFHEVMExecutor.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const executor = { address: FHEVM_EXECUTOR, abi: abiJson.abi ?? abiJson };
  const { globalHCU, maxHCUDepth } = computeReceiptHCU(executor, receipt);
  return { globalHCU, maxHCUDepth };
}

export async function send(label, txPromise, evidence) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  console.log(`${label}: ${receipt.hash} (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
  evidence?.push({ label, tx: receipt.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });
  return receipt;
}
