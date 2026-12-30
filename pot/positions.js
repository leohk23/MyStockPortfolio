#!/usr/bin/env node
// `npm run pot-book` — derive the pot's own book from the two places that already record it.
//
// Nothing here is hand-maintained. Leo records a decision where he records every other trade,
// in Tradelog.xlsx, by putting the proposal id in the `Pot` column; the thesis being tested is
// in the proposal file the id names. So this reads holdings.json (extracted from the workbook)
// and pot/proposals/*.md, and writes pot/positions.json.
//
// Why derive rather than maintain: a second ledger is a second thing to forget. The pot went
// nine proposals and two days with an empty positions.json precisely because keeping it current
// was a separate act of bookkeeping nobody had a reason to perform.
//
// A proposal's state is therefore a FACT about the workbook, not an opinion:
//
//   accepted  a pot trade names this proposal id
//   expired   no trade, and 14 days have passed, or results, or a fall of 10% (D102), or a price
//             above its ceiling (D124; 5% above its limit before it, D109)
//   open      no trade yet, and still inside that life
//   withdrawn the Deep dive's second reader took it back before Leo saw it (D95)
//   obsolete  written before the pot was funded and never bought (D97): free to be proposed again
//
// "Rejected" is deliberately absent. Not buying something is not an event, and inventing a
// ceremony for it would mean a decision to record every time the answer is no.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const p = f => path.join(ROOT, f);
const read = (f, d = null) => { try { return JSON.parse(fs.readFileSync(p(f), 'utf8')); } catch { return d; } };

// ---------------------------------------------------------------- the proposal contract
//
// Parsed out of the markdown rather than duplicated into JSON, so the file a human reads and the
// record a machine checks cannot disagree. Anything absent comes back null and is reported as a
// gap; guessing a falsifier would be worse than admitting the proposal did not carry one.
const CCY = /(?:US\$|HK\$|£|GBP|\$|USD|CHF|HKD|€|EUR|¥|JPY)/;

// A day limit is the only part of an order that can go stale on its own. Proposals phrase it
// "day limit @ $220.00", "limit $102.40" or "limit €26.03 per share"; requiring "day limit" read
// none of the last two, so 13 of 20 scored rows could never expire (Review, 8 Oct 2026). The
// decimals are matched explicitly so a sentence's full stop is not swallowed: "@ $220.00."
// captured as "220.00." and Number() turned it into NaN.
function limitOf(order) {
    const m = String(order || '').match(new RegExp('\\blimit(?:\\s+price)?(?:\\s+of)?\\s*@?\\s*\\**\\s*'
        + CCY.source + '?\\s*(\\d[\\d,]*(?:\\.\\d+)?)', 'i'));
    return m ? Number(m[1].replace(/,/g, '')) : null;
}
// D124: P1's **Ceiling:** and **Price when written:** lines, each a price in the listing's own units,
// written first on its line: "**Ceiling:** €14.57: P/E at its 10th percentile...".
function labelledPrice(order, label) {
    const m = String(order || '').match(new RegExp('\\*\\*' + label + ':?\\*\\*[:\\s]*\\**\\s*'
        + CCY.source + '?\\s*(\\d[\\d,]*(?:\\.\\d+)?)', 'i'));
    return m ? Number(m[1].replace(/,/g, '')) : null;
}

const WITHDRAWN = /\*\*Withdrawn by the second reader:?\*\*[:\s]*([^\n]+)/i;   // D95

// D99, D128: a proposal sits in one of pot/proposals' folders by its state; its id is its file name
// whichever, so a Tradelog `Pot` cell and every positions.json reference survive a move. Only
// proposal-files.js knows the folders.
const proposalFiles = require('./proposal-files');
const proposalPath = file => p(proposalFiles.find(file) || proposalFiles.FOLDERS.current + '/' + file);

function parseProposal(file) {
    let md;
    try { md = fs.readFileSync(proposalPath(file), 'utf8'); } catch { return null; }
    const section = n => {
        // `$` cannot end this: the `m` flag makes it match every LINE end, so the lazy group
        // matched nothing at all. `(?![\s\S])` is the real end of the string.
        const m = md.match(new RegExp('^## ' + n + '\\.[^\\n]*\\n([\\s\\S]*?)(?=\\n## |(?![\\s\\S]))', 'm'));
        return m ? m[1].trim() : '';
    };
    const order = section(1);
    const falsifier = section(3);
    const line = (body, label) => {
        const m = body.match(new RegExp('\\*\\*' + label + ':?\\*\\*[:\\s]*([\\s\\S]*?)(?=\\n\\*\\*|$)', 'i'));
        return m ? m[1].replace(/\s+/g, ' ').trim() : null;
    };
    const limit = limitOf(order);
    // Proposals write the review date either way round, so normalise to ISO — a date the Review
    // lane cannot compare is the same as no date at all.
    const s4 = section(4);
    const iso = (s4.match(/\b(\d{4}-\d{2}-\d{2})\b/) || [])[1];
    const words = (s4.match(/\b(\d{1,2}\s+[A-Z][a-z]+\s+\d{4})\b/) || [])[1];
    const reviewBy = iso || (words && !isNaN(Date.parse(words))
        ? new Date(words + ' UTC').toISOString().slice(0, 10) : null);
    // D102: the next results date P1 states, which ends the proposal where Yahoo has none.
    const stated = (md.match(/\*\*Next results:?\*\*[:\s]*\**\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\s+[A-Z][a-z]+\s+\d{4})/) || [])[1];
    const nextResults = stated && !isNaN(Date.parse(/-/.test(stated) ? stated : stated + ' UTC'))
        ? new Date(/-/.test(stated) ? stated + 'T00:00:00Z' : stated + ' UTC').toISOString().slice(0, 10) : null;
    return {
        ticker: file.replace(/\.md$/, '').replace(/^\d{4}-\d{2}-\d{2}(-\d{4})?-/, ''),
        written: file.slice(0, 10),
        nextResults,
        side: /\bSELL\b/.test(order) ? 'SELL' : 'BUY',
        limit,
        // D124: the most the order pays, and the price the case was argued at. Absent on a proposal
        // from before the ceiling, whose limit was that day's close and stands for both. Only
        // written when present: this file is resent on every Deep dive turn.
        ...(c => c != null ? { ceiling: c } : {})(labelledPrice(order, 'Ceiling')),
        ...(c => c != null ? { pricedAt: c } : {})(labelledPrice(order, 'Price when written')),
        // D136: P1's `**Route:** thesis-led (T3)`. Absent is §6.1's route; only the other is written.
        ...(m => m ? { route: 'thesis', theses: m[1].match(/\bT\d+\b/g) || [] } : {})(
            order.match(/\*\*Route:?\*\*[:\s]*thesis-led\b([^\n]*)/i)),
        // Two tiers since 30 Aug. Older proposals carry one unlabelled paragraph; keep it as the
        // break, because that is what a single-threshold falsifier always meant.
        warning: line(falsifier, 'Warning'),
        break: line(falsifier, 'Break') || (falsifier && !/\*\*Warning/i.test(falsifier)
            ? falsifier.replace(/\s+/g, ' ').trim() : null),
        reviewBy,
        // Why a name is proposed again inside its two weeks (D93): new results or a filing, or a
        // changed case. A cheaper limit needs no line; the arithmetic below checks it.
        reproposed: (md.match(/\*\*Re-proposed:?\*\*[:\s]*([^\n]+)/i) || [])[1]?.trim() || null,
        // D95: the examiner took it back before it reached Leo. The file and its text are kept.
        withdrawn: (md.match(WITHDRAWN) || [])[1]?.trim() || null,
        // P6's one risk, with its label: written "(`financial`)" or "(financial)" (117 proposals).
        // To the end of its paragraph, not its line: some proposals wrap it, and BN.PA's read
        // "...so the +3% to +5%" when cut at the newline.
        dominantRisk: (m => m ? { category: m[1].toLowerCase(), text: m[2].replace(/\s+/g, ' ').trim() } : null)(
            md.match(/\*\*Dominant risk \(`?([a-z]+)`?\):?\*\*[:\s]*([\s\S]*?)(?=\n\s*\n|\n\*\*|\n## |\n```|(?![\s\S]))/i)),
        // D94: how this proposal answers the risks earlier proposals of the same name named.
        earlierRisks: (md.match(/\*\*Earlier risks:?\*\*[:\s]*([\s\S]*?)(?=\n\*\*|\n## |\n```|(?![\s\S]))/i) || [])[1]
            ?.replace(/\s+/g, ' ').trim() || null,
    };
}

// ---------------------------------------------------------------- earlier risks (D94)
//
// The Deep dive found Halma's real risk on 16 Oct: one hyperscaler, 20% of group revenue, and a
// falsifier on photonics growth. Each later run started from scratch (D15 tells it to ignore earlier
// drafts), framed the risk as cash against acquisitions, searched only that, and by 23 Oct the
// proposal did not mention the customer at all. A finding one run makes has to bind the next.
//
// So a proposal for a name proposed before must answer every DISTINCT dominant risk an earlier
// proposal named, one per label (financial, competitive, secular, accounting, regulatory): still
// the dominant one, demoted and why, or retired and on what evidence. Every label, not just the last
// proposal's, because answering only the last one lets one weak run break the chain: 24 Oct would
// have answered 23 Oct, which never mentioned photonics. This collects them, newest text per label
// with the falsifier its proposal wrote, and marks a proposal whose **Earlier risks:** block leaves
// a label out. The judgement inside the answer is the lane's; only its presence is checked.
//
// A no-order record (ticker "none", §4.4) names no company, so neither rule follows it (D121). Each
// day's no-order record was being judged against the last as one name: by 12 Nov, ten were "re-
// proposed inside two weeks" and nine "left an earlier risk unanswered" under Needs you, every one
// of them noise, and `cooldown` held "none" as if it were a ticker standing.
const NO_ORDER = 'none';
function riskHistory(proposals, rejected = new Set()) {
    const byTicker = new Map(), missing = new Map();
    for (const p of [...proposals].filter(x => x.ticker !== NO_ORDER).sort((a, b) => a.id.localeCompare(b.id))) {
        const risks = byTicker.get(p.ticker) || new Map();
        if (p.written >= REPROPOSE_FROM && risks.size) {
            const said = (p.earlierRisks || '').toLowerCase();
            const gaps = [...risks].filter(([c]) => !new RegExp('\\b' + c + '\\b').test(said));
            if (gaps.length) missing.set(p.id, gaps.map(([category, r]) => ({ category, id: r.id })));
        }
        // Its falsifier is that proposal's own `warning` and `break`, in `proposals` beside this:
        // copying the text here added 35KB to a file every Deep dive turn resends.
        if (p.dominantRisk) risks.set(p.dominantRisk.category, { text: p.dominantRisk.text, id: p.id });
        byTicker.set(p.ticker, risks);
    }
    const history = {};
    for (const [ticker, risks] of byTicker) {
        if (risks.size && !rejected.has(ticker)) history[ticker] = [...risks].map(([category, r]) => ({ category, ...r }));
    }
    return { history, missing };
}

// ---------------------------------------------------------------- the re-proposal rule (D93)
//
// 156 proposals to 23 Oct 2026, 10 acted on: MWA was proposed 34 times, BN.PA 13 (every one
// expired), YUMC 13 before Leo rejected it, and the last fortnight was 27 proposals on 6 names. Each
// repeat is a full Deep dive re-arguing a name Leo has already seen. So, Leo's numbers: for TWO WEEKS
// after a name's last buy proposal, a fresh one needs a limit at least 5% below that one (since D124,
// a price when written 5% below the one it was written at), or new
// results or a filing since, or a changed case, stated in a `**Re-proposed:**` line. Otherwise the
// ranking says STANDS and points at the proposal already written. Ranking itself stays blind (D15).
//
// Worked out here rather than by the lane, because it is arithmetic on limits in each listing's own
// units (pence for London) and a lane doing it by hand is how a 100x slips in. The lane reads
// `cooldown`; the report flags a proposal that broke the rule. Only proposals written from the day
// the rule began are judged: the history before it was written under D15 and is not a breach.
const REPROPOSE_DAYS = 14, REPROPOSE_DROP = 0.05, REPROPOSE_FROM = '2026-10-26';
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// D102: how long an unbought proposal stays open. Leo cannot always read or place one the day it
// is written, so it is not a day order: it stays open for the same 14 days its name stands under
// D93, and ends early once the numbers it was written on stop holding: on the company's next
// results, or a price more than 10% below its limit. The limit, not the price that day, because it
// is the price the proposal agreed to pay. (Since D124 the limit is the ceiling, above the price,
// so the fall is measured from the price it was written at; see below.) So a name either has a proposal Leo can still act on, or
// is free to be proposed fresh; never both blocked and expired. Expiry is final, which is why an
// early one is carried from the last book: a price that recovers does not make stale numbers good.
// `resultsDue` is the earlier of the quote's next results date and the one the proposal states
// (**Next results:**, for the London and Paris names Yahoo has none for), after the day it was
// written: results that day are taken as in it. Refreshed while still ahead (an estimate moves),
// and kept once passed (the quote then drops it). A proposal first seen after results already
// passed, with no stated date, cannot know of them; the 14 days still bound it.
//
// D109: and a price more than 5% ABOVE the limit ends it too, as out of reach (`above`). The limit
// is the price the case was argued at, so an order that far under the market will not fill, and
// whether the case holds at the higher price is a question for a fresh Deep dive. MWA's 21 Oct
// limit was that day's close; by 3 Nov the price was 7.8% over it and D93 still blocked a second
// look. `expiredOn` dates an early end, so reproposalRule can free the name from that day.
// `beforeResults` marks a proposal written within three days of results it could not have seen
// (D109: such a name is WAIT, not PROPOSE); judged from 4 Nov, so history is not called a breach.
//
// D124: a proposal with a ceiling ends when the price passes it (`ceiling`): the name has left the
// cheapest 10% (§6.1), which is what the order stood on. Its limit is the ceiling, not that day's
// price, so the fall is measured from the price it was written at (`pricedAt`); 10% under a ceiling
// that sits above the price would end it on a small dip. One without a ceiling keeps D109's 5%.
const FALL_BELOW_LIMIT = 0.10, ABOVE_LIMIT = 0.05, RESULTS_WAIT_DAYS = 3, RESULTS_WAIT_FROM = '2026-11-04';
// The price a proposal was argued at: stated since D124, and before it the limit, which was that day's close.
const writtenAt = p => p.pricedAt ?? p.limit ?? null;
function openLife(p, before, quote, px, today) {
    const next = [quote?.earnings?.date, p.nextResults].filter(d => d > p.written).sort()[0];
    const resultsDue = before?.resultsDue && before.resultsDue <= today ? before.resultsDue : next || before?.resultsDue || null;
    const until = addDays(p.written, REPROPOSE_DAYS);
    const buy = p.side === 'BUY' && px != null, anchor = writtenAt(p);
    const outOfReach = !buy ? null : p.ceiling ? (px > p.ceiling ? 'ceiling' : null)
        : p.limit && px > p.limit * (1 + ABOVE_LIMIT) ? 'above' : null;
    let expiredBy = before?.state === 'expired' && before.expiredBy !== 'days' ? before.expiredBy : null;
    if (!expiredBy) expiredBy = today >= until ? 'days'
        : resultsDue && today >= resultsDue ? 'results'
            : buy && anchor && px < anchor * (1 - FALL_BELOW_LIMIT) ? 'fall' : outOfReach;
    const expiredOn = expiredBy && expiredBy !== 'days' ? before?.expiredOn || today : null;
    const early = p.side === 'BUY' && p.written >= RESULTS_WAIT_FROM && resultsDue
        && resultsDue <= addDays(p.written, RESULTS_WAIT_DAYS);
    const lastDay = addDays([until, resultsDue].filter(Boolean).sort()[0], -1);
    return { validUntil: lastDay, ...(resultsDue ? { resultsDue } : {}), ...(expiredBy ? { expiredBy } : {}),
        ...(expiredOn ? { expiredOn } : {}), ...(early ? { beforeResults: resultsDue } : {}) };
}
// The day a proposal's D93 window closes: its 14 days, or earlier if it ended out of reach (D109)
// or was bought (D120). Out of reach applies only to an unbought one: an order that filled was never
// out of reach, whatever the price did after. A fill ends the window on the trade date, because Leo
// has decided it, so adding to the name is a top-up for §4.5a, not a repeat for D93. RMD, bought on
// 2 Nov from its 31 Oct proposal, read STANDS until 14 Nov with its filled order called "still open".
const OUT_OF_REACH = new Set(['above', 'ceiling']);       // D109, D124
const windowEnd = q => [addDays(q.written, REPROPOSE_DAYS),
    OUT_OF_REACH.has(q.expiredBy) && q.state === 'expired' ? q.expiredOn : null,
    q.state === 'accepted' ? q.executed?.date : null].filter(Boolean).sort()[0];
// A reason that is not price must name what changed; "price" alone is checked against the bar.
const REASON = /result|filing|10-[KQ]|20-F|annual report|interim|guidance|announce|case|thesis|falsifier/i;
// D93's bar, 5% under the price the last proposal was written at, in the listing's own units.
const barOf = q => writtenAt(q) != null ? Number((writtenAt(q) * (1 - REPROPOSE_DROP)).toFixed(4)) : null;

function reproposalRule(proposals, today, rejected = new Set()) {
    // A proposal the second reader withdrew never reached Leo, so it opens no window (D95).
    // Nor does a no-order record, which names no company (D121).
    const buys = proposals.filter(p => p.side === 'BUY' && p.ticker !== NO_ORDER && p.state !== 'withdrawn')
        .sort((a, b) => a.id.localeCompare(b.id));
    const last = new Map(), breaches = new Map();
    for (const p of buys) {
        const q = last.get(p.ticker);
        // D124: price against price. A ceiling proposal's limit is the decile's edge, which moves
        // only with the figures, so comparing limits would almost never let a cheaper one through.
        if (q && p.written < windowEnd(q) && p.written >= REPROPOSE_FROM) {
            const bar = barOf(q);
            const cheaper = bar != null && writtenAt(p) != null && writtenAt(p) <= bar;
            if (!cheaper && !(p.reproposed && REASON.test(p.reproposed))) breaches.set(p.id, { after: q.id, bar });
        }
        last.set(p.ticker, p);
    }
    const cooldown = {};
    for (const [ticker, q] of last) {
        const until = windowEnd(q);
        if (today >= until || rejected.has(ticker)) continue;
        cooldown[ticker] = { last: q.id, limit: q.limit, ...(q.ceiling != null ? { ceiling: q.ceiling } : {}),
            price: writtenAt(q), until, below: barOf(q) };
    }
    return { cooldown, breaches };
}

// ---------------------------------------------------------------- the ceiling, checked (D124)
//
// A lane copies its ceiling from signals.json into P1, and a copy is where pence become pounds.
// So the first book to see a buy proposal records the two ceilings the bot was publishing then
// (`ceilingSeen`, carried after, since the edge moves as weeks roll), and the proposal's must match
// one of them within 2%. The price it was written at must be within 15% of the quote then: a slip
// of units, not a move, is what that catches. Each gap goes in `orderIssues`, listed under Needs you.
const CEILING_FROM = '2026-11-15', CEILING_MATCH = 0.02, PRICE_MATCH = 0.15;
function orderIssues(p, seen) {
    const near = (a, b, tol) => a > 0 && b > 0 && Math.abs(a / b - 1) <= tol;
    const issues = [];
    if (p.ceiling == null) issues.push('P1 has no **Ceiling:** line');
    if (p.pricedAt == null) issues.push('P1 has no **Price when written:** line');
    if (p.limit == null) issues.push('the order has no limit');
    else if (p.ceiling != null && p.limit > p.ceiling) issues.push(`its limit ${p.limit} is above its ceiling ${p.ceiling}`);
    // D136: a thesis-led buy's ceiling is its forward limit, not §6.1's decile edge.
    if (p.route === 'thesis') {
        if (p.ceiling != null && seen.forward > 0 && !near(p.ceiling, seen.forward, CEILING_MATCH))
            issues.push(`its ceiling ${p.ceiling} is not the forward limit the bot published on ${seen.on} (${seen.forward})`);
    } else if (p.ceiling != null && (seen.earnings || seen.cash) && !near(p.ceiling, seen.earnings, CEILING_MATCH) && !near(p.ceiling, seen.cash, CEILING_MATCH))
        issues.push(`its ceiling ${p.ceiling} matches neither ceiling the bot published on ${seen.on} (P/E ${seen.earnings ?? '–'}, P/OCF ${seen.cash ?? '–'})`);
    if (p.pricedAt != null && seen.price > 0 && !near(p.pricedAt, seen.price, PRICE_MATCH))
        issues.push(`its price when written, ${p.pricedAt}, is far from the quote's ${seen.price} on ${seen.on}`);
    return issues;
}

// ---------------------------------------------------------------- what the workbook says
//
// Every trade whose Pot column is set. `pot` holds the proposal id, or "Y" where there is no
// proposal behind it (the §11.1 standing order buys VUAG without one).
function potTrades(holdings) {
    const out = [];
    for (const h of holdings || []) {
        for (const t of h.trades || []) {
            if (!t.pot) continue;
            out.push({ ...t, yahoo: h.yahoo, group: h.group, currency: t.currency || h.currency });
        }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Shares and cost per instrument, from the pot's trades alone. The workbook's own running
// balance is the whole book's, so it cannot be used here. `costGBP` is the pounds those trades
// actually spent, each at its own date's rate (D133, from `gbp` on a trade that inPounds priced);
// null once any trade has no rate, never a partial sum.
function potHoldings(trades) {
    const book = {};
    for (const t of trades) {
        const b = book[t.yahoo] || (book[t.yahoo] = { qty: 0, cost: 0, costGBP: 0, currency: t.currency, trades: [] });
        const signed = t.side === 'SELL' ? -t.qty : t.qty;
        b.qty += signed;
        b.cost += signed * t.price;
        b.costGBP = b.costGBP == null || t.gbp == null ? null : b.costGBP + (t.side === 'SELL' ? -t.gbp : t.gbp);
        b.trades.push({ date: t.date, side: t.side, qty: t.qty, price: t.price, pot: t.pot,
            ...(t.gbp != null ? { gbp: Math.round(t.gbp * 100) / 100 } : {}) });
    }
    for (const k of Object.keys(book)) {
        if (Math.abs(book[k].qty) < 1e-9) delete book[k];
        else if (book[k].costGBP != null) book[k].costGBP = Math.round(book[k].costGBP * 100) / 100;
    }
    return book;
}

// D136, §6.8: the thesis-led share of the pot. A holding is thesis-led for the buys a thesis-led
// proposal names, and is marked so (`route`, `theses`); its cost is those buys' pounds. Together they
// may be at most 30% of contributed capital, at cost, and `roomGBP` is what is left under that.
const THESIS_CAP = 0.30;
function thesisShare(book, proposals, paidIn) {
    const led = new Map(proposals.filter(x => x.route === 'thesis').map(x => [x.id, x.theses || []]));
    let costGBP = 0;
    for (const b of Object.values(book)) {
        const buys = b.trades.filter(t => t.side === 'BUY' && led.has(t.pot));
        if (!buys.length) continue;
        b.route = 'thesis';
        b.theses = [...new Set(buys.flatMap(t => led.get(t.pot)))];
        costGBP += buys.reduce((a, t) => a + (t.gbp || 0), 0);
    }
    const capGBP = Math.round(THESIS_CAP * paidIn * 100) / 100;
    return { costGBP: Math.round(costGBP * 100) / 100, capGBP, roomGBP: Math.round((capGBP - costGBP) * 100) / 100, cap: THESIS_CAP };
}

// Through rateFor, not rates[ccy]: prices.json has no GBp key — pence is GBP/100, and only that
// helper knows it. Without it the pot's first London trade (1 AZN.L at 12,484p on 18 Sep) could not
// be converted, fell into `unconverted`, and the balance carried forward unchanged — £280.73 with
// £124.84 already spent, which is the exact error the carry-forward exists to avoid. Sterling needs
// no rate at all, so a pence trade converts even on a date the stored rates do not reach.
function gbpFrom(amt, ccy, rates) {
    if (ccy === 'GBP') return amt;
    if (ccy === 'GBp' || ccy === 'Gbpence') return amt / 100;
    if (!rates) return null;
    const { rateFor } = require('../portfolio.js');
    const from = rateFor(ccy, rates), gbp = rateFor('GBP', rates);
    return from > 0 && gbp > 0 ? amt * from / gbp : null;
}

// The rates in force on a date, USD per unit like prices.json `rates` (D133). Both of Leo's brokers
// hold pounds, so a dollar or euro trade spent pounds at that day's rate. Converting every trade at
// TODAY's rate instead moved the cash with the exchange rate: on 5 Dec 2026, with the pound down from
// $1.35 in September to $1.30, it read £17.71 short. The rate is the day's London close from
// fx-history.json, not the fill's own rate, and the broker's FX fee is not in the Tradelog.
//
// A date with no close (a weekend) takes the last close before it, up to four days back. A date
// after the last stored close is a trade too recent to have one: it takes today's rate while it is
// within four days of today. Anything else gets no rate, and the caller says so rather than guess.
function ratesOn(date, history, todayRates, today) {
    const gap = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
    const recent = !!todayRates && gap(date, today) <= 4;
    const out = { USD: 1 };
    for (const ccy of new Set([...Object.keys(history || {}), ...Object.keys(todayRates || {})])) {
        if (ccy === 'USD') continue;
        const days = (history && history[ccy]) || {};
        if (days[date] > 0) { out[ccy] = days[date]; continue; }
        const keys = Object.keys(days);
        const last = keys.reduce((a, d) => (a == null || d > a ? d : a), null);
        if (last == null || date > last) {
            if (recent && todayRates[ccy] > 0) out[ccy] = todayRates[ccy];
            continue;
        }
        const before = keys.filter(d => d < date).reduce((a, d) => (a == null || d > a ? d : a), null);
        if (before != null && gap(before, date) <= 4) out[ccy] = days[before];
    }
    return out;
}

// Each trade with `gbp`: its pounds, unsigned, at the rates rateAt(date) returns; null where none.
const inPounds = (trades, rateAt) => trades.map(t => ({ ...t, gbp: gbpFrom(t.qty * t.price, t.currency, rateAt(t.date)) }));

// Paid in, less every pot purchase, plus every sale, in pounds at each trade's own date (D133;
// priced by inPounds). Every pot TRADE, not the book's: potHoldings deletes a name sold outright, and
// walking the book dropped that round trip's proceeds from cash, so the first full exit would have
// left the pot short by the whole sale. Null cash, with the culprits named, when any trade has no rate.
function cashFrom(paidIn, trades) {
    let spent = 0;
    const unconverted = [];
    for (const t of trades) {
        if (t.gbp == null) unconverted.push(`${t.currency} on ${t.date}`);
        else spent += t.side === 'SELL' ? -t.gbp : t.gbp;
    }
    return { cash: unconverted.length ? null : Math.round((paidIn - spent) * 100) / 100, unconverted };
}

// The newest proposal for a ticker is its live decision, and each earlier one is superseded by it
// (D132). A bought proposal is never superseded, but it still supersedes the older ones it was
// chosen over. Leaving accepted proposals out of the newest-per-ticker pick did more than protect
// them: on 1 Dec 2026 CWK.L's 26 Nov proposal was bought, and its 25 Nov predecessor, superseded
// the day before, became the newest unbought file and was listed as open again.
function supersededBy(proposals) {
    const newest = new Map();
    for (const p of proposals) {
        const seen = newest.get(p.ticker);
        if (!seen || p.id > seen) newest.set(p.ticker, p.id);
    }
    return p => p.state !== 'accepted' && newest.get(p.ticker) !== p.id ? newest.get(p.ticker) : null;
}

function build({ today = new Date().toISOString().slice(0, 10) } = {}) {
    // Pot trades live in the sealed half (vault.js, D67). Unopenable means no trades, and the book
    // would silently read as unfunded — so refuse instead.
    const vaulted = require('../vault').readHoldings(p('holdings.json'));
    if (!vaulted.full) throw new Error('holdings.json is sealed and no passphrase is available (.holdings-key or HOLDINGS_KEY)');
    const holdings = vaulted.holdings;
    const quotes = read('prices.json')?.quotes || {};
    const forwardNames = read('forward.json', {})?.names || {};      // D136: a thesis-led ceiling
    const prev = read('pot/positions.json', {});
    const prevById = new Map((prev.proposals || []).map(x => [x.id, x]));

    const trades = potTrades(holdings);
    const claimed = new Set(trades.map(t => t.pot).filter(x => x && x !== 'Y'));

    let files = [];
    // A `-ranking.md` is the run's report, not a proposal: parsed as one it became ticker "ranking",
    // counted as a live decision and was marked on the paper page.
    // Every folder: D99 and D128 file proposals by state, but the history still feeds D93, D94 and
    // the paper page, and an id is the file's name wherever it sits.
    files = proposalFiles.list().map(x => x.file)
        .filter(f => !f.endsWith('-ranking.md')).sort().reverse();

    // Leo's rejections (pot/reject.js, D83): a company he has said no to is not awaiting anything.
    const rejectedBy = new Map();
    for (const r of read('pot/rejections.json', [])) for (const t of r.listings || [r.ticker]) rejectedBy.set(t, r);

    const proposals = files.map(file => {
        const parsed = parseProposal(file);
        if (!parsed) return null;
        const id = file.replace(/\.md$/, '');
        const trade = trades.find(t => t.pot === id);
        const rejected = rejectedBy.get(parsed.ticker);
        let state = 'open';
        if (trade) state = 'accepted';                      // a bought name stays bought, rejected or not
        else if (parsed.withdrawn) state = 'withdrawn';     // D95: never reached Leo
        else if (rejected) state = 'rejected';
        const px = quotes[parsed.ticker]?.price;
        const life = parsed.ticker === NO_ORDER ? {} : openLife(parsed, prevById.get(id), quotes[parsed.ticker], px, today);
        if (state === 'open' && life.expiredBy) state = 'expired';
        // Inside its life a price above the limit only means the order has not filled yet.
        const vsLimit = state === 'open' && parsed.limit && px != null ? Number((px / parsed.limit - 1).toFixed(4)) : null;
        // D124: what the bot published when this book first saw the proposal, kept until it has a figure.
        let check = {};
        if (parsed.side === 'BUY' && parsed.ticker !== NO_ORDER && parsed.written >= CEILING_FROM && state !== 'withdrawn') {
            const q = quotes[parsed.ticker], was = prevById.get(id)?.ceilingSeen;
            const ceilingSeen = was && (was.earnings || was.cash || was.forward) ? was
                : { on: today, price: q?.price ?? null, earnings: q?.peCeiling ?? null, cash: q?.pocfCeiling ?? null,
                    ...(parsed.route === 'thesis' ? { forward: forwardNames[parsed.ticker]?.limit ?? null } : {}) };
            const issues = orderIssues(parsed, ceilingSeen);
            check = { ceilingSeen, ...(issues.length ? { orderIssues: issues } : {}) };
        }
        return {
            file, id, state, ...parsed, ...life, ...(vsLimit != null ? { vsLimit } : {}), ...check,
            ...(trade ? { executed: { date: trade.date, qty: trade.qty, price: trade.price } } : {}),
            ...(!trade && rejected ? { rejected: { date: rejected.date, reason: rejected.reason } } : {}),
        };
    }).filter(Boolean);

    // Thirteen proposals, three decisions: NVDA six times, RSGN.SW six, GME once. Scoring every
    // FILE would read as a book that is 46% NVDA and 46% RSGN, measuring one judgement six times
    // and calling it six results. So the newest proposal for a ticker is the live one and the
    // earlier ones are marked superseded — kept and readable, not counted.
    //
    // Deleting them would be worse than double-counting. Choosing which proposals to keep after
    // their outcomes are visible is how a track record gets faked, however honest the intent.
    const supersederOf = supersededBy(proposals);
    // Everything written before the pot had money is a test-phase artefact: the rules were still
    // moving under it (no two-tier falsifier, no P3-answers-P6, RSGN's percentile still carrying
    // the SPAC it listed through). Judging the experiment on those would judge the scaffolding.
    const funded = (prev.contributions || []).map(c => c.date).sort()[0] || null;
    for (const p of proposals) {
        p.supersededBy = supersederOf(p);
        p.phase = !funded || p.written < funded ? 'pre-live' : 'live';
        // One entry per decision, and only from the phase that is being judged.
        p.counts = !p.supersededBy && p.phase === 'live' && p.state !== 'withdrawn';
        // D97: written before the pot had money, under rules that have since moved, and never
        // bought. Not awaiting Leo, and not a rejection either: the name is free to be proposed
        // again. NVDA and RSGN.SW from 31 Aug had sat "open" for two months on limits still in reach.
        // Expired too since D102: every pre-live proposal is past its 14 days, so "expired" would now
        // swallow all of them, and what marks these is when they were written, not how they lapsed.
        if ((p.state === 'open' || p.state === 'expired') && p.phase === 'pre-live') p.state = 'obsolete';
    }
    const { cooldown, breaches } = reproposalRule(proposals, today, new Set(rejectedBy.keys()));
    for (const p of proposals) if (breaches.has(p.id)) p.reproposalBreach = breaches.get(p.id);
    const { history: earlierRisks, missing } = riskHistory(proposals, new Set(rejectedBy.keys()));
    for (const p of proposals) {
        if (missing.has(p.id)) p.earlierRisksMissing = missing.get(p.id);
        delete p.dominantRisk;       // carried by `earlierRisks` once per name, not once per proposal
        delete p.earlierRisks;
    }

    const contributions = prev.contributions || [];
    const paidIn = contributions.reduce((a, c) => a + (c.amountGBP || 0), 0);
    // Cash = paid in, less what the pot spent, plus what it sold, each trade in pounds at the rate
    // on its own date (D133).
    //
    // This used to carry the previous balance forward once anything was bought, on the grounds
    // that converting needed rates "this file does not fetch". It does not need to fetch them:
    // prices.json already holds them and CI refreshes it every few minutes. The consequence of
    // not doing this was live from the pot's first trade — 3 MWA at $23.76 left cashGBP reading
    // £500.00 when £52.73 had gone, so the next Deep dive would have sized against money that
    // was no longer there.
    //
    // It then converted at TODAY's rates (D47), as "the balance now, not a cost basis", on the
    // grounds that the error was a few pence on a £50 ticket. That holds only for an account that
    // keeps dollars. Leo's two keep pounds, so the pounds a trade spent were fixed on its date, and
    // by 5 Dec 2026 the error was £17.71 on £1,040 of dollar and euro trades.
    //
    // ponytail: commission is NOT deducted — extract-portfolio.js does not carry it onto a trade.
    // Zero on T212, which is where the pot trades by default (§10), and wrong by roughly $1 an
    // order on IBKR. Fix it by adding commission to the extracted trade if that ever matters.
    // Nor is the broker's FX fee (0.15% on T212), for the same reason.
    let rates = null;
    try { rates = JSON.parse(fs.readFileSync('prices.json', 'utf8')).rates || null; } catch { /* no rates */ }
    const fxHistory = read('fx-history.json', {}).usdPer || null;
    const priced = inPounds(trades, date => ratesOn(date, fxHistory, rates, today));
    const book = potHoldings(priced);
    const { cash, unconverted } = cashFrom(paidIn, priced);
    // A currency prices.json cannot price must not silently vanish from the balance. Fall back to
    // carrying the previous number and say so, rather than reporting a total that is quietly wrong.
    const cashGBP = cash == null ? (prev.cashGBP ?? paidIn) : cash;
    if (unconverted.length) {
        console.log(`  cash carried forward: no rate for ${[...new Set(unconverted)].join(', ')}`);
    }
    const thesisLed = thesisShare(book, proposals, paidIn);

    return {
        note: 'Derived by `npm run pot-book` from Tradelog.xlsx (via holdings.json) and '
            + 'pot/proposals/. Do not hand-edit: contributions are the only field written here by a human.',
        generated: new Date().toISOString(),
        cashGBP,
        contributions,
        holdings: book,
        // D136, §6.8: thesis-led holdings together at most 30% of contributed capital, at cost.
        thesisLed,
        proposals,
        open: proposals.filter(x => x.state === 'accepted').map(x => x.id),
        // D93: names proposed in the last two weeks. Proposing one again needs today's price at or
        // below `below`, 5% under the `price` the last was written at (D124; its limit before),
        // in the listing's own units, or a **Re-proposed:** line naming new results, a filing or a
        // changed case. From `until` it is free again.
        cooldown,
        // D94: per name, every dominant risk an earlier proposal named, newest text per label; its
        // falsifier is that proposal's `warning`/`break` above. A new proposal answers each label
        // in **Earlier risks:**.
        earlierRisks,
        today,
    };
}

if (require.main === module && !process.argv.includes('--selftest')) {   // npm test must not rewrite the book
    const out = build();
    fs.writeFileSync(p('pot/positions.json'), JSON.stringify(out, null, 1) + '\n');
    const by = s => out.proposals.filter(x => x.state === s).length;
    const live = out.proposals.filter(x => !x.supersededBy).length;
    const counting = out.proposals.filter(x => x.counts).length;
    console.log(`wrote pot/positions.json: ${Object.keys(out.holdings).length} holding(s), `
        + `${out.proposals.length} proposal(s) — ${by('accepted')} accepted, ${by('open')} open, ${by('expired')} expired, ${by('rejected')} rejected, ${by('withdrawn')} withdrawn, ${by('obsolete')} obsolete`);
    console.log(`  ${live} live decision(s), ${out.proposals.length - live} superseded, `
        + `${counting} scored (the rest are pre-live)`);
    const noFalsifier = out.proposals.filter(x => x.state === 'accepted' && !x.break);
    if (noFalsifier.length) console.log(`  ${noFalsifier.length} accepted proposal(s) carry no break condition: `
        + noFalsifier.map(x => x.id).join(', '));
}

module.exports = { build, parseProposal, potTrades, potHoldings, supersededBy, WITHDRAWN };

// ---------------------------------------------------------------- selftest
// Only when run itself: proposal-alert.js requires this file, and its own --selftest must not run this one.
if (require.main === module && process.argv.includes('--selftest')) {
    const assert = require('assert');

    // Money in, money out: every currency the pot can trade must convert, pence included.
    {
        const rates = { USD: 1, GBP: 1.3347, HKD: 0.1285 };
        assert.strictEqual(Math.round(gbpFrom(12484, 'GBp', rates) * 100) / 100, 124.84, 'GBp is GBP/100');
        assert.strictEqual(Math.round(gbpFrom(101.97, 'USD', rates) * 100) / 100, 76.4);
        assert.strictEqual(gbpFrom(100, 'JPY', rates), null, 'a currency with no rate converts to null, not zero');
        assert.strictEqual(gbpFrom(100, 'GBP', rates), 100);
    }

    // The section regex is the whole file's foundation and it was wrong in a way that returned
    // "" rather than throwing: with the `m` flag, `$` matches every LINE end, so a lazy group
    // ending in `(?=\n## |$)` matched nothing at all. Every field came back null and the book
    // looked merely empty rather than broken.
    const md = ['model: x', '', '# T — Thing', '', '## 1. Order', '',
        '**BUY T on Nasdaq, £100 notional, day', 'limit @ $220.00. Do not chase.**', '',
        '## 3. Falsifier', '**Warning:** margin below the guided 73.5% floor.',
        '**Break:** margin below 70.0%.', '', '## 4. Review date', '',
        '**20 November 2026**, after results.', '', '## 6. The case against', 'x'].join('\n');
    const tmp = require('path').join(require('os').tmpdir(), '2026-08-30-1330-T.md');
    fs.writeFileSync(tmp, md);
    const realRoot = ROOT;
    // parseProposal reads from pot/proposals; point it at the fixture by name instead.
    const parsed = (() => {
        const orig = fs.readFileSync;
        fs.readFileSync = (f, e) => String(f).endsWith('2026-08-30-1330-T.md') ? md : orig(f, e);
        try { return parseProposal('2026-08-30-1330-T.md'); } finally { fs.readFileSync = orig; }
    })();
    assert.strictEqual(parsed.ticker, 'T');
    assert.strictEqual(parsed.side, 'BUY');
    // The sentence's full stop must not be swallowed into the number.
    assert.strictEqual(parsed.limit, 220, `limit parsed as ${parsed.limit}`);
    assert.strictEqual(limitOf('**BUY 7 whole ordinary shares of Bureau Veritas, limit €26.03 per share.**'), 26.03);
    assert.strictEqual(limitOf('**BUY 1 share of TW on Nasdaq, limit $102.40.**'), 102.4);
    assert.strictEqual(limitOf('30 shares at today\'s FX), limit @ US$18.40.'), 18.4);
    assert.strictEqual(limitOf('BUY 100 shares, limit price of ¥5,315 on Tokyo.'), 5315);
    assert.strictEqual(limitOf('under the 0.5% fee limit, then limit HK$12.5'), 12.5, 'a limit with no price is not the limit');
    assert.strictEqual(limitOf('BUY at market'), null);

    // D102: a proposal's life. HLN.L written 30 Oct at a 317.7p limit.
    {
        const hln = { written: '2026-10-30', side: 'BUY', limit: 317.7 };
        const life = (px, today, quote, before) => openLife(hln, before, quote, px, today);
        assert.deepStrictEqual(life(319.4, '2026-10-31'), { validUntil: '2026-11-12' }, 'above the limit is not filled yet, not expired');
        assert.strictEqual(life(300, '2026-11-12').expiredBy, undefined, 'day 13, 5.6% below: still open');
        assert.strictEqual(life(300, '2026-11-13').expiredBy, 'days', 'the 14 days end with the D93 window');
        assert.strictEqual(life(285, '2026-11-02').expiredBy, 'fall', 'more than 10% below the limit');
        const early = life(319, '2026-11-02', { earnings: { date: '2026-11-05' } });
        assert.deepStrictEqual(early, { validUntil: '2026-11-04', resultsDue: '2026-11-05' }, 'results cut the life short');
        assert.strictEqual(life(319, '2026-11-05', {}, { state: 'open', ...early }).expiredBy, 'results',
            'the date is kept once the quote has dropped it');
        assert.strictEqual(life(319, '2026-11-03', {}, { state: 'expired', expiredBy: 'fall' }).expiredBy, 'fall',
            'an early expiry is final: a recovered price does not make stale numbers good');
        assert.strictEqual(life(319, '2026-11-02', { earnings: { date: '2026-10-30' } }).resultsDue, undefined,
            'results on the day it was written are in it');
        // D109: more than 5% above the limit, out of reach, final, and dated.
        assert.deepStrictEqual(life(334, '2026-10-31'), { validUntil: '2026-11-12', expiredBy: 'above', expiredOn: '2026-10-31' },
            '5.1% above the limit: out of reach');
        assert.strictEqual(life(333, '2026-10-31').expiredBy, undefined, '4.8% above: not filled yet');
        assert.deepStrictEqual(life(320, '2026-11-02', {}, { state: 'expired', expiredBy: 'above', expiredOn: '2026-10-31' }),
            { validUntil: '2026-11-12', expiredBy: 'above', expiredOn: '2026-10-31' }, 'carried with its date when the price comes back');
        // D109: written within three days of results it could not see.
        const nov = { written: '2026-11-04', side: 'BUY', limit: 21.89 };
        assert.strictEqual(openLife(nov, undefined, { earnings: { date: '2026-11-06' } }, 22, '2026-11-04').beforeResults, '2026-11-06');
        assert.strictEqual(openLife(nov, undefined, { earnings: { date: '2026-11-07' } }, 22, '2026-11-04').beforeResults, '2026-11-07', 'day 3 counts');
        assert.strictEqual(openLife(nov, undefined, { earnings: { date: '2026-11-08' } }, 22, '2026-11-04').beforeResults, undefined, 'day 4 does not');
        assert.strictEqual(life(319, '2026-10-30', { earnings: { date: '2026-11-01' } }).beforeResults, undefined, 'not judged before 4 Nov');
        const own = { ...hln, nextResults: '2026-11-05' };
        assert.strictEqual(openLife(own, undefined, {}, 319, '2026-11-05').expiredBy, 'results', 'the proposal\'s own date where Yahoo has none');
        assert.strictEqual(openLife({ ...hln, nextResults: '2026-11-09' }, undefined, { earnings: { date: '2026-11-05' } }, 319, '2026-11-02').resultsDue,
            '2026-11-05', 'the earlier of the two');
        const orig = fs.readFileSync;
        fs.readFileSync = () => '# X\n\n## 1. Order\nBUY 1 X, limit $10. Good till cancelled.\n**Next results:** **5 November 2026**, [IR](https://x)\n\n## 2. Thesis\nx';
        try { assert.strictEqual(parseProposal('2026-10-30-0705-X.md').nextResults, '2026-11-05'); } finally { fs.readFileSync = orig; }
    }

    assert.strictEqual(parsed.reviewBy, '2026-11-20', `reviewBy parsed as ${parsed.reviewBy}`);
    assert.ok(/73\.5/.test(parsed.warning), 'warning tier not read');
    assert.ok(/70\.0/.test(parsed.break), 'break tier not read');
    assert.ok(!/Warning/.test(parsed.break), 'break swallowed the warning');

    // A pre-30-Aug proposal has one unlabelled paragraph. That is a break, not a warning.
    const old = md.replace('**Warning:** margin below the guided 73.5% floor.\n**Break:** margin below 70.0%.',
        'The thesis is false if margin falls below 70.0%.');
    const p2 = (() => {
        const orig = fs.readFileSync;
        fs.readFileSync = () => old;
        try { return parseProposal('x.md'); } finally { fs.readFileSync = orig; }
    })();
    assert.strictEqual(p2.warning, null, 'invented a warning tier that was never written');
    assert.ok(/70\.0/.test(p2.break), 'single-paragraph falsifier lost');

    // Pot trades are separated by the workbook column, and a sold-out line leaves no holding.
    const held = [{ yahoo: 'NVDA', currency: 'USD', trades: [
        { date: '2026-09-01', side: 'BUY', qty: 1, price: 200, pot: '2026-08-30-1330-NVDA' },
        { date: '2026-09-02', side: 'BUY', qty: 3, price: 100 },                       // main book
    ] }, { yahoo: 'GME', currency: 'USD', trades: [
        { date: '2026-09-01', side: 'BUY', qty: 2, price: 10, pot: 'Y' },
        { date: '2026-09-03', side: 'SELL', qty: 2, price: 12, pot: 'Y' },
    ] }];
    const trades = potTrades(held);
    assert.strictEqual(trades.length, 3, 'main-book trades leaked into the pot');
    const book = potHoldings(trades);
    assert.strictEqual(book.NVDA.qty, 1);
    assert.ok(!('GME' in book), 'a closed position is still on the book');
    // ...but its round trip stays in cash: 500 - 200 (NVDA) - 20 + 24 (GME bought, then sold).
    // Walking the book instead of the trades read 300, losing the £24 the sale brought in.
    assert.strictEqual(cashFrom(500, inPounds(trades, () => ({ USD: 1, GBP: 1 }))).cash, 304, 'a sold-out name dropped out of cash');
    assert.strictEqual(cashFrom(500, inPounds(trades, () => ({ GBP: 1 }))).cash, null, 'an unconvertible trade must not read as spent-nothing');

    // D133: each trade in pounds at its own date's rate, because both brokers hold pounds.
    {
        const hist = { GBP: { '2026-09-10': 1.35, '2026-09-11': 1.36, '2026-11-02': 1.3386 } };
        const now = { USD: 1, GBP: 1.30 }, today = '2026-12-05';
        const on = d => ratesOn(d, hist, now, today);
        assert.strictEqual(on('2026-09-10').GBP, 1.35, 'the stored close for the day was not used');
        assert.strictEqual(on('2026-09-13').GBP, 1.36, 'a weekend trade did not take the Friday close');
        assert.strictEqual(on('2026-10-01').GBP, undefined, 'a close 20 days old stood in for the day');
        assert.strictEqual(on('2026-12-04').GBP, 1.30, 'a trade newer than the history did not take today\'s rate');
        assert.strictEqual(on('2026-11-20').GBP, undefined, 'today\'s rate stood in for a trade two weeks old');
        assert.strictEqual(on('2026-01-05').GBP, undefined, 'a trade older than the history was given a rate');
        assert.strictEqual(on('2026-01-05').USD, 1);
        // 3 MWA at $23.76 on a day the pound closed at $1.35: $71.28 / 1.35 = £52.80.
        const p = inPounds([{ yahoo: 'MWA', date: '2026-09-10', side: 'BUY', qty: 3, price: 23.76, currency: 'USD' },
            { yahoo: 'CWK.L', date: '2026-01-05', side: 'BUY', qty: 1, price: 5190, currency: 'GBp' }], on);
        assert.strictEqual(Math.round(p[0].gbp * 100) / 100, 52.8, 'not converted at the trade date\'s rate');
        assert.strictEqual(p[1].gbp, 51.9, 'a pence trade needs no rate, even outside the history');
        assert.strictEqual(cashFrom(250, p).cash, 145.3);
        const held = potHoldings(p);
        assert.strictEqual(held.MWA.costGBP, 52.8, 'the holding\'s pounds were not the trade\'s');
        assert.strictEqual(held.MWA.trades[0].gbp, 52.8, 'the trade does not show its pounds');
        const gap = inPounds([{ yahoo: 'MWA', date: '2026-10-01', side: 'BUY', qty: 1, price: 20, currency: 'USD' }], on);
        assert.strictEqual(potHoldings(gap).MWA.costGBP, null, 'a cost with an unpriced trade must be unknown, not partial');
        assert.deepStrictEqual(cashFrom(250, gap).unconverted, ['USD on 2026-10-01'], 'the culprit is not named');
    }

    // Superseding collapses files to decisions, and must never touch an executed thesis.
    {
        const mk = (id, ticker, state) => ({ id, ticker, state });
        const rows = [mk("2026-08-30-2257-NVDA","NVDA","open"), mk("2026-08-28-NVDA","NVDA","open"),
                      mk("2026-08-29-GME","GME","accepted"), mk("2026-08-30-GME","GME","open")];
        const of = supersededBy(rows);
        assert.strictEqual(of(rows[0]), null, "newest proposal was superseded");
        assert.strictEqual(of(rows[1]), "2026-08-30-2257-NVDA", "older one not superseded");
        assert.strictEqual(of(rows[2]), null, "an EXECUTED thesis must never be superseded");
        assert.strictEqual(of(rows[3]), null, "a proposal newer than a bought one is live");
        // CWK.L, 1 Dec 2026: the 26 Nov proposal bought, the 25 Nov one it replaced must stay replaced.
        const cwk = [mk("2026-11-25-0705-CWK.L", "CWK.L", "open"), mk("2026-11-26-1102-CWK.L", "CWK.L", "accepted")];
        const ofCwk = supersededBy(cwk);
        assert.strictEqual(ofCwk(cwk[0]), "2026-11-26-1102-CWK.L", "buying the newer proposal reopened the one it superseded");
        assert.strictEqual(ofCwk(cwk[1]), null, "the bought proposal was superseded");
    }

    // D93: two weeks, 5% below the last limit, or a stated reason.
    {
        const P = (id, limit, extra = {}) => ({ id, ticker: id.replace(/^\d{4}-\d{2}-\d{2}-\d{4}-/, ''),
            written: id.slice(0, 10), side: 'BUY', limit, reproposed: null, ...extra });
        const { cooldown, breaches } = reproposalRule([
            P('2026-10-27-0900-BN.PA', 61),                      // first: free
            P('2026-10-28-0900-BN.PA', 60.5),                    // 0.8% lower, no reason: breach
            P('2026-10-29-0900-BN.PA', 57.4),                    // 5% below 60.5 (57.475): allowed
            P('2026-10-30-0900-BN.PA', 57.4, { reproposed: 'price moved' }),           // "price" is not a reason
            P('2026-10-31-0900-BN.PA', 57.4, { reproposed: 'Q3 results on 30 Oct beat the falsifier' }),
            P('2026-10-27-0900-HLMA.L', 3276), P('2026-11-10-0900-HLMA.L', 3270),     // day 14: free again
            P('2026-10-12-0900-MWA', 22), P('2026-10-13-0900-MWA', 21.9),             // both before the rule: not judged
            P('2026-10-27-0900-AZN.L', 12136, { side: 'SELL' }), P('2026-10-28-0900-AZN.L', 12100, { side: 'SELL' }),
        ], '2026-11-02', new Set(['YUMC']));
        assert.deepStrictEqual([...breaches.keys()], ['2026-10-28-0900-BN.PA', '2026-10-30-0900-BN.PA']);
        assert.deepStrictEqual(breaches.get('2026-10-28-0900-BN.PA'), { after: '2026-10-27-0900-BN.PA', bar: 57.95 });
        assert.deepStrictEqual(cooldown['BN.PA'], { last: '2026-10-31-0900-BN.PA', limit: 57.4, price: 57.4, until: '2026-11-14', below: 54.53 });
        assert.strictEqual(cooldown['HLMA.L'].last, '2026-11-10-0900-HLMA.L', 'a free re-proposal starts a new window');
        assert.ok(!cooldown['AZN.L'], 'sells are not covered: §5 governs them');
        assert.ok(!cooldown['MWA'], 'window over by 2 Nov');
        // A proposal from before the rule still opens a window: the rule bites from its first day.
        assert.deepStrictEqual([...reproposalRule([P('2026-10-22-0900-BN.PA', 60.82), P('2026-10-26-0900-BN.PA', 60.1)],
            '2026-10-26').breaches.keys()], ['2026-10-26-0900-BN.PA']);
        // Pence stay pence: the bar is in the listing's own units.
        assert.strictEqual(reproposalRule([P('2026-10-27-0900-HLMA.L', 3276)], '2026-10-28').cooldown['HLMA.L'].below, 3112.2);
        assert.ok(!reproposalRule([P('2026-10-27-0900-YUMC', 40)], '2026-10-28', new Set(['YUMC'])).cooldown.YUMC, 'rejected: out, not cooling');
        // D109: a proposal that ended out of reach frees its name from that day, unless it was bought.
        const away = P('2026-11-04-0900-MWA', 21.89, { state: 'expired', expiredBy: 'above', expiredOn: '2026-11-06' });
        assert.ok(!reproposalRule([away], '2026-11-06').cooldown.MWA, 'free the day it ended');
        assert.strictEqual(reproposalRule([away], '2026-11-05').cooldown.MWA.until, '2026-11-06', 'standing until then');
        const again = reproposalRule([away, P('2026-11-07-0900-MWA', 23.5)], '2026-11-08');
        assert.strictEqual(again.breaches.size, 0, 'a fresh proposal at the higher price is no breach');
        assert.strictEqual(again.cooldown.MWA.last, '2026-11-07-0900-MWA', 'and opens its own window');
        assert.strictEqual(reproposalRule([away, P('2026-11-05-0900-MWA', 23.5)], '2026-11-08').breaches.size, 1, 'before it ended, still a repeat');
        assert.ok(reproposalRule([{ ...away, state: 'accepted', executed: { date: '2026-11-09' } }], '2026-11-08').cooldown.MWA,
            'out of reach does not end a bought one early; its fill does');
        // D120: a bought proposal frees its name the day it fills; a top-up is §4.5a's question.
        const rmd = P('2026-10-31-0004-RMD', 230);
        assert.strictEqual(reproposalRule([rmd], '2026-11-04').cooldown.RMD.until, '2026-11-14', 'unbought: its two weeks');
        const bought = { ...rmd, state: 'accepted', executed: { date: '2026-11-02', qty: 1, price: 229.38 } };
        assert.ok(!reproposalRule([bought], '2026-11-02').cooldown.RMD, 'bought: free the day it filled');
        assert.strictEqual(reproposalRule([bought, P('2026-11-03-0900-RMD', 239)], '2026-11-04').breaches.size, 0, 'a top-up after the fill is no repeat');
        assert.strictEqual(reproposalRule([bought, P('2026-11-01-0900-RMD', 229)], '2026-11-04').breaches.size, 1, 'a repeat written before the fill still is');
    }

    // D124: the ceiling. The order's limit is the decile's edge; the price it was written at anchors the rest.
    {
        const p1 = '## 1. Order\nBUY **6 shares of EUZ.DE on Xetra**, limit @ €14.57. Good till cancelled.\n'
            + '**Ceiling:** €14.57: P/E at its 10th percentile, 18.68x on EPS €0.78.\n**Price when written:** **€14.20**, Xetra close 13 Nov.\n';
        const orig = fs.readFileSync;
        fs.readFileSync = () => '# EUZ.DE\n\n' + p1 + '\n## 2. Thesis\nx';
        let euz;
        try { euz = parseProposal('2026-11-15-0630-EUZ.DE.md'); } finally { fs.readFileSync = orig; }
        assert.deepStrictEqual([euz.limit, euz.ceiling, euz.pricedAt], [14.57, 14.57, 14.2]);
        assert.strictEqual(labelledPrice('**Ceiling:** 358.6p: P/OCF at its 10th percentile', 'Ceiling'), 358.6, 'pence');
        assert.strictEqual(labelledPrice('**Ceiling:** 12,136 GBp', 'Ceiling'), 12136);
        assert.strictEqual(labelledPrice('**Ceiling:** US$79.59, on cash', 'Ceiling'), 79.59);
        assert.strictEqual(labelledPrice('**Price when written:** HK$12.50', 'Price when written'), 12.5);
        assert.strictEqual(labelledPrice('BUY 1 share, limit @ $220.00.', 'Ceiling'), null, 'no line, no ceiling');

        const life = (px, today, before) => openLife({ ...euz, written: '2026-11-15' }, before, {}, px, today);
        assert.deepStrictEqual(life(14.57, '2026-11-16'), { validUntil: '2026-11-28' }, 'at the ceiling: still in the decile');
        assert.deepStrictEqual(life(14.58, '2026-11-16'), { validUntil: '2026-11-28', expiredBy: 'ceiling', expiredOn: '2026-11-16' },
            'a cent above it: out of the decile, out of reach');
        assert.strictEqual(life(13.0, '2026-11-16').expiredBy, undefined, '8.5% below the price it was written at, 10.8% below its limit: open');
        assert.strictEqual(life(12.7, '2026-11-16').expiredBy, 'fall', '10.6% below the price it was written at');
        assert.strictEqual(life(14.3, '2026-11-17', { state: 'expired', expiredBy: 'ceiling', expiredOn: '2026-11-16' }).expiredBy, 'ceiling',
            'final, like D109: a price back under the ceiling does not reopen it');
        // An examiner may set a limit under the ceiling: between the two it has only not filled.
        assert.strictEqual(openLife({ ...euz, written: '2026-11-15', limit: 14.3 }, undefined, {}, 14.5, '2026-11-16').expiredBy, undefined);

        // D93 against prices. The last was written at 14.20, so a fresh one needs 13.49 or less.
        const P = (id, extra) => ({ id, ticker: 'EUZ.DE', written: id.slice(0, 10), side: 'BUY', reproposed: null, ...extra });
        const first = P('2026-11-15-0630-EUZ.DE', { limit: 14.57, ceiling: 14.57, pricedAt: 14.2 });
        const r = reproposalRule([first, P('2026-11-16-0630-EUZ.DE', { limit: 14.57, ceiling: 14.57, pricedAt: 13.6 }),
            P('2026-11-17-0630-EUZ.DE', { limit: 14.57, ceiling: 14.57, pricedAt: 12.9 })], '2026-11-17');
        assert.deepStrictEqual([...r.breaches.keys()], ['2026-11-16-0630-EUZ.DE'], '13.60 is not 5% under 14.20; 12.90 is 5% under 13.60 (12.92)');
        assert.deepStrictEqual(r.breaches.get('2026-11-16-0630-EUZ.DE'), { after: '2026-11-15-0630-EUZ.DE', bar: 13.49 });
        assert.deepStrictEqual(r.cooldown['EUZ.DE'], { last: '2026-11-17-0630-EUZ.DE', limit: 14.57, ceiling: 14.57, price: 12.9, until: '2026-12-01', below: 12.255 });
        // An older proposal's limit was its day's close, so it stands for the price across the change.
        assert.strictEqual(reproposalRule([P('2026-11-13-0426-EUZ.DE', { limit: 14.5 }),
            P('2026-11-15-0630-EUZ.DE', { limit: 14.57, ceiling: 14.57, pricedAt: 13.77 })], '2026-11-15').breaches.size, 0, '13.77 <= 13.775');
        // Out of reach on the ceiling frees the name the day it happened, as D109 does.
        const gone = { ...first, state: 'expired', expiredBy: 'ceiling', expiredOn: '2026-11-16' };
        assert.ok(!reproposalRule([gone], '2026-11-16').cooldown['EUZ.DE'], 'free the day it left the decile');

        // The first-sight check: a match to either published ceiling within 2%, a price within 15%.
        const seen = { on: '2026-11-15', price: 14.3, earnings: 14.57, cash: 13.24 };
        assert.deepStrictEqual(orderIssues(euz, seen), []);
        assert.deepStrictEqual(orderIssues({ ...euz, ceiling: 13.24, limit: 13.24 }, seen), [], 'the cash side matches too');
        assert.ok(/matches neither/.test(orderIssues({ ...euz, ceiling: 1457, limit: 1457 }, seen)[0]), 'cents for euros');
        assert.ok(/above its ceiling/.test(orderIssues({ ...euz, limit: 15 }, seen)[0]));
        assert.ok(/far from the quote/.test(orderIssues({ ...euz, pricedAt: 1420 }, seen)[0]), 'a slip of units in the price');
        assert.deepStrictEqual(orderIssues({ ...euz, ceiling: undefined, pricedAt: undefined }, seen),
            ['P1 has no **Ceiling:** line', 'P1 has no **Price when written:** line']);
        assert.deepStrictEqual(orderIssues(euz, { on: '2026-11-15', price: null, earnings: null, cash: null }), [], 'nothing published: nothing to compare');

        // D136: a thesis-led proposal names its route, and its ceiling is checked against the forward limit.
        fs.readFileSync = () => '# PANW\n\n## 1. Order\nBUY **1 share of PANW**, limit @ $132.90.\n**Route:** thesis-led (T3), §6.8.\n'
            + '**Ceiling:** $132.90: the forward limit, pe_growth on free cash flow less stock pay.\n**Price when written:** $130.10, Nasdaq close.\n\n## 2. Thesis\nx';
        let panw;
        try { panw = parseProposal('2026-12-11-0630-PANW.md'); } finally { fs.readFileSync = orig; }
        assert.deepStrictEqual([panw.route, panw.theses, panw.ceiling], ['thesis', ['T3'], 132.9]);
        assert.strictEqual(euz.route, undefined, 'no Route line: §6.1, and nothing written');
        const fseen = { on: '2026-12-11', price: 130, earnings: 300, cash: 280, forward: 132.9 };
        assert.deepStrictEqual(orderIssues(panw, fseen), [], 'matches the forward limit, not the decile edges');
        assert.ok(/not the forward limit/.test(orderIssues({ ...panw, ceiling: 300, limit: 300 }, fseen)[0]), 'a decile edge is not its ceiling');
    }

    // D136: the thesis-led share, at cost against contributed capital, and the holding marked.
    {
        const book = { PANW: { trades: [{ side: 'BUY', pot: '2026-12-11-0630-PANW', gbp: 100 }] },
            TW: { trades: [{ side: 'BUY', pot: '2026-09-14-0906-TW', gbp: 75 }] } };
        const s = thesisShare(book, [{ id: '2026-12-11-0630-PANW', route: 'thesis', theses: ['T3'] }, { id: '2026-09-14-0906-TW' }], 1500);
        assert.deepStrictEqual(s, { costGBP: 100, capGBP: 450, roomGBP: 350, cap: 0.3 });
        assert.deepStrictEqual([book.PANW.route, book.PANW.theses, book.TW.route], ['thesis', ['T3'], undefined]);
    }

    // D95: a withdrawn proposal is recognised, opens no two-week window, and is not scored.
    {
        const md = 'model: x\n**Withdrawn by the second reader:** one customer is 20% of revenue and the draft never weighed it.\n# HLMA.L';
        assert.strictEqual((md.match(WITHDRAWN) || [])[1], 'one customer is 20% of revenue and the draft never weighed it.');
        assert.strictEqual(('model: x\n# HLMA.L'.match(WITHDRAWN) || [])[1], undefined);
        const W = (id, limit, state) => ({ id, ticker: 'BN.PA', written: id.slice(0, 10), side: 'BUY', limit, state });
        const r = reproposalRule([W('2026-10-27-0900-BN.PA', 61, 'withdrawn'), W('2026-10-28-0900-BN.PA', 60.9, 'open')], '2026-10-29');
        assert.strictEqual(r.breaches.size, 0, 'a withdrawn proposal opens no window');
        assert.strictEqual(r.cooldown['BN.PA'].last, '2026-10-28-0900-BN.PA');
    }

    // D94: every earlier label answered, not just the last proposal's.
    {
        const R = (id, category, extra = {}) => ({ id, ticker: id.replace(/^\d{4}-\d{2}-\d{2}-\d{4}-/, ''), written: id.slice(0, 10),
            dominantRisk: category ? { category, text: category + ' risk' } : null, earlierRisks: null, warning: 'w', break: 'b', ...extra });
        const { history, missing } = riskHistory([
            R('2026-10-16-0558-HLMA.L', 'financial'),
            R('2026-10-16-1208-HLMA.L', 'competitive'),                              // the one that mattered
            R('2026-10-23-0918-HLMA.L', 'financial'),                                // before the rule: not judged
            R('2026-10-27-0900-HLMA.L', 'financial', { earlierRisks: 'Financial: still dominant, cash deficit is real.' }),
            R('2026-10-28-0900-HLMA.L', 'financial', { earlierRisks: 'financial stands; competitive demoted: orders from the customer rose 30%.' }),
            R('2026-10-27-0900-NEW', 'secular'),                                     // first proposal: nothing to answer
        ]);
        assert.deepStrictEqual([...missing.keys()], ['2026-10-27-0900-HLMA.L'], 'competitive was dropped');
        assert.deepStrictEqual(missing.get('2026-10-27-0900-HLMA.L'), [{ category: 'competitive', id: '2026-10-16-1208-HLMA.L' }]);
        assert.deepStrictEqual(history['HLMA.L'].map(r => r.category + ' ' + r.id),
            ['financial 2026-10-28-0900-HLMA.L', 'competitive 2026-10-16-1208-HLMA.L'], 'newest text per label, the old label kept');
        assert.deepStrictEqual(history['HLMA.L'][1], { category: 'competitive', text: 'competitive risk', id: '2026-10-16-1208-HLMA.L' },
            'points at its proposal, whose falsifier is in `proposals`');
        assert.ok(!riskHistory([R('2026-10-27-0900-HLMA.L', 'financial')], new Set(['HLMA.L'])).history['HLMA.L'], 'rejected: no history kept');
        // D121: no-order records name no company, so neither rule chains them together.
        const days = riskHistory([R('2026-11-04-2243-none', 'financial'), R('2026-11-12-0652-none', 'accounting')]);
        assert.strictEqual(days.missing.size, 0, 'a no-order record answers no earlier one');
        assert.ok(!days.history.none, 'and keeps no risk history');
        const quiet = reproposalRule([{ ...R('2026-11-11-0701-none'), side: 'BUY', limit: null }, { ...R('2026-11-12-0652-none'), side: 'BUY', limit: null }], '2026-11-12');
        assert.strictEqual(quiet.breaches.size, 0, 'no repeat of a no-order record');
        assert.ok(!quiet.cooldown.none, '"none" is not a ticker standing');
    }

    console.log('selftest ok');
}
