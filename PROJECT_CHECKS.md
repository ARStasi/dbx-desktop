# Project checks

Use **Projects → Test** beside Validate. The plan uses saved files. Review the stage, profile, interpreter, warehouse, cluster, test paths and non-sensitive inputs. Only approve code from a trusted checkout. Python tests run with your local environment and notebook tests execute in the selected workspace.

## Define checks

A project with Python files matching `test_*.py` or `*_test.py` gets a discovered `pytest` suite and individual files. The selected interpreter must already have pytest and the project dependencies installed. To add named checks, commit a version 1 manifest at `.dbx-desktop/tests.json`. All paths are relative to the project root. Omit `stages` to include a check in every stage.

```json
{
  "version": 1,
  "tests": [
    {"name":"unit", "kind":"pytest", "path":"tests/unit", "timeout":120},
    {"name":"row_count", "kind":"sql", "path":"checks/orders.sql", "assertion":"rows", "expected":"3"},
    {"name":"order_key", "kind":"sql", "path":"checks/orders.sql", "assertion":"unique", "column":"order_id"},
    {"name":"required_region", "kind":"sql", "path":"checks/orders.sql", "assertion":"not_null", "column":"region"},
    {"name":"total", "kind":"sql", "path":"checks/total.sql", "assertion":"scalar", "expected":"140"},
    {"name":"smoke", "kind":"notebook", "path":"checks/smoke.py", "stages":["dev"], "parameters":{"mode":"small"}}
  ]
}
```

Use one SELECT per SQL file. A scalar check expects exactly one non-null cell and compares its returned string to `expected`. The unique check also rejects null keys. SQL and notebook checks require running compute. Python source notebooks use a fresh classic cluster context and receive `dbx_parameters`, `dbx_test_catalog` and `dbx_test_schema`. Notebook magics are unsupported. pytest receives `DBX_TEST_CATALOG`, `DBX_TEST_SCHEMA` and `DBX_TEST_STAGE`. The default timeout is 300 seconds. Set up separate test data and keep secrets and personal profile names out of the manifest.

The optional temporary schema has a generated name. Code that explicitly references another schema can still touch it. Cleanup checks the original schema ID and uses a non-cascading delete. Inspect stage history for incomplete cleanup, including after cancellation. Isolated runs do not satisfy ordinary stage gates.

## Require checks before deployment

Enter check names in Stages, for example `unit, row_count`. This writes `requiredChecks` on that stage in `.dbx-desktop/pipeline.json`. Leave it empty to keep an existing stage ungated. Bind each stage to a local profile. A required check must have passing evidence for the current saved inputs, stage, target and verified identity. Rerun tests after changes. A missing test, skipped assertion, interrupted run or changed digest blocks deployment.

For GitHub delivery, regenerate and review the workflow whenever the configuration changes. The generated stage job runs the required checks before deploying. The runner needs Python, test dependencies, authenticated Databricks CLI access and appropriate environment variables. Configure `DBX_TEST_CLUSTER` for notebook checks and `DBX_TEST_WAREHOUSE` if the stage omits its warehouse. Configure branch protection and environment reviewers separately. A local pass cannot establish GitHub approval. Confirm the deployed workflow and required protections in a non-production repository before enabling promotion.
