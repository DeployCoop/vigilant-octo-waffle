#!/usr/bin/env bash
# Ensure /usr/local/bin and standard system paths are in PATH
export PATH="/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:${PATH}"

# Never xtrace while sourcing env files: xtrace expands secret values
# into stderr/logs (e.g. `: "${VAR:=default}"` lines in default.env).
set +x
# load our env file
if [[ -f .env ]]; then
  set -a && source .env && set +a
else
  echo "WARN: .env file does not exist, copy .env.example to .env and start there"
fi
# load the defaults which should be ignored
# if a value was previously set in the .env
  set -a && source ./src/default.env && set +a
# Enable xtrace only after all env files are sourced, and only when
# VERBOSITY explicitly exceeds the debug threshold (defaults 10 / 99).
if [[ "${VERBOSITY:-10}" =~ ^[0-9]+$ && "${THIS_DEBUG_THRESH:-99}" =~ ^[0-9]+$ \
      && "${VERBOSITY:-10}" -gt "${THIS_DEBUG_THRESH:-99}" ]]; then
  set -x
fi
# set the ENV_SUBST_EXCLUDES
#intermediary_string=$(cat src/default.env|grep -v '^$'|grep -v '^#'|awk '{print $2}'|sed 's/"\${\(.*\):=.*/${\1}/'|tr '\n' ' '|sed "s/^/' /"|sed "s/$/'/")
#ENV_SUBST_EXCLUDES=$(printf "'%s'" $intermediary_string)
#ENV_SUBST_EXCLUDES="$(printf "%s" $intermediary_string)"


source ./src/argoRunner.bash
source ./src/fluxRunner.bash
source ./src/cdRunner.bash
source ./src/check_cmd.bash
source ./src/squawk.bash
source ./src/util.bash
source ./src/w8.bash

do_cmd_checks 
