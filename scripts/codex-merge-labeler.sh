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
ready_label="${CODEX_ISSUE_READY_LABEL:-codex:ready}"
working_label="${CODEX_ISSUE_WORKING_LABEL:-codex:working}"
created_label="${CODEX_ISSUE_DONE_LABEL:-codex:mr-created}"
merged_label="${CODEX_ISSUE_MERGED_LABEL:-codex:mr-merged}"
blocked_label="${CODEX_ISSUE_BLOCKED_LABEL:-codex:blocked}"
sequence_enabled="${CODEX_ISSUE_SEQUENCE_ENABLED:-false}"
sequence_label="${CODEX_ISSUE_SEQUENCE_LABEL:-}"
sequence_trigger_pipeline="${CODEX_ISSUE_SEQUENCE_TRIGGER_PIPELINE:-false}"
tmp_dir="$(mktemp -d)"
merge_requests_file="${tmp_dir}/merge-requests.json"
closed_issues_file="${tmp_dir}/closed-issues.json"
open_issues_file="${tmp_dir}/open-issues.json"
updated_issues_file="${tmp_dir}/updated-issues.jsonl"
next_issue_file="${tmp_dir}/next-issue.json"
pipeline_file="${tmp_dir}/pipeline.json"
records_file="${tmp_dir}/records.jsonl"
page_file="${tmp_dir}/page.json"
merged_issues_file="${tmp_dir}/merged-issues.json"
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

api_post() {
  curl --fail-with-body --silent --show-error --request POST --header "$auth_header" "$@"
}

issue_note() {
  local issue_iid="$1"
  local body="$2"
  api_post --data-urlencode "body=${body}" "${api_project_url}/issues/${issue_iid}/notes" > /dev/null || true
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

json_string_array() {
  local values=("$@")
  printf '%s\n' "${values[@]}" | jq -R . | jq -s .
}

urlencode() {
  jq -rn --arg value "$1" '$value | @uri'
}

promote_next_sequence_issue() {
  if [ "$sequence_enabled" != "true" ]; then
    return 0
  fi

  local active_labels_json
  local active_count
  local sequence_floor
  local next_issue_iid
  local next_issue_title
  local completed_issue_iid
  local completed_issue_title
  local pipeline_web_url

  active_labels_json="$(json_string_array "$ready_label" "$working_label" "$created_label")"

  fetch_paginated_array \
    "${api_project_url}/issues?state=opened" \
    "$open_issues_file"

  active_count="$(
    jq --argjson activeLabels "$active_labels_json" '
      [
        .[]
        | select(.confidential != true)
        | (.labels // []) as $labels
        | select(any($activeLabels[]; . as $activeLabel | ($labels | index($activeLabel)) != null))
      ]
      | length
    ' "$open_issues_file"
  )"

  if [ "$active_count" -gt 0 ]; then
    printf 'Codex issue sequencing is waiting because %s open issue(s) already have %s, %s, or %s.\n' \
      "$active_count" \
      "$ready_label" \
      "$working_label" \
      "$created_label"
    return 0
  fi

  sequence_floor="$(
    jq -s '
      def sequence_number:
        try ((.title // "") | capture("(?<number>[0-9]+)\\s*/\\s*[0-9]+").number | tonumber) catch null;

      [.[]
        | sequence_number
        | select(. != null)
      ]
      | max // 0
    ' "$updated_issues_file"
  )"

  jq \
    --arg blocked "$blocked_label" \
    --arg ready "$ready_label" \
    --arg working "$working_label" \
    --arg created "$created_label" \
    --arg merged "$merged_label" \
    --arg sequenceLabel "$sequence_label" \
    --argjson sequenceFloor "$sequence_floor" '
      def sequence_number:
        try ((.title // "") | capture("(?<number>[0-9]+)\\s*/\\s*[0-9]+").number | tonumber) catch null;

      [
        .[]
        | select(.state == "opened")
        | select(.confidential != true)
        | .labels = (.labels // [])
        | select((.labels | index($blocked)) != null)
        | select((.labels | index($ready)) == null)
        | select((.labels | index($working)) == null)
        | select((.labels | index($created)) == null)
        | select((.labels | index($merged)) == null)
        | select($sequenceLabel == "" or ((.labels | index($sequenceLabel)) != null))
        | . + {sequence_number: sequence_number}
        | select(
            if $sequenceFloor > 0 then
              .sequence_number != null and .sequence_number > $sequenceFloor
            else
              true
            end
          )
      ]
      | sort_by((.sequence_number // 999999), (.weight // 0), .iid)
      | first // empty
    ' "$open_issues_file" > "$next_issue_file"

  if [ ! -s "$next_issue_file" ]; then
    echo "Codex issue sequencing found no next blocked issue to promote."
    return 0
  fi

  next_issue_iid="$(jq -r '.iid' "$next_issue_file")"
  next_issue_title="$(jq -r '.title // ""' "$next_issue_file")"
  completed_issue_iid="$(jq -s -r '.[-1].iid // ""' "$updated_issues_file")"
  completed_issue_title="$(jq -s -r '.[-1].title // ""' "$updated_issues_file")"

  api_put \
    --data-urlencode "add_labels=${ready_label}" \
    --data-urlencode "remove_labels=${blocked_label}" \
    "${api_project_url}/issues/${next_issue_iid}" > /dev/null

  printf 'Promoted issue #%s from %s to %s: %s\n' \
    "$next_issue_iid" \
    "$blocked_label" \
    "$ready_label" \
    "$next_issue_title"

  issue_note \
    "$next_issue_iid" \
    "Codex issue sequencing promoted this issue after #${completed_issue_iid} merged: ${completed_issue_title}"

  if [ "$sequence_trigger_pipeline" != "true" ]; then
    echo "CODEX_ISSUE_SEQUENCE_TRIGGER_PIPELINE is not true; relying on the codex:ready label trigger to start the worker."
    return 0
  fi

  if api_post \
    --form "ref=${CI_DEFAULT_BRANCH}" \
    --form "variables[][key]=WORKFLOW" \
    --form "variables[][value]=codex_issue" \
    --form "variables[][key]=CODEX_ISSUE_WORKER_ENABLED" \
    --form "variables[][value]=true" \
    --form "variables[][key]=CODEX_ISSUE_IID" \
    --form "variables[][value]=${next_issue_iid}" \
    "${api_project_url}/pipeline" > "$pipeline_file"; then
    pipeline_web_url="$(jq -r '.web_url // ""' "$pipeline_file")"
    printf 'Triggered Codex issue worker pipeline for issue #%s: %s\n' \
      "$next_issue_iid" \
      "$pipeline_web_url"
    issue_note \
      "$next_issue_iid" \
      "Codex issue sequencing triggered a worker pipeline for this issue: ${pipeline_web_url}"
  else
    echo "Codex issue sequencing promoted the next issue but could not trigger a worker pipeline. The issue remains ${ready_label} for retry." >&2
    issue_note \
      "$next_issue_iid" \
      "Codex issue sequencing promoted this issue, but the worker pipeline trigger failed. The issue remains ${ready_label} for retry."
  fi
}

recover_sequence_from_merged_issue() {
  if [ "$sequence_enabled" != "true" ]; then
    return 0
  fi

  local merged_label_encoded
  local recovered_issue_iid
  local recovered_issue_title

  merged_label_encoded="$(urlencode "$merged_label")"

  fetch_paginated_array \
    "${api_project_url}/issues?state=closed&labels=${merged_label_encoded}" \
    "$merged_issues_file"

  jq -c \
    --arg merged "$merged_label" \
    --arg sequenceLabel "$sequence_label" '
      def sequence_number:
        try ((.title // "") | capture("(?<number>[0-9]+)\\s*/\\s*[0-9]+").number | tonumber) catch null;

      [
        .[]
        | select(.confidential != true)
        | .labels = (.labels // [])
        | select((.labels | index($merged)) != null)
        | select($sequenceLabel == "" or ((.labels | index($sequenceLabel)) != null))
        | . + {sequence_number: sequence_number}
        | select(.sequence_number != null)
      ]
      | sort_by(.sequence_number, .iid)
      | last // empty
      | {iid, title}
    ' "$merged_issues_file" > "$updated_issues_file"

  if [ ! -s "$updated_issues_file" ]; then
    echo "Codex issue sequencing has no newly updated issue or prior merged sequence issue; nothing to recover."
    return 0
  fi

  recovered_issue_iid="$(jq -r '.iid' "$updated_issues_file")"
  recovered_issue_title="$(jq -r '.title // ""' "$updated_issues_file")"
  printf 'Recovering Codex issue sequencing from latest %s issue #%s: %s\n' \
    "$merged_label" \
    "$recovered_issue_iid" \
    "$recovered_issue_title"
  promote_next_sequence_issue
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

: > "$updated_issues_file"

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
    printf '%s\n' "$issue_json" >> "$updated_issues_file"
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
  recover_sequence_from_merged_issue
else
  printf 'Updated %s Codex issue label(s).\n' "$updated_count"
  promote_next_sequence_issue
fi
