#!/usr/bin/env bash
set -euo pipefail

CLAUDE_VERSION=2.1.346
CLAUDE_SHA256=b76dfbed1b73751a5485bb8d44ea15325854909ac82010a77143b6210c220d06
AGY_VERSION=1.5.31
AGY_SHA256=e7d3e36a732ab4feca4021f6443ed154999314ae6674a250c7fee2c8acb05aec
IMAGE_TAG="${IMAGE_TAG:-slack-agent-linux:claude2.1.346-agy1.5.31}"

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
CLAUDE_BIN_PATH="${CLAUDE_BIN_PATH:-$HOME/.local/share/claude/versions/$CLAUDE_VERSION}"
AGY_BIN_PATH="${AGY_BIN_PATH:-$HOME/.local/bin/agy}"
CLAUDE_BIN_PATH="$(readlink -f -- "$CLAUDE_BIN_PATH")"
AGY_BIN_PATH="$(readlink -f -- "$AGY_BIN_PATH")"

[[ -f "$CLAUDE_BIN_PATH" ]] || { printf 'Claude binary not found: %s\n' "$CLAUDE_BIN_PATH" >&2; exit 1; }
[[ -f "$AGY_BIN_PATH" ]] || { printf 'agy binary not found: %s\n' "$AGY_BIN_PATH" >&2; exit 1; }

claude_actual="$(sha256sum "$CLAUDE_BIN_PATH" | awk '{print $1}')"
agy_actual="$(sha256sum "$AGY_BIN_PATH" | awk '{print $1}')"
[[ "$claude_actual" == "$CLAUDE_SHA256" ]] || { printf 'Claude SHA-256 mismatch: expected %s, got %s\n' "$CLAUDE_SHA256" "$claude_actual" >&2; exit 1; }
[[ "$agy_actual" == "$AGY_SHA256" ]] || { printf 'agy SHA-256 mismatch: expected %s, got %s\n' "$AGY_SHA256" "$agy_actual" >&2; exit 1; }

BUILD_CONTEXT="$(mktemp -d)"
trap 'rm -rf -- "$BUILD_CONTEXT"' EXIT
cp -- "$CLAUDE_BIN_PATH" "$BUILD_CONTEXT/claude"
cp -- "$AGY_BIN_PATH" "$BUILD_CONTEXT/agy"

docker build \
 --file "$REPO_ROOT/template/Dockerfile.linux" \
 --build-arg "CLAUDE_VERSION=$CLAUDE_VERSION" \
 --build-arg "CLAUDE_SHA256=$CLAUDE_SHA256" \
 --build-arg "AGY_VERSION=$AGY_VERSION" \
 --build-arg "AGY_SHA256=$AGY_SHA256" \
 --tag "$IMAGE_TAG" \
 "$BUILD_CONTEXT"
