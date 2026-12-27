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

export async function send(label, txPromise, evidence) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  console.log(`${label}: ${receipt.hash} (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);
  evidence?.push({ label, tx: receipt.hash, block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });
  return receipt;
}
