# openldap

OpenLDAP directory server (opt-in; VOW defaults to blueprint-authelia). Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/openldap/` in the Applications Catalog and Helm Hub).

- Image: `osixia/openldap:1.5.0` — Docker Hub osixia/openldap, verified 2026-12-31 (upstream image is unmaintained; pin is the last widely used release).
- Port: 389 (ClusterIP service, ingress disabled by default).
- Persistence: 2Gi PVC at `/var/lib/ldap` (local-path, ReadWriteOnce, replicaCount guard at 1).
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

OPT-IN ONLY: vigilant-octo-waffle defaults to blueprint-authelia with file users. No ingress: LDAP is not HTTP. The osixia image is unmaintained upstream.

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install openldap ./charts/openldap -n <namespace> --create-namespace`
