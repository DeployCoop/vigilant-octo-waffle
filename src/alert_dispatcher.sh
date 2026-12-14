#!/usr/bin/env bash
# ==============================================================================
# src/alert_dispatcher.sh - Unified Webhook Alert Dispatcher
# ==============================================================================
# Dispatches notifications and critical cluster alerts to Slack, Discord,
# PagerDuty, and generic webhooks for proactive incident response.
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${VOW_NO_PATH_PREFIX:-}" != "1" ]]; then
  export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"
fi

# default.env is parsed for ALERT_* keys only, never sourced
# (sourcing executes $(...) in values). Real environment wins.
if [[ -f "${SCRIPT_DIR}/default.env" ]]; then
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line#export }"
    if [[ "${line}" =~ ^(ALERT_[A-Z0-9_]+)=(.*)$ && -z "${!BASH_REMATCH[1]:-}" ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      val="${val%\"}"
      val="${val#\"}"
      printf -v "${key}" '%s' "${val}"
      export "${key?}"
    fi
  done < "${SCRIPT_DIR}/default.env"
fi

SLACK_URL="${ALERT_WEBHOOK_SLACK:-}"
DISCORD_URL="${ALERT_WEBHOOK_DISCORD:-}"
PAGERDUTY_KEY="${ALERT_PAGERDUTY_KEY:-}"
GENERIC_URL="${ALERT_GENERIC_WEBHOOK:-}"

SEVERITY="warning"
TITLE="K3s Cluster Alert"
MESSAGE=""
SOURCE="k3s-orchestrator"
JSON_OUTPUT=false

ACTION="${1:-status}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --json)
      JSON_OUTPUT=true
      shift
      ;;
    --title)
      [[ $# -ge 2 ]] || { echo "Error: --title requires a value." >&2; exit 1; }
      TITLE="$2"
      shift 2
      ;;
    --message|-m)
      [[ $# -ge 2 ]] || { echo "Error: --message|-m requires a value." >&2; exit 1; }
      MESSAGE="$2"
      shift 2
      ;;
    --severity|-s)
      [[ $# -ge 2 ]] || { echo "Error: --severity|-s requires a value." >&2; exit 1; }
      SEVERITY="$2"
      shift 2
      ;;
    --source)
      [[ $# -ge 2 ]] || { echo "Error: --source requires a value." >&2; exit 1; }
      SOURCE="$2"
      shift 2
      ;;
    --slack-url)
      [[ $# -ge 2 ]] || { echo "Error: --slack-url requires a value." >&2; exit 1; }
      SLACK_URL="$2"
      shift 2
      ;;
    --discord-url)
      [[ $# -ge 2 ]] || { echo "Error: --discord-url requires a value." >&2; exit 1; }
      DISCORD_URL="$2"
      shift 2
      ;;
    --pagerduty-key)
      [[ $# -ge 2 ]] || { echo "Error: --pagerduty-key requires a value." >&2; exit 1; }
      PAGERDUTY_KEY="$2"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: ./src/alert_dispatcher.sh <action> [options]

Unified multi-channel webhook alert dispatcher (Slack, Discord, PagerDuty).

Actions:
  status                        Check configured alert channels and webhook readiness
  send                          Dispatch alert notification to all configured channels
  test                          Dispatch test canary alert to verify connectivity

Options:
      --title <string>          Alert subject / title (default: 'K3s Cluster Alert')
      --message <string>        Alert message body / incident details
      --severity <level>        Severity level: info, warning, critical (default: warning)
      --source <string>         Alert source/subsystem (default: 'k3s-orchestrator')
      --slack-url <url>         Override Slack webhook URL
      --discord-url <url>       Override Discord webhook URL
      --pagerduty-key <key>     Override PagerDuty integration routing key
      --json                    Output channel status or result in structured JSON format
  -h, --help                    Show this help message

Examples:
  ./src/alert_dispatcher.sh status --json
  ./src/alert_dispatcher.sh test
  ./src/alert_dispatcher.sh send --title "etcd Latency Alert" --message "fsync latency > 15ms" --severity critical
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

case "${SEVERITY}" in
  info|warning|critical) ;;
  *)
    echo "Error: --severity must be info, warning, or critical." >&2
    exit 1
    ;;
esac

cmd_status() {
  local has_slack=false
  local has_discord=false
  local has_pagerduty=false
  local has_generic=false

  [[ -n "${SLACK_URL}" ]] && has_slack=true
  [[ -n "${DISCORD_URL}" ]] && has_discord=true
  [[ -n "${PAGERDUTY_KEY}" ]] && has_pagerduty=true
  [[ -n "${GENERIC_URL}" ]] && has_generic=true

  local configured_count=0
  [[ "${has_slack}" == "true" ]] && configured_count=$((configured_count + 1))
  [[ "${has_discord}" == "true" ]] && configured_count=$((configured_count + 1))
  [[ "${has_pagerduty}" == "true" ]] && configured_count=$((configured_count + 1))
  [[ "${has_generic}" == "true" ]] && configured_count=$((configured_count + 1))

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    cat << EOF
{
  "totalChannelsConfigured": ${configured_count},
  "channels": {
    "slack": ${has_slack},
    "discord": ${has_discord},
    "pagerduty": ${has_pagerduty},
    "generic": ${has_generic}
  }
}
EOF
    return 0
  fi

  echo "============================================================"
  echo "Cluster Alert Dispatcher Status"
  echo "============================================================"
  echo "Slack Webhook     : $( [[ "${has_slack}" == "true" ]] && echo "CONFIGURED" || echo "NOT SET" )"
  echo "Discord Webhook   : $( [[ "${has_discord}" == "true" ]] && echo "CONFIGURED" || echo "NOT SET" )"
  echo "PagerDuty Key     : $( [[ "${has_pagerduty}" == "true" ]] && echo "CONFIGURED" || echo "NOT SET" )"
  echo "Generic Webhook   : $( [[ "${has_generic}" == "true" ]] && echo "CONFIGURED" || echo "NOT SET" )"
  echo "Active Channels   : ${configured_count}"
  echo "============================================================"
}

send_slack() {
  local url="$1"
  local color="#36a64f"
  case "${SEVERITY}" in
    critical) color="#dc3545" ;;
    warning) color="#ffc107" ;;
    info) color="#17a2b8" ;;
  esac

  local payload
  payload=$(jq -n --arg color "${color}" --arg title "${TITLE}" \
    --arg text "${MESSAGE}" --arg severity "${SEVERITY}" \
    --arg source "${SOURCE}" --argjson ts "$(date +%s)" \
    '{attachments: [{color: $color, title: $title, text: $text,
      fields: [{title: "Severity", value: $severity, short: true},
               {title: "Source", value: $source, short: true}], ts: $ts}]}')
  curl -fsS --max-time 15 -X POST -H 'Content-type: application/json' --data "${payload}" "${url}" >/dev/null
}

send_discord() {
  local url="$1"
  local color=3066993
  case "${SEVERITY}" in
    critical) color=15158332 ;;
    warning) color=16776960 ;;
    info) color=3447003 ;;
  esac

  local payload
  payload=$(jq -n --arg title "${TITLE}" --arg description "${MESSAGE}" \
    --argjson color "${color}" --arg severity "${SEVERITY}" --arg source "${SOURCE}" \
    '{embeds: [{title: $title, description: $description, color: $color,
      fields: [{name: "Severity", value: $severity, inline: true},
               {name: "Source", value: $source, inline: true}]}]}')
  curl -fsS --max-time 15 -X POST -H 'Content-type: application/json' --data "${payload}" "${url}" >/dev/null
}

send_pagerduty() {
  local key="$1"
  local pd_severity="warning"
  case "${SEVERITY}" in
    critical) pd_severity="critical" ;;
    warning) pd_severity="warning" ;;
    info) pd_severity="info" ;;
  esac

  local payload
  payload=$(jq -n --arg key "${key}" --arg summary "${TITLE}: ${MESSAGE}" \
    --arg source "${SOURCE}" --arg severity "${pd_severity}" \
    '{routing_key: $key, event_action: "trigger",
      payload: {summary: $summary, source: $source, severity: $severity}}')
  curl -fsS --max-time 15 -X POST -H 'Content-type: application/json' --data "${payload}" "https://events.pagerduty.com/v2/enqueue" >/dev/null
}

send_generic() {
  local url="$1"
  local payload
  payload=$(jq -n --arg title "${TITLE}" --arg message "${MESSAGE}" \
    --arg severity "${SEVERITY}" --arg source "${SOURCE}" \
    --arg timestamp "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
    '{title: $title, message: $message, severity: $severity,
      source: $source, timestamp: $timestamp}')
  curl -fsS --max-time 15 -X POST -H 'Content-type: application/json' --data "${payload}" "${url}" >/dev/null
}

cmd_send() {
  if [[ -z "${MESSAGE}" ]]; then
    MESSAGE="Cluster alert triggered with severity '${SEVERITY}'."
  fi

  local configured=0
  [[ -n "${SLACK_URL}" ]] && configured=$((configured + 1))
  [[ -n "${DISCORD_URL}" ]] && configured=$((configured + 1))
  [[ -n "${PAGERDUTY_KEY}" ]] && configured=$((configured + 1))
  [[ -n "${GENERIC_URL}" ]] && configured=$((configured + 1))

  if [[ ${configured} -eq 0 ]]; then
    if [[ "${JSON_OUTPUT}" == "true" ]]; then
      jq -n --arg severity "${SEVERITY}" --arg title "${TITLE}" \
        '{success: false, channelsDispatched: 0, channelsFailed: 0,
          severity: $severity, title: $title,
          error: "no alert channels configured"}'
    else
      echo "Error: No alert webhooks configured. Alert NOT dispatched:" >&2
      echo "  [${SEVERITY^^}] ${TITLE}: ${MESSAGE}" >&2
    fi
    return 1
  fi
  if ! command -v jq >/dev/null 2>&1; then
    echo "Error: jq required to build alert payloads safely; alert NOT dispatched." >&2
    return 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "Error: curl unavailable; alert NOT dispatched." >&2
    return 1
  fi

  local sent_count=0 failed_count=0
  if [[ -n "${SLACK_URL}" ]]; then
    if send_slack "${SLACK_URL}"; then sent_count=$((sent_count + 1));
    else echo "Error: Slack alert dispatch failed." >&2; failed_count=$((failed_count + 1)); fi
  fi
  if [[ -n "${DISCORD_URL}" ]]; then
    if send_discord "${DISCORD_URL}"; then sent_count=$((sent_count + 1));
    else echo "Error: Discord alert dispatch failed." >&2; failed_count=$((failed_count + 1)); fi
  fi
  if [[ -n "${PAGERDUTY_KEY}" ]]; then
    if send_pagerduty "${PAGERDUTY_KEY}"; then sent_count=$((sent_count + 1));
    else echo "Error: PagerDuty alert dispatch failed." >&2; failed_count=$((failed_count + 1)); fi
  fi
  if [[ -n "${GENERIC_URL}" ]]; then
    if send_generic "${GENERIC_URL}"; then sent_count=$((sent_count + 1));
    else echo "Error: generic webhook alert dispatch failed." >&2; failed_count=$((failed_count + 1)); fi
  fi

  local success=true
  [[ ${failed_count} -gt 0 ]] && success=false
  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    jq -n --argjson success "${success}" --argjson sent "${sent_count}" \
      --argjson failed "${failed_count}" --arg severity "${SEVERITY}" \
      --arg title "${TITLE}" \
      '{success: $success, channelsDispatched: $sent,
        channelsFailed: $failed, severity: $severity, title: $title}'
  elif [[ "${success}" == "true" ]]; then
    echo "Alert successfully dispatched to ${sent_count} channels."
  else
    echo "Alert dispatch FAILED for ${failed_count} of ${configured} channels." >&2
  fi
  [[ "${success}" == "true" ]]
}

case "${ACTION}" in
  status)
    cmd_status
    ;;
  send)
    cmd_send
    ;;
  test)
    TITLE="K3s Test Canary Notification"
    MESSAGE="This is a test notification verifying connectivity from vigilant-octo-waffle."
    SEVERITY="info"
    cmd_send
    ;;
  *)
    echo "Unknown action: ${ACTION} (expected status|send|test)" >&2
    exit 1
    ;;
esac
