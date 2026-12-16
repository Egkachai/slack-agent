#!/usr/bin/env bash
set -euo pipefail

SBX_NET="${SBX_NET:-slack-sandbox-net}"
SBX_BR="${SBX_BR:-br-slack-sbx}"
SBX_SUBNET="${SBX_SUBNET:-172.30.0.0/24}"
SBX_GW="${SBX_GW:-172.30.0.1}"
SBX_CALLBACK_PORT="${SBX_CALLBACK_PORT:-8521}"
TUNNEL_NET="${TUNNEL_NET:-}"
TUNNEL_CONTAINER="${TUNNEL_CONTAINER:-cloudflare-tunnel}"
WEBHOOK_PORT="${WEBHOOK_PORT:-8522}"
STATE_FILE="${STATE_FILE:-/run/slack-agent-network.state}"

if (( EUID != 0 )); then
 printf 'This script must run as root.\n' >&2
 exit 1
fi

load_state() {
 [[ -r "$STATE_FILE" ]] || return 0
 local key value
 while IFS='=' read -r key value; do
  case "$key" in
   SBX_NET|SBX_BR|SBX_SUBNET|SBX_GW|TUNNEL_NET|TUNNEL_BR|TUNNEL_GW|TUNNEL_CONTAINER|TUNNEL_IP|SBX_CALLBACK_PORT|WEBHOOK_PORT)
    printf -v "$key" '%s' "$value"
    ;;
  esac
 done < "$STATE_FILE"
}

delete_matching_rules() {
 local chain="$1" pat="$2" numbers number
 numbers="$(iptables -w -L "$chain" -n --line-numbers 2>/dev/null | awk -v pat="$pat" 'index($0, pat) && $1 ~ /^[0-9]+$/ {print $1}' | sort -rn)"
 for number in $numbers; do
  iptables -w -D "$chain" "$number"
 done
}

ufw_active() {
 command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'
}

ufw_delete_matching() {
 local pat="$1" numbers number
 numbers="$(ufw status numbered | awk -v pat="$pat" 'index($0, pat) {line=$0; sub(/^[[:space:]]*\[[[:space:]]*/, "", line); sub(/\].*$/, "", line); gsub(/[[:space:]]/, "", line); if (line ~ /^[0-9]+$/) print line}' | sort -rn)"
 for number in $numbers; do
  ufw --force delete "$number"
 done
}

case "${1:-}" in
 --teardown)
  load_state
  delete_matching_rules INPUT SLACK_SBX_INPUT
  delete_matching_rules INPUT slack-agent-webhook
  delete_matching_rules DOCKER-USER SLACK_SBX_FWD
  for chain in SLACK_SBX_INPUT SLACK_SBX_FWD; do
   if iptables -w -L "$chain" >/dev/null 2>&1; then
    iptables -w -F "$chain"
    iptables -w -X "$chain"
   fi
  done
  if ufw_active; then
   ufw_delete_matching slack-agent-callback
   ufw_delete_matching slack-agent-webhook
  fi
  rm -f -- "$STATE_FILE"
  if docker network inspect "$SBX_NET" >/dev/null 2>&1; then
   attached="$(docker network inspect "$SBX_NET" --format '{{len .Containers}}')"
   if [[ "$attached" == "0" ]]; then
    docker network rm "$SBX_NET" >/dev/null
   else
    printf 'Leaving %s in place: containers are still attached.\n' "$SBX_NET" >&2
   fi
  fi
  exit 0
  ;;
 '')
  ;;
 *)
  printf 'Usage: %s [--teardown]\n' "$0" >&2
  exit 2
  ;;
esac

if ! docker network inspect "$SBX_NET" >/dev/null 2>&1; then
 docker network create \
  -o "com.docker.network.bridge.name=$SBX_BR" \
  --ipv6=false \
  --subnet="$SBX_SUBNET" \
  --gateway="$SBX_GW" \
  "$SBX_NET" >/dev/null
fi

tunnel_ready=0
for attempt in {1..45}; do
 running="$(docker inspect "$TUNNEL_CONTAINER" --format '{{.State.Running}}' 2>/dev/null || true)"
 if [[ "$running" == 'true' ]]; then
  if [[ -z "$TUNNEL_NET" ]]; then
   tunnel_networks="$(docker inspect "$TUNNEL_CONTAINER" --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' 2>/dev/null || true)"
   network_count=0
   detected_net=''
   while IFS= read -r network_name; do
    [[ -n "$network_name" ]] || continue
    ((network_count += 1))
    detected_net="$network_name"
   done <<< "$tunnel_networks"
   if (( network_count > 1 )); then
    printf 'Container %s has multiple Docker networks; set TUNNEL_NET to the primary network.\n' "$TUNNEL_CONTAINER" >&2
    exit 1
   elif (( network_count == 1 )); then
    TUNNEL_NET="$detected_net"
   fi
  fi
  if [[ -n "$TUNNEL_NET" ]]; then
   TUNNEL_IP="$(docker inspect "$TUNNEL_CONTAINER" --format "{{with index .NetworkSettings.Networks \"$TUNNEL_NET\"}}{{.IPAddress}}{{end}}" 2>/dev/null || true)"
   if [[ "$TUNNEL_IP" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
    tunnel_ready=1
    break
   fi
  fi
 fi
 if (( attempt < 45 )); then
  sleep 1
 fi
done

if (( ! tunnel_ready )); then
 if [[ -z "$TUNNEL_NET" ]]; then
  printf 'Container %s did not become running with exactly one Docker network within 45 seconds; set TUNNEL_NET explicitly.\n' "$TUNNEL_CONTAINER" >&2
 else
  printf 'Container %s did not become running with an IPv4 address on Docker network %s within 45 seconds.\n' "$TUNNEL_CONTAINER" "$TUNNEL_NET" >&2
 fi
 exit 1
fi

TUNNEL_ID="$(docker network inspect "$TUNNEL_NET" --format '{{.Id}}')"
TUNNEL_BR="br-${TUNNEL_ID:0:12}"
TUNNEL_GW="$(docker network inspect "$TUNNEL_NET" --format '{{(index .IPAM.Config 0).Gateway}}')"
for name in TUNNEL_ID TUNNEL_BR TUNNEL_GW TUNNEL_IP; do
 value="${!name}"
 if [[ -z "$value" || "$value" == '<no value>' ]]; then
  printf 'Could not resolve %s from Docker network %s and container %s.\n' "$name" "$TUNNEL_NET" "$TUNNEL_CONTAINER" >&2
  exit 1
 fi
done

delete_matching_rules INPUT SLACK_SBX_INPUT
delete_matching_rules INPUT slack-agent-webhook
delete_matching_rules DOCKER-USER SLACK_SBX_FWD

for chain in SLACK_SBX_INPUT SLACK_SBX_FWD; do
 if ! iptables -w -L "$chain" >/dev/null 2>&1; then
  iptables -w -N "$chain"
 fi
 iptables -w -F "$chain"
done

iptables -w -A SLACK_SBX_INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -w -A SLACK_SBX_INPUT -d "$SBX_GW" -p tcp --dport "$SBX_CALLBACK_PORT" -j ACCEPT
iptables -w -A SLACK_SBX_INPUT -j DROP

iptables -w -A SLACK_SBX_FWD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for cidr in 100.64.0.0/10 192.168.0.0/16 10.0.0.0/8 172.16.0.0/12 169.254.0.0/16; do
 iptables -w -A SLACK_SBX_FWD -d "$cidr" -j DROP
done
for dns in 1.1.1.1 8.8.8.8; do
 iptables -w -A SLACK_SBX_FWD -d "$dns/32" -p udp --dport 53 -j ACCEPT
 iptables -w -A SLACK_SBX_FWD -d "$dns/32" -p tcp --dport 53 -j ACCEPT
done
iptables -w -A SLACK_SBX_FWD -p tcp -m multiport --dports 80,443,22 -j ACCEPT
iptables -w -A SLACK_SBX_FWD -j DROP

iptables -w -I INPUT 1 -i "$SBX_BR" -j SLACK_SBX_INPUT
iptables -w -I INPUT 2 -i "$TUNNEL_BR" -s "$TUNNEL_IP/32" -d "$TUNNEL_GW" -p tcp --dport "$WEBHOOK_PORT" -m comment --comment slack-agent-webhook -j ACCEPT
iptables -w -I DOCKER-USER 1 -i "$SBX_BR" -j SLACK_SBX_FWD

if ufw_active; then
 if ! ufw status | grep -q slack-agent-callback; then
  ufw allow in on "$SBX_BR" to "$SBX_GW" port "$SBX_CALLBACK_PORT" proto tcp comment slack-agent-callback
 fi
 if ! ufw status | grep -q slack-agent-webhook; then
  ufw allow in on "$TUNNEL_BR" from "$TUNNEL_IP" to "$TUNNEL_GW" port "$WEBHOOK_PORT" proto tcp comment slack-agent-webhook
 fi
fi

umask 022
printf '%s=%s\n' \
 "SBX_NET" "$SBX_NET" \
 "SBX_BR" "$SBX_BR" \
 "SBX_SUBNET" "$SBX_SUBNET" \
 "SBX_GW" "$SBX_GW" \
 "TUNNEL_NET" "$TUNNEL_NET" \
 "TUNNEL_BR" "$TUNNEL_BR" \
 "TUNNEL_GW" "$TUNNEL_GW" \
 "TUNNEL_CONTAINER" "$TUNNEL_CONTAINER" \
 "TUNNEL_IP" "$TUNNEL_IP" \
 "SBX_CALLBACK_PORT" "$SBX_CALLBACK_PORT" \
 "WEBHOOK_PORT" "$WEBHOOK_PORT" > "$STATE_FILE"
chmod 0644 "$STATE_FILE"
