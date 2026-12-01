/* Validate a parent-prepared, verified OCI export without extracting or pulling.
 * Metadata/receipt live beside rootfs, never inside the published filesystem. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const SHA256 = /^sha256:[a-f0-9]{64}$/;

function rootDirectory(input) {
  assert(path.isAbsolute(input), 'Published rootfs must be an absolute path');
  assert(fs.lstatSync(input).isDirectory(), 'Rootfs must be a real directory, not a symlink');
  const root = fs.realpathSync(input);
  assert(root.startsWith(fs.realpathSync('/private/tmp') + path.sep), 'Published rootfs must be isolated under /private/tmp');
  assert(!root.includes(','), 'Docker bind source must not contain commas');
  return root;
}

function targetComponents(parent, target) {
  assert(!target.includes('\0'), 'Invalid rootfs symlink');
  const result = target.startsWith('/') ? [] : [...parent];
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      assert(result.length, 'Rootfs symlink attempts to walk above its root');
      result.pop();
    } else result.push(part);
  }
  return result;
}

// Resolve Linux/chroot symlinks ourselves. Host realpath() would interpret an
// absolute image symlink against the Mac host, which must never happen.
function rootedFile(root, relative) {
  let pending = relative.split('/').filter(Boolean), components = [], links = 0;
  while (pending.length) {
    const part = pending.shift();
    assert(part !== '.' && part !== '..', 'Non-canonical image file path');
    const candidate = path.join(root, ...components, part);
    const info = fs.lstatSync(candidate);
    if (info.isSymbolicLink()) {
      assert(++links <= 40, 'Rootfs symlink loop');
      pending = [...targetComponents(components, fs.readlinkSync(candidate)), ...pending];
      components = [];
    } else components.push(part);
  }
  const result = path.join(root, ...components);
  assert(fs.lstatSync(result).isFile(), `Expected regular image file ${relative}`);
  return result;
}

function treeDigest(input) {
  const root = rootDirectory(input), hash = createHash('sha256');
  let entries = 0, bytes = 0;
  function walk(relative) {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const current = path.posix.join(relative, name), absolute = path.join(root, current);
      assert(!/[\r\n\0]/.test(current), 'Unsupported image path');
      const info = fs.lstatSync(absolute), mode = (info.mode & 0o7777).toString(8);
      assert(++entries <= 100000, 'Rootfs entry limit exceeded');
      if (info.isDirectory()) {
        hash.update(`d ${mode} ${current}\n`);
        walk(current);
      } else if (info.isSymbolicLink()) {
        const target = fs.readlinkSync(absolute);
        targetComponents(current.split('/').slice(0, -1), target);
        hash.update(`l ${mode} ${current} ${JSON.stringify(target)}\n`);
      } else {
        assert(info.isFile(), `Unsupported rootfs object ${current}`);
        // Never open a dotenv file, even if an unexpected image includes one.
        assert(name !== '.env' && !name.startsWith('.env.'), 'Dotenv files are forbidden in the accepted rootfs');
        bytes += info.size;
        assert(info.size <= 512 * 1024 * 1024 && bytes <= 2 * 1024 * 1024 * 1024, 'Rootfs byte limit exceeded');
        hash.update(`f ${mode} ${current} ${digest(fs.readFileSync(absolute))}\n`);
      }
    }
  }
  walk('');
  return {digest: 'sha256:' + hash.digest('hex'), entries, regularFileBytes: bytes};
}

function validate(input) {
  const root = rootDirectory(input), metadata = path.dirname(root);
  function json(name) {
    const filename = path.join(metadata, name), info = fs.lstatSync(filename);
    assert(info.isFile() && info.size <= 4 * 1024 * 1024, `Metadata must be a bounded regular file: ${name}`);
    const bytes = fs.readFileSync(filename);
    return {value: JSON.parse(bytes.toString()), digest: digest(bytes)};
  }
  const receipt = json('oci-rootfs-identity.json').value;
  assert.equal(receipt.schemaVersion ?? receipt.schema, 1);
  assert.equal(receipt.platform, 'linux/arm64');
  assert(/^ghcr\.io\/tolar-hashnet\/dome-connector-dlt-interface(?::[\w.-]+)?@sha256:[a-f0-9]{64}$/.test(receipt.image),
    'Rootfs identity must name the immutable public adapter image');
  for (const key of ['indexDigest', 'manifestDigest', 'configDigest', 'rootfsTreeSha256']) assert(SHA256.test(receipt[key]), `Invalid ${key}`);
  assert(receipt.image.endsWith('@' + receipt.indexDigest), 'Image reference must pin the verified index');
  const index = json('index.json'), manifest = json('manifest.json'), config = json('config.json');
  assert.equal(index.digest, receipt.indexDigest, 'Index bytes changed');
  assert.equal(manifest.digest, receipt.manifestDigest, 'Manifest bytes changed');
  assert.equal(config.digest, receipt.configDigest, 'Config bytes changed');
  assert(index.value.manifests.some(item => item.digest === manifest.digest && item.platform?.os === 'linux' && item.platform?.architecture === 'arm64'),
    'Verified index must select this ARM64 manifest');
  assert.equal(manifest.value.config.digest, config.digest);
  assert.equal(config.value.os, 'linux');
  assert.equal(config.value.architecture, 'arm64');
  assert.equal(config.value.config.WorkingDir, '/usr/src/app');
  assert.deepEqual(config.value.config.Cmd, ['node', 'build/src/server.js']);
  assert.deepEqual(config.value.config.Entrypoint, ['docker-entrypoint.sh']);
  assert(['node', '1000', '1000:1000'].includes(config.value.config.User), 'Published adapter must use its nonroot user');
  assert.deepEqual(receipt.verifiedLayerDigests, manifest.value.layers.map(layer => layer.digest),
    'Receipt must record every digest verified by the OCI exporter');
  assert(typeof receipt.extraction === 'string' && receipt.extraction.length > 0, 'Record the verified OCI export command/tool');
  const tree = treeDigest(root);
  assert.equal(tree.digest, receipt.rootfsTreeSha256, 'Published rootfs changed after verified export');
  const critical = {};
  for (const filename of ['usr/local/bin/node', 'usr/local/bin/docker-entrypoint.sh', 'usr/src/app/build/src/server.js',
    'usr/src/app/package.json', 'usr/src/app/package-lock.json']) {
    critical['/' + filename] = digest(fs.readFileSync(rootedFile(root, filename)));
  }
  const elf = fs.readFileSync(rootedFile(root, 'usr/local/bin/node')).subarray(0, 20);
  assert.equal(elf.subarray(0, 4).toString('hex'), '7f454c46', 'Published Node must be ELF');
  assert.equal(elf[4], 2, 'Published Node must be ELF64');
  assert.equal(elf[5], 1, 'Published Node must be little endian');
  assert.equal(elf.readUInt16LE(18), 183, 'Published Node must be ARM64');
  return {root, identity: receipt, tree, criticalFiles: critical,
    publishedEnvironment: config.value.config.Env || [],
    boundary: 'exact verified exported image filesystem; cached Debian supplies only the chroot bootstrap and Docker namespace'};
}

function runtimeIdentity(status) {
  const field = name => status.match(new RegExp(`^${name}:\\s+(.+)$`, 'm'))?.[1].trim();
  const uid = field('Uid'), gid = field('Gid'), effective = field('CapEff'), permitted = field('CapPrm'), nnp = field('NoNewPrivs');
  assert.equal(uid, '1000\t1000\t1000\t1000', 'Published Node must run as UID1000');
  assert.equal(gid, '1000\t1000\t1000\t1000', 'Published Node must run as GID1000');
  assert(/^0+$/.test(effective), 'Runtime effective capabilities must be zero');
  assert(/^0+$/.test(permitted), 'Runtime permitted capabilities must be zero');
  assert.equal(nnp, '1', 'Runtime must prohibit new privileges');
  return {uid: 1000, gid: 1000, effectiveCapabilities: effective, permittedCapabilities: permitted, noNewPrivileges: true};
}

module.exports = {validate, treeDigest, runtimeIdentity};
if (require.main === module) {
  assert.equal(process.argv[2], 'hash', 'Usage: node scripts/desmos-rootfs.cjs hash /private/tmp/EXPORT/rootfs');
  console.log(JSON.stringify(treeDigest(process.argv[3]), null, 2));
}
