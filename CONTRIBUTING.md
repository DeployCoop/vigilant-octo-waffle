# Contributing

## Development setup

- **Node 24** — the repo pins it in `.nvmrc` (`nvm use` picks it up) and in
  `engines` across all packages; CI and the shipped Docker image use the
  same version.
- **pnpm 11** — the exact version is pinned by the `packageManager` field in
  the root `package.json`. Install with `pnpm install --frozen-lockfile`.

## Running tests

Each package has its own suite; CI runs all of them.

| Package | Command |
| --- | --- |
| `packages/orchestrator` | `pnpm --filter @vow/orchestrator build && pnpm --filter @vow/orchestrator test` (compiles, then `node --test` on `dist`) |
| `apps/web` | `pnpm --filter @vow/web test` (vitest) and `pnpm --filter @vow/web typecheck` |
| `apps/ink` | `pnpm --filter @vow/ink build && pnpm --filter @vow/ink test` |
| `apps/githubio` | `pnpm --filter @vow/githubio test` (node --test) and `pnpm --filter @vow/githubio typecheck`; built by its own workflow |
| Shell scripts (`src/`) | `scripts/tests/run.sh` (behavioral harness, runs as the **Shell tests** CI job) plus ShellCheck in CI |

## CI and merging

- `main` is protected: pull requests are required, branches must be up to
  date, one approving review is required (an approval is dismissed when
  new commits are pushed), conversations must be resolved, and **seven**
  checks must pass: **Tests & typecheck**, **Production build**, **Lint**,
  **ShellCheck**, **Secrets scan**, **Analyze (javascript-typescript)**,
  and **Shell tests**. If a PR suddenly reports *no checks at all*, it has
  usually gone merge-conflicted — GitHub cannot build the test-merge
  commit, so rebase onto `main` first.
- New CI jobs start out **non-required** and are only promoted to required
  checks after they have run green on `main` at least once.
- Releases are annotated tags (`vX.Y.Z`) with notes kept in
  `CHANGELOG.md` (Keep-a-Changelog format) — add an entry under
  *Unreleased* with your change.

Warning budgets (Plan II §6.2/§7.1): lint warnings and ShellCheck warnings
are ratcheted. Each package's `lint` script carries a `--max-warnings`
budget set at the count when the ratchet landed (web 376, orchestrator
152, ink 13, githubio 1), and `.github/shellcheck-warning-budget.txt`
holds the ShellCheck warning budget (70). CI fails if a count rises;
when you lower a count, lower its budget in the same PR.

File size (Plan III §7.1): keep source files under 1,000 lines. When a
file grows past the limit, split it along its natural seams — the way
the big pages, modals, and engine modules in this repo were split —
rather than letting it keep growing. A step in the **Lint** job lists
every tracked `apps/`/`packages/` source file over the limit (tests and
generated files excluded) as a `::warning` annotation. For now the step
**only warns** and never fails the job; per the decision of 2026-10-21
it becomes a failure in a later cycle, so treat a warning on a file you
are already touching as part of the change.

## A note on native dependencies (allowBuilds)

pnpm 11 refuses to install when a dependency's build script has no
recorded decision (`ERR_PNPM_IGNORED_BUILDS`). When you add a package
with a native build step, record it explicitly in `allowBuilds` in
`pnpm-workspace.yaml` — `true` if the build is needed (e.g. `esbuild`),
`false` if the package ships a prebuilt binding and the script is
unnecessary (e.g. `unrs-resolver`).

## Matrix

Join our [matrix](https://matrix.to/#/#vigilant-octo-waffle:matrix.org) to chat with us directly.

## Updating charts (upstream pins)

Charts live upstream, pinned in VOW — there is no vendored chart
repo any more (the old urban-disco chart copies were cut over in
Waves 1–6). To update a chart:

1. Find the upstream Helm repo and the latest stable release
   (`helm search repo <repo>/<chart> --versions`).
2. Bump `targetRevision` in `argo/<app>/argocd.yaml` to the new pin
   — never `HEAD`.
3. `helm template` the new chart with the app's values and check the
   render still makes sense (new required values, renamed keys).
4. If the app is covered by the parity fixtures, regenerate the
   goldens (`VOW_PARITY_UPDATE=1`) and check the diff is only the
   cutover.

## useful regex

This one readies an env var for the defaults.env
```
s/^\(.*\)=\(.*\)/: "${\1:=\2}"/
```

prep a values.yaml to be embedded in argo.yaml:
```
'<,'>s/^/        /
```

change a storageClass line to use our variable:
```
s/\(storageClass:\).*/\1 "${THIS_STORAGECLASS}"
```

## Adding applications

Perhaps the easiest way to contribute is to add more applications.  

Here are the steps to add another helm chart:

1. Find the chart's upstream Helm repo and verify the latest stable release (`helm search repo <repo>/<chart> --versions`).
1. Create a directory with your apps name in the `argo` directory and add `argocd.yaml` pointing at the upstream repo with the version pinned in `targetRevision` — never `HEAD`. e.g. [argo/kubeshark](https://github.com/DeployCoop/vigilant-octo-waffle/tree/main/argo/kubeshark)
1. Take the values you need from the upstream chart's values.yaml and inline them under `helm.values` in the `argocd.yaml`. Do not keep a separate `values.yaml` file.
1. Verify with `helm template` against the pinned chart version before opening the PR.
1. Add the argo yaml file `argocd.yaml`in the `argo/YOURAPP` directory. e.g. [argo/bao/argocd.yaml](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/argo/bao/argocd.yaml)
1. Add any more yaml like ingresses to the `init/YOURAPP` directory. e.g. [init/argo](https://github.com/DeployCoop/vigilant-octo-waffle/tree/main/init/bao)
1. Add host for your application to [src/hosts](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/src/hosts).
1. Add env vars to [src/default.env](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/src/default.env).
1. Add YOURAPP_ENABLED=true to [src/example.env.enabler](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/src/example.env.enabler) must match ${THIS_THING}_ENABLED as set in the `src/YOUR_APP.sh` script and you must convert all lower to upper case and replace all dashes with underscores and 
1. Create a script in `src` that installs your application. e.g. [src/bao.sh](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/src/bao.sh)
1. Add this script to [src/big_list](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/src/big_list)


### helper script [newApp.sh](./src/newApp.sh)
You can run the helper script [newApp.sh](./src/newApp.sh) e.g.

```
src/newApp.sh mynewapp
```

to automatically create:

[argo/${THIS_THING}](./argo/${THIS_THING})
[src/${THIS_THING}.sh](./src/${THIS_THING}.sh)

and add the necessary lines to:

[src/hosts](./src/hosts)
[src/example.env.enabler](./src/example.env.enabler)
[src/example.env.enabler](./src/example.env.enabler)
[src/big_list](./src/big_list)

replacing mynewapp in those files 

You will still need to perform these steps and inspect all new files.

1. Take the values.yaml from your chart and append it to the argocd.yaml in the `argo/YOURAPP` directory. e.g. bao [argo/bao/values.yaml](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/argo/bao/values.yaml)
1. Add any more yaml like ingresses to the `init/YOURAPP` directory. e.g. [init/bao](https://github.com/DeployCoop/vigilant-octo-waffle/tree/main/init/bao)
1. Add env vars to [src/default.env](https://github.com/DeployCoop/vigilant-octo-waffle/blob/main/src/default.env).
