# QCrows — SysDeck Conformance

SysDeck is a **consumer + verifier** of the QCrows VM container image
format (archive `format_version` 0.2.0; master spec doc 0.2.2-draft).
The **master implementation** is the cockpit-kata toolchain
(`qcrows-pack` / `qcrows-verify` / `qcrows-inspect` /
`qcrows-export` / `qcrows-initrd-regen`, at the root of the
`cockpit-kata` repo). The reference cross-project doc suite lives in
the AI-LSC repository:

```
ai-lsc/docs/qcrows/
├── qcrows-spec.md          # the archive format (normative)
├── qcrows-manifest.md      # actor / path / state / test inventory
├── DESIGN-activation.md    # sysvinit-style symlink lifecycle
├── README.md               # index
├── QUICKSTART.md           # export → promote → verify → retire
└── BLOG.md
```

This file records **SysDeck's side of the contract** so the
conformance posture is auditable from this repo alone. Where anything
here disagrees with `qcrows-spec.md`, the spec wins and this file is
a bug.

## What SysDeck implements

| Spec section | SysDeck surface |
|---|---|
| §2 archive container (PAX/GNU, `./` prefixes, `.qcrows`/`.qcrows.gz`/legacy tgz) | `cmd_qcrows_list` — extension filter + in-memory `tarfile r:*` |
| §4 `metadata.toml` | `_qcrows_parse_toml` — section-aware minimal TOML (dotted + quoted sections, strings/bools/ints/arrays, comment stripping) |
| §5 `menu.toml` | label + category surfaced in list records and the panel |
| §6 `hashes.sha256` | `cmd_qcrows_verify` — full sha256 walk, streamed in 1 MiB chunks |
| §7 kernel magic + Kata options | `_qcrows_kernel_magic_ok` (bzImage `HdrS` @0x202 / ELF, on bytes); option shortfall = **warning** (master exit-code semantics) |
| §7 kernel magic | byte-level classification — `HdrS` @0x202 (bzImage) / `\x7fELF`, no `file(1)` subprocess. **Uniform post-sync:** the master `qcrows-verify` adopted the same byte-magic check (previously `file \| grep`, which rejected minimal kernels carrying the spec's own magic). |
| §12 verification profile | `cmd_qcrows_verify` — required files, rootfs, kernel, config, format_version **gate** (unparseable / >0.2.x FAIL, <0.2.0 legacy WARN), hash walk = hard fails; initrd / Kata opts / kernel >100 MiB / dangerous boot params (`module.sig_enforce=0|nokaslr|nopti|nosmap|nosmep`) / hypervisors-not-declared = warnings — check-for-check against the master `qcrows-verify` |
| §12 safety posture | in-memory only; 1 MiB parsed-text cap; 10,000-member cap; filename allowlist `^[A-Za-z0-9._-]{1,64}$`; realpath containment; output sanitization |
| §14 activation | `QCROWS_DIR = /usr/share/qcrows` + `QCROWS_SOURCE_DIRS` sanctioned pools; `linked`/`source` fields; broken-link surfacing |

## Verification commands

```bash
python3 /usr/lib/sysdeck/bridge/kata.py qcrows-list
python3 /usr/lib/sysdeck/bridge/kata.py qcrows-inspect <filename>
python3 /usr/lib/sysdeck/bridge/kata.py qcrows-verify  <filename>
```

## Conformance tests

* `tests/test_bridge_parsers.py::TestQcrowsFormatBridge` — the
  archive format (14 tests), built on a synthetic spec-conformant
  archive generator (`_build_qcrows`), including a tampered-payload
  case whose hashes were computed **before** the byte-flip, the
  master's two warn-only checks (dangerous boot params, oversized
  kernel), and the version gate (0.3.0 rejected, 0.1.0 legacy-warn).
* `tests/test_bridge_parsers.py::TestQcrowsActivationBridge` — the
  symlink activation model (5 tests): listing follows links with
  `source`, inspect/verify resolve through them, escapes outside the
  sanctioned pools are rejected, broken links surface, plain
  production files stay unlinked entries.

Cross-producer validation history: the bridge is exercised against
real images from **both** producers (AI-LSC stack export +
cockpit-kata `qcrows-pack`) — identical parse and verify outcomes
as of v0.4.6.

**Master-vs-mirror cross-run (2026-09-30 sync pass, against the
actual `cockpit-kata/qcrows-verify`):** identical verdicts on every
fixture — tampered payload fails **exactly** the SHA-256 check in
both; dangerous boot params and missing initrd warn in both; the
synthetic bzImage passes the kernel check in both (the master
adopted byte-magic classification, closing the previous
`file(1)`-based divergence). The one deliberate mechanism difference
that remains: the master extracts to a temp dir (bash), the mirror
verifies in memory with tar-bomb caps — same verdicts, different
posture.
