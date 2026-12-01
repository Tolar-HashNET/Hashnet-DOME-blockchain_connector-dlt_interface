const assert = require('node:assert/strict');
const {fork, execFileSync} = require('node:child_process');
const {mkdtempSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');
const {test} = require('node:test');
const {launch, reserve, stopChild} = require('./desmos-local-v2.cjs');

if (process.argv[2] === '--startup-child') {
  const controller = new AbortController();
  let registeredCleanup;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, async () => {
      controller.abort(new Error(`Cancelled by ${signal}`));
      try {
        assert.equal(typeof registeredCleanup, 'function', 'cleanup must be available before startup completes');
        await Promise.all([registeredCleanup(), registeredCleanup()]);
        process.exit(code);
      } catch (error) {console.error(error); process.exit(1);}
    });
  }
  launch(process.argv[3], process.argv[4], resolve(__dirname, '..'), async () => '0x1', async () => {
    process.send('validators-spawned-before-readiness');
    await new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {once: true}));
  }, {signal: controller.signal, registerCleanup: cleanup => {registeredCleanup = cleanup;}})
    .catch(error => {if (!controller.signal.aborted) {console.error(error); process.exit(1);}});
} else {
  test('cancels a reservation while its loopback bind is pending', {timeout: 3000}, async () => {
    const controller = new AbortController();
    const pending = reserve(controller.signal);
    controller.abort(new Error('reservation cancelled'));
    // Close the socket even on the pre-fix failure, so RED does not leak it.
    await assert.rejects(async () => {
      const reservation = await pending;
      await new Promise(ok => reservation.server.close(ok));
    }, /cancelled/);
  });

  function validatorPids(root) {
    return execFileSync('ps', ['-axo', 'pid=,command='], {encoding: 'utf8'})
      .split('\n').filter(line => line.includes(`/src/hashnet-node --data-dir ${root}/data-`))
      .map(line => Number(line.trim().split(/\s+/, 1)[0]));
  }
  async function waitFor(probe) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const value = probe();
      if (value) return value;
      await new Promise(ok => setTimeout(ok, 25));
    }
    throw Error('Timed out waiting for bounded startup cancellation regression');
  }
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    test(`${signal} during validator readiness stops every child and permits repeated cleanup`,
      {skip: !process.env.HASHNET_V2_BIN_DIR, timeout: 15000}, async t => {
        const root = mkdtempSync(join(tmpdir(), 'dome-desmos-compat-cancel-'));
        const child = fork(__filename, ['--startup-child', resolve(process.env.HASHNET_V2_BIN_DIR), root],
          {env: {PATH: process.env.PATH}, stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
        let output = '';
        child.stdout.on('data', chunk => {output += chunk;});
        child.stderr.on('data', chunk => {output += chunk;});
        const exited = new Promise(ok => child.once('exit', (exitCode, exitSignal) => ok({exitCode, exitSignal})));
        t.after(async () => {
          await stopChild(child);
          // Failure-only containment: these are exact test-root validator PIDs.
          for (const pid of validatorPids(root)) {try {process.kill(pid, 'SIGTERM');} catch { /* Already exited. */ }}
        });
        await new Promise((ok, fail) => {
          const timer = setTimeout(() => fail(Error(`Startup marker missing: ${output}`)), 5000);
          child.once('message', () => {clearTimeout(timer); ok();});
          child.once('error', error => {clearTimeout(timer); fail(error);});
        });
        await waitFor(() => validatorPids(root).length === 4);
        child.kill(signal);
        const result = await exited;
        assert.deepEqual(result, {exitCode: code, exitSignal: null}, output);
        await waitFor(() => validatorPids(root).length === 0);
      });
  }
}
