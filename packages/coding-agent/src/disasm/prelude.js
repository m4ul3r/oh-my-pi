{
	const call = async (action, parameters = {}) => {
		const defined = Object.fromEntries(Object.entries(parameters).filter(([, value]) => value !== undefined));
		const response = await globalThis.__omp_prelude__("dsm", { ...defined, action });
		if (!response || typeof response !== "object" || !response.details || !Object.hasOwn(response.details, "value")) {
			throw new Error("dsm returned an invalid response");
		}
		return response.details.value;
	};
	const options = (value, allowed) => {
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new TypeError("dsm options must be an object");
		for (const key of Object.keys(value)) {
			if (!allowed.includes(key)) throw new TypeError(`Unknown dsm option: ${key}`);
		}
		return value;
	};
	class Database {
		#closed = false;
		#reference;
		#backend;
		constructor(descriptor) {
			this.reference = descriptor.lease;
			this.#reference = descriptor.handle;
			this.#backend = descriptor.backend;
			this.id = descriptor.id;
			this.backend = descriptor.backend;
			this.ref = descriptor.ref;
			this.path = descriptor.path;
			this.info = descriptor.info;
			Object.freeze(this);
		}
		handle() {
			return this.#reference;
		}
		async #run(action, parameters = {}) {
			return call(action, { ...parameters, lease: this.reference, backend: this.#backend });
		}
		async view(view = "overview") {
			return this.#run("view", { view });
		}
		async exec(code, settings = {}) {
			return this.#run("exec", { code, ...options(settings, ["timeout", "structured"]) });
		}
		async functionInfo(target) {
			return this.#run("function_info", { target });
		}
		async references(target, settings = {}) {
			return this.#run("references", { target, ...options(settings, ["direction"]) });
		}
		async renameLocal(target, local, name) {
			return this.#run("rename_local", { target, local, name });
		}
		async setLocalType(target, local, decl) {
			return this.#run("set_local_type", { target, local, decl });
		}
		async rename(target, name) {
			return this.#run("rename", { target, name });
		}
		async comment(target, text, settings = {}) {
			return this.#run("comment", { target, text, ...options(settings, ["repeatable", "scope"]) });
		}
		async setType(target, decl) {
			return this.#run("set_type", { target, decl });
		}
		async makeFunction(target, settings = {}) {
			return this.#run("make_function", { target, ...options(settings, ["force"]) });
		}
		async save() {
			return this.#run("save");
		}
		async close(settings = {}) {
			const result = await this.#run("close", options(settings, ["save"]));
			this.#closed = true;
			return result;
		}
		async [Symbol.asyncDispose]() {
			if (!this.#closed) await this.close();
		}
	}
	globalThis.dsm = Object.freeze({
		async open(path) {
			return new Database(await call("open", { path }));
		},
		async list() {
			return call("list");
		},
		async owned() {
			return call("owned");
		},
		async release(reference, settings = {}) {
			return call("release", { reference, ...options(settings, ["save"]) });
		},
		async get(ref) {
			return new Database(await call("get", { ref }));
		},
	});
}
