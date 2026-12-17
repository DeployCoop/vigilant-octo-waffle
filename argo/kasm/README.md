# Kasm Workspaces catalog app — Docker Agent registration

`argocd.yaml` deploys the Kasm control plane (api, manager, proxy,
guac, RDP gateway, bundled PostgreSQL) from the upstream
`kasmtech/kasm-helm` chart behind the cluster ingress at
`https://${THIS_KASM_HOST}.${THIS_DOMAIN}` (443).

The chart provides **no session capacity**: it creates no
Role/RoleBinding and the manager gets no pod-creation RBAC. Workspaces
run on external Docker Agent hosts (or server pools / autoscale
configs) registered after install. VOW does not generate the agent's
compose files — the agent is installed on its host with Kasm's own
installer (`kasm_release` tarball, `--role agent`). This file records
the three configuration requirements that registration against this
ingress-fronted deployment has, all lab-proven 2026-12-17 (agent on
the cluster host, manager reached through the traefik ingress).
Skipping any one of them leaves provisioning blocked even though the
control plane reports Synced/Healthy and admin login works.

## 1. Manager `public_port` must be 443 (the ingress), not 8443

8443 is the **agent proxy's own listener** — the port browsers connect
to on the agent host for session traffic. It is not where the manager
lives. In this deployment the manager/API are only reachable through
the ingress on 443, so the agent config must point there:

```yaml
# /opt/kasm/current/conf/app/agent.app.config.yaml (agent host)
manager:
  hostname: kasm.example.com   # ${THIS_KASM_HOST}.${THIS_DOMAIN}
  public_port: 443             # ingress port — NOT 8443
```

(Exact key nesting follows the installed agent version's config file;
the requirement is the value: manager port 443.) Pointing the agent
at 8443 makes it try to check in with a manager that is not there.

## 2. `extra_hosts` for the public hostname in BOTH agent and proxy

The session nginx (in the proxy service) resolves the manager
hostname as an upstream, and the agent resolves it for check-in.
Where `kasm.<domain>` has no DNS record reachable from inside the
agent's containers — the normal case for a `.local`-style internal
domain — both services need an explicit host mapping to the address
that answers 443 for that hostname (the ingress load-balancer IP; on
a single-node cluster, the node IP):

```yaml
# docker-compose override on the agent host, merged over the
# installer-generated compose file. Service names shown are the
# installer's defaults — confirm with `docker compose config
# --services` before applying.
services:
  kasm_agent:
    extra_hosts:
      - "kasm.example.com:192.0.2.10"   # ingress IP answering :443
  kasm_proxy:
    extra_hosts:
      - "kasm.example.com:192.0.2.10"
```

Adding it to only one service is not enough: agent-only leaves the
session proxy unable to resolve its manager upstream; proxy-only
leaves the agent unable to check in.

## 3. `agent_installed` must be true on the registered server record

A freshly registered static agent's server record defaults to
`agent_installed: false`, and provisioning then fails with
"No Agent slots available" even though the agent is registered,
enabled, and reporting in. There is no chart value or preseed section
for static servers (the chart's preseed `agent_installed` field only
covers autoscale configs), so this is a post-registration step:

- Admin UI: Infrastructure → Servers → edit the agent → set
  **Agent Installed** on, and confirm the server is enabled; or
- API: update the server record setting `"agent_installed": true`
  (admin API), then verify with `POST /api/public/get_servers`
  (Developer API key with Servers View) that the record shows
  `"agent_installed": true` and `"enabled": true`.

## Extracting credentials for the installer

The `kasmSecrets` values in `argocd.yaml` are quoted YAML strings.
When copying a token/password out of the rendered ArgoCD Application
values for the agent installer, strip the surrounding quotes — passing
them through verbatim registers the agent with the wrong secret and
fails check-in with an auth error that looks like a network problem.

## Verification

1. Agent registered and enabled, `agent_installed: true` (above).
2. A workspace image registered and enabled (e.g. a `kasmweb/*`
   terminal image pulled on the agent host).
3. `POST /api/public/request_kasm` for that image reaches
   `operational_status: running` and the session container is up on
   the agent host.
