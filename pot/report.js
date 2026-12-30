#!/usr/bin/env node
// `npm run pot-report` — everything you need after a run, in three files.
//
//   pot/SUMMARY.md          the entry point. A bookmark that never moves.
//   pot/summaries/*.md    one dated report per run — the record that never overwrites.
//   pot/runs.md           the ledger: what each lane did, and what it cost.
//   pot/scan.md           what the free lane found, in prose. Rewritten each run.
//   pot/logs/*.md         readable transcripts, rendered from Codex JSONL.
//
// D12: judgement is measured by the return, so what is recorded here is PROVENANCE. Every figure
// comes from the session transcripts under ~/.codex/sessions/, never from what an agent said about
// itself — a model cannot see its own token accounting, which is why every proposal header so far
// reads "tokens: unknown" while the log has it to the token.

const fs = require('fs');
const path = require('path');
const os = require('os');

const SESSIONS = path.join(os.homedir(), '.codex', 'sessions');
const LOGS = 'pot/logs';
const { discoveries } = require('./discoveries');   // shared with bundle.js - one implementation
// Where lanes write and what is current; the other folders are proposal-files.js's (D128).
const PROPOSALS = require('./proposal-files').FOLDERS.current;

const fmt = n => n == null ? '–' : n.toLocaleString();
const mmss = s => s == null ? '–' : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
const when = t => (t || '').slice(0, 16).replace('T', ' ');
const read = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

function sessionFiles(root, out = []) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
        const full = path.join(root, e.name);
        if (e.isDirectory()) sessionFiles(full, out);
        else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(full);
    }
    return out;
}

const parseJsonl = file => fs.readFileSync(file, 'utf8').trim().split('\n')
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

// One run's facts, all read from the log rather than asserted by the agent.
function summarise(file) {
    let lines;
    try { lines = parseJsonl(file); } catch { return null; }
    if (!lines.length) return null;
    const blob = JSON.stringify(lines);
    const started = lines[0].timestamp || null, ended = lines[lines.length - 1].timestamp || null;
    const totals = [...blob.matchAll(/"total_token_usage":(\{[^}]*\})/g)].pop();
    // The lane comes from the INSTRUCTION, not from anywhere in the transcript. Searching the
    // whole blob found the first `brief-*.md` mentioned anywhere — and a deep dive reads the
    // sweep's output, while AGENTS.md names every brief — so a deep-dive run was being filed as a
    // sweep, and its proposal stamped with another run's model and token count.
    // Codex's VS Code extension records the prompt only as an event (14 Dec 2026): Leo's own session,
    // pasting a summary for a second opinion, was filed as a deep dive through the blob fallback.
    const asked = lines.find(l => l.payload?.item?.type === 'UserMessage')
        ?.payload.item.content?.map(c => c.text).join(' ')
        || lines.find(l => l.type === 'event_msg' && l.payload?.type === 'user_message')?.payload.message || '';
    // An ad-hoc `codex exec` in this repo is not a lane run, and the blob fallback below cannot
    // tell the difference: AGENTS.md names every brief, so it matches inside ANY transcript. Four
    // one-line verification probes on 8 Sep were filed as "review" runs on that basis. run-lane.ps1
    // sends exactly one prompt shape, so anything with a prompt of its own is somebody at a
    // terminal. An empty `asked` still falls through — the oldest logs store the prompt elsewhere.
    // A byte-order mark is allowed in front: since 8 Nov the brief reaches the agent on stdin, and
    // Windows PowerShell puts one there unless the console is set not to (run-lane.ps1).
    if (asked && !/^﻿?Follow the instructions in /.test(asked)) return null;
    const brief = (asked.match(/pot[\\/]brief-([a-z-]+)\.md/) || [])[1]
        || (blob.match(/pot[\\/]brief-([a-z-]+)\.md/) || [])[1] || null;
    return {
        file, started, ended, brief, lines,
        lane: brief ? brief.replace(/-/g, ' ') : 'unknown',
        model: (blob.match(/"model":"([^"]+)"/) || [])[1] || null,
        // How hard the model was told to think. Set globally in ~/.codex/config.toml, so it can
        // change between cycles with nothing in the repo to show it — which is exactly why it
        // belongs in the ledger beside the model. Every run to 7 Sep 2026 logged "high"; the
        // config briefly read "low" on 8 Sep before being set back, and no run used it.
        effort: (blob.match(/"reasoning_effort":"([^"]+)"/) || [])[1] || null,
        seconds: started && ended ? Math.round((Date.parse(ended) - Date.parse(started)) / 1000) : null,
        usage: totals ? JSON.parse(totals[1]) : null,
        repo: /MyStockPortfolio/.test((blob.match(/"cwd":"([^"]+)"/) || [])[1] || ''),
        // OpenAI's own quota, which the runtime reports back and nothing else records. The token
        // counts above say what a run COST; this says how much of the allowance is left, and the
        // two answer different questions — at five cycles a day the weekly window is the one that
        // runs out first, and it is invisible until Codex simply refuses.
        // The LAST reading of each window, wherever it sits. Not simply the last rate_limits record:
        // a run that hits its limit ends on a second one (limit_id "premium") with both windows
        // null, and reading only that blanked exactly the runs that died on the limit (30 Oct 06:53,
        // 1 Nov 09:25, 6 Nov 00:55), handing their share of the allowance to the next run's figure.
        limits: (() => {
            const win = name => {
                const m = [...blob.matchAll(new RegExp('"' + name + '":\\{"used_percent":([\\d.]+),"window_minutes":(\\d+),"resets_at":(\\d+)\\}', 'g'))].pop();
                return m ? { used: Number(m[1]), minutes: Number(m[2]), resets: Number(m[3]) } : null;
            };
            const primary = win('primary'), secondary = win('secondary');
            return primary || secondary ? { primary, secondary } : null;
        })(),
        // Which files this run wrote — so its provenance header can be stamped from the log
        // rather than from the agent's own guess at what model it is.
        wrote: [...new Set(lines.filter(l => l.payload?.item?.type === 'FileChange')
            .flatMap(l => Object.keys(l.payload.item.changes || {})))],
    };
}

// ---------------------------------------------------------------- readable transcript
//
// The raw JSONL is ~1MB and mostly encrypted reasoning blobs and whole-file dumps. What is worth
// reading is the shape of the run: what it was asked, what it searched for, what it ran, what it
// wrote, what it concluded. Output is truncated on purpose — this is a record to skim, and the
// JSONL is still there when the detail matters.
const clip = (s, n) => { s = String(s ?? '').replace(/\r/g, '').trim(); return s.length > n ? s.slice(0, n) + ' …' : s; };

function renderTranscript(run) {
    const items = run.lines.filter(l => l.payload?.type === 'item_completed').map(l => l.payload.item);
    const out = [
        `# ${run.lane} — ${when(run.started)}`, '',
        `\`${run.model}\`, ${mmss(run.seconds)}, ${fmt(run.usage?.total_tokens)} tokens`,
        `[${path.basename(run.file)}](${run.file.replace(/\\/g, '/')}) (raw)`, '',
    ];
    let searches = 0, commands = 0;
    for (const it of items) {
        if (it.type === 'UserMessage') {
            out.push('## Asked', '', '> ' + clip(it.content?.map(c => c.text).join(' '), 400), '');
        } else if (it.type === 'AgentMessage') {
            out.push('## Said', '', clip(it.content?.map(c => c.text).join('\n'), 1600), '');
        } else if (it.type === 'Extension' && it.kind === 'web.search') {
            searches++;
            // One Extension item can carry several queries; `query` is a joined summary and is
            // sometimes null, so the authoritative list is action.queries.
            const queries = it.action?.queries?.length ? it.action.queries : (it.query ? [it.query] : []);
            const urls = [...new Set((it.results || []).map(r => r.url || r.domain).filter(Boolean))].slice(0, 5);
            for (const q of queries) out.push(`**searched** \`${clip(q, 150)}\``);
            for (const u of urls) out.push(`  - ${u}`);
            out.push('');
        } else if (it.type === 'CommandExecution') {
            commands++;
            const cmd = Array.isArray(it.command) ? it.command[it.command.length - 1] : it.command;
            out.push('```', clip(cmd, 300), `→ exit ${it.exit_code}${it.duration?.secs != null ? ` (${it.duration.secs}s)` : ''}`, '```', '');
        } else if (it.type === 'FileChange') {
            for (const [f, c] of Object.entries(it.changes || {})) {
                out.push(`**${c.type}** \`${f.split(/[\\/]/).slice(-2).join('/')}\``
                    + (c.content ? ` — ${c.content.split('\n').length} lines` : ''), '');
            }
        }
    }
    out.splice(4, 0, `${searches} web search${searches === 1 ? '' : 'es'}, ${commands} command${commands === 1 ? '' : 's'}`, '');
    return out.join('\n');
}

// Stamp a run's provenance onto the files that run produced.
//
// D12 says the record is provenance, and that it comes from the log rather than from the agent —
// and the agent is measurably unreliable here. The last Sweep headed its own output
// "model: Codex (GPT-5) · tokens: unknown" when the runtime recorded `gpt-5.6-sol` and 4,460,184
// tokens. It is not being careless: a model genuinely cannot see its own accounting, and asking it
// to try invites a confident wrong answer instead of an honest blank.
//
// The log also says which files each run wrote, so there is no guessing about what to stamp.
// Rewrites the first line only, and only when it already looks like a provenance header, so a
// hand-written file is never touched.
// The log records the path the agent SAID it wrote, which is not always the path that
// survived. The 29 Aug deep dive announced pot/proposals/2026-08-29-1322-NVDA.md and then
// renamed its output to ...-1442-... before exiting, so this read a file that no longer
// existed, swallowed the ENOENT, and published two proposals still headed "model: pending".
//
// When the logged path is gone, look in the same directory for a file this run plausibly left:
// still carrying an unstamped header, and modified after the run began. Narrow enough not to
// claim somebody else's file, and it is the rename case in practice.
// Which run wrote a file is read from the file's NAME, not its mtime. The brief mandates a UTC
// `YYYY-MM-DD-HHMM` stamp in every lane filename, and that stamp never changes; mtime moves on every
// provenance stamp, header reset and git checkout. Attributing by `mtime >= run.started` with no upper
// bound let the 29 Aug 13:18 deep dive — whose two recorded outputs had since been renamed — claim
// ranking files written on 10 and 11 Sep, and a header reset during the repair re-armed it by bumping
// their mtime to the minute of the reset. A run can only have written a file whose name was stamped
// during its own lifetime, so that window is the test. GRACE covers a name picked a minute or two
// either side of the first and last log lines.
const STAMP_GRACE_MS = 3 * 60 * 1000;
const stampMs = name => {
    const m = name.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})-([0-9]{2})([0-9]{2})/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
};
const inWindow = (name, run) => {
    const t = stampMs(name);
    const s = Date.parse(run.started || ''), e = Date.parse(run.ended || run.started || '');
    return t != null && Number.isFinite(s) && Number.isFinite(e)
        && t >= s - STAMP_GRACE_MS && t <= e + STAMP_GRACE_MS;
};

function renamedOutput(dir, run, claimed) {
    const NL = String.fromCharCode(10);
    let best = null, entries = [];
    try { entries = fs.readdirSync(dir); } catch { return null; }
    for (const name of entries) {
        const rel = dir + '/' + name;
        if (!name.endsWith('.md') || claimed.has(rel) || !inWindow(name, run)) continue;
        let head;
        try { head = fs.readFileSync(rel, 'utf8').split(NL)[0].trim(); } catch { continue; }
        if (!/^model:[ ]*(pending|.?<)/i.test(head)) continue;
        const t = stampMs(name);
        if (!best || t > best.t) best = { rel, t };
    }
    return best && best.rel;
}

// D95: what the second reader actually changed, measured rather than taken from its own account.
// The file as the drafter committed it against the file now, both without the provenance lines and
// without the Second reader section, so an examination that only appended its section reads as
// such. Lines compared as a multiset, so an edited line counts once added and once removed.
// A section headed "Added by Leo" is left out the same way (D149): Leo's own amendment, made after
// the examination, is not the second reader's work.
const withoutReview = text => {
    const out = [];
    let inSection = false;
    for (const [i, raw] of text.replace(/\r/g, '').split('\n').entries()) {
        const l = raw.trim();
        if (i === 0 || /^examined:/i.test(l)) continue;
        if (/^##+ (?:Second reader|Added by Leo)/i.test(l)) { inSection = true; continue; }
        if (inSection && /^#{1,2} /.test(l)) inSection = false;
        if (!inSection && l) out.push(l);
    }
    return out;
};
function amendments(draft, now) {
    const count = a => a.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map());
    const A = count(withoutReview(draft)), B = count(withoutReview(now));
    let added = 0, removed = 0;
    for (const [l, n] of A) removed += Math.max(0, n - (B.get(l) || 0));
    for (const [l, n] of B) added += Math.max(0, n - (A.get(l) || 0));
    const section = /^##+ Second reader/im.test(now);
    if (!added && !removed) return section ? 'Second reader section only, no amendments' : 'no amendments and no Second reader section';
    return `+${added} -${removed} lines outside its Second reader section`;
}
// D106: the second reader's calls. Dated tests it wrote in a `### Calls` table in the ranking file,
// with its own forecast, scored by the Review in a `## Calls` table. What it found is on the page
// already; this measures whether its judgement is any good, by examiner, so the two models can be
// compared. Parsed from the documents rather than kept in a store: the proposal and the review stay
// the record, and nothing here can drift from them.
function sectionRows(md, heading) {
    const rows = [];
    let inside = false;
    for (const raw of md.replace(/\r/g, '').split('\n')) {
        const l = raw.trim();
        if (/^#{1,6} /.test(l)) { inside = heading.test(l); continue; }
        if (!inside || !l.startsWith('|') || /^\|[\s:|-]+\|$/.test(l)) continue;
        rows.push(l.replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
    }
    return rows.slice(1);          // the first row is the header
}
// An id is the run's stamp and the row's place, so nobody has to write one. A row that cannot be
// read is reported, never dropped: a call that silently vanished would flatter the score.
function parseCalls(md, stamp) {
    const calls = [], bad = [];
    sectionRows(md, /^### Calls\b/).forEach((c, i) => {
        const id = `${stamp}-${i + 1}`, expect = (c[3] || '').toLowerCase();
        if (c.length !== 5 || !/^\d{4}-\d{2}-\d{2}$/.test(c[2]) || !/^(pass|fail)$/.test(expect)) { bad.push(id); return; }
        calls.push({ id, name: c[0], test: c[1], by: c[2], expect, ifFails: c[4] });
    });
    return { calls, bad };
}
function parseScores(md) {
    return sectionRows(md, /^## Calls\b/).filter(c => c.length === 4 && /^(pass|fail|void)$/i.test(c[1]))
        .map(c => ({ id: c[0], result: c[1].toLowerCase(), figure: c[2], source: c[3] }));
}
// Each call's state on a date. Scores arrive oldest first, so a later review corrects an earlier one.
function scoreCalls(calls, scores, today) {
    const byId = new Map(scores.map(s => [s.id, s]));
    return calls.map(c => {
        const s = byId.get(c.id);
        if (!s) return { ...c, state: c.by <= today ? 'due' : 'waiting' };
        return { ...c, ...s, state: 'scored', right: s.result === 'void' ? null : s.result === c.expect };
    });
}
function callsPage(rows, bad, today) {
    const table = (head, list, cell) => ['| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|',
        ...list.map(c => '| ' + cell(c).join(' | ') + ' |')].join('\n');
    const of = state => rows.filter(c => c.state === state);
    const open = c => [c.id, c.name, c.test, c.by, c.expect, c.ifFails];
    const openHead = ['id', 'name', 'test', 'by', 'expected', 'if it fails'];
    const models = [...new Set(rows.map(c => c.model))].sort();
    const count = (label, mine) => [label, mine.filter(c => c.right === true).length, mine.filter(c => c.right === false).length,
        mine.filter(c => c.state === 'scored' && c.right === null).length,
        mine.filter(c => c.state !== 'scored').length];
    const tally = m => count(m, rows.filter(c => c.model === m));
    // D136: by route too, once a thesis-led proposal has drawn a call.
    const routes = rows.some(c => c.route === 'thesis') ? ['thesis-led', 'cheapness'] : [];
    const routeTally = r => count(r, rows.filter(c => (c.route === 'thesis') === (r === 'thesis-led')));
    return `# Second reader's calls

_${today}. Each dated test the second reader set (D106), with what it expected, scored by the Review
against the company's own figure. Right means what it expected happened. This measures its
judgement; what its research found is in the proposals._

${models.length ? table(['examiner', 'right', 'wrong', 'void', 'not scored yet'], models, tally) : '_No calls yet._'}
${routes.length ? '\n' + table(["route", "right", "wrong", "void", "not scored yet"], routes, routeTally) + '\n' : ''}
${bad.length ? `\n**Could not be read, so not counted:** ${bad.join(', ')}. A row needs five cells, a date as YYYY-MM-DD, and pass or fail.\n` : ''}
## Due

${of('due').length ? table(openHead, of('due'), open) : '_Nothing due._'}

## Waiting

${of('waiting').length ? table(openHead, of('waiting').slice().sort((a, b) => a.by.localeCompare(b.by)), open) : '_Nothing waiting._'}

## Scored

${of('scored').length ? table(['id', 'name', 'test', 'expected', 'result', 'figure', 'source', 'right'], of('scored'),
        c => [c.id, c.name, c.test, c.expect, c.result, c.figure, c.source, c.right == null ? '–' : c.right ? 'yes' : 'no']) : '_Nothing scored yet._'}
`;
}
function writeCalls(today) {
    const rankings = require('./proposal-files').list().filter(x => x.file.endsWith('-ranking.md')).map(x => x.rel)
        .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
    const calls = [], bad = [];
    // D136: a call on a name the same run proposed through the thesis-led route counts to that route.
    const led = new Set((read('pot/positions.json', {}).proposals || []).filter(p => p.route === 'thesis').map(p => p.id));
    for (const rel of rankings) {
        const md = fs.readFileSync(rel, 'utf8');
        const stamp = path.basename(rel).replace(/-ranking\.md$/, '');
        const parsed = parseCalls(md, stamp);
        const model = md.match(/^examined: `([^`]+)`/m)?.[1] || 'unknown';
        calls.push(...parsed.calls.map(c => ({ ...c, model,
            route: led.has(`${stamp}-${c.name.replace(/[`*]/g, '').trim()}`) ? 'thesis' : 'cheapness' })));
        bad.push(...parsed.bad);
    }
    let reviews = [];
    try { reviews = fs.readdirSync('pot/reviews').filter(f => f.endsWith('.md')).sort(); } catch { /* none yet */ }
    const scores = reviews.flatMap(f => parseScores(fs.readFileSync('pot/reviews/' + f, 'utf8')));
    const known = new Set(calls.map(c => c.id));
    bad.push(...scores.filter(s => !known.has(s.id)).map(s => s.id + ' (scored, but no such call)'));
    const rows = scoreCalls(calls, scores, today);
    fs.writeFileSync('pot/calls.md', callsPage(rows, bad, today));
    return { due: rows.filter(c => c.state === 'due').length, bad: bad.length };
}
// A proposal that ended early in the last three days (D102, D109), so a placed order gets cancelled.
// `expiredOn` exists only from D109, so the older early ends are not listed. One already superseded
// when it ended is not either: Leo was shown its successor, not it. Superseded after, by the fresh
// proposal its end allowed, it still is: that order may be at the broker.
const EARLY_END = {
    above: 'more than 5% above its limit, so out of reach; a fresh Deep dive may propose it at the new price (D109)',
    ceiling: 'above its ceiling, so out of the cheapest 10% it was proposed in, and out of reach; the name is free for a fresh Deep dive (D124)',
    fall: 'more than 10% below the price it was written at, so the numbers it rested on no longer hold (D102)',
    results: 'the company has reported since it was written (D102)',
};
const earlyEnds = (proposals, today) => proposals.filter(p => p.state === 'expired' && EARLY_END[p.expiredBy]
    && p.expiredOn && p.expiredOn > new Date(Date.parse(today + 'T00:00:00Z') - 3 * 864e5).toISOString().slice(0, 10)
    && (!p.supersededBy || p.supersededBy.slice(0, 10) >= p.expiredOn));
// The rule gaps still waiting for Leo (D106).
const openQuestions = md => sectionRows(md, /^## Questions\b/).filter(c => /^open$/i.test(c[c.length - 1] || ''));
// The second reader's own line, for the table of what is waiting. Its reason stays on the proposal.
const ownLine = md => (md.match(/^\*\*Would I (?:place it|keep the cash):\*\*\s*(.+)$/m)?.[1] || '')
    .split(/,? because /)[0].replace(/\|/g, '/').trim() || null;

// The drafter's version is the commit that added the file. Null when git cannot say (not yet
// committed, or no repository), and the line then simply carries no measure.
function contribution(rel, now) {
    try {
        const cp = require('child_process');
        const added = cp.execFileSync('git', ['log', '--diff-filter=A', '--format=%H', '--', rel], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
            .trim().split('\n').filter(Boolean).pop();
        if (!added) return null;
        // The first commit of the history (D152) holds every older file as it already stood, so it is
        // no drafter's version and would measure as "no amendments".
        if (cp.execFileSync('git', ['log', '-1', '--format=%P', added], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === '') return null;
        return amendments(cp.execFileSync('git', ['show', `${added}:${rel}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), now);
    } catch { return null; }
}

function stampProvenance(run, claimed = new Set()) {
    const fresh = (run.usage?.input_tokens ?? 0) - (run.usage?.cached_input_tokens ?? 0);
    const line = `model: \`${run.model}\`, lane: ${run.lane}, ${when(run.started)}, `
        + `${mmss(run.seconds)}, ${fmt(run.usage?.total_tokens)} tokens `
        + `(${fmt(fresh)} fresh, ${fmt(run.usage?.cached_input_tokens)} cached, ${fmt(run.usage?.output_tokens)} out), `
        + `stamped from the session log rather than self-reported`;
    let stamped = 0;
    for (const abs of run.wrote || []) {
        // From the LAST MyStockPortfolio/: a cloud Sweep (D111) ran on a GitHub runner, whose
        // checkout is D:\a\MyStockPortfolio\MyStockPortfolio, the name twice.
        const rel = abs.replace(/\\/g, '/').replace(/^.*MyStockPortfolio\//, '');
        if (!rel.startsWith('pot/') || !rel.endsWith('.md')) continue;
        const onDisk = fs.existsSync(rel) ? rel
            : renamedOutput(rel.slice(0, rel.lastIndexOf('/')), run, claimed);
        if (!onDisk) continue;
        try {
            const body = fs.readFileSync(onDisk, 'utf8');
            const nl = body.indexOf('\n');
            const head = nl < 0 ? '' : body.slice(0, nl);
            if (nl < 0 || !/^model:/i.test(head)) continue;
            // D95. The Deep dive's second reader edits files the drafter wrote. Line 1 stays the
            // drafter's; the examiner is named on line 2, `examined: ...`, claimed under its own key
            // so the drafter (an older run, so stamped after it) still claims line 1. A proposal the
            // examiner raised itself is headed `lane: examine`, and line 1 is then the examiner's.
            const raised = /lane:[ ]*examine/i.test(head);
            if (run.brief === 'examine' && !raised) {
                const key = 'examine:' + onDisk;
                if (claimed.has(key)) continue;
                claimed.add(key);
                // Unmeasurable now, but measured when it was stamped: keep that.
                const measured = contribution(onDisk, body)
                    || (body.match(/^examined:.*?; ((?:\+\d|no amendments|Second reader section only)[^\r\n]*)/m) || [])[1];
                const examined = 'examined: ' + line.slice('model: '.length) + (measured ? '; ' + measured : '');
                const rest = body.slice(nl + 1), nl2 = rest.indexOf('\n');
                const next = /^examined:/i.test(rest)
                    ? head + '\n' + examined + (nl2 < 0 ? '' : rest.slice(nl2))
                    : head + '\n' + examined + '\n' + rest;
                if (next !== body) { fs.writeFileSync(onDisk, next); stamped++; }
                continue;
            }
            if (run.brief !== 'examine' && raised) continue;    // the examiner's own: not this run's to stamp
            // Runs arrive newest-first, so the first to claim a file is the one that last wrote it.
            if (claimed.has(onDisk)) continue;
            claimed.add(onDisk);
            const next = head === line ? null : line + body.slice(nl);
            if (next) { fs.writeFileSync(onDisk, next); stamped++; }
        } catch { /* the file may have been renamed or removed since; not worth failing over */ }
    }
    // Also claim what this run wrote WITHOUT recording the write. The 10 Sep 05:45 and 11 Sep 05:40
    // deep dives each produced a ranking file their logs never listed as a FileChange, and the 10 Sep
    // 05:30 review recorded no write at all, so no run ever claimed those outputs and an older run
    // stole them. Only PENDING files, and only inside this run's name-stamp window: a run may claim
    // what was named during its own lifetime and never overwrite a stamp another run already set.
    const LANE_DIR = { deepdive: PROPOSALS, sweep: 'pot/sweeps', review: 'pot/reviews' };
    const laneDir = LANE_DIR[run.brief];
    let laneFiles = [];
    if (laneDir) { try { laneFiles = fs.readdirSync(laneDir); } catch { /* no directory yet */ } }
    for (const name of laneFiles) {
        const rel = laneDir + '/' + name;
        if (!name.endsWith('.md') || claimed.has(rel) || !inWindow(name, run)) continue;
        try {
            const body = fs.readFileSync(rel, 'utf8');
            const nl = body.indexOf(String.fromCharCode(10));
            if (nl < 0 || !/^model:[ ]*pending/i.test(body.slice(0, nl))) continue;
            if (/lane:[ ]*examine/i.test(body.slice(0, nl))) continue;   // the second reader's own (D95)
            claimed.add(rel);
            fs.writeFileSync(rel, line + body.slice(nl));
            stamped++;
        } catch { /* renamed or removed since; not worth failing over */ }
    }
    return stamped;
}

// D95: a Deep dive's documents say when no second reader finished, rather than leaving a missing
// line to be noticed. On 25 Oct the examiner hit Claude's session limit after one turn and the
// run's files read exactly like a drafter's alone. Each file of a draft from 25 Oct on that has no
// `examined:` line gets `examined: not run`, with the reason from the run log. A later examination
// replaces it, since stampProvenance rewrites any `examined:` line it finds.
const D95_FROM = '2026-10-25';
function examinerHitLimit(ex, runLog) {
    const t = Date.parse(ex.started || '');
    const re = /^=== (\S+)\s+\S+\s+pot[\\/]brief-examine\.md ===$([\s\S]*?)(?=^===|(?![\s\S]))/gm;
    for (const m of runLog.matchAll(re)) {
        if (Math.abs(Date.parse(m[1]) - t) < 3 * 60 * 1000) return /(session|usage) limit/i.test(m[2]);
    }
    return false;
}
function markUnexamined(runs, runLog) {
    let names = [];
    try { names = fs.readdirSync(PROPOSALS); } catch { return 0; }
    let marked = 0;
    for (const d of runs.filter(r => r.brief === 'deepdive' && (r.started || '') >= D95_FROM)) {
        const end = Date.parse(d.ended || d.started);
        const ex = runs.find(r => r.brief === 'examine' && Date.parse(r.started) >= end - 60 * 1000
            && Date.parse(r.started) - end < 90 * 60 * 1000);
        const reason = !ex ? 'no second reader ran in this cycle'
            : examinerHitLimit(ex, runLog) ? `the second reader (${ex.model}) hit Claude's session limit`
            : (ex.wrote || []).length ? `the second reader (${ex.model}) ran but left this file untouched`
            : `the second reader (${ex.model}) did not finish`;
        for (const name of names) {
            if (!name.endsWith('.md') || !inWindow(name, d)) continue;
            const rel = PROPOSALS + '/' + name;
            try {
                const body = fs.readFileSync(rel, 'utf8'), nl = body.indexOf('\n');
                const head = nl < 0 ? '' : body.slice(0, nl);
                if (!/^model:/i.test(head) || /pending/i.test(head) || /lane:[ ]*examine/i.test(head)) continue;
                if (/^examined:/i.test(body.slice(nl + 1))) continue;
                fs.writeFileSync(rel, head + '\n' + 'examined: not run, ' + reason + '\n' + body.slice(nl + 1));
                marked++;
            } catch { /* renamed or removed since */ }
        }
    }
    return marked;
}

// The world-breadth block, as its own function rather than inline: it nests a template literal
// inside a template literal inside a map, which is where the last three attempts at this file
// went wrong.
function worldSection(sig) {
    const w = sig?.world;
    if (!w) return '_No world data — run `npm run fetch`._';
    const rows = w.deepest.map(d =>
        `| ${d.country} (\`${d.yahoo}\`) | ${(d.fromAth * 100).toFixed(0)}% | peak ${d.athDay} |`).join('\n');
    const dead = w.notTrading.length
        ? '\n\n**No longer trading:** ' + w.notTrading.map(d => `${d.country} (\`${d.yahoo}\`)`).join(', ')
            + ' — wound up, and still quoted at the last price each ever traded at.'
        : '';
    return `${w.says}.\n\n| furthest below its own all-time high | | |\n|---|---:|---|\n${rows}${dead}`;
}

// Same reason as worldSection: nested template literals inside a map, kept out of the big one.
function unannotatedLines(files) {
    if (!files.length) return '';
    return files.map(f => `- **Saved but not listed** — [${f}](reading/${f}) sits in \`pot/reading/\` `
        + 'with no entry in [reading.md](reading.md). The one line saying why you kept it is the '
        + 'part no machine can supply.').join('\n') + '\n';
}

// D141: a valuation lens that needs Leo, from signals.json's `lenses`. One line each kind, settled by
// a bySymbol row in valuation-lenses.json, after which the name drops off.
function lensLines(lenses) {
    if (!lenses) return '';
    const out = [];
    if (lenses.none?.length) out.push(`- **No valuation lens** for ${lenses.none.map(x => `${x.ticker} (${x.industry || x.type || 'no industry'})`).join(', ')}: `
        + 'no forward reading until its industry or the symbol is in valuation-lenses.json.');
    if (lenses.doubt?.length) out.push(`- **No-growth lens on a grower** for ${lenses.doubt.map(x => `${x.ticker} (${x.why.match(/\d+ of \d+/)?.[0]} years up)`).join(', ')}: `
        + 'sales per share keep rising, which the industry default reads as a cyclical. A bySymbol row in valuation-lenses.json settles each (D141).');
    return out.length ? out.join('\n') + '\n' : '';
}

// ---------------------------------------------------------------- build

/* ---------------- paper performance ---------------- */

// Every name this pot has named, marked from the day it was named as if bought at that day's
// close and held. NOT P&L: it scores every call, bought or not. Written before the pot had money,
// when judgement was the only thing to measure; since the first contribution (4 Sep) the money
// itself is measured on performance.md, and the two answer different questions.
//
// Local currency, deliberately. A GBP mark folds in FX and answers a different question; the
// question here is whether the name itself was a good call. The FX leg earns its column when real
// money makes it a real return.
const NOISE_DAYS = 20;      // under this a return is a wiggle. Say so rather than print it plainly.

// Mark one name from one date. Returns null when there is no local series to mark it against — a
// blank row is honest, a zero is not.
function mark(hist, ticker, fromDay) {
    const series = hist && hist.closes ? hist.closes[ticker] : null;
    if (!series || !hist.days || !hist.days.length || !fromDay) return null;
    const start = hist.days.findIndex(d => d >= fromDay);
    if (start < 0) return null;
    let entry = null, entryAt = -1;
    for (let j = start; j < series.length; j++) if (series[j] != null) { entry = series[j]; entryAt = j; break; }
    let now = null, nowAt = -1;
    for (let j = series.length - 1; j >= 0; j--) if (series[j] != null) { now = series[j]; nowAt = j; break; }
    if (entry == null || now == null || !(entry > 0) || nowAt < entryAt) return null;
    return { entry, now, days: nowAt - entryAt, ret: (now - entry) / entry };
}

const pct1 = r => `${r >= 0 ? '+' : '−'}${(Math.abs(r) * 100).toFixed(1)}%`;
const px = v => (v >= 1000 ? v.toFixed(0) : v.toFixed(2));

function paperTable(rows, dateHeader) {
    if (!rows.length) return '_None yet._';
    // Still marked once Leo has said no: over time this is the record of whether he was right to.
    const name = r => `\`${r.ticker}\`${r.n > 1 ? ` ×${r.n}` : ''}${r.rejected ? ' rejected' : ''}`;
    const line = r => r.m
        ? `| ${r.date} | ${name(r)} | ${r.m.days} | ${px(r.m.entry)} | ${px(r.m.now)} `
          + `| ${pct1(r.m.ret)}${r.m.days < NOISE_DAYS ? ' †' : ''} |`
        : `| ${r.date} | ${name(r)} | – | – | – | – |`;
    return `| ${dateHeader} | ticker | days held | entry | now | return |
|---|---|---:|---:|---:|---:|
${rows.map(line).join('\n')}`;
}

// D136: the two ways into the pot, each in its own table once the thesis-led route has named
// anything, with the median of each route's marks that are past the noise.
function byRoute(rows) {
    if (!rows.some(r => r.route === 'thesis')) return paperTable(rows, 'named');
    const median = list => {
        const v = list.filter(r => r.m && r.m.days >= NOISE_DAYS).map(r => r.m.ret).sort((a, b) => a - b);
        return v.length ? `median ${pct1(v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2)} over ${v.length} mark${v.length === 1 ? '' : 's'} past ${NOISE_DAYS} days`
            : `no mark past ${NOISE_DAYS} days yet`;
    };
    const part = (title, list) => `### ${title}\n\n${median(list)}.\n\n${paperTable(list, 'named')}`;
    return [part('Thesis-led route (strategy.md §6.8)', rows.filter(r => r.route === 'thesis')),
        part('Cheapness route (§6.1)', rows.filter(r => r.route !== 'thesis'))].join('\n\n');
}

function writePaper(pos, hist) {
    const found = discoveries();
    // Each proposal is its own call, but `written` is a DATE and the cycle runs several times a
    // day, so two proposals of the same name on the same day are marked against the same close
    // and produce byte-identical rows. Printing INTU three times at +0.0% is noise pretending to
    // be data. Grouped by day and name, with the count kept: the fact that it cleared the bar
    // three times that day is the part worth seeing, not three copies of one number.
    const byDay = new Map();
    for (const p of ((pos && pos.proposals) || [])) {
        if (!p.written || !p.ticker || p.ticker === 'none') continue;   // cash won: no name to mark
        // D136: split by route, so the thesis-led calls can be read against the cheapness ones.
        const route = p.route === 'thesis' ? 'thesis' : 'cheapness';
        const k = `${p.written}|${p.ticker}|${route}`;
        const e = byDay.get(k) || { date: p.written, ticker: p.ticker, n: 0, rejected: p.state === 'rejected', route };
        e.n++;
        byDay.set(k, e);
    }
    const proposals = [...byDay.values()]
        .map(e => ({ ...e, m: mark(hist, e.ticker, e.date) }))
        .sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.ticker.localeCompare(b.ticker));
    const candidates = [...found.entries()].filter(([, v]) => v.lane === 'sweep')
        .map(([t, v]) => ({ date: v.date, ticker: t, m: mark(hist, t, v.date) }))
        .sort((a, b) => b.date.localeCompare(a.date) || a.ticker.localeCompare(b.ticker));

    const all = [...proposals, ...candidates].filter(r => r.m);
    const mature = all.filter(r => r.m.days >= NOISE_DAYS);
    // The headline is the MATURITY, not the return. On 4 Sep the oldest mark was three days old:
    // a table of green numbers there reads as a result and is nothing of the kind.
    const verdict = !all.length
        ? '**Nothing to mark yet.**'
        : mature.length === 0
            ? `**Every row below is noise.** Not one of the ${all.length} marks has reached `
              + `${NOISE_DAYS} trading days — the oldest is ${Math.max(...all.map(r => r.m.days))}. `
              + 'Read this page for whether the plumbing works, not for whether the picks are any good.'
            : `**${mature.length} of ${all.length} marks have reached ${NOISE_DAYS} trading days** `
              + 'and can be read as something; the rest (†) are still noise.';

    fs.writeFileSync('pot/paper.md', `# Paper performance

Generated ${when(new Date().toISOString())} by \`npm run pot-report\`, from \`history.json\` closes.

Every name this pot has named, marked from the day it was named, as if bought at that day's close
and held, **whether or not it was bought**. This is not P&L: it scores the calls, including the ones
nobody acted on. What the money actually did is on [Actual performance](performance.md).

${verdict}

Returns are in each name's **local currency**. FX is excluded on purpose: the question here is
whether the name was a good call, not what a sterling investor would have banked. That second
question matters — 7532.T sits in \`strategy.md\` as a yen-depreciation regret — and earns its own
column when real money makes it a real return.

## Deep dive proposals

Each proposal is marked separately, including re-proposals of a name already proposed: a name that
keeps clearing the bar at a different price is making a different call each time, and averaging
them would hide exactly that. \`×N\` means the same name cleared the bar N times on one day — the
cycle runs several times daily and those share a single closing price, so they are **one mark and
N calls**, not N marks.

${byRoute(proposals)}

## Sweep candidates

Marked from the day the Sweep put the name on the watchlist. Note what this is **not**: the Sweep's
brief forbids it from producing an order, so a candidate was never a recommendation to buy. This
measures the quality of the idea, not a trade the lane ever proposed.

${paperTable(candidates, 'found')}

${all.some(r => r.m.days < NOISE_DAYS) ? `† fewer than ${NOISE_DAYS} trading days — a wiggle, not a result.\n` : ''}
A blank row means there is no local price series for that ticker: a fact worth seeing, rather than
a zero worth trusting.
`);
    return { marked: all.length, mature: mature.length };
}

/* ---------------- actual performance ---------------- */

// What the money did: holdings at today's prices plus cash, against what was paid in, and against
// the same contributions put into VUSA.L on the days they arrived. Paper performance asks whether
// the Deep dive picks well; this asks whether the whole process made money, with Leo's choices,
// fills, costs and idle cash all in it. The two can disagree, which is why both exist.
//
// Cost and cash are in the pounds each trade actually spent, at its own date's rate (D133:
// positions.js `costGBP` and `cashGBP`); holdings are valued at today's. So a currency move since a
// purchase is in the gain, as it is for any sterling investor and for the VUSA.L comparison, which
// is quoted in pounds. Until D133 both sides were at today's rate and every currency move cancelled
// out of the total. A positions.json written before D133 has no `costGBP`; its cost falls back to
// today's rate.
const BENCH = 'VUSA.L';

function actual(pos, prices, hist) {
    const { rateFor } = require('../portfolio.js');
    const rates = prices && prices.rates, quotes = (prices && prices.quotes) || {};
    const gbp = (amt, ccy) => {
        const from = rates ? rateFor(ccy, rates) : null, to = rates ? rateFor('GBP', rates) : null;
        return from > 0 && to > 0 ? amt * from / to : null;
    };
    const days = (hist && hist.days) || [];
    const tradingDays = from => { const i = days.findIndex(d => d >= from); return i < 0 ? 0 : days.length - 1 - i; };

    const rows = Object.entries((pos && pos.holdings) || {}).map(([ticker, h]) => {
        const q = quotes[ticker];
        const value = q && q.price != null ? gbp(h.qty * q.price, q.currency) : null;
        const cost = 'costGBP' in h ? h.costGBP : gbp(h.cost, h.currency);
        const since = h.trades.map(t => t.date).sort()[0];
        return {
            ticker, qty: h.qty, cost, value, since, days: tradingDays(since),
            gain: value != null && cost != null ? value - cost : null,
            pots: [...new Set(h.trades.map(t => t.pot).filter(p => p && p !== 'Y'))],
        };
    }).sort((a, b) => a.since.localeCompare(b.since) || a.ticker.localeCompare(b.ticker));

    const contributions = (pos && pos.contributions) || [];
    const paidIn = contributions.reduce((a, c) => a + (c.amountGBP || 0), 0);
    const cash = pos && pos.cashGBP != null ? pos.cashGBP : null;
    // One unpriced holding makes the total unknowable, not smaller.
    const held = rows.every(r => r.value != null) ? rows.reduce((a, r) => a + r.value, 0) : null;
    const total = held != null && cash != null ? held + cash : null;

    // Each contribution buys the index at the first close on or after the day it arrived.
    let bench = null;
    const series = hist && hist.closes && hist.closes[BENCH], bq = quotes[BENCH];
    if (series && bq && bq.price > 0 && contributions.length) {
        let units = 0;
        for (const c of contributions) {
            const i = days.findIndex(d => d >= c.date);
            const entry = i < 0 ? null : series.slice(i).find(v => v != null);
            const entryGBP = entry != null ? gbp(entry, bq.currency) : null;
            if (!(entryGBP > 0)) { units = null; break; }
            units += c.amountGBP / entryGBP;
        }
        if (units != null) bench = gbp(units * bq.price, bq.currency);
    }
    return { rows, contributions, paidIn, cash, held, total, bench };
}

const gbp2 = v => v == null ? '–' : v.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = v => v == null ? '–' : `${v >= 0 ? '+' : '−'}${gbp2(Math.abs(v))}`;

function writeActual(pos, prices, hist) {
    const a = actual(pos, prices, hist);
    const first = a.contributions.map(c => c.date).sort()[0];
    const age = first ? Math.round((Date.now() - Date.parse(first)) / 864e5) : 0;
    const mature = a.rows.filter(r => r.days >= NOISE_DAYS).length;
    // The headline is the MATURITY again, for the reason paper.md gives: a green number three
    // weeks in reads as a result and is nothing of the kind.
    const verdict = !a.rows.length
        ? '**Nothing bought yet.**'
        : mature === 0
            ? `**Every figure here is noise.** AIP is ${age} days old and none of its ${a.rows.length} `
              + `holdings has been held ${NOISE_DAYS} trading days. Read this page for whether the arithmetic `
              + 'works, not for whether AIP is any good.'
            : `**${mature} of ${a.rows.length} holdings have been held ${NOISE_DAYS} trading days** and can be `
              + 'read as something; the rest (†) are still noise.';
    const gain = a.total != null ? a.total - a.paidIn : null;
    const ret = (v, base) => v == null || !base ? '' : ` (${pct1(v / base)})`;
    const vs = a.total != null && a.bench != null ? a.total - a.bench : null;
    const link = id => `[${id}](proposals/${id}.md)`;
    const row = r => `| ${r.since} | \`${r.ticker}\` | ${r.qty} | ${gbp2(r.cost)} | ${gbp2(r.value)} `
        + `| ${signed(r.gain)} | ${r.gain != null && r.cost ? pct1(r.gain / r.cost) : '–'}${r.days < NOISE_DAYS ? ' †' : ''} `
        + `| ${r.days} | ${r.pots.map(link).join(', ') || 'not tagged'} |`;

    fs.writeFileSync('pot/performance.md', `# Actual performance

Generated ${when(new Date().toISOString())} by \`npm run pot-report\`, from \`pot/positions.json\` and \`prices.json\`.

What the pot's money is worth now, against what was paid in and against putting the same
contributions into ${BENCH} on the days they arrived. [Paper performance](paper.md) scores every
call the Deep dive made; this page is only what was actually bought, at the prices actually paid.

${verdict}

| | £ |
|---|---:|
| Paid in | ${gbp2(a.paidIn)} |
| Holdings at today's prices | ${gbp2(a.held)} |
| Cash | ${gbp2(a.cash)} |
| **AIP value** | **${gbp2(a.total)}** |
| **Gain** | **${signed(gain)}${ret(gain, a.paidIn)}** |
| Same contributions in ${BENCH} | ${gbp2(a.bench)}${ret(a.bench != null ? a.bench - a.paidIn : null, a.paidIn)} |
| **Pot against ${BENCH}** | **${signed(vs)}** |

## Holdings

${a.rows.length ? `| since | ticker | shares | net cost £ | value £ | gain £ | gain | trading days | proposal |
|---|---|---:|---:|---:|---:|---:|---:|---|
${a.rows.map(row).join('\n')}` : '_None yet._'}
${a.rows.some(r => r.days < NOISE_DAYS) ? `\n† held fewer than ${NOISE_DAYS} trading days: a wiggle, not a result.\n` : ''}
## Contributions

| date | £ |
|---|---:|
${a.contributions.map(c => `| ${c.date} | ${gbp2(c.amountGBP)} |`).join('\n') || '| – | – |'}

## How to read this

- **Cost and cash are in the pounds actually spent**: both brokers hold pounds, so each dollar or
  euro trade is converted at the closing rate on its own date. That is the day's close, not the
  rate the order filled at, and the broker's FX fee is not in it. Holdings are valued at today's
  rate, so a currency move since a purchase is part of the gain, as it is in ${BENCH}'s price.
- **Net cost** is what was paid for the shares still held, less anything sold. A name sold
  outright leaves the table; its result stays in cash, and so in the total.
- **Commission is not deducted.** It is zero on Trading 212, where the pot trades by default.
- **No annualised figure until the pot is a year old**, the same rule as the CAGR column on the
  main page.
- ${BENCH} is bought at the first close on or after each contribution's date, and valued at its
  latest price. It pays no dividends in this comparison, and neither do the holdings.
`);
    return a;
}

// The wishlist is keyed by date and company, which is right for an audit trail and useless for its
// own rule — "three sweeps reaching for the same series is a case to build it". A series wanted
// twelve times across twelve companies reads as twelve one-offs, and nobody can see the twelve.
// So count ENTRIES, not mentions: how many separate sweeps reached for each thing.
//
// Keyword matching, which is crude and stays crude on purpose. The alternative is asking the Sweep
// to tag its own entries, and A20 settles that: the count is derived from what was written, not
// from what an agent says it wrote. A phrasing this list misses is undercounted — never over — so
// a metric showing three reaches has at least three.
const WISHLIST_METRICS = [
    ['cash conversion', /cash conversion|free cash flow conversion/i],
    ['margin', /\bmargins?\b/i],
    ['backlog / order intake', /backlog|order intake|order book/i],
    ['leverage / net debt', /leverage|net debt/i],
    ['inventory', /inventor(y|ies)/i],
    ['capital returns', /capital returns?|buyback|dividend cover/i],
    ['return on capital', /\bROIC\b|\bROCE\b|return on (invested )?capital/i],
    ['pricing / realisation', /pricing power|price realisation|price realization|surcharge/i],
    ['volume / units', /\bvolumes?\b|\bunits?\b|carloads/i],
    ['same-store / comparable sales', /same-store|comparable sales|like-for-like/i],
];

// Rewrites the block between the tally markers. Silent no-op if the file or the markers are gone:
// this is a convenience for whoever opens the wishlist next, and nothing may break because of it.
function wishlistTally(file = 'pot/data-wishlist.md') {
    let s;
    try { s = fs.readFileSync(file, 'utf8'); } catch { return; }
    const OPEN = '<!-- tally:start -->', CLOSE = '<!-- tally:end -->';
    const start = s.indexOf(OPEN), end = s.indexOf(CLOSE);
    if (start < 0 || end < 0 || end < start) return;
    const EOL = s.includes('\r\n') ? '\r\n' : '\n';
    // An entry is one "- **YYYY-MM-DD — subject.**" block and everything under it.
    // Entries arrive as prose from the Sweep and leave as table rows from wishlistEntries(). This
    // must count both: prose on the first pass, rows on every pass after. Counting only prose would
    // silently report zero the moment the file tidied itself.
    const entries = [
        ...s.split(/(?=^- \*\*20\d\d-)/m).filter(e => /^- \*\*20\d\d-/.test(e)),
        ...s.split(/\r?\n/).filter(l => /^\|\s*20\d\d-\d\d-\d\d\s*\|/.test(l)),
    ];
    const rows = WISHLIST_METRICS
        .map(([name, re]) => [name, entries.filter(e => re.test(e)).length])
        .filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1]);
    const body = rows.length
        ? ['| reached for | sweeps | |', '|---|---:|---|',
            ...rows.map(([name, n]) => '| ' + name + ' | ' + n + ' | ' + (n >= 3 ? '**earns a feed**' : '–') + ' |'),
            '', entries.length + ' entries. Three or more meets the bar in "How an entry earns a feed" and makes'
            + ' the series a candidate for the Scan — it still has to be free to fetch and actually decisive.'
        ].join(EOL)
        : '_No entries yet._';
    fs.writeFileSync(file, s.slice(0, start) + OPEN + EOL + body + EOL + s.slice(end));
}


// Normalise the wishlist's entry log into one date-sorted table.
//
// Two problems, one fix. The file said "newest first" and was not: the Sweep appends at the end, so
// twelve entries from 7 Sep sat below 29 August. And free prose let every entry choose its own
// shape, which is easy to write and hard to scan. Rather than police either — a rule telling an
// agent where to insert is a rule that breaks quietly — this reads whatever is there, prose OR
// table, and rewrites it sorted. The Sweep keeps appending however it likes; the file heals here.
//
// Lossless by design: the subject becomes a column and everything else collapses into one cell.
// Splitting "wanted weekly while the oil disruption persists" into source/cadence/rationale
// columns would need prose written to a schema it never was, and would drop whatever did not fit.
//
// A date may carry a time — four 7 Sep entries are stamped "2026-09-07 23:45 UTC — ...". The first
// version of this regex required the dash immediately after the date and dropped all four silently,
// which is the failure mode this whole function exists to prevent.
const wishRe = /^- \*\*(\d{4}-\d{2}-\d{2})(?:[ T][\d:]+)?(?:\s*[A-Z]{2,4})?\s*[—-]\s*([\s\S]*?)\*\*\s*([\s\S]*)$/;
const wishSplit = /(?=^- \*\*\d{4}-\d{2}-\d{2})/m;

function wishlistEntries(file = 'pot/data-wishlist.md') {
    let s;
    try { s = fs.readFileSync(file, 'utf8'); } catch { return; }
    const OPEN = '<!-- entries:start -->', CLOSE = '<!-- entries:end -->';
    const head = s.indexOf('## Entries');
    if (head < 0) return;
    const EOL = s.includes('\r\n') ? '\r\n' : '\n';
    const cell = t => String(t).replace(/\s+/g, ' ').replace(/\|/g, '\|').trim();
    // Strip fenced blocks first: the header carries a worked EXAMPLE of an entry, and parsing it
    // would file tradingeconomics.com's China GDP as a real reach that nobody ever made.
    const body = s.slice(head).replace(/```[\s\S]*?```/g, '');
    const seen = new Map();                    // date+subject -> row; re-running must not duplicate

    for (const raw of body.split(wishSplit)) {
        const m = raw.match(wishRe);
        if (!m) continue;
        seen.set(m[1] + '|' + cell(m[2]), { date: m[1], subject: cell(m[2]), detail: cell(m[3]) });
    }
    for (const line of body.split(/\r?\n/)) {          // rows written by a previous run
        const m = line.match(/^\|\s*(\d{4}-\d{2}-\d{2})\s*\|(.+?)\|(.*)\|\s*$/);
        if (m) seen.set(m[1] + '|' + cell(m[2]), { date: m[1], subject: cell(m[2]), detail: cell(m[3]) });
    }
    // Refuse to shrink the log. If a future entry shape stops parsing, the safe outcome is an
    // untidy file, never a shorter one — the whole point of the log is that nothing falls out.
    // Distinct rows, not lines: since D111 two machines append to this file, git merges it by union
    // (.gitattributes), and a union can repeat a row this sort had moved. A repeat is not an entry.
    const already = new Set(body.split(/\r?\n/)
        .map(l => l.match(/^\|\s*(\d{4}-\d{2}-\d{2})\s*\|(.+?)\|/)).filter(Boolean)
        .map(m => m[1] + '|' + cell(m[2]))).size;
    if (!seen.size || seen.size < already) {
        console.log(`  wishlist NOT normalised: parsed ${seen.size} of ${already} existing rows`);
        return;
    }
    const rows = [...seen.values()].sort((a, b) =>
        b.date.localeCompare(a.date) || a.subject.localeCompare(b.subject));
    const table = ['| date | wanted | detail |', '|---|---|---|',
        ...rows.map(r => `| ${r.date} | ${r.subject} | ${r.detail} |`)].join(EOL);
    const intro = 'Appended by the Sweep in any order and in any shape; sorted and tabulated here by'
        + ' `pot/report.js` on' + EOL + 'every report run. Do not hand-edit between the markers.';
    fs.writeFileSync(file, s.slice(0, head) + '## Entries' + EOL + EOL + intro + EOL + EOL
        + OPEN + EOL + table + EOL + CLOSE + EOL);
}

// Claude Code lane runs, read from ITS transcripts the same way codex runs are read from theirs.
//
// A lane may run on either agent (run-lane.ps1 -Agent), and the day one runs on Claude its work
// must still appear in the ledger and stamp its own output — otherwise the proposal keeps
// "model: pending" forever and the run is invisible, which is A20 broken rather than merely untidy.
//
// Claude writes ~/.claude/projects/<cwd with separators replaced>/<session>.jsonl. Assistant
// records carry `message.model` and a per-message `message.usage`; user records carry `cwd` and
// the prompt as plain text. No rate_limit records exist there, so `limits` stays null — Claude's
// allowance is simply not visible from the transcript, and an invented number would be worse.
const CLAUDE_SESSIONS = path.join(os.homedir(), '.claude', 'projects');
// Claude lanes run with their own config folder when a long-lived token is present (D72), so their
// transcripts live here instead. Both are read; a lane is a lane wherever its log landed.
const CLAUDE_LANE_SESSIONS = path.join(os.homedir(), '.claude-lanes', 'projects');

function claudeFiles(root = CLAUDE_SESSIONS, out = []) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
        const full = path.join(root, e.name);
        if (e.isDirectory()) claudeFiles(full, out);
        else if (e.name.endsWith('.jsonl')) out.push(full);
    }
    return out;
}

function summariseClaude(file) {
    let lines;
    try { lines = parseJsonl(file); } catch { return null; }
    if (!lines.length) return null;
    const user = lines.find(l => l.type === 'user' && typeof l.message?.content === 'string');
    const asked = user?.message?.content || '';
    // The same guard the codex side needs, and it matters more here: Leo's own interactive sessions
    // live in this directory too — the one that designed this function is 11MB of it. Only a lane
    // run starts with run-lane.ps1's exact prompt.
    if (!/^﻿?Follow the instructions in /.test(asked)) return null;
    // Either separator, as the codex side reads it: run-lane.ps1's own examples write `pot\brief-...`,
    // and on 4 Nov a Claude examination started that way was left out, its files stamped "not run".
    const brief = (asked.match(/pot[\\/]brief-([a-z-]+)\.md/) || [])[1];
    if (!brief) return null;
    if (!/MyStockPortfolio/i.test(user?.cwd || '')) return null;
    const said = lines.filter(l => l.type === 'assistant' && l.message);
    if (!said.length) return null;
    const stamps = lines.map(l => l.timestamp).filter(Boolean).sort();
    const started = stamps[0] || null, ended = stamps[stamps.length - 1] || null;
    // Mapped onto the codex shape so one ledger row renders either agent. `input_tokens` is the
    // whole input including cache, matching codex's meaning rather than Anthropic's narrower one.
    const u = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
    for (const s of said) {
        const m = s.message.usage || {};
        u.input_tokens += (m.input_tokens || 0) + (m.cache_creation_input_tokens || 0) + (m.cache_read_input_tokens || 0);
        u.cached_input_tokens += m.cache_read_input_tokens || 0;
        u.output_tokens += m.output_tokens || 0;
        u.reasoning_output_tokens += m.output_tokens_details?.thinking_tokens || 0;
    }
    u.total_tokens = u.input_tokens + u.output_tokens;
    return {
        file, started, ended, brief, lines,
        lane: brief.replace(/-/g, ' '),
        model: said.find(s => s.message.model)?.message.model || null,
        effort: null,                       // Claude has no reasoning_effort; the column reads '-'
        seconds: started && ended ? Math.round((Date.parse(ended) - Date.parse(started)) / 1000) : null,
        usage: u,
        repo: true,
        limits: null,                       // no rate_limit records in a Claude transcript
        // Which files this run wrote, so stampProvenance can stamp them — the codex side reads
        // FileChange records; Claude's equivalent is a Write/Edit tool_use with input.file_path.
        // Without this a Claude run could never claim its own outputs, and they sat `pending` for an
        // older codex run to grab through renamedOutput (see the newest-first note in build()).
        wrote: [...new Set(said.flatMap(s => Array.isArray(s.message.content) ? s.message.content : [])
            .filter(x => x.type === 'tool_use' && ['Write', 'Edit', 'MultiEdit'].includes(x.name))
            .map(x => x.input?.file_path).filter(Boolean))],
    };
}

// What each run ADDED to one allowance window, not merely where it stood: the standing figure cannot
// tell a cheap review from an expensive sweep, and knowing which lane spends the budget is the
// reason to read a ledger per lane at all. `key` is 'primary' (Codex's 5-hour window) or
// 'secondary' (the weekly one). The 5-hour one was missing until 8 Nov 2026, though it is the one
// that killed cycles: on 8 Sep the week stood at 28% while the window hit 100% mid Deep dive.
//
// Runs arrive newest-first, so a run's predecessor is the next one carrying that window.
//   - Same window as the predecessor (same resets_at): the difference between the two readings.
//   - Otherwise the run may have opened the window: it began within five minutes of the run's
//     start, so everything in the reading is this run's.
//   - It began later still: the window turned over partway through. The reading is what the run
//     spent since then, flagged `reset`, because what it spent before is not in it.
// A window opened by something else, before the run, gets no figure rather than a guess.
function windowSpend(runs, key) {
    const out = new Map();
    const seen = runs.filter(r => r.limits?.[key]);
    for (let i = 0; i < seen.length; i++) {
        const cur = seen[i], prev = seen[i + 1], w = cur.limits[key];
        if (prev && prev.limits[key].resets === w.resets) {
            const d = w.used - prev.limits[key].used;
            if (d >= 0) out.set(cur.file, { added: d });
            continue;
        }
        const opened = w.resets - w.minutes * 60, began = Date.parse(cur.started || '') / 1000;
        if (!Number.isFinite(began)) continue;
        if (opened >= began - 60 && opened <= began + 300) out.set(cur.file, { added: w.used });
        else if (opened > began + 300) out.set(cur.file, { added: w.used, reset: true });
    }
    return out;
}

function build() {
    fs.mkdirSync(LOGS, { recursive: true });
    // Both agents, one ledger, sorted together. A lane is a lane whoever ran it.
    const runs = [
        ...sessionFiles(SESSIONS).map(summarise).filter(r => r && r.repo && r.brief),
        ...[...claudeFiles(), ...claudeFiles(CLAUDE_LANE_SESSIONS)].map(summariseClaude).filter(Boolean),
    ].sort((a, b) => Date.parse(a.started || 0) - Date.parse(b.started || 0));
    runs.sort((a, b) => (b.started || '').localeCompare(a.started || ''));

    // Stamp each run's own outputs before anything reads them, so the model and token counts
    // on a proposal are the runtime's numbers rather than the agent's recollection.
    let stamped = 0;
    const claimed = new Set();
    // NEWEST-FIRST, whatever order `runs` is in for the ledger. stampProvenance's whole claim model
    // rests on it: the first run to claim a file is taken to be the one that last wrote it, and
    // renamedOutput hands an unclaimed pending file to whichever run asks first. D53 re-sorted
    // `runs` oldest-first for display, so a 28 Aug webtest run claimed the 11 Sep Claude sweep and
    // stamped its own model onto it — confidently wrong provenance, worse than `pending`.
    const newestFirst = [...runs].sort((a, b) => Date.parse(b.started || 0) - Date.parse(a.started || 0));
    for (const r of newestFirst) stamped += stampProvenance(r, claimed);
    let runLog = '';
    try { runLog = fs.readFileSync('pot/run-log.txt', 'utf8').replace(/\r/g, ''); } catch { /* no log yet */ }
    stamped += markUnexamined(runs, runLog);

    // Readable transcript per run, named so it sorts with the run.
    for (const r of runs) {
        r.log = `${LOGS}/${(r.started || '').slice(0, 19).replace(/[:T]/g, '-')}-${r.brief}.md`;
        fs.writeFileSync(r.log, renderTranscript(r));
    }

    const sig = read('signals.json');
    const pos = read('pot/positions.json', { cashGBP: 0, holdings: {} });
    const rejections = read('pot/rejections.json', []);

    // Paper marks for every name the pot has named. Written before the summary so the summary can
    // quote its counts, and best-effort: history.json is ~4MB and CI-owned, so a missing or
    // half-written one must cost this page, never the whole report.
    let paper = { marked: 0, mature: 0 };
    const hist = read('history.json');
    try { paper = writePaper(pos, hist); }
    catch (e) { console.error(`skip paper.md: ${e.message}`); }
    try { writeActual(pos, read('prices.json'), hist); }
    catch (e) { console.error(`skip performance.md: ${e.message}`); }
    let calls = { due: 0, bad: 0 };
    try { calls = writeCalls(new Date().toISOString().slice(0, 10)); }
    catch (e) { console.error(`skip calls.md: ${e.message}`); }
    let questions = [];
    try { questions = openQuestions(fs.readFileSync('pot/questions.md', 'utf8')); }
    catch { /* no questions file: nothing is waiting */ }
    // By modification time. Sorting these by NAME put "smoke.md" after every dated sweep and
    // "2026-08-29-RSGN.SW.md" after "2026-08-29-1442-...", so the summary confidently named the
    // wrong output for both lanes: a smoke test as the latest Sweep, and a proposal four runs
    // old as the latest Deep dive.
    const byTime = dir => {
        try {
            return fs.readdirSync(dir).filter(f => f.endsWith(".md") && f !== "README.md")
                .map(f => ({ f, at: fs.statSync(dir + "/" + f).mtimeMs }))
                .sort((a, b) => b.at - a.at).map(x => x.f);
        } catch { return []; }
    };
    const sweep = byTime("pot/sweeps")[0] || null;
    const review = byTime("pot/reviews")[0] || null;
    const proposals = byTime(PROPOSALS);

    const lastOf = lane => runs.find(r => r.brief === lane);

    const fresh = u => (u?.input_tokens ?? 0) - (u?.cached_input_tokens ?? 0);
    const totalTokens = runs.reduce((a, r) => a + (r.usage?.total_tokens || 0), 0);
    const totalFresh = runs.reduce((a, r) => a + fresh(r.usage), 0);
    const totalSecs = runs.reduce((a, r) => a + (r.seconds || 0), 0);

    // ---- the ledger
    const shortSpent = windowSpend(runs, 'primary'), weekSpent = windowSpend(runs, 'secondary');
    const added = s => !s ? '–' : '+' + s.added.toFixed(1) + (s.reset ? ' since a reset' : '');

    wishlistEntries();
    wishlistTally();
    fs.writeFileSync('pot/runs.md', `# Run ledger

Generated ${when(new Date().toISOString())} by \`npm run pot-report\`, from the Codex session
transcripts under \`~/.codex/sessions/\` — never from what an agent said about itself.

## Cost

**Cash cost: £0.** Codex is authenticated against a ChatGPT subscription (\`codex login status\` →
"Logged in using ChatGPT"), so nothing is billed per token. What a run spends is subscription
allowance and wall-clock time.

The token columns are kept because that is D12's whole purpose: if this ever moves to metered API
credits these are the numbers that would be charged, and runs either side of the switch stay
comparable. **Fresh** is input not served from cache — the part a metered call charges full rate for.

Codex has two allowances and a lane can run out of either. **5-hour** and **weekly** are where each
stood when the run ended; **of 5h** and **of week** are what the run added: its reading less the run
before it in the same window, or the whole reading where the run opened the window. "Since a reset"
means the window turned over partway through, and what the run spent before that is not counted.
Codex use outside the lanes lands in the next run's figure. Claude lanes report neither, so they read –.

| runs | wall time | fresh input | total tokens |
|---|---|---:|---:|
| ${runs.length} | ${mmss(totalSecs)} | ${fmt(totalFresh)} | ${fmt(totalTokens)} |

| started | lane | model | effort | wall | fresh in | cached in | out | total | 5-hour | of 5h | weekly | of week | transcript |
|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
${runs.map(r => `| ${when(r.started)} | ${r.lane} | \`${r.model || '?'}\` | ${r.effort || '–'} | ${mmss(r.seconds)} `
        + `| ${fmt(fresh(r.usage))} | ${fmt(r.usage?.cached_input_tokens)} | ${fmt(r.usage?.output_tokens)} `
        + `| ${fmt(r.usage?.total_tokens)} | ${r.limits?.primary ? r.limits.primary.used + '%' : '–'} | ${added(shortSpent.get(r.file))} `
        + `| ${r.limits?.secondary ? r.limits.secondary.used + '%' : '–'} | ${added(weekSpent.get(r.file))} | [read](${r.log.replace('pot/','')}) |`).join(String.fromCharCode(10)) || '| – | none yet | | | | | | | | | | | |'}

## Scan lane

Free, deterministic, no session and no tokens — it runs on every CI pass.

${sig ? `| last run | prices as of | fired | instructions | quiet | blocked |
|---|---|---:|---:|---:|---:|
| ${when(sig.generated)} | ${when(sig.pricesAt)} | ${sig.fired?.length ?? 0} | ${sig.instructions?.length ?? 0} | ${sig.quiet?.length ?? 0} | ${sig.blocked?.length ?? 0} |`
        : '_No `signals.json` yet — run `npm run signals`._'}

## Raw transcripts

\`\`\`
${SESSIONS}\\<year>\\<month>\\<day>\\rollout-*.jsonl
\`\`\`

About 1MB each, full detail including whole file contents. \`codex resume --last\` reopens the most
recent interactively. Not committed: large, and the rendered logs above are the readable part.
`);

    const fired = sig?.fired || [];
    const byRule = fired.reduce((a, f) => ((a[f.rule] = (a[f.rule] || 0) + 1), a), {});

    // ---- the Scan, in prose
    //
    // Every other lane left a markdown behind and this one did not — it wrote signals.json and
    // nothing else, so the only way to read it was the console or a one-line summary. One file,
    // rewritten each run rather than dated: CI scans every fifteen minutes, and 96 dated files a
    // day is not a history, it is landfill. The dated record of what the Scan said at a point in
    // time is the summary that quotes it.
    const pctOf = n => n == null ? '–' : `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)}%`;
    const byRuleFull = fired.reduce((a, f) => ((a[f.rule] = a[f.rule] || []).push(f), a), {});
    fs.writeFileSync('pot/scan.md', `# Scan — ${when(sig?.generated)}

The free lane. Every \`[auto]\` rule in [strategy.md](../strategy.md) §6, over data CI already
fetched. No LLM, no network, no cost. Rewritten on every run — for the dated record, see
[summaries/](summaries/).

Prices as of ${when(sig?.pricesAt)}. VIX ${sig?.vix?.close ?? '–'} (${pctOf(sig?.vix?.day)}), S&P ${pctOf(sig?.spxDay)} on the day.

${sig?.instructions?.length ? `## Instructions — no agent involved

${sig.instructions.map(i => `- **${i.action}** — ${i.rule}, VIX closed ${i.close} against a ${i.threshold} threshold.`).join('\n')}
` : ''}
## Signals${fired.length ? '' : ' — none'}

${Object.entries(byRuleFull).map(([rule, list]) => `### ${rule} — ${list.length}

${list[0].pe != null
        ? `| ticker | | P/E | own floor | vs floor | notes |\n|---|---|---:|---:|---:|---|\n`
            + list.map(f => `| \`${f.ticker}\` | ${f.where} | ${f.pe.toFixed(1)} | ${f.floor.toFixed(1)} | ${pctOf(f.vsFloor)} | `
                + `${[f.oneOff && `⚠ one-off: ${f.oneOff.why}`, f.epsStale && `⚠ stale EPS: ${f.epsStale.why}`].filter(Boolean).join('; ')} |`).join('\n')
        : list.map(f => `- \`${f.ticker || ''}\` ${JSON.stringify(f)}`).join('\n')}`).join('\n\n') || '_Nothing fired._'}

## Macro

The reading, not the level — each is a relation between two series, computed rather than inferred.

${(sig?.macro || []).map(n => `- **${n.name}** — ${n.says || 'mixed across windows, no clean direction'}`).join('\n') || '_No macro state._'}

## World breadth

${worldSection(sig)}

## Health

- **Quiet** (ran, found nothing): ${sig?.quiet?.join(', ') || 'none'}
- **Blocked** (could not run): ${sig?.blocked?.length ? sig.blocked.map(b => `${b.rule} — ${b.why}`).join('; ') : 'none'}

A quiet rule and a blocked one are both silent. Keeping them apart is the only way a dead scan
does not look exactly like a healthy one.
`);

    // Saved articles nobody has said anything about.
    //
    // `pot/reading/` holds full text; `pot/reading.md` holds the one line saying WHY it was kept —
    // and that line is the only part of an entry a machine could not have produced. Saving the
    // whole article is more work than listing it, so a saved-but-unlisted file is the likeliest
    // thing to fall through, and it used to do so in silence.
    const unannotated = (() => {
        try {
            const listed = fs.readFileSync('pot/reading.md', 'utf8');
            return fs.readdirSync('pot/reading')
                .filter(f => f.endsWith('.md') && f !== 'README.md')
                .filter(f => !listed.includes(f.replace(/\.md$/, '')));
        } catch { return []; }
    })();

    // A never-cite list nobody checks is a wish, not a rule. The list is read from sources.md
    // itself, so Leo adding one line there is all it takes to arm this — there is nothing here
    // to keep in step, which is the whole point of it living in one place.
    const banned = (() => {
        try {
            const doc = fs.readFileSync('pot/sources.md', 'utf8');
            const list = doc.slice(doc.indexOf('## The never-cite list'));
            return [...list.matchAll(/^- ([a-z0-9-]+[.][a-z.]+) /gm)].map(m => m[1]);
        } catch { return []; }
    })();
    // Quota, from the newest run that reported one. Runs arrive newest-first.
    const quota = (runs.find(r => r.limits) || {}).limits || null;
    // How much of the weekly allowance one full cycle costs. Measured from the DEEP DIVE runs,
    // one per cycle, rather than guessed: three cycles on 31 Aug took the weekly window from
    // 1% to 15%, which is the number that decides whether a cadence is affordable.
    const weeklyBurn = (() => {
        // Only runs inside the CURRENT weekly window. Averaging across a reset compares a
        // fresh 4% against last week's 90% and yields a negative burn, which read as "no data".
        const now = quota?.secondary?.resets;
        const seen = runs.filter(r => r.limits?.secondary && r.brief === "deepdive"
                && r.limits.secondary.resets === now)
            .sort((a, b) => String(a.started).localeCompare(String(b.started)));
        if (seen.length < 2) return null;
        const first = seen[0].limits.secondary.used, last = seen[seen.length - 1].limits.secondary.used;
        const span = seen.length - 1;
        const per = (last - first) / span;
        return per > 0 ? { per, cycles: Math.floor((100 - last) / per) } : null;
    })();
    const resetsIn = ts => {
        const h = (ts * 1000 - Date.now()) / 3.6e6;
        return h < 0 ? "now" : h < 1 ? Math.round(h * 60) + " min" : h.toFixed(1) + " h";
    };

    const propWhen = f => {
        try { return when(fs.statSync(PROPOSALS + "/" + f).mtime.toISOString()); } catch { return "–"; }
    };
    // Every lane's output from the last NEVER_CITE_DAYS (D125).
    const violations = neverCiteHits(recentLaneFiles(NEVER_CITE_DAYS, new Date()), banned);

    // Rule 3 of sources.md lets a Sweep quote a provisional price for a name we do not carry, on
    // condition it adds the ticker to watchlist.json so the next fetch makes it local. That second
    // half is the one that closes the loop, and it is the one that gets forgotten: on 30 Aug the
    // Sweep quoted PDD's March close, labelled it provisional exactly as asked, and never added
    // PDD - so the same external lookup would have recurred every week for good.
    //
    // Only the newest Sweep is checked. Older ones are a record of what was true then, and
    // nagging about a name added since would be noise.
    // No ticker parsing. Two earlier attempts failed in opposite directions: matching a ticker to
    // the word "provisional" by proximity missed the very case it was written for, and listing
    // every ticker-shaped token returned VIE, WTI and NBS alongside two names we already hold
    // under their local codes. The invariant does not need the tickers at all — rule 3 says a
    // provisional price obliges an addition to watchlist.json, so the question is simply whether
    // the sweep that quoted one also touched that file in the same commit.
    const strandedSweep = (() => {
        if (!sweep) return null;
        const rel = 'pot/sweeps/' + sweep;
        let text;
        try { text = fs.readFileSync(rel, 'utf8'); } catch { return null; }
        if (!/provisional/i.test(text)) return null;
        try {
            const sha = require('child_process')
                .execSync(`git log -1 --format=%H -- "${rel}"`, { stdio: ['ignore', 'pipe', 'ignore'] })
                .toString().trim();
            if (!sha) return null;
            const touched = require('child_process')
                .execSync(`git show --name-only --format= ${sha}`, { stdio: ['ignore', 'pipe', 'ignore'] })
                .toString();
            return touched.includes('watchlist.json') ? null : sweep;
        } catch { return null; }
    })();

    // D127: booked reopenings. No network here: what has landed comes from pot/reopened.json, which
    // deepdive-due.js writes in the cycle before this runs. A lapsed or closed one is shown for a
    // week, then dropped as old news (the D125 reasoning).
    const reopenings = (() => {
        try {
            const d = require('./deepdive-due');
            let state = {};
            try { state = JSON.parse(fs.readFileSync(d.STATE, 'utf8')); } catch { /* nothing has landed yet */ }
            const ctx = d.context(), now = Date.now(), week = 7 * 864e5;
            const rows = d.allBookings().rows, co = d.companies(rows);   // one company, one name (D131)
            const c = d.classify(rows, state, { held: ctx.held, now, inReach: t => ctx.inReach(co.listing(t)), same: co.same });
            return { ...c,
                lapsed: c.lapsed.filter(r => Date.parse(r.by + 'T00:00:00Z') + 8 * 864e5 > now),
                dropped: [...c.closed.filter(r => r.closedAs && now - Date.parse(r.closedOn) < week), ...c.close] };
        } catch { return { due: [], waiting: [], lapsed: [], refused: [], dropped: [] }; }
    })();

    // ---- the entry point
    // "Awaiting a decision" means state `open` in the derived book — not "absent from
    // positions.json". That test was right while positions.json listed only DECIDED proposals;
    // since pot/positions.js started deriving every proposal with a state, being listed stopped
    // meaning anything, and the count silently fell from nine to two — the two written after the
    // book was last built. A file the book has not seen yet is still awaiting a decision.
    const stateOf = new Map((pos.proposals || []).map(p => [p.file, p.state]));
    // Nor are a run report, a `-none` (cash won: nothing to execute) or a superseded proposal
    // awaiting anything — together they had inflated this to 68 on 12 Sep.
    const superseded = new Set((pos.proposals || []).filter(p => p.supersededBy).map(p => p.file));
    // D102: a proposal stays open 14 days, less if results come first or the price falls 10% below
    // the price it was written at. Its limit is its ceiling since D124, and above the ceiling it ends;
    // before that, up to 5% above its limit it had simply not filled yet, and beyond that it ended (D109).
    const byFile = new Map((pos.proposals || []).map(p => [p.file, p]));
    const validOf = f => (p => p?.validUntil ? p.validUntil + (p.resultsDue ? `, results ${p.resultsDue}` : '') : '–')(byFile.get(f));
    const vsLimitOf = f => {
        const p = byFile.get(f), v = p?.vsLimit;
        if (v == null) return '–';
        const what = p.ceiling != null && p.limit === p.ceiling ? 'its ceiling' : 'its limit';
        return v > 0 ? `${(v * 100).toFixed(1)}% above ${what}, not filled yet` : `${(-v * 100).toFixed(1)}% below ${what}`;
    };
    // D124: an order whose ceiling or price does not check out against what the bot published.
    const offCeiling = (pos.proposals || []).filter(p => p.orderIssues?.length && p.state === 'open' && !p.supersededBy);
    const openProposals = proposals.filter(f => !/-(ranking|none)\.md$/.test(f) && !superseded.has(f)
        && (stateOf.get(f) || 'open') === 'open');
    // D93: a name proposed again inside its two weeks with neither a limit 5% lower nor a reason.
    // positions.js does the arithmetic; this only makes a broken rule impossible to miss.
    const reproposals = (pos.proposals || []).filter(p => p.reproposalBreach);
    // D94: a proposal that did not answer a risk an earlier proposal of the same name named.
    const unanswered = (pos.proposals || []).filter(p => p.earlierRisksMissing);
    // D109: what ended early, and what was written days before results it could not see.
    const ended = earlyEnds(pos.proposals || [], new Date().toISOString().slice(0, 10));
    const preResults = (pos.proposals || []).filter(p => p.beforeResults && p.state === 'open' && !p.supersededBy);
    // D95: whether the second reader examined a proposal. Before 26 Oct there was no second reader.
    const secondRead = f => {
        if (f.slice(0, 10) < '2026-10-26') return '–';
        let md = '';
        try { md = fs.readFileSync(PROPOSALS + '/' + f, 'utf8'); } catch { /* listed but gone */ }
        return /^## Second reader/m.test(md) ? ownLine(md) || 'read' : '**not second-read**';
    };

    // Each run gets its own dated file, so the history is a history and not the last one only.
    // SUMMARY.md stays the stable entry point and points at the newest — a bookmark that never
    // moves, over a record that never overwrites.
    fs.mkdirSync('pot/summaries', { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const dated = 'pot/summaries/' + stamp + '.md';
    const body = `# Augmented Investing Programme (AIP)

`+ `_${when(new Date().toISOString())}, from \`npm run pot-report\`. Everything else hangs off this page._

## Needs you

${sig?.instructions?.length
        ? sig.instructions.map(i => `- **STANDING ORDER FIRED** — ${i.action} (${i.rule}, VIX ${i.close})`).join('\n')
        : '- No standing order has fired.'}
${unannotatedLines(unannotated)}${lensLines(sig?.lenses)}${openProposals.length
        ? '- **' + openProposals.length + ' proposal' + (openProposals.length === 1 ? '' : 's')
            + ' awaiting your decision**' + String.fromCharCode(10) + String.fromCharCode(10)
            + '| proposal | written | valid until | price vs ceiling or limit | second reader |' + String.fromCharCode(10) + '|---|---|---|---|---|' + String.fromCharCode(10)
            + openProposals.map(f => `| [${f.replace(/.md$/, "")}](proposals/${f}) | ${propWhen(f)} | ${validOf(f)} | ${vsLimitOf(f)} | ${secondRead(f)} |`).join(String.fromCharCode(10))
        : '- No proposal is waiting.'}
${reproposals.length
        ? reproposals.map(p => '- **Re-proposed inside its two weeks** — [' + p.id + '](proposals/' + p.file + ') repeats ['
            + p.reproposalBreach.after + '](proposals/' + p.reproposalBreach.after + '.md) with neither a price at or below '
            + (p.reproposalBreach.bar ?? '–') + ' nor new results or a changed case (D93)').join(String.fromCharCode(10))
        : ''}
${offCeiling.length
        ? offCeiling.map(p => '- **Order does not check out** — [' + p.id + '](proposals/' + p.file + '): '
            + p.orderIssues.join('; ') + '. Check P1 before placing it (D124)').join(String.fromCharCode(10))
        : ''}
${unanswered.length
        ? unanswered.map(p => '- **Earlier risk not answered** — [' + p.id + '](proposals/' + p.file + ') says nothing about '
            + p.earlierRisksMissing.map(m => 'the `' + m.category + '` risk in [' + m.id + '](proposals/' + m.id + '.md)').join(', ')
            + ' (D94)').join(String.fromCharCode(10))
        : ''}
${ended.length
        ? ended.map(p => '- **Ended early** — [' + p.id + '](proposals/' + p.file + '): ' + EARLY_END[p.expiredBy]
            + '. Cancel it at the broker if you placed it.').join(String.fromCharCode(10))
        : ''}
${preResults.length
        ? preResults.map(p => '- **Written before results it could not see** — [' + p.id + '](proposals/' + p.file + '): results are due '
            + p.beforeResults + ', within three days of writing. Wait for them before placing it (D109)').join(String.fromCharCode(10))
        : ''}
${violations.length
        ? violations.map(v => '- **Cited a never-cite source** — ' + v.file + ' used ' + v.bad.join(', ') + ' ([sources.md](sources.md))').join(String.fromCharCode(10))
        : ''}
${strandedSweep
        ? '- **Provisional price, nothing added to the watchlist** — ['
            + strandedSweep.replace('.md', '') + '](sweeps/' + strandedSweep + ')'
            + ' quoted a price for a name we do not carry. Rule 3 of [sources.md](sources.md) says '
            + 'add the ticker to `watchlist.json`, so the next fetch makes it local.'
        : ''}
${reopenings.lapsed.length
        ? reopenings.lapsed.map(r => `- **Reopening lapsed** — ${r.ticker}: no ${r.event} filed between ${r.from} and ${r.by}, `
            + `booked in ${r.file}. Nothing watches for it now: book it again, or let it go (D127)`).join(String.fromCharCode(10))
        : ''}
${questions.length
        ? '- **' + questions.length + ' rule question' + (questions.length === 1 ? '' : 's') + ' for you**, in [questions.md](questions.md):'
            + String.fromCharCode(10) + questions.map(q => '  - ' + q[1]).join(String.fromCharCode(10))
        : ''}
${calls.bad
        ? '- **' + calls.bad + ' second-reader call' + (calls.bad === 1 ? '' : 's') + ' could not be read**, so ' + (calls.bad === 1 ? 'it is' : 'they are') + ' not counted ([calls.md](calls.md))'
        : ''}
${openProposals.length ? '- To turn a company down for good: `node pot/reject.js TICKER "reason"`, or ask Claude.' : ''}

## Rejected by you

${rejections.length
        ? 'Not proposed, ranked or raised by the Sweep again until you lift it (strategy.md §3.2). '
            + 'A held position is still reviewed.' + String.fromCharCode(10) + String.fromCharCode(10)
            + '| company | listings | since | reason | to lift |' + String.fromCharCode(10) + '|---|---|---|---|---|' + String.fromCharCode(10)
            + rejections.map(r => `| \`${r.ticker}\` | ${r.listings.join(', ')} | ${r.date} | ${r.reason} | \`node pot/reject.js --lift ${r.ticker}\` |`).join(String.fromCharCode(10))
        : '_Nothing rejected._'}

## AIP at a glance

| cash | holdings | open theses | contributed |
|---:|---:|---:|---:|
| £${(pos.cashGBP ?? 0).toLocaleString()} | ${Object.keys(pos.holdings || {}).length} | ${(pos.proposals || []).length} | £${((pos.contributions || []).reduce((a, c) => a + (c.amountGBP || 0), 0)).toLocaleString()} |
${reopenings.due.length + reopenings.waiting.length + reopenings.dropped.length + reopenings.refused.length
        ? String.fromCharCode(10) + '**Waiting to reopen** (an extra Deep dive runs when it lands, D127):' + String.fromCharCode(10) + String.fromCharCode(10)
            + [...reopenings.due.map(r => `- **${r.ticker}**: its ${r.landed.form} landed ${r.landed.filed}; the next cycle's extra Deep dive reads it`),
               ...reopenings.waiting.map(r => `- **${r.ticker}**: ${r.event === 'date' ? 'after ' + r.from : 'its next ' + r.event + ' from ' + r.from + ', until ' + r.by}, booked in ${r.file}`),
               ...reopenings.dropped.map(r => `- **${r.ticker}**: not run, ${r.closedAs === 'stale'
                    ? 'its filing landed but went unread for three days; the full Deep dive has it now'
                    : 'its filing landed when it was no longer in its cheapest 10%'}`),
               ...reopenings.refused.map(r => `- **${r.ticker}**: not run, booked again after ${r.unproposed} reads in a row without a proposal; back to the normal flow`)]
                .join(String.fromCharCode(10))
        : ''}

## Latest by lane

| lane | last run | what it produced | transcript |
|---|---|---|---|
| **Scan** (free) | ${when(sig?.generated) || '–'} | [${fired.length} fired](scan.md)${Object.keys(byRule).length ? ' — ' + Object.entries(byRule).map(([r, n]) => `${r} ×${n}`).join(', ') : ''} | _no session_ |
| **Review** | ${when(lastOf('review')?.started) || '–'} | ${review ? `[${review.replace(/.md$/, '')}](reviews/${review})` : '–'} | ${lastOf('review') ? `[read](${lastOf('review').log.replace('pot/','')})` : '–'} |
| **Sweep** | ${when(lastOf('sweep')?.started) || '–'} | ${sweep ? `[${sweep.replace(/\.md$/, '')}](sweeps/${sweep})` : '–'} | ${lastOf('sweep') ? `[read](${lastOf('sweep').log.replace('pot/','')})` : '–'} |
| **Deep dive** | ${when(lastOf('deepdive')?.started) || '–'} | ${proposals[0] ? `[${proposals[0].replace(/\.md$/, '')}](proposals/${proposals[0]})` : '–'} | ${lastOf('deepdive') ? `[read](${lastOf('deepdive').log.replace('pot/','')})` : '–'} |
| **Second reader** | ${when(lastOf('examine')?.started) || '–'} | ${lastOf('examine') ? `${lastOf('examine').model}, on the run above` : '–'} | ${lastOf('examine') ? `[read](${lastOf('examine').log.replace('pot/','')})` : '–'} |

${sig?.blocked?.length ? `**Blocked:** ${sig.blocked.map(b => `${b.rule} (${b.why})`).join('; ')}\n` : ''}
## Cost so far

${runs.length} agent runs, ${mmss(totalSecs)} wall, ${fmt(totalFresh)} fresh input tokens,
**£0 cash** (subscription, not metered). Full breakdown: **[runs.md](runs.md)**.

${quota ? [
    "| OpenAI allowance | used | window | resets in |",
    "|---|---:|---:|---:|",
    quota.primary ? `| short | ${quota.primary.used}% | ${Math.round(quota.primary.minutes / 60)}h | ${resetsIn(quota.primary.resets)} |` : "",
    quota.secondary ? `| weekly | ${quota.secondary.used}% | ${Math.round(quota.secondary.minutes / 1440)}d | ${resetsIn(quota.secondary.resets)} |` : "",
].filter(Boolean).join(String.fromCharCode(10)) : "_No quota reported yet._"}

${weeklyBurn ? `A full cycle costs about **${weeklyBurn.per.toFixed(1)}%** of the weekly allowance, so roughly **${weeklyBurn.cycles} more** fit before it resets.` : ""}

## Everything else

| | |
|---|---|
| The rules — what to buy, what to sell | [strategy.md](../strategy.md) |
| The system — decisions, lanes, why | [pot-design.md](../pot-design.md) |
| The second reader's calls, scored | [calls.md](calls.md) |
| Rule questions for you | [questions.md](questions.md) |
| Run ledger and costs | [runs.md](runs.md) |
| Readable transcripts | [logs/](logs/) |
| Articles you kept, as Sweep input | [reading.md](reading.md) |
| What the Scan found, in prose | [scan.md](scan.md) |
| Raw scan output | [signals.json](../signals.json) |
`;

    fs.writeFileSync(dated, body);

    // The stable entry point: a bookmark that never moves, pointing at the record that never
    // overwrites. It carries the same content as the newest dated file, plus the trail behind it —
    // so opening SUMMARY.md always shows the current state and how it got there.
    const past = fs.readdirSync('pot/summaries').filter(f => f.endsWith('.md')).sort().reverse();
    fs.writeFileSync('pot/SUMMARY.md', body + `
---

## Previous runs

${past.slice(0, 6).map((f, k) => {
        const s = f.replace(".md", "");
        const label = s.slice(0, 10) + " " + s.slice(11, 13) + ":" + s.slice(14, 16);
        return "- " + (k === 0 ? "**" : "") + "[" + label + "](summaries/" + f + ")" + (k === 0 ? "** — this one" : "");
    }).join(String.fromCharCode(10))}
${past.length > 6 ? String.fromCharCode(10) + "_…and " + (past.length - 6) + " older. In the app they are all in the picker under Past run reports._" : ""}
`);

    console.log(`wrote ${dated}, pot/SUMMARY.md, pot/runs.md and ${runs.length} transcript(s)`);
    if (stamped) console.log(`  stamped provenance onto ${stamped} file(s) from the session logs`);
    console.log(`  ${runs.length} agent runs, ${mmss(totalSecs)} wall, ${fmt(totalTokens)} tokens, £0`);
    if (quota?.secondary) console.log(`  OpenAI allowance: ${quota.primary?.used ?? "?"}% of the short window, `
        + `${quota.secondary.used}% of the weekly` + (weeklyBurn ? `, about ${weeklyBurn.cycles} cycles left in it` : ""));
    if (openProposals.length) console.log(`  ${openProposals.length} proposal(s) awaiting a decision`);
    if (violations.length) {
        console.log(`  ${violations.length} file(s) cited a never-cite source:`);
        for (const v of violations) console.log(`    ${v.file} — ${v.bad.join(', ')}`);
    } else if (banned.length) {
        console.log(`  no never-cite source in the last ${NEVER_CITE_DAYS} days' sweeps, reviews and proposals (${banned.length} on the list)`);
    }
    if (strandedSweep) console.log(`  ${strandedSweep} quoted a provisional price but added nothing to watchlist.json`);
    for (const r of reopenings.waiting) console.log(`  reopening booked: ${r.ticker} ${r.event} from ${r.from} until ${r.by}`);
    for (const r of reopenings.due) console.log(`  reopening landed: ${r.ticker} ${r.landed.form} ${r.landed.filed}, not yet read`);
    for (const r of reopenings.lapsed) console.log(`  reopening lapsed: ${r.ticker} ${r.event} from ${r.from} by ${r.by}`);
}

// D125: what the lanes publish, and only the recent part of it. The check used to reread every
// sweep and proposal ever written, so the same five files from August and September headed Needs
// you on every cycle, and a new breach would have been a sixth line in a list nobody reads. It also
// never read the Review's output or an archived proposal: eight reviews from 23 Sep to 30 Oct and
// one archived ranking cited listed sites unseen. The date is the one in the file name, the time
// the lane wrote it; mtime moves whenever archive.js rewrites a link. Undated files (smoke.md) are
// tests, not output. A week, so a breach in a GitHub Sweep or Review between cycles is still there
// when Leo next opens the summary, and gone once it is old news.
const NEVER_CITE_DIRS = ['pot/sweeps', 'pot/reviews', ...require('./proposal-files').ALL];
const NEVER_CITE_DAYS = 7;

function recentLaneFiles(days, now, dirs = NEVER_CITE_DIRS) {
    const from = new Date(now.getTime() - days * 864e5).toISOString().slice(0, 10);
    const out = [];
    for (const dir of dirs) {
        let names = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        for (const f of names.filter(f => f.endsWith('.md') && /^\d{4}-\d{2}-\d{2}/.test(f)).sort()) {
            if (f.slice(0, 10) >= from) out.push({ file: dir + '/' + f, text: fs.readFileSync(dir + '/' + f, 'utf8') });
        }
    }
    return out;
}

// A domain covers its subdomains and nothing else: in.investing.com is investing.com,
// notinvesting.com is not.
function neverCiteHits(files, banned) {
    const hits = [];
    for (const { file, text } of files) {
        const cited = new Set([...text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)]
            .map(m => m[1].toLowerCase().replace(/^www\./, '')));
        const bad = banned.filter(b => [...cited].some(c => c === b || c.endsWith('.' + b)));
        if (bad.length) hits.push({ file, bad });
    }
    return hits;
}

function selftest() {
    const assert = require('assert');
    // Rates are USD per unit: £1 = $1.25, so $110 = £88. GBp is GBP/100.
    const prices = {
        rates: { USD: 1, GBP: 1.25 },
        quotes: { TW: { price: 110, currency: 'USD' }, 'AZN.L': { price: 12600, currency: 'GBp' },
                  'VUSA.L': { price: 110, currency: 'GBP' } },
    };
    const hist = { days: ['2026-09-03', '2026-09-04', '2026-09-07', '2026-09-08'],
                   closes: { 'VUSA.L': [99, 100, 105, 110] } };
    const pos = {
        cashGBP: 100,
        // The second arrives on a Saturday: it buys at Monday's close, not Friday's.
        contributions: [{ date: '2026-09-04', amountGBP: 250 }, { date: '2026-09-05', amountGBP: 210 }],
        holdings: {
            TW: { qty: 1, cost: 100, currency: 'USD', trades: [{ date: '2026-09-07', pot: '2026-09-06-0900-TW' }] },
            'AZN.L': { qty: 1, cost: 12500, currency: 'GBp', trades: [{ date: '2026-09-04', pot: 'Y' }] },
        },
    };
    const a = actual(pos, prices, hist);
    const near = (x, y, m) => assert.ok(Math.abs(x - y) < 1e-9, `${m}: ${x} vs ${y}`);
    near(a.rows.find(r => r.ticker === 'TW').value, 88, 'USD holding converts at today\'s rate');
    near(a.rows.find(r => r.ticker === 'TW').gain, 8, 'gain is value less net cost, both in GBP');
    near(a.rows.find(r => r.ticker === 'AZN.L').value, 126, 'pence priced as GBP/100');
    near(a.total, 88 + 126 + 100, 'pot value is holdings plus cash');
    near(a.paidIn, 460, 'paid in sums the contributions');
    // 250/100 + 210/105 = 4.5 units, worth 4.5 x 110.
    near(a.bench, 4.5 * 110, 'each contribution buys the index at the first close on or after it');
    assert.strictEqual(a.rows[0].ticker, 'AZN.L', 'oldest holding first');
    assert.deepStrictEqual(a.rows.find(r => r.ticker === 'AZN.L').pots, [], "an untagged 'Y' trade links no proposal");
    delete prices.quotes.TW;
    assert.strictEqual(actual(pos, prices, hist).total, null, 'an unpriced holding leaves the total unknown, not smaller');
    // D95: a file the second reader amended keeps the drafter on line 1 and names the examiner on
    // line 2; a proposal the examiner raised is its own. Newest-first, as build() runs it.
    {
        const os = require('os'), here = process.cwd();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-'));
        try {
            process.chdir(dir);
            fs.mkdirSync('pot/proposals', { recursive: true });
            const X = 'pot/proposals/2026-10-26-0630-X.md', Y = 'pot/proposals/2026-10-26-0630-Y.md';
            fs.writeFileSync(X, 'model: pending, lane: deep-dive, date: x, tokens: pending\n# X\nbody\n');
            fs.writeFileSync(Y, 'model: pending, lane: examine, date: x, tokens: pending\n# Y\n');
            const abs = f => 'C:/repo/MyStockPortfolio/' + f;
            const run = (brief, model, started, wrote) => ({ brief, lane: brief, model, started, ended: started, seconds: 60,
                usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 1, total_tokens: 11 }, wrote: wrote.map(abs) });
            const examiner = run('examine', 'claude-opus-5-5', '2026-10-26T06:50:00Z', [X, Y]);
            const drafter = run('deepdive', 'gpt-6-astra', '2026-10-26T06:30:00Z', [X]);
            const pass = () => { const claimed = new Set(); return stampProvenance(examiner, claimed) + stampProvenance(drafter, claimed); };
            assert.strictEqual(pass(), 3, 'two lines on X, one on Y');
            const x = fs.readFileSync(X, 'utf8').split('\n'), y = fs.readFileSync(Y, 'utf8').split('\n');
            assert.ok(x[0].startsWith('model: `gpt-6-astra`, lane: deepdive'), x[0]);
            assert.ok(x[1].startsWith('examined: `claude-opus-5-5`, lane: examine'), x[1]);
            assert.strictEqual(x[2], '# X', 'the body is untouched');
            assert.ok(y[0].startsWith('model: `claude-opus-5-5`, lane: examine'), 'a raised proposal is the examiner\'s: ' + y[0]);
            assert.strictEqual(pass(), 0, 'stamping again changes nothing');
            // D111: a Sweep run on a GitHub runner wrote under the repository's name twice.
            const S = 'pot/sweeps/2026-11-09-1117.md';
            fs.mkdirSync('pot/sweeps', { recursive: true });
            fs.writeFileSync(S, 'model: pending, lane: sweep, date: x, tokens: pending\n# S\n');
            const cloud = { ...run('sweep', 'claude-opus-5-5', '2026-11-09T11:17:00Z', []),
                wrote: ['D:\\a\\MyStockPortfolio\\MyStockPortfolio\\pot\\sweeps\\2026-11-09-1117.md'] };
            assert.strictEqual(stampProvenance(cloud), 1, "a runner's path is the repository's own file");
            assert.ok(fs.readFileSync(S, 'utf8').startsWith('model: `claude-opus-5-5`, lane: sweep'));
        } finally { process.chdir(here); fs.rmSync(dir, { recursive: true, force: true }); }
    }
    // A run that died on its limit ends on a rate_limits record with both windows null; the reading
    // before it is the one that counts.
    {
        const os = require('os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-')), f = path.join(dir, 'rollout-x.jsonl');
        try {
            const rl = (id, primary, secondary) => ({ timestamp: '2026-11-01T09:40:00Z', type: 'event_msg',
                payload: { type: 'token_count', rate_limits: { limit_id: id, primary, secondary } } });
            fs.writeFileSync(f, [
                { timestamp: '2026-11-01T09:25:07Z', type: 'session_meta', payload: { cwd: 'C:\\Users\\x\\MyStockPortfolio' } },
                { timestamp: '2026-11-01T09:25:08Z', payload: { item: { type: 'UserMessage',
                    content: [{ text: 'Follow the instructions in pot/brief-deepdive.md' }] } } },
                rl('codex', { used_percent: 100.0, window_minutes: 300, resets_at: 1793541963 },
                    { used_percent: 82.0, window_minutes: 10080, resets_at: 1793776566 }),
                rl('premium', null, null),
            ].map(l => JSON.stringify(l)).join('\n') + '\n');
            const r = summarise(f);
            assert.strictEqual(r?.limits?.primary?.used, 100, 'the 5-hour reading before the null record');
            assert.strictEqual(r.limits.secondary.used, 82);
            // A session whose prompt is only a user_message event is somebody at a desk, not a lane,
            // even though AGENTS.md in its context names every brief.
            fs.writeFileSync(f, [
                { timestamp: '2026-12-13T23:52:21Z', type: 'session_meta', payload: { cwd: 'C:\\Users\\x\\MyStockPortfolio' } },
                { timestamp: '2026-12-13T23:52:22Z', type: 'response_item', payload: { type: 'message', role: 'user',
                    content: [{ text: '# AGENTS.md ... pot/brief-deepdive.md ...' }] } },
                { timestamp: '2026-12-13T23:52:45Z', type: 'event_msg', payload: { type: 'user_message', message: '# The 3% debate' } },
            ].map(l => JSON.stringify(l)).join('\n') + '\n');
            assert.strictEqual(summarise(f), null, 'an interactive session is not a lane run');
            fs.writeFileSync(f, [
                { timestamp: '2026-12-13T09:27:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Follow the instructions in pot/brief-deepdive.md' } },
            ].map(l => JSON.stringify(l)).join('\n') + '\n');
            assert.strictEqual(summarise(f)?.brief, 'deepdive', 'a lane prompt as an event is still a lane');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    // What a run added to each window. Newest first, as build() passes them; times in epoch seconds.
    {
        const t = s => Date.parse(s) / 1000, h5 = 300;
        const run = (file, started, used, opened) => ({ file, started,
            limits: { primary: { used, minutes: h5, resets: t(opened) + h5 * 60 } } });
        const runs = [
            run('sweep', '2026-11-05T08:40:51Z', 38, '2026-11-05T08:31:55Z'),   // same window as the review
            run('review', '2026-11-05T08:31:49Z', 16, '2026-11-05T08:31:55Z'),  // opened it
            run('deepdive', '2026-11-04T08:39:54Z', 99, '2026-11-04T09:10:00Z'),// turned over 30 minutes in
            run('examine', '2026-11-03T12:00:00Z', 40, '2026-11-03T10:00:00Z'), // opened by something else
        ];
        const s = windowSpend(runs, 'primary');
        assert.deepStrictEqual(s.get('sweep'), { added: 22 });
        assert.deepStrictEqual(s.get('review'), { added: 16 });
        assert.deepStrictEqual(s.get('deepdive'), { added: 99, reset: true });
        assert.strictEqual(s.has('examine'), false, 'no figure for a window this run did not open');
        assert.strictEqual(windowSpend([{ file: 'c', started: '2026-11-05T08:00:00Z', limits: null }], 'primary').size, 0, 'a Claude lane has none');
    }
    // D111: a union merge of two machines' appends repeats a row the sort had moved, and the log
    // keeps one copy of it, sorted, rather than refusing to normalise.
    {
        const os = require('os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-')), f = path.join(dir, 'w.md');
        try {
            const row = (d, s) => `| ${d} | ${s} | detail of ${s} |`;
            fs.writeFileSync(f, ['# Wishlist', '', '## Entries', '', '<!-- entries:start -->',
                '| date | wanted | detail |', '|---|---|---|',
                row('2026-11-07', 'B'), row('2026-11-06', 'A'), row('2026-11-06', 'A'), row('2026-11-07', 'C'),
                '<!-- entries:end -->', ''].join('\n'));
            wishlistEntries(f);
            const rows = fs.readFileSync(f, 'utf8').split('\n').filter(l => /^\| 2026/.test(l));
            assert.deepStrictEqual(rows, [row('2026-11-07', 'B'), row('2026-11-07', 'C'), row('2026-11-06', 'A')]);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    // A Claude lane whose brief path has a backslash is still a lane.
    {
        const os = require('os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-')), f = path.join(dir, 's.jsonl');
        try {
            fs.writeFileSync(f, [
                { type: 'user', cwd: 'C:\\Users\\x\\MyStockPortfolio', timestamp: '2026-11-04T22:51:22Z',
                    message: { content: 'Follow the instructions in pot\\brief-examine.md' } },
                { type: 'assistant', timestamp: '2026-11-04T22:57:24Z',
                    message: { model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [] } },
            ].map(l => JSON.stringify(l)).join('\n') + '\n');
            assert.strictEqual(summariseClaude(f)?.brief, 'examine', 'pot\\brief-examine.md names the examine lane');
            // Since 8 Nov the brief follows the prompt, and it names other briefs: the first line decides.
            // A byte-order mark in front, from a console run-lane.ps1 could not set, is still a lane.
            fs.writeFileSync(f, [
                { type: 'user', cwd: 'C:\\Users\\x\\MyStockPortfolio', timestamp: '2026-11-09T06:51:22Z',
                    message: { content: '\uFEFFFollow the instructions in pot\\brief-examine.md. Its text is below.\n\n# Examine\nThe draft was written under `pot/brief-deepdive.md`.' } },
                { type: 'assistant', timestamp: '2026-11-09T06:57:24Z',
                    message: { model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [] } },
            ].map(l => JSON.stringify(l)).join('\n') + '\n');
            assert.strictEqual(summariseClaude(f)?.brief, 'examine', 'the brief in the prompt does not rename the lane');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }

    // D106: the second reader's calls, its own line and the rule questions.
    {
        const ranking = [
            'examined: `claude-opus-5-5`, lane: examine', '## Second reader', '### What I changed', '| a | b |', '|---|---|', '| x | y |',
            '### Calls', '', '| name | test | by | I expect | if it fails |', '|---|---|---|---|---|',
            '| 0388.HK | Q3 profit at or above HK$5,380m | 2026-11-06 | pass | EXCLUDE |',
            '| RMD | Philips names no US return date | 2026-11-03 | PASS | withdraw |',
            '| BAD | no forecast here | 2026-11-09 | maybe | WAIT |',
            '| BAD2 | no date here | soon | fail | WAIT |',
            '## Next section', '| not | a | call | at | all |',
        ].join('\r\n');
        const { calls, bad } = parseCalls(ranking, '2026-11-02-0650');
        assert.deepStrictEqual(calls.map(c => c.id), ['2026-11-02-0650-1', '2026-11-02-0650-2']);
        assert.strictEqual(calls[1].expect, 'pass');         // case does not matter
        assert.strictEqual(calls[0].ifFails, 'EXCLUDE');
        assert.deepStrictEqual(bad, ['2026-11-02-0650-3', '2026-11-02-0650-4']);    // reported, never dropped
        const review = '## MWA — hold\n\n## Calls\n\n| id | result | figure | source |\n|---|---|---|---|\n'
            + '| 2026-11-02-0650-1 | Fail | HK$5,100m | [Q3](x) |\n| 2026-11-02-0650-2 | void | not disclosed | [Q3](y) |\n| 2026-11-02-0650-9 | maybe | x | y |\n';
        const scores = parseScores(review);
        assert.strictEqual(scores.length, 2);                // a row with no valid result is not a score
        const rows = scoreCalls([...calls, { id: 'c', by: '2026-11-07', expect: 'pass' }, { id: 'd', by: '2026-12-01', expect: 'fail' }], scores, '2026-11-07');
        assert.strictEqual(rows[0].right, false);            // expected pass, it failed: wrong
        assert.strictEqual(rows[1].right, null);             // a void is neither right nor wrong
        assert.strictEqual(rows[2].state, 'due');            // on its date, and unscored
        assert.strictEqual(rows[3].state, 'waiting');
        // A later review corrects an earlier one.
        const again = scoreCalls(calls, [...scores, { id: '2026-11-02-0650-1', result: 'pass', figure: 'r', source: 's' }], '2026-11-07');
        assert.strictEqual(again[0].right, true);
        const page = callsPage(rows.map(c => ({ model: 'claude-opus-5-5', name: 'n', test: 't', ifFails: 'f', ...c })), bad, '2026-11-07');
        assert.ok(page.includes('| claude-opus-5-5 | 0 | 1 | 1 | 2 |'), page);
        assert.ok(page.includes('2026-11-02-0650-3'));       // the unread rows are on the page
        assert.ok(callsPage([], [], '2026-11-07').includes('_No calls yet._'));
        assert.strictEqual(ownLine('## Second reader\r\n\r\n**Would I place it:** only if Philips is silent, because the rest holds.\r\n'), 'only if Philips is silent');
        assert.strictEqual(ownLine('**Would I keep the cash:** yes, because nothing clears.'), 'yes');
        assert.strictEqual(ownLine('## Second reader\nThe draft stands.'), null);
        const q = '## Questions\n\n| asked | question | answer |\n|---|---|---|\n| 1 Nov | Does X count? | open |\n| 2 Nov | Does Y? | D107: no |\n';
        assert.deepStrictEqual(openQuestions(q).map(r => r[1]), ['Does X count?']);
        const E = (id, expiredBy, expiredOn, state = 'expired') => ({ id, state, expiredBy, expiredOn });
        assert.deepStrictEqual(earlyEnds([E('a', 'above', '2026-11-04'), E('b', 'fall', '2026-11-02'), E('c', 'days', '2026-11-04'),
            E('d', 'above', '2026-11-01'), E('e', 'above', '2026-11-04', 'accepted'), E('f', 'results')], '2026-11-04').map(p => p.id),
            ['a', 'b'], 'early ends of the last three days only, and not a bought or a 14-day one');
        assert.deepStrictEqual(earlyEnds([E('k', 'ceiling', '2026-11-16')], '2026-11-16').map(p => p.id), ['k'], 'D124: above its ceiling is listed');
        assert.ok(/ceiling/.test(EARLY_END.ceiling), 'and says why');
        assert.deepStrictEqual(earlyEnds([{ ...E('g', 'above', '2026-11-04'), supersededBy: '2026-10-28-1017-BN.PA' },
            { ...E('h', 'above', '2026-11-04'), supersededBy: '2026-11-05-0630-MWA' }], '2026-11-05').map(p => p.id),
            ['h'], 'superseded before it ended: not listed; by the re-proposal its end allowed: listed');
    }

    // D95: what the second reader changed, outside its own section and the header lines.
    {
        const draft = 'model: `gpt-6-astra`, lane: deepdive\n# X\n\nThesis A.\nFalsifier B.\n';
        const sectionOnly = 'model: `gpt-6-astra`, lane: deepdive\nexamined: `claude-opus-5-5`\n# X\n\nThesis A.\nFalsifier B.\n\n## Second reader\n\nThe draft stands.\n';
        assert.strictEqual(amendments(draft, sectionOnly), 'Second reader section only, no amendments');
        const amended = sectionOnly.replace('Falsifier B.', 'Falsifier C: photonics growth below 15%.');
        assert.strictEqual(amendments(draft, amended), '+1 -1 lines outside its Second reader section');
        assert.strictEqual(amendments(draft, draft), 'no amendments and no Second reader section');
        // A section that ends at the next top-level heading: what follows it still counts.
        const after = sectionOnly + '\n## 6. The case against\nNew risk.\n';
        assert.strictEqual(amendments(draft, after), '+2 -0 lines outside its Second reader section');
        // D149: Leo's own amendment, under its heading inside a section, is not counted as the examiner's.
        const byLeo = sectionOnly.replace('Falsifier B.\n', 'Falsifier B.\n\n### Added by Leo, 15 Dec: a test\n\n- Warning: X.\n\n## 4. Review date\n');
        assert.strictEqual(amendments(draft + '\n## 4. Review date\n', byLeo), 'Second reader section only, no amendments');
        const log = '=== 2026-10-25T01:25:22Z  claude  pot/brief-examine.md ===\n01:27:34    You\'ve hit your session limit\n=== 2026-10-25T02:00:00Z  codex  pot/brief-sweep.md ===\nfine\n';
        assert.strictEqual(examinerHitLimit({ started: '2026-10-25T01:25:25Z' }, log), true);
        assert.strictEqual(examinerHitLimit({ started: '2026-10-25T03:00:00Z' }, log), false, 'no matching header');
    }

    // D125: the never-cite check reads the recent output of every lane, archived proposals too.
    {
        const banned = ['investing.com', 'marketbeat.com'];
        const hits = neverCiteHits([
            { file: 'a', text: '[x](https://in.investing.com/news/1) and [y](https://www.MarketBeat.com/s)' },
            { file: 'b', text: '[x](https://notinvesting.com/1) [y](https://www.sec.gov/z) investing.com in prose' },
        ], banned);
        assert.deepStrictEqual(hits, [{ file: 'a', bad: ['investing.com', 'marketbeat.com'] }],
            'a subdomain counts, a look-alike domain and a bare mention do not');

        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nevercite-'));
        const put = (dir, f) => { fs.mkdirSync(path.join(root, dir), { recursive: true });
            fs.writeFileSync(path.join(root, dir, f), 'https://investing.com/x'); };
        put('sweeps', '2026-08-28.md');                  // old: the case that repeated for months
        put('sweeps', '2026-11-08-0900.md');             // exactly 7 days back: still in
        put('sweeps', 'smoke.md');                       // a test, not output
        put('reviews', '2026-11-14-0034.md');            // never read before D125
        put('proposals/archive', '2026-11-12-0900-ranking.md');
        const dirs = ['sweeps', 'reviews', 'proposals', 'proposals/archive'].map(d => path.join(root, d));
        const seen = recentLaneFiles(7, new Date('2026-11-15T09:20:00Z'), dirs)
            .map(x => path.relative(root, x.file).replace(/\\/g, '/'));
        assert.deepStrictEqual(seen, ['sweeps/2026-11-08-0900.md', 'reviews/2026-11-14-0034.md',
            'proposals/archive/2026-11-12-0900-ranking.md']);
        fs.rmSync(root, { recursive: true, force: true });
    }

    // D136: the two routes apart, on the paper page and in the calls' tally, once a thesis-led one exists.
    {
        const m = (ret, days = 30) => ({ entry: 1, now: 1 + ret, days, ret });
        const rows = [{ date: '2026-12-11', ticker: 'PANW', n: 1, route: 'thesis', m: m(0.2) },
            { date: '2026-11-02', ticker: 'RMD', n: 1, route: 'cheapness', m: m(0.04) }];
        const page = byRoute(rows);
        assert.ok(/### Thesis-led route[\s\S]*median \+20\.0% over 1 mark[\s\S]*### Cheapness route/.test(page), page);
        assert.strictEqual(byRoute([rows[1]]), paperTable([rows[1]], 'named'), 'one route only: one table, as before');
        const calls = [{ id: 'a-1', name: 'PANW', test: 't', by: '2026-12-01', expect: 'pass', ifFails: 'x', model: 'm', route: 'thesis', state: 'scored', right: true },
            { id: 'b-1', name: 'RMD', test: 't', by: '2026-12-01', expect: 'pass', ifFails: 'x', model: 'm', route: 'cheapness', state: 'scored', right: false }];
        assert.ok(/\| thesis-led \| 1 \| 0 \| 0 \| 0 \|\n\| cheapness \| 0 \| 1 \| 0 \| 0 \|/.test(callsPage(calls, [], '2026-12-11')));
        assert.ok(!/\| route \|/.test(callsPage([calls[1]], [], '2026-12-11')), 'no thesis-led call: no route table');
    }
    // D141: the lens lines under Needs you.
    {
        assert.strictEqual(lensLines(null), '');
        assert.strictEqual(lensLines({ none: [], doubt: [] }), '');
        const l = lensLines({ none: [{ ticker: 'B', industry: 'Leisure' }], doubt: [{ ticker: 'W', why: 'sales per share rose in 16 of 16 filed years: x' }] });
        assert.ok(/No valuation lens\*\* for B \(Leisure\)/.test(l) && /W \(16 of 16 years up\)/.test(l), l);
    }

    console.log('report.js selftest ok');
}

if (require.main === module) process.argv.includes('--selftest') ? selftest() : build();
module.exports = { summarise, sessionFiles, renderTranscript, neverCiteHits, recentLaneFiles };
