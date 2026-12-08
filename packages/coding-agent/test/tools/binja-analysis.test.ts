import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";
import { type BinjaPublicTest, binjaPublicEnabled, useBinjaPublic } from "../fixtures/binja-public";

async function buildCatalog(cwd: string) {
	await Bun.write(
		path.join(cwd, "catalog.c"),
		`#include <stdio.h>
const char omp_title[] = "catalog card";
unsigned char omp_tag[] = {0, 0x31, 0xff, 0x41};
int omp_report(const char *s) { return puts(s) + omp_tag[0]; }
int main(void) { return omp_report(omp_title); }
`,
	);
	// Both the nop and the return are valid entry points. Only the first has a symbol.
	await Bun.write(
		path.join(cwd, "unused.S"),
		`.text
.globl omp_dual_entry
.type omp_dual_entry,%function
omp_dual_entry:
nop
ret
.size omp_dual_entry, .-omp_dual_entry
.section .note.GNU-stack,""
`,
	);
	await $`cc -O0 -rdynamic -o catalog catalog.c unused.S`.cwd(cwd).quiet();
	return path.join(cwd, "catalog");
}

/** Run in the retained handle's worker; surface its Python traceback at the test assertion. */
function exec(t: BinjaPublicTest, code: string) {
	return t.js(`{ const result = await db.exec(${JSON.stringify(code)});
if (result.error) throw new Error(result.error);
print(result.output.trim()); }`);
}

describe.skipIf(!binjaPublicEnabled)("Binary Ninja public analysis", () => {
	const withBinja = useBinjaPublic();

	it.serial(
		"follows a catalog entry from exported bytes through main's call to the imported printer",
		() =>
			withBinja(async t => {
				const binary = await buildCatalog(t.cwd);
				await t.js('globalThis.db = await dsm.open("catalog");');
				const facts = JSON.parse(
					await exec(
						t,
						`import json
from inspect import signature
# The signature shown to an analyst must describe the byte reader they actually call below.
assert any(line.startswith('read_bytes' + str(signature(read_bytes)) + ':') for line in help_binja().splitlines())
(report, report_name), = functions('^OMP_REPORT$')
(title, text), = strings('^CATALOG CARD$')
(slot, _, printer), = imports('!puts$')
assert resolve(report_name) == report and name_of(report) == 'omp_report'
assert resolve('omp_title') == title and read_bytes(title, len(text) + 1) == b'catalog card\\x00'
tag = resolve('omp_tag')
assert read_bytes(hex(tag), 4) == bytes.fromhex('00 31 ff 41')
dump = hexdump(tag, 4)
assert dump.startswith(hex(tag)) and '00 31 ff 41' in dump and '|.1.A|' in dump
site, = (r['from'] for r in xrefs_to(report) if r['func'] == 'main' and r['type'] == 'CALL')
assert func(hex(site)).name == 'main'
assert any(r['type'] == 'CALL' and r['to'] == report for r in xrefs_from(site))
assert 'main' in callers(report) and printer in callees(report) and report_name in callers(printer)
instruction = next(s for s in asm(site).splitlines() if s.startswith(hex(site) + ' ') and report_name in s)
call = next(s.strip() for s in pseudocode(site).splitlines() if 'omp_report(' in s)
print(json.dumps(dict(report=hex(report), title=hex(title), slot=hex(slot), site=hex(site), instruction=instruction, call=call)))`,
					),
				);

				const exports = await t.read(`${binary}:exports`);
				expect(exports).toContain(`${facts.report}  omp_report`);
				expect(exports).toContain(`${facts.title}  omp_title`);
				expect(await t.read(`${binary}:imports`)).toContain(`${facts.slot}  puts`);
				expect(await t.read(`${binary}:strings`)).toContain(`${facts.title}  "catalog card"`);
				expect(await t.read(`${binary}:main:asm`)).toContain(facts.instruction);
				expect(await t.read(`${binary}:${facts.site}`)).toContain(facts.call);
			}),
		120_000,
	);

	it.serial(
		"marks an alternate entry point and persists annotations made across eval owners",
		() =>
			withBinja(async t => {
				await buildCatalog(t.cwd);
				const handle = await t.js('globalThis.db = await dsm.open("catalog"); print(db.handle());');
				const spare = await exec(
					t,
					`start = resolve('omp_dual_entry')
alternate = start + bv.get_instruction_length(start)
assert alternate > start and bv.get_function_at(alternate) is None
print(hex(alternate))`,
				);
				// A failed trial annotation must not leave a function behind for the subsequent creation.
				const trial = `old_width = bv.get_data_var_at(resolve('omp_tag')).type.width
trial_width = 1 if old_width != 1 else 2
make_function(${spare})
set_type('omp_tag', 'uint8_t' if trial_width == 1 else 'uint16_t')
comment(${spare}, 'trial')
assert func(${spare}).comment == 'trial' and bv.get_data_var_at(resolve('omp_tag')).type.width == trial_width
print('trial applied')
raise ValueError('discard trial')`;
				const failed = JSON.parse(await t.js(`print(JSON.stringify(await db.exec(${JSON.stringify(trial)})))`));
				expect(failed).toMatchObject({
					output: "trial applied\n",
					error: expect.stringContaining("ValueError: discard trial"),
				});
				expect(
					await exec(
						t,
						`print(bv.get_function_at(${spare}) is None and bv.get_data_var_at(resolve('omp_tag')).type.width == old_width)`,
					),
				).toBe("True");
				const created = JSON.parse(
					await t.js(`print(JSON.stringify(await db.makeFunction(${JSON.stringify(spare)})));`),
				);
				expect(created.ea).toBe(spare);
				await t.js(`await db.setType('omp_report', 'uint64_t omp_report(const char *catalog_title)');`);
				await t.py(`ref = await dsm.open(${JSON.stringify(handle)})
try:
    await ref.comment(${JSON.stringify(spare)}, 'Unused return', repeatable=True)
    await ref.set_type('omp_tag', 'uint16_t')
    renamed = await ref.exec("rename(${spare}, 'omp_unused_return')")
    if renamed['error']: raise RuntimeError(renamed['error'])
finally:
    await ref.close(save=False)`);
				// Reopen the saved database, not the source or a second live handle.
				await t.js(
					`const saved = await db.save(); await db.close({save: false}); db = await dsm.open(saved.path);`,
				);
				const saved = JSON.parse(
					await exec(
						t,
						`import json
wait_analysis()
f = func('omp_unused_return')
t = func('omp_report').type
print(json.dumps([hex(f.start), f.comment, f.get_comment_at(f.start), str(bv.get_data_var_at(resolve('omp_tag')).type), t.return_value.width, t.parameters[0].name]))`,
					),
				);
				expect(saved).toEqual([spare, "Unused return", "Unused return", "uint16_t", 8, "catalog_title"]);
				expect(await t.js(`print(await db.view('omp_unused_return:asm'));`)).toMatch(/\bret[nq]?\b/i);
			}),
		120_000,
	);
});
