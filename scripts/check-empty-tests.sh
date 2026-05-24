#!/bin/bash
#
# Check for empty Playwright tests.
#
# Empty tests pass silently, which is a footgun. This script fails if any
# test body contains no executable lines, such as a TODO-only stub.
#
# SOLUTION: Use test.fixme() for stub tests instead of empty test bodies:
#   test.fixme('my test', async ({ page }) => {
#     // TODO: implement this test
#   });
#

set -e

E2E_DIR="${1:-e2e}"

if [ ! -d "$E2E_DIR" ]; then
  echo "E2E directory not found: $E2E_DIR"
  exit 0
fi

# Find tests that are empty after ignoring blank and comment-only lines.
# Uses stateful awk parsing to track test bodies.
# Excludes test.fixme/test.skip/test.todo which are proper stub markers.

found_empty=0
declare -a files_with_empty

for f in "$E2E_DIR"/*.spec.ts; do
  if [ ! -f "$f" ]; then
    continue
  fi

  # Use awk for stateful parsing of test bodies. Track brace depth so nested
  # callbacks inside a test do not look like the end of the test body.
  empty_count=$(awk '
    function count_char(text, char, i, count) {
      count = 0
      for (i = 1; i <= length(text); i++) {
        if (substr(text, i, 1) == char) count++
      }
      return count
    }

    function last_index(text, char, i, found) {
      found = 0
      for (i = 1; i <= length(text); i++) {
        if (substr(text, i, 1) == char) found = i
      }
      return found
    }

    function trim(text) {
      sub(/^[[:space:]]+/, "", text)
      sub(/[[:space:]]+$/, "", text)
      return text
    }

    function note_body_line(text, stripped) {
      stripped = text
      sub(/\/\/.*/, "", stripped)
      stripped = trim(stripped)

      if (stripped == "" ||
          stripped == "}" ||
          stripped == ");" ||
          stripped == "});" ||
          stripped == "})") {
        return
      }

      if (stripped ~ /^\/\*/ || stripped ~ /^\*/ || stripped ~ /^\*\//) {
        return
      }

      has_content = 1
    }

    function finish_test() {
      if (!has_content) {
        empty_count++
      }
      in_test = 0
      saw_body = 0
      brace_depth = 0
      has_content = 0
    }

    /^[[:space:]]*test\(/ && !/test\.fixme/ && !/test\.skip/ && !/test\.todo/ {
      in_test = 1
      has_content = 0
      saw_body = 0
      brace_depth = 0
    }

    in_test {
      line = $0

      if (!saw_body) {
        open_brace = last_index(line, "{")
        if (open_brace > 0) {
          saw_body = 1
          brace_depth += count_char(line, "{") - count_char(line, "}")
          note_body_line(substr(line, open_brace + 1))
          if (brace_depth <= 0) {
            finish_test()
          }
        }
        next
      }

      brace_depth += count_char(line, "{") - count_char(line, "}")
      note_body_line(line)

      if (brace_depth <= 0) {
        finish_test()
      }
    }
    END { print empty_count + 0 }
  ' "$f")

  if [ "$empty_count" -gt 0 ]; then
    found_empty=1
    files_with_empty+=("$empty_count empty tests in $(basename "$f")")
  fi
done

if [ "$found_empty" -eq 1 ]; then
  echo ""
  echo "ERROR: Empty tests detected!"
  echo "========================================"
  echo ""
  echo "The following tests have empty or TODO-only bodies and will SILENTLY PASS:"
  echo ""

  for msg in "${files_with_empty[@]}"; do
    echo "  $msg"
  done

  echo ""
  echo "FIX: Convert empty tests to test.fixme():"
  echo ""
  echo "  // WRONG - silently passes"
  echo "  test('my test', async ({ page }) => {"
  echo "    // TODO: implement"
  echo "  });"
  echo ""
  echo "  // RIGHT - shows as 'fixme' in report"
  echo "  test.fixme('my test', async ({ page }) => {"
  echo "    // TODO: implement"
  echo "  });"
  echo ""
  exit 1
fi

echo "No empty tests found."
