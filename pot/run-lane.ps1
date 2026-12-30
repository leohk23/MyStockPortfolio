# Runs one agent lane unattended, for Windows Task Scheduler.
#
# The agent is given a brief and nothing else. Everything around it — pulling fresh CI data,
# deciding what may be committed, pushing — is deterministic PowerShell, because an agent that
# can write files is fine and an agent that can push whatever it likes is a different risk.
#
#   .\pot\run-lane.ps1 -Brief pot\brief-smoke.md                 # run, commit locally
#   .\pot\run-lane.ps1 -Brief pot\brief-sweep.md -Push           # ...and publish
#   .\pot\run-lane.ps1 -Brief pot\brief-smoke.md -Agent claude
#
# Exit codes: 0 ran (whether or not it changed anything), 1 the agent failed, 2 git failed.

param(
    [string]$Brief = 'pot\brief-smoke.md',
    [ValidateSet('codex', 'claude')][string]$Agent = 'codex',
    # Deep dive only: the name Leo picked. Selection is his, so it is an argument, never something
    # the agent decides for itself — see the top of pot\brief-deepdive.md for why.
    [string]$Ticker,
    [switch]$Push,
    # Pinned, rather than left to whatever ~/.codex/config.toml happens to say that day. Every run
    # on record before 8 Sep 2026 was gpt-5.6-sol; a change to the global default would change the
    # experiment without changing the repo, and the provenance stamp would be the only place it
    # showed. Pass -Model '' to fall back to the codex default deliberately.
    [string]$Model = 'gpt-6-astra',
    # Reasoning effort, empty means "whatever ~/.codex/config.toml says". Pinned the same way and
    # for the same reason as -Model: it is a global setting that changes what a run costs and how
    # it thinks, with nothing in the repo to show which one produced a given output. The ledger
    # reads the actual value back out of the session log, so an override here is visible after the
    # fact rather than only at the moment somebody typed it.
    [string]$Effort = '',
    [string]$Repo = 'C:\Users\leohk\MyStockPortfolio'
)

$ErrorActionPreference = 'Continue'
Set-Location $Repo
$started = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$log = 'pot\run-log.txt'
function Note($msg) {
    $line = "$((Get-Date).ToUniversalTime().ToString('HH:mm:ss'))  $msg"
    Write-Output $line
    Add-Content -Path $log -Value $line -Encoding utf8
}
Add-Content -Path $log -Value "`n=== $started  $Agent  $Brief ===" -Encoding utf8

# Fresh CI data first — the whole point of the free lane is that the agent reads current numbers.
# ff-only: a scheduled task must never be the thing that resolves a merge.
git pull --ff-only --quiet origin main 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Note 'git pull failed (diverged, ahead, or offline) - continuing on local data'; }

# Only what a lane writes: its three output folders, the three stores the briefs append to, the book,
# and the watchlist. Anything else the agent touches is put back below, not committed. Until D91
# this was `pot/*`, which also matched run-lane.ps1, run-daily.ps1, every pot/*.js, the briefs and
# the scouts' definitions: a lane steered by a web page could rewrite the scripts that run it, and
# the next cycle would execute them outside any sandbox.
$allowed = @('pot/proposals/*', 'pot/reviews/*', 'pot/sweeps/*',
    'pot/data-wishlist.md', 'pot/adjustments.json', 'pot/questions.md', 'pot/positions.json', 'watchlist.json')
# ...except Leo's own decisions, which are never a lane's to change (D83).
$protected = @('pot/rejections.json')
function LaneMay($p) { [bool]($allowed | Where-Object { $p -like $_ }) -and $protected -notcontains $p }

# Every changed path, a rename by its new name. -uall lists a new file by name rather than its
# folder, so it can be removed by name; git quotes a path with a space in it, and Windows allows no
# quote inside a name.
function Changed { git -c core.quotePath=false status --porcelain -uall | ForEach-Object { ($_.Substring(3) -replace '^.* -> ', '').Trim('"') } }
function ReadBytes($p) { $f = Join-Path $Repo $p; if (Test-Path -LiteralPath $f -PathType Leaf) { ,[IO.File]::ReadAllBytes($f) } }
function Hooks { Get-ChildItem .git/hooks -File -ErrorAction SilentlyContinue | ForEach-Object { ".git/hooks/$($_.Name)" } }

# Whatever was already modified before the agent started is NOT the agent's doing, and must
# survive. The revert below exists to stop a stray agent edit reaching a commit; on 30 Aug it
# instead threw away an hour of uncommitted work in signals.js that a human had in progress,
# because it could not tell the two apart. Now it can: only files that were clean going in are
# candidates for reverting.
$dirtyBefore = @(Changed)

# What the agent may not change but a checkout cannot restore is copied now and put back, byte for
# byte, after it (D91):
#   - Leo's uncommitted work outside the allowlist. Exempt from the revert, so a lane could rewrite a
#     script he had open and the next cycle would run it.
#   - git's own config and hooks. The config can name programs git runs (core.fsmonitor on every
#     status, a credential helper on push), a hook is one, and the git commands below, then
#     run-daily's, would run them outside the agent's sandbox.
$snapshot = @{}
foreach ($p in @('.git/config') + @(Hooks) + @($dirtyBefore | Where-Object { -not (LaneMay $_) })) { $snapshot[$p] = ReadBytes $p }
# And where history stood: an agent that can run git could stage or commit an edit itself.
$headBefore = git rev-parse HEAD
$branchBefore = git symbolic-ref -q HEAD

$prompt = if ($Ticker) { "Follow the instructions in $Brief for $Ticker" }
          else { "Follow the instructions in $Brief" }
Note "prompt: $prompt"
# The brief goes in with the prompt rather than being left for the agent to open (8 Nov). Opened as a
# tool output it was 15-23% of what astra's Deep dive draft sent: Windows PowerShell's Get-Content
# misread its UTF-8 on the first try, so it was read twice, and the compaction every draft reaches
# dropped it, so it was read again. Codex keeps the prompt through a compaction. It goes on stdin,
# because the Deep dive's brief is 58KB against Windows's 32,767-character command line.
# The first line stays the prompt above, which pot/report.js reads to tell a lane run from any other.
try { $briefText = [IO.File]::ReadAllText((Join-Path $Repo $Brief), [Text.Encoding]::UTF8) }
catch { Note "cannot read ${Brief}: $($_.Exception.Message)"; exit 1 }
$message = "$prompt. Its text is below, read from the file when this run began, so you do not need to open it.`n`n$briefText"
# Windows PowerShell 5.1 writes to a program's stdin in $OutputEncoding (ASCII: every £, € and —
# arrives as ?) and puts the console's input encoding's byte-order mark in front, which would hide
# the prompt's first line from report.js. Probed 8 Nov: Task Scheduler's console is code page 437,
# and only both set to UTF-8 without a BOM delivered the brief byte for byte. Put back after the agent.
$OutputEncoding = New-Object Text.UTF8Encoding $false
$consoleIn = try { [Console]::InputEncoding } catch { $null }
try { [Console]::InputEncoding = $OutputEncoding } catch { }

if ($Agent -eq 'codex') {
    $modelArgs = if ($Model) { @('--model', $Model) } else { @() }
    if ($Effort) { $modelArgs += @('-c', "model_reasoning_effort=""$Effort""") }
    # No Codex memory in a lane (D151): it put notes from Leo's own Codex chats into every run, from
    # outside the repo. For this call only, so those chats keep theirs. The first setting stops the
    # lane reading memory, the second stops its run being summarised into it.
    $modelArgs += @('-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false')
    # `-`: the prompt is read from stdin.
    $message | codex exec --cd $Repo --sandbox workspace-write @modelArgs `
        --output-last-message pot\last-message.txt - 2>&1 |
        Select-Object -Last 3 | ForEach-Object { Note "  $_" }
} else {
    # -Model defaults to a codex model name, so only pass it on when it is plainly a Claude one.
    # `claude --model gpt-6-astra` is the quiet way to get a confusing failure.
    $claudeArgs = if ($Model -and $Model -notmatch '^(gpt|o[0-9])') { @('--model', $Model) } else { @() }
    # Same -Effort as Codex gets, as Claude's own flag (low, medium, high, xhigh, max). Leo, 25 Oct:
    # high for Opus and astra both.
    if ($Effort) { $claudeArgs += @('--effort', $Effort) }
    # Headless, nobody can approve a prompt, so without an explicit allowlist every shell command is
    # refused — probed 11 Sep: "The command needs your approval to run". The deep dive would have run
    # blind, unable to read prices.json or run node, and spent the allowance producing nothing.
    #
    # NOT --dangerously-skip-permissions: the CLI itself recommends that only for sandboxes with no
    # internet access, and this lane does web research on a connected machine. The allowlist is the
    # tools a lane actually uses. Git publishing is denied because run-lane owns it: the lane's
    # allowlist-revert below only contains FILE writes, and a push would escape it entirely.
    #
    # Narrowed 12 Sep (D67). A lane reads web pages, and a page can carry instructions. The old list
    # allowed ALL of Bash and PowerShell with four prefix denies, which `git -C . push` or any
    # PowerShell command walked past. Now: only the commands 40 lane transcripts actually used, no
    # PowerShell, no curl (WebFetch covers research), and credential stores denied by path — probed:
    # a path deny also blocks `cat` of that path. Refused commands fail the call; the lane adapts.
    # ponytail: `node -e` stays allowed (57 of ~100 lane commands) and node can read any file and
    # open a socket, so this narrows the door, it does not shut it. Shutting it means running lanes
    # as a separate Windows user with no access to this profile.
    $allow = 'Read Write Edit Glob Grep WebFetch WebSearch ' +
        'Bash(node *) Bash(grep *) Bash(sed -n *) Bash(head *) Bash(tail *) Bash(ls *) Bash(wc *) ' +
        'Bash(cat *) Bash(date *) Bash(git status*) Bash(git log *) Bash(git diff *) Bash(git show *)'
    $deny = 'Bash(git push*) Bash(git commit*) Bash(git reset*) Bash(rm *) ' +
        'Read(~/.codex/**) Read(~/.claude/**) Read(~/.ssh/**) Read(~/.git-credentials) Read(~/AppData/**) Read(./.holdings-key) Read(./.claude-token) Read(./.vapid-key) Read(./.ibkr-flex) Read(./.ibkr-dividends.json) ' +
        'Edit(./.git/**)'
    # AGENTS.md is not passed: Claude Code now loads it from the working folder by itself, as Codex
    # does. D64 passed it with --append-system-prompt-file when it did not, and by 8 Nov that was a
    # second copy, about 28k tokens on every call (D116; probed on 2.1.280: 21k outside the repo,
    # 49k inside, 77k inside with the flag). The briefs say it "is already in your context".
    # Unattended runs need a login that does not lapse. The interactive OAuth session expired on
    # 16 Sep after a day with no interactive use and could not refresh headless (D72). A long-lived
    # token from `claude setup-token`, saved to the gitignored .claude-token, is passed for this
    # call only; without the file the CLI's own login is used, as before.
    $tokenFile = Join-Path $Repo '.claude-token'
    if (Test-Path $tokenFile) {
        $env:CLAUDE_CODE_OAUTH_TOKEN = (Get-Content $tokenFile -Raw).Trim()
        # A stored interactive login wins over the token: probed 16 Sep, a deliberately invalid token
        # still worked while ~/.claude held a valid login, and failed with 401 once it did not. So the
        # token only protects a lane that cannot see that login - its own config folder holds none.
        # Transcripts then land in ~/.claude-lanes/projects, which pot/report.js also reads.
        $env:CLAUDE_CONFIG_DIR = Join-Path $env:USERPROFILE '.claude-lanes'
        New-Item -ItemType Directory -Force -Path $env:CLAUDE_CONFIG_DIR | Out-Null
    }

    # Subagents: only the lane's own scout, never a built-in (D75, D76). Headless, the Agent tool
    # needs no approval, and on 17-18 Sep the lanes fanned out into 155 general-purpose subagents on
    # Opus - some spawning more - which emptied the 5-hour window and produced nothing. Now:
    #   sweep    -> scout          (Haiku, web only: discovery lookups)
    #   deepdive -> scout-filings  (Sonnet, web only: one figure from the issuer's own documents)
    #   review   -> none
    # Neither scout has the Agent tool, so neither can nest. Every built-in type is denied by name:
    # denying general-purpose alone leaves `claude`, a second catch-all. The definitions are versioned
    # in pot/agents and copied into the lanes-only config WITHOUT a BOM - PowerShell 5.1's
    # -Encoding utf8 writes one, the frontmatter then does not parse, and the agent silently does
    # not exist (found 19 Sep, after three failed registrations). Scouts exist only in the lanes'
    # own config folder, so without .claude-token (lanes on the interactive config) Agent is denied.
    # The per-run COUNT (at most 3, at most 3 at once) is a brief rule: the CLI has no hard cap.
    $laneName = ($Brief -replace '.*brief-', '') -replace '\.md$', ''
    # The Deep dive's second reader (D95) completes research from the same filings, so the same scout.
    $scoutFor = @{ sweep = 'scout'; deepdive = 'scout-filings'; examine = 'scout-filings' }
    $builtinAgents = 'Agent(general-purpose) Agent(claude) Agent(Explore) Agent(Plan) Agent(claude-code-guide) Agent(statusline-setup)'
    $scout = $scoutFor[$laneName]
    if ($scout -and $env:CLAUDE_CONFIG_DIR -and $env:CLAUDE_CONFIG_DIR -like '*.claude-lanes') {
        $agentsDir = Join-Path $env:CLAUDE_CONFIG_DIR 'agents'
        New-Item -ItemType Directory -Force -Path $agentsDir | Out-Null
        $noBom = New-Object Text.UTF8Encoding $false
        foreach ($src in Get-ChildItem (Join-Path $Repo 'pot/agents') -Filter '*.md') {
            # No BOM and LF endings: the frontmatter parser was proven on exactly that shape, and git
            # may check these files out with CRLF.
            $text = [IO.File]::ReadAllText($src.FullName).TrimStart([char]0xFEFF) -replace "`r`n", "`n"
            [IO.File]::WriteAllText((Join-Path $agentsDir $src.Name), $text, $noBom)
        }
        $allow += " Agent($scout)"
        $deny = "$builtinAgents $deny"
        Note "  subagents: $scout only (built-ins denied)"
    } else {
        $deny = "Agent Task $deny"
    }
    $toolArgs = @('--allowedTools', $allow, '--disallowedTools', $deny)

    # JSON rather than text so the run's cost is recorded (D76): `total_cost_usd` and the models in
    # it, subagents included - that is what a future per-lane --max-budget-usd will be calibrated
    # from. On a subscription it is a usage measure, not a bill. The result's last lines are still
    # logged, so a session-limit refusal still reaches Note-ClaudeLimit in run-daily.ps1.
    # No prompt argument: with none, -p reads it from stdin.
    $raw = $message | claude -p --permission-mode acceptEdits @claudeArgs @toolArgs `
        --output-format json 2>&1 | Out-String
    $code = $LASTEXITCODE
    $jsonLine = ($raw -split "`r?`n" | Where-Object { $_.TrimStart().StartsWith('{') } | Select-Object -Last 1)
    $parsed = $null
    if ($jsonLine) { try { $parsed = $jsonLine | ConvertFrom-Json } catch { $parsed = $null } }
    if ($parsed) {
        ("$($parsed.result)" -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 3) | ForEach-Object { Note "  $_" }
        $models = if ($parsed.modelUsage) { ($parsed.modelUsage | Get-Member -MemberType NoteProperty).Name -join ', ' } else { '?' }
        Note ("  cost: {0:N2} USD-equivalent, {1} turns; models: {2}" -f [double]$parsed.total_cost_usd, $parsed.num_turns, $models)
    } else {
        ($raw -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 3) | ForEach-Object { Note "  $_" }
    }
    $global:LASTEXITCODE = $code
}
$agentExit = $LASTEXITCODE
if ($consoleIn) { try { [Console]::InputEncoding = $consoleIn } catch { } }

# Put the snapshot back before git runs again, a failed agent included, and remove any hook it added.
foreach ($p in @(Hooks)) { if (-not $snapshot.ContainsKey($p)) { $snapshot[$p] = $null } }
$putBack = @(foreach ($kv in $snapshot.GetEnumerator()) {
    $now = ReadBytes $kv.Key
    if ($null -eq $kv.Value -and $null -eq $now) { continue }
    if ($null -ne $kv.Value -and $null -ne $now -and [Convert]::ToBase64String($now) -eq [Convert]::ToBase64String($kv.Value)) { continue }
    $f = Join-Path $Repo $kv.Key
    if ($null -eq $kv.Value) { Remove-Item -LiteralPath $f -Force } else { [IO.File]::WriteAllBytes($f, $kv.Value) }
    $kv.Key
})
if ($putBack) { Note "put back what the agent may not change: $($putBack -join ', ')" }
# No lane has a reason to touch git itself, so one that did was steered, and none of its work is kept.
$discard = [bool]($putBack -like '.git/*')
if ((git rev-parse HEAD) -ne $headBefore -or (git symbolic-ref -q HEAD) -ne $branchBefore) {
    Note 'the agent moved HEAD - putting it back'
    if ($branchBefore) { git symbolic-ref HEAD $branchBefore 2>&1 | Out-Null }
    $discard = $true
}
if ($discard) { Note 'the agent changed git itself - discarding everything this lane wrote' }
# The index and HEAD back to where the lane began, so the checkout below restores from HEAD, and
# nothing the agent staged can reach the commit. Leo's own staged work stays, unstaged.
git reset --quiet $headBefore 2>&1 | Out-Null

# Revert anything outside the allowlist before staging, so a stray edit cannot ride along. A failed
# agent too: otherwise failing on purpose would leave its edits on disk for the next cycle to run.
# A failed agent loses its allowed writes as well (D108). On 3 Nov a Sweep cut off by Claude's session
# limit left a file still reading PLACEHOLDER, the cycle's stamp commit took it, and the day's real
# Sweep then counted as done.
$failed = $agentExit -ne 0
function Strays { Changed | Where-Object { ($discard -or $failed -or -not (LaneMay $_)) -and $dirtyBefore -notcontains $_ } }
$stray = @(Strays)
if ($stray) {
    $what = if ($failed -or $discard) { 'this lane wrote' } else { 'outside the allowlist' }
    Note "reverting $($stray.Count) file(s) ${what}: $($stray -join ', ')"
    # A checkout restores what git tracks; a file the agent created is simply removed.
    $tracked = @(git -c core.quotePath=false ls-files -- $stray)
    if ($tracked) { git checkout -- $tracked 2>&1 | Out-Null }
    $stray | Where-Object { $tracked -notcontains $_ } |
        ForEach-Object { Remove-Item -LiteralPath (Join-Path $Repo $_) -Force -ErrorAction SilentlyContinue }
    # A revert that fails must not be shrugged off: the point of the allowlist is that nothing
    # outside it reaches a commit, and carrying on regardless commits exactly what it was there to
    # stop. A zero-byte file named U+00B7, committed by accident on 28 Aug from a mangled shell
    # redirect, was enough to break the checkout and take the whole revert down with it. So ask git
    # again rather than trusting each step: a name Windows PowerShell mangled on the way in matches
    # no file, fails nothing, and would otherwise pass as reverted.
    if (@(Strays).Count) { Note "revert failed - refusing to commit files this lane may not have written"; exit 2 }
}
if ($agentExit -ne 0) { Note "agent exited $agentExit"; exit 1 }
if ($discard) { exit 2 }

# A name the Sweep added is dated here, not by the agent: the watchlist table sorts on `added`,
# newest first, and an agent that forgot the field would sink the newest name to the bottom.
if (git status --porcelain -- watchlist.json) { node watchlist-added.js 2>&1 | ForEach-Object { Note "  $_" } | Out-Null }

# Stage only what a lane may write. Leo's uncommitted work elsewhere stays his to commit: it used to
# ride along in the lane's commit under the lane's name, run-daily.ps1 twice. By folder rather than
# by name, so a mangled name cannot drop a file, and one add per path, since git refuses the whole
# add when any one path in it matches nothing.
foreach ($p in $allowed) { git add -- ($p -replace '/\*$', '') 2>&1 | Out-Null }
git reset --quiet -- $protected 2>&1 | Out-Null
$staged = git diff --cached --name-only
if (-not $staged) { Note 'no changes — nothing to commit'; exit 0 }

Note "committing: $($staged -join ', ')"
git commit --quiet -m "pot: $Agent ran $(Split-Path $Brief -Leaf) at $started"
if ($LASTEXITCODE -ne 0) { Note 'git commit failed'; exit 2 }

if ($Push) {
    # The prices CI commits every 15 minutes and a lane takes ten, so origin has almost always moved
    # by the time we get here — every run on 29 Aug failed its push for exactly this reason. Rebase
    # our one commit onto the remote first, which shrinks the race from ten minutes to a second.
    #
    # Only pot/ and watchlist.json are ever staged here, and the CI only ever touches the data JSONs,
    # so there is nothing to collide over in practice. If that ever stops being true, abandon the
    # rebase: an unattended task must not leave a conflicted tree for the next run to trip over.
    # The four files the daily cycle's fetch-prices leaves modified are CI-OWNED, and --autostash
    # must not be trusted with them. It shelves them, rebases fine, then cannot put them back: CI
    # rewrites each one wholesale every fifteen minutes and the local fetch rewrites it wholesale
    # too, so the two overlap on essentially every line. Git keeps the stash and leaves BOTH
    # versions in the working tree. On 2 Sep the deep dive's push landed exactly there and left
    # prices.json unparseable, which then made the daily cycle's own publish fail three times and
    # never ship pot.json - the dashboard showed nothing from that morning.
    #
    # Same remedy as run-daily.ps1's Publish, and the two must stay in step: copy the scratch out,
    # let git take CI's version, copy it back verbatim. No merge attempted, nothing to conflict.
    $ciOwned = @('prices.json', 'history.json', 'intraday.json', 'earnings.json', 'world-history.json', 'fx-history.json', 'forward.json')   # same list as run-daily.ps1
    $saved = @{}
    foreach ($f in $ciOwned) {
        if (git status --porcelain -- $f) {
            $tmp = Join-Path $env:TEMP "pot-lane-scratch-$f"
            Copy-Item $f $tmp -Force
            $saved[$f] = $tmp
        }
    }
    if ($saved.Count) { git checkout --quiet -- @($saved.Keys) 2>&1 | Out-Null }

    git fetch --quiet origin main 2>&1 | Out-Null
    git rebase --quiet --autostash FETCH_HEAD 2>&1 | Out-Null
    $rebaseOk = $LASTEXITCODE -eq 0

    # Retried as run-daily.ps1's Restore-Scratch is: anything reading the file at that instant (an
    # editor, a virus scan) holds a mapped section, and Copy-Item fails with "user-mapped section
    # open". Here it went unretried, and on 4 Nov it threw out of the Deep dive's push, which stopped
    # the cycle before the second reader and the report. Unlike there, a lock that outlasts ten tries
    # does not stop anything: the commit is made, and CI's copy of the file is a valid one to keep.
    foreach ($kv in $saved.GetEnumerator()) {
        $copied = $false
        foreach ($try in 1..10) {
            try { Copy-Item $kv.Value $kv.Key -Force -ErrorAction Stop; $copied = $true; break }
            catch { Start-Sleep -Seconds 1 }
        }
        if ($copied) { Remove-Item $kv.Value -Force -ErrorAction SilentlyContinue }
        else { Note "could not put back $($kv.Key) (locked); keeping CI's copy" }
    }

    # Whatever happened, do not hand the next lane a half-merged tree. `git rebase --autostash`
    # exits 0 when only the stash pop conflicts, so an exit code alone cannot see this - the
    # 2 Sep breakage was pushed and logged as success. Check the index, not the status code.
    $unmerged = @(git diff --name-only --diff-filter=U)
    if ($unmerged.Count) {
        Note "unmerged after rebase, restoring from HEAD: $($unmerged -join ', ')"
        git checkout HEAD -- $unmerged 2>&1 | Out-Null
    }

    if (-not $rebaseOk) {
        # Abort only a rebase that is actually running; blindly aborting cleaned nothing and
        # reported nothing while the log claimed a failed rebase.
        if (Test-Path (Join-Path $Repo '.git/rebase-merge')) { git rebase --abort 2>&1 | Out-Null }
        Note 'rebase onto origin/main failed - aborted, commit stays local'
        exit 0
    }
    git push --quiet origin main 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Note 'git push failed - commit is local, will go with the next run' }
    else { Note 'pushed' }
} else {
    Note 'committed locally (-Push not set)'
}
exit 0
