# Remio Engineering Rules (AGENTS.md)

Remio is a local multi-model agent orchestration studio running on Windows with Node.js 24+ native TypeScript execution.

## Core Coding Constraints (Mandatory for All Workers)
1. **Runtime**: Node 24+ native ESM TypeScript (`allowImportingTsExtensions: true`, `erasableSyntaxOnly: true`). Always use explicit `.ts` extensions on relative imports and `import type` for type-only imports. Do NOT use TypeScript `enum`, `namespace`, or parameter properties (`constructor(private x: number)`), as they break Node native type stripping.
2. **Zero Bloat / KISS**: Prefer Node built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:http`, `node:crypto`, `node:test`, `node:assert/strict`). Do NOT add npm runtime dependencies unless explicitly requested by the mandate.
3. **No Defensive Over-Engineering**: Never invent unrequested optimistic locks, generic retry frameworks, abstract base classes, or speculative `throw` guards for scenarios outside the mandate. Fail cleanly with concise, actionable errors.
4. **Windows Path & Process Safety**: Always use `execFile` / `execFileSync` (never shell string interpolation) when calling `git` or local CLIs. Handle Windows CRLF line endings and paths with spaces or Chinese characters cleanly.
5. **Security & Privacy**: Never print or log API keys, auth tokens, or owner keys from `~/.agent-autoloop/config.json`. Local HTTP servers bind strictly to `127.0.0.1`.
6. **Self-Driven Execution**: Complete every deliverable and run all verification commands (`npm run typecheck`, `npm test`) until exit code 0 before ending the turn. Never stop mid-task to ask whether to continue.
7. **Concise Receipt**: Final turn message must stay brief and factual: changed files, exact verification command outcomes, blockers (`None` if none).
