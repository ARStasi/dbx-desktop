package resultfile

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"io"
	"strings"
	"testing"
)

func TestSpreadsheetExports(t *testing.T) {
	v := " =HYPERLINK(\"a&b\")"
	tab := Table{Headers: []string{"@code", "amount"}, Rows: [][]*string{{&v, nil}}, Scope: "TRUNCATED 200 / 10000"}
	csv, err := tab.CSV()
	if err != nil || !strings.HasPrefix(string(csv), "'@code,amount") || !strings.Contains(string(csv), "' =HYPERLINK") {
		t.Fatal(string(csv), err)
	}
	data, err := tab.XLSX()
	if err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if len(z.File) != 6 {
		t.Fatal("missing package parts")
	}
	for _, f := range z.File {
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		x, err := io.ReadAll(r)
		r.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err = xml.Unmarshal(x, new(any)); err != nil {
			t.Fatal(err)
		}
		if strings.HasSuffix(f.Name, "sheet1.xml") && (strings.Contains(string(x), "<f>") || !strings.Contains(string(x), "a&amp;b")) {
			t.Fatal(string(x))
		}
		if strings.HasSuffix(f.Name, "sheet2.xml") && !strings.Contains(string(x), tab.Scope) {
			t.Fatal("missing scope")
		}
	}
}
