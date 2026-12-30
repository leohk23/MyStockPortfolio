# One full cycle of the pot: the book, the Scan, then Review, Sweep and Deep dive. For Task Scheduler.
#
# The order is a dependency, not a preference. The book is derived from the Tradelog so the Scan
# can compute §6.3-§6.5 from it; the Review judges what is already held BEFORE the Sweep goes
# looking for anything new (pot-design §2); the Deep dive reads both lanes and is the only one
# that may produce a buy order (D14). Out of order, each lane gets yesterday’s evidence.
#   ./pot/run-daily.ps1              # the whole cycle, pushing each lane as it finishes
#   ./pot/run-daily.ps1 -NoPush      # same, commits stay local
#
# WHEN this runs is not in this file. The Task Scheduler entry 'MyStockPortfolio pot daily' fires
# it, and pot-design.md §4.2 is the source of truth for the cadence, the reasoning behind each
# slot, and the weekly-allowance arithmetic that caps it. Change the schedule there and in the
# task; do not add timing logic here. Running this by hand costs a real ~5% of the weekly
# allowance and 20-35 minutes, so prefer run-lane.ps1 -NoPush for testing a single lane.
#
# Exit codes: 0 finished, 1 a lane failed, 3 another run already holds the lock,
#             4 not enough allowance to finish - nothing was run and nothing was spent.

param(
    [switch]$NoPush,
    # Threaded to every lane so one cycle never mixes models. See run-lane.ps1 for why it is pinned.
    # Override the per-lane models below for EVERY lane, e.g. -Model gpt-5.6-sol to run a whole
    # cycle cheaply. Empty means each lane uses its own default from .
    [string]$Model = '',
    # Which lanes to run regardless of cadence, e.g. -Force sweep,deepdive. 'all' means every lane.
    #
    # This was a bare switch and that was wrong in a way that cost a cycle. On 10 Sep it was used to
    # get one deep dive, and forced the Review first - a lane not due for two days - which took a
    # quarter of the 5-hour window and left the deep dive to die on the limit at 20:47. Forcing is
    # for "run this lane now"; a switch that means "run everything now" cannot express that.
    [ValidateSet('review', 'sweep', 'deepdive', 'all')]
    [string[]]$Force = @(),
    # Which lanes may move to Claude when the ChatGPT allowance runs out. 'all' (default) moves
    # whatever is needed, most-expensive-first; 'none' skips the cycle instead of using Claude.
    [ValidateSet('all', 'deepdive', 'none')][string]$Failover = 'all',
    # How many lanes one cycle may move onto Claude. Claude has its own five-hour window and no
    # readable usage figure, so this is the only brake on it (D73).
    [int]$MaxClaudeLanes = 1,
    # Put every lane on Claude without asking whether Codex could take it - a measurement run, e.g.
    # -OnClaude -Force all -MaxClaudeLanes 3 to see what a whole cycle costs Claude's window (D80).
    # The cooldown and the -MaxClaudeLanes cap still apply.
    [switch]$OnClaude,
    # Never run the Deep dive in this cycle, even if it is due. The Mon/Wed/Fri 12:45 second run
    # passes it: since D95 the day's one Deep dive is the morning's, drafted and examined by both
    # models, and the second run keeps only its Sweep.
    [switch]$NoDeepDive,
    # Skip a due or forced Sweep when the newest one is younger than this many hours; 0, the default,
    # never skips. The second run passes 3 (D108): on 3 Nov it waited out the cycle ahead of it and
    # then forced a Sweep 46 minutes after that cycle's own, straight into Claude's session limit.
    [int]$SweepGapHours = 0,
    [string]$Repo = 'C:/Users/leohk/MyStockPortfolio'
)

$ErrorActionPreference = 'Continue'
Set-Location $Repo
$log = 'pot/run-log.txt'
function Note($msg) {
    $line = "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss'))  $msg"
    Write-Output $line
    Add-Content -Path $log -Value $line -Encoding utf8
}

# A scheduled run must never collide with one Leo started by hand: two agents writing the same
# proposals directory, and two git processes racing to push, is a mess to unpick afterwards.
#
# Held as a named mutex, and waited for rather than skipped (D100). It was a file, checked then
# written: on 26 Oct 2026 the laptop woke at 22:31 with two slots missed, both tasks caught up in
# the same second, both passed the check before either wrote, and the two cycles ran side by side,
# failing each other's git pull and breaking the scan push. A file cannot be made safe here: even
# created atomically, clearing a dead run's file lets a second waiter delete the first's fresh one
# (three test processes all got it). Windows hands a mutex to exactly one process and frees it when
# that process dies, so there is no stale lock to clear. The other run waits for the holder to
# finish (a cycle takes 20-60 minutes) and then runs, so a missed second-run Sweep is not lost to
# the daily catch-up; after 90 minutes it gives up.
#
# pot/.daily-lock is still written, by the holder only: publish-on-change.js reads it to stay out
# of a running cycle (D92). Whatever is in it when the mutex is acquired is a dead run's.
$lock = Join-Path $Repo 'pot/.daily-lock'
$cycleMutex = New-Object System.Threading.Mutex($false, 'Global\MyStockPortfolio-pot-cycle')
function Get-CycleMutex([int]$ms) {
    try { return $cycleMutex.WaitOne($ms) }
    catch [System.Threading.AbandonedMutexException] { return $true }   # its holder died; it is ours now
}
if (-not (Get-CycleMutex 0)) {
    $held = Get-Content $lock -ErrorAction SilentlyContinue | Select-Object -First 1
    Note "another run is in progress ($held) - waiting for it to finish"
    if (-not (Get-CycleMutex (90 * 60 * 1000))) { Note "another run still holds the lock after 90 minutes - skipping this cycle"; exit 3 }
}
if (Test-Path $lock) { Note "clearing a stale lock ($(Get-Content $lock -ErrorAction SilentlyContinue | Select-Object -First 1))" }
[IO.File]::WriteAllText($lock, "$PID started $((Get-Date).ToUniversalTime().ToString('s'))Z")


# Both helpers are defined BEFORE the try that calls them. PowerShell does not hoist functions:
# defined after their first call site, `Publish` simply did not exist yet, and the 1 Sep 06:00
# cycle aborted on the first scan push having written book and scan but no lane - reporting
# success the whole way, because the script ended `exit 0` regardless. Keep definitions above
# first use, and keep the exit code honest below.

# Each lane is its own process so a failure stops the cycle rather than poisoning the next.
#
# Splat a HASHTABLE, not an array. Splatting @('-Brief', $brief, ...) binds positionally, so
# run-lane.ps1 received '-Brief' as its $Brief and the path as its $Agent, and refused it for
# not being 'codex' or 'claude'. The 30 Aug 06:00 run failed this way and still reported
# success, because a parameter-binding error leaves $LASTEXITCODE untouched from the previous
# command. Hence the try/catch as well: exit codes alone cannot see this class of failure.
# Publish what is committed, retrying past the CI race.
#
# A single fetch-rebase-push looked reliable and was not: the 31 Aug 21:00 cycle committed
# its bundle, lost one rebase, and stopped - so the two proposals it had just written sat on
# this machine while the site served a build from five hours earlier. Nothing reported a
# problem, because the cycle had genuinely finished.
#
# --autostash stays as a net for SMALL incidental dirt (pot/positions.json, which the selftests
# rewrite). It must not be trusted with the four files below. The retry handles origin moving
# between the fetch and the push, which is the common case at several cycles a day.

# CI owns these four: it rewrites every one of them WHOLESALE every fifteen minutes and pushes.
# The cycle rewrites them again mid-run (see the fetch further down) purely so the Deep dive can
# fact-check the names the Sweep just found. That local copy is SCRATCH — never committed, and it
# must never be carried across a rebase.
#
# --autostash used to try, and could not. It shelved them, rebased cleanly, then failed to put
# them back: a wholesale local rewrite against CI's wholesale rewrite overlaps on essentially
# every line, so the pop conflicted and git left BOTH versions jammed into the working tree —
# 558 conflict markers in prices.json on 1 Sep, and none of the four still parsed as JSON.
# The rebase had SUCCEEDED, so the `git rebase --abort` below was a no-op, the wreckage stayed,
# and each retry shelved another copy. Three stashes, a broken tree, and a cycle reporting that
# it had merely "failed to rebase".
#
# So carry the scratch by hand: copy it out, let git have CI's version, copy it back verbatim.
# No merge is attempted, so there is nothing to conflict.
$ciOwned = @('prices.json', 'history.json', 'intraday.json', 'earnings.json', 'world-history.json', 'fx-history.json', 'forward.json')

function Save-Scratch {
    $saved = @{}
    foreach ($f in $ciOwned) {
        if (git status --porcelain -- $f) {
            $tmp = Join-Path $env:TEMP "pot-scratch-$f"
            Copy-Item $f $tmp -Force
            $saved[$f] = $tmp
        }
    }
    if ($saved.Count) { git checkout --quiet -- @($saved.Keys) 2>&1 | Out-Null }
    $saved
}

function Restore-Scratch($saved) {
    if (-not $saved) { return }
    foreach ($kv in $saved.GetEnumerator()) {
        # Retried: anything reading the file at that instant (an editor, a virus scan, a script
        # of Leo's or Claude's) holds a mapped section, and Copy-Item fails with "user-mapped
        # section open". On 29 Sep that aborted an ad hoc cycle before its Deep dive for a lock
        # that lasted under a second. Ten tries a second apart; a lock longer than that is real.
        foreach ($try in 1..10) {
            try { Copy-Item $kv.Value $kv.Key -Force -ErrorAction Stop; break }
            catch { if ($try -eq 10) { throw }; Start-Sleep -Seconds 1 }
        }
        Remove-Item $kv.Value -Force -ErrorAction SilentlyContinue
    }
}

function Publish($what) {
    if ($NoPush) { Note "$what committed locally (-Push not set)"; return }
    foreach ($try in 1..3) {
        $scratch = Save-Scratch
        git fetch --quiet origin main 2>&1 | Out-Null
        git rebase --quiet --autostash FETCH_HEAD 2>&1 | Out-Null
        $rebaseOk = $LASTEXITCODE -eq 0
        Restore-Scratch $scratch
        if (-not $rebaseOk) {
            # Abort only a rebase that is actually running. Calling it blindly is what made the
            # 1 Sep failures unreadable: the rebase had finished, so this reported nothing and
            # cleaned nothing while the log said "rebase failed".
            if (Test-Path (Join-Path $Repo '.git/rebase-merge')) { git rebase --abort 2>&1 | Out-Null }
            Note "$what rebase failed (attempt $try)"
            Start-Sleep -Seconds 5
            continue
        }
        git push --quiet origin main 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { Note "$what pushed"; return }
        Note "$what push rejected (attempt $try) - refetching"
        Start-Sleep -Seconds 5
    }
    Note "$what STILL LOCAL after 3 attempts - it will go with the next cycle"
}

# A cycle must never walk away from a half-merged working tree. Both 1 Sep failures left one, and
# both sat there unnoticed until something unrelated tripped over it hours later — a corrupt
# prices.json is invisible until someone parses it. Checked after every Publish, because silence
# is exactly what a healthy Publish also looks like.
function Assert-Merged($what) {
    if (git ls-files --unmerged) {
        Note "$what LEFT UNMERGED PATHS - the working tree is broken:"
        foreach ($f in (git diff --name-only --diff-filter=U)) { Note "    $f" }
        Note '  fix with: git checkout HEAD -- <files>, then rerun. Stopping rather than building on it.'
        exit 1
    }
}

# Is a lane due? Derived from the newest dated artifact it writes, never from a state file somebody
# has to keep in step — the artifact IS the record that the lane ran (A20). No artifact means it has
# never run, or its last run failed before writing, and either way it is due.
#
# Cadence exists because lane cost is dominated by INPUT, not by how much there is to do: a run
# reloads prices, signals, earnings, holdings and its whole brief across a dozen turns whatever it
# finds. On gpt-6-astra each lane run is ~4-5% of the weekly allowance, so frequency IS the budget.
# Which model each lane runs on. The expensive one only where the reasoning is the product.
#
# Measured 11 Sep, and it is the 5-HOUR window that binds rather than the weekly: an astra sweep
# takes ~41 points of a 100-point window and an astra deep dive 37-55 depending on how many names
# it has to research, so a full astra cycle needs 78-96 and whether it fits is close to a coin
# flip. That morning's cycle had a FRESH window (1%) and still died at the deep dive. The deep dive
# runs last, so it is always the lane that pays for what the others spent.
#
# A sol sweep is about 9 points, so this buys back ~32 points of every window. It costs nothing
# where it matters: the quality that justified astra came entirely from the deep dive - RELX moving
# from `financial` to `secular`, Rule 5 engaging, T2 caught on INTU. The Sweep finds names and the
# Review reads records; neither turned in anything astra-shaped.
#
# Review is on sol for the same reason as the Sweep, though Leo named only the other two: leaving it
# on astra would put review+sweep+deepdive back over one window on the days all three are due.
#
# D113: Review and Sweep moved from gpt-5.6-sol to gpt-6.1-sol on 8 Nov 2026, Leo's choice. The lanes
# run the npm Codex CLI, and 0.153.4 refused 6.1-sol ("not supported when using Codex with a ChatGPT
# account") while Leo's editor, which bundles its own, used it: check `codex --version` and probe a
# new model before pinning it here, as D79 says for Claude.
#
# D145: the Deep dive's draft moved from gpt-6-astra to gpt-6.3-astra on 14 Dec 2026, Leo's choice.
# OpenAI prices 6.3 per token as 6.2 but reportedly gives about three times the Codex allowance, and
# a 6-astra draft was taking 78-88 points of the 5-hour window. The npm CLI had to go from 0.167.0
# to 0.177.4 first: 0.167.0 refused 6.3 the way 0.153.4 refused 6.1-sol. The Codex examiner followed the
# same day (D146).
$LANE_MODEL = @{
    'pot/brief-review.md'   = 'gpt-6.1-sol'
    'pot/brief-sweep.md'    = 'gpt-6.1-sol'
    'pot/brief-deepdive.md' = 'gpt-6.3-astra'
    # The Deep dive's second reader (D95), when Codex is the examiner (Tue and Thu).
    'pot/brief-examine.md'  = 'gpt-6.3-astra'
}

# Reasoning effort, pinned per model (D96). Unpinned, a lane takes whatever ~/.codex/config.toml says,
# and that changed underneath the pot: every astra run to 18 Oct 2026 logged "high", every one from
# 19 Oct "low", with nothing in the repo to show it. Leo, 25 Oct: high for astra and Opus, then for
# sol too (Review and Sweep). A model not listed keeps the config's setting.
$LANE_EFFORT = @{
    'gpt-6-astra'     = 'high'
    'gpt-6.3-astra'   = 'high'
    'claude-opus-5-6' = 'high'
    'gpt-5.6-sol'     = 'high'
    'gpt-6.1-sol'     = 'high'
}

# What a lane costs, in points of each window. Measured, per model, from pot/runs.md and the
# rate_limit records in the session logs — see pot-design.md §4.2.
#
#   5-hour   astra sweep 41, astra deepdive 37-55, astra review 27; sol runs about a quarter of that
#   weekly   astra 4/5/5 per lane; sol 1/2/2
#
# The deep dive's range is real variance, not drift: its token count runs 2.75M-5.19M depending on
# how many names need researching. The HIGH end is used here on purpose — a cycle that starts is
# worth finishing, and the failure this exists to prevent is spending the cheap lanes and then
# dying on the expensive one.
$LANE_COST = @{
    # sol review/sweep and astra deepdive re-measured 13 Sep from session logs: the 08:00 cycle passed
    # the check at an estimated 73% of the 5-hour window and died in the deep dive at 99%. Actuals
    # were review 13, sweep 23, deep dive 62+ (unfinished) - rounded up. The rest are older figures.
    # astra deepdive and examine re-measured 1 Nov at high effort (D96, D105): seven drafts took 55-87
    # points of the 5-hour window and 12-14 of the week, against the 70 priced here before, and the
    # one examination 43 and 7. Each is the highest seen, rounded up.
    'gpt-6-astra'  = @{ review = @{ w = 4; h = 27 }; sweep = @{ w = 5; h = 41 }; deepdive = @{ w = 14; h = 87 }; examine = @{ w = 8; h = 45 } }
    'gpt-5.6-sol'  = @{ review = @{ w = 2; h = 14 }; sweep = @{ w = 3; h = 24 }; deepdive = @{ w = 2; h = 14 } }
    # PROVISIONAL (D113): gpt-6.1-sol has no measured runs yet, so it is priced at astra's figures, the
    # dearest Codex model. Too high only moves a lane to Claude; too low lets a cycle start that dies
    # in the Deep dive, which is what this table exists to prevent. Replace with the highest of its
    # first week's runs from the `of 5h` and `of week` columns of pot/runs.md (D112).
    'gpt-6.1-sol'  = @{ review = @{ w = 4; h = 27 }; sweep = @{ w = 5; h = 41 }; deepdive = @{ w = 14; h = 87 } }
    # PROVISIONAL (D145): gpt-6.3-astra is priced at 6-astra's figures until its own drafts are measured,
    # for the reason given for 6.1-sol above. Replace with the highest of its first week's runs (D112).
    'gpt-6.3-astra' = @{ review = @{ w = 4; h = 27 }; sweep = @{ w = 5; h = 41 }; deepdive = @{ w = 14; h = 87 }; examine = @{ w = 8; h = 45 } }
}

# Current allowance, read from the newest session log rather than by probing — a probe costs tokens
# to ask whether we can afford tokens.
#
# `resets_at` is what makes this reliable: a reading is only true until its window resets, and
# ignoring that is how a 98% reading got mistaken for "exhausted" when the window had turned over
# ten hours earlier. Past its reset, a window is 0 whatever the file says.
function Get-Allowance {
    $dir = Join-Path $env:USERPROFILE '.codex\sessions'
    $newest = Get-ChildItem $dir -Recurse -Filter 'rollout-*.jsonl' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $newest) { return $null }                       # never run: nothing to go on, proceed
    $text = Get-Content $newest.FullName -Raw -ErrorAction SilentlyContinue
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $read = {
        param($which)
        $m = [regex]::Matches($text, '"' + $which + '":\{"used_percent":([0-9.]+),"window_minutes":([0-9]+),"resets_at":([0-9]+)')
        if (-not $m.Count) { return $null }
        $last = $m[$m.Count - 1]
        if ([int64]$last.Groups[3].Value -le $now) { return 0.0 }   # window has since reset
        return [double]$last.Groups[1].Value
    }
    return @{ hour5 = (& $read 'primary'); weekly = (& $read 'secondary') }
}

# Refuse to start a cycle that cannot finish. The failure this prevents is specific and had
# happened three times by 11 Sep: the cheap lanes run and commit, the deep dive hits the wall, and
# the cycle stops before stamp-and-bundle — so the allowance is spent and no proposal exists.
# Note() writes to the output stream, so every note inside a function becomes part of its RETURN
# value — `$ok = Test-Allowance ...` then captures @('...', $false), and a two-element array is
# TRUE. That is exactly the bug that made every Lane-Due gate pass on 8 Sep, reintroduced here
# three days later while writing the function whose whole job is to refuse. Every Note in a
# value-returning function goes to Out-Null; the log line still lands via Add-Content inside Note.
function Test-Allowance($lanes) {
    $a = Get-Allowance
    if ($null -eq $a -or $null -eq $a.weekly) { Note '  allowance unknown - proceeding'; return $true }
    $w = 0; $h = 0
    foreach ($l in $lanes) {
        $model = $LANE_MODEL["pot/brief-$l.md"]
        # On Tue and Thu Codex only examines the Deep dive (D95), which costs half what a draft does;
        # pricing it as a draft would move the Sweep and Review off Codex for nothing.
        $key = if ($l -eq 'deepdive' -and (Get-DeepDiveOrder ((Get-Date).DayOfWeek.ToString()))[0] -eq 'claude') { 'examine' } else { $l }
        $c = $LANE_COST[$model][$key]
        if (-not $c) { continue }
        $w += $c.w; $h += $c.h
    }
    Note ("  allowance: 5-hour {0}% used, weekly {1}% used; this cycle needs ~{2} and ~{3}" -f `
        $a.hour5, $a.weekly, $h, $w) | Out-Null
    $short = @()
    if ($a.hour5 + $h -gt 100) { $short += ("5-hour ({0}% + {1} > 100)" -f $a.hour5, $h) }
    if ($a.weekly + $w -gt 100) { $short += ("weekly ({0}% + {1} > 100)" -f $a.weekly, $w) }
    if (-not $short.Count) { return $true }
    # Reports the shortfall only. Whether the cycle is skipped is Resolve-Plan's decision: on 13 Sep this
    # printed "skipping this cycle... nothing was run" and the very next line moved a lane and ran.
    Note ("  does not fit on Codex: " + ($short -join '; ')) | Out-Null
    return $false
}

# Where a lane goes when the ChatGPT allowance runs out. Codex first because its allowance is what
# the schedule is sized against; Claude second because it is a separate subscription that is idle
# while Codex is exhausted.
#
# An earlier version failed over the Deep dive ONLY, reasoning that if a sol sweep at ~2 points
# cannot be afforded then the week is over. That was wrong: the week is over on CODEX. It stopped
# the pot for four days while a second subscription sat unused, which is the opposite of what a
# failover is for.
#
# The Deep dive stays on its own model when it can (D68). Leo chose astra for that lane because it is
# where model quality decides the output; Review and Sweep are cheaper and less sensitive. The first
# version moved the dearest lane first — always the Deep dive — so on 13 Sep a forced cycle at 108%
# sent the Deep dive to Claude when moving the Review alone (14 points) would have left astra room.
# Now: move Review, then Sweep, until what remains fits. Only if the Deep dive does not fit even with
# both moved does IT move, and then the cheap lanes come back to Codex if they fit on their own.
# The exact model ID, never the `opus` alias. On 11 Sep `claude --model opus` resolved to
# claude-opus-4-8, not Opus 5, so the first Claude cycle ran on a different model than the one
# asked for and nothing in the run said so until the ledger row was read.
# D150: 5.5 to 5.6 on 22 Dec 2026. It needs Claude Code 2.1.354 or newer, on the laptop and in
# pot-lane.yml: an older one runs it without an error, 2.1.280 with a 200k context instead of 1M.
$CLAUDE_MODEL = 'claude-opus-5-6'
# Extra Deep dives on landed reopenings, at most this many a cycle, on top of the day's own (D127).
$REOPEN_PER_CYCLE = 2

# Decide which agent each lane runs on, or $null to skip the cycle.
#
# **Blind in one direction and it says so:** the Claude CLI exposes no usage figure, so the Codex
# side is priced exactly and the Claude side not at all. A lane moved to Claude may still fail, and
# it fails no worse than not running. -Failover none refuses to use Claude at all.
# Claude's own wall, learned from the only place it is visible: the refusal itself. A lane that hits
# it logs "You've hit your session limit - resets 11:30am (Europe/London)", so the reset time is
# recorded here and no lane is moved to Claude before it. D73: with Codex's weekly allowance gone
# from 17 Sep, every cycle moved lanes to Claude and most died on this limit - a Sweep ran 14
# minutes before the wall, spending the allowance and producing nothing.
$CLAUDE_COOLDOWN = Join-Path $Repo 'pot/.claude-cooldown'

function Claude-Cooling {
    if (-not (Test-Path $CLAUDE_COOLDOWN)) { return $null }
    $until = $null
    try { $until = [datetime]::Parse((Get-Content $CLAUDE_COOLDOWN -Raw).Trim(), $null, 'RoundtripKind') } catch { return $null }
    if ($until -le (Get-Date)) { Remove-Item $CLAUDE_COOLDOWN -Force -ErrorAction SilentlyContinue; return $null }
    return $until
}

# Called after a Claude lane fails: if the tail of the log says the session limit was hit, park
# Claude until the reset time it names, or five hours out when it names none (the window length).
function Note-ClaudeLimit($tailText) {
    if ($tailText -notmatch "hit your (session|usage) limit") { return }
    $until = (Get-Date).AddHours(5)
    if ($tailText -match 'resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)') {
        $h = [int]$Matches[1] % 12
        if ($Matches[3] -eq 'pm') { $h += 12 }
        $m = if ($Matches[2]) { [int]$Matches[2] } else { 0 }
        $t = (Get-Date).Date.AddHours($h).AddMinutes($m)
        if ($t -le (Get-Date)) { $t = $t.AddDays(1) }
        $until = $t
    }
    $until.ToString('o') | Set-Content $CLAUDE_COOLDOWN -Encoding utf8
    Note ("  Claude hit its session limit - not using Claude again until {0}" -f $until.ToString('HH:mm'))
}

function Resolve-Plan($lanes) {
    $plan = @{}
    foreach ($l in $lanes) { $plan[$l] = 'codex' }
    if (-not $OnClaude -and (Test-Allowance $lanes)) { return $plan }
    if (-not $OnClaude -and $Failover -eq 'none') {
        Note '  -Failover none, so this cycle is skipped rather than moved to Claude' | Out-Null
        return $null
    }
    $cooling = Claude-Cooling
    if ($cooling) {
        Note ("  Claude is cooling down until {0} after hitting its session limit - skipping this cycle" -f $cooling.ToString('HH:mm')) | Out-Null
        return $null
    }
    # Try each order in turn; the first that leaves a fitting Codex set wins.
    # -OnClaude skips the search: every lane is chosen, and only the cap below trims it.
    $orders = if ($OnClaude) { @() }
        elseif ($Failover -eq 'deepdive') { ,@('deepdive') }
        else { @(@('review', 'sweep'), @('deepdive', 'review', 'sweep')) }
    $chosen = if ($OnClaude) { @($lanes) } else { $null }
    foreach ($order in $orders) {
        $onCodex = @($lanes)
        $moved = @()
        foreach ($l in $order) {
            if (-not $onCodex.Count -or (Test-Allowance $onCodex)) { break }
            if ($onCodex -notcontains $l) { continue }
            $onCodex = @($onCodex | Where-Object { $_ -ne $l })
            $moved += $l
        }
        if (-not $onCodex.Count -or (Test-Allowance $onCodex)) { $chosen = $moved; break }
    }
    if ($null -eq $chosen) {
        Note '  NOT ENOUGH ALLOWANCE even with lanes moved to Claude - skipping this cycle; nothing was run or spent' | Out-Null
        return $null
    }
    # Claude is a subscription with a five-hour window of its own, so a cycle that moves three lanes
    # onto it spends three times as fast and hits that window inside one cycle - which is what
    # happened on 17 and 18 September. At most -MaxClaudeLanes move; the rest of the cycle is
    # skipped rather than run. The Deep dive is kept first because it is the only lane that produces
    # an order; a Sweep a cycle old is a smaller loss than no proposal at all.
    if ($chosen.Count -gt $MaxClaudeLanes) {
        $keep = @('deepdive', 'sweep', 'review') | Where-Object { $chosen -contains $_ } | Select-Object -First $MaxClaudeLanes
        foreach ($l in $chosen) {
            if ($keep -notcontains $l) {
                $plan[$l] = 'skip'
                Note ("  skipping {0}: only {1} lane(s) may move to Claude per cycle" -f $l, $MaxClaudeLanes) | Out-Null
            }
        }
        $chosen = $keep
    }
    foreach ($l in $chosen) {
        $plan[$l] = 'claude'
        Note ("  moving {0} to Claude {1}" -f $l, $CLAUDE_MODEL) | Out-Null
    }
    Note '  (Claude exposes no usage figure, so its side is not checked - a moved lane may still fail)' | Out-Null
    return $plan
}

function Lane-Due($dir, $everyDays) {
    # The directory names the lane: pot/reviews -> review, pot/sweeps -> sweep, pot/proposals -> deepdive.
    $lane = @{ 'pot/reviews' = 'review'; 'pot/sweeps' = 'sweep'; 'pot/proposals' = 'deepdive' }[$dir]
    if ($Force -contains 'all' -or ($lane -and $Force -contains $lane)) {
        Note "  $dir forced" | Out-Null
        return $true
    }
    $last = Get-ChildItem (Join-Path $Repo $dir) -Filter '*.md' -ErrorAction SilentlyContinue |
        ForEach-Object { if ($_.BaseName -match '^(\d{4}-\d{2}-\d{2})') {
            [datetime]::ParseExact($Matches[1], 'yyyy-MM-dd', $null) } } |
        Sort-Object -Descending | Select-Object -First 1
    if (-not $last) { return $true }
    if (((Get-Date).Date - $last).Days -ge $everyDays) { return $true }
    # Note() calls Write-Output, and in PowerShell ANY uncaptured output becomes part of a
    # function's return value. Calling it plainly here made Lane-Due return @("...", $false) —
    # a two-element array, which `if (...)` treats as TRUE. Every gate passed, every lane ran
    # regardless of cadence, and the 8 Sep 06:30 cycle blew the 5-hour window and died at the
    # deep dive. The dry-run that "verified" this printed `... False` and I read the note and
    # the value as two lines instead of one array. Out-Null keeps the log line and drops the
    # pipeline output; Add-Content inside Note still writes the file.
    Note ("  $dir not due - last ran {0}, next due {1}" -f `
        $last.ToString('yyyy-MM-dd'), $last.AddDays($everyDays).ToString('yyyy-MM-dd')) | Out-Null
    return $false
}

# Hours since the newest Sweep, read from its file's UTC stamp (YYYY-MM-DD-HHMM, brief-sweep.md),
# or $null when there is none. Returns a value, so nothing in it may write to the pipeline.
function Sweep-Age {
    $last = Get-ChildItem (Join-Path $Repo 'pot/sweeps') -Filter '*.md' -ErrorAction SilentlyContinue |
        ForEach-Object { if ($_.BaseName -match '^\d{4}-\d{2}-\d{2}-\d{4}$') {
            [datetime]::ParseExact($_.BaseName, 'yyyy-MM-dd-HHmm', [Globalization.CultureInfo]::InvariantCulture,
                [Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal') } } |
        Sort-Object -Descending | Select-Object -First 1
    if (-not $last) { return $null }
    return [double]((Get-Date).ToUniversalTime() - $last).TotalHours
}

# The lanes that run on GitHub Actions: the Mon/Wed/Fri second-run Sweep (D111) and the nightly
# Review (D114), each a workflow calling pot-lane.yml, whose artifacts are named after the lane.
$CLOUD_LANES = @{ sweep = 'pot-sweep.yml'; review = 'pot-review.yml' }

# A cycle that starts while a cloud lane is queued or running waits for it, so it pulls that lane's
# file rather than writing a second beside it. Bounded, and silent without gh: no cloud run is the
# old behaviour.
function Wait-CloudLanes {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { return }
    $until = (Get-Date).AddMinutes(30)
    $noted = $false
    while ((Get-Date) -lt $until) {
        $running = @()
        foreach ($lane in $CLOUD_LANES.Keys) {
            $states = @(gh run list --workflow $CLOUD_LANES[$lane] --limit 5 --json status --jq '.[].status' 2>$null)
            if ($LASTEXITCODE -ne 0) { continue }
            if (@($states | Where-Object { $_ -and $_ -ne 'completed' }).Count) { $running += $lane }
        }
        if (-not $running.Count) { return }
        if (-not $noted) { Note "  a cloud $($running -join ' and ') is running - waiting for it (D111, D114)"; $noted = $true }
        Start-Sleep -Seconds 60
    }
    Note '  a cloud lane is still running after 30 minutes - carrying on without it'
}

# A cloud lane's transcript comes back as its run's `<lane>-transcript` artifact, into the lanes'
# transcript folder, where report.js reads every Claude lane: that is how the lane's file gets its
# provenance stamp and its row in runs.md. GitHub keeps it 14 days, so a laptop off for longer
# leaves that file `model: pending`. A download that fails is simply tried again next cycle.
function Sync-CloudTranscripts {
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { return }
    $dest = Join-Path $env:USERPROFILE '.claude-lanes\projects\cloud'
    foreach ($lane in $CLOUD_LANES.Keys) {
        $ids = @(gh api "repos/{owner}/{repo}/actions/artifacts?name=$lane-transcript&per_page=30" `
            --jq '.artifacts[] | select(.expired | not) | .workflow_run.id' 2>$null)
        if ($LASTEXITCODE -ne 0) { Note "  could not list the cloud $lane transcripts - left for next cycle"; continue }
        foreach ($id in ($ids | Where-Object { $_ } | Select-Object -Unique)) {
            $dir = Join-Path $dest $id
            if (Test-Path $dir) { continue }
            gh run download $id --name "$lane-transcript" --dir $dir 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { Note "  cloud $lane transcript fetched (run $id)" }
            else { Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }
}

function Invoke-Lane($brief, $agent = $null, [switch]$Soft, [string]$Ticker = '') {
    Note "--- $brief"
    # -Soft: a failure on Codex is noted and the cycle carries on, as it already does on Claude. For
    # the Deep dive's examiner (D95), whose failure must not cost the draft or the report after it.
    # Whether the lane ran, for a caller that needs to know (the Deep dive's two stages, D95). Set
    # in script scope rather than returned: Note writes to the pipeline, so a return value from this
    # function would come back as an array of log lines with the answer on the end.
    $script:LaneOk = $false
    # The plan decides the agent; the agent decides which model name is meaningful. Passing a
    # gpt-* name to Claude, or the reverse, is the obvious way to get this subtly wrong.
    $lane = ($brief -replace '.*brief-', '') -replace '.md$', ''
    $laneAgent = if ($agent) { $agent } elseif ($PLAN[$lane]) { $PLAN[$lane] } else { 'codex' }
    if ($laneAgent -eq 'skip') { Note "    skipped by the Claude budget - not run"; return }
    $laneModel = if ($laneAgent -eq 'claude') { $CLAUDE_MODEL }
        elseif ($Model) { $Model } else { $LANE_MODEL[$brief] }
    $laneEffort = $LANE_EFFORT[$laneModel]
    Note "    agent: $laneAgent, model: $laneModel, effort: $(if ($laneEffort) { $laneEffort } else { 'config default' })" | Out-Null
    $laneArgs = @{ Brief = $brief; Repo = $Repo; Model = $laneModel; Agent = $laneAgent }
    if ($laneEffort) { $laneArgs.Effort = $laneEffort }
    if (-not $NoPush) { $laneArgs.Push = $true }
    if ($Ticker) { $laneArgs.Ticker = $Ticker }
    $before = (Get-Item (Join-Path $Repo $log)).Length
    try {
        & (Join-Path $Repo 'pot/run-lane.ps1') @laneArgs
    } catch {
        if ($laneAgent -eq 'claude' -or $Soft) { Note "$brief threw on ${laneAgent}: $($_.Exception.Message) - skipping this lane, the cycle continues"; return }
        Note "$brief threw: $($_.Exception.Message) - stopping the cycle"
        exit 1
    }
    if ($LASTEXITCODE -ne 0) {
        # A lane on Claude is the failover, not the plan (D72). On 16 Sep an expired Claude login
        # failed the moved Review in all three cycles, and each time the cycle stopped there - so
        # the Sweep and the astra Deep dive, which fitted on Codex, never ran. Skip the failed
        # failover lane and carry on; a lane failing on its planned agent still stops the cycle.
        if ($laneAgent -eq 'claude') {
            $tail = try { (Get-Content (Join-Path $Repo $log) -Tail 8 -ErrorAction SilentlyContinue) -join ' ' } catch { '' }
            Note-ClaudeLimit $tail
            Note "$brief exited $LASTEXITCODE on Claude - skipping this lane, the cycle continues"
            return
        }
        if ($Soft) { Note "$brief exited $LASTEXITCODE on Codex - skipping this lane, the cycle continues"; return }
        Note "$brief exited $LASTEXITCODE - stopping the cycle"; exit 1
    }
    # run-lane.ps1 always writes its own header to the log. If the log did not grow, the lane
    # never started, whatever the exit code says.
    if ((Get-Item (Join-Path $Repo $log)).Length -le $before) {
        if ($Soft) { Note "$brief wrote nothing to the log - it did not run; the cycle continues"; return }
        Note "$brief wrote nothing to the log - it did not run. Stopping the cycle."
        exit 1
    }
    $script:LaneOk = $true
}

# The Deep dive, drafted by one model and examined by the other (D95, Leo 25 Oct). Mon, Wed, Fri
# and weekends: astra drafts, Opus examines. Tue and Thu: Opus drafts, astra examines. The order
# alternates so each model takes both roles and the two orders can be compared.
#
# Which halves can run comes from the plan, which already priced the Codex half under 'deepdive':
#   codex   the Codex half runs on astra;
#   claude  Codex cannot fit it, so Claude does the Deep dive alone;
#   skip    the Claude budget left no room: no Deep dive this cycle.
# Claude's half is planned, not a failover, so -MaxClaudeLanes does not count it; it is dropped only
# while Claude is cooling after its session limit. With one half missing the other drafts alone,
# and the report marks the run "not second-read" because no Second reader section exists.
#
# A drafter that fails on Claude falls through to astra drafting alone; on Codex it stops the cycle,
# as any planned Codex lane does. An examiner that fails, on either side, leaves the draft standing:
# losing the second reading is not a reason to lose the proposal.
function Get-DeepDiveOrder($day) {
    if ($day -eq 'Tuesday' -or $day -eq 'Thursday') { return @('claude', 'codex') }
    return @('codex', 'claude')
}

# -Ticker carries a landed reopening (D127) to both halves, so the examiner reads the same ask. -Soft:
# an extra run whose draft fails on Codex is noted and the cycle carries on to its report, where the
# day's own run would stop the cycle.
function Invoke-DeepDive([string]$Ticker = '', [switch]$Soft) {
    $planned = $PLAN['deepdive']
    if ($planned -eq 'skip') { Note 'deep dive skipped by the Claude budget - not run'; return }
    $codexOk = $planned -ne 'claude'
    $claudeOk = -not (Claude-Cooling)
    if ($planned -eq 'claude' -and -not $claudeOk) { Note 'deep dive: Codex cannot fit it and Claude is cooling - not run'; return }
    $order = @(Get-DeepDiveOrder ((Get-Date).DayOfWeek.ToString()) | Where-Object {
        ($_ -eq 'codex' -and $codexOk) -or ($_ -eq 'claude' -and $claudeOk) })
    Note ("deep dive: {0}" -f ($(if ($order.Count -gt 1) { "$($order[0]) drafts, $($order[1]) examines" } else { "$($order[0]) alone, no second reader" })))
    $began = (Get-Date).ToUniversalTime().AddMinutes(-3)
    Invoke-Lane 'pot/brief-deepdive.md' $order[0] -Ticker $Ticker -Soft:$Soft
    $drafter = $order[0]
    if (-not $script:LaneOk -and $order.Count -gt 1) {
        Note "  the $($order[0]) draft did not finish - $($order[1]) drafts alone, no second reader"
        Invoke-Lane 'pot/brief-deepdive.md' $order[1] -Ticker $Ticker -Soft:$Soft
        return
    }
    if (-not $script:LaneOk -or $order.Count -lt 2) { return }
    # Only examine a ranking this cycle wrote: its name carries a UTC stamp, which must not predate
    # the draft. A drafter that wrote nothing leaves yesterday's ranking as the newest file.
    $ranking = Get-ChildItem (Join-Path $Repo 'pot/proposals') -Filter '*-ranking.md' -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -First 1
    $stamp = if ($ranking -and $ranking.Name -match '^(\d{4}-\d{2}-\d{2}-\d{4})') {
        [datetime]::ParseExact($Matches[1], 'yyyy-MM-dd-HHmm', $null) } else { $null }
    if (-not $stamp -or $stamp -lt $began) {
        Note "  no ranking from this draft to examine - the $drafter draft stands unexamined"
        return
    }
    Invoke-Lane 'pot/brief-examine.md' $order[1] -Soft -Ticker $Ticker
    if (-not $script:LaneOk) { Note "  the $($order[1]) examination did not finish - the draft stands, not second-read" }
}

# D127: what a landed reopening asks of its ad hoc Deep dive, from pot/deepdive-due.js's row.
function Reopen-Ask($r) {
    $what = if ($r.landed.form -eq 'date') { "the date $($r.from) has passed" }
            else { "its $($r.landed.form) was filed on $($r.landed.filed), $($r.landed.url)" }
    "A booked reopening has landed (D127): for $($r.ticker), $what. It was booked in $($r.file) because: $($r.why). " +
        "Read the case and tests behind that booking first, research it, and say in the ranking whether each test the booking named is now met"
}

# The newest ranking stamped at or after $since, or $null: which file a Deep dive wrote.
function Newest-Ranking($since) {
    Get-ChildItem (Join-Path $Repo 'pot/proposals') -Filter '*-ranking.md' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^(\d{4}-\d{2}-\d{2}-\d{4})' -and
            [datetime]::ParseExact($Matches[1], 'yyyy-MM-dd-HHmm', $null) -ge $since } |
        Sort-Object Name -Descending | Select-Object -First 1
}

$completed = $false
try {
    $started = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    Add-Content -Path $log -Value "`n===== daily cycle $started =====" -Encoding utf8

    # Keep the machine awake for the duration. The 29 Aug deep dive ran 83 minutes of wall clock
    # for ten minutes of work because the laptop slept underneath it; unattended, nobody notices.
    # It lives only as long as this cycle: the finally below stops it, but a cycle that is killed
    # never reaches its finally, and on 26 Oct two such helpers outlived their cycles and would have
    # kept the laptop awake indefinitely (D100).
    $awake = Start-Process powershell -PassThru -WindowStyle Hidden -ArgumentList @(
        '-NoProfile', '-Command',
        '$s=[void][Console]::In; Add-Type -Name P -Namespace W -MemberDefinition ' +
        '''[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint e);''; ' +
        '[W.P]::SetThreadExecutionState(0x80000001); while(Get-Process -Id ' + $PID + ' -ErrorAction SilentlyContinue){Start-Sleep 60}')

    # ---- 0. Catch up with GitHub before anything reads the repo, so a brief, script or watchlist
    # changed elsewhere (an online session, the price bot) is what this cycle runs. The files every
    # cycle rebuilds are put back to the committed copy first: the last cycle left its own versions
    # modified, and a fast-forward will not overwrite them, so 49 cycles to 23 Oct 2026 failed this
    # pull on world-history.json alone and ran on whatever the laptop last had. They are rebuilt
    # below either way. The same list as publish.js, which hit the same wall on 14 Oct.
    Wait-CloudLanes
    $regenerated = $ciOwned + @('alerts-state.json', 'pot.json', 'pot/positions.json', 'pot/origins.json')
    git checkout --quiet -- @($regenerated) 2>&1 | Out-Null
    git pull --ff-only --quiet origin main 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Note "git pull failed - continuing on local data ($(git status -sb 2>&1 | Select-Object -First 1))" }

    # ---- 0b. The pot book, derived from the Tradelog and the proposals. The Scan reads it for
    # §6.3, §6.4 and §6.5, so it has to be current before the Scan runs, not after.
    node pot/positions.js 2>&1 | Select-Object -Last 2 | ForEach-Object { Note "  $_" }

    # ---- 1. Scan, so the Sweep has current levels to check its own figures against.
    node signals.js 2>&1 | Select-Object -Last 3 | ForEach-Object { Note "  $_" }
    if ($LASTEXITCODE -ne 0) { Note "signals.js exited $LASTEXITCODE" }
    git add signals.json 2>&1 | Out-Null
    if (git diff --cached --name-only) {
        git commit --quiet -m "scan: $started"
        Note 'scan committed'
        Publish 'scan'

        Assert-Merged 'scan'
    } else { Note 'scan found nothing new to commit' }

    # ---- 2. Review, and it runs BEFORE the Sweep on purpose (pot-design §2). An agent that has
    # just spent an hour finding exciting new names is not the right agent to judge the thesis it
    # wrote last month. Judge first, discover afterwards.
    # Every 2 days, not every cycle. The ordering above is right and the frequency was not: the lane
    # costs ~4% of the weekly allowance per run because 99.5% of its tokens are INPUT — it reloads
    # prices, signals, earnings, holdings and the whole brief on 14 turns to write 6,000 tokens of
    # judgement. That cost does not fall with an empty book, and at 17 cycles a week it was 68% of
    # the allowance to re-read the same 35 open drafts three times a day and report, correctly,
    # that nothing had changed since breakfast. The review dates it checks against are months out.
    #
    # Due-ness is DERIVED from the newest file in pot/reviews/, not from a state file somebody has
    # to keep in step: the artifact IS the record that the lane ran (A20).
    # Decide the WHOLE plan before running any of it, so the cost can be priced up front. Lane-Due
    # only reads filenames, so asking all three here is free and the answers cannot drift.
    #
    # Since D114 the Review's due-ness is pot/review-due.js, not two days alone: also the night after a
    # date the last Review booked, or a pot holding's results. The nightly cloud Review asks the same
    # script, so once it has run this finds nothing due, and the laptop runs the Review only when the
    # cloud one did not. The Scan above has just run, so a 6.3 results signal is already in it.
    if ($Force -contains 'all' -or $Force -contains 'review') { $doReview = Lane-Due 'pot/reviews' 2 }
    else {
        $reviewWhy = node pot/review-due.js 2>&1
        $doReview = $LASTEXITCODE -eq 0
        Note "  review $reviewWhy"
    }
    $doSweep = Lane-Due 'pot/sweeps' 1
    # D108: a Sweep only hours after the last one reads the same news, so the second run, which
    # forces its Sweep, skips it when a cycle it waited behind has just swept.
    if ($doSweep -and $SweepGapHours -gt 0) {
        $age = Sweep-Age
        if ($null -ne $age -and $age -lt $SweepGapHours) {
            Note ("  sweep skipped - the last one is {0:N1} h old, under -SweepGapHours {1} (D108)" -f $age, $SweepGapHours)
            $doSweep = $false
        }
    }
    # Paired to the Sweep, but still once a day (D73). Pairing alone re-ran a Deep dive that had
    # already written today's proposal whenever the Sweep stayed due: on 17 Sep the 05:30 Deep dive
    # succeeded on astra, then ran again at 12:45 and 21:15 — both on Claude, both into its session
    # limit — only because that morning's Sweep had failed and was still outstanding.
    # Once a day on its OWN record, not on the Sweep's (D73). Pairing alone re-ran a Deep dive that
    # had already written today's proposal whenever the Sweep stayed due: on 17 Sep the 05:30 Deep
    # dive succeeded on astra, then ran again at 12:45 and 21:15 — both on Claude, both into its
    # session limit — only because that morning's Sweep had failed and was still outstanding.
    # Reading pot/proposals keeps the pairing where it matters (the Sweep still runs first inside a
    # cycle) while letting a FAILED Deep dive retry at the next slot, which pairing would not.
    $doDeep = -not $NoDeepDive -and ((Lane-Due 'pot/proposals' 1) -or $Force -contains 'deepdive' -or $Force -contains 'all')
    $planned = @()
    if ($doReview) { $planned += 'review' }
    if ($doSweep) { $planned += 'sweep' }
    if ($doDeep) { $planned += 'deepdive' }
    # D105: when astra is to draft the Deep dive, the Sweep runs on Claude so astra has Codex's
    # 5-hour window to itself. On high effort an astra draft takes 55-87 points of that window and a
    # sol Sweep 13-23, and on 30 Oct and 1 Nov the pair hit 100 with the draft unfinished. This is the
    # plan, not a failover, so -MaxClaudeLanes does not count it, and it is priced out of Resolve-Plan.
    # Not when Claude is cooling, under -Failover none, or when the plan sends the Deep dive itself to
    # Claude: then astra is not drafting and the Sweep is planned the ordinary way.
    $sweepOnClaude = $doSweep -and $doDeep -and -not $OnClaude -and $Failover -ne 'none' -and
        (Get-DeepDiveOrder ((Get-Date).DayOfWeek.ToString()))[0] -eq 'codex' -and -not (Claude-Cooling)
    $PLAN = @{}
    if ($planned.Count) {
        $PLAN = if ($sweepOnClaude) { Resolve-Plan @($planned | Where-Object { $_ -ne 'sweep' }) } else { Resolve-Plan $planned }
        if ($sweepOnClaude -and $null -ne $PLAN -and $PLAN['deepdive'] -ne 'codex') {
            $sweepOnClaude = $false
            $PLAN = Resolve-Plan $planned
        }
        if ($null -eq $PLAN) {
            Remove-Item $lock -Force -ErrorAction SilentlyContinue
            exit 4
        }
        if ($sweepOnClaude) {
            $PLAN['sweep'] = 'claude'
            Note "  sweep on Claude $CLAUDE_MODEL - astra drafts the Deep dive and keeps the 5-hour window (D105)"
        }
    }

    if ($doReview) { Invoke-Lane 'pot/brief-review.md' } else { Note 'review not due' }

    # ---- 3. Sweep. Deliberately before the Scan is refreshed: it is meant to look OUTSIDE
    # what we already track (A14-A16), and it writes any new name into watchlist.json.
    # Daily. The Sweep is not idle the way the review was - 48 names over 27 runs - but the
    # constraint is downstream: the watchlist is 70 names, the last deep dive ranked 23, and 7
    # names have ever been proposed. Adding more names faster does not produce more proposals, it
    # grows a backlog nothing reads.
    $sweptThisCycle = $false
    if ($doSweep) { Invoke-Lane 'pot/brief-sweep.md'; $sweptThisCycle = $true }
    else { Note 'sweep not due' }

    # ---- 4. Give the Sweep’s discoveries local data BEFORE the Deep dive judges them.
    #
    # Without this the cycle defeats itself. The Sweep exists to find names we do not carry;
    # the Deep dive must fact-check every figure against prices.json (§7.2) and so throws out
    # anything not in it. On 29 Aug it ranked Haidilao and Scorpio Tankers last, "no local
    # quote, real EPS or P/E bands" - names its own Sweep had raised eleven minutes earlier.
    # One fetch takes about three minutes and gives a new ticker price, EPS and P/E bands,
    # which is everything §7.2 asks for.
    node fetch-prices.js 2>&1 | Select-Object -Last 2 | ForEach-Object { Note "  $_" }
    if ($LASTEXITCODE -ne 0) { Note "fetch-prices exited $LASTEXITCODE - the Deep dive may lack data for new names" }

    # ---- 4b. Capital facts (ROIC, gross profit / assets, turnover) for names that lack them. D70.
    # A price fetch gives a new name its quote, EPS and bands, but not these: they come from two
    # crawls nothing ran after 1 Sep, so by 14 Sep 48 watchlist names read "capital test
    # unavailable" for data that was free to fetch. EDGAR first (US filers), then Yahoo for the rest,
    # which skips what EDGAR covered; then re-price so the quotes carry the result. Only when a
    # tracked name with earnings has none, or the files are over 30 days old - names that cannot
    # fill (ETFs, some banks) are recorded as unreachable and do not re-trigger it.
    $gaps = $null
    try { $gaps = (node fetch-fundamentals.js --gaps) | ConvertFrom-Json } catch { }
    if ($gaps -and (@($gaps.missing).Count -gt 0 -or $gaps.ageDays -gt 30)) {
        Note ("  capital facts: {0} name(s) missing, files {1} days old - refreshing" -f @($gaps.missing).Count, $gaps.ageDays)
        node fetch-filing-dates.js 2>&1 | Select-Object -Last 2 | ForEach-Object { Note "  $_" }
        node fetch-fundamentals.js 2>&1 | Select-Object -Last 1 | ForEach-Object { Note "  $_" }
        node fetch-prices.js 2>&1 | Select-Object -Last 1 | ForEach-Object { Note "  $_" }
        # Not CI-owned: CI only reads these, so committing them is how its own fetches get the facts.
        git add capital.json capital-yahoo.json filing-dates.json 2>&1 | Out-Null
        if (git diff --cached --name-only) {
            git commit --quiet -m "fundamentals: capital facts refreshed, $started"
            Note 'fundamentals committed'
            Publish 'fundamentals'
            Assert-Merged 'fundamentals'
        }
    }

    # ---- 5. Scan, now covering whatever the Sweep added.
    node signals.js 2>&1 | Select-Object -Last 3 | ForEach-Object { Note "  $_" }
    # Only signals.json is committed. The price files belong to CI, which rewrites them every
    # 15 minutes on weekdays and on every push, so committing our copy races it for nothing:
    # the 29 Aug attempt collided on prices.json, history.json and intraday.json at once. The
    # local fetch above has already done its job by handing the Deep dive current data.
    git add signals.json 2>&1 | Out-Null
    if (git diff --cached --name-only) {
        git commit --quiet -m "scan: $started, covering this cycle's new candidates"
        Note 'scan committed'
        Publish 'scan'

        Assert-Merged 'scan'
    }

    # ---- 6. Deep dive, the only lane that may produce an order.
    # Once a DAY, not once a cycle: the lane always writes a dated file - a proposal, or the
    # "-none" report when it declines to buy - so pot/proposals is a complete record of when it
    # last ran, and 'no order' costs the same allowance as an order.
    # Paired to the Sweep, not gated on its own calendar. The two belong together: step 5 above
    # exists solely to give the Sweep's new names local data BEFORE this lane judges them, and
    # dating them separately let the Sweep run at 06:30 while the Deep dive waited for tomorrow,
    # so a candidate found today would be ranked against yesterday's data by a run that never saw
    # the sweep that found it. Sweep cadence therefore sets Deep dive cadence - both daily.
    # Forcing the deep dive alone is legitimate: it judges the newest sweep's output, which is what
    # a rerun after a failed cycle needs. The pairing still governs the UNFORCED path.
    # Two stages since D95: one model drafts, the other examines. See Invoke-DeepDive.
    $fullSince = (Get-Date).ToUniversalTime().AddMinutes(-3)
    if ($doDeep) {
        Invoke-DeepDive
    } elseif ($NoDeepDive) { Note 'deep dive not run - this cycle passes -NoDeepDive' }
    else { Note 'deep dive not due - it has run today' }

    # ---- 6b. Reopenings (D127): an extra Deep dive on each booked name whose publication has
    # landed, ad hoc, on top of the day's own. pot/deepdive-due.js applies the guards that keep old
    # names from piling up (still cheap, one booking a name, two unproposed in a row, three days to
    # be read). Here: at most $REOPEN_PER_CYCLE a cycle, oldest filing first, each only if it fits
    # Codex's allowance as it stands after the runs before it, and never ahead of the full run. A
    # full run that was due and wrote nothing goes first next cycle: an ad hoc file dated today
    # would otherwise count as today's Deep dive (Lane-Due) and push it out for the day.
    if (-not $NoDeepDive) {
        $reopen = $null
        try { $reopen = (node pot/deepdive-due.js --json) -join '' | ConvertFrom-Json }
        catch { Note "  reopenings not checked: $($_.Exception.Message)" }
        if ($reopen) {
            foreach ($r in @($reopen.lapsed)) { Note "  reopening lapsed: $($r.ticker) $($r.event) from $($r.from) by $($r.by) ($($r.file))" }
            foreach ($r in @($reopen.close)) { Note "  reopening closed: $($r.ticker) $($r.event), $($r.closedAs) ($($r.file))" }
            foreach ($r in @($reopen.refused)) { Note "  reopening refused: $($r.ticker), read $($r.unproposed) times in a row without a proposal - back to the normal flow" }
            $due = @($reopen.due)
            if ($due.Count -and $doDeep -and -not (Newest-Ranking $fullSince)) {
                Note "  $($due.Count) reopening(s) landed, but today's own Deep dive wrote nothing - they wait for the next cycle"
                $due = @()
            }
            $ran = 0
            foreach ($r in $due) {
                if ($ran -ge $REOPEN_PER_CYCLE) { Note "  reopening $($r.ticker) waits for the next cycle (at most $REOPEN_PER_CYCLE a cycle)"; continue }
                if (-not (Test-Allowance @('deepdive'))) { Note "  reopening $($r.ticker) waits - an extra Deep dive does not fit Codex's allowance now"; break }
                Note ("reopened deep dive: {0}, its {1} {2} (D127)" -f $r.ticker, $r.landed.form, $r.landed.filed)
                $kept = $PLAN['deepdive']
                $PLAN['deepdive'] = 'codex'
                $since = (Get-Date).ToUniversalTime().AddMinutes(-3)
                Invoke-DeepDive -Ticker ("$($r.ticker). " + (Reopen-Ask $r)) -Soft
                $PLAN['deepdive'] = $kept
                # Closed only by a ranking this run wrote; otherwise it stays due for the next cycle.
                $made = Newest-Ranking $since
                if ($made) { node pot/deepdive-due.js --ran $r.id "pot/proposals/$($made.Name)" 2>&1 | ForEach-Object { Note "  $_" } }
                else { Note "  the reopened Deep dive on $($r.ticker) wrote no ranking - it stays due" }
                $ran++
            }
        }
    }

    # Drop the local price fetch now it has been read. Leaving it modified would make the next
    # cycle's ff-only pull fail, and CI's copy is the one that should survive.
    # All of $ciOwned, world-history.json included: left out, it stayed modified after every cycle
    # and collided with the bot's copy on the next manual pull (25 Oct 2026).
    git checkout -- @($ciOwned) 2>&1 | Out-Null

    # ---- 7. The report, and the bundle the dashboard Pot tab reads.
    #
    # The comment above used to be a lie: only report.js ran, so pot.json never got rebuilt and
    # the Pot tab served whatever the last manual run left behind.
    Sync-CloudTranscripts
    # D129: the book again, now the lanes have written. Step 0b's copy predates this cycle's Deep
    # dive, so its proposal had no state and the one it replaces still read open until the NEXT
    # cycle: hours normally, two and a half days on 26-28 Nov when that cycle's push was stuck.
    # Before the report and the bundle, which both read it; archive.js derives its own.
    node pot/positions.js 2>&1 | Select-Object -Last 2 | ForEach-Object { Note "  $_" }
    node pot/report.js 2>&1 | ForEach-Object { Note "  $_" }
    # D99: file what is no longer current into pot/proposals/archive/, here because no lane is
    # running (a file moved under a lane is put back by D91), and before the bundle that lists them.
    node pot/archive.js 2>&1 | ForEach-Object { Note "  $_" }
    node pot/bundle.js 2>&1 | ForEach-Object { Note "  $_" }

    # ---- 8. Commit what the report itself produced.
    #
    # report.js stamps provenance onto the lane output AFTER that lane has already committed, so
    # every proposal reaches git headed "model: pending" and the real figures live only on this
    # machine. Unattended, nobody would notice; on 30 Aug the stamps sat uncommitted until a human
    # ran git by hand. Same for pot.json, which is outside the lanes' allowlist and so is reverted
    # by every lane that touches it.
    # And the wishlist the report re-sorts every run (D111). Left out, it stayed modified after every
    # cycle, which only cost something once a second machine wrote to it: the cloud Sweep's appends
    # then made the next cycle's fast-forward pull refuse, and the cycle ran on stale data.
    # And the book rewritten above (D129): until then it reached git only inside a lane's commit,
    # so a cycle that ran no lane left its own copy uncommitted for the next cycle to throw away.
    git add pot.json pot/positions.json pot/proposals pot/sweeps pot/reviews pot/data-wishlist.md 2>&1 | Out-Null
    # What landed and which Deep dive read it (D127), written by deepdive-due.js. Its own add: a path
    # that does not exist yet would fail the whole add above, and with it this commit.
    if (Test-Path (Join-Path $Repo 'pot/reopened.json')) { git add pot/reopened.json 2>&1 | Out-Null }
    if (git diff --cached --name-only) {
        git commit --quiet -m "pot: provenance stamps and the app bundle for $started"
        Note 'stamps and bundle committed'
        Publish 'stamps and bundle'

        Assert-Merged 'stamps and bundle'
    }
    Note 'cycle complete'
    $completed = $true
}
catch {
    # Without this the 1 Sep 06:00 abort wrote NOTHING after 'scan committed': a terminating error
    # unwound straight past the log to the finally. Anything that kills the cycle now says so in
    # the log, with the line it died on.
    Note "cycle ABORTED: $($_.Exception.Message)"
    Note "  at $($_.InvocationInfo.ScriptName):$($_.InvocationInfo.ScriptLineNumber) - $($_.InvocationInfo.Line.Trim())"
}
finally {
    if ($awake -and -not $awake.HasExited) { Stop-Process -Id $awake.Id -Force -ErrorAction SilentlyContinue }
    Remove-Item $lock -Force -ErrorAction SilentlyContinue
    try { $cycleMutex.ReleaseMutex() } catch { }   # exiting would free it anyway; this frees a waiter now
}
# The exit code has to mean something. It was a flat `exit 0`, so Task Scheduler recorded the
# 1 Sep abort as a success and nothing surfaced it — the lanes' own `exit 1` paths were the only
# way this script could ever report failure. A cycle that did not reach 'cycle complete' is a
# failed cycle, whatever it managed on the way.
if ($completed) { exit 0 }
Note 'cycle did NOT complete - exiting 1'
exit 1
