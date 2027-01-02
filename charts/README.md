# Local Helm Charts

This is the default local Helm charts directory (`./charts`) for **Vigilant Octo Waffle**.

## Adding Your Own Charts
Any subdirectory placed in this folder containing a valid `Chart.yaml`, `values.yaml`, and `templates/` folder will automatically appear in:
1. The **Applications Catalog (`/apps`)** under the **"Custom & Local Charts"** category.
2. The **Helm Release Inspector & Local Charts Hub (`/helm`)** with automatic linting, values inspection, template preview, and 1-click deployment.
3. The **App Details (`/apps/<chart-name>`)** page for values customization and GitOps / Helm deployment.

## Changing This Directory
You can change this charts directory to any path on your system:
- Set `THIS_CHARTS_DIR="/path/to/charts"` in `.env` or `src/default.env`.
- Or navigate to **Helm Hub (`/helm`)** in the Web UI, type the directory path, and click **Apply Directory**.

For a full reference and examples, see [`example.charts/README.md`](../example.charts/README.md).

## Local app charts

- `boltbooks/` — BoltBooks small-business accounting (Next.js) with
  optional Supabase email/password signup and per-account cloud books.
  Catalog defaults install in local-only mode with an example
  nginx/mkcert ingress host; set `supabase.enabled=true` plus a
  browser-reachable Supabase URL and publishable/anon key (or
  `supabase.existingSecret`) for hosted accounts, after applying the
  BoltBooks Supabase migration. See `boltbooks/README.md`.

- `sabnzbd/`, `flaresolverr/`, `readarr/`, `calibre-web/`, `traktarr/`,
  `flemar/` (unverified stub — see its README), `emby/` — media / *arr /
  download apps.
- `homarr/`, `heimdall/`, `nextcloud/`, `kitchenowl/`, `zoneminder/`,
  `paperclip/` — dashboards, AI agent control plane, and user apps.
- `traefik/`, `openldap/`, `phpldapadmin/`, `postgresql/`,
  `cloudnative-pg/`, `prometheus-operator/` — infrastructure, opt-in
  only: VOW defaults replace these (ingress-nginx, blueprint-authelia
  with file users, blueprint-supabase). Operator charts
  (cloudnative-pg, prometheus-operator) and traefik are minimal
  deployments without CRDs/RBAC; use upstream charts for production.

## Vendored charts

- `multica/` — vendored copy of `oci://ghcr.io/multica-ai/charts/multica`
  version `0.19.2` (`appVersion: v0.19.2`), matching `argo/multica/argocd.yaml`.
  See `multica/README.md` and `argo/multica/README.md`.
- `supabase/` — vendored copy of the `supabase` chart from
  [supabase-community/supabase-kubernetes](https://github.com/supabase-community/supabase-kubernetes),
  commit `c78acffdaf6f9cab5f50a4557ddfffac15059a90` (chart version 0.8.0).
  That commit is the same revision pinned by `argo/supabase/argocd.yaml`
  (`targetRevision`), so the ArgoCD and waffle deploy paths install identical
  chart content. To update: `git archive <new-commit> charts/supabase | tar -x`
  from a clone of the upstream repo into this directory, then re-check
  `argo/supabase/argocd.yaml` and `BLUEPRINT_NEXTJS_SUPABASE` against the new
  values schema. Note: upstream deprecated this chart after the vendored
  commit (in favour of supabase-operator + supabase-project); migrating to
  the operator is a separate decision, not part of a routine pin bump.
