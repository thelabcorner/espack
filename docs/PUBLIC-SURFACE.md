# ESPACK Developer Contract

ESPACK packs one shared ESB64 accelerator and any number of payload DLLs or arbitrary files into a single self-extracting .jsx that materializes the binaries on disk at runtime and loads them via ExternalObject.

## Non-goals
- In-memory DLL loading (ExternalObject requires a file path).
- Remote fetching.
- macOS support.
- Minification or obfuscation (perform those steps after merge).
- Nested loaders or accelerators in composed distributions.

## Version and License
Version 0.5.1 (espack-build.mjs). License GPL-3.0-or-later (LICENSE).

## Commands
- `npm install` (dev dependencies only)
- `npm run vendor-sync` (refresh vendor/esb64-runtime.js and ESB64Native.dll from sibling)
- `npm test` (Node unit tests for packer, merge, libraries, and vendor guard)
- `npm run e2e` (live Illustrator checks via COM tool)
- `node espack-build.mjs [flags]` (build a bundle)
- `node espack-merge.mjs [flags]` (merge manifests into one bundle with optional library composition)

## CLI Flags (espack-build.mjs)
--embed <path>[=<version>] (repeatable; defaults version 1; kind=file if extension != .dll)
--out <bundle.jsx> (required)
--name <bundle-name> (cache directory segment)
--dll-version <v>
--cache-dir <path>
--accel <dll> | --no-accel
--accel-version <v> (vendored ESB64 v3 identity is inferred; conflicting explicit identity rejected)
--accel-dir <path>
--manifest-out <json>
--standalone (adds #target illustrator)
--defer-b64 (use host $.global.ESB64.atob; omits inlined runtime)
--quiet

espack-merge.mjs uses --merge <json...> --out <jsx> with the same optional flags.

## Manifest Format
{
  "format": "espack-manifest",
  "version": 1 | 2,
  "bundleName": string,
  "cacheDir": string,
  "chunkSize": 24576,
  "accel": {name, version, len, b64, fileName, sha256?} | null,
  "payloads": [{name, version, len, b64, fileName, kind?: "file"|"dll", sha256?}, ...],
  "composer"?: {name: "espack", version: "0.5.0"},
  "libraries"?: [...],
  "entries"?: [{id, range}, ...],
  "capabilities"?: [...]
}

Version 2 is emitted when libraries, entries, or capabilities are present. Payloads and accel in v2 include SHA-256 of decoded bytes. Library composition adds activation contract, requires/optionalRequires, provenance.

## Loader Public API
ESPAK.version
ESPAK.config (bundleName, cacheDir, chunkSize, accel, payloads)
ESPAK.mode() → "es3" | "native"
ESPAK.lastError()
ESPAK.accelReady()
ESPAK.extract(i|name) → {ok, lane?: "native"|"jsx"|"skip", path, error?}
ESPAK.load(i|name) → {ok, mode, lib, path, error?} (rejects kind=file)
ESPAK.attach({es3, buildNative, onMode?}, i?) → {ok, mode, lib, impl, path, error?}
ESPAK.isExtracted(i|name)
ESPAK.payloadPath(i|name)
ESPAK.cacheDir()
ESPAK.accelExtractMs(), .nativeExtractMs(), .extractMs(), .loadMs()

When merged with composition runtime (espack-merge.mjs):
ESPAK.supportsLibraryComposition
ESPAK.prepareLibrary(spec)
ESPAK.activateLibrary(spec)
ESPAK.libraryInfo(id)
ESPAK.libraryList()
ESPAK.libraries

## Bundle / On-disk Format
- Single .jsx containing loader IIFE + optional composition runtime + library sources.
- Deterministic (no timestamps).
- Payloads materialize to %LOCALAPPDATA%/<bundleName>/<name>_v<version>.(dll|ext).
- Shared accelerator to %LOCALAPPDATA%/espack/ESB64Native_v2.dll (version fixed at 2 for discovery).
- Versioned names; older versions GC'd best-effort after successful newer extraction (never while locked by host).
- Arbitrary files (kind=file) use original extension and are never passed to ExternalObject.

## Errors
All errors surfaced via ESPAK.lastError() or thrown strings beginning with "ESPAK:" or "espack:". Common:
- "ESPAK: unknown payload ..."
- "ESPAK: payload ... is kind=file (use extract/payloadPath)"
- "ESPAK: cannot create cache dir ..."
- "ESPAK: base64 decode failed ..."
- "ESPAK: ExternalObject load failed ..."
- Composition: "ESPAK: library activation missing ...", contract failures, "required library cycle", "optional-cycle-dropped" diagnostic.

No numeric error codes. Process exit codes: 1 (failure/ESTC gate), 2 (usage/unknown option).

## Hard Limits
- Decode chunk: exactly 24576 base64 characters per JSX pass.
- SHA-256: 64 lowercase hex characters.
- Library ID: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
- Global name: /^[A-Za-z_$][A-Za-z0-9_$]*$/
- Semver: exactly x.y.z (no prereleases).
- Manifest version: 1 or 2 only.
- Node: >=18.
- Cache fallback order: LOCALAPPDATA → temp → C:/Users/Public/espack.