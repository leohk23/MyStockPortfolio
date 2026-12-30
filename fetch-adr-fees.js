// `npm run adrfees` — what the depositary bank keeps out of each ADR dividend. Writes adr-fees.json,
// which the price bot reads for the yield after tax and fee. Daily, in hkboard.yml: a receipt pays a
// few times a year, and the price loop never calls the banks.
//
// A receipt's dividend is quoted gross. The bank takes its fee before paying it on, and the fee is
// not small: Citi keeps 20% of every Nintendo and Capcom payment. The banks publish it per payment.
//   Citi      its dividend table per CUSIP, an HTML page, with gross, tax, fee and net.
//   JPMorgan  the public data behind adr.com, for the payments Citi does not list.
// Bank of New York Mellon refuses scripts, so a receipt only it serves has no fee here. That is
// stored as no payments, and the page says the fee is not known: it is never taken as zero.
const fs = require('fs');
const OUT = 'adr-fees.json';
const UA = { 'User-Agent': 'Mozilla/5.0' };
const KEEP_FROM = 3 * 365 * 864e5;

// Receipts held or watched that can pay, by CUSIP (characters 3 to 11 of the US ISIN). Add a line
// with a new one.
const CUSIP = { NTDOY: '654445303', CCOEY: '13916V107', KWHIY: '486359201', TKOMY: '889094108', TSM: '874039100',
    BYDDY: '05606L100', BABA: '01609W102', HKXCY: '43858F109', XIACY: '98421U108', NVO: '670100205',
    ITUB: '465562106', INFY: '456788108', SBS: '20441A102', JD: '47215P106' };

const num = s => (/^-?[\d.,]+$/.test(s || '') ? Number(s.replace(/,/g, '')) : null);
const text = s => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const usDate = s => (s || '').replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, '$3-$1-$2');

// Citi: record | pay | notice | type | stock % | gross | tax | relief fee | fee | net | P or F.
// Final cash payments only. A blank fee counts as zero only where the net proves it.
function parseCiti(html) {
    const rows = [...html.matchAll(/<tr[^>]*>((?:(?!<tr)[\s\S])*?)<\/tr>/gi)]
        .map(m => [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x => text(x[1])));
    return rows.filter(c => c.length === 11 && c[3] === 'Cash' && c[10] === 'F' && num(c[5]) > 0).map(c => {
        const gross = num(c[5]), tax = num(c[6]), net = num(c[9]);
        const fee = num(c[8]) ?? (net != null && Math.abs(gross - (tax || 0) - net) < 1e-6 ? 0 : null);
        return { record: usDate(c[0]), paid: usDate(c[1]), gross, fee, tax: tax ?? (net != null ? 0 : null), bank: 'Citi' };
    }).filter(r => r.fee != null && r.fee < r.gross);
}

function parseJpm(json) {
    return (json?.data?.items || [])
        .filter(x => x.status === 'Final' && x.ratePerDr > 0 && x.dividendFee >= 0 && x.dividendFee < x.ratePerDr)
        .map(x => ({ record: x.recordDate.slice(0, 10), paid: (x.paymentDate || '').slice(0, 10), gross: x.ratePerDr,
            fee: x.dividendFee, tax: x.withHoldingAmount ?? null, bank: 'JPMorgan' }));
}

async function get(url, as) {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
    return r[as]();
}

async function main() {
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')).payments || {}; } catch { /* first run */ }
    const since = new Date(Date.now() - KEEP_FROM).toISOString().slice(0, 10), payments = {};
    for (const [t, c] of Object.entries(CUSIP)) {
        const got = await Promise.allSettled([
            get(`https://depositaryreceipts.citi.com/adr/guides/pgm_dispaDivd.aspx?pageId=15&subpageID=113&Type=D&cusip=${c}`, 'text').then(parseCiti),
            get(`https://adr.api.wsod.com/jpmadr-public/v1/dr/dividends/${c}?limit=25&offset=0&announcementFilter=full`, 'json').then(parseJpm)]);
        for (const g of got) if (g.status === 'rejected') console.log(`skip ${t}: ${g.reason.message}`);
        // One row per record date: what is on file, then JPMorgan's, then Citi's over both.
        const byDate = new Map((prev[t] || []).map(r => [r.record, r]));
        for (const g of [got[1], got[0]]) for (const r of g.value || []) byDate.set(r.record, r);
        payments[t] = [...byDate.values()].filter(r => r.record >= since).sort((a, b) => (a.record < b.record ? 1 : -1));
        const r = payments[t][0];
        console.log(`ok   ${t} ${r ? `${payments[t].length} payment(s), latest ${r.record}: fee ${r.fee} of ${r.gross} (${r.bank})` : 'no fee published'}`);
    }
    const out = JSON.stringify({ note: 'US dollars a receipt, as the depositary bank published each payment. Written by fetch-adr-fees.js.', payments }, null, 1) + '\n';
    fs.writeFileSync(OUT, out);
}

function selftest() {
    const assert = require('assert');
    const row = c => '<tr>' + c.map(x => `<td> ${x}&nbsp;</td>`).join('') + '</tr>';
    const citi = parseCiti('<table>' + row(['US Record Date', 'US Pay Date', 'Notice', 'Type', 'Stock %', 'US Gross', 'Tax', 'Relief', 'Fee', 'Net', 'Prelim / Final'])
        + row(['09/30/2026', '12/21/2026', '', 'Cash', '0.00', '0.1185570', 'Multiple', '0.0096000', '0.0237110', 'Multiple', 'F'])
        + row(['12/10/2026', '01/07/2027', '', 'Cash', '0.00', '1.0601240', '0.2226260', '', '', '0.8374980', 'P'])
        + row(['06/11/2026', '07/09/2026', '', 'Cash', '0.00', '0.9393250', '0.1972580', '', '', '0.7420670', 'F'])
        + row(['06/11/2025', '08/01/2025', '', 'Cash', '0.00', '0.5000000', 'Multiple', '', '', 'Multiple', 'F'])
        + row(['06/11/2025', '07/29/2025', '', 'Stock', '500.00', '0.0000000', '', '', '', '', 'F']) + '</table>');
    assert.deepStrictEqual(citi, [
        { record: '2026-09-30', paid: '2026-12-21', gross: 0.118557, fee: 0.023711, tax: null, bank: 'Citi' },
        { record: '2026-06-11', paid: '2026-07-09', gross: 0.939325, fee: 0, tax: 0.197258, bank: 'Citi' },
    ], 'final cash rows; a blank fee is zero only where gross less tax is the net');
    assert.deepStrictEqual(parseJpm({ data: { items: [
        { recordDate: '2026-09-30T00:00:00.000Z', paymentDate: '2026-12-21T00:00:00.000Z', ratePerDr: 0.756531, withHoldingAmount: 0.115862, dividendFee: 0.02, status: 'Final' },
        { recordDate: '2026-09-30T00:00:00.000Z', ratePerDr: 0.768849, dividendFee: 0.02, status: 'Initial' },
        { recordDate: '2026-09-30T00:00:00.000Z', ratePerDr: 0.049723 }] } }),
    [{ record: '2026-09-30', paid: '2026-12-21', gross: 0.756531, fee: 0.02, tax: 0.115862, bank: 'JPMorgan' }], 'no fee stated is not a fee of zero');
    console.log('selftest ok');
}

if (process.argv.includes('--selftest')) selftest();
else main().catch(e => { console.error(`adr fees: ${e.message}`); process.exit(1); });
