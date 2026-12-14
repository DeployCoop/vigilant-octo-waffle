#!/usr/bin/env bash
THIS_THING=mariadb-simple
source src/common.sh

main () {
  set -eu
  printf '%s' "${THIS_MARIADB_ROOT_PASSWORD}" | src/mksecret.sh "${THIS_MARIADB_ROOT_SECRET}" "${THIS_MARIADB_ROOT_KEY}"
  printf '%s' "${THIS_MARIADB_DB_PASSWORD}" | src/mksecret.sh "${THIS_MARIADB_DB_SECRET}" "${THIS_MARIADB_DB_KEY}"
  initializer "${this_cwd}/init/${THIS_THING}"
  w8_all_namespace "${THIS_NAMESPACE}" 
}
time main
