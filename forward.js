#!/usr/bin/env node
// What today's price assumes, by a lens that fits the business (O8, D134). Pure and dependency-free;
// fetch-prices.js calls `reading` for every name on every refresh, and signals.js reads the result.
//
// §6.1 asks whether a name is cheap against its own past. That cannot see a re-rating: a thesis is a
// bet that the future will not look like the past, and its winners leave their cheapest decile just
// as the evidence arrives. This asks the other question, what the price assumes about the future, and
// sets that against what the filings show. Each lens gives a FORWARD LIMIT: the price at which the
// two meet. Above it the price assumes more than the evidence; below it, less.
//
// Every setting below is a rule in strategy.md §6.7. Change it there first.

const YEARS = 10;              // the fade: growth steps from the credited rate to LONG_RUN, reaching it in year ten (D144)
const LONG_RUN = 0.03;         // from then on: ~2% inflation target + 1% real growth
const MAX_CREDIT = 0.25;       // the highest starting growth a limit credits (D144; the discount rate until 13 Dec)
const PREMIUM = 0.05;          // over the US 10-year yield, for names that report in dollars
const OTHER_RATE = 0.10;       // a fixed rate for other currencies until their yields are fetched
const MAX_RATE_AGE_DAYS = 5;   // an older yield means no forward figure for a dollar name
const EVIDENCE_YEARS = 3;      // the span dividend growth and the mean return on equity are read over
const GROWTH_SPANS = [5, 4, 3]; // filed years apart that growth is measured over, longest first (D138)
const MIDCYCLE_MAX_YEARS = 5;  // the mid-cycle mean's years: what Yahoo's four or five gave before D138
// EDGAR's older years against Yahoo's, on every year both hold (D138): shares to the 2% an EPS-derived
// count is good to, revenue and income to common within 1%.
const AGREE = { shares: 0.02, rev: 0.01, nic: 0.01 };
const MIN_MIDCYCLE_YEARS = 3;  // fewer filed years than this is not a cycle
const EPS_ROUNDING = 0.02;     // a share count from net income / EPS must be good to 2%

const DAY = 864e5;
const round = (x, p = 4) => (Number.isFinite(x) ? Number(x.toPrecision(p)) : null);

// The discount rate and where it came from. A dollar reporter takes the US 10-year plus the premium,
// and that yield must carry its own time: one more than five days old gives no rate at all, so a
// stale yield can never sit quietly under a fresh price.
function discountRate(reportingCcy, tnx, now = Date.now()) {
    if (reportingCcy !== 'USD') return { r: OTHER_RATE, basis: `fixed ${OTHER_RATE * 100}% for ${reportingCcy || 'an unknown currency'}` };
    if (!(tnx?.price > 0)) return { why: 'no US 10-year yield in this refresh' };
    if (!(tnx.at > 0)) return { why: 'the US 10-year yield carries no time' };
    const ageDays = (now - tnx.at * 1000) / DAY;
    const on = new Date(tnx.at * 1000).toISOString().slice(0, 10);
    if (ageDays > MAX_RATE_AGE_DAYS) return { why: `the US 10-year yield is from ${on}, more than ${MAX_RATE_AGE_DAYS} days old` };
    return { r: round(tnx.price / 100 + PREMIUM), basis: `US 10-year ${tnx.price}% on ${on} + ${PREMIUM * 100}`, on };
}

// Value per share of a stream starting at `base` whose growth starts from g and steps in equal
// amounts to LONG_RUN, reaching it in year YEARS, then LONG_RUN forever, discounted at r (D144). A
// fade, not one rate held: fast growth persisted but slowed in our own US filers (9.9% to 25% a year
// over five years went on to a median of 10% to 23% over the next five), and a decline fades back
// the same way. Over the first five years the fade credits about 0.7g + 0.9 points.
function presentValue(base, g, r) {
    let pv = 0, cf = base;
    for (let t = 1; t <= YEARS; t++) { cf *= 1 + g + (LONG_RUN - g) * t / YEARS; pv += cf / (1 + r) ** t; }
    return pv + cf * (1 + LONG_RUN) / (r - LONG_RUN) / (1 + r) ** YEARS;
}

// The starting growth at which that value equals the price: what the price assumes, faded the same
// way as the evidence is, so the two compare like for like. presentValue rises with g, so bisection; outside
// −50%..+100% a year the answer says nothing useful, and null says so.
function impliedGrowth(price, base, r) {
    if (!(price > 0) || !(base > 0) || !(r > LONG_RUN)) return null;
    let lo = -0.5, hi = 1;
    if (presentValue(base, lo, r) > price || presentValue(base, hi, r) < price) return null;
    for (let i = 0; i < 100; i++) {
        const mid = (lo + hi) / 2;
        presentValue(base, mid, r) < price ? (lo = mid) : (hi = mid);
    }
    return (lo + hi) / 2;
}

// Yearly growth between two filed years, both positive. Years apart is measured from the fiscal year
// ends, not counted, so a missing year cannot pass for one.
function cagr(from, to) {
    if (!(from?.v > 0) || !(to?.v > 0)) return null;
    const years = (Date.parse(to.fy) - Date.parse(from.fy)) / (365.25 * DAY);
    return years >= 1.5 ? (to.v / from.v) ** (1 / years) - 1 : null;
}

// Filed years as per-share figures in the QUOTE's currency. Each year divides by its own share count
// (income to common over diluted EPS), so issuing shares counts against growth per share: a company
// that doubles its profit by doubling its shares has grown nothing for a holder. A count is used only
// where EPS is large enough that its rounding moves the count by under 2%: half a unit in its last
// decimal, at least two decimals (4.9 is read as 4.90; NVDA's 0.174 for FY2023 as filed to three).
//
// `entry` is an earnings.json entry on today's share basis (fetch-prices' fundEps), `cap` its capital
// facts by fiscal year end (EDGAR or Yahoo), `toQuote` the reporting-to-quote currency factor.
//
// D138: Yahoo holds four fiscal years, so a US filer's earlier years come from EDGAR (capital.json's
// `shares`, `rev` and `nic`). Each of the three is used only where it agrees with Yahoo on every year
// both hold, and on at least two (edgarAgrees): one shared year proves nothing about the share basis,
// and a receipt (Yahoo per ADS, EDGAR per ordinary share) or a tag that means something else for one
// filer fails here rather than being spliced in. A Yahoo year with no share count of its own (a
// backfilled year carries revenue and income, never EPS) takes EDGAR's on the same terms.
const halfUnit = x => 0.5 * 10 ** -Math.max((String(Math.abs(x)).split('.')[1] || '').length, 2);
function edgarAgrees(rows) {
    const out = {};
    for (const [k, tol] of Object.entries(AGREE)) {
        const pairs = rows.map(r => [k === 'shares' ? r.shares : k === 'nic' ? r.inc : r.y.rev, r.c[k]])
            .filter(([a, b]) => Number.isFinite(a) && a !== 0 && Number.isFinite(b));
        out[k] = pairs.length >= 2 && pairs.every(([a, b]) => Math.abs(b / a - 1) <= tol);
    }
    return out;
}
function perShareYears(entry, cap, toQuote) {
    const ends = Object.keys(cap || {}).sort();
    const near = d => ends.find(e => Math.abs(Date.parse(e) - Date.parse(d)) <= 14 * DAY);
    const yahoo = (entry?.years || []).filter(y => y.date).sort((a, b) => a.date.localeCompare(b.date)).map(y => {
        const inc = Number.isFinite(y.nic) ? y.nic : y.ni;
        const shares = Number.isFinite(inc) && inc !== 0 && Number.isFinite(y.eps) && y.eps !== 0
            && Math.sign(inc) === Math.sign(y.eps) && halfUnit(y.eps) / Math.abs(y.eps) <= EPS_ROUNDING ? inc / y.eps : null;
        return { y, inc, shares, c: cap?.[near(y.date)] || {} };
    });
    const ok = edgarAgrees(yahoo);
    const first = yahoo.length ? Date.parse(yahoo[0].y.date) - 14 * DAY : -Infinity;
    const older = ok.shares ? ends.filter(e => Date.parse(e) < first && cap[e].shares > 0).map(e => {
        const c = cap[e];
        return { y: { date: e, rev: ok.rev ? c.rev : undefined }, inc: ok.nic && Number.isFinite(c.nic) ? c.nic : null,
            shares: c.shares, c, edgar: true };
    }) : [];
    const filled = yahoo.map(r => (r.shares || !ok.shares || !(r.c.shares > 0) ? r : { ...r, shares: r.c.shares, edgar: true }));
    // Only the unbroken run back from Yahoo's oldest year: an older year whose share count or revenue
    // per share is under half or over twice the next newer one's ends the run there. MWA tags
    // `Revenues` for FY2011 to FY2013 at about $0.05 a share, a different line from the $7 either side,
    // and agreement on the recent years cannot see that.
    const jump = (a, b) => a > 0 && b > 0 && (a / b > 2 || a / b < 0.5);
    const revPs = x => (Number.isFinite(x?.y?.rev) && x.shares ? x.y.rev / x.shares : null);
    const run = [];
    for (const r of [...older].reverse()) {
        const next = run[0] || filled[0];
        if (next && (jump(r.shares, next.shares) || jump(revPs(r), revPs(next)))) break;
        run.unshift(r);
    }
    return [...run, ...filled].map(({ y, inc, shares, c, edgar }) => {
        const ps = v => (shares && Number.isFinite(v) ? v / shares * toQuote : null);
        const fcf = Number.isFinite(c.cfo) && Number.isFinite(c.capex) ? c.cfo - Math.abs(c.capex) : null;
        return {
            fy: y.date,
            ...(edgar ? { sharesFrom: 'EDGAR' } : {}),
            eps: Number.isFinite(y.eps) ? y.eps * toQuote : edgar ? ps(inc) : null,
            // Yahoo's normalized income: the filed years' counterpart of the recurring EPS a base is
            // taken from, so growth is measured on the same footing as the base it is applied to.
            norm: ps(y.norm),
            fcf: ps(fcf), rev: ps(y.rev), bv: c.equity > 0 ? ps(c.equity) : null,
            // D135: stock pay is a cost. Null where it is not on file, never read as zero.
            sbc: ps(c.sbc), fcfNet: fcf != null && Number.isFinite(c.sbc) ? ps(fcf - c.sbc) : null,
            roe: c.equity > 0 && Number.isFinite(inc) ? inc / c.equity : null,
        };
    });
}

// Growth on one per-share field: the newest year against the one about `span` years before it.
function growthOn(years, field, span = GROWTH_SPANS.at(-1)) {
    const have = years.filter(y => Number.isFinite(y[field]));
    const to = have.at(-1);
    if (!to) return null;
    const target = Date.parse(to.fy) - span * 365.25 * DAY;
    const from = have.find(y => Math.abs(Date.parse(y.fy) - target) <= 45 * DAY);
    const g = from && cagr({ fy: from.fy, v: from[field] }, { fy: to.fy, v: to[field] });
    return g == null ? null : { g, years: span, from: from.fy, to: to.fy, start: from[field], end: to[field] };
}
// The longest span in GROWTH_SPANS the field has.
const longestGrowth = (years, field) => GROWTH_SPANS.map(s => growthOn(years, field, s)).find(Boolean) || null;

// Dividends per share over the latest twelve months against the same twelve months three years
// earlier, from the payments themselves (gross, quote currency, today's share basis).
function payoutGrowth(ex, today) {
    const end = Date.parse(today);
    const sum = (a, b) => (ex || []).filter(([d]) => Date.parse(d) > a && Date.parse(d) <= b).reduce((s, [, x]) => s + x, 0);
    const now = sum(end - 365 * DAY, end);
    const then = sum(end - (365 * (EVIDENCE_YEARS + 1)) * DAY, end - 365 * EVIDENCE_YEARS * DAY);
    if (!(now > 0)) return { now: 0 };
    const g = then > 0 ? (now / then) ** (1 / EVIDENCE_YEARS) - 1 : null;
    return { now, then, g };
}

// The lens for a name: bySymbol, then byType, then byIndustry (valuation-lenses.json). A lens that
// is judgement only (sum_of_parts, peers) hands over to its check where that one has arithmetic.
const ARITHMETIC = new Set(['reverse_dcf', 'pe_growth', 'epv_midcycle', 'pb_roe', 'yield_growth']);
// `from` says which list gave it (D141): a lens set for the symbol was a judgement about that
// company; one from the industry label was not.
function lensFor(t, quote, lenses) {
    const [spec, from] = lenses?.bySymbol?.[t] ? [lenses.bySymbol[t], 'symbol']
        : quote?.type && lenses?.byType?.[quote.type] ? [lenses.byType[quote.type], 'type']
        : quote?.industry && lenses?.byIndustry?.[quote.industry] ? [lenses.byIndustry[quote.industry], 'industry'] : [null];
    if (!spec) return null;
    const use = ARITHMETIC.has(spec.lens) ? spec.lens : ARITHMETIC.has(spec.check) ? spec.check : null;
    return { lens: spec.lens, check: spec.check || null, uses: use, from };
}

// D141: a no-growth lens taken from the industry label, on a company whose sales per share rose in
// at least three of every four filed years over four or more, is flagged `lensDoubt`. That is the
// test MWA failed: sales per share up in 9 of 10 years, while the mid-cycle mean averaged two weak-
// margin years in as normal. Flagged, never switched: the lens is a judgement, set per symbol in
// valuation-lenses.json, and a lens set there is not flagged again.
const DOUBT = { minChanges: 4, share: 0.75 };
function salesRecord(years) {
    const rev = years.filter(y => y.rev > 0);
    let up = 0;
    for (let i = 1; i < rev.length; i++) if (rev[i].rev > rev[i - 1].rev) up++;
    return { up, of: Math.max(rev.length - 1, 0) };
}
function lensDoubt(lf, years) {
    if (lf.from !== 'industry' || lf.uses !== 'epv_midcycle') return {};
    const s = salesRecord(years);
    return s.of >= DOUBT.minChanges && s.up / s.of >= DOUBT.share
        ? { lensDoubt: `sales per share rose in ${s.up} of ${s.of} filed years: a grower, which the no-growth lens averages as a cyclical` }
        : {};
}

// The recurring earnings ladder signals.js oneOffRisk already reads: the Deep dive's sourced
// company-adjusted EPS, then filed less cited one-offs, then Yahoo's normalized. Trailing, quote currency.
function recurringEps(q) {
    return q.researchEps > 0 ? [q.researchEps, 'research'] : q.normEpsOwn > 0 ? [q.normEpsOwn, 'own']
        : q.normEps > 0 ? [q.normEps, 'vendor recurring'] : [null, null];
}

// Growth the forecast years can be credited with: the LOWER of the per-share growth in the base and
// in revenue. Cash or earnings growing faster than sales is margin widening, which runs out; five
// years at that rate would credit five more years of it. Earnings growth is read on normalized income where
// the filings carry it, reported EPS where not.
//
// D138: over the longest span the filings allow, five years apart, else four, else three, with
// revenue over the same span; `years` says which. A span where only the base reaches is taken only
// when no span has both. Within a span, normalized income before reported EPS.
const LABEL = { fcf: 'free cash flow', fcfNet: 'free cash flow less stock pay', eps: 'EPS' };
function evidenced(years, field) {
    const keys = field === 'eps' ? ['norm', 'eps'] : [field];
    for (const withSales of [true, false]) {
        for (const span of GROWTH_SPANS) {
            for (const key of keys) {
                const on = growthOn(years, key, span);
                const sales = on && growthOn(years, 'rev', span);
                if (!on || (withSales && !sales)) continue;
                const g = sales ? Math.min(on.g, sales.g) : on.g;
                return { g: round(g), on: key, years: span, [key]: round(on.g), rev: sales ? round(sales.g) : null,
                    from: on.from, to: on.to, limitedBy: sales && sales.g < on.g ? 'revenue' : key };
            }
        }
    }
    return { why: `no ${LABEL[field] || field} per share at least three filed years apart` };
}

// The limit credits at most MAX_CREDIT as its starting growth (D144). Until 13 Dec it credited at most
// the discount rate, which priced every name growing faster than that at the same 20 times its base:
// a 12% grower and a 68% one got one limit. The cap that remains stops a hot streak deciding the
// answer: NVDA's 204% a year over three filed years, run for ten (as built, D134), put its limit at
// $3.2m a share. The uncapped figure stays beside it. Decline is not floored: crediting it in full
// only lowers a limit.
//
// `mean` is the base's own average over the filed years the growth is measured across, so a reader
// can see whether the base year is high or low for this company without a threshold deciding it.
function dcf(price, base, baseOn, years, r, field) {
    const ev = evidenced(years, field);
    const assumes = impliedGrowth(price, base.v, r);
    const credited = ev.g == null ? null : Math.min(ev.g, MAX_CREDIT);
    const limit = credited != null ? presentValue(base.v, credited, r) : null;
    const key = ev.on || field;
    const span = years.filter(y => Number.isFinite(y[key]) && (!ev.from || y.fy >= ev.from));
    const mean = span.length > 1 ? span.reduce((s, y) => s + y[key], 0) / span.length : null;
    return {
        base: { on: baseOn, fy: base.fy || null, value: round(base.v),
            ...(base.stockPay != null ? { beforeStockPay: round(base.before), stockPay: round(base.stockPay) } : {}),
            ...(mean != null ? { mean: round(mean), years: span.length } : {}) },
        assumes: assumes == null ? null : round(assumes),
        ...(assumes == null ? { assumesWhy: 'outside -50% to +100% a year' } : {}),
        evidence: { ...ev, ...(ev.g > MAX_CREDIT ? { credited: round(credited) } : {}) },
        limit: round(limit), vsLimit: limit > 0 ? round(price / limit - 1) : null,
    };
}

// The cash figure a reading uses (D135): free cash flow less stock pay where stock pay is on file for
// the newest cash year AND for a year about three before it, so the base and its growth are one
// figure; plain free cash flow otherwise, and the base says so. Yahoo carries no stock pay for
// most names outside the US.
function cashField(years) {
    const newest = [...years].reverse().find(y => Number.isFinite(y.fcf));
    if (!newest || !Number.isFinite(newest.fcfNet)) return 'fcf';
    return GROWTH_SPANS.some(span => {
        const target = Date.parse(newest.fy) - span * 365.25 * DAY;
        return years.some(y => Number.isFinite(y.fcfNet) && Math.abs(Date.parse(y.fy) - target) <= 45 * DAY);
    }) ? 'fcfNet' : 'fcf';
}

// One name's reading. Inputs: the quote (price, currency, eps, recurring EPS), its per-share filed
// years, its dividend payments, the rate. Returns null when the name has no lens with arithmetic.
function reading({ t, quote, years, ex, rate, lenses, today }) {
    const lf = lensFor(t, quote, lenses);
    if (!lf?.uses) return lf ? { lens: lf.lens, why: 'judgement, in the Deep dive' } : null;
    const out = { lens: lf.uses, ...(lf.uses !== lf.lens ? { primaryLens: lf.lens } : {}) };
    if (rate?.r == null) return { ...out, why: rate?.why || 'no discount rate' };
    Object.assign(out, { r: rate.r, rate: rate.basis });
    const price = quote.price;
    const latest = f => [...years].reverse().find(y => Number.isFinite(y[f]));

    if (lf.uses === 'reverse_dcf' || lf.uses === 'pe_growth') {
        // Two bases, each with its own evidence: free cash flow per share (the latest filed year)
        // and recurring EPS (trailing). The limit is the HIGHER of the two, saying which, as §8.1's
        // ceiling is the higher of its P/E and P/OCF prices. Either alone misleads somewhere: PANW's
        // recurring EPS of $0.58 against $3.05 of free cash flow less stock pay (acquired intangibles
        // weigh on the one, not the other) put the growth its price implies at 61% a year against 35%;
        // AZN.L's heavy reinvestment does the reverse, 14% on the cash against 7% on earnings.
        // pe_growth adds the P/E per point of earnings growth beside the limit, never instead of it.
        const cf = cashField(years);
        const fcf = latest(cf);
        const [rec, recOn] = recurringEps(quote);
        const cashOn = cf === 'fcfNet' ? LABEL.fcfNet : 'free cash flow (no stock pay on file)';
        const cash = fcf?.[cf] > 0 ? dcf(price, { fy: fcf.fy, v: fcf[cf], ...(cf === 'fcfNet' ? { before: fcf.fcf, stockPay: fcf.sbc } : {}) },
            cashOn, years, rate.r, cf) : null;
        const earnings = rec > 0 ? dcf(price, { v: rec }, `trailing ${recOn} EPS`, years, rate.r, 'eps') : null;
        if (!cash && !earnings) return { ...out, why: 'neither free cash flow nor recurring earnings per share is positive' };
        const sides = [['cash', cash], ['earnings', earnings]].filter(([, s]) => s?.limit > 0);
        const [on, best] = sides.sort((a, b) => b[1].limit - a[1].limit)[0] || [];
        Object.assign(out, { ...(cash ? { cash } : fcf ? { cashWhy: `${cashOn} per share is not positive (${fcf.fy})` } : {}),
            ...(earnings ? { earnings } : {}),
            limit: best ? best.limit : null, limitOn: on || null, vsLimit: best ? best.vsLimit : null,
            ...(best ? {} : { limitWhy: [cash?.evidence?.why, earnings?.evidence?.why].filter(Boolean).join('; ') || 'no limit' }) });
        if (lf.uses === 'pe_growth' && rec > 0) {
            const eg = earnings.evidence;
            Object.assign(out, { pe: round(price / rec), peOn: recOn,
                peg: eg.g > 0 ? round(price / rec / (eg.g * 100), 3) : null });
        }
        return out;
    }
    if (lf.uses === 'epv_midcycle') {
        // Mid-cycle earnings valued with no growth: the price above that is paying for growth.
        Object.assign(out, lensDoubt(lf, years));
        const eps = years.filter(y => Number.isFinite(y.eps)).slice(-MIDCYCLE_MAX_YEARS);
        if (eps.length < MIN_MIDCYCLE_YEARS) return { ...out, why: `${eps.length} filed years of EPS, under ${MIN_MIDCYCLE_YEARS}` };
        const mid = eps.reduce((s, y) => s + y.eps, 0) / eps.length;
        if (!(mid > 0)) return { ...out, why: 'mid-cycle EPS is not positive' };
        const limit = mid / rate.r;
        const sales = longestGrowth(years, 'rev');
        return { ...out, midEps: round(mid), years: eps.length, from: eps[0].fy, to: eps.at(-1).fy,
            assumes: round(1 - limit / price), assumesIs: 'share of the price paying for growth',
            evidence: { rev: sales ? round(sales.g) : null, ...(sales ? { years: sales.years } : {}) }, limit: round(limit), vsLimit: round(price / limit - 1),
            note: 'net cash is not added: debt is not fetched' };
    }
    if (lf.uses === 'pb_roe') {
        // P/B = (ROE − g) / (r − g), so the price implies ROE = g + P/B × (r − g).
        const b = latest('bv');
        if (!(b?.bv > 0)) return { ...out, why: 'no book value per share' };
        const roes = years.filter(y => Number.isFinite(y.roe)).slice(-EVIDENCE_YEARS);
        const pb = price / b.bv;
        const assumes = LONG_RUN + pb * (rate.r - LONG_RUN);
        const roe = roes.length ? roes.reduce((s, y) => s + y.roe, 0) / roes.length : null;
        const limit = roe > LONG_RUN ? b.bv * (roe - LONG_RUN) / (rate.r - LONG_RUN) : null;
        return { ...out, bv: round(b.bv), bvFy: b.fy, pb: round(pb), assumes: round(assumes), assumesIs: 'return on equity',
            evidence: { roe: round(roe), years: roes.length }, limit: round(limit), vsLimit: limit > 0 ? round(price / limit - 1) : null };
    }
    // yield_growth: P = D0(1 + g) / (r − g), so g = (r − y) / (1 + y), y = D0 / P.
    const pay = payoutGrowth(ex, today);
    if (!(pay.now > 0)) return { ...out, why: 'no dividend in the last twelve months' };
    const y = pay.now / price;
    const ge = pay.g;
    const limit = ge != null && ge < rate.r ? pay.now * (1 + ge) / (rate.r - ge) : null;
    return { ...out, dps: round(pay.now), yield: round(y), assumes: round((rate.r - y) / (1 + y)), assumesIs: 'payout growth a year',
        evidence: { dps: ge == null ? null : round(ge), dpsThen: round(pay.then) }, limit: round(limit),
        vsLimit: limit > 0 ? round(price / limit - 1) : null };
}

module.exports = { YEARS, LONG_RUN, MAX_CREDIT, PREMIUM, OTHER_RATE, MAX_RATE_AGE_DAYS, discountRate, presentValue, impliedGrowth,
    cagr, perShareYears, edgarAgrees, growthOn, GROWTH_SPANS, payoutGrowth, lensFor, salesRecord, reading };

if (require.main === module && process.argv.includes('--selftest')) {
    const assert = require('assert');
    const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
    // Starting at LONG_RUN there is nothing to fade: the closed form of 3% for ever.
    assert.strictEqual(YEARS, 10, 'growth fades over ten years (D144)');
    near(presentValue(1, 0.03, 0.10), 1.03 / 0.07, 1e-9, 'presentValue at g = LONG_RUN');
    // From 13%, growth steps down a point a year: 12% in year one, 3% in year ten.
    let cf = 1, want = 0; for (let t = 1; t <= 10; t++) { cf *= 1 + 0.13 - 0.01 * t; want += cf / 1.1 ** t; }
    want += cf * 1.03 / 0.07 / 1.1 ** 10;
    near(presentValue(1, 0.13, 0.10), want, 1e-9, 'the fade, worked by hand');
    // D144: two names growing faster than the rate no longer get one limit.
    assert.ok(presentValue(1, 0.20, 0.1) > presentValue(1, 0.12, 0.1) * 1.2, 'a 20% grower is worth more than a 12% one');
    near(impliedGrowth(presentValue(2, 0.12, 0.1), 2, 0.1), 0.12, 1e-9, 'impliedGrowth inverts presentValue');
    assert.strictEqual(impliedGrowth(100, -1, 0.1), null, 'no growth from a negative base');
    assert.strictEqual(impliedGrowth(1e9, 1, 0.1), null, 'past +100% a year is null');
    // The rate: a stale or untimed yield gives no rate for a dollar name, a fixed one for others.
    const now = Date.parse('2026-12-06T10:00:00Z');
    const fri = Date.parse('2026-12-04T21:00:00Z') / 1000;
    assert.deepStrictEqual(discountRate('USD', { price: 5.022, at: fri }, now),
        { r: 0.1002, basis: 'US 10-year 5.022% on 2026-12-04 + 5', on: '2026-12-04' });
    assert.ok(discountRate('USD', { price: 5.022, at: fri - 6 * 86400 }, now).why.includes('more than 5 days'));
    assert.ok(discountRate('USD', { price: 5.022 }, now).why.includes('no time'));
    assert.strictEqual(discountRate('JPY', null, now).r, 0.10);
    // Per-share years: own share count each year, so issuing shares counts against growth.
    const entry = { years: [
        { date: '2023-07-31', eps: 1.00, ni: 100, nic: 100, rev: 1000 },
        { date: '2026-07-31', eps: 1.00, ni: 200, nic: 200, rev: 2000 },   // doubled by doubling shares
    ] };
    const cap = { '2023-07-31': { cfo: 150, capex: 50, equity: 500 }, '2026-07-30': { cfo: 300, capex: -100, equity: 1000 } };
    const ys = perShareYears(entry, cap, 1);
    assert.deepStrictEqual(ys.map(y => y.fcf), [1, 1], 'capex counts whatever its sign; matched within a fortnight');
    near(growthOn(ys, 'rev').g, 0, 1e-12, 'revenue doubled with the shares: no growth per share');
    assert.strictEqual(perShareYears({ years: [{ date: '2026-01-01', eps: 0.1, ni: 10 }] }, {}, 1)[0].fcf, null,
        'EPS too small to give a share count to 2%');
    assert.ok(perShareYears({ years: [{ date: '2023-01-31', eps: 0.174, ni: 4368 }] }, { '2023-01-29': { cfo: 5641, capex: 1833 } }, 1)[0].fcf > 0,
        'three decimals filed: counted');
    // D135: stock pay comes off free cash flow per share, and is never read as zero where absent.
    const withPay = perShareYears(entry, { '2026-07-31': { cfo: 300, capex: 100, sbc: 50 } }, 1);
    assert.strictEqual(withPay[1].fcfNet, 0.75, '(300 − 100 − 50) / 200 shares'); assert.strictEqual(withPay[0].fcfNet, null);
    // A worked reverse DCF: price set at the value of 10% growth on a base of 5; evidence 10% too.
    const yrs = [{ fy: '2023-07-31', fcf: 5 / 1.1 ** 3, rev: 10, eps: 1 }, { fy: '2026-07-31', fcf: 5, rev: 10 * 1.1 ** 3, eps: 1 }];
    const lenses = { bySymbol: { X: { lens: 'reverse_dcf' }, B: { lens: 'pb_roe' }, S: { lens: 'sum_of_parts', check: 'peers' } } };
    const price = presentValue(5, 0.10, 0.1002);
    const rd = reading({ t: 'X', quote: { price }, years: yrs, rate: { r: 0.1002, basis: 'test' }, lenses, today: '2026-12-06' });
    near(rd.cash.assumes, 0.10, 1e-4, 'assumes the growth the price was set at');
    near(rd.cash.evidence.g, 0.10, 1e-4, 'evidence: three years at 10%');
    near(rd.vsLimit, 0, 1e-3, 'at the limit when the two agree');
    // Evidence is the lower of the base's growth and revenue's.
    const fast = [{ fy: '2023-07-31', fcf: 1, rev: 10 }, { fy: '2026-07-31', fcf: 8, rev: 10 * 1.05 ** 3 }];
    const e = reading({ t: 'X', quote: { price: 100 }, years: fast, rate: { r: 0.1 }, lenses, today: '2026-12-06' }).cash.evidence;
    assert.strictEqual(e.limitedBy, 'revenue'); near(e.g, 0.05, 1e-3, 'revenue caps cash growth');
    // Filed growth above MAX_CREDIT is credited at it, and the uncapped figure kept.
    const hot = [{ fy: '2023-01-31', fcf: 1, rev: 1 }, { fy: '2026-01-31', fcf: 27, rev: 27 }];
    const h = reading({ t: 'X', quote: { price: 100 }, years: hot, rate: { r: 0.1 }, lenses, today: '2026-12-06' });
    near(h.cash.evidence.g, 2, 1e-3, 'tripling a year'); assert.strictEqual(h.cash.evidence.credited, MAX_CREDIT);
    near(h.limit, presentValue(27, MAX_CREDIT, 0.1), 0.1, 'the limit credits 25%, not 200% (four figures)');
    // Above the rate but under the cap: credited in full, and no credited field.
    const warm = reading({ t: 'X', quote: { price: 100 }, years: [{ fy: '2023-01-31', fcf: 1, rev: 1 }, { fy: '2026-01-31', fcf: 1.728, rev: 1.728 }],
        rate: { r: 0.1 }, lenses, today: '2026-12-06' });
    near(warm.cash.evidence.g, 0.2, 1e-3, '20% a year'); assert.strictEqual(warm.cash.evidence.credited, undefined);
    near(warm.limit, presentValue(1.728, 0.2, 0.1), 0.01, '20% credited, not the 10% rate');
    // Stock pay off the base AND off the evidence years, so growth is measured on the base's own figure.
    const sp = [{ fy: '2023-07-31', fcf: 4, sbc: 1, fcfNet: 3, rev: 10 }, { fy: '2026-07-31', fcf: 8, sbc: 4, fcfNet: 4, rev: 20 }];
    const s = reading({ t: 'X', quote: { price: 100 }, years: sp, rate: { r: 0.1 }, lenses, today: '2026-12-06' }).cash;
    assert.strictEqual(s.base.on, 'free cash flow less stock pay');
    assert.deepStrictEqual([s.base.value, s.base.beforeStockPay, s.base.stockPay], [4, 8, 4]);
    near(s.evidence.g, (4 / 3) ** (1 / 3) - 1, 1e-3, 'growth of free cash flow less stock pay, not of free cash flow');
    // Not on file for the year three back: plain free cash flow, and the base says so.
    const sp2 = [{ fy: '2023-07-31', fcf: 4, rev: 10 }, sp[1]];
    const s2 = reading({ t: 'X', quote: { price: 100 }, years: sp2, rate: { r: 0.1 }, lenses, today: '2026-12-06' }).cash;
    assert.strictEqual(s2.base.on, 'free cash flow (no stock pay on file)'); assert.strictEqual(s2.base.value, 8);
    // Stock pay larger than the cash: no cash base, and the reading says why.
    const sp3 = [{ fy: '2023-07-31', fcf: 1, sbc: 2, fcfNet: -1, rev: 10 }, { fy: '2026-07-31', fcf: 1, sbc: 3, fcfNet: -2, rev: 20 }];
    const s3 = reading({ t: 'X', quote: { price: 100, normEps: 1 }, years: sp3, rate: { r: 0.1 }, lenses, today: '2026-12-06' });
    assert.ok(!s3.cash && /less stock pay per share is not positive/.test(s3.cashWhy), s3.cashWhy);
    // D138: EDGAR's older years, used only where they agree with Yahoo on two or more shared years.
    const yEntry = { years: [2022, 2023, 2024, 2025].map((yr, i) => ({ date: `${yr}-12-31`, eps: 2 + i * 0.25, nic: (2 + i * 0.25) * 100, rev: 1000 + 100 * i })) };
    const eCap = {};
    for (const [i, yr] of [2019, 2020, 2021, 2022, 2023, 2024, 2025].entries()) {
        eCap[`${yr}-12-31`] = { cfo: 50 + 10 * i, capex: 10, shares: 100, rev: 700 + 100 * i, nic: 100 + 25 * (i - 3) + (i < 3 ? 0 : 0) };
    }
    for (const yr of [2022, 2023, 2024, 2025]) eCap[`${yr}-12-31`].nic = yEntry.years.find(y => y.date.startsWith(yr)).nic;
    const ext = perShareYears(yEntry, eCap, 1);
    assert.deepStrictEqual(ext.map(y => y.fy.slice(0, 4)), ['2019', '2020', '2021', '2022', '2023', '2024', '2025'], 'three older years from EDGAR');
    assert.strictEqual(ext[0].sharesFrom, 'EDGAR'); assert.strictEqual(ext[0].rev, 7); assert.strictEqual(ext[3].sharesFrom, undefined);
    const ev5 = evidenced(ext, 'fcf');
    assert.strictEqual(ev5.years, 5, 'five filed years apart'); assert.strictEqual(ev5.from, '2020-12-31');
    // A receipt: Yahoo per ADS, EDGAR per ordinary share, eight to one. Nothing older is used.
    const adr = structuredClone(eCap); for (const v of Object.values(adr)) v.shares *= 8;
    assert.strictEqual(perShareYears(yEntry, adr, 1).length, 4, 'shares disagree: no EDGAR years');
    // One shared year proves nothing: refused.
    const one = { years: yEntry.years.slice(-1) };
    assert.strictEqual(perShareYears(one, eCap, 1).length, 1, 'a single shared year is no proof');
    // Revenue that disagrees is left out of the older years, and the shares still extend them.
    const offRev = structuredClone(eCap); offRev['2024-12-31'].rev = 1500;
    const noRev = perShareYears(yEntry, offRev, 1);
    assert.strictEqual(noRev[0].rev, null); assert.ok(noRev[0].fcf > 0);
    assert.strictEqual(evidenced(noRev, 'fcf').years, 3, 'with revenue three apart, three years with both beat five without');
    // A year whose revenue per share is a different line ends the run: it and everything older go.
    const gap = structuredClone(eCap); gap['2020-12-31'].rev = 8;
    assert.deepStrictEqual(perShareYears(yEntry, gap, 1).map(y => y.fy.slice(0, 4)), ['2021', '2022', '2023', '2024', '2025']);

    // D141: a no-growth lens from the industry, on sales per share up in 4 of 4 years: flagged. From the
    // symbol, or on a record that is short or mixed: not.
    const grower = [0, 1, 2, 3, 4].map(i => ({ fy: `${2021 + i}-12-31`, rev: 10 + i, eps: 1 }));
    const ind = { byIndustry: { Pumps: { lens: 'epv_midcycle' } }, bySymbol: { S: { lens: 'epv_midcycle' } } };
    const rd2 = (t, ys) => reading({ t, quote: { price: 20, industry: 'Pumps' }, years: ys, rate: { r: 0.1 }, lenses: ind, today: '2026-12-13' });
    assert.ok(/rose in 4 of 4/.test(rd2('G', grower).lensDoubt));
    assert.strictEqual(rd2('S', grower).lensDoubt, undefined, 'set for the symbol: a judgement already made');
    assert.strictEqual(rd2('G', grower.slice(1)).lensDoubt, undefined, 'three changes are too few');
    const mixed = grower.map((y, i) => ({ ...y, rev: i % 2 ? 9 : 11 }));
    assert.strictEqual(rd2('G', mixed).lensDoubt, undefined);

    // pb_roe: at P/B 1 the price implies ROE = r; the limit pays book × (ROE − g)/(r − g).
    const bank = [{ fy: '2024-12-31', bv: 50, roe: 0.13 }, { fy: '2025-12-31', bv: 50, roe: 0.13 }];
    const pb = reading({ t: 'B', quote: { price: 50 }, years: bank, rate: { r: 0.1 }, lenses, today: '2026-12-06' });
    near(pb.assumes, 0.1, 1e-12, 'P/B 1 implies ROE = r'); near(pb.limit, 50 * 0.1 / 0.07, 0.01, 'pb_roe limit (four figures)');
    assert.strictEqual(reading({ t: 'S', quote: { price: 1 }, years: [], rate: { r: 0.1 }, lenses }).why, 'judgement, in the Deep dive');
    assert.ok(reading({ t: 'X', quote: { price: 1 }, years: yrs, rate: { why: 'stale' }, lenses }).why === 'stale');
    // Payout growth from payments: 1.00 a year then, 1.331 now, is 10% a year.
    const ex = [['2022-06-01', 0.5], ['2022-12-01', 0.5], ['2025-06-01', 0.6655], ['2025-12-01', 0.6655]];
    near(payoutGrowth(ex, '2026-01-15').g, 0.10, 1e-9, 'payout growth over three years');
    console.log('selftest ok');
}
