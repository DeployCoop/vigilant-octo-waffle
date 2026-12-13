#!/usr/bin/env bash
source src/sourceror.bash
set -eu
export this_cwd=$(pwd)
if [[ ${THIS_ARGO_METHOD} == 'helm' ]]; then
  helm delete argocd
else
  kubectl delete -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/${THIS_ARGOCD_VERSION:-v3.6.6}/manifests/install.yaml
  kubectl delete namespace argocd
fi
