# Home Assistant

Home Assistant Container — open-source local home automation — packaged
as a Vigilant Octo Waffle local chart, following the `sample-app` pattern
in `charts/`.

Placing this directory under `charts/` makes it appear automatically in
the Applications Catalog (`/apps`, "Custom & Local Charts") and the Helm
Hub (`/helm`) with linting, values inspection, template preview, and
1-click deployment. See `charts/README.md` and
`example.charts/README.md`.

## What it deploys

- Deployment, 1 replica, `Recreate` strategy (single-instance, stateful —
  a rolling update could not attach the ReadWriteOnce `/config` volume)
- Service, ClusterIP, port 8123
- Ingress (nginx, TLS via `mkcert-issuer` by default), host
  `home-assistant.example.com` — change `ingress.host`
- PersistentVolumeClaim, 5Gi, `local-path`, mounted at `/config`
- ServiceAccount (token automount **off** by default — HA needs no k8s API)
- Image: `ghcr.io/home-assistant/home-assistant:2026.12.2` (pinned;
  bump the tag and `appVersion` in `Chart.yaml` together)

## Install

```bash
helm lint ./charts/home-assistant
helm template home-assistant ./charts/home-assistant
helm upgrade --install home-assistant ./charts/home-assistant \
  --namespace home-assistant --create-namespace
```

First boot runs the normal Home Assistant onboarding in the UI. Create
your admin user there; config lives in `/config` on the PVC and survives
upgrades. Back up (Settings > System > Backups) before upgrading the
image tag.

## Host networking vs Ingress

Default is ClusterIP + Ingress (`hostNetwork: false`). That works for the
UI and for network integrations (MQTT, REST, etc.), but local device
discovery (mDNS, SSDP) and Bluetooth will not see devices on your LAN.

Upstream recommends host networking for full discovery. To use it, set:

```yaml
hostNetwork: true
ingress:
  enabled: false
```

and reach Home Assistant at `http://<node-ip>:8123`. Only do this on a
node you control — it binds port 8123 on the host.

## MQTT

This chart does not bundle a broker, and Home Assistant Container has no
add-ons. The repo already has a Mosquitto broker at
`argo/ar80-mosquitto`; point the MQTT integration at that broker once
both are running.

## Key values

| Value | Default | Notes |
| --- | --- | --- |
| `image.tag` | `2026.12.2` | Pinned; `stable` would jump a whole monthly release on pull |
| `timezone` | `America/Chicago` | Passed as `TZ` |
| `hostNetwork` | `false` | `true` for full device discovery, see above |
| `ingress.host` | `home-assistant.example.com` | Set to your real hostname |
| `persistence.size` | `5Gi` | `/config`; set `persistence.existingClaim` to reuse a PVC |
| `persistence.storageClass` | `local-path` | Or `openebs-hostpath` / `openebs-lvmpv` |
| `resources.limits.memory` | `1024Mi` | Requests: 250m CPU / 512Mi |

## Safety defaults & warnings

- **Single replica only.** Home Assistant is single-instance and `/config`
  is a ReadWriteOnce volume; the chart fails to render if
  `replicaCount > 1`.
- **`persistence.enabled=false` loses your config.** It puts `/config` on
  an emptyDir, wiped on every pod restart. Evaluation installs only.
- **The ingress host/issuer are examples.** Ingress stays enabled by
  default for compatibility with existing installs, but you must change
  `ingress.host` from `home-assistant.example.com` (and the
  `cert-manager.io/cluster-issuer` annotation from `mkcert-issuer`) to
  your real hostname/issuer, or set `ingress.enabled: false`.
- **Pod security.** `seccompProfile: RuntimeDefault` is set by default and
  the container drops all capabilities with
  `allowPrivilegeEscalation: false`. `runAsNonRoot` is *not* defaulted:
  the official image runs as root and expects to own `/config`; forcing
  non-root can break first boot. To opt in, chown the volume to your
  uid/gid and set `podSecurityContext.runAsNonRoot/runAsUser/fsGroup`
  (example in `values.yaml`).
