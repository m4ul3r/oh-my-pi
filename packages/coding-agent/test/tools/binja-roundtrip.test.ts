/** Run with OMP_TEST_BINJA_ROUNDTRIP=1. OMP_BINJA_ROUNDTRIP_CASES adds read-only inputs with known call edges. */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { sha256File } from "../../src/utils/file-hash";
import { binjaCorpus, binjaPublicEnabled, stageBinjaSample, useBinjaPublic } from "../fixtures/binja-public";

const renamed = "omp_roundtrip_renamed";

describe.skipIf(!binjaPublicEnabled)("Binary Ninja public round trip", () => {
	const withBinja = useBinjaPublic();
	const samples = [{ path: undefined, caller: "main", callee: "first_letter" }, ...binjaCorpus];
	for (const { path: source, caller, callee } of samples) {
		it.serial(
			`shares a rename across eval owners and a cold reopen: ${source ?? "compiled ELF"}`,
			() =>
				withBinja(async ({ cwd, agentDir, read, js, py }) => {
					const binary = await stageBinjaSample(cwd, source);
					const digest = await sha256File(binary);
					expect(await read("sample")).toContain(`file size ${Bun.file(binary).size} bytes`);
					expect(await js("print(JSON.stringify(await dsm.list()))")).toBe("[]");
					expect(await read("sample:overview")).toContain(`sha256 ${digest}`);
					const xrefs = `xrefs:${callee}`;
					expect(`${await read(`sample:${xrefs}`)}\n`).toContain(`  CALL  in ${caller}\n`);

					const handle = await js('globalThis.db = await dsm.open("sample"); print(db.handle());');
					const address = await py(
						`ref = await dsm.open(${JSON.stringify(handle)})
try:
    edit = await ref.rename(${JSON.stringify(caller)}, "${renamed}")
    print(edit["ea"])
finally:
    await ref.close(save=False)`,
					);
					expect(address).toMatch(/^0x[0-9a-f]+$/);
					expect(`${await js(`print(await db.view(${JSON.stringify(xrefs)}))`)}\n`).toContain(
						`  CALL  in ${renamed}\n`,
					);

					// Neither close requests saving: the cold read must observe the explicit save.
					const saved = await js(
						"const saved = await db.save(); await db.close({save: false}); print(saved.path);",
					);
					expect(path.extname(saved)).toBe(".bndb");
					expect(saved.startsWith(agentDir + path.sep)).toBe(true);
					await expect(js(`await dsm.open(${JSON.stringify(handle)})`)).rejects.toThrow(/handle has expired/i);
					const coldName = await js(`const cold = await dsm.open(${JSON.stringify(saved)});
let lookup;
try { lookup = await cold.exec("name_of(${address})"); }
finally { await cold.close({save: false}); }
if (lookup.error) throw new Error(lookup.error);
print(lookup.value);`);
					expect(coldName).toBe(`'${renamed}'`);
					expect(await sha256File(binary)).toBe(digest);
				}),
			120_000,
		);
	}
});
