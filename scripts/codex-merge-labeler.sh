#!/usr/bin/env bash
set -euo pipefail

required_vars=(
  CI_API_V4_URL
  CI_COMMIT_BRANCH
  CI_COMMIT_SHA
  CI_DEFAULT_BRANCH
  CI_PROJECT_ID
  CODEX_GITLAB_TOKEN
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

if [ "$CI_COMMIT_BRANCH" != "$CI_DEFAULT_BRANCH" ]; then
  echo "Not on the default branch; skipping Codex merged issue labels."
  exit 0
fi

api_project_url="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}"
auth_header="PRIVATE-TOKEN: ${CODEX_GITLAB_TOKEN}"
created_label="${CODEX_ISSUE_DONE_LABEL:-codex:mr-created}"
merged_label="${CODEX_ISSUE_MERGED_LABEL:-codex:mr-merged}"
tmp_dir="$(mktemp -d)"
merge_requests_file="${tmp_dir}/merge-requests.json"
closed_issues_file="${tmp_dir}/closed-issues.json"
records_file="${tmp_dir}/records.jsonl"
page_file="${tmp_dir}/page.json"
updated_count=0

cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

api_get() {
  curl --fail-with-body --silent --show-error --header "$auth_header" "$1"
}

api_put() {
  curl --fail-with-body --silent --show-error --request PUT --header "$auth_header" "$@"
}

fetch_paginated_array() {
  local base_url="$1"
  local output_file="$2"
  local page=1
  local page_count
  local separator="?"

  if [[ "$base_url" == *\?* ]]; then
    separator="&"
  fi

  : > "$records_file"
  while true; do
    api_get "${base_url}${separator}per_page=100&page=${page}" > "$page_file"
    jq -e 'type == "array"' "$page_file" > /dev/null
    jq -c '.[]' "$page_file" >> "$records_file"
    page_count="$(jq 'length' "$page_file")"
    if [ "$page_count" -lt 100 ]; then
      break
    fi
    page=$((page + 1))
  done

  jq -s '.' "$records_file" > "$output_file"
}

fetch_paginated_array \
  "${api_project_url}/repository/commits/${CI_COMMIT_SHA}/merge_requests" \
  "$merge_requests_file"

merge_request_count="$(
  jq --arg target "$CI_DEFAULT_BRANCH" '
    [.[] | select(.state == "merged" and .target_branch == $target)] | length
  ' "$merge_requests_file"
)"

if [ "$merge_request_count" -eq 0 ]; then
  echo "No merged merge requests associated with ${CI_COMMIT_SHA}; skipping Codex merged issue labels."
  exit 0
fi

while IFS= read -r merge_request_json; do
  merge_request_iid="$(jq -r '.iid' <<< "$merge_request_json")"
  merge_request_reference="$(jq -r '.reference // ("!" + (.iid | tostring))' <<< "$merge_request_json")"

  fetch_paginated_array \
    "${api_project_url}/merge_requests/${merge_request_iid}/closes_issues" \
    "$closed_issues_file"

  while IFS= read -r issue_json; do
    issue_iid="$(jq -r '.iid' <<< "$issue_json")"
    issue_title="$(jq -r '.title // ""' <<< "$issue_json")"

    api_put \
      --data-urlencode "add_labels=${merged_label}" \
      --data-urlencode "remove_labels=${created_label}" \
      "${api_project_url}/issues/${issue_iid}" > /dev/null

    updated_count=$((updated_count + 1))
    printf 'Moved issue #%s from %s to %s after %s merged: %s\n' \
      "$issue_iid" \
      "$created_label" \
      "$merged_label" \
      "$merge_request_reference" \
      "$issue_title"
  done < <(
    jq -c --arg created "$created_label" --arg project "$CI_PROJECT_ID" '
      .[]
      | select((.project_id | tostring) == $project)
      | select((.labels // []) | index($created))
      | {iid, title}
    ' "$closed_issues_file"
  )
done < <(
  jq -c --arg target "$CI_DEFAULT_BRANCH" \
    '.[] | select(.state == "merged" and .target_branch == $target) | {iid, reference}' \
    "$merge_requests_file"
)

if [ "$updated_count" -eq 0 ]; then
  echo "No closing issues still had ${created_label}; nothing to update."
else
  printf 'Updated %s Codex issue label(s).\n' "$updated_count"
fi
