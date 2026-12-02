# ADR-0002: pnpm-workspace monorepo

## Context
API, customer/agent web app, admin app and shared validation/money utilities must stay in sync.

## Decision
Single repository with pnpm workspaces: `apps/api`, `apps/web`, `apps/admin`, `packages/shared`, `packages/ui`; shared lint/TS config at the root. No Turborepo/Nx initially (avoid unnecessary dependencies); `pnpm -r --filter` is sufficient. Revisit if CI time becomes an issue.

## Consequences
- Shared Zod schemas and enums (order statuses, networks, phone validation) are defined once.
- Atomic commits across API and UI.
