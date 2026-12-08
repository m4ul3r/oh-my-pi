# OMP Binary Ninja backend (`dsm` / `read` analysis views): dogfooding issues and fixes

Date: 2026-11-23. Corpus: `/mnt/moi3`, an extracted VW MIB3 OI (LG Electronics) firmware root
filesystem: AArch64 Linux userland, kernel modules, QSEE trusted apps, and Qualcomm Hexagon DSP
images. Binary Ninja 6.1.10984-dev headless, `disassembler.backend = binja`.

Every issue below comes with the call that showed it and the output observed. Outputs are trimmed
but not paraphrased. "Fixed" means the code is changed in this working tree and the fix was observed
end to end through the path described in [How this was tested](#how-this-was-tested). Nothing is
committed.

## How this was tested

Four paths, from most to least production-like:

1. **Production path.** This omp session ran the installed `omp 19.1.1` (built from upstream `main`
   at `e045d0a120`). The daemon's staged worker (`/tmp/omp-binja-worker-1005/runner-3e5kk1vq006t3.py`)
   was byte-identical to `src/binja/worker.py` at that commit, so the production tests used the
   unmodified code. Surfaces used: `read <binary>`, `read <binary>:<view>`, and eval `dsm` in both
   Python and JavaScript.
2. **Fixed-code path, full stack.** A throwaway script (`packages/coding-agent/tmp-dsm-dogfood.ts`,
   deleted afterwards) ran eval code through the repo's real `dsm` prelude, client, daemon,
   supervisor and the edited `worker.py`. It used a private daemon and store (`OMP_DAEMON_DIR`,
   `PI_CODING_AGENT_DIR` under `/tmp/omp-dogfood`), so the user's daemon and `~/.omp/agent/bndbs`
   were not touched. It ran under bun 1.4.4, downloaded to `/tmp`: the source daemon refuses the
   host's bun 1.4.2 (`Bun runtime must be >= 1.4.4`). Every fix below was observed through this path.
3. **Worker in isolation.** `worker.py` was loaded with `runpy` in a plain Python process, for fast
   checks on copies of firmware binaries and on patched ELF fixtures. Standalone Binary Ninja API
   probes, run the same way, separated Binary Ninja's own behaviour from omp's.
4. **Independent agents.** Two subagents did real RE tasks through `dsm` and filed friction logs:
   `CdnPathAudit` (attached to a database through a portable handle) and `UpdateHmiRecon`. Their
   reports are the source of the items marked *(agent report)*; each such item was then reproduced
   or checked directly.

Automated checks:
- `bun test test/tools/binja-worker.test.ts` on the final tree: 12 pass, 0 fail (bun 1.4.2).
- With `test/eval/dsm-prelude.test.ts`, `test/tools/disasm-binary.test.ts` and
  `test/daemon/disasm-module.test.ts` added: 69 pass, 0 fail under bun 1.4.4. This run came before
  the last edit, which changed only a docstring. Under bun 1.4.2, 10 of the daemon-backed tests fail
  with "The omp daemon did not answer … within 10s", because bun 1.4.2 cannot start the source
  daemon. That is the environment, not the change.
- `bun check --no-script -p tsconfig.json` (bun 1.4.4): no type errors. oxlint and oxfmt are clean on
  the changed TS files, `scripts/format-prompts.ts --check` passes, and `py_compile worker.py` passes.
- Regression proof: with `worker.py` swapped back to `HEAD`, the five worker tests touching these
  fixes fail and the other seven pass. With the fixed worker, all twelve pass. F3 (timing) and F11
  (wording) have no tests; they were measured and observed through the fixed-code path.

Binaries exercised:

| Binary | Size | Kind | Used for |
|---|---|---|---|
| `lge/app_ro/bin/gpt-updater` | 18 KB | AArch64 PIE | baseline, every view, every mutation, persistence |
| `lge/app_ro/bin/update-hmi` | 34 KB | AArch64 PIE | xrefs/callers on data, agent RE task |
| `lge/app_ro/bin/rsi-cdn` | 166 KB | AArch64 PIE, C++ (Poco) | C++ names, cold disassembly, agent RE task |
| `lge/app_ro/bin/{ksend,vtee,rsi-send,rsi-subscribe}` | 14 to 47 KB | AArch64 PIE | lifecycle, autosave, idle close, races |
| `bin/busybox`, `bin/busybox.nosuid` | 576 KB | AArch64 PIE (symlink and target) | symlink identity |
| `lib64/libc-2.23.so` | 1.2 MB | AArch64 shared object | exports, xref performance |
| `usr/bin/node` | 12.7 MB | AArch64 | open timeout, overview size, skipped functions |
| `sbin/ldconfig` | 605 KB | AArch64 static, stripped | static binary |
| `usr/lib/modules/…/rdbg.ko` | 16 KB | AArch64 relocatable (kernel module) | relocations, kernel imports |
| `usr/lib64/python2.7/config/python.o` | 7 KB | relocatable with DWARF | DWARF types |
| `lge/hmi/libs/itype.so` | 586 KB | shared object "with debug_info" | DWARF (it has only 0xc6 bytes of `.debug_info`) |
| `lge/app_ro/ockp/ta/ockp_ta.mbn` / `.mdt` | 84 KB | QSEE TA, no section table / header-only part | section-less ELF |
| `lib/firmware/a530_zap.elf`, `usr/lib/rfsa/adsp/libdspCV_skel.so` | 17 KB | Hexagon (`e_machine` 164) | unsupported architecture |
| `bin/cat` (broken symlink), `bin/init_qti_audio` (script), a PNG, a directory, a missing path | — | not executables | open validation |

## Summary

| ID | Issue | Severity | Status |
|---|---|---|---|
| F1 | Data references from code are typed `CODE`; `callers` lists address-takers and string users | High | Fixed |
| F2 | `xrefs_from` lists address `0` for an indirect call through an unfilled slot | Low | Fixed |
| F3 | `xrefs_to` takes ~10 s on a function with hundreds of callers | High | Fixed |
| F4 | `data_…`/`label_…` names printed by pseudocode do not resolve; `name_of` returns hex | Medium | Fixed |
| F5 | A name shared by several functions silently resolves to one of them | High | Fixed |
| F6 | Overview hides every real region of an ELF without a section table | Medium | Fixed |
| F7 | An ELF for an unsupported machine is analyzed as x86 | High | Fixed |
| F8 | AArch64 disassembly of a reopened database prints `bl 0x…` and bogus annotations | High | Fixed |
| F9 | `exec` tracebacks lead with worker frames and never quote the failing line | Medium | Fixed (Binary Ninja only) |
| F10 | `functions()`/`imports()` patterns cannot match the demangled names pseudocode shows | Medium | Fixed |
| F11 | `dsm.get`/`dsm.open` errors misdescribe "nothing open", "no match" and "no such file" | Low | Fixed |
| O1 | `make_function` accepts `.rodata` and misaligned AArch64 addresses | Medium | Open |
| O2 | `rename` accepts a name another function already has | Low | Open (now caught by F5) |
| O3 | Opening a binary through a symlink creates a second database | Medium | Open |
| O4 | `close({save:false})` does not discard edits older than the ~10 s autosave | Low | Open (docs) |
| O5 | C++ names: listings and the prototype line are mangled, call sites demangled | Low | Open |
| O6 | `strings` misses short strings and leads with hash-table junk | Low | Open |
| O7 | Xref lists include ADRP page bases and value-flow references; no read/write split | Low | Open |
| O8 | Code reached only through data pointers cannot be disassembled read-only | Medium | Open (all backends) |
| O9 | Metadata view and analysis disagree on PIE addresses | Low | Open |
| O10 | `name_of("0x…")` raises a ctypes error; the doc groups it with string-accepting helpers | Low | Open (docs, all backends) |
| O11 | The store silently reuses old databases, including ones a buggy worker created | Medium | Open |
| O12 | Overview of a large binary is megabytes long | Low | Open (all backends) |
| O13 | `dsm.get()` makes a reference that is easy to leak | Low | Open (docs) |
| O14 | `disassembler.maxOpen` is a soft limit | Low | Open (docs) |
| O15 | IDA and Ghidra `exec` tracebacks have the F9 problem too | Low | Open (untested here) |

## Fixed

### F1. Data references from code are typed `CODE`; `callers` counts them

**Symptom (production).** Xref dicts are shown as `(hex(from), type, func)` tuples here and below.

```python
xrefs_to('0x4030f0')            # gpt-updater: "GPT partition Updater: %s\n"
# [('0x40115c', 'CODE', 'main')]          <- `add x0, x0, #0xf0`, a data use
xrefs_to(rsi_cdn_string)        # "Fail to load the configuration file %s"
# [('0x40ee84', 'CODE', 'main')]
callers(rsi_cdn_string)
# ['main']                                <- a string has no callers
```

*(agent report, update-hmi)* `callers(0x4043e0)` returned `['main']` for the SIGINT handler. `main`
only stores its address (`0x403d38 add x1, x1, #0x3e0` and `0x403d44 str x1, [fp, #0x50]`). The same
happened for `callers('sub_406088')`, which is only ever referenced by an `add`.

**Cause.** Binary Ninja records every address an instruction mentions as a "code reference": the
string an `add` forms, the global an `ldr` reads, the page an `adrp` loads. The worker typed every
reference out of an instruction as `CALL` or `CODE` and counted all of them as callers.

**Fix.** `_ref_type` in `src/binja/worker.py` types a reference by what the instruction does: `CODE`
if it branches (directly or through a slot), `CALL` if it calls, `DATA` otherwise. `xrefs_to` and
`xrefs_from` use it. `callers` counts only calls and jumps, plus anything that goes through the
function's PLT entry or import slot (a `-fno-plt` call loads the slot). The `dsm.md` Binary Ninja
paragraph now defines the three types.

**After (fixed-code path).**

```python
callers(0x4043e0)                       # []
xrefs_to('access')                      # [('0x403c20', 'CALL', 'main')]
xrefs_to('filepath')[:3]                # [('0x403c10', 'DATA', 'main'), ('0x403c1c', 'DATA', 'main'), …]
callers('filepath')                     # []
xrefs_to('0x4030f0')                    # [('0x40115c', 'DATA', 'main')]   (gpt-updater)
```

By name, `callers('free')` in libc is unchanged: 347 functions before and after (the two sets were
diffed and are identical).

**Test.** "types a reference by what its instruction does, counts only calls and jumps as callers,
and refuses a name two functions share":
- string literal → `DATA in greeting`, and `callers(<string>) == []`;
- static global → only `DATA in tick`;
- `tick` → `CALL in run` and `DATA in remember`, with `callers('tick') == ['run']`.

### F2. `xrefs_from` lists address 0

*(agent report)* `xrefs_from('load_image')` in update-hmi contained `{'to': 0, 'type': 'CALL',
'func': None}`, coming from the indirect `blr x1` at `0x4064f4`. `callees()` already dropped targets
outside the image; `xrefs_from` did not.

**Fix.** `xrefs_from` keeps only targets for which `bv.is_valid_offset` holds.
**After.** `xrefs_from('0x4064f4')` → `[]`, checked with the worker in isolation. There is no
automated test: none of the fixtures reads an unfilled slot.

### F3. `xrefs_to` takes ~10 s on a popular function

**Symptom (production, libc-2.23.so).**

| Call | Result | Time |
|---|---|---|
| `len(xrefs_to('malloc'))`, first | 367 | 11.93 s |
| `len(xrefs_to('malloc'))`, again | 367 | 8.78 s |
| `len(callers('malloc'))` | 222 | 0.27 s |

**Cause.** The pre-existing `_is_call` called `Function.is_call_instruction` on every reference.
That call lifts the calling function's LLIL: about 30 ms per reference, for 367 references from ~222
functions. Profiled, `get_code_refs` and `get_instruction_info` together took under 1 ms. The second
run took 8.78 s; [inference] Binary Ninja does not keep the lifted IL between calls.

**Fix.** `_ref_type` decides from the decoded branch first: `CallDestination` means `CALL`, a jump
branch means `CODE`. It lifts only for an instruction with no branch at all, which can be an indirect
call such as `call [slot]`.

**After (fixed-code path).** `xrefs_to('malloc')`: 367 references in 0.04 s. `xrefs_to('free')`: 785
references in 0.08 s, with `callers('free')` taking 0.05 s.

### F4. `data_…` / `label_…` names do not resolve

*(agent report)* Pseudocode prints `data_418010`, but `xrefs_to('data_418010')` raised
`LookupError: unknown symbol or address: data_418010`, as did `view('xrefs:data_418010')`.
`name_of(0x418010)` returned `'0x418010'`. Only `sub_…` resolved, through `get_functions_by_name`.

**Fix.**
- `resolve` accepts `data_<hex>` and `label_<hex>` when the address is valid.
- `name_of` returns `data_<hex>` when a data variable starts exactly at that address, so not for an
  address inside one: `name_of(0x418011)` is still `'0x418011'`.
- Because `name_of` changed, `rename` on an unnamed data variable now reports `old: "data_<addr>"`
  instead of `""`. The worker test was updated for this changed contract.

**After.** `hex(resolve('data_418010'))` → `'0x418010'`; `name_of(0x418010)` → `'data_418010'`;
`view('xrefs:data_418010')` → `xrefs to data_418010 (0x418010): 3`; `resolve('label_4041b0')` →
`0x4041b0`; `resolve('data_deadbeef')` → `LookupError`.

**Test.** The main worker test resolves `data_<.data start>` and expects the new `rename` result.

### F5. A name shared by several functions resolves silently to one

*(agent report, verified)*
- `resolve("CDN::CdnServer::CdnServer")` returned `0x40f9b8`, the copy constructor. The constructor
  the agent wanted is at `0x411f90`.
- `resolve("SAI::Services::ImagesResource::findImage")` returned the `(dir, id, Path&, long&)`
  overload. The request-facing one is at `0x4e5c38`.

Nothing warned that another function had the same name, so the agent decompiled the wrong one.

**Fix.** When the functions answering to a name have more than one start address, `_symbol_address`
raises an error listing them.
- This covers C++ overloads (one demangled name), static functions sharing a name, and duplicates a
  user creates with `rename` (see O2).
- Aliases at one address (`C1`/`C2`, `D1`/`D2`) still resolve.
- A function and its PLT entry and slot, which share a name, still resolve as before.

**After.**

```text
LookupError: ambiguous symbol CDN::CdnServer::CdnServer, pass an address: 0x40f9b8 _ZN3CDN9CdnServerC1ERKS0_, 0x411f90 _ZN3CDN9CdnServerC1EN4Poco9SharedPtr…
```

After `rename('0x401af8', 'main')`, `view('main')` gives `ambiguous symbol main, pass an address:
0x401120 main, 0x401af8 main`.

**Test.** Two static `twin` functions in two translation units: `resolve('twin')` and
`view(pseudocode, 'twin')` are both refused with both addresses.

### F6. Overview hides the layout of an ELF without a section table

**Symptom (production, `ockp_ta.mbn`).**

```text
segments (1):
  .synthetic_builtins 0x919bd0-0x919c00 --- XTRN
```

The file has six LOAD segments. `_regions()` listed sections whenever any existed, and Binary Ninja
adds `.synthetic_builtins` (and `.extern`) itself. A first attempt that ignored only external
sections was not enough: on a copy of `/bin/true` with its section headers zeroed, Binary Ninja also
makes up `.interp`, `.dynamic_rela`, `.dynamic_jmprel`, `.dynamic` and `.got_recovered_*` from
`PT_DYNAMIC`, and the code segment was still missing.

**Fix.** `_elf_header()` reads `e_shoff` from the file. When it is 0 (no section table), the overview
lists the segments plus Binary Ninja's external sections, and drops the sections it made up.

**After.**

```text
segments (7):
  seg0 0x400000-0x40c327 r-x CODE
  seg1 0x40d000-0x40ec90 rw- DATA
  …
  seg5 0x919000-0x919bd0 r-- DATA
  .synthetic_builtins 0x919bd0-0x919c00 --- XTRN
```

The section-less `/bin/true` copy now shows `seg0` to `seg4` (with the `r-x` code segment) and
`.synthetic_builtins`. Ordinary ELFs are unchanged (gpt-updater still lists `.interp`, `.text`, …).

**Test.** "lists the segments of an ELF without a section table, not the sections Binary Ninja makes
up for it". It builds the fixture by zeroing `e_shoff`/`e_shnum`/`e_shentsize`/`e_shstrndx`, and
checks that the non-external regions are exactly `seg0…segN` and that the entry point falls in an
`r-x CODE` one.

### F7. An ELF for an unsupported machine is analyzed as x86

**Symptom (production, `a530_zap.elf`, Hexagon).**

```text
dsm.open → {"module":"a530_zap.elf","format":"ELF","arch":"x86","bitness":32}
overview: base 0x0 entry 0x0 range 0x0-0x1348 … counts: 0 functions
```

Bare `read` of the same file says `architecture 0xa4 … entry 0x5000 … image base 0x5000`. Binary
Ninja's log, from a standalone load, has the real story: `ELF architecture 164 is not supported`,
then `Failed to initialize view of type 'ELF'. Generating default load settings.` Its default load
settings report `loader.architecture "x86"`. The same happens for the ADSP `.so` files. An agent is
silently handed a bogus x86 analysis. A Hexagon plugin would not help either, because the worker
runs with `BN_DISABLE_USER_PLUGINS=1`.

**Fix.** `_create_database` asks `BinaryViewType["ELF"].get_arch(e_machine, endianness)` and refuses
the file when Binary Ninja has no architecture for it. The check runs only when a database is
created, so a `.bndb` someone deliberately set up is still opened.

**After.** `RuntimeError: Binary Ninja has no architecture for …/a530_zap.elf: ELF machine 164`.
Patched `/bin/true` copies with `e_machine` 0, 22 and 0xfff0 are refused the same way.

**Test.** "refuses an ELF whose machine Binary Ninja has no architecture for and publishes no
database" uses `e_machine` 164. The open must fail and the store must hold no `.bndb`.

### F8. Disassembly of a reopened AArch64 database is unannotated

**Symptom (production: `read rsi-cdn:CDN::RsiCdn::init:asm`).**

```text
0x417820  adrp    x23, 0x421000  {"coding"}      <- a page base shown as a string
0x417894  bl      0x417408                       <- no callee name
0x4178f0  bl      0x40e750
```

This depended on history: the very first `main:asm` view of the session, run alongside `main`'s
pseudocode, did show names. A cold reopen in a fresh process reproduced it every time:
- on rsi-cdn;
- on a 3-line AArch64 library built with `aarch64-linux-gnu-gcc` (`api` showed `bl 0x4002c0` instead
  of `bl helper`);
- not on x86-64 `/bin/true`, where a cold `call abort` was named.

**Cause.** In a database loaded from disk, no function has IL until something asks for it, and the
AArch64 renderer then prints raw targets, no stack variables, and stray string annotations.
Pseudocode was never affected, because it builds HLIL first.

**Fix.** `_asm_lines` lifts the function (`f.llil`) before rendering it.

**After.** `bl CDN::RsiCdn::loadConfig`, `bl Poco::AtomicCounter::~AtomicCounter`,
`bl operator delete`; the `{"coding"}` annotations are gone; stack variables appear (`{var_20}`).

**Test.** "names call targets in the disassembly of a reopened AArch64 database". It is skipped
without `aarch64-linux-gnu-gcc`. It creates the database, closes it, and reopens it in a new worker
process.

### F9. `exec` tracebacks lead with worker internals

**Before.**

```text
Traceback (most recent call last):
  File "/tmp/omp-binja-worker-1005/runner-1nn1tcujgvr0b.py", line 1280, in _rpc_exec
    value = _in_undo_span(run)
  File "/tmp/omp-binja-worker-1005/runner-1nn1tcujgvr0b.py", line 1235, in _in_undo_span
    result = body()
  File "/tmp/omp-binja-worker-1005/runner-1nn1tcujgvr0b.py", line 1272, in run
    v = eval(compile(last, _EXEC_FILE, "eval"), NS)
  File "<binja-exec>", line 2, in <module>
SystemExit: 3
```

**Fix.** The traceback now starts at the first `<binja-exec>` frame, and the code is registered in
`linecache` so each frame quotes its line. Frames below the user's code, such as a helper that
raised, stay.

**After.**

```text
Traceback (most recent call last):
  File "<binja-exec>", line 3, in <module>
    f()
  File "<binja-exec>", line 2, in f
    return 1/0
           ~^~
ZeroDivisionError: division by zero
```

A `SyntaxError` shows only its caret block. A helper error shows the helper's frame below the user's
line (`resolve('nope_symbol')` → the `resolve` frame and `LookupError`).

**Test.** The main worker test checks that a failing exec's traceback starts at
`File "<binja-exec>", line 4, in <module>`, quotes `raise RuntimeError('boom')`, and ends with the
exception.

### F10. Patterns cannot match demangled names

*(agent report)* Pseudocode prints `CDN::CdnServer::findFile(…)`, but `functions('CdnServer::findFile')`
found nothing, because listed names are raw symbols (`_ZN3CDN9CdnServer8findFile…`). `resolve()`
already accepted the demangled form.

**Fix.** `functions(pattern)` and `imports(pattern)` also try the pattern on the symbol's demangled
short name. The returned names stay raw, so they still resolve uniquely. Documented in `dsm.md`.

**Test.** Asm-label fixtures `_ZN3omp5twiceEi` (defined) and `_ZN3ext5twiceEi` (imported):
`functions('omp::twice')` and `imports('ext::twice')` find them.

### F11. `dsm.get` / `dsm.open` messages misdescribe the situation (shared code)

| Call | Before | After |
|---|---|---|
| `dsm.get()`, nothing open | `Database reference is closed or expired; reopen with dsm.open(path or handle).` | `No database is open; open one with dsm.open(path).` |
| `dsm.get("nope")` | same "closed or expired" text | `No open database matches nope; dsm.list() shows the open ones, dsm.open(path) opens one.` |
| `dsm.open("/mnt/moi3/does-not-exist")` | `Not an executable or supported database: …` | `No such file: /mnt/moi3/does-not-exist` |
| `dsm.open("/mnt/moi3/bin/cat")` (broken symlink) | `Not an executable or supported database: …` | `No such file: /mnt/moi3/bin/cat` |

Directories and scripts still get "Not an executable or supported database". These changes are in
`src/disasm/prelude-definition.ts`, so they apply to every backend. They were verified through the
fixed-code path. There is no test, by the repo's rule against wording tests.

## Open (not fixed), with evidence

### O1. `make_function` accepts non-code addresses

- `make_function("0x403000")` in gpt-updater's `.rodata` returned `{"ea":"0x403000","name":"sub_403000"}`.
- `make_function("0x401122")` (misaligned for AArch64) returned `sub_401122`.

Both garbage functions then appear in `functions()` and are saved. Creating a function inside an
existing one splits that function (`main` became `0x401120-0x401130` with a tail call). The worker
test codifies that, so it is by design.
- **Suggestion:** refuse addresses in data sections (`ReadOnlyData`/`ReadWriteData` semantics) and
  addresses not aligned to `arch.instr_alignment`.
- Not done, because a raw image without sections, or Thumb code under an `armv7` default
  architecture, could be refused wrongly, and no ARM32 binary was available to test with.

### O2. `rename` accepts a duplicate name

`rename('0x401af8', 'main')` succeeded while `main` existed at `0x401120`. IDA refuses duplicate
names, and Ghidra refuses them within one namespace. Since F5, any later resolve of `main` fails
loudly instead of picking one. A refusal at rename time would need care with Binary Ninja's shared
import names (PLT entry, slot and extern all named `puts`).

### O3. A symlinked path gets its own database (shared store code)

`dsm.open("/mnt/moi3/bin/busybox")` and `dsm.open("/mnt/moi3/bin/busybox.nosuid")` (the link and its
target) gave ids `9cdfbccc5569128d-busybox` and `9cdfbccc5569128d-busybox.nosuid`. That is two
analyses of the same bytes (22.8 s each in production) with diverging annotations.
`locateDatabase` builds the id from the content hash plus the basename of the path given. In-place
databases already use the realpath.
- **Suggestion:** use `path.basename(realpath)` for executables too.

### O4. `close({save:false})` does not discard autosaved edits (docs)

After a rename and 14 s idle, the `.bndb` mtime had changed, and after `close({save:false})` the
rename was still there on reopen. This matches "Dirty databases autosave after ~10 s idle". But "Unsaved changes are discarded only if every released reference
chose save: false" reads as if `save:false` discards the session's edits. It only discards edits
newer than the last autosave.

### O5. Mangled and demangled C++ names mixed

- The pseudocode header and prototype use the raw name:
  `uint64_t _ZN3CDN6RsiCdn4initEiPPc(struct CDN::RsiCdn* this, …)`.
- Call sites in the body are demangled (`CDN::RsiCdn::init(&var_210, argc, argv)`).
- `functions()`, `callers()`, `callees()` and the `func` field of xrefs are raw.

The prototype was left raw on purpose: Binary Ninja's type parser rejects `int A::b(int)` without a
prior declaration, so a demangled prototype could not be pasted back into `set_type`.

### O6. `strings` noise and gaps (Binary Ninja's string scan)

- **Gaps.** Binary Ninja's minimum string length is 4, so `"rb"` and `"%s"` are missing
  *(agent report)*.
- **Junk.** Hash-table bytes show up as strings. In gpt-updater, `"()*+"`, `",.0124"` and
  `"l/MwT<"` come from `.gnu.hash`. The first ~1000 lines of node's 41,178-line strings view are
  junk from `.gnu.hash` (for example `"HhQ`@n@"`, `"D 0@"`), before the `.dynstr` names start.
- Binary Ninja defines no data variable over `.gnu.hash`, so a "skip strings inside defined data"
  filter, which is what IDA's default amounts to, would not catch them.

### O7. Xref lists include page bases and value-flow references

`xrefs_from` shows ADRP page bases. One of them, `0x405000`, was attributed to an unrelated function,
`render_shadow`, because the page base falls inside it. *(agent report)* `filepath` had 8 references,
including `mov x0, x21 {filepath}` and a `ret`, where IDA would report about 4. These references are
now typed `DATA` (F1), but they are still listed. No reference distinguishes a read from a write
(IDA has `dr_R`/`dr_W`/`dr_O`).

### O8. No read-only disassembly outside functions (all backends)

*(agent report)* The SIGINT handler `0x4043e0` and the Wayland listener callbacks `0x4040a8` and
`0x4040f8` in update-hmi are reached only through data pointers, so no function exists there.
`asm(0x4043e0)` and `view('0x4043e0:asm')` both fail with `no function at 0x4043e0`. The only
read-only workaround was a loop over `bv.arch.get_instruction_text`.

### O9. PIE addresses differ between metadata and analysis

Bare `read gpt-updater`: `entry 0x1224`, `image base 0x0`, `.text vm 0x1120`. Analysis: `base
0x400000 entry 0x401224`, because Binary Ninja rebases PIEs to 0x400000. An agent that takes an
address from the metadata view and passes it to the analysis gets `unknown symbol or address`.

### O10. `name_of("0x…")` raises a ctypes error (docs, all backends)

*(agent report)* `name_of("0x40f338")` raised
`ctypes.ArgumentError: argument 2: TypeError: 'str' object cannot be interpreted as an integer`.
The doc introduces `resolve(t), func(t), name_of(ea)` under "helpers accepting a name, `0x` string, or
integer address". All three workers take only an int for `name_of`.

### O11. The store reuses old databases silently

- gpt-updater's store entry predated this session: its staged file was dated Sep 29, and the very
  first overview already showed a `gpt_dump_table` rename that nobody in this session made. Nothing
  says a database came from an earlier session.
- Databases created before a worker fix keep their old analysis. The x86 database for the Hexagon
  file from this session was removed by hand, because the F7 check runs only at creation.

### O12. Overview size on large binaries (all backends)

node's overview was 1,881,963 characters and 25,820 lines, because it lists every function. The
`read` tool pages it (50 KB per page), but `db.view("overview")` returns all of it at once.

### O13. `dsm.get()` creates a reference that must be closed (docs)

In the lifecycle script, one `dsm.get()` whose result was discarded left `references: 1` on
gpt-updater after every visible handle had been closed. This is as documented ("Every open or get
owns one independent reference"), but the leak is easy to miss.

### O14. `disassembler.maxOpen` is soft (docs)

With `disassembler.maxOpen = 2` and three referenced databases, all three stayed open. Unreferenced
ones were evicted. The setting text says it "bounds" open databases.

### O15. IDA and Ghidra exec tracebacks (untested here)

`src/ida/worker.py:702` and `src/ghidra/worker.py:698` use `traceback.format_exc()`, so they very
likely show the F9 problem. Neither backend could be run on this host to confirm.

### Binary Ninja's own behaviour (not omp)

Recorded so nobody files these against omp:
- `strcpy` is untyped (`int64_t()`) while `printf`, `puts` and `fopen` get prototypes. It is missing
  from the `libc_aarch64.so.6` type library.
- A static stripped binary (`ldconfig`) gets no signature matching (`analysis.signatureMatcher.autorun`
  is false), so it has no `main` and every function is `sub_*`.
- `itype.so` is labelled "with debug_info" but its `.debug_info` is 0xc6 bytes; 34 types load either
  way.
- Decompiler artefacts the agents worked around, such as a dropped `x3` argument, sret results shown
  as uninitialized `entry_result`, and a bogus `this` on static members. The disassembly was always
  right.

## Verified working

- **`read`**
  - Metadata views for ELF and `.bndb` (`Binary Ninja database (.bndb) … database not opened`).
  - All analysis selectors (`overview`, pseudocode, `:asm`, `:imports`, `:exports`, `:strings`,
    `:xrefs:`).
  - C++ scoped names inside selectors (`rsi-cdn:CDN::RsiCdn::init:asm`,
    `rsi-cdn:xrefs:CDN::RsiCdn::init`).
  - `:@arm64` on a thin ELF is refused clearly (`is not a universal binary; drop :@arm64`).
  - The 41,178-line strings view is paged in 50 KB pages.
- **References**
  - `open`, `get`, `list`, `handle()` and `close()` behave as documented, including reference
    counts: open + get + open gives 3.
  - A closed handle raises an error.
  - A portable handle works across agents: the subagent's close left the parent's reference.
  - Two concurrent first opens of one binary give one unit with `references: 2`.
- **exec**
  - Captures stdout and stderr together; unicode and lone surrogates survive.
  - Returns 5 MB of output and a 2.3 MB repr.
  - `sys.exit` and `SystemExit` come back as errors and the worker survives.
  - Concurrent execs are serialized: a 2 s sleep, then the rest.
  - The namespace persists between calls.
  - A timeout interrupts a busy loop and a `sleep` at 3 s, and the database stays usable.
  - A failing or interrupted exec rolls back its undo-recorded edits.
- **Worker failure**
  - Code that swallows `KeyboardInterrupt`: after the 5 s grace, `Binary Ninja exec did not stop
    after interrupt; worker killed, changes since the last save are lost`.
  - `os._exit` gives `Binary Ninja worker connection for … dropped`.
  - Reopening gives a fresh namespace.
- **Edits and databases**
  - `rename`, `comment`, `set_type` and `make_function` round-trip and persist across reopen.
  - `rename` to `""` is rejected by the argument schema.
  - Unparsable declarations are rejected with Binary Ninja's clang diagnostics.
  - An in-place `.bndb` stays byte-identical after `close({save:false})`.
  - A non-database named `.bndb` is refused (`… is not a Binary Ninja database`).
  - An ELF named `.i64` gets the backend-mismatch message.
- **Lifecycle**
  - Releasing the last reference closes the database at once.
  - A retained reference survives `idleCloseSec = 5` with its namespace intact.
  - Dirty databases autosave after ~10 s idle.
- **Formats**
  - Kernel module: relocations applied, kernel imports listed.
  - `python.o`: `main` typed from DWARF as `int main(int argc, char** argv)`.
  - Static `ldconfig`: 995 functions, no imports.
  - QSEE TA: 230 functions.
  - node: open fails at 120 s with `Binary Ninja is still analyzing … the analysis continues in unit
    …`. It finished in the background, and later opens were instant.
  - A function Binary Ninja skipped falls back to disassembly with the reason
    (`ExceedFunctionAnalysisTimeSkipReason`).

## Performance (first open includes analysis)

| Binary | Size | First open | Note |
|---|---|---|---|
| gpt-updater | 18 KB | ~1 s | production |
| rdbg.ko | 16 KB | 4.2 s | production |
| ockp_ta.mbn | 84 KB | 5.3 s | production |
| rsi-cdn | 166 KB | 6.0 s | production; 579-line decompile in 0.13 s |
| itype.so | 586 KB | 15.5 s | production |
| busybox.nosuid | 576 KB | 22.8 s | production |
| ldconfig | 605 KB | 31.5 s | fixed-code path |
| libc-2.23.so | 1.2 MB | 37.3 s | production; overview of node took 2.2 s once open |
| node | 12.7 MB | over 120 s | open times out with a clear message; analysis completes in background |

## Changes in this tree (uncommitted)

- `packages/coding-agent/src/binja/worker.py`: F1 to F10.
- `packages/coding-agent/src/disasm/prelude-definition.ts`: F11.
- `packages/coding-agent/src/prompts/tools/dsm.md`: documents the reference types, auto names,
  ambiguity errors and demangled pattern matching.
- `packages/coding-agent/test/tools/binja-worker.test.ts`:
  - four new tests (references and names, section-less ELF, unsupported machine, cold AArch64
    disassembly);
  - main test extended (`data_…` resolve and rename, traceback shape).
- `packages/coding-agent/CHANGELOG.md`: entries under `[Unreleased]` → `Fixed`.

Housekeeping:
- The test edits made in the user's pre-existing gpt-updater database were reverted and saved.
- The x86 database for `a530_zap.elf` was deleted from `~/.omp/agent/bndbs`.
- Other databases created in the user's store are still there (about 200 MB; node's is 156 MB).
- The isolated daemon, its store, the scratch bun 1.4.4 and the harness have been removed. The case
  scripts and their captured output are kept in `/tmp/omp-dogfood/cases` (outputs in `cases/out/`).
- The installed omp binary still embeds the old worker. The fixes reach it only after a rebuild.

## Appendix: re-running the fixed-code path

The harness was deleted from the tree. To recreate it, save the following as
`packages/coding-agent/tmp-dsm-dogfood.ts` and run it with bun ≥ 1.4.4, which the source daemon
requires:

```ts
import { Settings } from "./src/config/settings";
import { closeDaemonClient } from "./src/daemon/client";
import { createDsmPrelude, releaseDsmReferences } from "./src/disasm/prelude-definition";
import { disposeAllVmContexts } from "./src/eval/js/context-manager";
import { executeJs } from "./src/eval/js/executor";
import { disposeAllKernelSessions, executePython } from "./src/eval/py/executor";
import type { ToolSession } from "./src/tools";

const [lang, file, sessionId = `dogfood-${crypto.randomUUID()}`, extra = "{}"] = process.argv.slice(2);
const code = await Bun.file(file).text();
const callbacks = new Set<() => void>();
const session: ToolSession = {
	cwd: process.cwd(),
	hasUI: false,
	getSessionFile: () => null,
	getSessionSpawns: () => null,
	settings: Settings.isolated({
		"disassembler.backend": "binja",
		"binja.installDir": "/opt/binaryninja",
		"tools.maxTimeout": 900,
		...JSON.parse(extra),
	}),
	registerDisposeCallback: callback => {
		callbacks.add(callback);
		return () => {
			callbacks.delete(callback);
		};
	},
};
const prelude = createDsmPrelude(session);
session.getEvalPreludes = () => [prelude];
try {
	const result =
		lang === "js"
			? await executeJs(code, { cwd: session.cwd, sessionId, session })
			: await executePython(code, { cwd: session.cwd, sessionId, toolSession: session, kernelMode: "per-call" });
	process.stdout.write(`${result.output}\n[exit ${result.exitCode}]\n`);
} finally {
	for (const callback of callbacks) callback();
	await releaseDsmReferences(session);
	await Promise.all([disposeAllVmContexts(), disposeAllKernelSessions()]);
	closeDaemonClient();
	process.exit(0);
}
```

```sh
cd packages/coding-agent
OMP_DAEMON_DIR=/tmp/omp-dogfood/daemon PI_CODING_AGENT_DIR=/tmp/omp-dogfood/agent \
  bun tmp-dsm-dogfood.ts js /tmp/omp-dogfood/cases/lifecycle.js life '{"disassembler.maxOpen": 2}'
```

What each case covers:

| Case | Covers | Issues |
|---|---|---|
| `smoke.js` | xref types, callers, `data_…` names | F1, F4 |
| `lifecycle.js` | get/list/handles, symlinked paths, `maxOpen` | O3, O13, O14, F11 |
| `messages.js` | open/get error messages | F11 |
| `exec.js`, `exec2.js` | exit, interrupts, worker death, output sizes, concurrency | — |
| `tb.js` | traceback shape, cold AArch64 disassembly | F8, F9 |
| `mutations.py` | rename/comment/set_type/make_function edge cases | O1, O2 |
| `helpers.py` | resolve, regex and byte-range edge cases; static and DWARF objects | — |
| `autosave.js` | autosave vs `close({save:false})` | O4 |
| `idle.js` | idle close and pinned references | — |
| `race.js` | concurrent first opens | — |
| `perf.py`, `prof*.py` | xref timing on libc | F3 |
| `flow.py` | a realistic string → callers walk | — |
