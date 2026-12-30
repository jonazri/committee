# Committee

Multi-perspective code review agent for [Claude Code](https://docs.anthropic.com/en/docs/claude-code). Runs parallel code reviews from five AI reviewers, verifies claims, and synthesizes a single structured report.

## How It Works

```
/committee --base main
```

Committee runs five reviewers in parallel inside the `committee-review` workflow:

| Reviewer | Model | Mechanism |
|----------|-------|-----------|
| **Claude** | Latest Claude Opus (`opus`; currently 5.5) | workflow agent (`general-purpose`) + bundled template |
| **Codex** | GPT-6.3 Astra (`gpt-6.3-astra`) | workflow agent runs `codex review` / `codex exec` |
| **Kiro** | Claude Opus 5.5 (`claude-opus-5.5`) | workflow agent runs `kiro-cli chat` |
| **Gemini** | Gemini 4 Neon (High) | workflow agent runs `agy -p --model gemini-4-neon-high` (Neon→Helium retry at default pin) |
| **Grok** | Grok 4.7 (`grok-4.7`, `high` effort) | workflow agent runs `grok -p` under a read-only lockdown |

Model defaults checked on **2026-12-17** against the installed provider catalogs. The Gemini reviewer retries once on `gemini-helium-high` if its default Neon call fails, including on accounts without Neon access (e.g. free tier). Claude uses the latest `opus` alias; verifiers use `sonnet` (currently 5.5), and the optional sixth reviewer uses `fable` (currently 5.2). See [Claude aliases](https://code.claude.com/docs/en/model-config), [OpenAI models](https://developers.openai.com/api/docs/models), [Kiro models](https://kiro.dev/docs/models/available-models/), [Antigravity models](https://antigravity.google/docs/models), and `grok models`.

After the reviewers return, the `committee-review` workflow runs **per-reviewer verifiers** in parallel — one agent each, checking that reviewer's claims against the actual codebase — and returns a structured `{ quorum, degraded, perReviewer }` result. Then the `/committee` skill:
1. **Synthesizes** the verified claims into a deduplicated report with severity ratings, contradiction detection, and a merge verdict
2. Applies **receiving-code-review** evaluation before presenting — adding a layer of skepticism to the reviewers' findings

## Prerequisites

Install and authenticate the reviewer CLIs (the Gemini reviewer uses the Antigravity `agy` CLI; the Grok reviewer uses xAI's Grok Build `grok` CLI):

```bash
# Codex (OpenAI)
npm install -g @openai/codex
codex login

# Kiro (Amazon)
# See https://kiro.dev for installation
kiro-cli login

# Gemini reviewer — Google Antigravity CLI
# Install per https://antigravity.google, then sign in:
agy            # run once interactively to complete OAuth, then exit

# Grok reviewer — xAI Grok Build CLI
# Install per https://github.com/xai-org/grok-build, then:
grok login
# On Linux and WSL its sandbox also needs bubblewrap:
sudo apt install -y bubblewrap

# Claude — already running if you're in Claude Code
```

The Claude reviewer runs as the built-in `general-purpose` agent using committee's bundled prompt template (`prompts/reviewers/claude.md`) — no extra plugin is needed for it. Committee still uses the [superpowers](https://github.com/anthropics/claude-plugins-official) plugin for its *skills* (`receiving-code-review` for findings verification; `/committee-loop` also uses `subagent-driven-development` and `verification-before-completion`), so keep superpowers installed. Note: superpowers 5.1.0 no longer ships a `code-reviewer` agent type — committee does not depend on one.

## Installation

```bash
git clone https://github.com/jonazri/committee.git && cd committee && ./install.sh
```

`install.sh [CONFIG_DIR ...]` symlinks the `committee` and `committee-loop` skills into `<config dir>/skills/` (and the `committee-review` workflow into `<config dir>/workflows/`) for each given config dir, else `${CLAUDE_CONFIG_DIR:-~/.claude}`, so `/committee` and `/committee-loop` are available in every Claude Code session under that config dir. It also adds an allow rule for the committee-loop spawn command (`Bash(bash <clone>/.claude/skills/committee-loop/spawn.sh:*)`) to `permissions.allow` in each `<config dir>/settings.json` — without it, Claude Code's auto mode blocks the spawn, because it launches a detached `--dangerously-skip-permissions` session. Pass `--no-permission-rule` to skip that. Re-running is safe; uninstall with `rm -rf <dir>/skills/committee <dir>/skills/committee-loop <dir>/workflows/committee-review.js` (and remove the rule from `<dir>/settings.json`).

Keep the cloned repo around — the skills are symlinked into it. To update, `git pull` in the clone; no reinstall needed.

`/committee` launches the prepared workflow by its absolute `scriptPath`, so it also works with account config directories that share `skills/` but have no named `workflows/` registration. The workflow symlink remains available for direct named invocation.

### Windows

Install from PowerShell with `.\install.ps1 [-ConfigDir <dir>,...]` (same targets and allow rule as `install.sh`; the symlinks need an elevated shell, or PowerShell 7+ with Developer Mode on). `/committee-loop` runs its detached loop inside **WSL**, because tmux has no native Windows build: invoke it from Claude Code as usual (Git Bash), and `spawn.sh` re-executes itself in WSL. Inside WSL you need `tmux`, `git`, `node`, `claude`, and the reviewer CLIs you want (`kiro-cli`, a Linux build of `codex`, `agy`, `grok`), each logged in from WSL, `bubblewrap` if you use `grok`, plus this repo's `./install.sh` run inside WSL, the `ralph-loop` and `superpowers` plugins in WSL's Claude Code, and a WSL git `user.name` / `user.email`. Disable reviewers you don't have with `--models` (e.g. `{"reviewers":{"gemini":{"enabled":false}}}`). Before the first run, start `claude --dangerously-skip-permissions` once inside WSL and accept the Bypass Permissions disclaimer. Details: the "Windows (via WSL)" notes in `.claude/skills/committee-loop/SKILL.md`.

## Usage

```
/committee                              # Auto-detect scope
/committee --base main                  # Review branch diff from main
/committee --commit abc123              # Review specific commit
/committee abc123..def456               # Review explicit SHA range
/committee --range abc123..def456       # Explicit SHA range (flag form)
/committee #123                         # Review PR #123
/committee "review the auth changes"    # Vague — skill resolves from git history
/committee --files src/auth.ts src/db.ts # Review specific files (not a diff)
/committee --plan docs/plan.md          # Review an implementation plan
/committee --plan plan.md --spec spec.md # Review plan against a spec
```

Optional cross-scope flags (combine with any scope above):

| Flag | Effect |
|------|--------|
| `--trust=auto` / `--trust=read-only` | Pre-selects CLI reviewer trust level, skipping the interactive dialog (used by `/committee-loop` for unattended runs). |
| `--reviewer-model=<model>` | Overrides the Claude reviewer with a Claude alias or full model ID. Defaults to the latest `opus` alias. `/committee-loop` uses `sonnet` from iter-3 on for faster iterations (~3 min vs ~8 min). |
| `--codex-model=<id>` / `--codex-effort=<level>` | Overrides GPT-6.3 Astra / `high`. |
| `--kiro-model=<id>` | Overrides `claude-opus-5.5`. |
| `--grok-model=<id>` / `--grok-effort=<level>` | Overrides `grok-4.7` / `high`. |
| `--gemini-model=<id>` | Overrides the Neon reviewer; an override disables its Helium retry. |
| `--timeout-minutes=<n>` | Gives every CLI reviewer `n` minutes (20–240) per attempt, for a diff too large for the default limits, such as a whole release. |

### File Review (`--files`)

Reviews standalone files for code quality, bugs, design, and security — not as a git diff, but as complete source files. Useful for reviewing files that aren't part of a recent commit, imported code, or generated output.

### Plan Review (`--plan`)

Reviews an implementation plan for completeness, feasibility, task decomposition, architectural soundness, and whether an implementing agent could follow it. Optionally cross-references against a spec file. Review criteria shift from code quality to plan quality:
- Are tasks atomic and actionable?
- Are file paths and code examples concrete?
- Are edge cases and error handling covered?
- Does the plan violate YAGNI?
- Could an implementing agent follow this without ambiguity?

### Trust Level

Before each run, Committee presents a trust dialog:

- **Read-only** (default) — the CLI reviewers can only read. The Gemini reviewer runs `agy` under a fail-closed deny lockdown (repo reads allowed; writes, shell, **and** URL/network fetch denied), Kiro runs from an empty directory with only its read and search tools trusted, Grok runs `grok -p` with only read tools under `--sandbox read-only`, and Codex runs `--sandbox read-only`. Safer for untrusted code (but not exfil-safe — see Security Considerations).
- **Auto Mode** (explicit opt-in, trusted content only) — relaxes the lockdown: the Gemini reviewer may additionally use the network/web, and Codex follows your `~/.codex/config.toml` sandbox (which can allow writes if you widened it). **Gemini, Kiro and Grok still cannot write to or run commands in your repo** — writes and shell are denied in *both* modes (as of 2026-06-23; `--dangerously-skip-permissions` is no longer used). The Claude reviewer inherits the parent session's auto-mode classifier in either mode.

## Committee Loop

Companion skill `/committee-loop` (v1.1) runs iterative review-and-refine cycles. Where `/committee` produces a single report for you to act on, `/committee-loop` spawns a detached Claude Code session in an isolated git worktree that:

1. Runs a `simplify` pre-pass to catch obvious code-quality issues
2. **Iteration 1 — fast mode:** dispatches Claude + Kiro + Codex in parallel (skipping Gemini and Grok); Codex runs at `high` reasoning effort (~3–5 min)
3. **Iteration 2+ — full mode:** uses `/committee` (all 5 reviewers, including Gemini and Grok) for thorough verification
4. Per reviewer, dispatches a parallel verifier subagent that runs concrete bash probes to confirm each claim before any fix is applied
5. Applies only Critical+Important findings that pass a quorum gate (≥2 reviewers OR single reviewer + passing verification probe); rejects unverifiable claims; defers minors to a sidecar
6. Maintains a persistent `.committee-loop-decisions.md` ledger with verification commands and rationale for every decision — prevents thrashing because prior rejections can't be re-opened without new evidence — and feeds each round's REFUTED/SETTLED record back to every reviewer and verifier so settled items aren't re-litigated
7. Exits when zero blocking findings remain — under the default gate that's zero Critical+Important; for spec/plan/doc targets a **soundness gate** (auto-selected, or `--gate soundness`) blocks only on findings that would make an implementer build something incorrect/insecure/non-functional and routes documentation polish to a non-blocking `polish.md` backlog, so large prose targets converge (**SOUNDNESS CLEAN**) instead of exhausting the iteration budget — or when a fix would reverse a prior iteration (convergence detection), and copies the reviewed file back to origin with a commit

Invocation:
```
/committee-loop Review docs/superpowers/specs/my-spec.md
```

Requires `tmux`, `git 2.31+`, `realpath -e` (GNU coreutils), `sha256sum`, and the `ralph-loop` Claude Code plugin. The loop runs unattended — monitor with `tmux attach -t <session>` or walk away.

**Concurrency and memory bounds.** At most `COMMITTEE_MAX_JOBS` (default 2) loops run at once; a spawn beyond the cap exits 75 with a message naming the running jobs, before creating anything. On Linux with a systemd user session each loop runs in its own `committee-job-<job id>.scope` (default `MemoryMax=4G`, `MemorySwapMax=1G`, `CPUQuota=200%`, `TasksMax=2048`, `OOMPolicy=kill`), so a runaway loop is killed alone instead of pushing the host into a global OOM. All values are environment-configurable; see the committee-loop `SKILL.md`. Tests: `scripts/admission-test.sh` (hermetic) and `scripts/job-bounds-smoke.sh` (real scopes, private tmux socket, tiny caps).

## Recommended Settings

Add these to your project's `.claude/settings.local.json` for smooth operation (avoids permission dialogs):

```json
{
  "permissions": {
    "allow": [
      "Bash(*:*)"
    ]
  }
}
```

This allows all Bash commands for this project. Committee's workflow agents run `git`, `codex`, `kiro-cli`, `agy`, `grok`, `cat`, `mktemp`, `rm`, and other standard commands. Without a broad permission, you'll get frequent approval prompts — especially from the CLI reviewer invocations.

If you prefer granular permissions instead of a blanket allow:

```json
{
  "permissions": {
    "allow": [
      "Bash(git:*)",
      "Bash(codex:*)",
      "Bash(kiro-cli:*)",
      "Bash(agy:*)",
      "Bash(gh:*)",
      "Bash(wc:*)",
      "Bash(mktemp:*)",
      "Bash(mkdir:*)",
      "Bash(rm:*)",
      "Bash(cat:*)",
      "Bash(sleep:*)"
    ]
  }
}
```

Note: Even with granular permissions, compound shell commands (pipelines, loops) may still trigger prompts, and so do the Gemini and Grok reviewers, which run through `bash` helper scripts. `Bash(*:*)` is recommended.

## Output Format

Committee produces a structured markdown report:

```
## Committee Code Review

**Scope:** Feature branch (abc123..def456, 5 files changed)
**Reviewers:** Claude, Codex, Kiro, Gemini, Grok

### Critical (Must Fix)
1. **SQL injection in query builder**
   - Flagged by: Codex, Gemini
   - Status: Confirmed
   - Evidence: `src/db.ts:42` — user input passed directly to query
   - Recommendation: Use parameterized queries

### Important (Should Fix)
...

### Minor (Nice to Have)
...

### Contradictions
- **Error handling**: Claude says adequate, Kiro says missing.
  Verification found: ...

### Verdict
**Ready to merge?** With fixes
**Reasoning:** Core logic is sound; SQL injection must be fixed first.
```

## Architecture

```
User session
  └── /committee (skill — scope, precompute diff, trust dialog, synthesis)
        └── committee-review workflow (Workflow tool)
              ├── Review stage (parallel):
              │     ├── Claude  — general-purpose agent + bundled template
              │     ├── Codex   — agent runs codex review / codex exec
              │     ├── Kiro    — agent runs kiro-cli chat
              │     ├── Gemini  — agent runs `agy --model gemini-4-neon-high` (Neon→Helium retry)
              │     └── Grok    — agent runs `grok -p -m grok-4.7` (read-only lockdown)
              ├── Verify stage — one verifier agent per reviewer, streamed as each review completes
              └── returns { quorum, degraded, perReviewer }
                    → skill synthesizes (dedup, contradiction detection, verdict)
```

Key design decisions:
- **Reviewers + verifiers run in a workflow** (not a single orchestrator subagent) — deterministic fan-out via `pipeline()`; the skill keeps scope/diff/trust prep and the final synthesis
- **Per-reviewer verifiers** (not one shared verifier) — smaller context per verifier, parallel execution, better failure isolation
- **Precomputed diffs** — reviewers read from file instead of running `git diff`, eliminating the need for shell access in read-only mode
- **Structured return, not files** — the workflow returns verified claims as data (`{ quorum, degraded, perReviewer }`); the skill synthesizes from that and never parses raw review files

## Timing

| Scope | Expected Duration |
|-------|------------------|
| Single commit | ~5–8 min |
| Branch diff | ~5–8 min |
| SHA range | ~8–10 min |
| PR | ~8–10 min |

Codex is the bottleneck. The workflow's Codex reviewer overrides to `model_reasoning_effort=high` (from any higher global default), typically completing in ~3–5 min, wrapped in a 540s `timeout` (600s for `--files`/`--plan` scope). The other reviewers typically finish in 1–3 min. The minimum quorum is 2 of 5 reviewers — if Codex times out, the review proceeds with the others. For a diff too large for these limits, pass `--timeout-minutes=<n>`.

## Security Considerations

- **Reviewers cannot write or execute in either mode**: Kiro always uses `--trust-tools=fs_read,grep,glob` (no shell or writes) from an empty directory, so the reviewed repo's `.kiro` MCP servers, hooks and agents never load (your own `~/.kiro` ones still do), and the Gemini reviewer runs `agy` under a fail-closed per-run-`HOME` `permissions.allow`/`permissions.deny` lockdown with **no** `--dangerously-skip-permissions`. On agy 1.1.6 the four repo-context read tools must be explicitly allowed; both modes still deny `write_file`/`edit_file`/`replace`/`command`/`run_command` (writes + shell).
- **Grok** runs `grok -p` through `prompts/grok-review.sh`: from an empty directory outside the reviewed repo (so the repo's MCP servers, hooks and skills never load), with grok's Claude/Cursor imports and managed MCP turned off (MCP servers and hooks configured in `~/.grok` itself still load; their MCP tools cannot be called), `dontAsk` permissions, only `read_file`/`grep`/`list_dir`, deny rules for MCP calls, shell, edits, writes and web fetch, and `--sandbox read-only` (bubblewrap on Linux) — identical in both modes. Its reads are not confined either, so the same review-output exfil risk applies.
- **Read-only mode** (default) additionally denies the network/URL exfil tools (`read_url`/`fetch`/`web_search`/`browser_action`) and runs Codex `--sandbox read-only`. Repo reads (`read_file`/`view_file`/`grep_search`/`list_dir`) are explicitly ALLOWED, so this is *safer for untrusted content*, NOT a zero-tool sandbox. **Not exfil-safe:** `agy`'s reads are not filesystem-confined, so a prompt-injected reviewer can read local files (incl. `~/.gemini` creds) and echo them into the review output (accepted risk); the network denials only close the *network* exfil channel.
- **Auto Mode** (explicit opt-in, trusted content only): relaxes the lockdown so the Gemini reviewer may use the network and Codex follows your `~/.codex/config.toml` sandbox (Codex is the only reviewer that could write, and only if you widened that config). Because auto allows the network, a prompt-injected read could be POSTed to a URL — use only for reviewing content you trust.
- **Gemini staged input and `@` tokens**: agy 1.1.1+ ignores stdin when `-p` also supplies a prompt, so the helper stages the fenced artifact under its per-run HOME and tells `read_file` to load it. Any `@path` in that artifact can trigger another unconfined read. In both modes writes/shell are denied, so an `@`-read can't become a write/commit; in read-only the network is denied too, so it can't be fetched to a URL (but can still be echoed into the review output — accepted risk). In auto mode the network is allowed, so an `@`-read could also be POSTed to a URL (accepted trusted-content risk).
- **Branch name injection**: The skill instructs the executing LLM to quote all branch names in bash commands. Defense-in-depth for crafted branch names.

## File Structure

```
.claude/skills/
  committee/SKILL.md                 # /committee skill entry point
  committee-loop/                    # /committee-loop skill (SKILL.md + spawn.sh + admission.sh + inner-agent.md + body scripts)
prompts/
  committee-review.js                # review workflow (reviewers -> per-reviewer verify -> structured return)
  verifier.md                        # Per-reviewer verifier prompt
  reviewers/
    claude.md                        # Claude reviewer prompt template (filled per-scope, dispatched to general-purpose agent)
    kiro.md                          # Kiro review prompt template
    gemini.md                        # Gemini review prompt template (consumed by the agy-backed Gemini reviewer)
CLAUDE.md                            # Project conventions
docs/superpowers/
  specs/                             # Design spec
  plans/                             # Implementation plan
```

## License

MIT
