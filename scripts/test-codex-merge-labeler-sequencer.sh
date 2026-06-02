#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
test_tmp="$(mktemp -d)"

cleanup() {
  rm -rf "$test_tmp"
}
trap cleanup EXIT

mock_bin="${test_tmp}/bin"
mkdir -p "$mock_bin"

cat > "${mock_bin}/curl" <<'MOCK_CURL'
#!/usr/bin/env bash
set -euo pipefail

method="GET"
url=""
next_is_method="false"

for arg in "$@"; do
  if [ "$next_is_method" = "true" ]; then
    method="$arg"
    next_is_method="false"
    continue
  fi

  case "$arg" in
    --request)
      next_is_method="true"
      ;;
    http://* | https://*)
      url="$arg"
      ;;
  esac
done

{
  printf 'METHOD=%s\n' "$method"
  printf 'URL=%s\n' "$url"
  for arg in "$@"; do
    printf 'ARG=%s\n' "$arg"
  done
  printf '%s\n' '---'
} >> "$CODEX_SEQUENCE_TEST_CURL_LOG"

case "$url" in
  */repository/commits/*/merge_requests*)
    printf '%s\n' '[{"iid":100,"state":"merged","target_branch":"main","reference":"!100"}]'
    ;;
  */merge_requests/100/closes_issues*)
    if [ "$CODEX_SEQUENCE_TEST_SCENARIO" = "recovery" ]; then
      printf '%s\n' '[{"iid":5,"project_id":123,"title":"Plugforge 02/19: Already merged","labels":["codex:mr-merged"]}]'
    else
      printf '%s\n' '[{"iid":5,"project_id":123,"title":"Plugforge 02/19: Active done","labels":["codex:mr-created"]}]'
    fi
    ;;
  */issues\?state=opened*)
    case "$CODEX_SEQUENCE_TEST_SCENARIO" in
      active)
        printf '%s\n' '[{"iid":5,"state":"opened","confidential":false,"title":"Plugforge 02/19: Active done","labels":["codex:mr-created"],"weight":0},{"iid":6,"state":"opened","confidential":false,"title":"Plugforge 03/19: Next blocked","labels":["codex:blocked"],"weight":0}]'
        ;;
      no_active | direct_trigger | recovery)
        printf '%s\n' '[{"iid":6,"state":"opened","confidential":false,"title":"Plugforge 03/19: Next blocked","labels":["codex:blocked"],"weight":0},{"iid":7,"state":"opened","confidential":false,"title":"Plugforge 04/19: Later blocked","labels":["codex:blocked"],"weight":0}]'
        ;;
      *)
        printf 'Unknown test scenario: %s\n' "$CODEX_SEQUENCE_TEST_SCENARIO" >&2
        exit 1
        ;;
      esac
    ;;
  */issues\?state=closed*labels=codex%3Amr-merged*)
    case "$CODEX_SEQUENCE_TEST_SCENARIO" in
      recovery)
        printf '%s\n' '[{"iid":5,"state":"closed","confidential":false,"title":"Plugforge 02/19: Already merged","labels":["codex:mr-merged"],"weight":0}]'
        ;;
      *)
        printf '%s\n' '[]'
        ;;
    esac
    ;;
  */issues/5 | */issues/6 | */issues/6/notes)
    printf '%s\n' '{}'
    ;;
  */pipeline)
    printf '%s\n' '{"web_url":"https://gitlab.example/pipelines/42"}'
    ;;
  *)
    printf 'Unexpected mock curl URL: %s\n' "$url" >&2
    exit 1
    ;;
esac
MOCK_CURL
chmod +x "${mock_bin}/curl"

run_labeler() {
  local scenario="$1"
  local trigger_pipeline="$2"
  local log_file="$3"
  local output_file="$4"

  : > "$log_file"
  env \
    PATH="${mock_bin}:${PATH}" \
    CODEX_SEQUENCE_TEST_SCENARIO="$scenario" \
    CODEX_SEQUENCE_TEST_CURL_LOG="$log_file" \
    CI_API_V4_URL="https://gitlab.example/api/v4" \
    CI_COMMIT_BRANCH="main" \
    CI_COMMIT_SHA="abc123" \
    CI_DEFAULT_BRANCH="main" \
    CI_PROJECT_ID="123" \
    CODEX_GITLAB_TOKEN="test-token" \
    CODEX_ISSUE_SEQUENCE_ENABLED="true" \
    CODEX_ISSUE_SEQUENCE_TRIGGER_PIPELINE="$trigger_pipeline" \
    bash "${repo_root}/scripts/codex-merge-labeler.sh" > "$output_file"
}

assert_contains() {
  local file="$1"
  local pattern="$2"
  if ! grep -Fq "$pattern" "$file"; then
    printf 'Expected %s to contain: %s\n' "$file" "$pattern" >&2
    printf '%s\n' "--- ${file} ---" >&2
    cat "$file" >&2
    exit 1
  fi
}

assert_not_contains() {
  local file="$1"
  local pattern="$2"
  if grep -Fq "$pattern" "$file"; then
    printf 'Expected %s not to contain: %s\n' "$file" "$pattern" >&2
    printf '%s\n' "--- ${file} ---" >&2
    cat "$file" >&2
    exit 1
  fi
}

active_log="${test_tmp}/active-curl.log"
active_output="${test_tmp}/active-output.txt"
run_labeler active false "$active_log" "$active_output"
assert_contains "$active_output" "Codex issue sequencing is waiting because 1 open issue(s) already have codex:ready, codex:working, or codex:mr-created."
assert_not_contains "$active_log" "add_labels=codex:ready"

promote_log="${test_tmp}/promote-curl.log"
promote_output="${test_tmp}/promote-output.txt"
run_labeler no_active false "$promote_log" "$promote_output"
assert_contains "$promote_output" "Promoted issue #6 from codex:blocked to codex:ready"
assert_contains "$promote_log" "URL=https://gitlab.example/api/v4/projects/123/issues/6"
assert_contains "$promote_log" "ARG=add_labels=codex:ready"
assert_contains "$promote_log" "ARG=remove_labels=codex:blocked"
assert_not_contains "$promote_log" "URL=https://gitlab.example/api/v4/projects/123/pipeline"

trigger_log="${test_tmp}/trigger-curl.log"
trigger_output="${test_tmp}/trigger-output.txt"
run_labeler direct_trigger true "$trigger_log" "$trigger_output"
assert_contains "$trigger_output" "Triggered Codex issue worker pipeline for issue #6"
assert_contains "$trigger_log" "URL=https://gitlab.example/api/v4/projects/123/pipeline"
assert_contains "$trigger_log" "ARG=variables[][key]=WORKFLOW"
assert_contains "$trigger_log" "ARG=variables[][value]=codex_issue"
assert_contains "$trigger_log" "ARG=variables[][key]=CODEX_ISSUE_WORKER_ENABLED"
assert_contains "$trigger_log" "ARG=variables[][value]=true"
assert_contains "$trigger_log" "ARG=variables[][key]=CODEX_ISSUE_IID"
assert_contains "$trigger_log" "ARG=variables[][value]=6"

recovery_log="${test_tmp}/recovery-curl.log"
recovery_output="${test_tmp}/recovery-output.txt"
run_labeler recovery false "$recovery_log" "$recovery_output"
assert_contains "$recovery_output" "No closing issues still had codex:mr-created; nothing to update."
assert_contains "$recovery_output" "Recovering Codex issue sequencing from latest codex:mr-merged issue #5"
assert_contains "$recovery_output" "Promoted issue #6 from codex:blocked to codex:ready"
assert_contains "$recovery_log" "URL=https://gitlab.example/api/v4/projects/123/issues/6"
assert_contains "$recovery_log" "ARG=add_labels=codex:ready"
assert_contains "$recovery_log" "ARG=remove_labels=codex:blocked"

echo "codex merge-labeler sequencer tests passed"
