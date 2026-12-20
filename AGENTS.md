# Working on Beluga

Beluga is a pre-release, plugin-composed coding agent harness. Treat this file as operational engineering policy. Read only the docs relevant to your task.

## Commands

- Full verification (0 warnings, 0 errors): `pnpm format && pnpm run check`
- Focused package tests: `pnpm --filter <pkg> exec vitest run <test-file>`
- Windows desktop build: `pnpm --filter @workspace/desktop run prepare:windows` then `pnpm --filter @workspace/desktop run package:windows`
- Scripts and manifests are authoritative for commands and versions.

## Read by task

- Product scope or priorities: [product](docs/product.md) and [roadmap](docs/roadmap.md).
- Packages, services, plugin registration or Host transport: [architecture](docs/architecture.md).
- UI, theme, responsive layout or interactions: [design system](docs/design-system.md) (including its scoped extension register).
- Changing an architectural choice: the relevant [decision record](docs/decisions/).
- Writing or deleting docs: [documentation policy](docs/README.md).
- Setup, source builds and test patterns: [README](README.md) and [development](docs/development.md#write-and-review-tests).

## Architecture and engineering principles

- **Plugin boundaries**: Apps assemble plugins. Keep feature state and commands out of the shell and shared UI; respect dependency directions in [architecture](docs/architecture.md).
- **Make invalid states unrepresentable**: Fix bugs by simplifying or deleting broken state models, never by stacking `if/else` guards or parallel maps/flags onto them. If review findings repeat in the same flow, stop incremental patching, compare against established market designs, and simplify the underlying state machine so complexity decreases.
- **Store-owned Single-Flight and immutable intent**: Enforce non-reentrant mutations (such as draft session creation) with Single-Flight locks in the store—not component `useState` that resets on unmount. Resolve effective submission intent (permissions, preset, model, payload) synchronously before any `await`, and only revalidate downward (never escalate permissions mid-flight).
- **Enforce invariants on the Host**: Idempotency mismatch rejection (`409`), permission ceilings, and workspace/file validation belong on the Host. Clients reconcile via `GET` on conflict instead of guessing whether an error occurred before or after commit.
- **No speculative backward compatibility**: Beluga is pre-release. Delete obsolete code paths and accidental workarounds cleanly instead of preserving compatibility shims unless explicitly requested.
- **Delegate to proven libraries**: Prefer battle-tested libraries and official shadcn primitives over hand-rolled infrastructure, without introducing speculative frameworks or external plugin loaders.
- **Explicit sample adapters**: Keep demo/sample adapters explicit. Never fabricate model reasoning, tool activity, permission enforcement, or persistence.

## UI changes

- Start with the configured official shadcn preset (semantic theme values -> public props/composition -> scoped extension only with evidence and user agreement). Moving an override does not remove it.
- Before implementing UI/UX, verify placement, interactions, and states against an established product's rendered UI or source, and record the exact reference. If a UI decision lacks reference evidence—or needs a token, primitive edit, or visible departure—explain trade-offs, maintenance, and accessibility costs and get user agreement first. Research is not implementation approval.
- Verify approved design in rendered views (light/dark, responsive layout, keyboard focus, open/close state). Record replaced components, removed custom behavior, and unresolved differences in review evidence; keep only durable rules in docs.

## Hard boundaries

- **Never** commit personal hostnames, local user paths, LAN IPs, emails, access codes, tokens, or secrets in code, tests, docs, or PR descriptions.
- **Never** copy DSH, Codex, or derivative product implementation, styles, or assets (reference evidence only; official shadcn generation is authorized—preserve third-party notices).
- **Never** stage or commit unless explicitly requested, or promote historical test runs into current verification.
- **Never** certify physical-device or accessibility behavior from viewport emulation alone.

## Verification and documentation

- Run checks appropriate to the change; start with focused tests at the same boundary (one case per independent behavior) before full suites, and avoid overlapping whole-suite runs. Preserve user servers, tabs, and other tasks' resources.
- Refresh Beluga's local development preview after code changes unless asked to skip it, reuse the current URL, and verify it serves the updated build (preview DBs need no backup). Report what was actually checked and its limits.
- Update the owning doc with related code changes (no contradictory appendices or task diaries). Before deleting untracked material, preserve and verify a copy outside the repo and extract durable decisions first.
