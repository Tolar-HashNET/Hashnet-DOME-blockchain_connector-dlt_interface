# Desmos v2.0.3 compatibility release — 2026-12-01

## Changes

- `GET /api/v1/subscribe` returns the actual in-memory subscriptions, including event types, optional metadata and callback URL. Desmos v2.0.3 checks this list before creating its subscription. Existing POST status/body remain `201` / `OK`; a repeated callback registration updates one entry.
- Live callbacks and historical events include `ethereumAddress` from the event's confirmed transaction sender. The native transaction lookup supports migrated V1 and V2 events. Transaction/block identity and the TOL sender checksum are validated; neither ISS, the local signing key nor an event author argument is substituted. Missing or inconsistent identity causes the pull page to retry without advancing its cursor. Multiple logs in one transaction reuse the lookup within the operation.
- Existing event fields, publishing, fee/nonce behavior and contract ABI remain unchanged. Subscriptions are still in memory; adapter restarts require subscribers to register again.

## Verification

The TypeScript build and 51 Jest tests passed, including the actual four-validator HashNET V2 suite using existing upstream-Clang-22-built binaries. Negative tests cover invalid/missing transaction identity, failed execution, malformed sender checksums, cursor retry and excluded historical transactions. Date queries select the requested event versions before sender lookups, so unrelated history does not add transaction RPC reads or fail an empty window.

Three additional `node --test scripts/desmos-local-v2.test.cjs` regressions cover cancellation during a pending port bind and SIGINT/SIGTERM while four real validators await startup. Cleanup is registered before spawning and remains idempotent.

The actual Desmos v2.0.3 image is pinned to `sha256:1743263b6185647bfdadd2e3568a32b081a9fdc3033598aa56a5ea18abc5b640`. The pre-fix adapter at `e647817` reproduced the startup failure on GET subscription 404. The fixed source passed:

1. Desmos subscription discovery/creation with metadata, trust initialization and workflow startup.
2. Desmos restart reusing the existing single adapter and broker subscription.
3. Broker notification -> actual Desmos -> actual adapter -> real DOME contract execution on four isolated V2 validators -> scheduled callback -> actual Desmos -> broker publication.
4. PostgreSQL producer audit states `RECEIVED`, `CREATED`, `PUBLISHED` and consumer states `RECEIVED`, `RETRIEVED`, `PUBLISHED`.
5. Matching live/historical event sender, one broker upsert, missing sender rejected with HTTP 400 and an untrusted sender rejected with HTTP 401 without adding audit records.

The external NGSI broker, trust list, verifier/token service and source entity API are bounded local fixtures; they are not production credential/federation acceptance. Desmos, adapter, PostgreSQL and HashNET execution are real. No mainnet writes, production credentials or production cluster were used. The local Docker filesystem reports no usable free space; the isolated test uses bounded tmpfs for PostgreSQL and Desmos's writable temporary/health-check path, not proposed production changes.

Run the repeatable gate with `HASHNET_V2_BIN_DIR=/path/to/HashNET-v2/build-clang22 npm run test:desmos`; see [runner documentation](../scripts/desmos-README.md). Add `-- --adapter-image ghcr.io/tolar-hashnet/dome-connector-dlt-interface@sha256:DIGEST` to verify a published artifact. Published-artifact status and exact source/digest are recorded in [release metadata](../deployment/image-release.json); source acceptance alone is not a claim that an uploaded artifact was tested.

## GitOps boundary

The user explicitly chose an image-only update: keep both Desmos URLs at `http://dlt-adapter:8080`, keep `digitelts`, chart dependencies, contract/RPC/ISS and `access-node-secret/dlt-private-key` unchanged. The production wrapper version and HashNET image tag are the only proposed GitOps changes. Do not copy the former direct-HashNET URLs back during this rollout, and do not add IED/Redis here.

This release makes the adapter compatible with the tested direct Desmos flow; the image-only production rollout does not switch Desmos to HashNET or enable cross-chain replication. Those are separate deployment decisions requiring their own full-stack acceptance. No deployment or PR submission is performed by preparing the release/compare page.
