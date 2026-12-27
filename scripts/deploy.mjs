// Deploy BlindAward to BSC testnet (chain 97) wired to Zama's official cUSDCMock.
// Requires the owner testnet wallet to hold tBNB for gas. Writes deployment.json.
import { writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { connect, loadWallets, artifact, C_USDC_MOCK } from './lib.mjs';

const provider = await connect();
const wallets = loadWallets(provider);
const owner = wallets.owner;
const balance = await provider.getBalance(owner.address);
console.log(`deployer ${owner.address} balance ${ethers.formatEther(balance)} tBNB`);
if (balance === 0n) {
  console.error('No tBNB. Claim from https://www.bnbchain.org/en/testnet-faucet for the address above, then re-run.');
  process.exit(2);
}

const { abi, bytecode } = artifact('BlindAward');
const factory = new ethers.ContractFactory(abi, bytecode, owner);
const contract = await factory.deploy(C_USDC_MOCK, 6);
const receipt = await contract.deploymentTransaction().wait();
const address = await contract.getAddress();
console.log(`BlindAward deployed: ${address} tx ${receipt.hash} block ${receipt.blockNumber}`);

const deployment = {
  network: 'bscTestnet',
  chainId: 97,
  blindAward: address,
  token: C_USDC_MOCK,
  tokenDecimals: 6,
  deployer: owner.address,
  deployTx: receipt.hash,
  deployBlock: receipt.blockNumber,
  deployedAt: new Date().toISOString(),
};
writeFileSync(new URL('../deployment.json', import.meta.url), JSON.stringify(deployment, null, 2) + '\n');
console.log('wrote deployment.json');
