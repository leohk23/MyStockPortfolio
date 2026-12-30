// Pure aggregation shared by index.html (via <script src>) and `node portfolio.js --selftest`.
// No DOM, no fetch — so the maths can be tested without a browser.

// Yahoo quotes London in pence ("GBp"); the workbook calls the same thing "Gbpence".
function rateFor(code, rates) {
    return (code === 'GBp' || code === 'Gbpence') ? rates.GBP / 100 : rates[code];
}

// A group's period move is its instruments' moves weighted by market value, so BYD
// reports one number rather than separate HK-line and ADR numbers. Instruments with
// no data for the period are left out of both sides of the ratio.
function weightedMove(legs, period) {
    // One leg is 100% of its row whatever it is worth, so its own move is exact — and it still is
    // when values are unknown (holdings locked behind the passphrase), where weighting several
    // legs would be a guess and stays null.
    if (legs.length === 1) return legs[0].quote?.[period] ?? null;
    let num = 0, den = 0;
    for (const leg of legs) {
        const move = leg.quote[period];
        if (move == null) continue;
        num += leg.value * move;
        den += leg.value;
    }
    return den ? num / den : null;
}

const PERIODS = ['1d', '7d', '1m', '3m', '6m', '1y', 'ytd'];

// Leo's own shares in a holding, the AIP's (its trades carry a Pot entry) taken out. Anything published
// as a share of the book is struck on this and never on `qty` (D152).
const ownQty = h => {
    const own = (h.trades || []).reduce((q, t) => t.pot ? q - (t.side === 'SELL' ? -t.qty : t.qty) : q, h.qty);
    return Math.abs(own) < 1e-9 ? 0 : own;
};

// How to bucket holdings into rows. 'company' is Grouping1 from the workbook
// (VOO + VUSA.L -> "S&P 500"); 'geography' its region; 'instrument' one row each.
const DIMENSIONS = { company: 'group', geography: 'geography', instrument: 'yahoo', sector: 'sector' };

// Replays the workbook's split-adjusted balance quantity and average cost on each
// price day. Values and costs are in USD using today's FX, matching the rest of the app.
function gainHistory(days, closes, trades, rates, quoteCurrency) {
    const ordered = [...trades].sort((a, b) => a.date.localeCompare(b.date));
    const quoteRate = rateFor(quoteCurrency, rates);
    const gains = [], costs = [], quantities = [];
    let ti = 0, state = null;
    for (let i = 0; i < days.length; i++) {
        while (ti < ordered.length && ordered[ti].date <= days[i]) state = ordered[ti++];
        if (!state || closes[i] == null) {
            gains.push(null); costs.push(null); quantities.push(0);
            continue;
        }
        const qty = state.balanceQty;
        const cost = qty * state.avgPrice * rateFor(state.currency, rates);
        gains.push(qty * closes[i] * quoteRate - cost);
        costs.push(cost);
        quantities.push(qty);
    }
    return { gains, costs, quantities };
}


// Signed share change (+buy / -sell) and its external cash flow in USD (today's FX).
function tradeFlow(t, rates) {
    const dq = (t.side === 'SELL' ? -1 : 1) * t.qty;
    return { dq, cash: dq * t.price * rateFor(t.currency, rates) };
}

// Daily market value and daily external cash flow (both USD, today's FX) for a set of
// holdings, optionally restricted to a subset of each holding's trades. Trades on/before
// the first day fold into the opening balance — their cash is a starting value, not an
// in-window flow. Days where no holding has a close are null so twr() can gap them.
// holdings items need { yahoo, trades, quoteCurrency }; closesBySym maps yahoo -> closes[].
//
// `divsBySym` (yahoo -> [[exDate, net amount per share]], quote currency) adds `income`: each
// dividend lands on the first day on or after its ex-date, on the shares held the day BEFORE it
// (a trade on the ex-date itself misses the payment). twr() counts it as return: total return,
// with the dividend reinvested on the ex-date. Without it, income is all zeros, as before.
function cohortMV(days, holdings, closesBySym, rates, tradeFilter, divsBySym = null) {
    const mv = new Array(days.length).fill(0);
    const flow = new Array(days.length).fill(0);
    const income = new Array(days.length).fill(0);
    const priced = new Array(days.length).fill(false);
    for (const h of holdings) {
        const closes = closesBySym[h.yahoo];
        if (!closes) continue;
        // Hold price flat across data gaps so a holding doesn't blink in/out of the basket:
        // a ragged first day (some tickers list a day later) would otherwise read as a return.
        // Leading gaps use the first known close (seed); interior gaps carry the last known.
        const seed = closes.find(v => v != null);
        if (seed == null) continue;
        const qc = rateFor(h.quoteCurrency, rates);
        const trades = (tradeFilter ? h.trades.filter(tradeFilter) : h.trades)
            .slice().sort((a, b) => a.date.localeCompare(b.date));
        let ti = 0, qty = 0, lastClose = null;
        for (let i = 0; i < days.length; i++) {
            while (ti < trades.length && trades[ti].date <= days[i]) {
                const { dq, cash } = tradeFlow(trades[ti], rates);
                qty += dq;
                if (i > 0) flow[i] += cash; // day-0 (and earlier) trades are opening balance
                ti++;
            }
            if (closes[i] != null) lastClose = closes[i];
            mv[i] += qty * (lastClose != null ? lastClose : seed) * qc;
            priced[i] = true;
        }
        for (const [ex, amt] of divsBySym?.[h.yahoo] || []) {
            if (!(ex > days[0]) || ex > days[days.length - 1]) continue;   // on day 0 it is opening value
            const i = days.findIndex(d => d >= ex);
            const held = trades.reduce((q, t) => (t.date < ex ? q + tradeFlow(t, rates).dq : q), 0);
            if (held > 0) income[i] += held * amt * qc;
        }
    }
    for (let i = 0; i < days.length; i++) if (!priced[i]) mv[i] = null;
    return { mv, flow, income };
}

// Cumulative time-weighted return from a daily market-value series (nulls = no data) and
// daily external cash flows. Removing the flow from each day's change strips out the
// effect of investing/withdrawing money, leaving pure investment performance. Fractional
// (0.1 = +10%); 0 on the first valid day, chained after, carried across gaps. `income` (cash
// paid out that day, from cohortMV) is return like a price gain: total return when given.
function twr(mv, flow, income = null) {
    const out = new Array(mv.length).fill(null);
    let cum = 1, prev = null;
    for (let i = 0; i < mv.length; i++) {
        const v = mv[i];
        if (v == null) { prev = null; continue; }        // gap: break the daily linkage
        if (prev != null && prev > 0) cum *= 1 + (v - prev - (flow[i] || 0) + (income?.[i] || 0)) / prev;
        out[i] = cum - 1;                                 // 0 at first valid day; carries otherwise
        prev = v;
    }
    return out;
}

// What each holding did to a basket's time-weighted return: its share of twr(), in the return's own
// units (0.0281 = 2.81 points of it). `parts` is one { mv, flow, income } per holding, from cohortMV
// over the same days and already cut to the range. The basket is their sum, so this is the line
// twr() draws for the whole, and the shares add up to its last value exactly, not approximately.
// Each day a holding adds its own gain (change in value, less its trade cash, plus its dividend)
// over the basket's value the day before, scaled by how far the basket had grown by that day. A
// position bought mid-range adds nothing before it is held, and its buy is cash in, not a gain.
// Gaps follow twr(): a day with no priced holding breaks the chain, and the next day starts afresh.
//
// The workings come back too, so a share can be read as "how big, times how far it moved":
// `weight` is the part's average share of the basket on the days it was held, `own` its own
// time-weighted return over those days (dividends in, trades out), and `steps` each day's basket
// return `r` with every part's points of that day `c` (not yet scaled by `grown`), for the days
// that moved it most. `own` and `weight` are null for a part never held inside the range.
function contributions(parts) {
    const n = parts.reduce((m, p) => Math.max(m, p.mv.length), 0);
    const shares = parts.map(() => 0);
    const wSum = parts.map(() => 0), held = parts.map(() => 0), own = parts.map(() => 1);
    const steps = [];
    let grown = 1, prev = null;
    for (let i = 0; i < n; i++) {
        let v = null, flow = 0, income = 0;
        for (const p of parts) {
            if (p.mv[i] != null) v = (v ?? 0) + p.mv[i];
            flow += p.flow[i] || 0;
            income += p.income?.[i] || 0;
        }
        if (v == null) { prev = null; continue; }
        if (prev != null && prev > 0) {
            const c = new Array(parts.length);
            for (let k = 0; k < parts.length; k++) {
                const p = parts[k], was = p.mv[i - 1] ?? 0;
                const gain = (p.mv[i] ?? 0) - was - (p.flow[i] || 0) + (p.income?.[i] || 0);
                c[k] = gain / prev;
                shares[k] += grown * c[k];
                if (was > 0) { wSum[k] += was / prev; held[k]++; own[k] *= 1 + gain / was; }
            }
            const r = (v - prev - flow + income) / prev;
            steps.push({ i, r, c });
            grown *= 1 + r;
        }
        prev = v;
    }
    return {
        total: grown - 1, shares, steps,
        weight: held.map((h, k) => h ? wSum[k] / h : null),
        own: held.map((h, k) => h ? own[k] - 1 : null),
    };
}

// What a holding has paid out since it was bought, in USD at today's FX (invariant 2), net of
// withholding. `actual`: IBKR's own record (h.received, extract-portfolio.js), every dividend and the
// tax taken from it, and a gilt's interest. `estimated`: every other lot, from `divs` (net per share,
// [[exDate, amount]], quote currency) on the shares held the day before each ex-date. IBKR-held
// shares are estimated only before IBKR's record begins, and never for a payment it already holds.
// `since` (an ISO date) keeps only what was paid from then: IBKR's rows by payment date, the
// calculated rest by ex-date. Without it, everything since the position was bought.
function incomeReceived(h, divs, rates, quoteCurrency, since = null) {
    const rows = h.received?.rows || [], from = h.received?.from || null;
    const actual = rows.reduce((a, [paid, , amt, ccy]) => (since && paid < since ? a : a + amt * rateFor(ccy, rates)), 0);
    const qc = rateFor(quoteCurrency, rates);
    const near = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= 5 * 864e5;
    const held = (ex, ib) => (h.trades || []).reduce((q, t) =>
        (t.date < ex && (t.platform === 'IB') === ib ? q + (t.side === 'SELL' ? -t.qty : t.qty) : q), 0);
    let estimated = 0;
    for (const [ex, amt] of divs || []) {
        if (since && ex < since) continue;
        let q = held(ex, false);
        if ((!from || ex < from) && !rows.some(r => r[1] && near(r[1], ex))) q += held(ex, true);
        if (q > 0) estimated += q * amt * qc;
    }
    return { actual, estimated };
}

// Where the book as it stands began: the first trade after the last day it held nothing. A stock
// sold out of years before the rest was bought, then bought again, still carries those first trades,
// so the earliest trade alone put the long ranges' start on that old round trip. On 21 Nov 2026 the
// All range opened on one, then ran a long stretch holding nothing, counted as 0% and annualised
// over: +170.8% at 12.0% a year against +267.2% at 20.7% from where the book really starts. The
// round trip itself is in the Sold table (extract-portfolio.js roundTrips).
// Trades are walked in date order on the Tradelog's own running balance (a running count where a
// trade has none); a day ending with every balance at zero empties the book, and the next trade
// starts it again. '' when nothing is dated or nothing is held at the end.
function bookStart(holdings) {
    const all = [];
    (holdings || []).forEach((h, k) => (h.trades || []).forEach(t => { if (t?.date) all.push({ k, t }); }));
    all.sort((a, b) => a.t.date.localeCompare(b.t.date));
    const bal = new Map();
    let start = '';
    for (let i = 0; i < all.length; i++) {
        const { k, t } = all[i];
        if (!start) start = t.date;
        bal.set(k, Number.isFinite(t.balanceQty) ? t.balanceQty : (bal.get(k) || 0) + (t.side === 'SELL' ? -t.qty : t.qty));
        const dayEnds = i === all.length - 1 || all[i + 1].t.date !== t.date;
        if (dayEnds && [...bal.values()].every(q => !(q > 1e-9))) start = '';
    }
    return start;
}

// Everything the "is it cheap?" question needs, from the quote alone.
//
// Deliberately takes no position, cost or trade: valuation is a property of the STOCK, not of
// owning it. That is what lets a watchlist name get these numbers from the identical code path
// as a holding — one formula, so the two can never drift apart.
// `h` supplies only optional manual overrides from meta.json (eps, specialEps, lowPrice/lowEps
// for symbols Yahoo has no earnings for, and the growth inputs); {} is a fine argument.
//
// PE uses native price ÷ native EPS (both in the same currency) so no FX enters a ratio that
// shouldn't need any. specialPe uses a stock-tailored earnings figure (FFO, adjusted EPS, ...)
// when meta.json sets one; otherwise it's the same as pe.
//
// Trough-multiple: peLow is the multiple the market paid at this stock's recorded low — a
// *ratio*, so it is currency- and ADR-agnostic: a low logged off the US ADR yields the same
// multiple as the Tokyo ordinary. Applying it to today's EPS gives implied — what the price
// would be at its cheapest-ever multiple, on today's earnings. vsLow is the premium you pay
// above that: >0 dearer, <0 cheaper. peLow is derived online by fetch-prices' troughPe():
// point-in-time, each weekly close over the latest annual EPS PUBLISHED by that date — never
// the same year's own earnings, which weren't public at the low. A manual meta.json low is
// only a fallback — nothing here needs hand-maintaining.
//
// No PEG here: it needs a growth rate, and the deep-dive panel derives that from the filed
// earnings history (see peg() in the page) rather than from a hand-entered number. An earlier
// pegLow/impliedPeg pair read `growth`/`lowGrowth` out of meta.json, which was never populated
// for a single instrument — so it never once rendered. Deleted rather than left as a second,
// dead definition of the same idea.
function valuation(h, quote) {
    // h.eps can be the { value, currency } form, which only fetch-prices converts.
    const eps = quote.eps ?? (typeof h.eps === 'number' ? h.eps : null);
    const pe = eps > 0 ? quote.price / eps : null;
    // Special P/E denominator, in order: a manual meta.json override (FFO, bank-adjusted, ...);
    // else the recurring EPS fetch-prices derives from normalized income (headline minus one-offs
    // — see normEpsFrom); else plain headline, leaving Special P/E equal to the normal one.
    const specialEps = h.specialEps ?? quote.normEps ?? eps;
    const specialPe = specialEps > 0 ? quote.price / specialEps : null;
    const specialEpsLabel = h.specialEps != null ? (h.specialEpsLabel ?? null)
        : quote.normEps != null ? 'Recurring' : null;

    const peLow = quote.peLow ?? (h.lowPrice > 0 && h.lowEps > 0 ? h.lowPrice / h.lowEps : null);
    const lowDate = quote.lowDate ?? h.lowDate ?? null;
    const lowPrice = quote.lowPrice ?? h.lowPrice ?? null;
    const lowEps = quote.lowEps ?? h.lowEps ?? null;
    const implied = peLow != null && eps > 0 ? peLow * eps : null;
    const vsLow = implied > 0 ? (quote.price - implied) / implied : null;

    return { eps, pe, specialPe, specialEpsLabel, peLow, implied, vsLow, lowDate, lowPrice, lowEps };
}

// Yahoo's quarterly series sometimes drops a quarter outright — BYD's Sep '25 is simply absent,
// while the quarters either side are there. That hole costs more than one row: the remaining
// quarters no longer span a year, so the TTM guard (rightly) refuses to total them, and the whole
// trailing row disappears. Left alone it would have summed Mar '25 + Jun '25 + Dec '25 + Mar '26 —
// double-counting a first quarter and omitting the third.
//
// When a fiscal year is complete except for ONE quarter, the hole is not a guess: the audited
// annual MINUS the three filed quarters IS the missing quarter, exactly. Fill only then; two holes
// are not determinable from one equation, and zero needs nothing.
//
// FLOWS only. Revenue, operating income, net income and normalized income accumulate over the year,
// so they subtract cleanly. Never EPS and never a share count: a per-share figure needs that
// quarter's own share base, and a bonus issue or buyback inside the year would make an imputed EPS
// fiction — BYD's diluted shares roughly doubled during FY2025 (EPS 9.22 -> 3.58 on net income down
// only 19%). A blank EPS is the honest output; `derivedQuarter` lets the page label the row.
const QUARTER_FLOWS = ['rev', 'opinc', 'ni', 'nic', 'norm'];

// The four quarter-ends of the fiscal year ending `fyEnd`, newest first. Built as month-ends
// (day 0 of the following month) so a December year-end yields Sep 30, not an overflowed Sep 31.
function quarterEnds(fyEnd) {
    const d = new Date(fyEnd + 'T00:00:00Z');
    return [0, 1, 2, 3].map(k =>
        new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1 - 3 * k, 0)).toISOString().slice(0, 10));
}

// How long has this money actually been in the position?
//
// NOT the first purchase date. 43 of the 57 positions in this book were built with more than one
// buy, and 13 would have their age overstated by more than a year if measured from the first one.
// BYD is the extreme: first bought in 2018, but sold down and re-entered, so "held 8.6 years" is
// true of the ticker and false of the money — the open lots average about one year.
//
// So: match sells against buys FIFO, keep the lots still open, and average their age weighted by
// what each one COST. Cost rather than share count because a group can hold two listings of one
// company (an ADR and its local line) whose share counts are not comparable — cost in one currency
// always is. For a single-price position the two weightings agree.
//
// Returns null when nothing is open or no trade carries a date. `rate` converts a trade's currency
// into the common one; pass () => 1 to weight in native money.
function holdingAge(trades, asOf, rate = () => 1) {
    const ordered = [...(trades || [])].filter(t => t && t.date).sort((a, b) => a.date.localeCompare(b.date));
    const open = [];
    for (const t of ordered) {
        if (t.side === 'SELL') {
            // Oldest lots go first — the same convention as the tax treatment of a part sale, and
            // the only one that lets a re-entry read as recent rather than as the original purchase.
            let n = t.qty;
            while (n > 0 && open.length) {
                const take = Math.min(n, open[0].qty);
                open[0].qty -= take;
                n -= take;
                if (open[0].qty <= 1e-9) open.shift();
            }
        } else if (t.qty > 0) {
            open.push({ date: t.date, qty: t.qty, price: t.price || 0, currency: t.currency });
        }
    }
    let num = 0, den = 0, first = null;
    for (const l of open) {
        const w = l.qty * l.price * (rate(l.currency) || 0);
        if (!(w > 0)) continue;
        num += w * (Date.parse(asOf) - Date.parse(l.date)) / 864e5;
        den += w;
        if (!first || l.date < first) first = l.date;
    }
    if (!(den > 0)) return null;
    return { days: num / den, firstOpen: first, lots: open.length };
}

// Annualised return on the money still in a position: the Gain/Loss % column compounded over the
// Held age beside it. Same numerator and same denominator as gainPct — open lots only, realized
// gains excluded — so the two can never disagree. This is that figure, per year, and nothing else.
//
// Refused under a year, and the refusal is most of the value. HKEX bought yesterday is +4.4%,
// which annualises to 597,024,777%: an exact calculation of a meaningless quantity, and the kind
// of number that makes a reader stop trusting the column it sits in. Inside a year the % beside it
// already says everything there is to say, so this one says nothing.
//
// A wiped-out position (value 0) is refused too. The formula returns -100% for it no matter how
// long it took, and a rate that ignores its own time period is not a rate.
const CAGR_MIN_DAYS = 365;
function annualised(value, cost, held) {
    if (!(cost > 0) || !(value > 0) || !(held?.days >= CAGR_MIN_DAYS)) return null;
    return Math.pow(value / cost, 365 / held.days) - 1;
}

// Which fiscal quarter is this calendar period end, for a company whose year does not end in
// December? Disney's year ends late September, so its Apr-Jun quarter — the one this app labels
// "Qtr Jun '26" — is the Q3 FY26 your broker's earnings notice names. Both labels are right; they
// just count from different places, and only one of them matches the notice in your inbox.
//
// Returns null for a December filer (where "Qtr Jun '26" already IS Q2 2026 and a second label
// would be noise) and null when the years give no usable year end.
//
// `years` is earnings.json's filed annual list. The fiscal year END MONTH comes from the data
// rather than a table of companies: a filer that shifts its year end starts labelling correctly by
// itself, and nothing has to be maintained.
function fiscalQuarter(date, years) {
    const ends = (years || []).map(y => y && y.date).filter(Boolean).sort();
    if (!ends.length || !date) return null;
    const fyEndMonth = new Date(ends[ends.length - 1] + 'T00:00:00Z').getUTCMonth() + 1;
    if (fyEndMonth === 12) return null;                       // calendar filer: nothing to add
    const d = new Date(date + 'T00:00:00Z');
    const m = d.getUTCMonth() + 1;
    // Months elapsed since the fiscal year began; a quarter landing ON the year end is Q4, not Q0.
    const elapsed = ((m - fyEndMonth + 12) % 12) || 12;
    if (elapsed % 3) return null;                             // not on a quarter boundary — say nothing
    const q = elapsed / 3;
    // The fiscal year is the one ENDING on or after this quarter, named by the year it ends in.
    const fyYear = m > fyEndMonth ? d.getUTCFullYear() + 1 : d.getUTCFullYear();
    return { q, fy: fyYear, label: `Q${q} FY${String(fyYear).slice(2)}` };
}

function fillMissingQuarters(quarters, years) {
    const out = [...(quarters || [])];
    for (const y of years || []) {
        const ends = quarterEnds(y.date);
        // Match by proximity, not equality: a 52/53-week filer's quarter can land a few days off
        // the calendar month-end. Searching `out` means an already-derived quarter is never
        // re-derived on a second pass.
        const found = ends.map(end =>
            out.find(x => Math.abs(Date.parse(x.date + 'T00:00:00Z') - Date.parse(end + 'T00:00:00Z')) <= 10 * 864e5));
        if (found.filter(x => !x).length !== 1) continue;
        const known = found.filter(Boolean);
        const q = { date: ends[found.findIndex(x => !x)], derivedQuarter: true };
        for (const f of QUARTER_FLOWS) {
            if (y[f] == null || known.some(x => x[f] == null)) continue;
            q[f] = Number((y[f] - known.reduce((a, x) => a + x[f], 0)).toPrecision(12));
        }
        // No top line means the page would filter the row out anyway — don't add a stub.
        if (q.rev == null) continue;
        out.push(q);
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
}

// An ADR is a claim on a FRACTION of a share, and Yahoo scales per-share figures to the receipt
// while reporting revenue and income at company level. That leaves one column of the financials
// table on a different basis from every other: Kawasaki's filed FY2026 reads 51.76 per ADR where
// the company's own accounts — and its guidance PDF — say 129.41 per ordinary share. Both are
// correct; they are simply different units sharing a column.
//
// The statements belong to the COMPANY, so the table shows them as filed: per ordinary share.
// `perAdr` is the ordinary shares one ADR represents (0.25 = a quarter of a share), so dividing
// by it converts receipt -> share. Only `eps` is rescaled; the share count (ni/eps) and recurring
// EPS (norm*eps/ni) are derived from it and follow automatically.
//
// The Valuation panel deliberately does NOT use this: it divides by the ADR's own market price,
// so its EPS must stay per receipt or the multiple would be wrong by exactly this ratio.
//
// Verified against sources outside Yahoo: Nintendo at 0.25 reproduces its Frankfurt line (which
// trades 1:1 with the ordinary) to the cent — 91.1275 / 0.25 = 364.51 — and Kawasaki at 0.4
// reproduces the figure in the company's own statement, 129.41.
function onUnderlying(entry, perAdr) {
    if (!entry || !(perAdr > 0) || perAdr === 1) return entry;
    const scale = row => row.eps == null ? row : { ...row, eps: row.eps / perAdr };
    return {
        ...entry,
        years: (entry.years || []).map(scale),
        quarters: (entry.quarters || []).map(scale),
    };
}

// Four quarters' EPS only add up to a trailing twelve months if they are per the SAME share. The
// share count a quarter implies, net income ÷ EPS, says whether they are: within a year it drifts
// a few percent with buybacks, and rounding on a small EPS stretches that to ~1.4x at worst across
// the store. A split, or an EPS stored against another quarter's income, is well beyond it. Tokio
// Marine after its 15:1 (Oct 2026): 115.6 and 111.8 per old share beside 9.2 per new, and a
// quarter with a loss of ¥368bn carrying an EPS of +42.6. Summed, that read a P/E of 2.0x.
//
// Returns why the quarters cannot be summed, or null when they can. Quarters missing either figure
// are not judged, since there is nothing to compare.
const SHARE_BASIS_SPREAD = 1.5;
function shareBasisBreak(quarters) {
    const counts = [];
    for (const q of quarters || []) {
        const ni = q?.nic ?? q?.ni;
        if (q?.eps == null || ni == null || q.eps === 0 || ni === 0) continue;
        if (Math.sign(ni) !== Math.sign(q.eps)) return `the quarter to ${q.date} has net income and EPS of opposite signs`;
        counts.push(ni / q.eps);
    }
    if (counts.length < 2) return null;
    const spread = Math.max(...counts) / Math.min(...counts);
    return spread >= SHARE_BASIS_SPREAD
        ? `the quarters imply share counts ${spread.toFixed(1)}x apart, so their EPS are not per the same share`
        : null;
}

// watchlist[] + prices.json -> leg-shaped rows for stocks NOT held.
//
// Kept out of build() and out of holdings.json on purpose. Totals, TWR, cohorts and the NAV
// series all iterate holdings; a stock you are only THINKING about must never be able to move a
// number that reports how you are actually doing. Separate file, separate path, no contact.
// The shape matches a leg closely enough for the deep-dive panel to render it unchanged.
function buildWatchlist(watchlist, quotes) {
    return watchlist
        .filter(w => quotes[w.yahoo])
        .map(w => ({
            ...w, group: w.name, quote: quotes[w.yahoo], ...valuation(w, quotes[w.yahoo]),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// Which row of `dimension` a holding belongs to: build()'s grouping, and the page's "What moved it"
// breakdown, so the two can never file a holding differently.
// Sector is the one grouping key that does not live on the holding: holdings.json has no
// sector field, it comes from the quote (fetch-prices reads Yahoo's assetProfile). A fund has
// no single sector — VOO is 37% technology, not a technology company — so rather than pick a
// misleading winner every fund buckets under `Funds`, and a gilt under `Bonds`. That is deliberately NOT what
// signals.js `book.bySector` does: the lanes' view splits a fund across its look-through
// weights, because it is aggregating exposure rather than listing one row per holding.
function bucketOf(h, quote, dimension) {
    const field = DIMENSIONS[dimension] || DIMENSIONS.company;
    return String(field === 'sector' ? (quote?.sector || (quote?.bond ? 'Bonds' : 'Funds')) : h[field]);
}

// holdings[] + prices.json -> one row per bucket of `dimension`, sorted by market value.
// Each row keeps its constituent instruments as `legs` (a single-instrument row has one).
// `asOf` is a parameter only so holding ages are testable without freezing the clock.
function build(holdings, rates, quotes, dimension = 'company', asOf = new Date().toISOString().slice(0, 10)) {
    const groups = new Map();
    for (const h of holdings) {
        const quote = quotes[h.yahoo];
        if (!quote) continue;
        const rate = rateFor(h.currency, rates);
        if (!rate) throw new Error(`no FX rate for ${h.currency} (${h.yahoo})`);
        // Compare the trade price to spot in USD: a London trade may be logged in pence
        // while the same instrument's sibling is logged in pounds.
        let since = null;
        if (h.lastTrade) {
            const tradeUSD = h.lastTrade.price * rateFor(h.lastTrade.currency, rates);
            if (tradeUSD) since = (quote.priceUSD - tradeUSD) / tradeUSD;
        }
        const value = h.qty * quote.priceUSD;

        // Average cost per share, converted into the QUOTE's currency so it can sit beside the
        // price on the same scale. The purchase currency is not always the quote's — CSUK is
        // bought in GBP and quoted in GBp — and putting 12.34 next to 1234 would be a 100x lie.
        const quoteRate = rateFor(quote.currency, rates);
        const avgQuote = h.avgPrice > 0 && quoteRate ? h.avgPrice * rate / quoteRate : null;

        const leg = {
            ...h, quote, since, ...valuation(h, quote), avgQuote,
            cost: h.costLC * rate,
            value,
            realized: (h.realizedLC || 0) * rate,
            income: value * (quote.divYield || 0),
        };
        const key = bucketOf(h, quote, dimension);
        if (!groups.has(key)) groups.set(key, { name: key, legs: [] });
        groups.get(key).legs.push(leg);
    }

    const rows = [...groups.values()].map(g => {
        const sum = k => g.legs.reduce((a, l) => a + l[k], 0);
        const cost = sum('cost'), value = sum('value'), income = sum('income');
        g.legs.sort((a, b) => b.value - a.value);
        // A row's "last trade" is the most recent across its instruments.
        const traded = g.legs.filter(l => l.lastTrade);
        const recent = traded.sort((a, b) => b.lastTrade.date.localeCompare(a.lastTrade.date))[0];
        const single = g.legs.length === 1 ? g.legs[0] : null;
        // How long the money has been in this row, cost-weighted across every open lot of every
        // leg (see holdingAge). Pooling the legs' trades is right precisely because cost is the
        // weight: an ADR and its local line contribute in one common currency. Hoisted out of the
        // literal below because the CAGR beside it is struck on exactly this period.
        const held = holdingAge(g.legs.flatMap(l => l.trades || []), asOf,
            c => rateFor(c === 'Gbpence' ? 'GBp' : c, rates));
        return {
            ...g, cost, value, income, realized: sum('realized'),
            gain: value - cost,
            gainPct: cost ? (value - cost) / cost : null,
            yield: value ? income / value : null,
            moves: Object.fromEntries(PERIODS.map(p => [p, weightedMove(g.legs, p)])),
            lastTrade: recent ? recent.lastTrade : null,
            since: recent ? recent.since : null,
            held,
            cagr: annualised(value, cost, held),
            // Current price per share only makes sense for a single instrument; shown native.
            price: single ? single.quote.price : null,
            priceCurrency: single ? single.quote.currency : null,
            pe: single ? single.pe : null,
            specialPe: single ? single.specialPe : null,
            specialEpsLabel: single ? single.specialEpsLabel || null : null,
            // Same single-instrument rule as the price above: two legs can be in different
            // currencies (CSUK trades in both GBP and GBp), so a blended average has no unit.
            avgPrice: single ? single.avgQuote : null,
            // Same single-instrument rule as PE: a basket has no meaningful trough multiple.
            peLow: single ? single.peLow : null,
            // Where today sits in that same window. Travels with peLow because it is the half
            // that decides anything: a low of 20x says nothing until you know today is dearer
            // than 87% of the last five years.
            pePctile: single ? single.quote.pePctile ?? null : null,
            peWindow: single ? single.quote.peWindow || null : null,
            // What the window actually covers, not what it is labelled. A five-year
            // percentile drawn from 2.7 years is a different claim.
            peFrom: single ? single.quote.peFrom || null : null,
            peWeeks: single ? single.quote.peWeeks ?? null : null,
            implied: single ? single.implied : null,
            vsLow: single ? single.vsLow : null,
            lowDate: single ? single.lowDate || null : null,
            lowPrice: single ? single.lowPrice : null,
            lowEps: single ? single.lowEps : null,
            // The instrument a click on this row charts: its largest leg.
            primaryYahoo: g.legs[0].yahoo,
        };
    });
    rows.sort((a, b) => b.value - a.value);
    return rows;
}

// The New buys cohort as holdings, for the table: each holding cut down to the shares bought on or
// after `since`, at what was paid for them, so build() gives those shares their own cost, value,
// gain, Held and CAGR. Same cohort as the New buys performance line (cohortMV's filter): a sale
// this year comes out of the older shares first, so a 2026 trim of an old position does not touch
// it. Unlike the line, it never shows more shares than are held: if this year's sales ran past the
// older shares, the excess comes off the new ones (newQty < bought), and their cost is the average
// of this year's buy prices. `trades` keeps only the buys, so Held is their age. No `received`:
// IBKR's record is per holding, not per lot, so the column has nothing true to say here.
function newBuys(holdings, since, rates) {
    const out = [];
    for (const h of holdings) {
        const buys = (h.trades || []).filter(t => t.date >= since && t.side !== 'SELL' && t.qty > 0);
        const bought = buys.reduce((a, t) => a + t.qty, 0);
        const qty = Math.min(bought, h.qty);
        if (!(qty > 0)) continue;
        const own = rateFor(h.currency, rates);
        const paidLC = buys.reduce((a, t) => a + t.qty * t.price * rateFor(t.currency, rates) / own, 0);
        const avgPrice = paidLC / bought;
        out.push({ ...h, qty, avgPrice, costLC: qty * avgPrice, realizedLC: 0, trades: buys,
            lastTrade: buys[buys.length - 1], received: undefined, bought });
    }
    return out;
}

// The Existing cohort as holdings: whatever newBuys() does not take, so the two always add up to
// the shares held. The cost is the average cost on the last trade before `since`: what the shares
// held on 31 Dec had cost, since a sale does not move an average cost. `trades` are the trades
// before `since` plus this year's sales, so Held matches sales against the oldest lots, as in
// holdingAge. All realized gains stay here: the new shares have none unless this year's sales ran
// past the old ones. A holding with no buys this year is unchanged, its `received` included.
//
// The Existing line differs on purpose: it holds the 31 Dec shares flat all year (cohortMV's
// filter ignores this year's sales), answering "how did last year's book do, left alone". The
// table shows what is still held, so where an old holding was trimmed this year it is smaller.
function existingShares(holdings, since, rates) {
    const out = [];
    for (const h of holdings) {
        const before = (h.trades || []).filter(t => t.date < since);
        if (!before.length) continue;
        const bought = (h.trades || []).filter(t => t.date >= since && t.side !== 'SELL' && t.qty > 0)
            .reduce((a, t) => a + t.qty, 0);
        if (!bought) { out.push(h); continue; }
        const qty = h.qty - Math.min(bought, h.qty);
        if (!(qty > 0)) continue;
        const last = before[before.length - 1];
        const avgPrice = last.avgPrice * rateFor(last.currency, rates) / rateFor(h.currency, rates);
        const trades = [...before, ...h.trades.filter(t => t.date >= since && t.side === 'SELL')];
        out.push({ ...h, qty, avgPrice, costLC: qty * avgPrice, trades, lastTrade: trades[trades.length - 1],
            received: undefined, bought });
    }
    return out;
}

const portfolioLib = { rateFor, ownQty, weightedMove, gainHistory, cohortMV, twr, contributions, incomeReceived, bookStart, bucketOf, build, newBuys, existingShares, valuation, buildWatchlist, fillMissingQuarters, onUnderlying, shareBasisBreak, fiscalQuarter, holdingAge, annualised, CAGR_MIN_DAYS, PERIODS, DIMENSIONS };
if (typeof module !== 'undefined') module.exports = portfolioLib;
else if (typeof window !== 'undefined') window.portfolioLib = portfolioLib;

if (typeof require !== 'undefined' && require.main === module && process.argv[2] === '--selftest') {
    const assert = require('assert');
    const rates = { USD: 1, GBP: 2, HKD: 0.1 };

    // Pence is pounds/100, under either spelling.
    assert.strictEqual(rateFor('GBp', rates), 0.02);
    assert.strictEqual(rateFor('Gbpence', rates), 0.02);
    assert.strictEqual(rateFor('USD', rates), 1);

    // Transaction-replayed gain/loss uses the balance and average cost after each trade.
    const replay = gainHistory(
        ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'],
        [10, 12, 11, 15],
        [
            { date: '2026-01-02', balanceQty: 2, avgPrice: 10, currency: 'USD' },
            { date: '2026-01-04', balanceQty: 3, avgPrice: 12, currency: 'USD' },
        ],
        rates, 'USD',
    );
    assert.deepStrictEqual(replay.gains, [null, 4, 2, 9]);
    assert.deepStrictEqual(replay.costs, [null, 20, 20, 36]);
    assert.deepStrictEqual(replay.quantities, [0, 2, 2, 3]);

    // TWR strips out cash flows: a deposit that doubles market value is not a return.
    // Day1: value 100->160 but +50 was deposited -> real move +10%. Day2: 160->176 = +10%.
    const perf = twr([100, 160, 176], [0, 50, 0]);
    assert.strictEqual(perf[0], 0);
    assert.ok(Math.abs(perf[1] - 0.10) < 1e-12);
    assert.ok(Math.abs(perf[2] - 0.21) < 1e-12);       // 1.1 * 1.1 - 1
    // No flows -> TWR is just the value ratio; nulls gap without breaking the chain.
    assert.deepStrictEqual(twr([100, 110, 90], [0, 0, 0]).map(v => Math.round(v * 100) / 100), [0, 0.1, -0.1]);
    assert.strictEqual(twr([null, 100, 110], [0, 0, 0])[0], null);

    // cohortMV: one holding, a buy on day2 adds shares (flow) and lifts market value.
    const cm = cohortMV(
        ['2026-01-01', '2026-01-02', '2026-01-03'],
        [{ yahoo: 'A', quoteCurrency: 'USD', trades: [
            { date: '2026-01-01', side: 'BUY', qty: 10, price: 10, currency: 'USD' },
            { date: '2026-01-03', side: 'BUY', qty: 5, price: 12, currency: 'USD' },
        ] }],
        { A: [10, 11, 12] }, rates, null,
    );
    assert.deepStrictEqual(cm.mv, [100, 110, 180]);     // 10@10, 10@11, 15@12
    assert.deepStrictEqual(cm.flow, [0, 0, 60]);        // day-1 buy is opening balance; day-3 buy = 5*12
    // A trade filter partitions the same holding into cohorts (existing vs new-money).
    const newOnly = cohortMV(['2026-01-01', '2026-01-03'],
        [{ yahoo: 'A', quoteCurrency: 'USD', trades: [
            { date: '2025-06-01', side: 'BUY', qty: 10, price: 8, currency: 'USD' },
            { date: '2026-01-03', side: 'BUY', qty: 5, price: 12, currency: 'USD' },
        ] }],
        { A: [11, 12] }, rates, t => t.date >= '2026-01-01');
    assert.deepStrictEqual(newOnly.mv, [0, 60]);        // only the 5 new shares counted
    assert.deepStrictEqual(newOnly.flow, [0, 60]);
    // Price gaps hold flat, so a ragged first day doesn't read as a huge day-1 jump:
    // leading null uses the first known close (seed), interior null carries the last known.
    const gap = cohortMV(['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'],
        [{ yahoo: 'A', quoteCurrency: 'USD', trades: [{ date: '2026-01-01', side: 'BUY', qty: 10, price: 10, currency: 'USD' }] }],
        { A: [null, 20, null, 22] }, rates, null);
    assert.deepStrictEqual(gap.mv, [200, 200, 200, 220]);

    // Total return: a dividend lands on its ex-date, on the shares held the day before. 10 held,
    // a $1 dividend going ex on day 3 while the price drops by it: price-only reads -10%, total 0%.
    const tr = cohortMV(['2026-01-01', '2026-01-02', '2026-01-03'],
        [{ yahoo: 'A', quoteCurrency: 'USD', trades: [
            { date: '2026-01-01', side: 'BUY', qty: 10, price: 10, currency: 'USD' },
            { date: '2026-01-03', side: 'BUY', qty: 5, price: 9, currency: 'USD' },   // on the ex-date: no dividend
        ] }],
        { A: [10, 10, 9] }, rates, null, { A: [['2026-01-03', 1], ['2025-12-01', 7], ['2026-02-01', 7]] });
    assert.deepStrictEqual(tr.income, [0, 0, 10], 'only the 10 shares held before the ex-date; out-of-range events ignored');
    assert.strictEqual(twr(tr.mv, tr.flow, tr.income)[2], 0);
    assert.ok(Math.abs(twr(tr.mv, tr.flow)[2] - -0.1) < 1e-12, 'price only');
    assert.deepStrictEqual(cohortMV(['2026-01-01', '2026-01-03'], [{ yahoo: 'A', quoteCurrency: 'USD', trades: [] }],
        { A: [10, 9] }, rates, null, { A: [['2026-01-03', 1]] }).income, [0, 0], 'nothing held, nothing paid');
    // Income received: IBKR's record is actual; other lots, and IBKR shares before the record, are
    // estimated; a payment the record holds is never estimated again.
    const ir = incomeReceived({
        trades: [
            { date: '2023-01-10', side: 'BUY', qty: 10, platform: 'IB' },
            { date: '2023-01-10', side: 'BUY', qty: 4, platform: 'TD' },
            { date: '2025-06-01', side: 'SELL', qty: 4, platform: 'TD' },
        ],
        received: { from: '2024-03-29', rows: [['2024-05-20', '2024-05-10', 8.5, 'USD', 'Dividends'], ['2024-05-20', '2024-05-10', -1.5, 'USD', 'Withholding Tax']] },
    }, [['2023-05-10', 1], ['2024-05-10', 1], ['2025-05-10', 1], ['2026-05-10', 1]], rates, 'USD');
    // 2023: 14 shares, all estimated; 2024 and 2025: IBKR's record holds the 2024 payment, so only the
    // 4 TD shares are estimated (and the missing 2025 IBKR payment is not); 2026: TD sold out.
    assert.deepStrictEqual(ir, { actual: 7, estimated: 14 + 4 + 4 });
    // The last twelve months only: IBKR rows by payment date, the rest by ex-date.
    const irRecent = incomeReceived({ trades: [{ date: '2023-01-10', side: 'BUY', qty: 4, platform: 'TD' }, { date: '2023-01-10', side: 'BUY', qty: 10, platform: 'IB' }],
        received: { from: '2024-03-29', rows: [['2024-05-20', '2024-05-10', 7, 'USD', 'Dividends'], ['2025-11-20', '2025-11-10', 5, 'USD', 'Dividends']] } },
        [['2024-05-10', 1], ['2025-11-10', 1]], rates, 'USD', '2025-10-08');
    assert.deepStrictEqual(irRecent, { actual: 5, estimated: 4 });
    assert.deepStrictEqual(incomeReceived({ trades: [{ date: '2023-01-10', side: 'BUY', qty: 2, platform: 'IB' }] },
        [['2024-05-10', 3]], rates, 'USD'), { actual: 0, estimated: 6 }, 'no IBKR record at all: estimated');
    // A weekly calendar: an ex-date between two bars lands on the next one.
    assert.deepStrictEqual(cohortMV(['2026-01-02', '2026-01-09'],
        [{ yahoo: 'A', quoteCurrency: 'USD', trades: [{ date: '2025-12-01', side: 'BUY', qty: 4, price: 10, currency: 'USD' }] }],
        { A: [10, 10] }, rates, null, { A: [['2026-01-06', 0.5]] }).income, [0, 2]);

    // contributions(): each holding's share of the basket's TWR, adding up to it exactly. A is held
    // throughout (10 @ 10, 11, 11, 12); B is bought on day 2 (5 @ 20), then rises to 22. The buy is
    // cash in, not a gain, so B adds nothing until day 3. Returns: +10%, 0, +20/210; TWR 43/210.
    // A: 10/100, then 10/210 grown by 1.1 = 32/210. B: 10/210 grown by 1.1 = 11/210.
    {
        const cdays = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'];
        const A = { yahoo: 'A', quoteCurrency: 'USD', trades: [{ date: '2026-01-01', side: 'BUY', qty: 10, price: 10, currency: 'USD' }] };
        const B = { yahoo: 'B', quoteCurrency: 'USD', trades: [{ date: '2026-01-03', side: 'BUY', qty: 5, price: 20, currency: 'USD' }] };
        const closes = { A: [10, 11, 11, 12], B: [20, 20, 20, 22] };
        const parts = [A, B].map(h => cohortMV(cdays, [h], closes, rates, null));
        const whole = cohortMV(cdays, [A, B], closes, rates, null);
        const line = twr(whole.mv, whole.flow, whole.income);
        const c = contributions(parts);
        assert.ok(Math.abs(c.shares[0] - 32 / 210) < 1e-12 && Math.abs(c.shares[1] - 11 / 210) < 1e-12, 'each holding\'s share');
        assert.ok(Math.abs(c.total - line[3]) < 1e-12 && Math.abs(c.shares[0] + c.shares[1] - line[3]) < 1e-12, 'the shares add up to the line');
        // The workings. A's own return is 12/10 - 1 = +20%; its weight is 1, 1, then 110/210 while
        // B is held. B is held for one step only (+10%, at 100/210 of the basket). Each step's
        // points add up to that step's basket return.
        assert.ok(Math.abs(c.own[0] - 0.2) < 1e-12 && Math.abs(c.own[1] - 0.1) < 1e-12, 'own returns');
        assert.ok(Math.abs(c.weight[0] - (2 + 110 / 210) / 3) < 1e-12 && Math.abs(c.weight[1] - 100 / 210) < 1e-12, 'average weight while held');
        assert.deepStrictEqual(c.steps.map(s => s.i), [1, 2, 3]);
        assert.ok(c.steps.every(s => Math.abs(s.c[0] + s.c[1] - s.r) < 1e-12), "a day's points add up to its return");
        assert.deepStrictEqual(contributions([cohortMV(cdays, [A], closes, rates, t => t.date > '2026-01-04')]).own, [null]);
        // A dividend is return: the price falls by the dividend paid, and the holding's share is 0.
        const div = cohortMV(['2026-01-01', '2026-01-02'], [A], { A: [10, 9] }, rates, null, { A: [['2026-01-02', 1]] });
        assert.ok(Math.abs(contributions([div]).shares[0]) < 1e-12, 'a dividend offsets its own ex-date drop');
        // A day with nothing priced breaks the chain, as in twr(): no return is invented across it.
        const gapped = contributions([{ mv: [100, null, 120], flow: [0, 0, 0] }]);
        assert.deepStrictEqual([gapped.total, gapped.shares[0]], [0, 0]);
        assert.strictEqual(twr([100, null, 120], [0, 0, 0])[2], 0);
    }

    // bookStart(): the first trade after the book last held nothing. A is a round trip in 2010 and
    // bought again in 2015; B opens in 2012, so the book starts there and not in 2010.
    {
        const t = (date, side, qty, balanceQty) => ({ date, side, qty, balanceQty });
        const A = { trades: [t('2010-03-01', 'BUY', 10, 10), t('2010-06-01', 'SELL', 10, 0), t('2015-01-05', 'BUY', 5, 5)] };
        const B = { trades: [t('2012-02-01', 'BUY', 3, 3)] };
        assert.strictEqual(bookStart([A, B]), '2012-02-01');
        // Never empty at a day's end: a sale to zero and another buy on the same day keep the start.
        const C = { trades: [t('2010-06-01', 'BUY', 2, 2)] };
        assert.strictEqual(bookStart([A, B, C]), '2010-03-01');
        // No running balance on the trades: counted from the quantities instead.
        assert.strictEqual(bookStart([{ trades: [{ date: '2010-03-01', side: 'BUY', qty: 1 }, { date: '2010-04-01', side: 'SELL', qty: 1 }, { date: '2011-01-03', side: 'BUY', qty: 1 }] }]), '2011-01-03');
        assert.strictEqual(bookStart([{ trades: [] }]), '');
        assert.strictEqual(bookStart([{ trades: [t('2010-03-01', 'BUY', 1, 1), t('2010-04-01', 'SELL', 1, 0)] }]), '');
    }

    // Weighted by value: a $300 leg at +10% and a $100 leg at -10% => +5%.
    const legs = [{ value: 300, quote: { '1y': 0.10 } }, { value: 100, quote: { '1y': -0.10 } }];
    assert.strictEqual(weightedMove(legs, '1y'), 0.05);
    // A leg with no data for the period must not drag the average toward zero.
    assert.strictEqual(weightedMove([...legs, { value: 1000, quote: { '1y': null } }], '1y'), 0.05);
    assert.strictEqual(weightedMove([{ value: 5, quote: { '1y': null } }], '1y'), null);
    // Locked: no values. One leg keeps its own move; two legs cannot be weighted, so null.
    assert.strictEqual(weightedMove([{ value: null, quote: { '1y': 0.07 } }], '1y'), 0.07);
    assert.strictEqual(weightedMove([{ value: null, quote: { '1y': 0.07 } }, { value: null, quote: { '1y': 0.01 } }], '1y'), null);
    assert.strictEqual(weightedMove([], '1y'), null);

    // Two instruments of one company collapse into a single row, costs and values summed.
    const holdings = [
        { yahoo: 'A', group: 'BYD', geography: 'China', currency: 'USD', qty: 10, costLC: 100, realizedLC: 5 },
        { yahoo: 'B', group: 'BYD', geography: 'China', currency: 'HKD', qty: 100, costLC: 1000, realizedLC: 10 },
        { yahoo: 'C', group: 'Solo', geography: 'US', currency: 'USD', qty: 1, costLC: 50, specialEps: 4, specialEpsLabel: 'Adj EPS' },
    ];
    const quotes = {
        A: { price: 20, priceUSD: 20, divYield: 0.01, '1y': 0.5 },
        B: { price: 20, priceUSD: 2, divYield: 0.03, '1y': 0 },
        C: { price: 100, priceUSD: 100, divYield: 0.02, '1y': null, eps: 5 },
    };
    const rows = build(holdings, rates, quotes);
    assert.strictEqual(rows.length, 2);
    const byd = rows.find(r => r.name === 'BYD');
    assert.strictEqual(byd.legs.length, 2);
    assert.strictEqual(byd.cost, 100 * 1 + 1000 * 0.1);   // 200
    assert.strictEqual(byd.value, 10 * 20 + 100 * 2);     // 400
    assert.strictEqual(byd.gain, 200);
    assert.strictEqual(byd.gainPct, 1);
    assert.strictEqual(byd.realized, 6);
    assert.strictEqual(byd.income, 8);
    assert.strictEqual(byd.yield, 0.02);                  // value-weighted online yields
    assert.strictEqual(byd.moves['1y'], 0.25);            // 200@+50% and 200@0%
    // Rows are sorted by value, and yield uses trailing dividends over market value.
    assert.strictEqual(rows[0].name, 'BYD');
    assert.strictEqual(rows[1].yield, 0.02);
    assert.strictEqual(rows[1].income, 2);

    // PE: normal PE is native price ÷ Yahoo's auto-fetched trailing EPS; special PE uses
    // meta.json's stock-tailored earnings figure instead. Multi-leg rows (BYD, no eps set
    // on A/B) leave both null — a group PE isn't well-defined without earnings weighting.
    const solo = rows.find(r => r.name === 'Solo');
    assert.strictEqual(solo.pe, 20);          // 100 / 5
    assert.strictEqual(solo.specialPe, 25);   // 100 / 4
    assert.strictEqual(solo.specialEpsLabel, 'Adj EPS');
    assert.strictEqual(byd.pe, null);
    assert.strictEqual(byd.specialPe, null);

    // Since-last-trade compares in USD. A pence trade at 500 GBp = $10 vs $20 spot = +100%.
    const pence = [{ yahoo: 'P', group: 'G', geography: 'UK', currency: 'GBp', qty: 1, costLC: 0, divTTM: 0,
        lastTrade: { date: '2026-01-01', side: 'BUY', price: 500, currency: 'Gbpence' } }];
    const pRow = build(pence, rates, { P: { priceUSD: 20 } })[0];
    assert.strictEqual(pRow.since, 1);
    assert.strictEqual(pRow.lastTrade.side, 'BUY');

    // The group's last trade is the most recent across its instruments.
    const two = [
        { yahoo: 'X', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 0, divTTM: 0,
          lastTrade: { date: '2026-01-01', side: 'BUY', price: 10, currency: 'USD' } },
        { yahoo: 'Y', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 0, divTTM: 0,
          lastTrade: { date: '2026-05-05', side: 'SELL', price: 50, currency: 'USD' } },
    ];
    const gRow = build(two, rates, { X: { priceUSD: 10 }, Y: { priceUSD: 25 } })[0];
    assert.strictEqual(gRow.lastTrade.date, '2026-05-05');
    assert.strictEqual(gRow.lastTrade.side, 'SELL');
    assert.strictEqual(gRow.since, -0.5); // 25 vs 50
    // A holding with no trade history yields null rather than NaN.
    assert.strictEqual(build([{ ...pence[0], lastTrade: null }], rates, { P: { priceUSD: 20 } })[0].since, null);

    // An unpriced instrument is skipped rather than crashing the page.
    assert.strictEqual(build(holdings, rates, { A: quotes.A }).length, 1);
    // A missing FX rate is loud, not a silent zero.
    assert.throws(() => build(holdings, { USD: 1 }, quotes), /no FX rate for HKD/);

    // Trough-multiple valuation, checked against the workbook's own GOOG row:
    // low 86.70 / EPS 4.96 = P/E Low 17.48; PEG Low = 17.48/22.7 = 0.77;
    // implied = 17.48 x 8.04 EPS = 140.54; PEG-implied = 0.77 x 26.9 x 8.04 = 166.54.
    const val = build(
        [{ yahoo: 'G', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 0,
           lowPrice: 86.7, lowEps: 4.96, lowGrowth: 0.227, growth: 0.269 }],
        rates, { G: { price: 200, priceUSD: 200, eps: 8.04 } },
    )[0];
    assert.ok(Math.abs(val.peLow - 17.48) < 0.01);
    assert.ok(Math.abs(val.implied - 140.54) < 0.05);
    // Premium to the trough multiple: 200 vs implied ~140.54 = +42% dearer.
    assert.ok(Math.abs(val.vsLow - (200 - val.implied) / val.implied) < 1e-12);
    assert.ok(Math.abs(val.vsLow - 0.423) < 0.001);
    // A ratio, so an ADR-recorded low gives the same multiple as the ordinary line: scaling
    // both low price and low EPS by the ADR ratio leaves peLow (and so implied/vsLow) intact.
    const adr = build(
        [{ yahoo: 'G', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 0,
           lowPrice: 86.7 * 5, lowEps: 4.96 * 5 }],
        rates, { G: { price: 200, priceUSD: 200, eps: 8.04 } },
    )[0];
    assert.ok(Math.abs(adr.peLow - val.peLow) < 1e-9);
    // No low recorded (ETFs, gold, bitcoin) -> nulls, never NaN.
    const none = build([{ yahoo: 'G', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 0 }],
        rates, { G: { price: 200, priceUSD: 200, eps: 8.04 } })[0];
    assert.strictEqual(none.peLow, null);
    assert.strictEqual(none.implied, null);
    assert.strictEqual(none.vsLow, null);
    // Loss-making at the low (negative EPS) is not a meaningful multiple.
    const loss = build([{ yahoo: 'G', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 0,
        lowPrice: 50, lowEps: -2 }], rates, { G: { price: 200, priceUSD: 200, eps: 8.04 } })[0];
    assert.strictEqual(loss.peLow, null);

    // Single-instrument rows carry a native price; merged rows do not.
    assert.strictEqual(rows.find(r => r.name === 'Solo').price, 100);
    assert.strictEqual(byd.price, null);
    assert.strictEqual(byd.primaryYahoo, 'A'); // larger leg (value 200 vs 200 -> A first is fine)

    // Grouping by geography buckets both BYD legs plus Solo into China + US.
    const geo = build(holdings, rates, quotes, 'geography');
    assert.deepStrictEqual(geo.map(g => g.name).sort(), ['China', 'US']);
    assert.strictEqual(geo.find(g => g.name === 'China').value, 400);
    assert.strictEqual(geo.find(g => g.name === 'China').legs.length, 2);

    // Grouping by sector reads the sector off the QUOTE, and anything without one is a fund.
    const secQuotes = {
        ...quotes,
        A: { ...quotes.A, sector: 'Technology' },
        B: { ...quotes.B, sector: 'Technology' },
    };
    const sec = build(holdings, rates, secQuotes, 'sector');
    assert.deepStrictEqual(sec.map(g => g.name).sort(), ['Funds', 'Technology']);
    assert.strictEqual(sec.find(g => g.name === 'Technology').legs.length, 2);   // A and B
    assert.strictEqual(sec.find(g => g.name === 'Funds').legs.length, 1);        // C, no sector
    const bonds = build(holdings, rates, { ...secQuotes, C: { ...quotes.C, bond: { coupon: 0.125 } } }, 'sector');
    assert.deepStrictEqual(bonds.map(g => g.name).sort(), ['Bonds', 'Technology'], 'a gilt is not a fund');

    // Grouping by instrument gives one row per holding, never merged.
    const inst = build(holdings, rates, quotes, 'instrument');
    assert.strictEqual(inst.length, 3);
    assert.ok(inst.every(r => r.legs.length === 1));
    assert.ok(inst.every(r => r.price != null));

    // avgQuote: average cost expressed in the QUOTE's currency, so it compares to the price.
    // Same currency both sides: nothing to convert.
    const sameCcy = build([{ yahoo: 'A', currency: 'USD', qty: 1, costLC: 10, avgPrice: 10, group: 'A', geography: 'US' }],
        rates, { A: { price: 12, currency: 'USD', priceUSD: 12 } }, 'instrument')[0];
    assert.strictEqual(sameCcy.avgPrice, 10);
    // Bought in pounds, quoted in pence — the CSUK case. 150.25 GBP must read as 15025 GBp,
    // not sit next to a 19820p price looking like a 99% loss.
    const penceAvg = build([{ yahoo: 'C', currency: 'GBP', qty: 1, costLC: 150.25, avgPrice: 150.25, group: 'C', geography: 'Europe' }],
        rates, { C: { price: 19820, currency: 'GBp', priceUSD: 396.4 } }, 'instrument')[0];
    assert.ok(Math.abs(penceAvg.avgPrice - 15025) < 0.01, `expected ~15025 GBp, got ${penceAvg.avgPrice}`);
    // A basket has no single unit, so no average — same rule as price and PE.
    const twoLegs = build([
        { yahoo: 'C', currency: 'GBP', qty: 1, costLC: 150.25, avgPrice: 150.25, group: 'C', geography: 'Europe' },
        { yahoo: 'C2', currency: 'GBp', qty: 1, costLC: 15025, avgPrice: 15025, group: 'C', geography: 'Europe' },
    ], rates, { C: { price: 19820, currency: 'GBp', priceUSD: 396.4 }, C2: { price: 19820, currency: 'GBp', priceUSD: 396.4 } }, 'company')[0];
    assert.strictEqual(twoLegs.avgPrice, null);
    assert.strictEqual(twoLegs.price, null);

    // valuation: derived from the quote alone, so it needs no position at all.
    const q = { price: 100, eps: 5, peLow: 8, lowPrice: 40, lowEps: 5, lowDate: '2022-10-28', currency: 'USD' };
    const v = valuation({}, q);
    assert.strictEqual(v.pe, 20);
    assert.strictEqual(v.implied, 40);          // trough multiple 8x on today's EPS of 5
    assert.strictEqual(v.vsLow, 1.5);           // 100 vs 40 = 150% dearer than its cheapest
    // A holding and a watchlist entry on the same quote MUST agree — one formula, no drift.
    const heldLeg = build([{ yahoo: 'X', currency: 'USD', qty: 1, costLC: 1, group: 'X', geography: 'US' }],
        rates, { X: q }, 'instrument')[0].legs[0];
    const watched = buildWatchlist([{ yahoo: 'X', name: 'X', geography: 'US' }], { X: q })[0];
    for (const k of ['pe', 'peLow', 'implied', 'vsLow', 'lowDate'])
        assert.strictEqual(watched[k], heldLeg[k], `watchlist ${k} disagrees with holding`);

    // A loss-maker has no meaningful multiple, and nothing may be fabricated from it.
    const lossMaker = valuation({}, { price: 10, eps: -2, currency: 'USD' });
    assert.strictEqual(lossMaker.pe, null);
    assert.strictEqual(lossMaker.implied, null);
    assert.strictEqual(lossMaker.vsLow, null);
    // meta.json overrides only fill gaps; a live quote always wins.
    assert.strictEqual(valuation({ eps: 99 }, { price: 100, eps: 5, currency: 'USD' }).pe, 20);
    assert.strictEqual(valuation({ eps: 4 }, { price: 100, currency: 'USD' }).pe, 25);

    // Special P/E precedence: manual override > recurring (normEps) > headline.
    const rec = valuation({}, { price: 100, eps: 5, normEps: 4, currency: 'USD' });
    assert.strictEqual(rec.pe, 20);                    // headline unchanged
    assert.strictEqual(rec.specialPe, 25);             // 100 / recurring 4
    assert.strictEqual(rec.specialEpsLabel, 'Recurring');
    const manual = valuation({ specialEps: 2, specialEpsLabel: 'FFO' }, { price: 100, eps: 5, normEps: 4, currency: 'USD' });
    assert.strictEqual(manual.specialPe, 50);          // manual 2 beats normEps
    assert.strictEqual(manual.specialEpsLabel, 'FFO');
    const plain = valuation({}, { price: 100, eps: 5, currency: 'USD' });
    assert.strictEqual(plain.specialPe, 20);           // no normEps -> Special == normal
    assert.strictEqual(plain.specialEpsLabel, null);

    // buildWatchlist drops names with no quote rather than rendering a blank row.
    assert.strictEqual(buildWatchlist([{ yahoo: 'NOPE', name: 'Nope' }], { X: q }).length, 0);

    // onUnderlying: an ADR's per-share figures are Yahoo-scaled to the RECEIPT while revenue and
    // income stay company-level. Dividing by the ordinary-shares-per-ADR ratio puts the filed
    // statements back on the company's own basis. Real figures: Kawasaki's FY2026.
    const adrEntry = { currency: 'JPY', years: [{ date: '2026-03-31', nic: 108157000000, eps: 51.764, ni: 108157000000, norm: 108157000000 }],
                  quarters: [{ date: '2025-06-30', eps: 2.0312 }] };
    const ord = onUnderlying(adrEntry, 0.4);
    assert.ok(Math.abs(ord.years[0].eps - 129.41) < 1e-9, 'KWHIY 51.764 / 0.4 must be the filed 129.41');
    assert.strictEqual(ord.years[0].nic, 108157000000);      // income is company-level; never rescaled
    assert.ok(Math.abs(ord.quarters[0].eps - 5.078) < 1e-9); // quarters follow the same scaling
    // The derived columns fall out of the rescaled EPS rather than needing their own conversion.
    assert.ok(Math.abs(ord.years[0].nic / ord.years[0].eps / 1e6 - 835.8) < 0.5, 'share count becomes the ordinary count');
    // Nintendo at 0.25 must reproduce its Frankfurt line, which trades 1:1 with the ordinary.
    assert.ok(Math.abs(onUnderlying({ years: [{ date: '2026-03-31', eps: 91.1275 }] }, 0.25).years[0].eps - 364.51) < 1e-9);
    // Not an ADR, or no ratio known: returned untouched rather than guessed at.
    assert.strictEqual(onUnderlying(adrEntry, undefined), adrEntry);
    assert.strictEqual(onUnderlying(adrEntry, 1), adrEntry);
    assert.strictEqual(onUnderlying(adrEntry, 0), adrEntry);
    assert.strictEqual(onUnderlying(null, 0.4), null);
    // A row with no EPS is passed through, not turned into NaN.
    assert.deepStrictEqual(onUnderlying({ years: [{ date: '2024-03-31', nic: 5 }] }, 0.4).years[0], { date: '2024-03-31', nic: 5 });
    // The source entry is never mutated — the Valuation panel still needs the per-receipt figures.
    assert.strictEqual(adrEntry.years[0].eps, 51.764);

    // shareBasisBreak, on Tokio Marine's real quarters as stored on 30 Oct 2026 (8766.T).
    const tokio = [
        { date: '2025-09-30', eps: 115.608, nic: 220015e6 },
        { date: '2025-12-31', eps: 111.83, nic: 212437e6 },
        { date: '2026-03-31', eps: 42.6437, nic: -368017e6 },
        { date: '2026-06-30', eps: 9.210667, nic: 264300e6 },
    ];
    assert.match(shareBasisBreak(tokio), /2026-03-31 has net income and EPS of opposite signs/);
    assert.match(shareBasisBreak([tokio[1], tokio[3]]), /15\.1x apart/, 'old shares beside new');
    // Ordinary drift is not a break: a 4% buyback over the year, and a loss quarter (both negative).
    assert.strictEqual(shareBasisBreak([{ eps: 1.00, nic: 100 }, { eps: 1.04, nic: 100 }, { eps: -0.50, nic: -49 }]), null);
    // A quarter missing either figure is not judged.
    assert.strictEqual(shareBasisBreak([{ eps: 1, nic: 100 }, { eps: 50 }, { nic: 9 }]), null);

    // quarterEnds walks back in three-month steps and lands on real month-ends: a December
    // year-end must give Sep 30, not an overflowed "Sep 31" (and a March one crosses the year).
    assert.deepStrictEqual(quarterEnds('2025-12-31'), ['2025-12-31', '2025-09-30', '2025-06-30', '2025-03-31']);
    assert.deepStrictEqual(quarterEnds('2026-03-31'), ['2026-03-31', '2025-12-31', '2025-09-30', '2025-06-30']);

    // fillMissingQuarters, on BYD's real FY2025 hole: Sep '25 is absent from Yahoo's series
    // while the three around it are filed. The annual minus those three IS the missing quarter.
    const bydYear = { date: '2025-12-31', rev: 803964958000, opinc: 38516936000, ni: 32619022000, nic: 32619022000 };
    const bydQ = [
        { date: '2025-03-31', rev: 170360448000, opinc: 8899868000, ni: 9154985000, nic: 9154985000, eps: 2.0782 },
        { date: '2025-06-30', rev: 200920500000, opinc: 6198055000, ni: 6355548000, nic: 6355548000 },
        { date: '2025-12-31', rev: 237699412000, opinc: 13228268000, ni: 9285849000, nic: 9285849000 },
    ];
    const filled = fillMissingQuarters(bydQ, [bydYear]);
    assert.strictEqual(filled.length, 4);
    const sep = filled.find(x => x.date === '2025-09-30');
    assert.ok(sep && sep.derivedQuarter);
    assert.strictEqual(sep.rev, 194984598000);          // 803.96B - (170.36 + 200.92 + 237.70)B
    assert.strictEqual(sep.nic, 7822640000);
    assert.strictEqual(sep.opinc, 10190745000);
    // Never a per-share figure: the quarter's own share base is unknown, and a bonus issue
    // inside the year (BYD's shares doubled in FY2025) would make an imputed EPS fiction.
    assert.strictEqual(sep.eps, undefined);
    // The point of the fill: four quarters now span a year, so the TTM guard accepts them.
    const span = (Date.parse(filled[3].date) - Date.parse(filled[0].date)) / 864e5;
    assert.ok(span >= 250 && span <= 290, `four filled quarters span ${span}d, outside the TTM window`);

    // Two holes are not determinable from one equation — leave both alone rather than guess.
    assert.strictEqual(fillMissingQuarters(bydQ.slice(0, 2), [bydYear]).length, 2);
    // A complete year needs nothing added, and must not be disturbed.
    assert.strictEqual(fillMissingQuarters(filled, [bydYear]).length, 4);
    // Idempotent: a second pass re-derives nothing (the derived quarter is matched, not replaced).
    assert.strictEqual(fillMissingQuarters(fillMissingQuarters(bydQ, [bydYear]), [bydYear]).length, 4);
    // A year with no quarters at all (Nintendo's ADR) stays empty — four holes, not one.
    assert.deepStrictEqual(fillMissingQuarters([], [bydYear]), []);
    // A missing quarter with no derivable top line is not added as a stub.
    assert.strictEqual(fillMissingQuarters(bydQ.map(({ rev, ...r }) => r), [{ date: '2025-12-31', nic: 1 }]).length, 3);

    // holdingAge: how long the MONEY has been in, not how long the ticker has been on the sheet.
    const usd = () => 1;
    // One lot, one year.
    assert.strictEqual(Math.round(holdingAge(
        [{ date: '2025-08-09', side: 'BUY', qty: 10, price: 100, currency: 'USD' }], '2026-08-09', usd).days), 365);
    // Two equal-cost lots, four and two years old -> three years.
    const twoLots = holdingAge([
        { date: '2022-08-09', side: 'BUY', qty: 10, price: 100, currency: 'USD' },
        { date: '2024-08-09', side: 'BUY', qty: 10, price: 100, currency: 'USD' }], '2026-08-09', usd);
    assert.ok(Math.abs(twoLots.days - 3 * 365) < 2);
    assert.strictEqual(twoLots.lots, 2);
    // Weighted by COST, not by lot count: a 9x bigger recent buy pulls the average to the recent one.
    const skewed = holdingAge([
        { date: '2016-08-09', side: 'BUY', qty: 1, price: 100, currency: 'USD' },
        { date: '2025-08-09', side: 'BUY', qty: 9, price: 100, currency: 'USD' }], '2026-08-09', usd);
    assert.ok(Math.abs(skewed.days - (10 * 365 * 0.1 + 365 * 0.9)) < 2);
    // FIFO: selling the old lot leaves the RECENT one, so the position reads new — the BYD case,
    // where measuring from the first-ever buy would claim 2018 for money that went in last year.
    const reentry = holdingAge([
        { date: '2018-01-22', side: 'BUY', qty: 10, price: 100, currency: 'USD' },
        { date: '2024-01-22', side: 'SELL', qty: 10, price: 200, currency: 'USD' },
        { date: '2025-08-09', side: 'BUY', qty: 5, price: 300, currency: 'USD' }], '2026-08-09', usd);
    assert.strictEqual(Math.round(reentry.days), 365);
    assert.strictEqual(reentry.firstOpen, '2025-08-09');
    // A partial sell consumes the oldest lot first and leaves the remainder of it open.
    const partial = holdingAge([
        { date: '2020-08-09', side: 'BUY', qty: 10, price: 100, currency: 'USD' },
        { date: '2026-08-09', side: 'SELL', qty: 4, price: 200, currency: 'USD' }], '2026-08-09', usd);
    assert.strictEqual(Math.round(partial.days), 6 * 365 + 1);      // one leap day (2024) in the window
    assert.strictEqual(partial.lots, 1);
    // Fully closed, or nothing usable: null rather than a misleading zero.
    assert.strictEqual(holdingAge([
        { date: '2020-08-09', side: 'BUY', qty: 10, price: 100, currency: 'USD' },
        { date: '2026-08-09', side: 'SELL', qty: 10, price: 200, currency: 'USD' }], '2026-08-09', usd), null);
    assert.strictEqual(holdingAge([], '2026-08-09', usd), null);
    assert.strictEqual(holdingAge(null, '2026-08-09', usd), null);
    // Different currencies are weighted through the rate, so one leg cannot dominate by denomination.
    const fxAge = holdingAge([
        { date: '2016-08-09', side: 'BUY', qty: 1, price: 100, currency: 'JPY' },     // ~$1 of cost
        { date: '2025-08-09', side: 'BUY', qty: 1, price: 100, currency: 'USD' }],    // $100 of cost
        '2026-08-09', c => (c === 'JPY' ? 0.01 : 1));
    assert.ok(Math.abs(fxAge.days - (10 * 365 * (1 / 101) + 365 * (100 / 101))) < 3);
    // build() surfaces it per row, pooling the legs of a multi-listing group.
    const heldRows = build([
        { yahoo: 'A', group: 'G', geography: 'US', currency: 'USD', qty: 1, costLC: 100,
          trades: [{ date: '2024-08-09', side: 'BUY', qty: 1, price: 100, currency: 'USD' }] }],
        { USD: 1 }, { A: { priceUSD: 120, price: 120, currency: 'USD' } }, 'company', '2026-08-09');
    assert.ok(Math.abs(heldRows[0].held.days - 2 * 365) < 2);

    // annualised: the row's own Gain/Loss %, compounded over the Held period beside it.
    // 100 -> 120 over exactly two years is 20% total, which is 9.54% a year.
    assert.ok(Math.abs(heldRows[0].cagr - (Math.sqrt(1.2) - 1)) < 1e-3);
    // Exactly one year is the SAME number as the % column, by construction — nothing compounds.
    assert.ok(Math.abs(annualised(120, 100, { days: 365 }) - 0.2) < 1e-12);
    // Four years of doubling: 2^(1/4) - 1 = 18.92%.
    assert.ok(Math.abs(annualised(200, 100, { days: 4 * 365 }) - (Math.pow(2, 0.25) - 1)) < 1e-12);
    // A loss annualises too — it must, or the column would only ever flatter.
    assert.ok(annualised(50, 100, { days: 2 * 365 }) < -0.29);
    // THE guard. HKEX, bought yesterday, up 4.4%: a real +597,024,777% that must never print.
    assert.strictEqual(annualised(104.4, 100, { days: 1 }), null);
    // ...and the boundary either side of it, so the rule is exactly "a year", not "about a year".
    assert.strictEqual(annualised(120, 100, { days: 364.9 }), null);
    assert.ok(annualised(120, 100, { days: 365 }) != null);
    // Nothing to compound, or nothing to compound it over.
    assert.strictEqual(annualised(120, 0, { days: 800 }), null);      // no cost basis
    assert.strictEqual(annualised(0, 100, { days: 800 }), null);      // wiped out: -100%, undated
    assert.strictEqual(annualised(120, 100, null), null);             // no open lots
    assert.strictEqual(annualised(120, 100, undefined), null);

    // fiscalQuarter: the label a broker's earnings notice uses, for off-calendar filers.
    // Disney's year ends late September, so the quarter this app calls "Qtr Jun '26" is the
    // "Q3 '26" its notice names — the mismatch that prompted this.
    const disneyYears = [{ date: '2024-09-30' }, { date: '2025-09-30' }];
    assert.strictEqual(fiscalQuarter('2025-12-31', disneyYears).label, 'Q1 FY26');
    assert.strictEqual(fiscalQuarter('2026-03-31', disneyYears).label, 'Q2 FY26');
    assert.strictEqual(fiscalQuarter('2026-06-30', disneyYears).label, 'Q3 FY26');
    assert.strictEqual(fiscalQuarter('2026-09-30', disneyYears).label, 'Q4 FY26');  // ON the year end is Q4, not Q0
    // A March filer: Jun is Q1 of the year ending the following March.
    assert.strictEqual(fiscalQuarter('2025-06-30', [{ date: '2026-03-31' }]).label, 'Q1 FY26');
    assert.strictEqual(fiscalQuarter('2026-03-31', [{ date: '2026-03-31' }]).label, 'Q4 FY26');
    // A December filer needs no second label — "Qtr Jun '26" already is Q2 2026.
    assert.strictEqual(fiscalQuarter('2026-06-30', [{ date: '2025-12-31' }]), null);
    // Nothing to derive from, or a period end off the quarter grid: say nothing.
    assert.strictEqual(fiscalQuarter('2026-06-30', []), null);
    assert.strictEqual(fiscalQuarter('2026-05-31', [{ date: '2025-09-30' }]), null);

    // New buys: only this year's buys, at their own prices; trims of old shares leave them alone.
    const nb = (trades, qty, currency = 'USD') => ({ yahoo: 'X', currency, qty, trades });
    const T = (date, side, qty, price, currency = 'USD') => ({ date, side, qty, price, currency });
    const mixed = newBuys([nb([T('2025-03-01', 'BUY', 10, 50), T('2026-02-01', 'BUY', 4, 100),
        T('2026-05-01', 'BUY', 6, 150), T('2026-06-01', 'SELL', 3, 160)], 17)], '2026-01-01', rates);
    assert.strictEqual(mixed.length, 1);
    assert.strictEqual(mixed[0].qty, 10, 'the trim came out of the 2025 shares');
    assert.strictEqual(mixed[0].avgPrice, 130, '(4 x 100 + 6 x 150) / 10');
    assert.strictEqual(mixed[0].costLC, 1300);
    assert.strictEqual(mixed[0].realizedLC, 0);
    assert.deepStrictEqual(mixed[0].trades.map(t => t.date), ['2026-02-01', '2026-05-01']);
    assert.strictEqual(mixed[0].lastTrade.date, '2026-05-01');
    // Sold past the old shares: never more than is held.
    const oversold = newBuys([nb([T('2025-03-01', 'BUY', 2, 50), T('2026-02-01', 'BUY', 10, 100),
        T('2026-06-01', 'SELL', 5, 120)], 7)], '2026-01-01', rates);
    assert.strictEqual(oversold[0].qty, 7);
    assert.strictEqual(oversold[0].costLC, 700);
    // Nothing bought this year: not in the cohort.
    assert.strictEqual(newBuys([nb([T('2025-03-01', 'BUY', 2, 50)], 2)], '2026-01-01', rates).length, 0);
    // A buy logged in pence on a holding kept in pounds: cost lands in the holding's currency.
    const nbPence = newBuys([nb([T('2026-02-01', 'BUY', 10, 500, 'GBp')], 10, 'GBP')], '2026-01-01', { USD: 1, GBP: 2 });
    assert.strictEqual(nbPence[0].avgPrice, 5);
    // And build() turns it into an ordinary row: value at today's price, gain on the new cost.
    const nbRows = build(mixed, rates, { X: { price: 140, priceUSD: 140, currency: 'USD' } }, 'instrument', '2026-10-15');
    assert.strictEqual(nbRows[0].value, 1400);
    assert.strictEqual(nbRows[0].cost, 1300);
    assert.strictEqual(nbRows[0].realized, 0);

    // Existing: the rest of the position, at its 31 Dec average cost; the two cohorts add up.
    const T2 = (date, side, qty, price, avgPrice) => ({ ...T(date, side, qty, price), avgPrice });
    const mixedEx = { yahoo: 'X', currency: 'USD', qty: 17, realizedLC: 25, trades: [T2('2025-03-01', 'BUY', 10, 50, 50),
        T2('2026-02-01', 'BUY', 4, 100, 64.29), T2('2026-05-01', 'BUY', 6, 150, 86.25), T2('2026-06-01', 'SELL', 3, 160, 86.25)] };
    const ex = existingShares([mixedEx], '2026-01-01', rates);
    assert.strictEqual(ex[0].qty, 7, '10 held on 31 Dec, 3 sold this year');
    assert.strictEqual(ex[0].avgPrice, 50, 'the 31 Dec average cost, not the pooled one');
    assert.strictEqual(ex[0].costLC, 350);
    assert.strictEqual(ex[0].realizedLC, 25, 'realized gains stay with the old shares');
    assert.deepStrictEqual(ex[0].trades.map(t => t.side), ['BUY', 'SELL'], 'old buys and this year\'s sales');
    assert.strictEqual(ex[0].qty + newBuys([mixedEx], '2026-01-01', rates)[0].qty, mixedEx.qty, 'the cohorts add up');
    // Untouched this year: the holding itself, received and all.
    const old = { yahoo: 'Y', currency: 'USD', qty: 5, received: { rows: [] }, trades: [T2('2024-01-01', 'BUY', 5, 10, 10)] };
    assert.strictEqual(existingShares([old], '2026-01-01', rates)[0], old);
    // Bought only this year, or old shares all sold: not in the cohort.
    assert.strictEqual(existingShares([nb([T('2026-02-01', 'BUY', 4, 100)], 4)], '2026-01-01', rates).length, 0);
    assert.strictEqual(existingShares([{ yahoo: 'Z', currency: 'USD', qty: 2, trades: [T2('2025-01-01', 'BUY', 2, 10, 10),
        T2('2026-02-01', 'BUY', 2, 12, 11), T2('2026-03-01', 'SELL', 2, 13, 11)] }], '2026-01-01', rates).length, 0);

    console.log('selftest ok');
}
