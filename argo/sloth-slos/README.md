# SLOs as code (Sloth)

Track 4: the four services from the SLO studio
(`packages/orchestrator/src/slo.ts`, `SLO_TARGETS`) as Sloth
`PrometheusServiceLevel` CRs in `slos/`, synced by `argocd.yaml`
and consumed by the sloth controller (`argo/sloth`, chart 0.16.0,
image v0.12.0).

## Wiring shape: operator mode (not generate-and-apply)

The chart already deploys the sloth controller (Deployment with
`--resync-interval` / `--label-selector` / `--namespace` /
`--default-slo-period` args) plus the `PrometheusServiceLevel` CRD
and a ClusterRole granting `prometheusrules` create/update. The
controller watches the CRs cluster-wide and generates one
`PrometheusRule` per CR in the CR's own namespace. Generate-and-apply
(`sloth generate` output committed as manifests) would duplicate
exactly that, and would need a second pipeline to stay in sync — the
CRs are the single source of truth.

The main KPS Prometheus 96.2.1 picks the generated rules up from
any namespace: `prometheusSpec.ruleSelector: {}` and
`ruleNamespaceSelector: {}` (verified in the rendered Prometheus
object, not just in values comments).

## What is covered (30d period, `defaultSloPeriod: "30d"` in the sloth app)

| Service | Availability SLO | Latency SLO |
|---|---|---|
| keycloak (99.9%) | `keycloak-availability` — pod-Ready ratio | — none (see below) |
| nextcloud (99.5%) | `nextcloud-availability` — pod-Ready ratio | — none (see below) |
| postgres (99.99%) | `postgres-availability` — pod-Ready ratio | — none (see below) |
| traefik (99.95%) | `traefik-availability` — pod-Ready ratio | `traefik-latency` — 99% of requests < 100ms (p99 100ms) |

Availability SLI (all four): `kube_pod_status_ready` from
kube-state-metrics, which the KPS chart scrapes (ServiceMonitor
`prometheus-kube-prometheus-kube-state-metrics` in the 96.2.1 render). The query is an
`avg_over_time(...[{{.window}}])` ratio of not-Ready / total pods,
so every burn-rate window is a real time-weighted ratio — the same
definition the SLO studio uses for its live ready ratio.
`pod!~".*-cron-.*"` excludes short-lived CronJob pods (a Succeeded
pod reports Ready=false forever); it is required for nextcloud, whose
values enable `cronjob.enabled: true`.

Latency SLI (traefik only): `traefik_entrypoint_request_duration_seconds_*`
(`entrypoint=~"web|websecure"`, `le="0.1"`), scraped only because
`argo/traefik/argocd.yaml` enables the metrics Service
(`metrics.prometheus.service`) + ServiceMonitor. The histogram
endpoint already existed on the pod; KPS never scraped it before.

## Per-service latency gaps (deliberate, not oversights)

- **keycloak**: Keycloak exposes Micrometer histograms on its own
  `/metrics`, but no VOW Argo app deploys Keycloak (it comes from
  `init/keycloak`), so there is no ServiceMonitor to attach.
- **nextcloud**: the chart's exporter (`metrics.enabled: false`) only
  carries `prometheus.io/scrape` annotations and the chart has no
  ServiceMonitor — enabling it alone would still not land metrics in
  KPS Prometheus.
- **postgres**: no postgres-exporter exists anywhere in this repo.

Until a scraped latency signal exists for one of these, the SLO
studio's `currentLatencyP99Ms` stays null for it — never write an SLI
against a metric that does not exist.

## Generated recording-rule contract (from real `sloth generate`, v0.12.0)

Every SLO produces, labelled `{sloth_id, sloth_service, sloth_slo}`
(plus `sloth_window` on the `ratio_rate*` series):

- `slo:sli_error:ratio_rate{5m,30m,1h,2h,6h,1d,3d,30d}` — error ratio per window
- `slo:current_burn_rate:ratio` — 5m ratio / error budget (the burn rate)
- `slo:period_burn_rate:ratio` — 30d ratio / error budget
- `slo:period_error_budget_remaining:ratio`
- `slo:objective:ratio`, `slo:error_budget:ratio`, `slo:time_period:days`
- `sloth_slo_info` (also carries `sloth_mode`, `sloth_objective`,
  `sloth_spec`, `sloth_version`)

`sloth_id` is `<service>-<slo>`: `keycloak-availability`,
`nextcloud-availability`, `postgres-availability`,
`traefik-availability`, `traefik-latency` (e.g. `sloth_service:
traefik`, `sloth_slo: latency`). The Prometheus API client should key on `sloth_id` / `sloth_service` /
`sloth_slo` — not on `sloth_mode`, whose value differs between the
CLI generation (`cli-gen-k8s`, what produced the names above) and the
in-cluster controller. Alerts are `<Name>` page (`severity: page`)
+ ticket (`severity: ticket`), multiwindow-multiburn.

## History

- S5-L4 fixed here: `sloth.optimizedRules: true` was dead in chart
  0.16.0 (no reference anywhere in the chart) and is deleted.
  Optimized rules are sloth's default generation behaviour anyway
  (the CLI flag is `--disable-optimized-rules`; the chart exposes no
  such knob), so deleting the key loses nothing.
