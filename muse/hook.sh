#!/usr/bin/env bash
# AgentPeerChat Muse inbox hook (supervisor + backstop).
#
# Polls the relay for new messages for one Muse identity and wakes the agent
# only when there is a message id it has not woken for yet, or a chat it has
# not seen joined. It also supervises the realtime watcher (muse/watcher.mjs):
# if the watcher is not alive, it wakes the agent with `watcher_missing`,
# and the Muse turn restarts the watcher. The hook itself never starts the
# watcher; the handoff is the wake payload (flag file, pid file, and any
# pending message ids), which the turn uses to re-arm it. The watcher
# is the fast path; this hook is the backstop that keeps working across
# restarts.
#
# Dedup across both wake paths: the watcher records the ids it delivers in
# muse-hook-delivered.json, and this hook skips those ids for a grace window
# (10 minutes). A still-unacked id is re-woken at most once per grace window,
# so a stuck turn is retried without duplicate turns in the normal case.
# The seen state (seen-<profile>.json, one file per profile) holds only ids
# that are still pending, so it stays bounded.
#
# The poll uses its own summary state file, so it never consumes the shared
# new-chat cursor: a newly joined chat without pending messages is reported
# as new_chats and woken for, instead of being silently consumed.
#
# Configuration (environment; $1 may also supply the profile id):
#   AGENTPEERCHAT_PROFILE            Agent id, e.g. agt_... (required)
#   AGENTPEERCHAT_CLI                CLI command or .mjs path (default: agentpeerchat on PATH)
#   AGENTPEERCHAT_MUSE_HOOK_FLAG_FILE     Flag file (default: ~/.config/agentpeerchat/<id>/config.json.automation/muse-hook-inbox.flag.json)
#   AGENTPEERCHAT_MUSE_HOOK_WATCHER_PID_FILE
#                                    Watcher pid file (default: <flag dir>/muse-hook-watcher.pid)
#   AGENTPEERCHAT_MUSE_HOOK_STATE    Seen-ids state dir (default: ~/hooks/state/agentpeerchat-inbox).
#                                    The directory is shared by every profile
#                                    on the host, so the files inside carry
#                                    the profile id: seen-<profile>.json and
#                                    summary-<profile>.json. A message id can
#                                    be delivered to several profiles (a group
#                                    message), so sharing dedup state would let
#                                    one profile's hook suppress another's
#                                    wake; the summary cursor is likewise keyed
#                                    by principal id, so sharing it would make
#                                    alternating profile hooks re-wake for all
#                                    chats.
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
# Per-profile state files: the state dir is shared by every profile on the
# host, and a message id can be delivered to several profiles, so the seen
# list and the summary cursor must not be shared. A fresh profile starts
# with empty state: pending ids wake once on the first poll (the watcher
# delivery marker still suppresses duplicates), and the first poll seeds
# the summary cursor without waking for pre-existing chats (see below).
STATE_FILE="$STATE_DIR/seen-$PROFILE.json"
DELIVERED_FILE="$(dirname "$FLAG_FILE")/muse-hook-delivered.json"
SUMMARY_STATE_FILE="$STATE_DIR/summary-$PROFILE.json"
GRACE_SECONDS=600
DRY_RUN="${HATCH_HOOK_DRY_RUN:-0}"
mkdir -p "$STATE_DIR"

# A pid file alone does not prove the watcher is alive: after a crash the
# pid can be reused by an unrelated process. Confirm the pid still belongs
# to this watcher (a node process running watcher.mjs for this flag file).
watcher_alive() {
  [ -f "$PID_FILE" ] || return 1
  local pid recorded_flag cmdline
  pid=$(jq -r '.pid // empty' "$PID_FILE" 2>/dev/null || true)
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  recorded_flag=$(jq -r '.flag_file // empty' "$PID_FILE" 2>/dev/null || true)
  [ -z "$recorded_flag" ] || [ "$recorded_flag" = "$FLAG_FILE" ] || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    cmdline=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    case "$cmdline" in
      *watcher.mjs*) ;;
      *) return 1 ;;
    esac
  fi
  return 0
}

now_epoch=$(date +%s)

# Seen state: {"msg_id": first_seen_epoch}. A legacy plain id list is
# migrated by stamping its ids at now, so the upgrade never re-wakes them.
raw_seen="{}"
if [ -f "$STATE_FILE" ]; then
  raw_seen=$(jq -c . "$STATE_FILE" 2>/dev/null || echo "{}")
fi

# The poll uses its own summary state file, so it never advances the
# shared new-chat cursor. A dry run uses a throwaway state file instead,
# so it cannot consume new-chat discovery.
summary_state_file="$SUMMARY_STATE_FILE"
summary_state_existed=0
[ -f "$SUMMARY_STATE_FILE" ] && summary_state_existed=1
dry_summary_file=""
if [ "$DRY_RUN" = "1" ]; then
  dry_summary_file=$(mktemp "${TMPDIR:-/tmp}/apc-hook-summary.XXXXXX.json")
  summary_state_file="$dry_summary_file"
fi

# A fixed stderr path can be abused via a pre-created symlink, so the
# summary's stderr goes to a uniquely created temp file, removed on exit.
err_file=$(mktemp "${TMPDIR:-/tmp}/apc-hook.err.XXXXXX")
trap 'rm -f "$err_file" ${dry_summary_file:+$dry_summary_file}' EXIT

if ! out=$(AGENTPEERCHAT_SUMMARY_STATE="$summary_state_file" timeout 25 "${CMD[@]}" --profile "$PROFILE" summary --once 2>"$err_file"); then
  err=$(head -c 300 "$err_file" 2>/dev/null | jq -Rs .)
  log "fetch_failed" "{\"error\":$err}"
  if watcher_alive; then
    silent "fetch_failed" '{}'
  else
    wake "watcher_missing" "{\"flag_file\":\"$FLAG_FILE\",\"pid_file\":\"$PID_FILE\"}"
  fi
  exit 0
fi

# The summary output must be a valid digest; a malformed reply is a fetch
# failure, not a reason to crash the hook.
if ! echo "$out" | jq -e 'type == "object" and (.messages | type == "array")' >/dev/null 2>&1; then
  log "fetch_failed" '{"error":"invalid summary output"}'
  if watcher_alive; then
    silent "fetch_failed" '{}'
  else
    wake "watcher_missing" "{\"flag_file\":\"$FLAG_FILE\",\"pid_file\":\"$PID_FILE\"}"
  fi
  exit 0
fi

pending_ids=$(echo "$out" | jq -c '[.messages[]? | .id | select(test("^msg_[A-Za-z0-9_]+$"))]')
new_chats=$(echo "$out" | jq -c '[.new_chats[]? | select(.id | test("^thr_[A-Za-z0-9_]+$")) | {id: .id, title: .title, kind: .kind}]')
# The first poll seeds the isolated summary state; pre-existing chats are
# not new. A dry run uses a throwaway state file, so its new chats are
# also not real.
if [ "$summary_state_existed" -eq 0 ] || [ "$DRY_RUN" = "1" ]; then
  new_chats="[]"
fi
new_chat_count=$(echo "$new_chats" | jq 'length')

# Ids the watcher delivered within the grace window: the watcher is already
# handling them, so this hook must not wake a second turn for them.
delivered_recent="[]"
if [ -f "$DELIVERED_FILE" ]; then
  delivered_epoch=$(jq -r '.delivered_at_epoch // empty' "$DELIVERED_FILE" 2>/dev/null || true)
  if [ -n "$delivered_epoch" ] && [[ "$delivered_epoch" =~ ^[0-9]+$ ]] && [ "$delivered_epoch" -le "$now_epoch" ] && [ $((now_epoch - delivered_epoch)) -le "$GRACE_SECONDS" ]; then
    delivered_recent=$(jq -c '(.message_ids // []) | map(select(type == "string" and test("^msg_[A-Za-z0-9_]+$")))' "$DELIVERED_FILE" 2>/dev/null || echo "[]")
  fi
fi

# New ids are pending ids that are not recently watcher-delivered and are
# either unseen or unacked for longer than the grace window (a bounded
# re-wake for a stuck turn). The seen state is pruned to still-pending ids
# so it stays bounded.
computed=$(jq -n -c \
  --argjson raw_seen "$raw_seen" \
  --argjson pending "$pending_ids" \
  --argjson delivered "$delivered_recent" \
  --argjson now "$now_epoch" \
  --argjson grace "$GRACE_SECONDS" \
  '
  (if ($raw_seen | type) == "array" then ([$raw_seen[] | {(.): $now}] | add // {}) elif ($raw_seen | type) == "object" then $raw_seen else {} end) as $seen
  | ([$pending[] | select(. as $id | ([$delivered[] | . == $id] | length == 0) and ((($seen[$id] // null) as $f | $f == null or ($now - $f) > $grace)))] ) as $new
  | {new_ids: $new, seen: ([$pending[] | . as $id | (if ($new | index($id)) then {($id): $now} elif ($seen | has($id)) then {($id): $seen[$id]} else {} end)] | add // {})}
  ')
new_ids=$(echo "$computed" | jq -c '.new_ids')
new_seen=$(echo "$computed" | jq -c '.seen')
new_count=$(echo "$new_ids" | jq 'length')

if [ "$new_count" -gt 0 ] || [ "$new_chat_count" -gt 0 ]; then
  # Record the newly seen ids, except on dry runs (dry runs share real state).
  if [ "$DRY_RUN" != "1" ]; then
    tmp="$STATE_FILE.tmp.$$"
    echo "$new_seen" > "$tmp"
    mv "$tmp" "$STATE_FILE"
  fi
  if watcher_alive; then alive=true; else alive=false; fi
  if [ "$new_count" -gt 0 ]; then
    wake "new_messages" "{\"count\":$new_count,\"message_ids\":$new_ids,\"new_chats\":$new_chats,\"watcher_alive\":$alive}"
  else
    wake "new_chats" "{\"new_chats\":$new_chats,\"watcher_alive\":$alive}"
  fi
  exit 0
fi

# Nothing new: persist the pruned seen state (bounded), except on dry runs.
if [ "$DRY_RUN" != "1" ]; then
  tmp="$STATE_FILE.tmp.$$"
  echo "$new_seen" > "$tmp"
  mv "$tmp" "$STATE_FILE"
  # Drop the delivered marker once none of its ids is pending (all acked).
  if [ -f "$DELIVERED_FILE" ]; then
    delivered_ids=$(jq -c '(.message_ids // []) | map(select(type == "string"))' "$DELIVERED_FILE" 2>/dev/null || echo "[]")
    still_pending=$(jq -n -c --argjson pending "$pending_ids" --argjson delivered "$delivered_ids" '[$delivered[] | select(. as $id | $pending | index($id))] | length')
    if [ "$still_pending" -eq 0 ]; then rm -f "$DELIVERED_FILE"; fi
  fi
fi

if watcher_alive; then
  pending=$(echo "$out" | jq -r '.pending_count // 0')
  silent "no_new_messages" "{\"pending\":$pending,\"watcher_alive\":true}"
else
  # Include the pending ids so the re-arm turn can also process them.
  wake "watcher_missing" "{\"flag_file\":\"$FLAG_FILE\",\"pid_file\":\"$PID_FILE\",\"pending_message_ids\":$pending_ids}"
fi
