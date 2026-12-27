// Judge replay data — hardcoded from e2e-evidence.json (v2, 27 Dec 2026,
// BSC testnet chain 97). This is a READ-ONLY replay of decrypt attempts that
// were actually made during that run; nothing is decrypted in the browser.
//
// Status taxonomy (kept deliberately distinct):
//   proven-decrypt  — this role really decrypted the value in the e2e run
//   proven-denied   — this role really attempted decryption and was rejected
//   plaintext       — the role knows the value because it encrypted it
//                     (knowledge, NOT a decryption of on-chain ciphertext)
//   public          — publicly decryptable by design (winnerIndex/hasWinner)
//   not-attempted   — no decrypt attempt in the evidence; ACL state per the
//                     contract / "Who can decrypt what" table. This is NOT
//                     proof of denial, and is never labelled as such.
//
// Every tx hash below is copied verbatim from e2e-evidence.json
// (scenarios.threeQuote / scenarios.eightQuote / setupEvidence).

export type ReplayStatus =
  | 'proven-decrypt'
  | 'proven-denied'
  | 'plaintext'
  | 'public'
  | 'not-attempted';

export interface ReplayRow {
  status: ReplayStatus;
  claim: string;
  tx?: string;
  txLabel?: string;
}

export interface ReplayRole {
  id: string;
  label: string;
  blurb: string;
  rows: ReplayRow[];
}

// 3-quote tender #0 txs (primary scenario; the one with the auditor grant).
const TX = {
  createMandate: '0x9b91ef0409ea7f6f65698b13a0653417a968311552a0d9695317960705aa9b40',
  createTender: '0x01ef8f510ad8cb46bc8c672529529a52bdca3564f15326eddb49bc36fa7c741f',
  quoteVendorA: '0x020cb43a7040f190344e7580a5d84274d8ecd0c8f19a029c5c7d139190ca3a1e',
  quoteVendorB: '0x6b61cfee391e91da8d27f196d1fbcb0ed7fcfa69a03aa9629ac1cb11607e5813',
  quoteVendorC: '0x20c1e65bd815126aa64404fa65a81054c62806a177093d9ac6a18690fd9e67d4',
  awardBatch2Stranger: '0x8d418ded81bb6b98206357deb2c6bb9e93a7086c567214bff76bd37ae14f8427',
  finalizeWinner: '0xf7016eef2acb409b21958efa696365cbada6e9738df8082a846803fa40e582d7',
  confirmAndSettle: '0xc3e988dd6c0ddde2ac2e9d9fb2905d8602b3b617acc55f7131f5b8e0bcd96187',
  grantAuditor: '0x2d3cf6a903db2cde5b8872442ed2c947a407e0e5a99d75a9f5294d058f41b214',
  // 8-quote tender #1 corroboration.
  finalizeWinner8: '0xfcef279dad0e684d5d403484193480d4e82075f7596a5a5d9a9e467367520e1d',
  confirmAndSettle8: '0x24f4519188ac9fb6a16e555fa61f4b669152fbd3e608492d0a9c7d03c5eee66a',
} as const;

export const REPLAY_ROLES: ReplayRole[] = [
  {
    id: 'owner',
    label: 'Owner',
    blurb:
      'Funded the mandate and confirmed delivery. Even the owner was rejected when trying to decrypt a losing quote.',
    rows: [
      {
        status: 'proven-decrypt',
        claim: 'Mandate remaining after settlement = 4100 (whole mock units) — decrypted by the owner.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
      {
        status: 'proven-denied',
        claim:
          'Losing quote (vendorA, index 0) price — owner attempted decryption and was DENIED (ownerCanDecryptLosingQuote = false). Repeated on the 8-quote tender with the same result.',
        tx: TX.quoteVendorA,
        txLabel: 'vendorA quote',
      },
      {
        status: 'plaintext',
        claim:
          'Mandate budget / per-tender cap and the quality rating 90 — known because the owner encrypted them, not decrypted from chain. Their values are not recorded in the evidence checks.',
        tx: TX.createMandate,
        txLabel: 'createMandate',
      },
      {
        status: 'public',
        claim: 'winnerIndex = 1, hasWinner = true — publicly decrypted at finalize.',
        tx: TX.finalizeWinner,
        txLabel: 'finalizeWinner',
      },
      {
        status: 'not-attempted',
        claim:
          'Tender cap and winning price — ACL granted to the owner (cap at creation, winning price at finalize), but no owner decryption of either was attempted in the evidence.',
        tx: TX.createTender,
        txLabel: 'createTender',
      },
      {
        status: 'not-attempted',
        claim:
          'Preference weights, winner reputation (60) and settlement amount (900 mock units) — no ACL for the owner; not attempted in the evidence. Those values were proven by other roles (see Winner).',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
    ],
  },
  {
    id: 'agent',
    label: 'Agent',
    blurb:
      'Opened the tender. Everything the agent "knows" below is plaintext it encrypted itself — it decrypted nothing in this run.',
    rows: [
      {
        status: 'plaintext',
        claim:
          'Preference weights price/quality/speed = 10 / 10 / 80 and the requested cap — known because the agent encrypted them, not decrypted from chain. The requested-cap value is not recorded in the evidence checks.',
        tx: TX.createTender,
        txLabel: 'createTender',
      },
      {
        status: 'public',
        claim: 'winnerIndex = 1, hasWinner = true — publicly decrypted at finalize.',
        tx: TX.finalizeWinner,
        txLabel: 'finalizeWinner',
      },
      {
        status: 'not-attempted',
        claim:
          'Effective cap — no ACL for the agent and no decrypt attempted. The effective cap can be clamped below the requested cap by the owner\u2019s encrypted limits; in this run it was later proven to be 1000 via the auditor grant (see Auditor), not via the agent.',
        tx: TX.grantAuditor,
        txLabel: 'grantAuditor',
      },
      {
        status: 'not-attempted',
        claim:
          'All quotes, mandate remaining (4100), winner reputation (60) and settlement amount (900 mock units) — no ACL for the agent; not attempted in the evidence.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
    ],
  },
  {
    id: 'winner',
    label: 'Vendor (winner)',
    blurb:
      'vendorB, quote index 1. The winner proved its own reputation and its own settlement — and nothing about anyone else.',
    rows: [
      {
        status: 'proven-decrypt',
        claim: 'Own reputation after settlement = 60 — decrypted by the winner.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
      {
        status: 'proven-decrypt',
        claim:
          'Own confidential-token balance delta = 900,000,000 base units (900 mock units, cUSDCMock — no monetary value) — read by the winner from its own balance around settlement.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
      {
        status: 'plaintext',
        claim:
          'Own quote price 900 / delivery 5 days — known because the winner encrypted it, not decrypted from chain. (This is also the winning price; the winner keeps ACL on its own quote.)',
        tx: TX.quoteVendorB,
        txLabel: 'vendorB quote',
      },
      {
        status: 'public',
        claim: 'winnerIndex = 1, hasWinner = true — publicly decrypted at finalize.',
        tx: TX.finalizeWinner,
        txLabel: 'finalizeWinner',
      },
      {
        status: 'not-attempted',
        claim:
          'Cap, weights, losing quotes and mandate remaining (4100) — no ACL for the winner; not attempted in the evidence.',
        tx: TX.createTender,
        txLabel: 'createTender',
      },
    ],
  },
  {
    id: 'loser',
    label: 'Vendor (loser)',
    blurb:
      'vendorA, quote index 0 (vendorC at index 2 also lost). A loser learns that it lost — the evidence shows no access to the winning terms.',
    rows: [
      {
        status: 'plaintext',
        claim:
          'Own quote price 800 / delivery 10 days — known because vendorA encrypted it, not decrypted from chain.',
        tx: TX.quoteVendorA,
        txLabel: 'vendorA quote',
      },
      {
        status: 'public',
        claim:
          'winnerIndex = 1, hasWinner = true — publicly decrypted at finalize, so a loser can see it did not win.',
        tx: TX.finalizeWinner,
        txLabel: 'finalizeWinner',
      },
      {
        status: 'not-attempted',
        claim:
          'Winning price (900), cap (1000), weights (10/10/80), mandate remaining (4100), winner reputation (60) and settlement amount — no ACL for a losing vendor; no decrypt attempted in the evidence. Values shown were proven by other roles.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
      {
        status: 'not-attempted',
        claim:
          'Own reputation — ACL exists for the vendor itself, but no decryption was attempted and no value is recorded in the evidence.',
        tx: TX.quoteVendorA,
        txLabel: 'vendorA quote',
      },
    ],
  },
  {
    id: 'auditor',
    label: 'Auditor',
    blurb:
      'Selective disclosure, proven both ways: denied before the owner\u2019s grant, able to decrypt the cap after it. The grant is irreversible.',
    rows: [
      {
        status: 'proven-denied',
        claim:
          'Tender cap BEFORE grant — auditor attempted decryption and was DENIED (auditorDecryptCapBeforeGrant = false).',
        tx: TX.createTender,
        txLabel: 'createTender',
      },
      {
        status: 'proven-decrypt',
        claim: 'Tender cap AFTER owner grant = 1000 (whole mock units) — decrypted by the auditor.',
        tx: TX.grantAuditor,
        txLabel: 'grantAuditor',
      },
      {
        status: 'public',
        claim: 'winnerIndex = 1, hasWinner = true — publicly decrypted at finalize.',
        tx: TX.finalizeWinner,
        txLabel: 'finalizeWinner',
      },
      {
        status: 'not-attempted',
        claim:
          'Weights and winning price — the same grantAuditor call also granted ACL on both (winner was already finalized), but no auditor decryption of either was attempted in the evidence.',
        tx: TX.grantAuditor,
        txLabel: 'grantAuditor',
      },
      {
        status: 'not-attempted',
        claim:
          'Losing quotes, mandate remaining (4100) and winner reputation (60) — the grant does not cover them; no ACL, not attempted in the evidence.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
    ],
  },
  {
    id: 'stranger',
    label: 'Stranger',
    blurb:
      'No role in the tender. A stranger could drive an award batch (permissionless) and read the public result — nothing encrypted was shown to it.',
    rows: [
      {
        status: 'public',
        claim:
          'winnerIndex = 1, hasWinner = true — the only values publicly decrypted, readable by anyone.',
        tx: TX.finalizeWinner,
        txLabel: 'finalizeWinner',
      },
      {
        status: 'proven-denied',
        claim:
          'Tender cap with no ACL — the auditor wallet\u2019s pre-grant attempt (a wallet with no grant at that point) was DENIED. No separate pure-stranger decrypt attempt is recorded.',
        tx: TX.createTender,
        txLabel: 'createTender',
      },
      {
        status: 'not-attempted',
        claim:
          'Cap, weights, all quotes, scores, mandate remaining, reputation and settlement amount — no ACL for a stranger; not attempted in the evidence beyond the pre-grant cap attempt above.',
        tx: TX.confirmAndSettle,
        txLabel: 'confirmAndSettle',
      },
      {
        status: 'public',
        claim:
          'Award batch 2 of tender #0 was driven by the auditor/stranger wallet — closeAndAward is permissionless; driving it reveals no encrypted value. (An action, not a decryption.)',
        tx: TX.awardBatch2Stranger,
        txLabel: 'closeAndAward batch 2',
      },
    ],
  },
];

export const REPLAY_CORROBORATION = {
  text:
    '8-quote tender #1 corroborates the same pattern: winnerIndex = 6 publicly decrypted, ' +
    'settlement 920 mock units, mandate remaining 3180, winner reputation 57, and the owner ' +
    'again denied decryption of a losing quote.',
  links: [
    { label: 'finalizeWinner (8-quote)', tx: TX.finalizeWinner8 },
    { label: 'confirmAndSettle (8-quote)', tx: TX.confirmAndSettle8 },
  ],
};

const STATUS_LABEL: Record<ReplayStatus, string> = {
  'proven-decrypt': '✓ proven decrypt',
  'proven-denied': '✗ proven denied',
  plaintext: 'plaintext knowledge',
  public: 'public',
  'not-attempted': 'not attempted / no ACL*',
};

export function renderReplay(container: HTMLElement, explorer: string) {
  const tabs = document.createElement('div');
  tabs.className = 'tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Replay role');
  const body = document.createElement('div');

  const show = (role: ReplayRole) => {
    tabs.querySelectorAll('.role-tab').forEach((b) => {
      const active = (b as HTMLElement).dataset.role === role.id;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    body.innerHTML = '';
    const blurb = document.createElement('p');
    blurb.className = 'muted';
    blurb.textContent = role.blurb;
    body.appendChild(blurb);
    const list = document.createElement('ul');
    list.className = 'replay-list';
    for (const row of role.rows) {
      const li = document.createElement('li');
      const chip = document.createElement('span');
      chip.className = `chip chip-${row.status}`;
      chip.textContent = STATUS_LABEL[row.status];
      li.appendChild(chip);
      li.appendChild(document.createTextNode(` ${row.claim} `));
      if (row.tx) {
        const a = document.createElement('a');
        a.href = `${explorer}/tx/${row.tx}`;
        a.target = '_blank';
        a.rel = 'noreferrer';
        a.textContent = `${row.txLabel ?? 'tx'} ${row.tx.slice(0, 10)}…${row.tx.slice(-4)} ↗`;
        li.appendChild(a);
      }
      list.appendChild(li);
    }
    body.appendChild(list);
  };

  for (const role of REPLAY_ROLES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'role-tab';
    btn.dataset.role = role.id;
    btn.textContent = role.label;
    btn.addEventListener('click', () => show(role));
    tabs.appendChild(btn);
  }

  const foot = document.createElement('p');
  foot.className = 'muted';
  foot.appendChild(document.createTextNode(`${REPLAY_CORROBORATION.text} `));
  REPLAY_CORROBORATION.links.forEach((link, i) => {
    if (i > 0) foot.appendChild(document.createTextNode(' · '));
    const a = document.createElement('a');
    a.href = `${explorer}/tx/${link.tx}`;
    a.target = '_blank';
    a.rel = 'noreferrer';
    a.textContent = `${link.label} ${link.tx.slice(0, 10)}…${link.tx.slice(-4)} ↗`;
    foot.appendChild(a);
  });
  foot.appendChild(
    document.createTextNode(
      ' *“Not attempted” means the evidence contains no decrypt attempt for that role/value — ' +
        'it is distinguished from “proven denied”, where an attempt was made and rejected. ' +
        'Full data: e2e-evidence.json in the repo.',
    ),
  );

  container.appendChild(tabs);
  container.appendChild(body);
  container.appendChild(foot);
  show(REPLAY_ROLES[0]);
}
