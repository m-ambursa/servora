# VTpass response fixtures

These responses are **derived from VTpass's public API documentation**, not recorded from the live
sandbox. No VTpass credentials were available when they were written.

Before going live, replace each file with a response recorded from the VTpass sandbox (strip
tokens, phone numbers and names), then re-run `pnpm test` (`vtpass.provider.spec.ts`). A changed
field name or code shows up as a failing contract test instead of a wrong outcome in production.
