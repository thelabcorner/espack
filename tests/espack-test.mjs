#!/usr/bin/env node
// ESPACK Node-side test suite (plain assert harness, no framework).
//   - packer unit tests: embed(s) -> parse -> correct payload(s)/size/version,
//     accel embedding/disable/accel-only, deterministic output,
//     self-contained bundle, token hygiene.
//   - loader logic tests: the emitted bundle is executed in a vm sandbox with
//     stubbed File/Folder/ExternalObject/$ backed by the real filesystem, so
//     extract/load/attach/GC/error paths are exercised without Illustrator.
//     Covers both lanes: JSX lane (--no-accel bundles) and the native lane
//     (bundles with the shared accelerator, incl. the 1+n sharing scenario).
//   - chunk-boundary mirror: the loader's chunk arithmetic decoded in Node
//     must reproduce the embedded bytes exactly.
import assert from 'node:assert';
import { build, makeManifest, renderBundle } from '../espack-build.mjs';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, unlinkSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import vm from 'node:vm';

var TMP = mkdtempSync(join(tmpdir(), 'espack-test-'));

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function run() {
  var failed = 0;
  for (var i = 0; i < tests.length; i++) {
    try {
      tests[i].fn();
      console.log('ok   ' + tests[i].name);
    } catch (e) {
      failed++;
      console.log('FAIL ' + tests[i].name + ': ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : String(e)));
    }
  }
  console.log('\n' + (tests.length - failed) + '/' + tests.length + ' passed');
  process.exit(failed ? 1 : 0);
}

// ---- fixtures ---------------------------------------------------------------

function fakeDll(n, seed) {
  var b = Buffer.alloc(n);
  for (var i = 0; i < n; i++) b[i] = ((i * 7 + 3) * (seed || 1) + (seed || 0)) & 0xff;
  return b;
}
var DLL_1 = fakeDll(100000); // not a multiple of 3 -> b64 padding edge case
  var DLL_2 = fakeDll(99328);  // typical payload DLL size
var DLL_3 = fakeDll(65536, 5);

function writeDll(dir, name, bytes) {
  var p = join(dir, name);
  writeFileSync(p, bytes);
  return p;
}

function buildOnce(opts) {
  opts = opts || {};
  var dir = mkdtempSync(join(TMP, 'dll-'));
  var dll = writeDll(dir, opts.dllName || 'FakeDll.dll', opts.bytes || DLL_1);
  var out = join(dir, 'out.jsx');
  var bopts = {
    out: out,
    name: opts.name,
    dllVersion: opts.dllVersion,
    cacheDir: opts.cacheDir,
    standalone: opts.standalone,
    accel: false // explicit: existing tests exercise the JSX lane
  };
  if (opts.accel === true) {
    bopts.accel = opts.accelPath || writeDll(dir, 'ESB64Native.dll', opts.accelBytes || DLL_2);
    if (opts.accelVersion) bopts.accelVersion = opts.accelVersion;
  }
  bopts.embed = dll;
  return build(bopts);
}

// ---- packer unit tests ------------------------------------------------------

test('packer: single payload tokens correct', function () {
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'mybundle', dllVersion: '3' });
  var t = r.text;
  assert.strictEqual(r.payloads.length, 1);
  assert.strictEqual(r.payloads[0].name, 'FakeDll');
  assert.strictEqual(r.payloads[0].version, '3');
  assert.strictEqual(r.payloads[0].len, 100000);
  assert.strictEqual(r.payloads[0].fileName, 'FakeDll_v3.dll');
  assert.ok(t.indexOf('var PAYLOADS = [{ name: "FakeDll", version: "3", len: 100000, b64: "' + r.payloads[0].b64 + '", fileName: "FakeDll_v3.dll" }];') >= 0, 'payloads literal');
  assert.ok(t.indexOf('var BUNDLE_NAME = "mybundle";') >= 0, 'bundle name');
  assert.ok(t.indexOf('var CACHE_DIR_OVERRIDE = "";') >= 0, 'default cache override empty');
  assert.ok(t.indexOf('var CHUNK = 24576;') >= 0, 'chunk size');
  assert.strictEqual(r.payloads[0].b64.length, 133336, 'b64 length for 100000 bytes');
});

test('packer: multi-embed (n payloads)', function () {
  var dir = mkdtempSync(join(TMP, 'multi-'));
  var p1 = writeDll(dir, 'LibA.dll', DLL_1);
  var p2 = writeDll(dir, 'LibB.dll', DLL_2);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: [p1, p2], out: out, name: 'multi', accel: false });
  assert.strictEqual(r.payloads.length, 2);
  assert.strictEqual(r.payloads[0].fileName, 'LibA_v1.dll');
  assert.strictEqual(r.payloads[1].fileName, 'LibB_v1.dll');
  assert.ok(r.text.indexOf('{ name: "LibA", version: "1", len: 100000,') >= 0);
  assert.ok(r.text.indexOf('{ name: "LibB", version: "1", len: 99328,') >= 0);
  // per-embed version override via =ver suffix
  var r2 = build({ embed: [p1 + '=2', p2], out: out, name: 'multi2', accel: false });
  assert.strictEqual(r2.payloads[0].version, '2');
  assert.strictEqual(r2.payloads[0].fileName, 'LibA_v2.dll');
  assert.strictEqual(r2.payloads[1].fileName, 'LibB_v1.dll');
});

test('packer: accel embedded when requested, disabled by --no-accel', function () {
  var withAccel = buildOnce({ accel: true });
  assert.ok(withAccel.accel, 'accel present');
  assert.strictEqual(withAccel.accel.name, 'ESB64Native');
  assert.strictEqual(withAccel.accel.fileName, 'ESB64Native_v1.dll');
  assert.ok(withAccel.text.indexOf('var ACCEL_LEN = 99328;') >= 0, 'accel len token');
  assert.ok(withAccel.text.indexOf('var ACCEL_B64 = "' + withAccel.accel.b64 + '";') >= 0, 'accel b64 token');
  var noAccel = buildOnce({ accel: false });
  assert.strictEqual(noAccel.accel, null);
  assert.ok(noAccel.text.indexOf('var ACCEL_LEN = 0;') >= 0, 'accel disabled -> len 0');
  assert.ok(noAccel.text.indexOf('var ACCEL_NAME = "";') >= 0, 'accel disabled -> empty name');
});

test('packer: accel-only bundle (1 + 0 payloads)', function () {
  var dir = mkdtempSync(join(TMP, 'accelonly-'));
  var accel = writeDll(dir, 'ESB64Native.dll', DLL_2);
  var out = join(dir, 'out.jsx');
  var r = build({ out: out, name: 'accelonly', accel: accel });
  assert.strictEqual(r.payloads.length, 0);
  assert.ok(r.text.indexOf('var PAYLOADS = [];') >= 0, 'empty payloads');
  assert.ok(r.accel && r.accel.fileName === 'ESB64Native_v1.dll');
});

test('packer: deterministic output', function () {
  var a = buildOnce({});
  var b = buildOnce({});
  assert.strictEqual(a.text, b.text, 'two builds byte-identical');
});

test('packer: self-contained (no external references)', function () {
  var r = buildOnce({});
  assert.ok(r.text.indexOf('vendor-esb64') < 0, 'no vendor path');
  assert.ok(r.text.indexOf('esb64-runtime') < 0, 'no runtime path');
  assert.ok(r.text.indexOf('evalFile') < 0, 'no evalFile');
  assert.ok(r.text.indexOf('#include') < 0, 'no include');
  assert.ok(r.text.indexOf('esb64/') < 0, 'no repo reference');
});

test('packer: standalone banner', function () {
  var r = buildOnce({ standalone: true });
  assert.ok(r.text.indexOf('#target illustrator') === 0, 'banner first');
  var r2 = buildOnce({ standalone: false });
  assert.ok(r2.text.indexOf('#target illustrator') !== 0, 'no banner by default');
});

test('packer: cache-dir override', function () {
  var r = buildOnce({ cacheDir: 'C:\\X Y\\cache' });
  assert.ok(r.text.indexOf('var CACHE_DIR_OVERRIDE = "C:/X Y/cache";') >= 0, 'override normalized');
});

test('packer: emitted JSX parses as JS (syntax check)', function () {
  var r = buildOnce({});
  new Function(r.text); // throws on syntax error
});

test('packer: rejects missing embed', function () {
  assert.throws(function () { build({ embed: join(TMP, 'nope.dll'), out: join(TMP, 'x.jsx') }); }, /not found/);
});

test('packer: rejects nothing to embed', function () {
  assert.throws(function () { build({ out: join(TMP, 'x.jsx'), accel: false }); }, /nothing to embed/);
});

// ---- arbitrary-file payloads (kind=file; DLLs stay byte-compatible) ----------

test('packer: arbitrary-file embed preserves extension + kind (exe)', function () {
  var dir = mkdtempSync(join(TMP, 'file-'));
  var exe = writeDll(dir, 'Tool.exe', DLL_1);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: exe, out: out, name: 'filebundle', accel: false });
  assert.strictEqual(r.payloads.length, 1);
  assert.strictEqual(r.payloads[0].name, 'Tool');
  assert.strictEqual(r.payloads[0].kind, 'file');
  assert.strictEqual(r.payloads[0].fileName, 'Tool_v1.exe');
  assert.ok(r.text.indexOf('var PAYLOADS = [{ name: "Tool", version: "1", len: ' + DLL_1.length + ', b64: "') >= 0, 'payloads literal');
  assert.ok(r.text.indexOf(', kind: "file" }];') >= 0, 'kind rendered only for files');
  var m = makeManifest({ bundleName: 'filebundle', cacheDir: '', accel: null, payloads: r.payloads });
  assert.strictEqual(m.payloads[0].kind, 'file', 'manifest payload kind');
  assert.ok(JSON.stringify(m).indexOf('"kind":"file"') >= 0, 'manifest serializes kind');
});

test('packer: dll payloads emit no kind (0.3.0 byte-compat)', function () {
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'mybundle', dllVersion: '1' });
  assert.strictEqual(r.payloads[0].kind, 'dll');
  assert.ok(r.text.indexOf(', kind: "file" }') < 0, 'no file-kind literal in dll bundle text');
  var m = makeManifest({ bundleName: 'mybundle', cacheDir: '', accel: null, payloads: r.payloads });
  assert.strictEqual(m.payloads[0].kind, undefined, 'manifest omits dll kind');
  assert.ok(JSON.stringify(m).indexOf('"kind"') < 0, 'manifest serializes no kind for dll');
});

test('packer: mixed dll + file bundle renders both, kind on file only', function () {
  var dir = mkdtempSync(join(TMP, 'mix-'));
  var dll = writeDll(dir, 'LibA.dll', DLL_1);
  var txt = writeDll(dir, 'readme.txt', Buffer.from('hello espack file payload'));
  var out = join(dir, 'out.jsx');
  var r = build({ embed: [dll, txt], out: out, name: 'mix', accel: false });
  assert.strictEqual(r.payloads.length, 2);
  assert.strictEqual(r.payloads[0].fileName, 'LibA_v1.dll');
  assert.strictEqual(r.payloads[0].kind, 'dll');
  assert.strictEqual(r.payloads[1].fileName, 'readme_v1.txt');
  assert.strictEqual(r.payloads[1].kind, 'file');
  assert.ok(r.text.indexOf('{ name: "readme", version: "1", len: 25, b64: "') >= 0, 'file literal');
  assert.ok(r.text.indexOf(', kind: "file" }') >= 0, 'file kind rendered');
  assert.ok(r.text.indexOf('{ name: "LibA", version: "1", len: ' + DLL_1.length + ', b64: "') >= 0, 'dll literal without kind');
});

test('packer: manifest inference - kind-less payloads default to dll by fileName', function () {
  var dir = mkdtempSync(join(TMP, 'infer-'));
  var dll = writeDll(dir, 'LibA.dll', DLL_1);
  var r = build({ embed: dll, out: join(dir, 'out.jsx'), name: 'infer', accel: false });
  var legacy = {
    format: 'espack-manifest', version: 1, bundleName: 'infer', cacheDir: '', chunkSize: 24576,
    accel: null,
    payloads: [{ name: 'LibA', version: '1', len: r.payloads[0].len, b64: r.payloads[0].b64, fileName: 'LibA_v1.dll' }]
  };
  var rb = renderBundle({ bundleName: 'infer', cacheDir: '', payloads: legacy.payloads, accel: null });
  assert.ok(rb.indexOf(', kind: "file" }') < 0, 'kind-less manifest payload renders as dll (no kind)');
  assert.ok(rb.indexOf('{ name: "LibA", version: "1", len: ' + r.payloads[0].len + ', b64: "') >= 0, 'dll literal intact');
});

// ---- chunk boundary mirror (loader arithmetic in Node) -----------------------

test('chunking: mirrors loader decode for many payload sizes', function () {
  var CHUNK = 24576;
  var sizes = [1, 2, 3, 4, 5, 24575, 24576, 24577, 65536, 99328, 100000, 200000];
  sizes.forEach(function (n) {
    var bytes = fakeDll(n);
    var b64 = bytes.toString('base64');
    assert.strictEqual(b64.length % 4, 0, 'b64 len multiple of 4');
    var parts = [];
    for (var i = 0; i < b64.length; i += CHUNK) parts.push(b64.substring(i, Math.min(i + CHUNK, b64.length)));
    for (var j = 0; j < parts.length - 1; j++) assert.strictEqual(parts[j].length % 4, 0, 'interior chunk quad-aligned');
    assert.strictEqual(parts[parts.length - 1].length % 4, 0, 'last chunk quad-aligned');
    var joined = parts.map(function (p) { return Buffer.from(p, 'base64').toString('latin1'); }).join('');
    assert.strictEqual(joined.length, n, 'decoded units match');
    var re = Buffer.from(joined, 'latin1');
    assert.ok(re.equals(bytes), 'round trip byte-exact for n=' + n);
  });
});

// ---- loader logic in a vm sandbox --------------------------------------------

function makeSandbox(root, opts) {
  opts = opts || {};
  var fs = { existsSync: existsSync, statSync: statSync, readdirSync: readdirSync, mkdirSync: mkdirSync, unlinkSync: unlinkSync, rmdirSync: rmdirSync, readFileSync: readFileSync, writeFileSync: writeFileSync };
  var norm = function (p) { return String(p).replace(/\//g, '\\'); };
  function matchesMask(name, mask) {
    var re = new RegExp('^' + mask.split('*').map(function (s) { return s.replace(/[.+\-^${}()|[\]\\]/g, '\\$&'); }).join('.*') + '$');
    return re.test(name);
  }
  function FolderCtor(p) { this.p = norm(p); }
  FolderCtor.prototype = {
    get exists() { try { return fs.statSync(this.p).isDirectory(); } catch (e) { return false; } },
    create: function () {
      if (opts.failMkdir) return false;
      try { fs.mkdirSync(this.p, { recursive: true }); return this.exists; } catch (e) { return false; }
    },
    remove: function () { try { fs.rmdirSync(this.p); return true; } catch (e) { return false; } },
    getFiles: function (mask) {
      try {
        var out = [];
        fs.readdirSync(this.p).forEach(function (n) {
          if (matchesMask(n, mask)) out.push(new FileCtor(join(this.p, n)));
        }, this);
        return out;
      } catch (e) { return []; }
    }
  };
  FolderCtor.temp = { fsName: norm(root) };
  function FileCtor(p) { this.p = norm(p); this.encoding = null; this._buf = null; this._open = false; }
  FileCtor.prototype = {
    get exists() { try { return fs.statSync(this.p).isFile(); } catch (e) { return false; } },
    get name() { return basename(this.p); },
    get fsName() { return this.p; },
    get length() {
      if (this._buf) return this._buf.length;
      try { return fs.statSync(this.p).size; } catch (e) { return 0; }
    },
    open: function (mode) {
      this._open = true;
      this._mode = mode;
      if (mode === 'w') { this._buf = Buffer.alloc(0); return !opts.failOpen; }
      if (mode === 'r') {
        if (!this.exists) return false;
        this._buf = fs.readFileSync(this.p);
        return true;
      }
      return false;
    },
    write: function (s) {
      if (this._mode !== 'w' || !this._buf) return false;
      this._buf = Buffer.concat([this._buf, Buffer.from(s, 'latin1')]);
      return true;
    },
    read: function () { return this._buf ? this._buf.toString('latin1') : ''; },
    close: function () {
      if (this._open && this._mode === 'w' && this._buf) fs.writeFileSync(this.p, this._buf);
      this._open = false;
      return true;
    },
    remove: function () { try { fs.unlinkSync(this.p); return true; } catch (e) { return false; } }
  };
  function ExternalCtor(spec) {
    if (opts.externalThrows) throw new Error('stub ExternalObject load failure: ' + spec);
    this.spec = spec;
    this.getVersion = function () { return 'stub 1.0.0'; };
    this.add = function (a, b) { return a + b; };
    if (!opts.externalNoDecode) {
      this.b64decodeToFile = function (b64, path) {
        if (opts.accelNativeFails) throw new Error('stub native decode failure');
        var bytes = Buffer.from(b64, 'base64');
        fs.writeFileSync(norm(path), bytes);
        return bytes.length;
      };
    }
  }
  ExternalCtor.search = function () { return 'stub-search-result'; };
  var sandbox = {};
  var $ = new Proxy({}, {
    get: function (t, k) {
      if (k === 'hiresTimer') {
        var now = process.hrtime.bigint();
        var d = Number(now - last) / 1000;
        last = now;
        return d;
      }
      if (k === 'global') return sandbox;
      if (k === 'getenv') return function (name) { return opts.env && opts.env[name] !== undefined ? opts.env[name] : null; };
      if (k === 'version') return 'stub-engine';
      return t[k];
    },
    set: function (t, k, v) { t[k] = v; return true; }
  });
  var last = process.hrtime.bigint();
  sandbox.$ = $;
  sandbox.File = FileCtor;
  sandbox.Folder = FolderCtor;
  sandbox.ExternalObject = ExternalCtor;
  return sandbox;
}

function runBundle(sandbox, r) {
  vm.createContext(sandbox);
  vm.runInContext(r.text, sandbox);
  return sandbox;
}

// ---- JSX lane (no accel): the existing single-payload contract ---------------

test('loader: extract writes byte-exact DLL, load reaches native, attach swaps', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle1', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.ok(ESPAK, 'ESPAK installed on $.global');
  assert.strictEqual(ESPAK.version, '0.5.1');
  assert.strictEqual(ESPAK.config.payloads.length, 1);
  assert.strictEqual(ESPAK.config.payloads[0].fileName, 'FakeDll_v1.dll');
  assert.strictEqual(ESPAK.config.accel, null, 'no accel in bundle');
  assert.strictEqual(ESPAK.config.cacheDir, root.replace(/\\/g, '/') + '/bundle1');
  assert.strictEqual(ESPAK.isExtracted(0), false);
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, true, 'extract ok');
  assert.strictEqual(e.lane, 'jsx', 'no accel -> JSX lane');
  var extracted = readFileSync(join(root, 'bundle1', 'FakeDll_v1.dll'));
  assert.ok(extracted.equals(r.payloads[0] && Buffer.from(r.payloads[0].b64, 'base64') || r.bytes), 'extracted file byte-exact');
  assert.strictEqual(ESPAK.isExtracted(0), true);
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.strictEqual(l.mode, 'native');
  assert.strictEqual(l.lib.getVersion(), 'stub 1.0.0');
  assert.strictEqual(ESPAK.mode(), 'native');
  var es3Impl = { atob: function () { return 'es3'; }, btoa: function () { return 'es3'; } };
  var nativeImpl = { atob: function () { return 'native'; }, btoa: function () { return 'native'; } };
  var modes = [];
  var a = ESPAK.attach({
    es3: es3Impl,
    buildNative: function () { return nativeImpl; },
    onMode: function (m, lib, impl) { modes.push([m, impl === nativeImpl]); }
  });
  assert.strictEqual(a.mode, 'native');
  assert.strictEqual(a.impl.atob(), 'native');
  assert.deepStrictEqual(modes[0], ['native', true]);
});

test('loader: skip-extract path (file exists with right size, no write)', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle2', dllVersion: '1' });
  var dir = join(root, 'bundle2');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'FakeDll_v1.dll'), Buffer.from(r.payloads[0].b64, 'base64'));
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.isExtracted(0), true);
  var before = statSync(join(dir, 'FakeDll_v1.dll')).mtimeMs;
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.strictEqual(l.mode, 'native');
  assert.strictEqual(ESPAK.extractMs(), -1, 'extract not re-run');
  assert.strictEqual(statSync(join(dir, 'FakeDll_v1.dll')).mtimeMs, before, 'file untouched');
});

test('loader: repeated load resets extraction timings instead of leaking prior attempt', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle2b', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var first = ESPAK.load(0);
  assert.strictEqual(first.ok, true);
  assert.ok(ESPAK.extractMs() >= 0, 'first load performed extraction');
  var before = statSync(join(root, 'bundle2b', 'FakeDll_v1.dll')).mtimeMs;
  var second = ESPAK.load(0);
  assert.strictEqual(second.ok, true);
  assert.strictEqual(ESPAK.extractMs(), -1, 'cached second load reports no payload extraction');
  assert.strictEqual(ESPAK.nativeExtractMs(), -1, 'cached second load reports no native extraction');
  assert.strictEqual(statSync(join(root, 'bundle2b', 'FakeDll_v1.dll')).mtimeMs, before, 'cached file untouched');
});

test('loader: size mismatch triggers re-extraction', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle3', dllVersion: '1' });
  var dir = join(root, 'bundle3');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'FakeDll_v1.dll'), Buffer.alloc(10, 0x41));
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.isExtracted(0), false);
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.strictEqual(l.mode, 'native');
  var extracted = readFileSync(join(dir, 'FakeDll_v1.dll'));
  assert.ok(extracted.equals(Buffer.from(r.payloads[0].b64, 'base64')), 'replaced with correct bytes');
});

test('loader: GC removes older versions after extraction', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle4', dllVersion: '2' });
  var dir = join(root, 'bundle4');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'FakeDll_v1.dll'), Buffer.alloc(100, 0x42));
  writeFileSync(join(dir, 'other_v9.dll'), Buffer.alloc(100, 0x43));
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var e = sandbox.ESPAK.extract(0);
  assert.strictEqual(e.ok, true);
  assert.ok(!existsSync(join(dir, 'FakeDll_v1.dll')), 'old version removed');
  assert.ok(existsSync(join(dir, 'other_v9.dll')), 'other DLL untouched');
});

test('loader: file-kind payload extracts byte-exact, load() rejects cleanly', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'file-'));
  var exeBytes = Buffer.concat([Buffer.from('MZ'), fakeDll(4096), Buffer.from('PE')]);
  var exe = writeDll(dir, 'Tool.exe', exeBytes);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: exe, out: out, name: 'filebundle', accel: false });
  assert.strictEqual(r.payloads[0].kind, 'file');
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.payloads[0].fileName, 'Tool_v1.exe');
  var x = ESPAK.extract(0);
  assert.strictEqual(x.ok, true, 'extract ok: ' + JSON.stringify(x));
  var got = readFileSync(ESPAK.payloadPath(0).replace(/\//g, '\\'));
  assert.ok(got.equals(exeBytes), 'byte-exact extract');
  assert.ok(ESPAK.isExtracted(0), 'isExtracted');
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, false, 'load rejects file-kind');
  assert.ok(/kind=file/.test(l.error), 'clear error: ' + l.error);
  assert.strictEqual(l.mode, 'es3');
  var l2 = ESPAK.load('Tool');
  assert.strictEqual(l2.ok, false, 'load by name also rejects');
});

test('loader: GC removes old versions of file payloads (extension-agnostic mask)', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'file-'));
  var bytes1 = fakeDll(1000);
  var bytes2 = fakeDll(1000, 3);
  var exe = writeDll(dir, 'Tool.exe', bytes1);
  var out = join(dir, 'out.jsx');
  var r1 = build({ embed: exe + '=1', out: out, name: 'gcb', accel: false });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r1);
  assert.strictEqual(sandbox.ESPAK.extract(0).ok, true);
  var oldPath = join(root, 'gcb', 'Tool_v1.exe');
  assert.ok(existsSync(oldPath), 'v1 extracted');
  var r2 = build({ embed: writeDll(dir, 'Tool.exe', bytes2) + '=2', out: out, name: 'gcb', accel: false });
  var sandbox2 = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox2, r2);
  assert.strictEqual(sandbox2.ESPAK.extract(0).ok, true);
  assert.ok(existsSync(join(root, 'gcb', 'Tool_v2.exe')), 'v2 extracted');
  assert.ok(!existsSync(oldPath), 'v1 GCd by extension-agnostic mask');
});

test('loader: fail-open -> extract error surfaced, load stays es3', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle5', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root }, failOpen: true });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, false);
  assert.ok(/cannot open/.test(e.error), 'clear error: ' + e.error);
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, false);
  assert.strictEqual(l.mode, 'es3');
});

test('loader: fail-mkdir -> cache dir error surfaced', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle6', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root }, failMkdir: true });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, false);
  assert.strictEqual(l.mode, 'es3');
  assert.ok(/cannot create cache dir/.test(l.error), 'clear error: ' + l.error);
  assert.ok(ESPAK.lastError().length > 0);
});

test('loader: ExternalObject throws -> diagnostics + es3 fallback', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle7', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root }, externalThrows: true });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, false);
  assert.strictEqual(l.mode, 'es3');
  assert.ok(/ExternalObject load failed/.test(l.error), 'load error: ' + l.error);
  assert.ok(/search: stub-search-result/.test(l.error), 'diagnostics included');
  var a = ESPAK.attach({ es3: { atob: function () { return 'es3'; } }, buildNative: function () { return {}; } });
  assert.strictEqual(a.mode, 'es3');
});

test('loader: buildNative throwing keeps ES3 impl, error surfaced', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle8', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var a = ESPAK.attach({
    es3: { atob: function () { return 'es3'; } },
    buildNative: function () { throw new Error('boom'); }
  });
  assert.strictEqual(a.mode, 'es3');
  assert.strictEqual(a.impl.atob(), 'es3');
  assert.ok(/buildNative failed/.test(a.error), 'error surfaced: ' + a.error);
});

test('loader: cache-dir override honored', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var override = mkdtempSync(join(TMP, 'override-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle9', dllVersion: '1', cacheDir: override });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.cacheDir, override.replace(/\\/g, '/'));
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.ok(existsSync(join(override, 'FakeDll_v1.dll')), 'extracted into override dir');
});

test('loader: lib cached across load() calls ($.global keyed by path)', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle10', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var l1 = ESPAK.load(0);
  var l2 = ESPAK.load(0);
  assert.strictEqual(l1.ok, true);
  assert.strictEqual(l1.cached, false, 'first load creates');
  assert.strictEqual(l2.ok, true);
  assert.strictEqual(l2.cached, true, 'second load reuses');
  assert.strictEqual(l1.lib, l2.lib, 'same lib object');
  assert.ok(sandbox.__ESPAK_LIBS__ && sandbox.__ESPAK_LIBS__[ESPAK.payloadPath(0)], 'cache entry keyed by dll path');
});

// ---- 1 + n: shared accelerator -------------------------------------------------

test('loader: accel extracted via JSX lane, payload natively, byte-exact', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle11', dllVersion: '1', accel: true });
  assert.ok(r.accel, 'bundle carries accel');
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.ok(ESPAK.config.accel, 'config exposes accel');
  assert.strictEqual(ESPAK.config.accel.fileName, 'ESB64Native_v1.dll');
  var accelFile = join(root, 'espack', 'ESB64Native_v1.dll');
  assert.ok(!existsSync(accelFile), 'accel not yet extracted');
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, true);
  assert.strictEqual(e.lane, 'native', 'payload extracted via the accelerator');
  assert.ok(ESPAK.accelReady(), 'accel loaded');
  assert.ok(ESPAK.accelExtractMs() >= 0, 'accel JSX-lane extraction measured');
  assert.ok(ESPAK.nativeExtractMs() >= 0, 'native extraction measured');
  assert.ok(existsSync(accelFile), 'accel file on disk (shared dir)');
  assert.strictEqual(statSync(accelFile).size, r.accel.len, 'accel size');
  var extracted = readFileSync(join(root, 'bundle11', 'FakeDll_v1.dll'));
  assert.ok(extracted.equals(Buffer.from(r.payloads[0].b64, 'base64')), 'payload byte-exact');
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.strictEqual(l.mode, 'native');
});

test('loader: 1+n sharing - second bundle reuses the extracted accelerator', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var accelPath = writeDll(mkdtempSync(join(TMP, 'acc-')), 'ESB64Native.dll', DLL_2);
  var rA = buildOnce({ dllName: 'LibA.dll', name: 'bundleA', accel: true, accelPath: accelPath, bytes: DLL_1 });
  var rB = buildOnce({ dllName: 'LibB.dll', name: 'bundleB', accel: true, accelPath: accelPath, bytes: DLL_3 });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });

  runBundle(sandbox, rA);
  var A = sandbox.ESPAK;
  var la = A.load(0);
  assert.strictEqual(la.ok, true);
  assert.strictEqual(la.mode, 'native');
  assert.ok(A.accelExtractMs() >= 0, 'A extracted the accel (JSX lane)');
  var accelFile = join(root, 'espack', 'ESB64Native_v1.dll');
  var accelMtime = statSync(accelFile).mtimeMs;
  assert.ok(readFileSync(join(root, 'bundleA', 'LibA_v1.dll')).equals(Buffer.from(rA.payloads[0].b64, 'base64')), 'A payload byte-exact');

  runBundle(sandbox, rB);
  var B = sandbox.ESPAK;
  var lb = B.load(0);
  assert.strictEqual(lb.ok, true);
  assert.strictEqual(lb.mode, 'native');
  assert.strictEqual(B.accelExtractMs(), -1, 'B did NOT re-extract the accel');
  assert.strictEqual(statSync(accelFile).mtimeMs, accelMtime, 'accel file untouched by B');
  assert.ok(B.accelReady(), 'B uses the shared accel');
  assert.ok(readFileSync(join(root, 'bundleB', 'LibB_v1.dll')).equals(Buffer.from(rB.payloads[0].b64, 'base64')), 'B payload byte-exact');
});

test('loader: accel-only bundle loads the accelerator as the lib', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'acc-'));
  var accel = writeDll(dir, 'ESB64Native.dll', DLL_2);
  var out = join(dir, 'out.jsx');
  var r = build({ out: out, name: 'accelonly', accel: accel });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.payloads.length, 0);
  var l = ESPAK.load();
  assert.strictEqual(l.ok, true);
  assert.strictEqual(l.mode, 'native');
  assert.strictEqual(l.lib.getVersion(), 'stub 1.0.0');
  assert.ok(existsSync(join(root, 'espack', 'ESB64Native_v1.dll')), 'accel extracted to shared dir');
});

test('loader: accelerator name remains attachable when the runtime also has payloads', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'acc-name-'));
  var accel = writeDll(dir, 'ESB64Native.dll', DLL_2);
  var payload = writeDll(dir, 'LibA.dll', DLL_1);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: payload, out: out, name: 'accname', accel: accel });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.payloads.length, 1, 'runtime has a normal payload');

  var loaded = ESPAK.load('ESB64Native');
  assert.strictEqual(loaded.ok, true, loaded.error || 'accelerator load failed');
  assert.strictEqual(loaded.mode, 'native');
  assert.strictEqual(loaded.lib.getVersion(), 'stub 1.0.0');

  var attached = ESPAK.attach({
    es3: null,
    buildNative: function (lib) { return { version: lib.getVersion() }; }
  }, 'ESB64Native');
  assert.strictEqual(attached.ok, true, attached.error || 'accelerator attach failed');
  assert.strictEqual(attached.mode, 'native');
  assert.strictEqual(attached.impl.version, 'stub 1.0.0');
});

test('loader: legacy shared runtime without accelerator-name capability is replaced', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'legacy-runtime-'));
  var accel = writeDll(dir, 'ESB64Native.dll', DLL_2);
  var payload = writeDll(dir, 'LibA.dll', DLL_1);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: payload, out: out, name: 'legacyreplace', accel: accel });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  var legacy = {
    registerPayload: function () {},
    config: {
      accel: {
        name: r.accel.name,
        version: r.accel.version,
        len: r.accel.len
      }
    }
  };
  sandbox.ESPAK = legacy;
  runBundle(sandbox, r);
  assert.notStrictEqual(sandbox.ESPAK, legacy, 'legacy runtime replaced instead of merged');
  assert.strictEqual(sandbox.ESPAK.supportsAccelTargetName, true);
});

test('loader: accel native failure falls back to the JSX lane', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle12', dllVersion: '1', accel: true });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root }, accelNativeFails: true });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, true, 'extract still succeeds');
  assert.strictEqual(e.lane, 'jsx', 'fell back to JSX lane');
  var extracted = readFileSync(join(root, 'bundle12', 'FakeDll_v1.dll'));
  assert.ok(extracted.equals(Buffer.from(r.payloads[0].b64, 'base64')), 'payload byte-exact via fallback');
  assert.ok(ESPAK.lastError().indexOf('native extraction failed') >= 0, 'reason surfaced');
});

test('loader: accel version mismatch re-extracts (new file, GC old)', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var accelPath = writeDll(mkdtempSync(join(TMP, 'acc-')), 'ESB64Native.dll', DLL_2);
  var r1 = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle13', dllVersion: '1', accel: true, accelPath: accelPath });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r1);
  sandbox.ESPAK.load(0);
  var v1 = join(root, 'espack', 'ESB64Native_v1.dll');
  assert.ok(existsSync(v1), 'v1 accel extracted');
  // bump BOTH the payload and the accel versions so extraction is triggered
  var r2 = buildOnce({ dllName: 'FakeDll.dll', name: 'bundle13', dllVersion: '2', accel: true, accelPath: accelPath, accelVersion: '2' });
  runBundle(sandbox, r2);
  var ESPAK = sandbox.ESPAK;
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.ok(existsSync(join(root, 'espack', 'ESB64Native_v2.dll')), 'v2 accel extracted (was not on the system)');
  assert.ok(ESPAK.accelExtractMs() >= 0, 'v2 extracted (was not on the system)');
  assert.ok(!existsSync(v1), 'v1 accel GC\'d (not locked)');
  assert.ok(existsSync(join(root, 'bundle13', 'FakeDll_v2.dll')), 'payload v2 extracted natively');
});

test('loader: multi-payload bundle - load by index and name', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'multi-'));
  var p1 = writeDll(dir, 'LibA.dll', DLL_1);
  var p2 = writeDll(dir, 'LibB.dll', DLL_2);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: [p1, p2], out: out, name: 'multi', accel: false });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.payloads.length, 2);
  var l0 = ESPAK.load(0);
  var l1 = ESPAK.load(1);
  var lA = ESPAK.load('LibA');
  assert.strictEqual(l0.ok, true);
  assert.strictEqual(l1.ok, true);
  assert.strictEqual(lA.ok, true);
  assert.notStrictEqual(l0.lib, l1.lib, 'different payloads -> different libs');
  assert.strictEqual(lA.lib, l0.lib, 'load by name resolves to index 0');
  assert.ok(existsSync(join(root, 'multi', 'LibA_v1.dll')));
  assert.ok(existsSync(join(root, 'multi', 'LibB_v1.dll')));
  var bad = ESPAK.load('Nope');
  assert.strictEqual(bad.ok, false);
  assert.ok(/unknown payload/.test(bad.error));
});

test('loader: v3 cache coexists with v2 in either install order', function () {
  for(var order=0;order<2;order++){
    var root=mkdtempSync(join(TMP,'sandbox-'));
    var v2=buildOnce({name:'legacy',accel:true,accelVersion:'2',accelBytes:DLL_2});
    var v3=buildOnce({name:'current',accel:true,accelVersion:'3',accelBytes:DLL_3});
    var sandbox=makeSandbox(root,{env:{LOCALAPPDATA:root}});
    runBundle(sandbox,order?v3:v2);assert.ok(sandbox.ESPAK.load(0).ok);
    runBundle(sandbox,order?v2:v3);assert.ok(sandbox.ESPAK.load(0).ok);
    assert.deepStrictEqual(readFileSync(join(root,'espack','ESB64Native_v2.dll')),DLL_2);
    assert.deepStrictEqual(readFileSync(join(root,'espack','v3','ESB64Native_v3.dll')),DLL_3);
    var probe=buildOnce({name:'discovery'});var fresh=makeSandbox(root,{env:{LOCALAPPDATA:root}});runBundle(fresh,probe);
    assert.strictEqual(fresh.ESPAK.extract(0).lane,'native');
  }
});
test('packer: auto vendor accelerator uses v3 identity',function(){
  var dir=mkdtempSync(join(TMP,'auto-'));var r=build({embed:writeDll(dir,'Test.dll',DLL_1),out:join(dir,'out.jsx')});
  assert.strictEqual(r.accel.version,'3');assert.strictEqual(r.accel.fileName,'ESB64Native_v3.dll');
});
test('packer: inlined codec cannot replace an installed full ESB64 facade',function(){
  var root=mkdtempSync(join(TMP,'sandbox-'));var sandbox=makeSandbox(root,{env:{LOCALAPPDATA:root}});
  var full={atob:function(s){return Buffer.from(s,'base64').toString('latin1');},utf8Decode:function(s){return s;}};
  var atob=function(){return 'host';};var btoa=function(){return 'host';};
  sandbox.ESB64=full;sandbox.atob=atob;sandbox.btoa=btoa;
  runBundle(sandbox,buildOnce({name:'codec-isolation'}));
  assert.strictEqual(sandbox.ESB64,full);assert.strictEqual(sandbox.atob,atob);assert.strictEqual(sandbox.btoa,btoa);
  runBundle(sandbox,buildOnce({name:'codec-isolation2'}));
  assert.strictEqual(sandbox.ESB64,full);assert.strictEqual(sandbox.atob,atob);assert.strictEqual(sandbox.btoa,btoa);
});
// ---- shared-accel discovery (accel-less bundles) ------------------------------

test('loader: accel-less bundle discovers the shared accelerator and decodes natively', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  // the shared accel is already on the system (materialized by another bundle)
  var sharedDir = join(root, 'espack');
  mkdirSync(sharedDir, { recursive: true });
  writeFileSync(join(sharedDir, 'ESB64Native_v2.dll'), DLL_2);
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundleD1', dllVersion: '1' }); // accel: false
  assert.strictEqual(r.accel, null, 'bundle is accel-less');
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.accel, null, 'config still reports no embedded accel');
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, true);
  assert.strictEqual(e.lane, 'native', 'discovered accel -> native lane');
  assert.ok(ESPAK.accelReady(), 'discovered accel loaded');
  assert.strictEqual(ESPAK.accelExtractMs(), -1, 'nothing extracted (discovery only)');
  assert.ok(ESPAK.nativeExtractMs() >= 0, 'native extraction measured');
  var extracted = readFileSync(join(root, 'bundleD1', 'FakeDll_v1.dll'));
  assert.ok(extracted.equals(Buffer.from(r.payloads[0].b64, 'base64')), 'payload byte-exact');
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true);
  assert.strictEqual(l.mode, 'native');
});

test('loader: accel-less bundle reuses the accel another bundle materialized (1+n discovery)', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var accelPath = writeDll(mkdtempSync(join(TMP, 'acc-')), 'ESB64Native.dll', DLL_2);
  // bundle A carries the accel and materializes it on the system
  var rA = buildOnce({ dllName: 'LibA.dll', name: 'bundleA', accel: true, accelPath: accelPath, accelVersion: '2', bytes: DLL_1 });
  var sandboxA = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandboxA, rA);
  var la = sandboxA.ESPAK.load(0);
  assert.strictEqual(la.ok, true);
  var accelFile = join(root, 'espack', 'ESB64Native_v2.dll');
  assert.ok(existsSync(accelFile), 'A materialized the shared accel');
  var accelMtime = statSync(accelFile).mtimeMs;
  // bundle B is accel-less but discovers A's accel
  var rB = buildOnce({ dllName: 'LibB.dll', name: 'bundleB', bytes: DLL_3 });
  var sandboxB = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandboxB, rB);
  var B = sandboxB.ESPAK;
  var lb = B.load(0);
  assert.strictEqual(lb.ok, true);
  assert.strictEqual(lb.mode, 'native', 'B decoded natively via the discovered accel');
  assert.ok(B.accelReady(), 'B discovered the shared accel');
  assert.strictEqual(B.accelExtractMs(), -1, 'B did not extract anything');
  assert.strictEqual(statSync(accelFile).mtimeMs, accelMtime, 'accel file untouched by B');
  assert.ok(readFileSync(join(root, 'bundleB', 'LibB_v1.dll')).equals(Buffer.from(rB.payloads[0].b64, 'base64')), 'B payload byte-exact');
});

test('loader: accel-less bundle without a shared accel falls back to the JSX lane', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundleD3', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, true);
  assert.strictEqual(e.lane, 'jsx', 'no shared accel -> JSX lane');
  assert.strictEqual(ESPAK.accelReady(), false);
  assert.ok(/shared accelerator not found/.test(ESPAK.lastError()), 'reason surfaced: ' + ESPAK.lastError());
  var extracted = readFileSync(join(root, 'bundleD3', 'FakeDll_v1.dll'));
  assert.ok(extracted.equals(Buffer.from(r.payloads[0].b64, 'base64')), 'payload byte-exact via the JSX lane');
});

test('loader: shared-accel discovery rejects a non-accelerator DLL at the shared path', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var sharedDir = join(root, 'espack');
  mkdirSync(sharedDir, { recursive: true });
  writeFileSync(join(sharedDir, 'ESB64Native_v2.dll'), DLL_2); // exists, but the stub lacks b64decodeToFile
  var r = buildOnce({ dllName: 'FakeDll.dll', name: 'bundleD4', dllVersion: '1' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root }, externalNoDecode: true });
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var e = ESPAK.extract(0);
  assert.strictEqual(e.ok, true);
  assert.strictEqual(e.lane, 'jsx', 'non-accelerator DLL -> JSX lane');
  assert.strictEqual(ESPAK.accelReady(), false);
  assert.ok(/not the ESB64Native accelerator/.test(ESPAK.lastError()), 'reason surfaced: ' + ESPAK.lastError());
});

test('packer: defer-b64 omits the inline runtime and ships the defer shim', function () {
  var dir = mkdtempSync(join(TMP, 'defer-'));
  var dll = writeDll(dir, 'LibA.dll', DLL_1);
  var out = join(dir, 'out.jsx');
  var normal = build({ embed: dll, out: out, name: 'deferA', accel: false });
  var deferred = build({ embed: dll, out: join(dir, 'out2.jsx'), name: 'deferB', accel: false, deferB64: true });
  assert.ok(normal.text.indexOf('var __espakB64 = (function') >= 0, 'normal bundle inlines the runtime');
  assert.ok(normal.text.indexOf('deferred base64 lane') < 0, 'normal bundle has no defer shim');
  assert.ok(deferred.text.indexOf('var __espakB64 = (function') < 0, 'deferred bundle omits the inline runtime');
  assert.ok(deferred.text.indexOf('deferred base64 lane') >= 0, 'deferred bundle ships the defer shim');
  assert.ok(deferred.text.length < normal.text.length, 'deferred bundle is smaller');
  assert.ok(deferred.text.indexOf('registerPayloadsFront') >= 0, 'idempotent loader API present');
  new Function(deferred.text); // syntax check
});

test('loader: idempotent multi-bundle install - second bundle registers, ONE loader', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'idem-'));
  var libA = writeDll(dir, 'LibA.dll', DLL_1);
  var libB = writeDll(dir, 'LibB.dll', DLL_2);
  var rA = build({ embed: libA, out: join(dir, 'a.jsx'), name: 'bundleA', accel: false });
  var rB = build({ embed: libB, out: join(dir, 'b.jsx'), name: 'bundleB', accel: false });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, rA);
  runBundle(sandbox, rB);
  var ESPAK = sandbox.ESPAK;
  assert.strictEqual(ESPAK.config.payloads.length, 2, 'public config reflects the live deduped registry');
  assert.strictEqual(ESPAK.config.payloads[0].name, 'LibB', 'front-registered bundle becomes payload index 0');
  assert.strictEqual(ESPAK.config.payloads[1].name, 'LibA', 'prior payload remains registered');
  // second bundle did NOT replace the loader: both payloads resolve on ONE runtime
  var lB = ESPAK.load('LibB');
  var lA = ESPAK.load('LibA');
  assert.strictEqual(lB.ok, true, 'B payload resolves (front-registered)');
  assert.strictEqual(lA.ok, true, 'A payload still resolves');
  assert.strictEqual(lB.lib, ESPAK.load('LibB').lib, 'B payload loaded from the shared runtime');
  assert.ok(existsSync(join(root, 'bundleB', 'LibB_v1.dll')), 'B payload extracted');
  assert.ok(existsSync(join(root, 'bundleA', 'LibA_v1.dll')), 'A payload extracted');
  // the facade object is A's runtime (single install): no second loader created
  assert.strictEqual(ESPAK, sandbox.ESPAK, 'facade unchanged by registration');
});

test('loader: accel upgrade replaces the runtime (version-upgrade path)', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var accelPath = writeDll(mkdtempSync(join(TMP, 'acc-')), 'ESB64Native.dll', DLL_2);
  var dir = mkdtempSync(join(TMP, 'upg-'));
  var libA = writeDll(dir, 'LibA.dll', DLL_1);
  var r1 = build({ embed: libA + '=1', out: join(dir, 'a1.jsx'), name: 'upg', accel: accelPath, accelVersion: '1' });
  var r2 = build({ embed: libA + '=2', out: join(dir, 'a2.jsx'), name: 'upg', accel: accelPath, accelVersion: '2' });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  runBundle(sandbox, r1);
  var first = sandbox.ESPAK;
  first.load(0); // materialize v1 accel + v1 payload
  assert.ok(existsSync(join(root, 'espack', 'ESB64Native_v1.dll')), 'v1 accel extracted');
  runBundle(sandbox, r2);
  var second = sandbox.ESPAK;
  assert.strictEqual(second.config.accel.version, '2', 'second bundle REPLACED the runtime (accel v2)');
  second.load(0); // different payload version -> re-extract -> accel v2 materialized, v1 GCd
  assert.ok(existsSync(join(root, 'espack', 'ESB64Native_v2.dll')), 'v2 accel extracted');
  assert.ok(!existsSync(join(root, 'espack', 'ESB64Native_v1.dll')), 'v1 accel GCd');
  assert.ok(existsSync(join(root, 'upg', 'LibA_v2.dll')), 'payload v2 extracted');
});

test('loader: defer-b64 uses the host $.global.ESB64.atob to decode', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'defer-'));
  var libA = writeDll(dir, 'LibA.dll', DLL_1);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: libA, out: out, name: 'deferBundle', accel: false, deferB64: true });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  // host installs the canonical shared codec before the bundle, like ArcFit's
  // build.mjs does (esb64-atob injected before the espack block)
  var usedShared = false;
  sandbox.ESB64 = { atob: function (s) { usedShared = true; return Buffer.from(s, 'base64').toString('latin1'); } };
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  assert.ok(ESPAK, 'ESPAK installed');
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, true, 'defer-b64 bundle loads: ' + (l.error || ''));
  assert.strictEqual(l.mode, 'native');
  assert.ok(usedShared, 'decode used the host shared codec, not an inlined lane');
  var extracted = readFileSync(join(root, 'deferBundle', 'LibA_v1.dll'));
  assert.ok(extracted.equals(Buffer.from(r.payloads[0].b64, 'base64')), 'payload byte-exact via shared codec');
});

test('loader: defer-b64 fails open when no shared codec is present', function () {
  var root = mkdtempSync(join(TMP, 'sandbox-'));
  var dir = mkdtempSync(join(TMP, 'defer2-'));
  var libA = writeDll(dir, 'LibA.dll', DLL_1);
  var out = join(dir, 'out.jsx');
  var r = build({ embed: libA, out: out, name: 'deferNoShared', accel: false, deferB64: true });
  var sandbox = makeSandbox(root, { env: { LOCALAPPDATA: root } });
  // NO $.global.ESB64 and no shared accel -> the deferred lane cannot decode
  runBundle(sandbox, r);
  var ESPAK = sandbox.ESPAK;
  var l = ESPAK.load(0);
  assert.strictEqual(l.ok, false, 'fails open with a clear error');
  assert.strictEqual(l.mode, 'es3');
  assert.ok(/deferred base64 lane/.test(l.error), 'clear defer error: ' + l.error);
});

run();
