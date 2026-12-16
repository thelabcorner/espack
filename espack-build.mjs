#!/usr/bin/env node
// ESPACK build tool: embeds ExternalObject DLLs as base64 inside a single
// self-extracting .jsx bundle in the "1 + n" model:
//   - n payload DLLs (--embed, repeatable; loaded by index/name at runtime)
//   - 1 shared esb64 accelerator DLL (--accel, auto-discovered by default),
//     unpacked once per system (%LOCALAPPDATA%/espack) via the JSX lane,
//     then used to decode every payload natively (b64decodeToFile).
//
//   node espack-build.mjs --embed <dll>[=<ver>] [--embed <dll2>=<ver> ...] \
//        --out <bundle.jsx> \
//        [--name <bundle-name>] [--dll-version <v>] [--cache-dir <abs>] \
//        [--accel <dll> | --no-accel] [--accel-version <v>] [--accel-dir <abs>] \
//        [--manifest-out <bundle.espack.json>] [--standalone] [--defer-b64] [--quiet]
//
// The emitted bundle is self-contained: it inlines the esb64 atob lane
// (vendor-esb64-runtime.js from the sibling esb64 repo, or
// $ESB64_RUNTIME_PATH) so nothing is loaded from disk except the DLLs the
// bundle itself materializes at runtime. Output is deterministic.
//
// --defer-b64: do NOT inline the full esb64 runtime. The loader instead
// defers to a shared canonical codec ($.global.ESB64.atob) that the host
// bundle injects before this block (single-base64 policy). Extraction fails
// open with a clear error when the shared codec is absent. Use only when the
// host guarantees esb64 presence; it removes the second full decoder from the
// bundle (D.R.Y / parse-time win).
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  cloneCapabilities,
  cloneLibraries,
  sha256Bytes,
  validateCapabilities,
  validateLibraryManifestFields
} from './espack-libraries.mjs';

var VERSION = '0.5.1';
var CHUNK_SIZE = 24576; // measured on Illustrator 30.6.0: atob decode is linear
// (~1 us/base64 char, no engine wedge through 64K passes); 24K is conservative.

var ROOT = dirname(fileURLToPath(import.meta.url));
var TEMPLATE = join(ROOT, 'src', 'loader.jsx');
var DEFAULT_RUNTIME = join(ROOT, 'vendor', 'esb64-runtime.js');
var DEFAULT_ACCEL = join(ROOT, 'vendor', 'ESB64Native.dll');
var VENDOR_PROVENANCE = JSON.parse(readFileSync(join(ROOT, 'vendor', 'esb64-provenance.json'), 'utf8'));

// ESTC packaging gate: the inlined esb64 runtime MUST pass the ExtendScript JSX
// gate (no esbuild module/descriptor helpers, no persistent polyfill preludes
// that mutate shared Adobe engine built-ins). Resolved once at load; a missing
// toolchain is a hard fail (ESTC_DISABLE_GATE=1 is an explicit opt-out only).
var runtimeEstcCheck = null;
if (process.env.ESTC_DISABLE_GATE !== '1') {
  try {
    var estcRequire = createRequire(import.meta.url);
    var estcRoot = process.env.ESTC_ROOT || join(ROOT, '..', 'extendscript-toolchain');
    runtimeEstcCheck = estcRequire(join(estcRoot, 'src', 'check-jsx.mjs')).checkJsxText;
  } catch (e) {
    console.error('[espack-build] ESTC packaging gate unavailable: ' + e.message);
    process.exit(1);
  }
}

function assertRuntimeCompatible(label, text) {
  if (!runtimeEstcCheck) return;
  var res = runtimeEstcCheck(String(text), {
    file: label,
    mode: 'conservative',
    target: 'illustrator',
    requireTarget: false,
    allowIncludes: false,
    allowJson: false,
    allowedMissingBuiltins: [],
    allowedGlobalPatches: []
  });
  if (!res.ok) {
    var detail = res.diagnostics
      .filter(function (d) { return d.severity === 'error'; })
      .map(function (d) { return '    ' + d.code + ' ' + (d.line || 0) + ':' + (d.column || 0) + ' ' + d.message; })
      .join('\n');
    throw new Error(label + ' failed the ESTC ExtendScript packaging gate:\n' + detail);
  }
}

var TOKENS = [
  '__ESPAK_VERSION__', '__BUNDLE_NAME__', '__CACHE_DIR__', '__CHUNK_SIZE__',
  '__PAYLOADS__', '__PAYLOAD_SUMMARY__',
  '__ACCEL_NAME__', '__ACCEL_VERSION__', '__ACCEL_LEN__', '__ACCEL_B64__',
  '__ACCEL_DIR__', '__ACCEL_SUMMARY__',
  '__ESB64_RUNTIME__'
];

var DEFERRED_B64_RUNTIME = [
  '/* deferred base64 lane (--defer-b64): no inlined decoder. The canonical',
  '   shared codec ($.global.ESB64.atob) injected by the host bundle is the',
  '   ONLY base64 implementation this loader uses. Fails open with a clear',
  '   error if the host did not provide it. */',
  'var __espakB64 = {',
  '  atob: function (s) { throw new Error("ESPAK: deferred base64 lane requires $.global.ESB64.atob (host must inject esb64 before this bundle)"); }',
  '};'
].join('\n');

function usage() {
  console.log('usage: node espack-build.mjs --embed <dll>[=<ver>] [--embed ...] --out <bundle.jsx> [--name <name>] [--dll-version <v>] [--cache-dir <abs>] [--accel <dll> | --no-accel] [--accel-version <v>] [--accel-dir <abs>] [--manifest-out <json>] [--standalone] [--quiet]');
}

function parseArgs(argv) {
  var out = { embeds: [], out: null, name: null, dllVersion: '1', cacheDir: undefined, accel: undefined, accelVersion: undefined, accelDir: '', manifestOut: null, standalone: false, deferB64: false, quiet: false };
  for (var i = 2; i < argv.length; i++) {
    var a = argv[i];
    if (a === '--embed') out.embeds.push(argv[++i]);
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--name') out.name = argv[++i];
    else if (a === '--dll-version') out.dllVersion = argv[++i];
    else if (a === '--cache-dir') out.cacheDir = argv[++i];
    else if (a === '--accel') out.accel = argv[++i];
    else if (a === '--no-accel') out.accel = false;
    else if (a === '--accel-version') out.accelVersion = argv[++i];
    else if (a === '--accel-dir') out.accelDir = argv[++i];
    else if (a === '--manifest-out') out.manifestOut = argv[++i];
    else if (a === '--standalone') out.standalone = true;
    else if (a === '--defer-b64') out.deferB64 = true;
    else if (a === '--quiet') out.quiet = true;
    else { console.error('espack: unknown option: ' + a); usage(); process.exit(2); }
  }
  if (!out.out) { usage(); process.exit(2); }
  return out;
}

function sanitize(name, fallback) {
  var s = String(name).replace(/[^A-Za-z0-9_.\-]/g, '_');
  return s || fallback;
}

function resolveEmbedSpec(spec, defaultVersion) {
  var path = String(spec);
  var ver = defaultVersion;
  var eq = path.lastIndexOf('=');
  if (eq > 0 && eq < path.length - 1 && path.indexOf('=', eq + 1) < 0) {
    ver = path.substring(eq + 1);
    path = path.substring(0, eq);
  }
  return { path: path, version: ver };
}

function normalizePathOption(v) {
  return v === undefined || v === null ? '' : String(v).replace(/\\/g, '/');
}

function embedPayload(spec, defaultVersion) {
  var r = resolveEmbedSpec(spec, defaultVersion);
  if (!existsSync(r.path)) throw new Error('espack: file not found: ' + r.path);
  var st = statSync(r.path);
  if (!st.isFile()) throw new Error('espack: not a file: ' + r.path);
  var bytes = readFileSync(r.path);
  var ext = extname(r.path);
  var name = sanitize(basename(r.path, ext), 'payload');
  var version = sanitize(r.version, '1');
  return {
    name: name,
    version: version,
    len: bytes.length,
    b64: bytes.toString('base64'),
    kind: ext.toLowerCase() === '.dll' ? 'dll' : 'file',
    fileName: name + '_v' + version + (ext || '.dll')
  };
}

function manifestPayload(p) {
  var out = clonePayload(p);
  if (out.kind === 'dll') delete out.kind;
  return out;
}

function manifestPayloads(payloads) {
  return payloads.map(function (p) { return manifestPayload(p); });
}

export function makeManifest(opts) {
  var libraries = cloneLibraries(opts.libraries || []);
  var capabilities = cloneCapabilities(opts.capabilities || []);
  var entries = (opts.entries || []).map(function (entry) {
    if (typeof entry === 'string') return { id: String(entry), range: '*' };
    return { id: String(entry.id), range: String(entry.range === undefined || entry.range === null ? '*' : entry.range) };
  });
  var version = libraries.length || entries.length || capabilities.length ? 2 : 1;
  var out = {
    format: 'espack-manifest',
    version: version,
    bundleName: opts.bundleName,
    cacheDir: opts.cacheDir,
    chunkSize: CHUNK_SIZE,
    accel: opts.accel ? cloneManifestAccel(opts.accel) : null,
    payloads: manifestPayloads(opts.payloads || []),
  };
  if (version === 2) {
    out.composer = { name: 'espack', version: VERSION };
    out.payloads.forEach(function (payload) {
      payload.sha256 = sha256Bytes(Buffer.from(payload.b64, 'base64'));
    });
    if (out.accel) out.accel.sha256 = sha256Bytes(Buffer.from(out.accel.b64, 'base64'));
    out.libraries = libraries;
    out.entries = entries;
    out.capabilities = capabilities;
  }
  return out;
}

function payloadKind(p) {
  if (p.kind === 'file') return 'file';
  if (p.kind === 'dll') return 'dll';
  return /\.dll$/i.test(String(p.fileName || '')) ? 'dll' : 'file';
}

function clonePayload(p) {
  return {
    name: String(p.name),
    version: String(p.version),
    len: Number(p.len),
    b64: String(p.b64),
    fileName: String(p.fileName || (p.name + '_v' + p.version + '.dll')),
    kind: payloadKind(p)
  };
}

function clonePayloads(payloads) {
  return payloads.map(function (p) { return clonePayload(p); });
}

function cloneAccel(a) {
  return {
    name: String(a.name),
    version: String(a.version),
    len: Number(a.len),
    b64: String(a.b64),
    fileName: String(a.fileName || (a.name + '_v' + a.version + '.dll')),
    dir: normalizePathOption(a.dir)
  };
}

function cloneManifestAccel(a) {
  return {
    name: String(a.name),
    version: String(a.version),
    len: Number(a.len),
    b64: String(a.b64),
    fileName: String(a.fileName || (a.name + '_v' + a.version + '.dll'))
  };
}

export function writeManifest(path, manifest) {
  var outDir = dirname(path);
  if (outDir) mkdirSync(outDir, { recursive: true });
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

export function readManifest(path) {
  var raw = readFileSync(path, 'utf8');
  var m;
  try { m = JSON.parse(raw); } catch (e) { throw new Error('espack: invalid manifest JSON: ' + path + ': ' + e.message); }
  validateManifest(m, path);
  return m;
}

export function validateManifest(m, label) {
  if (!m || typeof m !== 'object') throw new Error('espack: manifest is not an object: ' + label);
  if (m.format !== 'espack-manifest') throw new Error('espack: unsupported manifest format in ' + label + ': ' + String(m.format));
  if (m.version !== 1 && m.version !== 2) throw new Error('espack: unsupported manifest version in ' + label + ': ' + String(m.version));
  if (m.bundleName === undefined || m.bundleName === null || m.bundleName === '') throw new Error('espack: manifest missing bundleName: ' + label);
  if (m.cacheDir === undefined || m.cacheDir === null) throw new Error('espack: manifest missing cacheDir: ' + label);
  if (m.chunkSize !== CHUNK_SIZE) throw new Error('espack: unsupported manifest chunkSize in ' + label + ': ' + String(m.chunkSize));
  if (!Array.isArray(m.payloads)) throw new Error('espack: manifest payloads must be an array: ' + label);
  m.payloads.forEach(function (p, i) {
    if (!p || typeof p !== 'object') throw new Error('espack: invalid payload #' + i + ' in ' + label);
    ['name', 'version', 'len', 'b64', 'fileName'].forEach(function (k) {
      if (p[k] === undefined || p[k] === null || p[k] === '') throw new Error('espack: payload #' + i + ' missing ' + k + ' in ' + label);
    });
  });
  if (m.accel) {
    ['name', 'version', 'len', 'b64', 'fileName'].forEach(function (k) {
      if (m.accel[k] === undefined || m.accel[k] === null || m.accel[k] === '') throw new Error('espack: accel missing ' + k + ' in ' + label);
    });
  }
  if (m.version === 2) {
    if (!m.composer || m.composer.name !== 'espack' || !m.composer.version) {
      throw new Error('espack: manifest v2 missing composer provenance: ' + label);
    }
    m.payloads.forEach(function (p, i) {
      if (!/^[0-9a-f]{64}$/.test(String(p.sha256 || ''))) {
        throw new Error('espack: payload #' + i + ' missing/invalid sha256 in ' + label);
      }
      var actual = sha256Bytes(Buffer.from(String(p.b64), 'base64'));
      if (actual !== p.sha256) throw new Error('espack: payload #' + i + ' sha256 mismatch in ' + label);
    });
    if (m.accel) {
      if (!/^[0-9a-f]{64}$/.test(String(m.accel.sha256 || ''))) {
        throw new Error('espack: accel missing/invalid sha256 in ' + label);
      }
      var accelActual = sha256Bytes(Buffer.from(String(m.accel.b64), 'base64'));
      if (accelActual !== m.accel.sha256) throw new Error('espack: accel sha256 mismatch in ' + label);
    }
    validateLibraryManifestFields(m, label);
    validateCapabilities(m.capabilities, label);
    var manifestCapabilities = cloneCapabilities(m.capabilities || []);
    var providers = Object.create(null);
    m.libraries.forEach(function (lib) { providers[lib.id] = true; });
    var payloadNames = Object.create(null);
    m.payloads.forEach(function (p) { payloadNames[p.name] = true; });
    manifestCapabilities.forEach(function (cap) {
      if (!providers[cap.provider]) {
        throw new Error('espack: capability ' + cap.id + ' provider is not present in libraries: ' + cap.provider);
      }
      for (var ci = 0; ci < cap.payloads.length; ci++) {
        if (!payloadNames[cap.payloads[ci]]) {
          throw new Error('espack: capability ' + cap.id + ' references missing payload ' + cap.payloads[ci]);
        }
      }
      if (cap.accel && (!m.accel || m.accel.name !== cap.accel)) {
        throw new Error('espack: capability ' + cap.id + ' references missing accelerator ' + cap.accel);
      }
    });
  }
}

function payloadsLiteral(payloads) {
  return '[' +
    payloads.map(function (p) {
      var kindPart = p.kind === 'file' ? ', kind: "file"' : '';
      return '{ name: ' + JSON.stringify(p.name) + ', version: ' + JSON.stringify(p.version) +
        ', len: ' + p.len + ', b64: ' + JSON.stringify(p.b64) + ', fileName: ' + JSON.stringify(p.fileName) + kindPart + ' }';
    }).join(', ') +
    ']';
}

export function renderBundle(opts) {
  var runtimePath = opts.runtimePath || process.env.ESB64_RUNTIME_PATH || DEFAULT_RUNTIME;
  if (!opts.deferB64 && !existsSync(runtimePath)) {
    throw new Error('espack: esb64 runtime not found at ' + runtimePath + ' (build esb64 first or set ESB64_RUNTIME_PATH)');
  }

  var template = readFileSync(TEMPLATE, 'utf8');
  var runtime = null;
  if (!opts.deferB64) {
    runtime = readFileSync(runtimePath, 'utf8');
    if (runtimePath === DEFAULT_RUNTIME && sha256Bytes(readFileSync(runtimePath)) !== VENDOR_PROVENANCE.runtimeSHA256) throw new Error('espack: vendored runtime identity mismatch');
    // Fail closed: never inline an Illustrator-incompatible esbuild runtime.
    assertRuntimeCompatible('inlined esb64 runtime (' + runtimePath + ')', runtime);
  }
  var payloads = clonePayloads(opts.payloads || []);
  var accel = opts.accel ? cloneAccel(opts.accel) : null;

  // the inlined atob/btoa lane: wrap the vetted esb64 runtime in a local scope
  // and surface the ESB64 exports object as __espakB64 (its internal `var
  // ESB64` becomes function-local; the runtime's own gap-fill footer is inert
  // inside this scope and does not leak). --defer-b64 omits the inlined lane
  // entirely (single-base64 policy: the loader uses the host's $.global.ESB64).
  var runtimeWrapper = opts.deferB64
    ? DEFERRED_B64_RUNTIME
    : [
      'var __espakB64 = (function () {',
      'var __espakG = null; try { if (typeof $ !== "undefined" && $.global) __espakG = $.global; } catch (e) {}',
      'if (!__espakG) __espakG = (function () { return this; })();',
      'var __espakNames = ["ESB64", "atob", "btoa"], __espakSaved = [], __espakI;',
      'for (__espakI = 0; __espakI < __espakNames.length; __espakI++) __espakSaved[__espakI] = [Object.prototype.hasOwnProperty.call(__espakG, __espakNames[__espakI]), __espakG[__espakNames[__espakI]]];',
      'try {', runtime, 'return ESB64;',
      '} finally { for (__espakI = 0; __espakI < __espakNames.length; __espakI++) { if (__espakSaved[__espakI][0]) __espakG[__espakNames[__espakI]] = __espakSaved[__espakI][1]; else try { delete __espakG[__espakNames[__espakI]]; } catch (e) { __espakG[__espakNames[__espakI]] = void 0; } } }',
      '}());'
    ].join('\n');

  var payloadSummary = payloads.length
    ? payloads.map(function (p) { return p.fileName + ' (' + p.len + ' B)'; }).join(', ')
    : '(none)';
  var accelSummary = accel ? accel.name + '_v' + accel.version + '.dll (' + accel.len + ' B, shared)' : '(none)';

  var out = template;
  var replacements = {
    __ESPAK_VERSION__: VERSION,
    __BUNDLE_NAME__: opts.bundleName,
    __CACHE_DIR__: opts.cacheDir,
    __CHUNK_SIZE__: String(CHUNK_SIZE),
    __PAYLOADS__: payloadsLiteral(payloads),
    __PAYLOAD_SUMMARY__: payloadSummary,
    __ACCEL_NAME__: accel ? accel.name : '',
    __ACCEL_VERSION__: accel ? accel.version : '1',
    __ACCEL_LEN__: accel ? String(accel.len) : '0',
    __ACCEL_B64__: accel ? accel.b64 : '',
    __ACCEL_DIR__: accel ? accel.dir : '',
    __ACCEL_SUMMARY__: accelSummary,
    __ESB64_RUNTIME__: runtimeWrapper
  };
  TOKENS.forEach(function (tok) {
    out = out.split(tok).join(replacements[tok]);
  });

  // token hygiene: no replacement token may remain (the runtime's own
  // __-prefixed identifiers are fine; only exact token names are checked).
  var leftover = [];
  TOKENS.forEach(function (tok) {
    if (out.indexOf(tok) >= 0) leftover.push(tok);
  });
  if (leftover.length) throw new Error('espack: unreplaced tokens: ' + leftover.join(', '));

  if (opts.standalone) {
    out = '#target illustrator\n' + out;
  }

  return out;
}

export function build(options) {
  var opts = options || {};
  if (!opts.out) throw new Error('espack: --out is required');
  var embedList = [].concat(opts.embed || []);
  if (opts.embeds) embedList = embedList.concat(opts.embeds);
  if (embedList.length === 0 && (opts.accel === undefined || opts.accel === false)) {
    throw new Error('espack: nothing to embed (--embed <dll> or --accel <dll> required)');
  }

  var outName = basename(opts.out, extname(opts.out));
  var bundleName = sanitize(opts.name || outName, outName);
  var cacheDir = normalizePathOption(opts.cacheDir);

  var payloads = [];
  for (var i = 0; i < embedList.length; i++) {
    payloads.push(embedPayload(embedList[i], opts.dllVersion || '1'));
  }

  // Shared accelerator: explicit --accel, auto-discovered sibling, or none.
  var accel = null;
  var accelPath = opts.accel;
  if (accelPath === undefined) {
    var discovered = process.env.ESB64_ACCEL_PATH || DEFAULT_ACCEL;
    if (existsSync(discovered)) accelPath = discovered;
  }
  if (accelPath !== undefined && accelPath !== false) {
    var spec = resolveEmbedSpec(accelPath, opts.accelVersion || (String(accelPath) === DEFAULT_ACCEL ? VENDOR_PROVENANCE.acceleratorVersion : '1'));
    if (!existsSync(spec.path)) throw new Error('espack: accelerator DLL not found: ' + spec.path);
    var st = statSync(spec.path);
    if (!st.isFile()) throw new Error('espack: not a file: ' + spec.path);
    var bytes = readFileSync(spec.path);
    if (spec.path === DEFAULT_ACCEL && sha256Bytes(bytes) !== VENDOR_PROVENANCE.dllSHA256) throw new Error('espack: vendored accelerator identity mismatch');
    if (sha256Bytes(bytes) === VENDOR_PROVENANCE.dllSHA256) {
      if (opts.accelVersion === undefined && String(accelPath) === spec.path) spec.version = VENDOR_PROVENANCE.acceleratorVersion;
      if (String(spec.version) !== VENDOR_PROVENANCE.acceleratorVersion) throw new Error('espack: released accelerator bytes require version ' + VENDOR_PROVENANCE.acceleratorVersion);
    }
    accel = {
      name: sanitize(basename(spec.path, extname(spec.path)), 'ESB64Native'),
      version: sanitize(spec.version, '1'),
      len: bytes.length,
      b64: bytes.toString('base64'),
      fileName: sanitize(basename(spec.path, extname(spec.path)), 'ESB64Native') + '_v' + sanitize(spec.version, '1') + '.dll',
      dir: normalizePathOption(opts.accelDir)
    };
  }

  var out = renderBundle({ bundleName: bundleName, cacheDir: cacheDir, payloads: payloads, accel: accel, standalone: opts.standalone, deferB64: !!opts.deferB64 });

  var outDir = dirname(opts.out);
  if (outDir) mkdirSync(outDir, { recursive: true });
  writeFileSync(opts.out, out, 'utf8');

  var manifest = makeManifest({ bundleName: bundleName, cacheDir: cacheDir, payloads: payloads, accel: accel, standalone: opts.standalone });
  if (opts.manifestOut) writeManifest(opts.manifestOut, manifest);

  return {
    outPath: opts.out,
    bundleName: bundleName,
    cacheDir: cacheDir,
    payloads: payloads,
    accel: accel,
    manifest: manifest,
    manifestPath: opts.manifestOut || null,
    text: out
  };
}

function main() {
  var args = parseArgs(process.argv);
  try {
    var r = build({
      embeds: args.embeds,
      out: args.out,
      name: args.name,
      dllVersion: args.dllVersion,
      cacheDir: args.cacheDir,
      accel: args.accel,
      accelVersion: args.accelVersion,
      accelDir: args.accelDir,
      manifestOut: args.manifestOut,
      standalone: args.standalone,
      deferB64: args.deferB64
    });
    if (!args.quiet) {
      console.log('[espack-build] payloads: ' + r.payloads.map(function (p) { return p.fileName + ' (' + p.len + ' B)'; }).join(', ') +
        (r.accel ? '  accel: ' + r.accel.fileName + ' (' + r.accel.len + ' B, shared)' : '  accel: none'));
      console.log('[espack-build] -> ' + r.outPath + ' (' + r.text.length + ' bytes)  bundle=' + r.bundleName +
        (r.cacheDir ? ' cache=' + r.cacheDir : ' cache=%LOCALAPPDATA%/' + r.bundleName) +
        ' chunk=' + CHUNK_SIZE + (args.standalone ? ' standalone' : ''));
      if (r.manifestPath) console.log('[espack-build] manifest -> ' + r.manifestPath);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
