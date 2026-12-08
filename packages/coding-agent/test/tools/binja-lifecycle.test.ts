import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { $ } from "bun";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { findOpenDatabase } from "../../src/disasm/client";
import { DISASM_UNIT_KIND, disasmUnitKey } from "../../src/disasm/protocol";
import { cfgDisasmIdleCloseSec, cfgDisasmMaxOpen } from "../../src/disasm/settings";
import { type BinjaPublicTest, binjaPublicEnabled, stageBinjaSample, useBinjaPublic } from "../fixtures/binja-public";
import { daemonLockHeld, waitFor } from "../fixtures/daemon-harness";

/** Pin the processes named by a fresh, authenticated connection to this case's daemon, not a cached client/PID. */
async function privateProcesses(t: BinjaPublicTest, id: string) {
	expect(process.env[DAEMON_DIR_ENV]).toBe(t.daemon.dir);
	expect(process.env[DAEMON_TCP_ENV]).toBeUndefined();
	const probe = await probeDaemon();
	if (!probe) throw new Error("Private daemon is not running");
	try {
		const { unit } = await probe.request({
			op: "describe",
			unit: { kind: DISASM_UNIT_KIND, scope: GLOBAL_SCOPE, key: disasmUnitKey("binja", id) },
		});
		const daemon = Process.fromPid(probe.welcome.daemon.pid);
		const [pid] = unit.pids;
		const worker = pid === undefined ? null : Process.fromPid(pid);
		if (!daemon || !worker || worker.ppid !== daemon.pid) {
			throw new Error(`Cannot identify private worker for ${id}`);
		}
		return { daemon, worker, unitId: unit.id };
	} finally {
		probe.close();
	}
}

describe.skipIf(!binjaPublicEnabled)("Binary Ninja public database lifecycle", () => {
	const withBinja = useBinjaPublic();

	it.serial(
		"re-adopts the edited BinaryView and its live Python namespace through the pre-crash portable handle",
		() =>
			withBinja(async t => {
				await stageBinjaSample(t.cwd);
				const id = await t.js(`const owner = await dsm.open("./sample"); print(owner.id);`);
				const { daemon, worker } = await privateProcesses(t, id);
				// Only the detached worker can retain pre_crash_ea: it is not serialized into a BNDB.
				const handle = await t.js(`
					const setup = await owner.exec("pre_crash_ea = resolve('first_letter')");
					if (setup.error) throw new Error(setup.error);
					await owner.rename("first_letter", "adopted_letter");
					print(owner.handle());
				`);
				t.daemon.track(daemon.pid, worker.pid);
				// Stop the shared control connection from racing our restart. This leaves the owner's tunnel alone.
				await closeDaemonClient();
				expect(daemon.signal(os.constants.signals.SIGKILL)).toBe(true);
				await waitFor(() => !daemonLockHeld(), "private daemon to release its lock");
				await waitFor(
					() => findOpenDatabase("binja", id),
					"replacement daemon to re-adopt the open database",
					40_000,
				);

				// The dead tunnel lost its lease. A different owner can still borrow the original incarnation.
				await expect(t.js(`await owner.view("main")`)).rejects.toThrow(/closed or expired/);
				expect(
					await t.py(`borrowed = await dsm.open(${JSON.stringify(handle)})
try:
    result = await borrowed.exec("print(name_of(pre_crash_ea))")
    print(result["error"] or result["output"].strip())
finally:
    await borrowed.close(save=False)`),
				).toBe("adopted_letter");
			}),
		120_000,
	);

	it.serial(
		"refuses a second writer and discards edits only after the final independent reference closes without saving",
		() =>
			withBinja(async t => {
				await stageBinjaSample(t.cwd);
				const originalHandle = await t.js(`const owner = await dsm.open("./sample"); print(owner.handle());`);
				// Opening the managed BNDB in place would give the same physical file a second writer.
				await expect(t.js(`await dsm.open(owner.path)`)).rejects.toThrow("is in use by another process");
				const observed = await t.js(`
					const saved = await owner.rename("first_letter", "checkpoint_letter");
					await owner.save();
					const borrowed = await dsm.get(owner.id);
					let countsAndEdit;
					try {
						const [both] = await dsm.list();
						await owner.close({save: false});
						const [remaining] = await dsm.list();
						const live = await borrowed.rename(saved.ea, "discarded_letter");
						countsAndEdit = [both.references, remaining.references, live.old, live.new];
					} finally { await borrowed.close({save: false}); }
					print(JSON.stringify(countsAndEdit));
				`);
				expect(JSON.parse(observed)).toEqual([2, 1, "checkpoint_letter", "discarded_letter"]);
				await expect(t.js(`await dsm.open(${JSON.stringify(originalHandle)})`)).rejects.toThrow(
					"handle has expired",
				);
				const reopened = await t.js(`
					const cold = await dsm.open("./sample");
					let result;
					try { result = await cold.exec("print(name_of(" + saved.ea + "))"); }
					finally { await cold.close({save: false}); }
					print(result.error || result.output.trim());
				`);
				// Neither a warm view (discarded_letter) nor reanalysis of raw bytes (first_letter).
				expect(reopened).toBe("checkpoint_letter");
			}),
		120_000,
	);

	it.serial(
		"recovers the idle autosave from the BNDB after its still-retained worker is killed without a saving close",
		() =>
			withBinja(async t => {
				await stageBinjaSample(t.cwd);
				const id = await t.js(`const owner = await dsm.open("./sample"); print(owner.id);`);
				const { worker, unitId } = await privateProcesses(t, id);
				const observer = await findOpenDatabase("binja", id);
				if (!observer) throw new Error(`Cannot observe autosave of ${id}`);
				await t.js(`const edit = await owner.rename("first_letter", "autosaved_letter"); print(edit.ea);`);
				// Host status, not a worker request: polling it neither dirties the view nor resets its idle timer.
				expect((await observer.refresh()).dirty).toBe(true);
				await waitFor(async () => !(await observer.refresh()).dirty, "idle autosave to finish", 30_000);
				t.daemon.track(worker.pid);
				expect(worker.signal(os.constants.signals.SIGKILL)).toBe(true);
				const { matched } = await (
					await daemonClient()
				).request({
					op: "wait",
					unit: unitId,
					for: "exit",
					timeoutMs: 10_000,
				});
				expect(matched).toBe(true);
				await expect(t.js(`await dsm.open(owner.handle())`)).rejects.toThrow("handle has expired");
				// Open the actual .bndb in place, not the executable, so a missing snapshot cannot be rebuilt.
				const recovered = await t.js(`
					const cold = await dsm.open(owner.path);
					let result;
					try { result = await cold.exec("print(name_of(" + edit.ea + "))"); }
					finally { await cold.close({save: false}); }
					print(result.error || result.output.trim());
				`);
				expect(recovered).toBe("autosaved_letter");
			}),
		120_000,
	);

	it.serial(
		"evicts and idle-closes read-only views while a retained edit survives until omp ps stop",
		() =>
			withBinja(async t => {
				const binary = await stageBinjaSample(t.cwd);
				const cached = path.join(t.cwd, "cached");
				const incoming = path.join(t.cwd, "incoming");
				await Promise.all([fs.copyFile(binary, cached), fs.copyFile(binary, incoming)]);
				cfgDisasmMaxOpen.set(t.settings, 2);
				cfgDisasmIdleCloseSec.set(t.settings, 2);
				const pinned = await t.js(`globalThis.owner = await dsm.open("sample"); print(owner.handle());`);
				// Only the cap, not an idle timeout, can remove this read-only database.
				cfgDisasmIdleCloseSec.set(t.settings, 0);
				await t.read(`${cached}:overview`);
				const evicted = await t.js(
					`print((await dsm.list()).find(row => row.ref === ${JSON.stringify(cached)}).handle);`,
				);
				await expect(t.js("await dsm.get()")).rejects.toThrow(/multiple databases open/i);

				cfgDisasmIdleCloseSec.set(t.settings, 2);
				await t.read(`${incoming}:overview`);
				await expect(t.js(`await dsm.open(${JSON.stringify(evicted)})`)).rejects.toThrow(/handle has expired/i);
				const client = await daemonClient();
				const { units } = await client.request({ op: "list", kind: DISASM_UNIT_KIND, scope: GLOBAL_SCOPE });
				const idle = units.find(unit => unit.label === `Binary Ninja ${incoming}`);
				const active = units.find(unit => unit.label === `Binary Ninja ${binary}`);
				if (!idle || !active) throw new Error("Missing Binary Ninja unit in the private daemon");
				expect((await client.request({ op: "wait", unit: idle.id, for: "exit", timeoutMs: 20_000 })).matched).toBe(
					true,
				);
				expect(JSON.parse(await t.js("print(JSON.stringify((await dsm.list()).map(db => db.handle)));"))).toEqual([
					pinned,
				]);
				const database = await t.js(`const last = await dsm.get();
try { await last.rename("first_letter", "saved_by_stop"); }
finally { await last.close({save: false}); }
print(owner.path);`);
				// No saving close from the live owner: the CLI must flush this exact unit on orderly stop.
				const cli = path.join(import.meta.dir, "../../src/cli.ts");
				await $`OMP_DAEMON_DIR=${t.daemon.dir} ${process.execPath} ${cli} ps stop ${active.id}`.cwd(t.cwd).quiet();
				await expect(t.js(`await dsm.open(${JSON.stringify(pinned)})`)).rejects.toThrow(/handle has expired/i);
				expect(`${await t.read(`${database}:xrefs:saved_by_stop`)}\n`).toContain("  CALL  in main\n");
			}),
		120_000,
	);
});
