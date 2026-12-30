#!/usr/bin/env node
// `npm run pot-report` calls this last. It renders every pot document to HTML and writes
// pot.json at the repo root, which the dashboard's Pot tab reads.
//
// Why render here rather than in the page: the repo has no runtime dependencies and no build
// step, and it is going to keep both. Markdown-to-HTML in Node costs nothing at page load and
// keeps index.html free of a parser it would otherwise have to carry forever.
//
// The subset below is exactly what the pot's own documents use — headings, tables, lists,
// blockquotes, fenced code, links, bold/italic/code spans, rules. It is not a Markdown
// implementation and should not grow into one; if a document needs something it lacks, the
// document is usually the thing to simplify.

const fs = require('fs');
const path = require('path');

const REPO = 'https://github.com/leohk23/MyStockPortfolio/blob/main/';
const ROOT = path.resolve(__dirname, '..');
const { discoveries } = require('./discoveries');   // shared with report.js - one implementation
const proposalFiles = require('./proposal-files');
// A proposal is `proposals/<file>` in whichever folder holds it (D99, D128): both pages key its
// status on that name, and a move between folders must not rename it.
const proposalId = rel => proposalFiles.isProposalPath(rel) ? 'proposals/' + path.posix.basename(rel) : rel.replace(/^pot[/]/, '');

const esc = s => s.replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Everything git actually tracks. runs.md, paper.md, scan.md, SUMMARY.md, summaries/ and logs/ are all
// gitignored, so sending a reader to the repo for those returns a GitHub 404 - which is what
// happened to the "Full breakdown: runs.md" link the moment the Pot tab went live.
const tracked = (() => {
    try {
        return new Set(require('child_process').execSync('git ls-files', { cwd: ROOT })
            .toString().split(String.fromCharCode(10)).map(s => s.trim()).filter(Boolean));
    } catch { return null; }          // not a git checkout: fall back to linking everything
})();

// Three fates for a relative link, decided by where the target actually lives.
//   in this bundle  -> switch documents inside the app, which beats leaving the page anyway
//   tracked in git  -> the repo, where it resolves
//   neither         -> not a link at all. A dead link is worse than plain text.
const linkTo = (target, fromDir, ids) => {
    if (/^(https?:|mailto:|#)/i.test(target)) return { href: target, external: true };
    const abs = path.resolve(ROOT, fromDir, target.split('#')[0]);
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    if (rel.startsWith('..')) return { href: target, external: true };
    const id = proposalId(rel);   // D99, D128
    if (ids.has(id)) return { doc: id };
    if (!tracked || tracked.has(rel)) return { href: REPO + rel, external: true };
    return { dead: true };
};

// Inline spans. Order matters: code first, so a backtick span containing an asterisk or an
// underscore is not mangled by the emphasis rules that follow.
const A = String.fromCharCode(0xE000), B = String.fromCharCode(0xE001);   // code-span sentinels
const inline = (text, fromDir, ids) => {
    const code = [];
    // Park code spans behind private-use sentinels while the other rules run. A bare number
    // would not do: the restore pass would then match every figure in the document.
    let s = esc(text).replace(/`([^`]+)`/g, (_, c) => A + (code.push(c) - 1) + B);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, target) => {
        const to = linkTo(target, fromDir, ids);
        if (to.doc) return `<a href="#" data-pot="${esc(to.doc)}">${label}</a>`;
        if (to.dead) return label;
        return `<a href="${esc(to.href)}" target="_blank" rel="noopener">${label}</a>`;
    });
    s = s.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    // Underscore emphasis too: the summary's own standfirst uses it. Anchored at a word
    // boundary on both sides so snake_case in prose is left alone.
    s = s.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
    return s.replace(new RegExp(A + "([0-9]+)" + B, "g"), (_, i) => `<code>${code[i]}</code>`);
};

const cells = row => row.replace(/^\||\|$/g, '').split('|').map(c => c.trim());

function toHtml(md, fromDir, ids = new Set()) {
    const lines = md.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/);
    const out = [];
    let list = null;          // 'ul' | 'ol' | null

    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (/^```/.test(line)) {                                   // fenced code
            closeList();
            const body = [];
            while (++i < lines.length && !/^```/.test(lines[i])) body.push(lines[i]);
            out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
            continue;
        }
        if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
            closeList();                                            // table
            const head = cells(line.trim());
            i++;
            const body = [];
            while (/^\s*\|.*\|\s*$/.test(lines[i + 1] || '')) body.push(cells(lines[++i].trim()));
            // A table whose header cells are all empty is a layout table, not a data table —
            // "Everything else" in the summary is a list of label/link pairs. Rendered as a table
            // it needs horizontal scrolling on a phone, and the long labels push the links off
            // screen where nobody finds them. A description list wraps instead.
            if (head.every(c => !c.trim()) && head.length === 2) {
                out.push('<dl class="pot-kv">' + body.map(r =>
                    `<div><dt>${inline(r[0], fromDir, ids)}</dt><dd>${inline(r[1] ?? '', fromDir, ids)}</dd></div>`
                ).join('') + '</dl>');
                continue;
            }
            out.push('<div class="pot-scroll"><table>',
                '<thead><tr>' + head.map(c => `<th>${inline(c, fromDir, ids)}</th>`).join('') + '</tr></thead>',
                '<tbody>' + body.map(r => '<tr>' + r.map(c => `<td>${inline(c, fromDir, ids)}</td>`).join('') + '</tr>').join('') + '</tbody>',
                '</table></div>');
            continue;
        }
        const h = line.match(/^(#{1,6})\s+(.*)$/);
        if (h) { closeList(); out.push(`<h${h[1].length}>${inline(h[2], fromDir, ids)}</h${h[1].length}>`); continue; }
        if (/^\s*([-*_])\s*\1\s*\1[\s-*_]*$/.test(line)) { closeList(); out.push('<hr>'); continue; }
        if (/^\s*>\s?/.test(line)) {
            closeList();                                            // blockquote, possibly several lines
            const body = [];
            while (i < lines.length && /^\s*>\s?/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
            i--;
            out.push(`<blockquote>${inline(body.join(' '), fromDir, ids)}</blockquote>`);
            continue;
        }
        const li = line.match(/^\s*([-*]|\d+\.)\s+(.*)$/);
        if (li) {
            const want = /^\d/.test(li[1]) ? 'ol' : 'ul';
            if (list !== want) { closeList(); out.push(`<${want}>`); list = want; }
            // Continuation lines are indented under the bullet; fold them into the same item.
            const body = [li[2]];
            while (/^\s{2,}\S/.test(lines[i + 1] || '') && !/^\s*([-*]|\d+\.)\s/.test(lines[i + 1])) body.push(lines[++i].trim());
            out.push(`<li>${inline(body.join(' '), fromDir, ids)}</li>`);
            continue;
        }
        if (!line.trim()) { closeList(); continue; }
        // A plain paragraph: gather its wrapped lines so the sentence reads as one.
        const body = [line.trim()];
        while ((lines[i + 1] || '').trim() && !/^(#{1,6}\s|```|\s*\||\s*>|\s*([-*]|\d+\.)\s)/.test(lines[i + 1])) body.push(lines[++i].trim());
        out.push(`<p>${inline(body.join(' '), fromDir, ids)}</p>`);
    }
    closeList();
    return out.join('\n');
}

// Newest first within each group, and the groups themselves ordered the way they are read:
// the summary, then what needs a decision, then the evidence behind it.
const listDir = (dir, kind) => {
    let names = [];
    try { names = fs.readdirSync(path.join(ROOT, dir)); } catch { return []; }
    // Newest first by the date IN THE FILENAME; mtime only for a name with no date at all.
    //
    // This used to sort by mtime, because plain name order puts '2026-08-29-RSGN.SW.md' after
    // '2026-08-29-1442-...' although it is the older file. True — but mtime is not when a run
    // happened: every provenance stamp, header reset and checkout moves it. On 11 Sep the repair of
    // misattributed stamps rewrote the 10 Sep 05:50 and 11 Sep 05:45 run reports, and they jumped
    // above that evening's 17:15 report in the app. Same lesson as pot/report.js's attribution fix:
    // the lane filename carries a UTC stamp that never changes, so that is the clock. A date-only
    // name sorts at midnight UTC of its date, which also puts the RSGN.SW case where it belongs.
    const key = f => {
        const hm = f.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})-([0-9]{2})([0-9]{2})/);
        if (hm) return Date.UTC(+hm[1], +hm[2] - 1, +hm[3], +hm[4], +hm[5]);
        const d = f.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})/);
        if (d) return Date.UTC(+d[1], +d[2] - 1, +d[3]);
        return fs.statSync(path.join(ROOT, dir, f)).mtimeMs;
    };
    return names.filter(f => f.endsWith('.md') && f !== 'README.md')
        .map(f => ({ kind, dir, file: f, at: key(f) }))
        // Same-minute files (a run's MWA, TW and ranking) tie on the stamp; break it by name so the
        // order is stable run to run instead of whatever readdir returned.
        .sort((x, y) => y.at - x.at || y.file.localeCompare(x.file));
};

// YYYY-MM-DD-HHMM out of a filename, read as UTC because that is what the lanes stamp. Files
// without one (SUMMARY.md, runs.md, scan.md, paper.md) fall back to their mtime.
const runTime = file => {
    const m = file.match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})/);
    // Date only (four August files): midnight of that date, as listDir sorts them. On mtime an edit to
    // 2026-08-28-NVDA.md put it in the app as a proposal written on 30 December.
    const day = file.match(/^(\d{4}-\d{2}-\d{2})(?!-\d{2}-\d{2}\.)/);
    if (!m) return day ? `${day[1]}T00:00:00.000Z` : null;
    return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00.000Z`;
};

function build() {
// One flat list of every proposal ever written was 62 documents and grows by about three a run,
// so the thing you actually want to read — this cycle's account of itself — sat among sixty dead
// drafts. Split by role, not by merging the files: the FILENAME is the proposal id, it is what a
// Tradelog `Pot` cell points at, what the Review lane judges a position against and what
// `paper.md` scores. Merging them would strand a live trade's reference.
//
//   runreport      <stamp>-ranking.md — the cycle's own report: inputs, ranked names with
//                  verdicts, shortlist findings, exclusions, audit notes. One per run.
//   proposal       this run's, plus anything the pot actually holds or is still deciding
//   proposalpast   superseded drafts, kept and readable, out of the way
const splitProposals = () => {
    const { FOLDERS } = proposalFiles;
    const all = listDir(FOLDERS.current, 'proposal');
    const stampOf = f => (f.match(/^(\d{4}-\d{2}-\d{2}-\d{4})/) || [])[1] || '';
    // "Live" from positions.json rather than from the filename, because a proposal from an older
    // run can still be the thesis behind a holding — 2026-09-08-2133-MWA is exactly that case.
    let live = new Set();
    try {
        const pos = JSON.parse(fs.readFileSync(path.join(ROOT, 'pot/positions.json'), 'utf8'));
        for (const p of pos.proposals || []) {
            // `phase: 'live'` means "written after the pot went live", which is nearly all of
            // them — not "still current". Only an ACCEPTED proposal earns a place here.
            if (p.state === 'accepted') live.add(p.file);
        }
        for (const h of Object.values(pos.holdings || {})) {
            for (const t of h.trades || []) if (t.pot && t.pot !== 'Y') live.add(t.pot + '.md');
        }
    } catch { /* no positions yet: newest run alone is a sane fallback */ }
    const newest = all.map(d => stampOf(d.file)).filter(Boolean).sort().pop() || '';
    // D128: what the pot bought is the thesis behind a holding, so always live.
    const bought = listDir(FOLDERS.bought, 'proposal');
    // D99, D128: what pot/archive.js has filed away, rejected or not, is history.
    const archived = [FOLDERS.rejected, FOLDERS.archive].flatMap(dir => listDir(dir, 'proposal')).map(d =>
        ({ ...d, kind: /-ranking\.md$/.test(d.file) ? 'runreport' : 'proposalpast' }));
    return [...all.map(d => {
        if (/-ranking\.md$/.test(d.file)) return { ...d, kind: 'runreport' };
        if (stampOf(d.file) === newest || live.has(d.file)) return d;
        return { ...d, kind: 'proposalpast' };
    }), ...bought, ...archived];
};

    // The document list is settled before anything is rendered: a proposal links to the sweep
    // behind it and the summary links to almost everything, so linkTo() has to know the whole
    // set to route a link inward rather than out to a repo path that may not even be tracked.
    const wanted = [
        { dir: 'pot', file: 'SUMMARY.md', kind: 'summary', title: 'Summary' },
        ...splitProposals(),
        ...listDir('pot/sweeps', 'sweep'),
        ...listDir('pot/reviews', 'review'),
        { dir: 'pot', file: 'performance.md', kind: 'actual', title: 'Actual performance' },
        { dir: 'pot', file: 'paper.md', kind: 'paper', title: 'Paper performance' },
        { dir: 'pot', file: 'runs.md', kind: 'runs', title: 'Runs and cost' },
        { dir: 'pot', file: 'calls.md', kind: 'calls', title: "Second reader's calls" },
        { dir: 'pot', file: 'questions.md', kind: 'questions', title: 'Questions for you' },
        { dir: 'pot', file: 'scan.md', kind: 'scan', title: 'Scan' },
        ...listDir('pot/summaries', 'archive'),
    ].filter(d => fs.existsSync(path.join(ROOT, d.dir, d.file)));

    const idOf = d => proposalId(`${d.dir}/${d.file}`);
    const ids = new Set(wanted.map(idOf));

    const docs = wanted.map(d => {
        const full = path.join(ROOT, d.dir, d.file);
        return {
            id: idOf(d),
            kind: d.kind,
            title: d.title || d.file.replace(/\.md$/, ''),
            // The time in the NAME, not the file's mtime. A name is stamped when the run starts
            // and the mtime when report.js later writes provenance into it, so the two differ by
            // however long the lane took — 2026-08-31-2024-MWA showed as 20:34, ten minutes adrift
            // from its own title, on top of the hour that local rendering adds in BST.
            updated: runTime(d.file) || fs.statSync(full).mtime.toISOString(),
            html: toHtml(fs.readFileSync(full, 'utf8'), d.dir, ids),
        };
    });

    const out = { generated: new Date().toISOString(), docs };
    // Where each watchlist name came from, so the Watchlist tab can say which the Sweep found.
    // Shipped here rather than in watchlist.json because it is DERIVED from git, and a field an
    // agent writes about its own work is exactly what A20 refuses to trust.
    out.origins = Object.fromEntries([...discoveries(ROOT)].map(([t, v]) => [t, v]));
    out.calendar = calendar();
    fs.writeFileSync(path.join(ROOT, 'pot.json'), JSON.stringify(out));
    const kb = (fs.statSync(path.join(ROOT, 'pot.json')).size / 1024).toFixed(0);
    console.log(`wrote pot.json: ${docs.length} documents, ${kb}KB`);
    return out;
}

// The lanes' timetable for the Calendar tab, as pot-design §4.2 states it. Task Scheduler and
// cron-job.org are the copies that fire, so a change there is a change here. Laptop cycles in UK
// local time by weekday (0 = Sunday); GitHub's runs in UTC.
const SCHEDULE = {
    cycles: [['09:00'], ['06:30', '12:45', '21:15'], ['06:30', '12:45', '21:15'], ['06:30', '12:45', '21:15'],
        ['06:30', '12:45', '21:15'], ['06:30', '12:45', '21:15'], ['09:00']],
    secondSweep: { days: [1, 3, 5], cloudUtc: '11:17', laptop: '12:45' },   // D88, D111, D118
    reviewUtc: '00:31',                                                       // D114, D118
};

// What the Calendar tab shows of the pot (D130): the timetable, the Review's booked checks and the
// night it is next due, and the Deep dive's reopenings with where each stands. Read with the same
// parsers the lanes' gates use (review-due.js, deepdive-due.js), so the calendar cannot read a
// booking differently from the script that acts on it. Nothing here touches the network: a filing
// row not yet seen to land reads as waiting until the cycle's own check finds it. Past runs need
// nothing extra, being the documents' own stamps.
function calendar(now = Date.now()) {
    const read = (f, d = null) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); } catch { return d; } };
    const reviewDue = require('./review-due');
    const reopen = require('./deepdive-due');
    let names = [];
    try { names = fs.readdirSync(path.join(ROOT, 'pot/reviews')); } catch { /* none yet */ }
    const newest = names.filter(f => /^\d{4}-\d{2}-\d{2}-\d{4}\.md$/.test(f)).sort().pop();
    const md = newest ? fs.readFileSync(path.join(ROOT, 'pot/reviews', newest), 'utf8') : '';
    const holdings = Object.keys(read('pot/positions.json', {}).holdings || {});
    const review = {
        doc: newest ? proposalId(`pot/reviews/${newest}`) : null,
        checks: reviewDue.booked(md).rows,
        next: reviewDue.nextDue({ names, md, signals: read('signals.json'), holdings, now }),
    };
    const { rows } = reopen.allBookings(ROOT);
    const ctx = reopen.context(ROOT);
    // One company, one name, exactly as the cycle's check sees it (D131).
    const co = reopen.companies(rows, ROOT);
    const c = reopen.classify(rows, read(reopen.STATE, {}), { held: ctx.held, now, inReach: t => ctx.inReach(co.listing(t)), same: co.same });
    const doc = file => (file === reopen.HAND ? null : proposalId(file));
    const as = (list, status, extra = () => ({})) => list.map(r => ({
        ticker: r.ticker, event: r.event, ...(r.sec ? { sec: r.sec } : {}), from: r.from, by: r.by, why: r.why, status,
        doc: doc(r.file), leo: r.file === reopen.HAND, ...extra(r) }));
    const bookings = [
        ...as(c.due, 'landed', r => ({ landed: r.landed.filed })),
        ...as(c.waiting, 'waiting'), ...as(c.unchecked, 'waiting'),
        ...as(c.lapsed, 'lapsed'),
        ...as(c.closed, 'closed', r => (r.read ? { read: proposalId(r.read), proposed: r.proposed } : { closedAs: r.closedAs })),
        ...as(c.close, 'closed', r => ({ closedAs: r.closedAs })),
        // A booking a later ranking made again (c.superseded) is left out: the newer one is here.
        ...as(c.refused, 'refused'),
    ];
    return { generated: new Date(now).toISOString(), schedule: SCHEDULE, review, bookings };
}

if (require.main === module) build();
module.exports = { build, toHtml, calendar };
