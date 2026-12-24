#!/usr/bin/env bash
# Run one Grok CLI review for committee under the read-only lockdown (same in both trust modes).
#   Usage: grok-review.sh <model> <effort> <prompt> <out_md> <out_err>
# Sourcing this file only defines GROK_ENV and GROK_LOCKDOWN (scripts/grok-smoke-test.sh uses them).
# Exits with grok's status; out_md is left empty on any failure.
set -u

# Turn off the Claude/Cursor compat imports (skills, rules, instructions, MCP servers, hooks) and xAI-managed MCP.
GROK_ENV=(
  GROK_CLAUDE_SKILLS_ENABLED=0 GROK_CLAUDE_RULES_ENABLED=0 GROK_CLAUDE_AGENTS_ENABLED=0
  GROK_CLAUDE_MCPS_ENABLED=0 GROK_CLAUDE_HOOKS_ENABLED=0
  GROK_CURSOR_SKILLS_ENABLED=0 GROK_CURSOR_RULES_ENABLED=0 GROK_CURSOR_AGENTS_ENABLED=0
  GROK_CURSOR_MCPS_ENABLED=0 GROK_CURSOR_HOOKS_ENABLED=0
  GROK_MANAGED_MCPS_ENABLED=0 GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED=0
)
GROK_LOCKDOWN=(
  --permission-mode dontAsk
  --tools 'read_file,grep,list_dir'
  --deny MCPTool --deny Bash --deny Edit --deny Write --deny WebFetch
  --disable-web-search --no-subagents --no-memory
  --sandbox read-only
)
# Must finish within the caller's 30 s `timeout -k` grace.
grok_terminated() {
  trap '' INT TERM
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null
    for _ in {1..15}; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -9 "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
  fi
  : > "$out_md"
  echo "grok-review.sh: terminated before grok finished" >> "$out_err"
  exit 143
}
grok_review() {
  if [ "$#" -ne 5 ]; then
    echo "usage: grok-review.sh <model> <effort> <prompt> <out_md> <out_err>" >&2
    exit 2
  fi
  local model=$1 effort=$2 prompt=$3 out_md=$4 out_err=$5
  : > "$out_err" || { : > "$out_md"; exit 1; }
  : > "$out_md" || { echo "grok-review.sh: cannot write $out_md" >> "$out_err"; exit 1; }

  # An empty cwd outside the reviewed repo keeps the repo's .mcp.json, hooks, skills and instructions from loading.
  work=$(mktemp -d) || { echo "grok-review.sh: mktemp failed" >> "$out_err"; exit 1; }
  pid=
  trap 'rm -rf "$work"' EXIT
  trap 'grok_terminated' INT TERM
  local dir; dir=$(cd "$work" && pwd -P)
  while :; do
    if [ -e "$dir/.git" ]; then
      echo "grok-review.sh: temp dir is inside the git repo $dir; set TMPDIR outside it" >> "$out_err"
      exit 1
    fi
    [ -n "$dir" ] || break
    dir=${dir%/*}
  done

  ( cd "$work" && exec env "${GROK_ENV[@]}" grok -p "$prompt" -m "$model" --reasoning-effort "$effort" "${GROK_LOCKDOWN[@]}" \
      --output-format plain ) < /dev/null > "$out_md" 2>> "$out_err" &
  pid=$!
  wait "$pid"
  rc=$?
  if [ "$rc" != 0 ]; then
    : > "$out_md"
    echo "grok exited non-zero ($rc)" >> "$out_err"
  elif [ ! -s "$out_md" ]; then
    echo "grok exited 0 but produced empty output" >> "$out_err"
  fi
  exit "$rc"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then grok_review "$@"; fi
