# ADR-0011: Runtime stack versions, native ESM and Zod validation

## Context
At Phase 1 (December 2026) the current major versions are NestJS 12 (ESM-only), Prisma 7 (driver adapters, `prisma.config.ts`, generated client in the source tree) and TypeScript 7 (native compiler). typescript-eslint supports TypeScript `< 6.1`.

## Decision
- **Node 22 LTS, native ESM** (`"type": "module"`, `NodeNext` resolution, `.js` import suffixes).
- **NestJS 12** with Express 5. Decorator metadata is emitted by `tsc` for builds and by SWC (`unplugin-swc`) for tests; `tsx`/esbuild is not used for the API because it cannot emit decorator metadata.
- **Prisma 7** with `@prisma/adapter-pg`; the client is generated into `apps/api/src/generated` (git-ignored) and compiled with the app.
- **TypeScript 6.0** (latest version supported by typescript-eslint); revisit TypeScript 7 when lint tooling supports it.
- **Zod 4** is the single validation library for API requests, frontends and environment configuration (no class-validator/class-transformer). OpenAPI schemas are generated from the Zod schemas.
- **jose** for JWTs; TOTP implemented in-house on `node:crypto` (≈80 lines, RFC 6238 test vectors) instead of an extra dependency.

## Consequences
One validation language across the stack. Tests need the SWC plugin. Library choices avoid packages whose peer ranges do not yet include NestJS 12 (e.g. a Redis throttler storage, implemented in-house as a 20-line Lua script).
