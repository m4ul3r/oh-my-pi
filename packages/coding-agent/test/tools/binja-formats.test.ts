import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";
import { type BinjaPublicTest, useBinjaPublic } from "../fixtures/binja-public";

const slices = [
	{ arch: "x86_64", bnArch: "x86_64", symbol: "intel_marker", code: "movl $29, %eax\nret", bytes: "b81d000000" },
	{ arch: "arm64", bnArch: "aarch64", symbol: "arm_marker", code: "mov w0, #43\nret", bytes: "60058052" },
] as const;

async function stageUniversal(cwd: string) {
	const binary = path.join(cwd, "universal.o");
	const objects = await Promise.all(
		slices.map(async ({ arch, symbol, code }) => {
			const source = path.join(cwd, `${arch}.s`);
			const object = path.join(cwd, `${arch}.o`);
			// BN's Mach-O object loader omits symbols whose section-relative value is zero.
			// Give the marker a nonzero offset; its bytes and architecture remain independent slice oracles.
			await Bun.write(
				source,
				`.text\n.globl _leader\n_leader:\nnop\nret\n.globl _${symbol}\n.p2align 2\n_${symbol}:\n${code}\n`,
			);
			await $`clang -target ${`${arch}-apple-macos11`} -c ${source} -o ${object}`.quiet();
			return object;
		}),
	);
	const lipo = Bun.which("llvm-lipo") ?? "llvm-lipo-18";
	await $`${lipo} -create ${objects} -output ${binary}`.quiet();
	return binary;
}

// Assemble the import descriptors themselves: linking two ordinary import libraries would
// let the linker satisfy both references with the first library's definition of the name.
const modules = ["alder", "birch"];
async function stagePe(cwd: string) {
	const source = path.join(cwd, "imports.s");
	const binary = path.join(cwd, "imports.exe");
	const descriptors = modules.map(mod => {
		const names = mod === "alder" ? ["shared_probe", "unique_probe"] : ["shared_probe"];
		const thunks = names.map(name => `.rva hint_${name}\n.long 0`).join("\n");
		return `.section .idata$2,"dw"
.rva ilt_${mod}
.long 0, 0
.rva dll_${mod}, iat_${mod}
.section .idata$4,"dw"
ilt_${mod}:
${thunks}
.quad 0
.section .idata$5,"dw"
iat_${mod}:
${thunks}
.quad 0
.section .idata$7,"dw"
dll_${mod}: .asciz "${mod}.dll"`;
	});
	// MinGW ld adds the null import descriptor and sets the import/IAT data-directory RVAs.
	await Bun.write(
		source,
		`.text
.globl entry
entry:
movq iat_alder(%rip), %rax
addq iat_birch(%rip), %rax
ret
${descriptors.join("\n")}
.section .idata$6,"dw"
hint_shared_probe: .short 0
.asciz "shared_probe"
.p2align 1
hint_unique_probe: .short 0
.asciz "unique_probe"
`,
	);
	await $`x86_64-w64-mingw32-gcc -nostdlib -Wl,-e,entry,--subsystem,console,--no-insert-timestamp,--strip-all ${source} -o ${binary}`.quiet();
	return binary;
}

/** Run a read-only query on the explicitly selected public reference, returning Python's JSON output. */
async function query(t: BinjaPublicTest, ref: string, expression: string) {
	const code = `import json\nprint(json.dumps(${expression}))`;
	const output = await t.js(`{
		const db = await dsm.open(${JSON.stringify(ref)});
		let result;
		try { result = await db.exec(${JSON.stringify(code)}); }
		finally { await db.close({ save: false }); }
		if (result.error) throw new Error(result.error);
		print(result.output.trim());
	}`);
	return JSON.parse(output);
}

describe.skipIf(process.env.OMP_TEST_BINJA_FORMATS !== "1")("Binary Ninja public cross-format analysis", () => {
	const withBinja = useBinjaPublic();

	it.serial(
		"inspects universal metadata without opening a database and analyzes the named slice",
		() =>
			withBinja(async t => {
				const binary = await stageUniversal(t.cwd);
				for (const { arch } of slices) {
					const metadata = await t.read(`${binary}:@${arch}`);
					expect(metadata).toContain(`selected ${arch} (explicit)`);
					expect(metadata).toContain(`architecture ${arch}`);
				}
				const list = "print(JSON.stringify(await dsm.list()))";
				expect(JSON.parse(await t.js(list))).toEqual([]);
				await expect(t.js(`await dsm.open(${JSON.stringify(`${binary}:@ppc`)})`)).rejects.toThrow(/no ppc slice/i);
				expect(JSON.parse(await t.js(list))).toEqual([]);

				for (const { arch, bnArch, symbol, bytes } of slices) {
					const ref = `${binary}:@${arch}`;
					const assembly = await t.read(`${ref}:${symbol}:asm`);
					const [actualArch, ea, prefix] = await query(
						t,
						ref,
						`[bv.arch.name, hex(resolve('${symbol}')), read_bytes('${symbol}', ${bytes.length / 2}).hex()]`,
					);
					expect(actualArch).toBe(bnArch);
					expect(prefix).toBe(bytes);
					expect(assembly).toMatch(new RegExp(`\\b${ea}\\s+mov\\b`, "i"));
				}
			}),
		120_000,
	);

	it.serial(
		"navigates PE import references by DLL and refuses an ambiguous bare name",
		() =>
			withBinja(async t => {
				const binary = await stagePe(t.cwd);
				const listing = await t.read(`${binary}:imports`);
				const [entry, imports, resolved] = await query(
					t,
					binary,
					`[bv.entry_point, [[hex(ea), mod.lower().removesuffix('.dll'), name] for ea, mod, name in imports('_probe$')],
					  [hex(resolve(s)) for s in ('ALDER.DlL!shared_probe', 'BiRcH!shared_probe', 'unique_probe')]]`,
				);
				expect(imports).toHaveLength(3);
				// The two RIP-relative reads start at the PE entry point and seven bytes later.
				const sites = [entry, entry + 7].map(ea => `0x${ea.toString(16)}`);
				for (const [i, mod] of modules.entries()) {
					const row = listing.match(new RegExp(`\\b(0x[\\da-f]+)  (${mod}(?:\\.dll)?!shared_probe)$`, "im"));
					if (!row) throw new Error(`Missing ${mod}!shared_probe in:\n${listing}`);
					const [, slot, selector] = row;
					expect(imports).toContainEqual([slot, mod, "shared_probe"]);
					expect(resolved[i]).toBe(slot);
					for (const target of [selector, slot]) {
						const xrefs = await t.read(`${binary}:xrefs:${target}`);
						expect(xrefs).toContain(`${sites[i]}  DATA`);
						expect(xrefs).not.toContain(sites[1 - i]);
					}
				}
				expect(imports).toContainEqual([resolved[2], "alder", "unique_probe"]);

				await expect(t.read(`${binary}:xrefs:wrong.dll!unique_probe`)).rejects.toThrow(/unknown symbol or address/);
				await expect(t.read(`${binary}:xrefs:alder!UNIQUE_PROBE`)).rejects.toThrow(/unknown symbol or address/);
				const ambiguous = t.read(`${binary}:xrefs:shared_probe`);
				for (const mod of modules) {
					await expect(ambiguous).rejects.toThrow(new RegExp(`\\b${mod}(?:\\.dll)?!shared_probe\\b`));
				}
			}),
		120_000,
	);
});
