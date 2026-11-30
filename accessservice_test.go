package main

import (
	"testing"
	"time"

	"dbx-desktop/internal/access"
)

func TestMarkDeniedHidesFeature(t *testing.T) {
	s := &AccessService{cache: map[string]Capabilities{}, denied: map[string]map[string]string{}}
	c := Capabilities{Profile: "p", UnityCatalog: access.Yes, Warehouses: 1, CheckedAt: time.Now().UnixMilli()}
	for _, name := range access.SystemTables {
		c.SystemTables = append(c.SystemTables, access.Table{Name: name, Access: access.Yes})
	}
	s.mu.Lock()
	c = s.applyDenied("p", c)
	s.mu.Unlock()
	s.cache["p"] = c
	if !c.Has(access.FeatureInsightsAudit) {
		t.Fatal("audit should start available")
	}

	if !s.markDenied("p", []string{access.Audit}, "refused") {
		t.Fatal("hiding audit should report a change")
	}
	got, _ := s.Capabilities("p", false)
	if got.Has(access.FeatureInsightsAudit) {
		t.Error("audit should be hidden after a refused query")
	}
	if !got.Has(access.FeatureInsightsCost) || !got.Has(access.FeatureInsights) {
		t.Error("other insights should stay")
	}
	if s.markDenied("p", []string{access.Audit}, "refused") {
		t.Error("marking again should not report a change")
	}
}
