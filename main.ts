// Token Radar v4 — pre-token launch radar (Node 22, standard library only).
//
// Reads the sealed DefiLlama snapshot, separates protocols whose token
// already trades from those still to come, and ranks the pre-token board by
// an implied launch value that is fitted, never hardcoded:
//
//   implied value = fitted market cap x conditional launch odds
//
// Comparables and peers are cleaned with the same exclusions as the board
// itself (CEX, bridges, liquid staking/restaking, restaked BTC, and
// wrapped/staked/versioned products) and restricted to categories that
// actually appear on the eligible board, so the fit is never trained on
// off-support categories. Optional terms in both models are kept only if
// adding them improves BOTH held-out tests against the spec chosen so far
// (sequential selection): leave-one-out (value) / 10-fold (odds) and a
// walk-forward split by listing date. Every spec tried is published.
// Farm plans are verdict-aware: FARM/THIN carry a step ledger whose gas
// and minutes sum exactly to the stated all-in cost; SKIP means do not
// bridge, monitor only, at $0.
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

type Protocol = {
  slug: string; name: string; category: string | null; chains: string[];
  tvl_usd: number; change_7d: number | null; mcap_usd: number | null;
  listed_at: string | null; gecko_id: string | null; symbol: string | null;
};
type Snapshot = {
  as_of: string; source: string; floor_usd: number;
  protocols: Protocol[]; watchlist: string[];
};

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DOSSIER_MAX_BYTES = 1_572_864;
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const BOARD_ROWS = 260;
const EXCLUDED_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking',
  'Restaked BTC', 'CEX',
]);
const VERSION_SUFFIX = / V\d+$/i;
const WRAPPED_STAKED = /\bwrapped\b|\bstaked\b/i;
/** One exclusion rule for board, comparables and peers alike. */
const isExcluded = (p: Protocol) =>
  EXCLUDED_CATEGORIES.has(p.category ?? '') ||
  VERSION_SUFFIX.test(p.name) || WRAPPED_STAKED.test(p.name);

// ---------------------------------------------------------------- utilities
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const growthOf = (p: Protocol) => clamp(p.change_7d ?? 0, -60, 120) / 100;
const isLive = (p: Protocol) => p.gecko_id !== null || p.symbol !== null || p.mcap_usd !== null;
function ageYears(p: Protocol, asOf: string): number {
  if (!p.listed_at) return 1;
  const days = (Date.parse(asOf) - Date.parse(p.listed_at)) / 86_400_000;
  return clamp(days / 365.25, 0.05, 12);
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r;
    [m[col], m[piv]] = [m[piv]!, m[col]!];
    const d = m[col]![col]! || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]! / d;
      for (let c = col; c <= n; c++) m[r]![c]! -= f * m[col]![c]!;
    }
  }
  return m.map((row, i) => row[n]! / (row[i]! || 1e-12));
}

/** Weighted ridge regression; returns coefficients including intercept. */
function ridgeFit(x: number[][], y: number[], w: number[], lambda: number): number[] {
  const k = x[0]!.length + 1;
  const a = Array.from({ length: k }, () => new Array(k).fill(0));
  const b = new Array(k).fill(0);
  for (let i = 0; i < x.length; i++) {
    const row = [1, ...x[i]!];
    for (let r = 0; r < k; r++) {
      b[r] += w[i]! * row[r]! * y[i]!;
      for (let c = 0; c < k; c++) a[r]![c] += w[i]! * row[r]! * row[c]!;
    }
  }
  for (let r = 1; r < k; r++) a[r]![r] += lambda;
  return solve(a, b);
}
const predict = (beta: number[], x: number[]) =>
  beta[0]! + x.reduce((s, v, i) => s + beta[i + 1]! * v, 0);

/** Huber IRLS log-log regression: one wild comparable cannot bend the fit. */
function huberFit(x: number[][], y: number[]): number[] {
  let w = y.map(() => 1);
  let beta = ridgeFit(x, y, w, 1e-6);
  for (let iter = 0; iter < 12; iter++) {
    const resid = y.map((v, i) => v - predict(beta, x[i]!));
    const scale = 1.4826 * median(resid.map(Math.abs)) || 1;
    const cut = 1.345 * scale;
    w = resid.map((r) => (Math.abs(r) <= cut ? 1 : cut / Math.abs(r)));
    beta = ridgeFit(x, y, w, 1e-6);
  }
  return beta;
}

/** Logistic regression by IRLS with a small ridge for stability. */
function logisticFit(x: number[][], y: number[]): number[] {
  const k = x[0]!.length + 1;
  let beta = new Array(k).fill(0);
  for (let iter = 0; iter < 30; iter++) {
    const a = Array.from({ length: k }, () => new Array(k).fill(0));
    const b = new Array(k).fill(0);
    for (let i = 0; i < x.length; i++) {
      const row = [1, ...x[i]!];
      const eta = clamp(row.reduce((s, v, j) => s + beta[j]! * v, 0), -30, 30);
      const p = 1 / (1 + Math.exp(-eta));
      const w = Math.max(p * (1 - p), 1e-6);
      const z = eta + (y[i]! - p) / w;
      for (let r = 0; r < k; r++) {
        b[r] += w * row[r]! * z;
        for (let c = 0; c < k; c++) a[r]![c] += w * row[r]! * row[c]!;
      }
    }
    for (let r = 1; r < k; r++) a[r]![r] += 0.5;
    const next = solve(a, b);
    const moved = Math.max(...next.map((v, i) => Math.abs(v - beta[i]!)));
    beta = next;
    if (moved < 1e-7) break;
  }
  return beta;
}
const sigmoid = (eta: number) => 1 / (1 + Math.exp(-clamp(eta, -30, 30)));

// ------------------------------------------------------- sequential selection
type TermSpec = {
  name: string; terms: string[]; loo: number; walk: number;
  baseLoo?: number; baseWalk?: number; walkTrainRate?: number; walkTestRate?: number;
};

/**
 * Sequential selection against the spec chosen so far: an optional term
 * enters only when adding it to the CURRENT spec improves both held-out
 * tests. Passes repeat until no remaining term qualifies, so the chosen
 * spec is never one that a single further term would beat on both tests.
 */
function sequentialSelect(specs: TermSpec[], optional: string[]) {
  let chosen = specs[0]!;
  const kept: string[] = [];
  let remaining = [...optional];
  let moved = true;
  while (moved) {
    moved = false;
    for (const term of [...remaining]) {
      const candidate = specs.find((s) =>
        s.terms.length === chosen.terms.length + 1 &&
        chosen.terms.every((t) => s.terms.includes(t)) && s.terms.includes(term))!;
      if (candidate.loo < chosen.loo && candidate.walk < chosen.walk) {
        chosen = candidate;
        kept.push(term);
        remaining = remaining.filter((t) => t !== term);
        moved = true;
      }
    }
  }
  return { specs, kept, dropped: remaining, chosen };
}

// ------------------------------------------------------------- value model
function valueFeatures(p: Protocol, asOf: string, terms: string[]): number[] {
  const all: Record<string, number> = {
    'ln TVL': Math.log(Math.max(p.tvl_usd, 1)),
    'ln chains': Math.log(Math.max(p.chains.length, 1)),
    '7d growth': growthOf(p),
    'ln age': Math.log(ageYears(p, asOf)),
  };
  return terms.map((t) => all[t]!);
}

/** Median multiplicative error of a value spec under two held-out tests. */
function testValueSpec(comps: Protocol[], asOf: string, terms: string[]): TermSpec {
  const x = comps.map((p) => valueFeatures(p, asOf, terms));
  const y = comps.map((p) => Math.log(p.mcap_usd!));
  const looErr: number[] = [];
  for (let i = 0; i < comps.length; i++) {
    const beta = huberFit(x.filter((_, j) => j !== i), y.filter((_, j) => j !== i));
    looErr.push(Math.abs(y[i]! - predict(beta, x[i]!)));
  }
  const order = comps.map((_, i) => i)
    .sort((a, b) => (comps[a]!.listed_at ?? '') < (comps[b]!.listed_at ?? '') ? -1 : 1);
  const cut = Math.floor(order.length * 0.7);
  const train = order.slice(0, cut), test = order.slice(cut);
  const betaW = huberFit(train.map((i) => x[i]!), train.map((i) => y[i]!));
  const walkErr = test.map((i) => Math.abs(y[i]! - predict(betaW, x[i]!)));
  return {
    name: terms.join(' + '), terms,
    loo: Math.exp(median(looErr)), walk: Math.exp(median(walkErr)),
  };
}

function selectValueTerms(comps: Protocol[], asOf: string) {
  const optional = ['ln chains', '7d growth', 'ln age'];
  const specs: TermSpec[] = [];
  for (let mask = 0; mask < 8; mask++) {
    const terms = ['ln TVL', ...optional.filter((_, i) => mask & (1 << i))];
    specs.push(testValueSpec(comps, asOf, terms));
  }
  const y = comps.map((p) => Math.log(p.mcap_usd!));
  // Flat baseline held out the same way: predict the other comps' median.
  const flat = Math.exp(median(y.map((v, i) =>
    Math.abs(v - median(y.filter((_, j) => j !== i))))));
  return { ...sequentialSelect(specs, optional), flat };
}

// -------------------------------------------------------------- odds model
function categoryShare(protocols: Protocol[]): Map<string, number> {
  const live = new Map<string, number>(), total = new Map<string, number>();
  for (const p of protocols) {
    const cat = p.category ?? 'Uncategorised';
    total.set(cat, (total.get(cat) ?? 0) + 1);
    if (isLive(p)) live.set(cat, (live.get(cat) ?? 0) + 1);
  }
  const overall = protocols.filter(isLive).length / Math.max(protocols.length, 1);
  const out = new Map<string, number>();
  for (const [cat, n] of total) {
    // Shrunk toward the universe rate: a category of two proves nothing.
    out.set(cat, ((live.get(cat) ?? 0) + 20 * overall) / (n + 20));
  }
  return out;
}

function oddsFeatures(p: Protocol, asOf: string, shares: Map<string, number>, terms: string[]): number[] {
  const all: Record<string, number> = {
    'ln age': Math.log(ageYears(p, asOf)),
    'ln TVL': Math.log(Math.max(p.tvl_usd, 1)) - 18,
    '7d growth': growthOf(p),
    'category token share': shares.get(p.category ?? 'Uncategorised') ?? 0.5,
  };
  return terms.map((t) => all[t]!);
}

function logLoss(beta: number[], x: number[][], y: number[]): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    const p = clamp(sigmoid(predict(beta, x[i]!)), 1e-9, 1 - 1e-9);
    s += -(y[i]! * Math.log(p) + (1 - y[i]!) * Math.log(1 - p));
  }
  return s / x.length;
}
const baseRateLoss = (rate: number, y: number[]) =>
  y.reduce((s, v) => s - (v * Math.log(rate) + (1 - v) * Math.log(1 - rate)), 0) / y.length;

/** Odds terms face the same two tests: 10-fold and walk-forward log loss. */
function testOddsSpec(peers: Protocol[], asOf: string, terms: string[]): TermSpec {
  const y = peers.map((p) => (isLive(p) ? 1 : 0));
  // Category share is recomputed from each training subset only, so no
  // held-out protocol leaks its own outcome into its feature.
  const feats = (idx: number[], trainIdx: number[]) => {
    const trainShares = categoryShare(trainIdx.map((i) => peers[i]!));
    return idx.map((i) => oddsFeatures(peers[i]!, asOf, trainShares, terms));
  };
  let foldLoss = 0, foldBase = 0;
  for (let fold = 0; fold < 10; fold++) {
    const testIdx = peers.map((_, i) => i).filter((i) => i % 10 === fold);
    const trainIdx = peers.map((_, i) => i).filter((i) => i % 10 !== fold);
    const beta = logisticFit(feats(trainIdx, trainIdx), trainIdx.map((i) => y[i]!));
    foldLoss += logLoss(beta, feats(testIdx, trainIdx), testIdx.map((i) => y[i]!)) * testIdx.length;
    const trainRate = trainIdx.reduce((s, i) => s + y[i]!, 0) / trainIdx.length;
    foldBase += baseRateLoss(trainRate, testIdx.map((i) => y[i]!)) * testIdx.length;
  }
  const order = peers.map((_, i) => i)
    .sort((a, b) => (peers[a]!.listed_at ?? '') < (peers[b]!.listed_at ?? '') ? -1 : 1);
  const cut = Math.floor(order.length * 0.7);
  const trainW = order.slice(0, cut), testW = order.slice(cut);
  const betaW = logisticFit(feats(trainW, trainW), trainW.map((i) => y[i]!));
  const walk = logLoss(betaW, feats(testW, trainW), testW.map((i) => y[i]!));
  const walkTrainRate = trainW.reduce((s, i) => s + y[i]!, 0) / trainW.length;
  const walkTestRate = testW.reduce((s, i) => s + y[i]!, 0) / testW.length;
  return {
    name: terms.join(' + '), terms,
    loo: foldLoss / peers.length, walk,
    baseLoo: foldBase / peers.length,
    baseWalk: baseRateLoss(walkTrainRate, testW.map((i) => y[i]!)),
    walkTrainRate, walkTestRate,
  };
}

function selectOddsTerms(peers: Protocol[], asOf: string) {
  const optional = ['ln TVL', '7d growth', 'category token share'];
  const specs: TermSpec[] = [];
  for (let mask = 0; mask < 8; mask++) {
    const terms = ['ln age', ...optional.filter((_, i) => mask & (1 << i))];
    specs.push(testOddsSpec(peers, asOf, terms));
  }
  return sequentialSelect(specs, optional);
}

/**
 * Conditional launch odds from the peers' record: of protocols that reach
 * this age still tokenless, the share that ever launch, under a cure
 * fraction read off the oldest peers, adjusted in log-odds space by how
 * this protocol's fitted odds compare with its age cohort (shrunk by
 * half). Log-odds adjustment spreads the top of the scale instead of
 * piling rows onto a hard cap.
 */
function conditionalOdds(
  p: Protocol, asOf: string, peers: Protocol[], quality: number, cure: number,
): number {
  const age = ageYears(p, asOf);
  const cohort = peers.filter((q) => Math.abs(ageYears(q, asOf) - age) <= 0.75);
  const f = cohort.length ? cohort.filter(isLive).length / cohort.length : 0.5;
  const base = clamp((cure - f) / Math.max(1 - f, 0.01), 0.02, 0.9);
  const logit = Math.log(base / (1 - base)) + 0.5 * Math.log(clamp(quality, 0.4, 2.5));
  return clamp(sigmoid(logit), 0.01, 0.95);
}

// ------------------------------------------------------------ farm economics
// Standard position: a fixed $10,000 deposit. Expected drop value assumes
// a 10% community pool and that half of snapshot TVL is points-eligible
// active capital, so the deposit's share is of eligible capital, not of
// all TVL. The step ledger below sums exactly: $150 gas + 720 minutes
// (12 hours at $25/hour = $300) = $450 all-in.
const HORIZON_WEEKS = 26;
const STANDARD_DEPOSIT = 10_000;
const DROP_SHARE = 0.10;
const ELIGIBLE_SHARE = 0.5;
const GAS_TOTAL = 150;
const MINUTES_TOTAL = 720;
const HOURS_TOTAL = MINUTES_TOTAL / 60;
const HOURLY = 25;
const ALL_IN_COST = GAS_TOTAL + HOURS_TOTAL * HOURLY;
const MONITOR_MINUTES = 45;

function farmEconomics(p: Protocol, implied: number) {
  const perDollar = implied * DROP_SHARE / Math.max(ELIGIBLE_SHARE * p.tvl_usd, 1);
  const expected = STANDARD_DEPOSIT * perDollar;
  const net = expected - ALL_IN_COST;
  const verdict = net / HOURS_TOTAL >= 40 ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
  return {
    deposit: STANDARD_DEPOSIT, expected: Math.round(expected),
    net: Math.round(net), netPerHour: Math.round(net / HOURS_TOTAL),
    breakEven: Math.round(ALL_IN_COST / Math.max(perDollar, 1e-12)),
    verdict,
    // What the printed plan itself costs: farming ledger, or $0 monitor.
    plan_gas: verdict === 'SKIP' ? 0 : GAS_TOTAL,
    plan_minutes: verdict === 'SKIP' ? MONITOR_MINUTES : MINUTES_TOTAL,
    plan_cost: verdict === 'SKIP' ? 0 : ALL_IN_COST,
  };
}

function farmSteps(p: Protocol, econ: ReturnType<typeof farmEconomics>): string[] {
  const chain = p.chains[0] ?? 'its main chain';
  const money = (n: number) => '$' + Math.round(n).toLocaleString('en-US');
  if (econ.verdict === 'SKIP') {
    // Verdict-aware: a SKIP is not farmed. No bridge, no deposit, $0.
    return [
      `Do not bridge or deposit into ${p.name}: at the standard ${money(econ.deposit)} deposit the expected drop value is ${money(econ.expected)} against a ${money(ALL_IN_COST)} all-in farming cost, so farming it loses money on these assumptions. (gas $0 · 5 min)`,
      `Monitor only: check ${p.name} announcements and any points-program news once a month for ${HORIZON_WEEKS} weeks, six checks in total, from a watchlist alert rather than an on-chain position. (gas $0 · 30 min)`,
      `Re-check the verdict monthly against fresh TVL and launch odds; the break-even deposit is ${money(econ.breakEven)}, well above the standard ${money(econ.deposit)}, so only a points program, a TVL drop, or higher odds changes the call. (gas $0 · 10 min)`,
    ];
  }
  const action = /lend|borrow/i.test(p.category ?? '') ? 'supply collateral and borrow against it'
    : /dex|amm|swap/i.test(p.category ?? '') ? 'provide liquidity in its deepest pool'
    : /perp|derivative|option/i.test(p.category ?? '') ? 'trade small size and keep margin parked'
    : /yield|vault|farm/i.test(p.category ?? '') ? 'deposit into its main vault and auto-compound'
    : 'deposit and use the core product';
  return [
    `Bridge the standard ${money(econ.deposit)} to ${chain} and ${action} on ${p.name} in week 1; this is a ${econ.verdict} verdict at ${money(econ.netPerHour)} net per hour on the stated assumptions. (gas $15 · 60 min)`,
    `Stay active for the remaining 25 weeks: one real transaction a week at about $4 gas and 18 minutes each, keeping the position near ${money(econ.deposit)} rather than chasing size. (gas $100 · 450 min)`,
    `Re-check sizing monthly, six checks: below the ${money(econ.breakEven)} break-even deposit the expected drop no longer covers the ${money(ALL_IN_COST)} all-in cost, so top up or exit instead of drifting. (gas $5 · 90 min)`,
    `Track ${p.name} announcements weekly and keep a snapshot top-up reserve ready; if a points program or snapshot is named, top up before it closes rather than after. (gas $20 · 90 min)`,
    `At launch, claim in the first week and sell half into strength; expected value at this size is ${money(econ.expected)} against ${money(ALL_IN_COST)} all-in (${money(GAS_TOTAL)} gas + ${HOURS_TOTAL} hours at ${money(HOURLY)}/hour), net ${money(econ.net)}. (gas $10 · 30 min)`,
  ];
}

// ------------------------------------------------------------------- board
function buildBoard(snapshot: Snapshot) {
  const { protocols, watchlist, as_of } = snapshot;
  const watch = new Set(watchlist);
  const live = protocols.filter(isLive);
  const preToken = protocols.filter((p) => !isLive(p));
  const excluded = preToken.filter(isExcluded);
  const eligible = preToken.filter((p) => !isExcluded(p));
  const eligibleCats = new Set(eligible.map((p) => p.category ?? 'Uncategorised'));
  const early = eligible.filter((p) => !watch.has(p.slug))
    .sort((a, b) => b.tvl_usd - a.tvl_usd);
  const boardPool = [
    ...protocols.filter((p) => watch.has(p.slug) && !isLive(p)),
    ...early.slice(0, Math.max(0, BOARD_ROWS - watchlist.length)),
  ];

  // Same exclusions as the board, plus category support: comparables and
  // peers come only from categories the board itself carries.
  const comps = live.filter((p) =>
    (p.mcap_usd ?? 0) > 0 && p.tvl_usd > 0 && !isExcluded(p) &&
    eligibleCats.has(p.category ?? 'Uncategorised'));
  const value = selectValueTerms(comps, as_of);
  const valueBeta = huberFit(
    comps.map((p) => valueFeatures(p, as_of, value.chosen.terms)),
    comps.map((p) => Math.log(p.mcap_usd!)));

  const peers = protocols.filter((p) =>
    p.listed_at !== null && !isExcluded(p) &&
    eligibleCats.has(p.category ?? 'Uncategorised'));
  const shares = categoryShare(peers);
  const odds = selectOddsTerms(peers, as_of);
  const oddsBeta = logisticFit(
    peers.map((p) => oddsFeatures(p, as_of, shares, odds.chosen.terms)),
    peers.map((p) => (isLive(p) ? 1 : 0)));
  const cohortRate = (age: number) => {
    const near = peers.filter((q) => Math.abs(ageYears(q, as_of) - age) <= 0.75);
    return near.length ? near.filter(isLive).length / near.length : 0.5;
  };
  // Cure fraction read off the oldest peers, not assumed: the live share
  // of peers listed at least three years ago.
  const oldPeers = peers.filter((p) => ageYears(p, as_of) >= 3);
  const cure = clamp(oldPeers.filter(isLive).length / Math.max(oldPeers.length, 1), 0.6, 0.9);

  // Noise control, held out the same way as the model: shuffle the
  // comparables' market caps under several seeds and score leave-one-out.
  const noiseSeeds = [42, 7, 123, 2026, 99];
  const noiseFactors = noiseSeeds.map((seed0) => {
    let seed = seed0;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2_147_483_648) / 2_147_483_648;
    const shuffled = comps.map((p) => Math.log(p.mcap_usd!));
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }
    const x = comps.map((p) => valueFeatures(p, as_of, value.chosen.terms));
    const errs: number[] = [];
    for (let i = 0; i < comps.length; i++) {
      const beta = huberFit(x.filter((_, j) => j !== i), shuffled.filter((_, j) => j !== i));
      errs.push(Math.abs(shuffled[i]! - predict(beta, x[i]!)));
    }
    return Math.exp(median(errs));
  });

  const rows = boardPool.map((p) => {
    const fittedMcap = Math.exp(predict(valueBeta, valueFeatures(p, as_of, value.chosen.terms)));
    const fittedOdds = sigmoid(predict(oddsBeta, oddsFeatures(p, as_of, shares, odds.chosen.terms)));
    const quality = fittedOdds / Math.max(cohortRate(ageYears(p, as_of)), 0.01);
    const launchOdds = conditionalOdds(p, as_of, peers, quality, cure);
    const implied = Math.max(1, Math.round(fittedMcap * launchOdds));
    const econ = farmEconomics(p, implied);
    return {
      slug: p.slug, name: p.name, category: p.category ?? 'Uncategorised',
      chains: p.chains, tvl_usd: p.tvl_usd, change_7d: p.change_7d,
      age_years: Math.round(ageYears(p, as_of) * 10) / 10,
      watchlist: watch.has(p.slug),
      fitted_mcap_usd: Math.round(fittedMcap),
      launch_odds: Math.round(launchOdds * 1000) / 1000,
      implied_value_usd: implied,
      farm: econ, farm_steps: farmSteps(p, econ),
    };
  }).sort((a, b) => b.implied_value_usd - a.implied_value_usd)
    .map((row, i) => ({ rank: i + 1, ...row }));

  const liveBoard = [...live].sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 80).map((p) => ({
      slug: p.slug, name: p.name, category: p.category ?? 'Uncategorised',
      chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, symbol: p.symbol,
      comparable: comps.includes(p),
    }));

  const verdictCounts = { FARM: 0, THIN: 0, SKIP: 0 } as Record<string, number>;
  for (const r of rows) verdictCounts[r.farm.verdict]!++;
  // Sensitivity: if all TVL were points-eligible, expected values halve.
  const sensitivityAboveZero = rows.filter((r) =>
    r.farm.expected * ELIGIBLE_SHARE > ALL_IN_COST).length;

  return {
    rows,
    meta: {
      as_of, source: snapshot.source, floor_usd: snapshot.floor_usd,
      universe: protocols.length, live_total: live.length,
      pre_token_total: preToken.length, excluded_total: excluded.length,
      watchlist_total: watchlist.length,
      watchlist_covered: rows.filter((r) => r.watchlist).length,
      early_total: rows.filter((r) => !r.watchlist).length,
      early_above_floor: rows.filter((r) => !r.watchlist && r.tvl_usd >= snapshot.floor_usd).length,
      comparables: comps.length, peers: peers.length,
      cure_fraction: round3(cure), cure_peers: oldPeers.length,
      verdict_counts: verdictCounts,
      odds_at_90: rows.filter((r) => r.launch_odds >= 0.9).length,
      max_odds: Math.max(...rows.map((r) => r.launch_odds)),
      value: {
        chosen_terms: value.chosen.terms, kept: value.kept, dropped: value.dropped,
        loo_factor: round3(value.chosen.loo), walk_factor: round3(value.chosen.walk),
        flat_factor: round3(value.flat),
        noise_median: round3(median(noiseFactors)),
        noise_min: round3(Math.min(...noiseFactors)),
        noise_max: round3(Math.max(...noiseFactors)),
        noise_seeds: noiseSeeds.length,
        specs: value.specs.map(specOut),
      },
      odds: {
        chosen_terms: odds.chosen.terms, kept: odds.kept, dropped: odds.dropped,
        fold_logloss: round3(odds.chosen.loo), walk_logloss: round3(odds.chosen.walk),
        base_fold_logloss: round3(odds.chosen.baseLoo ?? 0),
        base_walk_logloss: round3(odds.chosen.baseWalk ?? 0),
        walk_train_rate: round3(odds.chosen.walkTrainRate ?? 0),
        walk_test_rate: round3(odds.chosen.walkTestRate ?? 0),
        specs: odds.specs.map(specOut),
      },
      farm_assumptions: {
        horizon_weeks: HORIZON_WEEKS, standard_deposit: STANDARD_DEPOSIT,
        drop_share: DROP_SHARE, eligible_share: ELIGIBLE_SHARE,
        gas_total: GAS_TOTAL, minutes_total: MINUTES_TOTAL,
        hours_total: HOURS_TOTAL, hourly_usd: HOURLY, all_in_cost: ALL_IN_COST,
        sensitivity_above_zero: sensitivityAboveZero,
      },
    },
    live: liveBoard,
  };
}
const round3 = (x: number) => Math.round(x * 1000) / 1000;
const specOut = (s: TermSpec) => ({ terms: s.name, test_a: round3(s.loo), test_b: round3(s.walk) });

function boardIssue(rows: ReturnType<typeof buildBoard>['rows'], snapshot: Snapshot): string | null {
  if (rows.length < 100 || rows.length > 4000) return `board holds ${rows.length} rows`;
  const slugs = new Set(rows.map((r) => r.slug));
  if (slugs.size !== rows.length) return 'duplicate slug on the board';
  for (const slug of snapshot.watchlist) if (!slugs.has(slug)) return `watchlist slug ${slug} missing`;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.rank !== i + 1) return `rank ${r.rank} out of sequence`;
    if (i > 0 && r.implied_value_usd > rows[i - 1]!.implied_value_usd) return 'implied value rises';
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} farm steps count`;
    for (const step of r.farm_steps) {
      const len = step.trim().length;
      if (len < 20 || len > 600) return `${r.slug} farm step is ${len} characters`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------- io
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}
function fail(message: string): never {
  process.stderr.write(`token radar v4: ${message}\n`);
  process.exit(1);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) fail(`no snapshot at ${inputFile}`);
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = JSON.parse(readFileSync(inputFile, 'utf8')) as Snapshot;
const radar = buildBoard(snapshot);
const issue = boardIssue(radar.rows, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: radar.rows })}\n`);
writeFileSync(join(out, 'data.js'), `window.RADAR = ${JSON.stringify(radar)};\n`);

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}
const dashFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) fail(`screenshots/ holds ${shots.length} images, need 3 or 4`);
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) fail(`screenshots/${name}: bad image name`);
  const size = statSync(join(out, 'screenshots', name)).size;
  if (size > SCREENSHOT_CAPS.max_bytes) fail(`screenshots/${name} is ${size} bytes, over the cap`);
}

const dossierBytes = buildDossier(out, {
  text_max_bytes: TEXT_MAX_BYTES,
  screenshots: SCREENSHOT_CAPS,
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
});
writeFileSync(join(out, 'dossier.json'), dossierBytes);
const dossierText = new TextDecoder().decode(dossierBytes);
if (dossierText.includes('[Cut at')) fail('dashboard text was cut: shrink dashboard/');
if (dossierBytes.length > DOSSIER_MAX_BYTES) fail(`dossier.json is ${dossierBytes.length} bytes, over the cap`);

process.stdout.write(
  `token radar v4: ${radar.meta.universe} protocols, watchlist ${radar.meta.watchlist_covered}/${radar.meta.watchlist_total} covered, ` +
  `${radar.rows.length} board rows (${radar.meta.early_total} non-watchlist eligible), ${radar.meta.live_total} live set aside\n` +
  `token radar v4: value terms [${radar.meta.value.chosen_terms.join(', ')}] LOO x${radar.meta.value.loo_factor} walk-forward x${radar.meta.value.walk_factor}; ` +
  `odds terms [${radar.meta.odds.chosen_terms.join(', ')}] fold ${radar.meta.odds.fold_logloss} walk ${radar.meta.odds.walk_logloss}\n` +
  `token radar v4: wrote board.json, data.js, dashboard (${dashFiles.length} files), screenshots (${shots.length}), dossier.json (${dossierBytes.length} bytes)\n`);

// Integrity line: the counts a reader can check against the snapshot itself,
// printed every run so a silent coverage regression cannot hide in output.
process.stdout.write(
  `token radar v4: integrity universe=${radar.meta.universe} live=${radar.meta.live_total} ` +
  `pre-token=${radar.meta.pre_token_total} excluded=${radar.meta.excluded_total} ` +
  `watchlist=${radar.meta.watchlist_covered}/${radar.meta.watchlist_total} ` +
  `noise-control LOO x${radar.meta.value.noise_median} vs model x${radar.meta.value.loo_factor}\n`);
process.stdout.write(
  `token radar v4: verdicts FARM=${radar.meta.verdict_counts.FARM} THIN=${radar.meta.verdict_counts.THIN} ` +
  `SKIP=${radar.meta.verdict_counts.SKIP}; rows at 90%+ launch odds=${radar.meta.odds_at_90} ` +
  `(max ${(radar.meta.max_odds * 100).toFixed(1)}%); odds base-rate fold ${radar.meta.odds.base_fold_logloss} ` +
  `walk ${radar.meta.odds.base_walk_logloss}\n`);
