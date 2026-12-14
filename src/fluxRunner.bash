#!/usr/bin/env bash
source src/util.bash
source src/merge2yaml.bash
: "${DEBUG:=false}"

# Subshell body: set -eu/-x, the EXIT trap and cd stay inside the
# subshell and never leak into the caller's shell; the subshell's exit
# status is the function's return status.
fluxRunner () (
  if [[ $# -ne 1 ]]; then
    echo "wrong number of args $#" >&2
    exit 1
  fi
  THIS_THING=$1
  # THIS_THING is interpolated into filesystem paths; reject traversal.
  if [[ ! "${THIS_THING}" =~ ^[A-Za-z0-9._-]+$ || "${THIS_THING}" == *".."* ]]; then
    echo "ERROR: invalid THIS_THING '${THIS_THING}'" >&2
    exit 1
  fi
  FLUXRUNNER_TMP=$(mktemp -d --suffix .tmp.d)
  FLUXRUNNER_ENVSUBST=${FLUXRUNNER_TMP}/envsubst.sh
  FLUXRUNNR_INSTALL_TMP=${FLUXRUNNER_TMP}/fluxrunnr.yaml
  trap 'rm -rf -- "${FLUXRUNNER_TMP}"' EXIT
  this_cwd=$(pwd)

  set -eu
  # Never xtrace while sourcing .env (secret values would be traced).
  set +x
  if [[ -f ./.env ]]; then
    set -a && source ./.env && set +a
  fi
  if [[ "${VERBOSITY:-10}" =~ ^[0-9]+$ && "${THIS_DEBUG_THRESH:-99}" =~ ^[0-9]+$ \
        && "${VERBOSITY:-10}" -gt "${THIS_DEBUG_THRESH:-99}" ]]; then
    set -x
  fi

  local flux_ns="${THIS_FLUX_NAMESPACE:-flux-system}"
  local flux_manifest_src=""

  # 1. Check for dedicated flux manifests & overrides
  if [[ -f ".flux_overrides/${THIS_THING}/flux.yaml" ]]; then
    mkdir -p "${FLUXRUNNER_TMP}/${THIS_THING}"
    if [[ -f "flux/${THIS_THING}/flux.yaml" ]]; then
      merge2yaml ".flux_overrides/${THIS_THING}/flux.yaml" "flux/${THIS_THING}/flux.yaml" > "${FLUXRUNNER_TMP}/${THIS_THING}/flux.yaml"
    else
      cp -a ".flux_overrides/${THIS_THING}/flux.yaml" "${FLUXRUNNER_TMP}/${THIS_THING}/flux.yaml"
    fi
    flux_manifest_src="${FLUXRUNNER_TMP}/${THIS_THING}/flux.yaml"
  elif [[ -f "flux/${THIS_THING}/flux.yaml" ]]; then
    mkdir -p "${FLUXRUNNER_TMP}/${THIS_THING}"
    cp -a "flux/${THIS_THING}/flux.yaml" "${FLUXRUNNER_TMP}/${THIS_THING}/flux.yaml"
    flux_manifest_src="${FLUXRUNNER_TMP}/${THIS_THING}/flux.yaml"
  elif [[ -f "argo/${THIS_THING}/argocd.yaml" ]]; then
    # 2. Seamless interoperability: synthesize Flux manifest from existing Argo Application CRD
    mkdir -p "${FLUXRUNNER_TMP}/${THIS_THING}"
    local argo_src="argo/${THIS_THING}/argocd.yaml"
    if [[ -f ".argo_overrides/${THIS_THING}/argocd.yaml" ]]; then
      merge2yaml ".argo_overrides/${THIS_THING}/argocd.yaml" "argo/${THIS_THING}/argocd.yaml" > "${FLUXRUNNER_TMP}/${THIS_THING}/argo_merged.yaml"
      argo_src="${FLUXRUNNER_TMP}/${THIS_THING}/argo_merged.yaml"
    fi

    local target_ns repo_url chart_path chart_name chart_version is_helm
    target_ns=$(yq '.spec.destination.namespace // "${THIS_NAMESPACE}"' "${argo_src}")
    repo_url=$(yq '.spec.source.repoURL // "${THIS_REPO_URL}"' "${argo_src}")
    chart_path=$(yq '.spec.source.path // ""' "${argo_src}")
    chart_name=$(yq '.spec.source.chart // ""' "${argo_src}")
    chart_version=$(yq '.spec.source.targetRevision // ""' "${argo_src}")
    is_helm=$(yq '.spec.source.helm != null' "${argo_src}")

    local synth_file="${FLUXRUNNER_TMP}/${THIS_THING}/flux.yaml"

    # Git ref from the Argo targetRevision pin, matching the TS
    # synthesis (flux.ts): SHA -> commit, version -> tag, HEAD/empty
    # -> configured branch, anything else -> branch name.
    local git_ref_key="branch" git_ref_value="${THIS_FLUX_BRANCH:-main}"
    if [[ -n "${chart_version}" && "${chart_version}" != "HEAD" ]]; then
      if [[ "${chart_version}" =~ ^[0-9a-fA-F]{40}$ ]]; then
        git_ref_key="commit"; git_ref_value="${chart_version}"
      elif [[ "${chart_version}" =~ ^v?[0-9]+\.[0-9]+(\.[0-9]+)?([-.+].*)?$ ]]; then
        git_ref_key="tag"; git_ref_value="${chart_version}"
      else
        git_ref_key="branch"; git_ref_value="${chart_version}"
      fi
    fi

    # Helm values: valuesObject (a map) wins over the values string,
    # matching the TS synthesis.
    append_helm_values() {
      if [[ "$(yq '.spec.source.helm.valuesObject != null' "${argo_src}")" == "true" ]]; then
        yq '.spec.source.helm.valuesObject' "${argo_src}" | sed 's/^/    /' >> "${synth_file}"
      else
        yq '.spec.source.helm.values // ""' "${argo_src}" | sed 's/^/    /' >> "${synth_file}"
      fi
    }

    if [[ "${is_helm}" == "true" && -n "${chart_name}" ]]; then
      # Helm-repo source: HelmRepository + HelmRelease naming the
      # chart and pinned version. The old synthesis emitted a
      # GitRepository at the Helm index/OCI URL with chart: "" for
      # every repointed app (~44 of 52) — invalid Flux.
      local oci_type=""
      if [[ "${repo_url}" == oci://* ]]; then
        oci_type=$'\n  type: oci'
      fi
      local version_line=""
      if [[ -n "${chart_version}" ]]; then
        version_line=$'\n      version: '"${chart_version}"
      fi
      cat <<EOF > "${synth_file}"
apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: ${THIS_THING}-repo
  namespace: ${flux_ns}
spec:
  interval: ${THIS_FLUX_INTERVAL:-5m}
  url: ${repo_url}${oci_type}
---
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: ${THIS_THING}
  namespace: ${target_ns}
spec:
  interval: ${THIS_FLUX_INTERVAL:-5m}
  targetNamespace: ${target_ns}
  chart:
    spec:
      chart: ${chart_name}${version_line}
      sourceRef:
        kind: HelmRepository
        name: ${THIS_THING}-repo
        namespace: ${flux_ns}
  values:
EOF
      append_helm_values
    elif [[ "${is_helm}" == "true" ]]; then
      cat <<EOF > "${synth_file}"
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: ${THIS_THING}-repo
  namespace: ${flux_ns}
spec:
  interval: ${THIS_FLUX_INTERVAL:-5m}
  url: ${repo_url}
  ref:
    ${git_ref_key}: ${git_ref_value}
---
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: ${THIS_THING}
  namespace: ${target_ns}
spec:
  interval: ${THIS_FLUX_INTERVAL:-5m}
  targetNamespace: ${target_ns}
  chart:
    spec:
      chart: ${chart_path}
      sourceRef:
        kind: GitRepository
        name: ${THIS_THING}-repo
        namespace: ${flux_ns}
  values:
EOF
      append_helm_values
    else
      cat <<EOF > "${synth_file}"
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: ${THIS_THING}-repo
  namespace: ${flux_ns}
spec:
  interval: ${THIS_FLUX_INTERVAL:-5m}
  url: ${repo_url}
  ref:
    ${git_ref_key}: ${git_ref_value}
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: ${THIS_THING}
  namespace: ${flux_ns}
spec:
  interval: ${THIS_FLUX_INTERVAL:-5m}
  targetNamespace: ${target_ns}
  prune: true
  sourceRef:
    kind: GitRepository
    name: ${THIS_THING}-repo
  path: "./${chart_path}"
EOF
    fi
    flux_manifest_src="${synth_file}"
  else
    echo "ERROR: No manifest found for '${THIS_THING}' in flux/ or argo/"
    exit 1
  fi

  # 3. Environment variable interpolation
  echo '#!/usr/bin/env bash' > "${FLUXRUNNER_ENVSUBST}"
  echo 'set -eu' >> "${FLUXRUNNER_ENVSUBST}"
  echo 'envsubst \' >> "${FLUXRUNNER_ENVSUBST}"
  convert_default_env_to_envsubst >> "${FLUXRUNNER_ENVSUBST}"
  echo "< \"${flux_manifest_src}\" \\" >> "${FLUXRUNNER_ENVSUBST}"
  echo "> ${FLUXRUNNR_INSTALL_TMP}" >> "${FLUXRUNNER_ENVSUBST}"

  bash "${FLUXRUNNER_ENVSUBST}"

  # DEBUG prints resource kinds/names only, never the substituted
  # manifest (it can contain secret values).
  if [[ "${DEBUG:-}" == "1" || "${DEBUG:-}" == "true" ]]; then
    grep -E '^(kind:|  name:)' "${FLUXRUNNR_INSTALL_TMP}" || true
  fi

  echo "==> Deploying '${THIS_THING}' via FluxCD runner"
  kubectl apply --server-side --force-conflicts -f "${FLUXRUNNR_INSTALL_TMP}"

  # 4. Trigger reconciliation if flux CLI is available or via kubectl annotation
  local now_ts
  now_ts=$(date +%s)
  kubectl annotate --overwrite helmrelease "${THIS_THING}" -n "${THIS_NAMESPACE:-default}" reconcile.fluxcd.io/requestedAt="${now_ts}" 2>/dev/null || true
  kubectl annotate --overwrite kustomization "${THIS_THING}" -n "${flux_ns}" reconcile.fluxcd.io/requestedAt="${now_ts}" 2>/dev/null || true

  cd "${this_cwd}"
)
