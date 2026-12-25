#!/usr/bin/env bash
# Workflow supply-chain policy.
#
# CI must only execute code that is immutable and reviewable from this repository.
# Every GitHub Actions workflow (.github/workflows/*.yml|yaml) and composite action
# (.github/actions/**/action.yml|yaml) is checked for:
#
#   pinned-uses       third-party `uses:` refs are pinned to a full 40-hex commit SHA
#                     (`docker://` refs to a sha256 digest); local `./` refs are allowed
#   floating-latest   no `@latest` selector on any executable line
#   remote-script     no downloaded script piped or substituted into a shell/interpreter
#   exact-exec        `npx` / `bunx` / `npm exec` / `pnpm dlx` / `yarn dlx` package specs
#                     that name a version name an exact one (unversioned specs resolve
#                     the locally installed, lockfile-pinned package)
#   frozen-install    every `bun install` runs with --frozen-lockfile (except a
#                     lockfile-only drift check); npm installs use `npm ci`; no
#                     --no-package-lock
#   unsafe-interpolation untrusted GitHub contexts and dispatch inputs stay out of
#                     shell run bodies; pass them through a named environment value
#   secrets-in-run    secrets pass through a named environment value, never directly
#                     interpolated inside a shell run body
#   pull-request-target pull_request_target workflows must declare explicit permissions,
#                     check out the base branch (never PR head), and use no repo secrets
#   hashed-pip        every `pip install` runs in hash-checking mode (--require-hashes)
#
# Full-line YAML comments are ignored and backslash-continued lines are joined before
# matching. Violations are printed as GitHub error annotations.
#
# Usage:  check-workflow-policy.sh [repo-root]    (default: current directory)
# Exit:   0 clean, 1 violations found, 2 usage error

set -euo pipefail

root="${1:-.}"
if [ ! -d "$root" ]; then
  echo "check-workflow-policy: '$root' is not a directory" >&2
  exit 2
fi
root="${root%/}"

files=()
if [ -d "$root/.github/workflows" ]; then
  while IFS= read -r -d '' f; do
    files+=("$f")
  done < <(find "$root/.github/workflows" -maxdepth 1 -type f \( -name '*.yml' -o -name '*.yaml' \) -print0 | sort -z)
fi
if [ -d "$root/.github/actions" ]; then
  while IFS= read -r -d '' f; do
    files+=("$f")
  done < <(find "$root/.github/actions" -type f \( -name 'action.yml' -o -name 'action.yaml' \) -print0 | sort -z)
fi

if [ "${#files[@]}" -eq 0 ]; then
  echo "check-workflow-policy: no workflows or composite actions under $root/.github"
  exit 0
fi

violations=0

report() {
  local file="$1" line="$2" rule="$3" message="$4"
  local rel="${file#"$root"/}"
  echo "::error file=${rel},line=${line},title=workflow policy (${rule})::${message}"
  violations=$((violations + 1))
}

# Print "<line-number>\t<logical line>" for each executable line of a file: full-line
# comments dropped, backslash continuations joined onto the line they start on.
logical_lines() {
  # Bracket expressions are spelled out (no POSIX classes) so this runs under mawk too.
  awk '
    /^[ \t]*#/ { if (buf == "") next }
    {
      line = $0
      if (buf == "") start = NR
      if (line ~ /\\[ \t\r]*$/) {
        sub(/\\[ \t\r]*$/, " ", line)
        buf = buf line
        next
      }
      print start "\t" buf line
      buf = ""
    }
    END { if (buf != "") print start "\t" buf }
  ' "$1"
}

# Word boundary for command names: start of line or a character that cannot be part of one.
cmd_start='(^|[^[:alnum:]_.-])'

uses_re='^[[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*(.*)$'
sha_ref_re='^[^@[:space:]]+@[0-9a-f]{40}$'
docker_digest_re='^docker://[^@[:space:]]+@sha256:[0-9a-f]{64}$'
latest_re='@latest([^[:alnum:]_.-]|$)'
remote_pipe_re='(curl|wget)[^|]*\|[[:space:]]*(sudo[[:space:]]+(-[^[:space:]]+[[:space:]]+)*)?(env[[:space:]]+)?([[:alnum:]_./-]*/)?((ba|z|da|k)?sh|python[0-9.]*|node|perl|ruby|bun|deno)([[:space:]]|$|;|\))'
remote_subst_re="${cmd_start}(source|\\.|eval|(ba|z|da|k)?sh([[:space:]]+-[[:alpha:]]+)*)[[:space:]]+[\"']?(<\\(|\\\$\\()[[:space:]]*(curl|wget)"
exec_re="${cmd_start}(npx|bunx|npm[[:space:]]+exec|pnpm[[:space:]]+dlx|yarn[[:space:]]+dlx)[[:space:]]+"
bun_install_re="${cmd_start}bun[[:space:]]+(install|i)([[:space:]]|$|;|&|\\|)"
npm_install_re="${cmd_start}npm[[:space:]]+(install|i|add)([[:space:]]|$|;|&|\\|)"
pip_install_re="${cmd_start}pip[0-9.]*[[:space:]]+install([[:space:]]|$|;|&|\\|)"
exact_version_re='^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$'

# Print, one per line, the arguments of every command in $2 that matches regex $1:
# the text after the match up to the next shell separator (; & |).
command_args() {
  local re="$1" rest="$2"
  local match
  while [[ "$rest" =~ $re ]]; do
    match="${BASH_REMATCH[0]}"
    rest="${rest#*"$match"}"
    case "$match" in
      # The match consumed the separator itself: the command has no arguments.
      *[\;\&\|]) printf '\n' ;;
      *) printf '%s\n' "${rest%%[;&|]*}" ;;
    esac
  done
}

check_exec_specs() {
  local file="$1" lineno="$2" text="$3"
  local args spec version token
  local -a tokens
  while IFS= read -r args; do
    spec=""
    read -r -a tokens <<<"$args"
    for token in "${tokens[@]+"${tokens[@]}"}"; do
      case "$token" in
        --package=*) spec="${token#--package=}"; break ;;
        -*) continue ;;
        *) spec="$token"; break ;;
      esac
    done
    spec="${spec#[\"\']}"; spec="${spec%[\"\']}"
    [ -n "$spec" ] || continue
    # A version selector is the text after the last "@" that is not the scope marker.
    if [[ "${spec:1}" == *@* ]]; then
      version="${spec##*@}"
      if ! [[ "$version" =~ $exact_version_re ]]; then
        report "$file" "$lineno" exact-exec \
          "'${spec}' does not name an exact version; pin x.y.z or use the lockfile-installed package"
      fi
    fi
  done < <(command_args "$exec_re" "$text")
}

check_required_flag() {
  local file="$1" lineno="$2" text="$3" re="$4" flag="$5" rule="$6" message="$7"
  local args
  while IFS= read -r args; do
    if [[ " $args " == *" --lockfile-only "* ]]; then
      continue
    fi
    if [[ " $args " != *" $flag "* ]]; then
      report "$file" "$lineno" "$rule" "$message"
    fi
  done < <(command_args "$re" "$text")
}


# Report untrusted GitHub expressions embedded in shell bodies.  YAML values passed
# through `env:` are intentionally not inspected: they are data, whereas an expression
# rendered directly in a `run:` body changes shell syntax.  This handles both inline
# `run: command` values and block-scalar run sections.
check_run_interpolation() {
  local file="$1" line indent text run_indent=-1
  local untrusted_re='\$\{\{[[:space:]]*(inputs\.|github\.(event|ref|head_ref))'
  local secrets_re='\$\{\{[^}]*(^|[^.[:alnum:]_])secrets\.[A-Za-z_][A-Za-z0-9_]*'
  while IFS=$'\t' read -r line_no line; do
    text="${line#"${line%%[![:space:]]*}"}"
    indent=$(( ${#line} - ${#text} ))
    if [[ "$text" =~ ^(-[[:space:]]+)?run:[[:space:]]*(.*)$ ]]; then
      local prefix="${BASH_REMATCH[1]}"
      local value="${BASH_REMATCH[2]}"
      if [[ "$value" =~ ^[|\>][-+0-9]*[[:space:]]*(#.*)?$ ]]; then
        run_indent=$(( indent + ${#prefix} ))
      else
        run_indent=-1
        if [[ "$value" =~ $untrusted_re ]]; then
          report "$file" "$line_no" unsafe-interpolation "pass dispatch and GitHub context values through env, not directly into run"
        fi
        if [[ "$value" =~ $secrets_re ]]; then
          report "$file" "$line_no" secrets-in-run "pass secrets through env, not directly into run"
        fi
      fi
      continue
    fi
    if [ "$run_indent" -ge 0 ] && [ -n "$text" ] && [ "$indent" -le "$run_indent" ]; then
      run_indent=-1
    fi
    if [ "$run_indent" -ge 0 ]; then
      if [[ "$line" =~ $untrusted_re ]]; then
        report "$file" "$line_no" unsafe-interpolation "pass dispatch and GitHub context values through env, not directly into run"
      fi
      if [[ "$line" =~ $secrets_re ]]; then
        report "$file" "$line_no" secrets-in-run "pass secrets through env, not directly into run"
      fi
    fi
  done < <(awk '{ printf "%d\t%s\n", NR, $0 }' "$file")
}

check_pull_request_target() {
  local file="$1" trigger_line=-1 in_on=0 has_permissions=0
  local line_no line code rest secret_name
  while IFS=$'\t' read -r line_no line; do
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" =~ ^on:[[:space:]]*(.*)$ ]]; then
      rest="${BASH_REMATCH[1]}"
      rest="${rest%%[[:space:]]#*}"
      rest="${rest%"${rest##*[![:space:]]}"}"
      if [ "$rest" = "pull_request_target" ] || [[ "$rest" =~ ^\[[^]]*pull_request_target([^[:alnum:]_-]|$) ]]; then
        trigger_line="$line_no"
        break
      fi
      if [ -z "$rest" ]; then in_on=1; else in_on=0; fi
      continue
    fi
    if [ "$in_on" -eq 1 ]; then
      if [[ "$line" =~ ^[A-Za-z] ]]; then
        in_on=0
      elif [[ "$line" =~ ^[[:space:]]*(-[[:space:]]+)?pull_request_target([[:space:]:]|$|#) ]]; then
        trigger_line="$line_no"
        break
      fi
    fi
  done < <(awk '{ printf "%d\t%s\n", NR, $0 }' "$file")

  [ "$trigger_line" -ge 0 ] || return 0

  while IFS=$'\t' read -r line_no line; do
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    code="${line%%[[:space:]]#*}"
    if [[ "$code" =~ ^(permissions:|    permissions:) ]]; then
      has_permissions=1
    fi
    if [[ "$code" =~ ^[[:space:]]*ref:[[:space:]]*.*(github\.event\.pull_request\.head|github\.head_ref|refs/pull/) ]]; then
      report "$file" "$line_no" pull-request-target "pull_request_target must check out the base branch, never the PR head"
    fi
    if [[ "$code" =~ ^[[:space:]]*secrets:[[:space:]]*inherit([[:space:]]|$) ]]; then
      report "$file" "$line_no" pull-request-target "pull_request_target workflows must not inherit repository secrets"
    fi
    local scan="$code"
    while [[ "$scan" =~ (^|[^.[:alnum:]_])secrets\.([A-Za-z_][A-Za-z0-9_]*) ]]; do
      secret_name="${BASH_REMATCH[2]}"
      if [ "$secret_name" != "GITHUB_TOKEN" ]; then
        report "$file" "$line_no" pull-request-target "pull_request_target workflows must not reference secret '${secret_name}' (only GITHUB_TOKEN is allowed)"
      fi
      scan="${scan#*"secrets.${secret_name}"}"
    done
  done < <(awk '{ printf "%d\t%s\n", NR, $0 }' "$file")

  if [ "$has_permissions" -eq 0 ]; then
    report "$file" "$trigger_line" pull-request-target "pull_request_target workflows must declare an explicit least-privilege permissions block"
  fi
}

for file in "${files[@]}"; do
  while IFS=$'\t' read -r lineno text; do
    if [[ "$text" =~ $uses_re ]]; then
      ref="${BASH_REMATCH[2]}"
      ref="${ref%%[[:space:]]#*}"
      ref="${ref%"${ref##*[![:space:]]}"}"
      ref="${ref#[\"\']}"; ref="${ref%[\"\']}"
      case "$ref" in
        ./*) ;;
        docker://*)
          [[ "$ref" =~ $docker_digest_re ]] ||
            report "$file" "$lineno" pinned-uses "'${ref}' must be pinned to an image digest (@sha256:...)"
          ;;
        *)
          [[ "$ref" =~ $sha_ref_re ]] ||
            report "$file" "$lineno" pinned-uses "'${ref}' must be pinned to a full 40-character commit SHA"
          ;;
      esac
    fi

    if [[ "$text" =~ $latest_re ]]; then
      report "$file" "$lineno" floating-latest \
        "'@latest' resolves to whatever is published at run time; pin an exact version"
    fi

    if [[ "$text" =~ $remote_pipe_re ]] || [[ "$text" =~ $remote_subst_re ]]; then
      report "$file" "$lineno" remote-script \
        "a downloaded script is executed directly; download a pinned release and verify its checksum first"
    fi

    if [[ "$text" =~ $exec_re ]]; then
      check_exec_specs "$file" "$lineno" "$text"
    fi

    if [[ "$text" =~ $bun_install_re ]] && [[ "$text" != *--lockfile-only* ]]; then
      check_required_flag "$file" "$lineno" "$text" "$bun_install_re" --frozen-lockfile frozen-install \
        "'bun install' must run with --frozen-lockfile"
    fi
    if [[ "$text" =~ $npm_install_re ]]; then
      report "$file" "$lineno" frozen-install "use 'npm ci' against the committed lockfile instead of 'npm install'"
    fi
    if [[ "$text" == *--no-package-lock* ]]; then
      report "$file" "$lineno" frozen-install "'--no-package-lock' installs unlocked transitive dependencies"
    fi

    if [[ "$text" =~ $pip_install_re ]]; then
      check_required_flag "$file" "$lineno" "$text" "$pip_install_re" --require-hashes hashed-pip \
        "'pip install' must use --require-hashes with a hash-locked requirements file"
    fi
  done < <(logical_lines "$file")
  check_run_interpolation "$file"
  check_pull_request_target "$file"
done

if [ "$violations" -gt 0 ]; then
  echo "check-workflow-policy: ${violations} violation(s) in ${#files[@]} file(s)" >&2
  exit 1
fi
echo "check-workflow-policy: ${#files[@]} file(s) clean"
