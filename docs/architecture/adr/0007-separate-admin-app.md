# ADR-0007: Separate admin application

## Decision
Admin dashboard is `apps/admin`, deployed on its own origin (e.g. `admin.<domain>`) with strict CSP, mandatory 2FA, optional IP allow-list at Nginx, and separate cookies. Customer and agent experiences share `apps/web` (agents are customers with the `AGENT` role; the agent portal is a route group).

## Consequences
Customer-side XSS cannot ride admin cookies; admin can be locked down independently. Some UI components are shared via `packages/ui`.
