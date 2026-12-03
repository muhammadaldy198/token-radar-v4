'use strict';
const R = window.RADAR;
const $ = (id) => document.getElementById(id);
const money = (n) => {
  const a = Math.abs(n);
  if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return '$' + Math.round(n).toLocaleString('en-US');
};
const full = (n) => (n < 0 ? '-$' : '$') + Math.abs(Math.round(n)).toLocaleString('en-US');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = (x) => Math.round(x * 100) + '%';

$('asof').textContent = 'snapshot as of ' + R.meta.as_of;
$('foot-source').textContent = 'Source: ' + R.meta.source + ' · watchlist floor ' + full(R.meta.floor_usd) + ' TVL';

const topRow = R.rows[0];
$('kpis').innerHTML = [
  [R.rows.length, 'board rows'],
  [R.meta.watchlist_covered + '/' + R.meta.watchlist_total, 'watchlist covered'],
  [R.meta.early_total, 'non-watchlist eligible'],
  [R.meta.live_total, 'already trading'],
  ['×' + R.meta.value.loo_factor, 'value error, LOO'],
  [money(topRow.implied_value_usd), 'top implied value'],
].map(([v, l]) => '<div class="kpi"><div class="v">' + v + '</div><div class="l">' + l + '</div></div>').join('');

// Integrity strip lists only the inputs the chosen specs actually use.
const plainTerm = {
  'ln TVL': 'TVL', 'ln chains': 'chains', '7d growth': '7d growth',
  'ln age': 'age', 'category token share': 'category token share',
};
const inputs = (terms) => terms.map((t) => plainTerm[t] || t).join(', ');
$('integrity').innerHTML =
  '<strong>Integrity:</strong> universe ' + R.meta.universe + ' = ' +
  R.meta.live_total + ' already trading + ' + R.meta.pre_token_total + ' pre-token' +
  '<span class="sep">|</span>set aside (CEX/bridge/liquid staking/restaking/restaked BTC/wrapped/staked/versioned): ' + R.meta.excluded_total +
  '<span class="sep">|</span>watchlist <strong>' + R.meta.watchlist_covered + '/' + R.meta.watchlist_total + '</strong>' +
  '<span class="sep">|</span>no hardcoded names — fitted inputs only: value [' + inputs(R.meta.value.chosen_terms) +
  '], odds [' + inputs(R.meta.odds.chosen_terms) + ']' +
  '<span class="sep">|</span>noise-control LOO ×' + R.meta.value.noise_median +
  ' (' + R.meta.value.noise_seeds + ' seeds, ×' + R.meta.value.noise_min + '–×' + R.meta.value.noise_max +
  ') vs model ×' + R.meta.value.loo_factor;

const cats = [...new Set(R.rows.map((r) => r.category))].sort();
$('cat').innerHTML += cats.map((c) => '<option>' + esc(c) + '</option>').join('');

let sortKey = 'implied_value_usd', sortDir = -1;
function visibleRows() {
  const q = $('q').value.trim().toLowerCase();
  const cat = $('cat').value, verdict = $('verdict').value, list = $('list').value;
  const rows = R.rows.filter((r) =>
    (!cat || r.category === cat) &&
    (!verdict || r.farm.verdict === verdict) &&
    (!list || (list === 'watch') === r.watchlist) &&
    (!q || (r.name + ' ' + r.category + ' ' + r.chains.join(' ')).toLowerCase().includes(q)));
  const val = (r) => sortKey === 'netPerHour' ? r.farm.netPerHour : r[sortKey];
  rows.sort((a, b) => {
    const x = val(a), y = val(b);
    const cmp = typeof x === 'string' ? x.localeCompare(y) : (x ?? -Infinity) - (y ?? -Infinity);
    return cmp * sortDir || a.rank - b.rank;
  });
  return rows;
}

function renderBoard() {
  const rows = visibleRows();
  $('count').textContent = rows.length + ' of ' + R.rows.length + ' protocols';
  $('rows').innerHTML = rows.map((r) =>
    '<tr data-slug="' + esc(r.slug) + '">' +
    '<td class="num">' + r.rank + '</td>' +
    '<td class="proto">' + esc(r.name) +
      (r.watchlist ? '<span class="tag watch">watchlist</span>' : '<span class="tag">early</span>') +
      '<small>' + esc(r.category) + ' · ' + esc(r.chains.slice(0, 3).join(', ')) + '</small></td>' +
    '<td class="num">' + money(r.tvl_usd) + '</td>' +
    '<td class="num ' + ((r.change_7d ?? 0) >= 0 ? 'pos' : 'neg') + '">' +
      (r.change_7d === null ? '—' : (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') + '</td>' +
    '<td class="num">' + r.age_years.toFixed(1) + 'y</td>' +
    '<td class="num">' + money(r.fitted_mcap_usd) + '</td>' +
    '<td class="num">' + Math.round(r.launch_odds * 100) + '%</td>' +
    '<td class="num"><strong>' + money(r.implied_value_usd) + '</strong></td>' +
    '<td class="num ' + (r.farm.netPerHour >= 0 ? 'pos' : 'neg') + '">' + full(r.farm.netPerHour) + '</td>' +
    '<td class="verdict ' + r.farm.verdict + '">' + r.farm.verdict + '</td></tr>').join('');
  document.querySelectorAll('#rows tr').forEach((tr) =>
    tr.addEventListener('click', () => openDetail(tr.dataset.slug)));
}

function openDetail(slug) {
  const r = R.rows.find((x) => x.slug === slug);
  if (!r) return;
  const fa = R.meta.farm_assumptions;
  const skip = r.farm.verdict === 'SKIP';
  $('detail-body').innerHTML =
    '<div class="detail-rank">#' + r.rank + ' · ' + (r.watchlist ? 'watchlist' : 'non-watchlist eligible') + '</div>' +
    '<h2>' + esc(r.name) + '</h2>' +
    '<p>' + esc(r.category) + ' · ' + esc(r.chains.join(', ')) + ' · tokenless for ' + r.age_years.toFixed(1) + ' years</p>' +
    '<div class="decomp">' +
    '<div class="row"><span>TVL (snapshot)</span><span>' + full(r.tvl_usd) + '</span></div>' +
    '<div class="row"><span>7-day TVL growth</span><span>' + (r.change_7d === null ? 'unreported' : r.change_7d.toFixed(1) + '%') + '</span></div>' +
    '<div class="row"><span>Fitted market cap if it launched</span><span>' + full(r.fitted_mcap_usd) + '</span></div>' +
    '<div class="row"><span>Conditional launch odds (peers\u2019 record)</span><span>' + (r.launch_odds * 100).toFixed(1) + '%</span></div>' +
    '<div class="row total"><span>Implied value = fitted × odds</span><span>' + full(r.implied_value_usd) + '</span></div>' +
    '</div>' +
    '<h3>' + (skip
      ? 'Monitor plan — SKIP, do not bridge ($0)'
      : 'Farm plan — ' + r.farm.verdict + ', net ' + full(r.farm.netPerHour) + '/hour') + '</h3>' +
    '<div class="decomp">' +
    '<div class="row"><span>Standard deposit' + (skip ? ' (if farmed)' : '') + '</span><span>' + full(r.farm.deposit) + '</span></div>' +
    '<div class="row"><span>Expected drop value (10% pool, 50% eligible TVL)</span><span>' + full(r.farm.expected) + '</span></div>' +
    '<div class="row"><span>All-in farming cost (gas ' + full(fa.gas_total) + ' + ' + fa.hours_total + 'h × ' + full(fa.hourly_usd) + ')</span><span>' + full(fa.all_in_cost) + '</span></div>' +
    '<div class="row"><span>Break-even deposit</span><span>' + full(r.farm.breakEven) + '</span></div>' +
    '<div class="row total"><span>Net if farmed (' + full(r.farm.netPerHour) + '/hour)</span><span>' + full(r.farm.net) + '</span></div>' +
    '</div>' +
    '<ol class="steps">' + r.farm_steps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>' +
    '<p class="note">Plan ledger: gas ' + full(r.farm.plan_gas) + ' · ' + r.farm.plan_minutes +
    ' minutes · plan cost ' + full(r.farm.plan_cost) + '.</p>';
  $('detail').hidden = false;
  $('scrim').hidden = false;
}
function closeDetail() { $('detail').hidden = true; $('scrim').hidden = true; }
$('detail-close').addEventListener('click', closeDetail);
$('scrim').addEventListener('click', closeDetail);

['q', 'cat', 'verdict', 'list'].forEach((id) =>
  $(id).addEventListener('input', renderBoard));
document.querySelectorAll('th.sortable').forEach((th) =>
  th.addEventListener('click', () => {
    if (sortKey === th.dataset.key) sortDir *= -1;
    else { sortKey = th.dataset.key; sortDir = th.dataset.key === 'name' ? 1 : -1; }
    document.querySelectorAll('th.sortable').forEach((x) => x.classList.toggle('sorted', x === th));
    renderBoard();
  }));

$('live-rows').innerHTML = R.live.map((p) =>
  '<tr><td class="proto">' + esc(p.name) + (p.symbol ? '<span class="tag">' + esc(p.symbol) + '</span>' : '') + '</td>' +
  '<td>' + esc(p.category) + '</td><td>' + esc(p.chains.slice(0, 3).join(', ')) + '</td>' +
  '<td class="num">' + money(p.tvl_usd) + '</td>' +
  '<td class="num">' + (p.mcap_usd ? money(p.mcap_usd) : '—') + '</td>' +
  '<td>' + (p.comparable ? 'value comparable' : 'set aside') + '</td></tr>').join('');

function specTable(title, specs, kept, dropped, chosenTerms, testA, testB, note) {
  const chosenName = chosenTerms.join(' + ');
  return '<div class="specbox"><h3>' + title + '</h3><p class="note">' + note + '</p>' +
    '<div class="tablewrap"><table class="spec"><thead><tr><th>Terms</th><th class="num">' + testA +
    '</th><th class="num">' + testB + '</th></tr></thead><tbody>' +
    specs.map((s) => '<tr' + (s.terms === chosenName ? ' class="chosen"' : '') + '><td>' + esc(s.terms) +
      (s.terms === chosenName ? ' ← chosen' : '') + '</td><td class="num">' + s.test_a +
      '</td><td class="num">' + s.test_b + '</td></tr>').join('') +
    '</tbody></table></div>' +
    '<p>Optional terms kept (improved both tests vs the spec chosen so far): <span class="kept">' +
    esc(kept.join(', ') || 'none') + '</span> · Dropped: <span class="dropped">' +
    esc(dropped.join(', ') || 'none') + '</span></p></div>';
}

const noiseGap = R.meta.value.noise_median / R.meta.value.loo_factor;
$('method').innerHTML =
  '<h2>Method — fitted, optional terms tested held-out twice, no hardcoded names</h2>' +
  '<p>Implied value = fitted market cap × conditional launch odds. Comparables (' + R.meta.comparables +
  ') and peers (' + R.meta.peers + ') are cleaned with the same exclusions as the board (CEX, bridges, ' +
  'liquid staking/restaking, restaked BTC, wrapped/staked/versioned) and restricted to categories the ' +
  'eligible board carries. An optional term enters either model only if adding it to the spec chosen ' +
  'so far improves <strong>both</strong> held-out tests; every spec tried is published, kept or dropped.</p>' +
  '<div class="specgrid">' +
  specTable('Value model — median multiplicative error (lower is better)',
    R.meta.value.specs, R.meta.value.kept, R.meta.value.dropped, R.meta.value.chosen_terms,
    'Leave-one-out ×', 'Walk-forward ×',
    'Flat baseline (leave-one-out median): ×' + R.meta.value.flat_factor +
    '. Noise control (market caps shuffled, same spec, leave-one-out, ' + R.meta.value.noise_seeds +
    ' seeds): ×' + R.meta.value.noise_median + ' median (×' + R.meta.value.noise_min + '–×' +
    R.meta.value.noise_max + ')' +
    (noiseGap > 1.15
      ? ' — the fit collapses on noise, so it is reading signal.'
      : ' — barely worse than the model, so the signal claim is weak.')) +
  specTable('Launch-odds model — log loss (lower is better)',
    R.meta.odds.specs, R.meta.odds.kept, R.meta.odds.dropped, R.meta.odds.chosen_terms,
    '10-fold', 'Walk-forward',
    'Base-rate log loss: ' + R.meta.odds.base_fold_logloss + ' (10-fold), ' +
    R.meta.odds.base_walk_logloss + ' (walk-forward). Chosen spec beats the base rate on 10-fold (' +
    R.meta.odds.fold_logloss + ') but <strong>loses to it walk-forward</strong> (' +
    R.meta.odds.walk_logloss + '): the live share fell from ' + pct(R.meta.odds.walk_train_rate) +
    ' in the older training listings to ' + pct(R.meta.odds.walk_test_rate) +
    ' in the recent test listings, so terms calibrated on older listings over-predict recent launches.') +
  '</div>' +
  '<p>Conditional odds use a cure fraction of ' + R.meta.cure_fraction + ' — the live share of the ' +
  R.meta.cure_peers + ' peers listed at least three years ago — adjusted in log-odds space by each ' +
  'protocol\u2019s fitted odds against its age cohort. No board row reaches 90% odds (max ' +
  pct(R.meta.max_odds) + ', ' + R.meta.odds_at_90 + ' rows at 90%+).</p>' +
  '<h3>Farm economics</h3><p>Standard deposit is a fixed ' + full(R.meta.farm_assumptions.standard_deposit) +
  '. Expected drop value assumes a ' + pct(R.meta.farm_assumptions.drop_share) + ' community pool and that ' +
  pct(R.meta.farm_assumptions.eligible_share) + ' of snapshot TVL is points-eligible active capital. ' +
  'The farming step ledger sums exactly: ' + full(R.meta.farm_assumptions.gas_total) + ' gas + ' +
  R.meta.farm_assumptions.minutes_total + ' minutes (' + R.meta.farm_assumptions.hours_total +
  ' hours at ' + full(R.meta.farm_assumptions.hourly_usd) + '/hour) = ' +
  full(R.meta.farm_assumptions.all_in_cost) + ' all-in. Verdicts: FARM at net ≥ $40/hour, THIN above ' +
  'zero, SKIP below — and SKIP means do not bridge, monitor only at $0. Sensitivity: if all TVL were ' +
  'eligible, expected values halve and only ' + R.meta.farm_assumptions.sensitivity_above_zero +
  ' rows stay above zero.</p>' +
  '<h3>Coverage</h3><p>Universe ' + R.meta.universe + ' protocols: ' + R.meta.live_total +
  ' already trading (set aside, listed in the Already trading tab), ' + R.meta.pre_token_total +
  ' pre-token, of which ' + R.meta.excluded_total + ' wrapped/staked/bridged/versioned/CEX products are ' +
  'excluded. The board carries all ' + R.meta.watchlist_covered + '/' + R.meta.watchlist_total +
  ' watchlist protocols plus ' + R.meta.early_total + ' non-watchlist eligible protocols (' +
  R.meta.early_above_floor + ' of them above the ' + full(R.meta.floor_usd) +
  ' floor) — the watchlist is the floor, never the ceiling.</p>';

document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    ['board', 'live', 'method'].forEach((v) => { $('view-' + v).hidden = v !== tab.dataset.view; });
  }));

renderBoard();

// Screenshot hooks: ?detail=<slug> opens a detail view, ?view=method|live
// switches tab, ?verdict=THIN / ?list=watch apply filters — the handed-in
// screenshots are captured through exactly these states.
const params = new URLSearchParams(location.search);
if (params.get('verdict')) { $('verdict').value = params.get('verdict'); renderBoard(); }
if (params.get('list')) { $('list').value = params.get('list'); renderBoard(); }
if (params.get('q')) { $('q').value = params.get('q'); renderBoard(); }
if (params.get('view')) {
  const tab = document.querySelector('.tab[data-view="' + params.get('view') + '"]');
  if (tab) tab.click();
}
if (params.get('detail')) openDetail(params.get('detail') === 'top' ? topRow.slug : params.get('detail'));
