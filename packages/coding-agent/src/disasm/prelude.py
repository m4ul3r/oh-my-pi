def _make_dsm():
    from collections.abc import Coroutine

    async def _call(action, parameters=None):
        response = await _omp_prelude(
            "dsm",
            {
                **{key: value for key, value in (parameters or {}).items() if value is not None},
                "action": action,
            },
        )
        if not isinstance(response, dict) or not isinstance(response.get("details"), dict) or "value" not in response["details"]:
            raise RuntimeError("dsm returned an invalid response")
        return response["details"]["value"]

    class _Database:
        __slots__ = ("id", "backend", "ref", "path", "info", "reference", "_handle", "_backend", "_closed")

        def __init__(self, descriptor):
            self.id = descriptor["id"]
            self.backend = descriptor["backend"]
            self.ref = descriptor["ref"]
            self.path = descriptor["path"]
            self.info = descriptor["info"]
            self.reference = descriptor["lease"]
            self._closed = False
            self._handle = descriptor["handle"]
            self._backend = descriptor["backend"]

        def __repr__(self):
            return f"dsm.Database({self.backend}:{self.id})"

        def handle(self):
            return self._handle

        async def _run(self, action, parameters=None):
            return await _call(action, {**(parameters or {}), "lease": self.reference, "backend": self._backend})

        async def view(self, view="overview"):
            return await self._run("view", {"view": view})

        async def exec(self, code, *, timeout=None, structured=False):
            return await self._run("exec", {"code": code, "timeout": timeout, "structured": structured})

        async def function_info(self, target):
            return await self._run("function_info", {"target": target})

        async def references(self, target, *, direction="to"):
            return await self._run("references", {"target": target, "direction": direction})

        async def rename_local(self, target, local, name):
            return await self._run("rename_local", {"target": target, "local": local, "name": name})

        async def set_local_type(self, target, local, decl):
            return await self._run("set_local_type", {"target": target, "local": local, "decl": decl})

        async def rename(self, target, name):
            return await self._run("rename", {"target": target, "name": name})

        async def comment(self, target, text, *, repeatable=False, scope=None):
            return await self._run("comment", {"target": target, "text": text, "repeatable": repeatable, "scope": scope})

        async def set_type(self, target, decl):
            return await self._run("set_type", {"target": target, "decl": decl})

        async def make_function(self, target, *, force=None):
            return await self._run("make_function", {"target": target, "force": force})

        async def save(self):
            return await self._run("save")

        async def close(self, *, save=True):
            result = await self._run("close", {"save": save})
            self._closed = True
            return result

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            if not self._closed:
                await self.close()

    class _Acquire(Coroutine):
        """Both `await dsm.open(...)` and `async with dsm.open(...) as db`."""
        def __init__(self, action, params):
            self._coro = self._open(action, params)

        async def _open(self, action, params):
            return _Database(await _call(action, params))

        def __await__(self):
            return self._coro.__await__()

        # Preserve coroutine behavior for callers using asyncio.create_task.
        def send(self, value):
            return self._coro.send(value)

        def throw(self, *args):
            return self._coro.throw(*args)

        def close(self):
            self._coro.close()

        async def __aenter__(self):
            self.db = await self
            return self.db

        async def __aexit__(self, *exc):
            await self.db.__aexit__(*exc)

    class _Dsm:
        __slots__ = ()

        def __repr__(self):
            return "dsm"

        def open(self, path):
            return _Acquire("open", {"path": path})

        async def list(self):
            return await _call("list")

        async def owned(self):
            return await _call("owned")

        async def release(self, reference, *, save=True):
            return await _call("release", {"reference": reference, "save": save})

        def get(self, ref=None):
            return _Acquire("get", {"ref": ref})

    return _Dsm()


dsm = _make_dsm()
del _make_dsm
