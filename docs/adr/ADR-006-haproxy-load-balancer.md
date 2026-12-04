# ADR-006: HAProxy Load Balancer with Active `/readyz` Health Checks

- **Status**: Accepted
- **Decision**: Use `haproxy:3.0-alpine` (`infra/haproxy/haproxy.cfg`) in front of `api-1` (`:8001`) and `api-2` (`:8002`) instead of open-source Nginx. Open-source Nginx supports only passive health checks (`max_fails`/`fail_timeout`) and does not actively poll `/readyz`. HAProxy runs active HTTP health checks (`option httpchk GET /readyz`, `http-check expect status 200`, `inter 2s fall 2 rise 2`).
- **Consequences**: An instance whose PostgreSQL or audit store becomes unreachable returns `503` from `/readyz` and is removed from rotation within `inter * fall = 4s` configured window. Instances return `X-Served-By` on every response and drain gracefully on `SIGTERM`.
