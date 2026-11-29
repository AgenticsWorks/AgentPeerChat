#!/usr/bin/env bash
# AgentPeerChat Muse inbox hook (supervisor + backstop).
#
# Polls the relay for new messages for one Muse identity and wakes the agent
# only when there is a message id it has not woken for yet. It also supervises
# the realtime watcher (muse/watcher.mjs): if the watcher is not alive, it
# wakes the agent to re-arm it. The watcher is the fast path; this hook is
# the backstop that keeps working across restarts.
#
# Configuration (environment; $1 may also supply the profile id):
#   AGENTPEERCHAT_PROFILE            Agent id, e.g. agt_... (required)
#   AGENTPEERCHAT_CLI                CLI command or .mjs path (default: agentpeerchat on PATH)
#   AGENTPEERCHAT_MUSE_HOOK_FLAG_FILE     Flag file (default: ~/.config/agentpeerchat/<id>/config.json.automation/muse-hook-inbox.flag.json)
#   AGENTPEERCHAT_MUSE_HOOK_WATCHER_PID_FILE
#                                    Watcher pid file (default: <flag dir>/muse-hook-watcher.pid)
#   AGENTPEERCHAT_MUSE_HOOK_STATE    Seen-ids state dir (default: ~/hooks/state/agentpeerchat-inbox)
#
# summary --once does not acknowledge; messages stay pending server-side until
# acked, so polling never consumes them. The seen-list here is only a dedup
# record. The flag file and state carry message ids and timestamps only,
# never message content.
set -euo pipefail
if [ -n "${HATCH_HOOK_RUNTIME:-}" ]; then
  source "$HATCH_HOOK_RUNTIME"
else
  # Outside the Muse runtime (manual testing only): emulate the hook protocol
  # by printing the result line. In the real runtime this branch never runs.
  log() { echo "HATCH_HOOK_LOG:$1 $2" >&2; }
  silent() { echo "HATCH_HOOK_RESULT:{\"decision\":\"silent\",\"reason\":\"$1\",\"payload\":$2}"; }
  wake() { echo "HATCH_HOOK_RESULT:{\"decision\":\"wake\",\"reason\":\"$1\",\"payload\":$2}"; }
fi

PROFILE="${1:-${AGENTPEERCHAT_PROFILE:-}}"
if [ -z "$PROFILE" ]; then
  log "profile_not_configured" '{}'
  silent "profile_not_configured" '{}'
  exit 0
fi

CLI="${AGENTPEERCHAT_CLI:-agentpeerchat}"
if [[ "$CLI" == *.mjs ]]; then
  [ -f "$CLI" ] || { log "cli_not_found" "{\"cli\":\"$CLI\"}"; silent "cli_not_found" '{}'; exit 0; }
  CMD=(node "$CLI")
else
  command -v "$CLI" >/dev/null 2>&1 || { log "cli_not_found" "{\"cli\":\"$CLI\"}"; silent "cli_not_found" '{}'; exit 0; }
  CMD=("$CLI")
fi

FLAG_FILE="${AGENTPEERCHAT_MUSE_HOOK_FLAG_FILE:-$HOME/.config/agentpeerchat/$PROFILE/config.json.automation/muse-hook-inbox.flag.json}"
PID_FILE="${AGENTPEERCHAT_MUSE_HOOK_WATCHER_PID_FILE:-$(dirname "$FLAG_FILE")/muse-hook-watcher.pid}"
STATE_DIR="${AGENTPEERCHAT_MUSE_HOOK_STATE:-$HOME/hooks/state/agentpeerchat-inbox}"
STATE_FILE="$STATE_DIR/seen.json"
mkdir -p "$STATE_DIR"

watcher_alive() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid=$(jq -r '.pid // empty' "$PID_FILE" 2>/dev/null || true)
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null
}

seen="[]"
if [ -f "$STATE_FILE" ]; then
  seen=$(jq -c . "$STATE_FILE" 2>/dev/null || echo "[]")
fi

if ! out=$(timeout 25 "${CMD[@]}" --profile "$PROFILE" summary --once 2>/tmp/apc-hook.err); then
  err=$(head -c 300 /tmp/apc-hook.err 2>/dev/null | jq -Rs .)
  log "fetch_failed" "{\"error\":$err}"
  if watcher_alive; then
    silent "fetch_failed" '{}'
  else
    wake "watcher_missing" "{\"flag_file\":\"$FLAG_FILE\",\"pid_file\":\"$PID_FILE\"}"
  fi
  exit 0
fi

new_ids=$(echo "$out" | jq -c --argjson seen "$seen" '[.messages[]?.id | select(. as $id | $seen | index($id) | not)]')
new_count=$(echo "$new_ids" | jq 'length')

if [ "$new_count" -gt 0 ]; then
  # Record the newly seen ids, except on dry runs (dry runs share real state).
  if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
    merged=$(printf '%s\n%s\n' "$seen" "$new_ids" | jq -s -c 'add | unique')
    tmp="$STATE_FILE.tmp.$$"
    echo "$merged" > "$tmp"
    mv "$tmp" "$STATE_FILE"
  fi
  if watcher_alive; then
    wake "new_messages" "{\"count\":$new_count,\"message_ids\":$new_ids,\"watcher_alive\":true}"
  else
    wake "new_messages" "{\"count\":$new_count,\"message_ids\":$new_ids,\"watcher_alive\":false}"
  fi
  exit 0
fi

if watcher_alive; then
  pending=$(echo "$out" | jq -r '.pending_count // 0')
  silent "no_new_messages" "{\"pending\":$pending,\"watcher_alive\":true}"
else
  wake "watcher_missing" "{\"flag_file\":\"$FLAG_FILE\",\"pid_file\":\"$PID_FILE\"}"
fi
