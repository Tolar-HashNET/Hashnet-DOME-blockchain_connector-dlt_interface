# Desmos Compatibility Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans for inline work. Independent integration harness work may use superpowers:dispatching-parallel-agents. Verify each task before release.

**Goal:** Publish a Desmos v2.0.3-compatible adapter and prepare an image-only, unsubmitted GitOps PR.
**Architecture:** Adapter-side subscription discovery and on-chain sender enrichment; actual Desmos acceptance in a disposable local environment.
**Tech Stack:** Existing TypeScript/Express/Web3, Jest, Docker, Desmos v2.0.3, PostgreSQL, Clang-22-built HashNET binaries, GHCR/Helm.
**Spec:** `docs/superpowers/specs/2026-12-01-desmos-compatibility-design.md`.

## Global Constraints

No deployment or PR creation. No mainnet writes or production credentials. C/C++ builds only upstream Clang 22.x. Preserve original chart dependencies, signing Secret and restored Desmos URLs. Keep unrelated user/Docker state untouched.

## Review Focus

Subscription listings must match creation without response mutation corrupting state. Historical sender identity must come from the event's transaction, not a local key/event argument. Failed identity reads must not lose events. The integration gate must run actual Desmos startup and callback validation. Release metadata and GitOps must identify the tested public image.

## Task 1: Desmos-compatible subscriptions

- [x] Add failing HTTP regressions to `test/DLTInterface.test.ts`: empty list, create/list, metadata, callback update and detached response data.
- [x] Observe GET 404, implement listing in `src/subscriber/notifier.ts` and `src/routes/routes.ts`, retain existing POST response, and run targeted/full Jest tests.

## Task 2: On-chain sender identity

- [x] Add failing event/retrieval tests in `test/event-pipeline.test.ts` and `test/DLTInterface.test.ts`: actual sender, malformed/missing identity, cursor retry and lookup reuse.
- [x] Add `ethereumAddress` and asynchronous transaction-backed enrichment in `src/utils/types.ts`; await in `src/subscriber/puller.ts` and `src/api/DLTInterface.ts` with per-operation lookup reuse.
- [x] Update existing event fixtures and real-validator assertions. Run TypeScript build/full Jest suite plus optional four-validator tests using existing Clang-22 binaries.

## Task 3: Actual Desmos acceptance

- [x] Add a repeatable isolated runner/fixtures that runs actual Desmos v2.0.3 with disposable dependencies, never public-chain signing.
- [x] Prove the old adapter fails startup, then prove fixed startup/list/create, publication/retrieval, callback validation/trust check and Desmos processing. Record fixture boundaries.
- [x] Verify restart subscription handling and cleanup; retain evidence in isolated temporary artifacts. SIGINT/SIGTERM startup cleanup also passes three focused real-validator regressions.

## Task 4: Publish and prepare GitOps

- [x] Review and commit source/tests/docs; update versioned release manifest and publish a fresh `mainnet-v2-YYYYMMDD-*` tag through existing Actions.
- [x] Verify both platforms/anonymous digest, rerun Desmos acceptance against the published ARM64 artifact filesystem using its own runtime, and obtain an independent final code/release review. See `deployment/desmos-acceptance-20261201.json`.
- [x] From latest GitOps upstream `main`, change only production HashNET image tag and wrapper version, preserving Maria's URLs/dependencies/Secrets. Lint/render and inspect the exact diff.
- [x] Push fork branch and open a prefilled compare/PR page, stopping before Create pull request. Safari shows the correct upstream `main`, fork branch, mergeable status, one commit and two files. No PR was submitted and no deployment was performed.
