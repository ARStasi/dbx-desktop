"""Pre-deployment checks. Run using the workflow's authenticated Databricks CLI."""
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET

stage = json.loads(os.environ["DBX_CHECK_STAGE"])
root = pathlib.Path.cwd().resolve()
checks = {}
manifest = root / ".dbx-desktop/tests.json"
if manifest.exists():
    spec = json.loads(manifest.read_text())
    if spec["version"] != 1:
        raise SystemExit("Unsupported test manifest")
    for check in spec["tests"]:
        if check["name"] in checks or check["name"] == "pytest":
            raise SystemExit("Duplicate test name")
        if not check.get("stages") or stage["name"] in check["stages"]:
            checks[check["name"]] = check

def api(method, path, **data):
    args = ["databricks", "api", method]
    if method == "get":
        path += "?" + urllib.parse.urlencode(data)
    else:
        args += ["--json", json.dumps(data)]
    args += [path, "-o", "json"]
    result = subprocess.run(args, check=True, capture_output=True, timeout=60)
    return json.loads(result.stdout or b"{}")

def ensure(condition):
    if not condition:
        raise RuntimeError("A required assertion failed")

def run(check):
    path = (root / check["path"]).resolve()
    ensure(path == root or root in path.parents)
    kind = check["kind"]
    timeout = check.get("timeout") or 300
    deadline = time.monotonic() + timeout
    if kind == "pytest":
        with tempfile.TemporaryDirectory() as folder:
            report = os.path.join(folder, "results.xml")
            env = dict(os.environ, DBX_TEST_SCHEMA=stage["schema"], DBX_TEST_CATALOG=stage["catalog"], DBX_TEST_STAGE=stage["name"])
            subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider",
                            "--junitxml="+report, "--", str(path)], env=env, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
            suites = ET.parse(report).getroot().findall("testsuite")
            ensure(suites and all(int(s.get("tests")) and not int(s.get("skipped")) and
                                  not int(s.get("failures")) and not int(s.get("errors")) for s in suites))
        return
    source = path.read_text()
    if kind == "sql":
        sql = source.strip().removesuffix(";").strip()
        ensure(re.match(r"(?i)^select\b", sql) and ";" not in sql)
        assertion = check["assertion"]
        expected = check.get("expected", "")
        if assertion != "scalar":
            measure = "COUNT(*)"
            if assertion in ("unique", "not_null"):
                col = check["column"]
                ensure(re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9.-]{0,100}", col))
                measure += " - COUNT(" + ("DISTINCT " if assertion == "unique" else "") + chr(96) + col + chr(96) + ")"
                expected = "0"
            else:
                ensure(assertion == "rows")
            sql = "SELECT " + measure + " FROM (\n" + sql + "\n) AS checked_rows"
        params = {k: stage[k] for k in ("catalog", "schema") if stage[k]}
        warehouse = stage["warehouse"] or os.environ["DBX_TEST_WAREHOUSE"]
        ensure(warehouse and api("get", "/api/2.0/sql/warehouses/" + urllib.parse.quote(warehouse, safe=""))["state"] == "RUNNING")
        item = api("post", "/api/2.0/sql/statements", statement=sql, row_limit=2, wait_timeout="0s",
                   warehouse_id=warehouse, **params)
        endpoint = "/api/2.0/sql/statements/"+item["statement_id"]
        while item["status"]["state"] in ("PENDING", "RUNNING"):
            if time.monotonic() > deadline:
                api("post", endpoint+"/cancel")
                raise TimeoutError()
            time.sleep(1)
            item = api("get", endpoint)
        ensure(item["status"]["state"] == "SUCCEEDED" and not item["manifest"].get("truncated")
               and item["result"]["data_array"] == [[expected]])
        return
    ensure(kind == "notebook" and "# MAGIC" not in source)
    cluster = os.environ["DBX_TEST_CLUSTER"]
    ensure(cluster and api("get", "/api/2.0/clusters/get", cluster_id=cluster)["state"] == "RUNNING")
    ctx = api("post", "/api/1.2/contexts/create", clusterId=cluster, language="python")
    args = dict(clusterId=cluster, contextId=ctx["id"])
    try:
        while api("get", "/api/1.2/contexts/status", **args)["status"] != "Running":
            ensure(time.monotonic() < deadline)
            time.sleep(1)
        code = "dbx_parameters = %r\ndbx_test_catalog = %r\ndbx_test_schema = %r\n" % (
            check.get("parameters", {}), stage["catalog"], stage["schema"])
        command = api("post", "/api/1.2/commands/execute", **args, language="python", command=code+source)
        while time.monotonic() < deadline:
            result = api("get", "/api/1.2/commands/status", **args, commandId=command["id"])
            if result["status"] == "Finished":
                ensure(result["results"]["resultType"] != "error")
                return
            ensure(result["status"] in ("Running", "Queued"))
            time.sleep(1)
        raise TimeoutError()
    finally:
        api("post", "/api/1.2/contexts/destroy", **args)

for name in stage["checks"]:
    try:
        if name == "pytest" or name.startswith("pytest:"):
            check = {"kind": "pytest", "path": name.partition(":")[2] or "."}
        else:
            check = checks[name]
        run(check)
    except Exception:
        raise SystemExit("Required project check failed. Deployment blocked.")
print("All required project checks passed.")
