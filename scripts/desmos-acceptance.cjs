#!/usr/bin/env node
/* Actual Desmos v2.0.3 acceptance. See scripts/desmos-README.md for boundaries.
 * No .env is loaded; all signing uses the publicly known disposable key 1.
 * Cleanup uses exact resource names created by this invocation, never pruning. */
const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const {mkdirSync, mkdtempSync, readFileSync, writeFileSync, openSync, closeSync, existsSync} = require('node:fs');
const {resolve, join} = require('node:path');
const {createHash} = require('node:crypto');
const {launch, reserve, stopChild} = require('./desmos-local-v2.cjs');
const {converters} = require('@tolar/web3-plugin-tolar');

const DESMOS = 'in2workspace/in2-desmos-api@sha256:1743263b6185647bfdadd2e3568a32b081a9fdc3033598aa56a5ea18abc5b640';
const ROOTFS_BOOTSTRAP = 'debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e';
const PUBLIC_KEY_1 = '0x' + '0'.repeat(63) + '1';
const SENDER = '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf';
const ORGANIZATION = 'DOME-DESMOS-COMPAT-DISPOSABLE';
const ISS = '0x' + createHash('sha256').update(ORGANIZATION).digest('hex');
const repo = resolve(__dirname, '..');
const options = {};
for (let n = 2; n < process.argv.length; n++) {
  const flag = process.argv[n];
  if (['--help', '--expect-startup-failure'].includes(flag)) options[flag.slice(2)] = true;
  else if (['--bin-dir', '--rpc-url', '--adapter-image', '--adapter-entry', '--adapter-rootfs', '--artifacts', '--docker-host'].includes(flag)) {
    if (!process.argv[n + 1] || process.argv[n + 1].startsWith('--')) throw Error(`Missing value for ${flag}`);
    options[flag.slice(2)] = process.argv[++n];
  } else throw Error(`Unknown option ${flag}`);
}
if (options.help) {
  console.log('node scripts/desmos-acceptance.cjs --bin-dir /path/to/HashNET-v2/build-clang22 [--adapter-image image@sha256:digest] [--artifacts /path]\n' +
    'Capacity workaround: --adapter-rootfs /private/tmp/VERIFIED-EXPORT/rootfs (see scripts/desmos-README.md).\n' +
    'Or supply --rpc-url http://127.0.0.1:PORT/jsonrpc for a fresh disposable fixture-key-1 chain.\n' +
    'Source mode uses build/src/server.js; --adapter-entry overrides it. --expect-startup-failure proves GET subscription incompatibility.');
  process.exit(0);
}
if (['adapter-image', 'adapter-entry', 'adapter-rootfs'].filter(key => options[key]).length > 1) {
  throw Error('Choose one adapter image, verified rootfs or source entry');
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const prefix = `dome-desmos-compat-${process.pid}-${Date.now().toString(36)}`;
const artifacts = resolve(options.artifacts || join(repo, 'artifacts', `desmos-compat-${stamp}`));
mkdirSync(artifacts, {recursive: true});
const dockerHost = options['docker-host'] || process.env.DOCKER_HOST || 'unix:///Users/josip/.docker/run/docker.sock';
const containers = [];
let networkCreated = false, v2, adapterChild, adapterFd, adapterRootfs;
const cancellation = new AbortController();
let cleaning;
const evidence = {desmosImage: DESMOS, adapter: options['adapter-image'] || options['adapter-rootfs'] || resolve(options['adapter-entry'] || join(repo, 'build/src/server.js')),
  startedAt: new Date().toISOString(), artifacts, resources: {network: prefix, containers},
  real: ['Desmos v2.0.3 pinned OCI image', 'PostgreSQL 17', 'HashNET adapter source or selected image',
    'HashNET V2 execution and transaction sender lookup'],
  fixtures: ['public disposable key 1', 'local genesis with checked-in DOME runtime',
    'NGSI-LD broker', 'trust-list YAML for key 1', 'M2M credential/verifier/token endpoint',
    'external entity API', 'callback recording proxy (unchanged request body)']};

function save(name, value) {writeFileSync(join(artifacts, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));}
function docker(args) {
  return execFileSync('docker', ['-H', dockerHost, ...args], {encoding: 'utf8', timeout: 120000,
    maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}).trim();
}
function run(role, image, args = [], command = []) {
  cancellation.signal.throwIfAborted();
  const name = `${prefix}-${role}`;
  // Only add this exact unique name, never enumerate/delete other Docker state.
  containers.push(name);
  docker(['run', '-d', '--name', name, '--label', `dome-desmos-compat.owner=${prefix}`,
    '--network', prefix, '--network-alias', role, '--log-driver', 'json-file',
    '--log-opt', 'max-size=10m', '--log-opt', 'max-file=1', ...args, image, ...command]);
  return name;
}
function published(name) {
  const info = JSON.parse(docker(['inspect', name]))[0];
  const port = info.NetworkSettings.Ports['8080/tcp'][0];
  assert.equal(port.HostIp, '127.0.0.1');
  return `http://127.0.0.1:${port.HostPort}`;
}
async function http(url, body, method) {
  const reply = await fetch(url, {method: method || (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : {'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(60000)])});
  const raw = await reply.text();
  let parsed = raw;
  try {parsed = JSON.parse(raw);} catch { /* Plain adapter/fixture responses are allowed. */ }
  return {status: reply.status, body: parsed};
}
async function rpc(url, method, params = []) {
  const reply = await http(url, {jsonrpc: '2.0', id: 1, method, params});
  if (reply.status !== 200 || reply.body.error) throw Error(`${method}: ${JSON.stringify(reply)}`);
  return reply.body.result;
}
async function eventually(probe, description, timeout = 90000) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    cancellation.signal.throwIfAborted();
    try {const result = await probe(); if (result) return result;} catch (error) {last = error;}
    cancellation.signal.throwIfAborted();
    await new Promise(ok => setTimeout(ok, 250));
  }
  throw Error(`Timed out waiting for ${description}: ${last || 'condition remained false'}`);
}
function sql(query) {
  return docker(['exec', `${prefix}-postgres`, 'psql', '-U', 'postgres', '-d', 'desmos', '-At', '-c', query]);
}
function auditRows() {
  return JSON.parse(sql("SELECT coalesce(json_agg(r),'[]'::json) FROM (SELECT entity_id,entity_type,status,trader,entity_hash,entity_hashlink,data_location FROM desmos.audit_records ORDER BY created_at,id) r"));
}
function cleanup() {
  return cleaning ||= (async () => {
  cancellation.abort(new Error('Acceptance cancelled during cleanup'));
  if (v2) await v2.cleanup();
  for (const name of containers) {
    try {save(`${name.slice(prefix.length + 1)}.log`, docker(['logs', name]));} catch { /* A failed create may have no container. */ }
    try {save(`${name.slice(prefix.length + 1)}-inspect.json`, JSON.parse(docker(['inspect', name])));} catch { /* Same. */ }
  }
  if (adapterChild) await stopChild(adapterChild);
  if (adapterFd !== undefined) closeSync(adapterFd);
  for (const name of [...containers].reverse()) {
    try {docker(['rm', '-f', name]);} catch (error) {evidence.cleanupErrors ||= []; evidence.cleanupErrors.push(`container ${name}: ${error.message}`);}
  }
  if (networkCreated) {
    try {docker(['network', 'rm', prefix]);} catch (error) {evidence.cleanupErrors ||= []; evidence.cleanupErrors.push(error.message);}
  }
  if (adapterRootfs) {
    try {
      evidence.rootfsAfterRun = require('./desmos-rootfs.cjs').treeDigest(adapterRootfs.root);
      assert.equal(evidence.rootfsAfterRun.digest, adapterRootfs.tree.digest, 'Read-only published rootfs changed during acceptance');
    } catch (error) {
      evidence.cleanupErrors ||= [];
      evidence.cleanupErrors.push(error.message);
      process.exitCode = 1;
    }
  }
  evidence.finishedAt = new Date().toISOString();
  save('result.json', evidence);
  })();
}
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    cancellation.abort(new Error(`Acceptance cancelled by ${signal}`));
    evidence.outcome = `CANCELLED: ${signal}`;
    cleanup().finally(() => process.exit(code));
  });
}

async function main() {
  console.log(`Actual Desmos acceptance artifacts: ${artifacts}`);
  if (options['adapter-rootfs']) {
    adapterRootfs = require('./desmos-rootfs.cjs').validate(options['adapter-rootfs']);
    const bootstrap = JSON.parse(docker(['image', 'inspect', ROOTFS_BOOTSTRAP]))[0];
    assert.equal(bootstrap.Architecture, 'amd64');
    evidence.adapter = adapterRootfs.identity.image;
    evidence.rootfs = {...adapterRootfs, bootstrap: {image: ROOTFS_BOOTSTRAP, imageId: bootstrap.Id,
      platform: 'linux/amd64', startupCapabilities: ['SYS_CHROOT', 'SETUID', 'SETGID'],
      runtimeUser: '1000:1000', noNewPrivileges: true}};
  }
  const fixture = JSON.parse(readFileSync(join(repo, 'test/fixtures/v2-dome-mainnet.json')));
  let rpcUrl = options['rpc-url'];
  if (rpcUrl) {
    const url = new URL(rpcUrl);
    assert.equal(url.protocol, 'http:', 'RPC must use disposable loopback HTTP');
    assert.equal(url.hostname, '127.0.0.1', 'RPC must stay on IPv4 loopback');
    assert(!url.username && !url.password, 'RPC credentials are forbidden');
    evidence.chainMode = 'externally supplied disposable loopback V2 RPC';
  } else {
    const binDir = options['bin-dir'] || process.env.HASHNET_V2_BIN_DIR;
    if (!binDir) throw Error('Supply --bin-dir with existing Clang-22 binaries or --rpc-url with a fresh disposable V2 RPC');
    v2 = await launch(resolve(binDir), artifacts, repo, rpc, eventually, {
      signal: cancellation.signal,
      registerCleanup: cleanup => {v2 = {cleanup};}
    });
    rpcUrl = v2.rpcUrl;
    evidence.chainMode = 'four actual local V2 validator processes; no C/C++ compilation';
  }
  // Guard a supplied loopback endpoint against accidental production/tunnel use.
  assert.equal(await rpc(rpcUrl, 'eth_chainId'), '0x1');
  assert.equal(await rpc(rpcUrl, 'eth_getCode', [fixture.source.address, 'latest']), fixture.bytecode);
  assert.equal(BigInt(await rpc(rpcUrl, 'eth_getBalance', [SENDER, 'latest'])), 1000000000000000000n,
    'Only fresh disposable genesis funding is allowed');
  assert.equal(BigInt(await rpc(rpcUrl, 'eth_getTransactionCount', [SENDER, 'latest'])), 0n,
    'Only unused public fixture key 1 is allowed');
  evidence.rpcUrl = rpcUrl;
  cancellation.signal.throwIfAborted();
  docker(['image', 'inspect', DESMOS]);
  docker(['network', 'create', '--label', `dome-desmos-compat.owner=${prefix}`, prefix]);
  networkCreated = true;
  const postgres = run('postgres', 'postgres:17-alpine', ['--cpus', '1', '--memory', '384m',
    '--tmpfs', '/var/lib/postgresql/data:rw,size=268435456',
    '-e', 'POSTGRES_DB=desmos', '-e', 'POSTGRES_USER=postgres', '-e', 'POSTGRES_PASSWORD=disposable-only']);
  await eventually(async () => docker(['exec', postgres, 'pg_isready', '-U', 'postgres', '-d', 'desmos']).includes('accepting'), 'Postgres');
  const dockerRpc = new URL(rpcUrl);
  dockerRpc.hostname = 'host.docker.internal';
  const fixtureContainer = run('fixture', 'node:22.23.4-alpine', ['--cpus', '0.5', '--memory', '128m',
    '--add-host', 'host.docker.internal:host-gateway', '-p', '127.0.0.1::8080',
    '-e', `FIXTURE_SENDER=${SENDER}`, '-e', `FIXTURE_RPC=${dockerRpc}`,
    '-v', `${join(repo, 'scripts/desmos-fixture-server.cjs')}:/fixture-server.cjs:ro`,
    '-v', `${join(repo, 'test/fixtures/desmos-entity.json')}:/fixtures/entity.json:ro`], ['node', '/fixture-server.cjs']);
  const fixtureUrl = published(fixtureContainer);
  await eventually(async () => (await http(`${fixtureUrl}/state`)).status === 200, 'external-service fixtures');
  // Verify container->host loopback RPC before starting Desmos; never broaden a bind.
  assert.equal(await rpc(`${fixtureUrl}/rpc`, 'eth_chainId'), '0x1');
  evidence.containerToLoopbackRpc = 'verified via host.docker.internal; validators remain bound to 127.0.0.1';

  const fixtureIp = JSON.parse(docker(['inspect', fixtureContainer]))[0].NetworkSettings.Networks[prefix].IPAddress;
  assert(/^\d{1,3}(\.\d{1,3}){3}$/.test(fixtureIp), 'Fixture container must have an IPv4 network address');
  const adapterEnv = {RPC_ADDRESS: adapterRootfs ? `http://${fixtureIp}:8080/rpc` : options['adapter-image'] ? 'http://fixture:8080/rpc' : rpcUrl,
    PRIVATE_KEY: PUBLIC_KEY_1, DOME_EVENTS_CONTRACT_ADDRESS: converters.toTolHexAddress(fixture.source.address),
    DOME_EVENTS_CONTRACT_ABI: JSON.stringify(fixture.abi), DOME_PRODUCTION_BLOCK_NUMBER: '1', ISS};
  let adapterUrl, adapterDomain, callbackUrl, rootfsAdapter;
  if (adapterRootfs) {
    rootfsAdapter = run('adapter', ROOTFS_BOOTSTRAP, ['--pull', 'never', '--platform', 'linux/amd64',
      '--cpus', '1', '--memory', '384m', '--read-only', '--cap-drop', 'ALL',
      '--cap-add', 'SYS_CHROOT', '--cap-add', 'SETUID', '--cap-add', 'SETGID',
      '--security-opt', 'no-new-privileges:true', '-p', '127.0.0.1::8080',
      '--mount', `type=bind,src=${adapterRootfs.root},dst=/published,readonly`,
      ...adapterRootfs.publishedEnvironment.flatMap(value => ['-e', value]),
      ...Object.entries(adapterEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      '--entrypoint', '/usr/sbin/chroot'],
      ['--userspec=1000:1000', '/published', '/bin/sh', '-c',
        'cd /usr/src/app && exec /usr/local/bin/docker-entrypoint.sh node build/src/server.js']);
    adapterUrl = published(rootfsAdapter);
    adapterDomain = 'http://adapter:8080';
    callbackUrl = `http://${fixtureIp}:8080/callback`;
  } else if (options['adapter-image']) {
    const adapter = run('adapter', options['adapter-image'], ['--cpus', '1', '--memory', '384m',
      '-p', '127.0.0.1::8080', ...Object.entries(adapterEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`])]);
    adapterUrl = published(adapter);
    adapterDomain = 'http://adapter:8080';
    callbackUrl = 'http://fixture:8080/callback';
  } else {
    const entry = resolve(options['adapter-entry'] || join(repo, 'build/src/server.js'));
    if (!existsSync(entry)) throw Error(`Build adapter first: missing ${entry}`);
    const reservation = await reserve(cancellation.signal);
    adapterUrl = reservation.url;
    await reservation.close();
    cancellation.signal.throwIfAborted();
    adapterFd = openSync(join(artifacts, 'adapter.log'), 'w');
    // A brand-new empty cwd and fresh environment prevent .env/secret reads even
    // when the caller supplied an artifact directory that already contains files.
    const adapterCwd = mkdtempSync(join(artifacts, 'adapter-cwd-'));
    // Production startServer() accepts a port but has no bind-address parameter.
    // Restrict only this process's listener transport; keep its actual router,
    // initialization, tail capture, scheduler and callback path unchanged.
    const adapterBootstrap = `const net=require('node:net');const listen=net.Server.prototype.listen;` +
      `net.Server.prototype.listen=function(port,...args){return typeof port==='number'?listen.call(this,port,'127.0.0.1',...args):listen.call(this,port,...args)};` +
      `require(${JSON.stringify(entry)}).startServer().then(server=>{if(server.address().address!=='127.0.0.1')throw Error('Adapter must bind loopback')}).catch(e=>{console.error(e);process.exit(1)})`;
    adapterChild = spawn(process.execPath, ['--max-old-space-size=256', '-e', adapterBootstrap],
      {cwd: adapterCwd, env: {PATH: process.env.PATH, ...adapterEnv, PORT: new URL(adapterUrl).port},
        stdio: ['ignore', adapterFd, adapterFd]});
    adapterDomain = adapterUrl.replace('127.0.0.1', 'host.docker.internal');
    callbackUrl = `${fixtureUrl}/callback`;
    evidence.sourceAdapterBind = '127.0.0.1 (test process listen shim; actual server startup and scheduler retained)';
  }
  await eventually(async () => (await http(`${adapterUrl}/health`)).status === 200, 'real adapter');
  if (rootfsAdapter) {
    const status = docker(['exec', rootfsAdapter, '/bin/cat', '/proc/1/status']);
    save('rootfs-adapter-process-status.txt', status);
    evidence.rootfs.runtime = require('./desmos-rootfs.cjs').runtimeIdentity(status);
    const info = JSON.parse(docker(['inspect', rootfsAdapter]))[0];
    assert.equal(info.HostConfig.ReadonlyRootfs, true);
    assert(info.Mounts.some(mount => mount.Destination === '/published' && mount.RW === false), 'Published rootfs mount must be read only');
    evidence.rootfs.runtime.commandLine = docker(['exec', rootfsAdapter, '/bin/cat', '/proc/1/cmdline']).split('\0').filter(Boolean);
    assert.deepEqual(evidence.rootfs.runtime.commandLine, ['node', 'build/src/server.js']);
  }
  const initialSubscriptions = await http(`${adapterUrl}/api/v1/subscribe`);
  save('subscriptions-before.json', initialSubscriptions);

  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const vc = `${b64({alg: 'ES256', typ: 'JWT'})}.${b64({sub: 'did:example:desmos-compat'})}.${Buffer.alloc(64).toString('base64url')}`;
  const config = {
    spring: {r2dbc: {url: 'r2dbc:postgresql://postgres:5432/desmos', username: 'postgres', password: 'disposable-only'},
      flyway: {url: 'jdbc:postgresql://postgres:5432/desmos', user: 'postgres', password: 'disposable-only'}},
    operator: {organizationIdentifier: ORGANIZATION}, api: {externalDomain: 'http://fixture:8080', version: 'v2'},
    broker: {provider: 'scorpio', internalDomain: 'http://fixture:8080'},
    'ngsi-subscription': {notificationEndpoint: 'http://desmos:8080/api/v2/notifications/broker'},
    'dlt-adapter': {provider: 'digitelts', internalDomain: adapterDomain, externalDomain: adapterDomain},
    'tx-subscription': {notificationEndpoint: callbackUrl},
    security: {privateKey: PUBLIC_KEY_1, learCredentialMachineInBase64: Buffer.from(vc).toString('base64')},
    'access-node': {trustedAccessNodesList: 'http://fixture:8080/trust.yaml'},
    'external-access-nodes': {urls: ''}, verifier: {url: 'http://fixture:8080'},
    logging: {level: {'es.in2.desmos': 'DEBUG'}},
    // Test containers need only bounded writable temporary storage. Check that
    // filesystem instead of the image working directory's reported usable space.
    management: {health: {diskspace: {path: '/tmp'}}}
  };
  const desmos = run('desmos', DESMOS, ['--platform', 'linux/amd64', '--cpus', '2', '--memory', '1g',
    '--read-only', '--tmpfs', '/tmp:rw,size=67108864',
    '--add-host', 'host.docker.internal:host-gateway', '-p', '127.0.0.1::8080',
    '-e', 'JAVA_TOOL_OPTIONS=-Xms128m -Xmx512m -XX:ActiveProcessorCount=2',
    '-e', `SPRING_APPLICATION_JSON=${JSON.stringify(config)}`]);
  let desmosUrl = published(desmos);
  if (options['expect-startup-failure']) {
    assert.equal(initialSubscriptions.status, 404, 'The negative gate must reproduce GET subscription 404');
    await eventually(async () => docker(['logs', desmos]).includes('Error in Blockchain Subscription'), 'actual Desmos startup rejection');
    const state = (await http(`${fixtureUrl}/state`)).body;
    assert(!state.requests.some(r => r.path === '/trust.yaml'), 'Failed startup must not reach trust initialization');
    evidence.outcome = 'PASS: actual Desmos rejected the old adapter GET subscription 404';
    console.log(evidence.outcome);
    return;
  }
  assert.deepEqual(initialSubscriptions, {status: 200, body: []});
  const ready = async () => {
    const logs = docker(['logs', desmos]);
    return logs.includes('Data Synchronization Workflow has finished.') &&
      logs.includes('Starting the Publish Workflow...') && logs.includes('Starting the Subscribe Workflow...');
  };
  await eventually(ready, 'actual Desmos subscription/trust/processing startup', 120000);
  assert.equal((await http(`${desmosUrl}/health`)).status, 200);
  const subscriptions = await http(`${adapterUrl}/api/v1/subscribe`);
  assert.equal(subscriptions.status, 200);
  assert.equal(subscriptions.body.length, 1);
  assert.equal(subscriptions.body[0].notificationEndpoint, callbackUrl);
  assert.deepEqual(subscriptions.body[0].metadata, ['local']);
  assert(subscriptions.body[0].eventTypes.includes('product-offering'));
  save('subscriptions-after.json', subscriptions);
  console.log('Actual Desmos startup, subscription discovery/creation and trust initialization passed');

  // Restart the actual Desmos process while adapter/fixture memory survives.
  const readyBefore = (docker(['logs', desmos]).match(/Starting the Subscribe Workflow\.\.\./g) || []).length;
  docker(['restart', '--time', '10', desmos]);
  await eventually(async () => (docker(['logs', desmos]).match(/Starting the Subscribe Workflow\.\.\./g) || []).length > readyBefore,
    'Desmos restart subscription discovery', 120000);
  // Docker Desktop can allocate a new random published port on restart.
  desmosUrl = published(desmos);
  assert.equal((await http(`${desmosUrl}/health`)).status, 200);
  assert.deepEqual(await http(`${adapterUrl}/api/v1/subscribe`), subscriptions);
  assert.equal((await http(`${fixtureUrl}/state`)).body.brokerSubscriptions.length, 1);
  evidence.restartSubscriptions = 'same one adapter subscription and one broker subscription after actual Desmos restart';

  const started = Date.now();
  const emitted = await http(`${fixtureUrl}/emit`, {});
  assert.equal(emitted.status, 202, JSON.stringify(emitted));
  save('broker-notification.json', emitted);
  const processed = await eventually(async () => {
    const rows = auditRows();
    return ['PRODUCER', 'CONSUMER'].every(trader => rows.some(r => r.trader === trader && r.status === 'PUBLISHED')) && rows;
  }, 'real Desmos consumer PUBLISHED audit record after chain callback', 120000);
  save('audit-records.json', processed);
  for (const [trader, statuses] of [['PRODUCER', ['RECEIVED', 'CREATED', 'PUBLISHED']], ['CONSUMER', ['RECEIVED', 'RETRIEVED', 'PUBLISHED']]]) {
    for (const status of statuses) assert(processed.some(r => r.trader === trader && r.status === status), `${trader} ${status} audit record`);
  }
  const state = (await http(`${fixtureUrl}/state`)).body;
  save('fixture-state.json', state);
  assert.equal(state.callbacks.length, 1);
  assert.equal(state.callbacks[0].status, 202, JSON.stringify(state.callbacks));
  assert.equal(state.callbacks[0].event.ethereumAddress.toLowerCase(), SENDER);
  assert(state.tokenRequests >= 1, 'Real Desmos must execute its M2M flow against the verifier fixture');
  assert.equal(state.brokerWrites.length, 1, 'Desmos must publish exactly one entity to broker fixture');
  const entity = JSON.parse(readFileSync(join(repo, 'test/fixtures/desmos-entity.json')));
  assert.deepEqual(state.brokerWrites[0], [entity]);
  const events = await http(`${adapterUrl}/api/v1/events?startDate=${started - 1000}&endDate=${Date.now() + 1000}`);
  assert.equal(events.status, 200);
  assert.equal(events.body.length, 1);
  assert.deepEqual(events.body[0], state.callbacks[0].event, 'Historical retrieval and live callback must preserve the same authenticated sender');
  save('retrieved-events.json', events);

  // Negative callbacks reach actual Desmos validation and trust logic.
  const before = auditRows().length;
  const missingSender = {...state.callbacks[0].event};
  delete missingSender.ethereumAddress;
  const missingReply = await http(`${desmosUrl}/api/v2/notifications/dlt`, missingSender);
  assert.equal(missingReply.status, 400);
  const untrustedReply = await http(`${desmosUrl}/api/v2/notifications/dlt`,
    {...state.callbacks[0].event, ethereumAddress: '0x' + '11'.repeat(20)});
  assert(untrustedReply.status >= 400, 'Untrusted participant must be rejected');
  assert.equal(auditRows().length, before, 'Rejected callbacks must not enter the audit/processing pipeline');
  save('negative-callbacks.json', {missingSender: missingReply, untrustedSender: untrustedReply});
  evidence.outcome = 'PASS: broker -> actual Desmos -> actual adapter -> real V2 chain -> callback -> actual Desmos -> broker';
  evidence.gates = {subscriptionCreation: true, restartDiscovery: true, senderFromActualTransaction: true,
    producerAuditStates: ['RECEIVED', 'CREATED', 'PUBLISHED'], consumerAuditStates: ['RECEIVED', 'RETRIEVED', 'PUBLISHED'],
    brokerWriteCount: state.brokerWrites.length, missingSenderRejected: true, untrustedSenderRejected: true};
  console.log(evidence.outcome);
}

main().catch(error => {if (!cancellation.signal.aborted) {evidence.outcome = 'FAIL'; evidence.error = error.stack; console.error(error.stack); process.exitCode = 1;}})
  .finally(cleanup);
