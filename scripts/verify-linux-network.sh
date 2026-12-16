#!/usr/bin/env bash
set -euo pipefail

STATE_FILE="${STATE_FILE:-/run/slack-agent-network.state}"
VERIFY_WAIT_SECS="${VERIFY_WAIT_SECS:-30}"
[[ "$VERIFY_WAIT_SECS" =~ ^[0-9]+$ ]] || { printf 'VERIFY_WAIT_SECS must be a non-negative integer.\n' >&2; exit 2; }

deadline=$((SECONDS + VERIFY_WAIT_SECS))
failure='network state has not been checked'
while :; do
 failure=''
 if ! systemctl is-active --quiet slack-agent-network.service; then
  failure='slack-agent-network.service is not active'
 elif [[ ! -r "$STATE_FILE" ]]; then
  failure="$STATE_FILE is not readable"
 else
  SBX_NET='' SBX_BR='' SBX_SUBNET='' SBX_GW='' TUNNEL_NET='' TUNNEL_BR='' TUNNEL_GW='' TUNNEL_CONTAINER='' TUNNEL_IP=''
  while IFS='=' read -r key value; do
   case "$key" in
    SBX_NET|SBX_BR|SBX_SUBNET|SBX_GW|TUNNEL_NET|TUNNEL_BR|TUNNEL_GW|TUNNEL_CONTAINER|TUNNEL_IP)
     printf -v "$key" '%s' "$value"
     ;;
   esac
  done < "$STATE_FILE"
  if [[ -z "$SBX_NET" || -z "$SBX_BR" || -z "$SBX_SUBNET" || -z "$SBX_GW" || -z "$TUNNEL_NET" || -z "$TUNNEL_BR" || -z "$TUNNEL_GW" || -z "$TUNNEL_CONTAINER" || -z "$TUNNEL_IP" ]]; then
   failure="$STATE_FILE is incomplete"
  elif ! ip -4 addr show "$SBX_BR" 2>/dev/null | grep -Fq "inet ${SBX_GW}/"; then
   failure="$SBX_BR does not have gateway address $SBX_GW"
  elif ! ip -4 addr show "$TUNNEL_BR" 2>/dev/null | grep -Fq "inet ${TUNNEL_GW}/"; then
   failure="$TUNNEL_BR does not have gateway address $TUNNEL_GW"
  elif ! live_sbx_br="$(docker network inspect "$SBX_NET" --format '{{index .Options "com.docker.network.bridge.name"}}' 2>/dev/null)"; then
   failure="cannot inspect Docker network $SBX_NET"
  elif [[ "$live_sbx_br" != "$SBX_BR" ]]; then
   failure="Docker network $SBX_NET uses bridge $live_sbx_br; state file expects $SBX_BR"
  elif ! live_sbx_subnet="$(docker network inspect "$SBX_NET" --format '{{(index .IPAM.Config 0).Subnet}}' 2>/dev/null)"; then
   failure="cannot inspect subnet for Docker network $SBX_NET"
  elif [[ "$live_sbx_subnet" != "$SBX_SUBNET" ]]; then
   failure="Docker network $SBX_NET has subnet $live_sbx_subnet; state file expects $SBX_SUBNET"
  elif ! live_ip="$(docker inspect "$TUNNEL_CONTAINER" --format "{{with index .NetworkSettings.Networks \"$TUNNEL_NET\"}}{{.IPAddress}}{{end}}" 2>/dev/null)"; then
   failure="cannot inspect Docker container $TUNNEL_CONTAINER"
  elif [[ "$live_ip" != "$TUNNEL_IP" ]]; then
   failure="Docker container $TUNNEL_CONTAINER has IP $live_ip; state file expects $TUNNEL_IP"
  fi
 fi

 if [[ -z "$failure" ]]; then
  exit 0
 fi
 if (( SECONDS >= deadline )); then
  break
 fi
 sleep 1
done

printf 'Network verification failed: %s\n' "$failure" >&2
printf 'Re-run sudo systemctl restart slack-agent-network.service, then retry.\n' >&2
exit 1
