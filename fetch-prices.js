// Fetches quotes + FX rates from Yahoo Finance, writes prices.json.
// Run by .github/workflows/prices.yml; also `node fetch-prices.js` locally.
const fs = require('fs');
// Quantities and trades are sealed in holdings.json (vault.js, D67). Without the passphrase the
// quotes still fetch — tickers are public — but nothing sized by Leo's positions is written.
const { seal: sealValue, readHoldings } = require('./vault');
const { holdings, full: HOLDINGS_FULL, sealed: HOLDINGS_SEALED } = readHoldings();
// A value series built from trades: ciphertext when the source was sealed, absent when it could not
// be opened, plain only for a legacy unsealed holdings.json.
const publishable = v => !HOLDINGS_FULL ? null : HOLDINGS_SEALED ? sealValue(v) : v;
// Stocks watched but not owned. They ride the SAME pipeline (quotes, weekly history, trough
// PE, annual financials) — no second fetch path — but they are deliberately absent from
// navHistory() and from every portfolio total. See buildWatchlist() in portfolio.js.
const watchlist = require('./watchlist.json');
// Splits declared in meta.json, by Yahoo symbol — see mergeSplits.
const DECLARED_SPLITS = Object.fromEntries([...holdings, ...watchlist].filter(x => x.splits).map(x => [x.yahoo, x.splits]));
const { cohortMV, twr, bookStart, shareBasisBreak, ownQty } = require('./portfolio.js'); // local, dependency-free — CI stays clean
const { giltQuote } = require('./gilt-quote.js');   // likewise
const forward = require('./forward.js');            // likewise: the lens arithmetic, D134

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const DAY = 86400;
const weekEnd = ts => ts + ((5 - new Date(ts * 1000).getUTCDay() + 7) % 7) * DAY;

// Fractional change (0.25 = +25%) from the first close on/after cutoff, to current.
// Fractions, not whole percents: the page formats them, and every other ratio in
// this codebase is a fraction. Rounded to 4dp purely to keep prices.json small.
function pctFrom(timestamps, closes, cutoffTs, current) {
    for (let i = 0; i < timestamps.length; i++) {
        if (timestamps[i] >= cutoffTs && closes[i] != null) {
            return Math.round(((current - closes[i]) / closes[i]) * 1e4) / 1e4;
        }
    }
    return null;
}

// "% change today": current price vs the previous regular-session close. A one-day move needs a
// precise base — pctFrom's date-cutoff is too coarse (a Monday's cutoff would skip Friday). Yahoo's
// meta.previousClose IS that prior-day close (the number driving its own quote page), when it is
// sent. Rounded to 4dp like every other movement; a fraction (0.012 = +1.2%).
//
// It is not sent: on 21 Nov 2026 the chart call (range=1y) carried no previousClose for any ticker,
// so the daily bars are the main path, not a rare fallback. The base is the newest close from a
// session BEFORE the price's own, with each bar's day read on the exchange's clock (gmtoffset) and
// the price's session taken from regularMarketTime. Telling today's bar by its value, as the rule
// below did, failed whenever the bar and the price differ by a hair, and the move then read 0.00%:
// - VUSA.L's price came as 102.232 and its bar as 102.2325, so -3.29% read 0.00% for a day.
// - A US bar lags the live price by a tick mid-session: 3 to 10 tickers a run read 0.00% on
//   20 Nov (NVDA -11.8%, AVGO -12.1%, MRVL -10.9%), each right again on the next run.
// - Sydney's session opens at 23:00 UTC the day before and Yahoo also sends a bar at the last
//   trade, so CSL.AX had two bars for one session and skipping one left the other as "yesterday".
// The value test stays only for a response without timestamps.
function prevSessionClose(meta, closes, current, timestamps = null) {
    if (meta.previousClose > 0) return meta.previousClose;
    const off = meta.gmtoffset ?? meta.currentTradingPeriod?.regular?.gmtoffset;
    if (timestamps?.length === closes.length && meta.regularMarketTime > 0 && Number.isFinite(off)) {
        const day = s => new Date((s + off) * 1000).toISOString().slice(0, 10);
        const session = day(meta.regularMarketTime);
        for (let i = closes.length - 1; i >= 0; i--) {
            if (closes[i] != null && timestamps[i] != null && day(timestamps[i]) < session) return closes[i];
        }
        return null;
    }
    // Skip the newest bar ONLY when it IS today's live bar — which Yahoo marks by setting that
    // bar's close to the live price itself. The old rule skipped the newest non-null bar
    // unconditionally, and Yahoo leaves today's daily bar NULL on a good number of tickers: for
    // those the newest non-null bar is a COMPLETED session, so skipping it silently compared
    // against the session before that. ARM read -4.83% (against 2026-08-07) when it was +0.40%
    // (against 2026-08-10), and 21 of 75 tickers were wrong the same way, by up to 5 points.
    // Compared with a relative tolerance, not ===: the closes array comes back at float32
    // precision (46.41999816894531) while regularMarketPrice is a clean double (46.42), so exact
    // equality never fires and every closed market read ~0%. 1e-6 is far below any real move and
    // comfortably above that representation noise.
    const isLive = v => Math.abs(v - current) <= Math.abs(current) * 1e-6;
    let skippedLive = false;
    for (let i = closes.length - 1; i >= 0; i--) {
        if (closes[i] == null) continue;
        if (!skippedLive && isLive(closes[i])) { skippedLive = true; continue; }
        return closes[i];
    }
    return null;
}
function dailyMove(meta, closes, current, timestamps = null) {
    const prev = prevSessionClose(meta, closes, current, timestamps);
    return prev > 0 ? Math.round(((current - prev) / prev) * 1e4) / 1e4 : null;
}

function movements(timestamps, closes, current, now = Date.now() / 1000) {
    const jan1 = Math.floor(Date.UTC(new Date(now * 1000).getUTCFullYear(), 0, 1) / 1000);
    return {
        '7d': pctFrom(timestamps, closes, now - 7 * DAY, current),
        '1m': pctFrom(timestamps, closes, now - 30 * DAY, current),
        '3m': pctFrom(timestamps, closes, now - 91 * DAY, current),
        '6m': pctFrom(timestamps, closes, now - 182 * DAY, current),
        '1y': pctFrom(timestamps, closes, now - 365 * DAY, current),
        'ytd': pctFrom(timestamps, closes, jan1, current),
    };
}

// One request per ticker: a year of daily closes covers every period column.
// Retries transient failures — CI runs from a shared IP that Yahoo rate-limits,
// and a single hiccup would otherwise silently drop a holding from the dashboard.
async function fetchTicker(ticker, attempts = 3) {
    // Index symbols start with a caret (^GSPC); encode it so the URL stays valid.
    // `split` rides along free with the dividends already asked for. It is what tells us whether
    // to trust the consensus forward EPS: see recentSplit() below.
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker.replace('^', '%5E')}?range=1y&interval=1d&events=div,split`;
    let lastErr;
    for (let a = 0; a < attempts; a++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const r = (await res.json()).chart?.result?.[0];
            if (!r?.meta?.regularMarketPrice) throw new Error('no price in response');
            const q = shape(r);
            for (const [day, c] of q.series.dropped) console.log(`drop ${ticker} ${day}: close ${c} ignored, zero volume and reversed at once`);
            return q;
        } catch (e) {
            lastErr = e;
            if (a < attempts - 1) await new Promise(r => setTimeout(r, 600 * (a + 1)));
        }
    }
    throw lastErr;
}


function shape(r, declared = DECLARED_SPLITS[r.meta.symbol], now = Date.now()) {
    const price = r.meta.regularMarketPrice;
    const timestamps = r.timestamp || [];
    const splits = mergeSplits(yahooSplits(r.events?.splits), declared);
    const applied = [];
    const dropped = [];
    const bars = r.indicators?.quote?.[0] || {};
    const closes = unsplit(timestamps, dropBadCloses(timestamps, bars.close || [], bars.volume, price, dropped), splits, applied);
    const divTTM = Object.values(r.events?.dividends || {}).reduce((sum, d) => sum + (d.amount || 0), 0);
    // Yahoo's previousClose lags a split the same way: for a day or two the live price is per new
    // share and previousClose per old, and 1D reads the ratio as a move (TKOMY: -93%, 8 Oct 2026).
    let previousClose = r.meta.previousClose;
    for (const sp of splits) {
        if (now - Date.parse(sp.date) < 7 * DAY * 1000 && previousClose > 0 && price > 0
            && Math.abs(Math.log(previousClose / price / sp.ratio)) < Math.log(1.3)) previousClose /= sp.ratio;
    }
    const moves = { '1d': dailyMove({ ...r.meta, previousClose }, closes, price, timestamps), ...movements(timestamps, closes, price, now / 1000) };
    return {
        price,
        // When that price was struck. The batch quote overwrites it with the same field for a held or
        // watched name; a macro row has only this, and the forward reading's discount rate refuses a
        // 10-year yield without it (forward.js discountRate, D134).
        at: r.meta.regularMarketTime > 0 ? r.meta.regularMarketTime : null,
        // Trust Yahoo over the workbook: .L tickers quote in pence ("GBp"), .T in JPY.
        currency: r.meta.currency || 'USD',
        divTTM: Number(divTTM.toPrecision(6)),
        // HOW MANY payments made that total, not just how much. Free — these are the same events
        // divTTM is summed from — and it is the whole of a fund's payout frequency: 4 in the
        // trailing year is quarterly, 2 semi-annual, 0 accumulating (or nothing to distribute).
        // Deliberately a COUNT over the last twelve months rather than an inferred schedule: a
        // fund that changed cadence, or paid a special, should read as what it actually did.
        divCount: Object.keys(r.events?.dividends || {}).length,
        divYield: price ? Number((divTTM / price).toPrecision(6)) : null,
        // A split within the year: Yahoo restates the price at once but leaves the analyst consensus
        // on the old share count for weeks — 7012.T after its 5-for-1 showed a forward P/E of 4.7x
        // when the honest figure was ~23x — so the forward EPS is not believed.
        splitRecently: splits.some(sp => now - Date.parse(sp.date) < 365 * DAY * 1000),
        // Working field, removed in main(): what splitsSinceFiled checks the share count against.
        splits,
        ...(halfSplit(moves['1d'], splits, now) ? Object.fromEntries(Object.keys(moves).map(k => [k, null])) : moves),
        // Stripped before writing; only used to build NAV history, and the year's dividends for
        // total return when the weekly call fails.
        series: { timestamps, closes, divs: perShareOnBasis(r.events?.dividends, applied), dropped },
    };
}

// A daily close that never traded. Yahoo gave HKDU.SW 132.97 on 21 Dec 2026 between 16.88 and
// 17.21: the Hong Kong dollar figure labelled as US dollars, on zero volume. 1D read -87%, alerts
// were logged and the Performance line spiked. All three must hold: no volume, at least 3x away
// from the close before AND from the next one, both in the same direction. The day then counts as
// missing, like a holiday. The live price stands in as "the next one" for the newest bar, so the
// fault is caught as soon as trading resumes; until then nothing shows that it was not a real move.
// Daily bars only: a weekly bar carries the whole week's volume, so this test cannot see it there.
// `dropped`, when given, collects [day, close] for the log.
function dropBadCloses(timestamps, closes, volumes, price, dropped = []) {
    if (!volumes) return closes;
    const far = (a, b) => Math.abs(Math.log(a / b)) > Math.log(3);
    const out = closes.slice();
    let prev = null;
    for (let i = 0; i < closes.length; i++) {
        const c = closes[i];
        if (!(c > 0)) continue;
        const next = closes.slice(i + 1).find(v => v > 0) ?? price;
        if (volumes[i] === 0 && prev > 0 && next > 0 && far(c, prev) && far(c, next) && (c > prev) === (c > next)) {
            out[i] = null;
            dropped.push([isoDay(timestamps[i]), c]);
            continue;
        }
        prev = c;
    }
    return out;
}

// Splits as [{ date, ratio }]: Yahoo's own events, plus any declared in meta.json (`splits`). A
// declaration exists because Yahoo's list cannot be relied on in either direction: it carries a
// 6:1 for BYD that never happened, and it published TKOMY's real 15:1 on 7 Oct 2026 only to
// withdraw it a day later. A declared split Yahoo also lists is kept once.
const yahooSplits = ev => Object.values(ev || {}).filter(e => e.numerator > 0 && e.denominator > 0)
    .map(e => ({ date: isoDay(e.date), ratio: e.numerator / e.denominator }));
const mergeSplits = (fromYahoo, declared) => [...fromYahoo, ...(declared || []).filter(x => !fromYahoo.some(y =>
    Math.abs(Date.parse(x.date) - Date.parse(y.date)) < 10 * DAY * 1000 && Math.abs(x.ratio / y.ratio - 1) < 0.01))];

// Closes on today's share basis, whatever state Yahoo is in. With TKOMY's split withdrawn, Yahoo
// served the raw series again — $49.93 on 2 Oct, $3.33 on 7 Oct — and the New-buys line, replaying
// 105 post-split receipts against it, read a 93% loss. So a split is applied only where the series
// still shows its jump: a close just before the date over the one just after is the ratio (within
// 30%). A series Yahoo has already restated shows no jump and is left alone, so nothing is ever
// divided twice; nor is a split that never happened, whose jump is not there either.
// `applied`, when given, collects the splits that were applied, so the dividends paid before
// them can be put on the same basis (perShareOnBasis).
function unsplit(timestamps, closes, splits, applied = []) {
    let out = closes;
    for (const sp of splits || []) {
        const d = Date.parse(sp.date) / 1000;
        let prev = -1;
        for (let i = 0; i < out.length; i++) {
            if (out[i] == null) continue;
            if (prev >= 0 && timestamps[i] >= d - 10 * DAY && timestamps[prev] <= d + 7 * DAY
                && Math.abs(Math.log(out[prev] / out[i] / sp.ratio)) < Math.log(1.3)) {
                out = out.map((c, k) => (k < i && c != null ? c / sp.ratio : c));
                applied.push(sp);
                break;
            }
            prev = i;
        }
    }
    return out;
}

// Dividend events as [[exDate, amount per share]], oldest first, on the same share basis as the
// closes beside them: a dividend paid before a split this run applied is divided by its ratio.
const perShareOnBasis = (events, applied) => Object.values(events || {})
    .filter(e => e.amount > 0 && e.date)
    .map(e => { const d = isoDay(e.date);
        return [d, e.amount / applied.filter(sp => sp.date > d).reduce((f, sp) => f * sp.ratio, 1)]; })
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));

// Dividends Yahoo lists for a receipt's home listing but not for the receipt (30 Dec 2026). KWHIY's
// record stops in March 2025 while 7012.T has every payment since, so it read a yield of zero beside
// money received; CCOEY and TKOMY had the same hole. Each missing one is the home amount times the
// ordinary shares in a receipt, at that day's exchange rate. "Missing" means nothing within 10 days,
// because a receipt goes ex a day or so after its home line. `own` is Yahoo's rows for the receipt;
// `rateOn(day)` is receipt currency per home currency, null when unknown, and then the row is left out.
// The third element names the source, so a filled row gives way if Yahoo ever lists the real one.
const nearDay = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) <= 10 * DAY * 1000;
const homeDividends = (own, homeDivs, home, ratio, rateOn) => homeDivs
    .filter(([d]) => !own.some(([o]) => nearDay(o, d)))
    .map(([d, a]) => [d, a * ratio * (rateOn(d) ?? NaN), home])
    .filter(([, a]) => a > 0);

// What comes off an ADR's dividend before it reaches the holder, as shares of the gross: the bank's
// fee over the last year's payments (adr-fees.json, fetch-adr-fees.js) and the tax. A share, not
// dollars, so a split between the payment and today changes nothing. Tax is the rate IBKR has been
// seen to deduct, else what the bank states. Either is null when nobody publishes it, never zero.
function adrCost(rows, wht, now = Date.now()) {
    const year = (rows || []).filter(r => now - Date.parse(r.record) < 370 * DAY * 1000);
    const share = (k, rs) => (rs.length ? Number((rs.reduce((n, r) => n + r[k], 0) / rs.reduce((n, r) => n + r.gross, 0)).toPrecision(4)) : null);
    return { fee: share('fee', year), wht: wht ?? share('tax', year.filter(r => r.tax != null)),
        ...(year.length ? { bank: year[0].bank, through: year[0].record } : {}) };
}

// USD per unit on a day, or the last close in the week before it (a weekend, a holiday).
function usdOn(store, ccy, day) {
    if (ccy === 'USD') return 1;
    for (let i = 0; i < 7; i++) {
        const v = store[ccy]?.[isoDay(Date.parse(day) / 1000 - i * DAY)];
        if (v > 0) return v;
    }
    return null;
}

// A split half applied: Yahoo restates the closes before the live price. TKOMY on 6 Oct 2026 read
// +1,425% (its 15:1 times a real +1.7%) and sent a phone alert. Every move compares that price with
// those closes, so a 1D matching a split from the past week voids them all: "–", not a fiction.
const halfSplit = (move, splits, now = Date.now()) => move != null && splits.some(sp =>
    now - Date.parse(sp.date) < 7 * DAY * 1000
    && [sp.ratio, 1 / sp.ratio].some(x => Math.abs(Math.log((1 + move) / x)) < 0.15));

// UK gilts. Yahoo carries none, so a holding with an `isin` is priced from the London Stock
// Exchange's order book by ISIN (gilt-quote.js): the mid of bid and offer, per £100 nominal, the
// unit every gilt price is quoted in. Until 22 Oct 2026 the bot read the exchange's instrument
// endpoint by its code (`lse` in meta.json); it now refuses scripts, so the same book is read
// through onvista.de. A changed shape throws, and the caller keeps the last price and the stored
// closes rather than losing them.
//
// Neither source has a history endpoint the bot uses, so the closes accrete: each run stores the
// day's mid, the last run of a weekday leaving its close, carried in prices.json as `lseCloses`.
// The series starts the day a gilt is added; backfill-gilts.js fills the days before, by hand.
async function fetchGilt(isin, prevCloses, back) {
    const q = await giltQuote(isin);
    return shapeLse({ name: q.name, isin, currency: 'GBP', midPrice: q.mid, bid: q.bid, offer: q.offer,
        maturitydate: q.maturity, coupon: q.coupon, at: q.at }, prevCloses, new Date(), back);
}

const lseSeries = closes => {
    const days = Object.keys(closes || {}).sort();
    return { timestamps: days.map(d => Date.parse(d + 'T16:30:00Z') / 1000), closes: days.map(d => closes[d]) };
};

// The closes from before the first stored mid, fetched once by hand (backfill-gilts.js, into
// gilt-history.json). They are the day's last TRADE, not the mid, so they only fill the days
// before the bot's own store begins: where both exist, the mid wins.
function withBackfill(closes, back) {
    const first = Object.keys(closes || {}).sort()[0] || '9999';
    return { ...Object.fromEntries(Object.entries(back?.closes || {}).filter(([d]) => d < first)), ...closes };
}

// The daily series a gilt brings to history.json: the year Yahoo's daily call covers (range=1y).
// alignedCloses takes the union of every ticker's days, so a gilt reaching back to 2024 would
// stretch every other series' daily calendar with nulls. The long range comes from the weekly.
const lastYear = (closes, now) => {
    const d = new Date(now), cutoff = new Date(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate())).toISOString().slice(0, 10);
    return Object.fromEntries(Object.entries(closes).filter(([day]) => day >= cutoff));
};

// A gilt's moves, daily series and backfill label, from its stored mids plus any backfill. Shared by
// a fresh fetch and by a failed one, which keeps the last price: either way the moves reach back
// through the backfill, and the daily series is the last year.
function giltSeries(closes, back, price, now) {
    const all = withBackfill(closes, back), full = lseSeries(all), days = Object.keys(all).sort();
    return {
        ...sinceStored(movements(full.timestamps, full.closes, price, now / 1000), full.timestamps[0], now / 1000),
        // Where the backfilled closes end and the mids begin, so the page can say which is which.
        backfill: days.length > Object.keys(closes).length
            ? { source: back.source, basis: back.basis, from: days[0], until: Object.keys(closes).sort()[0] } : undefined,
        series: lseSeries(lastYear(all, now)),
    };
}

function shapeLse(j, prevCloses = {}, now = new Date(), back = null) {
    // The book's mid is the live value; the last trade can be hours old on a gilt.
    const price = j.midPrice > 0 ? j.midPrice : j.lastprice;
    if (!(price > 0) || j.currency !== 'GBP') throw new Error('no GBP price in the LSE response');
    // A day's close is the book's mid at that day's last run: the same basis as the live price.
    // The exchange's own `lastclose` is the last TRADE, often at the bid or offer — T31 closed on
    // 7 Oct 2026 at its 95.62 offer with the mid at 95.47, so 1D showed the spread as a -0.2% move.
    // Weekdays only: a weekend run (a pot push) would add a Saturday to every series' calendar.
    // The day is the one the price was struck on, where the source says (`at`, epoch ms): a 06:30
    // run reads the previous evening's book, and filing that under today would put yesterday's
    // close on two days.
    const struck = j.at > 0 && j.at <= now.getTime() + 3600e3 ? new Date(j.at) : now;
    const closes = { ...prevCloses };
    const today = struck.toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    if (new Date(today + 'T12:00:00Z').getUTCDay() % 6 !== 0) closes[today] = price;
    // 1D stays mid against mid: against a last trade it would show the spread as a move.
    const prev = Object.keys(closes).sort().filter(d => d < today).map(d => closes[d]).pop();
    const coupon = 'coupon' in j ? j.coupon : couponOf(j.name);
    return {
        price, currency: 'GBP', at: Math.floor(struck / 1000),
        // Running yield, a bond's answer to a dividend yield: the coupon over the clean price.
        divYield: coupon != null ? Number((coupon / price).toPrecision(6)) : null,
        '1d': prev > 0 ? Math.round((price / prev - 1) * 1e4) / 1e4 : null,
        bond: {
            name: j.name, isin: j.isin, maturity: j.maturitydate, coupon, bid: j.bid, offer: j.offer,
            ytm: coupon != null && j.maturitydate ? grossRedemptionYield(price, coupon, j.maturitydate, settleDay(now)) : null,
        },
        lseCloses: closes,                              // the accreting store, carried run to run
        ...giltSeries(closes, back, price, now),
    };
}

// A period longer than the stored history has no base: pctFrom would measure "1Y" from the first
// close ever stored, a day old. "–" until the history reaches back that far, with four days' slack
// for the longest UK market closure (Easter), as pctFrom takes the first close on or after the cutoff.
function sinceStored(moves, first, now) {
    const back = { '7d': 7, '1m': 30, '3m': 91, '6m': 182, '1y': 365 };
    const jan1 = Date.UTC(new Date(now * 1000).getUTCFullYear(), 0, 1) / 1000;
    const out = { ...moves };
    for (const k of Object.keys(out)) {
        const cutoff = k === 'ytd' ? jan1 : now - back[k] * DAY;
        if (!(first <= cutoff + 4 * DAY)) out[k] = null;
    }
    return out;
}

// A bond fund's yield to maturity is its issuer's figure, the weighted average of its holdings'
// yields: iShares publishes it daily on the fund's page as "Weighted Average YTM" (in its data as
// yieldToWorst), embedded as JSON. `ishares` in meta.json is the page's path, id and slug: the id
// alone is refused. Undocumented and behind bot protection that admits a browser's headers — the
// same risk class as the LSE, and it fails the same way: the last figure is kept, dated.
async function fetchIsharesYtm(path) {
    const url = `https://www.ishares.com/uk/individual/en/products/${path}?switchLocale=y&siteEntryPassthrough=true`;
    const res = await fetch(url, { headers: { 'User-Agent': UA + ' (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
        Accept: 'text/html,*/*', 'Accept-Language': 'en-GB,en;q=0.9' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return isharesYtm(await res.text());
}

// The page carries the figure twice (header and characteristics table); both must agree.
function isharesYtm(html) {
    const d = String(html).replace(/&quot;/g, '"');
    const re = /"asOfDate":(\d{8}),"formattedAsOfDate":"[^"]*","formattedValue":"(-?\d+(?:\.\d+)?)%","label":"([^"]*)","asOfLabel":"([^"]*)"/g;
    const hits = [...d.matchAll(re)].filter(m => m[3] === 'Weighted Average YTM' || m[4] === 'Weighted Average YTM');
    if (!hits.length || hits.some(m => m[2] !== hits[0][2] || m[1] !== hits[0][1])) return null;
    const value = Math.round(Number(hits[0][2]) * 100) / 1e4, day = hits[0][1];
    return value > -0.05 && value < 0.25
        ? { value, asOf: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}` } : null;
}

// Withholding tax a UK-resident holder suffers on a listing's dividends, as a fraction: by the
// listing's market, then the exceptions whose issuer is based elsewhere. Leo approved the table on
// 8 Oct 2026, and it was checked the same day against what IBKR actually deducted over the previous
// year: US 15.0%, Japan and its ADRs 15.32%, Netherlands (ASML) 15.0%, Korea 22.0%, France 25.0%
// (statutory; the 12.8% treaty rate needs forms 5000/5001), BYD's ADR 10.0%, Hong Kong and Irish
// funds 0%, Garmin 0% (paid from Swiss capital reserves). A market not listed here has no rate:
// its dividends count gross and divs[t].wht is null, so the page can say so.
const WHT_BY_MARKET = { '': 0.15, L: 0, HK: 0, T: 0.15315, PA: 0.25, DE: 0.26375, F: 0.26375, KS: 0.22, SW: 0, AS: 0.15 };
const WHT_EXCEPTIONS = { GRMN: 0, BABA: 0, HKXCY: 0, XIACY: 0, BYDDY: 0.10, '1211.HK': 0.10, TSM: 0.21,
    TKOMY: 0.15315, NTDOY: 0.15315, CCOEY: 0.15315, KWHIY: 0.15315, 'NTO.F': 0.15315 };
const whtOf = t => WHT_EXCEPTIONS[t] ?? WHT_BY_MARKET[t.includes('.') ? t.split('.').pop() : ''] ?? null;

// The coupon date k half-years before a gilt's maturity, with the day clamped to the month
// (31 Apr is 30 Apr).
const couponDay = (maturity, k) => {
    const m = new Date(maturity + 'T00:00:00Z');
    const d = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() - 6 * k, 1));
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(m.getUTCDate(), last));
    return d;
};

// A gilt's coupons as dividend events, [[exDate, amount per £100 nominal]], from `from` to today.
// A gilt goes ex-dividend 7 business days before its coupon date; the holder that day is paid the
// half-year's coupon in full, gross (gilt interest carries no withholding).
// ponytail: business days skip weekends only, not bank holidays — the ex-date lands a day late at worst.
function giltCoupons(bond, from, today = new Date().toISOString().slice(0, 10)) {
    if (bond?.coupon == null || !bond.maturity) return [];
    const out = [];
    for (let k = 0; ; k++) {
        const pay = couponDay(bond.maturity, k);
        const ex = new Date(pay);
        for (let n = 0; n < 7;) { ex.setUTCDate(ex.getUTCDate() - 1); if (ex.getUTCDay() % 6) n++; }
        const exDay = ex.toISOString().slice(0, 10);
        if (exDay < from) break;
        if (exDay <= today) out.push([exDay, bond.coupon / 2]);
    }
    return out.reverse();
}

// "0 1/8% TREASURY GILT 31/01/28" -> 0.125 (% of par a year). Null for an index-linked gilt, whose
// price is real and whose nominal yield would mean nothing, and for any name that does not parse.
function couponOf(name) {
    const m = /^(\d+)(?:\s+(\d+)\/(\d+))?%/.exec(String(name || '').trim());
    if (!m || /INDEX/i.test(name)) return null;
    return Number(m[1]) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
}

// Gilts settle the next business day.
// ponytail: weekends only, not bank holidays — a day's accrued interest at most.
const settleDay = now => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    while (d.getUTCDay() % 6 === 0) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
};

// Gross redemption yield, as the DMO quotes it: semi-annual coupons and compounding, solved on the
// dirty price (clean plus accrued, actual/actual within the coupon period), as a fraction.
// ponytail: no ex-dividend window (the 7 business days before a coupon, when accrued turns
// negative) — a basis point or so, only in those days.
function grossRedemptionYield(clean, coupon, maturity, settle) {
    const m = new Date(maturity + 'T00:00:00Z');
    const at = k => couponDay(maturity, k);
    const s = new Date(settle + 'T00:00:00Z');
    if (!(m > s)) return null;
    let n = 0;
    while (at(n + 1) > s) n++;                          // n + 1 coupons left, the next on at(n)
    const f = (at(n) - s) / (at(n) - at(n + 1));        // share of this period still to run
    const c = coupon / 2, dirty = clean + c * (1 - f);
    const pv = y => {
        const v = 1 / (1 + y / 2);
        let p = 100 * v ** (n + f);
        for (let k = 0; k <= n; k++) p += c * v ** (k + f);
        return p;
    };
    let lo = -0.5, hi = 1;
    for (let i = 0; i < 80; i++) { const y = (lo + hi) / 2; if (pv(y) > dirty) lo = y; else hi = y; }
    return Math.round(((lo + hi) / 2) * 1e5) / 1e5;
}

// A gilt's weekly bars from its own daily closes, stamped by the same weekEnd every Yahoo weekly
// bar is: each week's bar is its last close, and on a weekday the current week tracks the live
// price, as Yahoo's in-progress bar does. (On a weekend weekEnd points at NEXT Friday, and the
// week just ended already has its close.)
function weeklyFromDaily(quote, now = Date.now() / 1000) {
    const byWeek = new Map();                          // keyed by the Friday's date: weekEnd keeps the time of day
    const week = ts => isoDay(weekEnd(ts));
    quote.series.timestamps.forEach((ts, k) => { if (quote.series.closes[k] != null) byWeek.set(week(ts), quote.series.closes[k]); });
    const dow = new Date(now * 1000).getUTCDay();
    if (byWeek.size && dow >= 1 && dow <= 5) byWeek.set(week(now), quote.price);
    const days = [...byWeek.keys()].sort();
    return { currency: quote.currency,
        series: { timestamps: days.map(d => Date.parse(d + 'T12:00:00Z') / 1000), closes: days.map(d => byWeek.get(d)) } };
}

// Weekly full-history closes for the long chart ranges (2Y/5Y/All). Weekly keeps the
// file bounded — daily over 10y × 57 tickers would be several MB. Same {currency,series}
// shape as the daily quotes, so alignedCloses/navHistory work on it unchanged.
async function fetchWeekly(ticker, attempts = 3) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker.replace('^', '%5E')}?period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1wk&events=div,split`;
    let lastErr;
    for (let a = 0; a < attempts; a++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const r = (await res.json()).chart?.result?.[0];
            if (!r?.timestamp) throw new Error('no history in response');
            if (r.meta?.dataGranularity !== '1wk') throw new Error(`Yahoo returned ${r.meta?.dataGranularity || 'unknown'} history`);
            const applied = [];
            const closes = unsplit(r.timestamp, r.indicators?.quote?.[0]?.close || [],
                mergeSplits(yahooSplits(r.events?.splits), DECLARED_SPLITS[ticker]), applied);
            // Every dividend since listing, for total return; stripped with the series.
            const divs = perShareOnBasis(r.events?.dividends, applied);
            return { currency: r.meta?.currency || 'USD', series: { timestamps: r.timestamp.map(weekEnd), closes, divs } };
        } catch (e) {
            lastErr = e;
            if (a < attempts - 1) await new Promise(r => setTimeout(r, 600 * (a + 1)));
        }
    }
    throw lastErr;
}

// World breadth: 47 single-country ETFs, one per market, from Leo's Book1.xlsx Monitor_WW.
//
// A MONITOR, not a buy list — deliberately kept out of watchlist.json, where 47 lines nobody
// intends to own individually would swamp the one table that is about intent.
//
// The headline measure is **distance from the all-time high**, which is Leo's own revision of the
// spreadsheet: a country that has fallen for five years sits comfortably inside its 1-year range
// while being 60% below its peak, and the 1-year window cannot see that at all.
//
// One weekly full-history request per fund answers everything — all-time high, the 1-year range,
// year-to-date, and a volume ratio — so 47 funds cost 47 calls and about fifteen seconds.
//
// ponytail: raw closes, not adjusted. So this is the PRICE drawdown, which is what the sheet
// measures and what a chart shows, and it will read permanently deep for a high-distributing
// market whose total return recovered long ago. Adjusted closes would answer a different question
// and disagree with every chart Leo looks at.
async function fetchCountry(ticker) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`
        + `?period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1wk`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = (await res.json()).chart?.result?.[0];
    if (!r?.timestamp?.length) throw new Error('no history');
    const q = r.indicators?.quote?.[0] || {};
    const price = r.meta?.regularMarketPrice;
    if (!(price > 0)) throw new Error('no price');

    const bars = r.timestamp.map((t, i) => ({
        day: new Date(t * 1000).toISOString().slice(0, 10),
        hi: q.high?.[i], lo: q.low?.[i], close: q.close?.[i], vol: q.volume?.[i],
    })).filter(b => b.close != null);
    if (!bars.length) throw new Error('no bars');

    // Dead funds. Four of the 47 in the source spreadsheet have been wound up — PAK and PGAL
    // stopped trading in June 2025, EGPT in March 2024, NGE has gone from Yahoo entirely — and
    // Yahoo keeps serving each one's LAST price forever. The spreadsheet shows PAK at 16.79 to
    // this day, a figure that has not moved in over a year and reads exactly like a live quote.
    //
    // So say "this fund is gone" rather than dropping the row. A missing row looks like a fetch
    // that failed; a row marked dead is a fact about the world, and it is the one thing this
    // monitor could tell Leo that his spreadsheet cannot.
    const lastBar = bars[bars.length - 1].day;
    const staleDays = Math.round((Date.now() - Date.parse(lastBar)) / 86400e3);
    if (bars.length < 8 || staleDays > 45) {
        return { price: Number(price.toPrecision(6)), currency: r.meta?.currency || 'USD',
            dead: true, lastSeen: lastBar, staleDays, weeks: bars.length };
    }

    // All-time, on the highest weekly high — and the week it happened, because "how long ago"
    // is most of what makes a drawdown interesting.
    let ath = -Infinity, athDay = null;
    for (const b of bars) if (b.hi > ath) { ath = b.hi; athDay = b.day; }
    const yearAgo = new Date(Date.now() - 365 * DAY * 1000).toISOString().slice(0, 10);
    const last52 = bars.filter(b => b.day >= yearAgo);
    const hi1y = Math.max(...last52.map(b => b.hi).filter(v => v != null));
    const lo1y = Math.min(...last52.map(b => b.lo).filter(v => v != null));
    // A year back on the same weekly grid, for the 1Y column.
    const aYearAgo = bars.filter(b => b.day <= yearAgo).pop() || bars[0];
    const jan1 = `${new Date().getUTCFullYear()}-01-01`;
    // YTD base: the last weekly bar DATED before 1 Jan. A weekly bar is dated by its Monday and
    // closes on its Friday, so that bar closes in the year's first days (2 Jan in 2026) — one
    // trading day past the true 31 Dec base. The first bar dated in January closed on 9 Jan and
    // missed a week: it put EWY's YTD at +71.8% against +92.5% on daily closes. The World chart
    // uses the same base, so the table and the chart print one YTD.
    const first = bars.filter(b => b.day < jan1).pop() || bars[0];

    const vols = last52.map(b => b.vol).filter(v => v > 0);
    const avgVol = vols.length > 4 ? vols.slice(0, -1).reduce((a, b) => a + b, 0) / (vols.length - 1) : null;

    const pc = n => n == null ? null : Number(n.toPrecision(6));
    return {
        price: pc(price), currency: r.meta?.currency || 'USD',
        ath: pc(ath), athDay,
        // Leo's convention, from the sheet: the gap divided by TODAY'S price — "how far it must
        // rise to get back", not "how far it fell". The two differ and his is the actionable one.
        fromAth: pc(ath / price - 1),
        hi1y: pc(hi1y), lo1y: pc(lo1y),
        // Where it sits in its own year: 0 at the low, 1 at the high.
        range1y: hi1y > lo1y ? pc((price - lo1y) / (hi1y - lo1y)) : null,
        oneYear: aYearAgo?.close > 0 ? pc(price / aYearAgo.close - 1) : null,
        ytd: first?.close > 0 ? pc(price / first.close - 1) : null,
        volRatio: avgVol ? pc(bars[bars.length - 1].vol / avgVol) : null,
        weeks: bars.length, since: bars[0].day,
        // The whole weekly series, already fetched for the high above. It used to be thrown away;
        // it now goes to world-history.json so a World row can chart it (the caller splits it off).
        series: { days: bars.map(b => b.day), closes: bars.map(b => pc(b.close)) },
    };
}

// Today's session, bar by bar, for the 1D chart range.
//
// The daily series cannot draw a 1D line — over one day it is two points. This is the only fetch
// that asks for anything finer, and it is deliberately per-INSTRUMENT: a listing has one session,
// so its intraday line is unambiguous. A whole-portfolio intraday line is not, because the sessions
// do not overlap (Tokyo closes 06:30 UTC, London opens 07:00, New York 13:30), so the page keeps
// the 1D tag there rather than stitching different hours together and calling it a day.
//
// 15-minute bars, not 5: ~27 points instead of ~79 draws the same shape, and the whole file is
// about 6KB gzipped for the entire book — a rewrite every CI run costs roughly 30MB a year.
//
// Best-effort per ticker. Intraday is a nicety; a failure here must never cost the run its prices,
// so a ticker that errors is simply absent and the page falls back to its daily series.
const INTRADAY = 'intraday.json';
const INTRADAY_INTERVAL = '15m';
async function fetchIntraday(ticker, attempts = 2) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker.replace('^', '%5E')}`
        + `?range=1d&interval=${INTRADAY_INTERVAL}`;
    let lastErr;
    for (let a = 0; a < attempts; a++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const r = (await res.json()).chart?.result?.[0];
            const ts = r?.timestamp || [], closes = r?.indicators?.quote?.[0]?.close || [];
            if (!ts.length) return null;                       // market never opened today
            // Keep only bars that actually traded, and carry the previous close so the page can
            // draw the day's move against the right baseline rather than against the first bar.
            const t = [], c = [];
            for (let i = 0; i < ts.length; i++) {
                if (closes[i] == null) continue;
                t.push(ts[i]);
                c.push(Number(closes[i].toPrecision(7)));
            }
            if (t.length < 2) return null;                     // one point is not a line
            return {
                currency: r.meta?.currency || null,
                prevClose: r.meta?.chartPreviousClose ?? r.meta?.previousClose ?? null,
                t, c,
            };
        } catch (e) {
            lastErr = e;
            if (a < attempts - 1) await new Promise(r => setTimeout(r, 600 * (a + 1)));
        }
    }
    throw lastErr;
}

// Yahoo gates EPS behind a crumb+cookie handshake (unlike the chart endpoint above,
// which is why everything else in this file uses only that). Best-effort: a failed
// handshake just means no auto EPS this run — meta.json's manual `eps`/`specialEps`
// (via holdings.json) still drive the PE columns, same as a missing quote does elsewhere.
//
// The crumb endpoint's own Set-Cookie is not sufficient on its own — Yahoo's quote API
// 401s on it. It needs a real session cookie first, from fc.yahoo.com (this is the same
// two-step dance yfinance and other Yahoo scrapers settled on after Yahoo tightened this
// in 2023-24). Both requests below must reuse that one cookie.
async function getCrumb() {
    const sessionRes = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA } });
    const cookie = (sessionRes.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
    if (!cookie) throw new Error('no session cookie from fc.yahoo.com');

    const crumbRes = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
        headers: { 'User-Agent': UA, Cookie: cookie },
    });
    if (!crumbRes.ok) throw new Error(`HTTP ${crumbRes.status}`);
    const crumb = (await crumbRes.text()).trim();
    if (!crumb) throw new Error('no crumb in response');
    return { crumb, cookie };
}

// Pure parse, kept separate from the fetch so it's selftest-able without a network call.
//
// The next results date rides along in the same response — no extra request.
//
// Yahoo's earningsTimestamp is NOT reliably the NEXT one: once a company has reported it keeps
// handing back the LAST one (in July 2026 MKS.L returns 2026-05-20 and 1113.HK 2026-03-19, both
// long past), and the projected next date arrives in earningsTimestampStart instead. Only a
// future date is a "next results" date; a past one is dropped rather than displayed as if it
// were upcoming. `now` is a parameter so this stays testable.
function parseQuotes(json, now = Date.now()) {
    const eps = {}, earnings = {}, types = {}, session = {}, epsFwd = {}, shares = {};
    for (const r of json.quoteResponse?.result || []) {
        // EQUITY vs ETF/INDEX/MUTUALFUND/CRYPTOCURRENCY. Rides this batch call for free, and is
        // what lets the caller skip the per-ticker gated fundamentals fetches (annual EPS,
        // ex-div) for anything that isn't an operating company — see nonEquity in main().
        if (r.quoteType) types[r.symbol] = r.quoteType;
        // How FRESH is the price, and has the stock already moved since it was struck?
        //
        // Everything in this app is the REGULAR-session price — the chart call never asks for
        // pre/post data, and it must stay that way: value, gain, P/E, the 1D column and the whole
        // NAV history are all built on regular closes, so quietly substituting an after-hours
        // print would shift every derived number against a history that never had one.
        //
        // The risk that leaves is a price that is already WRONG: a company reports after the bell,
        // drops 8% in extended trading, and the table still shows yesterday's close with nothing
        // to say so. Yahoo hands back the extended-hours print in this same batch call, so it is
        // recorded ALONGSIDE the price (never instead of it) purely as a warning flag.
        //
        // An extended print only counts when it is stamped LATER than the regular close — that
        // one rule covers both directions (pre- and post-market) and drops the stale figures Yahoo
        // keeps returning long after a session ends, without depending on marketState semantics.
        // Mostly a US phenomenon: Hong Kong, Tokyo and London have no extended-hours feed.
        const at = typeof r.regularMarketTime === 'number' ? r.regularMarketTime : null;
        // Yahoo reports these as whole percents (2.5 = +2.5%). Everything in this repo is a
        // FRACTION (0.025), and shipping the raw figure would read as +250% — the exact bug
        // AGENTS.md invariant 3 was written about. Convert once, here.
        const ext = [
            { kind: 'post', price: r.postMarketPrice, pct: r.postMarketChangePercent, at: r.postMarketTime },
            { kind: 'pre', price: r.preMarketPrice, pct: r.preMarketChangePercent, at: r.preMarketTime },
        ].filter(x => typeof x.price === 'number' && typeof x.at === 'number' && (at == null || x.at > at))
            .sort((a, b) => b.at - a.at)[0];
        if (at != null || ext) {
            session[r.symbol] = {
                ...(at != null ? { at } : {}),          // epoch seconds; the page localises it
                ...(ext ? { ext: {
                    kind: ext.kind, price: ext.price, at: ext.at,
                    ...(typeof ext.pct === 'number' ? { pct: Math.round((ext.pct / 100) * 1e4) / 1e4 } : {}),
                } } : {}),
            };
        }
        if (typeof r.epsTrailingTwelveMonths === 'number') eps[r.symbol] = r.epsTrailingTwelveMonths;
        // Today's share count, on the post-split basis as soon as a split takes effect — the
        // evidence splitsSinceFiled needs before it believes Yahoo's split list.
        if (r.sharesOutstanding > 0) shares[r.symbol] = r.sharesOutstanding;
        // Analyst consensus for the next twelve months, in the quote's own currency and per the
        // quoted unit (so an ADR's is per ADR — no FX or ratio to apply). Only positive figures:
        // a consensus loss has no meaningful multiple, same rule the trough uses. Whether it can
        // be BELIEVED is decided in main(), where the split flag is known.
        if (typeof r.epsForward === 'number' && r.epsForward > 0) epsFwd[r.symbol] = r.epsForward;
        // Two fields, two different meanings, and `earningsTimestamp ?? earningsTimestampStart`
        // got it backwards: once a company has reported, earningsTimestamp holds the date it just
        // reported ON, while earningsTimestampStart carries the projected NEXT one. Preferring the
        // former lost the next date for 40 of 75 tickers here — AAPL, GOOG, MSFT, TSLA all read
        // "not scheduled" while Yahoo was handing back October. Take the nearest FUTURE of the two.
        const ts = [r.earningsTimestampStart, r.earningsTimestamp]
            .filter(v => typeof v === 'number' && v * 1000 > now)
            .sort((a, b) => a - b)[0];
        if (ts != null) {
            // isEarningsDateEstimate describes earningsTimestamp, not the Start projection, and
            // it is false on plenty of dates that are plainly guesses (BLK, TSLA and IBKR all
            // return exactly +91 days from the last report, unflagged). So a date is treated as
            // confirmed ONLY when it is the earningsTimestamp itself and Yahoo hasn't flagged it;
            // anything reached via Start is a projection and says so.
            const confirmed = ts === r.earningsTimestamp && !r.isEarningsDateEstimate;
            earnings[r.symbol] = {
                date: new Date(ts * 1000).toISOString().slice(0, 10),
                ...(confirmed ? {} : { estimate: true }),
            };
        }
    }
    return { eps, earnings, types, session, epsFwd, shares };
}

// Ex-dividend date, from quoteSummary's calendarEvents. NOT in the batch v7/quote response
// (its exDividendDate is empty and its dividendDate is the pay date, often stale and missing
// outside the US), so this is a PER-TICKER request against the crumb-gated endpoint — the same
// one the PE pipeline leans on. That is exactly why it is cached and only fetched for payers
// whose cached date has passed (see exDivToFetch), not for all 40 payers every run: hammering
// this endpoint risks 401ing the whole EPS/trough handshake for a date few of these holdings
// even pay on.
async function fetchExDiv(ticker, { crumb, cookie }) {
    const sym = ticker.replace('^', '%5E');
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${sym}`
        + `?modules=calendarEvents&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
    // 404 is a DEFINITIVE "this symbol has no calendarEvents module" — every ETF returns it
    // (VOO, EWJ, ...). Treat it as "no date", a real answer that gets cached, so those never
    // retry. Only a genuine transient (429/5xx/network) throws and is retried next run.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = (await res.json()).quoteSummary?.result?.[0]?.calendarEvents?.exDividendDate?.raw;
    return typeof raw === 'number' ? new Date(raw * 1000).toISOString().slice(0, 10) : null;
}

// Sector and industry, from quoteSummary's assetProfile. Same crumb-gated per-ticker endpoint as mrq
// and ex-div, cached and gated the same way. Feeds signals.js's `book.bySector`: without it the book's
// real concentration — megacap tech — was visible only by reading the top names by eye.
async function fetchSector(ticker, { crumb, cookie }) {
    const sym = ticker.replace('^', '%5E');
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${sym}`
        + `?modules=assetProfile&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
    if (res.status === 404) return null;                 // no such module — a real, cacheable "none"
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const p = (await res.json()).quoteSummary?.result?.[0]?.assetProfile || {};
    return p.sector ? { sector: p.sector, ...(p.industry ? { industry: p.industry } : {}) } : null;
}

// Which payers need an ex-div lookup this run. The date changes at most a few times a year, so
// it is cached in prices.json and only refetched when there is a reason to: no cached date, or
// the cached one has already passed (a new one may now be announced). A payer whose next ex-div
// is still in the future is left alone — that is the whole point, keeping this off the gated
// endpoint.
//
// The `exDivChecked` throttle matters: an annual HK/EU payer sits for MONTHS with its last
// ex-div in the past and the next unannounced, so "refetch whenever the cached date is past"
// alone would hit it every run all that time. Capped to one look a day — the same trap, and the
// same fix, as the earnings due-window. `today` is a parameter for the selftest.
function exDivToFetch(prevQuotes, payers, today) {
    return payers.filter(t => {
        const q = prevQuotes[t] || {};
        const needsLook = !q.exDiv || q.exDiv < today;   // ISO dates compare lexically
        return needsLook && q.exDivChecked !== today;    // ...but not twice in one day
    });
}

// ---- fund facts -----------------------------------------------------------------------------
//
// What a tracker HAS instead of earnings: a fee, a category, its top holdings, and a policy on what
// it does with the income it receives. None of it is in the batch quote, and all of it changes
// slowly, so this is fetched once per fund and cached for FUND_STALE_DAYS.
//
// Yahoo reports a MISSING expense ratio as 0.000%, not as absent: VUSA.L and WDEF.PA both come
// back zero, and neither is a free fund (Vanguard's S&P 500 UCITS charges 0.07%). A zero is
// therefore dropped rather than published — the same placeholder-zero trap as the quarterly
// fallback's operating income. There is no free fund, so nothing is lost by refusing to believe in
// one, and "–" is the correct rendering of "we do not know".
const FUND_STALE_DAYS = 90;
const FUND_V = 3;                    // v3 keeps topHoldings.sectorWeightings; v2 added topHoldings
// Yahoo names a FUND's sector weights in snake_case ("consumer_cyclical") but an EQUITY's sector in
// Title Case ("Consumer Cyclical"). Mapped here, the one place funds are shaped, so signals.js can add
// a fund's look-through into the same bucket as a stock's own sector.
const FUND_SECTOR = {
    realestate: 'Real Estate', consumer_cyclical: 'Consumer Cyclical', basic_materials: 'Basic Materials',
    consumer_defensive: 'Consumer Defensive', technology: 'Technology',
    communication_services: 'Communication Services', financial_services: 'Financial Services',
    utilities: 'Utilities', industrials: 'Industrials', energy: 'Energy', healthcare: 'Healthcare',
};

// Keep Yahoo's fractions as fractions (0.0755 = 7.55%), like every other percentage in the JSON.
// Invalid rows are dropped rather than guessed; commodity/crypto trusts legitimately return none.
function shapeFundProfile(r) {
    const fp = r.fundProfile || {};
    const raw = fp.feesExpensesInvestment?.annualReportExpenseRatio?.raw;
    const holdings = (r.topHoldings?.holdings || []).slice(0, 10).flatMap(h => {
        const pct = h.holdingPercent?.raw;
        const name = h.holdingName || h.symbol;
        if (!name || typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 1) return [];
        return [{ ...(h.symbol ? { symbol: h.symbol } : {}), name, pct: Number(pct.toPrecision(7)) }];
    });
    // Each element is a single-key object, {"technology":{"raw":0.3743}}. An unrecognised key is kept
    // under its own name rather than dropped, so a sector Yahoo adds later cannot vanish from the sum.
    const sectors = {};
    for (const o of r.topHoldings?.sectorWeightings || []) {
        const k = o && Object.keys(o)[0];
        const w = k && o[k]?.raw;
        if (!k || typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > 1) continue;
        sectors[FUND_SECTOR[k] || k] = Number(w.toPrecision(6));
    }
    return {
        // > 0 only — see the placeholder-zero note above.
        ...(typeof raw === 'number' && raw > 0 ? { expense: Number(raw.toPrecision(4)) } : {}),
        ...(fp.categoryName ? { category: fp.categoryName } : {}),
        ...(fp.family ? { family: fp.family } : {}),
        // The fund's own name states its income policy where it has one — "USD (Acc)",
        // "GBP Acc", "A-dis". That is the issuer's word, and better evidence than
        // inferring accumulation from an absence of payments.
        ...(r.quoteType?.longName ? { name: r.quoteType.longName } : {}),
        ...(holdings.length ? { holdings } : {}),
        ...(Object.keys(sectors).length ? { sectors } : {}),
    };
}

async function fetchFundProfile(ticker, { crumb, cookie }, attempts = 2) {
    const sym = ticker.replace('^', '%5E');
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${sym}`
        + `?modules=fundProfile,quoteType,topHoldings&crumb=${encodeURIComponent(crumb)}`;
    let lastErr;
    for (let a = 0; a < attempts; a++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
            // 404 is definitive: this symbol has no fundProfile (every index returns it).
            if (res.status === 404) return {};
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return shapeFundProfile((await res.json()).quoteSummary?.result?.[0] || {});
        } catch (e) {
            lastErr = e;
            if (a < attempts - 1) await sleep(600 * (a + 1));
        }
    }
    throw lastErr;
}

// Which funds need looking up: the ones with nothing cached, or a cache older than the window.
// Pure, so the gating is selftest-able without a network call.
function fundsToFetch(prevQuotes, funds, today) {
    return funds.filter(t => {
        const f = (prevQuotes[t] || {}).fund;
        if (!f?.checked || f.v !== FUND_V) return true;
        return (Date.parse(today) - Date.parse(f.checked)) / 864e5 > FUND_STALE_DAYS;
    });
}

// Most-recent-quarter end, from quoteSummary's defaultKeyStatistics. This is the quarter the
// REPORTED trailing EPS (the batch quote's epsTrailingTwelveMonths) runs through — and it leads
// the filed fundamentals: for GOOG it reads 2026-06-30 while the timeseries statements still stop
// at Q1'26. Surfaced on the page so the "reported" TTM tag can name its through-quarter. Same
// crumb-gated per-ticker endpoint as ex-div, so it is cached and gated the same way.
async function fetchMrq(ticker, { crumb, cookie }) {
    const sym = ticker.replace('^', '%5E');
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${sym}`
        + `?modules=defaultKeyStatistics&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
    if (res.status === 404) return null;                 // no such module — a real, cacheable "none"
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = (await res.json()).quoteSummary?.result?.[0]?.defaultKeyStatistics?.mostRecentQuarter?.raw;
    return typeof raw === 'number' ? new Date(raw * 1000).toISOString().slice(0, 10) : null;
}

// A quarter end older than this may have been superseded by a newer report, so it's worth a look.
// ~91 days is a quarter; the grace past that covers the reporting lag (results land 1-3 months
// after quarter end). Below it, nothing new can exist — leave the cached value alone.
const MRQ_STALE_DAYS = 120;
// Cold start (no ticker has a cached mrq) would otherwise fire one gated call for every equity in
// a single run — the burst DASHBOARD.md's ex-dividend section warns can 401 the whole handshake. Cap it; the daily throttle
// carries the rest to later runs, and steady state is a trickle of 0-2 around earnings.
const MRQ_MAX_PER_RUN = 8;
function mrqToFetch(prevQuotes, equities, today) {
    return equities.filter(t => {
        const q = prevQuotes[t] || {};
        const stale = !q.mrq || (Date.parse(today) - Date.parse(q.mrq)) / 864e5 > MRQ_STALE_DAYS;
        return stale && q.mrqChecked !== today;          // ...but not twice in one day
    }).slice(0, MRQ_MAX_PER_RUN);
}

// A company's sector almost never changes, so this is a one-off backfill and then a slow refresh. NOT
// trickled like mrq: a half-populated sector view would misstate the book's concentration — the one
// thing it exists to state — so every missing name is looked up on the first run.
const SECTOR_STALE_DAYS = 180;
// Sized to the whole tracked universe, not the held book: `equities` is every priced non-fund ticker, watchlist included, and was 121 on 11 Sep 2026. A cap of 80 left 41 names unlooked on the first run - the half-populated view this backfill exists to prevent.
const SECTOR_MAX_PER_RUN = 200;
function sectorToFetch(prevQuotes, equities, today) {
    return equities.filter(t => {
        const q = prevQuotes[t] || {};
        const stale = !q.sectorChecked || (Date.parse(today) - Date.parse(q.sectorChecked)) / 864e5 > SECTOR_STALE_DAYS;
        return stale && q.sectorChecked !== today;       // ...but not twice in one day
    }).slice(0, SECTOR_MAX_PER_RUN);
}

// Yahoo's fundamentals are in the major currency unit even for tickers whose price
// quote is in a minor unit (pence) — same GBp quirk rateFor() handles for FX.
function epsInQuoteUnits(eps, currency) {
    return (currency === 'GBp' || currency === 'Gbpence') ? eps * 100 : eps;
}

// One batched request for every ticker's trailing EPS — v7/finance/quote allows
// comma-separated symbols, so this is a single round-trip regardless of holding count.
async function fetchEps(tickers, { crumb, cookie }) {
    const symbols = tickers.map(t => t.replace('^', '%5E')).join(',');
    const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${symbols}&crumb=${encodeURIComponent(crumb)}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseQuotes(await res.json());
}

// Annual diluted EPS per fiscal year. Yahoo caps this at ~4 points regardless of the range
// asked for (quarterly gives only ~5, trailing ~11), so 4 fiscal years is the real ceiling
// on free earnings history — the trough below is "cheapest in ~4y", not 5.
// Returns { currency, years }. The currency matters: Yahoo reports fundamentals in the
// company's REPORTING currency, not the quote's. An ADR prices in USD but reports in JPY —
// dividing a USD price by a JPY EPS silently produces nonsense (NTDOY read as +20,000% dear
// before this was caught). The reported EPS already accounts for the ADR share ratio, so a
// plain FX conversion is enough; it was checked against every ADR in the book (all within 1%).
// Retries like fetchTicker does: 56 rapid requests to the endpoint Yahoo gates hardest will
// see the odd 429/timeout, and a bare failure here used to get cached as "this company has no
// earnings" — which is exactly how AAPL and 1211.HK silently lost their PE Low for a week.
// Net income comes along for the ride (same request) because EPS alone cannot be trusted
// across a share-count change — see normaliseEps. Revenue (rev) and net income attributable to
// common shareholders (nic) ride along too, for the financials panel: nic is the "relevant"
// bottom line — it is what EPS is actually struck on, and it excludes the minority interests
// that make a headline net income meaningless for a conglomerate like CKA or 1113.
const FIELDS = {                       // Yahoo timeseries key -> our short name
    annualDilutedEPS: 'eps',
    annualNetIncome: 'ni',
    annualTotalRevenue: 'rev',
    annualNetIncomeCommonStockholders: 'nic',
    // Operating income, for the operating-margin line. Net income catches one-off tax and FX
    // noise; operating margin is the cleaner "is the core business improving" signal. Only the
    // years Yahoo returns carry it (the deep EDGAR/stockanalysis backfill does not), which is
    // fine — operating margin is a recent-trend read, matching the share-count trend beside it.
    annualOperatingIncome: 'opinc',
    // Net income with one-off items (asset sales, and crucially unrealized marks on equity
    // stakes — the thing that makes Alphabet's headline EPS swing) stripped out, after tax.
    // Drives the recurring-earnings Special P/E: see normEpsFrom().
    annualNormalizedIncome: 'norm',
};
// The same accounts one granularity down, so the panel can set the latest reported QUARTER
// beside company guidance (which is usually a quarter) at matching granularity. Yahoo exposes a
// `quarterly*` twin of every annual key, and the timeseries endpoint takes them in the SAME
// comma-separated `type=` list — so this rides the existing per-ticker request at zero extra
// cost against the endpoint Yahoo gates hardest.
const QUARTERLY_FIELDS = {              // Yahoo timeseries key -> our short name
    quarterlyTotalRevenue: 'rev',
    quarterlyOperatingIncome: 'opinc',
    quarterlyNetIncomeCommonStockholders: 'nic',
    quarterlyNetIncome: 'ni',
    quarterlyDilutedEPS: 'eps',
    quarterlyNormalizedIncome: 'norm',   // recurring EPS on the quarter rows (GOOG's Q1'26 was 5.11 filed, 2.67 recurring)
};
// D142: from about 2 Dec 2026 Yahoo answers `annualDilutedEPS` and (from about 8 Dec)
// `annualTotalRevenue`, and their quarterly twins, with an empty series for every ticker. Its own
// financials page asks for the same figures under opaque codes, with the value in `restatedValue`.
// Which code is which was settled against what this store already held from the old names, on 39
// companies: EQ4P8 reproduced the stored diluted EPS in 67 of 78 years (the rest restatements of
// a few percent, as at Diageo and KB Financial) and JNJ's 2023 at 13.72 with the Kenvue gain, where
// EQ72T, continuing operations only, reads 5.20; EQT07 reproduced the stored total revenue in 80 of
// 80. yfinance's pending fix (PR #3086) maps revenue to EQ2CG instead, which differed here at
// Deutsche Börse and Prudential and is empty for several banks. A code fills a field only where the
// old name sent nothing, so if Yahoo restores the old names they win again.
const CODES = { EQ4P8_12M: 'eps', EQT07_12M: 'rev' };
const QUARTERLY_CODES = { EQ4P8_3M: 'eps', EQT07_3M: 'rev' };
const pointValue = x => {
    const v = (x?.reportedValue ?? x?.restatedValue)?.raw;
    return typeof v === 'number' ? v : null;
};
// The timeseries answer, as { rows, qrows } keyed by asOfDate. Old names first, then a code only
// where its old name gave nothing for that date. Pure, so the selftest covers it.
function collectSeries(results) {
    const rows = {}, qrows = {};
    let currency = null;
    const collect = (fields, bucket, fillOnly) => {
        for (const r of results) {
            for (const [key, name] of Object.entries(fields)) {
                for (const x of r[key] || []) {
                    const v = pointValue(x);
                    if (!x?.asOfDate || v == null) continue;
                    const row = (bucket[x.asOfDate] ||= {});
                    if (fillOnly && row[name] != null) continue;
                    row[name] = v;
                    // EPS is per-share and revenue is absolute, but both are filed in the
                    // same reporting currency — any row carrying one settles it.
                    if (x.currencyCode) currency = x.currencyCode;
                }
            }
        }
    };
    collect(FIELDS, rows, false);
    collect(QUARTERLY_FIELDS, qrows, false);
    collect(CODES, rows, true);
    collect(QUARTERLY_CODES, qrows, true);
    return { rows, qrows, currency };
}
// Quarters are fetched for every operating company: the caller only ever hands this function
// non-nonEquity tickers (ETFs/indices are filtered out in main), so there is nothing left to
// gate on. The store, merge and panel already handle any ticker. A company Yahoo has no
// quarters for simply comes back with an empty set.
async function fetchAnnualEps(ticker, { crumb, cookie }, attempts = 3) {
    const now = Math.floor(Date.now() / 1000);
    const sym = ticker.replace('^', '%5E');
    const types = [...Object.keys(FIELDS), ...Object.keys(QUARTERLY_FIELDS), ...Object.keys(CODES), ...Object.keys(QUARTERLY_CODES)];
    const url = `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${sym}`
        + `?symbol=${sym}&type=${types.join(',')}`
        + `&period1=${now - 8 * 365 * DAY}&period2=${now}&crumb=${encodeURIComponent(crumb)}`;
    let lastErr;
    for (let a = 0; a < attempts; a++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const results = (await res.json()).timeseries?.result || [];
            const { rows, qrows, currency } = collectSeries(results);   // asOfDate -> { eps, ni, rev, nic, opinc }
            // A successful response with no rows is a real answer — ETFs, gold, bitcoin have no
            // earnings. That gets cached. A thrown error does NOT (see the caller).
            //
            // Every row Yahoo sent is kept, whichever fields it carries. Do NOT filter years on
            // any single field: the 4-point cap applies PER FIELD and the windows do not line up
            // — MC.PA returns revenue for 2022-25 but diluted EPS only for 2021-24, while
            // 2638.HK is the exact reverse. Keying on EPS silently dropped LVMH's FY2025 for six
            // months after it was published. Consumers filter for what they need instead: the
            // financials panel takes years with revenue, troughPe() takes years with positive EPS.
            const series = bucket => Object.keys(bucket).sort().map(date => ({ date, ...bucket[date] }));
            return {
                currency,
                years: series(rows),
                // Yahoo caps quarterly at ~5 points per fetch; the store accretes to 8 so the
                // panel can show four quarters each against the same quarter a year earlier (the
                // oldest of the four needs the 8th one back). Empty for a company Yahoo has no
                // quarterly statements for; the panel filters on rev.
                quarters: series(qrows).slice(-8),
            };
        } catch (e) {
            lastErr = e;
            if (a < attempts - 1) await new Promise(r => setTimeout(r, 600 * (a + 1)));
        }
    }
    throw lastErr;
}

// ---- quarterly statements, second source ------------------------------------------------
//
// fundamentals-timeseries is the only quarterly source above, and for most non-US filers it
// holds almost nothing: every Japanese name in this book comes back with exactly ONE quarter
// (Toto, Donki, Itochu, Kawasaki, Tokio Marine, Capcom, Ajinomoto, Shin-Etsu, Mitsubishi Heavy),
// leaving the Financials panel a year stale and the trailing multiple stuck on the last annual.
// Asking for the local line instead of the ADR does not help — both symbols return byte-identical
// results — and neither does splitting annual and quarterly into separate requests. The data is
// simply not on that endpoint.
//
// quoteSummary's incomeStatementHistoryQuarterly has four fresh quarters for those same names, so
// it runs as a FALLBACK: only when the first source came back thin, and only for what it actually
// carries. Of its twenty-odd fields exactly two are real — totalRevenue and netIncome. The rest
// are either absent or a placeholder ZERO (costOfRevenue, grossProfit, ebit, incomeTaxExpense all
// read 0 for companies that plainly have them), so storing them would put fabricated zeroes on the
// page. Operating income is not available at all; those quarters keep an empty Op income cell.
const QUARTER_FALLBACK_MODULES = 'incomeStatementHistoryQuarterly,earningsHistory';

async function fetchQuarterlyFallback(ticker, { crumb, cookie }, attempts = 2) {
    const sym = encodeURIComponent(ticker);
    const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${sym}`
        + `?modules=${QUARTER_FALLBACK_MODULES}&crumb=${encodeURIComponent(crumb)}`;
    let lastErr;
    for (let a = 0; a < attempts; a++) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA, Cookie: cookie } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const r = (await res.json()).quoteSummary?.result?.[0] || {};
            const num = v => (typeof v?.raw === 'number' ? v.raw : null);
            const rows = (r.incomeStatementHistoryQuarterly?.incomeStatementHistory || [])
                .map(x => ({ date: x.endDate?.fmt, rev: num(x.totalRevenue), ni: num(x.netIncome) }))
                .filter(x => x.date);
            // Filed per-share EPS, where Yahoo has it. Populated on local lines and empty on every
            // ADR in this book, which is why derivation below is not optional.
            const eps = {};
            for (const h of r.earningsHistory?.history || [])
                if (h.quarter?.fmt && typeof h.epsActual?.raw === 'number') eps[h.quarter.fmt] = h.epsActual.raw;
            return { rows, eps };
        } catch (e) {
            lastErr = e;
            if (a < attempts - 1) await new Promise(r => setTimeout(r, 600 * (a + 1)));
        }
    }
    throw lastErr;
}

// Turn a fallback response into quarter rows fit to merge — or into nothing at all.
//
// Pure, so every guard below is selftested. Each one is here because a real ticker failed it:
//
//  - MKS.L answers with quarters ending 2022-03-31..2023-03-31 while its filed annuals run to
//    2026. A feed three years behind must not be merged as if it were current, so a whole set
//    whose newest quarter does not beat the latest filed year is refused outright.
//  - MC.PA, OR.PA and RMS.PA return quarterly revenue with net income NULL — correct, because
//    they publish revenue quarterly and profit half-yearly. Those quarters keep their revenue
//    and simply have no net income, rather than being dropped or zero-filled.
//  - A quarter cannot out-earn its own fiscal year. Revenue above the filed annual is the shape
//    a units slip takes, and it kills the whole set rather than one row.
//
// EPS is taken filed-first and derived only otherwise, as ni x (annualEps / annualNi) — the same
// rebasing normaliseEps already does, and it lands on the store's OWN basis, so an ADR gets ADR
// EPS with no ratio to apply and nothing to mis-map. Checked against Kawasaki's filed figures:
// derived 18.74 / 52.41 / 21.30 against filed 18.74 / 52.362 / 21.354.
const FALLBACK_REV_TOLERANCE = 1.05;   // a quarter may not exceed its own filed year, +5% slack
// How far behind its own filed year end a company's newest quarter may sit before the feed is
// stale rather than merely between results. A quarterly reporter reaches its year end within one
// cycle, so ~2 quarters of slack separates the two cases cleanly: Tokio Marine's newest quarter
// lands exactly ON its year end (0 days — a real, complete set worth taking), while M&S is 1096
// days behind (three years of 2022-23 figures that must never reach the page). Requiring the
// newest quarter to BEAT the filed year looks tighter but throws Tokio Marine away and then
// re-asks for it every sweep, forever.
const FALLBACK_STALE_DAYS = 200;
const quartersStale = (newest, latestYear) =>
    (Date.parse(latestYear) - Date.parse(newest)) / 864e5 > FALLBACK_STALE_DAYS;

function fallbackQuarters(fresh, entry) {
    const years = (entry?.years || []).filter(y => y.date);
    if (!years.length) return [];                       // no filed basis to check or rebase against
    const latestYear = years[years.length - 1].date;
    const rows = (fresh?.rows || []).filter(r => r.rev > 0).sort((a, b) => a.date.localeCompare(b.date));
    if (!rows.length) return [];
    if (quartersStale(rows[rows.length - 1].date, latestYear)) return [];        // MKS.L

    // Its fiscal year is the first year end at or after the quarter — the same rule check-interim
    // uses. A quarter PAST the last filed year has no such year, and that is exactly the quarter
    // this fallback exists to add, so it falls back to the latest filed year rather than going
    // unchecked: one quarter still cannot out-earn a full year, whichever year you pick.
    for (const r of rows) {
        const fy = years.find(y => y.date >= r.date) || years[years.length - 1];
        if (fy?.rev > 0 && r.rev > fy.rev * FALLBACK_REV_TOLERANCE) return [];
    }

    // Rebase anchor: the newest year carrying both a positive EPS and a positive net income.
    const anchor = [...years].reverse().find(y => y.eps > 0 && y.ni > 0);
    // Yahoo's quarterly netIncome is total net income. Only mirror it into `nic` (what the panel
    // shows) for companies whose filed annuals report the two identically — true for every name
    // this fallback serves, false in general, and guessing would misstate a minority interest.
    const sameNi = years.every(y => y.ni == null || y.nic == null || y.ni === y.nic)
        && years.some(y => y.ni != null && y.nic != null);

    return rows.map(r => {
        const q = { date: r.date, rev: r.rev };
        if (r.ni != null && r.ni !== 0) {
            q.ni = r.ni;
            if (sameNi) q.nic = r.ni;
            const filed = fresh.eps?.[r.date];
            if (typeof filed === 'number') q.eps = filed;
            else if (anchor) { q.eps = Number((r.ni * anchor.eps / anchor.ni).toPrecision(6)); q.epsDerived = true; }
        }
        return q;
    });
}

// Worth a second request? Only when the first source left this company short of the four quarters
// the panel compares, or left its newest quarter behind its own filed year. A name Yahoo serves
// properly (every US holding) never triggers it.
function needsQuarterFallback(entry) {
    const q = (entry?.quarters || []).filter(x => x.date);
    if (!(entry?.years || []).length) return false;                 // a fund has no quarters to want
    if (q.length < 4) return true;
    // Same staleness test the merge uses, so a name that has been filled stops being asked.
    return quartersStale(q[q.length - 1].date, entry.years[entry.years.length - 1].date);
}

// Put every year's EPS on the LATEST year's share basis — the same basis Yahoo's split-adjusted
// price series uses.
//
// Yahoo back-adjusts prices for splits but reports EPS as filed, and it restates inconsistently:
// NVDA's 10:1 was restated, BYD's 2025 bonus issue was not. Left alone, BYD's 2024 EPS (9.22,
// pre-bonus per-share) divided into its post-bonus-adjusted price gave a PE Low of 5.4x instead
// of ~11x — the stock read as +363% dear when it was nearer +50%. Yahoo's split-event list is no
// help either: it reports a 6:1 for BYD that it never applied to the prices.
//
// Net income is immune to all of it, so rebase through it:
//     EPS_norm(t) = netIncome(t) × EPS(anchor) / netIncome(anchor)
// which is netIncome(t) / impliedShares(anchor). For an already-consistent series this is a
// no-op (NVDA: 0.174 -> 0.178).
//
// ponytail: this also absorbs buybacks, which splits-adjusted prices do NOT — so a heavy
// repurchaser reads a few percent cheap at its low (AAPL ~8% over four years). Bounded and
// one-directional, and vastly better than being 3x wrong on a split. Isolating the split
// component would need a trustworthy split feed, which Yahoo is not.
// Recurring EPS per year, on the latest year's share basis — the same anchor trick as
// normaliseEps, from `norm` (normalised net income) instead of `ni`. Covers 383 of 391 fiscal
// years in this book.
//
// This is a VENDOR judgement, not a filed figure, and it is made with hindsight: Yahoo decides
// today what was one-off in 2022, and may restate it. So it sits BESIDE the reported trough,
// never replacing it — the reported one stays point-in-time and filed, which is the property
// the whole trough apparatus was built to protect.
function recurringEps(years, field = 'norm') {
    const anchor = [...years].reverse().find(y => y.eps > 0 && y.ni > 0);
    if (!anchor) return years.map(() => null);
    return years.map(y => (y[field] != null ? y[field] * anchor.eps / anchor.ni : null));
}

// Only adjustments whose units match the denominator may drive arithmetic. A directly stated
// per-share effect is already on the right basis. An absolute amount must explicitly say it is
// after-tax and attributable to common shareholders; a gross pre-tax gain is evidence, not EPS.
const canApplyAdjustment = a => a?.arithmetic !== false && (
    Number.isFinite(a?.amountPerShare)
    || (Number.isFinite(a?.amount) && a.basis === 'after-tax attributable')
);

// Filed net income less the one-offs THIS repo can cite, from pot/adjustments.json. A third basis
// beside reported and recurring, and the only one whose adjustments carry a source URL.
//
// Why it exists: `norm` is Yahoo's opinion, made with hindsight and restatable, and across this
// book it sits within 1% of filed net income in 187 of 479 fiscal years — for two years in five
// the vendor adjusts NOTHING, so "recurring" and "headline" are the same number with different
// labels. LULU's FY2026 norm equals its ni to the dollar while its own release discloses a $134.5m
// tariff refund. The Deep dive kept re-deriving these by hand and throwing the work away.
//
// A year with no recorded adjustment falls back to filed `ni`, NOT to `norm`: the basis is
// "reported, less what we can prove", which is explainable and errs toward looking expensive. It
// never claims completeness — a name is only as clean as the years somebody has actually read.
function adjustedYears(years, adj) {
    if (!adj?.length) return years;
    const byFy = new Map();
    // Implied shares from the filer's own figures, so a per-share adjustment can be recorded the
    // way a release actually states it. The 8 Sep run found MWA's "one-time tax benefit of $0.06
    // per share", had nowhere to put it, and dropped the work — an entry form that does not match
    // how the source words it is an entry form nobody fills in.
    const shares = y => (y.ni != null && y.eps > 0 ? y.ni / y.eps : null);
    return years.map(y => {
        if (y.ni == null) return y;
        let cut = 0;
        for (const a of adj) {
            if (!canApplyAdjustment(a) || a.fy !== y.date) continue;
            if (Number.isFinite(a.amount)) cut += a.amount;
            else if (Number.isFinite(a.amountPerShare)) {
                const n = shares(y);
                if (n) cut += a.amountPerShare * n;   // no share count, no guess: skip it
            }
        }
        return { ...y, normOwn: y.ni - cut };
    });
}

// Operating cash flow per share, shaped like an earnings.json entry so peHistory prices it exactly
// as it prices EPS: each weekly close over the latest ANNUAL figure published by that date. D71.
//
// Why cash: a reported P/E percentile can be cheap because the denominator changed, not the price.
// AZN.L sat at the 2.2nd percentile of reported P/E on 14 Sep largely because Alexion acquisition
// accounting had crushed its older reported EPS ($2.12 reported against $6.66 Core in 2022), which
// inflated the historical multiples it was being compared with. Amortisation and impairments are
// not cash, so a multiple of operating cash flow does not move for that reason.
//
// Shares come from the entry's own latest year (ni / eps), the same anchor normaliseEps uses, so
// the per-share series is on today's share count like the EPS series beside it. Cash flow comes
// from capital facts (EDGAR, or Yahoo in the reporting currency), matched to each fiscal year
// within a fortnight for the same 52/53-week reason as the capital metrics.
// ponytail: annual only — no quarterly OCF steps, so between annual reports this multiple moves on
// price alone. Add filed quarterly cash flow if the lag ever matters.
function ocfEntry(entry, capYears) {
    const years = (entry?.years || []).filter(y => y.date);
    if (!years.length || !capYears) return null;
    const anchor = [...years].sort((a, b) => b.date.localeCompare(a.date)).find(y => y.eps > 0 && y.ni > 0);
    if (!anchor) return null;
    const perShare = anchor.eps / anchor.ni;
    const ends = Object.keys(capYears);
    const near = d => ends.find(e => Math.abs(Date.parse(e) - Date.parse(d)) <= 14 * 864e5);
    const out = years.map(y => {
        const e = near(y.date);
        const cfo = e ? capYears[e]?.cfo : null;
        return Number.isFinite(cfo) && cfo !== 0 ? { date: y.date, ni: cfo, eps: cfo * perShare } : null;
    }).filter(Boolean);
    return out.length ? { currency: entry.currency, years: out } : null;
}

// A split AFTER the latest filed year. Yahoo restates the price history the day it takes effect,
// but every stored EPS stays per OLD share until the next annual is filed, and normaliseEps cannot
// see it: it anchors on that latest year, which is the stale one. Tokio Marine's 15:1 (1 Oct 2026)
// read P/E 1.8x and P/E Low 0.94x against ~27x and ~14x.
//
// Yahoo's split list alone is not evidence (BYD's phantom 6:1, below), so a split counts only when
// today's share count agrees: shares outstanding / the anchor year's implied shares must match the
// splits since that year end, within buyback drift. A filer that restated at filing, or Yahoo
// restating the EPS later, fails the match and is left alone. Returns the qualifying splits or null.
//
// ponytail: splits come from the 1y daily chart, so a correction lapses if the next annual is still
// unfiled a year after the split (usually 7-10 months); ask the weekly call for splits if one does.
// An ADR whose quote counts receipts, not shares, also fails the match and stays uncorrected.
function splitsSinceFiled(entry, splits, shares) {
    const anchor = [...(entry?.years || [])].reverse().find(y => y.eps > 0 && y.ni > 0);
    if (!anchor || !(shares > 0)) return null;
    const after = (splits || []).filter(sp => sp.date > anchor.date);
    const r = after.reduce((f, sp) => f * sp.ratio, 1);
    const match = shares / (anchor.ni / anchor.eps) / r;
    return r !== 1 && match > 0.8 && match < 1.25 ? after : null;
}

// EPS rows onto today's share basis: each divided by the splits dated after its period.
const onShareBasis = (rows, splits, key = 'date') => rows && rows.map(x => typeof x.eps !== 'number' ? x
    : { ...x, eps: x.eps / splits.filter(sp => sp.date > x[key]).reduce((f, sp) => f * sp.ratio, 1) });

// Is a trailing EPS still per old share? Nearer the filed anchor than the rebased one.
const onOldBasis = (eps, filed, r) => eps > 0 && filed > 0
    && Math.abs(Math.log(eps / filed)) < Math.abs(Math.log(eps * r / filed));

function normaliseEps(years) {
    const anchor = [...years].reverse().find(y => y.eps > 0 && y.ni > 0);
    if (!anchor) return years.map(y => y.eps);          // no usable anchor — use EPS as filed
    return years.map(y => (y.ni != null ? y.ni * anchor.eps / anchor.ni : y.eps));
}

// Days after a fiscal year ends before its EPS counts as public. 90 covers the statutory
// deadline in every market this book touches (US 10-K ≤90d, HK results announcement ≤3mo,
// Japan tanshin ~45d, Korea 90d); most companies announce well inside it, so the model is
// late rather than clairvoyant.
// ponytail: flat lag, not real publication dates — exact filed dates exist only for US EDGAR
// filers; store them in earnings.json if a few weeks' slack ever matters.
const REPORT_LAG_DAYS = 90;
// The real filing date when one is known, the flat guess when it is not.
//
// The guess was wrong by two to three times for every US filer, and it mattered: NVDA's trough
// read 38.50x on 2 May 2025 — which is not a thing the market did, it is the first weekly bar
// after 31 Jan + 90 days. Those results were public from 26 February, so the April selloff was
// priced on them, and the real low is 31.71x on 4 April. Everything the rule excluded was the
// cheap part.
//
// `npm run filings` writes filing-dates.json from SEC EDGAR — actual 10-K/20-F filing dates,
// 21–47 days after year end for the US names here. A date later than 90 days is kept too: a
// pre-IPO year first appears in the 10-K after listing (PLTR's FY2018, 788 days), and being late
// is the safe direction. Non-US filers keep the guess until a source for them exists.
const reportedBy = (date, filed) =>
    filed || new Date(new Date(date + 'T00:00:00Z').getTime() + REPORT_LAG_DAYS * DAY * 1000)
        .toISOString().slice(0, 10);

// What was public when: [publication date, EPS] steps, oldest first, in the QUOTE's currency.
// A year with no EPS and no net income (Yahoo's per-field cap) carries no information and is
// transparent; a published LOSS is kept — it genuinely voids the multiple until the next
// profit prints. Shared by troughPe and peBands so both price the same denominator.
// Rolling twelve-month EPS as it became public, quarter by quarter.
//
// The trough was struck on the latest ANNUAL EPS while the headline P/E uses trailing twelve
// months — two different denominators, and the result was not merely imprecise. GameStop showed a
// "cheapest ever" of 23.21x against a current 13.34x: a cheapest dearer than today, which is not a
// number but a category error. A cheapest-ever must be comparable with today or it means nothing.
//
// Each 10-Q publication date carries the sum of the four most recent quarters known by then; the
// 10-K's does too, where that sum is the audited year by construction. EDGAR gives ~70 quarters per
// filer back to 2008 against Yahoo's four, so this is also the difference between a history and a
// handful of points.
//
// ponytail: US filers only, because this comes from EDGAR. Hong Kong, Japan and Europe keep the
// annual basis, so their troughs stay on the coarser denominator and read slightly dear against a
// TTM headline. Mixed, and documented rather than hidden — the alternative is a wrong number for
// everyone instead of a right one for half.
function ttmSteps(quarters, toQuote) {
    const qs = [...(quarters || [])].filter(q => q.end && q.filed && typeof q.eps === 'number')
        .sort((a, b) => a.end.localeCompare(b.end));
    if (qs.length < 4) return [];
    const steps = [];
    for (let i = 3; i < qs.length; i++) {
        const window = qs.slice(i - 3, i + 1);
        // Published when the LAST of the four was filed — a window is only knowable once its
        // final quarter is out, and a late filing must not back-date the whole window.
        const from = window.reduce((a, q) => q.filed > a ? q.filed : a, window[0].filed);
        steps.push({ from, eps: window.reduce((a, q) => a + q.eps, 0) * toQuote, ttm: true,
            through: window[3].end });
    }
    return steps;
}

function publishedEps(entry, quoteCurrency, rates, filedOn = null, quarters = null, basis = 'reported') {
    const years = entry?.years || [];
    const fxReport = rateFor(entry?.currency || quoteCurrency, rates);
    const fxQuote = rateFor(quoteCurrency, rates);
    if (!fxReport || !fxQuote) return null;
    const toQuote = fxReport / fxQuote;
    // Two bases. Reported is what was filed; recurring divides Yahoo's normalised net income by
    // the same share count, stripping the one-offs that can set a false floor — a trough struck
    // in a year inflated by an asset sale is not a multiple anyone can pay again.
    //
    // ANNUAL ONLY on the recurring side: there is no normalised quarterly figure, so the TTM
    // steps are skipped rather than mixed in. A recurring series that borrowed reported
    // quarters between annuals would flip basis mid-line and the join would look like news.
    const useNorm = basis === 'recurring' || basis === 'own';
    const normalised = useNorm ? recurringEps(years, basis === 'own' ? 'normOwn' : 'norm')
        : normaliseEps(years);
    const annual = years
        .map((y, i) => ({ from: reportedBy(y.date, filedOn?.[y.date]), eps: normalised[i] * toQuote }))
        .filter(k => Number.isFinite(k.eps));
    // Both bases in one ordered list, latest publication winning at any date. They agree where
    // they meet: a 10-K's trailing four quarters ARE the audited year, so the two never contradict
    // each other on the day the annual lands — the quarterly steps simply keep moving in between.
    return [...annual, ...(useNorm ? [] : ttmSteps(quarters, toQuote))]
        .filter(k => Number.isFinite(k.eps))
        .sort((a, b) => a.from < b.from ? -1 : 1);
}

// The EPS a buyer could see on a given day — the last one published by then, or null.
const epsAsOf = (known, day) => {
    let e = null;
    for (const k of known) { if (k.from <= day) e = k.eps; else break; }
    return e > 0 ? e : null;
};

// The same weekly multiples, summarised over several horizons.
//
// An all-time minimum is precise and not usable. Apple's cheapest week was 8.9x in April 2013 —
// true, and about a company that sold iPhones into a market that no longer exists. A floor nobody
// expects to see again cannot tell you whether today is cheap.
//
// So the headline horizon is FIVE YEARS: long enough to contain a cycle, short enough that the
// business is recognisable. 3y, 10y and all-time are kept alongside rather than discarded — the
// long view is the right context for "has this ever been hated?", it is simply the wrong yardstick
// for "should I buy it this week".
//
// And the headline measure is a PERCENTILE, not the minimum. A minimum is one observation, quite
// possibly one panicked week; a percentile uses every week in the window. Nvidia sits at the 0th
// percentile of its own five years — cheaper than any week in it — which says far more than
// "its trough was 12.7x in 2011". Apple at the 87th says it is dear by its own recent standards,
// which an all-time trough of 8.9x actively hides. The minimum is kept beside it, because "how
// cheap has it actually got" is still worth knowing once you have asked the better question.
// Where a ticker's price history stops being THIS company's history.
//
// Yahoo keeps one continuous series per symbol, so a de-SPAC, a reverse merger or a re-listing
// silently carries the previous entity's prices into the valuation window. RSGN.SW is the
// worked example: R&S Group listed on 13 Dec 2023, and before that the same line was VT5
// Acquisition Company, a SPAC trading near its cash value. Dividing a SPAC price by R&S
// earnings is not a valuation observation, and 37 such weeks were sitting inside what the app
// called a five-year distribution - flattering the percentile that the signal fires on.
//
// Leo found this reviewing a proposal. Add a line when another one turns up; there is no way
// to detect it from the price series itself, and guessing from a gap or a name change would
// invent a rule that is wrong somewhere else.
const HISTORY_FROM = {
    'RSGN.SW': '2023-12-13',   // de-SPAC from VT5 Acquisition Company
};

// Return on capital, gross profitability and asset turnover.
//
// From Leo's 24 Aug reading: a margin is profit over SALES, and nobody invests in sales. The
// fruit stall at 5% and the antique shop at 50% are not ranked by that number — turnover is,
// and what compounds is the return on the capital employed. So these three sit beside the
// margins rather than replacing them.
//
// Every input is a filed figure. The one derived number is the tax rate, taken from the
// company's own tax expense over its own pretax income rather than assumed at 21% or 25%: an
// assumed rate would silently flatter or punish whoever the assumption did not fit.
// Six years is enough to show a direction without the sparkline becoming a chart.
// One-off adjustments this repo can cite, written by the Deep dive when it reconciles a filing by
// hand. Absent file is normal and not an error: the store starts empty and fills a name at a time.
let ADJUSTMENTS = {}, RESEARCH_EPS = {};
try {
    const research = JSON.parse(fs.readFileSync('pot/adjustments.json', 'utf8'));
    ADJUSTMENTS = research.adjustments || {};
    RESEARCH_EPS = research.normalizedEps || {};
}
catch { console.log('note no pot/adjustments.json — no source-backed earnings research'); }

const CAPITAL_YEARS = 6;

function capitalMetrics(year, cap, fallbackTax = null, prev = null) {
    if (!cap || !(cap.assets > 0)) return null;
    const out = { year: cap.end || null, assets: cap.assets };
    // Gross profit over TOTAL ASSETS — the measure the research actually supports, and the one
    // the reading says is misread as gross MARGIN by swapping the denominator for sales.
    if (cap.grossProfit != null) out.gpa = cap.grossProfit / cap.assets;
    if (year?.rev > 0) out.turnover = year.rev / cap.assets;
    // ROIC (D104). Invested capital is total assets less current liabilities less cash: what the
    // operating business has to fund for more than a year, without the deposits that would
    // otherwise drag a cash-rich company down. Averaged over the opening and closing balance
    // sheets, because the year's profit was earned on the capital held through it, not on the
    // closing figure alone. Every input on both dates or no ROIC. A financial has no meaningful
    // current-liability split and EDGAR does not tag one, so banks and insurers come back without
    // a ROIC rather than with a fabricated one. A side at or below zero (more cash than operating
    // capital) has no meaningful return, so it gets none.
    const operating = b => b && b.assets > 0 && b.liabCurrent != null && b.cash != null
        ? b.assets - b.liabCurrent - b.cash : null;
    const open = operating(prev), close = operating(cap);
    const invested = open > 0 && close > 0 ? (open + close) / 2 : null;
    // A negative effective rate is real, not bad data: AMD booked a net tax BENEFIT in seven of
    // its last fifteen years from deferred-tax releases, and its 2025 rate is -2.5%. Rejecting
    // those left AMD with no ROIC at all despite every input being present. Using them instead
    // would be worse — a one-off credit would push NOPAT above operating profit and flatter the
    // return. So the year uses its own rate when that rate is sane, and the company's own median
    // sane rate when it is not. Still the filer's own numbers; just not one freak year's.
    const own = cap.tax != null && cap.pretax > 0 ? cap.tax / cap.pretax : null;
    const sane = r => r != null && r >= 0 && r < 1;
    const taxRate = sane(own) ? own : (sane(fallbackTax) ? fallbackTax : null);
    if (invested > 0 && year?.opinc != null && taxRate != null) {
        out.roic = (year.opinc * (1 - taxRate)) / invested;
        out.taxRate = taxRate;
        out.invested = invested;
        // Say when the rate is not the year's own, so a reader can discount it.
        if (!sane(own)) out.taxFrom = 'median';
    }
    // Free cash flow and cash conversion. The definition is stated here because analysts differ
    // and an agent left to choose will pick a different one each run: FCF is operating cash flow
    // less capex as filed, and conversion is FCF over net income to common. Both are the filer's
    // own numbers, no adjustments.
    //
    // Only computed on a profitable year. Conversion against a loss is arithmetic without meaning
    // — a negative denominator turns cash generation into a negative ratio and cash burn into a
    // positive one — so a loss year gets fcf and no ratio rather than a number that reads backwards.
    if (cap.cfo != null) {
        out.cfo = cap.cfo;
        if (cap.capex != null) out.fcf = cap.cfo - cap.capex;
        if (out.fcf != null && year?.nic > 0) out.cashConv = out.fcf / year.nic;
    }
    return out.roic != null || out.gpa != null || out.turnover != null || out.cfo != null ? out : null;
}

const TROUGH_HORIZONS = { '3y': 3, '5y': 5, '10y': 10, all: null };
const HEADLINE_HORIZON = '5y';
// §6.1's cheapest decile, for the buy ceiling (D124). It must equal signals.js's
// RULES.valuationPctile, whose selftest pins it to 0.10: change both together.
const CEILING_PCTILE = 0.10;

function peHistory(entry, days, closes, quoteCurrency, rates, filedOn = null, quarters = null, histFrom = null, today = null, basis = 'reported') {
    const known = publishedEps(entry, quoteCurrency, rates, filedOn, quarters, basis);
    if (!known) return null;
    const now = today || (days.length ? days[days.length - 1] : null);
    if (!now) return null;

    // One pass over the weekly closes; every horizon is a filter on the same points.
    const points = [];
    for (let i = 0; i < days.length; i++) {
        const c = closes[i];
        if (c == null) continue;
        if (histFrom && days[i] < histFrom) continue;
        const e = epsAsOf(known, days[i]);
        if (e == null) continue;
        points.push({ day: days[i], pe: c / e, price: c, eps: e });
    }
    if (!points.length) return null;
    const current = points[points.length - 1].pe;
    // What today's multiple is struck on, in the quote's units: EPS, or OCF per share for ocfEntry.
    // A ceiling multiple times this is a price (D124). Only when the last point IS the latest close:
    // a loss voids the multiple, so after one the last point is an older week on a stale figure.
    const denominator = points[points.length - 1].eps;
    let lastClose = null;
    for (let i = days.length - 1; i >= 0; i--) if (closes[i] != null) { lastClose = days[i]; break; }
    const priced = points[points.length - 1].day === lastClose;
    // Rounded DOWN, so the published price never admits a close that would rank outside the decile.
    const floorSig = x => { const f = 10 ** (5 - Math.floor(Math.log10(x))); return Math.floor(x * f) / f; };

    const out = {};
    for (const [name, years] of Object.entries(TROUGH_HORIZONS)) {
        let from = '';
        if (years) {
            const d = new Date(now + 'T00:00:00Z');
            d.setUTCFullYear(d.getUTCFullYear() - years);
            from = d.toISOString().slice(0, 10);
        }
        const win = points.filter(p => p.day >= from);
        // A horizon with almost nothing in it would report a percentile off two observations.
        if (win.length < 26) continue;
        const sorted = [...win].sort((a, b) => a.pe - b.pe);
        const at = f => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))].pe;
        const low = sorted[0];
        // p10, the buy ceiling's multiple (D124): the highest multiple today could carry and still
        // rank in the cheapest 10% by `pctile` below, which counts the weeks cheaper than today
        // over every week in the window, today's included. So it is read from the OTHER weeks,
        // where `at` reads all of them: at(0.10) moves with today's own price.
        const others = win.slice(0, -1).map(p => p.pe).sort((a, b) => a - b);
        const p10 = others[Math.floor(win.length * CEILING_PCTILE + 1e-9)];
        out[name] = {
            weeks: win.length, from: win[0].day,
            low: Number(low.pe.toPrecision(6)), lowDate: low.day,
            lowPrice: Number(low.price.toPrecision(6)), lowEps: Number(low.eps.toPrecision(6)),
            p5: Number(at(0.05).toPrecision(6)), p10: Number(p10.toPrecision(6)), p25: Number(at(0.25).toPrecision(6)),
            ...(priced ? { ceiling: floorSig(p10 * denominator) } : {}),
            median: Number(at(0.5).toPrecision(6)),
            // Where today sits in that window: 0 means cheaper than every week in it.
            pctile: Number((win.filter(p => p.pe < current).length / win.length).toPrecision(4)),
        };
    }
    return Object.keys(out).length ? { current: Number(current.toPrecision(6)),
        ...(priced ? { denominator: Number(denominator.toPrecision(6)) } : {}), horizons: out } : null;
}

// The cheapest multiple the market ever put on this stock's PUBLISHED earnings: each weekly
// close ÷ the latest annual EPS already reported by that date, minimum across history.
//
// Point-in-time on both sides, and both mistakes it guards against are real:
//  - Old low over TODAY'S EPS: a company that has since grown into its earnings (NVDA's 2022
//    low over its 2026 EPS) reads absurdly cheap.
//  - Old low over that year's OWN EPS (the previous model): earnings reported months AFTER the
//    low. Trip.com's Apr-2025 low over FY2025 EPS — figures unknown until Feb 2026 — printed a
//    7.7x trough that was really 14.9x on what investors could actually see.
// A close before the first published year has no multiple and is skipped; once a published
// year's EPS is ≤ 0 there is no meaningful multiple until the next profitable year is out.
//
// Pure, so it is selftest-able. `entry` is { currency, years } from earnings.json; days/closes
// are the weekly history in the quote's currency.
//
// EPS is converted from the reporting currency into the quote's before dividing. Going through
// rateFor for BOTH sides means the GBp/pence case falls out for free (GBp is GBP/100, so a
// GBP-reported EPS scales by 100 into a pence-quoted price) — no special case needed.
// Returns null if we lack an FX rate for either side, rather than a wrong multiple.
function troughPe(entry, days, closes, quoteCurrency, rates, filedOn = null, quarters = null) {
    const known = publishedEps(entry, quoteCurrency, rates, filedOn, quarters);
    if (!known) return null;
    let best = null;
    for (let i = 0; i < days.length; i++) {
        const c = closes[i];
        if (c == null) continue;
        const e = epsAsOf(known, days[i]);
        if (e == null) continue;
        const pe = c / e;
        if (best == null || pe < best.peLow) best = { peLow: pe, lowPrice: c, lowEps: e, lowDate: days[i] };
    }
    return best;
}

// The same multiple, sliced by fiscal year instead of minimised over all of history: for each
// filed year, the cheapest, dearest and average multiple the market struck inside that year.
//
// This is the "ten year" view of a valuation — what a stock has actually been worth, rather
// than one all-time low — and it is the per-year decomposition of peLow above: the minimum of
// the `lo` column IS peLow, on the same closes and the same denominator, so the two numbers on
// the page can never contradict each other.
//
// Point-in-time on both sides, exactly as troughPe: each close is divided by the EPS PUBLISHED
// by that date, not by the year's own EPS. A year's multiple therefore changes denominator
// partway through, when the previous year's results are announced — which is what a buyer
// actually faced. Pricing the whole year against earnings not yet released would print a low
// nobody could have paid.
//
// ponytail: weekly closes, so the band is narrower than the true intraday range (HKEX's 2024
// high reads 376 against an intraday 398). Deliberate — this is the same series peLow is struck
// on, and a wider band here would disagree with the headline number on the same page.
function peBands(entry, days, closes, quoteCurrency, rates, filedOn = null, quarters = null, histFrom = null) {
    const known = publishedEps(entry, quoteCurrency, rates, filedOn, quarters);
    if (!known) return null;
    const plusYear = (d, n = 1) => {
        const x = new Date(d + 'T00:00:00Z');
        x.setUTCFullYear(x.getUTCFullYear() + n);
        return x.toISOString().slice(0, 10);
    };
    // One window, (from, to]: the cheapest, dearest and average multiple struck inside it.
    const band = (from, to) => {
        let lo = null, hi = null, sum = 0, n = 0;
        for (let i = 0; i < days.length; i++) {
            if (days[i] <= from || days[i] > to || (histFrom && days[i] < histFrom)) continue;
            const c = closes[i];
            if (c == null) continue;
            const e = epsAsOf(known, days[i]);
            if (e == null) continue;
            const pe = c / e;
            if (lo == null || pe < lo) lo = pe;
            if (hi == null || pe > hi) hi = pe;
            sum += pe; n++;
        }
        return n ? { lo, hi, avg: sum / n, weeks: n } : null;
    };

    const bands = [];
    for (const y of entry?.years || []) {
        const b = band(plusYear(y.date, -1), y.date);
        // Half a year of priced closes is the floor: a stub year (a listing part-way through, or
        // a fiscal year whose earliest closes predate the first published EPS) would otherwise
        // print a "range" struck on a handful of weeks and read as the whole year's.
        if (b && b.weeks >= 26) bands.push({ fy: y.date.slice(0, 4), end: y.date, ...b });
    }
    // Then the years since the last FILED one, rolling forward a fiscal year at a time. Without
    // them the table stops at the last audited year and the reader cannot see where the stock
    // trades TODAY against its own history — which is the whole question. It is also where the
    // cheapest multiple often is (13 of 60 names in this book), so leaving it out would put the
    // column's lowest low at odds with the peLow printed beside it.
    //
    // A loop, not a single trailing window, because "unfiled" is not always "in progress":
    // Kansai Electric's FY to June 2026 has closed and simply has not been filed, so a single
    // window would run 60 weeks and still be labelled one year. Each pass covers exactly one
    // fiscal year and only the last can be short.
    const filed = bands[bands.length - 1];
    const newest = days[days.length - 1];
    for (let from = filed?.end; from && from < newest;) {
        const end = plusYear(from);
        const to = end < newest ? end : newest;
        const b = band(from, to);
        // No minimum here, unlike the filed years above. Every close after the last filed year end
        // must land in exactly one of these windows, or the cheapest band would stop being the
        // peLow printed beside it — and in the first weeks of a new fiscal year, a floor is
        // precisely what would swallow a fresh low. A one-week "range" is odd-looking but true,
        // and the row is labelled a part year with its week count in the tooltip.
        if (b) bands.push({ fy: end.slice(0, 4), end: to, ...(to < end ? { partial: true } : {}), ...b });
        from = end;
    }
    return bands.length ? bands : null;
}

// Last run's EPS, straight out of the committed prices.json. The crumb handshake is the
// one thing here Yahoo actively gates, and it 401/429s from CI's shared IPs far more than
// from a laptop — without a fallback, one blocked run blanks the whole PE column for
// everyone. Trailing EPS only moves once a quarter, so a stale figure is a fine trade.
function previousEps() {
    try {
        const prev = JSON.parse(fs.readFileSync('prices.json', 'utf8'));
        return Object.fromEntries(Object.entries(prev.quotes || {})
            .filter(([, q]) => typeof q.eps === 'number')
            .map(([t, q]) => [t, q.eps]));
    } catch { return {}; }               // no previous file (first run) — nothing to carry
}

// Last run's quotes, so a cached-but-still-valid ex-div date carries forward without a refetch.
function previousQuotes() {
    try { return JSON.parse(fs.readFileSync('prices.json', 'utf8')).quotes || {}; }
    catch { return {}; }
}

// A gilt's `yahoo` is only a key: it is priced by ISIN. So a gilt whose key was renamed (T31.L
// became UKT31.L on 30 Oct 2026) finds its stored closes and its backfill under the old key by that
// ISIN, rather than starting again from nothing. `isinOf` reads the ISIN off a stored entry.
function byIsin(store, lseOf, isinOf) {
    const out = { ...store };
    for (const [t, isin] of Object.entries(lseOf)) {
        if (out[t]) continue;
        const old = Object.keys(store).find(k => isinOf(store[k]) === isin);
        if (old) out[t] = store[old];
    }
    return out;
}

// Annual EPS is reported four times a year, so re-fetching it hourly for every holding is 56
// wasted requests an hour against the one endpoint Yahoo rate-limits hardest. Keep it in the
// repo and refresh only when it ages out — or when a new holding has no history yet.
//
// The *trough* is still recomputed every run (from this store plus the fresh weekly closes),
// which costs nothing and means a new low is picked up the hour it happens.
const EARNINGS = 'earnings.json';
// The backstop sweep, not the main mechanism — see earningsToFetch. A month, not a week: the
// only thing it exists to catch is a restatement of an already-published year, and new fiscal
// years now arrive within a day via the due-window check instead of waiting on this.
const EARNINGS_SWEEP_DAYS = 30;

// Bump when the stored shape changes, to force one full refetch. This is a version and not a
// "does field X exist?" sniff on purpose: a sniff cannot tell "we never fetched this field"
// from "Yahoo has no revenue for this ticker", so the second case would refetch every ticker,
// every run, forever. v2 = + net income (EPS alone can't survive a split — see normaliseEps).
// v3 = + revenue and net income to common, for the financials panel.
// v4 = stopped keying years on EPS, which discarded fiscal years Yahoo HAD sent revenue for
//      (LVMH's FY2025 was missing for six months). Forces one refetch to recover them.
// v5 = + operating income (opinc), for the operating-margin line.
// v6 = + quarterly financials (`quarters`) for the QUARTERLY_TICKERS allowlist, to set the
//      latest reported quarter beside company guidance at matching granularity.
// v7 = quarters for EVERY operating company, not just the allowlist. Forces one refetch so
//      names already stored pick up their quarters instead of waiting on the monthly sweep.
// v8 = + normalized (one-off-stripped) net income, for the recurring-earnings Special P/E.
// v9 = + quarterly normalized income, for recurring EPS on the quarter rows.
// v10 = + quarters from quoteSummary where fundamentals-timeseries has none (every Japanese
//       filer, Nintendo included). Forces one sweep so those names fill in immediately.
const EARNINGS_V = 10;

function loadEarnings() {
    try { return JSON.parse(fs.readFileSync(EARNINGS, 'utf8')); }
    catch { return { v: EARNINGS_V, updated: null, eps: {} }; }   // first run
}

// Yahoo hands back ~4 fiscal years however wide a window you ask for, so 4 is the ceiling on a
// single fetch. But the store lives in the repo: keep the years already seen and the history
// ACCRETES — a 5th year appears next time the fiscal window rolls, instead of dropping off the
// back.
//
// Merged FIELD BY FIELD, not year by year. A fresh value wins wherever Yahoo sent one, so
// restatements propagate (it revised ASML's FY2025 diluted EPS from 26.26 to 24.71 — 26.26
// implied 366M shares, which ASML does not have). But a field Yahoo did NOT send is kept from
// the store, which is the only thing protecting backfilled data: Yahoo's per-field windows do
// not line up, so it will hand back a year carrying EPS alone, and replacing the year wholesale
// would silently delete the revenue backfill-earnings.js put there.
//
// A fetch that comes back empty keeps the old years (an ETF is empty from the start and has
// nothing to keep; a company that suddenly reports nothing is a Yahoo glitch, not a fact).
function mergeSeries(oldRows, freshRows) {
    if (!oldRows?.length) return freshRows;
    const byDate = new Map(oldRows.map(r => [r.date, r]));
    for (const r of freshRows || []) {
        const prev = byDate.get(r.date);
        byDate.set(r.date, prev ? { ...prev, ...r } : r);
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
// Fold a depositary receipt's stored history into its home listing's entry, so declaring a
// `primary` never LOSES a period.
//
// Yahoo caps annual fundamentals at four fiscal years, and the two listings of one company were
// first fetched on different days — so the receipt can hold a year the home listing can no longer
// reach (NTDOY carries FY2022, 7974.T does not; XIACY carries FY2021, 1810.HK does not). Those are
// the same statements. Only the per-share basis differs, by exactly `adrShares` — the same
// conversion the deep panel has always applied for display.
//
// The rebase is allowed ONLY when the two entries prove they are the same company. Revenue and net
// income are stated at company level and are therefore basis-independent: on a year both hold, they
// must agree. If there is no overlapping year, or the figures disagree, or the reporting currencies
// differ, nothing is merged. A wrong `adrShares` would otherwise write a fabricated EPS into the
// very entry everything else now trusts, which is worse than a missing row.
//
// The EPS has to agree as well, once rebased. Income proves the same company, not the same SHARE:
// after Tokio Marine's 15:1 (Oct 2026) Yahoo restated 8766.T per new share while TKOMY stayed per
// old, and a seed would write old-share EPS beside new. EPS_TOLERANCE allows for rounding only.
const SAME_CO_TOLERANCE = 0.005;
const EPS_TOLERANCE = 0.02;
function seedFromReceipt(primary, receipt, adrShares = 1) {
    if (!primary?.years?.length || !receipt?.years?.length) return primary;
    if (primary.currency !== receipt.currency) return primary;
    const byDate = new Map(receipt.years.map(y => [y.date, y]));
    const overlap = primary.years.filter(y => byDate.has(y.date));
    if (!overlap.length) return primary;
    const agrees = (a, b) => a > 0 && b > 0 && Math.abs(a / b - 1) <= SAME_CO_TOLERANCE;
    const epsAgrees = (a, b) => a == null || b == null
        || (Math.sign(a) === Math.sign(b) && Math.abs(a / b - 1) <= EPS_TOLERANCE);
    // Every shared year has to line up, not merely one of them.
    for (const y of overlap) {
        const r = byDate.get(y.date);
        if (!agrees(y.rev, r.rev) || !agrees(y.ni ?? y.nic, r.ni ?? r.nic)) return primary;
        if (!epsAgrees(y.eps, r.eps == null || !(adrShares > 0) ? r.eps : r.eps / adrShares)) return primary;
    }
    const rebase = rows => (rows || []).map(r =>
        r.eps == null || !(adrShares > 0) ? r : { ...r, eps: r.eps / adrShares });
    // Receipt first, home listing second: on any period both hold, the home listing wins outright.
    return mergeEarnings(
        { currency: receipt.currency, years: rebase(receipt.years), quarters: rebase(receipt.quarters) },
        primary);
}

function mergeEarnings(old, fresh) {
    if (!old?.years?.length) return fresh;
    const merged = {
        currency: fresh.currency ?? old.currency,
        years: mergeSeries(old.years, fresh.years),
    };
    // Quarters accrete the same way, but bounded — only the last ~6 are ever shown, and unlike
    // annual history there is no reason to keep a five-year tail of stale quarters.
    const quarters = mergeSeries(old.quarters, fresh.quarters);
    if (quarters?.length) merged.quarters = quarters.slice(-8);
    return merged;
}

// Is this company's NEXT fiscal year overdue? The one we hold ends on a known date, so the next
// ends about a year later — and results follow a fiscal year end by roughly one to three months.
//
// Bounded at both ends on purpose. Before the window there is nothing to ask for; after it, the
// answer is not coming: NW0.DE has been missing FY2025 for months and must not burn a request a
// day forever. Outside the window the periodic sweep is the only thing that touches a ticker.
// A fund (no years at all) is never due — no results will ever arrive.
const REPORT_WINDOW_DAYS = [30, 210];
// A quarter's results land sooner than a year's (~1 month vs ~3), and stop being worth asking
// for after ~3. Same bounded-window shape as the annual check. The floor is 20, not 25, because
// Yahoo had GOOG's Q2 2026 statements 24 days after the quarter end — a 25-day floor sat out the
// one day that mattered, and the recurring multiple is only as current as the newest filed quarter.
const QUARTER_WINDOW_DAYS = [20, 100];

// Is the NEXT quarter overdue for a company that actually reports quarterly? Guarded on real
// cadence: the last two stored quarters must be ~a quarter apart. Semi-annual reporters (most
// HK names — CKA, HK Electric) have ~180-day gaps and must NOT be projected a phantom quarter,
// or they would sit "due" every three months waiting for results that never come.
function nextQuarterOverdue(entry, now) {
    const q = entry?.quarters || [];
    if (q.length < 2) return false;                        // can't tell cadence from one point
    const t = q.map(x => Date.parse(x.date + 'T00:00:00Z'));
    if ((t[t.length - 1] - t[t.length - 2]) / 86400e3 > 100) return false;   // not quarterly
    const last = new Date(t[t.length - 1]);
    const nextEnd = Date.UTC(last.getUTCFullYear(), last.getUTCMonth() + 3, last.getUTCDate());
    const age = (now - nextEnd) / 86400e3;
    return age >= QUARTER_WINDOW_DAYS[0] && age <= QUARTER_WINDOW_DAYS[1];
}

function dueForResults(entry, now) {
    const years = entry?.years || [];
    if (!years.length) return false;
    const last = new Date(years[years.length - 1].date + 'T00:00:00Z');
    const nextEnd = Date.UTC(last.getUTCFullYear() + 1, last.getUTCMonth(), last.getUTCDate());
    const age = (now - nextEnd) / 86400e3;
    if (age >= REPORT_WINDOW_DAYS[0] && age <= REPORT_WINDOW_DAYS[1]) return true;
    return nextQuarterOverdue(entry, now);                 // else: a quarter may be overdue
}

// Which tickers need a fundamentals request this run — per-ticker, not all-or-nothing.
//
// Everything, if the store was written by an older shape, or on the slow sweep. Otherwise only:
//
//  - tickers with NO entry at all — a holding added since the last refresh, or one whose fetch
//    errored and was deliberately not cached. That distinction is the whole point: a transient
//    429 must not be recorded as "this company has no earnings", and retrying it must not drag
//    the other 62 along with it.
//  - tickers actually WAITING ON RESULTS (dueForResults), looked at once a day. Nothing else is
//    asked, because nothing else can have changed: a company whose fiscal year ends in December
//    has nothing new to say in July.
//
// The sweep still exists, at a month rather than a week, because "annual figures never change"
// is not true — Yahoo restates them (ASML's FY2025 EPS moved 26.26 -> 24.71 after publication,
// and the old value was wrong). Nothing else would ever catch that. It is also the backstop for
// anything the due-window logic doesn't anticipate.
const EARNINGS_DUE_RECHECK_DAYS = 1;
function isSweepDue(store, now = Date.now()) {
    return !store.updated
        || store.v !== EARNINGS_V
        || (now - Date.parse(store.updated)) / 86400e3 >= EARNINGS_SWEEP_DAYS;
}
function earningsToFetch(store, tickers, now = Date.now()) {
    if (isSweepDue(store, now)) return tickers;
    return tickers.filter(t => {
        const e = store.eps[t];
        if (!e) return true;
        const recheck = !e.checked || (now - Date.parse(e.checked)) / 86400e3 >= EARNINGS_DUE_RECHECK_DAYS;
        // D142: income on file but EPS in no year is an entry fetched while Yahoo's old EPS name
        // was empty (22 names added from 2 Dec 2026). Asked again on the due-window's cadence until
        // a fetch fills it, rather than waiting for the monthly sweep.
        if (missingEps(e)) return recheck;
        if (!dueForResults(e, now)) return false;
        return recheck;
    });
}
const missingEps = e => (e?.years || []).some(y => Number.isFinite(y.nic) || Number.isFinite(y.ni))
    && !(e?.years || []).some(y => Number.isFinite(y.eps));

// Recurring EPS: the trailing headline EPS scaled by the latest fiscal year's
// normalized/reported ratio — i.e. headline with its one-offs removed, on the SAME trailing
// period as the headline P/E, so the Special P/E differs from the normal one by exactly the
// one-off adjustment and nothing else. Null unless both the year and the quote are cleanly
// positive (a loss-maker has no meaningful multiple either way), and the ratio is sane.
function normEpsFrom(entry, eps) {
    const years = entry?.years || [];
    const y = [...years].reverse().find(x => x.norm > 0 && x.ni > 0);
    if (!y || !(eps > 0)) return null;
    const ratio = y.norm / y.ni;
    if (ratio < 0.2 || ratio > 5) return null;             // guard against a freak year
    return Number((eps * ratio).toPrecision(6));
}

// Trailing EPS summed from the last four quarterly filings — the fallback for names Yahoo hands
// no epsTrailingTwelveMonths (Korean locals: 000660.KS, 005930.KS). Summed only when all four
// quarters carry EPS and span ~a year, and only when the store's reporting currency matches the
// quote's: the store is in reporting currency, so an ADR whose filings are TWD/KRW must never be
// summed against a USD price. Returns null (honest "–") the moment any quarter's EPS is missing.
// What to multiply a per-share figure by to move it from the store's REPORTING currency into the
// quote's. 1 when they already match (the common case, and no rates needed). Null when either rate
// is missing — an unconvertible figure is "–", never a raw number in the wrong money.
//
// This does NOT fix a per-share BASIS mismatch, only a currency one, so it must not be reached for
// on Yahoo's consensus forward EPS: that is quoted per ORDINARY share against an ADR price, which
// no exchange rate can reconcile (Nintendo read 5.5x forward against 28.9x on its own guidance).
// Quarterly EPS in the store is on the same basis as the store's own annuals — ADR-basis for an
// ADR — so summing and converting it is sound where converting the consensus is not.
function epsToQuote(entry, currency, rates) {
    const from = entry?.currency;
    if (!from || from === currency) return 1;
    const a = rateFor(from, rates || {}), b = rateFor(currency, rates || {});
    return a > 0 && b > 0 ? a / b : null;
}

function trailingEpsFromQuarters(entry, currency, rates) {
    if (!entry) return null;
    // The sum happens in the REPORTING currency — every quarter is filed in it, so adding them is
    // always sound — and the result is then converted into the quote's, exactly as troughPe does.
    // Refusing on a currency mismatch (the old rule) confused "cannot add these up" with "cannot
    // compare this to the price": only the second was ever true, and it cost every ADR its summed
    // trailing EPS. Going through rateFor on BOTH sides carries the GBp/pence case for free.
    const fx = epsToQuote(entry, currency, rates);
    if (fx == null) return null;
    const q = (entry.quarters || []).filter(x => x.date).sort((a, b) => a.date.localeCompare(b.date));
    if (q.length < 4) return null;
    const last4 = q.slice(-4);
    const days = (Date.parse(last4[3].date) - Date.parse(last4[0].date)) / 864e5;
    if (days < 250 || days > 290) return null;                 // the four must span ~one year
    if (shareBasisBreak(last4)) return null;                   // per old shares beside new, say

    // Easy path: every quarter carries EPS, just add them up.
    if (last4.every(x => typeof x.eps === 'number'))
        return Number((last4.reduce((a, x) => a + x.eps, 0) * fx).toPrecision(6));

    // A quarter's EPS is missing — Yahoo carries no standalone Q4 EPS for Korean filers (SK
    // Hynix, Samsung): it stores the audited ANNUAL instead. Roll that annual forward instead of
    // summing four quarters:
    //     TTM = annual − {earliest n quarters of that fiscal year} + {n quarters past the annual}
    // The `annual − earliest` part reconstructs the missing quarter implicitly, and every term is
    // a Yahoo-reported EPS — no share-count guessing. Only when all the terms it needs have EPS.
    const years = (entry.years || []).filter(y => y.date).sort((a, b) => a.date.localeCompare(b.date));
    const ann = years[years.length - 1];
    if (!ann || typeof ann.eps !== 'number') return null;
    const post = q.filter(x => x.date > ann.date);             // quarters after the annual
    const n = post.length;
    if (n < 1 || n > 3) return null;                           // a full year past → a newer annual should exist
    if (last4[3].date !== post[n - 1].date) return null;       // the annual must be recent (L is its last post-quarter)
    const lead = q.filter(x => x.date <= ann.date).slice(-4).slice(0, n);  // the n quarters rolling out
    const terms = [ann, ...post, ...lead];
    if (lead.length !== n || !terms.every(x => typeof x.eps === 'number')) return null;
    const ttm = ann.eps + post.reduce((a, x) => a + x.eps, 0) - lead.reduce((a, x) => a + x.eps, 0);
    return Number((ttm * fx).toPrecision(6));
}

// Should the TTM we can sum ourselves REPLACE the one Yahoo reports?
//
// Yahoo's trailing EPS is not always current, and how far behind varies by name: ASML's covers
// the window through Mar 2026 while it reports a most-recent-quarter of 2026-06-28, and Mitsubishi
// Heavy's 69.97 is roughly its FY2025 figure — over a year old — against 118.62 for the four
// quarters actually on file. So `mrq` cannot be used to judge freshness; it answers a different
// question. Nor is "ours is newer, use ours" safe on its own: our own arithmetic has to be shown
// right first, or a bad quarter silently rewrites a headline P/E.
//
// Replaced only on EVIDENCE, by either of two independent routes — each earned by a real ticker:
//
//   A. Our quarters RECONCILE. Four consecutive stored quarters tile a filed fiscal year and their
//      EPS sums to that year's filed EPS. Mitsubishi Heavy: 20.31 + 13.89 + 28.60 + 36.05 = 98.85
//      against a filed 98.84. That validates the series against the company's own audited annual
//      without consulting Yahoo's TTM at all, which matters precisely when Yahoo's is the thing
//      that's wrong.
//   B. Yahoo is ONE WINDOW BEHIND. Its figure matches the sum of the PREVIOUS four quarters. That
//      identifies its number as last quarter's TTM rather than something we don't understand —
//      the distinction that keeps route B away from 7011.T, whose 69.97 matches neither window.
//
// Neither passes -> Yahoo's number stands. An unexplained disagreement is not ours to resolve by
// picking the number we happen to have computed.
const TTM_RECONCILE_TOL = 0.02;   // filed annual vs our four quarters
const TTM_WINDOW_TOL = 0.05;      // Yahoo vs our previous-four sum
// And it must actually CHANGE something. Route A validates our series against the filed annual,
// which most US names pass — without this floor GOOG's 19.94 would be rewritten to 19.91 and
// twenty others likewise, swapping Yahoo's arithmetic for ours across the book to no benefit and
// leaving an "eps replaced" marker on names where nothing was ever wrong.
const TTM_MATERIAL = 0.01;
// Are OUR quarters current, or has the company reported since our newest one? Same measure as
// signals.js epsStale: next results, less one reporting period, is roughly the last period we
// should already hold. An implausible implied lag means we are behind.
const MAX_PLAUSIBLE_LAG_DAYS = 75;
function windowCurrent(entry, nextResults) {
    const q = (entry?.quarters || []).map(x => x.date).filter(Boolean).sort();
    if (!nextResults || q.length < 2) return true;      // no way to tell — do not block on it
    const gaps = q.slice(1).map((d, i) => (Date.parse(d) - Date.parse(q[i])) / 864e5);
    const period = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (!(period > 30)) return true;
    return (Date.parse(nextResults) - Date.parse(q[q.length - 1])) / 864e5 - period <= MAX_PLAUSIBLE_LAG_DAYS;
}

function preferSummedTtm(entry, yahooEps, currency, rates, nextResults = null) {
    if (!(yahooEps > 0)) return null;                  // a loss-maker's multiple is meaningless either way
    const fx = epsToQuote(entry, currency, rates);
    if (fx == null) return null;
    const q = (entry?.quarters || []).filter(x => x.date && typeof x.eps === 'number')
        .sort((a, b) => a.date.localeCompare(b.date));
    if (q.length < 5) return null;                     // need a previous window to compare against
    const span = a => (Date.parse(a[3].date) - Date.parse(a[0].date)) / 864e5;
    const last4 = q.slice(-4), prev4 = q.slice(-5, -1);
    if (span(last4) < 250 || span(last4) > 290) return null;
    const sum = a => a.reduce((t, x) => t + x.eps, 0);
    const s4 = sum(last4) * fx, p4 = sum(prev4) * fx;
    if (!(s4 > 0)) return null;

    const ourWindowCurrent = windowCurrent(entry, nextResults);

    // A: does any four-quarter run tile a filed year and match its EPS?
    const years = (entry.years || []).filter(y => typeof y.eps === 'number');
    let reconciled = false;
    for (let i = 0; i + 4 <= q.length; i++) {
        const run = q.slice(i, i + 4);
        if (span(run) < 250 || span(run) > 290) continue;
        const y = years.find(v => v.date === run[3].date);
        if (y && Math.abs(sum(run) - y.eps) <= Math.abs(y.eps) * TTM_RECONCILE_TOL) { reconciled = true; break; }
    }
    // B: is Yahoo's figure the PREVIOUS window rather than this one?
    const behind = Math.abs(yahooEps - p4) <= Math.abs(p4) * TTM_WINDOW_TOL
        && Math.abs(yahooEps - p4) < Math.abs(yahooEps - s4);
    // A on its own is NOT evidence that Yahoo is stale. It only says our quarters tie to a filed
    // year — that they are trustworthy, not that they are newer. Treating it as sufficient
    // replaced Yahoo's freshly reported NVDA figure of 7.91 with 6.53 summed from quarters ending
    // 30 April, three months before the company had reported again. Same for HKXCY and 0388.HK.
    // Sixteen replacements, eleven of them on A alone, three demonstrably backwards.
    //
    // So an A-only replacement now also has to show our own quarters are current: `ourWindowStale`
    // asks whether the newest filed quarter is a period behind the company's own reporting, using
    // the next results date it has published. Route B still stands alone — matching the previous
    // window IS the evidence, and needs no corroboration.
    if (!behind && !(reconciled && ourWindowCurrent)) return null;
    if (Math.abs(s4 - yahooEps) <= yahooEps * TTM_MATERIAL) return null;
    return Number(s4.toPrecision(6));
}

// Recurring EPS over the last four FILED quarters, summed outright. Preferred over normEpsFrom's
// annual proxy because that one mixes windows: it applies the latest fiscal YEAR's normalized
// ratio to the reported TTM EPS, and the two rarely cover the same quarters. GOOG showed the cost
// — FY2025's comparatively clean ratio against a TTM window carrying a $6.26/share equity gain
// priced it at 18.9x when the recurring multiple was ~31x.
//
// Summed in the reporting currency and converted into the quote's (see epsToQuote), so an ADR
// filing in JPY against a USD price gets a real figure instead of falling back to the proxy. Null
// unless all four quarters carry the inputs, span ~a year, and both FX rates are known.
function recurringTtmFrom(entry, currency, rates) {
    if (!entry) return null;
    const fx = epsToQuote(entry, currency, rates);
    if (fx == null) return null;
    const q = (entry.quarters || []).filter(x => x.date && x.rev != null)
        .sort((a, b) => a.date.localeCompare(b.date));
    if (q.length < 4) return null;
    const last4 = q.slice(-4);
    const days = (Date.parse(last4[3].date) - Date.parse(last4[0].date)) / 864e5;
    if (days < 250 || days > 290) return null;
    if (shareBasisBreak(last4)) return null;   // the page's TTM row refuses the same four
    const rec = last4.map(x => x.norm != null && x.ni && x.eps != null ? x.norm * x.eps / x.ni : null);
    if (rec.some(v => v == null)) return null;
    const sum = rec.reduce((a, v) => a + v, 0) * fx;
    return sum > 0 ? Number(sum.toPrecision(6)) : null;   // a loss has no meaningful multiple
}

// The trailing recurring EPS with the CURRENT fiscal year's one-offs taken out.
//
// `adjustedYears()` can only subtract from a filed ANNUAL row, so an adjustment in a year that has
// not been filed yet matches nothing and does nothing — which is the window where a one-off is
// freshest and most likely to fool the screen. On 12 Sep two of the four stored adjustments were
// inert for exactly this reason (MWA fiscal 2026, Novo 2026), while both sat inside the trailing
// four quarters that produce the headline recurring multiple.
//
// Why the current year specifically is safe to apply to the TTM: an unfiled fiscal year has at
// most four filed quarters, so every one of them is inside the last four. A one-off recorded
// against it is therefore inside the TTM window by construction. An adjustment on a FILED year is
// left alone here — adjustedYears already has it, and applying both would count it twice.
//
// Never replaces normEps, exactly as peLowOwn never replaces peLowRecurring: filed and vendor
// figures stay as they are and this sits beside them, so a proposal has to say which it quotes.
function ownTtmEps(entry, adjustments, normEps, currency, rates) {
    if (!(normEps > 0) || !entry || !Array.isArray(adjustments) || !adjustments.length) return null;
    const years = (entry.years || []).filter(y => y.date).sort((a, b) => a.date.localeCompare(b.date));
    if (!years.length) return null;
    const lastFiled = years[years.length - 1];
    const fx = epsToQuote(entry, currency, rates);
    if (fx == null) return null;
    // Implied shares from the filer's own figures, the same trick adjustedYears uses in reverse.
    const shares = lastFiled.ni != null && lastFiled.eps > 0 ? lastFiled.ni / lastFiled.eps : null;
    let perShare = 0, applied = 0;
    for (const a of adjustments) {
        if (!canApplyAdjustment(a) || !a.fy || a.fy <= lastFiled.date) continue; // filed years belong to adjustedYears
        if (Number.isFinite(a.amountPerShare)) { perShare += a.amountPerShare; applied++; continue; }
        if (Number.isFinite(a.amount) && shares) { perShare += a.amount / shares; applied++; }
    }
    if (!applied || !(perShare > 0)) return null;
    const own = normEps - perShare * fx;
    return own > 0 ? Number(own.toPrecision(6)) : null;   // nothing left to value on
}

// The quarter the filed recurring sum runs through — surfaced so the page can name the window.
// Direct, source-backed adjusted EPS beats trying to reverse-engineer it from a gross one-off.
// Four consecutive company-reported quarters make one comparable TTM denominator. A missing
// quarter, source or basis returns nothing: a partial hand-built series must never look complete.
// Twelve contiguous months of issuer-stated adjusted EPS, converted into the quote's currency.
//
// Periods are quarters by default; `months: 6` marks a half-year, and a quarter an issuer never
// states on its own (Q3 = nine months less H1) is allowed with a `derived` note saying so. D70:
// the 14 Sep AZN.L deep dive found H1 Core EPS, could only store quarters, and parked it in fields
// nothing read — and every half-year reporter (most of London and Europe) could never qualify.
//
// Currency: the record's `ccy` is the issuer's; the TTM is converted into the quote's through the
// same rateFor route as ADR earnings, so pence works. The periods stay in the issuer's currency,
// because the financials table they sit beside is in the reporting currency. Without this, AZN's
// USD Core EPS against a GBp price reads about 135 times too cheap.
function researchTtm(record, quoteCcy, rates) {
    if (!record?.basis || !Array.isArray(record.quarters)) return null;
    const ps = record.quarters
        .filter(q => q?.end && Number.isFinite(q.eps) && q.source && Number.isFinite(Date.parse(q.end)))
        .map(q => ({ ...q, months: q.months === 6 ? 6 : 3 }))
        .sort((a, b) => b.end.localeCompare(a.end));
    if (!ps.length) return null;
    const monthsBefore = (iso, m) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - m); return d.getTime(); };
    // Newest period first, then any chain of periods each ending where the later one began, until
    // exactly twelve months. Small search: a record holds a handful of periods, and an overlapping
    // quarter and half-year ending the same day are both legitimate starting points.
    const chain = (from, months, used) => {
        if (months === 12) return used;
        if (months > 12) return null;
        const start = monthsBefore(from.end, from.months);
        for (const p of ps) {
            if (used.includes(p) || Math.abs(Date.parse(p.end) - start) > 20 * 864e5) continue;
            const c = chain(p, months + p.months, [...used, p]);
            if (c) return c;
        }
        return null;
    };
    const newestEnd = ps[0].end;
    let got = null;
    for (const p of ps.filter(x => x.end === newestEnd)) if ((got = chain(p, p.months, [p]))) break;
    if (!got) return null;
    const fx = epsToQuote({ currency: record.ccy }, quoteCcy, rates);
    if (fx == null) return null;
    const eps = got.reduce((sum, q) => sum + q.eps, 0) * fx;
    if (!(eps > 0)) return null;
    return {
        eps: Number(eps.toPrecision(6)), basis: record.basis, through: newestEnd,
        note: record.note || '', ccy: record.ccy || quoteCcy,
        periods: got.slice().reverse().map(q => ({ end: q.end, eps: q.eps, months: q.months, source: q.source,
            ...(q.derived ? { derived: q.derived } : {}) })),
        annual: (record.annual || []).filter(y => y?.end && Number.isFinite(y.eps) && y.source),
    };
}

const lastQuarterDate = entry => {
    const q = (entry?.quarters || []).filter(x => x.date && x.rev != null).map(x => x.date).sort();
    return q.length ? q[q.length - 1] : null;
};

// A checked manual override wins. Otherwise fresh Yahoo EPS is scaled into the quote's unit.
// A carried-forward value is
// ALREADY in quote units (it was scaled when written), so scaling it again would multiply
// a pence ticker by 100 a second time.
function resolveEps(manual, fresh, carried, currency) {
    if (typeof manual === 'number') return manual;
    if (typeof fresh === 'number') return epsInQuoteUnits(fresh, currency);
    return typeof carried === 'number' ? carried : undefined;
}

// The other form of the override, `{ value, currency, basis, source }`: the figure as the company
// files it, per receipt, in its own currency. A plain number in the quote's currency is a figure
// converted once at that day's rate, and its P/E then drifts with the exchange rate (TKOMY's yen
// override would move with JPY/USD). This converts at each run's rate instead. Null when the entry
// is malformed or a rate is missing: the caller shows "–" rather than the Yahoo figure it replaces.
function filedEpsInQuote(f, currency, rates) {
    if (typeof f?.value !== 'number' || !f.currency) return null;
    const fx = epsToQuote({ currency: f.currency }, currency, rates);
    return fx == null ? null : Number((f.value * fx).toPrecision(6));
}

// USD per unit of a currency, from the pair quoted the precise way round. Yahoo quotes a pair to
// four decimal places, so a currency worth a fraction of a dollar lost most of its digits:
// KRWUSD=X read 0.0008 against 1 / 1,325.4 = 0.000754, which valued every Korean holding 6% high
// (SK hynix in the book, 25 Oct 2026); IDR read 0.0001, 80% high; JPY 0.36%. Found by the Deep
// dive's second reader. The direct quote is kept where it is 1 or more (EUR, GBP, CHF: four
// decimals there are five significant figures); otherwise the dollar-first pair is inverted. The
// two must agree within the direct quote's rounding, or a wrong symbol or a stale quote is being
// read and nothing is written.
function fxRate(direct, inverse) {
    if (direct >= 1 || inverse == null) {
        if (!(direct > 0)) throw new Error(`no usable rate (direct ${direct})`);
        return direct;
    }
    if (!(inverse > 0)) throw new Error(`no usable inverse rate (${inverse})`);
    const rate = 1 / inverse;
    if (direct > 0 && Math.abs(rate - direct) > 0.00005 + rate * 0.01) {
        throw new Error(`the pair disagrees with its inverse: ${direct} against 1 / ${inverse} = ${rate}`);
    }
    return Number(rate.toPrecision(8));
}

// GBp (pence) is GBP/100. Everything else needs a real FX rate.
function rateFor(code, rates) {
    if (code === 'GBp' || code === 'Gbpence') return rates.GBP / 100;
    return rates[code];
}

const isoDay = ts => new Date(ts * 1000).toISOString().slice(0, 10);

// fx-history.json: each currency's daily close in USD per unit, the convention of prices.json
// `rates`, kept forever (D133). The pot's cash needs the rate on each trade's date: both of Leo's
// brokers hold pounds, so a dollar trade spent pounds at that day's rate, and converting it again
// at today's rate moved the cash with the exchange rate. The closes come with the rate fetch this
// bot already makes, which asks for a year of daily bars and used to keep only the last price.
const FX_HISTORY = 'fx-history.json';

// A currency's daily bar is stamped at London midnight, so in British Summer Time it carries the
// previous day's UTC date: the 10 Sep 2026 bar is 2026-09-09T23:00Z. Read by isoDay, every summer
// trade would take the next day's rate. Noon of the stamped day is the right date at any offset
// under twelve hours.
const fxDay = ts => isoDay(ts + 12 * 3600);

function readFxHistory() {
    try { return JSON.parse(fs.readFileSync(FX_HISTORY, 'utf8')).usdPer || {}; } catch { return {}; }
}

// Merges one fetch's closes into the store. Finished days only: today's bar moves until the day
// ends, and a file that changed on every run would put a new copy in git every 15 minutes. A day
// already stored is overwritten, so a close Yahoo corrects is corrected here too.
function mergeFxHistory(store, ccy, series, invert, today = new Date().toISOString().slice(0, 10)) {
    const days = store[ccy] || (store[ccy] = {});
    (series?.timestamps || []).forEach((ts, i) => {
        const close = series.closes[i], day = fxDay(ts);
        if (!(close > 0) || day >= today) return;
        days[day] = Number((invert ? 1 / close : close).toPrecision(8));
    });
    return store;
}

// Sorted, so a day's new close is a one-line diff. Written only when something changed.
function writeFxHistory(store) {
    const sorted = Object.fromEntries(Object.keys(store).sort().map(c =>
        [c, Object.fromEntries(Object.keys(store[c]).sort().map(d => [d, store[c][d]]))]));
    const text = JSON.stringify({
        note: 'Daily closes of each currency in USD per unit, the day as dated in London. Written by '
            + 'fetch-prices.js and kept forever; pot/positions.js converts each pot trade at its own date.',
        usdPer: sorted,
    }, null, 1) + '\n';
    let before = null;
    try { before = fs.readFileSync(FX_HISTORY, 'utf8'); } catch { /* first run */ }
    if (text === before) return;
    fs.writeFileSync(FX_HISTORY, text);
    console.log(`wrote ${FX_HISTORY} (${Object.keys(sorted).length} currencies, through ${
        Object.values(sorted).flatMap(d => Object.keys(d)).sort().pop() || 'nothing'})`);
}

// Per-ticker native closes aligned to one shared calendar (exchanges differ).
// Leading days before a ticker's first close are null; interior gaps (holidays,
// half-days) forward-fill. This is the "honest" matrix used to chart a single stock;
// the NAV sum below seeds the leading nulls so a late listing doesn't fake a ramp.
function alignedCloses(tickers, quotes) {
    const days = [...new Set(
        tickers.flatMap(t => quotes[t]?.series.timestamps.map(isoDay) ?? [])
    )].sort();
    const lastDay = days[days.length - 1];

    const closes = {};
    for (const t of tickers) {
        const { timestamps, closes: cs } = quotes[t].series;
        const byDay = new Map();
        timestamps.forEach((ts, i) => { if (cs[i] != null) byDay.set(isoDay(ts), cs[i]); });
        const arr = [];
        let last = null, seen = false;
        for (const day of days) {
            if (byDay.has(day)) { last = byDay.get(day); seen = true; }
            arr.push(seen ? last : null);
        }
        // Yahoo leaves TODAY's daily bar null for markets that closed hours ago — every Japanese,
        // Korean and Hong Kong listing here, 23 of 79 tickers on a normal afternoon, while US
        // names get theirs. `days` is the union across all tickers, so those nulls are interior as
        // far as this loop is concerned and the forward-fill above stamps YESTERDAY'S CLOSE with
        // today's date. That is not a gap being bridged, it is a wrong number: on 19 Aug 2026 SK
        // Hynix fell 9.75% to 1,500,000 and the daily series still read 1,662,000, so 7D through
        // 1Y showed a price the stock had not traded at since the previous session — while 1D (the
        // intraday feed), 2Y/5Y/ALL (the weekly series, whose in-progress bar does update) and the
        // table all had the right one. One instrument, four different answers.
        //
        // The fix is not to guess: regularMarketPrice IS that session's close, and it is already
        // what the table, the valuation and the 1D column are built on. Using it here makes the
        // daily series agree with them instead of contradicting them.
        //
        // Only the FINAL day, and only when the ticker has no real bar of its own for it. Interior
        // forward-fill stays exactly as it was — a holiday is a genuine gap and carrying the last
        // close across it is right. A market that is simply shut today is unaffected either way,
        // because then regularMarketPrice IS the previous close.
        //
        // Inert for the weekly series: fetchWeekly returns {currency, series} with no price, so
        // the typeof guard skips it — and it needs no help, its current-week bar tracks live.
        if (seen && lastDay !== undefined && !byDay.has(lastDay)
            && typeof quotes[t].price === 'number') {
            arr[arr.length - 1] = quotes[t].price;
        }
        closes[t] = arr;
    }
    return { days, closes };
}

// What the portfolio was ACTUALLY worth on each day: the Tradelog replayed against the price
// history, so the line starts at the first purchase and steps up as money goes in.
//
// This used to hold TODAY's share count constant across all history, which answered "what would
// this basket have been worth back then" rather than "what did I own". The old comment said to
// replay the Tradelog only once the proxy started misleading — it did: on 2019-12-20 it valued
// the S&P group at nearly ten times the real figure, because it back-projected VUSA.L
// shares that were not bought until 2025. A chart of asset value has to be asset value.
//
// cohortMV does the replay (and holds price flat across data gaps, which is what the old seed
// was for). Still today's FX for every past day — see AGENTS.md invariant 2.
function navHistory(holdings, quotes, rates) {
    const tickers = [...new Set(holdings.map(h => h.yahoo))];
    const { days, closes } = alignedCloses(tickers, quotes);
    const { mv } = cohortMV(days, holdings.map(h => ({
        yahoo: h.yahoo, trades: h.trades || [], quoteCurrency: quotes[h.yahoo].currency,
    })), closes, rates);
    return { days, values: mv.map(v => v == null ? null : Math.round(v)) };
}

const sleep = () => new Promise(r => setTimeout(r, 300)); // ponytail: fixed delay; backoff if Yahoo starts 429ing

// Chart benchmarks: Yahoo symbol -> display name. Rebased to % on the client.
const BENCHMARKS = { '^GSPC': 'S&P 500', '^HSI': 'HSI' };
// Each benchmark's total-return stand-in: a fund tracking it, with its distributions net of the
// same withholding a holder of the index's shares would suffer (VOO 15%, the Tracker Fund 0%). A
// price index against a portfolio counted with income would hand the portfolio the index's own
// yield every year. Yahoo has the S&P 500 total-return index but no Hang Seng one, and the funds
// put both on the same footing: net, not gross. Fetched like a benchmark when not held.
const BENCH_INCOME = { '^GSPC': 'VOO', '^HSI': '2800.HK' };

// Macro state, for the Macro view and for the Sweep to be handed rather than have to fetch.
// All of these come off the same free chart endpoint the rest of the file uses — no crumb, no key
// — so the cost of carrying them is one request each per run.
//
// Machines for macro STATE, the LLM for macro INTERPRETATION. An agent asked "what is the regime?"
// should be given these numbers, not spend a third of its session looking them up and possibly
// getting them wrong. `^VIX` is also a watchlist line: its macro row reuses that quote, so it is
// fetched once, and the standing order still reads it from quotes.
// The same period keys `movements()` produces, spelled out here rather than imported: this file
// does not load portfolio.js, and a macro row only needs the moves, not the whole quote shape.
// Fed policy path — what the CME FedWatch tool shows, from the instrument FedWatch is built on:
// 30-day Fed Funds futures. Each contract settles to the AVERAGE effective fed funds rate over
// its delivery month, so `100 - price` is the market-implied policy rate for that month, and the
// strip of consecutive months IS the priced path. Same free chart endpoint as everything else
// here — no crumb, no key — one request per contract.
//
// Why the futures and not CPI: inflation is an INPUT the Fed weighs and the market has already
// digested by the time it prints; this is the market's OUTPUT, the rate itself, updated tick by
// tick. It answers "where is policy going" directly instead of by inference.
const FED_CODES = 'FGHJKMNQUVXZ';        // CME delivery-month codes, Jan..Dec
const FED_MONTHS = 9;                    // ~4 FOMC meetings out; past a year the contracts go too thin to read

// ponytail: the front month is the "now" anchor. It is a monthly AVERAGE, so in a month that
// holds an FOMC meeting it already blends the old and new rate and sits a few bp off the standing
// target. Good to ~10bp — well inside a 25bp step. Anchor on the published EFFR (a second,
// keyed source) only if that ever matters.
async function fetchFedPath(now = new Date(), months = FED_MONTHS) {
    const path = [];
    for (let i = 0; i < months; i++) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
        const sym = `ZQ${FED_CODES[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(2)}.CBT`;
        try {
            const res = await fetch(
                `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=1mo&interval=1d`,
                { headers: { 'User-Agent': UA } });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const m = (await res.json()).chart?.result?.[0]?.meta;
            if (!(m?.regularMarketPrice > 0)) throw new Error('no price');
            // chartPreviousClose over a 1mo range is the close a month back — the same contract
            // then, so the difference is purely a change of VIEW, not a roll to a nearer month.
            const rate = 100 - m.regularMarketPrice;
            const was = m.chartPreviousClose > 0 ? 100 - m.chartPreviousClose : null;
            path.push({
                month: d.toISOString().slice(0, 7), sym,
                rate: Math.round(rate * 1e3) / 1e3,
                chg1m: was == null ? null : Math.round((rate - was) * 1e3) / 1e3,
            });
        } catch (e) {
            console.error(`skip fed ${sym}: ${e.message}`);
        }
        await sleep();
    }
    return path;
}

// The two readings a rate strip is actually read for: where the market thinks policy ENDS UP
// (far month vs the anchor), and which way that view MOVED over the past month — the trend, which
// is the part a single FedWatch snapshot does not show you. Both in basis points, because policy
// comes in 25bp steps and nobody reads 0.0051. Pure, so it is selftested without a network call.
function fedSummary(path) {
    if (!path || path.length < 2) return null;
    const spot = path[0], far = path[path.length - 1];
    const bp = Math.round((far.rate - spot.rate) * 100);
    return {
        spot: spot.rate, through: far.month, rate: far.rate, bp,
        moves: Math.round(bp / 25 * 10) / 10,               // 25bp steps, one decimal: "+2.1 hikes priced"
        driftBp: far.chg1m == null ? null : Math.round(far.chg1m * 100),
    };
}

// Inflation, from FRED's public CSV download — the same file the fred.stlouisfed.org charts
// offer. No key, no registration: `fredgraph.csv?id=<series>` is a plain GET, and
// `transformation=pc1` returns the year-over-year percent change, so the 12-month rate is read
// off the source rather than recomputed here from an index level.
//
// This is the one place the file leaves Yahoo, and it is a considered exception: Yahoo carries no
// CPI series at all, and the keyless alternatives do not survive a 15-minute cron (BLS v1 caps at
// 25 calls/day per IP, v2 needs a key). Three requests per run against a static CSV, next to the
// ~200 Yahoo calls already here.
//
// Every row carries the month it describes. A print is 4-7 weeks behind the day you read it and
// the market has already traded it, so putting a lagging series beside a live rate curve is only
// honest if the lag is on the face of the table rather than in a footnote.
const FRED = 'https://fred.stlouisfed.org/graph/fredgraph.csv';
// Every series here is a monthly print carrying a YEAR-OVER-YEAR rate: `transformation=pc1`
// returns the change on the same month a year earlier, which is the figure BLS and the BEA put
// in the release. The change between consecutive prints is therefore a change in that ANNUAL
// rate, not a monthly inflation rate — the page labels it as such, because conflating the two is
// the classic way to misread this table.
const INFLATION = [
    { id: 'CPIAUCNS', name: 'CPI headline',
      note: 'All items, NSA — the 12-month rate BLS prints in the release.' },
    { id: 'CPILFENS', name: 'CPI core',
      note: 'Less food and energy — the trend the Fed watches through the noise.' },
    { id: 'PCEPILFE', name: 'PCE core',
      note: "The Fed's own target measure. 2% is the target, not 2% CPI." },
];

// FRED leads with a header row and writes a missing observation as ".". Oldest first.
async function fetchFred(id, from = '2023-01-01') {
    const url = `${FRED}?id=${id}&transformation=pc1&cosd=${from}`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const out = [];
    for (const line of (await res.text()).trim().split('\n').slice(1)) {
        const [date, raw] = line.split(',');
        const v = Number(raw);
        if (!date || !raw || raw.trim() === '.' || !Number.isFinite(v)) continue;
        out.push({ date: date.trim(), value: v });
    }
    if (!out.length) throw new Error('no observations');
    return out;
}

// Latest print plus the move onto it. Pure, so it is selftested without a network call.
//
// `value` is the year-over-year rate for the month named in `asOf`. `chg` is that rate against
// the PREVIOUS PRINT — "3.36 from 3.53", the way a release is read — so it is a month-over-month
// change in an annual rate, and never a monthly inflation rate itself.
function inflationPoint(meta, obs) {
    if (!obs || !obs.length) return null;
    const last = obs[obs.length - 1], base = obs[obs.length - 2];
    const r2 = v => Math.round(v * 100) / 100;
    return {
        id: meta.id, name: meta.name, note: meta.note,
        asOf: last.date, value: r2(last.value),
        prev: base ? r2(base.value) : null,
        prevAsOf: base ? base.date : null,
        chg: base ? r2(last.value - base.value) : null,
    };
}

const MACRO_PERIODS = ['1d', '7d', '1m', '3m', '6m', '1y', 'ytd'];
const MACRO = {
    '^GSPC':    { name: 'S&P 500',      group: 'Equity' },
    '^IXIC':    { name: 'Nasdaq',       group: 'Equity' },
    '^HSI':     { name: 'Hang Seng',    group: 'Equity' },
    '^N225':    { name: 'Nikkei 225',   group: 'Equity' },
    '^FTSE':    { name: 'FTSE 100',     group: 'Equity' },
    '^STOXX50E':{ name: 'Euro Stoxx 50', group: 'Equity' },
    '^TNX':     { name: 'US 10y yield', group: 'Rates', unit: '%' },
    '^FVX':     { name: 'US 5y yield',  group: 'Rates', unit: '%' },
    'DX-Y.NYB': { name: 'Dollar index', group: 'Currency' },
    'GBPUSD=X': { name: 'GBP/USD',      group: 'Currency' },
    'EURUSD=X': { name: 'EUR/USD',      group: 'Currency' },
    'USDJPY=X': { name: 'USD/JPY',      group: 'Currency' },
    'GC=F':     { name: 'Gold',         group: 'Commodity' },
    'CL=F':     { name: 'Crude (WTI)',  group: 'Commodity' },
    'BTC-USD':  { name: 'Bitcoin',      group: 'Commodity' },
    // Its own group: in Equity, signals.js macroNotes would restate its move "to a sterling
    // holder", and nobody holds the VIX.
    '^VIX':     { name: 'S&P 500 volatility', group: 'Volatility' },
};

async function main() {
    // Held + watched. navHistory() below deliberately re-derives its own holdings-only list:
    // a watched stock must never leak into the NAV series.
    const tickers = [...new Set([...holdings.map(h => h.yahoo), ...watchlist.map(w => w.yahoo)])];
    // A depositary receipt is not where a company files. `primary` (meta.json / watchlist.json)
    // names the home listing that is the single source of truth for that company's fundamentals
    // and its results date — 7974.T for both Nintendo lines, 9983.T for the Uniqlo HK receipt.
    //
    // These are fetched for FUNDAMENTALS AND THE QUOTE'S CALENDAR FIELDS ONLY. They deliberately
    // never reach fetchTicker, history.json or the NAV: you do not own 2330.TW, and a price series
    // for a listing you do not hold would be a position the portfolio never had.
    const primaryOf = Object.fromEntries([...holdings, ...watchlist]
        .filter(x => x.primary && x.primary !== x.yahoo).map(x => [x.yahoo, x.primary]));
    const primaries = [...new Set(Object.values(primaryOf))].filter(p => !tickers.includes(p));
    // What the fundamentals and the batch quote call cover: everything tracked, plus the home
    // listings behind the receipts. Prices and history stay on `tickers` alone.
    const fundTickers = [...tickers, ...primaries];
    const quotes = {};
    const failed = [];
    // Gilts, priced from the London order book by ISIN rather than from Yahoo (fetchGilt). A failed
    // fetch keeps the last price and, above all, the stored closes: dropping the quote for one run
    // would drop its history. A holding published before `isin` was (T31, with only its exchange
    // code) is found by the ISIN its last quote carries.
    const prevLse = previousQuotes();
    const lseOf = Object.fromEntries([...holdings, ...watchlist]
        .map(x => [x.yahoo, x.isin || (x.lse && prevLse[x.yahoo]?.bond?.isin)]).filter(([, isin]) => isin));
    let giltBack = {};
    try { giltBack = JSON.parse(fs.readFileSync('gilt-history.json', 'utf8')); } catch { /* no backfill: the mids alone */ }
    const prevGilt = byIsin(prevLse, lseOf, q => q?.bond?.isin);
    giltBack = byIsin(giltBack, lseOf, g => g?.isin);

    for (const t of tickers) {
        try {
            quotes[t] = lseOf[t] ? await fetchGilt(lseOf[t], prevGilt[t]?.lseCloses, giltBack[t]) : await fetchTicker(t);
            console.log(`ok   ${t} ${quotes[t].price} ${quotes[t].currency}`);
        } catch (e) {
            if (lseOf[t] && prevGilt[t]?.lseCloses) {
                quotes[t] = { ...prevGilt[t], '1d': null, ...giltSeries(prevGilt[t].lseCloses, giltBack[t], prevGilt[t].price, Date.now()) };
                console.error(`stale ${t}: ${e.message} — kept the last London price and its closes`);
                continue;
            }
            failed.push(t);
            console.error(`FAIL ${t}: ${e.message}`);
        }
        await sleep();
    }
    // Refuse to publish a gutted file — better to keep yesterday's prices than show a broken page.
    if (Object.keys(quotes).length < tickers.length * 0.8) {
        throw new Error(`only ${Object.keys(quotes).length}/${tickers.length} tickers fetched; not writing`);
    }

    // Trailing EPS for the PE columns — best-effort; see getCrumb's comment. Never blocks
    // the price write, and never throws past this point. Anything Yahoo doesn't hand us
    // (blocked handshake, or a symbol it has no EPS for) falls back to the last run's value.
    const carried = previousEps();
    const manualEps = Object.fromEntries([...holdings, ...watchlist]
        .filter(x => typeof x.eps === 'number').map(x => [x.yahoo, x.eps]));
    // Overrides in the company's own currency wait for this run's rates (filedEpsInQuote).
    const filedEps = Object.fromEntries([...holdings, ...watchlist]
        .filter(x => x.eps && typeof x.eps === 'object').map(x => [x.yahoo, x.eps]));
    let fresh = {}, earningsDates = {}, quoteTypes = {}, sessions = {}, freshFwd = {}, shareCount = {};
    let auth = null;                 // reused by the trough-multiple step, after weekly history
    try {
        auth = await getCrumb();
        ({ eps: fresh, earnings: earningsDates, types: quoteTypes, session: sessions, epsFwd: freshFwd, shares: shareCount }
            = await fetchEps(fundTickers, auth));
    } catch (e) {
        console.error(`skip eps: ${e.message} — falling back to the previous run's EPS`);
    }
    // Instruments with no fundamentals to fetch, ever: ETFs, indices, crypto trusts. Yahoo's
    // quoteType (free, from the batch call above) settles it. Only a KNOWN non-equity is skipped
    // — an unknown type (Yahoo omitted it, or the handshake failed) falls through to normal
    // handling, so a real company is never silently denied its earnings. This is what keeps the
    // 14 funds/indices out of the annual-EPS sweep and the ETF payers out of the ex-div lookups.
    for (const t of Object.keys(lseOf)) quoteTypes[t] = 'BOND';    // Yahoo has no type for what it does not list
    const nonEquity = new Set(fundTickers.filter(t => quoteTypes[t] && quoteTypes[t] !== 'EQUITY'));
    // Optional by design: the file is written by a separate, much slower job and the price run must
    // work identically without it (a fresh clone, or the day the HKEXnews shape changes).
    const hkBoard = (() => {
        try { return JSON.parse(fs.readFileSync('hk-board.json', 'utf8')).results || {}; }
        catch { return {}; }
    })();
    const todayISO = new Date().toISOString().slice(0, 10);
    let live = 0, stale = 0, viaPrimary = 0, viaFiling = 0;
    const splitsOf = {};
    for (const t of tickers) {
        if (!quotes[t]) continue;
        // Not carried forward like EPS: a stale results date is worse than none, and this one
        // is cheap to refetch (it comes with the EPS request every run anyway).
        //
        // The home listing wins where one is declared. Yahoo's calendar is per-listing and the two
        // sides genuinely disagree: it has no date at all for the Capcom and Uniqlo receipts while
        // 9697.T and 9983.T both carry one (9983.T's confirmed). Falling back to the receipt's own
        // date keeps a name that only the receipt has.
        const src = primaryOf[t];
        if (src && earningsDates[src]) { quotes[t].earnings = earningsDates[src]; viaPrimary++; }
        else if (earningsDates[t]) quotes[t].earnings = earningsDates[t];
        // Highest authority of all: a date the company has FILED with its exchange. Yahoo publishes
        // no forward date for most of Hong Kong, and where it does this one is a Rule 13.43
        // announcement rather than a projection. Written by fetch-hk-board.js (npm run hkboard) on
        // its own slow schedule; this only ever READS the file, so the price loop never touches
        // HKEXnews. Carries the filing's URL so the page can link what it is asserting.
        const filed = hkBoard[t] || (src ? hkBoard[src] : null);
        if (filed && filed.date >= todayISO) {
            quotes[t].earnings = { date: filed.date, notice: filed.notice };
            viaFiling++;
        }
        // Recorded so the page can attribute the figure rather than implying the receipt filed it.
        if (src) quotes[t].primary = src;
        // ETF / INDEX / MUTUALFUND / CRYPTOCURRENCY, recorded so the page can tell a fund from a
        // company without loading earnings.json. Yahoo hands an ETF an `eps` (VOO, IAU and EWJ all
        // carry one), so the quote alone cannot otherwise make that call. Only the non-equities
        // are written — EQUITY is the default and 61 of 75 tickers would just repeat it.
        if (nonEquity.has(t)) quotes[t].type = quoteTypes[t];
        // Same reasoning: never carried forward from the previous run. An after-hours move is only
        // true at the moment it was read — a stale one would keep warning about a swing that has
        // long since been absorbed into a new regular session. Absent means no marker, not "flat".
        if (sessions[t]?.at) quotes[t].at = sessions[t].at;
        if (sessions[t]?.ext) quotes[t].ext = sessions[t].ext;
        // Consensus forward EPS, but NOT across a split. Yahoo restates the price the day a split
        // takes effect and leaves the consensus on the old share count, so the two disagree by the
        // split factor for weeks. Publishing that gives a forward P/E several times too cheap on
        // exactly the names most likely to be looked at. Dropped, not guessed at.
        if (freshFwd[t] != null && !quotes[t].splitRecently) quotes[t].epsFwd = freshFwd[t];
        delete quotes[t].splitRecently;              // a working flag, not something the page needs
        splitsOf[t] = quotes[t].splits; delete quotes[t].splits;
        const eps = resolveEps(manualEps[t], fresh[t], carried[t], quotes[t].currency);
        if (eps === undefined) continue;
        quotes[t].eps = eps;
        fresh[t] != null ? live++ : stale++;
    }
    const fwdCount = tickers.filter(t => quotes[t]?.epsFwd != null).length;
    const splitSkipped = tickers.filter(t => freshFwd[t] != null && quotes[t] && quotes[t].epsFwd == null).length;
    console.log(`ok   consensus forward EPS for ${fwdCount}/${tickers.length} tickers`
        + (splitSkipped ? ` (${splitSkipped} dropped: split inside the window)` : ''));
    const dated = tickers.filter(t => quotes[t]?.earnings).length;
    console.log(`ok   next results date for ${dated}/${tickers.length} tickers`);
    console.log(`ok   eps for ${live + stale}/${tickers.length} tickers (${live} fresh, ${stale} carried forward)`);
    if (primaries.length) {
        console.log(`ok   results dates via the home listing for ${viaPrimary}/${Object.keys(primaryOf).length}`
            + ` receipt(s); fetched ${primaries.length} extra symbol(s) for fundamentals only`
            + ` (${primaries.join(', ')})`);
    }
    console.log(viaFiling
        ? `ok   ${viaFiling} results date(s) from the company's own exchange filing (hk-board.json)`
        : `     no exchange-filed results dates in play (hk-board.json ${Object.keys(hkBoard).length
            ? 'has none upcoming' : 'absent — run npm run hkboard'})`);

    // Ex-dividend date, for payers only, and only when there's a reason to refetch (see
    // exDivToFetch). Every other payer carries its cached date forward. This deliberately keeps
    // the per-ticker gated calls to a trickle — usually 0-2 a run — rather than 40, because that
    // endpoint is shared with the EPS handshake the PE columns need.
    const prevQuotes = previousQuotes();
    const today = new Date().toISOString().slice(0, 10);
    for (const t of tickers) {                       // carry cache forward; a refetch overwrites
        if (!quotes[t]) continue;
        if (prevQuotes[t]?.exDiv) quotes[t].exDiv = prevQuotes[t].exDiv;
        if (prevQuotes[t]?.exDivChecked) quotes[t].exDivChecked = prevQuotes[t].exDivChecked;
        if (prevQuotes[t]?.mrq) quotes[t].mrq = prevQuotes[t].mrq;
        if (prevQuotes[t]?.mrqChecked) quotes[t].mrqChecked = prevQuotes[t].mrqChecked;
        if (prevQuotes[t]?.sector) quotes[t].sector = prevQuotes[t].sector;
        if (prevQuotes[t]?.industry) quotes[t].industry = prevQuotes[t].industry;
        if (prevQuotes[t]?.sectorChecked) quotes[t].sectorChecked = prevQuotes[t].sectorChecked;
        // Fund facts are static and gated to a 90-day refresh, so they MUST carry forward —
        // without this every run between sweeps would blank the fee it just decided not to refetch.
        if (prevQuotes[t]?.fund) quotes[t].fund = prevQuotes[t].fund;
    }
    if (auth) {
        // Payers, minus funds: an ETF distribution is not in calendarEvents (it 404s), so there
        // is nothing to look up for VOO/EWJ/VUSA.L and no reason to spend a gated call finding
        // that out again.
        const payers = tickers.filter(t => quotes[t]?.divYield > 0 && !nonEquity.has(t));
        const due = exDivToFetch(prevQuotes, payers, today);
        if (due.length) console.log(`     ex-div lookup for ${due.length}/${payers.length} payer(s)`);
        for (const t of due) {
            try {
                const date = await fetchExDiv(t, auth);
                if (date) quotes[t].exDiv = date; else delete quotes[t].exDiv;
                quotes[t].exDivChecked = today;      // looked today — don't look again till tomorrow
            } catch (e) {
                console.error(`     ex-div ${t}: ${e.message} — keeping cached`);
            }
            await sleep();
        }
    }
    console.log(`ok   ex-div date for ${tickers.filter(t => quotes[t]?.exDiv).length} payer(s)`);

    // Fund facts (fee, category, top holdings, income policy) for the trackers — the mirror image of the mrq
    // sweep above, which covers only the operating companies. Cached for FUND_STALE_DAYS because
    // none of it moves; a failure keeps whatever was cached rather than blanking the panel.
    if (auth) {
        const funds = tickers.filter(t => quotes[t] && nonEquity.has(t) && !lseOf[t]);
        const due = fundsToFetch(prevQuotes, funds, today);
        if (due.length) console.log(`     fund profile lookup for ${due.length}/${funds.length} fund(s)`);
        for (const t of due) {
            try {
                const f = await fetchFundProfile(t, auth);
                quotes[t].fund = { ...f, v: FUND_V, checked: today };
            } catch (e) {
                console.error(`     fund profile ${t}: ${e.message} — keeping cached`);
            }
            await sleep();
        }
    }
    console.log(`ok   fund facts for ${tickers.filter(t => quotes[t]?.fund?.expense).length}`
        + `/${tickers.filter(t => nonEquity.has(t)).length} fund(s) with a fee on file`);

    // A bond fund's weighted average yield to maturity, from its issuer (fetchIsharesYtm). Once a
    // day: the figure moves daily at most and the page is ~3MB. Carried, dated, between fetches; a
    // failure keeps the last figure and is retried on the next run.
    const isharesOf = Object.fromEntries([...holdings, ...watchlist].filter(x => x.ishares).map(x => [x.yahoo, x.ishares]));
    for (const [t, path] of Object.entries(isharesOf)) {
        if (!quotes[t]) continue;
        const prev = prevQuotes[t]?.fundYtm;
        if (prev) quotes[t].fundYtm = prev;
        if (prev?.checked === today) continue;
        try {
            const y = await fetchIsharesYtm(path);
            if (!y) throw new Error('no Weighted Average YTM on the page');
            quotes[t].fundYtm = { ...y, checked: today };
            console.log(`ok   ${t} weighted average YTM ${(y.value * 100).toFixed(2)}% as of ${y.asOf}`);
        } catch (e) {
            console.error(`     fund YTM ${t}: ${e.message} — keeping ${prev ? prev.asOf : 'none'}`);
        }
    }

    // Most-recent-quarter end (the through-quarter of the reported trailing EPS), for equities
    // only and only when the cached one has aged out — same trickle discipline as ex-div.
    if (auth) {
        const equities = tickers.filter(t => quotes[t] && !nonEquity.has(t));
        const due = mrqToFetch(prevQuotes, equities, today);
        if (due.length) console.log(`     mrq lookup for ${due.length}/${equities.length} equit(ies)`);
        for (const t of due) {
            try {
                const date = await fetchMrq(t, auth);
                if (date) quotes[t].mrq = date; else delete quotes[t].mrq;
                quotes[t].mrqChecked = today;
            } catch (e) {
                console.error(`     mrq ${t}: ${e.message} — keeping cached`);
            }
            await sleep();
        }
        const sectorDue = sectorToFetch(prevQuotes, equities, today);
        if (sectorDue.length) console.log(`     sector lookup for ${sectorDue.length}/${equities.length} equit(ies)`);
        for (const t of sectorDue) {
            try {
                const s = await fetchSector(t, auth);
                if (s) { quotes[t].sector = s.sector; if (s.industry) quotes[t].industry = s.industry; else delete quotes[t].industry; }
                else { delete quotes[t].sector; delete quotes[t].industry; }
                quotes[t].sectorChecked = today;
            } catch (e) {
                console.error(`     sector ${t}: ${e.message} — keeping cached`);
            }
            await sleep();
        }
    }
    console.log(`ok   most-recent-quarter for ${tickers.filter(t => quotes[t]?.mrq).length} equit(ies)`);
    console.log(`ok   sector for ${tickers.filter(t => quotes[t]?.sector).length} equit(ies), look-through for ${tickers.filter(t => quotes[t]?.fund?.sectors).length} fund(s)`);

    // Annual EPS history: read from the repo, refreshed only when it ages out or a holding is
    // new. Loaded HERE, before the FX block, because each company's REPORTING currency has to
    // be in `rates` — an ADR reports in JPY/CNY while quoting in USD, and without that rate the
    // trough can't be converted (and must not be guessed).
    const store = loadEarnings();
    // Read BEFORE any fetch: `updated` timestamps the last full sweep, so it must not be touched
    // by a targeted due-check. If a daily check moved it, the 30-day sweep would never come due
    // and a restatement would never be seen again.
    const sweeping = isSweepDue(store);
    // A fund has no annual EPS to fetch — not on the monthly sweep, not as a "new" holding. This
    // is the bigger win of the two: it keeps 14 ETFs/indices out of every sweep instead of
    // re-confirming they have no earnings, and stops a newly-added ETF being fetched even once.
    const toFetch = auth ? earningsToFetch(store, fundTickers).filter(t => !nonEquity.has(t)) : [];
    let wroteStore = false;   // a fetch OR a receipt fold is reason enough to rewrite the store
    if (toFetch.length) {
        console.log(`     fetching annual EPS for ${toFetch.length}/${fundTickers.length} ticker(s)`
            + ` (${sweeping ? 'monthly sweep' : 'awaiting results / new'})`);
        let failed = 0, filled = 0;
        for (const t of toFetch) {
            try {
                const merged = mergeEarnings(store.eps[t], await fetchAnnualEps(t, auth));
                // Second source, only for the names the first one left short — see
                // needsQuarterFallback. A failure here is not fatal: the annual figures just
                // fetched are still worth storing, so it warns and moves on.
                if (needsQuarterFallback(merged)) {
                    try {
                        await sleep();
                        const extra = fallbackQuarters(await fetchQuarterlyFallback(t, auth), merged);
                        if (extra.length) {
                            const before = (merged.quarters || []).length;
                            merged.quarters = mergeSeries(merged.quarters, extra).slice(-8);
                            if (merged.quarters.length > before) filled++;
                        }
                    } catch (e2) {
                        console.error(`     quarterly fallback ${t}: ${e2.message} — annual figures kept`);
                    }
                }
                // Stamped per ticker so a company that is due but never delivers (NW0.DE) backs
                // off to one look a day instead of one an hour.
                store.eps[t] = { ...merged, checked: new Date().toISOString() };
            } catch (e) {
                // Deliberately leave the key ABSENT. Caching a failure as an empty result is
                // indistinguishable from a genuine no-earnings ETF, and would freeze the PE Low
                // column empty until the store aged out. Missing = retried next run, alone.
                failed++;
                console.error(`     eps history ${t}: ${e.message} — not cached, will retry next run`);
            }
            await sleep();
        }
        store.v = EARNINGS_V;
        if (sweeping) store.updated = new Date().toISOString();
        wroteStore = true;
        console.log(`wrote ${EARNINGS} (${Object.keys(store.eps).length} tickers`
            + `${filled ? `, ${filled} filled quarters from quoteSummary` : ''}`
            + `${failed ? `, ${failed} failed and will retry` : ''})`);
    } else {
        console.log(`ok   annual EPS from ${EARNINGS} (updated ${store.updated || 'never'}, no fetch)`);
    }
    // Consolidate each company onto its home listing. OUTSIDE the fetch branch on purpose: the
    // receipt entries keep accreting on their own schedule, so this has to run every time or
    // "one dataset per company" quietly means "whichever of the two happens to be shorter".
    let seeded = 0;
    const adrOf = Object.fromEntries([...holdings, ...watchlist].map(x => [x.yahoo, x.adrShares]));
    for (const [receipt, home] of Object.entries(primaryOf)) {
        if (!store.eps[home] || !store.eps[receipt]) continue;
        const size = e => (e.years || []).length + (e.quarters || []).length;
        const merged = seedFromReceipt(store.eps[home], store.eps[receipt], adrOf[receipt] ?? 1);
        if (size(merged) > size(store.eps[home])) {
            seeded += size(merged) - size(store.eps[home]);
            store.eps[home] = { ...store.eps[home], ...merged };
            wroteStore = true;
        }
    }
    if (seeded) console.log(`ok   folded ${seeded} period(s) from receipts into their home listings`);
    if (wroteStore) fs.writeFileSync(EARNINGS, JSON.stringify(store, null, 1));

    // Every currency in play: what the workbook declares, what Yahoo quotes in, and what each
    // company reports its earnings in (the last one is why CNY/JPY show up for US-listed ADRs).
    const declared = holdings.map(h => h.currency === 'Gbpence' ? 'GBp' : h.currency);
    const reporting = Object.values(store.eps).map(e => e && e.currency).filter(Boolean);
    const needed = [...new Set([...declared, ...Object.values(quotes).map(q => q.currency), ...reporting])]
        .map(c => c === 'GBp' ? 'GBP' : c)
        .filter(c => c !== 'USD');

    const rates = { USD: 1 };
    const fxStore = readFxHistory();
    for (const c of [...new Set(needed)]) {
        try {
            const pair = await fetchTicker(`${c}USD=X`);
            const direct = pair.price;
            let inverse = null, inversePair = null;
            if (!(direct >= 1)) { await sleep(); inversePair = await fetchTicker(`USD${c}=X`); inverse = inversePair.price; }
            rates[c] = fxRate(direct, inverse);
            console.log(`ok   ${c} ${rates[c]} (${inverse == null ? `${c}USD=X` : `1 / USD${c}=X ${inverse}`})`);
            // The same side the rate came from, so the history and today's rate never disagree.
            mergeFxHistory(fxStore, c, inverse == null ? pair.series : inversePair.series, inverse != null);
        } catch (e) {
            throw new Error(`missing FX rate for ${c} (${e.message}); not writing`);
        }
        await sleep();
    }
    writeFxHistory(fxStore);

    // Convert each quote to USD here so the page does no currency guessing.
    for (const [t, q] of Object.entries(quotes)) {
        const rate = rateFor(q.currency, rates);
        if (!rate) throw new Error(`no rate for ${q.currency} (${t}); not writing`);
        q.priceUSD = q.price * rate;
    }

    // Manual EPS in the company's own currency, now the rates are in. It replaces whatever Yahoo
    // sent, and everything after this point treats it as manual (no split rebase, no derived TTM).
    for (const [t, f] of Object.entries(filedEps)) {
        if (!quotes[t]) continue;
        const v = filedEpsInQuote(f, quotes[t].currency, rates);
        if (v == null) { delete quotes[t].eps; console.error(`manual eps for ${t} unusable (${JSON.stringify(f)}); showing none`); continue; }
        quotes[t].eps = manualEps[t] = v;
        // A hand-set figure goes out of date silently. `through` is the last quarter in it; once a
        // later quarter is reported (the quote's own, or the home listing's stored statements, which
        // arrive within days), the page says so and the log asks for an update.
        const newest = [quotes[t].mrq, lastQuarterDate(store.eps[primaryOf[t]]), lastQuarterDate(store.eps[t])]
            .filter(Boolean).sort().pop();
        const stale = !!(f.through && newest && newest > f.through);
        quotes[t].epsManual = { value: f.value, currency: f.currency, through: f.through || null,
            basis: f.basis || null, source: f.source || null, ...(stale ? { stale: true } : {}) };
        if (stale) console.error(`manual eps for ${t} runs to ${f.through}, but ${newest} is reported: update meta.json`);
    }

    const priced = holdings.filter(h => quotes[h.yahoo]);
    const nav = navHistory(priced, quotes, rates);

    // Benchmark indices for the chart overlay. Best-effort: a failed benchmark just
    // means that toggle has no data, never a broken price file.
    const benchQuotes = {};
    for (const sym of [...Object.keys(BENCHMARKS), ...Object.values(BENCH_INCOME).filter(p => !quotes[p])]) {
        try {
            benchQuotes[sym] = await fetchTicker(sym);
            console.log(`ok   ${sym} ${benchQuotes[sym].price} (${BENCHMARKS[sym] || 'total-return benchmark'})`);
        } catch (e) {
            console.error(`skip ${sym}: ${e.message}`);
        }
        await sleep();
    }

    // Macro state. Best-effort per symbol, exactly like the benchmarks: a macro line that fails
    // is one blank row in a view, never a broken price file. ^GSPC and ^HSI are already fetched
    // above as benchmarks, and ^VIX as a watchlist line, so they are reused rather than requested twice.
    const macro = {};
    let macroOk = 0;
    for (const [sym, meta] of Object.entries(MACRO)) {
        try {
            const have = benchQuotes[sym] || quotes[sym];
            const q = have || await fetchTicker(sym);
            if (!have) await sleep();
            macro[sym] = {
                ...meta, price: q.price, currency: q.currency, at: q.at ?? null,
                ...Object.fromEntries(MACRO_PERIODS.map(p => [p, q[p]])),
            };
            macroOk++;
        } catch (e) {
            console.error(`skip macro ${sym}: ${e.message}`);
        }
    }
    console.log(`ok   macro state for ${macroOk}/${Object.keys(MACRO).length} series`);

    // Fed policy path. Best-effort per contract, same rule as the macro block: a contract that
    // fails is one missing point on the strip, never a broken price file.
    const fedPath = await fetchFedPath();
    const fed = fedSummary(fedPath);
    console.log(fed
        ? `ok   fed path ${fedPath.length} contracts: ${fed.spot.toFixed(2)}% now -> ${fed.rate.toFixed(2)}% by ${fed.through} (${fed.bp >= 0 ? '+' : ''}${fed.bp}bp)`
        : 'skip fed path: no contracts priced');

    // Inflation. Best-effort per series, same rule as the macro block above: a series that fails
    // is one missing row under the fed path, never a broken price file.
    const inflation = [];
    for (const meta of INFLATION) {
        try {
            const pt = inflationPoint(meta, await fetchFred(meta.id));
            if (pt) inflation.push(pt);
        } catch (e) {
            console.error(`skip inflation ${meta.id}: ${e.message}`);
        }
        await sleep();
    }
    const cpi = inflation.find(p => p.id === 'CPIAUCNS');
    console.log(inflation.length
        ? `ok   inflation ${inflation.length}/${INFLATION.length} series${cpi ? `, CPI ${cpi.value}% as of ${cpi.asOf}` : ''}`
        : 'skip inflation: no series');

    // World breadth. Best-effort per fund, same as the macro block: one that fails is a blank
    // row in a monitor, never a broken price file.
    const countries = {}, worldSeries = {};
    let worldOk = 0;
    try {
        const list = JSON.parse(fs.readFileSync('countries.json', 'utf8')).funds || [];
        for (const c of list) {
            try {
                const { series, ...info } = await fetchCountry(c.yahoo);
                countries[c.yahoo] = { ...c, ...info };
                if (series) worldSeries[c.yahoo] = series;   // a wound-up fund has none
                worldOk++;
            }
            catch (e) { countries[c.yahoo] = { ...c, gone: true, why: e.message }; console.error(`gone world ${c.yahoo}: ${e.message}`); }
            await sleep();
        }
        const dead = Object.values(countries).filter(c => c.dead || c.gone).length;
        // Its own file, lazy-loaded by the page only when a World row is clicked. Not written when
        // nothing came back, so an outage cannot replace yesterday's history with an empty one.
        if (Object.keys(worldSeries).length) {
            fs.writeFileSync('world-history.json', JSON.stringify({ updated: new Date().toISOString(), series: worldSeries }));
            console.log(`wrote world-history.json (${Object.keys(worldSeries).length} funds, ${Math.round(fs.statSync('world-history.json').size / 1024)}KB)`);
        }
        console.log(`ok   world breadth for ${worldOk}/${list.length} country funds`
            + (dead ? ` (${dead} wound up or delisted — flagged, not dropped)` : ''));
    } catch { console.log('note no countries.json — world breadth skipped'); }

    // Per-instrument close history (native currency) for charting a single stock,
    // plus the benchmarks, on one shared calendar. Separate file, loaded by the page
    // only when needed (stock click, benchmark toggle, or long range) so first paint stays lean.
    // Watched stocks need closes too — the deep dive charts them, and the trough multiple is
    // priced off historical lows, so without history they'd show no P/E Low at all. This is the
    // one list they join; navHistory() above and the TWR below stay strictly `priced`.
    const watched = watchlist.filter(w => quotes[w.yahoo]);
    const histTickers = [...new Set([...priced.map(h => h.yahoo), ...watched.map(w => w.yahoo),
        ...Object.keys(benchQuotes)])];
    const dailyHistory = { ...quotes, ...benchQuotes };
    const hist = alignedCloses(histTickers, dailyHistory);
    const weeklyQuotes = {};
    for (const t of histTickers) {
        if (lseOf[t]) continue;                         // built from its own closes, below
        try {
            weeklyQuotes[t] = await fetchWeekly(t);
            console.log(`ok   ${t} weekly`);
        } catch (e) {
            weeklyQuotes[t] = dailyHistory[t];
            console.error(`fallback ${t} weekly: ${e.message}`);
        }
        await sleep();
    }
    // A gilt's weekly bars from every close it has, the backfill included: the daily is a year.
    for (const t of histTickers) if (lseOf[t]) weeklyQuotes[t] = weeklyFromDaily({ ...dailyHistory[t],
        series: lseSeries(withBackfill(quotes[t]?.lseCloses, giltBack[t])) });

    // Dividends per share, gross, in the quote's currency, for total return: every event the weekly
    // call has since listing, the year the daily call has, and the previous run's, so a failed
    // fetch cannot drop history (a dividend, once paid, does not change). A gilt's coupons come
    // from its schedule. `wht` is the withholding rate the net figure uses (whtOf); public, like
    // the closes: nothing here sizes a position.
    // ponytail: a dividend Yahoo later deletes as an error stays in the union; prune by hand if one ever does.
    let prevDivs = {};
    try { prevDivs = JSON.parse(fs.readFileSync('history.json', 'utf8')).divs || {}; } catch { /* first run */ }
    const divs = {};
    const receiptOf = Object.fromEntries([...holdings, ...watchlist].map(x => [x.yahoo, x.adrShares || 1]));
    const homeWeekly = {};
    for (const t of histTickers) {
        const byDate = new Map((prevDivs[t]?.ex || []).filter(r => !r[2]));
        for (const [d, a] of [...(dailyHistory[t]?.series?.divs || []), ...(weeklyQuotes[t]?.series?.divs || [])]) byDate.set(d, a);
        if (lseOf[t]) for (const [d, a] of giltCoupons(quotes[t]?.bond, Object.keys(withBackfill(quotes[t]?.lseCloses, giltBack[t])).sort()[0] || '9999')) byDate.set(d, a);
        // Rows from the home listing are rebuilt every run; the last run's stand if that fetch fails.
        const home = primaryOf[t], own = [...byDate];
        let filled = (prevDivs[t]?.ex || []).filter(r => r[2] && !own.some(([o]) => nearDay(o, r[0])));
        if (home) {
            try {
                homeWeekly[home] ??= weeklyQuotes[home] || await fetchWeekly(home);
                const { currency, series } = homeWeekly[home];
                const last = series.closes.filter(c => c > 0).pop();
                // One receipt must cost what its ordinary shares do, or the ratio is wrong and so
                // would every amount be.
                const parity = quotes[t].price * rateFor(quotes[t].currency, rates) / (last * receiptOf[t] * rateFor(currency, rates));
                if (Math.abs(parity - 1) < 0.15) {
                    filled = homeDividends(own, series.divs, home, receiptOf[t], d => {
                        const from = usdOn(fxStore, currency, d), to = usdOn(fxStore, quotes[t].currency, d);
                        return from && to ? from / to : null;
                    });
                } else console.log(`note ${t}: priced at ${parity.toFixed(2)}x its ${receiptOf[t]} share(s) of ${home} — home dividends not used`);
            } catch (e) { console.error(`     home dividends ${t}: ${e.message} — keeping the last run's`); }
            const yearAgo = isoDay(Date.now() / 1000 - 365 * DAY);
            if (filled.some(([d]) => d >= yearAgo)) {
                const year = [...own, ...filled].filter(([d]) => d >= yearAgo);
                const sum = year.reduce((n, [, a]) => n + a, 0), newest = year.map(([d]) => d).sort().pop();
                Object.assign(quotes[t], { divTTM: Number(sum.toPrecision(6)), divCount: year.length,
                    divYield: Number((sum / quotes[t].price).toPrecision(6)), divVia: home });
                if (!(quotes[t].exDiv >= newest)) quotes[t].exDiv = newest;
                console.log(`ok   ${t} dividends filled from ${home}: ${filled.map(([d]) => d).join(', ')}`);
            }
        }
        const via = new Map(filled.map(([d, a, src]) => { byDate.set(d, a); return [d, src]; }));
        if (!byDate.size) continue;
        const wht = lseOf[t] ? 0 : whtOf(t);
        if (wht == null && priced.some(h => h.yahoo === t)) console.log(`note ${t}: no withholding rate for its market — its dividends count gross`);
        divs[t] = { wht, ex: [...byDate].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([d, a]) => [d, Number(a.toPrecision(6)), ...(via.has(d) ? [via.get(d)] : [])]) };
    }
    let adrFees = {};
    try { adrFees = JSON.parse(fs.readFileSync('adr-fees.json', 'utf8')).payments || {}; } catch { /* no file: no fee shown */ }
    for (const t of Object.keys(adrFees)) if (quotes[t]?.divYield > 0) quotes[t].adr = adrCost(adrFees[t], WHT_EXCEPTIONS[t]);
    const netDivs = Object.fromEntries(Object.entries(divs).map(([t, v]) => [t, v.ex.map(([d, a]) => [d, a * (1 - (v.wht || 0))])]));
    console.log(`ok   dividends for ${Object.keys(divs).length} series, ${Object.values(divs).reduce((n, v) => n + v.ex.length, 0)} payments`);
    const weeklyTickers = Object.keys(weeklyQuotes);
    const longHist = alignedCloses(weeklyTickers, weeklyQuotes);
    const longNav = navHistory(priced.filter(h => weeklyQuotes[h.yahoo]), weeklyQuotes, rates);
    const round = arr => arr.map(v => v == null ? null : Number(v.toPrecision(6)));
    const closes = {};
    for (const t of Object.keys(hist.closes)) closes[t] = round(hist.closes[t]);
    const longCloses = {};
    for (const t of Object.keys(longHist.closes)) longCloses[t] = round(longHist.closes[t]);
    const benchmarks = {};
    for (const [sym, name] of Object.entries(BENCHMARKS)) {
        if (benchQuotes[sym]) benchmarks[sym] = { name, currency: benchQuotes[sym].currency };
    }
    // The Performance chart's three lines as cumulative returns, percentages only, so the page
    // can draw them when the passphrase is skipped (D84; D67 keeps TWR percentages public). The
    // page rebases to any range as (1 + I_t) / (1 + I_start) - 1, which is exactly what twr()
    // gives on the slice, because twr() chains daily returns. Same cohorts, and the same rounded
    // closes the page itself reads. Null without the passphrase: no trades, no line.
    const perfYear = new Date().getUTCFullYear() + '-01-01';
    const perfCohorts = { total: null, existing: t => t.date < perfYear,
        new: t => t.date >= perfYear && t.side !== 'SELL' };
    const perfHold = priced.map(h => ({ yahoo: h.yahoo, trades: h.trades || [], quoteCurrency: quotes[h.yahoo].currency }));
    // With `dv` (netDivs), the same lines as total return: dividends net of withholding, reinvested on
    // the ex-date. Both are published while the live page still draws the price-only ones.
    // Null before the book's own start (portfolio.js bookStart), so a locked page draws All from
    // where the book as it stands began, not from a round trip closed years before it with empty
    // weeks after. Unlocked, the page cuts its own lines at the same date.
    const perfStart = bookStart(perfHold);
    const perfLines = (days, cl, dv = null) => HOLDINGS_FULL ? Object.fromEntries(Object.entries(perfCohorts).map(([k, f]) => {
        const { mv, flow, income } = cohortMV(days, perfHold, cl, rates, f, dv);
        let s = perfStart ? days.findIndex(d => d >= perfStart) : 0;
        if (s < 0) s = days.length;
        const line = twr(mv.slice(s), flow.slice(s), dv ? income.slice(s) : null);
        return [k, [...new Array(s).fill(null), ...line].map(v => v == null ? null : Number(v.toFixed(5)))];
    })) : null;
    fs.writeFileSync('history.json', JSON.stringify({
        updated: new Date().toISOString(),
        days: hist.days,
        closes,
        benchmarks,
        twr: perfLines(hist.days, closes),
        twrIncome: perfLines(hist.days, closes, netDivs),
        divs,
        benchIncome: BENCH_INCOME,
        long: { days: longHist.days, closes: longCloses, nav: publishable(longNav), twr: perfLines(longHist.days, longCloses),
            twrIncome: perfLines(longHist.days, longCloses, netDivs) },
    }, null, 1));

    // Today's session for the 1D range. Written whole each run — intraday is only ever about
    // today, so there is nothing to accrete and a stale bar would be worse than none.
    {
        const bars = {};
        let ok = 0, empty = 0, failed = 0;
        for (const t of tickers) {
            if (!quotes[t] || lseOf[t]) continue;      // no intraday feed for a gilt; the page falls back to daily
            try {
                const bar = await fetchIntraday(t);
                if (bar) { bars[t] = bar; ok++; } else empty++;
            } catch (e) {
                failed++;                                  // never fatal: the day's prices matter more
            }
            await sleep();
        }
        fs.writeFileSync(INTRADAY, JSON.stringify({
            updated: new Date().toISOString(),
            interval: INTRADAY_INTERVAL,
            _note: 'Today\'s session only, per instrument, for the chart\'s 1D range. Rewritten every '
                + 'run. A ticker whose market has not opened is simply absent and the page falls back '
                + 'to its daily series.',
            bars,
        }, null, 1));
        console.log(`wrote ${INTRADAY} (${ok} with bars, ${empty} not trading today`
            + `${failed ? `, ${failed} failed` : ''}, ${Math.round(fs.statSync(INTRADAY).size / 1024)}KB)`);
    }

    // Trough multiple — cheapest close in each fiscal year over THAT year's earnings. Pure and
    // free: stored EPS + this run's weekly closes, so a fresh low shows up the hour it prints.
    // The per-fiscal-year bands come off the same two inputs, so the cheapest band IS peLow.
    // Real publication dates where SEC EDGAR has them (npm run filings). Optional: without the
    // file every ticker falls back to the flat 90-day guess, exactly as before.
    let filedDates = {};
    let filedQuarters = {};
    try { const f = JSON.parse(fs.readFileSync('filing-dates.json', 'utf8')); filedDates = f.dates || {}; filedQuarters = f.quarters || {}; }
    catch { console.log('note no filing-dates.json — every year falls back to the 90-day lag'); }
    let capitalFacts = {};
    try { capitalFacts = JSON.parse(fs.readFileSync('capital.json', 'utf8')).capital || {}; }
    catch { console.log('note no capital.json — no ROIC, gross profitability or turnover'); }
    // Yahoo covers the filers EDGAR cannot see — every non-US listing, and unsponsored ADRs
    // like BYDDY that are absent from the SEC ticker map entirely. EDGAR wins where both have
    // a name: it is the filing rather than a vendor reading of it.
    try { const y = JSON.parse(fs.readFileSync('capital-yahoo.json', 'utf8')).capital || {};
        for (const [t, years] of Object.entries(y)) if (!capitalFacts[t]) capitalFacts[t] = years; }
    catch { /* optional: EDGAR-only coverage is still correct, just narrower */ }
    // Stored EPS onto today's share basis where a confirmed split came after the latest filed year
    // (splitsSinceFiled). In memory only: earnings.json was written above and keeps what was filed.
    const fundEps = { ...store.eps };
    for (const t of tickers) {
        const after = quotes[t] && splitsSinceFiled(store.eps[t], splitsOf[t], shareCount[t]);
        if (!after) continue;
        const e = store.eps[t], q = quotes[t];
        const r = after.reduce((f, sp) => f * sp.ratio, 1);
        fundEps[t] = { ...e, years: onShareBasis(e.years, after), quarters: onShareBasis(e.quarters, after) };
        if (filedQuarters[t]) filedQuarters[t] = onShareBasis(filedQuarters[t], after, 'end');
        // The quote's trailing EPS lags the same way. Corrected only while it still sits on the old
        // basis, so Yahoo's own restatement is taken as is whenever it lands. An override is its owner's.
        const toQuote = rateFor(e.currency || q.currency, rates) / rateFor(q.currency, rates);
        const filed = [...e.years].reverse().find(y => y.eps > 0 && y.ni > 0).eps * toQuote;
        const ttmFixed = manualEps[t] == null && onOldBasis(q.eps, filed, r);
        if (ttmFixed) q.eps = Number((q.eps / r).toPrecision(6));
        console.log(`note ${t}: EPS rebased for a ${r}:1 split after the last filed year${ttmFixed ? ', trailing EPS too' : ''}`);
    }
    let troughOk = 0, troughMissing = 0, bandOk = 0, realDated = 0, ownBands = 0, pocfOk = 0;
    for (const t of tickers) {
        if (!quotes[t]) continue;
        const filedOn = filedDates[t] || null;
        if (filedOn && Object.keys(filedOn).length) realDated++;
        const bands = peBands(fundEps[t], longHist.days, longHist.closes[t] || [], quotes[t].currency, rates, filedOn, filedQuarters[t], HISTORY_FROM[t] || null);
        if (bands) {
            quotes[t].peBands = bands.map(b => ({
                fy: b.fy, end: b.end, weeks: b.weeks, ...(b.partial ? { partial: true } : {}),
                lo: Number(b.lo.toPrecision(6)), hi: Number(b.hi.toPrecision(6)),
                avg: Number(b.avg.toPrecision(6)),
            }));
            bandOk++;
        }
        // Every horizon in one pass; the headline is the five-year window (see peHistory).
        const hist = peHistory(fundEps[t], longHist.days, longHist.closes[t] || [],
            quotes[t].currency, rates, filedOn, filedQuarters[t], HISTORY_FROM[t] || null);
        // The same window on recurring earnings. Both are kept: where they disagree materially,
        // the gap IS the finding — a floor set by a one-off year is a floor nobody can pay again.
        const recHist = peHistory(fundEps[t], longHist.days, longHist.closes[t] || [],
            quotes[t].currency, rates, filedOn, filedQuarters[t], HISTORY_FROM[t] || null, null, 'recurring');
        const recHead = recHist?.horizons?.[HEADLINE_HORIZON] || recHist?.horizons?.all;
        if (recHead) {
            quotes[t].peLowRecurring = recHead.low;
            quotes[t].pePctileRecurring = recHead.pctile;
            quotes[t].lowDateRecurring = recHead.lowDate;
        }

        // The same window again on OUR OWN basis: filed net income less the one-offs pot/adjustments.json
        // can cite. Only computed where an adjustment exists — otherwise it would be an identical
        // copy of the reported series under a name that implies more work was done than was.
        const filedYearEnds = new Set((fundEps[t]?.years || []).map(y => y.date));
        const myAdj = (ADJUSTMENTS[t] || []).filter(a => canApplyAdjustment(a) && filedYearEnds.has(a.fy));
        if (myAdj?.length) {
            const ownEntry = { ...fundEps[t], years: adjustedYears(fundEps[t].years || [], myAdj) };
            const ownHist = peHistory(ownEntry, longHist.days, longHist.closes[t] || [],
                quotes[t].currency, rates, filedOn, filedQuarters[t], HISTORY_FROM[t] || null, null, 'own');
            const ownHead = ownHist?.horizons?.[HEADLINE_HORIZON] || ownHist?.horizons?.all;
            if (ownHead) {
                quotes[t].peLowOwn = ownHead.low;
                quotes[t].pePctileOwn = ownHead.pctile;
                quotes[t].lowDateOwn = ownHead.lowDate;
                // Carried onto the quote so a proposal can cite the adjustment without opening a
                // second file, and so the app can show WHY this basis differs from the vendor's.
                quotes[t].adjustments = myAdj;
                ownBands++;
            }
        }

        const head = hist?.horizons?.[HEADLINE_HORIZON] || hist?.horizons?.all;
        if (!head) { troughMissing++; continue; }
        Object.assign(quotes[t], {
            peLow: head.low, lowPrice: head.lowPrice, lowEps: head.lowEps, lowDate: head.lowDate,
            pePctile: head.pctile,
            // D124: the highest price at which the P/E still ranks in the cheapest 10% (p10 in
            // peHistory times the EPS it is struck on). signals.js turns this and pocfCeiling into
            // the buy ceiling. Absent when the latest close carries no multiple.
            ...(head.ceiling != null ? { peCeiling: head.ceiling } : {}),
            peWindow: hist.horizons[HEADLINE_HORIZON] ? HEADLINE_HORIZON : 'all',
            peFrom: head.from || null,
            peWeeks: head.weeks ?? null,
            peHistory: hist.horizons,
        });
        // The same weekly machinery on operating cash flow (ocfEntry, D71). Kept beside the P/E so
        // the Scan can ask whether cheapness shows up in cash too, rather than on earnings alone.
        const ocf = ocfEntry(fundEps[t], capitalFacts[t]);
        const ocfHist = ocf && peHistory(ocf, longHist.days, longHist.closes[t] || [],
            quotes[t].currency, rates, filedOn, null, HISTORY_FROM[t] || null);
        const ocfHead = ocfHist?.horizons?.[HEADLINE_HORIZON] || ocfHist?.horizons?.all;
        if (ocfHead) {
            Object.assign(quotes[t], {
                pocf: ocfHist.current, pocfPctile: ocfHead.pctile, pocfLow: ocfHead.low,
                pocfMedian: ocfHead.median, pocfWeeks: ocfHead.weeks, pocfP10: ocfHead.p10,
                ...(ocfHead.ceiling != null ? { pocfCeiling: ocfHead.ceiling } : {}),
                pocfWindow: ocfHist.horizons[HEADLINE_HORIZON] ? HEADLINE_HORIZON : 'all',
            });
            pocfOk++;
        }
        // Match the newest fiscal year the two sources share — WITHIN A FORTNIGHT, not exactly.
        //
        // EDGAR carries the real 52/53-week period end and Yahoo a normalised month end, so
        // NVIDIA is 2026-01-25 in one and 2026-01-31 in the other. An exact match found nothing
        // at all for NVDA and, worse, matched Apple's 2023 by luck while missing 2024 and 2025 —
        // which does not look like a bug, it looks like stale data.
        const capYears = capitalFacts[t];
        if (capYears) {
            const ends = Object.keys(capYears).sort();
            const ey = (fundEps[t]?.years || []).slice().sort((a, b) => b.date.localeCompare(a.date));
            // Every year the two share, not only the newest. A single year is a snapshot, and
            // direction usually says more than level: a ROIC falling 30% -> 20% is a worse sign
            // than one climbing 12% -> 15%, and neither is visible from one number.
            // Across ALL years on file, not just the six shown: the more years, the more
            // representative the fallback, and a median is cheap.
            const rates = Object.values(capYears)
                .map(v => (v.tax != null && v.pretax > 0) ? v.tax / v.pretax : null)
                .filter(r => r != null && r >= 0 && r < 1).sort((a, b) => a - b);
            const medianTax = rates.length ? rates[Math.floor(rates.length / 2)] : null;
            const series = [];
            for (const y of ey) {
                const want = Date.parse(y.date + 'T00:00:00Z');
                const end = ends.filter(d => Math.abs(Date.parse(d + 'T00:00:00Z') - want) <= 14 * DAY * 1000)
                    .sort((a, b) => Math.abs(Date.parse(a) - want) - Math.abs(Date.parse(b) - want))[0];
                if (!end) continue;
                const cap = capYears[end];
                // The balance sheet a year earlier, for ROIC's average capital (D104).
                const prevEnd = ends.find(d => {
                    const gap = (Date.parse(end) - Date.parse(d)) / (DAY * 1000);
                    return gap > 340 && gap < 390;
                });
                // A Yahoo row brings its own rev and opinc. Using them keeps both halves of
                // every ratio in one currency and one accounting basis — BYD files in CNY.
                // Operating income comes ONLY from the capital row (D104): EDGAR's is as filed,
                // and falling back to earnings.json would put Yahoo's reading, which can add
                // charges back, over a filed balance sheet.
                const m = capitalMetrics({ rev: cap.rev ?? y.rev, opinc: cap.opinc,
                    nic: cap.nic ?? y.nic },
                    { ...cap, end }, medianTax, prevEnd ? capYears[prevEnd] : null);
                if (m) series.push(m);
                if (series.length >= CAPITAL_YEARS) break;
            }
            if (series.length) {
                // Newest first for the headline, oldest first for the sparkline — a line that
                // reads right to left would show every trend backwards.
                quotes[t].capital = { ...series[0], history: series.slice().reverse() };
            }
        }
        troughOk++;
    }
    // Names Yahoo gives no trailing EPS (Korean locals) get one summed from the last four
    // quarterly filings (converted into the quote's currency), so their trailing P/E and Implied stop
// reading "–". Runs before the
    // recurring loop below so the derived EPS also seeds a recurring figure where the store allows.
    // Gated on what YAHOO sent, not on whether quotes[t].eps is filled: by this point a derived
    // value from a previous run has already been carried forward as `eps`, so an "is it empty?"
    // test would skip the ticker and quietly drop the epsDerived flag with it — the number would
    // stay on the page but stop admitting where it came from. Recomputing is free (no network).
    let derivedEps = 0;
    for (const t of tickers) {
        if (!quotes[t] || fresh[t] != null || manualEps[t] != null) continue;
        const te = trailingEpsFromQuarters(fundEps[t], quotes[t].currency, rates);
        if (te != null) { quotes[t].eps = te; quotes[t].epsDerived = true; derivedEps++; }
    }
    if (derivedEps) console.log(`ok   trailing EPS summed from quarters for ${derivedEps} ticker(s)`);
    // Where Yahoo DID send a trailing EPS but it is demonstrably behind what is on file, replace
    // it — see preferSummedTtm for the two evidence routes and why mrq cannot be used here.
    let fresher = 0;
    for (const t of tickers) {
        if (!quotes[t] || manualEps[t] != null || quotes[t].epsDerived) continue;
        const s = preferSummedTtm(fundEps[t], quotes[t].eps, quotes[t].currency, rates, quotes[t].earnings?.date);
        if (s == null) continue;
        quotes[t].epsReported = quotes[t].eps;          // kept so the page can show what was replaced
        quotes[t].eps = s;
        quotes[t].epsThru = lastQuarterDate(fundEps[t]);
        fresher++;
    }
    if (fresher) console.log(`ok   trailing EPS refreshed from filed quarters for ${fresher} ticker(s)`
        + ` (Yahoo's was a window behind)`);
    // Recurring EPS for the Special P/E, from the same store. Separate loop so a ticker with no
    // trough (thin price history) still gets one where its earnings support it.
    //
    // The four filed quarters summed outright come first; the annual proxy is the fallback for
    // what that can't cover (an ADR reporting in another currency, or a company whose quarters
    // aren't all in the store yet). This is the SAME rule the deep dive's P/E (recurring) applies,
    // so the table's Special PE and the panel cannot show two different recurring multiples for
    // one stock — which is exactly what they did while the annual proxy stood alone.
    let recFiled = 0, researchCount = 0, fwdDropped = 0, fwdConverted = 0;
    for (const t of tickers) {
        if (!quotes[t]) continue;
        const researched = researchTtm(RESEARCH_EPS[t], quotes[t].currency, rates);
        if (researched) {
            quotes[t].researchEps = researched.eps;
            quotes[t].researchEpsBasis = researched.basis;
            quotes[t].researchEpsThru = researched.through;
            quotes[t].researchEpsNote = researched.note;
            quotes[t].researchEpsPeriods = researched.periods;
            quotes[t].researchAnnualEps = researched.annual;
            researchCount++;
        }
        // Consensus forward EPS needs the same UNIT as the price, and there are two different ways
        // it can fail to have one — which is why they get two different answers.
        //
        //  - A depositary receipt: Yahoo states the consensus per ORDINARY share while quoting the
        //    receipt. Nintendo read 5.5x forward against 28.9x on its own guidance. No exchange
        //    rate fixes a per-share BASIS mismatch, so this one is still dropped.
        //  - Pounds against pence: MKS.L files in GBP and quotes in GBp — the SAME money written
        //    two ways, which is exactly what rateFor exists to reconcile. Dropping it cost a real
        //    figure (it read 1148x only because 100x was never applied).
        //
        // So convert where the two are the same currency in different denominations, and drop only
        // where the unit genuinely differs.
        const repCcy = fundEps[t]?.currency;
        if (quotes[t].epsFwd != null && repCcy && repCcy !== quotes[t].currency) {
            const sameMoney = repCcy.replace(/^GBp$/, 'GBP') === quotes[t].currency.replace(/^GBp$/, 'GBP');
            const fx = sameMoney ? epsToQuote({ currency: repCcy }, quotes[t].currency, rates) : null;
            if (fx != null) { quotes[t].epsFwd = Number((quotes[t].epsFwd * fx).toPrecision(6)); fwdConverted++; }
            else { delete quotes[t].epsFwd; fwdDropped++; }
        }
        const rec = recurringTtmFrom(fundEps[t], quotes[t].currency, rates);
        if (rec != null) {
            quotes[t].normEps = rec;
            quotes[t].normEpsThru = lastQuarterDate(fundEps[t]);
            // Only on the filed-quarter basis: the annual proxy below is not a TTM, so a current-year
            // one-off has no window to sit in there.
            const own = ownTtmEps(fundEps[t], ADJUSTMENTS[t], rec, quotes[t].currency, rates);
            if (own != null) {
                quotes[t].normEpsOwn = own;
                quotes[t].adjustments = (ADJUSTMENTS[t] || []).filter(canApplyAdjustment);
            } else delete quotes[t].normEpsOwn;
            recFiled++;
            continue;
        }
        const ne = normEpsFrom(fundEps[t], quotes[t].eps);
        if (ne != null) {
            quotes[t].normEps = ne;
            // The proxy is trailing reported EPS scaled by the last filed year vendor ratio, so a
            // current-year one-off sits inside it just as it sits inside a TTM sum. Approximate,
            // because the ratio comes from an earlier year, but the one-off is a cited figure and
            // removing it moves the multiple the honest way. Most names use this branch, not the
            // filed-quarter one: MWA falls here because its Sep 2025 quarter carries no EPS.
            const own = ownTtmEps(fundEps[t], ADJUSTMENTS[t], ne, quotes[t].currency, rates);
            if (own != null) {
                quotes[t].normEpsOwn = own;
                quotes[t].adjustments = (ADJUSTMENTS[t] || []).filter(canApplyAdjustment);
            } else delete quotes[t].normEpsOwn;
        }
    }
    console.log(`ok   recurring EPS: ${recFiled} from filed quarters, `
        + `${tickers.filter(t => quotes[t]?.normEps != null).length - recFiled} from the annual proxy`);
    const ownEps = tickers.filter(t => quotes[t]?.normEpsOwn != null).length;
    if (ownEps) console.log(`ok   current-year one-offs removed for ${ownEps} ticker(s) — normEpsOwn`);
    if (researchCount) console.log(`ok   source-backed adjusted TTM EPS for ${researchCount} ticker(s)`);
    if (fwdDropped) console.log(`     consensus forward EPS dropped for ${fwdDropped} ticker(s): `
        + `stated per ordinary share against a receipt price`);
    if (fwdConverted) console.log(`ok   consensus forward EPS converted into the quote's `
        + `denomination for ${fwdConverted} ticker(s)`);
    console.log(`ok   trough PE for ${troughOk}/${tickers.length} tickers (${troughMissing} no earnings history)`);
    console.log(`ok   P/OCF percentile for ${pocfOk}/${tickers.length} tickers (annual operating cash flow, point-in-time)`);
    console.log(`ok   per-year PE bands for ${bandOk}/${tickers.length} tickers (${realDated} on real filing dates, the rest on the 90-day lag)`);
    if (ownBands) console.log(`ok   own-basis valuation for ${ownBands} ticker(s) from `
        + `pot/adjustments.json — filed earnings less one-offs this repo can cite`);

    // What each price assumes, by its lens (forward.js, strategy.md §6.7, D134). After recurring EPS
    // is settled above, since the earnings base is read from it. On the same in-memory share basis
    // (fundEps) and capital facts as P/OCF. Its own file, not prices.json: about 180KB, read by the
    // Scan and, lazily, by the page, never needed for first paint.
    try {
        const lenses = JSON.parse(fs.readFileSync('valuation-lenses.json', 'utf8'));
        const now = Date.now(), today = new Date(now).toISOString().slice(0, 10);
        const tnx = macro['^TNX'];
        const names = {}, noLens = [];
        for (const t of tickers) {
            const q = quotes[t];
            if (!q?.price) continue;
            const e = fundEps[t];
            const toQuote = e ? rateFor(e.currency || q.currency, rates) / rateFor(q.currency, rates) : 1;
            const r = forward.reading({ t, quote: q, years: e ? forward.perShareYears(e, capitalFacts[t], toQuote) : [],
                ex: divs[t]?.ex, rate: forward.discountRate(e?.currency || q.currency, tnx, now), lenses, today });
            // D141: a name whose symbol, type and industry all miss valuation-lenses.json has no
            // reading at all, which used to pass in silence: listed, so the Scan can say so.
            if (r) names[t] = r;
            else noLens.push({ ticker: t, industry: q.industry || null, ...(q.type ? { type: q.type } : {}) });
        }
        const usd = forward.discountRate('USD', tnx, now);
        fs.writeFileSync('forward.json', JSON.stringify({
            updated: new Date(now).toISOString(),
            note: 'What each price assumes, by the lens valuation-lenses.json gives it, against what its filings show. '
                + 'Per share, in the quote currency. limit is the price at which the two meet; vsLimit is the price against it. strategy.md §6.7.',
            settings: { fadeYears: forward.YEARS, longRun: forward.LONG_RUN, maxCredit: forward.MAX_CREDIT, premium: forward.PREMIUM,
                otherRate: forward.OTHER_RATE, maxRateAgeDays: forward.MAX_RATE_AGE_DAYS },
            usdRate: usd, names, noLens,
        }, null, 1) + '\n');
        if (noLens.length) console.log(`note no valuation lens for ${noLens.length}: `
            + noLens.map(x => `${x.ticker} (${x.industry || x.type || 'no industry'})`).join(', ') + ' — add to valuation-lenses.json');
        const n = Object.values(names);
        const span = k => n.filter(r => Math.max(r.cash?.evidence?.years || 0, r.earnings?.evidence?.years || 0) === k).length;
        console.log(`ok   forward reading for ${n.filter(r => r.limit > 0).length}/${n.length} names with a lens`
            + ` (growth over 5 filed years for ${span(5)}, 4 for ${span(4)}, 3 for ${span(3)})`
            + (usd.r != null ? ` (dollar rate ${(usd.r * 100).toFixed(2)}%: ${usd.basis})` : ` (no dollar rate: ${usd.why})`));
    } catch (e) {
        // Best-effort, like the macro block: a failure here never costs the price file. The previous
        // forward.json stays, and the Scan refuses one over a day older than the prices (readForward).
        console.error(`skip forward reading: ${e.message}`);
    }

    // Year-to-date time-weighted return for the headline KPIs — computed here because the
    // daily closes live in this process and the page loads only prices.json (not history).
    // Deposits/withdrawals removed, so it's investment performance not money added.
    const YEAR_START = new Date().getUTCFullYear() + '-01-01';
    const twrHold = priced.map(h => ({ yahoo: h.yahoo, trades: h.trades || [], quoteCurrency: quotes[h.yahoo].currency }));
    let ytdStart = 0;
    for (let i = 0; i < hist.days.length; i++) if (hist.days[i] < YEAR_START) ytdStart = i; // last close of last year
    const twrFrom = (start, filter, dv = null) => {
        const { mv, flow, income } = cohortMV(hist.days, twrHold, hist.closes, rates, filter, dv);
        const t = twr(mv.slice(start), flow.slice(start), dv ? income.slice(start) : null);
        for (let i = t.length - 1; i >= 0; i--) if (t[i] != null) return Number(t[i].toPrecision(4));
        return null;
    };
    const ytdTwr = (filter, dv = null) => twrFrom(ytdStart, filter, dv);
    // Percentages, so public (D67) — but only meaningful when the trades could be read.
    const performance = HOLDINGS_FULL ? {
        ytdTotal: ytdTwr(null),
        ytdNew: ytdTwr(t => t.date >= YEAR_START && t.side !== 'SELL'),
        // Total return: dividends net of withholding, reinvested on the ex-date.
        income: {
            ytdTotal: ytdTwr(null, netDivs),
            ytdNew: ytdTwr(t => t.date >= YEAR_START && t.side !== 'SELL', netDivs),
        },
    } : null;

    // Each holding's share of the book by value, a fraction (D67 keeps weights public), for the Mix
    // column and for weighting a multi-listing row's moves when the passphrase is skipped (D84).
    // Leo's own shares only (D152): the AIP's share counts are public, so one AIP holding's weight
    // gave the book's total in pounds to within 0.2%, and with it the value of every holding.
    const weights = HOLDINGS_FULL ? publicWeights(priced, quotes, rates) : null;
    // What each holding has paid since it was bought, USD, net of withholding: IBKR's own record
    // where it has one, estimated elsewhere (incomeReceived). Amounts, so sealed like the NAV (D67).
    let received = null;
    if (HOLDINGS_FULL) {
        const { incomeReceived } = require('./portfolio.js');
        const cents = v => Math.round(v * 100) / 100;
        // Since bought, and the last twelve months (`ttm`) for the headline tile.
        const ttmSince = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
        received = Object.fromEntries(priced.map(h => {
            const r = incomeReceived(h, netDivs[h.yahoo], rates, quotes[h.yahoo].currency);
            const t = incomeReceived(h, netDivs[h.yahoo], rates, quotes[h.yahoo].currency, ttmSince);
            return [h.yahoo, { actual: cents(r.actual), estimated: cents(r.estimated),
                ttm: { actual: cents(t.actual), estimated: cents(t.estimated) } }];
        }).filter(([, r]) => r.actual || r.estimated));
        // No totals here: a public repo's run logs are public too (D152).
        console.log(`ok   income received for ${Object.keys(received).length} holding(s)`);
    }
    for (const q of Object.values(quotes)) delete q.series; // raw closes would 10x the file

    fs.writeFileSync('prices.json', JSON.stringify({
        updated: new Date().toISOString(),
        rates,
        quotes,
        // Kept out of `quotes` on purpose: an index or a currency pair is not a holding, and
        // anything that lands in quotes has to be defended against every table that walks it.
        macro,
        // The market-implied policy rate month by month — the CME FedWatch reading, from the
        // futures FedWatch is computed on. Its own key, not a macro row: a macro row is one level
        // with % moves on it, this is a curve.
        fed: { path: fedPath, ...fed },
        // The other half of the rate question: what inflation has actually done, as monthly
        // year-over-year prints from FRED. Its own key beside `fed` — the page reads the two
        // together, the priced path against the readings the Fed is reacting to.
        inflation,
        // A monitor, kept beside the quotes rather than inside them: 47 country funds nobody
        // intends to own individually would swamp every table that walks the holdings.
        countries,
        nav: publishable(nav),
        received: publishable(received),
        performance,
        weights,
        failed,
    }, null, 1));
    const kb = f => (fs.statSync(f).size / 1024).toFixed(0);
    console.log(`wrote prices.json (${Object.keys(quotes).length} tickers, ${failed.length} failed, ${nav.days.length} nav days, ${kb('prices.json')}KB)`);
    console.log(`wrote history.json (${Object.keys(closes).length} series, ${Object.keys(benchmarks).length} benchmarks, ${kb('history.json')}KB)`);
}

// Same arithmetic as the page: quantity x price, converted from the QUOTE's currency.
function publicWeights(holdings, quotes, rates) {
    const v = {};
    for (const h of holdings) {
        const x = ownQty(h) * quotes[h.yahoo].price * rateFor(quotes[h.yahoo].currency, rates);
        if (x > 0) v[h.yahoo] = (v[h.yahoo] || 0) + x;
    }
    const tot = Object.values(v).reduce((p, x) => p + x, 0);
    return tot > 0 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number((x / tot).toFixed(5))])) : null;
}

function selftest() {
    const assert = require('assert');
    // D152: an AIP share must not touch a published weight, or its public count prices the book.
    {
        const q = { A: { price: 10, currency: 'USD' }, B: { price: 30, currency: 'USD' }, C: { price: 50, currency: 'USD' } };
        const own = [{ yahoo: 'A', qty: 3, trades: [{ side: 'BUY', qty: 3 }] }, { yahoo: 'B', qty: 1, trades: [{ side: 'BUY', qty: 1 }] }];
        const aip = [{ yahoo: 'C', qty: 2, trades: [{ side: 'BUY', qty: 2, pot: 'Y' }] }];
        assert.deepStrictEqual(publicWeights(own, q, { USD: 1 }), { A: 0.5, B: 0.5 });
        assert.deepStrictEqual(publicWeights([...own, ...aip], q, { USD: 1 }), { A: 0.5, B: 0.5 }, 'an AIP holding changes nothing');
    }
    // FX from the precise side of the pair: 25 Oct 2026 quotes.
    assert.strictEqual(fxRate(1.3374, null), 1.3374, 'GBP: the direct quote is precise enough');
    assert.strictEqual(fxRate(0.0008, 1325.4), Number((1 / 1325.4).toPrecision(8)), 'KRW: inverted, not the rounded 0.0008');
    assert.ok(Math.abs(fxRate(0.0001, 18050) - 0.0000554017) < 1e-10, 'IDR: inverted');
    assert.ok(Math.abs(fxRate(0.0064, 156.814) / (1 / 156.814) - 1) < 1e-7, 'JPY: inverted');
    assert.throws(() => fxRate(0.0064, 1325.4), /disagrees/, 'a wrong inverse symbol is refused');
    assert.throws(() => fxRate(0.0008, 0), /no usable inverse/);
    assert.throws(() => fxRate(undefined, null), /no usable rate/);

    // D133: a currency's daily bar is dated in London. The 10 Sep 2026 bar is stamped 09-09T23:00Z.
    {
        const ts = iso => Date.parse(iso) / 1000;
        assert.strictEqual(fxDay(ts('2026-09-09T23:00:00Z')), '2026-09-10', 'a summer bar took the previous day');
        assert.strictEqual(fxDay(ts('2026-11-02T00:00:00Z')), '2026-11-02', 'a winter bar moved');
        const series = { timestamps: [ts('2026-09-09T23:00:00Z'), ts('2026-09-10T23:00:00Z'), ts('2026-12-04T00:00:00Z'), ts('2026-12-05T00:00:00Z')],
            closes: [1.3552, null, 1.2966, 1.2988] };
        const store = mergeFxHistory({ GBP: { '2025-12-04': 1.3301 } }, 'GBP', series, false, '2026-12-05');
        assert.deepStrictEqual(store.GBP, { '2025-12-04': 1.3301, '2026-09-10': 1.3552, '2026-12-04': 1.2966 },
            'a stored day was dropped, a null close kept, or today\'s unfinished bar stored');
        const jpy = mergeFxHistory({}, 'JPY', { timestamps: [ts('2026-11-02T00:00:00Z')], closes: [156.814] }, true, '2026-12-05');
        assert.ok(Math.abs(jpy.JPY['2026-11-02'] * 156.814 - 1) < 1e-7, 'an inverted pair was stored the wrong way up');
    }
    const now = 1000 * DAY;
    const ts = [now - 10 * DAY, now - 5 * DAY, now - 1 * DAY];
    const closes = [50, 80, 90];
    // Fractions, not whole percents: 100 vs the 80 at the 7d cutoff = +0.25
    assert.strictEqual(pctFrom(ts, closes, now - 7 * DAY, 100), 0.25);
    // 1y cutoff precedes everything; falls back to the 50 = +100%
    assert.strictEqual(pctFrom(ts, closes, now - 365 * DAY, 100), 1);
    // a fall is negative, not a magnitude
    assert.strictEqual(pctFrom(ts, closes, now - 7 * DAY, 40), -0.5);
    // cutoff after every sample = no data
    assert.strictEqual(pctFrom(ts, closes, now, 100), null);
    // nulls are skipped, not treated as zero
    assert.strictEqual(pctFrom(ts, [null, 80, 90], now - 365 * DAY, 100), 0.25);
    assert.strictEqual(pctFrom([], [], now, 100), null);

    // fedSummary: 100-price is already applied upstream, so these are rates. Anchor is the front
    // month, the reading is the far month against it, and both come out in basis points.
    const fp = [{ month: '2026-09', rate: 3.707, chg1m: -0.003 }, { month: '2026-10', rate: 3.805, chg1m: 0 },
                { month: '2026-11', rate: 4.22, chg1m: 0.045 }];
    assert.deepStrictEqual(fedSummary(fp),
        { spot: 3.707, through: '2026-11', rate: 4.22, bp: 51, moves: 2, driftBp: 5 });
    // Cuts priced read negative, not as a magnitude — the sign IS the signal.
    assert.strictEqual(fedSummary([{ rate: 4, chg1m: 0 }, { month: 'x', rate: 3.5, chg1m: 0 }]).bp, -50);
    // A contract with no month-ago close leaves the drift blank rather than reading as "no change".
    assert.strictEqual(fedSummary([{ rate: 4 }, { month: 'x', rate: 4, chg1m: null }]).driftBp, null);
    assert.strictEqual(fedSummary([{ rate: 4 }]), null);   // one point is not a path
    assert.strictEqual(fedSummary([]), null);

    // inflationPoint: the baseline is the PREVIOUS PRINT, so `chg` is the move in the annual rate
    // between two releases — July's 3.36% against June's 3.53% is -0.17, not a monthly rate.
    const cpiObs = [{ date: '2026-05-01', value: 4.24867 }, { date: '2026-06-01', value: 3.53143 },
                    { date: '2026-07-01', value: 3.36483 }];
    const cpiPt = inflationPoint({ id: 'CPIAUCNS', name: 'CPI headline' }, cpiObs);
    assert.strictEqual(cpiPt.asOf, '2026-07-01');
    assert.strictEqual(cpiPt.value, 3.36);                 // 2dp, rounded not truncated
    assert.strictEqual(cpiPt.prevAsOf, '2026-06-01');      // June, not May: one print back
    assert.strictEqual(cpiPt.chg, -0.17);                  // cooling reads negative
    // Rounding is applied to each figure, so the move is the rounded difference of raw values
    // rather than the difference of two already-rounded ones.
    assert.strictEqual(cpiPt.prev, 3.53);
    // No baseline at all (a series with one observation) still reports the level, blank move.
    const lone = inflationPoint({ id: 'X' }, [{ date: '2026-07-01', value: 3 }]);
    assert.strictEqual(lone.value, 3);
    assert.strictEqual(lone.chg, null);
    assert.strictEqual(lone.prevAsOf, null);
    assert.strictEqual(inflationPoint({ id: 'X' }, []), null);

    assert.strictEqual(rateFor('GBp', { GBP: 2 }), 0.02);
    assert.strictEqual(rateFor('Gbpence', { GBP: 2 }), 0.02);
    // Yahoo's EPS is in pounds even for a pence-quoted ticker; PE = price/eps needs both
    // in the same unit, so this must match price's unit, not pass the pounds figure through.
    assert.strictEqual(epsInQuoteUnits(0.12, 'GBp'), 12);
    assert.strictEqual(epsInQuoteUnits(3.1, 'USD'), 3.1);

    // resolveEps: a checked manual override wins; fresh Yahoo EPS gets scaled; carried is already
    // in quote units and must NOT be scaled again (that would 100x a pence ticker twice).
    assert.strictEqual(resolveEps(0.98, 9, 8, 'USD'), 0.98);               // manual wins
    assert.strictEqual(resolveEps(undefined, 0.12, 999, 'GBp'), 12);       // fresh, scaled once
    assert.strictEqual(resolveEps(undefined, undefined, 12, 'GBp'), 12);   // carried as-is
    assert.strictEqual(resolveEps(undefined, undefined, undefined, 'USD'), undefined);
    // filedEpsInQuote: TKOMY's ¥18.9287 per receipt at 157.562 yen to the dollar, at each run's rate.
    const yen = { USD: 1, JPY: 1 / 157.562, GBP: 1.3 };
    assert.strictEqual(filedEpsInQuote({ value: 18.9287, currency: 'JPY' }, 'USD', yen), 0.120135);
    assert.strictEqual(filedEpsInQuote({ value: 0.5, currency: 'GBP' }, 'GBp', yen), 50);   // pounds into pence
    assert.strictEqual(filedEpsInQuote({ value: 18.9287, currency: 'JPY' }, 'USD', { USD: 1 }), null); // no yen rate
    assert.strictEqual(filedEpsInQuote({ value: '18.9', currency: 'JPY' }, 'USD', yen), null);        // malformed

    // normEpsFrom: headline EPS scaled by the latest year's normalized/reported ratio.
    const normEntry = { years: [{ date: '2024-12-31', norm: 90, ni: 100 }, { date: '2025-12-31', norm: 112, ni: 132 }] };
    assert.ok(Math.abs(normEpsFrom(normEntry, 10.81) - 10.81 * 112 / 132) < 1e-4);  // GOOG-like: below headline
    assert.strictEqual(normEpsFrom(normEntry, 0), null);                 // no headline EPS -> no recurring
    assert.strictEqual(normEpsFrom({ years: [{ date: '2025-12-31', norm: -5, ni: -4 }] }, 3), null); // loss year skipped
    assert.strictEqual(normEpsFrom({ years: [{ date: '2025-12-31', ni: 100 }] }, 5), null);          // no norm field
    assert.strictEqual(normEpsFrom({ years: [{ date: '2025-12-31', norm: 5, ni: 100 }] }, 5), null); // ratio 0.05 too extreme
    assert.strictEqual(normEpsFrom({ years: [] }, 5), null);

    // recurringTtmFrom: the four filed quarters summed outright, GOOG's real shape. Yahoo's annual
    // proxy priced this at 18.9x; the filed sum is what gets it to ~31x.
    const goog = { currency: 'USD', quarters: [
        { date: '2025-09-30', rev: 1, eps: 2.87, ni: 34979000000, norm: 26462165000 },
        { date: '2025-12-31', rev: 1, eps: 2.82, ni: 34455000000, norm: 32438805123 },
        { date: '2026-03-31', rev: 1, eps: 5.11, ni: 62578000000, norm: 32708508190 },
        { date: '2026-06-30', rev: 1, eps: 9.11, ni: 112193000000, norm: 32232249000 }] };
    assert.ok(Math.abs(recurringTtmFrom(goog, 'USD') - 10.11) < 0.02);   // vs 10.47 from SEC filings
    // A different quote currency is now converted, not refused — but only with a rate for both.
    assert.ok(Math.abs(recurringTtmFrom(goog, 'TWD', { USD: 1, TWD: 32 }) - 10.11 / 32) < 0.001);
    assert.strictEqual(recurringTtmFrom(goog, 'TWD', { USD: 1 }), null);  // no TWD rate -> "–", not a wrong number
    assert.strictEqual(recurringTtmFrom(goog, 'TWD'), null);              // no rates at all -> "–"
    assert.strictEqual(lastQuarterDate(goog), '2026-06-30');
    const short = { currency: 'USD', quarters: goog.quarters.slice(1) };
    assert.strictEqual(recurringTtmFrom(short, 'USD'), null);            // only three quarters
    const holed = JSON.parse(JSON.stringify(goog)); delete holed.quarters[2].norm;
    assert.strictEqual(recurringTtmFrom(holed, 'USD'), null);            // a quarter with no norm -> "–"
    const loss = JSON.parse(JSON.stringify(goog));
    loss.quarters.forEach(x => { x.norm = -x.norm; });
    assert.strictEqual(recurringTtmFrom(loss, 'USD'), null);             // loss-making: no multiple
    const mixed = JSON.parse(JSON.stringify(goog)); mixed.quarters[3].eps *= 15;
    assert.strictEqual(recurringTtmFrom(mixed, 'USD'), null);            // one quarter per old share -> "–"
    assert.strictEqual(trailingEpsFromQuarters(mixed, 'USD'), null);

    // ---- quarterly fallback (quoteSummary) ----
    // Kawasaki's real numbers: FY2026 net income 108.157B against EPS 129.41 per ordinary share.
    const kawa = {
        currency: 'JPY',
        years: [{ date: '2025-03-31', rev: 2129321e6, ni: 88001e6, nic: 88001e6, eps: 105.088 },
                { date: '2026-03-31', rev: 2311267e6, ni: 108157e6, nic: 108157e6, eps: 129.41 }],
    };
    const kawaFresh = {
        rows: [{ date: '2025-09-30', rev: 507800e6, ni: 17800e6 },
               { date: '2025-12-31', rev: 565100e6, ni: 43800e6 },
               { date: '2026-03-31', rev: 749800e6, ni: 42300e6 },
               { date: '2026-06-30', rev: 543576e6, ni: 15663e6 }],
        eps: { '2026-06-30': 18.74 },                        // filed for one quarter, absent for the rest
    };
    const kq = fallbackQuarters(kawaFresh, kawa);
    assert.strictEqual(kq.length, 4);
    assert.strictEqual(kq[3].eps, 18.74);                    // filed EPS wins
    assert.strictEqual(kq[3].epsDerived, undefined);         // ...and is not marked derived
    assert.ok(kq[1].epsDerived);                             // the rest are derived from net income
    assert.ok(Math.abs(kq[1].eps - 52.362) / 52.362 < 0.01); // ...to within 1% of what was filed
    assert.strictEqual(kq[0].nic, 17800e6);                  // ni mirrored: this filer reports them equal
    assert.strictEqual(kq[0].rev, 507800e6);

    // Derivation lands on the STORE's basis, so an ADR needs no ratio applied: the same net income
    // against KWHIY's ADR-basis annual EPS (51.764 = 129.41 x 0.4) yields ADR-basis quarters.
    const kawaAdr = { currency: 'JPY', years: kawa.years.map(y => ({ ...y, eps: y.eps * 0.4 })) };
    const aq = fallbackQuarters({ rows: kawaFresh.rows, eps: {} }, kawaAdr);
    assert.ok(Math.abs(aq[3].eps - 18.74 * 0.4) < 0.01);

    // seedFromReceipt: a receipt's extra years go into the home listing, rebased to the ordinary
    // basis — but only once the two entries have PROVED they are the same company.
    //
    // Nintendo's real shape: NTDOY holds FY2022, 7974.T does not, and NTDOY's EPS is per receipt
    // (one receipt = 0.25 of a share), so 92.8525 / 0.25 = 371.41 — the figure NTO.F reports.
    const ntdoy = {
        currency: 'JPY',
        years: [
            { date: '2022-03-31', rev: 1695344000000, ni: 477691000000, eps: 100.0 },
            { date: '2023-03-31', rev: 1601677000000, ni: 432768000000, eps: 92.8525 },
        ],
    };
    const nintendo = {
        currency: 'JPY',
        years: [{ date: '2023-03-31', rev: 1601677000000, ni: 432768000000, eps: 371.41 }],
    };
    const seeded = seedFromReceipt(nintendo, ntdoy, 0.25);
    assert.strictEqual(seeded.years.length, 2, 'the receipt-only year is folded in');
    assert.strictEqual(seeded.years[0].date, '2022-03-31');
    assert.strictEqual(seeded.years[0].eps, 400, '100.0 per receipt is 400 per ordinary share');
    // The overlapping year keeps the HOME listing's own figure, never the rebased receipt's.
    assert.strictEqual(seeded.years[1].eps, 371.41);

    // Same company check: revenue that disagrees means these are not the same statements, so
    // nothing is merged rather than an invented EPS being written into the source of truth.
    assert.deepStrictEqual(
        seedFromReceipt(nintendo, { ...ntdoy, years: ntdoy.years.map((y, i) =>
            i === 1 ? { ...y, rev: y.rev * 1.4 } : y) }, 0.25),
        nintendo);
    // Net income that disagrees is refused on the same grounds.
    assert.deepStrictEqual(
        seedFromReceipt(nintendo, { ...ntdoy, years: ntdoy.years.map((y, i) =>
            i === 1 ? { ...y, ni: y.ni * 1.4 } : y) }, 0.25),
        nintendo);
    // Same company, different share: the receipt still per old share after a split the home
    // listing has restated (Tokio Marine, Oct 2026). Income agrees, EPS is 15x out: refused.
    assert.deepStrictEqual(
        seedFromReceipt(nintendo, { ...ntdoy, years: ntdoy.years.map((y, i) =>
            i === 1 ? { ...y, eps: y.eps * 15 } : y) }, 0.25),
        nintendo);
    // No overlapping year at all: nothing to check the basis against, so nothing is merged.
    assert.deepStrictEqual(
        seedFromReceipt(nintendo, { ...ntdoy, years: [ntdoy.years[0]] }, 0.25), nintendo);
    // Different reporting currencies cannot be the same statements.
    assert.deepStrictEqual(seedFromReceipt(nintendo, { ...ntdoy, currency: 'USD' }, 0.25), nintendo);
    // A 1:1 secondary line (NTO.F) needs no rebase and still contributes its extra year.
    assert.strictEqual(seedFromReceipt(nintendo,
        { currency: 'JPY', years: [{ date: '2022-03-31', rev: 1695344000000, ni: 477691000000, eps: 400 },
            nintendo.years[0]] }, 1).years[0].eps, 400);
    // Rounding inside the tolerance still counts as the same company.
    assert.strictEqual(seedFromReceipt(nintendo, { ...ntdoy, years: ntdoy.years.map((y, i) =>
        i === 1 ? { ...y, rev: y.rev * 1.002 } : y) }, 0.25).years.length, 2);

    // MKS.L: quarters three years behind the filed annuals — the whole set is refused.
    assert.deepStrictEqual(fallbackQuarters(
        { rows: [{ date: '2022-12-31', rev: 3.6e9, ni: 1e8 }, { date: '2023-03-31', rev: 2.8e9, ni: 1e8 }], eps: {} },
        { years: [{ date: '2026-03-31', rev: 17.3e9, ni: 3e8, eps: 10 }] }), []);
    // TKOMY: newest quarter lands exactly ON the filed year end. Complete, not stale — taken.
    const tkomy = fallbackQuarters(
        { rows: [{ date: '2025-09-30', rev: 2e12, ni: 3e11 }, { date: '2026-03-31', rev: 2e12, ni: 3e11 }], eps: {} },
        { years: [{ date: '2026-03-31', rev: 8e12, ni: 1.1e12, nic: 1.1e12, eps: 100 }] });
    assert.strictEqual(tkomy.length, 2);
    assert.strictEqual(needsQuarterFallback({ years: [{ date: '2026-03-31', rev: 8e12, ni: 1e12, eps: 100 }],
        quarters: ['2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31'].map(date => ({ date })) }), false);
    // MC.PA: quarterly revenue, no quarterly profit. Revenue is kept; nothing is invented.
    const lvmh = fallbackQuarters(
        { rows: [{ date: '2026-06-30', rev: 19.5e9, ni: null }], eps: {} },
        { years: [{ date: '2025-12-31', rev: 80.8e9, ni: 10.9e9, nic: 10.9e9, eps: 21 }] });
    assert.strictEqual(lvmh.length, 1);
    assert.strictEqual(lvmh[0].rev, 19.5e9);
    assert.strictEqual(lvmh[0].eps, undefined);
    assert.strictEqual(lvmh[0].ni, undefined);
    // A units slip — a quarter out-earning its own year — kills the set rather than one row.
    assert.deepStrictEqual(fallbackQuarters(
        { rows: [{ date: '2026-06-30', rev: 2311267e9, ni: 15663e6 }], eps: {} }, kawa), []);
    // No filed annuals: nothing to check against or rebase through, so nothing is taken.
    assert.deepStrictEqual(fallbackQuarters(kawaFresh, { years: [] }), []);
    // ni is NOT mirrored into nic for a filer that reports them differently.
    const minority = fallbackQuarters({ rows: [{ date: '2026-06-30', rev: 1e9, ni: 1e8 }], eps: {} },
        { years: [{ date: '2026-03-31', rev: 9e9, ni: 9e8, nic: 8e8, eps: 5 }] });
    assert.strictEqual(minority[0].ni, 1e8);
    assert.strictEqual(minority[0].nic, undefined);

    // Who gets a second request: short of four quarters, or newest quarter behind the filed year.
    assert.strictEqual(needsQuarterFallback(kawa), true);                        // no quarters at all
    assert.strictEqual(needsQuarterFallback({ ...kawa, quarters: kq }), false);  // four fresh ones
    assert.strictEqual(needsQuarterFallback({ years: [] }), false);              // a fund is never short
    assert.strictEqual(needsQuarterFallback({ ...kawa,
        quarters: ['2024-06-30', '2024-09-30', '2024-12-31', '2025-03-31'].map(date => ({ date })) }),
        true);                                                                   // four, but all stale

    // trailingEpsFromQuarters: sum four clean quarters, in the quote's currency only.
    const q4 = c => ({ currency: c, quarters: [
        { date: '2025-03-31', eps: 10 }, { date: '2025-06-30', eps: 20 },
        { date: '2025-09-30', eps: 30 }, { date: '2025-12-31', eps: 40 }] });
    assert.strictEqual(trailingEpsFromQuarters(q4('KRW'), 'KRW'), 100);           // four quarters summed
    // An ADR is summed in its reporting currency and converted, rather than refused outright.
    // Kawasaki's own numbers: 57.23 JPY per ADR at 157.745 JPY/USD is 0.3628 USD against a $7.10
    // price -> 19.6x, where the unconverted annual left it reading 21.5x.
    const kwhiy = { currency: 'JPY', quarters: [
        { date: '2025-09-30', eps: 8.54063 }, { date: '2025-12-31', eps: 20.9455 },
        { date: '2026-03-31', eps: 20.2448 }, { date: '2026-06-30', eps: 7.49632 }] };
    const usdEps = trailingEpsFromQuarters(kwhiy, 'USD', { USD: 1, JPY: 1 / 157.745 });
    assert.ok(Math.abs(usdEps - 0.362783) < 1e-5);
    assert.ok(Math.abs(7.1 / usdEps - 19.57) < 0.1);
    // GBp falls out of rateFor for free: a GBP-reported EPS is 100x in a pence-quoted price.
    assert.strictEqual(trailingEpsFromQuarters(q4('GBP'), 'GBp', { GBP: 1 }), 10000);
    assert.strictEqual(trailingEpsFromQuarters(q4('TWD'), 'USD', { USD: 1 }), null);   // no TWD rate -> "–"
    assert.strictEqual(trailingEpsFromQuarters(q4('TWD'), 'USD'), null);               // no rates -> "–"

    // ---- preferSummedTtm: replacing Yahoo's trailing EPS only on evidence ----
    // Mitsubishi Heavy, real figures. Its four FY2026 quarters sum to 98.85 against a filed 98.84,
    // so the series is proven against the company's own annual — route A. Yahoo's 69.97 matches
    // NEITHER window (it is roughly FY2025), which is exactly why route B must not be the only one.
    const mhi = {
        currency: 'JPY',
        years: [{ date: '2024-03-31', eps: 66.04 }, { date: '2026-03-31', eps: 98.84 }],
        quarters: [{ date: '2025-06-30', eps: 20.31 }, { date: '2025-09-30', eps: 13.89 },
                   { date: '2025-12-31', eps: 28.6 }, { date: '2026-03-31', eps: 36.05 },
                   { date: '2026-06-30', eps: 40.08 }],
    };
    assert.ok(Math.abs(preferSummedTtm(mhi, 69.97, 'JPY', {}) - 118.62) < 0.01);
    // Route B: ASML in EUR. Yahoo's 25.48 is the window through Mar '26 (25.87), not through
    // Jun '26 (27.55) — one quarter behind, so ours wins. No filed year is tiled here.
    const asml = {
        currency: 'EUR',
        years: [{ date: '2025-12-31', eps: 24.71 }],
        quarters: [{ date: '2025-06-30', eps: 5.9 }, { date: '2025-09-30', eps: 5.48 },
                   { date: '2025-12-31', eps: 7.34 }, { date: '2026-03-31', eps: 7.15 },
                   { date: '2026-06-30', eps: 7.58 }],
    };
    assert.ok(Math.abs(preferSummedTtm(asml, 25.48, 'EUR', {}) - 27.55) < 0.01);
    // ...and converted, when the quote is in another currency.
    assert.ok(Math.abs(preferSummedTtm(asml, 29.45, 'USD', { EUR: 1.1562, USD: 1 }) - 27.55 * 1.1562) < 0.01);
    // Yahoo already on the newest window (every US name): left alone.
    const goodTtm = { currency: 'USD', years: [], quarters: [
        { date: '2025-06-30', eps: 2 }, { date: '2025-09-30', eps: 2 }, { date: '2025-12-31', eps: 2 },
        { date: '2026-03-31', eps: 2 }, { date: '2026-06-30', eps: 3 }] };
    assert.strictEqual(preferSummedTtm(goodTtm, 9, 'USD', {}), null);   // 9 == last4, not prev4
    // Yahoo matching neither window and nothing reconciling: refused, not overridden.
    assert.strictEqual(preferSummedTtm({ ...mhi, years: [] }, 69.97, 'JPY', {}), null);
    // A loss-maker has no meaningful multiple either way.
    assert.strictEqual(preferSummedTtm(mhi, -5, 'JPY', {}), null);
    // Only four quarters: no previous window to test against, and no year tiled.
    assert.strictEqual(preferSummedTtm({ ...mhi, years: [], quarters: mhi.quarters.slice(1) },
        69.97, 'JPY', {}), null);
    // Reconciles, but the difference is rounding — GOOG's case. Yahoo's number stands.
    const goog4 = { currency: 'USD',
        years: [{ date: '2025-12-31', eps: 8 }],
        quarters: [{ date: '2024-12-31', eps: 2 }, { date: '2025-03-31', eps: 2 },
                   { date: '2025-06-30', eps: 2 }, { date: '2025-09-30', eps: 2 },
                   { date: '2025-12-31', eps: 2 }] };
    assert.strictEqual(preferSummedTtm(goog4, 8.02, 'USD', {}), null);      // 0.25% apart
    assert.ok(preferSummedTtm(goog4, 9.0, 'USD', {}) === 8);                // 11% apart -> replaced
    const hole = q4('KRW'); delete hole.quarters[2].eps;
    assert.strictEqual(trailingEpsFromQuarters(hole, 'KRW'), null);               // missing a quarter's EPS -> "–"
    assert.strictEqual(trailingEpsFromQuarters({ currency: 'KRW', quarters: q4('KRW').quarters.slice(1) }, 'KRW'), null); // only 3
    const wide = q4('KRW'); wide.quarters[3].date = '2026-06-30';
    assert.strictEqual(trailingEpsFromQuarters(wide, 'KRW'), null);               // span too long -> not a trailing year

    // Roll the annual forward when a quarter's EPS is missing (real SK Hynix shape: no Q4 EPS).
    const hynix = { currency: 'KRW', years: [{ date: '2025-12-31', eps: 60378 }], quarters: [
        { date: '2025-03-31', eps: 11411 }, { date: '2025-06-30', eps: 9580 },
        { date: '2025-09-30', eps: 17850 }, { date: '2025-12-31' /* no eps */ },
        { date: '2026-03-31', eps: 56670 }] };
    assert.strictEqual(trailingEpsFromQuarters(hynix, 'KRW'), 105637);            // 60378 - 11411 + 56670
    assert.strictEqual(trailingEpsFromQuarters({ ...hynix, years: [] }, 'KRW'), null); // no annual to roll -> "–"
    const staleAnn = { ...hynix, years: [{ date: '2024-12-31', eps: 28419 }] };   // annual a full year behind
    assert.strictEqual(trailingEpsFromQuarters(staleAnn, 'KRW'), null);           // 5 quarters past -> refuse, not a clean roll

    // earningsToFetch: per-ticker, not all-or-nothing.
    const fresh7 = new Date(Date.now() - 3 * 86400e3).toISOString();
    const old7 = new Date(Date.now() - 40 * 86400e3).toISOString();   // past the monthly sweep
    const ok = { currency: 'USD', years: [] };
    const T = ['A', 'B'];
    const v = EARNINGS_V;
    assert.deepStrictEqual(earningsToFetch({ v, updated: null, eps: {} }, T), T);            // never fetched
    assert.deepStrictEqual(earningsToFetch({ v, updated: old7, eps: { A: ok, B: ok } }, T), T); // aged out
    assert.deepStrictEqual(earningsToFetch({ v, updated: fresh7, eps: { A: ok, B: ok } }, T), []); // nothing to do
    // A week old is no longer a sweep: annual figures do not change weekly, and new fiscal years
    // now arrive through the due-window below instead of by re-asking all 63 every 7 days.
    const week = new Date(Date.now() - 8 * 86400e3).toISOString();
    assert.deepStrictEqual(earningsToFetch({ v, updated: week, eps: { A: ok, B: ok } }, T), []);
    // Only the ticker with no entry is fetched — a new holding, or one whose last fetch errored
    // and was deliberately not cached. Retrying it must not drag the other 55 along.
    assert.deepStrictEqual(earningsToFetch({ v, updated: fresh7, eps: { A: ok } }, T), ['B']);
    // An empty-but-present entry is a real answer (ETFs have no earnings) and is NOT refetched.
    assert.deepStrictEqual(
        earningsToFetch({ v, updated: fresh7, eps: { A: ok, B: { currency: null, years: [] } } }, T), []);
    // D142: income on file and EPS in no year is refetched once a day until it fills.
    {
        const now = Date.parse('2026-12-13T12:00:00Z');
        const gap = c => ({ currency: 'JPY', checked: c, years: [{ date: '2025-12-31', nic: 5, ni: 5 }] });
        assert.deepStrictEqual(earningsToFetch({ v, updated: new Date(now).toISOString(), eps: { A: gap('2026-12-12T09:00:00Z') } }, ['A'], now), ['A']);
        assert.deepStrictEqual(earningsToFetch({ v, updated: new Date(now).toISOString(), eps: { A: gap('2026-12-13T09:00:00Z') } }, ['A'], now), [], 'not twice a day');
        // The new codes fill only what the old names left empty, and their values sit in restatedValue.
        const res = [
            { meta: { type: ['annualNetIncome'] }, annualNetIncome: [{ asOfDate: '2025-12-31', reportedValue: { raw: 10 }, currencyCode: 'JPY' }] },
            { meta: { type: ['annualDilutedEPS'] } },
            { meta: { type: ['EQ4P8_12M'] }, EQ4P8_12M: [{ asOfDate: '2025-12-31', restatedValue: { raw: 2.5 } }] },
            { meta: { type: ['annualTotalRevenue'] }, annualTotalRevenue: [{ asOfDate: '2024-12-31', reportedValue: { raw: 90 } }] },
            { meta: { type: ['EQT07_12M'] }, EQT07_12M: [{ asOfDate: '2024-12-31', restatedValue: { raw: 91 } }, { asOfDate: '2025-12-31', restatedValue: { raw: 100 } }] },
            { meta: { type: ['EQ4P8_3M'] }, EQ4P8_3M: [{ asOfDate: '2025-12-31', restatedValue: { raw: 0.7 } }] },
        ];
        const c = collectSeries(res);
        assert.deepStrictEqual(c.rows['2025-12-31'], { ni: 10, eps: 2.5, rev: 100 });
        assert.strictEqual(c.rows['2024-12-31'].rev, 90, 'the old name wins where it sent a value');
        assert.deepStrictEqual([c.qrows['2025-12-31'].eps, c.currency], [0.7, 'JPY']);
    }
    // An older shape forces one full refresh however fresh it is, so new fields actually appear.
    // A per-ticker sniff can't do this job: it cannot tell "never fetched revenue" from "Yahoo
    // has no revenue for this ticker", so the latter would refetch everything, every run.
    assert.deepStrictEqual(earningsToFetch({ v: v - 1, updated: fresh7, eps: { A: ok, B: ok } }, T), T);
    assert.deepStrictEqual(earningsToFetch({ updated: fresh7, eps: { A: ok, B: ok } }, T), T); // unversioned

    // dueForResults: only ask when the next fiscal year is actually overdue.
    const NOW = Date.UTC(2026, 6, 17);                       // 17 Jul 2026
    const withYear = date => ({ currency: 'USD', years: [{ date, eps: 1 }] });
    // FY2025 held, next ends Dec 2026 — nothing to ask for in July.
    assert.strictEqual(dueForResults(withYear('2025-12-31'), NOW), false);
    // FY2024 held: next ended Dec 2025, ~200 days ago and still missing. Worth a look.
    assert.strictEqual(dueForResults(withYear('2024-12-31'), NOW), true);
    // Just ended — inside the reporting lag, nobody has filed yet.
    assert.strictEqual(dueForResults(withYear('2025-07-01'), NOW), false);
    // Given up on: 2 years overdue is not arriving, and must not cost a request a day forever.
    assert.strictEqual(dueForResults(withYear('2023-12-31'), NOW), false);
    // A fund has no results to wait for.
    assert.strictEqual(dueForResults({ currency: null, years: [] }, NOW), false);

    // Quarter-aware: FY held and not annually due, but a quarterly reporter whose next quarter
    // (Mar->Jun 30) is now ~1mo overdue IS due. Same name without the quarter cadence is not.
    // Last REPORTED quarter is Mar 2026, so the next (Jun 30) is what we wait on. Annual is not
    // due at any of these dates (FY2025 held, next ends Dec 2026), isolating the quarter path.
    const qEntry = (...ds) => ({ currency: 'USD', years: [{ date: '2025-12-31', eps: 1 }], quarters: ds.map(d => ({ date: d })) });
    const quarterly = qEntry('2025-12-31', '2026-03-31');
    assert.strictEqual(dueForResults(quarterly, Date.UTC(2026, 6, 10)), false);  // 10 Jul — inside lag
    assert.strictEqual(dueForResults(quarterly, Date.UTC(2026, 7, 15)), true);   // 15 Aug — overdue
    assert.strictEqual(dueForResults(quarterly, Date.UTC(2026, 10, 1)), false);  // 01 Nov — given up
    // Semi-annual reporter (~180-day gap): no phantom quarter projected, ever.
    assert.strictEqual(dueForResults(qEntry('2025-06-30', '2025-12-31'), Date.UTC(2026, 7, 15)), false);
    // One quarter only: cadence unknown, quarter path stays silent.
    assert.strictEqual(dueForResults(qEntry('2026-03-31'), Date.UTC(2026, 7, 15)), false);

    // The due window drives the fetch list, and a daily stamp keeps a stuck ticker cheap.
    const due = { currency: 'USD', years: [{ date: '2024-12-31', eps: 1 }] };
    const notDue = { currency: 'USD', years: [{ date: '2025-12-31', eps: 1 }] };
    const store = u => ({ v, updated: fresh7, eps: { A: due, B: notDue }, ...u });
    assert.deepStrictEqual(earningsToFetch(store(), ['A', 'B'], NOW), ['A']);
    // Checked today already: don't ask again this hour.
    const checkedToday = { ...due, checked: new Date(NOW - 3600e3).toISOString() };
    assert.deepStrictEqual(
        earningsToFetch({ v, updated: fresh7, eps: { A: checkedToday, B: notDue } }, ['A', 'B'], NOW), []);
    // Checked two days ago: look again.
    const checkedOld = { ...due, checked: new Date(NOW - 2 * 86400e3).toISOString() };
    assert.deepStrictEqual(
        earningsToFetch({ v, updated: fresh7, eps: { A: checkedOld, B: notDue } }, ['A', 'B'], NOW), ['A']);

    // mergeEarnings: the repo store outlives Yahoo's ~4-year window.
    const y = (date, eps) => ({ date, eps });
    // A year that has rolled off Yahoo's window is kept, so the history grows past 4.
    assert.deepStrictEqual(
        mergeEarnings({ currency: 'USD', years: [y('2021-12-31', 1), y('2022-12-31', 2)] },
            { currency: 'USD', years: [y('2022-12-31', 2), y('2023-12-31', 3)] }),
        { currency: 'USD', years: [y('2021-12-31', 1), y('2022-12-31', 2), y('2023-12-31', 3)] });
    // A restatement of a year we already hold overwrites it — fresh wins. This is why the
    // monthly sweep still exists (ASML's FY2025 EPS moved 26.26 -> 24.71 after publication).
    assert.deepStrictEqual(
        mergeEarnings({ currency: 'USD', years: [y('2022-12-31', 9)] },
            { currency: 'USD', years: [y('2022-12-31', 3)] }).years,
        [y('2022-12-31', 3)]);
    // ...but merged FIELD by field. Yahoo's per-field windows don't line up, so it hands back a
    // year carrying EPS alone; replacing the year wholesale would delete the revenue the
    // backfill put there. Fresh eps wins, backfilled rev/nic survive.
    assert.deepStrictEqual(
        mergeEarnings(
            { currency: 'HKD', years: [{ date: '2021-12-31', rev: 100, nic: 10 }] },
            { currency: 'HKD', years: [{ date: '2021-12-31', eps: 5 }] }).years,
        [{ date: '2021-12-31', rev: 100, nic: 10, eps: 5 }]);
    // And the reverse: a backfilled top line lands on a year Yahoo only gave EPS for.
    assert.deepStrictEqual(
        mergeEarnings(
            { currency: 'HKD', years: [{ date: '2025-12-31', eps: 2, ni: 20 }] },
            { currency: 'HKD', years: [{ date: '2025-12-31', eps: 2.5 }] }).years,
        [{ date: '2025-12-31', eps: 2.5, ni: 20 }]);
    // An empty fetch never erases history (glitch), but an ETF stays legitimately empty.
    assert.deepStrictEqual(
        mergeEarnings({ currency: 'USD', years: [y('2022-12-31', 2)] }, { currency: null, years: [] }),
        { currency: 'USD', years: [y('2022-12-31', 2)] });

    // Quarters accrete and merge field-by-field just like years, but are capped at the last 8.
    const qtr = (date, rev) => ({ date, rev });
    const nineQ = Array.from({ length: 9 }, (_, i) => qtr(`2024-${String(i + 1).padStart(2, '0')}-01`, i));
    assert.deepStrictEqual(
        mergeEarnings(
            { currency: 'USD', years: [y('2024-12-31', 1)], quarters: [qtr('2024-09-30', 40)] },
            { currency: 'USD', years: [y('2024-12-31', 1)], quarters: [{ date: '2024-09-30', opinc: 8 }, qtr('2024-12-31', 45)] }
        ).quarters,
        [{ date: '2024-09-30', rev: 40, opinc: 8 }, qtr('2024-12-31', 45)]);
    assert.strictEqual(
        mergeEarnings({ currency: 'USD', years: [y('2024-12-31', 1)], quarters: [] },
            { currency: 'USD', years: [y('2024-12-31', 1)], quarters: nineQ }).quarters.length, 8);
    // mergeEarnings never invents a quarters key when neither side has one (a company Yahoo
    // has no quarterly statements for stays keyless, even though fetch now asks for quarters).
    assert.strictEqual('quarters' in
        mergeEarnings({ currency: 'USD', years: [y('2024-12-31', 1)] },
            { currency: 'USD', years: [y('2024-12-31', 1)] }), false);
    assert.deepStrictEqual(
        mergeEarnings({ currency: null, years: [] }, { currency: null, years: [] }),
        { currency: null, years: [] });

    // normaliseEps: rebase every year onto the latest year's share basis via net income.
    // A consistent series is left alone (net income and EPS move together).
    assert.deepStrictEqual(
        normaliseEps([{ eps: 2, ni: 200 }, { eps: 3, ni: 300 }]).map(v => Math.round(v * 1e6) / 1e6),
        [2, 3]);
    // A 3:1 bonus issue Yahoo never restated: the older year's EPS is on the pre-bonus share
    // count (9 on 100 shares) while the latest is post-bonus (4 on 300). Profit merely grew
    // 900 -> 1200, so the older year belongs at 3 per share, not 9. This is the BYD case.
    assert.deepStrictEqual(
        normaliseEps([{ eps: 9, ni: 900 }, { eps: 4, ni: 1200 }]), [3, 4]);
    // No net income anywhere (or no positive anchor) -> fall back to EPS as filed, never NaN.
    assert.deepStrictEqual(normaliseEps([{ eps: 5 }, { eps: 6 }]), [5, 6]);
    assert.deepStrictEqual(normaliseEps([{ eps: -1, ni: -50 }]), [-1]);
    assert.deepStrictEqual(normaliseEps([]), []);
    // A split after the last filed year counts only when today's share count confirms it.
    const tk = { years: [{ date: '2025-03-31', eps: 231.23, ni: 450.4e9 }, { date: '2026-03-31', eps: 279.15, ni: 531.255e9 }] };
    const tkSplit = [{ date: '2026-09-29', ratio: 15 }];
    assert.deepStrictEqual(splitsSinceFiled(tk, tkSplit, 28.34e9), tkSplit);
    assert.strictEqual(splitsSinceFiled(tk, tkSplit, 1.9e9), null, 'share count unchanged: phantom split, or EPS already restated');
    assert.strictEqual(splitsSinceFiled(tk, [{ date: '2026-03-01', ratio: 15 }], 28.34e9), null, 'before the anchor: normaliseEps covers it');
    assert.strictEqual(splitsSinceFiled(tk, [], 28.34e9), null);
    assert.strictEqual(splitsSinceFiled(tk, tkSplit, undefined), null);
    assert.deepStrictEqual(onShareBasis([{ date: '2026-03-31', eps: 279.15 }, { date: '2026-12-31', eps: 20 }, { date: '2026-06-30' }], tkSplit)
        .map(x => x.eps == null ? null : Math.round(x.eps * 100) / 100), [18.61, 20, null]);
    assert.strictEqual(onShareBasis(undefined, tkSplit), undefined);
    assert.strictEqual(onOldBasis(1.85, 1.85, 15), true);
    assert.strictEqual(onOldBasis(0.13, 1.85, 15), false, 'Yahoo restated it: leave it');
    assert.strictEqual(onOldBasis(-1, 1.85, 15), false);

    // troughPe: each close over the latest EPS PUBLISHED by that date; cheapest ratio wins.
    // FY2023 eps 4 public 2024-03-30; FY2024 eps 5 public 2025-03-31; FY2025 eps 6 public
    // 2026-03-31 (fiscal end + 90d).
    const fx = { USD: 1, GBP: 2, JPY: 0.0062 };
    const days = ['2024-02-01', '2024-09-01', '2025-04-11', '2025-09-01'];
    const px   = [        44,           48,           50,           90];
    const usd = { currency: 'USD', years: [
        { date: '2023-12-31', eps: 4 }, { date: '2024-12-31', eps: 5 }, { date: '2025-12-31', eps: 6 }] };
    const tr = troughPe(usd, days, px, 'USD', fx);
    // The Trip.com regression, both halves: the 2025-04-11 close is priced off FY2024's 5
    // (50/5 = 10), NOT FY2025's 6 — those figures were 10 months away. And 2024-02-01's 44
    // predates ANY published year (44/4 = 11 would beat 10), so it is skipped, not priced
    // off earnings from the future.
    assert.strictEqual(tr.peLow, 10);
    assert.strictEqual(tr.lowPrice, 50);
    assert.strictEqual(tr.lowEps, 5);
    assert.strictEqual(tr.lowDate, '2025-04-11');
    // The trough is the cheapest MULTIPLE, not the cheapest price: a later, higher close over
    // newly published higher earnings can be the real low (55/6 = 9.17 beats 50/5 = 10).
    const tr2 = troughPe(usd, [...days, '2026-06-01'], [...px, 55], 'USD', fx);
    assert.ok(Math.abs(tr2.peLow - 55 / 6) < 1e-9);
    assert.strictEqual(tr2.lowDate, '2026-06-01');
    // A published loss voids the multiple from its publication on — it must not fall back to
    // the older profit (1/4 = 0.25 must NOT win), and a history that is all-loss has none.
    const lossy = { currency: 'USD', years: [{ date: '2023-12-31', eps: 4 }, { date: '2024-12-31', eps: -2 }] };
    assert.strictEqual(troughPe(lossy, ['2024-09-01', '2025-09-01'], [48, 1], 'USD', fx).peLow, 12);
    assert.strictEqual(troughPe({ currency: 'USD', years: [{ date: '2024-12-31', eps: -2 }] }, days, px, 'USD', fx), null);
    // A year Yahoo sent without EPS or net income (per-field cap) is transparent, not a void:
    // closes after it still price off the older published figure.
    assert.strictEqual(troughPe(
        { currency: 'USD', years: [{ date: '2023-12-31', eps: 4 }, { date: '2024-12-31', rev: 9e9 }] },
        ['2025-09-01'], [48], 'USD', fx).peLow, 12);
    // No earnings history at all (ETFs, gold, bitcoin) -> null, never NaN.
    assert.strictEqual(troughPe({ currency: 'USD', years: [] }, days, px, 'USD', fx), null);
    assert.strictEqual(troughPe(undefined, days, px, 'USD', fx), null);

    // An ADR quotes in USD but REPORTS in JPY. Dividing the USD price by the raw JPY EPS is
    // the bug that made NTDOY read as +20,000% dear; the EPS must be converted first.
    // 500 JPY EPS -> $3.10, so the post-publication low of 50 is a 16.1x multiple, not 0.1x.
    const adr = troughPe({ currency: 'JPY', years: [{ date: '2024-12-31', eps: 500 }] }, days, px, 'USD', fx);
    assert.ok(Math.abs(adr.lowEps - 3.1) < 1e-9);
    assert.ok(Math.abs(adr.peLow - 50 / 3.1) < 1e-9);
    // Pence falls out of the same FX path with no special case: GBp is GBP/100, so a
    // GBP-reported EPS of 0.5 becomes 50p against a pence-quoted price. 50 / 50 = 1.0x.
    assert.strictEqual(troughPe({ currency: 'GBP', years: [{ date: '2024-12-31', eps: 0.5 }] }, days, px, 'GBp', fx).peLow, 1);
    // No FX rate for the reporting currency -> null, never a wrong multiple.
    assert.strictEqual(troughPe({ currency: 'CNY', years: [{ date: '2024-12-31', eps: 5 }] }, days, px, 'USD', fx), null);


    // ttmSteps: a rolling twelve months as it became public, so the trough is on the SAME basis
    // as the headline P/E. GameStop showed a "cheapest ever" of 23.21x against a current 13.34x —
    // a cheapest dearer than today, which is a category error rather than a rounding one.
    const qs = [
        { end: '2025-04-30', eps: 0.09, filed: '2025-06-10' },
        { end: '2025-07-31', eps: 0.31, filed: '2025-09-09' },
        { end: '2025-10-31', eps: 0.13, filed: '2025-12-09' },
        { end: '2026-01-31', eps: 0.24, filed: '2026-03-24' },
        { end: '2026-04-30', eps: 0.66, filed: '2026-06-11' },
    ];
    const steps = ttmSteps(qs, 1);
    assert.strictEqual(steps.length, 2, 'five quarters give two complete windows');
    // The first window closes when its LAST quarter is filed, not when the window ends.
    assert.strictEqual(steps[0].from, '2026-03-24');
    assert.ok(Math.abs(steps[0].eps - 0.77) < 1e-9, 'the four to Jan 2026 are the audited year');
    assert.strictEqual(steps[1].from, '2026-06-11');
    assert.ok(Math.abs(steps[1].eps - 1.34) < 1e-9, 'and the next window is the current TTM');
    // Fewer than four quarters is not a window; nothing is asserted from a partial year.
    assert.deepStrictEqual(ttmSteps(qs.slice(0, 3), 1), []);
    assert.deepStrictEqual(ttmSteps(null, 1), []);
    // FX applies to the sum exactly as it does to an annual figure.
    assert.ok(Math.abs(ttmSteps(qs, 2)[1].eps - 2.68) < 1e-9);
    // A quarter filed late must not back-date its window: the window opens on the LATEST filing.
    const lateFiled = [...qs.slice(0, 3), { end: '2026-01-31', eps: 0.24, filed: '2026-09-01' }];
    assert.strictEqual(ttmSteps(lateFiled, 1)[0].from, '2026-09-01');

    // publishedEps merges annual and TTM steps, latest publication winning at any date.
    const merged = publishedEps({ currency: 'USD', years: [{ date: '2026-01-31', eps: 0.77 }] },
        'USD', fx, { '2026-01-31': '2026-03-24' }, qs);
    // Float sum, so a tolerance: 0.09+0.31+0.13+0.66 lands on 1.3399999999999999.
    assert.ok(Math.abs(merged[merged.length - 1].eps - 1.34) < 1e-9, 'the June TTM is the newest figure');
    assert.ok(merged.some(k => k.from === '2026-03-24'), 'the annual is still in the series');

// The real filing date beats the flat lag, and the NVDA case is the reason it exists.
    // FY2025 ends 2025-01-31. The 90-day rule makes it public on 2025-05-01; EDGAR says the 10-K
    // was filed 2025-02-26. The close on 2025-04-04 is inside that gap.
    assert.strictEqual(reportedBy('2025-01-31'), '2025-05-01');
    assert.strictEqual(reportedBy('2025-01-31', '2025-02-26'), '2025-02-26');
    const nv = { currency: 'USD', years: [{ date: '2025-01-31', eps: 2.97427 }] };
    const nvDays = ['2025-04-04', '2025-05-02'], nvPx = [94.31, 114.5];
    // Without the real date, the April close is invisible and the low is the first bar after the
    // cutoff — 38.50x, which is an artefact of the rule and not a thing the market did.
    const lagged = troughPe(nv, nvDays, nvPx, 'USD', fx);
    assert.strictEqual(lagged.lowDate, '2025-05-02');
    assert.ok(Math.abs(lagged.peLow - 38.4968) < 0.001);
    // With it, the selloff is priced on earnings that were already public: 31.71x on 4 April.
    const real = troughPe(nv, nvDays, nvPx, 'USD', fx, { '2025-01-31': '2025-02-26' });
    assert.strictEqual(real.lowDate, '2025-04-04');
    assert.ok(Math.abs(real.peLow - 31.71) < 0.01);
    // A date LATER than 90 days is honoured too — a pre-IPO year first appears in the 10-K after
    // listing (PLTR's FY2018 was filed 788 days late), and being late is the safe direction.
    assert.strictEqual(reportedBy('2018-12-31', '2021-02-26'), '2021-02-26');
    assert.strictEqual(troughPe(nv, nvDays, nvPx, 'USD', fx, { '2025-01-31': '2026-01-01' }), null);
    // peBands takes the same route, so the two can never disagree about what was public when.
    assert.strictEqual(peBands(nv, nvDays, nvPx, 'USD', fx, { '2025-01-31': '2025-02-26' }), null);  // <26 weeks

    // peBands: the same point-in-time multiple, sliced by fiscal year instead of minimised.
    // Two full years of weekly closes, flat at 40 except one dip and one spike in each.
    const weeks = (from, n) => Array.from({ length: n }, (_, i) =>
        new Date(new Date(from + 'T00:00:00Z').getTime() + i * 7 * DAY * 1000).toISOString().slice(0, 10));
    const bDays = weeks('2024-01-05', 104);                 // 2024-01-05 .. 2025-12-26
    const bPx = bDays.map(() => 40);
    bPx[bDays.indexOf('2024-07-05')] = 32;                  // FY2024 dip, on FY2023's EPS of 4
    bPx[bDays.indexOf('2024-10-04')] = 60;                  // FY2024 spike
    bPx[bDays.indexOf('2025-02-07')] = 50;                  // FY2025, BEFORE FY2024's EPS is out
    bPx[bDays.indexOf('2025-06-06')] = 50;                  // FY2025, after — same price, cheaper
    const bEntry = { currency: 'USD', years: [
        { date: '2023-12-31', eps: 4 }, { date: '2024-12-31', eps: 5 },
        { date: '2025-12-31', eps: 6 }] };
    // histFrom: where a ticker stops being the company it is now. RSGN.SW carried 37 weeks of
    // VT5 SPAC pricing inside what the app called its five-year distribution, which flattered
    // the percentile the §6.1 signal fires on.
    {
        const hDays = weeks('2024-01-05', 104);
        const hPx = hDays.map(() => 40);
        hPx[hDays.indexOf('2024-07-05')] = 8;            // the 'previous entity' low
        const hEntry = { currency: 'USD', years: [
            { date: '2023-12-31', eps: 4 }, { date: '2024-12-31', eps: 5 }] };

        const whole = peHistory(hEntry, hDays, hPx, 'USD', fx, null, null, null, '2025-12-26');
        const cut = peHistory(hEntry, hDays, hPx, 'USD', fx, null, null, '2024-10-01', '2025-12-26');
        // The cheap week is inside the full window and outside the truncated one.
        assert.ok(whole.horizons.all.low < 3, `expected the 8 low, got ${whole.horizons.all.low}`);
        assert.ok(cut.horizons.all.low > 3, `the pre-cutoff low survived truncation`);
        assert.ok(cut.horizons.all.from >= '2024-10-01', 'window starts at the cutoff');
        assert.ok(cut.horizons.all.weeks < whole.horizons.all.weeks, `truncation dropped weeks`);
        // And the cutoff must not invent history where there is none.
        assert.strictEqual(peHistory(hEntry, hDays, hPx, 'USD', fx, null, null, '2099-01-01', '2025-12-26'), null);
    }
    // D124: the ceiling is the highest price at which today still ranks in the cheapest 10%, so a
    // close AT it must pass §6.1's test (pctile <= 0.10) and a close a tick above must not. Ties
    // included: the closes repeat 31.0 to 50.0, on one EPS of 2.
    {
        const cDays = weeks('2024-01-05', 104);
        const cPx = cDays.map((_, i) => 31 + (i * 7) % 20);
        const cEntry = { currency: 'USD', years: [{ date: '2022-12-31', eps: 2 }] };
        const at = last => { const px = [...cPx]; px[px.length - 1] = last;
            return peHistory(cEntry, cDays, px, 'USD', fx, null, null, null, '2025-12-26'); };
        const h = at(40);
        const { ceiling, p10 } = h.horizons['5y'];
        assert.strictEqual(h.denominator, 2);
        assert.ok(Math.abs(ceiling - p10 * 2) < 1e-9, `ceiling ${ceiling} is p10 ${p10} times EPS 2`);
        assert.ok(at(ceiling).horizons['5y'].pctile <= 0.10, `at the ceiling ${ceiling}: ${at(ceiling).horizons['5y'].pctile}`);
        assert.ok(at(ceiling * 1.001).horizons['5y'].pctile > 0.10, 'a tick above it leaves the decile');
        assert.strictEqual(at(ceiling * 1.3).horizons['5y'].ceiling, ceiling, 'today\'s own price does not move it');
        // After a loss the last multiple is an older week's, on a stale EPS: no ceiling then.
        const loss = peHistory({ currency: 'USD', years: [{ date: '2022-12-31', eps: 2 }, { date: '2024-12-31', eps: -1 }] },
            cDays, cPx, 'USD', fx, null, null, null, '2025-12-26');
        assert.ok(loss && loss.horizons['5y'] && loss.horizons['5y'].ceiling === undefined && loss.denominator === undefined,
            'a voided multiple publishes no ceiling');
    }

    const bands = peBands(bEntry, bDays, bPx, 'USD', fx);
    assert.deepStrictEqual(bands.map(b => b.fy), ['2024', '2025']);
    // The closes stop inside FY2025, so there is no year in progress beyond it to report.
    assert.ok(!bands.some(b => b.partial));
    // FY2024 is priced entirely on FY2023's 4 — its own 5 does not publish until 2025-03-31.
    // Closes before 2024-03-30 have no published EPS at all and are skipped, not back-priced.
    const y24 = bands[0];
    assert.strictEqual(y24.lo, 8);                          // 32 / 4
    assert.strictEqual(y24.hi, 15);                         // 60 / 4
    assert.strictEqual(y24.weeks, bDays.filter(d => d >= '2024-03-30' && d <= '2024-12-31').length);
    // The denominator changes INSIDE a year, when the results land. Two identical closes of 50
    // sit either side of 2025-03-31 and are NOT the same multiple: 12.5x then 10x.
    const y25 = bands[1];
    assert.strictEqual(y25.hi, 12.5);                       // 50 / 4 — February, before the results
    assert.strictEqual(y25.lo, 8);                          // 40 / 5 — the flat weeks after them
    // 12.5 is only reachable through the OLD denominator: on FY2025's own EPS of 6 that same
    // February close would read 8.3x and the year's low 6.7x — a multiple nobody could have
    // paid, because those earnings were fifteen months away.
    // The invariant that keeps the page honest: the cheapest band IS the headline peLow, because
    // both are struck on the same closes and the same published EPS. This only holds because the
    // year IN PROGRESS gets a band too — 13 of 60 names have their all-time low there, and without
    // that row the column's lowest and the peLow beside it would contradict each other.
    const sameLow = (entry, d, px) => assert.ok(Math.abs(
        Math.min(...peBands(entry, d, px, 'USD', fx).map(b => b.lo))
        - troughPe(entry, d, px, 'USD', fx).peLow) < 1e-9, 'cheapest band must equal peLow');
    sameLow(bEntry, bDays, bPx);
    // Now push the series eight months past FY2025 with a crash to 24 — the cheapest multiple in
    // the stock's history (24 / 6 = 4), and it happens in a year nobody has filed yet.
    const pDays = [...bDays, ...weeks('2026-01-02', 35)];
    const pPx = [...bPx, ...Array(35).fill(40)];
    pPx[pDays.indexOf('2026-05-01')] = 24;
    const pBands = peBands(bEntry, pDays, pPx, 'USD', fx);
    assert.deepStrictEqual(pBands.map(b => b.fy), ['2024', '2025', '2026']);
    const inProgress = pBands[2];
    assert.strictEqual(inProgress.partial, true);
    assert.strictEqual(inProgress.end, pDays[pDays.length - 1]);   // to the newest close, not a year end
    assert.strictEqual(inProgress.lo, 4);                          // 24 / 6, FY2025 having published
    sameLow(bEntry, pDays, pPx);
    // Even two weeks into a new fiscal year gets its own row, floor-free: a low struck in the
    // first days of a year must still be inside a band, or the column's cheapest stops being the
    // peLow beside it. Here that fortnight IS the all-time low — 20 over FY2024's published 5,
    // because FY2025's results are still three months away in January.
    const sDays = [...bDays, ...weeks('2026-01-02', 2)];
    const sPx = [...bPx, 40, 20];
    const sBands = peBands(bEntry, sDays, sPx, 'USD', fx);
    assert.deepStrictEqual(sBands.map(b => b.fy), ['2024', '2025', '2026']);
    assert.strictEqual(sBands[2].weeks, 2);
    assert.ok(Math.abs(sBands[2].lo - 20 / 5) < 1e-9);
    sameLow(bEntry, sDays, sPx);
    // "Unfiled" is not always "in progress". Run the closes two and a half years past the last
    // filed year: that is a COMPLETE fiscal year nobody has filed, then a part year. One window
    // for the lot would print 130 weeks under a single year's label (Kansai Electric's case).
    const lDays = [...bDays, ...weeks('2026-01-02', 87)];      // to 2027-08-27
    const lPx = [...bPx, ...Array(87).fill(40)];
    const lBands = peBands(bEntry, lDays, lPx, 'USD', fx);
    assert.deepStrictEqual(lBands.map(b => b.fy), ['2024', '2025', '2026', '2027']);
    assert.ok(!lBands[2].partial);                             // FY2026 ran its full course
    assert.strictEqual(lBands[2].end, '2026-12-31');           // and ends on its own year end
    assert.strictEqual(lBands[3].partial, true);               // FY2027 has not
    assert.strictEqual(lBands[3].end, lDays[lDays.length - 1]);
    assert.ok(lBands[2].weeks <= 53 && lBands[3].weeks <= 53); // neither window overruns a year
    sameLow(bEntry, lDays, lPx);
    // A stub year — fewer than 26 priced weeks — is dropped rather than printed as a range.
    // FY2023 here has only the eight weeks from its EPS publication to its own year end.
    assert.deepStrictEqual(
        peBands({ currency: 'USD', years: [{ date: '2024-02-29', eps: 4 }] },
            bDays, bPx, 'USD', fx),
        null);
    // Same guards as troughPe: no history, no FX rate, no entry -> null, never a wrong band.
    assert.strictEqual(peBands({ currency: 'USD', years: [] }, bDays, bPx, 'USD', fx), null);
    assert.strictEqual(peBands({ currency: 'CNY', years: [{ date: '2024-12-31', eps: 5 }] }, bDays, bPx, 'USD', fx), null);
    assert.strictEqual(peBands(undefined, bDays, bPx, 'USD', fx), null);
    const shaped = shape({
        meta: { regularMarketPrice: 100, currency: 'USD', previousClose: 96 }, timestamp: [],
        indicators: { quote: [{ close: [] }] },
        events: { dividends: { a: { amount: 1.25 }, b: { amount: 0.75 } } },
    });
    assert.strictEqual(shaped.divTTM, 2);
    assert.strictEqual(shaped.divYield, 0.02);
    // Daily move: current vs meta.previousClose = (100 - 96) / 96, a fraction rounded to 4dp.
    assert.strictEqual(shaped['1d'], 0.0417);
    // Prefer meta.previousClose when present...
    assert.strictEqual(dailyMove({ previousClose: 96 }, [90, 95, 100], 100), 0.0417);
    // ...otherwise fall back to the last completed bar (skip the final live/today bar): base 95.
    assert.strictEqual(dailyMove({}, [90, 95, 100], 100), Math.round((5 / 95) * 1e4) / 1e4);
    // Trailing nulls (interior gap) don't confuse the fallback; still skips only the live bar.
    assert.strictEqual(dailyMove({}, [90, 95, null], 95), Math.round((5 / 90) * 1e4) / 1e4);
    // The ARM case: Yahoo left TODAY's daily bar null, so the newest non-null bar is the last
    // COMPLETED session and must be the base — not the one before it. Live 268.93 against
    // 2026-08-10's 267.85 is +0.40%; the old rule skipped to 2026-08-07 and printed -4.83%.
    assert.strictEqual(dailyMove({}, [282.57, 267.85, null], 268.93),
        Math.round((268.93 / 267.85 - 1) * 1e4) / 1e4);
    // With timestamps, today's bar is told by its day on the exchange's clock, not by its value.
    // The three cases of 20 Nov 2026, as Yahoo sent them, each of which read 0.00%:
    {
        const t = iso => Date.parse(iso) / 1000;
        // VUSA.L: price 102.232 against a bar of 102.2325, so the value test kept today's bar as the base.
        assert.strictEqual(dailyMove({ regularMarketTime: t('2026-11-20T16:35:17Z'), gmtoffset: 0 },
            [105.47, 105.71, 102.2325], 102.232, [t('2026-11-18T08:00Z'), t('2026-11-19T08:00Z'), t('2026-11-20T08:00Z')]),
            Math.round((102.232 / 105.71 - 1) * 1e4) / 1e4);
        // A US bar a tick behind the live price mid-session.
        assert.strictEqual(dailyMove({ regularMarketTime: t('2026-11-20T17:20:00Z'), gmtoffset: -18000 },
            [180.64, 125.41], 125.53, [t('2026-11-19T14:30Z'), t('2026-11-20T14:30Z')]),
            Math.round((125.53 / 180.64 - 1) * 1e4) / 1e4);
        // CSL.AX: Friday's session opens at 23:00 UTC on Thursday, and a second bar sits at the last
        // trade. Both are Friday in Sydney; Thursday's close is the one at 23:00 UTC on Wednesday.
        assert.strictEqual(dailyMove({ regularMarketTime: t('2026-11-20T05:21:14Z'), gmtoffset: 39600 },
            [199.85, 197.29, 197.29], 197.29, [t('2026-11-18T23:00Z'), t('2026-11-19T23:00Z'), t('2026-11-20T05:21Z')]),
            Math.round((197.29 / 199.85 - 1) * 1e4) / 1e4);
        // The ARM case still holds: today's bar null, so the newest bar is yesterday's and is the base.
        assert.strictEqual(dailyMove({ regularMarketTime: t('2026-08-11T20:00:00Z'), gmtoffset: -14400 },
            [282.57, 267.85, null], 268.93, [t('2026-08-07T13:30Z'), t('2026-08-10T13:30Z'), t('2026-08-11T13:30Z')]),
            Math.round((268.93 / 267.85 - 1) * 1e4) / 1e4);
        // Before the open the price is yesterday's close, so 1D is yesterday's move, as Yahoo shows it.
        assert.strictEqual(dailyMove({ regularMarketTime: t('2026-11-20T21:00:01Z'), gmtoffset: -18000 },
            [145.98, 125.53], 125.53, [t('2026-11-19T14:30Z'), t('2026-11-20T14:30Z')]),
            Math.round((125.53 / 145.98 - 1) * 1e4) / 1e4);
        // Only today's bar in the window: no base, so no move rather than 0.
        assert.strictEqual(dailyMove({ regularMarketTime: t('2026-11-20T16:00Z'), gmtoffset: 0 }, [100], 101, [t('2026-11-20T08:00Z')]), null);
    }
    // A split half applied voids the moves; a real move, an old split or no split does not.
    const sNow = Date.parse('2026-10-06T20:00:00Z'), tk15 = [{ date: '2026-10-06', ratio: 15 }];
    assert.strictEqual(halfSplit(14.25, tk15, sNow), true);
    assert.strictEqual(halfSplit(0.017, tk15, sNow), false);
    assert.strictEqual(halfSplit(14.25, tk15, sNow + 30 * DAY * 1000), false);
    assert.strictEqual(halfSplit(-0.9, [{ date: '2026-10-06', ratio: 0.1 }], sNow), true, 'reverse split');
    assert.strictEqual(halfSplit(-0.93, tk15, sNow), true, 'price restated, closes not');
    assert.strictEqual(halfSplit(null, tk15, sNow), false);
    assert.strictEqual(halfSplit(14.25, [], sNow), false);

    // A bond fund's YTM, as iShares embeds it: both copies must agree, and a percentage is a fraction.
    const ytmRec = (label, asOfLabel, v = '5.14', d = '20261006') =>
        `{&quot;asOfDate&quot;:${d},&quot;formattedAsOfDate&quot;:&quot;06/Oct/2026&quot;,&quot;formattedValue&quot;:&quot;${v}%&quot;,&quot;label&quot;:&quot;${label}&quot;,&quot;asOfLabel&quot;:&quot;${asOfLabel}&quot;}`;
    assert.deepStrictEqual(isharesYtm(ytmRec('', 'Weighted Average YTM') + ytmRec('Weighted Average YTM', '')),
        { value: 0.0514, asOf: '2026-10-06' });
    assert.strictEqual(isharesYtm(ytmRec('', 'Weighted Average YTM') + ytmRec('Weighted Average YTM', '', '5.20')), null, 'copies disagree');
    assert.strictEqual(isharesYtm(ytmRec('Distribution Yield', '')), null, 'another figure is not the YTM');
    assert.strictEqual(isharesYtm('<html>Access Denied</html>'), null);

    // Withholding by market, then by issuer; an unknown market has no rate rather than a guessed one.
    assert.strictEqual(whtOf('AAPL'), 0.15);
    assert.strictEqual(whtOf('VUSA.L'), 0);
    assert.strictEqual(whtOf('8001.T'), 0.15315);
    assert.strictEqual(whtOf('GRMN'), 0, 'Swiss capital reserves, as IBKR deducted');
    assert.strictEqual(whtOf('NTO.F'), 0.15315, 'Nintendo on Frankfurt is taxed as Japanese');
    assert.strictEqual(whtOf('EUZ.DE'), 0.26375);
    assert.strictEqual(whtOf('X.ZZ'), null);
    // T31's 22 Oct 2026 coupon goes ex seven business days before, on Tuesday 13 Oct; not before it happens.
    assert.deepStrictEqual(giltCoupons({ coupon: 4, maturity: '2031-10-22' }, '2026-10-01', '2026-10-20'), [['2026-10-13', 2]]);
    assert.deepStrictEqual(giltCoupons({ coupon: 4, maturity: '2031-10-22' }, '2026-10-01', '2026-10-10'), []);
    assert.deepStrictEqual(giltCoupons({ coupon: 4, maturity: '2031-10-22' }, '2026-04-01', '2026-10-20').map(e => e[0]), ['2026-04-13', '2026-10-13']);
    assert.deepStrictEqual(giltCoupons({ coupon: null, maturity: '2031-10-22' }, '2026-01-01'), []);
    // A dividend paid before a split this run applied is put on the new share basis; after it, as paid.
    const ev = d => Date.parse(d + 'T12:00:00Z') / 1000;
    assert.deepStrictEqual(perShareOnBasis({ a: { date: ev('2026-09-29'), amount: 1.5 }, b: { date: ev('2026-11-30'), amount: 0.1 } },
        [{ date: '2026-10-07', ratio: 15 }]), [['2026-09-29', 0.1], ['2026-11-30', 0.1]]);
    // A receipt's missing dividends come from its home listing: one Yahoo has a day later is not
    // repeated, one it lacks is converted at that day's rate, one with no rate is left out.
    const jpy = { JPY: { '2026-09-25': 0.00625 } };
    assert.deepStrictEqual(homeDividends([['2025-03-31', 0.0442]], [['2024-09-27', 14], ['2025-03-28', 16], ['2026-09-29', 20]],
        '7012.T', 0.4, d => usdOn(jpy, 'JPY', d)), [['2026-09-29', 20 * 0.4 * 0.00625, '7012.T']]);
    assert.strictEqual(usdOn(jpy, 'JPY', '2026-10-05'), null, 'a rate more than a week old is no rate');
    assert.strictEqual(usdOn({}, 'USD', '2026-10-05'), 1);
    // The bank's fee is a share of the last year's gross; one nobody publishes stays unknown.
    const paid = [{ record: '2026-09-30', gross: 0.1, fee: 0.02, tax: 0.027, bank: 'Citi' }, { record: '2026-03-31', gross: 0.3, fee: 0.06, tax: null, bank: 'Citi' },
        { record: '2025-03-31', gross: 0.1, fee: 0.09, tax: null, bank: 'Citi' }];
    assert.deepStrictEqual(adrCost(paid, 0.15315, Date.parse('2026-12-30')), { fee: 0.2, wht: 0.15315, bank: 'Citi', through: '2026-09-30' });
    assert.strictEqual(adrCost(paid, undefined, Date.parse('2026-12-30')).wht, 0.27, 'the bank\u2019s own rate where IBKR has not shown one');
    assert.deepStrictEqual(adrCost([], undefined), { fee: null, wht: null });

    // Gilts: the coupon from the LSE's name, the DMO's yield, and closes that accrete run to run.
    assert.strictEqual(couponOf('0 1/8% TREASURY GILT 31/01/28'), 0.125);
    assert.strictEqual(couponOf('4% TREASURY GILT 2027'), 4);
    assert.strictEqual(couponOf('4 1/4% TREASURY GILT 07/12/27'), 4.25);
    assert.strictEqual(couponOf('0 1/8% INDEX-LINKED TREASURY GILT 22/03/29'), null, 'index-linked: a real price');
    assert.strictEqual(couponOf(undefined), null);
    assert.strictEqual(grossRedemptionYield(100, 4, '2030-06-07', '2026-06-07'), 0.04, 'at par on a coupon date, the coupon');
    assert(Math.abs(grossRedemptionYield(96, 0, '2027-06-07', '2026-06-07') - 2 * (1 / Math.sqrt(0.96) - 1)) < 1e-5, 'zero coupon');
    // Mid-period at a clean 100 the yield is still ~the coupon — only if accrued is added (without it, ~3.7%).
    assert(Math.abs(grossRedemptionYield(100, 4, '2030-06-07', '2026-09-07') - 0.04) < 1e-4);
    assert.strictEqual(grossRedemptionYield(99, 4, '2026-06-07', '2026-06-08'), null, 'matured');
    assert.strictEqual(settleDay(new Date('2026-10-09T10:00:00Z')), '2026-10-12', 'Friday settles Monday');
    assert.strictEqual(settleDay(new Date('2026-10-08T10:00:00Z')), '2026-10-09');
    const lseJ = { name: '0 1/8% TREASURY GILT 31/01/28', isin: 'GB00BMBL1G81', currency: 'GBP', midPrice: 94.8,
        bid: 94.67, offer: 94.87, lastclose: 94.77, lastclosedate: '2026-10-07T15:35:29.000', maturitydate: '2028-01-31' };
    const gilt = shapeLse(lseJ, { '2026-10-06': 94.6, '2026-10-07': 94.75 }, new Date('2026-10-08T09:00:00Z'));
    assert.deepStrictEqual(gilt.lseCloses, { '2026-10-06': 94.6, '2026-10-07': 94.75, '2026-10-08': 94.8 },
        'today stored at the mid, never at the last trade (94.77)');
    assert.strictEqual(gilt['1d'], Math.round((94.8 / 94.75 - 1) * 1e4) / 1e4, '1D against the last close before today');
    assert.deepStrictEqual(Object.keys(shapeLse(lseJ, gilt.lseCloses, new Date('2026-10-10T09:00:00Z')).lseCloses),
        ['2026-10-06', '2026-10-07', '2026-10-08'], 'a Saturday run stores nothing');
    assert(gilt.bond.ytm > 0.04 && gilt.bond.ytm < 0.043, `TN28 at 94.80 yields ~4.15%, got ${gilt.bond.ytm}`);
    assert.strictEqual(gilt.divYield, Number((0.125 / 94.8).toPrecision(6)), 'running yield');
    assert.throws(() => shapeLse({ ...lseJ, midPrice: null, lastprice: null }), /no GBP price/);
    assert.throws(() => shapeLse({ ...lseJ, currency: 'GBX' }), /no GBP price/);
    // A later run the same day overwrites the day's close; 1D still compares with the day before.
    const gilt2 = shapeLse({ ...lseJ, midPrice: 94.9 }, gilt.lseCloses, new Date('2026-10-08T18:00:00Z'));
    assert.strictEqual(gilt2.lseCloses['2026-10-08'], 94.9);
    assert.strictEqual(gilt2['1d'], Math.round((94.9 / 94.75 - 1) * 1e4) / 1e4);
    // Through onvista (fetchGilt): the coupon arrives as a number, and the close is filed under the
    // day the book was struck. A Friday 06:30 run reads Thursday evening's book: Thursday's close.
    const early = shapeLse({ ...lseJ, coupon: 0.125, at: Date.parse('2026-10-07T16:29:00Z') }, { '2026-10-06': 94.6 }, new Date('2026-10-08T05:30:00Z'));
    assert.deepStrictEqual(early.lseCloses, { '2026-10-06': 94.6, '2026-10-07': 94.8 }, 'filed under the day it was struck, not the run\'s');
    assert.strictEqual(early.at, Math.floor(Date.parse('2026-10-07T16:29:00Z') / 1000), '`at` is when the price was struck');
    assert.strictEqual(early['1d'], Math.round((94.8 / 94.6 - 1) * 1e4) / 1e4, '1D against the close before that day');
    assert.strictEqual(early.divYield, Number((0.125 / 94.8).toPrecision(6)), 'the coupon as given');
    assert.strictEqual(shapeLse({ ...lseJ, coupon: null }, {}, new Date('2026-10-08T09:00:00Z')).bond.coupon, null, 'a linker: no coupon, even with a parsable name');
    assert.ok(shapeLse({ ...lseJ, at: Date.parse('2026-10-09T09:00:00Z') }, {}, new Date('2026-10-08T09:00:00Z')).lseCloses['2026-10-08'],
        'a timestamp in the future is not believed: the run\'s day');
    assert.strictEqual(gilt['7d'], null, 'one day of history: no 7D, let alone 1Y');
    assert.strictEqual(gilt.ytd, null);
    assert.strictEqual(gilt.backfill, undefined, 'no backfill, no label');
    // A backfill (backfill-gilts.js) fills the days before the first mid, and only those.
    const backT31 = { source: 'onvista.de', basis: 'last trade', closes: { '2024-10-07': 99, '2025-10-07': 97, '2025-12-31': 96,
        '2026-10-05': 94.5, '2026-10-06': 94.55, '2026-10-07': 94.7 } };
    assert.deepStrictEqual(withBackfill({ '2026-10-06': 94.6, '2026-10-07': 94.75 }, backT31),
        { '2024-10-07': 99, '2025-10-07': 97, '2025-12-31': 96, '2026-10-05': 94.5, '2026-10-06': 94.6, '2026-10-07': 94.75 },
        'the mids win where both exist');
    assert.deepStrictEqual(withBackfill({ '2026-10-06': 94.6 }, null), { '2026-10-06': 94.6 });
    // A renamed gilt keeps its history: found by ISIN under its old key; a current key always wins.
    const renamed = byIsin({ 'T31.L': { isin: 'GB00BPSNBF73', n: 1 }, 'UKT36.L': { isin: 'GB00BWBR1N39', n: 2 } },
        { 'UKT31.L': 'GB00BPSNBF73', 'UKT36.L': 'GB00BWBR1N39', 'UKT40.L': 'GB0000000000' }, g => g?.isin);
    assert.strictEqual(renamed['UKT31.L'].n, 1);
    assert.strictEqual(renamed['UKT36.L'].n, 2);
    assert.strictEqual(renamed['UKT40.L'], undefined, 'a gilt with no stored entry starts empty');
    const filled = shapeLse(lseJ, { '2026-10-06': 94.6, '2026-10-07': 94.75 }, new Date('2026-10-08T09:00:00Z'), backT31);
    assert.deepStrictEqual(filled.lseCloses, gilt.lseCloses, 'the backfill never enters the store of mids');
    assert.strictEqual(filled['1d'], gilt['1d'], '1D stays mid against mid');
    assert.strictEqual(filled.ytd, Math.round((94.8 / 94.5 - 1) * 1e4) / 1e4, 'YTD from the year\'s first close, a backfilled one');
    assert.ok(filled['1y'] != null, '1Y now has a base');
    assert.deepStrictEqual(filled.backfill, { source: 'onvista.de', basis: 'last trade', from: '2024-10-07', until: '2026-10-06' });
    assert.deepStrictEqual(filled.series.timestamps.map(isoDay), ['2025-12-31', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08'],
        'the daily series is the last year only: 2024 and the day a year back are both outside it');
    // A failed fetch keeps the last price, and its moves still reach back through the backfill.
    const stale = giltSeries(filled.lseCloses, backT31, 94.8, Date.parse('2026-10-11T09:00:00Z'));
    assert.ok(stale['1y'] != null && stale.ytd === filled.ytd, 'stale: moves from the backfill too');
    assert.deepStrictEqual(stale.backfill, filled.backfill);
    assert.strictEqual(giltSeries(filled.lseCloses, null, 94.8, Date.parse('2026-10-11T09:00:00Z')).backfill, undefined);
    const aged = sinceStored({ '7d': 0.01, '1m': 0.02, '3m': 0.03, '6m': 0.04, '1y': 0.05, ytd: 0.06 },
        Date.parse('2026-08-01') / 1000, Date.parse('2026-10-08') / 1000);
    assert.deepStrictEqual(aged, { '7d': 0.01, '1m': 0.02, '3m': null, '6m': null, '1y': null, ytd: null });
    const wq = { price: 95, currency: 'GBP', series: lseSeries({ '2026-09-30': 94, '2026-10-02': 94.5, '2026-10-06': 94.7 }) };
    const wk = weeklyFromDaily(wq, Date.parse('2026-10-08T12:00:00Z') / 1000).series;
    assert.deepStrictEqual(wk.timestamps.map(isoDay), ['2026-10-02', '2026-10-09'], 'stamped on Fridays, like weekEnd');
    assert.deepStrictEqual(wk.closes, [94.5, 95], 'a week is its last close; the current week is live');
    assert.deepStrictEqual(weeklyFromDaily(wq, Date.parse('2026-10-10T12:00:00Z') / 1000).series.closes, [94.5, 94.7],
        'Saturday: the week just ended keeps its close');
    // ...and when today's bar IS present, it equals the live price and is still skipped.
    assert.strictEqual(dailyMove({}, [282.57, 267.85, 268.93], 268.93),
        Math.round((268.93 / 267.85 - 1) * 1e4) / 1e4);
    // Yahoo's closes are float32 while regularMarketPrice is a clean double, so "today's bar" has
    // to be matched with a tolerance. This is 1113.HK exactly as it comes off the wire: without
    // the tolerance the last bar is not recognised as live and the move reads 0%.
    assert.strictEqual(dailyMove({}, [46.68000030517578, 46.41999816894531], 46.42),
        Math.round((46.42 / 46.68000030517578 - 1) * 1e4) / 1e4);
    // No usable base -> null, never a bogus 0%.
    assert.strictEqual(dailyMove({}, [100], 100), null);
    assert.strictEqual(dailyMove({}, [], 100), null);

    // parseQuotes skips symbols with no EPS (indices, some ETFs) rather than writing null.
    const QNOW = Date.UTC(2026, 6, 17);
    const future = Date.UTC(2026, 6, 30) / 1000, past = Date.UTC(2026, 4, 20) / 1000;
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [{ symbol: 'AAPL', epsTrailingTwelveMonths: 6.5, sharesOutstanding: 14.8e9 }, { symbol: '^GSPC' }] } }, QNOW),
        { eps: { AAPL: 6.5 }, earnings: {}, types: {}, session: {}, epsFwd: {}, shares: { AAPL: 14.8e9 } }
    );

    // Freshness: when was the price struck, and has the stock moved since? The extended-hours
    // print is recorded beside the price, never instead of it.
    const CLOSE = 1785280000, AFTER = CLOSE + 7200, BEFORE = CLOSE - 7200;
    const sess = parseQuotes({ quoteResponse: { result: [
        // Reported after the bell and fell 8%: the table's price is already wrong, and says so.
        { symbol: 'AAPL', regularMarketTime: CLOSE, postMarketPrice: 92, postMarketChangePercent: -8, postMarketTime: AFTER },
        // No extended-hours feed at all (Hong Kong, Tokyo, London) — a timestamp, nothing more.
        { symbol: '1211.HK', regularMarketTime: CLOSE },
        // Yahoo keeps handing back LAST session's post-market print; older than the close = ignored.
        { symbol: 'STALE', regularMarketTime: CLOSE, postMarketPrice: 50, postMarketChangePercent: 3, postMarketTime: BEFORE },
        // Pre-market counts under the identical rule — later than the close is all that matters.
        { symbol: 'PREMKT', regularMarketTime: CLOSE, preMarketPrice: 110, preMarketChangePercent: 4.5, preMarketTime: AFTER },
        { symbol: 'NOTHING' },                        // neither field -> no entry at all
    ] } }, QNOW).session;
    // Whole percent -> FRACTION (invariant 3). -8 must become -0.08, never ship as -800%.
    assert.deepStrictEqual(sess.AAPL, { at: CLOSE, ext: { kind: 'post', price: 92, at: AFTER, pct: -0.08 } });
    assert.deepStrictEqual(sess['1211.HK'], { at: CLOSE });
    assert.deepStrictEqual(sess.STALE, { at: CLOSE });          // stale print dropped, time kept
    assert.strictEqual(sess.PREMKT.ext.kind, 'pre');
    assert.strictEqual(sess.PREMKT.ext.pct, 0.045);
    assert.strictEqual(sess.NOTHING, undefined);                // absent, not a half-empty object
    // Both present: the LATER print wins, so a pre-market quote supersedes last night's.
    const both = parseQuotes({ quoteResponse: { result: [{ symbol: 'X', regularMarketTime: CLOSE,
        postMarketPrice: 1, postMarketChangePercent: 1, postMarketTime: AFTER,
        preMarketPrice: 2, preMarketChangePercent: 2, preMarketTime: AFTER + 60 }] } }, QNOW).session;
    assert.strictEqual(both.X.ext.kind, 'pre');
    // A price with no regular timestamp still reports its extended print rather than dropping it.
    const noReg = parseQuotes({ quoteResponse: { result: [{ symbol: 'Y',
        postMarketPrice: 9, postMarketChangePercent: -1.5, postMarketTime: AFTER }] } }, QNOW).session;
    assert.deepStrictEqual(noReg.Y, { ext: { kind: 'post', price: 9, at: AFTER, pct: -0.015 } });
    // quoteType rides along, used to skip fundamentals for non-equities. Even a bogus ETF EPS
    // (VOO reports one) is captured, so the caller keys "operating company?" on type, not EPS.
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [
            { symbol: 'AAPL', quoteType: 'EQUITY', epsTrailingTwelveMonths: 6.5 },
            { symbol: 'VOO', quoteType: 'ETF', epsTrailingTwelveMonths: 25.5 },
            { symbol: '^GSPC', quoteType: 'INDEX' },
        ] } }, QNOW).types,
        { AAPL: 'EQUITY', VOO: 'ETF', '^GSPC': 'INDEX' });

    // Consensus forward EPS: captured when positive, dropped when absent or a loss (no multiple).
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [
            { symbol: 'GOOG', epsForward: 14.78 },
            { symbol: 'KWHIY' },                      // Yahoo has none for this ADR
            { symbol: 'X', epsForward: -1.2 },        // consensus loss
        ] } }, QNOW).epsFwd,
        { GOOG: 14.78 });
    // A split, Yahoo's or declared, is applied where the series still shows its jump, and never twice.
    const sp15 = [{ date: '2026-10-07', ratio: 15 }];
    const dayTs = ['2026-09-30', '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']
        .map(d => Date.parse(d + 'T13:30:00Z') / 1000);
    const raw = [53.05, 50.5, 49.93, null, null, 3.33, 3.34];
    const restated = unsplit(dayTs, raw, sp15);
    assert.deepStrictEqual(restated.map(v => v == null ? null : Math.round(v * 1e4) / 1e4), [3.5367, 3.3667, 3.3287, null, null, 3.33, 3.34]);
    assert.deepStrictEqual(unsplit(dayTs, restated, sp15), restated, 'already restated: no jump, nothing divided twice');
    assert.deepStrictEqual(unsplit(dayTs, [10, 10, 10, null, null, 10, 10], [{ date: '2026-10-07', ratio: 6 }]),
        [10, 10, 10, null, null, 10, 10], 'a split that never happened (BYD) has no jump');
    assert.deepStrictEqual(unsplit(dayTs, [10, 10, 10, null, null, 5, 5], [{ date: '2025-01-07', ratio: 2 }]),
        [10, 10, 10, null, null, 5, 5], 'a fall far from any split is a fall');
    assert.strictEqual(mergeSplits([{ date: '2026-10-07', ratio: 15 }], sp15).length, 1, 'declared and listed: kept once');
    assert.strictEqual(mergeSplits([], sp15).length, 1);
    // HKDU.SW, 21 Dec 2026: the HKD figure as a USD close, on zero volume.
    const hkTs = ['2026-12-16', '2026-12-17', '2026-12-21', '2026-12-22', '2026-12-23'].map(d => Date.parse(d + 'T08:00:00Z') / 1000);
    const hkC = [16.762, 16.88, 132.973, 17.206, 17.472], hkV = [16562, 29260, 0, 35580, 2377], hkDrop = [];
    assert.deepStrictEqual(dropBadCloses(hkTs, hkC, hkV, 17.472, hkDrop), [16.762, 16.88, null, 17.206, 17.472]);
    assert.deepStrictEqual(hkDrop, [['2026-12-21', 132.973]]);
    assert.deepStrictEqual(dropBadCloses(hkTs, [16.762, 16.88, 132.973, null, null], hkV, 17.206), [16.762, 16.88, null, null, null], 'newest bar: judged against the live price');
    assert.deepStrictEqual(dropBadCloses(hkTs.slice(0, 3), hkC.slice(0, 3), hkV, 132.973), hkC.slice(0, 3), 'nothing has reversed yet');
    assert.deepStrictEqual(dropBadCloses(hkTs, hkC, [1, 1, 5, 1, 1], 17.472), hkC, 'it traded: a real spike (GME) stays');
    assert.deepStrictEqual(dropBadCloses(hkTs, [50, 50, 3.33, 3.34, 3.3], [1, 1, 0, 0, 1], 3.3), [50, 50, 3.33, 3.34, 3.3], 'a split does not reverse');
    assert.deepStrictEqual(dropBadCloses(hkTs, [10, 10, 14, 10, 10], [0, 0, 0, 0, 0], 10), [10, 10, 14, 10, 10], 'an index has no volume; an ordinary move stays');
    const hkq = shape({ meta: { symbol: 'HKDU.SW', regularMarketPrice: 17.206, regularMarketTime: hkTs[3] + 3600, gmtoffset: 3600, currency: 'USD' },
        timestamp: hkTs.slice(0, 4), indicators: { quote: [{ close: [16.762, 16.88, 132.973, null], volume: hkV.slice(0, 4) }] }, events: {} }, undefined, (hkTs[4]) * 1000);
    assert.strictEqual(hkq['1d'], Math.round((17.206 / 16.88 - 1) * 1e4) / 1e4, '1D from the last real close, not -87%');
    // TKOMY on 8 Oct 2026: Yahoo's split withdrawn, the raw history back, previousClose per old share.
    const tkNow = Date.parse('2026-10-08T20:00:00Z');
    const tkq = shape({ meta: { symbol: 'TKOMY', regularMarketPrice: 3.33, previousClose: 49.93, currency: 'USD' },
        timestamp: dayTs, indicators: { quote: [{ close: raw }] }, events: {} }, sp15, tkNow);
    assert.strictEqual(tkq['1d'], Math.round((3.33 / (49.93 / 15) - 1) * 1e4) / 1e4, '1D on one basis, not -93%');
    assert.strictEqual(tkq.series.closes[0], 53.05 / 15);
    assert.strictEqual(tkq.splitRecently, true, 'no consensus forward EPS within a year of a split');
    assert.strictEqual(shape({ meta: { symbol: 'X', regularMarketPrice: 10, previousClose: 10 }, timestamp: dayTs,
        indicators: { quote: [{ close: [10, 10, 10, null, null, 10, 10] }] }, events: {} }, undefined, tkNow).splitRecently, false);

    // A future date is the next results date...
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [{ symbol: 'AAPL', earningsTimestamp: future }] } }, QNOW).earnings,
        { AAPL: { date: '2026-07-30' } });
    // ...but Yahoo keeps returning the LAST one once a company has reported and the next is not
    // scheduled (MKS.L in July 2026 returns May 2026). That is not upcoming, so it is dropped.
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [{ symbol: 'MKS.L', earningsTimestamp: past }] } }, QNOW).earnings, {});
    // earningsTimestampStart stands in when the exact timestamp is missing (1113.HK) — and a date
    // reached that way is a projection, so it is flagged even though Yahoo flagged nothing.
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [{ symbol: 'X', earningsTimestampStart: future }] } }, QNOW).earnings,
        { X: { date: '2026-07-30', estimate: true } });
    // The case the `??` used to lose: already reported (past), next one projected (future). The
    // future Start wins over the past timestamp instead of the whole name reading "not scheduled".
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [
            { symbol: 'GOOG', earningsTimestamp: past, earningsTimestampStart: future, isEarningsDateEstimate: false },
        ] } }, QNOW).earnings,
        { GOOG: { date: '2026-07-30', estimate: true } });
    // Both future and equal (NVDA, a confirmed upcoming date): confirmed, not flagged.
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [
            { symbol: 'NVDA', earningsTimestamp: future, earningsTimestampStart: future },
        ] } }, QNOW).earnings,
        { NVDA: { date: '2026-07-30' } });
    // Both past (MC.PA, MKS.L): nothing upcoming, and no stale date passed off as one.
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [
            { symbol: 'MC.PA', earningsTimestamp: past, earningsTimestampStart: past },
        ] } }, QNOW).earnings, {});
    // A guessed date is flagged, not passed off as confirmed.
    assert.deepStrictEqual(
        parseQuotes({ quoteResponse: { result: [{ symbol: 'X', earningsTimestamp: future, isEarningsDateEstimate: true }] } }, QNOW).earnings,
        { X: { date: '2026-07-30', estimate: true } });

    // Fund profile parser: percentages stay fractional, order is Yahoo's, and malformed rows are
    // dropped rather than turning a missing/whole-percent value into a plausible-looking weight.
    assert.deepStrictEqual(shapeFundProfile({
        fundProfile: { feesExpensesInvestment: { annualReportExpenseRatio: { raw: 0.0003 } },
            categoryName: 'Large Blend', family: 'Vanguard' },
        quoteType: { longName: 'Example ETF' },
        topHoldings: { holdings: [
            { symbol: 'NVDA', holdingName: 'NVIDIA Corp', holdingPercent: { raw: 0.075486995 } },
            { symbol: 'BAD', holdingName: 'Bad units', holdingPercent: { raw: 7.5 } },
            { symbol: 'MISS', holdingName: 'Missing weight' },
        ] },
    }), {
        expense: 0.0003, category: 'Large Blend', family: 'Vanguard', name: 'Example ETF',
        holdings: [{ symbol: 'NVDA', name: 'NVIDIA Corp', pct: 0.075487 }],
    });
    assert.deepStrictEqual(shapeFundProfile({ topHoldings: { holdings: [] } }), {});

    // fundsToFetch: fund data moves slowly, so look once and then leave it for 90 days. A cache
    // from before top holdings existed is refreshed once even when its fee is still fresh.
    const FT = '2026-08-18';
    assert.deepStrictEqual(fundsToFetch({}, ['VOO'], FT), ['VOO']);                       // nothing cached
    assert.deepStrictEqual(fundsToFetch({ VOO: { fund: { v: FUND_V, checked: FT } } }, ['VOO'], FT), []);
    assert.deepStrictEqual(fundsToFetch({ VOO: { fund: { v: FUND_V, checked: '2026-06-01' } } }, ['VOO'], FT), []);
    assert.deepStrictEqual(fundsToFetch({ VOO: { fund: { v: FUND_V, checked: '2026-01-01' } } }, ['VOO'], FT), ['VOO']);
    assert.deepStrictEqual(fundsToFetch({ VOO: { fund: { checked: FT } } }, ['VOO'], FT), ['VOO']);
    // A cached fund with no fee (Yahoo had none) is still cached — it must not be re-asked daily.
    assert.deepStrictEqual(fundsToFetch({ VOO: { fund: { v: FUND_V, checked: FT } } }, ['VOO'], FT), []);

    // exDivToFetch: only look when there's a reason, and never twice a day.
    const T2 = '2026-07-17';
    // A future cached date needs no lookup.
    assert.deepStrictEqual(exDivToFetch({ A: { exDiv: '2026-09-01' } }, ['A'], T2), []);
    // No cached date at all -> look.
    assert.deepStrictEqual(exDivToFetch({}, ['A'], T2), ['A']);
    // A passed date -> look (the next may now be announced)...
    assert.deepStrictEqual(exDivToFetch({ A: { exDiv: '2026-05-01' } }, ['A'], T2), ['A']);
    // ...unless already looked today: the annual-payer trap, capped to one look a day.
    assert.deepStrictEqual(
        exDivToFetch({ A: { exDiv: '2026-05-01', exDivChecked: T2 } }, ['A'], T2), []);
    // Checked yesterday -> look again today.
    assert.deepStrictEqual(
        exDivToFetch({ A: { exDiv: '2026-05-01', exDivChecked: '2026-07-16' } }, ['A'], T2), ['A']);
    // Today IS the ex-div date -> not past yet, no lookup.
    assert.deepStrictEqual(exDivToFetch({ A: { exDiv: T2 } }, ['A'], T2), []);

    // mrqToFetch: look only when the cached quarter has aged past the reporting-lag grace, once a
    // day, and never more than the cold-start cap in one run.
    const M = '2026-07-24';
    assert.deepStrictEqual(mrqToFetch({}, ['A'], M), ['A']);                          // no cache -> look
    assert.deepStrictEqual(mrqToFetch({ A: { mrq: '2026-06-30' } }, ['A'], M), []);   // 24 days old -> fresh, skip
    assert.deepStrictEqual(mrqToFetch({ A: { mrq: '2026-03-01' } }, ['A'], M), ['A']); // 145 days old -> stale, look
    assert.deepStrictEqual(                                                            // ...but not twice a day
        mrqToFetch({ A: { mrq: '2026-03-01', mrqChecked: M } }, ['A'], M), []);
    assert.deepStrictEqual(                                                            // checked yesterday -> look again
        mrqToFetch({ A: { mrq: '2026-03-01', mrqChecked: '2026-07-23' } }, ['A'], M), ['A']);
    assert.strictEqual(mrqToFetch({}, Array.from({ length: 20 }, (_, i) => 'T' + i), M).length, MRQ_MAX_PER_RUN); // burst cap
    // Exchanges timestamp the same weekly bar on different UTC days; align both to Friday.
    assert.strictEqual(isoDay(weekEnd(Date.parse('2021-07-11') / 1000)), '2021-07-16');
    assert.strictEqual(isoDay(weekEnd(Date.parse('2021-07-12') / 1000)), '2021-07-16');

    // NAV: two holdings, one priced in HKD, over three trading days. Quantity comes from the
    // TRADES now, not a qty field — navHistory replays the Tradelog rather than back-projecting
    // today's share count.
    const d = ['2026-01-05', '2026-01-06', '2026-01-07'].map(s => Date.parse(s) / 1000);
    const buy = (date, qty, price, currency = 'USD') => ({ date, side: 'BUY', qty, price, currency });
    const q = {
        A: { currency: 'USD', series: { timestamps: d, closes: [10, 11, 12] } },
        B: { currency: 'HKD', series: { timestamps: d, closes: [100, 100, 100] } },
    };
    const hold = [
        { yahoo: 'A', trades: [buy('2026-01-05', 2, 10)] },
        { yahoo: 'B', trades: [buy('2026-01-05', 1, 100, 'HKD')] },
    ];
    const nav = navHistory(hold, q, { USD: 1, HKD: 0.1 });
    assert.deepStrictEqual(nav.values, [30, 32, 34]); // 2*close + 100*0.1

    // The point of the replay: nothing owned yet means nothing on the chart, and the line steps
    // up when you buy. The old proxy drew today's shares back to the start of history — it put
    // the S&P group in Dec 2019 at nearly ten times the real figure.
    const later = navHistory([{ yahoo: 'A', trades: [buy('2026-01-06', 2, 11)] }], q, { USD: 1 });
    assert.deepStrictEqual(later.values, [0, 22, 24]);

    // A gap (holiday) forward-fills rather than dropping the holding to zero.
    const gap = { A: { currency: 'USD', series: { timestamps: d, closes: [10, null, 12] } } };
    assert.deepStrictEqual(
        navHistory([{ yahoo: 'A', trades: [buy('2026-01-05', 1, 10)] }], gap, { USD: 1 }).values,
        [10, 10, 12]);

    // A holding whose history starts late is held flat at its first close, so it adds a
    // constant instead of a fake ramp from zero. Full date range is preserved.
    const late = {
        A: { currency: 'USD', series: { timestamps: d, closes: [10, 10, 10] } },
        B: { currency: 'USD', series: { timestamps: d.slice(2), closes: [5] } },
    };
    const back = navHistory([
        { yahoo: 'A', trades: [buy('2026-01-05', 1, 10)] },
        { yahoo: 'B', trades: [buy('2026-01-05', 1, 5)] },
    ], late, { USD: 1 });
    assert.strictEqual(back.days.length, 3);
    assert.deepStrictEqual(back.values, [15, 15, 15]);

    // alignedCloses keeps leading nulls honest (no backfill) so a single-stock chart
    // starts at the IPO, while interior holiday gaps forward-fill.
    const aligned = alignedCloses(['A', 'B'], late);
    assert.deepStrictEqual(aligned.days.length, 3);
    assert.deepStrictEqual(aligned.closes.A, [10, 10, 10]);
    assert.deepStrictEqual(aligned.closes.B, [null, null, 5]); // null before B's first close
    assert.deepStrictEqual(alignedCloses(['A'], gap).closes.A, [10, 10, 12]);
    // A trailing NULL bar is not a gap to bridge. Yahoo leaves today's daily bar null for every
    // Asian listing, and forward-filling it stamped yesterday's close with today's date — SK Hynix
    // read 1,662,000 on a day it closed at 1,500,000. The live regularMarketPrice IS that close, so
    // the final day takes it rather than the stale carry.
    const D = [d[0], d[1], d[2]];
    const asian = {
        K: { currency: 'KRW', price: 1500000,
             series: { timestamps: D, closes: [1425000, 1662000, null] } },   // today's bar null
        U: { currency: 'USD', price: 341.7,
             series: { timestamps: D, closes: [340, 341.28, 341.7] } },       // today's bar present
    };
    const fixed = alignedCloses(['K', 'U'], asian);
    assert.deepStrictEqual(fixed.closes.K, [1425000, 1662000, 1500000]);   // not 1662000 again
    assert.deepStrictEqual(fixed.closes.U, [340, 341.28, 341.7]);          // real bar untouched

    // Interior gaps still forward-fill — a holiday genuinely has no trade, and the close carries.
    assert.deepStrictEqual(alignedCloses(['K'], {
        K: { currency: 'KRW', price: 999,
             series: { timestamps: D, closes: [10, null, 12] } },
    }).closes.K, [10, 10, 12]);

    // A market shut today: regularMarketPrice IS the previous close, so the patch is a no-op.
    assert.deepStrictEqual(alignedCloses(['K'], {
        K: { currency: 'KRW', price: 1662000,
             series: { timestamps: D, closes: [1425000, 1662000, null] } },
    }).closes.K, [1425000, 1662000, 1662000]);

    // Leading nulls stay null — a stock that had not listed yet must not inherit today's price.
    assert.deepStrictEqual(alignedCloses(['A', 'B'], {
        A: { currency: 'USD', price: 12, series: { timestamps: D, closes: [10, 11, 12] } },
        B: { currency: 'USD', price: 7, series: { timestamps: [d[2]], closes: [null] } },
    }).closes.B, [null, null, null]);

    // The weekly series carries no `price` (fetchWeekly returns {currency, series}), so the patch
    // cannot touch it — and it needs no help: its in-progress bar already tracks live.
    assert.deepStrictEqual(alignedCloses(['W'], {
        W: { currency: 'USD', series: { timestamps: D, closes: [10, 11, null] } },
    }).closes.W, [10, 11, 11]);



    // capitalMetrics cash conversion. Every input is a filed figure; the only question these
    // guard is that the arithmetic and the guards behave on the shapes EDGAR actually returns.
    const capBase = { end: '2025-12-31', assets: 1000, liabCurrent: 200, tax: 20, pretax: 100 };
    const cc = capitalMetrics({ rev: 500, opinc: 100, nic: 50 },
        { ...capBase, cfo: 100, capex: 30 });
    assert.strictEqual(cc.fcf, 70);              // operating cash flow less capex as filed
    assert.strictEqual(cc.cashConv, 1.4);        // 70 / 50
    // A loss year gets the cash figures and NO ratio: dividing by a negative net income turns
    // cash generation into a negative number and reads exactly backwards.
    const lossYr = capitalMetrics({ rev: 500, opinc: -10, nic: -50 },
        { ...capBase, cfo: 100, capex: 30 });
    assert.strictEqual(lossYr.fcf, 70);
    assert.strictEqual(lossYr.cashConv, undefined);
    // Capex untagged: cash flow is still worth having, free cash flow is not inferable.
    const noCapex = capitalMetrics({ rev: 500, opinc: 100, nic: 50 }, { ...capBase, cfo: 100 });
    assert.strictEqual(noCapex.cfo, 100);
    assert.strictEqual(noCapex.fcf, undefined);
    assert.strictEqual(noCapex.cashConv, undefined);
    // A filer with cash flow but nothing else still comes back, rather than being dropped for
    // failing the old roic/gpa/turnover test.
    const cashOnly = capitalMetrics({}, { end: '2025-12-31', assets: 1000, cfo: 100, capex: 30 });
    assert.strictEqual(cashOnly.fcf, 70);
    assert.strictEqual(cashOnly.roic, undefined);

    // ROIC (D104): filed operating income after tax over AVERAGE invested capital, which is total
    // assets less current liabilities less cash, at the opening and closing balance sheets.
    const roicOpen = { assets: 900, liabCurrent: 200, cash: 100 };             // invested 600
    const roicClose = { ...capBase, assets: 1200, cash: 200 };                  // invested 800
    const strict = capitalMetrics({ rev: 500, opinc: 140 }, roicClose, null, roicOpen);
    assert.strictEqual(strict.invested, 700);                                   // (600 + 800) / 2
    assert.ok(Math.abs(strict.roic - 140 * 0.8 / 700) < 1e-12);                 // 20% own tax rate -> 16%
    // No opening balance sheet: no ROIC, rather than one on the closing figure alone.
    assert.strictEqual(capitalMetrics({ opinc: 140 }, roicClose, null, null)?.roic, undefined);
    // Cash missing on either date: no ROIC. Without it the capital is the old, wider measure.
    assert.strictEqual(capitalMetrics({ opinc: 140 }, roicClose, null, { assets: 900, liabCurrent: 200 })?.roic, undefined);
    assert.strictEqual(capitalMetrics({ opinc: 140 }, { ...roicClose, cash: undefined }, null, roicOpen)?.roic, undefined);
    // More cash than operating capital: no meaningful return, so none.
    assert.strictEqual(capitalMetrics({ opinc: 140 }, roicClose, null, { assets: 900, liabCurrent: 200, cash: 800 })?.roic, undefined);
    // No filed operating income (IBM, Nike present none): no ROIC; the other metrics still come back.
    const noOp = capitalMetrics({ rev: 500 }, roicClose, null, roicOpen);
    assert.strictEqual(noOp.roic, undefined);
    assert.ok(noOp.turnover > 0);


    // adjustedYears / the own basis. Every input is a filed figure minus a cited one-off.
    const ayIn = [{ date: '2025-12-31', eps: 2, ni: 100, norm: 100 },
                  { date: '2026-12-31', eps: 3, ni: 150, norm: 150 }];
    const ay = adjustedYears(ayIn, [{ fy: '2026-12-31', amount: 30,
        basis: 'after-tax attributable' }]);
    assert.strictEqual(ay[0].normOwn, 100);          // untouched year falls back to filed ni
    assert.strictEqual(ay[1].normOwn, 120);          // 150 filed less a 30 one-off
    assert.strictEqual(ayIn[1].normOwn, undefined);  // the input array is not mutated
    // Two adjustments in one year add up.
    assert.strictEqual(adjustedYears(ayIn, [{ fy: '2026-12-31', amount: 30,
        basis: 'after-tax attributable' }, { fy: '2026-12-31', amount: 20,
        basis: 'after-tax attributable' }])[1].normOwn, 100);
    // Gross absolute amounts cannot silently cross from pre-tax/consolidated into attributable EPS.
    assert.strictEqual(adjustedYears(ayIn,
        [{ fy: '2026-12-31', amount: 30 }])[1].normOwn, 150);
    // Junk entries are ignored rather than poisoning the year with NaN.
    assert.strictEqual(adjustedYears(ayIn, [{ fy: '2026-12-31' }])[1].normOwn, 150);
    assert.strictEqual(adjustedYears(ayIn, [])[1].normOwn, undefined);   // no adjustments, no basis

    // Per-share adjustments, the form a release actually uses. MWA's was "$0.06 per share".
    const psIn = [{ date: '2026-12-31', eps: 2, ni: 200 }];      // implied 100 shares
    assert.strictEqual(adjustedYears(psIn, [{ fy: '2026-12-31', amountPerShare: 0.5 }])[0].normOwn, 150);
    // Absolute and per-share entries in the same year add together.
    assert.strictEqual(adjustedYears(psIn, [{ fy: '2026-12-31', amount: 20,
        basis: 'after-tax attributable' },
        { fy: '2026-12-31', amountPerShare: 0.3 }])[0].normOwn, 150);
    // No usable share count means the per-share entry is SKIPPED, never guessed at.
    assert.strictEqual(adjustedYears([{ date: '2026-12-31', eps: 0, ni: 200 }],
        [{ fy: '2026-12-31', amountPerShare: 0.5 }])[0].normOwn, 200);
    assert.strictEqual(adjustedYears([{ date: '2026-12-31', eps: -1, ni: -50 }],
        [{ fy: '2026-12-31', amountPerShare: 0.5 }])[0].normOwn, -50);
    // recurringEps reads the field it is told to, so the vendor and own series cannot be confused.
    assert.deepStrictEqual(recurringEps(ay, 'normOwn').map(v => Math.round(v * 100) / 100), [2, 2.4]);
    assert.deepStrictEqual(recurringEps(ay, 'norm').map(v => Math.round(v * 100) / 100), [2, 3]);

    // Fund sector weights: Yahoo's snake_case keys land on the equity sector names, invalid rows are
    // dropped, and an unknown key is kept under its own name rather than silently lost.
    {
        const f = shapeFundProfile({ topHoldings: { sectorWeightings: [
            { technology: { raw: 0.37 } }, { communication_services: { raw: 0.1 } },
            { realestate: { raw: 0.02 } }, { energy: { raw: 1.5 } }, { newsector: { raw: 0.05 } }, {},
        ] } });
        assert.deepStrictEqual(f.sectors, { Technology: 0.37, 'Communication Services': 0.1, 'Real Estate': 0.02, newsector: 0.05 });
        assert.strictEqual(shapeFundProfile({}).sectors, undefined);         // no weights, no key
    }
    // sectorToFetch: every name missing a sector on the first run, then nothing until it ages out.
    {
        const T = '2026-09-11';
        assert.deepStrictEqual(sectorToFetch({}, ['A', 'B'], T), ['A', 'B']);
        assert.deepStrictEqual(sectorToFetch({ A: { sectorChecked: '2026-08-01' } }, ['A'], T), []);    // 41 days: fresh
        assert.deepStrictEqual(sectorToFetch({ A: { sectorChecked: '2026-01-01' } }, ['A'], T), ['A']);  // 253 days: stale
        assert.deepStrictEqual(sectorToFetch({ A: { sectorChecked: T } }, ['A'], T), []);              // never twice a day
    }

    // ownTtmEps: only the CURRENT unfiled year is applied, and only to a positive TTM.
    {
        const entry = { currency: 'USD', years: [{ date: '2025-09-30', ni: 200, eps: 2 }] };   // 100 shares implied
        const R = { USD: 1 };
        assert.strictEqual(ownTtmEps(entry, [{ fy: '2026-09-30', amountPerShare: 0.06 }], 1, 'USD', R), 0.94);
        assert.strictEqual(ownTtmEps(entry, [{ fy: '2026-09-30', amount: 10,
            basis: 'after-tax attributable' }], 1, 'USD', R), 0.9);   // 10 / 100 shares
        assert.strictEqual(ownTtmEps(entry, [{ fy: '2026-09-30', amount: 10 }], 1, 'USD', R), null);
        // A filed year is adjustedYears' job; applying it here too would count it twice.
        assert.strictEqual(ownTtmEps(entry, [{ fy: '2025-09-30', amount: 10 }], 1, 'USD', R), null);
        assert.strictEqual(ownTtmEps(entry, [], 1, 'USD', R), null);
        // A one-off larger than the earnings leaves no meaningful multiple.
        assert.strictEqual(ownTtmEps(entry, [{ fy: '2026-09-30', amountPerShare: 2 }], 1, 'USD', R), null);
        assert.strictEqual(ownTtmEps(entry, [{ fy: '2026-09-30', amountPerShare: 0.5,
            arithmetic: false }], 1, 'USD', R), null);
    }

    // Direct company-adjusted quarters: four sourced, consecutive periods produce the TTM;
    // a missing source or quarter refuses rather than presenting a partial research figure.
    {
        const rec = { basis: 'company-adjusted diluted EPS', quarters: [
            { end: '2025-09-30', eps: 0.87, source: 'a' },
            { end: '2025-12-31', eps: 0.87, source: 'b' },
            { end: '2026-03-31', eps: 1.08, source: 'c' },
            { end: '2026-06-30', eps: 0.97, source: 'd' },
        ] };
        assert.strictEqual(researchTtm(rec).eps, 3.79);
        // D70: half-years, derived quarters, and the issuer's currency.
        {
            const R = { USD: 1, GBP: 1.35 };
            const azn = { basis: 'Core EPS', ccy: 'USD', quarters: [
                { end: '2025-09-30', eps: 2.38, source: 's', derived: '9M 7.04 less H1 4.66' },
                { end: '2025-12-31', eps: 2.12, source: 's' },
                { end: '2026-06-30', eps: 5.21, months: 6, source: 's' },
                { end: '2026-06-30', eps: 2.63, source: 's' },          // Q2 alone: overlaps H1, no Q1 beside it
            ] };
            const r = researchTtm(azn, 'GBp', R);
            // 9.71 USD per share in pence: 9.71 / 1.35 * 100.
            assert.ok(Math.abs(r.eps - 9.71 / 1.35 * 100) < 0.01, 'USD Core EPS converted into GBp');
            assert.deepStrictEqual(r.periods.map(p => p.months), [3, 3, 6]);
            assert.strictEqual(r.periods[0].derived, '9M 7.04 less H1 4.66');
            // Two half-years make a year; a gap does not.
            const halves = { basis: 'b', quarters: [{ end: '2025-12-31', eps: 1, months: 6, source: 's' }, { end: '2026-06-30', eps: 1.2, months: 6, source: 's' }] };
            assert.strictEqual(researchTtm(halves, 'USD', R).eps, 2.2);
            assert.strictEqual(researchTtm({ ...halves, quarters: [halves.quarters[1], { end: '2025-09-30', eps: 1, months: 6, source: 's' }] }, 'USD', R), null);
            // Nine months is not a year.
            assert.strictEqual(researchTtm({ basis: 'b', quarters: azn.quarters.slice(0, 2).concat([azn.quarters[3]]) }, 'USD', R), null);
        }
        assert.strictEqual(researchTtm(rec).through, '2026-06-30');
        assert.strictEqual(researchTtm({ ...rec, quarters: rec.quarters.slice(1) }), null);
        assert.strictEqual(researchTtm({ ...rec, quarters: rec.quarters.map((q, i) => i ? q : { ...q, source: '' }) }), null);
    }
    // ocfEntry: cash per share on the latest year's share count, matched within a fortnight.
    {
        const entry = { currency: 'USD', years: [
            { date: '2024-12-31', ni: 50, eps: 0.5 }, { date: '2025-12-31', ni: 100, eps: 1 } ] };   // 100 shares
        const cap = { '2025-01-02': { cfo: 80 }, '2025-12-28': { cfo: 150 } };
        const o = ocfEntry(entry, cap);
        assert.deepStrictEqual(o.years.map(y => y.eps), [0.8, 1.5]);
        // normaliseEps on that shape returns the same per-share figures, so peHistory prices it as-is.
        assert.deepStrictEqual(normaliseEps(o.years), [0.8, 1.5]);
        assert.strictEqual(ocfEntry(entry, { '2025-06-30': { cfo: 1 } }), null, 'no year within a fortnight');
        assert.strictEqual(ocfEntry({ years: [{ date: '2025-12-31', ni: -5, eps: -1 }] }, cap), null, 'no share anchor');
    }
    console.log('selftest ok');
}

if (process.argv[2] === '--selftest') selftest();
else main().catch(e => { console.error(e.message); process.exit(1); });
