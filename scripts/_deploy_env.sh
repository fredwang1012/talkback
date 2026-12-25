# Sourced by deploy_cloudrun.sh and deploy_public_api.sh. Not run on its own.
#
# The settings that name your own Google Cloud resources and sign-in email are not kept in git. Each one is read from
# the environment, or from scripts/deploy.env (git-ignored; copy scripts/deploy.env.example and fill it in).
# A value already set in the environment wins over the file. Only the names listed below are read from the file,
# and the file is parsed as NAME=value lines, never executed. Never reads .env.
_deploy_env_file="$(dirname "${BASH_SOURCE[0]}")/deploy.env"
if [[ -f "${_deploy_env_file}" ]]; then
  while IFS= read -r _line || [[ -n "${_line}" ]]; do
    _line="${_line%$'\r'}"                                  # a file saved on Windows
    [[ "${_line}" =~ ^[[:space:]]*([A-Z_]+)[[:space:]]*=[[:space:]]*(.*)$ ]] || continue   # skips comments and blanks
    _name="${BASH_REMATCH[1]}"
    _value="${BASH_REMATCH[2]}"
    _value="${_value%"${_value##*[![:space:]]}"}"           # trailing spaces
    if [[ "${_value}" =~ ^\"(.*)\"$ || "${_value}" =~ ^\'(.*)\'$ ]]; then _value="${BASH_REMATCH[1]}"; fi
    case "${_name}" in
      GCP_PROJECT|GCP_PROJECT_NUMBER|DATA_BUCKET|PUBLIC_BUCKET|OWNER_EMAILS)
        if [[ -z "${!_name:-}" ]]; then printf -v "${_name}" '%s' "${_value}"; fi ;;
    esac
  done < "${_deploy_env_file}"
fi
unset _deploy_env_file _line _name _value

# require_deploy_vars NAME...: stop with exit code 2, naming every setting that is still empty.
require_deploy_vars() {
  local name missing=0
  for name in "$@"; do
    if [[ -z "${!name:-}" ]]; then
      echo "${name} is not set." >&2
      missing=1
    fi
  done
  if [[ "${missing}" -ne 0 ]]; then
    echo "Set it in the environment or in scripts/deploy.env (copy scripts/deploy.env.example; that file is git-ignored)." >&2
    exit 2
  fi
}
