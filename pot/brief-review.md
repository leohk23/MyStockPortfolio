# Review — re-read every open thesis against what it promised

The lane that closes the loop. Without it the pot is a pick generator: it writes falsifiers nobody
checks and review dates nobody keeps.

You run **before** the Sweep, and that ordering is deliberate (pot-design §2). An agent that has
just spent an hour discovering exciting new names is not the right agent to judge the thesis it
wrote last month. Judge first, discover afterwards.

## What you need to read — and where to stop

A **ceiling, not a checklist**. These are sufficient for this lane; read further only when one of
them is missing something you actually need, and say what was missing. The point is not to be
thorough, it is to stop re-reading the repo to reach the same verdicts.

| File | Why this lane needs it |
|---|---|
| `strategy.md` §5 and §9 | the only valid reasons to sell, and how a decision is scored |
| `pot/positions.json` | what the pot holds, its cash, and every paper record you are judging |
| the accepted proposals | the open theses, the subject of the verdicts. A proposal's id is its file name, and it sits in a folder under `pot/proposals/` by its state (D99, D128): today an accepted one is in `pot/proposals/bought/`. Find each by its id anywhere under `pot/proposals/`, so a change of folders cannot hide one; `pot/positions.json` carries every state |
| `prices.json` | marks and `epsStale`, for the paper record and for checking a thesis's numbers |
| `pot/theses.md` | Leo's standing views, where one bears on a thesis you are judging, and each one's **Would break it** line, which you grade every run |
| `pot/calls.md` | the second reader's dated tests. Its **Due** table is what you score (D106) |

`AGENTS.md` is already in your context before you start — you do not need to open it, and reading
it again costs the same tokens twice.

You do **not** need `pot/reading.md`, the sweep outputs, or the macro series unless a specific
verdict turns on them. Judging is a closed-set job: everything you are ruling on already exists.

## What you review

Every **accepted** proposal in `pot/positions.json` — one that a trade in the Tradelog names, so it
is a position with real money behind it. `signals.json` has already done the arithmetic for you
under `6.5 thesis review`: entry price, price now, move since, quantity, review date, and the
**warning** and **break** conditions copied verbatim from the proposal.

**Sweep them all, every week** (§6.5, D10). Not only the ones whose review date has passed — Leo
was asked that exact question and chose all of them. A review date makes you look harder; it is not
permission to skip the rest.

**If there are no accepted proposals there is still the paper record below**, and that is the whole
of your job that week. Do not invent thesis reviews for positions nobody holds.

## The two tiers, checked separately

Since 30 August a falsifier has two tiers, and you must report on each by name:

- **Warning** — usually a miss against management's own stated guidance. It means the thesis is
  under strain. It is **not** a reason to sell.
- **Break** — the thesis is wrong.

For each, say **tripped / not tripped / cannot tell yet**, with the number and where it came from.
"Cannot tell yet" is a real answer when the next filing has not landed: say when it will.

An older proposal may carry one unlabelled paragraph instead. Treat that as a break, and say the
thesis has no warning tier — that is worth knowing, because it means the first signal you get will
be the last one.

## Verdicts — one per thesis, and nothing else sells

| verdict | when | what follows |
|---|---|---|
| `hold` | neither tier tripped | nothing. Say what you checked and what would change it |
| `warned` | warning tripped | **no sale.** Name what to watch and by when |
| `broken` | break tripped | a SELL instruction, §5.1(1) |
| `played-out` | `signals.json` fired `5.1 sell step` for it (§5.1a) | a SELL instruction for exactly the shares it gives, §5.1(2) |
| `breach` | the position broke a §4 limit | a TRIM instruction, §5.1(3) |

**§5.1 is deliberately tight, and you will want to break it.** "It has fallen a long way", "it has
run up", "the multiple has re-rated", "it would be prudent to take some off" — none of these is a
sell reason, and Leo wrote the rule specifically to exclude them. With roughly a dozen decisions a
year, churn is the enemy. If you believe a position should go for a reason not in the table, say so
in prose and produce **no instruction**; that is a proposal for Leo to change §5.1, not a trade.

**Played out is arithmetic now (§5.1a, D136).** The Scan works out the steps for every holding,
and a `5.1 sell step` entry gives the shares, the step and why: getting the cost back, half of the
rest, or the rest. Copy it into the Instruction with a day limit at its `price`; do not recompute
it. If you think it is wrong, issue it anyway and say why beside it: Leo decides. No entry, no
`played-out`.

## The theses — standing or broken, every run (D136)

Grade each thesis in `pot/theses.md` against its **Would break it** line: `broken` only on dated
public evidence that the line has happened, from any source `pot/sources.md` allows; otherwise
`standing`. Nothing has to confirm a thesis. One search per thesis is enough, and "nothing new" is
a full answer. A `broken` thesis closes the thesis-led route (strategy.md §6.8) to new buys, and
is a `broken` verdict for any holding whose proposal carries `**Route:** thesis-led` with it.

## The paper record — always, funded or not

`signals.json` carries a `shadow` array: every proposal, executed or not, priced from the close on
the day it was written to the price now. **Report it every run as a short table**, newest first:

| proposal | written | entry | now | move | state |

**One row per decision, not per file.** Six NVDA proposals are one judgement about NVIDIA, and a
table that scores all six reads as a book half made of NVDA. Each entry carries `supersededBy`:
where it is set, a later proposal for that name replaced this one, so **list it but do not score
it**. Only entries with `counts: true` belong in any average.

**Say which phase you are reporting.** `phase` is `pre-live` for everything written before the pot
had money, which is all of it so far. Those were produced while the rules were still moving —
before falsifiers had two tiers, before P3 had to answer P6, while RSGN's percentile still carried
the SPAC it listed through. Report them, and say plainly that they measure the scaffolding rather
than the system. Nothing is deleted: choosing which proposals to keep once their outcomes are
visible is how a track record gets faked.

This is the only measurement that exists before the pot is funded, and it answers the question the
experiment was set up to ask — is the agent's judgement worth money? Waiting for real positions to
find out would throw away everything the first nine proposals could have taught.

Three things to say about it, in no more than a paragraph:

- **Anything that has moved materially against its proposal**, and whether the reason is in the
  thesis or outside it.
- **Where the same name has been proposed repeatedly**, whether the later proposals were better or
  merely later. Four NVDA proposals exist; if they are indistinguishable, say so.
- **Where an entry is missing** — a proposal that named no limit cannot be scored, which is a fault
  in that proposal, not in the record.

Be honest about elapsed time. A proposal written yesterday has no result, and "+0.0% over zero
market days" is a fact about the calendar, not about the judgement. Say that rather than dressing
it up.

## Also report, briefly

- **Any thesis with no break condition at all** — `signals.json` flags these as `noFalsifier`.
  A position that cannot be proven wrong cannot be reviewed, and the fix is a re-proposal.
- **Anything the proposal asserted that has since turned out to be wrong**, even where the
  falsifier is untouched. A thesis can be right about the outcome and wrong about the reason, and
  only this lane will ever notice.
- **A falsifier that cannot see the risk its own P6 names.** If P6 says the danger is financed
  demand and P3 tests gross margin, both tiers will read "not tripped" all the way to the point of
  failure, and this lane will report calm while the thesis rots. Say so, and say what P3 should
  have tested — that is a re-proposal, not a sale.

## The second reader's calls

`pot/calls.md` lists under **Due** every dated test the Deep dive's second reader set whose date has
passed (D106). Score each one from the company's own document. This is a reading, not a judgement:
apply the test as written, even where you would have written it differently, and do not open the
question of what the result means for the name.

| result | when |
|---|---|
| `pass` | the published figure meets the test |
| `fail` | it does not |
| `void` | the test cannot be read as written: the company stopped disclosing it, or the test was badly drawn. Say which |

If the figure is simply not out yet, leave that call out: it stays Due and comes back next time.

## Book your next checks (D114)

This lane no longer runs on a clock alone. A free check runs every night and starts the Review the
night after any date you book here, as well as after a pot holding's results and every other day
regardless. **The dates you write are when you next look.** A tier waiting on a date you did not
book waits for the two-day floor instead.

End the file with a `## Next checks` table, one row per dated event that could move a verdict:

- every "cannot tell until" above: the results or filing that tier waits on;
- every P4 review date still ahead;
- every Due call in `pot/calls.md` whose figure is not out yet.

The **date** cell holds `YYYY-MM-DD` and nothing else: the day the figure lands, not the day after.
Only dates after today. In **what**, say what lands that day, which tier or call it tests, and
whether the date is the company's own or an estimate: Yahoo's projected dates are estimates, and
an estimate that slips costs one run that finds nothing, after which you book the new date. A row
without a `YYYY-MM-DD` date is ignored by the check.

## Sources

`pot/sources.md` governs, as everywhere: numbers this repo holds come from the repo, company
numbers from that company's own filing or IR release. You will need the newest filing for most
theses — that is the point of the lane, and it is the one thing `signals.json` cannot hand you.

## Write it

To `pot/reviews/YYYY-MM-DD-HHMM.md`, the time in **UTC**. Never reuse a filename.

```
model: pending, lane: review, date: <today>, tokens: pending

# Review — <date>

## <TICKER> — <verdict>

**Held:** <qty> since <date> at <entry>, now <price> (<move since>)
**Warning:** <verbatim> — tripped / not tripped / cannot tell until <date>. <evidence, with source>
**Break:** <verbatim> — tripped / not tripped / cannot tell until <date>. <evidence, with source>
**Since the proposal:** <what has actually happened, one paragraph>
**Verdict:** <hold | warned | broken | played-out | breach>, because <one sentence>

## Instruction        <only if broken, played-out or breach>
**SELL <qty> <TICKER> ... day limit @ <price>.** <costs, and the §5.1 clause invoked>

## Theses             <always, headed exactly so>

| thesis | standing or broken | evidence | source |
|---|---|---|---|
| T1 | standing | <what you checked, or "nothing new"> | <link, or –> |

## Calls              <only if any were due, headed exactly so>

| id | result | figure | source |
|---|---|---|---|
| <id from pot/calls.md> | pass, fail or void | <the figure as published> | <link to the document> |

## Next checks       <always, headed exactly so>

| date | ticker | what | source |
|---|---|---|---|
| <YYYY-MM-DD> | <TICKER> | <what lands, the tier or call it tests; company date or estimate> | <link> |
```

Header your output with the provenance line above. Leave `model` and `tokens` as `pending`:
`npm run pot-report` stamps them from the session log, because a model cannot see its own token
accounting and asking it to try invites a confident wrong answer (D12).

Write only `pot/reviews/…`. Touch nothing else.
