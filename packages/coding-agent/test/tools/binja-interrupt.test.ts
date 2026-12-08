import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { binjaPublicEnabled, type BinjaPublicTest, stageBinjaSample, useBinjaPublic } from "../fixtures/binja-public";
import { waitFor } from "../fixtures/daemon-harness";

/** Distinguish an exec error envelope from a rejected call (queue timeout, dead worker). */
async function exec(t: BinjaPublicTest, code: string, timeout: number): Promise<unknown> {
	return JSON.parse(
		await t.js(`print(JSON.stringify(await db.exec(${JSON.stringify(code)}, {timeout: ${timeout}})))`),
	);
}

describe.skipIf(!binjaPublicEnabled)("Binary Ninja interrupted edits", () => {
	const withBinja = useBinjaPublic();

	it.serial(
		"rolls back only the timed-out exec and can commit the next edit on the same handle",
		() =>
			withBinja(async t => {
				await stageBinjaSample(t.cwd);
				const saved = await t.js(`globalThis.db = await dsm.open("sample");
await db.comment("first_letter", "saved checkpoint");
const saved = await db.save();
await db.comment("main", "pending before timeout");
print(saved.path);`);

				const interrupted = await exec(
					t,
					`import time
before = resolve('main')
rename(before, 'during_timeout')
comment(before, 'partial comment')
bv.store_metadata('omp.interrupt', 'outside undo')
print(func(before).name, func(before).comment, sep=':')
for _ in range(1500): time.sleep(0.01)`,
					2,
				);
				expect(interrupted).toEqual({
					output: "during_timeout:partial comment\n",
					value: null,
					error: expect.stringContaining("KeyboardInterrupt"),
				});
				// The earlier unsaved edit and the Python binding rule out a silent reload from disk.
				expect(
					await exec(
						t,
						`print(name_of(before), func(before).comment, func('first_letter').comment, bv.query_metadata('omp.interrupt'), sep='\\n')`,
						5,
					),
				).toMatchObject({
					output: "main\npending before timeout\nsaved checkpoint\noutside undo\n",
					error: null,
				});
				await t.js(`await db.rename('first_letter', 'after_interrupt'); await db.save(); await db.close({save: false});
globalThis.db = await dsm.open(${JSON.stringify(saved)});`);
				expect(
					await exec(t, `print(func('main').comment, func('after_interrupt').comment, sep='\\n')`, 5),
				).toMatchObject({
					output: "pending before timeout\nsaved checkpoint\n",
					error: null,
				});
			}),
		120_000,
	);

	it.serial(
		"cancels the active owner's edit without executing a timed-out edit from another owner",
		() =>
			withBinja(async t => {
				await stageBinjaSample(t.cwd);
				const handle = await t.js(
					`globalThis.db = await dsm.open('sample'); await db.comment('first_letter', 'untouched'); print(db.handle());`,
				);
				const markerPath = path.join(t.cwd, "edit-visible");
				const marker = Bun.file(markerPath);
				const mutation = `import time
from pathlib import Path
ea = resolve('main')
rename(ea, 'during_cancel')
assert func(ea).name == 'during_cancel'
Path(${JSON.stringify(markerPath)}).touch()
for _ in range(2000): time.sleep(0.01)`;
				const controller = new AbortController();
				const stopped = new DOMException("cancel active edit", "AbortError");
				const child = Promise.allSettled([
					t.py(
						`ref = await dsm.open(${JSON.stringify(handle)})
try:
    print(await ref.exec(${JSON.stringify(mutation)}, timeout=30))
finally:
    await ref.close(save=False)`,
						controller.signal,
					),
				]);
				try {
					await Promise.race([
						waitFor(() => marker.exists(), "the worker to observe its temporary rename"),
						child.then(([done]) => {
							throw done.status === "rejected"
								? done.reason
								: new Error(`Edit ended before cancel: ${done.value}`);
						}),
					]);
					await expect(exec(t, "comment('first_letter', 'must not run')", 1)).rejects.toThrow(
						/busy: exec running/,
					);
				} finally {
					controller.abort(stopped);
					await child;
				}
				expect((await child)[0]).toMatchObject({ status: "rejected", reason: stopped });
				// A swallowed cancellation would still own the queue, or would have committed 'during_cancel'.
				expect(await exec(t, "print(name_of(ea), func('first_letter').comment)", 5)).toMatchObject({
					output: "main untouched\n",
					error: null,
				});
			}),
		120_000,
	);

	it.serial(
		"expires a handle after forced termination and recovers only the last saved edits",
		() =>
			withBinja(async t => {
				await stageBinjaSample(t.cwd);
				const handle =
					await t.js(`globalThis.db = await dsm.open('sample'); await db.comment('main', 'on disk'); await db.save();
await db.comment('main', 'only in memory'); print(db.handle());`);
				const caught = path.join(t.cwd, "interrupt-caught");
				// One interrupt is delivered per request. This disposable worker deliberately outlives the grace period.
				await expect(
					exec(
						t,
						`import time
from pathlib import Path
try:
    for _ in range(1500): time.sleep(0.01)
except KeyboardInterrupt:
    Path(${JSON.stringify(caught)}).touch()
    time.sleep(15)`,
						2,
					),
				).rejects.toThrow(/worker killed.*last save/i);
				expect(await Bun.file(caught).exists()).toBe(true);
				await expect(t.js(`await dsm.open(${JSON.stringify(handle)})`)).rejects.toThrow(/handle has expired/i);
				expect(await t.js("globalThis.db = await dsm.open('sample'); print(db.handle());")).not.toBe(handle);
				expect(await exec(t, "print(func('main').comment)", 5)).toMatchObject({ output: "on disk\n", error: null });
			}),
		120_000,
	);
});
