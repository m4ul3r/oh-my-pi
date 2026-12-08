import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";
import { useBinjaPublic } from "../fixtures/binja-public";

async function stageBundle(cwd: string) {
	// A direct call needs a stub that jumps through the lazy pointer. The data load
	// needs only a GOT entry. Neither import needs an SDK or a provider at link time.
	await Bun.write(
		path.join(cwd, "fixture.s"),
		`.text
.globl _caller
_caller:
 pushq %rbp
 movq %rsp, %rbp
 callq _service
 popq %rbp
 retq
.globl _reader
_reader:
 movq _setting@GOTPCREL(%rip), %rax
 movl (%rax), %eax
 retq
`,
	);
	await $`clang -target x86_64-apple-macos11 -c fixture.s -o fixture.o`.cwd(cwd).quiet();
	// Set LD64_LLD to the linker executable if it is installed under another name.
	const ld = process.env.LD64_LLD ?? Bun.which("ld64.lld") ?? "ld64.lld-16";
	await $`${ld} -arch x86_64 -platform_version macos 11.0 11.0 -bundle -undefined dynamic_lookup -o fixture.bundle fixture.o`
		.cwd(cwd)
		.quiet();
	return path.join(cwd, "fixture.bundle");
}

describe.skipIf(process.env.OMP_TEST_BINJA_FORMATS !== "1")("Binary Ninja Mach-O import navigation", () => {
	const withBinja = useBinjaPublic();

	it.serial(
		"follows a call to its stub and the stub to its pointer, without inventing a stub for imported data",
		() =>
			withBinja(async t => {
				const binary = await stageBundle(t.cwd);
				const listing = await t.read(`${binary}:imports`);
				const service = /\b(0x[\da-f]+)  _service  \[pointer slot; call stub (0x[\da-f]+)\]$/m.exec(listing);
				const setting = /\b(0x[\da-f]+)  _setting  \[pointer slot\]$/m.exec(listing);
				if (!service || !setting) throw new Error(`Missing Mach-O import roles:\n${listing}`);
				const [, slot, stub] = service;
				const [, data] = setting;
				expect(slot).not.toBe(stub);

				async function xrefs(selector: string, address: string, role: string, reference: string) {
					const view = await t.read(`${binary}:xrefs:${selector}`);
					const header = view.split("\n").find(line => line.includes("xrefs to"));
					expect(header).toContain(address);
					expect(header).toContain(role);
					expect(view).toContain(reference);
				}
				await xrefs("_service", stub, "call stub", "  CALL  in _caller");
				await xrefs(stub, stub, "call stub", "  CALL  in _caller");
				await xrefs(slot, slot, "pointer slot", `${stub}  CODE  in _service`);
				await xrefs(data, data, "pointer slot", "  DATA  in _reader");
				const ordinary = await t.read(`${binary}:xrefs:_reader`);
				const header = ordinary.split("\n").find(line => line.includes("xrefs to"));
				expect(header).toContain("_reader");
				expect(header).not.toMatch(/pointer slot|call stub/);

				// Presentation must not change the primary addresses or add synthetic references.
				const check = `rows = imports('!_(service|setting)$')
assert sorted(rows) == sorted([(${slot}, '', '_service'), (${data}, '', '_setting')]), rows
call, = xrefs_to(${stub})
assert call['func'] == '_caller' and call['type'] == 'CALL' and func(call['from']).name == '_caller', call
assert xrefs_to(${slot}) == [{'from': ${stub}, 'type': 'CODE', 'func': '_service'}]
assert xrefs_to(${data}) == [{'from': resolve('_reader'), 'type': 'DATA', 'func': '_reader'}]`;
				await t.js(`{
					const db = await dsm.open(${JSON.stringify(binary)});
					try {
						const result = await db.exec(${JSON.stringify(check)});
						if (result.error) throw new Error(result.error);
					} finally { await db.close({ save: false }); }
				}`);
			}),
		120_000,
	);
});
