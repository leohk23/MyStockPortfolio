#!/usr/bin/env node
// The free lane. `npm run signals`.
//
// Every [auto] rule in strategy.md, evaluated over data CI has already fetched. No LLM, no network,
// no auth, no cost — so it can run on every CI pass forever. Its job is that nothing in the known
// universe goes unnoticed; the expensive lanes are gated behind it (pot-design.md §2).
//
// Writes signals.json. That file is also this script's MEMORY: results dates vanish from
// prices.json once they pass (fetch-prices keeps only future ones), so "X reported since the last
// scan" can only be seen by diffing against what the previous run recorded.
//
// The most valuable output is an empty one. "Nothing fired" is information, and it is why every
// run also records which rules checked clean and which could not run at all — a dead scan and a
// quiet scan look identical otherwise.

const fs = require('fs');
const { ownQty } = require('./portfolio.js');

// Every threshold in strategy.md's rules-at-a-glance, in one place. Change them there first.
const RULES = {
    valuationPctile: 0.10,    // §6.1  in the cheapest 10% of its own five-year history — P/E OR P/OCF (D71)
    cashDisagreePctile: 0.40, // §6.1  P/E cheapest decile but P/OCF above this: cheapness not in the cash
    drawdown7d: -0.15,        // §6.2  −15% in 7 days
    drawdown1m: -0.25,        // §6.2  ...or −25% in 30
    dryPowderFirst: 750,      // §6.4  £750 uninvested, then...
    dryPowderStep: 250,       // §6.4  ...every £250 after
    vixFire: 40,              // §11.1 standing order: VIX close ≥ 40
    vixInstrument: 'VUAG.L',  // §11.1 Vanguard S&P 500 UCITS ETF USD Accumulation
    // §6.6 the market-reaction proxy for breaking news. Set from the distribution, not taste:
    // a VIX jump this size is the top ~1.5% of days since 1990 and an S&P fall this size the
    // worst ~1.5% since 1970. Together they fire about 4.9 days a year.
    newsVixJump: 0.20,
    newsSpxDrop: -0.025,
};

// 1st, 2nd, 3rd, 4th — because "2th pctile" in a valuation report undermines every other number
// on the page.
const ordinal = n => n + ([, 'st', 'nd', 'rd'][n % 100 >> 3 ^ 1 && n % 10] || 'th');
const iso = d => d.toISOString().slice(0, 10);
const read = (f, fallback = null) => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; }
};

// ---------------------------------------------------------------- rules (pure, so testable)

// §6.1 — cheap against its OWN history, not against the market's.
//
// ponytail: the current multiple is price ÷ trailing EPS, while the band low was struck on
// normalised ANNUAL EPS (see troughPe). The two bases differ by up to a quarter's growth, so a
// name can sit a whisker either side of the line for that reason alone. Tightening it would mean
// recomputing the bands on trailing EPS, which loses the point-in-time property that makes them
// honest. Being approximately right about "is this near its floor?" is the job here.
// The one-off trap, found by the first real Sweep rather than by me. Trailing EPS includes
// exceptional gains, so a company that booked a large one can look cheap on a multiple nobody
// could earn twice. Of the first twelve hits, TWO were false for this reason: Alphabet read −6%
// below its floor and is +86% above it on recurring earnings; Amazon read −29% and is +39%. Both
// were investment gains, not trade.
//
// Flagged, never suppressed. The floor itself was struck on filed annual EPS, which carries its
// own one-offs, so "recurring vs a headline floor" is not a clean comparison either — suppressing
// on it would hide genuine cheapness. The Deep dive gets told, and decides.
//
// Two detectors, because they cover different ground. Yahoo's normalized income catches the US
// names; it is absent for Hong Kong (0006.HK reports normEps identical to eps), so the second
// asks whether trailing EPS has run far ahead of the last audited year — 0006.HK's is 2.9x its
// last filed annual, which is what a disposal looks like from the outside.
const ONE_OFF_EPS_JUMP = 2.0;
function oneOffRisk(quote, entry, floor, band) {
    // Both halves on the SAME basis. This compared a RECURRING multiple against a floor built
    // on REPORTED earnings, which is the mismatch the flag exists to catch, committed by the
    // flag itself. Intel's reported floor is 5.5x and its recurring floor 27.5x, so a recurring
    // P/E of 20 read as "four times its floor" when against a like-for-like floor it is below
    // it. Falls back to the reported floor only when no recurring one exists, and says so.
    // Best evidence first: the Deep dive's sourced company-adjusted EPS, then Yahoo's figure less a
    // cited one-off, then Yahoo's alone. A stored adjustment used to change nothing here — TW's
    // Canton gains sat in pot/adjustments.json while this still read the vendor's $4.18.
    const [recEps, epsBasis] = quote.researchEps > 0 ? [quote.researchEps, 'research']
        : quote.normEpsOwn > 0 ? [quote.normEpsOwn, 'own']
        : [quote.normEps, 'vendor'];
    const rpe = recEps > 0 ? quote.price / recEps : null;
    // ponytail: no research or own FLOOR exists yet (four adjusted quarters cannot build five years),
    // so every basis is measured against the vendor floor and floorBasis says so.
    const recFloor = quote.peLowRecurring > 0 ? quote.peLowRecurring : null;
    const against = recFloor ?? floor;
    if (rpe != null && recEps !== quote.eps) {
        const rv = rpe / against - 1;
        return rv > band
                ? { why: 'recurring earnings put it above its floor', recurringPe: rpe, recurringVsFloor: rv,
                    epsBasis, floorBasis: recFloor ? 'vendor recurring' : 'reported (no recurring floor)' }
            : null;
    }
    // No normalized figure to compare against — fall back to the audited annual.
    const filed = [...(entry?.years || [])].reverse().find(y => y.eps > 0);
    if (!filed) return null;
    const jump = quote.eps / filed.eps;
    return jump >= ONE_OFF_EPS_JUMP
        ? { why: `trailing EPS is ${jump.toFixed(1)}x the last filed year (${filed.date.slice(0, 4)})`, epsJump: jump }
        : null;
}

// Where today's multiple sits in the stock's OWN five-year distribution — not how close it is to
// a single cheapest week.
//
// A minimum is one observation, and often one panicked week about a company that no longer exists
// in that form. Apple's cheapest was 8.9x in April 2013; a floor nobody expects to see again
// cannot tell you whether today is cheap. A percentile uses every week in the window instead:
// Nvidia sits at the 0th percentile of its own five years — cheaper than any week in it — which
// says far more than a trough from 2011, and Apple at the 87th says it is dear by its own recent
// standards, which the all-time low actively hides.
//
// The minimum is still reported alongside, because "how cheap has it actually got" is worth
// knowing once the better question has been asked.
// Two multiples, not one (D71). The signal fires when EITHER the P/E or the price over operating
// cash flow is in the cheapest decile of its own five years, and always says which. A P/E alone
// can be cheap because the earnings figure changed — AZN.L's reported history was depressed by
// acquisition accounting, which made its old multiples look high and today's look cheap — and it
// can be expensive for the same reason while the cash says otherwise. Where the two disagree the
// disagreement is the finding, so it rides with the hit as a flag rather than being resolved here.
function nearOwnFloor(quote, pctile = RULES.valuationPctile, entry = null) {
    const window = quote?.peWindow || '5y';
    const h = quote?.peHistory?.[window];
    if (!h || typeof quote.pePctile !== 'number') return null;
    if (!(quote.eps > 0) || !(quote.price > 0) || !(h.low > 0)) return null;
    const cash = typeof quote.pocfPctile === 'number' && quote.pocf > 0 ? quote.pocfPctile : null;
    const earningsCheap = quote.pePctile <= pctile;
    const cashCheap = cash != null && cash <= pctile;
    if (!earningsCheap && !cashCheap) return null;
    const cheapOn = earningsCheap && cashCheap ? 'both' : earningsCheap ? 'earnings' : 'cash';
    const cashView = cash == null ? null : { pocf: quote.pocf, pctile: cash, median: quote.pocfMedian ?? null,
        weeks: quote.pocfWeeks ?? null, window: quote.pocfWindow || null };
    // Cheap on earnings, not on cash: the reported denominator may have moved rather than the price.
    const denominatorDrift = earningsCheap && cash != null && cash > RULES.cashDisagreePctile
        ? { why: `P/E is in the cheapest decile but P/OCF is at the ${ordinal(Math.round(cash * 100))} percentile`,
            pePctile: quote.pePctile, pocfPctile: cash } : null;
    const pe = quote.price / quote.eps;
    // The one-off check has to move onto the same footing. Comparing recurring earnings against
    // the five-year MINIMUM fired on almost every hit, because a name only reaches the cheapest
    // decile when it is already near that minimum. The question is the same one the signal asks:
    // on recurring earnings, is it still in the cheap quarter of its own history?
    const oneOff = oneOffRisk(quote, entry, h.p25, 0);
    const ceiling = buyCeiling(quote, cash != null);
    return { pe, pctile: quote.pePctile, window, weeks: h.weeks,
        floor: h.low, floorDate: h.lowDate, p5: h.p5, median: h.median,
        vsFloor: pe / h.low - 1, cheapOn, ...(cashView ? { cash: cashView } : { cash: 'no operating cash flow history' }),
        ...(ceiling ? { ceiling } : {}),
        ...(denominatorDrift ? { denominatorDrift } : {}), ...(oneOff ? { oneOff } : {}) };
}

// D124: the most a buy order pays, as a price: the highest at which the name still passes §6.1.
// It passes while EITHER multiple is in the cheapest 10%, so the ceiling is the higher of the two
// prices fetch-prices.js publishes, each the 10th-percentile multiple times what it is struck on.
// The cash side counts only where §6.1 reads it (positive operating cash flow). Leo, 14 Nov 2026:
// replaying the screen over ten years, a limit at the day's close filled 58% of the time, a
// ceiling at the decile's edge 91%, and the extra fills did no worse.
function buyCeiling(quote, cashCounts) {
    const sides = [
        ['earnings', quote.peCeiling, quote.peHistory?.[quote.peWindow || '5y']?.p10],
        ['cash', cashCounts ? quote.pocfCeiling : null, quote.pocfP10],
    ].filter(([, price]) => price > 0);
    if (!sides.length) return null;
    const [on, price, multiple] = [...sides].sort((a, b) => b[1] - a[1])[0];
    return { price, on, multiple, ...Object.fromEntries(sides.map(([k, v]) => [k, v])) };
}

// §6.7 — what the price assumes (D134). forward.js does the arithmetic in the price bot and writes
// forward.json; this only carries a name's reading onto its §6.1 hit, compact, and annotates it.
// An annotation, never a signal and never a veto: a name in its cheapest decile whose price still
// sits above its forward limit assumes more than its filings show, which is what a value trap looks
// like from the outside, and the Deep dive is told rather than the hit removed.
function forwardView(r) {
    if (!r) return null;
    if (r.why) return { lens: r.lens, why: r.why };
    const side = s => s && { on: s.base.on, base: s.base.value, assumes: s.assumes,
        evidence: s.evidence.g ?? null, ...(s.evidence.credited != null ? { credited: s.evidence.credited } : {}),
        ...(s.evidence.why ? { why: s.evidence.why } : {}), limit: s.limit };
    return { lens: r.lens, ...(r.lensDoubt ? { lensDoubt: r.lensDoubt } : {}), r: r.r, limit: r.limit, ...(r.limitOn ? { limitOn: r.limitOn } : {}), vsLimit: r.vsLimit,
        ...(r.cash ? { cash: side(r.cash) } : {}), ...(r.earnings ? { earnings: side(r.earnings) } : {}),
        ...(r.assumes != null ? { assumes: r.assumes, assumesIs: r.assumesIs, evidence: r.evidence } : {}),
        ...(r.limitWhy ? { limitWhy: r.limitWhy } : {}) };
}
const valueTrap = r => (r?.vsLimit > 0
    ? { why: `${(r.vsLimit * 100).toFixed(0)}% above its forward limit (${r.lens}): the price assumes more than the filings show`, vsLimit: r.vsLimit }
    : null);

// §6.7 (D141) — where the lens itself needs a look: a name no list in valuation-lenses.json covers,
// and a no-growth lens from the industry label on a company that keeps growing. Null without readings.
function lensGaps(forward) {
    if (!forward) return null;
    return { none: forward.noLens || [],
        doubt: Object.entries(forward.names || {}).filter(([, r]) => r.lensDoubt).map(([ticker, r]) => ({ ticker, lens: r.lens, why: r.lensDoubt })) };
}

// §6.8 — the thesis-led route (D136). Every name tagged with a thesis in watchlist.json, with its
// forward reading; `hit` where the price is at or under the forward limit, which is then its
// ceiling. Whether the thesis still stands is the Review's call, not this file's (A8): the Deep dive
// reads it from the newest Review. The names not yet eligible are listed too, with how far each is
// from its limit, so a quiet route can be told from a dead one.
function thesisTagged(watch, forward, quotes) {
    return (watch || []).filter(w => w.theses?.length).map(w => {
        const q = quotes[w.yahoo] || {}, r = forward?.names?.[w.yahoo];
        const out = { ticker: w.yahoo, theses: w.theses, price: q.price ?? null, currency: q.currency || null };
        if (!r || r.limit == null) return { ...out, why: r?.why || r?.limitWhy || (r ? 'no forward limit' : 'no forward reading') };
        return { ...out, limit: r.limit, limitOn: r.limitOn || null, lens: r.lens, vsLimit: r.vsLimit,
            hit: q.price > 0 && q.price <= r.limit };
    });
}

// §5.1a — played out, in steps (D136, D139). Step 1 gets the cost back when the holding is worth 50%
// more than it cost in pounds (Leo, 10 Dec: "+50% on what I paid"). Steps 2 and 3 are measured from
// the reference: the forward limit, or the average price paid where that is higher, so a name bought
// above its limit (MWA on §6.1) is not sold the day it is bought. Where the reference IS the price
// paid, step 2 would come at step 1's moment and is skipped: the rest waits for step 3. Returns what
// is due today, in whole shares rounded down, or null.
const SELL_STEPS = { costBack: 1.5, half: 0.5, rest: 1.0 };
function sellSteps(h, quote, fwd, rates) {
    const ccy = c => (c === 'Gbpence' ? 'GBp' : c);
    const px = quote?.price;
    if (!(h?.qty > 0) || !(px > 0) || !rates?.GBP) return null;
    const rate = ccy(quote.currency) === 'GBp' ? rates.GBP / 100 : rates[quote.currency];
    if (!rate) return null;
    const pxGBP = px * rate / rates.GBP;
    const buys = (h.trades || []).filter(t => t.side === 'BUY'), sales = (h.trades || []).filter(t => t.side === 'SELL');
    const boughtQty = buys.reduce((a, t) => a + t.qty, 0);
    const costGBP = buys.every(t => t.gbp > 0) ? buys.reduce((a, t) => a + t.gbp, 0) : null;
    // The price paid is in the trade's currency; it can only be a reference in the quote's own units.
    const paid = boughtQty > 0 && buys.every(t => ccy(t.currency || h.currency) === ccy(quote.currency))
        ? buys.reduce((a, t) => a + t.qty * t.price, 0) / boughtQty : null;
    // No forward limit, no reference: such a holding has step 1's doubling and its falsifier.
    const limit = fwd?.limit > 0 ? fwd.limit : null;
    const ref = limit ? Math.max(limit, paid || 0) : null;
    const vsRef = ref ? px / ref - 1 : null;
    const gain = costGBP > 0 ? h.qty * pxGBP / costGBP : null;
    // Step 2 is a moment of its own only when the reference is the forward limit, above the price paid.
    const twoSteps = limit > (paid || 0);
    // Which step comes next: none sold, step 1; one sale, step 2 where it is its own moment, else 3;
    // two or more, step 3.
    let next = sales.length === 0 ? 1 : sales.length === 1 && twoSteps ? 2 : 3;
    let left = h.qty;
    const steps = [];
    if (next === 1 && gain >= SELL_STEPS.costBack) {
        const n = Math.min(left, Math.floor(costGBP / pxGBP));
        steps.push({ step: 1, shares: n, why: `worth ${((gain - 1) * 100).toFixed(0)}% more than it cost in pounds` });
        left -= n;
        next = twoSteps ? 2 : 3;
    }
    if (next === 2 && vsRef >= SELL_STEPS.half) {
        const n = Math.floor(left / 2);
        steps.push({ step: 2, shares: n, why: `${(vsRef * 100).toFixed(0)}% above its reference` });
        left -= n;
        next = 3;
    }
    if (vsRef >= SELL_STEPS.rest) steps.push({ step: 3, shares: left, why: `${(vsRef * 100).toFixed(0)}% above its reference` });
    const shares = steps.reduce((a, s) => a + s.shares, 0);
    if (!shares) return null;
    return { shares, of: h.qty, steps, price: px, currency: quote.currency,
        reference: ref, referenceIs: limit && limit >= (paid || 0) ? `forward limit (${fwd.lens})` : 'average price paid',
        vsReference: vsRef == null ? null : Number(vsRef.toFixed(4)), valueGBP: Math.round(h.qty * pxGBP * 100) / 100,
        costGBP: costGBP == null ? null : Math.round(costGBP * 100) / 100 };
}

// §6.2 — fell hard, fast. Either window qualifies on its own.
function fellHard(quote, r = RULES) {
    const hits = [];
    if (quote?.['7d'] <= r.drawdown7d) hits.push({ window: '7d', move: quote['7d'] });
    if (quote?.['1m'] <= r.drawdown1m) hits.push({ window: '1m', move: quote['1m'] });
    return hits.length ? hits : null;
}

// §6.4 — cash piling up with nothing done. Fires at £750, then on each further £250, and only
// once per step: `alerted` is the last level already reported.
function dryPowder(cash, alerted = 0, r = RULES) {
    if (!(cash >= r.dryPowderFirst)) return null;
    const steps = Math.floor((cash - r.dryPowderFirst) / r.dryPowderStep);
    const level = r.dryPowderFirst + steps * r.dryPowderStep;
    return level > alerted ? { cash, level } : null;
}

// §11.1 — the standing order. No re-arm (D11): it fires on every qualifying close, and the Scan
// emits an instruction rather than a signal, because there is no judgement left in it (A7).
function vixStandingOrder(vix, r = RULES) {
    if (!(vix?.price >= r.vixFire)) return null;
    return { close: vix.price, threshold: r.vixFire, instrument: r.vixInstrument };
}

// §6.6 — the proxy. It catches the market's REACTION, not the news; the Sweep says what happened.
function marketShock(vix, spxMove, r = RULES) {
    const hits = [];
    if (vix?.['1d'] >= r.newsVixJump) hits.push({ what: 'VIX jump', move: vix['1d'] });
    if (spxMove <= r.newsSpxDrop) hits.push({ what: 'S&P fall', move: spxMove });
    return hits.length ? hits : null;
}

// §6.3 — reported since the last scan. Only visible by diffing: a date that was in the future last
// run and is now gone (or has moved on to the next period) means the results landed.
function reportedSince(previousDue, quotes, today) {
    const out = [];
    for (const [t, was] of Object.entries(previousDue || {})) {
        if (was > today) continue;                       // still in the future, nothing to see
        const now = quotes[t]?.earnings?.date;
        if (!now || now > was) out.push({ ticker: t, reported: was, next: now || null });
    }
    return out;
}

// §6.3 for the Deep dive (D122): every tracked name that has reported since the last full Deep
// dive, held or watched. §6.3 proper covers what the pot holds and starts the Review. A WAIT or an
// EXCLUDE on a watched name often rests on a dated figure ("positive FY2026 cash, by 31 Mar"), and
// nothing told the Deep dive when it landed: it re-ranks every name daily but carries yesterday's
// verdict forward. Scan to scan is the wrong window, because the Scan runs at 06:30, 12:45 and 21:15
// and before each cloud lane while the Deep dive runs once a day: 0823.HK reported on 12 Nov, was
// diffed away by the 12:45 scan, and no Deep dive heard of it. So the list is carried from scan to
// scan in signals.json and trimmed only to what was seen after the newest full Deep dive.
function reportedForDeepDive(carried, newly, since, scanAt) {
    const kept = (carried || []).filter(r => !since || r.seen > since);
    const have = new Set(kept.map(r => r.ticker + ' ' + r.reported));
    for (const r of newly) if (!have.has(r.ticker + ' ' + r.reported)) kept.push({ ...r, seen: scanAt });
    return kept;
}
// The newest Deep dive that ranked the whole watchlist, as ISO time: the newest `-ranking.md` whose
// title does not say "ad hoc". An ad hoc run researches the one name Leo asked about and carries
// every other verdict unread (RR.L, 12 Nov 21:49), so it must not clear the list. `titleOf(stamp)`
// returns the file's `# ` line; stamps are `YYYY-MM-DD-HHMM` UTC.
function lastFullDeepDive(stamps, titleOf) {
    for (const s of [...stamps].sort().reverse()) {
        if (!/\bad hoc\b/i.test(titleOf(s) || '')) return `${s.slice(0, 10)}T${s.slice(11, 13)}:${s.slice(13, 15)}:00Z`;
    }
    return null;
}

// Is our trailing EPS behind the company's own reporting?
//
// Both sides of a multiple have to be current, and the denominator is the one that goes quietly
// stale: Yahoo's trailing EPS lags a quarter or more, and nothing on the page says so. NVDA is the
// case that surfaced it — our `mrq` is 26 Apr 2026 while Q2 was reported in August, and on the
// cached EPS it reads 5% ABOVE its own floor where on the real figure it is 13% below. Same price,
// opposite conclusion.
//
// Detected from cadence rather than from a fixed age, because a semi-annual filer four months past
// its last quarter is perfectly current while a quarterly one is a period behind. The cadence
// comes from the gaps between filed quarters; with fewer than two, no claim is made.
//
// The sharp version, using something we already know: the NEXT results date. One reporting period
// before it is the PREVIOUS results date, and if that has passed while our newest quarter is older
// still, a set of results has been published that we have not picked up.
//
// NVDA: next results 2026-11-17, cycle 92 days, so it last reported around 2026-08-17 — in the
// past, and four months after the 2026-04-26 quarter our EPS runs to. Stale, provably.
//
// An earlier attempt allowed a whole period plus 90 days after `mrq`, which was so generous it
// never fired: NVDA files about 30 days after a quarter ends, not 90. Inferring backwards from a
// date the company itself has published beats guessing forwards from one it has not.
// The measure is the IMPLIED REPORTING LAG, not a comparison of dates in different units.
//
// If our data is current, `mrq` is the period the company most recently reported, and the next
// report covers the period after it — so `next results − mrq` should come to one period plus a
// normal reporting lag. When that arithmetic demands an implausible lag, the only explanation is
// that our `mrq` is one or more periods behind:
//
//   GOOG   next 2026-11-17 − mrq 2026-06-30 = 140d − 91d period = 49d lag.  Normal. Current.
//   NVDA   next 2026-11-17 − mrq 2026-04-26 = 205d − 91d period = 114d lag. Impossible for a
//                                             filer that reports in ~30. One period behind.
//
// An earlier version compared the inferred last REPORT DATE against `mrq`, a PERIOD END — of
// course a report comes after the period it covers, so it flagged 48 of 83 tickers, most of them
// perfectly current. Comparing two things measured in different units is how that happens.
const MAX_PLAUSIBLE_LAG_DAYS = 75;
// Only where we KNOW the window. `epsThru` is set by fetch-prices when it replaces Yahoo's figure
// with one summed from filed quarters — so it is the window of the number actually in use.
//
// Yahoo's own `mrq` is not a substitute, and NVDA is the proof: after the replacement bug was
// fixed its EPS is Yahoo's fresh post-Q2 7.91 while `mrq` still reads 2026-04-26. Flagging on that
// called a current figure stale. Where the window is unknown, say nothing — an unfounded warning
// is worse than none, which is the same rule the rest of this repo follows about numbers.
function epsStale(quote, entry, today) {
    const next = quote?.earnings?.date;
    const through = quote?.epsThru;
    const qs = (entry?.quarters || []).map(q => q.date).filter(Boolean).sort();
    if (!through || !next || next <= today || qs.length < 2) return null;
    const gaps = qs.slice(1).map((d, i) => (Date.parse(d) - Date.parse(qs[i])) / 86400e3);
    const period = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (!(period > 30)) return null;
    const impliedLag = (Date.parse(next) - Date.parse(through)) / 86400e3 - period;
    if (impliedLag <= MAX_PLAUSIBLE_LAG_DAYS) return null;
    const behind = Math.max(1, Math.round(impliedLag / period));
    return { mrq: quote.mrq, behind, period: Math.round(period), impliedLag: Math.round(impliedLag),
        why: `the trailing EPS in use is summed to ${through}; with the next results on ${next} and a `
            + `${Math.round(period)}-day cycle, that implies a ${Math.round(impliedLag)}-day reporting `
            + `lag — about ${behind} period${behind === 1 ? '' : 's'} of earnings we do not have` };
}

// World breadth, as a macro fact rather than a buy list.
//
// The 47 country funds are a MONITOR — Leo was explicit — so this produces no signal on any
// individual market. What it produces is a state of the world nothing else here can say: how many
// national markets are near their own peak, and how many are still far below it. Our macro block
// carries six equity indices; this carries forty-odd countries, and "9 of 43 need to double to
// regain their high" is a regime, not a stock tip.
const DEEP_BELOW_ATH = 0.5;      // must rise 50%+ to regain its peak
const NEAR_ATH = 0.05;           // within 5% of it
function worldBreadth(countries) {
    const live = Object.values(countries || {}).filter(c => !c.dead && !c.gone && typeof c.fromAth === 'number');
    if (live.length < 5) return null;
    const sorted = [...live].sort((a, b) => b.fromAth - a.fromAth);
    const deep = sorted.filter(c => c.fromAth >= DEEP_BELOW_ATH);
    const near = sorted.filter(c => c.fromAth <= NEAR_ATH);
    const dead = Object.values(countries).filter(c => c.dead || c.gone);
    return {
        counted: live.length,
        nearHigh: near.length, deepBelow: deep.length,
        medianFromAth: sorted[Math.floor(sorted.length / 2)].fromAth,
        deepest: sorted.slice(0, 5).map(c => ({ country: c.country, yahoo: c.yahoo, fromAth: c.fromAth, athDay: c.athDay })),
        strongest: near.slice(-5).reverse().map(c => ({ country: c.country, yahoo: c.yahoo, fromAth: c.fromAth })),
        // Worth surfacing because a monitor built on a wound-up fund quietly reports its last
        // price forever, and the spreadsheet this came from has been doing exactly that.
        notTrading: dead.map(c => ({ country: c.country, yahoo: c.yahoo, lastSeen: c.lastSeen || null })),
        says: `${near.length} of ${live.length} country markets are within 5% of their own all-time high `
            + `and ${deep.length} still need 50% or more to regain theirs; the median market must rise `
            + `${(sorted[Math.floor(sorted.length / 2)].fromAth * 100).toFixed(0)}%`,
    };
}

// ---------------------------------------------------------------- macro, made deterministic
//
// Harvested from what the Sweep actually did with the macro block on 28 Aug 2026. Its useful
// inferences were not readings of single numbers — they were all RELATIONS between two series,
// and a relation is arithmetic. Computing them here means the next Sweep is handed the inference
// rather than re-deriving it, and it costs nothing.
//
// Four patterns, each taken from a real line it wrote:
//
//  real      "Copper +47% with the dollar nearly flat points at demand, not currency."
//            A commodity's move net of the dollar's. Big and positive = a real move.
//  cooling   "WTI +45% YTD but −9% over three months; the long move remains large, the recent
//            move is cooling." Long and short windows disagreeing in sign.
//  inGBP     "Nikkei +55% while USD/JPY +9% — flatters an operating rebound but erodes a GBP
//            investor's return." A foreign index move as a sterling holder actually received it.
//  mixed     "Gold +30% over a year but −14% over six months; these are reversals, not one clean
//            signal." Enough disagreement across windows that no direction can be claimed.
//
// ponytail: inGBP composes two percentage moves rather than dividing index levels by an FX rate,
// which is right to a second-order term (the cross-product of two moves). Over a year of ±50% that
// is a percentage point or two — irrelevant to "did the currency eat the gain?", and the exact
// version would need level history for every pair, which is a different fetch.
const MACRO_REAL_MIN = 0.15;      // net of the dollar, below this it is noise
const MACRO_COOLING_MIN = 0.05;   // a 3m move must contradict by this much to count
const CCY_FOR = { '^N225': 'USDJPY=X', '^HSI': null, // ponytail: HKD is pegged, drag is ~0
                   '^STOXX50E': 'EURUSD=X', '^FTSE': null };

// §6.5 — every open thesis, every week (D10). Deliberately NOT "those whose review date has
// passed": Leo was asked and chose to sweep them all, so a review date is a prompt to look
// harder rather than permission to ignore the rest.
//
// This half is arithmetic only. It answers what changed and how far the position is from the
// numbers its thesis named; whether the falsifier has actually tripped needs the filing, and
// that is the LLM lane's job. Everything here is handed over so the agent never has to look
// up a price it could have been given.
// The paper track record: what every proposal WOULD have done, executed or not.
//
// This is the only measurement available before the pot is funded, and it is the one that
// answers the question the whole experiment exists to ask - is the agent's judgement worth
// money? Waiting for real positions to find out would mean learning nothing from the first
// nine proposals, which is most of what has been produced so far.
//
// Priced from the CLOSE on the day the proposal was written, not from the limit it named. A
// $220 day limit on a stock at $217.55 fills near 217.55, not at 220, so scoring against the
// limit understates the result and would flatter every future comparison. The limit is only a
// ceiling on what would have been paid; the close is what would actually have been paid.
//
// An executed trade uses its real fill, which beats both.
function shadowBook(pot, quotes, history, today) {
    const days = history?.days || [];
    const closes = history?.closes || {};
    // The close on that date, or the last one before it if the market was shut.
    const closeOn = (ticker, day) => {
        const series = closes[ticker];
        if (!series) return null;
        for (let i = days.length - 1; i >= 0; i--) {
            if (days[i] <= day && series[i] != null) return series[i];
        }
        return null;
    };
    return (pot?.proposals || []).map(p => {
        const q = quotes[p.ticker] || {};
        const onDay = closeOn(p.ticker, p.written);
        const entry = p.executed?.price ?? onDay ?? null;
        const now = q.price ?? null;
        const move = entry && now ? now / entry - 1 : null;
        const days2 = Math.round((Date.parse(today) - Date.parse(p.written)) / 86400e3);
        return {
            id: p.id, ticker: p.ticker, state: p.state, written: p.written, days: days2,
            // One entry per DECISION, not per file: six NVDA proposals are one judgement.
            supersededBy: p.supersededBy || null, phase: p.phase || 'pre-live', counts: !!p.counts,
            entry, now, move,
            basis: p.executed ? 'filled' : onDay != null ? 'close on the day it was written'
                : 'no price on that date',
            // Kept so a limit that today's price has left behind is visible beside the result.
            limit: p.limit ?? null,
            currency: q.currency || null,
        };
    }).sort((a, b) => (b.move ?? -Infinity) - (a.move ?? -Infinity));
}

function reviewDue(pot, quotes, today) {
    const open = (pot?.proposals || []).filter(p => p.state === 'accepted');
    return open.map(p => {
        const q = quotes[p.ticker] || {};
        const held = (pot.holdings || {})[p.ticker];
        const entry = p.executed?.price ?? null;
        const since = entry && q.price ? q.price / entry - 1 : null;
        return {
            rule: '6.5 thesis review',
            id: p.id, ticker: p.ticker, where: p.ticker,
            since, price: q.price ?? null, entry,
            qty: held?.qty ?? null,
            reviewBy: p.reviewBy || null,
            // Past its own date is not a different rule, it is a louder version of this one.
            overdue: p.reviewBy ? p.reviewBy <= today : false,
            // Handed over verbatim. The agent must check what was agreed, not re-derive it.
            warning: p.warning || null,
            break: p.break || null,
            noFalsifier: !p.break,
            resultsOn: q.earnings?.date || null,
        };
    });
}

function macroNotes(macro, gbp) {
    if (!macro || !Object.keys(macro).length) return null;
    const dxy = macro['DX-Y.NYB']?.['1y'];
    const out = [];
    for (const [sym, m] of Object.entries(macro)) {
        const y = m['1y'], q = m['3m'], h = m['6m'];
        const note = { sym, name: m.name, group: m.group };
        if (m.group === 'Commodity' && typeof y === 'number' && typeof dxy === 'number') {
            note.real = y - dxy;
            if (Math.abs(note.real) >= MACRO_REAL_MIN) {
                note.says = `${(note.real * 100).toFixed(0)}% net of the dollar — a real move, not currency`;
            }
        }
        if (typeof y === 'number' && typeof q === 'number'
            && Math.sign(y) !== Math.sign(q) && Math.abs(q) >= MACRO_COOLING_MIN) {
            note.cooling = q;
            note.says = `${(y * 100).toFixed(0)}% over a year but ${(q * 100).toFixed(0)}% over three months — cooling`;
        }
        if (typeof y === 'number' && typeof h === 'number' && typeof q === 'number'
            && new Set([Math.sign(y), Math.sign(h), Math.sign(q)]).size === 2) {
            note.mixed = true;
        }
        // A foreign index as a sterling holder received it: the local move, less the currency's
        // move against the dollar, less the dollar's move against sterling.
        const pair = CCY_FOR[sym];
        if (m.group === 'Equity' && typeof y === 'number' && typeof gbp === 'number') {
            const fx = pair ? macro[pair]?.['1y'] : 0;
            if (typeof fx === 'number') {
                // USDJPY/USDHKD are quoted USD-per-unit-inverted, so a rise is a WEAKER local
                // currency and costs the sterling holder; EURUSD is the other way round.
                const drag = /^USD/.test(pair || '') ? -fx : fx;
                note.inGBP = y + drag - gbp;
                if (Math.abs(note.inGBP - y) >= 0.05) {
                    note.says = `${(y * 100).toFixed(0)}% locally is ${(note.inGBP * 100).toFixed(0)}% to a sterling holder`;
                }
            }
        }
        if (note.says || note.mixed) out.push(note);
    }
    return out.length ? out : null;
}

// The S&P's one-day move. It is a benchmark, so it lives in history.json rather than in quotes.
function spxDailyMove(history) {
    const c = history?.closes?.['^GSPC'] || [];
    const seen = c.filter(v => v != null);
    return seen.length < 2 ? null : seen[seen.length - 1] / seen[seen.length - 2] - 1;
}

// ---------------------------------------------------------------- the scan

// ---------------------------------------------------------------- the book, made deterministic
//
// Where Leo's money actually sits, by name and by the two groupings holdings.json already carries.
// The lanes were reading holdings.json raw — 59 rows of trades — and would have had to derive
// weights themselves to say anything about concentration. That is arithmetic, so it belongs here
// for free, the same argument A8 made for the macro relations: machines for the STATE, the LLM for
// the interpretation.
//
// Market value, not cost. What you are exposed to today is what the position is worth today; cost
// answers a different question (whether you are up) and would understate a winner's risk badly.
//
// A holding whose ticker has no quote is dropped rather than valued at cost, and `priced` records
// how many made it — a concentration figure computed over two thirds of the book is worse than no
// figure, so the reader is told the denominator.
function bookExposure(holdings, quotes, rates) {
    // The human book only (D152): the AIP's share counts are public, so a weight that included one
    // would give away the book's total in pounds.
    holdings = (holdings || []).map(h => ({ ...h, qty: ownQty(h) })).filter(h => h.qty > 0);
    if (!holdings.length || !rates?.GBP) return null;
    const gbp = (v, ccy) => {
        const rate = (ccy === 'GBp' || ccy === 'Gbpence') ? rates.GBP / 100 : rates[ccy];
        return rate ? v * rate / rates.GBP : null;
    };
    const rows = [];
    for (const h of holdings) {
        const q = quotes[h.yahoo];
        if (!q || !(q.price > 0)) continue;
        const v = gbp(q.price * h.qty, q.currency);
        if (v == null) continue;
        rows.push({ yahoo: h.yahoo, group: h.group || '?', geography: h.geography || '?', value: v });
    }
    if (!rows.length) return null;
    const total = rows.reduce((a, r) => a + r.value, 0);
    if (!(total > 0)) return null;
    const share = v => Math.round((v / total) * 1e4) / 1e4;      // a fraction, like every other ratio here
    // Anything under half a percent is not a concentration risk, and 55 such rows would bury the
    // eight that are. Trimmed, with the tail kept as one number so the weights still sum to 1 and
    // nobody has to wonder what was dropped.
    const MATERIAL = 0.005;
    const trim = list => {
        const keep = list.filter(x => x.weight >= MATERIAL);
        const rest = list.length - keep.length;
        const restWeight = share(list.slice(keep.length).reduce((a, x) => a + x.weight, 0) * total);
        return rest ? [...keep, { name: `${rest} smaller`, weight: restWeight, tail: true }] : keep;
    };
    const bucket = key => {
        const m = new Map();
        for (const r of rows) m.set(r[key], (m.get(r[key]) || 0) + r.value);
        return trim([...m].map(([k, v]) => ({ name: k, weight: share(v) }))
            .sort((a, b) => b.weight - a.weight));
    };
    // Sector — the cut the geography weights could not give. A holding with its own Yahoo sector
    // takes it whole; a FUND has no single sector, so its value is split across the fund's own
    // sector weights, scaled to sum to 1 because Yahoo's rows can be off by rounding or omit cash; a
    // holding with neither — gold, crypto trusts — is `Unclassified`, kept as a bucket rather than
    // dropped so the weights still sum to 1. Measured 11 Sep 2026: 98.8% of book value classifiable.
    const bySector = (() => {
        const m = new Map();
        const add = (k, v) => m.set(k, (m.get(k) || 0) + v);
        for (const r of rows) {
            const q = quotes[r.yahoo] || {};
            if (q.sector) { add(q.sector, r.value); continue; }
            const parts = Object.entries(q.fund?.sectors || {}).filter(([, w]) => typeof w === 'number' && w > 0);
            const sum = parts.reduce((a, [, w]) => a + w, 0);
            if (sum > 0) { for (const [k, w] of parts) add(k, r.value * w / sum); continue; }
            add('Unclassified', r.value);
        }
        return trim([...m].map(([k, v]) => ({ name: k, weight: share(v) })).sort((a, b) => b.weight - a.weight));
    })();
    return {
        // No totalGBP since D67: weights are public, the amount is not.
        priced: rows.length,
        of: holdings.length,
        // Per position. `byCompany` differs from this only where a company is held through more
        // than one line — an ADR beside its local listing — which is exactly the case a per-name
        // view understates.
        names: trim(rows.map(r => ({ name: r.yahoo, weight: share(r.value) }))
            .sort((a, b) => b.weight - a.weight)),
        byCompany: bucket('group'),
        byGeography: bucket('geography'),
        // Yahoo's classification files GOOG and META under Communication Services, not Technology,
        // so "megacap tech" is those two sectors together — about half the book on 11 Sep 2026 —
        // and never the Technology line alone, which is what reading the top names by eye gave.
        bySector,
        note: 'weights are fractions of market value in GBP; bySector is Yahoo classification with funds looked through by their own sector weights; Unclassified has neither (gold, crypto trusts)',
    };
}

function scan(state, today) {
    const { prices, history, held, holdings, potPositions, previous } = state;
    const quotes = prices.quotes || {};
    const label = t => (held.has(t) ? 'HELD' : 'watchlist');
    const fired = [], instructions = [], quiet = [], blocked = [];

    const valuation = [];
    for (const [t, q] of Object.entries(quotes)) {
        const entry = state.earnings?.eps?.[t];
        const hit = nearOwnFloor(q, RULES.valuationPctile, entry);
        if (!hit) continue;
        // A stale denominator can flip the answer, so it rides with the signal rather than being
        // something the reader has to remember to check.
        const stale = epsStale(q, entry, today);
        const fwd = state.forward?.names?.[t];
        const trap = valueTrap(fwd);
        valuation.push({ rule: '6.1 valuation', ticker: t, where: label(t), ...hit,
            ...(stale ? { epsStale: stale } : {}),
            ...(state.forward ? { forward: forwardView(fwd) || { why: 'no lens for this name' } } : {}),
            ...(trap ? { valueTrap: trap } : {}) });
    }
    // A dead reading must not look like a clean one: no forward.json, or one older than the prices,
    // is blocked and says why (main() decides; see readForward).
    if (state.forwardWhy) blocked.push({ rule: '6.7 forward reading', why: state.forwardWhy });
    valuation.sort((a, b) => a.vsFloor - b.vsFloor);
    valuation.length ? fired.push(...valuation) : quiet.push('6.1 valuation');

    // §6.8 (D136): a tagged name at or under its forward limit. The limit is the order's ceiling.
    const tagged = thesisTagged(state.watch, state.forward, quotes);
    const led = tagged.filter(x => x.hit).map(x => ({ rule: '6.8 thesis-led', ticker: x.ticker, where: label(x.ticker),
        theses: x.theses, price: x.price, ceiling: { price: x.limit, on: x.limitOn, lens: x.lens },
        forward: forwardView(state.forward.names[x.ticker]) }));
    if (!state.forward) blocked.push({ rule: '6.8 thesis-led', why: 'no forward reading' });
    else if (!tagged.length) blocked.push({ rule: '6.8 thesis-led', why: 'no name in watchlist.json carries a thesis tag' });
    else led.length ? fired.push(...led) : quiet.push('6.8 thesis-led');

    const drops = [];
    for (const [t, q] of Object.entries(quotes)) {
        const hit = fellHard(q);
        if (hit) drops.push({ rule: '6.2 drawdown', ticker: t, where: label(t), hits: hit });
    }
    drops.length ? fired.push(...drops) : quiet.push('6.2 drawdown');

    // §6.3 is scoped to what the POT holds, so it stays blocked rather than quiet until there is
    // a pot. Blocked and quiet are different states and must not be conflated.
    const scanAt = new Date().toISOString();
    const reported = reportedSince(previous?.resultsDue, quotes, today);
    const potHeld = new Set(Object.keys(potPositions?.holdings || {}));
    const forDeepDive = reportedForDeepDive(previous?.reportedSinceDeepDive?.names,
        reported.map(r => ({ ...r, where: potHeld.has(r.ticker) ? 'pot' : label(r.ticker) })),
        state.deepDiveSince || null, scanAt);
    let shadow = [];
    if (!potPositions) {
        blocked.push({ rule: '6.3 results', why: 'the pot holds nothing yet (pot/positions.json absent)' });
        blocked.push({ rule: '6.4 dry powder', why: 'no pot cash balance to read yet' });
        blocked.push({ rule: '6.5 thesis review', why: 'no pot book yet (run npm run pot-book)' });
    } else {
        const rep = reported.filter(r => potHeld.has(r.ticker));
        rep.length ? fired.push(...rep.map(r => ({ rule: '6.3 results', ...r })))
                   : quiet.push('6.3 results');
        const dp = dryPowder(potPositions.cashGBP, previous?.dryPowderAlerted || 0);
        dp ? fired.push({ rule: '6.4 dry powder', ...dp }) : quiet.push('6.4 dry powder');
        shadow = shadowBook(potPositions, quotes, history, today);
        const rev = reviewDue(potPositions, quotes, today);
        rev.length ? fired.push(...rev) : quiet.push('6.5 thesis review');
        // §5.1a (D136): the reference needs the forward limit, so a missing reading blocks the rule
        // rather than measuring every holding from the price paid alone.
        if (!state.forward) blocked.push({ rule: '5.1 sell step', why: 'no forward reading' });
        else {
            const sells = [];
            for (const [t, h] of Object.entries(potPositions.holdings || {})) {
                const s = sellSteps(h, quotes[t], state.forward.names?.[t], prices.rates);
                if (s) sells.push({ rule: '5.1 sell step', ticker: t, where: 'pot', ...s });
            }
            sells.length ? fired.push(...sells) : quiet.push('5.1 sell step');
        }
    }

    const vix = quotes['^VIX'];
    const spx = spxDailyMove(history);
    if (!vix) blocked.push({ rule: '6.6 / 11.1', why: '^VIX not in prices.json' });
    else {
        const shock = marketShock(vix, spx);
        shock ? fired.push({ rule: '6.6 news proxy', hits: shock }) : quiet.push('6.6 news proxy');
        const order = vixStandingOrder(vix);
        if (order) instructions.push({ rule: '11.1 standing order',
            action: `BUY ${order.instrument} with all available pot cash`, ...order });
        else quiet.push('11.1 standing order');
    }

    // Carried into the next run so §6.3 has something to diff against.
    const resultsDue = {};
    for (const [t, q] of Object.entries(quotes)) if (q.earnings?.date) resultsDue[t] = q.earnings.date;

    return {
        generated: scanAt,
        pricesAt: prices.updated || null,
        vix: vix ? { close: vix.price, day: vix['1d'] } : null,
        spxDay: spx,
        fired, instructions, quiet, blocked, resultsDue, shadow,
        // D122: read by the Deep dive. `since` is the full Deep dive the list counts from.
        reportedSinceDeepDive: { since: state.deepDiveSince || null, names: forDeepDive },
        // Where the human book actually sits, so the lanes can weigh concentration and argue for
        // diversification instead of deriving 59 rows of trades themselves.
        book: bookExposure(holdings, quotes, prices.rates),
        world: worldBreadth(prices.countries),
        // §6.7: when the readings were struck and the dollar rate they used, so a reader can tell a
        // fresh reading from a carried one. The readings themselves are in forward.json.
        forward: state.forward ? { updated: state.forward.updated, usdRate: state.forward.usdRate } : null,
        // §6.8: every tagged name, eligible or not, and how far it sits from its forward limit.
        thesisTagged: tagged,
        // §6.7 (D141): names with no valuation lens at all, and no-growth lenses from the industry
        // label on companies whose sales per share keep rising. Settled by a bySymbol row.
        lenses: lensGaps(state.forward),
        macro: macroNotes(prices.macro, prices.macro?.['GBPUSD=X']?.['1y']),
        dryPowderAlerted: fired.find(f => f.rule === '6.4 dry powder')?.level
            ?? previous?.dryPowderAlerted ?? 0,
    };
}

// ---------------------------------------------------------------- run / selftest

// forward.json is written by the same price run as prices.json, so the two carry the same time. One
// more than a day older than the prices means the reading has been failing, and is not used.
function readForward(fwd, pricesAt) {
    if (!fwd?.names) return { why: 'no forward.json (npm run fetch writes it)' };
    const lag = (Date.parse(pricesAt) - Date.parse(fwd.updated)) / 864e5;
    return lag > 1 ? { why: `forward.json is from ${String(fwd.updated).slice(0, 16)}, over a day older than the prices` } : { forward: fwd };
}

function main() {
    const prices = read('prices.json');
    if (!prices) { console.error('no prices.json — run npm run fetch first'); process.exit(1); }
    const fwd = readForward(read('forward.json'), prices.updated);
    const state = {
        forward: fwd.forward || null, forwardWhy: fwd.why || null,
        prices,
        history: read('history.json'),
        earnings: read('earnings.json', { eps: {} }),
        held: new Set((read('holdings.json', { holdings: [] }).holdings || []).map(h => h.yahoo)),
        // The full rows too, not just the ticker set: bookExposure needs qty and the groupings.
        // Sealed since D67; without the passphrase there is no book rather than a book of zeros.
        holdings: (() => { const h = require('./vault').readHoldings(); return h.full ? h.holdings : []; })(),
        potPositions: read('pot/positions.json'),
        // §6.8: only the thesis tags are read from it here.
        watch: read('watchlist.json', []),
        previous: read('signals.json'),
        // D122: when the newest full Deep dive ran, from its ranking's stamp, in whichever folder
        // holds it (D99, D128).
        deepDiveSince: (() => {
            const at = new Map();
            for (const { file, rel } of require('./pot/proposal-files').list()) {
                const m = file.match(/^(\d{4}-\d{2}-\d{2}-\d{4})-ranking\.md$/);
                if (m) at.set(m[1], rel);
            }
            const titleOf = s => { try { return (fs.readFileSync(at.get(s), 'utf8').match(/^# .*$/m) || [''])[0]; } catch { return ''; } };
            return lastFullDeepDive([...at.keys()], titleOf);
        })(),
    };
    const out = scan(state, iso(new Date()));
    fs.writeFileSync('signals.json', JSON.stringify(out, null, 1));

    const pct = n => (n >= 0 ? '+' : '') + (n * 100).toFixed(1) + '%';
    console.log(`signals @ ${out.generated.slice(0, 16).replace('T', ' ')}  (prices ${(out.pricesAt || '?').slice(0, 16).replace('T', ' ')})`);
    if (out.vix) console.log(`  VIX ${out.vix.close} (${pct(out.vix.day)})   S&P ${out.spxDay == null ? '–' : pct(out.spxDay)}`);
    for (const i of out.instructions) console.log(`\n  ** INSTRUCTION — ${i.action}\n     ${i.rule}: VIX closed ${i.close}, threshold ${i.threshold}`);
    const by = out.fired.reduce((a, f) => ((a[f.rule] = a[f.rule] || []).push(f), a), {});
    for (const [rule, list] of Object.entries(by)) {
        console.log(`\n  ${rule} — ${list.length}`);
        for (const f of list.slice(0, 8)) {
            if (f.pctile != null) console.log(`     ${(f.ticker + ' ').padEnd(10)} [${f.cheapOn}] PE ${f.pe.toFixed(1)} = ${ordinal(Math.round(f.pctile*100))} pctile${f.cash?.pctile != null ? `, P/OCF ${f.cash.pocf.toFixed(1)} = ${ordinal(Math.round(f.cash.pctile*100))}` : ', no P/OCF'} (low ${f.floor.toFixed(1)} ${f.floorDate}, median ${f.median.toFixed(1)})${f.ceiling ? `, ceiling ${f.ceiling.price} on ${f.ceiling.on}` : ''}  ${f.where}${f.denominatorDrift ? '  DRIFT?' : ''}${f.oneOff ? '  ONE-OFF? ' + f.oneOff.why : ''}${f.epsStale ? '  STALE EPS' : ''}${f.forward?.vsLimit != null ? `  fwd ${pct(f.forward.vsLimit)} vs limit ${f.forward.limit} (${f.forward.lens})` : ''}${f.valueTrap ? '  VALUE TRAP?' : ''}`);
            else if (f.hits) console.log(`     ${(f.ticker || '').padEnd(10)} ${f.hits.map(h => `${h.window || h.what} ${pct(h.move)}`).join(', ')}  ${f.where || ''}`);
            else if (f.rule === '6.8 thesis-led') console.log(`     ${(f.ticker + ' ').padEnd(10)} [${f.theses.join(', ')}] ${f.price} at or under its forward limit ${f.ceiling.price} (${f.ceiling.lens}, on ${f.ceiling.on})  ${f.where}`);
            else if (f.rule === '5.1 sell step') console.log(`     ${(f.ticker + ' ').padEnd(10)} SELL ${f.shares} of ${f.of}: ${f.steps.map(s => `step ${s.step} ${s.shares} (${s.why})`).join(', ')}; reference ${f.reference}, ${f.referenceIs}`);
            else console.log(`     ${JSON.stringify(f)}`);
        }
        if (list.length > 8) console.log(`     …and ${list.length - 8} more`);
    }
    if (out.quiet.length) console.log(`\n  quiet: ${out.quiet.join(', ')}`);
    if (out.blocked.length) for (const b of out.blocked) console.log(`  blocked: ${b.rule} — ${b.why}`);
    const rd = out.reportedSinceDeepDive;
    console.log(`  reported since the Deep dive of ${rd.since ? rd.since.slice(0, 16).replace('T', ' ') : '–'}: `
        + (rd.names.length ? rd.names.map(r => `${r.ticker} ${r.reported} (${r.where})`).join(', ') : 'none'));
    if (out.lenses?.none.length) console.log(`  no valuation lens: ` + out.lenses.none.map(x => `${x.ticker} (${x.industry || x.type || 'no industry'})`).join(', '));
    if (out.lenses?.doubt.length) console.log(`  no-growth lens on a grower: ` + out.lenses.doubt.map(x => `${x.ticker} (${x.why.match(/\d+ of \d+/)?.[0]})`).join(', '));
    if (out.thesisTagged.length) console.log(`  thesis-tagged: ` + out.thesisTagged.map(x => `${x.ticker} [${x.theses.join(', ')}] `
        + (x.vsLimit != null ? `${pct(x.vsLimit)} vs limit ${x.limit}` : x.why)).join(', '));
    console.log(`\nwrote signals.json (${out.fired.length} fired, ${out.instructions.length} instruction${out.instructions.length === 1 ? '' : 's'})`);
}

function selftest() {
    const assert = require('assert');

    // §6.1 — a percentile of the stock's OWN five-year distribution, not a distance to one week.
    const H = { peWindow: '5y', peHistory: { '5y':
        { low: 20, lowDate: '2022-10-07', p5: 22, median: 30, weeks: 260 } } };
    const at = p => ({ ...H, price: 200, eps: 10, pePctile: p });
    assert.ok(nearOwnFloor(at(0.04)), 'inside the cheapest 10% fires');
    assert.strictEqual(nearOwnFloor(at(0.11)), null, 'outside it does not');
    assert.strictEqual(nearOwnFloor(at(0.10)).pctile, 0.10, 'the boundary is inclusive');
    // The minimum rides along: "how cheap has it actually got" is still worth knowing, it is just
    // not the question that should decide anything.
    const fired = nearOwnFloor(at(0));
    assert.strictEqual(fired.floor, 20);
    assert.strictEqual(fired.floorDate, '2022-10-07');
    assert.strictEqual(fired.window, '5y');
    assert.ok(Math.abs(fired.vsFloor) < 1e-9, 'PE 20 against a floor of 20 sits level with it');
    // Absences are absences, never a signal: no history, no percentile, a loss, no price.
    assert.strictEqual(nearOwnFloor({ price: 200, eps: 10, pePctile: 0 }), null);
    assert.strictEqual(nearOwnFloor({ ...H, price: 200, eps: 10 }), null);
    assert.strictEqual(nearOwnFloor({ ...H, price: 200, eps: -1, pePctile: 0 }), null);
    assert.strictEqual(nearOwnFloor({ ...H, price: 0, eps: 10, pePctile: 0 }), null);
    assert.strictEqual(nearOwnFloor(undefined), null);
    // D71: either multiple fires, and the hit says which; disagreement is flagged, never suppressed.
    {
        const base = { ...H, price: 200, eps: 10, pocf: 12 };
        assert.strictEqual(nearOwnFloor({ ...base, pePctile: 0.5 }), null, 'no cash data: P/E alone decides, as before');
        assert.strictEqual(nearOwnFloor({ ...base, pePctile: 0.5, pocfPctile: 0.05 }).cheapOn, 'cash');
        assert.strictEqual(nearOwnFloor({ ...base, pePctile: 0.05, pocfPctile: 0.05 }).cheapOn, 'both');
        const drift = nearOwnFloor({ ...base, pePctile: 0.02, pocfPctile: 0.6 });
        assert.strictEqual(drift.cheapOn, 'earnings');
        assert.ok(drift.denominatorDrift, 'cheap on P/E, dear on cash is flagged');
        assert.strictEqual(nearOwnFloor({ ...base, pePctile: 0.02, pocfPctile: 0.3 }).denominatorDrift, undefined, 'mildly cheap cash is not drift');
        assert.strictEqual(nearOwnFloor({ ...base, pocf: -3, pePctile: 0.5, pocfPctile: 0.01 }), null, 'negative cash flow is no multiple');
    }
    // D124: the buy ceiling is the higher of the two decile-edge prices, and says which it is.
    {
        // fetch-prices.js publishes the edges at its CEILING_PCTILE; this pins the rule they serve.
        assert.strictEqual(RULES.valuationPctile, 0.10, 'the ceiling is published for 0.10: change CEILING_PCTILE in fetch-prices.js too');
        const q = { ...H, peHistory: { '5y': { ...H.peHistory['5y'], p10: 18.68 } }, price: 15.34, eps: 0.8, pocf: 16.4,
            pePctile: 0.147, pocfPctile: 0.08, peCeiling: 14.57, pocfCeiling: 15.9, pocfP10: 17 };
        assert.deepStrictEqual(nearOwnFloor(q).ceiling, { price: 15.9, on: 'cash', multiple: 17, earnings: 14.57, cash: 15.9 });
        assert.deepStrictEqual(nearOwnFloor({ ...q, pePctile: 0.05, pocfCeiling: 13.24 }).ceiling,
            { price: 14.57, on: 'earnings', multiple: 18.68, earnings: 14.57, cash: 13.24 });
        assert.deepStrictEqual(nearOwnFloor({ ...q, pePctile: 0.05, pocf: -2 }).ceiling,
            { price: 14.57, on: 'earnings', multiple: 18.68, earnings: 14.57 }, 'cash §6.1 cannot read sets no ceiling');
        assert.strictEqual(nearOwnFloor({ ...q, pePctile: 0.05, peCeiling: undefined, pocfCeiling: undefined }).ceiling, undefined,
            'none published: no ceiling, and so no order');
    }

    // §6.2 — either window on its own, and both reported when both trip.
    assert.strictEqual(fellHard({ '7d': -0.14, '1m': -0.24 }), null);
    assert.strictEqual(fellHard({ '7d': -0.15, '1m': 0 }).length, 1);
    assert.strictEqual(fellHard({ '7d': -0.30, '1m': -0.40 }).length, 2);

    // §6.4 — the ladder, and each rung only once.
    assert.strictEqual(dryPowder(700), null);
    assert.strictEqual(dryPowder(750).level, 750);
    assert.strictEqual(dryPowder(999).level, 750);
    assert.strictEqual(dryPowder(1000).level, 1000);
    assert.strictEqual(dryPowder(1000, 1000), null);      // already told you at this level
    assert.strictEqual(dryPowder(1250, 1000).level, 1250);

    // §11.1 — no re-arm, so the only question is the close itself.
    assert.strictEqual(vixStandingOrder({ price: 39.9 }), null);
    assert.strictEqual(vixStandingOrder({ price: 40 }).instrument, 'VUAG.L');
    assert.strictEqual(vixStandingOrder({ price: 82.7 }).close, 82.7);

    // §6.6 — either leg, and neither below its threshold.
    assert.strictEqual(marketShock({ '1d': 0.19 }, -0.024), null);
    assert.strictEqual(marketShock({ '1d': 0.25 }, 0).length, 1);
    assert.strictEqual(marketShock({ '1d': 0 }, -0.03).length, 1);
    assert.strictEqual(marketShock({ '1d': 0.25 }, -0.03).length, 2);
    assert.strictEqual(marketShock({ '1d': 0.1 }, null), null);   // no S&P move is not a fall

    // §6.3 — a date that has passed and is gone means it reported; one still ahead does not.
    const T = '2026-08-28';
    assert.deepStrictEqual(
        reportedSince({ AAA: '2026-08-27', BBB: '2026-09-30' }, { AAA: {}, BBB: { earnings: { date: '2026-09-30' } } }, T),
        [{ ticker: 'AAA', reported: '2026-08-27', next: null }]);
    // Rolled forward to the next period counts as reported, and carries the new date.
    assert.deepStrictEqual(
        reportedSince({ AAA: '2026-08-27' }, { AAA: { earnings: { date: '2026-11-20' } } }, T),
        [{ ticker: 'AAA', reported: '2026-08-27', next: '2026-11-20' }]);
    assert.deepStrictEqual(reportedSince(null, {}, T), []);

    // spxDailyMove ignores the nulls the aligned series carries for non-trading days.
    assert.ok(Math.abs(spxDailyMove({ closes: { '^GSPC': [100, null, 110] } }) - 0.1) < 1e-9);
    assert.strictEqual(spxDailyMove({ closes: {} }), null);


    // epsStale: the implied reporting lag, not a comparison of dates in different units.
    const T2 = '2026-08-28';
    const quarterly = { quarters: [{ date: '2025-10-31' }, { date: '2026-01-31' }, { date: '2026-04-30' }] };
    // NVDA: next results 2026-11-17 against an EPS running only to 2026-04-26 implies a 114-day
    // reporting lag on a ~91-day cycle. Impossible; it is a period behind.
    const nvda = epsStale({ epsThru: '2026-04-26', earnings: { date: '2026-11-17' } }, quarterly, T2);
    assert.ok(nvda, 'NVDA is a period behind and must be flagged');
    assert.strictEqual(nvda.behind, 1);
    assert.ok(nvda.impliedLag > 100);
    // GOOG-shaped: next 2026-10-28 against 2026-06-30 implies a 29-day lag. Perfectly normal.
    assert.strictEqual(epsStale({ epsThru: '2026-06-30', earnings: { date: '2026-10-28' } }, quarterly, T2), null);
    // The regression this replaced: comparing the inferred report DATE to a period END flagged
    // every current company, because a report always comes after the period it covers.
    assert.strictEqual(epsStale({ epsThru: '2026-06-30', earnings: { date: '2026-11-17' } }, quarterly, T2), null);
    // Two periods behind counts as two.
    assert.strictEqual(epsStale({ epsThru: '2026-01-31', earnings: { date: '2026-11-17' } }, quarterly, T2).behind, 2);
    // No claim without the inputs: no next date, no quarters, or a past date.
    assert.strictEqual(epsStale({ epsThru: '2026-04-26' }, quarterly, T2), null);
    assert.strictEqual(epsStale({ epsThru: '2026-04-26', earnings: { date: '2026-11-17' } }, { quarters: [] }, T2), null);
    assert.strictEqual(epsStale({ epsThru: '2026-04-26', earnings: { date: '2026-01-01' } }, quarterly, T2), null);

// macroNotes: the Sweep's own inferences, computed. Each case below is a line it actually
    // wrote on 28 Aug 2026, turned into arithmetic.
    const M = {
        'DX-Y.NYB': { name: 'Dollar index', group: 'Currency', '1y': 0.019 },
        'GBPUSD=X': { name: 'GBP/USD', group: 'Currency', '1y': 0.002 },
        'USDJPY=X': { name: 'USD/JPY', group: 'Currency', '1y': 0.091 },
        'HG=F': { name: 'Copper', group: 'Commodity', '1y': 0.47, '6m': 0.13, '3m': 0.10 },
        'CL=F': { name: 'Crude', group: 'Commodity', '1y': 0.30, '6m': 0.12, '3m': -0.094 },
        'GC=F': { name: 'Gold', group: 'Commodity', '1y': 0.30, '6m': -0.145, '3m': 0.02 },
        '^N225': { name: 'Nikkei', group: 'Equity', '1y': 0.555, '6m': 0.2, '3m': 0.1 },
    };
    const notes = macroNotes(M, M['GBPUSD=X']['1y']);
    const by = Object.fromEntries(notes.map(n => [n.sym, n]));
    // "Copper +47% with the dollar nearly flat points at demand, not currency."
    assert.ok(Math.abs(by['HG=F'].real - (0.47 - 0.019)) < 1e-9);
    assert.ok(/net of the dollar/.test(by['HG=F'].says));
    // "WTI +30% over a year but −9% over three months — the recent move is cooling."
    assert.strictEqual(by['CL=F'].cooling, -0.094);
    assert.ok(/cooling/.test(by['CL=F'].says));
    // "Gold +30% over a year but −14.5% over six months — reversals, not one clean signal."
    assert.strictEqual(by['GC=F'].mixed, true);
    // "Nikkei +55% locally, but the yen weakened 9% against a dollar flat to sterling."
    assert.ok(Math.abs(by['^N225'].inGBP - (0.555 - 0.091 - 0.002)) < 1e-9);
    assert.ok(/sterling holder/.test(by['^N225'].says));
    // A move too small to be worth saying anything about produces no note at all.
    assert.strictEqual(macroNotes({ 'DX-Y.NYB': { group: 'Currency', '1y': 0.02 },
        'HG=F': { name: 'C', group: 'Commodity', '1y': 0.10, '6m': 0.05, '3m': 0.03 } }, 0), null);
    assert.strictEqual(macroNotes(null, 0), null);
    assert.strictEqual(macroNotes({}, 0), null);

    // Blocked and quiet are different states: with no pot, 6.3/6.4 are blocked, never "clean".
    const s = scan({ prices: { quotes: {} }, history: null, held: new Set(),
        potPositions: null, previous: null }, T);
    assert.ok(s.blocked.some(b => b.rule === '6.3 results'));
    assert.ok(!s.quiet.includes('6.3 results'));
    assert.ok(s.blocked.some(b => b.rule === '6.6 / 11.1'));   // no ^VIX in this fixture

    // bookExposure bySector: an equity takes its own sector, a fund is split across its sector
    // weights, and a holding with neither is Unclassified rather than dropped.
    {
        const assert = require('assert');
        const hold = [
            { yahoo: 'EQ', qty: 1, group: 'Eq', geography: 'US' },
            { yahoo: 'FD', qty: 1, group: 'Fd', geography: 'US' },
            { yahoo: 'AU', qty: 1, group: 'Au', geography: 'Alt' },
        ];
        const q = {
            EQ: { price: 50, currency: 'USD', sector: 'Technology' },
            FD: { price: 40, currency: 'USD', fund: { sectors: { Technology: 0.5, Healthcare: 0.5 } } },
            AU: { price: 10, currency: 'USD' },
        };
        const b = bookExposure(hold, q, { USD: 1, GBP: 1 });
        const w = Object.fromEntries(b.bySector.map(x => [x.name, x.weight]));
        assert.strictEqual(w.Technology, 0.7);       // 50 of the equity + 20 of the fund, of 100
        assert.strictEqual(w.Healthcare, 0.2);
        assert.strictEqual(w.Unclassified, 0.1);     // kept, so the weights still sum to 1
        // A fund whose weights do not sum to 1 is scaled, never lost or doubled.
        const aip = { yahoo: 'EQ', qty: 5, group: 'Eq', geography: 'Europe', trades: [{ side: 'BUY', qty: 5, pot: 'Y' }] };
        assert.deepStrictEqual(bookExposure([...hold, aip], q, { USD: 1, GBP: 1 }), b, 'an AIP holding changes no published weight (D152)');
        const b2 = bookExposure([hold[1]], { FD: { price: 40, currency: 'USD', fund: { sectors: { Technology: 0.3, Energy: 0.3 } } } }, { USD: 1, GBP: 1 });
        assert.deepStrictEqual(b2.bySector.map(x => x.weight), [0.5, 0.5]);
    }
    // oneOffRisk reads the best earnings basis: research, then own, then vendor. TW's shape: the
    // vendor's 4.18 sits below its 24.74 floor, the sourced 3.79 sits above it.
    {
        const tw = { price: 101.44, eps: 4.19, normEps: 4.18, peLowRecurring: 24.74 };
        assert.strictEqual(oneOffRisk(tw, null, 30, 0), null);
        const r = oneOffRisk({ ...tw, researchEps: 3.79 }, null, 30, 0);
        assert.strictEqual(r.epsBasis, 'research');
        assert.ok(Math.abs(r.recurringPe - 26.765) < 0.01);
        assert.strictEqual(oneOffRisk({ ...tw, normEpsOwn: 3.79 }, null, 30, 0).epsBasis, 'own');
        // Research wins over own when both exist.
        assert.strictEqual(oneOffRisk({ ...tw, researchEps: 3.79, normEpsOwn: 4.1 }, null, 30, 0).epsBasis, 'research');
    }
    // D122: a report is carried until a full Deep dive has run after the scan that saw it.
    {
        const seen = '2026-11-12T12:45:08.066Z';
        const carried = [{ ticker: '0823.HK', reported: '2026-11-12', next: null, where: 'watchlist', seen }];
        assert.strictEqual(reportedForDeepDive(carried, [], '2026-11-12T06:52:00Z', 'x').length, 1, 'kept: no Deep dive since');
        assert.strictEqual(reportedForDeepDive(carried, [], '2026-11-13T06:52:00Z', 'x').length, 0, 'dropped once one has run');
        const both = reportedForDeepDive(carried, [{ ticker: '0823.HK', reported: '2026-11-12' }, { ticker: 'UU.L', reported: '2026-11-12' }],
            '2026-11-12T06:52:00Z', '2026-11-12T21:15:07Z');
        assert.deepStrictEqual(both.map(r => r.ticker + ' ' + r.seen), ['0823.HK ' + seen, 'UU.L 2026-11-12T21:15:07Z'], 'no duplicate, first sighting kept');
        assert.strictEqual(reportedForDeepDive(null, [{ ticker: 'A', reported: '2026-11-12' }], null, 's').length, 1, 'no Deep dive yet: keep all');
        const titles = { '2026-11-12-0652': '# Deep dive, 12 November', '2026-11-12-2149': '# Deep dive, 12 November 2026, 21:49 UTC: Rolls-Royce, ad hoc. No order' };
        assert.strictEqual(lastFullDeepDive(Object.keys(titles), s => titles[s]), '2026-11-12T06:52:00Z', 'an ad hoc run does not count');
        assert.strictEqual(lastFullDeepDive([], () => ''), null);
        // Wired through scan(): the 6.3 holding signal still fires, and every report joins the list.
        const s = scan({ prices: { quotes: { EUZ: { price: 1 }, UU: { price: 1 } } }, history: null, held: new Set(), holdings: [],
            potPositions: { holdings: { EUZ: {} }, cashGBP: 0 }, deepDiveSince: '2026-11-12T06:52:00Z',
            previous: { resultsDue: { EUZ: '2026-11-12', UU: '2026-11-12' }, reportedSinceDeepDive: { names: carried } } }, '2026-11-13');
        assert.deepStrictEqual(s.fired.filter(f => f.rule === '6.3 results').map(f => f.ticker), ['EUZ']);
        assert.deepStrictEqual(s.reportedSinceDeepDive.names.map(r => r.ticker + ' ' + r.where), ['0823.HK watchlist', 'EUZ pot', 'UU watchlist']);
    }
    // §6.7 (D134): the reading rides on a §6.1 hit, and a price above its forward limit is annotated,
    // never removed. A missing or stale forward.json is blocked, never silently clean.
    {
        const q = { ...H, price: 200, eps: 10, pePctile: 0.05 };
        const above = { lens: 'reverse_dcf', r: 0.1, limit: 150, limitOn: 'cash', vsLimit: 0.3333,
            cash: { base: { on: 'free cash flow', value: 8 }, assumes: 0.12, evidence: { g: 0.06 }, limit: 150 } };
        const run = (forward, forwardWhy = null) => scan({ prices: { quotes: { X: q } }, history: null, held: new Set(),
            holdings: [], potPositions: null, previous: null, forward, forwardWhy }, T);
        const hit = run({ names: { X: above } }).fired.find(f => f.rule === '6.1 valuation');
        assert.ok(hit, 'still fires: an annotation, not a veto');
        assert.strictEqual(hit.forward.cash.assumes, 0.12);
        assert.ok(hit.valueTrap.why.startsWith('33% above its forward limit'));
        const below = run({ names: { X: { ...above, vsLimit: -0.1 } } }).fired.find(f => f.rule === '6.1 valuation');
        assert.strictEqual(below.valueTrap, undefined, 'below its limit: no flag');
        assert.deepStrictEqual(run({ names: {} }).fired[0].forward, { why: 'no lens for this name' });
        const blocked = run(null, 'no forward.json');
        assert.ok(blocked.blocked.some(b => b.rule === '6.7 forward reading'));
        assert.strictEqual(blocked.fired[0].forward, undefined);
        assert.ok(readForward({ names: {}, updated: '2026-12-04T10:00Z' }, '2026-12-06T10:00Z').why.includes('over a day older'));
        assert.ok(readForward({ names: {}, updated: '2026-12-06T09:59Z' }, '2026-12-06T10:00Z').forward);
        assert.ok(readForward(null, 'x').why.startsWith('no forward.json'));
    }
    // §6.8 (D136): a tagged name at or under its forward limit fires, with the limit as its ceiling;
    // every tagged name is listed with how far it is from its limit.
    {
        const fwd = { names: { X: { lens: 'reverse_dcf', limit: 150, limitOn: 'cash', vsLimit: -0.0667 },
            Z: { lens: 'pe_growth', limit: 100, limitOn: 'earnings', vsLimit: 1.5 } } };
        const watch = [{ yahoo: 'X', theses: ['T3'] }, { yahoo: 'Y' }, { yahoo: 'Z', theses: ['T1'] }, { yahoo: 'W', theses: ['T2'] }];
        const quotes = { X: { price: 140, currency: 'USD' }, Z: { price: 250, currency: 'USD' }, W: { price: 9 } };
        const s = scan({ prices: { quotes }, history: null, held: new Set(), holdings: [], potPositions: null,
            previous: null, forward: fwd, watch }, T);
        const led = s.fired.filter(f => f.rule === '6.8 thesis-led');
        assert.deepStrictEqual(led.map(f => [f.ticker, f.ceiling.price, f.theses[0]]), [['X', 150, 'T3']]);
        assert.deepStrictEqual(s.thesisTagged.map(x => x.ticker), ['X', 'Z', 'W'], 'untagged names are not listed');
        assert.strictEqual(s.thesisTagged[2].why, 'no forward reading');
        assert.ok(scan({ prices: { quotes }, history: null, held: new Set(), holdings: [], potPositions: null,
            previous: null, forward: fwd, watch: [] }, T).blocked.some(b => b.rule === '6.8 thesis-led'), 'no tags: blocked, not quiet');
    }
    // §5.1a (D136): the sell steps, from the trades alone. $1 = £0.80 here.
    {
        const rates = { USD: 1, GBP: 1.25 };
        const buy = (qty, price, date = '2026-01-05') => ({ date, side: 'BUY', qty, price, gbp: qty * price * 0.8 });
        const h = (trades, currency = 'USD') => ({ qty: trades.reduce((a, t) => a + (t.side === 'SELL' ? -t.qty : t.qty), 0), currency, trades });
        const q = price => ({ price, currency: 'USD' });
        const lim = limit => ({ lens: 'reverse_dcf', limit });
        // D139: step 1 at +50% on the cost in pounds, the cost back in whole shares.
        let s = sellSteps(h([buy(4, 100)]), q(160), lim(100), rates);
        assert.deepStrictEqual([s.shares, s.steps.map(x => x.step)], [2, [1]], 'floor(£320 / £128) = 2');
        assert.strictEqual(sellSteps(h([buy(4, 100)]), q(149), lim(100), rates), null, '+49% is not yet');
        // A limit above the price paid: step 1 at +50% on cost, step 2 at +50% on the limit, step 3 at +100%.
        s = sellSteps(h([buy(4, 100)]), q(160), lim(120), rates);
        assert.deepStrictEqual(s.steps.map(x => [x.step, x.shares]), [[1, 2]], 'step 2 waits for $180');
        s = sellSteps(h([buy(4, 100)]), q(250), lim(120), rates);
        assert.deepStrictEqual(s.steps.map(x => [x.step, x.shares]), [[1, 1], [2, 1], [3, 2]]);
        // The reference is the price paid (limit at or under it): step 2 would be step 1's moment, so the
        // rest waits for +100%.
        s = sellSteps(h([buy(4, 100)]), q(210), lim(100), rates);
        assert.deepStrictEqual(s.steps.map(x => [x.step, x.shares]), [[1, 1], [3, 3]]);
        // MWA: bought above its limit, so nothing at +2%; at +50% the cost back, 6 of 10 shares.
        assert.strictEqual(sellSteps(h([buy(10, 23.48)]), q(23.95), lim(8.83), rates), null);
        assert.deepStrictEqual(sellSteps(h([buy(10, 23.48)]), q(35.3), lim(8.83), rates).steps.map(x => [x.step, x.shares]), [[1, 6]]);
        // One share: step 1 rounds to none and is skipped; held until +100%.
        assert.strictEqual(sellSteps(h([buy(1, 100)]), q(160), lim(100), rates), null);
        assert.deepStrictEqual(sellSteps(h([buy(1, 100)]), q(205), lim(100), rates).steps.map(x => [x.step, x.shares]), [[1, 0], [3, 1]]);
        // After step 1: step 2 next where the limit is above the price paid, else step 3.
        const sold = h([buy(4, 100), { date: '2026-06-01', side: 'SELL', qty: 2, price: 160, gbp: 256 }]);
        assert.deepStrictEqual(sellSteps(sold, q(190), lim(120), rates).steps.map(x => [x.step, x.shares]), [[2, 1]]);
        assert.strictEqual(sellSteps(sold, q(190), lim(100), rates), null, 'reference is the price paid: step 3 at +100%');
        // No forward limit: step 1 only, which needs no reference.
        assert.deepStrictEqual(sellSteps(h([buy(4, 100)]), q(250), null, rates).steps.map(x => [x.step, x.shares]), [[1, 1]]);
        // Pence: the Tradelog's Gbpence is the quote's GBp.
        s = sellSteps(h([{ date: '2026-01-05', side: 'BUY', qty: 3, price: 1000, gbp: 30 }], 'Gbpence'),
            { price: 1600, currency: 'GBp' }, lim(1000), { USD: 1, GBP: 1.25 });
        assert.deepStrictEqual([s.shares, s.referenceIs], [1, 'forward limit (reverse_dcf)'], 'floor(£30 / £16) = 1');
        // Wired into the scan for pot holdings, and blocked without a forward reading.
        const pot = { cashGBP: 0, proposals: [], holdings: { X: h([buy(4, 100)]) } };
        const run = forward => scan({ prices: { quotes: { X: q(160) }, rates }, history: null, held: new Set(), holdings: [],
            potPositions: pot, previous: null, forward, watch: [] }, T);
        assert.strictEqual(run({ names: { X: lim(100) } }).fired.find(f => f.rule === '5.1 sell step').shares, 2);
        assert.ok(run(null).blocked.some(b => b.rule === '5.1 sell step'));
    }
    // §6.7 (D141): lens gaps, from forward.json.
    {
        const g = lensGaps({ noLens: [{ ticker: 'B', industry: 'Leisure' }], names: { A: { lens: 'epv_midcycle', lensDoubt: 'sales per share rose in 9 of 10 filed years' }, C: { lens: 'reverse_dcf' } } });
        assert.deepStrictEqual([g.none.map(x => x.ticker), g.doubt.map(x => x.ticker)], [['B'], ['A']]);
        assert.strictEqual(lensGaps(null), null);
        assert.strictEqual(forwardView({ lens: 'epv_midcycle', lensDoubt: 'x', limit: 1, vsLimit: 0 }).lensDoubt, 'x');
    }
    console.log('selftest ok');
}

if (process.argv.includes('--selftest')) selftest();
else if (require.main === module) main();
module.exports = { nearOwnFloor, oneOffRisk, epsStale, macroNotes, worldBreadth, fellHard, dryPowder, vixStandingOrder, marketShock, reportedSince, reportedForDeepDive, lastFullDeepDive, forwardView, valueTrap, readForward, thesisTagged, lensGaps, sellSteps, scan, RULES };
