# phpldapadmin

phpLDAPadmin web UI for OpenLDAP. Vigilant-octo-waffle catalog chart (auto-discovered from
`charts/phpldapadmin/` in the Applications Catalog and Helm Hub).

- Image: `osixia/phpldapadmin:0.9.0` — Docker Hub osixia/phpldapadmin, verified 2026-12-31.
- Port: 80 (ClusterIP service, nginx/mkcert ingress with example host `phpldapadmin.example.com` — change before installing).
- No persistence by default.
- Service-account token automount: false; seccomp RuntimeDefault; capabilities dropped.

Pair with the openldap chart (set PHPLDAPADMIN_LDAP_HOSTS to its service name).

Secrets: never commit real credentials to values. Supply required
passwords/keys via `extraEnv` with `valueFrom.secretKeyRef`.

Install: `helm install phpldapadmin ./charts/phpldapadmin -n <namespace> --create-namespace`
