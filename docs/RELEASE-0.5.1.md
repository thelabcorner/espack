# ESPACK v0.5.1 — ESB64 1.4.0 compatibility

Updates the vendored ESB64 runtime and v3 accelerator to exact published release bytes. Preserves the v2 cache, isolates the inline decoder from the installed ESB64 facade, and rejects mislabeling of known release bytes. The default packer selects v3 automatically; manifests retain strict accelerator identity conflict checks.

Qualification: 49 packer/loader tests, 6 merge tests, 16 library resolver tests, vendor drift/ESTC gate and ESB64 1.4.0 + ESON 1.4.0 consumer composition passed. The included demonstration composes those two libraries; repeated evaluation in Illustrator 31.0.1 passed native attachment, codec, fresh parse and dedup checks. Verified v2/v3 cache coexistence and exact v3 SHA-256. Other downstream manifests require recomposition and independent qualification.
