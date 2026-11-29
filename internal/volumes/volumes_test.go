package volumes

import (
	"strings"
	"testing"
)

func TestCleanAndParsePath(t *testing.T) {
	tests := []struct {
		in      string
		want    string
		catalog string
		schema  string
		volume  string
		rel     string
		parent  string
		isRoot  bool
	}{
		{
			in:      "/Volumes/main/raw/landing",
			want:    "/Volumes/main/raw/landing",
			catalog: "main", schema: "raw", volume: "landing", rel: "", parent: "", isRoot: true,
		},
		{
			in:      "/volumes/main/raw/landing/",
			want:    "/Volumes/main/raw/landing",
			catalog: "main", schema: "raw", volume: "landing", rel: "", parent: "", isRoot: true,
		},
		{
			in:      "main.raw.landing",
			want:    "/Volumes/main/raw/landing",
			catalog: "main", schema: "raw", volume: "landing", rel: "", parent: "", isRoot: true,
		},
		{
			in:      "/Volumes/main/raw/landing/2026/orders.csv",
			want:    "/Volumes/main/raw/landing/2026/orders.csv",
			catalog: "main", schema: "raw", volume: "landing",
			rel: "2026/orders.csv", parent: "/Volumes/main/raw/landing/2026", isRoot: false,
		},
		{
			in:      `/Volumes/main/raw/landing\nested\file.json`,
			want:    "/Volumes/main/raw/landing/nested/file.json",
			catalog: "main", schema: "raw", volume: "landing",
			rel: "nested/file.json", parent: "/Volumes/main/raw/landing/nested", isRoot: false,
		},
	}

	for _, tc := range tests {
		p, err := ParsePath(tc.in)
		if err != nil {
			t.Fatalf("ParsePath(%q) unexpected error: %v", tc.in, err)
		}
		if p.Path != tc.want || p.Catalog != tc.catalog || p.Schema != tc.schema ||
			p.Volume != tc.volume || p.RelPath != tc.rel || p.Parent != tc.parent || p.IsRoot() != tc.isRoot {
			t.Errorf("ParsePath(%q) = %+v, want path=%q rel=%q parent=%q root=%v", tc.in, p, tc.want, tc.rel, tc.parent, tc.isRoot)
		}
	}

	bad := []string{
		"",
		"/",
		"/Volumes",
		"/Volumes/main",
		"/Volumes/main/raw",
		"/Workspace/Users/me",
		"/Volumes/main/raw/vol/../other",
		"/Volumes/main/raw/vol/./file.csv",
		"main.raw",
		"/Volumes/main/raw/vol/bad\x00name",
	}
	for _, in := range bad {
		if _, err := CleanPath(in); err == nil {
			t.Errorf("CleanPath(%q) succeeded, expected error", in)
		}
	}
}

func TestValidateNameAndJoin(t *testing.T) {
	got, err := Join("/Volumes/a/b/c", "data.parquet")
	if err != nil || got != "/Volumes/a/b/c/data.parquet" {
		t.Fatalf("Join got (%q, %v)", got, err)
	}
	for _, bad := range []string{"", " ", ".", "..", "a/b", `a\b`, "a\x00b"} {
		if _, err := ValidateName(bad); err == nil {
			t.Errorf("ValidateName(%q) expected error", bad)
		}
	}
}

func TestIsSameOrDescendant(t *testing.T) {
	if !IsSameOrDescendant("/Volumes/a/b/c/dir", "/Volumes/a/b/c/dir") {
		t.Fatal("same path should match")
	}
	if !IsSameOrDescendant("/Volumes/a/b/c/dir", "/Volumes/a/b/c/dir/sub/file.csv") {
		t.Fatal("descendant should match")
	}
	if IsSameOrDescendant("/Volumes/a/b/c/dir", "/Volumes/a/b/c/dir2") {
		t.Fatal("sibling prefix must not match")
	}
}

func TestBuildPreview(t *testing.T) {
	csvData := "\uFEFFid,name\n1,Alice\n2,Bob\n"
	p := BuildPreview("/Volumes/a/b/c/users.csv", []byte(csvData), int64(len(csvData)), false)
	if p.Kind != "csv" || !p.Editable {
		t.Fatalf("expected editable csv preview, got %+v", p)
	}
	if len(p.Columns) != 2 || p.Columns[0] != "id" || len(p.Rows) != 2 || p.Rows[1][1] != "Bob" {
		t.Fatalf("unexpected csv rows: cols=%v rows=%v", p.Columns, p.Rows)
	}

	png := BuildPreview("/Volumes/a/b/c/chart.png", []byte{0x89, 0x50, 0x4e, 0x47}, 4, false)
	if png.Kind != "image" || !strings.HasPrefix(png.DataURL, "data:image/png;base64,") {
		t.Fatalf("expected image preview, got %+v", png)
	}

	bin := BuildPreview("/Volumes/a/b/c/data.parquet", []byte("PAR1\x00\x01\x02"), 7, false)
	if bin.Kind != "binary" || !strings.Contains(bin.Note, "Parquet") {
		t.Fatalf("expected binary parquet preview, got %+v", bin)
	}

	// Truncated multi-byte UTF-8 rune should still preview as text cleanly.
	utf8Trunc := append([]byte("hello "), 0xe2, 0x82) // partial '€'
	txt := BuildPreview("/Volumes/a/b/c/notes.txt", utf8Trunc, 500000, true)
	if txt.Kind != "text" || txt.Editable || txt.Text != "hello " {
		t.Fatalf("expected truncated text preview, got %+v", txt)
	}
}

func TestSQLReadFiles(t *testing.T) {
	q := SQLReadFiles("/Volumes/main/raw/landing/sales'26.csv")
	if !strings.Contains(q, "read_files(") || !strings.Contains(q, "sales''26.csv") || !strings.Contains(q, "format => 'csv'") {
		t.Fatalf("unexpected SQL snippet: %s", q)
	}
	pq := SQLReadFiles("/Volumes/main/raw/landing/events.parquet")
	if !strings.Contains(pq, "format => 'parquet'") {
		t.Fatalf("unexpected parquet snippet: %s", pq)
	}
}
