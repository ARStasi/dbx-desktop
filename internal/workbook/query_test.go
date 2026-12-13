package workbook

import "testing"

func TestParametersBoundNotInterpolated(t *testing.T) {
	inputs := []Input{{Name: "period", Kind: "date", Value: "2026-11-01"}, {Name: "product", Kind: "text", Value: "' OR true --"}, {Name: "table", Kind: "choice", Value: "main.orders", Choices: []string{"main.orders"}}}
	params, err := Validate("SELECT ':excluded', revenue FROM IDENTIFIER(:table) WHERE day>=:period AND product=:product OR other=:product", inputs)
	if err != nil || len(params) != 3 || params[1].Type != "DATE" || params[2].Value != inputs[1].Value {
		t.Fatal(params, err)
	}
	for _, s := range []string{"DELETE FROM t", "SELECT 1; DELETE FROM t", "SELECT * FROM :table", "SELECT * FROM IDENTIFIER(:product)", "SELECT * FROM identifier(concat('a', :product))", "SELECT 1 --\n;drop", "SELECT :absent", "SELECT secret('a','b')"} {
		if _, err := Validate(s, inputs); err == nil {
			t.Error("accepted", s)
		}
	}
	for _, p := range []Input{{"x", "date", nil, "2026-02-30"}, {"x", "number", nil, "NaN"}, {"x", "choice", []string{"a"}, "b"}} {
		if _, err := Validate("SELECT :x", []Input{p}); err == nil {
			t.Fatal("bad parameter")
		}
	}
}
