# Theses — Leo's standing views about the world

Directional priors the lanes carry into their reading. Not rules, not signals, not orders: a thesis
changes what you go looking for and what you weigh, never what you must conclude.

Read by three lanes:

- **Sweep**, as a bias in *What to bias towards, and against*. The pay-off is second-order — not
  the obvious name the thesis points at, which is already priced, but who gets cheaper inputs and
  whose pricing power goes. It also **tags** a name a thesis is a tailwind for (below).
- **Review**, which grades each thesis `standing` or `broken` against its **Would break it** line,
  every run (D136).
- **Deep dive**, as a standing list of where to look under Rule 3, which already sends
  `competitive` and `secular` risks outside the company's own filings, and for the thesis-led route.

**Not** read by the Scan. `signals.json` holds machine-checkable state; a thesis is interpretation,
and A8 keeps those apart. The Scan reads only the tags in `watchlist.json`.

A thesis is a prior, not a conclusion. It earns a mention in the output only where it actually
bears on the name — a candidate that touches no thesis here is not worse for it, and no thesis is
on its own an argument for buying anything.

**The thesis-led route (strategy.md §6.8, D136).** A name tagged in `watchlist.json` with
`"theses": ["T3"]` may be bought on the thesis while that thesis is not `broken`, if its price is at
or under its forward limit, which is built from filed growth. A tag means the thesis is a
**tailwind** for the name; a name it hurts is never tagged. Nothing has to confirm a thesis before
the route may use it (Leo, 10 Dec): it may be his own view, and a filing that confirms it comes too
late to act on. What a thesis must carry instead is what would break it.

> **Two guards were designed and parked** (7 Sep 2026), by Leo, deliberately, while the shape is
> tested: a required dated falsifier on every thesis with the Review lane checking it, and a
> requirement that the Sweep name what each thesis argues *against*, including inside Leo's own
> book. **The first is now built, lightly (D136):** each thesis has a **Would break it** line, from
> any dated public source, undated, which the Review checks. `brief-deepdive.md` Rule 4 is
> unaffected and still bites on its own: a dominant risk whose earliest observable is undated or
> more than two quarters out halves the order, whatever a thesis says about it.

---

## T1 — Chinese open-weight models reach rough parity with US frontier models at a fraction of the price

More capable open-weight releases out of China, arriving faster and cheaper, good enough for the
majority of production work rather than only for benchmarks.

**Implies**

- *Tailwind* — companies whose AI cost is inference rather than research: application-layer
  software that can swap the model underneath, and buyers of AI rather than sellers of it. Also
  non-US clouds, and anyone serving markets where a US frontier API is expensive or unavailable.
- *Headwind* — pricing power in frontier models, and the premium seats sold on top of them. What
  this thesis attacks is the **margin** assumption, not the demand assumption. Both can be right at
  once: inference volume grows and the price per unit collapses.

**Where it already touches Leo** — the book is ~66% US with megacap tech in the four largest
positions, so this is a headwind to what he already owns before it is an opportunity anywhere else.

**Would break it** — the gap between the best open-weight Chinese model and the best US frontier
model widens for two quarters running on the public leaderboards; or the Chinese labs stop releasing
open weights. (Approved by Leo, 10 Dec 2026.)

**Confidence** — medium. This is Leo's own view and not the consensus one; treat it as a place to
look, not as settled.

---

## T2 — AI agents compress the value of seat-priced workflow software

The work a seat is sold to do — bookkeeping, filing, ticket triage, reconciliation — is the kind an
agent does end-to-end. The category does not have to disappear for this to bite: it is enough that
the buyer needs fewer seats, or pays for an outcome instead of a seat.

**Implies**

- *Headwind* — software priced per seat where the seat maps to a task rather than to a judgement.
  Watch the **pricing model** rather than the product: revenue growth that comes from price and
  mix while unit or customer counts flatten is this thesis arriving early.
- *Tailwind* — the same shift pays whoever sells the outcome, and whoever was never charging by
  the seat in the first place.

**Where to look** — this is the point of the entry, and Rule 3 asks for exactly this:

- a regulator's or a substitute's own adoption figures, published on their own cadence (the IRS
  publishes Direct File take-up annually)
- disclosed customer or unit counts set against price-driven revenue growth, from the company's
  own filing — Intuit's FY2026 release has US TurboTax units **down 2%** with QuickBooks growth
  coming partly from price and mix
- the wording of the 10-K risk factors from one year to the next
- any move in the category from seat pricing to usage or outcome pricing

**Relationship to [T1](#t1--chinese-open-weight-models-reach-rough-parity-with-us-frontier-models-at-a-fraction-of-the-price)** — siblings, not duplicates. T1 attacks the margin of whoever sells the
model; T2 attacks the margin of whoever sells the application on top. Cheap open weights are one
mechanism by which T2 arrives, so evidence for T1 raises the prior on T2, but each has its own
victims and they can be right independently.

**Would break it** — seat counts at the large seat-priced vendors keep growing through two years of
agent roll-outs, with no move to usage or outcome pricing. (Approved by Leo, 10 Dec 2026.)

**Confidence** — medium, and specifically *not* a verdict on any name. This thesis is a place to
look, not a conclusion to reach: a company can be inside it and still win, and a proposal that
engages it with dated external figures and concludes the moat holds has done what was asked.

---

## T3 — AI agents create a control layer, and regulation makes it compulsory

Every agent is a new non-human identity with credentials, data access and the power to act. Someone
must inventory them, grant and revoke permissions, log what they did and name an accountable human.
That need exists from security risk alone; regulation (EU AI Act obligations phasing in from August
2026, sector regulators in finance and health) turns it from good practice into a line item that
cannot be cut.

**Implies**

- *Tailwind* — identity and permissions for non-human actors, cross-vendor AI governance and audit
  trails, runtime security for models and agents, and independent assurance where a third party is
  actually mandated. Model-neutral positions benefit from T1: the more models a firm runs, the more
  it needs one place to govern them.
- *Headwind* — compliance *advice* priced by the hour (an agent can read a regulation), and point
  tools a platform can bundle for free.

**Mandated is narrower than it sounds.** Under the AI Act most Annex III high-risk systems are
self-assessed under internal control; a notified body is required mainly for biometrics and for
products already covered by sector regulation. Treat "compliance demand" for testing and
certification firms as optionality until a filing shows it, not as the thesis arriving.

**Where it already touches Leo** — NOW is held, and sits inside both
[T2](#t2--ai-agents-compress-the-value-of-seat-priced-workflow-software) (seat-priced ticket triage)
and T3 (AI Control Tower). A proposal on NOW must weigh both, not pick the one it prefers.

**Where to look**

- AI-specific ARR or product revenue disclosed separately in the filing, not in a press release
- non-human identity counts, where a vendor discloses them
- EU notified-body designations under the AI Act (NANDO database), the first enforcement actions,
  and whether the high-risk deadlines have been postponed
- whether assurance revenue at testing and certification firms is reported at all; while it is not
  separately disclosed it is immaterial, whatever the launch release says
- which earnings basis a quoted multiple is on — the source that suggested this thesis put NOW at
  ~29x forward against 82.8x trailing reported in `prices.json`, a gap no single year of growth
  closes

**Relationship to T1 and T2** — T1 and T2 say who loses margin as agents spread; T3 says who is paid
to keep them under control. A name can be hurt by T2 and helped by T3 at the same time.

**Would break it** — the large platforms give agent identity and governance away inside what
customers already pay for, so no independent vendor reports revenue from it. A slipping regulatory
deadline does not break it: the security case stands without regulation. (Approved by Leo, 10 Dec
2026.)

**Confidence** — medium on the need, low on regulation as the driver. The regulatory calendar is
contested and may slip; the security case does not depend on it.

---

## T4 — Cheap intelligence becomes a personal agent for everyone, and the prize is the customer, not the model

Leo's view, 13 Dec 2026. The cost of serving a model keeps falling until a free or very cheap tier
pays for itself without subsidy. Once it does, the model stops being where firms compete. Chat
becomes free; what people come to pay for is a **personal agent** that acts for them: it shops,
books, plans and remembers. The contest moves to distribution, integration, trust and memory, and
the rails an agent needs to act.

**Implies**

- *Tailwind* — whoever already owns the customer and can put an agent in front of them: the device
  and its default assistant, the apps people open every day, the personal data an agent works with
  (mail, calendar, photos, purchases), and the rails to act (payments, and a retailer's permission
  to buy). Strongest where the company does **not** pay for the frontier model: renting a cheap
  model is the cleanest version of this thesis. Chips **in the device** gain, because a model run
  on the phone is paid for by its buyer; an edge in data-centre chips matters less once serving is
  cheap for everyone.
- *Headwind* — intermediaries an agent goes around: sites and apps paid for being where a person
  searches and compares, and app-store fees on apps an agent no longer opens. And the build-out,
  wherever it is priced as if intelligence stays dear: this thesis says that spend earns less than
  expected, even at a company whose distribution wins.

**Leo's bet on paying** — most users do not pay today, and he bets they will, as streaming users
came to. ChatGPT had about 100 million paying subscribers against 1.2 billion weekly users on 2 Dec
2026, about 8%, up from about 6.6% in February; Spotify converted about 40% of its users in 2025.
The paid tier needs something the free one lacks, and the agent is the candidate: it runs longer,
remembers more and acts. Paying is a marker here, not the break: an agent paid for by ads or
commerce still bears the thesis out.

**Where it already touches Leo** — Apple, Alphabet and Meta are 22% of the book, and Microsoft (8%)
held about 27% of OpenAI after its October 2025 restructuring. Meta launched its personal agent,
Muse, in the US on 8 Sep 2026 and the UK on 23 Nov: free, with $20 and $100 monthly plans, inside
WhatsApp as well as its own app. OpenAI's agent, dots, followed within weeks, for Pro and Business
subscribers first, with ChatGPT Wallet for checkout. Meta is making Leo's bet itself. Its weak
point on this thesis is that it owns no phone: Muse runs on Apple's and Google's, whose owners
decide what an agent may do there.

**Where to look**

- the paying share of the large assistants' users, and whether revenue per payer holds as cheaper
  tiers spread
- Muse and dots users and paid plans, where a filing or results call discloses them (Meta's Q4 2026
  results, late January 2027, are the first)
- who lets agents buy: Amazon blocked Muse in September 2026, and Walmart let it shop Black Friday.
  A retailer that blocks is defending its own traffic; count who opens and who closes
- whether iOS and Android let a third-party agent act across apps, or keep that for their own
  assistant
- capex against operating cash flow, from the filings: Apple 6% (year to Sep 2026), Alphabet 56%
  and Meta 60% (2025), Microsoft 63% (year to Jun 2026), Amazon 94% (2025, warehouses included).
  The thesis says the higher figures earn less than they are priced to
- the price of serving a fixed level of capability, which is the premise

**Relationship to T1 to T3** — T1 is how the premise comes true: cheap open weights force the price
down. T2 is the same agents at work, compressing seat-priced software; T4 is the consumer side. T1
says premium seats lose pricing power, which fits T4 if what people keep paying for is a ~$20 agent
rather than a $200 chat seat. T3 applies to consumer agents too: each one holds credentials and a
payment card.

**Would break it** — the price of serving a fixed level of capability stops falling for a year; or,
through 2027, assistants from companies with no device and no app people already use daily keep
gaining users faster than those built into phones and existing apps. (Approved by Leo, 13 Dec
2026.)

**Confidence** — medium on the premise: the cost of serving has fallen fast and T1's mechanism is
running. Low to medium on who captures it. The paying bet is Leo's own view, against today's 8%.
