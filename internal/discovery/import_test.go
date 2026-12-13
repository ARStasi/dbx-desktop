package discovery

import (
	"dbx-desktop/internal/settings"
	"strings"
	"testing"
)

func TestSingleSourceAndCreateOnly(t *testing.T) {
	in := Import{Action: "create", Path: "/Volumes/demo/shared/load/file.csv", Header: true, Delimiter: ",", Quote: "\"", Encoding: "UTF-8", Destination: Location{"demo", "shared", "order"}, Fields: []ImportField{{"customer_id", "id", "STRING"}, {"value", "amount", "DOUBLE"}}}
	sql, err := ImportSQL(in, "abc", 100)
	if err != nil || !strings.HasPrefix(sql, "CREATE TABLE `demo`.`shared`.`order` USING DELTA") || strings.Contains(sql, "REPLACE") || strings.Contains(sql, "IF NOT EXISTS") || !strings.Contains(sql, "inferColumnTypes => false") || !strings.Contains(sql, "raise_error(") {
		t.Fatalf("unsafe or lossy import: %s %v", sql, err)
	}
	in.Fields[1].Name = "ID"
	if _, err = ImportSQL(in, "abc", 0); err == nil {
		t.Fatal("duplicate column accepted")
	}
	in.Fields[1].Name = "amount"
	in.Fields[1].Type = "INT); DROP TABLE orders"
	if _, err = ImportSQL(in, "abc", 0); err == nil {
		t.Fatal("invalid type accepted")
	}
	for _, file := range []string{"s3://other/a.csv", "/Volumes/dev/default/stage/*.csv", "/Volumes/dev/default/stage/a.xlsx", "/Volumes/a/b/c/../d.csv", "/Volumes/a/b/c/a'.csv"} {
		if _, _, err := ImportSource(file); err == nil {
			t.Fatalf("invalid file accepted: %s", file)
		}
	}
	in.Action = "inspect"
	in.Path = "/Volumes/demo/shared/load/existing.parquet"
	sql, err = ImportSQL(in, "", 12)
	if err != nil || !strings.Contains(sql, "format => 'parquet'") || !strings.HasSuffix(sql, "LIMIT 12") {
		t.Fatalf("unexpected inspection %s %v", sql, err)
	}
}

func TestImportPolicies(t *testing.T) {
	id := Identity{"dev", "pat", "42"}
	m := settings.WorkspaceMeta{Prod: true}
	if ImportPolicy(id, m, true, true, "") == nil || ImportPolicy(id, m, true, false, "dev") == nil {
		t.Fatal("unconfirmed production write permitted")
	}
	if err := ImportPolicy(id, m, true, true, "dev"); err != nil {
		t.Fatal(err)
	}
	m.Security.ReadOnly = true
	if ImportPolicy(id, m, true, true, "dev") == nil {
		t.Fatal("read-only write permitted")
	}
}
