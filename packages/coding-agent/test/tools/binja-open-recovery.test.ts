import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { daemonClient } from "../../src/daemon/client";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DISASM_BACKENDS } from "../../src/disasm/backend";
import { DISASM_UNIT_KIND, disasmUnitKey } from "../../src/disasm/protocol";
import { locateDatabase } from "../../src/disasm/store";
import { sha256File } from "../../src/utils/file-hash";
import { binjaPublicEnabled, stageBinjaSample, useBinjaPublic } from "../fixtures/binja-public";

// Derive the store identity as the client does, but only construct test artifacts beneath the fixture's agent dir.
async function managedLocation(agentDir: string, binary: string) {
	const backend = DISASM_BACKENDS.binja;
	const { id, stagedPath } = await locateDatabase(backend, binary);
	const dir = path.join(agentDir, backend.storeDir, id);
	const name = path.basename(stagedPath);
	return { id, dir, name, database: path.join(dir, backend.databaseName(name)) };
}

// File locks may keep a directory entry even after the writer has released the lock.
async function storeFiles(dir: string): Promise<string[]> {
	return (await fs.readdir(dir)).filter(name => name !== "db.lock").sort();
}

describe.skipIf(!binjaPublicEnabled)("Binary Ninja public open recovery", () => {
	const withBinja = useBinjaPublic();

	it.serial(
		"refuses non-inputs before starting a unit, but checks an apparent user database in the worker",
		() =>
			withBinja(async t => {
				const binary = await stageBinjaSample(t.cwd);
				const ida = path.join(t.cwd, "wrong-backend.i64");
				await Bun.write(ida, "not an input for Binary Ninja");
				await expect(t.js("await dsm.get()")).rejects.toThrow(/No database is open/);
				await expect(t.js('await dsm.open("missing")')).rejects.toThrow(/No such file: missing/);
				await expect(t.js('await dsm.open("sample.c")')).rejects.toThrow(
					/Not an executable or supported database: sample\.c/,
				);
				await expect(t.py(`await dsm.open(${JSON.stringify(ida)})`)).rejects.toThrow(
					/IDA database .*wrong-backend\.i64.*set disassembler\.backend to ida/,
				);
				const daemon = await daemonClient();
				expect((await daemon.request({ op: "list", kind: DISASM_UNIT_KIND })).units).toEqual([]);

				// The SDK can load these bytes as a binary; that must not turn this user-owned file into a database.
				const impostor = path.join(t.cwd, "impostor.bndb");
				await fs.copyFile(binary, impostor);
				const digest = await sha256File(impostor);
				const handle = await t.js('globalThis.healthy = await dsm.open("sample"); print(healthy.handle());');
				await expect(t.read(`${impostor}:overview`)).rejects.toThrow(
					/impostor\.bndb is not a Binary Ninja database/,
				);
				expect(await sha256File(impostor)).toBe(digest);
				await expect(t.js('await dsm.get("impostor.bndb")')).rejects.toThrow(
					/No open database matches impostor\.bndb/,
				);
				expect(JSON.parse(await t.js("print(JSON.stringify((await dsm.list()).map(db => db.handle)))"))).toEqual([
					handle,
				]);
				expect(await t.js('print(await healthy.view("strings"))')).toContain("round trip");
			}),
		120_000,
	);

	it.serial(
		"does not publish a managed database or expose a reference for an unsupported ELF machine",
		() =>
			withBinja(async t => {
				const binary = await stageBinjaSample(t.cwd);
				const unsupported = path.join(t.cwd, "unknown-machine");
				const bytes = await Bun.file(binary).bytes();
				expect(bytes.subarray(0, 4)).toEqual(Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
				// EM_QDSP6: the SDK can otherwise load the Hexagon ELF under an incorrect architecture.
				new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(18, 164, bytes[5] === 1);
				await Bun.write(unsupported, bytes);
				const loc = await managedLocation(t.agentDir, unsupported);
				await expect(t.py(`await dsm.open(${JSON.stringify(unsupported)})`)).rejects.toThrow(
					/no architecture for .*unknown-machine: ELF machine 164/,
				);
				expect(await storeFiles(loc.dir)).toEqual([loc.name]);
				await expect(t.js(`await dsm.get(${JSON.stringify(loc.id)})`)).rejects.toThrow(/No open database matches/);
				expect(await t.js("print(JSON.stringify(await dsm.list()))")).toBe("[]");
				expect(await t.read(`${binary}:strings`)).toContain("round trip");
			}),
		120_000,
	);

	it.serial(
		"retries the same managed identity and publishes a usable database once an obstruction is removed",
		() =>
			withBinja(async t => {
				const binary = await stageBinjaSample(t.cwd);
				const digest = await sha256File(binary);
				const loc = await managedLocation(t.agentDir, binary);
				// The store routes ANY entry ending in .bndb to the worker as an existing database. A directory
				// at that name obstructs it even as root; a .part planted up front would be swept before creation.
				await fs.mkdir(loc.database, { recursive: true });
				try {
					await expect(t.js('await dsm.open("sample")')).rejects.toThrow(
						/Binary Ninja cannot open [^\n]*sample\.bndb|sample\.bndb is not a Binary Ninja database/,
					);
					await expect(t.js('await dsm.get("sample")')).rejects.toThrow(/No open database matches sample/);
					expect((await fs.stat(loc.database)).isDirectory()).toBe(true);
				} finally {
					await fs.rmdir(loc.database);
				}
				expect(await storeFiles(loc.dir)).toEqual([loc.name]);

				// A failed unit lingers so other waiters can receive its original error. Wait for its actual exit,
				// not a sleep or a retry against a fresh basename/hash that would bypass it.
				const daemon = await daemonClient();
				const unit = { kind: DISASM_UNIT_KIND, scope: GLOBAL_SCOPE, key: disasmUnitKey("binja", loc.id) };
				expect((await daemon.request({ op: "wait", unit, for: "exit", timeoutMs: 30_000 })).matched).toBe(true);
				const recovered = await t.py(`db = await dsm.open(${JSON.stringify(binary)})
try:
    print(db.id, db.path, await db.view("overview"), sep="\\n")
finally:
    await db.close(save=False)`);
				expect(recovered.split("\n").slice(0, 2)).toEqual([loc.id, loc.database]);
				expect(recovered).toContain(`sha256 ${digest}`);
				expect(await sha256File(binary)).toBe(digest);
				expect(await storeFiles(loc.dir)).toEqual([loc.name, path.basename(loc.database)].sort());
				// Open the final file in place after the last release; a live worker alone cannot satisfy this read.
				expect(`${await t.read(`${loc.database}:xrefs:first_letter`)}\n`).toContain("  CALL  in main\n");
			}),
		120_000,
	);
});
