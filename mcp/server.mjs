#!/usr/bin/env node
// BlindAward MCP server — lets an AI agent operate confidential tenders on BSC testnet.
//
// The agent key is loaded from a file OUTSIDE the repo (BLINDAWARD_WALLETS,
// default ~/.private/bnb-privacy-zama/wallets.json) and the role from
// BLINDAWARD_ROLE (default "agent"). The server refuses to sign on any chain
// other than BSC testnet (97). Encrypted inputs are produced with the Zama SDK.
// Honest limit: plaintext cap/weights/price/rating pass through the MCP tool
// arguments, so the host LLM and its logs see them — the agent necessarily
// knows the values it encrypts. What stays hidden on-chain is everyone else's
// values (owner limits, other vendors' quotes, scores, reputation).
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ethers } from 'ethers';
import { connect, loadWallet, sdkFor, encrypt, artifact } from '../scripts/lib.mjs';

const deployment = JSON.parse(readFileSync(new URL('../deployment.json', import.meta.url), 'utf8'));
const AWARD = deployment.blindAward;
const ROLE = process.env.BLINDAWARD_ROLE ?? 'agent';

const provider = await connect();
const signer = loadWallet(provider, ROLE);
const sdk = sdkFor(signer);
const { abi } = artifact('BlindAward');
const award = new ethers.Contract(AWARD, abi, signer);

const server = new McpServer({ name: 'blindaward', version: '0.1.0' });
const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

server.tool(
  'blindaward_status',
  'Read public BlindAward state: counts, and a tender\'s public fields (never encrypted values).',
  { tenderId: z.number().int().nonnegative().optional() },
  async ({ tenderId }) => {
    const out = {
      chainId: 97,
      contract: AWARD,
      role: ROLE,
      address: signer.address,
      mandates: String(await award.mandateCount()),
      tenders: String(await award.tenderCount()),
    };
    if (tenderId !== undefined) {
      const t = await award.getTender(tenderId);
      const [processed, total] = await award.awardProgress(tenderId);
      const STATES = ['Open', 'Awarding', 'Awarded', 'Delivered', 'Settled', 'Refunded', 'NoWinner', 'Cancelled'];
      out.tender = {
        mandateId: String(t.mandateId),
        owner: t.owner,
        agent: t.agent,
        specHash: t.specHash,
        maxDeliveryDays: String(t.maxDeliveryDays),
        quoteDeadline: String(t.quoteDeadline),
        state: Number(t.state),
        stateName: STATES[Number(t.state)],
        quoteCount: String(t.quoteCount),
        awardProcessed: String(processed),
        awardTotal: String(total),
        winner: t.winner,
      };
    }
    return text(out);
  },
);

server.tool(
  'blindaward_create_tender',
  'Agent opens a tender under its encrypted mandate. Cap and preference weights are encrypted; the contract clamps the cap to the owner\'s encrypted limits.',
  {
    mandateId: z.number().int().nonnegative(),
    capUnits: z.number().int().positive(),
    weightPrice: z.number().int().min(0).max(100),
    weightQuality: z.number().int().min(0).max(100),
    weightSpeed: z.number().int().min(0).max(100),
    spec: z.string().min(1),
    quoteWindowSeconds: z.number().int().positive().default(3600),
    maxDeliveryDays: z.number().int().positive().default(30),
  },
  async (a) => {
    const { handles, inputProof } = await encrypt(sdk, AWARD, signer.address, [
      ['euint64', a.capUnits],
      ['euint16', a.weightPrice],
      ['euint16', a.weightQuality],
      ['euint16', a.weightSpeed],
    ]);
    const specHash = ethers.keccak256(ethers.toUtf8Bytes(a.spec));
    // Delivery window matches the quoted max delivery days (v1 hardcoded 1 day,
    // which could refund an honest winner quoting up to maxDeliveryDays).
    const deliveryWindowSeconds = a.maxDeliveryDays * 86_400;
    const tx = await award.createTender(
      a.mandateId, handles[0], handles[1], handles[2], handles[3], inputProof,
      specHash, a.quoteWindowSeconds, deliveryWindowSeconds, 3600, a.maxDeliveryDays,
    );
    const receipt = await tx.wait();
    return text({ tenderId: String((await award.tenderCount()) - 1n), tx: receipt.hash });
  },
);

server.tool(
  'blindaward_submit_quote',
  'Vendor submits an encrypted quote (price in whole cUSDC units + delivery days).',
  {
    tenderId: z.number().int().nonnegative(),
    priceUnits: z.number().int().positive(),
    deliveryDays: z.number().int().positive(),
  },
  async (a) => {
    const { handles, inputProof } = await encrypt(sdk, AWARD, signer.address, [
      ['euint64', a.priceUnits],
      ['euint64', a.deliveryDays],
    ]);
    const tx = await award.submitQuote(a.tenderId, handles[0], handles[1], inputProof);
    const receipt = await tx.wait();
    return text({ tenderId: a.tenderId, tx: receipt.hash });
  },
);

server.tool(
  'blindaward_close_and_award',
  'After the quote deadline: drive the batched homomorphic award (2 quotes per tx, permissionless) until Awarded, public-decrypt only the winner index + hasWinner, and finalize on-chain with the KMS proof.',
  { tenderId: z.number().int().nonnegative() },
  async ({ tenderId }) => {
    const batchTxs = [];
    for (let i = 0; i < 10; i++) {
      const t = await award.getTender(tenderId);
      const state = Number(t.state);
      if (state === 2) break; // Awarded
      if (state !== 0 && state !== 1) throw new Error(`tender state ${state} cannot be awarded`);
      const receipt = await (await award.closeAndAward(tenderId)).wait();
      batchTxs.push(receipt.hash);
    }
    const [idxHandle, hasHandle] = await award.awardHandles(tenderId);
    const pub = await sdk.decryption.decryptPublicValues([idxHandle, hasHandle]);
    const idx = Number(pub.clearValues[idxHandle].value ?? pub.clearValues[idxHandle]);
    const has = Boolean(pub.clearValues[hasHandle].value ?? pub.clearValues[hasHandle]);
    const fin = await award.finalizeWinner(tenderId, idx, has, pub.decryptionProof);
    const finReceipt = await fin.wait();
    const t = await award.getTender(tenderId);
    return text({
      tenderId,
      batchTxs,
      finalizeTx: finReceipt.hash,
      hasWinner: has,
      winnerIndex: idx,
      winner: t.winner,
    });
  },
);

server.tool(
  'blindaward_confirm_delivery',
  'Owner confirms delivery with an encrypted quality rating (0-100); settlement pays the encrypted winning price and updates encrypted reputation.',
  {
    tenderId: z.number().int().nonnegative(),
    rating: z.number().int().min(0).max(100),
  },
  async (a) => {
    const { handles, inputProof } = await encrypt(sdk, AWARD, signer.address, [['euint64', a.rating]]);
    const tx = await award.confirmAndSettle(a.tenderId, handles[0], inputProof);
    const receipt = await tx.wait();
    return text({ tenderId: a.tenderId, tx: receipt.hash });
  },
);

await server.connect(new StdioServerTransport());
