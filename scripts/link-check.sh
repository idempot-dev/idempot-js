#!/usr/bin/env bash
set -euo pipefail

mode=${1:-internal}
build_dir=${2:-docs/.vitepress/dist}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}

case "$mode" in
    internal) title="Internal links" ;;
    external) title="Live links" ;;
    *)
        echo "Usage: $0 [internal|external] [build-dir]" >&2
        exit 1
        ;;
esac

fail() {
    local status=$1 message=$2
    printf '%s\n' "$message" >&2
    printf '## %s\n\n%s\n' "$title" "$message" >>"$summary"
    exit "$status"
}

if [[ ! -d "$build_dir" ]]; then
    fail 1 "Missing docs build: $build_dir"
fi
dist=$(cd -- "$build_dir" && pwd)

if [[ "$mode" == internal ]]; then
    args=(--scheme file --index-files index.html --remap "^https://js\\.idempot\\.dev/(.*)$ file://$dist/\$1")
else
    args=(--scheme http --scheme https)
fi

report=$(mktemp)
trap 'rm -f -- "$report"' EXIT

scan() {
    status=0
    lychee "$dist" --root-dir "$dist" "${args[@]}" \
        --accept '200..=299,403' --no-progress --format json >"$report" || status=$?

    if [[ "$status" != 0 && "$status" != 2 ]]; then
        fail "$status" "Link checker failed to run (exit $status)."
    fi

    if [[ ! -s "$report" ]] || ! jq -e '.total > (.excludes + .unsupported)' "$report" >/dev/null; then
        fail 1 "Link checker returned no results for $mode links."
    fi
}

scan
# Lychee 0.24.2 does not retry rejected 5xx status codes.
if [[ "$mode" == external && "$status" == 2 ]] &&
    jq -e 'any(.error_map[][]; .status.code >= 500 and .status.code < 600)' "$report" >/dev/null; then
    echo "Retry live links after an HTTP 5xx response."
    sleep 2
    scan
fi

jq -r --arg title "$title" --arg dist "$dist/" '
    def entries($map):
        $map | to_entries[] | (.key | ltrimstr($dist)) as $input |
        .value[] | . + {input: $input};
    def server_error: .status.code >= 500 and .status.code < 600;
    def section($heading; $entries):
        if $entries | length > 0 then
            "", "### " + $heading, "", "```text",
            ($entries[] | [.input, .url, .status.text] | @tsv), "```"
        else empty end;
    [entries(.error_map)] as $errors |
    "## " + $title, "",
    "Links selected: \(.total - .excludes - .unsupported). Errors: \(.errors). Timeouts: \(.timeouts).",
    section("Broken or unreachable links"; [$errors[] | select(server_error | not)]),
    section("HTTP service errors"; [($errors[] | select(server_error)), entries(.timeout_map)])
' "$report" | tee -a "$summary"

exit "$status"
