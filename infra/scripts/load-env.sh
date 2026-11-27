# shellcheck shell=bash
# Export KEY=VALUE lines from an env file WITHOUT executing it as shell code.
# (`. .env.production` would break on values such as Neon URLs containing `&`.)
#
#   . infra/scripts/load-env.sh .env.production
#
# Blank lines and # comments are skipped; one pair of surrounding quotes is removed.
load_env_file() {
  local file="$1" line key value
  [ -f "$file" ] || { echo "Missing env file: $file" >&2; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    key="${key#export }"
    if ! [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      echo "Skipping invalid line in $file" >&2
      continue
    fi
    if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]]; then
      value="${BASH_REMATCH[1]}"
    fi
    export "$key=$value"
  done < "$file"
}

load_env_file "${1:-.env.production}"
