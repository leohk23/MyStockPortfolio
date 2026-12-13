# Strategy — the AI-managed pot

**Status: answered, 28 Aug 2026. Nothing reads this file yet — see [pot-design.md](pot-design.md) §5.**

Format: **Q** is the question, **A** is Leo's answer, `> quoted text` is the suggestion that was
offered alongside the question and is kept only as history. Where an answer needed a second pass,
**⚠ Follow-up** states why, and the **A** under it is the resolution.

---

## Rules at a glance

Derived from the answers below; **the sections are authoritative** and this table is an index. Every
`[auto]` row is a parameter the signal scan needs.

| §   | Rule                                     | Value                                                                                                               |
| ---- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 2.4b | **A shrinking or flat business must be argued** | Falling or guided-to-fall sales/op. profit, revenue under 1% a year over three years, or volume under 1%: state it with its sign, name when growth resumes, test that in P3 |
| 3.1  | Universe                                 | No constraints                                                                                                      |
| 3.2  | Permanent exclusions                     | Companies Leo has rejected, until he lifts it (`pot/rejections.json`)                                               |
| 3.3  | May buy what the main book already holds | Yes                                                                                                                 |
| 3.4  | Single stocks / funds                    | Both                                                                                                                |
| 4.1  | Minimum position                         | **No minimum** — but refuse a ticket whose first-year costs exceed **2%** of it                        |
| 4.1a | **Broker fees under 0.5%**               | Commission + FX only; taxes excluded and stated separately. Sits beside §4.1's 2% first-year total |
| 4.2  | Maximum position                         | 50% of the pot                                                                                                      |
| 4.2a | **One whole share always clears §4.2**   | Fractions are not bought, so if one share exceeds the cap it is still bought — cap resumes once contributions cover it |
| 4.2b | **A fee-charging venue may exceed 50%**   | Only where no ticket inside the cap clears §4.1a. On T212 (0.15% any size) the 50% cap binds strictly |
| 4.2c | **Check other listings before rejecting** | A board lot or order minimum is a venue fact, not a business one — 1211.HK needs a 100-share lot (~£750), BYDDY needs ~£8 |
| 4.3  | Number of positions                      | No limit                                                                                                            |
| 4.4  | May hold cash                            | Yes, no ceiling                                                                                                     |
| 4.5  | May top up an existing position          | Yes                                                                                                                 |
| 4.5a | **A top-up ranks behind a fresh name**    | At comparable merit cash goes to a name the pot does not hold; taking one holding to the 50% cap must be argued |
| 5.1  | Valid sell reasons                       | falsifier tripped, played out (§5.1a), or a §4 limit breached                                                      |
| 5.1a | **Played out, in steps**                 | Every holding. First sale gets its cost back when the holding is worth **50%** more than it cost in pounds; then half of what is left at **+50%** above its reference, the rest at **+100%**. Reference: the forward limit, or the price paid if higher; where it is the price paid, the half step is skipped. Whole shares rounded down; a step that rounds to none is skipped (D136, D139) |
| 5.2  | Minimum holding period                   | None                                                                                                                |
| 5.3  | Trim or all-or-nothing                   | Trim                                                                                                                |
| 6.1  | Valuation signal                         | in the **cheapest 10%** of its own **5-year** history on **P/E or P/OCF**, saying which; P/E-only cheapness with P/OCF above the 40th percentile is flagged `denominatorDrift` |
| 6.2  | Drawdown signal                          | **−15% in 7 days**, or **−25% in 30**                                                                 |
| 6.3  | Results signal                           | the day after results, for anything the pot holds; every other tracked name is listed for the next full Deep dive (D122) |
| 6.4  | Dry-powder signal                        | at**£750** uninvested, then every **£250**                                                            |
| 6.5  | Thesis review                            | sweep them**all, every week**                                                                                 |
| 6.6  | Breaking news                            | both — weekly Sweep*and* a market-reaction proxy the Scan can see                                                |
| 6.7  | **What the price assumes** (annotation)  | Each name's lens gives a **forward limit**: the price at which what the price assumes meets what the filings show. Rides on every §6.1 hit; above its limit is flagged `valueTrap`, never vetoed there. It sets §6.8's ceiling and §5.1a's reference (D134, D136) |
| 6.8  | **Thesis-led route**                     | A name tagged with a thesis in `watchlist.json`, that thesis not `broken` in the newest Review, at or under its forward limit. **Half** the allocation; thesis-led holdings together at most **30%** of contributed capital; the ceiling is the forward limit (D136) |
| 7.1  | Maximum buys per quarter                 | No limit                                                                                                            |
| 8.1  | **A buy's limit is its ceiling**         | The highest price at which the name is still in the cheapest 10% (§6.1) on P/E or P/OCF, the higher of the two; above it the proposal ends (D124). A thesis-led buy's ceiling is its forward limit (§6.8) |
| 7.2  | Local fact-check before execution        | **Mandatory**                                                                                                 |
| 7.2a | **Uncertified earnings size, never veto**| Say which basis and how many years are adjusted; halve the allocation if material. "The data is incomplete" is not a reason to decline |
| 7.3  | Unsourced figures                        | Not permitted                                                                                                       |
| 9.1  | Benchmark                                | pot TWR · main-book TWR ·**S&P 500**                                                                        |
| 9.3  | Experiment reviewed                      | at 24 months                                                                                                        |
| 10   | Broker                                   | **T212 where it lists the name, IBKR where it cannot** — Tradelog still needs the `Pot` column                                                    |
| 11.1 | Standing order                           | `^VIX` close ≥ 40 → buy **VUAG**, all available cash, no re-arm, overrides §4; alert if the pot is empty |

**Nothing open.** All 34 questions answered; §6.1 revised 29 Aug 2026, and §8 extended 14 Nov 2026 with the buy ceiling (see below).

Each question was asked with a suggested default drawn from what the existing book actually does.
Those suggestions are kept as `> quoted` history rather than deleted: where an answer departs from
one, the pair records that the departure was deliberate.

Two markers say what an answer becomes:

- **`[auto]`** — becomes a deterministic check in code. Runs free, on data CI already fetches, no
  LLM involved. These are what make the thing timely.
- **`[agent]`** — judgement handed to the LLM in its brief. Cannot be checked mechanically, so it
  has to be written precisely enough that a wrong call is visible afterwards.

---

## 0. The shape of the thing

Cash and decisions run on **separate clocks**. This is the whole design:

| Clock                                                            | Cadence                                  | Costs           |
| ---------------------------------------------------------------- | ---------------------------------------- | --------------- |
| **Funding** — £250 arrives, sits as pot cash             | monthly, calendar                        | nothing         |
| **Signals** — scan for anything worth a look              | continuous, every CI run                 | nothing         |
| **Decision** — research, then a buy/sell instruction      | *only when a signal fires, or you ask* | one LLM session |
| **Review** — re-read open theses against their falsifiers | **every 2 days** (§6.5, D30)      | one LLM session |

The expensive step is gated behind the free one. A signal scan over `prices.json`, `earnings.json`
and `peBands` is ordinary JavaScript — it can run every fifteen minutes forever and cost nothing.
The LLM only wakes when that scan has something to say. That is how "no API credits" and "timely
and dynamic" stop being in tension.

Cash therefore accumulates until there is a reason to spend it. Sitting on £750 for three months is
a position, not a failure — but the pot's return must be measured **including** that idle cash, or
the comparison against a fully-invested book is rigged.

---

## 1. Purpose

What is this pot *for*? It changes what counts as success.

- **(a) Return** — beat the main book and the index.
- **(b) Idea generation** — surface names you would not have found, which you may then act on at
  size in the main book.
- **(c) Process** — force written theses and scheduled reviews, and see whether that discipline is
  worth importing into the £175k.

> **Suggested: (b) and (c) primary, (a) as the scoreboard.** At £3,000/year against a £175k book,
> even a spectacular result moves your net worth by under 1%. Twelve months in you will have made
> perhaps a dozen decisions — far too few to call skill. The returns cannot matter; the method can.

**A**

Beat or at least on par with the index return, also to explore stocks out of my interest radar or my existing holdings.

I want to scale up of my investment end to end process by having utilitzing AI which learns and inherits my investment philoshophy and style, while getting inputs from the world more timely and efficient than a human does, so to perform better than mine which I believe it should, as I don't have time and resource to do so.

This pot is aimed to be largely managed by AI.

⚠ **Follow-up.** Recorded as decided — return *is* the goal, not just process. One factual caveat so
nothing is misread later: at roughly a dozen decisions a year, a 24-month run gives ~24 of them,
which is far too few to separate skill from luck whichever way it goes. That is not an argument
against the aim; it is an argument for §9.2 carrying real weight, because the process measures will
say something long before the return does.

**A (added 15 Nov 2026)**

This acts as AI-augmented investing, as I would not have the time to always monitor and digest
everything from the world every day. So how to share the relevant information and alert me is key.

Recorded as part of the goal, not a convenience (D126): what reaches Leo is judged by whether it
brings him what bears on a decision, and reaches him when something needs him. Not by brevity: the
workings stay, because a figure whose derivation is hidden is one he cannot check. Return stays the
scoreboard (§9).

---

## 2. Philosophy — what makes something a buy

Your book, read back to you as of 27 Aug 2026:

```
55 companies, $174,972          top 5 = 42%   top 10 = 61%
median position 0.9%            largest 10.7% (Google)
29 names under 1% each          = 13.5% of the book combined
median holding age 1.7y         16 names held over 3 years
portfolio yield 0.94%           36 of 55 pay something
US 65% · Japan 8.8% · Old HK 8.5% · China 7.3% · Europe 6.7%
```

That reads as a **barbell**: a high-conviction compounder core (Google, Microsoft, Apple, Nvidia,
ASML) with a long exploratory tail of 29 small positions. Worth naming, because the pot at £250/month
will naturally produce more tail — and you already have plenty.

**Q 2.1** In one paragraph, what makes you buy something? Write it as you would explain it to a
person, not as criteria. `[agent]`

> The pot's whole edge is that this paragraph is specific. "Good companies at fair prices" gives an
> agent licence to justify anything.

**A**

A balance of growth and valuation. I'm very skeptical and I only buy shares that I'm familiar enough with. E.g. I bought NVDA long time ago when ChatGPT was first introduced to the world. I knew it would be revolutionary as I tried it myself and I knew the next would be the computing power, chips, etc and therefore I kept buying and holding without influenced by my emotions.

I also like to discover investment opportunities from day to day first handed observations. E.g. I bought M&S because I noticed they were trying to ditch their old-school impressions and pushing many new innovative food products as I went there shopping from time to time.

I'm inspired by Peter Lynch very much and Warren Buffet of course.

I'm a qualified CPA myself and I look at annual reports. I'm not a fan of technical analysis and I prefer looking at the fundamentals and buy for long term.

**Q 2.2** Name two things you own that you are *proud* of buying, and why — and one you regret.
`[agent]`

> Worth more than any list of rules. It shows the agent what a good decision looked like in your
> hands, including one that went wrong for reasons you can articulate.

**A**

NVDA as explained above.

2800.HK actually although I didn't buy much. I think HSI in general is very biased towards mainland shares and very often the earning quality is questioned by public.

However in terms of Valuation it was dropped to a point the valuation is so cheap and therefore I tried to analyse it objectively and therefore it's outperforming now.

I regret buying 7532.T, blinded by the tourist rebound without looking at the fundamentals, valuation, forward prospectus and yen depreciation carefully.

**Q 2.3** Which of these are you actually willing to own? `[agent]`

- Loss-making companies with a credible path to profit?
- Businesses you cannot value on earnings (pre-revenue, crypto, commodities)?
- Turnarounds — something cheap *because* it is broken?
- Cyclicals bought at trough earnings?

> Your book says yes to some already (IBIT/GBTC hold an asset that pays nothing; PLTR at 150× is
> priced on a future).

**A**

Loss making companies but very carefully as it's hard to value it.

I also hold some gold and crypto ETF purely to diversify by holding a few % of alternative investments in my portfolio.

**Q 2.4** Is valuation a **filter** (never pay above X) or an **input** (pay up for quality)? `[agent]`

> Your tooling implies filter — the entire trough-P/E and "P/E paid" apparatus exists to ask "is
> this dear against its own history?". But you hold Nvidia at 1,480% and Palantir at ~150×, which
> is the behaviour of someone treating it as an input. Worth resolving, because the agent will
> otherwise pick whichever reading suits its argument.

**A**

It's definitely a filter to me.

Earning quality to me is the margin %, the consistency of that and the growth, it's further than just looking at P/E.

**Extended 1 September 2026**, after reading Vlad Djukanovic on profit margins (`pot/reading.md`).

A margin is profit over **sales**, and I do not invest in sales — I invest capital. Two shops on
the same street settle it: the fruit stall keeps 5 cents on the dollar and the antique shop keeps
50, and the margin does not tell you which is the better business. Turnover does.

So earnings quality is **margin, plus what the capital behind it earns, plus how hard the assets
are worked**:

- **ROIC** — operating profit after tax over capital employed. What actually compounds.
  Operating income as filed, after the year's own tax rate, over the **average** of the opening
  and closing invested capital, which is total assets less current liabilities **less cash**
  (D104, 1 Nov 2026). Cash is out so a cash-rich company is judged on its business, not its
  deposits.
- **Gross profit ÷ total assets** — the measure the academic work supports. The research everyone
  cites for "look at gross margins" used *total assets* as the denominator, not sales; swapping it
  is a misreading, and gross and net margins have the same predictive power anyway.
- **Asset turnover** — revenue over total assets. The fruit stall versus the antique shop.

And treat a **high margin as a question, not a comfort**. Margins decay: an elevated one invites
competition, so it wants an explanation of why it should persist rather than being scored as a
pass on its own.

All three are on every holding's Valuation panel where the filings support them, and blank where
they do not — a bank has no meaningful current-liability split, so it gets no ROIC rather than an
invented one. Nor does a business holding more cash than operating capital (an exchange's
clearing balances, a contractor's customer prepayments), or a filer that presents no operating
income line. Absent is an answer; 38 of 59 holdings carry them.

None of this displaces the filter. Valuation still screens things out. This says what has to be
true of the business *before* the multiple is worth arguing about.

**Q 2.4b** What if the business is shrinking, or not growing? `[agent]`

> Raised by Leo on 4 Oct 2026 over an NVO proposal whose thesis said Novo had "raised its full-year
> adjusted outlook": from a 4-12% decline to a 0-6% decline, so still a decline. Growth is one of
> his four measures of earnings quality above, but nothing made a proposal confront it, and the
> word "raised" let a shrinking business read as a growing one.
>
> Extended by Leo on 2 Nov 2026 over Danone and Haleon. Reported revenue moved −0.5% and +0.5% a year
> over 2022-25, and the organic growth that read as healthy was mostly price: Danone's Q3 was +4.0%
> with +0.4% from volume. Neither tripped this rule, because it asked only whether something was
> falling, not whether the business was going anywhere.

**A** — **Allowed, but it must be argued, never implied.** A company may still be proposed, as a
recovery, if any of these is true:

- its operating profit fell in its latest fiscal year;
- it guides sales or operating profit to fall this year (the midpoint below 0%);
- **its reported revenue grew under 1% a year over its last three fiscal years**, measured in its
  reporting currency, across the four year-ends in `earnings.json`;
- **its volume grew under 1% in the latest reported period**, where it discloses price and volume
  (volume/mix counts as volume).

The proposal must then:

1. **Say it in the thesis, with the sign.** "Guides 2026 sales and operating profit to fall 0-6%",
   never "raised its outlook". Guidance is always quoted as a range with its direction: an outlook
   that improved from a 4-12% decline to a 0-6% decline "narrowed its expected decline". A flat
   business is stated the same way: "Reported revenue −0.5% a year over 2022-25, and +4.0% organic
   in Q3, of which +0.4% was volume", never "growing organically". Where reported and organic
   growth differ, the gap is explained with figures: currency, disposals, acquisitions.
2. **Say when growth resumes and what would show it**: the period, and the figure in a filing that
   would prove it. For a flat business that figure is revenue or volume. A recovering margin does
   not answer a flat top line.
3. **Make that the falsifier.** P3 tests the resumption by that date, so the recovery case is
   checked rather than assumed.

**Every proposal shows the test was run,** in scope or not: P5 carries its three-year reported
revenue growth, and its latest organic growth split into price and volume, or "not disclosed".

And it must answer the 7532.T question directly, since a rebound bought on hope is that mistake:
what makes this recovery visible in the accounts, not just in the story.

---

## 3. Universe

**Q 3.1** Where may the pot buy? `[auto]`

> **Suggested: anywhere your chosen broker offers, in USD/GBP/EUR/HKD/JPY.** Your book is already
> global and the tooling handles all five currencies.

**A**

No constraints, for now I will execute it myself until it's ready to be fully automated technically.

**Q 3.2** Anything permanently excluded — sectors, countries, structures? `[auto]`

> Ethical exclusions, or things you simply refuse to hold. Cheap to enforce, impossible to
> retrofit honestly once the agent has already recommended one.

**A** — No.

⚠ **Revised 29 Sep 2026 (D83): one exclusion, Leo's own.** A company Leo rejects is not
proposed, ranked or raised as a Sweep candidate again until he lifts the rejection. It covers the
company, every listing of it, not just the proposal he turned down. It records a one-line reason,
and it does not touch a position the pot already holds, which is still reviewed as normal. The
run report may note a material change, new results or a price 20% below where he rejected it, in
one line; it never re-proposes. Recorded with `node pot/reject.js` in `pot/rejections.json`.

**Q 3.3** May the pot buy something already in the main book? `[auto]`

> **Suggested: yes, but it must argue for it fresh.** Owning it already is not a thesis, and the
> pot's position is tracked separately regardless. Note the risk: the more the pots overlap, the
> less the comparison tells you.

**A** — Yes.

**Q 3.4** Single stocks only, or funds too? `[auto]`

> **Suggested: single stocks only.** An index fund in the pot is a bet on nothing in particular and
> makes the experiment unreadable — if you want index exposure you already hold VOO and VUSA.

**A** — Both yes.

---

## 4. Sizing and cash

At £250/month the pot receives about **$4,000/year**. Your book's median position is **0.9%**,
about **$1,600**. So the pot can honestly fund roughly **two to three positions a year** at your
normal size — or a dozen at a size that means nothing.

**Q 4.1** Minimum position size, so the pot does not spray. `[auto]`

> **Suggested: £400 minimum**, which means saving up for two months before a first purchase. This
> is the rule that stops the pot becoming a thirtieth sub-1% holding.

**A**

No min., I prefer the pot to spray actually, unless there are implications of transaction fees e.g. custody fees when buying OTC shares.

⚠ **Follow-up.** Noted and taken as decided — but two consequences worth seeing before it is coded.
At £250/month, spraying means tickets of roughly **£50–80**. Your main book already carries **29
names under 1% each**, 13.5% of it combined, so the pot would produce more of the thing you have
most of. And your own caveat needs a number: OTC ADR **custody fees run ~$0.01–0.05 per share per
year**, which on a £60 ticket can be 1–3% annually — enough to decide the outcome by itself. The
codeable version of your answer is probably *"no fixed minimum, but refuse a ticket whose first-year
costs exceed X% of it."* What is X?

Follow-up ANS: 2%, and I want to avoid some situations like when buying a small amount of an income generating OTC share while custody fee is a fixed amount and eating its dividends, and at the end it defeats the purpose and gains.

**Q 4.1a** A separate ceiling on broker fees, apart from the first-year total. `[auto]`

> §4.1's 2% answered a recurring-cost question — an OTC ADR's custody fee eating a small holding's
> dividends. It was then being read as an entry gate, which it never was, and nothing capped what a
> single ticket may lose to commission and FX on the way in.

**A** — **0.5% of the ticket, broker fees only.** Commission plus FX spread. **Taxes are excluded
and stated separately**: UK stamp duty is 0.5% on every purchase and identical at every broker, so
counting it would delete every UK share from the universe. A ticket clears both this and §4.1's 2%.

**Q 4.2b** May an order exceed the 50% cap to be cost-efficient? `[auto]`

**A** — **Yes, but only where the venue charges.** On T212 the cost is 0.15% at any size, so nothing
about fees argues for a bigger ticket and §4.2 binds strictly. Where a name can only be traded on a
fee-charging venue and no ticket inside 50% clears §4.1a, the order may exceed 50% — stating by how
much, the resulting concentration, and how many contributions unwind it. Preference order: a cheaper
venue, then a bigger ticket, then defer.

**Q 4.2c** What if the listing itself cannot be bought? `[auto]`

**A** — **Check the company's other listings before rejecting the company.** Board lots and per-order
minimums belong to the venue, not the business. `1211.HK` trades in 100-share lots — about £750
at HKD 79.85 (Sep 2026), more than twice the pot's cash — while `BYDDY`, the same company, trades in
single shares at the same price per share. (The lot was 500 until 19 Sep 2025; lot sizes change, so
check the exchange rather than this example.) `prices.json` already maps ten such pairs through each quote's `primary` field. A
receipt is not identical to the share, so the swap is an argument to be made, not an automatic one.

---

**Q 4.2** Maximum position, as a share of the pot. `[auto]`

> **Suggested: 35%.** Early on the pot is small and any first position is 100% of it — so this
> should bind on *contributed capital to date*, not on current pot value.

**A** — 50%.

**Q 4.2a** Whole shares against the §4.2 cap. `[auto]`

> Leo does not buy fractional shares, so a position is `floor(allocation ÷ price)` and a name whose
> single share costs more than the allocation rounds to **zero** — the proposal is not expensive,
> it is unplaceable. At the current £125 half-allocation that ruled out INTU (~£246/share) and
> NVDA (~£170), INTU being the name the Deep dive has proposed most often.
>
> **Suggested: one whole share always clears §4.2.** The precedent is §11.1.e, which lets a
> standing order outrank the position limits because otherwise *"the rule quietly stops working in
> exactly the conditions it exists for"*. The same applies here: a cap meant to limit
> concentration instead silently deletes candidates, and it deletes them by share price rather
> than by any judgement about the business.
>
> This is bounded, not open-ended. §4.2 binds on **contributed capital to date**, not on current
> pot value, so the breach shrinks with every contribution: one INTU share is 98% of £250 today,
> 49% at £500, 33% at £750. Both names clear the cap after the **second** contribution. The pot
> being small enough for one share to dominate it is the condition §4.2's own rationale
> anticipated — *"early on the pot is small and any first position is 100% of it."*

**A** — Yes, buy the minimum one share.

**Bounds, as coded.** One share, never more, when the cap would otherwise round the order to zero.
It must still fit available cash — the pot does not borrow. And P1 must state the resulting
concentration and how many contributions bring it back under §4.2, so a temporary 98% position is
a disclosed choice rather than an arithmetic accident.
**Q 4.3** How many positions should the pot hold at once? `[auto]`

> **Suggested: 4–8.** Below four it is a coin flip; above eight, £3k/year cannot maintain it.

**A** — No limit.

**Q 4.4** Is the pot allowed to hold cash deliberately, and up to what point? `[auto]`

> **Suggested: yes, unlimited, but the agent must say so explicitly** — "no action, holding £X"
> is a valid and recorded output. Forcing money out monthly is exactly how you buy the least-bad
> idea available rather than a good one. Balancing rule below in 6.4.

**A** — Yes.

**Q 4.5** May the pot top up an existing pot position rather than open a new one? `[agent]`

> **Suggested: yes, and it should count as a distinct decision** with its own thesis — averaging
> down into a broken thesis is the single most common way a small pot dies.

**A** — Yes.

---

**Q 4.5a** When the top-ranked name is one the pot already holds, and cash is available. `[auto]`

> The gap D34's sibling exposed. §4.5 permits a top-up and §4.2 caps it at 50%, so the default
> behaviour was to keep buying the same name up to the cap and leave the rest in cash. Ranking is
> deliberately blind to what is held — *"two runs reaching the same conclusion from the same rules
> is the system working"* — so without a rule here, rank order concentrates the pot by accident.

**A** — **Prefer a fresh name.** At comparable merit the cash goes to a name the pot does not hold.
A top-up that would take one holding to the §4.2 cap is not forbidden, but it has to be argued: the
proposal must say which fresh candidates cleared the rules and why the held name beats all of them.

This is a preference, not a veto — the same shape as §3.3, where owning something already *"is not
a thesis, and it is not a veto either"*. A genuinely better name still wins on the merits. What it
stops is the pot arriving at a 50% single position because nobody chose to.

---

## 5. Selling

**Q 5.1** What are the *only* valid reasons to sell? `[agent]`

> **Suggested, and I would keep this tight:**
>
> 1. A falsifier from the original thesis has tripped.
> 2. The thesis has played out — the target the thesis named has been reached.
> 3. The position breached a hard limit in section 4.
>
> Note what is missing: "it went down", "it went up a lot", and rebalancing. With ~12 decisions a
> year, churn is the enemy.

**A**

* A falsifier from the original thesis has tripped.
* The thesis has played out — the target the thesis named has been reached.
* The position breached a hard limit in section 4.
* Personally I seldom sell.

**Q 5.2** Minimum holding period before a sell may even be considered? `[auto]`

> **Suggested: 6 months, waived if a falsifier trips.** Your CAGR column already refuses to
> annualise under a year for the same reason — short holds produce noise, not signal.

**A** — No min.

**Q 5.3** Trim, or all-or-nothing? `[agent]`

> **Suggested: all-or-nothing.** At £400–1,000 a position, a partial sale is not worth the
> accounting or the thinking.

**A** — Trim.

### 5.1a Played out, in steps `[auto]` (10 Dec 2026, D136, D139)

"Played out" named no target, so nothing could ever reach it. Leo, 10 Dec, for every pot holding
and not only the thesis-led ones: *"one way to make me feel better mentally is to at least 'zero
cost' it, i.e. selling enough gains to cover the cost of the stocks, as the very first step"*, then
the price against its forward limit.

| Step | When | Sell |
|---|---|---|
| 1. Cost back | the holding is worth **50%** more than it cost in pounds (Leo, 10 Dec: *"+50% on what I paid"*) | enough whole shares to get back what the holding cost |
| 2. Half | its price is **50%** above its reference, where the reference is the forward limit | half of the shares left |
| 3. The rest | its price is **100%** above its reference | everything left |

- **The reference** is the forward limit (§6.7), or the average price paid where that is higher.
  MWA was bought on §6.1 at $23.48 while its no-growth limit was $8.83: measured from the limit
  alone, every step would fire at once and sell the holding at a 2% gain, which is a price, not a
  thesis playing out. A holding with no forward limit has step 1 and its falsifier.
- **Step 2 needs the limit to be the reference.** Where the price paid is the reference, +50% on it
  is step 1's moment, so selling half of the rest too would take five sixths of the holding at once;
  the rest waits for step 3 instead. Step 1 is in pounds, so a currency move counts as the cost
  does; steps 2 and 3 are on the price.
- **Whole shares, rounded down** (§4.2a). A step that rounds to no shares is skipped, so a single
  share is held until step 3 (Leo, 10 Dec). Steps due on the same day are one sale.
- **Each step fires once.** The holding's pot sales say which comes next: none, step 1; one, step 2
  where the reference is the forward limit, else step 3; two or more, step 3. A
  falsifier's sale ends the holding; a §4 trim, rare at the pot's size, would count as a step, and
  the Review says which step comes next when one happens.
- **The Scan works it out** every run (`5.1 sell step` in `signals.json`, with the step, the
  shares and why), and the Review issues it as a `played-out` verdict, which emails Leo. He
  records the sale in the Tradelog's `Pot` column like any pot trade.
- A tripped falsifier still sells everything, at any time.

---

## 6. Signals — what wakes the agent

One vocabulary, settled 28 Aug 2026. The **Scan** is the lane; a **signal** is what it emits;
`signals.js`, `signals.json` and `npm run signals` are the code. These had drifted into three
names for one mechanism — "triggers" here, "Scan" in [pot-design.md](pot-design.md), "signals" in
the code — which was confusing enough to have to be asked about.

Not everything the Scan emits is a signal, and the differences matter:

| | What it is |
|---|---|
| **signal** | something worth a look. Wakes an agent; decides nothing |
| **instruction** | a standing order (§11) firing. No agent in the loop at all |
| **annotation** | `oneOff`, `epsStale` — a qualification riding on a signal, not one itself |
| **quiet** | a rule that ran and found nothing. Not the same as one that could not run |

This is the timeliness you asked for. Each is a cheap check over data CI already has. Tick the ones
you want; they become the signal scan.

**Q 6.1** Valuation `[auto]` — a name trades near the cheap end of *its own* history.

> Now computable for 60 tickers: `peBands` holds every fiscal year's cheapest, dearest and average
> multiple. **Suggested: fire when the current multiple is within 15% of the ticker's lowest band
> low.** This is the signal your last two weeks of work accidentally built.

**A (threshold)** — fire when the current multiple is within 15% of the ticker's lowest band

⚠ **Revised 29 Aug 2026, on Leo's objection.** A minimum reaching back a decade is precise and
unusable: Apple's cheapest week was 8.9× in April 2013 — true, and about a company selling into a
market that no longer exists. A floor nobody expects to see again cannot say whether today is cheap.

**A (revised)** — **the cheapest 10% of its own five-year distribution.** Two changes, both his:

- **Five years, not all time.** Long enough to hold a cycle, short enough that the business is
  recognisable. **3y, 10y and all-time are still computed and kept** in `peHistory` as reference —
  the long view is the right context for *"has this ever been hated?"*, just the wrong yardstick
  for *"should I buy it this week"*.
- **A percentile, not a distance to the minimum.** A minimum is one observation, often one panicked
  week; a percentile uses every week in the window. NVDA at the **0th percentile** — cheaper than
  any week in five years — says more than a trough from 2011. AAPL at the **87th** says it is dear
  by its own recent standards, which an all-time low of 8.9× actively hides.

The minimum still travels with the signal, because *how cheap it has actually got* is worth knowing
once the better question has been asked. It is context now, not the trigger.

⚠ **Revised 14 Sep 2026 (D71), on Leo's instruction: not on the P/E alone.** The AZN.L proposal
leaned on a 2.2nd-percentile reported P/E, and the review showed why that was weaker than it looked:
Alexion acquisition accounting had crushed AZN's older reported earnings ($2.12 reported against
$6.66 Core in 2022), so its historical multiples were inflated and today's looked cheap by
comparison. The earnings figure had changed, not only the price.

**A (revised)** — the same percentile on **two** multiples: P/E, and **price over operating cash
flow per share**, built the same point-in-time way from annual cash flow. Amortisation and
impairments are not cash, so the second does not move for that reason.

- **Fires when either** is in the cheapest 10%, and the signal says which: `cheapOn` is
  `earnings`, `cash` or `both`. A name can be dear on a P/E depressed by non-cash charges and
  still cheap on the cash it produces.
- **`denominatorDrift`** when the P/E is in the cheapest decile but P/OCF sits above the 40th
  percentile. Flagged, never suppressed, exactly as `oneOff` is.
- Cash flow has its own noise — working capital swings, as AZN's H1 2026 showed — so neither
  multiple overrules the other. **Both cheap** is the strongest reading.

**Q 6.2** Drawdown `[auto]` — a watchlist or held name falls hard, fast.

> **Suggested: −15% in 7 days, or −25% in 30.** Both columns already exist in the table.

**A** — −15% in 7 days, or −25% in 30

**Q 6.3** Results `[auto]` — a pot holding reports.

> The calendar already knows: `earnings.json` plus the HKEXnews filings. **Suggested: fire the day
> after results for anything the pot holds** — that is when a thesis is confirmed or broken, and
> it is the highest-value moment to look.

**A** — fire the day after results for anything the pot holds

**Q 6.4** Dry powder `[auto]` — cash has piled up with nothing done.

> **Suggested: fire at £750 uninvested, and again every £250 after.** A nudge, not an order —
> "hold" remains a valid answer under 4.4.

**A** — fire at £750 uninvested, and again every £250 after.

**Q 6.5** Review due `[auto]` — a thesis has reached its own review date.

> Every proposal names one. This is the signal that closes the feedback loop; without it the pot
> is a pick generator.

**A** — Every week.

⚠ **Follow-up.** Reading this two ways. The question was *"should a thesis reaching its own review
date wake the agent?"* — a yes/no. "Every week" sounds instead like **review everything weekly**,
regardless of the dates proposals set for themselves. That is a different and stronger rule, and it
changes §8.4: if everything is reviewed weekly anyway, a per-proposal review date is decoration.
It also moves the Review lane from monthly to weekly, which is four times the sessions. Which did
you mean — fire on the date each thesis names, or sweep them all every week?

Sweep them all every week.

⚠ **Cadence as built (8 Sep 2026).** The Review lane runs **every 2 days**, not weekly — see
`pot/run-daily.ps1`, `Lane-Due 'pot/reviews' 2`. More often than the answer above, so the weekly
floor holds; the number moved because lane frequency became a budget decision when a cycle on
gpt-6-astra started costing four times what it did on gpt-5.6-sol (D30). Three stale statements
were reconciled at the same time: this table said monthly in §0, this answer said weekly, and the
runner's own comment said fortnightly while its gate said two days. **The gate is authoritative** —
it is the thing that actually runs.

**Q 6.6** Anything else that should wake it?

> Candidates: a holding's dividend cut, a 52-week high, an insider/buyback disclosure, a currency
> move past some level. Each costs a few lines *if* the data is already local — anything needing a
> new feed is a bigger job.

**A** — Ground breaking news e.g. another tariff war declared by Trump.

⚠ **Follow-up.** This one cannot be `[auto]` — there is no local data that knows a tariff war was
declared, so no deterministic check can detect it. It belongs to the **Sweep** lane, which reads
the world. Two honest options: leave it to the weekly Sweep and accept up to seven days' latency,
or add a cheap proxy the Scan *can* see — `^VIX` jumping, or an index gapping — which catches the
market's reaction rather than the news itself. The proxy is usually same-day; the Sweep explains
what happened. Which do you want, or both?

Both.

### 6.7 What the price assumes `[auto]`, an annotation (6 Dec 2026, D134)

§6.1 asks whether a name is cheap against its own past. That cannot see a re-rating: a thesis is a
bet that the future will not look like the past, and its winners leave their cheapest decile just as
the evidence arrives. This asks the other question, **what today's price assumes about the future**,
and sets it against what the filings show. The price bot computes it for every held and watched
name on every refresh (`forward.js`, written to `forward.json`), and the Scan carries each name's
reading onto its §6.1 hit as `forward`.

| Setting | Value |
|---|---|
| Discount rate, r | the US 10-year yield plus 5 points for a company that reports in dollars (10.02% on 4 Dec 2026); a fixed 10% for other reporting currencies until their yields are fetched. A yield more than **5 days** old gives a dollar reporter no reading at all, and says why |
| Forecast | a **ten-year fade**: growth starts from the credited rate and steps down by equal amounts each year to **3%** in year ten, then 3% a year forever: about the 2% inflation target of the Fed, the BoE and the ECB, plus 1% real growth. Fixed here, never chosen per proposal. A fade, not one rate held (Leo, 13 Dec 2026, D144): in our own US filers, per-share growth of 9.9% to 25% a year over five years went on to a median of 10% to 23% over the next five, so fast growth lasted but slowed. Over its first five years the fade credits about 0.7 of the filed rate plus 0.9 points, erring low because those filers are survivors. Before it: five years at one rate (D137), ten at one rate (D134). Leo kept 3% on 13 Dec, for now (pot-design.md, O17) |
| Evidence | filed growth per share over **five fiscal years** where the filings reach, else four, else three, with revenue over the same span, and the reading says which (D138): the lower of the base's own growth and revenue's, since cash or earnings outgrowing sales is margins widening, which runs out. Each year is divided by its own share count, so issuing shares counts against growth. A US filer's years before Yahoo's four come from its SEC filings, each of share count, revenue and income only where it agrees with Yahoo on every year both carry. Company guidance is weighed by the Deep dive, not computed |
| Credit | the starting growth credited to a limit is capped at **25%** a year (D144), so a hot streak cannot decide the answer: NVDA's 204% a year over three filed years once put its limit at $3.2m a share. The uncapped figure is shown beside it. Decline is credited in full, and fades back the same way. Until 13 Dec the cap was r, which priced every name growing faster than r at the same 20 times its base, so its evidence stopped counting |

Each name's lens comes from `valuation-lenses.json`: by symbol, then by fund type, then by Yahoo
industry. A lens that is judgement only hands over to its `check` lens where that one has arithmetic.

**Two gaps are flagged, never filled (13 Dec 2026, D141).** A name no list covers has no reading at
all; the price bot lists it in `forward.json` `noLens` and the Scan in `signals.json` `lenses.none`.
A no-growth lens (`epv_midcycle`) taken from the industry label, on a company whose sales per share
rose in at least three of every four filed years over four or more, carries `lensDoubt`: the test
MWA failed (9 of 10). Both show under "Needs you". On a flagged name the Deep dive says in P5 which
lens it used and whether it fits, and the second reader may challenge it; neither changes the
ceiling. Leo settles a lens with a `bySymbol` row, and a lens set there is not flagged again.

**Stock pay is a cost (10 Dec 2026, D135).** Free cash flow adds stock-based pay back as if it cost
nothing, and it is the largest cost of the software names a thesis points at (PANW, FY2026: $5.36 a
share of free cash flow, $3.05 after stock pay). The cash base takes it off in the base year and in
every evidence year, so the base and its growth are one figure. Where stock pay is not on file for
both the base year and the year three before it, the base is plain free cash flow and `base.on` says
so. Yahoo carries no stock pay for 124 of the 216 names it supplies, mostly outside the US, where it
is often small. A plain reading is the more generous one, so read its limit as an upper bound.

| Lens | What the price assumes | Evidence | Forward limit |
|---|---|---|---|
| `reverse_dcf`, `pe_growth` | starting growth per share a year, faded to 3% over ten years, on **two bases**: free cash flow less stock-based pay, per share (the latest filed year), and recurring EPS (trailing: research, then own, then Yahoo's normalized, as §6.1's one-off check reads it) | per-share growth of that base's own figure (free cash flow less stock pay; normalized income) and of revenue | the price at the evidenced growth, on whichever base gives the **higher** limit, saying which, as §8.1's ceiling is the higher of its two. `pe_growth` adds the P/E per point of earnings growth beside it |
| `epv_midcycle` | the share of the price paying for growth: 1 − (mean filed EPS ÷ r) ÷ price | revenue per share growth | mean filed EPS ÷ r. Net cash is not added: debt is not fetched |
| `pb_roe` | return on equity of 3% + P/B × (r − 3%) | filed return on equity, the mean of three years (income to common over year-end equity) | book × (ROE − 3%) ÷ (r − 3%) |
| `yield_growth` | payout growth of (r − yield) ÷ (1 + yield) a year | dividends paid per share over the latest twelve months against the same twelve months three years before | the latest twelve months' dividends × (1 + g) ÷ (r − g) |
| `sum_of_parts`, `peers` and the fund lenses | judgement, in the Deep dive | — | — |

**How to read it.** `vsLimit` is the price against the limit. Above it, the price assumes more than
the filings show; below it, less. On a §6.1 hit, a price above its forward limit is annotated
`valueTrap`: cheap against its own history, yet still assuming more than the evidence. **Flagged,
never suppressed**, exactly as `oneOff` and `denominatorDrift` are.

**What it decides (D136).** The thesis-led route (§6.8): who is eligible and the order's ceiling.
The sell steps (§5.1a): their reference. On a §6.1 hit it is still an annotation, and a
cheapness-route proposal's limit stays §8.1's ceiling. A Deep dive may cite a reading in P5 or P6
as evidence, with its base, its rate and its date, and should say where the base year is not normal
for the company: each reading carries the base's mean over the evidence years beside it.

**Known limits.** One filed year is the cash base. Stock pay comes off it only where it is on file
(above). Yahoo's normalized earnings can still carry a one-off, and a recurring EPS taken from the
company's own adjusted figure usually leaves stock pay out. A bank's book can include its
preference or AT1 capital. Four or five filed years may not span a cycle. Five filed years reached
34 US names on 10 Dec 2026; the rest read four or three until their own history grows a year at a
time or a source for their market is built (pot-design.md, O14). A longer span counts a recent fall
for less: TSLA and UNH both shrank from 2022 to 2025, and from 2020 both read as growing or nearly
flat, so their limits rose. Over five years the earnings side reads reported EPS, since normalized
income reaches back only four.

### 6.8 The thesis-led route `[agent]` (10 Dec 2026, D136)

§6.1 admits only a name in the cheapest tenth of its own five years, and a thesis's winners leave
that tenth just as the evidence arrives: PANW and SAIL joined the watchlist for T3 on 12 Sep and
rose 25% and 32% by 4 Dec while every ranking excluded them (pot-design.md, O8). This is the second
way in. The evidence test sits in the price: the forward limit is built from filed growth, so the
route buys when the filings have caught up with a thesis, not on the headline.

| Part | Rule |
|---|---|
| Eligible | a name tagged with a thesis in `watchlist.json` (`"theses": ["T3"]`), that thesis not `broken` in the newest Review, and the price at or under its forward limit (§6.7). The Scan lists each as `6.8 thesis-led` |
| Tags | a tag means the thesis is a **tailwind** for the name; one it hurts is never tagged. The Sweep tags a name it adds because a thesis points at it, and may tag one already listed, saying why. Leo may tag by hand |
| The thesis check | each thesis in `pot/theses.md` names what would break it. The Review grades each `standing` or `broken` every run, from any dated public source. **Nothing has to confirm a thesis first** (Leo, 10 Dec): it may be his own view, and a filing that confirms it arrives too late to act on |
| Ceiling | the forward limit, copied from `signals.json` onto P1's `**Ceiling:**` line; above it the proposal ends, as §8.1's does |
| Size | **half** the allocation §4 would give. Thesis-led holdings together at most **30%** of contributed capital, at cost; this cap binds strictly, §4.2a's one share included |
| P1 | a `**Route:** thesis-led (T3)` line |
| P2 | states the growth the price assumes and the growth the filings show, on the base that sets the limit |
| Falsifier | P3's break includes the filed growth falling below what the price assumed when written, or the thesis turning `broken` |
| Selling | §5.1a, as every holding |
| Scoring | the paper record and the second reader's calls are split by route, so the two can be compared |

---

## 7. Guardrails

**Q 7.1** Maximum buys per quarter? `[auto]`

> **Suggested: 2.** Event-driven means more chances to act, and acting is not the same as
> deciding. A hard cap forces the agent to rank rather than accumulate.

**A** — No limit.

**Q 7.2** Must every proposal be checked against local data before you execute? `[auto]`

> **Suggested: yes, and this is the guard I would least want to give up.** Any name the agent
> proposes gets added to `watchlist.json`; the next CI run fetches its real fundamentals from
> Yahoo within the hour. If the agent's stated P/E, yield or growth disagrees with what comes
> back, the proposal is void. You own an independent fact-checker — use it.

**A** — Yes.

**Q 7.2a** What happens when the earnings base itself cannot be certified? `[auto]`

> §7.2 makes the local fact-check mandatory and the brief says a disagreement must be **disclosed**
> — *"say which you are using and why"* — not that it stops the proposal. But the 8 September run
> held all cash with roughly seven of thirteen ranked names blocked on unreconciled earnings, and
> that was the agent's own judgement rather than any rule. The risk is that it hardens into custom:
> the percentile is computed across ~200 weekly bars, so a single hand-derived adjustment can never
> certify it, and non-US names have no EDGAR at all. A standing "unverified ⇒ no order" would look
> principled while quietly guaranteeing the pot never buys anything.

**A** — **A base you cannot certify is a disclosure and a smaller position, never a veto.** The
proposal may proceed. It must say which basis it is quoting (reported, vendor `norm`, or the repo's
own adjusted one), how many years carry cited adjustments, and what the multiple is on each where
they differ. Where the uncertainty is material, it takes **half the allocation** — the same
mechanic as `brief-deepdive.md` Rule 4, which sizes down for an unfalsifiable risk rather than
refusing it.

Declining to buy stays perfectly legitimate. It has to be argued on the **business** — the thesis,
the dominant risk, the price — and *"the data is incomplete"* is not that argument, because the data
will always be incomplete somewhere.

---

**Q 7.3** May the agent act on anything it cannot show you a source for? `[agent]`

> **Suggested: no.** Every figure in a proposal carries a link or a local file reference. This is
> the same rule the rest of the repo already lives by: a number that is not trustworthy is worse
> than no number.

**A** — No.

---

## 8. What a proposal must contain

The contract. An instruction missing any of these is not executable.

> **Suggested — and 3, 4 and 5 are the ones that make this worth doing at all:**
>
> 1. **Order** — ticker, exchange, buy/sell, amount in £, order type.
> 2. **Thesis** — three sentences. Why this, why now, what the market is missing.
> 3. **Falsifier** — what specific, observable thing would prove this wrong. Not "the price falls".
>    Something like "FY27 gross margin below 40%" or "the Q3 order book shrinks again".
> 4. **Review date** — when to look, regardless of price.
> 5. **The numbers as of today** — price, multiple, whatever the thesis rests on, each sourced. So
>    that in two years you can tell what was known from what was hindsight.
> 6. **The case against** — the strongest argument for not buying, stated by the agent itself.

**A (add/remove)**

1. **Order** — ticker, exchange, buy/sell, amount in £, order type.
2. **Thesis** — five labelled parts, about 150 to 250 words: **the business** (what it sells, to
   whom, how it earns), **the engine** (margin, its consistency, growth), **why now**, **what the
   market is missing**, and **what has to happen**. *Leo, 30 Oct 2026: it was three sentences, which
   left too little room to explain the business; the separate "What it does" line is now the
   first part (D103).*
3. **Falsifier** — what specific, observable thing would prove this wrong. Not "the price falls".
   Something like "FY27 gross margin below 40%" or "the Q3 order book shrinks again".
4. **Review date** — when to look, regardless of price.
5. **The numbers as of today** — price, multiple, whatever the thesis rests on, each sourced. So
   that in two years you can tell what was known from what was hindsight.
6. **The case against** — the strongest argument for not buying, stated by the agent itself.

⚠ **Added 14 Nov 2026 (D124), on Leo's decision: a buy's limit is its ceiling.** A limit at the
day's close let a name that still passed §6.1 slip out of reach on a 5% rise: EUZ.DE, HLN.L and
BN.PA's proposals all ended that way, and none came back. Leo asked whether the proposal could give
the highest price worth paying, then for the data and then for the optimum.

**A** — the order's limit is the **highest price at which the name is still in the cheapest 10% of
its own five years on P/E or P/OCF**, the higher of the two, since §6.1 passes on either. It fills
at the market whenever the market is below it, and the proposal ends when the price passes it.

- **The replay behind it.** The screen was rerun point-in-time over the weekly history of every
  tracked name, with a proposal in each week a name sat in its cheapest 10% and two weeks to fill,
  scored against its home index. A limit at the close filled 58%; a ceiling at the decile's edge
  91%, paying a median 0.2% under the proposal's close, and the fills it added did as well or
  better in every version. Ceilings above the 10th scored the same within noise, so the edge of the
  screen itself was chosen: it pays least of them, and an order stands exactly as long as the name
  passes the filter that admitted it.
- **Caveats, stated then.** Today's names chosen with hindsight, mostly 2023 to 2026, prices
  without dividends, weekly closes.

**A thesis-led buy's ceiling is its forward limit (§6.8, D136)**, for the same reason: the order
stands while the name passes the test that admitted it, and ends when the price leaves it.

---

## 9. Scoring

**Q 9.1** The comparison, over the pot's own window — three ways, not two: `[auto]`

> **Pot TWR · your main book's TWR · a passive index.** Two is a trap: if the pot beats you but
> both lose to VWRP, that is the finding, and you would want to know it. Time-weighted, because
> monthly contributions make money-weighted returns meaningless here.

**A (which index)** — Pot TWR · your main book's TWR · S&P 500.

**Q 9.2** Beyond return, what is worth counting? `[agent]`

> **Suggested: thesis outcomes.** How many falsifiers tripped, and did you act when they did. Over
> a dozen decisions this is far more informative than the return, and it is the number that tells
> you whether the *process* is worth importing into the main book.

**A** — How much thinking the agent did.

⚠ **Follow-up.** Needs one more turn of the screw before it can be counted. "How much thinking"
could mean session length or tokens spent — cheap to record, but it measures effort, not judgement,
and an agent can burn tokens going nowhere. The version worth having is probably **how good the
case-against was**: did the agent name the risk that actually materialised? That is scoreable at
review time, in hindsight, against the falsifier it wrote. Which did you mean?

the judgement is also measured by return

**Q 9.3** When do you call the experiment, and on what basis? `[agent]`

> **Suggested: review at 24 months, no earlier.** Deciding at 12 is reading noise. Worth writing
> down now, while nothing is at stake, what would make you stop — otherwise a bad run becomes
> "give it more time" and a good one becomes proof.

**A** — Review at 24 months.

---

## 10. Decisions outside the questionnaire

Three things the plan depends on that are not rules:

- **Broker.** Suggested **T212**: commission-free, fractional, and it holds only 7 of your 335
  trades, so it is nearly a clean slate to isolate. On IBKR, £400 tickets lose ~1% round-trip to
  commission and FX — enough to swamp the result.
- **Wrapper.** If ISA allowance remains, run the pot inside it. The experiment then generates no
  CGT admin at all, which is the thread you parked earlier.
- **Contamination.** You will read a thesis and act on it in the main book. That is fine, probably
  good — but note it when it happens, or "parallel" quietly stops being true.

**A** — No broker constraint as I'm executing.

**Update, 8 Sep 2026 — the broker is now decided, by venue.** §10's "no constraint" stood while
nothing costed anything; it stopped being free the moment a proposal had to quote a fee. **Trading
212 wherever it lists the name; IBKR for anything it cannot trade** — Hong Kong, Japan and most
non-US lines, `1211.HK` being the case that forced it.

It is an availability split, not a preference. On pot-sized tickets T212 is far cheaper — **0.15%
at any size** against IBKR's **1.21% on £62.50** and **0.62% on £125**, because $1 commission and a
$2 minimum conversion do not scale down. The crossover is about **£617 per ticket**, which at
£250/month the pot will not reach for years. Leo's reservations are recorded and accepted: T212
matches orders slowly, which costs missed fills rather than bad prices — tolerable for theses
reviewed months out, and it would not be in the main book.

⚠ **Two consequences.** IBKR's **non-US** schedules are not known to this repo and must be sourced
per venue, not assumed — only the US figures came from Leo. And a per-order minimum of even £1.75
is 2.8% of a £62.50 half-allocation against §4.1's 2% ceiling, so **a §7.2a half-size can fail the
cost gate where a full size passes** — the one case where sizing down makes a name unbuyable.

⚠ **Follow-up.** Fine, but it settles an open question elsewhere by ruling one option out. The pot's
trades were going to be identified *either* by a dedicated broker account *or* by an explicit tag.
With no broker constraint, a trade on IB could belong to either pot, so **the Tradelog needs a new
column** — call it `Pot`, blank for the human book. Without it the two cannot be told apart, and
D4 (tracking the pot separately) has nothing to stand on.

Yes no problem I will create that.

ISA qualified shares prefered of course, but not necessarily.

---

## 11. Standing orders

Hard rules that fire with **no LLM judgement at all**. The Scan detects the condition and emits an
*instruction*, not a candidate — a rule already decided gains nothing from being argued with.

Different from a §6 signal, which only wakes the agent to go and think.

### 11.1 VIX ≥ 40 → buy the S&P 500

> **The rule as stated:** when `^VIX` closes at or above 40, buy the S&P 500.

Backtested before writing it down — full detail and caveats in
[pot-design.md](pot-design.md) §6. In short: `^VIX` has closed ≥ 40 on **208 days since 1990**, but
**Q 125** of those were 2008 alone . Fired per qualifying day, this rule would have emptied the pot
inside a single drawdown. With a re-arm it becomes 10 fires in 37 years — one every 3.7 years,
8 of them higher a year later, median +25%.

So the threshold is not the rule. These five parameters are the rule, and none is answered yet:

**Q 11.1.a** Re-arm. After firing, what has to happen before it may fire again?

⚠ **Follow-up.** Taken as answered, but the three answers here combine into something bigger than
any of them says on its own, and it is worth seeing before it is coded.

No re-arm **+** "no limits" on size **+** "alert me to decide if I should put more into the pot"
means: the first close at 40 spends every pound the pot has, and then **every subsequent day above
40 asks you for more money.** Run against 2008 that is one purchase followed by **124 consecutive
prompts** to add cash, spread over six months, while the S&P fell a further 21% from the first buy.
2020 gives 32 prompts, 2025 gives 3.

That may be exactly what you want — averaging into a crash is a real strategy, and you did say you
seldom sell. But it turns a £250/month experiment into an open-ended call on your savings, decided
125 times under pressure. If that is the intent, say so and it stands. If not, the usual fixes are
a cap on total VIX-triggered spend per episode, a modest re-arm (one close below 30 lets it fire a
few times per episode rather than daily), or rate-limiting the *alert* to weekly while VIX stays
above 40 — which keeps the behaviour and drops 125 prompts to 26.

**A** — *unanswered*

> **Suggested: ten consecutive closes below 25.** That is the definition the backtest used, and it
> is what turns 208 firing days into 10.

**A** — Nothing.

**Q 11.1.b** Size. How much does it buy?

> All available pot cash? A fixed £? A fraction? Note the interaction: at one fire every 3.7 years,
> whatever is not spent here waits years for another chance.

**A** — No limits.

**Q 11.1.c** Instrument. Which S&P 500 line?

> You hold **VOO** (USD) and **VUSA.L** (GBP). §10 says no broker constraint, so this is a free
> choice — but it must be *one* named ticker, or the instruction is not executable.

**A** — VUAG.

**Q 11.1.d** No cash. If the pot holds nothing when it fires — skip, or queue until the next £250?

> A queued order can arrive weeks after the panic it was meant to buy. Skipping is honest; queueing
> is optimistic. Either is fine, but the file has to say which.

**A** — Alert me to let me decide if I should put more into the pot.

**Q 11.1.e** Precedence. Does it override §4?

> §4.2 caps a position at 50% of the pot. A VIX buy with all available cash will breach that early
> on. **Suggested: yes, standing orders outrank position limits** — otherwise the rule quietly
> stops working in exactly the conditions it exists for.

**A** — Yes.

### 11.2 Others

**A (add any)** — *unanswered*
