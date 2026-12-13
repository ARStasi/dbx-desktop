"""Runs notebook cells for dbx-desktop in a local Python process.

The app starts one of these per notebook on serverless compute. It talks JSON
lines: requests arrive on stdin, replies leave on the original stdout. Cell
code runs in one shared namespace, so variables carry from cell to cell.
`spark` is a Databricks Connect session on serverless compute, so Spark and
SQL work runs in Databricks; plain Python runs here.

Requests:  {"op": "run", "id": 1, "code": "..."}  and  {"op": "cancel", "id": 1}
Replies:   {"ready": true} once, then one result per run, shaped like
           nbexec.Output in the Go code.
"""

import ast
import base64
import contextlib
import io
import json
import linecache
import os
import queue
import signal
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import _thread

ROW_LIMIT = 10000
MAX_TEXT = 1_000_000
REDACTED = "[REDACTED]"

# Keep the protocol on a private copy of stdout, and point file descriptor 1
# at stderr so output from C extensions or subprocesses cannot corrupt it.
_proto = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
os.dup2(2, 1)
_send_lock = threading.Lock()


def send(obj):
    line = json.dumps(obj, default=str)
    with _send_lock:
        _proto.write(line + "\n")
        _proto.flush()


g = {"__name__": "__main__", "__builtins__": __builtins__}
_collect = None  # what the running cell has displayed
_running = None  # id of the running cell
_secret_values = set()  # secret strings fetched in this session, redacted from output


def _track_secret(value):
    if isinstance(value, (bytes, bytearray)):
        try:
            text = bytes(value).decode("utf-8")
        except Exception:
            text = ""
        if text:
            _secret_values.add(text)
        _secret_values.add(repr(bytes(value)))
    elif isinstance(value, str) and value:
        _secret_values.add(value)


def _redact(text):
    if not text or not _secret_values:
        return text
    out = text
    for secret in sorted(_secret_values, key=len, reverse=True):
        if secret and secret in out:
            out = out.replace(secret, REDACTED)
    return out


class _SecretMetadata:
    def __init__(self, key, full_name="", comment=""):
        self.key = key
        self.name = key
        self.full_name = full_name
        self.comment = comment

    def __repr__(self):
        return f"SecretMetadata(key={self.key!r})"


class _SecretsProxy:
    """Provides dbutils.secrets with Unity Catalog (catalog, schema, key) support
    plus automatic [REDACTED] output scrubbing in local serverless notebooks."""

    def __init__(self, base_secrets=None, api_do=None):
        self._base = base_secrets
        self._api_do = api_do

    def _uc_get(self, catalog, schema, key):
        if not self._api_do:
            raise RuntimeError("Unity Catalog secrets require an active Databricks workspace session.")
        full = f"{catalog}.{schema}.{key}"
        path = f"/api/2.1/unity-catalog/secrets/{urllib.parse.quote(full, safe='')}"
        res = self._api_do("GET", path, {"include_value": "true"})
        val = res.get("effective_value")
        if val is None:
            raise RuntimeError(
                f"Secret {full!r} returned no value. Ensure you have READ_SECRET on this Unity Catalog secret."
            )
        _track_secret(val)
        return val

    def get(self, scope=None, key=None, *, catalog=None, schema=None):
        if catalog is not None or schema is not None:
            if not catalog or not schema or not key:
                raise ValueError("Unity Catalog secrets require catalog, schema, and key arguments.")
            return self._uc_get(catalog, schema, key)
        if self._base is None:
            raise RuntimeError("Legacy secret scopes require Databricks SDK dbutils.")
        val = self._base.get(scope=scope, key=key)
        _track_secret(val)
        return val

    def getBytes(self, scope=None, key=None, *, catalog=None, schema=None):
        if catalog is not None or schema is not None:
            val = self.get(catalog=catalog, schema=schema, key=key)
            raw = val.encode("utf-8")
            _track_secret(raw)
            return raw
        if self._base is None:
            raise RuntimeError("Legacy secret scopes require Databricks SDK dbutils.")
        raw = self._base.getBytes(scope=scope, key=key)
        _track_secret(raw)
        return raw

    def list(self, scope=None, *, catalog=None, schema=None):
        if catalog is not None or schema is not None:
            if not catalog or not schema:
                raise ValueError("Listing Unity Catalog secrets requires both catalog and schema.")
            if not self._api_do:
                raise RuntimeError("Unity Catalog secrets require an active Databricks workspace session.")
            res = self._api_do(
                "GET",
                "/api/2.1/unity-catalog/secrets",
                {"catalog_name": catalog, "schema_name": schema},
            )
            items = []
            for s in res.get("secrets") or []:
                name = s.get("name") or ""
                items.append(_SecretMetadata(name, s.get("full_name") or f"{catalog}.{schema}.{name}", s.get("comment") or ""))
            return items
        if self._base is None:
            raise RuntimeError("Legacy secret scopes require Databricks SDK dbutils.")
        return self._base.list(scope=scope)

    def listScopes(self):
        if self._base is None:
            return []
        return self._base.listScopes()

    def __getattr__(self, name):
        if self._base is not None:
            return getattr(self._base, name)
        raise AttributeError(name)


class _DBUtilsProxy:
    def __init__(self, base_dbutils=None, api_do=None):
        self._base = base_dbutils
        base_secrets = getattr(base_dbutils, "secrets", None) if base_dbutils is not None else None
        self.secrets = _SecretsProxy(base_secrets=base_secrets, api_do=api_do)

    def __getattr__(self, name):
        if self._base is not None:
            return getattr(self._base, name)
        raise AttributeError(name)


def _http_api_do(base_url):
    base = base_url.rstrip("/")

    def _do(method, path, query=None):
        url = base + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        req = urllib.request.Request(url, method=method, headers={"Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Unity Catalog secrets API error ({e.code}): {body}") from None

    return _do


def _cell_text(v):
    if v is None:
        return None
    try:
        import pandas as pd

        if pd.api.types.is_scalar(v) and bool(pd.isna(v)):
            return None
    except Exception:
        pass
    if isinstance(v, str):
        return v
    if isinstance(v, (bytes, bytearray)):
        return repr(bytes(v))
    if hasattr(v, "isoformat"):
        try:
            return v.isoformat()
        except Exception:
            pass
    if hasattr(v, "tolist"):
        v = v.tolist()
    if isinstance(v, (list, tuple, dict)):
        return json.dumps(v, default=str)
    if hasattr(v, "asDict"):
        return json.dumps(v.asDict(recursive=True), default=str)
    return str(v)


def _table(pdf, types, truncated):
    cols = [{"name": str(c), "type": t} for c, t in zip(pdf.columns, types)]
    rows = [[_cell_text(v) for v in r] for r in pdf.itertuples(index=False, name=None)]
    _collect["tables"].append({"columns": cols, "rows": rows, "truncated": truncated})


def _is_spark_df(obj):
    return hasattr(obj, "toPandas") and hasattr(obj, "schema") and hasattr(obj, "limit")


def _is_pandas_df(obj):
    return type(obj).__name__ == "DataFrame" and hasattr(obj, "itertuples") and hasattr(obj, "dtypes")


def _figure_png(fig):
    buf = io.BytesIO()
    fig.savefig(buf, format="png", bbox_inches="tight")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def display(obj=None, *args, **kwargs):
    """Shows a DataFrame as a table, a figure as an image, anything else as text."""
    if _collect is None:
        print(repr(obj))
        return
    if obj is None:
        return
    if _is_spark_df(obj):
        types = [f.dataType.simpleString() for f in obj.schema.fields]
        pdf = obj.limit(ROW_LIMIT + 1).toPandas()
        _table(pdf.head(ROW_LIMIT), types, len(pdf) > ROW_LIMIT)
    elif _is_pandas_df(obj):
        _table(obj.head(ROW_LIMIT), [str(t) for t in obj.dtypes], len(obj) > ROW_LIMIT)
    elif hasattr(obj, "savefig"):
        _collect["images"].append(_figure_png(obj))
    elif hasattr(obj, "figure") and hasattr(obj.figure, "savefig"):
        _collect["images"].append(_figure_png(obj.figure))
    else:
        _collect["texts"].append(repr(obj))


def _open_figures():
    """Collects and closes matplotlib figures the cell left open, as notebooks do."""
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    for num in plt.get_fignums():
        try:
            _collect["images"].append(_figure_png(plt.figure(num)))
        except Exception as e:  # noqa: BLE001
            _collect["notes"].append(f"A figure could not be drawn: {e}")
    plt.close("all")


def _error_parts(e):
    tb = e.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename == __file__:
        tb = tb.tb_next
    only = "".join(traceback.format_exception_only(type(e), e)).strip()
    if isinstance(e, SyntaxError):
        # Python's own parser frames say nothing about the cell.
        detail = only
        summary = only.splitlines()[-1] if only else "SyntaxError"
    else:
        detail = "".join(traceback.format_exception(type(e), e, tb))
        # Spark errors often start their message on a new line; use the first
        # line that says something, after the short type name.
        message = next((l.strip() for l in str(e).splitlines() if l.strip()), "")
        summary = f"{type(e).__name__}: {message}" if message else type(e).__name__
    if len(summary) > 500:
        summary = summary[:500] + "…"
    return summary, detail


def run(cid, code):
    global _collect, _running
    start = time.time()
    _collect = {"tables": [], "images": [], "texts": [], "notes": []}
    out = io.StringIO()
    status, error, detail = "finished", "", ""
    name = f"<cell {cid}>"
    linecache.cache[name] = (len(code), None, code.splitlines(True), name)
    try:
        tree = ast.parse(code, name, "exec")
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            _running = cid
            exec(compile(tree, name, "exec"), g)
            if last is not None:
                value = eval(compile(last, name, "eval"), g)
                if value is not None:
                    if _is_pandas_df(value):
                        display(value)
                    else:
                        _collect["texts"].append(repr(value))
            _open_figures()
    except KeyboardInterrupt:
        status = "cancelled"
    except BaseException as e:  # noqa: BLE001 - report everything, including SystemExit
        status = "error"
        error, detail = _error_parts(e)
    finally:
        _running = None

    text = out.getvalue()
    if _collect["texts"]:
        text += ("" if not text or text.endswith("\n") else "\n") + "\n".join(_collect["texts"])
    text = _redact(text)
    error = _redact(error)
    detail = _redact(detail)
    if len(text) > MAX_TEXT:
        text = text[:MAX_TEXT] + "\n… output cut off"
    table = _collect["tables"][-1] if _collect["tables"] else None
    rows = []
    if table:
        rows = [[_redact(v) if isinstance(v, str) else v for v in r] for r in table["rows"]]
    kind = "table" if table else "image" if _collect["images"] else "text" if text else "none"
    reply = {
        "id": cid,
        "status": status,
        "kind": kind,
        "text": text,
        "columns": table["columns"] if table else [],
        "rows": rows,
        "truncated": bool(table and table["truncated"]),
        "images": _collect["images"],
        "imageNotes": [_redact(n) for n in _collect["notes"]],
        "error": error,
        "detail": detail,
        "durationMs": int((time.time() - start) * 1000),
    }
    _collect = None
    send(reply)


def interrupt():
    spark = g.get("spark")
    if spark is not None and hasattr(spark, "interruptAll"):
        try:
            spark.interruptAll()
        except Exception:  # noqa: BLE001
            pass
    if hasattr(signal, "pthread_kill"):
        # A real signal also wakes blocking calls such as time.sleep.
        signal.pthread_kill(threading.main_thread().ident, signal.SIGINT)
    else:
        # Windows has no pthread_kill; this interrupts at the next Python
        # instruction, and the app ends the session if the cell stays stuck.
        _thread.interrupt_main()


def reader(q):
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if msg.get("op") == "cancel":
            if _running is not None and _running == msg.get("id"):
                interrupt()
        else:
            q.put(msg)
    q.put(None)  # stdin closed: the app is done with this session


def setup():
    g["display"] = display
    if os.environ.get("DBX_KERNEL_TEST") == "1":
        uc_base = os.environ.get("DBX_UC_SECRETS_BASE_URL")
        if uc_base:
            g["dbutils"] = _DBUtilsProxy(api_do=_http_api_do(uc_base))
        return "test"  # the Go tests run the driver without Databricks Connect
    from databricks.connect import DatabricksSession

    profile = os.environ.get("DBX_PROFILE") or None
    builder = DatabricksSession.builder
    if profile:
        builder = builder.profile(profile)
    spark = builder.serverless(True).getOrCreate()
    g["spark"] = spark
    g["display"] = display
    try:
        from databricks.sdk import WorkspaceClient

        w = WorkspaceClient(profile=profile)

        def _sdk_do(method, path, query=None):
            return w.api_client.do(method, path, query=query)

        g["dbutils"] = _DBUtilsProxy(base_dbutils=w.dbutils, api_do=_sdk_do)
    except Exception:  # noqa: BLE001 - dbutils is a convenience
        pass
    from importlib import metadata

    try:
        return metadata.version("databricks-connect")
    except metadata.PackageNotFoundError:
        return ""


def inspect_session():
    # Avoid repr, str, descriptors on user objects and remote Spark actions.
    # Only read the local schema cache for Spark Connect DataFrames.
    variables = []
    for name, value in list(g.items()):
        if type(name) is not str or name.startswith("_") or name in ("spark", "display", "dbutils"):
            continue
        cls = type(value)
        kind = type.__getattribute__(cls, "__name__") if type(cls) is type else "custom type"
        schema = []
        try:
            pandas = sys.modules.get("pandas")
            connect = sys.modules.get("pyspark.sql.connect.dataframe")
            if pandas is not None and cls is vars(pandas).get("DataFrame"):
                for col, dtype in list(value.dtypes.items())[:100]:
                    if type(col) is str:
                        schema.append(_redact(col[:160]) + " · " + type(dtype).__name__)
            elif connect is not None and cls is vars(connect).get("DataFrame"):
                cached = vars(value).get("_cached_schema")
                if cached is not None:
                    schema = [_redact(f.name[:160]) + " · " + type(f.dataType).__name__
                              for f in cached.fields[:100] if type(f.name) is str]
        except Exception:
            schema = []
        variables.append({"name": _redact(name[:160]), "type": _redact(kind[:100]), "schema": schema})
        if len(variables) == 500:
            break
    return variables


def main():
    # A parent that ignores Ctrl+C passes that on; cancel needs it handled.
    signal.signal(signal.SIGINT, signal.default_int_handler)
    try:
        version = setup()
    except BaseException as e:  # noqa: BLE001
        summary, detail = _error_parts(e)
        send({"ready": False, "error": summary, "detail": detail})
        return
    send({"ready": True, "python": sys.version.split()[0], "connect": version})
    q = queue.Queue()
    threading.Thread(target=reader, args=(q,), daemon=True).start()
    while True:
        try:
            msg = q.get()
        except KeyboardInterrupt:
            continue  # a cancel that arrived between cells
        if msg is None:
            return
        if msg.get("op") == "inspect":
            try:
                send({"id": msg["id"], "variables": inspect_session()})
            except BaseException:
                send({"id": msg["id"], "variables": None})
            continue
        if msg.get("op") == "run":
            try:
                run(msg.get("id"), msg.get("code", ""))
            except KeyboardInterrupt:
                send({"id": msg.get("id"), "status": "cancelled", "kind": "none", "text": "", "columns": [],
                      "rows": [], "truncated": False, "images": [], "imageNotes": [], "error": "",
                      "detail": "", "durationMs": 0})


if __name__ == "__main__":
    main()
