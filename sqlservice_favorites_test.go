package main

import (
	"reflect"
	"testing"

	"dbx-desktop/internal/settings"
)

func TestCleanFavorites(t *testing.T) {
	got := cleanFavorites([]settings.CatalogFavorite{
		{Catalog: "sandbox", Schema: "b"},
		{Catalog: " main "},
		{Catalog: ""},
		{Catalog: "Sandbox"},
		{Catalog: "sandbox", Schema: "b"},
		{Catalog: "main", Schema: "Alpha"},
	})
	want := []settings.CatalogFavorite{
		{Catalog: "main"},
		{Catalog: "main", Schema: "Alpha"},
		{Catalog: "Sandbox"},
		{Catalog: "sandbox", Schema: "b"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}
