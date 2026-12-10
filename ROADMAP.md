# Roadmap

## Current State

The project provides a local Kubernetes environment with:
- KinD/K3s cluster
- ArgoCD for GitOps deployments
- TLS with mkcert
- Multi-application support (OpenLDAP, Harbor, Nextcloud, OpenProject, etc.)
- Configurable via .env and .env.enabler
- Optional role-based authorization (CASL): named principals with per-principal tokens or OIDC sign-in, scoped grants/revocations, secret redaction, and an audit log — managed in Settings → Access & Audit or via `vow authz` (see ARCHITECTURE.md § Authorization Model)
- K3D as an alternative cluster platform alongside KinD and K3s (`cluster.ts` supports `kind`/`k3d`/`k3s`; `src/k3dUp.sh` / `src/k3dDown.sh`)
- CI/CD pipeline (`.github/workflows/ci.yml`, plus CodeQL and the docs-site workflow)
- Shell-script unit tests (`scripts/tests/run.sh`: 90 tests)

## Next Steps

### Secrets Management
- Implement OpenBAO integration for secret management
- Update all charts to use secrets instead of values in values files
- Create PRs upstream to chart repositories for secret support

### Authorization Follow-ups
- ~~Audit log rotation / size caps for `.vow/audit.log`~~ — implemented: size-based rotation (5 MiB default, `VOW_AUDIT_MAX_BYTES`), 3 generations kept, reader spans generations
- Kubeconfig-context scoping for grants (deferred from authz v1)
- ~~Optional session cookies as an alternative to localStorage tokens~~ — implemented: Plan II WS5 (PR #97) replaced localStorage tokens with httpOnly server-side sessions; the browser stores no token

### Architecture Improvements
- Convert shell scripts to Python where appropriate
- Add more error handling and validation
- Improve logging and status reporting
- Add health checks for all components

### Feature Enhancements
- Improve documentation for production use cases
- Add more application templates (e.g., GitLab, Jenkins)
- Add monitoring and alerting for local cluster

### Development Process
- Improve code formatting and consistency
- Add more examples and tutorials

## Language Considerations

- Bash for the cluster/app shell orchestration in `src/` and `./up`
- TypeScript for the web control plane, the `vow` Ink CLI, and the orchestrator (`packages/orchestrator`), which mirrors the bash runners with a parity test harness
- Python for a few utilities (`src/opensearch-hashpass.py`, `src/harbor_pass.py`)
- Rust for the Wasm hello module (`wasm/hello`)
- Considering Python for more complex logic
- Open to Rust for performance-critical components

## Style Guide

- Using `${this_var}` syntax for variables
- Using double brackets for tests
- Using double parentheses for arithmetic
- All execution should be at the base of the repo
- All scripts should be in the `src` directory
- Avoid `cd` commands, return to root after operations
