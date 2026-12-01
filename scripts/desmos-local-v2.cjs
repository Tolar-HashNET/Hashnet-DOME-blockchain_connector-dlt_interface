// Reuses the real-process setup in test/v2-network.test.ts without importing Jest.
// No compiler is invoked. Binaries must have been built with upstream Clang 22.x.
const {spawn, execFileSync} = require('node:child_process');
const {writeFileSync, readFileSync, existsSync, openSync, closeSync} = require('node:fs');
const {join} = require('node:path');
const {createServer} = require('node:http');

async function reserve(signal) {
  signal?.throwIfAborted();
  const server = createServer();
  const binding = new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  let closing;
  const close = () => closing ||= (async () => {
    try {await binding;} catch {return;}
    if (server.listening) await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
    signal?.removeEventListener('abort', onAbort);
  })();
  const onAbort = () => {void close();};
  signal?.addEventListener('abort', onAbort, {once: true});
  try {
    await binding;
    signal?.throwIfAborted();
    return {server, url: `http://127.0.0.1:${server.address().port}`, close};
  } catch (error) {await close(); throw error;}
}
async function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(ok => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => {clearTimeout(timer); ok();});
    child.kill('SIGTERM');
  });
}

async function launch(binDir, root, repo, rpc, eventually, options = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort(options.signal.reason);
  options.signal?.addEventListener('abort', cancel, {once: true});
  if (options.signal?.aborted) cancel();
  const children = [], fds = [], reservationTasks = [];
  let cleaning;
  const cleanup = () => cleaning ||= (async () => {
    controller.abort(new Error('Validator startup cancelled'));
    // Include binds that were pending when cancellation arrived. reserve()
    // closes them after bind settles, before its promise rejects.
    const settled = await Promise.allSettled(reservationTasks);
    await Promise.all(settled.filter(result => result.status === 'fulfilled').map(result => result.value.close()));
    await Promise.all(children.map(stopChild));
    for (const fd of fds.splice(0)) closeSync(fd);
    options.signal?.removeEventListener('abort', cancel);
  })();
  // The caller must own cleanup while launch is still awaiting readiness.
  // Register before any reservation or validator can be created.
  options.registerCleanup?.(cleanup);
  try {
  controller.signal.throwIfAborted();
  const binaries = {node: join(binDir, 'src/hashnet-node'), snapshot: join(binDir, 'src/hashnet-snapshot'),
    fixtures: join(binDir, 'tests/hashnet-test-fixtures')};
  for (const binary of Object.values(binaries)) if (!existsSync(binary)) throw Error(`Missing Clang-22 binary ${binary}`);
  const fixture = JSON.parse(readFileSync(join(repo, 'test/fixtures/v2-dome-mainnet.json')));
  const accounts = JSON.parse(execFileSync(binaries.fixtures, ['accounts'], {encoding: 'utf8', timeout: 15000}));
  const validators = accounts.slice(0, 4).map((a, id) => ({id, public_key: a.public_key, stake: 1}));
  const config = JSON.parse(readFileSync(join(repo, 'test/fixtures/v2-network-config.json')));
  config.validators = validators;
  writeFileSync(join(root, 'network.json'), JSON.stringify(config));
  const stateAccounts = accounts.map(a => ({address: a.address, balance: '1000000000000000000', nonce: 0}));
  stateAccounts.push({address: fixture.source.address, balance: '0', nonce: 1, code: fixture.bytecode,
    storage: {['0x' + '00'.repeat(32)]: '0x' + accounts[0].address.slice(2).padStart(64, '0')}});
  writeFileSync(join(root, 'state.json'), JSON.stringify({format: 'tolar-v1-state-v1', chain_id: 1,
    source: {height: 0, timestamp: Math.floor(Date.now() / 1000) - 10,
      block_hash: '0x' + 'aa'.repeat(32), state_root: '0x' + 'bb'.repeat(32)},
    expected_total_supply: '20000000000000000000', accounts: stateAccounts}));
  execFileSync(binaries.snapshot, ['build', join(root, 'state.json'), join(root, 'genesis.hns')], {timeout: 15000});
  for (let id = 0; id < 4; id++) reservationTasks.push(reserve(controller.signal));
  const reservations = await Promise.all(reservationTasks);
    for (let id = 0; id < 4; id++) {
      controller.signal.throwIfAborted();
      writeFileSync(join(root, `validator-${id}.json`), JSON.stringify({network_id: 1, validator_id: id,
        private_key: accounts[id].private_key, validators, peers: reservations.filter((_, n) => n !== id).map(r => r.url),
        event_interval_ms: 150, consensus_checkpoint_interval_rounds: 4, consensus_event_retention_rounds: 64}));
      await reservations[id].close();
      controller.signal.throwIfAborted();
      const fd = openSync(join(root, `validator-${id}.log`), 'w');
      fds.push(fd);
      const child = spawn(binaries.node, ['--data-dir', join(root, `data-${id}`), '--genesis', join(root, 'genesis.hns'),
        '--network-config', join(root, 'network.json'), '--validator-config', join(root, `validator-${id}.json`),
        '--rpc-address', '127.0.0.1', '--rpc-port', new URL(reservations[id].url).port,
        '--rpc-workers', '4', '--rpc-execution-workers', '2'], {stdio: ['ignore', fd, fd],
        env: {PATH: process.env.PATH}});
      children.push(child);
      child.once('error', error => controller.abort(error));
    }
    for (const r of reservations) await eventually(async () => {
      controller.signal.throwIfAborted();
      return (await rpc(`${r.url}/jsonrpc`, 'eth_chainId')) === '0x1';
    }, 'V2 readiness');
    controller.signal.throwIfAborted();
    return {rpcUrl: `${reservations[0].url}/jsonrpc`, accounts, cleanup};
  } catch (error) {await cleanup(); throw error;}
}
module.exports = {launch, reserve, stopChild};
