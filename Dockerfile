# Multi-stage Dockerfile for Vigilant Octo Waffle Next.js Web Control Plane
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS base
# Audit L5: bundled CLIs below were hardcoded linux-amd64, so an arm64
# build produced an image whose CLIs died with exec-format errors at
# runtime. Each install now selects the artifact for TARGETARCH
# (BuildKit-populated; defaults to amd64 for non-BuildKit builds) and
# verifies it against a per-arch pinned checksum. Only the amd64
# digests were pinned in-repo; the *_SHA256_ARM64 args are intentionally
# empty (no digest is fabricated here), so an arm64 build FAILS AT BUILD
# TIME with instructions until the official arm64 digest — from the same
# checksum file named in each tool's comment — is pinned in the
# corresponding ARG default (or passed via --build-arg). Unsupported
# architectures also fail the build instead of shipping broken binaries.
ARG TARGETARCH
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
# pnpm is provisioned by an exact-version npm install, not corepack:
# Node 25+ no longer ships corepack, so `corepack enable` hard-fails on
# newer bases. Keep this version in lockstep with "packageManager" in
# package.json — bump the two as a pair (CI reads packageManager via
# pnpm/action-setup; the image must run the same pnpm the lockfile was
# generated with).
RUN npm install -g pnpm@12.29.0

# Install system dependencies & CLIs needed for cluster management.
# Batch E3 additions (allowlisted in packages/orchestrator/src/executor.ts
# or hard-required by src/check_cmd.bash and the shell runners, previously
# absent from the image): jq, gettext-base (envsubst), parallel (GNU
# parallel, used by the k3s batch-join scripts), pwgen, sshuttle,
# openssh-client (ssh/scp), mkcert (local CA certs, tls.ts). All are
# Debian bookworm packages, verified against packages.debian.org/bookworm
# on 2026-12-06, and apt verifies the archive signature — that is the
# checksum story for these, matching the unpinned curl/git/openssl above.
# mkcert is 1.4.4-1 in bookworm, the same version as upstream latest
# (v1.4.4); upstream publishes no checksum file, so the signed Debian
# package is the verified source rather than a curl of the release binary.
RUN apt-get update && apt-get install -y \
    curl \
    git \
    bash \
    openssl \
    ca-certificates \
    jq \
    gettext-base \
    parallel \
    pwgen \
    sshuttle \
    openssh-client \
    mkcert \
    && rm -rf /var/lib/apt/lists/*

# Install kubectl (pinned + checksum-verified, Plan III §8.1).
# Dependabot does not track these curl installs: bump KUBECTL_VERSION and
# KUBECTL_SHA256 together. The digest is the official
# https://dl.k8s.io/release/<version>/bin/linux/amd64/kubectl.sha256 file.
# Deliberately NOT latest kubectl: pinned to the newest 1.32.x patch
# (same-minor ceiling) to stay in skew with the 1.32.3 cluster; bump
# the minor only when the cluster minor moves.
ARG KUBECTL_VERSION="v1.32.13"
ARG KUBECTL_SHA256="db2ae479a63f3665d7f704ab18c0d4d4050144237980763221835b7305703c4c"
ARG KUBECTL_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${KUBECTL_SHA256}" ;; arm64) SHA="${KUBECTL_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "kubectl $ARCH checksum not pinned: set KUBECTL_SHA256_ARM64 from https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/arm64/kubectl.sha256" >&2; exit 1; fi; \
    curl -fLO "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl" \
    && echo "${SHA}  kubectl" | sha256sum -c - \
    && chmod +x kubectl \
    && mv kubectl /usr/local/bin/

# Install kind (pinned + checksum-verified, Plan III §8.1).
# Bump KIND_VERSION and KIND_SHA256 together; the digest is the official
# kind-linux-amd64.sha256sum published with the kind release. The node
# image the clusters boot is pinned separately in src/kind-config.tpl —
# bump it with KIND_VERSION: kind only guarantees node images built for
# its own release, and its default image tracks the newest Kubernetes
# (v1.37.0 for kind v0.33.0), well past this repo's 1.32 cluster line.
ARG KIND_VERSION="v0.33.0"
ARG KIND_SHA256="aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d"
ARG KIND_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${KIND_SHA256}" ;; arm64) SHA="${KIND_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "kind $ARCH checksum not pinned: set KIND_SHA256_ARM64 from the kind-linux-arm64.sha256sum in the kind ${KIND_VERSION} release" >&2; exit 1; fi; \
    curl -fLo ./kind "https://kind.sigs.k8s.io/dl/${KIND_VERSION}/kind-linux-${ARCH}" \
    && echo "${SHA}  kind" | sha256sum -c - \
    && chmod +x ./kind \
    && mv ./kind /usr/local/bin/kind

# Install helm (pinned + checksum-verified, Plan III §8.1).
# HELM_VERSION must match the azure/setup-helm pin in
# .github/workflows/ci.yml (Plan III §8.2) so CI tests the helm the image
# ships. Bump HELM_VERSION and HELM_SHA256 together; the digest is the
# official https://get.helm.sh/helm-<version>-linux-amd64.tar.gz.sha256sum.
ARG HELM_VERSION="v4.3.3"
ARG HELM_SHA256="6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656"
ARG HELM_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${HELM_SHA256}" ;; arm64) SHA="${HELM_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "helm $ARCH checksum not pinned: set HELM_SHA256_ARM64 from https://get.helm.sh/helm-${HELM_VERSION}-linux-arm64.tar.gz.sha256sum" >&2; exit 1; fi; \
    curl -fsSL -o helm.tar.gz "https://get.helm.sh/helm-${HELM_VERSION}-linux-${ARCH}.tar.gz" \
    && echo "${SHA}  helm.tar.gz" | sha256sum -c - \
    && tar -zxvf helm.tar.gz \
    && mv linux-${ARCH}/helm /usr/local/bin/helm \
    && chmod +x /usr/local/bin/helm \
    && rm -rf linux-${ARCH} helm.tar.gz

# Install the remaining allowlisted runtime binaries (bug-hunt Batch E3).
# The orchestrator's allowlist (packages/orchestrator/src/executor.ts)
# also permits argocd, flux, velero, docker, mkcert, k3d, k3s, ssh, scp,
# git and hubble, and src/check_cmd.bash hard-requires jq, yq, envsubst,
# parallel, pwgen and sshuttle — but the image shipped only kubectl,
# kind and helm, so every one of those paths died with a bare ENOENT
# in-container (argocd deploy/sync, docker builder/backups, k3d, the
# check_cmd.bash gate itself). Each install below follows the same
# pattern as kubectl: ARG VERSION + ARG SHA256, curl, sha256sum -c -,
# chmod, mv to /usr/local/bin. Dependabot does not track these curl
# installs: bump each VERSION and SHA256 together. Versions are the
# verified-latest upstream releases as of 2026-12-13; each digest below
# was taken from the official release checksum file named in its comment
# (and re-verified against a fresh download of the artifact).

# Install argocd (pinned + checksum-verified, Batch E3).
# Bump ARGOCD_VERSION and ARGOCD_SHA256 together; the digest is the
# official https://github.com/argoproj/argo-cd/releases/download/<version>/cli_checksums.txt
# entry for argocd-linux-amd64. The orchestrator only uses
# `app create/sync/get/manifests` plus --grpc-web, all still present
# in the 3.x CLI. Note the CLI is 3.x while the cluster's ArgoCD server
# may be older (chart default); the CLI warns on skew but the invoked
# subcommands are unchanged.
ARG ARGOCD_VERSION="v3.6.6"
ARG ARGOCD_SHA256="7d501846c7fadf6e2cd3d077fb522f5464f9000b795c0530a154ed080dba8a51"
ARG ARGOCD_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${ARGOCD_SHA256}" ;; arm64) SHA="${ARGOCD_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "argocd $ARCH checksum not pinned: set ARGOCD_SHA256_ARM64 from the argocd-linux-arm64 entry in cli_checksums.txt of the ${ARGOCD_VERSION} release" >&2; exit 1; fi; \
    curl -fsSL -o argocd "https://github.com/argoproj/argo-cd/releases/download/${ARGOCD_VERSION}/argocd-linux-${ARCH}" \
    && echo "${SHA}  argocd" | sha256sum -c - \
    && chmod +x argocd \
    && mv argocd /usr/local/bin/argocd

# Install flux (pinned + checksum-verified, Batch E3).
# Bump FLUX_VERSION and FLUX_SHA256 together; the digest is the official
# https://github.com/fluxcd/flux2/releases/download/v<version>/flux_<version>_checksums.txt
# entry for flux_<version>_linux_amd64.tar.gz. (FLUX_VERSION is bare —
# the release tag is v<version> but the tarball name has no `v`.)
# The CLI deliberately runs ahead of the in-cluster controllers
# (Flux 2.7.5, the Kubernetes 1.32 ceiling): cluster-mode
# `flux migrate` rewrites stored versions to each CRD's own storage
# version, so a newer CLI is skew-safe for the upgrade procedure in
# docs/FLUX_UPGRADE.md. Filesystem migration is NOT skew-safe by
# default — pass `flux migrate -f . --version=2.7` for this repo.
# Do not use this CLI's `flux install`/`bootstrap` against the
# 1.32 cluster: it would install 2.10 controllers needing k8s
# 1.35.2+.
ARG FLUX_VERSION="2.10.2"
ARG FLUX_SHA256="bb8d4e122bbd22224ecbbd519e0ef65d74e2468410f4293ad56926d1db769544"
ARG FLUX_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${FLUX_SHA256}" ;; arm64) SHA="${FLUX_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "flux $ARCH checksum not pinned: set FLUX_SHA256_ARM64 from the flux_${FLUX_VERSION}_linux_arm64.tar.gz entry in flux_${FLUX_VERSION}_checksums.txt" >&2; exit 1; fi; \
    curl -fsSL -o flux.tar.gz "https://github.com/fluxcd/flux2/releases/download/v${FLUX_VERSION}/flux_${FLUX_VERSION}_linux_${ARCH}.tar.gz" \
    && echo "${SHA}  flux.tar.gz" | sha256sum -c - \
    && tar -zxvf flux.tar.gz \
    && mv flux /usr/local/bin/flux \
    && chmod +x /usr/local/bin/flux \
    && rm -rf flux.tar.gz

# Install velero (pinned + checksum-verified, Batch E3).
# Bump VELERO_VERSION and VELERO_SHA256 together; the digest is the
# official https://github.com/vmware-tanzu/velero/releases/download/<version>/CHECKSUM
# entry for velero-<version>-linux-amd64.tar.gz.
ARG VELERO_VERSION="v1.19.0"
ARG VELERO_SHA256="048d6965f152e9fe3e39e290caa3e8297009eaaa071946ff414417de20281ffe"
ARG VELERO_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${VELERO_SHA256}" ;; arm64) SHA="${VELERO_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "velero $ARCH checksum not pinned: set VELERO_SHA256_ARM64 from the velero-${VELERO_VERSION}-linux-arm64.tar.gz entry in the release CHECKSUM file" >&2; exit 1; fi; \
    curl -fsSL -o velero.tar.gz "https://github.com/vmware-tanzu/velero/releases/download/${VELERO_VERSION}/velero-${VELERO_VERSION}-linux-${ARCH}.tar.gz" \
    && echo "${SHA}  velero.tar.gz" | sha256sum -c - \
    && tar -zxvf velero.tar.gz \
    && mv velero-${VELERO_VERSION}-linux-${ARCH}/velero /usr/local/bin/velero \
    && chmod +x /usr/local/bin/velero \
    && rm -rf velero-${VELERO_VERSION}-linux-${ARCH} velero.tar.gz

# Install the Docker CLI only (pinned + checksum-verified, Batch E3).
# Bump DOCKER_VERSION and DOCKER_SHA256 together; the digest is the
# official https://download.docker.com/linux/static/stable/x86_64/docker-<version>.tgz.sha256
# file. The static tarball also contains dockerd/containerd — only the
# client binary is extracted; the daemon is NOT installed. The daemon
# socket comes from the compose mount (/var/run/docker.sock in
# docker-compose.yaml), so the CLI talks to the host daemon.
ARG DOCKER_VERSION="29.10.2"
ARG DOCKER_SHA256="6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9"
ARG DOCKER_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) DARCH="x86_64"; SHA="${DOCKER_SHA256}" ;; arm64) DARCH="aarch64"; SHA="${DOCKER_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "docker $ARCH checksum not pinned: set DOCKER_SHA256_ARM64 from https://download.docker.com/linux/static/stable/aarch64/docker-${DOCKER_VERSION}.tgz.sha256" >&2; exit 1; fi; \
    curl -fsSL -o docker.tgz "https://download.docker.com/linux/static/stable/${DARCH}/docker-${DOCKER_VERSION}.tgz" \
    && echo "${SHA}  docker.tgz" | sha256sum -c - \
    && tar -zxvf docker.tgz docker/docker \
    && mv docker/docker /usr/local/bin/docker \
    && chmod +x /usr/local/bin/docker \
    && rm -rf docker docker.tgz

# Install k3d (pinned + checksum-verified, Batch E3).
# Bump K3D_VERSION and K3D_SHA256 together; the digest is the official
# https://github.com/k3d-io/k3d/releases/download/<version>/checksums.txt
# entry for _dist/k3d-linux-amd64.
ARG K3D_VERSION="v5.9.0"
ARG K3D_SHA256="06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0"
ARG K3D_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${K3D_SHA256}" ;; arm64) SHA="${K3D_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "k3d $ARCH checksum not pinned: set K3D_SHA256_ARM64 from the _dist/k3d-linux-arm64 entry in checksums.txt of the ${K3D_VERSION} release" >&2; exit 1; fi; \
    curl -fsSL -o k3d "https://github.com/k3d-io/k3d/releases/download/${K3D_VERSION}/k3d-linux-${ARCH}" \
    && echo "${SHA}  k3d" | sha256sum -c - \
    && chmod +x k3d \
    && mv k3d /usr/local/bin/k3d

# Install hubble (pinned + checksum-verified, Batch E3).
# Bump HUBBLE_VERSION and HUBBLE_SHA256 together; the digest is the
# official https://github.com/cilium/hubble/releases/download/<version>/hubble-linux-amd64.tar.gz.sha256sum
# file. The eBPF studio reads flows from Hubble Relay through this CLI
# (packages/orchestrator/src/hubble.ts, allowlisted by #160).
ARG HUBBLE_VERSION="v1.20.5"
ARG HUBBLE_SHA256="d69b44afe87cb66d10c6e45b03c0c8e2996d78f1c41b7b968d7d96c03ea4b12f"
ARG HUBBLE_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${HUBBLE_SHA256}" ;; arm64) SHA="${HUBBLE_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "hubble $ARCH checksum not pinned: set HUBBLE_SHA256_ARM64 from hubble-linux-arm64.tar.gz.sha256sum in the ${HUBBLE_VERSION} release" >&2; exit 1; fi; \
    curl -fsSL -o hubble.tar.gz "https://github.com/cilium/hubble/releases/download/${HUBBLE_VERSION}/hubble-linux-${ARCH}.tar.gz" \
    && echo "${SHA}  hubble.tar.gz" | sha256sum -c - \
    && tar -zxvf hubble.tar.gz \
    && mv hubble /usr/local/bin/hubble \
    && chmod +x /usr/local/bin/hubble \
    && rm -rf hubble.tar.gz

# Install yq (pinned + checksum-verified, Batch E3).
# Bump YQ_VERSION and YQ_SHA256 together; the digest is the SHA-256
# column of the official
# https://github.com/mikefarah/yq/releases/download/<version>/checksums
# file (a multi-hash file; the column order is in the companion
# checksums_hashes_order file and upstream's extract-checksum.sh
# extracts it — `extract-checksum.sh SHA-256 yq_linux_amd64`).
# This is mikefarah/yq, not the Debian `yq` package (a different tool).
ARG YQ_VERSION="v4.55.1"
ARG YQ_SHA256="6e92be74575f4a03255b0aff9f7fcba37071a26c955387d4f62ca21ed4e190e9"
ARG YQ_SHA256_ARM64=""
RUN ARCH="${TARGETARCH:-amd64}"; \
    case "$ARCH" in amd64) SHA="${YQ_SHA256}" ;; arm64) SHA="${YQ_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH: $ARCH" >&2; exit 1 ;; esac; \
    if [ -z "$SHA" ]; then echo "yq $ARCH checksum not pinned: set YQ_SHA256_ARM64 via extract-checksum.sh SHA-256 yq_linux_arm64 on the ${YQ_VERSION} release checksums file" >&2; exit 1; fi; \
    curl -fsSL -o yq "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${ARCH}" \
    && echo "${SHA}  yq" | sha256sum -c - \
    && chmod +x yq \
    && mv yq /usr/local/bin/yq

# k3s is deliberately NOT installed in this image (Batch E3 decision).
# The k3s v1.37.3+k3s1 binary is ~78 MB (its official
# sha256sum-amd64.txt lists 08ff1663d3e1aa392785c3d8928a33b296ccb6753037e00b490ce35a9810ec3c
# for it), and a k3s server/agent cannot run in this unprivileged
# container anyway (no systemd; the app runs as uid 1000 node). No
# orchestrator code path executes the k3s binary in-container — the k3s
# scripts shell out to `sudo k3s ...` on hosts, and src/check_cmd.bash
# already degrades gracefully when k3s is absent
# (K3S_AUTO_INSTALL_REQUIRED). Shipping 78 MB only so `command -v k3s`
# succeeds would buy `k3s --version` and `k3s kubectl` (redundant with
# the kubectl above) at a version skewed from it (k3s 1.37 vs kubectl
# 1.32). The install-script alternative is the unpinned/unverified
# pattern the bug hunt flagged (S4-N-L4). Instead, the executor fails
# a k3s spawn with a typed "not available in this image" error
# (ProcessManager.runCommand resolves the binary on PATH before
# spawning) rather than a bare spawn ENOENT. `k3s` stays in
# ALLOWED_EXECUTABLES so the route still validates — it fails closed
# at spawn time with that message.

WORKDIR /app

FROM base AS builder
# All four package tsconfigs extend the root tsconfig.base.json (strict,
# skipLibCheck, casing flag, target); it must be in the build context or
# every package's `tsc` fails with TS5083 (and, with skipLibCheck lost,
# TS7016 from untyped transitive deps). Keep this COPY in sync with any
# future root-level file a package config extends.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/ ./packages/
COPY apps/ ./apps/
# The orchestrator shells out to the bash runners and templates under
# src/ at runtime and locates the workspace root via src/default.env;
# the tree must ship in the image (Plan III §8.4 runtime contents).
COPY src/ ./src/
# The migrate studio reads migration files from migrations/ at the
# project root at runtime; the directory must ship in the image too
# (Phase 0 lesson: root-level content is not in the image unless
# copied — the same trap tsconfig.base.json fell into).
COPY migrations/ ./migrations/

RUN pnpm install --frozen-lockfile
RUN pnpm build

# Ship production-only node_modules in the runner stage (Plan III §8.4):
# a production re-install across every workspace importer, after the
# build (a plain `pnpm prune --prod` hits the same two traps below).
# CI=true: the Docker build has no TTY, and pnpm aborts the
# modules-directory purge it cannot confirm interactively
# (ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY). pnpm's suggested
# alternative, confirmModulesPurge=false, does not coerce from the
# environment for that untyped setting — CI-verified — so CI=true it
# is; its one side effect (a CI-flavored value recorded in the
# install state) is handled in the runner stage, below.
# --ignore-scripts: the pass re-runs workspace lifecycle scripts, and
# the orchestrator's `prepare` is `tsc` — but TypeScript is a
# devDependency being removed by this very pass. The dist output is
# already built above; nothing needs to re-run.
RUN CI=true pnpm install --prod --frozen-lockfile --ignore-scripts

# The orchestrator reads the app catalog data trees at runtime — argo/<app>/argocd.yaml
# to create the Application (argocd.ts), flux/<app>/flux.yaml (or the argo manifest,
# synthesized into Flux when no native file exists: flux.ts), charts/ for local
# charts (helm.ts), and init/ for cluster initialization manifests (bringup.ts) —
# so all four must ship in the image (Batch E/E1: deploy paths threw or returned
# [] inside Docker without them).
# COPY, not a compose bind-mount: the image is also built standalone in CI
# (`docker build`, .github/workflows/ci.yml), where no repo bind-mount exists.
# Placed last in the builder so catalog-data changes do not invalidate the
# install/build layers above. The runner inherits /app whole via
# COPY --from=builder below, so the trees land in the runner too.
# Weight: ~11M total (init/ is 10M, almost all one vendored manifest,
# init/kubeflow_exp/kubeflow.yaml at 9.4M); the trees hold only YAML/MD/TXT
# manifests — no binaries or fixtures. Secret note: the trees are already
# tracked in git, so the image exposes nothing the repo does not.
# (argo/goharbor/argocd.yaml passwords are ${...} envsubst references,
# not plaintext — the earlier S5-H3 note here was stale; confirming the
# previously-committed values were rotated is still worthwhile.)
COPY argo/ ./argo/
COPY charts/ ./charts/
COPY init/ ./init/
COPY flux/ ./flux/

FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
# The builder's production pass ran under CI=true, which records
# enableGlobalVirtualStore=false in the install state; at runtime
# (no CI) pnpm computes its default for that setting, so
# `pnpm start`'s deps-status check reports drift ("The value of the
# enableGlobalVirtualStore setting has changed") — and its default
# response is a production reinstall at every boot (network + store
# writes). The tree is built from the frozen lockfile in this same
# Dockerfile and is immutable at runtime, so demote the check to a
# boot-log warning. The env name is pnpm's own override, read
# verbatim by pnpm's config loader (re-verified on pnpm 12.29.0:
# `pnpm_config_verify_deps_before_run=warn pnpm config get
# verifyDepsBeforeRun` prints warn); the npm_config_ form does not
# reach this setting.
ENV pnpm_config_verify_deps_before_run=warn

# Run as the image's non-root node user (uid 1000, Plan III §8.4). The
# app writes runtime state (.vow/) under /app, so the copy is chowned.
COPY --from=builder --chown=node:node /app ./
# The /app directory itself predates the copy (the base stage's
# WORKDIR created it as root); COPY --chown covers the copied files,
# not that directory inode. The app creates state directories directly
# under /app at runtime, so the directory must be node-owned too.
RUN chown node:node /app
USER node

EXPOSE 3000
# Audit L5: no HEALTHCHECK. Probe the web port (PORT=3000 above; compose
# binds 127.0.0.1:3000) with the curl already in the base image. A
# 2xx/3xx response (incl. an auth redirect) counts as up; connection
# refused or 4xx/5xx fails. Generous start-period for Next.js cold start.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD curl -fsS -o /dev/null http://127.0.0.1:3000/ || exit 1
CMD ["pnpm", "start"]
