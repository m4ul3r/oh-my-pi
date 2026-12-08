# PLAN: Binary Ninja backend for `dsm` and `read` binary views

## Goal

Add a third disassembler backend, `binja`, that is functionally equivalent to the existing `ida` and
`ghidra` backends and drives a local Binary Ninja install headless (this host: `/opt/binaryninja`,
6.1.10984-dev).

All paths below are relative to `packages/coding-agent/` unless they start with `/`.

Status: reviewed by two independent model reviewers; their verified findings are folded in. All
decisions in section 6 are settled.

## Test plan for the rebased backend

Test the two surfaces people use: `read` for one-off views, and eval's `dsm` for a retained
database. A successful `import binaryninja`, or a successful run of the separate `bn` CLI, does
not exercise either path. Run from the source checkout, not an older installed `omp`.

On a fresh checkout, run `bun install --frozen-lockfile` at the repo root and stage the matching
host `pi_natives` addon (CI uses a build artifact or the platform npm package; local build:
`bun run build:native`). The install alone doesn't supply the source tree's native IPC binding.

1. **Every PR: license-free contracts.** From `packages/coding-agent`, run:

   ```bash
   bun test test/tools/binja-{install,runtime,worker-transport}.test.ts \
     test/tools/disasm-{binary,routing}.test.ts test/eval/dsm-prelude.test.ts \
     test/daemon/disasm-module.test.ts
   ```

   Use the repo-supported Bun (at least 1.4.4) and Python 3. Keep the existing coverage for install
   discovery/refusal, metadata vs. analysis routing, transport cancellation, and reference ownership.
   The transport uses a stub SDK; the daemon suite uses a fake worker. Neither proves BN analyzed a file.

2. **Licensed Linux runner: real worker.** Run `bun test test/tools/binja-worker.test.ts` as a
   non-root user with a headless-capable install, `python3`, an ELF `/bin/true`, `cc`, and
   `aarch64-linux-gnu-gcc`. Make a missing prerequisite or a skipped case fail **this lane**, not
   license-free CI. The existing fixtures distinguish calls from data references, exercise ambiguous
   names and PLT/import slots, check sectionless/unsupported ELF, and verify cold AArch64 disassembly.
   Keep these assertions at the worker; don't duplicate them through every frontend.

3. **Licensed public-path round trip.** From `packages/coding-agent`, run
   `OMP_TEST_BINJA_ROUNDTRIP=1 bun test test/tools/binja-roundtrip.test.ts`. The test compiles a
   small ELF with `cc`, uses a private daemon and store, and checks metadata-only `read`, the
   overview hash and a known call edge. A Python eval owner attaches to the JS owner's portable
   handle, renames the caller, and closes. JS reads the change, saves, rejects the released handle,
   and verifies the name at the same address in a cold `.bndb`. The input must stay byte-identical.
   To include real samples, set `OMP_BINJA_ROUNDTRIP_CASES` to a JSON array such as
   `[{"path":"/path/to/fixdep","caller":"main","callee":"read_file"}]`. Use thin binaries with a
   known direct call; the test copies each into its own workspace and never executes it. No mount
   or license is required for default CI; an opted-in run fails on missing prerequisites.

4. **Licensed recovery and analysis.** From `packages/coding-agent`, run:

   ```bash
   OMP_TEST_BINJA_ROUNDTRIP=1 bun test test/tools/binja-{interrupt,open-recovery,analysis,lifecycle}.test.ts
   ```

   The interrupt cases distinguish a queued edit, cancellation after a visible edit, and forced
   worker termination after the grace period. They check which values survive in memory and on disk.
   The open cases distinguish preflight from worker refusals and retry identical bytes at the same
   path after the failed unit exits (it keeps its original error for 10 seconds for other waiters).
   The analysis and lifecycle cases check public views, helpers, annotations, autosave, eviction,
   idle-close, daemon re-adoption and an orderly `omp ps stop`. Faults target only private processes.

5. **Cross-format fixtures.** `OMP_TEST_BINJA_FORMATS=1 bun test test/tools/binja-{formats,macho-imports}.test.ts`
   checks universal Mach-O slices, call-stub vs. pointer-slot navigation in a linked bundle, and
   qualified PE imports with the same name in two DLLs. On Linux this needs `clang`, `llvm-lipo`
   (or `llvm-lipo-18`), `ld64.lld` (or `ld64.lld-16`; override with `LD64_LLD`), and
   `x86_64-w64-mingw32-gcc`. Reading these formats does not qualify native macOS or Windows
   installation, licensing or lifecycle; run those separately on licensed hosts.
   On BN 6.1.10984-dev, the native loader did not expose the first symbol of an `MH_OBJECT` when its
   section-relative value was zero, even in a thin file. The slice markers use nonzero offsets.

Keep the larger `/mnt/moi3` corpus optional and read-only, outside CI. Use a fresh managed store
for cold opens and reduce discrepancies to small redistributable fixtures. The symlink identity,
stale-store reuse, and `make_function` boundary cases in `OMP_ISSUES.md` are questions to settle,
not current behavior to freeze. Record Bun/Python/BN versions and pass/fail/skip counts per lane;
don't count a skipped licensed suite as a pass or snapshot exact decompiler prose.

## Implementation status

Steps 1 to 8 are implemented and uncommitted. `src/ida/worker.py` is the one worker still on its own
copy of the protocol loop: no IDA install exists on this host to exercise the move.

Verified on this host, with bun 1.4.4 (the system bun 1.4.2 has no `bun check`):

- `bun run check` passes in `packages/coding-agent` and `packages/tui`.
- 177 tests pass across the nine disassembler test files, including the real-worker contract check
  `test/tools/binja-worker.test.ts`.
- Section 5 passes end to end through client, daemon, supervisor and worker: all 14 scripted steps,
  the `read` views through the source CLI, and `@<arch>` on a two-slice Mach-O built with clang.
  Item 16 (creation failure) is covered at worker level by the contract check only.
- Step 8: the Ghidra worker runs on the shared transport with no transport change. Its view text
  for `/bin/true` is identical before and after, and it passes the 10 backend-neutral steps of the
  same harness, as the unmigrated worker did. An interrupted Ghidra request now answers about half
  a second sooner, since the old loop spun for 0.5 s to absorb a late interrupt.

Where the implementation differs from the design below:

- **Transport signals.** The transport owns the SIGINT handler instead of masking the signal around
  writes. Masking in the main thread defers nothing once another thread exists, which is what the
  IDA and Ghidra workers rely on today. An interrupt is raised only while a handler runs, at most
  once per request.
- **`imports`.** `BNEXTERNALNAMESPACE` also counts as "no module", and an `ExternalSymbol` copy is
  dropped when the name is already listed; otherwise every import appears twice. The view prints
  the bare name when the module is empty.
- **`func`.** Prefers a function starting at the address over the first containing one.
- **`set_type`.** Waits for analysis after applying, so the returned type is the applied one.
- **Licence refusal.** The runtime probe stops at the first interpreter that hits a licence
  refusal, since the licence belongs to the install, not the interpreter.
- **Ownership side effects.** A SQLite file named `.i64` or `.idb` now shows IDA metadata instead
  of a table listing, and ids of in-place databases reached through a symlink change, because
  identity follows the real path.

Not verified: Windows and macOS, a PE with one import name in two modules, and behaviour with
Binary Ninja plugins enabled.

## 1. What "equivalent" means: the contract IDA and Ghidra both meet

Everything above the worker socket is backend-neutral. A backend supplies three things: a descriptor
entry (`src/disasm/backend.ts`), a runtime resolver (which Python and environment to spawn), and one
`worker.py`.

### 1.1 User surface (shared code, unchanged)

- `read <binary>:<view>` with views `overview`, `<func|0xaddr>` (pseudocode), `<func>:asm`, `imports`,
  `exports`, `strings`, `xrefs:<func|0xaddr>`, and `@<arch>` slice selection for universal Mach-O.
- Eval `dsm` namespace (JS and Python): `dsm.open/list/get`, and on a database `view`, `exec`,
  `rename`, `comment`, `setType`, `makeFunction`, `save`, `close`, `handle`.

### 1.2 Worker RPC both workers implement

NDJSON over a Unix socket (loopback TCP plus port file on Windows), first line `{"token": …}`.
Request `{"id","method","params"}`; response `{"id","ok":true,"result","dirty"}` or
`{"id","ok":false,"error":{"type","message"}}`.

| Method | Params | Result |
|---|---|---|
| `open` | `path`, `new`, `binary`, `project` | `{idb, module, format, arch, bitness}` |
| `status` | none | `{open:false}` or `{open:true, …open info}` |
| `view` | `kind`, `target?` | `{text}` |
| `exec` | `code` | `{output, value, error}` (last expression's `repr`) |
| `rename` | `target`, `name` | `{ea, old, new}` |
| `comment` | `target`, `text`, `repeatable?` | `{ea}` |
| `set_type` | `target`, `decl` | `{ea, type}` |
| `make_function` | `target` | `{ea, name}` |
| `save` | none | `{idb}` |
| `close` | `save` | `{closed, saved}`, then the process exits |

An exception or interrupt inside `exec` code is a successful response carrying `error`, not an RPC
failure.

### 1.3 Helpers both preload into the `exec` namespace

Target-taking helpers accept a name, a `0x` string or an int address, and try `_name` when `name`
is unknown: `resolve`, `func`, `pseudocode`, `asm`, `xrefs_to`, `xrefs_from`, `callers`, `callees`,
`hexdump`, `read_bytes`, `rename`, `comment`, `set_type`, `make_function`. `name_of(ea)` takes an
int address. `functions`, `strings` and `imports` take an optional case-insensitive regex. Each
worker adds a `help_<backend>()` listing.

Shared text conventions: pseudocode starts with `// name @ 0xstart-0xend` and falls back to
disassembly with a `// … showing disassembly` line; asm lines are `0x<addr>  <text>`; tabs expand to 4.

### 1.4 Worker behaviours both implement

- Bind the listener before the slow engine import so the daemon can connect at once.
- One database per process; requests run one at a time on the main thread.
- A connection drop does not close the database; a new authenticated connection replaces the old.
- SIGTERM sets a flag: save and exit at the next request boundary.
- No daemon connection for 600 s: save and exit.
- An interrupt ends the running request with an error and leaves the database usable.
- Successful responses report `dirty`. IDA omits it on `close`; the supervisor treats a missing
  value as unchanged.

### 1.5 Provided free by shared code once the descriptor exists

Content-addressed store and staging (`src/disasm/store.ts`), thin-slice extraction for universal
Mach-O, file lock, daemon unit and `omp ps` row, serialized queue, 10 s idle autosave, 5 s interrupt
grace then kill, re-adoption across daemon restarts, `maxOpen` and idle-close, refcounted portable
handles, 120 s open wait with background analysis.

### 1.6 Where IDA and Ghidra differ, and the choice for `binja`

| Aspect | IDA | Ghidra | `binja` |
|---|---|---|---|
| Install | Discovered only | Discovered or auto-downloaded | Discovered only (licensed product) |
| Python | Existing interpreter with `ida_domain` | Managed venv | Any Python 3 plus `PYTHONPATH` |
| Open existing database in place | `.i64`/`.idb` | No | `.bndb` |
| Failed `exec` | Changes stay | Rolled back | Undo-recorded changes rolled back |
| Interrupt | SIGINT | Frame plus monitor cancel | SIGINT, with interruptible waits |
| Dirty tracking | Event hooks | `isChanged()` | `file.modified or file.analysis_changed` |
| `set_type` | Any C declaration | Prototype at function entry, type expression elsewhere | Same as Ghidra |
| Repeatable comments | Yes | Yes | No equivalent; flag accepted and ignored |

## 2. Facts observed on this host

Probed with system Python 3.12.3, `PYTHONPATH=/opt/binaryninja/python`,
`BN_DISABLE_USER_PLUGINS=1`, `BN_DISABLE_REPOSITORY_PLUGINS=1`. Behaviour with plugins enabled was
not tested.

**Runtime and licence**

- `import binaryninja` needs no install step; `core_ui_enabled()` is false.
- `binaryninja.BinaryView.new(b"\x00")` succeeds in 1.8 s wall and is a usable licence probe.
- Three headless processes ran at once on the count-1 licence.
- `~/.binaryninja/lastrun` contains `/opt/binaryninja`. Headless runs did not update it: its
  timestamp is still 2026-09-11.

**Signals and analysis**

- SIGINT stays on Python's default handler after import, load and Pseudo-C generation, so IDA's
  re-arming is not needed. SIGTERM is at its default.
- A native wait cannot be interrupted: SIGINT during `bv.update_analysis_and_wait()` raised
  `KeyboardInterrupt` only after the native call returned.
- `bv.abort_analysis()` is destructive: `/usr/bin/bash` was left with 2248 of 2748 functions and
  2001 without HLIL, and `update_analysis_and_wait()` and `reanalyze()` did not recover it.
- Async analysis with a Python-level wait is interruptible: `KeyboardInterrupt` arrived at once,
  analysis kept running, and it finished with the full function count.
- An `AnalysisCompletionEvent` registered before `bv.update_analysis()` fires even when the view is
  already idle; registered alone it does not.
- A second wait joins a running analysis: an event registered while an earlier, abandoned analysis
  was still running fired when it finished, with all 2748 functions.
- Default analysis took about 36 s for `/usr/bin/bash` and 68 s for `/usr/bin/gawk`.
  `analysis.limits.maxFunctionAnalysisTime` is 20000 ms.

**Databases**

- A `.bndb` is a SQLite file: it starts with `SQLite format 3`.
- `bv.create_database(path)` rebinds the view to the new file and returns false for an unwritable
  path. `bv.save_auto_snapshot()` saves.
- A database created under another name, closed, renamed to `.bndb` and reloaded opens in 0.02 s
  with `file.has_database` true and all functions.
- `binaryninja.load()` of an ELF renamed to `.bndb` succeeds with `file.has_database` false.
- Comments, symbols, data variables and types set `file.analysis_changed` only; `file.modified`
  stayed false. Both are false after a save.
- `bv.store_metadata()` sets neither flag and is not reverted by undo, yet a snapshot persists it.
- `begin_undo_actions()` then `revert_undo_actions()` restored a rename, a comment and a data
  variable together. A `define_auto_symbol` in the same span survived.
- `bv.parent_view.read(0, length)` matches the input file's SHA-256 for a raw load and for an
  unpatched `.bndb`.

**API behaviour that shaped the helper mapping**

- 46 of 89 functions in `/bin/true` have generated `sub_…` names with no symbol:
  `get_symbols_by_name` and `get_symbol_at` find nothing, `get_functions_by_name` finds the function.
- On a cold reopened database `pseudo_c_if_available` and `hlil_if_available` are `None`;
  `func.pseudo_c` and `func.hlil` compute on demand.
- `func.callees` omits imports called through a pointer (`_start` → `__libc_start_main` came back
  empty); `func.callee_addresses` has them.
- Assigning a non-function type to `func.type` is silently ignored.
- ELF imports appear as up to three symbols each; those inspected were in `BNINTERNALNAMESPACE`.

**Reported by a reviewer's probe, not re-run**

- Two processes opened the same `.bndb`; the second saved, the first's save returned false and its
  edit was gone on reopen.
- After a byte patch through `bv.write` and a snapshot, the raw parent view no longer hashes to the
  input file.
- PE import-address symbols carry the DLL name as namespace (`KERNEL32`, `SHLWAPI`).
- Reverting the first user prototype restores the signature but leaves `has_user_type` true.
- An interrupted reanalysis followed by an undo revert left the next wait returning every function.

## 3. Design

### 3.1 Identity

Backend id `binja`, label `Binary Ninja`, settings `binja.installDir` and `binja.python`.

```ts
binja: {
	id: "binja",
	label: "Binary Ninja",
	storeDir: "bndbs",
	databaseExt: ".bndb",
	databaseName: name => `${name}.bndb`,
	isDatabasePath: p => path.extname(p).toLowerCase() === ".bndb",
	workerScript: binjaWorker,
	workerStageDir: "omp-binja-worker",
	interrupt: "signal",
	projectAlias: false,
},
```

### 3.2 Install discovery: `src/binja/install.ts`

Mirror `src/ida/install.ts`: synchronous, memoized through `cfgBinjaInstallDir.map(...)`. Keep the
lookup a pure function of its inputs (configured value, environment, platform, home), as
`ghidraHostSupported(platform, arch)` is, so tests need no global mutation.

**User overrides**, the counterparts of `ghidra.installDir` and `$GHIDRA_INSTALL_DIR`:

- `binja.installDir` setting. Authoritative: when it is set and holds no core library, nothing else
  is tried and the backend is unavailable.
- `$BN_INSTALL_DIR`. This is the variable Vector35 documents for a non-default install.
  `BINARYNINJADIR`, read only by Vector35's Rust build script, is not consulted.

**Lookup order:** `binja.installDir` → `$BN_INSTALL_DIR` → `lastrun` → vendor defaults.

**Vendor defaults.** From the Binary Ninja User Guide ("Binary Path") and Vector35's own lookup in
`binaryninja-api` (`cmake/FindBinaryNinjaCore.cmake` at the installed API revision):

| Platform | Defaults, in order |
|---|---|
| macOS | `/Applications/Binary Ninja.app`, `~/Applications/Binary Ninja.app` |
| Windows | `%ProgramFiles%\Vector35\BinaryNinja` (global install), `%LOCALAPPDATA%\Vector35\BinaryNinja` (user install), `%LOCALAPPDATA%\Programs\Vector35\BinaryNinja` |
| Linux | `~/binaryninja` |

The guide gives Linux no standard location ("Wherever you extract it"). `~/binaryninja` is the
fallback in Vector35's CMake and Rust build scripts and the path its headless docs use. The guide
points to `lastrun` for finding Linux and other non-default installs.

**`lastrun`.** One line holding the install directory, in the user folder: `$BN_USER_DIRECTORY`,
else `~/.binaryninja` (Linux), `~/Library/Application Support/Binary Ninja` (macOS),
`%APPDATA%\Binary Ninja` (Windows). Headless runs did not update it on this host, so a headless-only
Linux install outside `~/binaryninja` needs the setting or the variable.

**Normalising a candidate.** A candidate is either the directory holding the core library or, on
macOS, the `.app` bundle (the form `BN_INSTALL_DIR` takes in Vector35's docs). Resolve it to the
directory containing `libbinaryninjacore.so.1` (Linux), `Contents/MacOS/libbinaryninjacore.dylib`
(macOS) or `binaryninjacore.dll` (Windows).

**Python API directory.** `<install>/python` on Linux and Windows, `Contents/Resources/python` in
the bundle on macOS. Only the Linux layout was checked on a real install; the others follow from
`install_api.py` (`scripts/../python`) and the docs placing `api_REVISION.txt` in
`Contents/Resources`.

**Settings panel.** Add a `Binary Ninja` group after `Ghidra` in `TAB_GROUPS.tools`
(`/opt/oh-my-pi/packages/tui/src/overlays/settings-defs.ts`); an unlisted group sorts last.

### 3.3 Runtime: `src/binja/runtime.ts`

Mirror `src/ida/runtime.ts`, memoized per (`binja.python`, install dir, cwd), failures evicted.

- Candidates: `binja.python`, else `enumeratePythonRuntimes(cwd, baseEnv)`.
- Probe each with `python -c "import binaryninja as b; b.BinaryView.new(b'\x00')"` under the worker
  environment; exit 0 means usable.
- Environment: `PYTHONUNBUFFERED=1`, `PYTHONIOENCODING=utf-8`, `PYTHONPATH=<python dir>` prepended,
  `BN_DISABLE_USER_PLUGINS=1`, `BN_DISABLE_REPOSITORY_PLUGINS=1`.
- Copy `BN_USER_DIRECTORY` from the parent when set; `filterEnv` keeps `HOME` but drops `BN_*`.
- Never copy `BN_LICENSE`. It holds the full licence text, and the runtime environment becomes a
  unit parameter that the daemon snapshots into its SQLite store (`src/disasm/client.ts`,
  `src/daemon/modules/disasm.ts`, `src/daemon/store.ts`). The licence comes from `license.dat` in the
  user folder.
- On failure throw `DisasmUnavailableError`, distinguishing "cannot import binaryninja" from a
  licence failure (stderr contains `License is not valid`).

### 3.4 Worker: `src/binja/worker.py`

**Protocol loop.** The shared transport `src/disasm/worker-transport.py` owns the listener, auth,
request queue, `_run`, `_send`, orphan timeout, the Windows interrupt frame and dispatch. The staged
script is the transport text followed by the engine text, so the listener binds before the engine
import. The engine part supplies its method table and hooks: before a request, on interrupt,
`dirty`, `close`. The transport must be able to carry all three engines, so IDA's SIGINT re-arming
and Ghidra's monitor cancel are hooks, not transport code.

**Signals.** IDA's `_arm_sigint()` installs both the SIGINT and the SIGTERM handler. Drop the SIGINT
re-arming, but install `_on_sigterm` once, before importing `binaryninja`, as
`src/ghidra/worker.py` does.

**Open.**

- New database (`new` true): `bv = binaryninja.load(path, update_analysis=False)`,
  `_wait_analysis()`, `bv.create_database(path + ".bndb.part")` raising when it returns false,
  `bv.file.close()`, rename to `path + ".bndb"`, then `binaryninja.load(..., update_analysis=False)`.
  `prepareStoreDir` treats any `.bndb` as a finished database, so the file must not carry that name
  until it is complete; a leftover `.part` is removed by the existing leftover cleanup.
- Existing database: `bv = binaryninja.load(path, update_analysis=False)`, then `_wait_analysis()`.
  The default `load` blocks in the native wait. Require `bv.file.has_database`; a `None` view or a
  file that is not a database raises.
- Digests for the overview: for a managed database hash the staged input (`binary`), which stays
  correct after byte patches. An in-place open passes the database as both `path` and `binary`;
  hash the raw parent view and label the line as current contents.

**Analysis waits.** `_wait_analysis()` is the only wait used anywhere: register an
`AnalysisCompletionEvent` that sets a `threading.Event`, call `bv.update_analysis()`, then loop on
`event.wait(0.05)`.

- Never call `update_analysis_and_wait()` or `abort_analysis()`.
- `view`, `exec` and the four mutations start with it, so a request interrupted mid-analysis leaves
  the next one consistent. `status`, `save` and `close` do not: `status` must answer with no
  database open and is the first request after re-adoption, and `close` has a deadline.
- In `exec` the wait runs inside the error boundary, so an interrupt there comes back as `error`.
- Expose it to `exec` as `wait_analysis()` and say so in `help_binja()`.

**Dirty, save, close.**

- `dirty` is `bv.file.modified or bv.file.analysis_changed`.
- `save` is `bv.save_auto_snapshot()` and raises on a false return.
- `close` with `save` true always snapshots, without consulting the flags: some changes (metadata)
  set neither, and the supervisor already decides when a save is needed. Then `bv.file.close()`.

**Rollback.** `_rpc_exec` and the four mutation RPCs wrap their body in `begin_undo_actions()`,
committing on success and reverting on error or interrupt. Helpers do not open their own span, so
nothing nests. The promise is limited to undo-recorded actions: auto-level changes, metadata and the
`has_user_type` flag are not reverted. A failed `exec` reverts and still answers
`{output, value, error}`; a failed mutation RPC reverts and answers with an RPC error.

**`exec` namespace.** `bv`, `binaryninja`, the helpers, `wait_analysis`, `help_binja`.

**Helper mapping.**

| Helper | Binary Ninja API |
|---|---|
| `resolve` | ints and `0x` strings checked with `bv.is_valid_offset`; names through `bv.get_symbols_by_name(name)` preferring a function start, then `bv.get_functions_by_name(name)`, then the same for `"_" + name` |
| `func` | first of `bv.get_functions_containing(ea)` |
| `name_of` | `bv.get_symbol_at(ea).name`, else the function's name at a function start, else hex |
| `asm` | basic blocks sorted by start, `block.get_disassembly_text()`, using `line.address` |
| `pseudocode` | prototype from `func.type.get_string_before_name()` and `get_string_after_name()`, body from `func.pseudo_c.get_linear_lines(func.hlil.root)`, both requested on demand; disassembly fallback when either is `None` |
| `xrefs_to` | `bv.get_code_refs(ea)` typed `CALL` when `ref.function.is_call_instruction(ref.address, ref.arch)`, else `CODE`; `bv.get_data_refs(ea)` typed `DATA` |
| `xrefs_from` | per instruction for a function start, else the one address: `bv.get_code_refs_from(addr, func)` and `bv.get_data_refs_from(addr)` |
| `callers` | functions holding the sources of `bv.get_code_refs(ea)` for the resolved target, de-duplicated |
| `callees` | `func.callee_addresses`, each named through `name_of`, de-duplicated |
| `functions` | `bv.functions`: `start`, `name`; overview size column from `total_bytes` |
| `strings` | `bv.strings`: `start`, `value` |
| `imports` | symbols of the four import types, de-duplicated per `(module, name)` preferring `ImportAddressSymbol`; module is the symbol namespace unless it is `BNINTERNALNAMESPACE`, then empty |
| exports view | function and data symbols with global or weak binding |
| `read_bytes`, `hexdump` | `bv.read(ea, size)` |
| `rename` | `func.name = name` at a function start, else `bv.define_user_symbol(Symbol(DataSymbol, ea, name))` |
| `comment` | `func.set_comment_at(ea, text)` inside a function, else `bv.set_comment_at(ea, text)`; also `func.comment = text` at a function start |
| `set_type` | `ty, _ = bv.parse_type_string(decl)`; at a function start require `TypeClass.FunctionTypeClass` and set `func.type = ty`, otherwise reject; elsewhere `bv.define_user_data_var(ea, ty)` |
| `make_function` | `bv.create_user_function(ea)`, then `_wait_analysis()` |

Overview lines follow the other workers: name, `bv.view_type`, `bv.arch.name`, `bv.address_size * 8`,
`bv.start`, `bv.entry_point`, `bv.end`, digests, sections with permissions from the containing
segment (segments when there are no sections), entry points, counts, function list.

### 3.5 Shared-code changes

The backend set is spelled out as literals in several places and "is this a database file" means
"is it an IDA file". Make both data-driven first.

- `src/disasm/backend.ts`: add `DISASM_BACKEND_IDS = ["ida", "ghidra", "binja"] as const`, derive
  `DisasmBackendId`, add `databaseOwner(path): DisasmBackend | undefined`.
- `src/disasm/protocol.ts`: handle hostname check and `unitParamsSchema.backend` from the id list.
- `src/disasm/prelude-definition.ts`: `handleFields.backend` from the id list; `dsm.open()` rejects
  another backend's database file by naming its owner rather than with the generic "Not an
  executable or supported database".
- `src/disasm/client.ts`: `unitLabel` from the key's backend prefix.
- `src/disasm/runtime.ts`: dispatch per backend instead of the two ternaries.
- `src/disasm/store.ts`:
  - the unpacked `.id0` guard in `prepareStoreDir` applies to IDA only;
  - single writer: `locateDatabase` resolves an in-place database path with `realpath`, and when the
    file sits in a managed store directory it takes that directory's `db` lock, so opening a managed
    database by its published path is rejected while its unit is open. Today the two opens get
    different unit ids and different locks, and the lock file name follows the lexical path.
- `src/disasm/metadata.ts`: database text uses the owning backend's label and extension.
- `src/tools/read.ts`: a file owned by a disassembler backend must win over the SQLite route.
  `resolveSqliteReadPath` runs first and recognises SQLite by header whatever the extension, so
  today `x.bndb:overview` and a bare `x.bndb` would be read as SQLite.
- `src/tools/read-binary.ts`, `src/tools/read.ts`: use `databaseOwner`; the wrong-backend error
  names the owning backend; the two "set disassembler.backend to auto, ida, or ghidra" messages
  list every backend.
- `src/disasm/active.ts`, `src/disasm/settings.ts`: add `binja` to the enum, option list and
  descriptions; `auto` becomes IDA → Ghidra → Binary Ninja.
- `src/config/all-settings.ts`, `package.json` exports (`./binja`, `./binja/*`), `src/binja/index.ts`.

## 4. Steps

`src/disasm/backend.ts` imports each worker source statically, so the descriptor cannot be
registered before `worker.py` exists. Discovery lands on its own; the descriptor, selection and
worker land together.

1. **Data-driven backend set.** Apply the parts of 3.5 that do not mention `binja`, including the
   single-writer lock. No behaviour change for IDA and Ghidra beyond that stricter lock.
   Check: `bun test test/tools/disasm-binary.test.ts test/eval/dsm-prelude.test.ts
   test/daemon/disasm-module.test.ts test/tools/binary-metadata.test.ts` and `bun check`.
2. **Settings and discovery.** `src/binja/settings.ts`, `install.ts`, `index.ts`, the settings-panel
   group, package exports. Check: discovery tests (step 6).
3. **Runtime resolver.** `src/binja/runtime.ts`. Check: it resolves `/opt/binaryninja` with the
   system Python on this host, and its environment never contains `BN_LICENSE`.
4. **Worker, descriptor, selection, routing.** `src/binja/worker.py` per 3.4, the descriptor entry,
   `src/disasm/runtime.ts` dispatch, the enum and `auto` order, and the `read` precedence over
   SQLite. Check: section 5.
5. **Prompt, docs, changelog.** `src/prompts/tools/dsm.md` (backend list, `.bndb` in `dsm.open`,
   namespace extras, rollback scope, ignored `repeatable`), the executable section of
   `/opt/oh-my-pi/docs/tools/read.md`, and an `### Added` entry in `CHANGELOG.md`. The prompt and
   the `disassembler.maxOpen` description say databases appear as `omp.ida.<id>`; units actually
   have UUID ids and the label `<Backend label> <ref>`. Correct that sentence rather than adding
   `omp.binja.<id>` to it.
6. **Tests without a licence.** CI has no install, so cover what is backend-neutral:
   - selection: `auto` still prefers IDA, then Ghidra, and yields `binja` only when neither is
     available; explicit `binja` wins over an IDA install; explicit `binja` without an install
     yields no backend (fake install dirs, as the idalib cases do);
   - discovery: `binja.installDir` is authoritative; `$BN_INSTALL_DIR`, `lastrun` and a macOS
     `.app` bundle each resolve to the core-library directory; vendor defaults are tried last;
   - runtime environment: a sentinel `BN_LICENSE` in the parent never reaches the worker
     environment;
   - handles: `dsm://binja/<id>/<uuid>` round-trips and an unknown host is rejected;
   - routing, through `ReadTool.execute` with real SQLite-format bytes named `.bndb`:
     `x.bndb:overview` reaches the disassembler route and a bare `x.bndb` yields the metadata text;
     an ordinary SQLite file still reads as SQLite;
   - ownership: `.bndb` under another backend and `.i64` under `binja` are rejected with the owner
     named, in `read` and in `dsm.open()` separately;
   - single writer: a database path inside a managed store directory takes that directory's lock.
7. **Real-worker contract check.** A repeatable check, skipped unless a headless-capable install
   resolves, that spawns `src/binja/worker.py`, speaks the socket protocol to it against a small
   ELF, and asserts the RPC contract of 1.2 to 1.4. It also covers creation failure: `open` of a
   new database in a read-only directory answers with an error and leaves no `.bndb`. The daemon
   tests substitute a fake worker and cannot cover the new Python code.
8. **Ghidra onto the transport.** Once the transport has carried the Binary Ninja worker through
   section 5, move `src/ghidra/worker.py` onto it and exercise it against a provisioned Ghidra
   (none is installed on this host yet). `src/ida/worker.py` keeps its own loop until someone with
   an IDA install can exercise the move.

## 5. Acceptance on this host

With `disassembler.backend=binja` and `/opt/binaryninja`:

1. Each of the seven views returns the expected content for an ELF: the overview shows the input
   file's SHA-256 and function count, pseudocode carries the `// name @` header and a known callee,
   `imports` and `strings` list known entries. `@<arch>` works on a universal Mach-O.
2. A `sub_…` name printed by the overview opens as pseudocode and as asm on a freshly reopened
   database.
3. `rename`, `comment`, `set_type` (prototype and data type) and `make_function` each read back.
   A non-prototype `set_type` at a function start is rejected and leaves the prototype unchanged.
4. `callees` of a function that calls an import through a pointer includes that import. On a PE,
   same-named imports from two modules are listed separately.
5. `save`, `close`, reopen: edits persist; the store holds `<name>.bndb`. `close(save=False)`
   discards an unsaved edit.
6. `exec` returns `output`, `value` and `error`. A raising `exec` reverts that call's edits, keeps
   an earlier successful edit, and leaves the worker usable.
7. `exec("while True: pass", timeout=…)` returns the interrupt error and the next view works.
8. An interrupt lands during real pending analysis (for example `exec` running `bv.reanalyze()`
   then `wait_analysis()` with a 1 s timeout on a multi-megabyte binary) and returns at once; the
   next request sees complete analysis.
9. A user `.bndb` opens in place and saves back to the same file. A non-database file named
   `.bndb` is refused.
10. `dsm.open(binary)` followed by `dsm.open(db.path)` is rejected and starts no second worker.
11. `read x.bndb:overview` returns the Binary Ninja overview, not a SQLite listing.
12. After a byte patch and save, a managed database's overview still shows the input file's digests.
13. Autosave: an edit followed by 10 s idle is on disk. Check it without a saving close: SIGKILL the
    worker, reopen, and read the edit back.
14. SIGTERM sent to the worker process saves an unsaved edit before it exits.
15. Re-adoption: kill the daemon before the autosave fires. Afterwards the worker has the same PID
    and handle and the unsaved edit is intact. An orderly daemon stop flushes first and does not
    test this.
16. After a failed creation the unit reports the open error, no handle is returned, and the next
    open of the same binary rebuilds.

## 6. Decisions

| Decision | Outcome |
|---|---|
| `auto` order | IDA → Ghidra → Binary Ninja. Ghidra counts as available on every host it supports, so `auto` reaches Binary Ninja only where Ghidra is unsupported; elsewhere it is chosen with `disassembler.backend = binja`. |
| In-place `.bndb` | Supported, with the single-writer lock of 3.5. |
| Install defaults | Vendor defaults per platform, overridable with `binja.installDir` and `$BN_INSTALL_DIR` (3.2). |
| Worker protocol code | One shared transport, `src/disasm/worker-transport.py`. Binary Ninja is built on it. Ghidra and IDA move onto it only where each can be exercised (step 8). |
| Backend id | `binja`. |
| Plugins | User and repository plugins are disabled in workers. |
| Failed `exec` | Undo-recorded changes are reverted. |

## 7. Risks and unverified items

- **Licence.** Headless use needs a Commercial or Ultimate licence, or a headless licence (Vector35
  batch-processing docs). Selection is by library presence, so an install whose licence refuses
  headless is still selected and then fails at open; there is no runtime fallback (IDA has the same
  gap today).
- **Uninterruptible native calls.** Generating IL for one very large function blocks natively. After
  the 5 s grace the supervisor kills the worker and unsaved changes are lost. Whether
  `maxFunctionAnalysisTime` bounds on-demand IL was not tested.
- **`abort_analysis()` from `exec` code** permanently degrades the open database; document it.
- **Rollback is partial.** Only undo-recorded actions revert. The prompt must say so.
- **Dirty flags are incomplete.** Metadata changes set neither flag. `exec` is covered by the
  supervisor's save-after-exec rule; the worker must not second-guess an explicit save.
- **In-place `.bndb` open in the GUI.** There is no marker like IDA's `.id0`, and OMP's lock does
  not stop the GUI. Two writers lose one side's edits.
- **macOS and Windows.** Install directories come from Vector35's docs and lookup code. The Python
  directory layout was not checked on a real install.
- **Plugins enabled** was not tested; this host's user directory holds plugins that would load in
  every worker.

## 8. Non-goals

- Auto-installing Binary Ninja.
- Licensing through `BN_LICENSE` alone (containers without a `license.dat`); it cannot pass through
  persisted unit parameters.
- Opening Binary Ninja projects, type archives or collaboration databases.
- Exposing IL levels, tags or workflows as new `dsm` methods; `exec` already reaches them.
- Fixing `/opt/oh-my-pi/docs/tools/ida.md`, which still describes the removed standalone `ida` tool.
