#!/usr/bin/env bash
# Print only allowlisted, non-secret configuration (THIS_* plus a few
# path variables) as KEY=value lines. The full environment is never
# dumped: it contains secret values. Secret-shaped keys (PASS, SECRET,
# TOKEN, KEY, CREDENTIAL, PRIVATE) are excluded even under THIS_*.
set +x
# sourceror loads .env + src/default.env (without xtrace) and sources
# src/argoRunner.bash / src/util.bash with their correct paths.
source src/sourceror.bash
set +x

while IFS= read -r _key; do
  case "${_key}" in
    THIS_*)
      case "${_key}" in
        # name/flag only, not secret values
        THIS_SECRETS|THIS_ENABLE_PLAIN_SECRETS_FILE) ;;
        *PASS*|*SECRET*|*TOKEN*|*KEY*|*CREDENTIAL*|*PRIVATE*) continue ;;
      esac
      ;;
    GOPATH|KEY_FILE|SECRET_FILE) ;;
    *) continue ;;
  esac
  printf '%s=%s\n' "${_key}" "${!_key}"
done < <(compgen -e | sort)
