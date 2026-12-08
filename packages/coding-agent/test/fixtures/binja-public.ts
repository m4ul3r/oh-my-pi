import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { $ } from "bun";
import { probeDaemon } from "../../src/daemon/client";
import { DAEMON_DIR_ENV } from "../../src/daemon/protocol";
import { DISASM_UNIT_KIND } from "../../src/disasm/protocol";
import { createDsmPrelude, releaseDsmReferences } from "../../src/disasm/prelude-definition";
import { resetVmContext } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import { executePython } from "../../src/eval/py/executor";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { resultText, toolSession } from "../helpers/ucodingagen7";
import { IsolatedDaemon } from "./daemon-harness";

export const binjaCorpus = type({ path: "string > 0", caller: "string > 0", callee: "string > 0" })
	.array()
	.assert(JSON.parse(process.env.OMP_BINJA_ROUNDTRIP_CASES ?? "[]"));
export const binjaPublicEnabled = process.env.OMP_TEST_BINJA_ROUNDTRIP === "1" || binjaCorpus.length > 0;

export async function stageBinjaSample(cwd: string, source?: string): Promise<string> {
	const binary = path.join(cwd, "sample");
	if (source) {
		await fs.copyFile(source, binary);
	} else {
		const c = path.join(cwd, "sample.c");
		await Bun.write(
			c,
			`static int first_letter(const char *s) { return s[0]; }
int main(void) { return first_letter("round trip"); }
`,
		);
		await $`cc -O0 -o ${binary} ${c}`.quiet();
	}
	return binary;
}

function owner(cwd: string, settings: Settings): ToolSession {
	const session = toolSession(cwd, { settings });
	const prelude = createDsmPrelude(session);
	session.getEvalPreludes = () => [prelude];
	return session;
}

export interface BinjaPublicTest {
	cwd: string;
	agentDir: string;
	daemon: IsolatedDaemon;
	settings: Settings;
	read(target: string): Promise<string>;
	js(code: string, signal?: AbortSignal): Promise<string>;
	py(code: string, signal?: AbortSignal): Promise<string>;
}

/** Real source daemon and tool sessions. JS cells share a VM; Python cells use a separate owner/cwd. */
export function useBinjaPublic() {
	const dirs = useTempAgentDir("omp-binja-public-");
	return async (run: (test: BinjaPublicTest) => Promise<void>): Promise<void> => {
		const settings = Settings.isolated({ "disassembler.backend": "binja", "read.summarize.enabled": false });
		const parent = owner(dirs.cwd, settings);
		const child = owner(dirs.dir, settings);
		const sessionId = `binja-public-${crypto.randomUUID()}`;
		const reader = new ReadTool(parent);
		const daemon = await IsolatedDaemon.create();
		try {
			await run({
				cwd: dirs.cwd,
				agentDir: dirs.dir,
				daemon,
				settings,
				read: async target => resultText(await reader.execute("read", { path: target })),
				async js(code, signal) {
					const result = await executeJs(code, { cwd: parent.cwd, sessionId, session: parent, signal });
					if (result.exitCode !== 0) throw new Error(result.output);
					return result.output.trim();
				},
				async py(code, signal) {
					const result = await executePython(code, {
						cwd: child.cwd,
						sessionId: `${sessionId}-child`,
						toolSession: child,
						kernelMode: "per-call",
						signal,
					});
					if (result.cancelled) signal?.throwIfAborted();
					if (result.exitCode !== 0) throw new Error(result.output);
					return result.output.trim();
				},
			});
		} finally {
			try {
				await Promise.all([releaseDsmReferences(child), releaseDsmReferences(parent), resetVmContext(sessionId)]);
				// A read-only view need not have any eval owner. Detached workers survive daemon shutdown.
				const probe = process.env[DAEMON_DIR_ENV] === daemon.dir ? await probeDaemon() : undefined;
				if (probe) {
					try {
						const { units } = await probe.request({ op: "list", kind: DISASM_UNIT_KIND });
						for (const unit of units) {
							if (unit.state !== "exited" && unit.state !== "failed") daemon.track(...unit.pids);
						}
					} finally {
						probe.close();
					}
				}
			} finally {
				await daemon.dispose();
			}
		}
	};
}
