# Vigilant Octo Waffle Specification

Vigilant Octo Waffle (`DeployCoop/vigilant-octo-waffle`) orchestrates self-hosted Kubernetes stacks, reusable Helm charts, OpenBao secret synchronization, and Cosign-signed OCI chart distribution.

## Core Invariants

### 1. Dual Ingress Controller Selection (`WAFFLE_INGRESS_CONTROLLER`)
- In `packages/orchestrator/src/waffle-blueprints.ts`, blueprint preflight checks resolve `requireController` strictly from `process.env.WAFFLE_INGRESS_CONTROLLER`:
  - `'nginx'` selects `nginx` IngressController.
  - Any other value (including unset) defaults to `traefik`.
- Blueprints consistently pair ingress preflight with `openebs-hostpath` storage class requirements (`autoInstallOpenEBS: true`) and a `globalTimeout: '15m'` with `rollbackOnFailure: true`.

### 2. Zero-Plaintext-Secret Invariant (OpenBao + External Secrets Operator)
- `charts/openbao-eso-templates/` stores reference `ClusterSecretStore` (`external-secrets.io/v1beta1`) and `ExternalSecret` manifests containing zero plaintext secret literals.
- `ClusterSecretStore.yaml` binds `openbao-backend` to OpenBao KV v2 (`server: "http://openbao.openbao.svc.cluster.local:8200"`, `path: "secret"`, `version: "v2"`) using Kubernetes auth (`mountPath: "kubernetes"`, `role: "eso-reader"`, service account `external-secrets/external-secrets`).
- `ExternalSecret.example.yaml` references `openbao-backend` (`kind: ClusterSecretStore`, `refreshInterval: 1h`, `creationPolicy: Owner`) and extracts keys from OpenBao paths such as `app/production`.
- Repository secret hygiene is additionally enforced via `.gitleaks.toml`.

### 3. Cosign-Signed OCI Chart Bundles (`ghcr.io/deploycoop/charts/*`)
- `.github/workflows/oci-publish.yml` sets `OCI_REGISTRY: ghcr.io/deploycoop/charts` and grants `permissions: { contents: read, packages: write, id-token: write }`.
- Every pull request touching `charts/**` runs `helm lint`, `helm template`, and `helm package` (Helm `v3.17.3`) for every directory under `charts/*/` containing a `Chart.yaml`.
- Tag pushes matching `refs/tags/v*` push each `.tgz` bundle to `oci://ghcr.io/deploycoop/charts`, extract the immutable `Digest:` output, and sign `ghcr.io/deploycoop/charts/<name>@<digest>` keyless via `cosign sign --yes`.

## Worked Input/Output Examples

### Example 1: Verify Dual Ingress Controller Resolution
**Command:**
```bash
WAFFLE_INGRESS_CONTROLLER=nginx node -e "console.log(process.env.WAFFLE_INGRESS_CONTROLLER === 'nginx' ? 'nginx' : 'traefik')"
WAFFLE_INGRESS_CONTROLLER=traefik node -e "console.log(process.env.WAFFLE_INGRESS_CONTROLLER === 'nginx' ? 'nginx' : 'traefik')"
```
**Expected Output:**
Exit code `0`; stdout emits:
```text
nginx
traefik
```

### Example 2: Lint & Template Packaged Charts Before OCI Publish
**Command:**
```bash
for chart in charts/*/; do [ -f "${chart}Chart.yaml" ] || continue; helm lint "${chart}" && helm template "${chart}" >/dev/null; done
```
**Expected Output:**
Exit code `0`; every chart with a `Chart.yaml` passes `helm lint` and renders valid Kubernetes YAML without errors. Directories without `Chart.yaml` (such as `charts/openbao-eso-templates/`) are skipped cleanly.

### Example 3: Verify Cosign Signature on Published Chart Digest
**Command:**
```bash
cosign verify --certificate-identity-regexp "https://github.com/DeployCoop/vigilant-octo-waffle/.*" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  "ghcr.io/deploycoop/charts/sample-app@sha256:<digest>"
```
**Expected Output:**
Exit code `0`; Cosign confirms a valid Sigstore OIDC signature bound to `DeployCoop/vigilant-octo-waffle`.

## Edge & Error Cases
- **Invalid or unset `WAFFLE_INGRESS_CONTROLLER`:** Falls back deterministically to `traefik`; never emits an unknown controller identifier.
- **Missing `Digest:` line on `helm push`:** Workflow skips signing for that artifact rather than signing a mutable tag reference.
- **Missing `Chart.yaml` in `charts/*/`:** Raw manifest template folders (`charts/openbao-eso-templates/`) are skipped during packaging so lint remains green without fabricating dummy charts.
- **Plaintext credential committed in manifests:** Rejected by secret-scanning rules in `.gitleaks.toml`.

## Anti-Erosion & Module Boundaries
- **Orchestrator vs Chart seam:** `packages/orchestrator/src/waffle-blueprints.ts` defines declarative stage/preflight composition; `charts/*/` owns Kubernetes manifest rendering; `charts/openbao-eso-templates/` holds reference ESO policy templates.
- **Publishing seam:** `.github/workflows/oci-publish.yml` isolates build, push, and keyless Cosign signing from application code.
- **Modularity threshold:** Keep blueprint builder helpers cohesive and `<= 80 lines` per function; extract shared stage definitions into dedicated builder functions rather than duplicating YAML inline.
