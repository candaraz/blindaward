// Guided judge journey — an interactive, wallet-free walkthrough of the real
// v2 testnet run (27 Dec 2026, BSC testnet chain 97). Every number below is
// from e2e-evidence.json / scenarios-evidence.json in this repo; the panels
// are a labelled replay of those transactions, NOT live decryption and NOT
// a simulation presented as chain state. The weight explorer replays the
// two real weight-flip tenders (#3 speed-dominant, #4 price-dominant).

interface Step {
  id: string;
  kicker: string;
  title: string;
  body: string;
  visual: string;
  proof: string;
}

const STEPS: Step[] = [
  {
    id: 'mandate',
    kicker: 'Step 1 · Owner',
    title: 'A budget the agent cannot exceed — or read',
    body: 'The owner escrows an encrypted mandate: budget 5,000 and a per-tender cap of 1,000 mock units. The AI agent can spend inside those limits, but the limits themselves stay ciphertext on-chain.',
    visual: `
      <div class="j-card j-owner"><span class="j-role">Owner</span>
        <div class="j-sealed"><span>Budget</span><strong>🔒 5,000</strong></div>
        <div class="j-sealed"><span>Per-tender cap</span><strong>🔒 1,000</strong></div>
      </div>
      <div class="j-arrow" aria-hidden="true">→</div>
      <div class="j-card j-agent"><span class="j-role">AI agent</span>
        <p>Bounded by the mandate.<br/>Cannot read the cap.</p>
      </div>`,
    proof: 'Real tx: createMandate on tender #0 · amounts are cUSDCMock mock units, no monetary value.',
  },
  {
    id: 'tender',
    kicker: 'Step 2 · Agent',
    title: 'Preferences nobody can game',
    body: 'The agent opens a tender with an encrypted cap and encrypted weights — price 10, quality 10, speed 80. Vendors cannot read the scoring formula, so they cannot quote to the formula.',
    visual: `
      <div class="j-weights">
        <div class="j-weight"><span>Price</span><div class="j-bar"><i style="--w:10%"></i></div><strong>🔒 10</strong></div>
        <div class="j-weight"><span>Quality</span><div class="j-bar"><i style="--w:10%"></i></div><strong>🔒 10</strong></div>
        <div class="j-weight"><span>Speed</span><div class="j-bar"><i style="--w:80%"></i></div><strong>🔒 80</strong></div>
      </div>`,
    proof: 'Weights are encrypted on-chain. Honest limit: the agent knows the plaintexts it encrypted.',
  },
  {
    id: 'quotes',
    kicker: 'Step 3 · Vendors',
    title: 'Three sealed quotes. One is over the cap.',
    body: 'Vendors quote price and delivery days under encryption. Nobody — not the owner, not rivals — can read a losing quote. The 1,200 quote exceeds the secret 1,000 cap and can never win.',
    visual: `
      <div class="j-quotes">
        <div class="j-quote"><span>Vendor A</span><strong>🔒 800</strong><small>10 days</small></div>
        <div class="j-quote j-quote-win"><span>Vendor B</span><strong>🔒 900</strong><small>5 days</small></div>
        <div class="j-quote j-quote-over"><span>Vendor C</span><strong>🔒 1,200</strong><small>over cap</small></div>
      </div>`,
    proof: 'Quote values shown here are the known inputs of the testnet run; on-chain they are ciphertext.',
  },
  {
    id: 'award',
    kicker: 'Step 4 · Contract',
    title: 'Scored under encryption, two quotes per batch',
    body: 'The contract scores price, reputation and speed homomorphically. Awarding is batched — two quotes per transaction — so even an 8-quote tender stays far under the FHEVM compute cap. Only the winner index is ever decrypted.',
    visual: `
      <div class="j-batches">
        <div class="j-batch"><span>Batch 1</span><div class="j-bar"><i style="--w:25%"></i></div><small>2 / 8 quotes · ≈5.05M HCU</small></div>
        <div class="j-batch"><span>Batch 2</span><div class="j-bar"><i style="--w:50%"></i></div><small>4 / 8 quotes</small></div>
        <div class="j-batch"><span>Batch 3</span><div class="j-bar"><i style="--w:75%"></i></div><small>6 / 8 quotes</small></div>
        <div class="j-batch"><span>Batch 4</span><div class="j-bar"><i style="--w:100%"></i></div><small>8 / 8 quotes · cap 20M HCU</small></div>
      </div>`,
    proof: '8-quote tender #1 awarded in 4 real batches; v1 reverted here — the failure and fix are both on-chain.',
  },
  {
    id: 'winner',
    kicker: 'Step 5 · Reveal',
    title: 'The best value wins — not the cheapest',
    body: 'Vendor B wins at 900 in 5 days, beating the cheaper, slower 800 quote, because speed was what the owner secretly valued. The public learns exactly two values: winner index 1, and that a winner exists.',
    visual: `
      <div class="j-reveal">
        <div class="j-reveal-main"><span>Publicly decrypted</span><strong>winnerIndex = 1</strong><strong>hasWinner = true</strong></div>
        <div class="j-reveal-sealed"><span>Still sealed</span><p>🔒 cap · weights · scores<br/>🔒 losing quotes · reputation</p></div>
      </div>`,
    proof: 'Finalized with a KMS decryption proof via FHE.checkSignatures.',
  },
  {
    id: 'settle',
    kicker: 'Step 6 · Settlement',
    title: 'Paid in confidential tokens. Reputation compounds.',
    body: 'Delivery confirmed, the winner is paid exactly 900 mock units in ERC-7984 confidential tokens, the unused 100 of cap returns to the mandate, and the winner’s encrypted reputation rises 50 → 60. An auditor sees nothing until the owner grants access — then only the cap, weights and winning price.',
    visual: `
      <div class="j-settle">
        <div><span>Winner paid</span><strong>🔒 900</strong></div>
        <div><span>Mandate remaining</span><strong>🔒 4,100</strong></div>
        <div><span>Reputation</span><strong>🔒 50 → 60</strong></div>
        <div><span>Auditor</span><strong>denied → granted</strong></div>
      </div>`,
    proof: 'Settlement token is cUSDCMock, Zama’s official BSC-testnet mock — no monetary value. Mainnet would use a production ERC-7984 token.',
  },
];

export function renderJourney(root: HTMLElement) {
  let idx = 0;
  let timer: number | undefined;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  root.innerHTML = `
    <div class="journey" role="region" aria-label="Guided walkthrough of the real testnet run">
      <div class="journey-head">
        <div>
          <p class="journey-eyebrow">Guided tour · no wallet needed</p>
          <h2>Watch a confidential award, step by step</h2>
          <p class="muted">A replay of the real v2 run on BSC testnet (27 Dec 2026). Panels are labelled
          replay — nothing is decrypted in your browser. Live actions are in “Act on testnet” below.</p>
        </div>
        <button class="btn primary" id="journeyPlay" type="button">▶ Play tour</button>
      </div>
      <div class="journey-progress" role="tablist" aria-label="Tour steps">
        ${STEPS.map((s, i) => `<button class="journey-dot" role="tab" data-step="${i}" aria-selected="${i === 0}"><span>${i + 1}</span>${s.id}</button>`).join('')}
      </div>
      <div class="journey-stage" id="journeyStage" aria-live="polite"></div>
      <div class="journey-nav">
        <button class="btn" id="journeyPrev" type="button">← Back</button>
        <span class="muted" id="journeyCount"></span>
        <button class="btn" id="journeyNext" type="button">Next →</button>
      </div>
      <div class="journey-flip">
        <h3>Same quotes. Different secret weights. Different winner.</h3>
        <p class="muted">Two real tenders, identical quotes — 100 in 10 days vs 900 in 5 days.
        Flip the owner’s encrypted weights and the winner flips, without any quote ever being opened.</p>
        <div class="flip-toggle" role="group" aria-label="Weight preset">
          <button class="btn primary" data-flip="speed" type="button">Speed matters most · 10/10/80</button>
          <button class="btn" data-flip="price" type="button">Price matters most · 80/10/10</button>
        </div>
        <div class="j-quotes" id="flipQuotes"></div>
        <p class="journey-proof" id="flipProof"></p>
      </div>
    </div>`;

  const stage = root.querySelector('#journeyStage') as HTMLElement;
  const count = root.querySelector('#journeyCount') as HTMLElement;
  const playBtn = root.querySelector('#journeyPlay') as HTMLButtonElement;

  function show(i: number) {
    idx = Math.max(0, Math.min(STEPS.length - 1, i));
    const s = STEPS[idx];
    stage.classList.remove('journey-enter');
    // Restart the enter animation on every step change.
    void stage.offsetWidth;
    stage.innerHTML = `
      <div class="journey-copy">
        <p class="journey-kicker">${s.kicker}</p>
        <h3>${s.title}</h3>
        <p>${s.body}</p>
        <p class="journey-proof">${s.proof}</p>
      </div>
      <div class="journey-visual">${s.visual}</div>`;
    stage.classList.add('journey-enter');
    count.textContent = `Step ${idx + 1} of ${STEPS.length}`;
    root.querySelectorAll('.journey-dot').forEach((d, di) => {
      d.classList.toggle('active', di === idx);
      d.setAttribute('aria-selected', String(di === idx));
    });
    (root.querySelector('#journeyPrev') as HTMLButtonElement).disabled = idx === 0;
    (root.querySelector('#journeyNext') as HTMLButtonElement).disabled = idx === STEPS.length - 1;
  }

  function stop() {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
    playBtn.textContent = '▶ Play tour';
  }
  function play() {
    if (timer !== undefined) { stop(); return; }
    if (idx === STEPS.length - 1) show(0);
    playBtn.textContent = '⏸ Pause';
    timer = window.setInterval(() => {
      if (idx >= STEPS.length - 1) { stop(); return; }
      show(idx + 1);
    }, reduced ? 6000 : 4200);
  }

  playBtn.addEventListener('click', play);
  root.querySelector('#journeyPrev')!.addEventListener('click', () => { stop(); show(idx - 1); });
  root.querySelector('#journeyNext')!.addEventListener('click', () => { stop(); show(idx + 1); });
  root.querySelectorAll('.journey-dot').forEach((d) =>
    d.addEventListener('click', () => { stop(); show(Number((d as HTMLElement).dataset.step)); }),
  );

  const flipQuotes = root.querySelector('#flipQuotes') as HTMLElement;
  const flipProof = root.querySelector('#flipProof') as HTMLElement;
  function flip(mode: 'speed' | 'price') {
    const speedWins = mode === 'speed';
    flipQuotes.innerHTML = `
      <div class="j-quote ${speedWins ? '' : 'j-quote-win'}"><span>Vendor X</span><strong>🔒 100</strong><small>10 days ${speedWins ? '' : '· winner'}</small></div>
      <div class="j-quote ${speedWins ? 'j-quote-win' : ''}"><span>Vendor Y</span><strong>🔒 900</strong><small>5 days ${speedWins ? '· winner' : ''}</small></div>`;
    flipProof.textContent = speedWins
      ? 'Real tender #3: speed-dominant weights settled 900 mock units to the fast vendor.'
      : 'Real tender #4: price-dominant weights settled 100 mock units to the cheap vendor. Same quotes, opposite winner.';
    root.querySelectorAll('[data-flip]').forEach((b) =>
      b.classList.toggle('primary', (b as HTMLElement).dataset.flip === mode),
    );
  }
  root.querySelectorAll('[data-flip]').forEach((b) =>
    b.addEventListener('click', () => flip((b as HTMLElement).dataset.flip as 'speed' | 'price')),
  );

  show(0);
  flip('speed');
  // Deep-link for recording/sharing: ?tour=play auto-plays, ?step=N opens a step.
  const params = new URLSearchParams(window.location.search);
  const stepParam = Number(params.get('step'));
  if (Number.isInteger(stepParam) && stepParam >= 1 && stepParam <= STEPS.length) show(stepParam - 1);
  if (params.get('tour') === 'play') play();
}
