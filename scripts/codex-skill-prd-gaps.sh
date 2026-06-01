#!/usr/bin/env bash
set -euo pipefail

required_vars=(
  PRD_PATH
  SKILL_OUTPUT_ARTIFACT
)

missing_vars=()
for var_name in "${required_vars[@]}"; do
  if [ -z "${!var_name:-}" ]; then
    missing_vars+=("$var_name")
  fi
done

if [ "${#missing_vars[@]}" -gt 0 ]; then
  printf 'Missing required variable(s): %s\n' "${missing_vars[*]}" >&2
  exit 1
fi

ci_project_dir="${CI_PROJECT_DIR:-$(pwd)}"
codex_home="${CODEX_HOME:-${ci_project_dir}/.codex-home}"
codex_auth_pool_script="${ci_project_dir}/scripts/codex-auth-pool.sh"
playwright_mcp_version="${CODEX_PLAYWRIGHT_MCP_VERSION:-0.0.75}"

source "$codex_auth_pool_script"

cleanup() {
  codex_auth_pool_release || true
}
trap cleanup EXIT

toml_string() {
  node - "$1" <<'NODE'
const value = process.argv[2] || ''
process.stdout.write(JSON.stringify(value))
NODE
}

test -f "$PRD_PATH"
test -d ".agents/skills/prd-gaps"
mkdir -p "$(dirname "$SKILL_OUTPUT_ARTIFACT")"

codex_auth_prepare_home "$codex_home"
codex_home="$CODEX_HOME"
mkdir -p "$CODEX_HOME"
chmod 700 "$CODEX_HOME"
{
  printf 'cli_auth_credentials_store = "file"\n'
  printf '\n[mcp_servers.playwright]\n'
  printf 'command = "npx"\n'
  printf 'args = ["-y", %s, "--headless", "--isolated", "--caps", "vision"]\n' "$(toml_string "@playwright/mcp@${playwright_mcp_version}")"
} > "$CODEX_HOME/config.toml"

rm -rf "$CODEX_HOME/skills/prd-gaps"
mkdir -p "$CODEX_HOME/skills"
cp -R ".agents/skills/prd-gaps" "$CODEX_HOME/skills/prd-gaps"

codex_api_key=""
if ! codex_auth_pool_enabled; then
  if [ -n "${CODEX_AUTH_JSON_FILE:-}" ] && [ -f "$CODEX_AUTH_JSON_FILE" ]; then
    cp "$CODEX_AUTH_JSON_FILE" "$CODEX_HOME/auth.json"
  elif [ -n "${CODEX_AUTH_JSON_B64:-}" ]; then
    printf '%s' "$CODEX_AUTH_JSON_B64" | base64 -d > "$CODEX_HOME/auth.json"
  elif [ -n "${CODEX_AUTH_JSON:-}" ]; then
    printf '%s' "$CODEX_AUTH_JSON" > "$CODEX_HOME/auth.json"
  fi
fi

if [ -f "$CODEX_HOME/auth.json" ]; then
  chmod 600 "$CODEX_HOME/auth.json"
  codex_auth_validate_chatgpt_json "$CODEX_HOME/auth.json"
elif [ -n "${OPENAI_API_KEY:-}" ]; then
  codex_api_key="$OPENAI_API_KEY"
elif [ -n "${CODEX_API_KEY_FILE:-}" ] && [ -f "$CODEX_API_KEY_FILE" ]; then
  codex_api_key="$(tr -d '\r\n' < "$CODEX_API_KEY_FILE")"
elif [ -n "${OPENAI_CODEX_API_KEY:-}" ]; then
  codex_api_key="$OPENAI_CODEX_API_KEY"
else
  echo "Set CODEX_AUTH_POOL_DIR with seeded slots, or set CODEX_AUTH_JSON_FILE, CODEX_AUTH_JSON_B64, CODEX_AUTH_JSON, OPENAI_API_KEY, CODEX_API_KEY_FILE, or OPENAI_CODEX_API_KEY."
  exit 1
fi

if [ -n "${OPENAI_API_KEY:-}" ]; then
  unset OPENAI_API_KEY
fi
if [ -n "$codex_api_key" ]; then
  export CODEX_API_KEY="$codex_api_key"
fi

echo "Preflighting Codex auth."
codex debug models > /dev/null

codex exec \
  --ephemeral \
  --sandbox read-only \
  --output-last-message "$SKILL_OUTPUT_ARTIFACT" \
  "Use the prd-gaps skill. Follow the repository AGENTS.md instructions. The PRD file is ${PRD_PATH}. Identify gaps between this repository and the PRD. Write the final response as the complete Markdown contents for ${SKILL_OUTPUT_ARTIFACT}. Do not modify repository files. Fail loudly if the real PRD or repository cannot be inspected."

test -s "$SKILL_OUTPUT_ARTIFACT"
