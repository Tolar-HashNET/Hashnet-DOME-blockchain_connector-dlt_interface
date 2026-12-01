# Desmos v2.0.3 adapter compatibility

Approved scope: the user's 2026-12-01 request to fix both confirmed compatibility issues, test the full flow with Desmos v2.0.3, publish a new public GHCR image, and prepare minimal GitOps changes. Show the PR creation page without submitting; do not deploy.

## Approach

Keep fixes in the HashNET adapter. Desmos v2.0.3 requires an array from `GET /api/v1/subscribe` before creating subscriptions, and an authenticated `ethereumAddress` in callbacks. Expose actual in-memory subscriptions with original event types, optional metadata and callback URL. Resolve the event transaction's actual sender through the canonical `tol_getTransaction` lookup, which supports migrated V1 and V2 events; validate its transaction/block hashes and sender checksum before converting to an Ethereum address. Do not derive identity from ISS, the local signing key or an unauthenticated event argument. Preserve legacy response fields and POST behavior.

Changing Desmos or introducing IED/Redis is outside this fix. The user explicitly chose to keep Maria's restored Desmos URLs and update only the fixed HashNET image plus wrapper chart version. Keep chart dependencies and Secret references unchanged.

## Acceptance and constraints

- Regression tests first reproduce GET 404 and absent sender fields; fixes make them pass and keep the existing suite green.
- Sender enrichment applies to retrieval and live callbacks. Invalid/unavailable transaction data must fail closed without advancing the pull cursor. Reuse transaction lookups within one operation.
- Run actual Desmos v2.0.3, not only a substitute callback server, with isolated Postgres, broker/trust fixtures and HashNET state. Prove subscription discovery/creation and a transaction/event/callback accepted through Desmos into processing; document external services represented by fixtures.
- No production deployments, production Secrets, mainnet transactions, arbitrary Docker cleanup or private-key changes. Use disposable public fixture keys only. All C/C++ compilation uses upstream Clang 22.x.
- Publish a fresh immutable linux/amd64+linux/arm64 release in the existing public GHCR package; verify anonymous access and digest. Never overwrite an old tag.
- Prepare GitOps from latest upstream `main`; leave final Create pull request to the user. An image-only rollout does not claim that PRD has enabled IED replication or switched Desmos to HashNET.
