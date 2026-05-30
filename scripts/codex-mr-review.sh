#!/usr/bin/env bash
set -euo pipefail

if [ -z "${CI_MERGE_REQUEST_IID:-}" ]; then
  echo "Not running in a merge request pipeline; skipping Codex review."
  exit 0
fi

required_vars=(
  CI_API_V4_URL
  CI_COMMIT_SHA
  CI_MERGE_REQUEST_IID
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME
  CI_PROJECT_DIR
  CI_PROJECT_ID
  CI_PROJECT_PATH
  CODEX_GITLAB_TOKEN
  OPENAI_API_KEY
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

target_branch="${CI_MERGE_REQUEST_TARGET_BRANCH_NAME}"
base_ref="origin/${target_branch}"
review_file="$(mktemp)"
body_file="$(mktemp)"
notes_file="$(mktemp)"

cleanup() {
  rm -f "$review_file" "$body_file" "$notes_file"
}
trap cleanup EXIT

git fetch --no-tags origin "+refs/heads/${target_branch}:refs/remotes/origin/${target_branch}"

prompt="$(cat <<PROMPT
Review this GitLab merge request against ${base_ref}.

Context:
- Project: ${CI_PROJECT_PATH}
- Merge request: !${CI_MERGE_REQUEST_IID}
- Source branch: ${CI_MERGE_REQUEST_SOURCE_BRANCH_NAME}
- Target branch: ${target_branch}
- Commit SHA: ${CI_COMMIT_SHA}

Use the local checkout and git diff against ${base_ref}. Focus on bugs, behavioral regressions, security or privacy risks, data-loss risks, missing tests for changed behavior, and CI/deployment/configuration risks.

Return Markdown suitable for a single GitLab merge request comment. Put findings first, ordered by severity. Include file and line references when possible. If there are no material findings, say that clearly and mention any residual risks or tests that would still be useful. Do not modify files, run network calls, or post to GitLab; this CI job posts your output.
PROMPT
)"

codex_command=(
  codex
  --ask-for-approval never
  --sandbox read-only
  --cd "$CI_PROJECT_DIR"
)

if [ -n "${CODEX_REVIEW_MODEL:-}" ]; then
  codex_command+=(--model "$CODEX_REVIEW_MODEL")
fi

codex_command+=(
  review
  --base "$base_ref"
  --title "${CI_MERGE_REQUEST_TITLE:-Merge request !${CI_MERGE_REQUEST_IID}}"
  -
)

printf '%s\n' "$prompt" | "${codex_command[@]}" | tee "$review_file"

marker="<!-- codex-review:merge-request:${CI_PROJECT_ID}:${CI_MERGE_REQUEST_IID} -->"
{
  printf '%s\n\n' "$marker"
  printf '_Automated Codex review for `%s` targeting `%s` at `%s`._\n\n' \
    "$CI_MERGE_REQUEST_SOURCE_BRANCH_NAME" \
    "$target_branch" \
    "$CI_COMMIT_SHA"
  cat "$review_file"
} > "$body_file"

max_comment_chars="${CODEX_REVIEW_MAX_COMMENT_CHARS:-60000}"
if ! [[ "$max_comment_chars" =~ ^[0-9]+$ ]]; then
  echo "CODEX_REVIEW_MAX_COMMENT_CHARS must be numeric." >&2
  exit 1
fi

body_chars="$(wc -c < "$body_file" | tr -d ' ')"
if [ "$body_chars" -gt "$max_comment_chars" ]; then
  truncated_body_file="$(mktemp)"
  head -c "$max_comment_chars" "$body_file" > "$truncated_body_file"
  {
    printf '\n\n'
    printf '_Codex review output was truncated to %s characters. See the `%s` job log for the full output._\n' \
      "$max_comment_chars" \
      "${CI_JOB_NAME:-codex_review:merge_request}"
  } >> "$truncated_body_file"
  mv "$truncated_body_file" "$body_file"
fi

notes_url="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/merge_requests/${CI_MERGE_REQUEST_IID}/notes"
auth_header="PRIVATE-TOKEN: ${CODEX_GITLAB_TOKEN}"

curl --fail-with-body --silent --show-error \
  --header "$auth_header" \
  "${notes_url}?per_page=100&sort=desc&order_by=updated_at" > "$notes_file"

existing_note_id="$(
  jq -r --arg marker "$marker" 'first(.[] | select(.body | contains($marker)) | .id) // ""' "$notes_file"
)"

if [ -n "$existing_note_id" ]; then
  curl --fail-with-body --silent --show-error \
    --request PUT \
    --header "$auth_header" \
    --data-urlencode "body@${body_file}" \
    "${notes_url}/${existing_note_id}" > /dev/null
  echo "Updated existing Codex review note ${existing_note_id}."
else
  curl --fail-with-body --silent --show-error \
    --request POST \
    --header "$auth_header" \
    --data-urlencode "body@${body_file}" \
    "$notes_url" > /dev/null
  echo "Posted Codex review note."
fi
