import { ethers } from 'ethers';
import { ZamaSDK } from '@zama-fhe/sdk';
import { createConfig } from '@zama-fhe/sdk/ethers';
import { web } from '@zama-fhe/sdk/web';
import { bscTestnet } from '@zama-fhe/sdk/chains';
import { BLINDAWARD_ADDRESS, C_USDC_MOCK, RPC_URL, EXPLORER } from './config';
import { renderReplay } from './replay';
import { renderJourney } from './journey';

const ABI = [
  'function mandateCount() view returns (uint256)',
  'function tenderCount() view returns (uint256)',
  'function getTender(uint256) view returns (uint256,address,address,bytes32,bytes32,uint64,uint64,uint64,uint8,uint256,address,bytes32)',
  'function createMandate(address,bytes32,bytes32,bytes) returns (uint256)',
  'function createTender(uint256,bytes32,bytes32,bytes32,bytes32,bytes,bytes32,uint64,uint64,uint64,uint64) returns (uint256)',
  'function submitQuote(uint256,bytes32,bytes32,bytes)',
  'function closeAndAward(uint256)',
  'function awardProgress(uint256) view returns (uint256,uint256)',
  'function cancelTender(uint256)',
  'function awardHandles(uint256) view returns (bytes32,bytes32)',
  'function finalizeWinner(uint256,uint64,bool,bytes)',
  'function submitDelivery(uint256,bytes32)',
  'function confirmAndSettle(uint256,bytes32,bytes)',
  'function grantAuditor(uint256,address)',
  'function claimAfterSilence(uint256)',
  'function refundOnNoDelivery(uint256)',
];
const TOKEN_ABI = ['function setOperator(address,uint48)'];
const STATES = ['Open', 'Awarding', 'Awarded', 'Delivered', 'Settled', 'Refunded', 'NoWinner', 'Cancelled'];

const $ = (s: string) => document.querySelector(s) as HTMLElement;
const logEl = $('#log');
function log(msg: string, err = false) {
  const line = document.createElement('div');
  if (err) line.className = 'err';
  line.textContent = msg;
  logEl.appendChild(line);
}

const deployed = BLINDAWARD_ADDRESS !== '0x0000000000000000000000000000000000000000';
if (deployed) {
  $('#contractLink').innerHTML =
    `Contract: <a href="${EXPLORER}/address/${BLINDAWARD_ADDRESS}" target="_blank" rel="noreferrer">${BLINDAWARD_ADDRESS}</a>`;
}

async function loadLive() {
  const el = $('#liveState');
  if (!deployed) {
    el.textContent = 'Contract deployment pending — this page will read live tender state from BSC testnet once deployed.';
    return;
  }
  try {
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const award = new ethers.Contract(BLINDAWARD_ADDRESS, ABI, provider);
    const [mandates, tenders] = await Promise.all([award.mandateCount(), award.tenderCount()]);
    el.innerHTML = `Contract <a href="${EXPLORER}/address/${BLINDAWARD_ADDRESS}" target="_blank" rel="noreferrer">${BLINDAWARD_ADDRESS}</a> · ${mandates} mandate(s) · ${tenders} tender(s). Encrypted values are shown as 🔒 — only ACL-granted wallets can decrypt them.`;
    const list = $('#tenderList');
    list.innerHTML = '';
    for (let i = Number(tenders) - 1; i >= 0 && i >= Number(tenders) - 10; i--) {
      const t = await award.getTender(i);
      const div = document.createElement('div');
      div.className = 'tender';
      div.innerHTML = `<b>Tender #${i}</b> · ${STATES[Number(t[8])]} · ${t[9]} quote(s) · cap 🔒 · weights 🔒<br>
        <span class="muted">owner ${t[1]} · agent ${t[2]}<br>
        quote deadline ${new Date(Number(t[6]) * 1000).toLocaleString()} · max delivery ${t[5]}d
        ${t[10] !== ethers.ZeroAddress ? `<br>winner ${t[10]} (price 🔒)` : ''}</span>`;
      list.appendChild(div);
    }
  } catch (e) {
    el.textContent = `Could not read chain state: ${(e as Error).message}`;
  }
}
loadLive();

// Judge replay: read-only rendering of the 27 Dec 2026 testnet evidence.
// No wallet, no live decryption — see replay.ts for the hardcoded data.
renderReplay($('#replayBody'), EXPLORER);
renderJourney($('#journeyBody'));

// Tabs
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
    document.querySelectorAll('.tabpage').forEach((x) => x.classList.remove('active'));
    tab.classList.add('active');
    $(`#tab-${(tab as HTMLElement).dataset.tab}`).classList.add('active');
  });
});

// Wallet + SDK
let signer: ethers.Signer | null = null;
let sdk: ZamaSDK | null = null;
let account = '';

async function connect() {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error('No injected wallet found. Install MetaMask or open in a wallet browser.');
  await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x61' }] }).catch(async () => {
    await eth.request({
      method: 'wallet_addEthereumChain',
      params: [{
        chainId: '0x61', chainName: 'BNB Smart Chain Testnet',
        nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
        rpcUrls: [RPC_URL], blockExplorerUrls: [EXPLORER],
      }],
    });
  });
  const provider = new ethers.BrowserProvider(eth);
  const network = await provider.getNetwork();
  if (network.chainId !== 97n) {
    throw new Error(`Refusing to sign: wallet is on chain ${network.chainId}, not BSC testnet (97). Switch networks and reconnect.`);
  }
  signer = await provider.getSigner();
  account = await signer.getAddress();
  sdk = new ZamaSDK(createConfig({ chains: [bscTestnet], signer, relayers: { [bscTestnet.id]: web() } }));
  ($('#connectBtn') as HTMLButtonElement).textContent = `${account.slice(0, 6)}…${account.slice(-4)}`;
  log(`Connected ${account} on BSC testnet.`);
}
$('#connectBtn').addEventListener('click', () => connect().catch((e) => log(e.message, true)));

async function ensureReady() {
  if (!deployed) throw new Error('Contract not deployed yet.');
  if (!signer || !sdk) await connect();
  // Re-check chain + account before EVERY transaction: the user may have
  // switched networks/accounts after connecting (v1 only checked at connect).
  const provider = signer!.provider as ethers.BrowserProvider;
  const network = await provider.getNetwork();
  if (network.chainId !== 97n) {
    signer = null;
    sdk = null;
    throw new Error(`Refusing to sign: wallet is on chain ${network.chainId}, not BSC testnet (97). Switch networks and reconnect.`);
  }
  const current = await signer!.getAddress();
  if (current.toLowerCase() !== account.toLowerCase()) {
    signer = null;
    sdk = null;
    throw new Error('Wallet account changed since connect. Reconnect and retry.');
  }
  return { signer: signer!, sdk: sdk!, award: new ethers.Contract(BLINDAWARD_ADDRESS, ABI, signer!) };
}

// Invalidate the session immediately if the wallet switches chain/account.
const injected = (window as any).ethereum;
if (injected?.on) {
  injected.on('chainChanged', () => { signer = null; sdk = null; log('Wallet chain changed — reconnect on BSC testnet (97) before signing.', true); });
  injected.on('accountsChanged', () => { signer = null; sdk = null; log('Wallet account changed — reconnect before signing.', true); });
}

async function encrypt(values: Array<[string, number]>) {
  const { sdk } = await ensureReady();
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: values.map(([type, value]) => ({ type, value: BigInt(value) })),
    contractAddress: BLINDAWARD_ADDRESS,
    userAddress: account,
  });
  return { handles: encryptedValues, inputProof };
}

async function run(label: string, fn: () => Promise<any>) {
  try {
    log(`${label}…`);
    const tx = await fn();
    if (tx?.wait) {
      const receipt = await tx.wait();
      log(`${label} ✓ ${EXPLORER}/tx/${receipt.hash}`);
    }
    loadLive();
  } catch (e) {
    log(`${label} failed: ${(e as Error).message}`, true);
  }
}

const formData = (id: string) => new FormData(document.querySelector(id) as HTMLFormElement);
const num = (fd: FormData, k: string) => Number(fd.get(k));

$('#tab-owner').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const fd = formData('#tab-owner');
  run('Fund mandate', async () => {
    const { signer, award } = await ensureReady();
    const token = new ethers.Contract(C_USDC_MOCK, TOKEN_ABI, signer);
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    log('Granting 1-hour operator approval…');
    await (await token.setOperator(BLINDAWARD_ADDRESS, expiry)).wait();
    const { handles, inputProof } = await encrypt([
      ['euint64', num(fd, 'budget')],
      ['euint64', num(fd, 'perTenderCap')],
    ]);
    return award.createMandate(fd.get('agent'), handles[0], handles[1], inputProof);
  });
});

$('#tab-agent').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const fd = formData('#tab-agent');
  run('Open tender', async () => {
    const { award } = await ensureReady();
    const { handles, inputProof } = await encrypt([
      ['euint64', num(fd, 'cap')],
      ['euint16', num(fd, 'wP')],
      ['euint16', num(fd, 'wQ')],
      ['euint16', num(fd, 'wS')],
    ]);
    const specHash = ethers.keccak256(ethers.toUtf8Bytes(String(fd.get('spec'))));
    // Delivery window = maxDays * 86400 (v1 hardcoded 1 day, which could refund
    // an honest winner whose quote allowed up to maxDays).
    const maxDays = num(fd, 'maxDays');
    return award.createTender(
      num(fd, 'mandateId'), handles[0], handles[1], handles[2], handles[3], inputProof,
      specHash, num(fd, 'quoteWindow'), maxDays * 86_400, 3600, maxDays,
    );
  });
});

$('#tab-vendor').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const fd = formData('#tab-vendor');
  run('Submit quote', async () => {
    const { award } = await ensureReady();
    const { handles, inputProof } = await encrypt([
      ['euint64', num(fd, 'price')],
      ['euint64', num(fd, 'days')],
    ]);
    return award.submitQuote(num(fd, 'tenderId'), handles[0], handles[1], inputProof);
  });
});

$('#deliverBtn').addEventListener('click', () => {
  const fd = formData('#tab-vendor');
  run('Submit delivery', async () => {
    const { award } = await ensureReady();
    const hash = ethers.keccak256(ethers.toUtf8Bytes(String(fd.get('delivery'))));
    return award.submitDelivery(num(fd, 'tenderId'), hash);
  });
});

$('#tab-award').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const fd = formData('#tab-award');
  const tenderId = num(fd, 'tenderId');
  run('Close & award', async () => {
    // v2 award is batched (2 quotes/tx) to stay under the FHEVM HCU cap;
    // drive batches until the tender reaches Awarded (state 2). Anyone may
    // call closeAndAward; chain/account are re-checked before each batch tx.
    for (let i = 0; i < 10; i++) {
      const { award } = await ensureReady();
      const t = await award.getTender(tenderId);
      const state = Number(t[8]);
      if (state === 2) break;
      if (state !== 0 && state !== 1) throw new Error(`Tender state ${STATES[state]} cannot be awarded.`);
      const receipt = await (await award.closeAndAward(tenderId)).wait();
      const [processed, total] = await award.awardProgress(tenderId);
      log(`Award batch ${processed}/${total} quotes scored ✓ ${EXPLORER}/tx/${receipt.hash}`);
    }
    const { sdk, award } = await ensureReady();
    const [idxHandle, hasHandle] = await award.awardHandles(tenderId);
    const pub = await sdk.decryption.decryptPublicValues([idxHandle, hasHandle]);
    const idx = Number((pub.clearValues as any)[idxHandle].value ?? (pub.clearValues as any)[idxHandle]);
    const has = Boolean((pub.clearValues as any)[hasHandle].value ?? (pub.clearValues as any)[hasHandle]);
    log(`Winner index ${idx}, hasWinner ${has} (only these two values were decrypted).`);
    return award.finalizeWinner(tenderId, idx, has, pub.decryptionProof);
  });
});

$('#settleBtn').addEventListener('click', () => {
  const fd = formData('#tab-award');
  run('Confirm & settle', async () => {
    const { award } = await ensureReady();
    const { handles, inputProof } = await encrypt([['euint64', num(fd, 'rating')]]);
    return award.confirmAndSettle(num(fd, 'tenderId'), handles[0], inputProof);
  });
});

// Manage tab: grantAuditor / claimAfterSilence / refundOnNoDelivery /
// cancelTender. Live actions only with a connected BSC-testnet wallet —
// ensureReady() starts the connect flow (chain guard 97) when there is none.
// The pre-checks below mirror contracts/BlindAward.sol so users get a
// readable reason instead of a bare revert; the contract re-checks on-chain.
async function manageContext() {
  const fd = formData('#tab-manage');
  const tenderId = num(fd, 'tenderId');
  if (!Number.isInteger(tenderId) || tenderId < 0) throw new Error('Enter a valid tender ID (0 or higher).');
  const { signer, award } = await ensureReady();
  const t = await award.getTender(tenderId);
  const latest = await signer.provider!.getBlock('latest');
  return {
    fd,
    tenderId,
    award,
    owner: String(t[1]),
    quoteDeadline: Number(t[6]),
    deliveryDeadline: Number(t[7]),
    state: Number(t[8]),
    winner: String(t[10]),
    chainNow: latest ? latest.timestamp : Math.floor(Date.now() / 1000),
  };
}
$('#tab-manage').addEventListener('submit', (ev) => ev.preventDefault());
const isMe = (addr: string) => addr.toLowerCase() === account.toLowerCase();
const fmtTime = (unix: number) => new Date(unix * 1000).toLocaleString();

$('#grantAuditorBtn').addEventListener('click', () => {
  run('Grant auditor', async () => {
    const { fd, tenderId, award, owner, winner } = await manageContext();
    const auditor = String(fd.get('auditor') ?? '').trim();
    if (!ethers.isAddress(auditor) || auditor === ethers.ZeroAddress) {
      throw new Error('Enter a valid non-zero auditor address.');
    }
    if (!isMe(owner)) throw new Error(`Only the tender owner (${owner}) can grant auditor access.`);
    const includesPrice = winner !== ethers.ZeroAddress;
    const ok = window.confirm(
      `Grant auditor ${auditor} decrypt access to tender #${tenderId}'s cap and weights` +
        `${includesPrice ? ' and winning price' : ' (winning price NOT included — winner not finalized yet)'}?\n\n` +
        'This ACL grant is IRREVERSIBLE and cannot be revoked.',
    );
    if (!ok) throw new Error('Grant cancelled — nothing sent.');
    return award.grantAuditor(tenderId, auditor);
  });
});

$('#claimBtn').addEventListener('click', () => {
  run('Claim after silence', async () => {
    const { tenderId, award, state, winner } = await manageContext();
    if (winner === ethers.ZeroAddress || !isMe(winner)) {
      throw new Error('Only the finalized winner can claim after owner silence.');
    }
    if (state !== 3) {
      throw new Error(`Tender is ${STATES[state]}, not Delivered — claim requires a submitted delivery.`);
    }
    // deliveredAt + disputeWindow are not exposed by getTender, so the timing
    // condition is enforced on-chain: claiming too early reverts
    // DeadlineNotReached without changing state.
    log('Claiming — succeeds only if the dispute window since delivery has passed.');
    return award.claimAfterSilence(tenderId);
  });
});

$('#refundBtn').addEventListener('click', () => {
  run('Refund on no delivery', async () => {
    const { tenderId, award, owner, state, deliveryDeadline, chainNow } = await manageContext();
    if (!isMe(owner)) throw new Error(`Only the tender owner (${owner}) can refund on no delivery.`);
    if (state !== 2) {
      throw new Error(`Tender is ${STATES[state]}, not Awarded — refund on no delivery requires Awarded.`);
    }
    if (chainNow <= deliveryDeadline) {
      throw new Error(`Delivery deadline ${fmtTime(deliveryDeadline)} has not passed yet.`);
    }
    return award.refundOnNoDelivery(tenderId);
  });
});

$('#cancelBtn').addEventListener('click', () => {
  run('Cancel tender', async () => {
    const { tenderId, award, owner, state, quoteDeadline, chainNow } = await manageContext();
    if (!isMe(owner)) throw new Error(`Only the tender owner (${owner}) can cancel the tender.`);
    if (state !== 0 && state !== 1) {
      throw new Error(`Tender is ${STATES[state]} — cancel requires Open or Awarding.`);
    }
    const cancellableAt = quoteDeadline + 86_400; // CANCEL_GRACE = 1 day
    if (chainNow <= cancellableAt) {
      throw new Error(
        `Cancel opens after quote deadline + 1-day grace (${fmtTime(cancellableAt)}), ` +
          'so anyone can drive the award batches first.',
      );
    }
    return award.cancelTender(tenderId);
  });
});
