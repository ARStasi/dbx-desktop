package queries

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func TestMetaStoreTagsRenameDelete(t *testing.T) {
	dir := t.TempDir()
	ms := NewMetaStore(filepath.Join(dir, "meta"))

	a := filepath.Join(dir, "a.sql")
	b := filepath.Join(dir, "b.sql")
	got, err := ms.SetTags("dev", a, []string{"  #Finance ", "daily", "FINANCE", ""})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"daily", "finance"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("SetTags = %v, want %v", got, want)
	}
	if !reflect.DeepEqual(ms.GetTags("dev", a), want) {
		t.Fatalf("GetTags = %v, want %v", ms.GetTags("dev", a), want)
	}

	if err := ms.Rename("dev", a, b); err != nil {
		t.Fatal(err)
	}
	if len(ms.GetTags("dev", a)) != 0 {
		t.Fatalf("old path still has tags: %v", ms.GetTags("dev", a))
	}
	if !reflect.DeepEqual(ms.GetTags("dev", b), want) {
		t.Fatalf("renamed path tags = %v, want %v", ms.GetTags("dev", b), want)
	}

	files := ms.Apply("dev", []File{{Path: b, Name: "b.sql"}})
	if !reflect.DeepEqual(files[0].Tags, want) {
		t.Fatalf("Apply tags = %v, want %v", files[0].Tags, want)
	}
	if all := ms.AllTags("dev", files); !reflect.DeepEqual(all, want) {
		t.Fatalf("AllTags = %v, want %v", all, want)
	}

	if err := ms.Delete("dev", b); err != nil {
		t.Fatal(err)
	}
	if len(ms.GetTags("dev", b)) != 0 {
		t.Fatalf("deleted path still has tags: %v", ms.GetTags("dev", b))
	}
}

func TestSearchByNameTagAndContent(t *testing.T) {
	dir := t.TempDir()
	f1 := filepath.Join(dir, "revenue.sql")
	f2 := filepath.Join(dir, "churn.sql")
	_ = Write(f1, "SELECT region, SUM(amount)\nFROM main.sales.orders\nGROUP BY 1")
	_ = Write(f2, "SELECT customer_id FROM main.crm.churned")

	files := []File{
		{Path: f1, Name: "revenue.sql", Tags: []string{"finance", "kpi"}},
		{Path: f2, Name: "churn.sql", Tags: []string{"crm"}},
	}

	// Name match
	res := Search(files, "rev", nil)
	if len(res) != 1 || res[0].Name != "revenue.sql" || res[0].Snippet != "" {
		t.Fatalf("name search: %+v", res)
	}

	// Tag match via query
	res = Search(files, "kpi", nil)
	if len(res) != 1 || res[0].Name != "revenue.sql" {
		t.Fatalf("tag query search: %+v", res)
	}

	// Content match populates snippet
	res = Search(files, "sales.orders", nil)
	if len(res) != 1 || res[0].Name != "revenue.sql" || !strings.Contains(res[0].Snippet, "main.sales.orders") {
		t.Fatalf("content search: %+v", res)
	}

	// Tag filter + query
	res = Search(files, "SELECT", []string{"crm"})
	if len(res) != 1 || res[0].Name != "churn.sql" {
		t.Fatalf("tag filter + query: %+v", res)
	}
}

func TestNotebookDetectionAndStrip(t *testing.T) {
	nb := "# Databricks notebook source\n# DBTITLE 1,Load data\ndf = spark.table('orders')\n\n# COMMAND ----------\n\n# MAGIC %sql\n# MAGIC SELECT * FROM orders\n"
	if !IsNotebookContent(nb) {
		t.Fatal("expected IsNotebookContent true")
	}
	script := "import pandas as pd\nprint('hello')\n"
	if IsNotebookContent(script) {
		t.Fatal("expected IsNotebookContent false for plain script")
	}

	stripped := StripNotebookFormat(nb)
	if strings.Contains(stripped, NotebookHeader) || strings.Contains(stripped, "# COMMAND") {
		t.Fatalf("header/separator remained: %q", stripped)
	}
	if !strings.Contains(stripped, "# Load data\ndf = spark.table('orders')") {
		t.Fatalf("code/title missing: %q", stripped)
	}
	if !strings.Contains(stripped, "# %sql\n# SELECT * FROM orders") {
		t.Fatalf("magic cell not commented cleanly: %q", stripped)
	}
}

func TestIsEmptyUntitled(t *testing.T) {
	dir := t.TempDir()
	u1, _ := NewUntitled(dir)
	if !IsEmptyUntitled(dir, u1.Path, SQL) {
		t.Fatal("empty Untitled-1.sql should be detected")
	}
	_ = Write(u1.Path, "SELECT 1")
	if IsEmptyUntitled(dir, u1.Path, SQL) {
		t.Fatal("non-empty Untitled-1.sql should not be empty")
	}
	named := filepath.Join(dir, "keep.sql")
	_ = os.WriteFile(named, nil, 0o644)
	if IsEmptyUntitled(dir, named, SQL) {
		t.Fatal("named file should not be treated as untitled")
	}
	nb, _ := NewUntitledExt(dir, Notebook, NotebookHeader+"\n")
	if !IsEmptyUntitled(dir, nb.Path, Notebook) {
		t.Fatal("header-only Untitled-1.py should be detected as empty")
	}
}

func TestAppendHistoryConcurrent(t *testing.T) {
	path := HistoryPath(t.TempDir(), "concurrent")
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			_ = AppendHistory(path, HistoryEntry{
				Time:      int64(n + 1),
				Statement: fmt.Sprintf("SELECT %d", n),
				Status:    "SUCCEEDED",
			})
		}(i)
	}
	wg.Wait()
	got, err := ReadHistory(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 20 {
		t.Fatalf("got %d entries, want 20", len(got))
	}
}
