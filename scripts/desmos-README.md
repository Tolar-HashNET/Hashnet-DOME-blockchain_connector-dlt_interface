# Actual Desmos v2.0.3 compatibility acceptance

The runner uses the unmodified `in2workspace/in2-desmos-api:v2.0.3` image pinned
to manifest `sha256:1743263b6185647bfdadd2e3568a32b081a9fdc3033598aa56a5ea18abc5b640`.
It needs Docker Desktop, Node 22+, installed project dependencies, a built adapter,
and the existing **upstream Clang 22.x** HashNET V2 binaries. It never compiles C/C++.

```sh
npm run build
docker -H unix:///Users/josip/.docker/run/docker.sock pull in2workspace/in2-desmos-api@sha256:1743263b6185647bfdadd2e3568a32b081a9fdc3033598aa56a5ea18abc5b640
node scripts/desmos-acceptance.cjs --bin-dir /Users/josip/Workspace/HashNET-v2/build-clang22
```

Run the bounded startup cleanup regressions with
`HASHNET_V2_BIN_DIR=/path/to/HashNET-v2/build-clang22 node --test scripts/desmos-local-v2.test.cjs`.
They cover cancellation during port binding and SIGINT/SIGTERM during real-validator startup.

Verify a release artifact by adding `--adapter-image ghcr.io/OWNER/IMAGE@sha256:DIGEST`.
Use the immutable digest of the image being accepted. To test an older source build,
pass its absolute `--adapter-entry /path/to/build/src/server.js`; add
`--expect-startup-failure` to require actual Desmos to reject its GET subscription
404 during startup. This negative mode does not publish a transaction.

When Docker storage cannot hold another image, `--adapter-rootfs
/private/tmp/EXPORT/rootfs` accepts a separately exported **published ARM64 OCI
filesystem**, with no Docker pull, image load or rebuild. Export the immutable
index using a checksum-verified OCI tool, verify its layer digests, and safely
apply whiteouts/extract without following links into the host. This runner does
not download or extract arbitrary archives.

Keep exact raw `index.json`, ARM64 `manifest.json`, `config.json` and
`oci-rootfs-identity.json` beside `rootfs/`. The receipt has:

```json
{
  "schemaVersion": 1,
  "image": "ghcr.io/tolar-hashnet/dome-connector-dlt-interface@sha256:INDEX",
  "platform": "linux/arm64",
  "indexDigest": "sha256:INDEX",
  "manifestDigest": "sha256:ARM64_MANIFEST",
  "configDigest": "sha256:ARM64_CONFIG",
  "verifiedLayerDigests": ["sha256:EACH_LAYER_IN_MANIFEST_ORDER"],
  "extraction": "Verified OCI export tool/version, exact digest and safe extraction command",
  "rootfsTreeSha256": "sha256:SEALED_TREE"
}
```

Compute the tree seal **after the verified export** using
`node scripts/desmos-rootfs.cjs hash /private/tmp/EXPORT/rootfs`. The tree seal
records file content, modes and symlinks; it proves the exported tree stays
unchanged, while the verified OCI exporter establishes its layer provenance.
The runner verifies the raw index/manifest/config hash chain, ARM64 selection,
published startup configuration, tree seal and ARM64 ELF Node. It rejects
symlinks above the root, special filesystem objects and dotenv files. Symlink
resolution follows Linux chroot semantics instead of host absolute links.

The cached, digest-pinned Debian amd64 image supplies only `/usr/sbin/chroot`
and the Docker namespace. Its QEMU bootstrap executes the published ARM64 shell,
Node binary, dynamic libraries, entrypoint, dependencies and built server on the
Linux ARM64 kernel. The rootfs bind and container root are read only. Startup
drops all capabilities then enables only `SYS_CHROOT`, `SETUID` and `SETGID`,
which GNU chroot needs to enter the root and drop to `1000:1000`; `no-new-privileges`
prevents later privilege gains. Acceptance checks `/proc/1/status` to require
UID/GID1000, zero effective/permitted runtime capabilities and NoNewPrivs1.
Adapter RPC and callback URLs use the fixture's network IP, avoiding DNS inside
the exported root. Normal source and Docker image modes retain their existing
behavior. Evidence records the published identity, bootstrap identity, runtime
credentials/capabilities and matching rootfs tree digests before and after the run.

For a separately launched fresh disposable V2 network, replace `--bin-dir` with
`--rpc-url http://127.0.0.1:PORT/jsonrpc`. The runner requires the checked-in DOME
runtime, public fixture key 1's exact disposable genesis balance and zero nonce
before it signs. No arbitrary private key or production RPC option exists.
The runner checks Docker's access to the loopback RPC through
`host.docker.internal` before starting Desmos. It fails if that route is unavailable;
it never changes the validator bind address. Linux users must provide equivalent
Docker-to-loopback routing; this runner's default socket and routing target macOS.

The success gate is the full sequence:

1. Actual Desmos discovers an empty adapter list, creates its subscription with
   `metadata: ["local"]`, loads the fixture trust list, and starts its workflows.
2. Restarting actual Desmos reuses the same adapter and broker subscriptions.
3. The NGSI broker fixture emits a replicable entity notification to Desmos.
4. Desmos creates its producer audit records and calls the real adapter; the
   adapter signs using public key 1 and executes the real contract on four V2
   validator processes (or the explicitly supplied disposable local RPC).
5. The adapter's scheduled callback passes through an unchanged-body recorder
   into actual Desmos, including `ethereumAddress` from the transaction sender.
6. Desmos validates participant trust, executes its M2M client flow against the
   verifier fixture, retrieves the entity, verifies the entity hash and hashlink,
   writes it to the broker fixture and records CONSUMER `PUBLISHED` in Postgres.
7. Historical event retrieval equals the recorded callback, including sender.
   Missing-sender and untrusted-sender callbacks are rejected without audit writes.

The real services are Desmos, PostgreSQL, the candidate adapter and HashNET V2.
External-service fixtures are deliberately limited to the NGSI broker, trust YAML,
M2M credential/token service and source entity API. The verifier fixture accepts a
disposable client assertion and returns a fixture token; it does not establish
production credential validity. The callback recorder forwards the adapter's JSON
unchanged and asserts Desmos's response. There is no substitute Desmos application
or mock chain RPC in the acceptance path. The RPC fixture route only forwards to
the actual validators for containerized adapter runs.

Artifacts default to ignored `artifacts/desmos-compat-TIMESTAMP/`; override with
`--artifacts /absolute/path`. `result.json`, logs, exact container inspect records,
subscriptions, callbacks, broker writes, historical events and Postgres audit
states are retained. The runner loads no `.env`, inherits no application secrets,
and uses only public disposable keys. All host-published ports bind `127.0.0.1`.
Source mode wraps only `net.Server.listen` to force the adapter listener onto
loopback, retaining the actual application startup, router, tail capture and
scheduler; its empty temporary cwd prevents dotenv from reading repository files.
Docker containers have explicit CPU/memory/log limits, and Postgres data lives in
a bounded tmpfs. Desmos runs with a read-only root and 64 MiB `/tmp` tmpfs; its
disk-space health check examines that writable temporary filesystem. Every
resource name begins `dome-desmos-compat-`; cleanup removes
only the exact container/network names created by this invocation. Images and
unrelated containers, volumes and caches are never removed or pruned.
