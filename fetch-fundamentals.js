#!/usr/bin/env node
// `npm run fundamentals` — balance-sheet and income facts for the names SEC EDGAR cannot reach.
//
// capital.json comes from EDGAR and covers US filers, which is 38 of 59 holdings. The other 18 are
// Hong Kong, Tokyo, Paris, London, Frankfurt and Seoul lines that file with their own exchange:
// BYD reports to HKEX, and its US line BYDDY is an UNSPONSORED ADR that appears nowhere in the SEC
// ticker map at all. Without this they have no ROIC, no gross profitability and no turnover.
//
// Yahoo's fundamentals-timeseries endpoint carries all of it and — unlike quoteSummary, which
// answers "Invalid Crumb" — needs no authentication. Verified against 1211.HK, which returns four
// years of every field used here.
//
// EDGAR still wins where both exist. It is the filing itself rather than a vendor's reading of it,
// and mixing the two bases inside one series would make a trend that is partly an accounting
// change look like a change in the business.

const fs = require('fs');

const OUT = 'capital-yahoo.json';
const BASE = 'https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/';

// Yahoo's names for the seven figures the three metrics need. Revenue and operating income are
// taken from HERE rather than from earnings.json on purpose: a ratio whose numerator and
// denominator come from different sources can silently mix currencies or accounting bases, and
// BYD reports in CNY while its ADR line is priced in USD.
const TYPES = [
    'annualTotalAssets', 'annualCurrentLiabilities', 'annualGrossProfit',
    'annualTotalRevenue', 'annualTaxProvision', 'annualPretaxIncome', 'annualOperatingIncome',
    'annualOperatingCashFlow',       // D71: P/OCF for every name EDGAR cannot reach
    'annualCashAndCashEquivalents',  // D104: cash comes out of ROIC's invested capital
    // D134: free cash flow and book value per share for the forward reading (forward.js). Yahoo's
    // "common" equity is not always net of preference capital (HSBC's equals its total), so for a
    // bank the book can carry its AT1; a Deep dive on a pb_roe name checks the book (O8).
    'annualCapitalExpenditure', 'annualCommonStockEquity',
    // D135: stock-based pay, so the forward reading's cash base is free cash flow less stock pay.
    'annualStockBasedCompensation',
    // D142: total revenue under Yahoo's new code, since `annualTotalRevenue` returns an empty series
    // from about 8 Dec 2026. Fills only where the old name sent nothing (fetch-prices.js CODES).
    'EQT07_12M',
];
const CODE = { EQT07_12M: 'rev' };
const FIELD = {
    annualCapitalExpenditure: 'capex', annualCommonStockEquity: 'equity',
    annualStockBasedCompensation: 'sbc',
    annualCashAndCashEquivalents: 'cash',
    annualTotalAssets: 'assets', annualCurrentLiabilities: 'liabCurrent',
    annualGrossProfit: 'grossProfit', annualTotalRevenue: 'rev',
    annualTaxProvision: 'tax', annualPretaxIncome: 'pretax', annualOperatingIncome: 'opinc',
    annualOperatingCashFlow: 'cfo',
};

const sleep = (ms = 400) => new Promise(r => setTimeout(r, ms));

function getJson(url) {
    return new Promise((resolve, reject) => {
        require('https').get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
            if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
        }).on('error', reject);
    });
}

// One symbol -> { 'YYYY-MM-DD': { assets, liabCurrent, ... } }, keyed by the fiscal year end the
// filing itself reports.
function parse(payload) {
    const byYear = {};
    const results = payload?.timeseries?.result || [];
    // Old names first, then a D142 code only where its old name gave nothing for that year.
    for (const [map, fillOnly] of [[FIELD, false], [CODE, true]]) {
        for (const series of results) {
            const key = Object.keys(series).find(k => map[k]);
            const field = map[key];
            if (!field) continue;
            for (const point of series[key] || []) {
                const raw = (point?.reportedValue ?? point?.restatedValue)?.raw;
                const end = point?.asOfDate;
                if (typeof raw !== 'number' || !end) continue;
                const row = (byYear[end] = byYear[end] || {});
                if (fillOnly && row[field] != null) continue;
                // Yahoo reports capital spending as a negative cash flow and EDGAR as a positive payment.
                // capitalMetrics subtracts it, so it is stored as EDGAR has it, or FCF would ADD capex.
                row[field] = field === 'capex' ? Math.abs(raw) : raw;
            }
        }
    }
    // A year with no assets cannot produce any of the three, so it is not worth storing.
    return Object.fromEntries(Object.entries(byYear).filter(([, v]) => v.assets > 0));
}

// The stored years, with this fetch's on top field by field (D138): a fresh value wins wherever Yahoo
// sent one, so a restatement propagates, and a year or a field it no longer sends is kept. The same
// rule as earnings.json's mergeEarnings.
function mergeYears(old, fresh) {
    const out = { ...(old || {}) };
    for (const [end, v] of Object.entries(fresh || {})) out[end] = { ...(out[end] || {}), ...v };
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

async function main() {
    const holdings = JSON.parse(fs.readFileSync('holdings.json', 'utf8')).holdings || [];
    let watch = [];
    try { watch = JSON.parse(fs.readFileSync('watchlist.json', 'utf8')); } catch { /* optional */ }
    let edgar = {};
    try { edgar = JSON.parse(fs.readFileSync('capital.json', 'utf8')).capital || {}; }
    catch { console.log('note no capital.json — fetching every name from Yahoo'); }

    // Only what EDGAR missed. Re-fetching the rest would spend requests to get a worse answer.
    const want = [...new Set([...holdings.map(h => h.yahoo), ...watch.map(w => w.yahoo)])]
        .filter(t => t && !edgar[t]);

    // D138: history accretes, as earnings.json's does. Yahoo returns about four fiscal years, so
    // rebuilding the file from each fetch dropped the oldest year every time a new one was filed, and
    // a failed fetch dropped the whole name until the next run.
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')).capital || {}; } catch { /* first run */ }
    const capital = {};
    let ok = 0, empty = 0, failed = 0;
    for (const t of want) {
        // period2 must be a PLAUSIBLE timestamp. 9999999999 is accepted with a 200 and an empty
        // result for every series - the request looks like it worked and returns nothing, which
        // cost 69 names on the first run. A year ahead of now is far enough.
        const url = `${BASE}${encodeURIComponent(t)}?symbol=${encodeURIComponent(t)}`
            + `&type=${TYPES.join(',')}&period1=1262304000&period2=${Math.floor(Date.now() / 1000) + 31536000}&merge=false`;
        try {
            const years = mergeYears(prev[t], parse(await getJson(url)));
            const n = Object.keys(years).length;
            if (n) { capital[t] = years; ok++; } else empty++;
        } catch (e) {
            failed++;
            if (prev[t]) capital[t] = prev[t];
            console.error(`      ${t}: ${e.message}`);
        }
        await sleep();
    }

    // Names asked for and not found: ETFs, some banks and new listings have nothing to return. Kept
    // so the cycle's gap check (D70) does not re-crawl everything every run for names that cannot fill.
    const unreachable = want.filter(t => !capital[t]).sort();
    fs.writeFileSync(OUT, JSON.stringify({ updated: new Date().toISOString(), capital, unreachable }, null, 1) + '\n');
    const yrs = Object.values(capital).reduce((a, c) => a + Object.keys(c).length, 0);
    console.log(`wrote ${OUT} — ${ok} names, ${yrs} fiscal years`
        + `${empty ? `, ${empty} with nothing to return` : ''}${failed ? `, ${failed} failed` : ''}`);
}

// Tracked names with earnings but no capital facts from either source, and the age of the older
// file. Pure so it can be tested; `--gaps` prints it for run-daily.ps1 (D70). On 14 Sep 48 watchlist
// names had none — capital.json and capital-yahoo.json were last refreshed on 1 Sep and nothing ran
// either script again, so every name added since read "capital test unavailable".
function capitalGaps({ edgar = {}, yahoo = {}, quotes = {}, names = [] }, now = Date.now()) {
    const have = new Set([...Object.keys(edgar.capital || {}), ...Object.keys(yahoo.capital || {}), ...(yahoo.unreachable || [])]);
    const missing = [...new Set(names)].filter(t => t && quotes[t]?.eps > 0 && !have.has(t)).sort();
    const age = u => (u ? (now - Date.parse(u)) / 864e5 : Infinity);
    return { missing, ageDays: Math.round(Math.max(age(edgar.updated), age(yahoo.updated))) };
}

if (require.main === module && process.argv.includes('--gaps')) {
    const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
    const names = [...(read('holdings.json', {}).holdings || []), ...read('watchlist.json', [])].map(x => x.yahoo);
    console.log(JSON.stringify(capitalGaps({ edgar: read('capital.json', {}), yahoo: read('capital-yahoo.json', {}),
        quotes: read('prices.json', {}).quotes || {}, names })));
} else if (require.main === module && process.argv.includes('--selftest')) {
    const assert = require('assert');
    const now = Date.parse('2026-09-14T00:00:00Z');
    const g = capitalGaps({
        edgar: { updated: '2026-09-01T00:00:00Z', capital: { GOOG: {} } },
        yahoo: { updated: '2026-09-10T00:00:00Z', capital: { '1211.HK': {} }, unreachable: ['EWY'] },
        quotes: { GOOG: { eps: 1 }, '1211.HK': { eps: 1 }, 'AZN.L': { eps: 4 }, EWY: { eps: 1 }, VOO: {} },
        names: ['GOOG', '1211.HK', 'AZN.L', 'EWY', 'VOO', 'AZN.L'],
    }, now);
    assert.deepStrictEqual(g.missing, ['AZN.L'], 'held/covered/unreachable/no-EPS names are not gaps');
    assert.strictEqual(g.ageDays, 13, 'the OLDER file sets the age');
    const p = parse({ timeseries: { result: [
        { annualTotalAssets: [{ asOfDate: '2025-12-31', reportedValue: { raw: 100 } }] },
        { annualCapitalExpenditure: [{ asOfDate: '2025-12-31', reportedValue: { raw: -7 } }] },
        { annualCommonStockEquity: [{ asOfDate: '2025-12-31', reportedValue: { raw: 40 } }] },
        { annualStockBasedCompensation: [{ asOfDate: '2025-12-31', reportedValue: { raw: 3 } }] },
    ] } });
    assert.deepStrictEqual(p['2025-12-31'], { assets: 100, capex: 7, equity: 40, sbc: 3 }, 'capex stored positive, as EDGAR files it');
    // D142: revenue from the new code, in restatedValue, only where the old name is empty.
    const pc = parse({ timeseries: { result: [
        { annualTotalAssets: [{ asOfDate: '2025-12-31', reportedValue: { raw: 100 } }, { asOfDate: '2024-12-31', reportedValue: { raw: 90 } }] },
        { meta: { type: ['annualTotalRevenue'] }, annualTotalRevenue: [{ asOfDate: '2024-12-31', reportedValue: { raw: 50 } }] },
        { EQT07_12M: [{ asOfDate: '2025-12-31', restatedValue: { raw: 60 } }, { asOfDate: '2024-12-31', restatedValue: { raw: 51 } }] },
    ] } });
    assert.deepStrictEqual([pc['2025-12-31'].rev, pc['2024-12-31'].rev], [60, 50]);
    // A year Yahoo no longer sends is kept; a restated field is replaced; an omitted one is kept.
    const m = mergeYears({ '2021-12-31': { assets: 50 }, '2025-12-31': { assets: 90, sbc: 2 } },
        { '2025-12-31': { assets: 100 }, '2026-12-31': { assets: 110 } });
    assert.deepStrictEqual(Object.keys(m), ['2021-12-31', '2025-12-31', '2026-12-31']);
    assert.deepStrictEqual(m['2025-12-31'], { assets: 100, sbc: 2 });
    console.log('selftest ok');
} else if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { parse, mergeYears, TYPES, FIELD, capitalGaps };
