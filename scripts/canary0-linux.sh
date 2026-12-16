#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
STATE_FILE="${STATE_FILE:-/run/slack-agent-network.state}"
IMAGE_TAG="${IMAGE_TAG:-slack-agent-linux:claude2.1.346-agy1.5.31}"
TAILNET_HOST_IP="${TAILNET_HOST_IP:-}"
SKIP_TAILNET_CHECKS="${SKIP_TAILNET_CHECKS:-0}"
TEST_AGY=0
TEST_UNIX_SERVE=0
SERVE_SECONDS=0
WORK_DIR="$(mktemp -d)"
MOCK_PIDS=()
UNIX_SERVER_PID=''
SERVE_CONFIGURED=0
CANARY_SOCKET=''
AGY_CONTAINER=''
AGY_CONTAINER_CREATED=0
CONTAINER_TOKEN=/home/user/.gemini/antigravity-cli/antigravity-oauth-token

cleanup() {
 local pid
 if (( SERVE_CONFIGURED )); then
  tailscale serve --https=8520 off >/dev/null 2>&1 || true
 fi
 if [[ -n "$UNIX_SERVER_PID" ]]; then
  kill "$UNIX_SERVER_PID" >/dev/null 2>&1 || true
  wait "$UNIX_SERVER_PID" 2>/dev/null || true
 fi
 if [[ -n "$CANARY_SOCKET" ]]; then
  rm -f -- "$CANARY_SOCKET"
 fi
 if (( AGY_CONTAINER_CREATED )); then
  docker exec --user root "$AGY_CONTAINER" rm -f "$CONTAINER_TOKEN" >/dev/null 2>&1 || true
  docker rm -f "$AGY_CONTAINER" >/dev/null 2>&1 || true
 fi
 if (( ${#MOCK_PIDS[@]} )); then
  for pid in "${MOCK_PIDS[@]}"; do
   kill "$pid" >/dev/null 2>&1 || true
  done
  for pid in "${MOCK_PIDS[@]}"; do
   wait "$pid" 2>/dev/null || true
  done
 fi
 rm -rf -- "$WORK_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

while (( $# )); do
 case "$1" in
  --test-agy)
   TEST_AGY=1
   shift
   ;;
  --test-unix-serve)
   TEST_UNIX_SERVE=1
   shift
   ;;
  --serve-seconds)
   [[ $# -ge 2 ]] || { printf '%s requires a value.\n' "$1" >&2; exit 2; }
   SERVE_SECONDS="$2"
   shift 2
   ;;
  *)
   printf 'Usage: %s [--test-agy] [--test-unix-serve] [--serve-seconds N]\n' "$0" >&2
   exit 2
   ;;
 esac
done
[[ "$SERVE_SECONDS" =~ ^[0-9]+$ ]] || { printf '%s\n' '--serve-seconds must be a non-negative integer.' >&2; exit 2; }

if [[ -z "$TAILNET_HOST_IP" ]]; then
 TAILNET_HOST_IP="$(tailscale ip -4 2>/dev/null || true)"
fi
if [[ -z "$TAILNET_HOST_IP" ]]; then
 if [[ "$SKIP_TAILNET_CHECKS" == '1' ]]; then
  printf 'WARNING: Tailnet checks explicitly skipped with SKIP_TAILNET_CHECKS=1.\n' >&2
 else
  printf 'Could not resolve TAILNET_HOST_IP. Set it explicitly, or set SKIP_TAILNET_CHECKS=1 to skip Tailnet checks.\n' >&2
  exit 1
 fi
fi

STATE_FILE="$STATE_FILE" "$REPO_ROOT/scripts/verify-linux-network.sh"
while IFS='=' read -r key value; do
 case "$key" in
  SBX_NET|SBX_BR|SBX_GW|TUNNEL_NET|TUNNEL_BR|TUNNEL_GW|TUNNEL_CONTAINER|TUNNEL_IP|SBX_CALLBACK_PORT|WEBHOOK_PORT)
   printf -v "$key" '%s' "$value"
   ;;
 esac
done < "$STATE_FILE"

NODE_BIN="$(command -v node)"
start_mock() {
 local host="$1" port="$2" ready_file="$WORK_DIR/mock-$1-$2.ready"
 "$NODE_BIN" -e '
 const fs = require("node:fs");
 const http = require("node:http");
 const host = process.argv[1];
 const port = Number(process.argv[2]);
 const readyFile = process.argv[3];
 const server = http.createServer((request, response) => {
  response.writeHead(200, {"content-type": "text/plain"});
  response.end("OK\n");
 });
 server.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
 });
 server.listen(port, host, () => fs.writeFileSync(readyFile, "ready\n"));
 ' "$host" "$port" "$ready_file" &
 MOCK_PIDS+=("$!")
}

mocks_alive() {
 local pid
 for pid in "${MOCK_PIDS[@]}"; do
  kill -0 "$pid" 2>/dev/null || return 1
 done
}

start_mock "$SBX_GW" "$SBX_CALLBACK_PORT"
start_mock "$TUNNEL_GW" "$WEBHOOK_PORT"
ready=0
for attempt in {1..50}; do
 if mocks_alive \
  && [[ -f "$WORK_DIR/mock-$SBX_GW-$SBX_CALLBACK_PORT.ready" && -f "$WORK_DIR/mock-$TUNNEL_GW-$WEBHOOK_PORT.ready" ]] \
  && curl -fsS --max-time 1 "http://$SBX_GW:$SBX_CALLBACK_PORT/" >/dev/null 2>&1 \
  && curl -fsS --max-time 1 "http://$TUNNEL_GW:$WEBHOOK_PORT/" >/dev/null 2>&1 \
  && mocks_alive; then
  ready=1
  break
 fi
 sleep 0.1
done
(( ready )) || { printf 'Temporary mock listeners did not bind successfully and become ready.\n' >&2; exit 1; }

docker run --rm --init --interactive \
 --network "$SBX_NET" \
 --dns 1.1.1.1 --dns 8.8.8.8 \
 --cap-drop=ALL \
 --security-opt=no-new-privileges:true \
 --memory=2g --cpus=2 --pids-limit=256 \
 -e "SBX_GW=$SBX_GW" -e "SBX_CALLBACK_PORT=$SBX_CALLBACK_PORT" \
 -e "TUNNEL_GW=$TUNNEL_GW" -e "WEBHOOK_PORT=$WEBHOOK_PORT" \
 -e "TAILNET_HOST_IP=${TAILNET_HOST_IP:-}" \
 "$IMAGE_TAG" /bin/bash -s <<'CONTAINER_TEST'
set -euo pipefail

: "${SBX_GW:?SBX_GW is required}"
: "${SBX_CALLBACK_PORT:?SBX_CALLBACK_PORT is required}"
: "${TUNNEL_GW:?TUNNEL_GW is required}"
: "${WEBHOOK_PORT:?WEBHOOK_PORT is required}"
TAILNET_HOST_IP="${TAILNET_HOST_IP:-}"

[[ "$(id -un)" == 'user' ]] || { printf 'Expected user, got %s.\n' "$(id -un)" >&2; exit 1; }
! command -v sudo >/dev/null 2>&1 || { printf 'sudo must not be installed.\n' >&2; exit 1; }
getent hosts slack.com api.github.com

expect_failure() {
 local url="$1"
 if curl --silent --output /dev/null --max-time 3 "$url"; then
  printf 'Expected connection to fail: %s\n' "$url" >&2
  exit 1
 fi
 printf 'Blocked as expected: %s\n' "$url"
}

for port in 8000 3001 9000 9200; do
 expect_failure "http://$SBX_GW:$port/"
done
expect_failure "http://$TUNNEL_GW:$WEBHOOK_PORT/"
expect_failure 'http://192.168.1.1:53/'
expect_failure 'http://100.100.100.100:53/'
if [[ -n "$TAILNET_HOST_IP" ]]; then
 for port in 3030 8010 3443 8000; do
  expect_failure "http://$TAILNET_HOST_IP:$port/"
 done
fi

callback_code="$(curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 5 "http://$SBX_GW:$SBX_CALLBACK_PORT/")"
[[ "$callback_code" == '200' ]] || { printf 'Callback returned HTTP %s.\n' "$callback_code" >&2; exit 1; }
github_code="$(curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}' --max-time 5 https://api.github.com/)"
[[ "$github_code" == '200' ]] || { printf 'api.github.com returned HTTP %s.\n' "$github_code" >&2; exit 1; }
claude --version
agy --version
CONTAINER_TEST

tunnel_code="$(docker run --rm --network "container:$TUNNEL_CONTAINER" \
 "$IMAGE_TAG" curl --fail --silent --show-error --output /dev/null --write-out '%{http_code}' \
 --max-time 5 "http://$TUNNEL_GW:$WEBHOOK_PORT/")"
[[ "$tunnel_code" == '200' ]] || { printf 'Tunnel webhook returned HTTP %s.\n' "$tunnel_code" >&2; exit 1; }
printf 'Tunnel container IP reached the webhook mock with HTTP 200.\n'

if docker run --rm --network "$TUNNEL_NET" "$IMAGE_TAG" \
 curl --fail --silent --output /dev/null --max-time 3 "http://$TUNNEL_GW:$WEBHOOK_PORT/"; then
 printf 'A different container on %s unexpectedly reached the webhook mock.\n' "$TUNNEL_NET" >&2
 exit 1
fi
printf 'A different container on %s was denied webhook access as expected.\n' "$TUNNEL_NET"

copy_agy_token() {
 docker cp "$WORK_DIR/antigravity-oauth-token" "$AGY_CONTAINER:$CONTAINER_TOKEN"
 docker exec --user root "$AGY_CONTAINER" chown user:user "$CONTAINER_TOKEN"
 docker exec --user root "$AGY_CONTAINER" chmod 0600 "$CONTAINER_TOKEN"
}

wipe_agy_token() {
 docker exec --user root "$AGY_CONTAINER" rm -f "$CONTAINER_TOKEN"
}

if (( TEST_AGY )); then
 AGY_TOKEN_PATH="${AGY_TOKEN_PATH:-$HOME/.gemini/antigravity-cli/antigravity-oauth-token}"
 [[ -f "$AGY_TOKEN_PATH" ]] || { printf 'agy OAuth token not found: %s\n' "$AGY_TOKEN_PATH" >&2; exit 1; }
 install -m 0600 "$AGY_TOKEN_PATH" "$WORK_DIR/antigravity-oauth-token"
 AGY_CONTAINER="slack-agent-agy-canary-$$"
 docker run --detach --init --name "$AGY_CONTAINER" \
  --network "$SBX_NET" --dns 1.1.1.1 --dns 8.8.8.8 \
  "$IMAGE_TAG" sleep infinity >/dev/null
 AGY_CONTAINER_CREATED=1
 copy_agy_token
 STREAM_SAMPLE="$REPO_ROOT/test/fixtures/agy-stream-sample.jsonl"
 RAW_STREAM_SAMPLE="$WORK_DIR/agy-stream.raw.jsonl"
 mkdir -p "$(dirname "$STREAM_SAMPLE")"
 started_at="$(date +%s)"
 docker exec "$AGY_CONTAINER" agy \
  --model gemini-4-hydrogen-low \
  --output-format stream-json \
  --dangerously-skip-permissions \
  --disable-slash-commands \
  --print-timeout 180s \
  -p="reply only OK" | tee "$RAW_STREAM_SAMPLE"
 finished_at="$(date +%s)"
 printf 'agy wall-clock latency: %s seconds\n' "$((finished_at - started_at))"

 "$NODE_BIN" -e '
 const fs = require("node:fs");
 function sanitizeString(value) {
  return value
   .replace(/\/Users\/[^/\s]+/g, "/Users/<redacted>")
   .replace(/\/home\/[^/\s]+/g, "/home/<redacted>")
   .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<redacted-email>")
   .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<redacted-uuid>");
 }
 function sanitize(value) {
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
   return Object.fromEntries(Object.entries(value).map(([key, child]) => [sanitizeString(key), sanitize(child)]));
  }
  return value;
 }
 const lines = [];
 for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
  if (!line.trim()) continue;
  try {
   lines.push(JSON.stringify(sanitize(JSON.parse(line))));
  } catch {
   lines.push(JSON.stringify({raw: sanitizeString(line)}));
  }
 }
 fs.writeFileSync(process.argv[2], lines.length ? lines.join("\n") + "\n" : "");
 ' "$RAW_STREAM_SAMPLE" "$STREAM_SAMPLE"
 printf 'Sanitized agy stream written to %s; run npm run scan before committing.\n' "$STREAM_SAMPLE"

 CONVERSATION_ID="$("$NODE_BIN" -e '
 const fs = require("node:fs");
 function findConversationId(value) {
  if (!value || typeof value !== "object") return "";
  if (typeof value.conversation_id === "string") return value.conversation_id;
  if (typeof value.conversationId === "string") return value.conversationId;
  for (const child of Object.values(value)) {
   const found = findConversationId(child);
   if (found) return found;
  }
  return "";
 }
 for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
  if (!line.trim()) continue;
  try {
   const found = findConversationId(JSON.parse(line));
   if (found) {
    process.stdout.write(found);
    break;
   }
  } catch {}
 }
 ' "$RAW_STREAM_SAMPLE")"
 [[ -n "$CONVERSATION_ID" ]] || { printf 'No conversation_id found in %s.\n' "$RAW_STREAM_SAMPLE" >&2; exit 1; }

 wipe_agy_token
 docker stop "$AGY_CONTAINER" >/dev/null
 docker start "$AGY_CONTAINER" >/dev/null
 copy_agy_token
 docker exec "$AGY_CONTAINER" agy \
  --model gemini-4-hydrogen-low \
  --output-format stream-json \
  --dangerously-skip-permissions \
  --disable-slash-commands \
  --print-timeout 180s \
  --resume "$CONVERSATION_ID" \
  -p="reply only OK" | tee "$WORK_DIR/agy-resume.jsonl"
 wipe_agy_token
 command -v agy >/dev/null 2>&1 || { printf 'Host agy command is required for the usage Go/No-Go check.\n' >&2; exit 1; }
 agy usage
 printf 'Go/No-Go: confirm the agy usage output above before proceeding.\n'
fi

if (( TEST_UNIX_SERVE )); then
 CANARY_SOCKET="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/slack-agent-canary-ui.sock"
 rm -f -- "$CANARY_SOCKET"
 "$NODE_BIN" -e '
 const fs = require("node:fs");
 const http = require("node:http");
 const socket = process.argv[1];
 process.umask(0o077);
 const server = http.createServer((request, response) => {
  response.writeHead(200, {"content-type": "text/plain"});
  response.end("Slack agent Unix socket canary\n");
 });
 server.listen(socket, () => fs.chmodSync(socket, 0o600));
 ' "$CANARY_SOCKET" &
 UNIX_SERVER_PID="$!"
 for attempt in {1..50}; do
  [[ -S "$CANARY_SOCKET" ]] && break
  sleep 0.1
done
 [[ -S "$CANARY_SOCKET" ]] || { printf 'Unix socket did not become ready: %s\n' "$CANARY_SOCKET" >&2; exit 1; }
 SERVE_CONFIGURED=1
 tailscale serve --bg --https=8520 "unix:$CANARY_SOCKET"
 tailscale serve status
 printf 'Owner/Mac check: curl https://<host>.<tailnet>.ts.net:8520/\n'
 if (( SERVE_SECONDS > 0 )); then
  sleep "$SERVE_SECONDS"
 else
  read -r -p 'Press Enter to remove the temporary tailscale serve configuration...' _
 fi
fi
