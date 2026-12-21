// Package workbook validates the intentionally small read-only SQL subset
// supported by refresh. Parameter values never become statement text.
package workbook

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"dbx-desktop/internal/sqlexec"
)

type Input struct {
	Name    string   `json:"name"`
	Kind    string   `json:"kind"`
	Choices []string `json:"choices"`
	Value   string   `json:"value"`
}

var namePattern = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_]*$")
var marker = regexp.MustCompile(`:[a-zA-Z_][a-zA-Z0-9_]*`)
var forbidden = regexp.MustCompile(`(?i)\b(insert|update|delete|merge|drop|alter|create|use|grant|revoke|copy|set|call|truncate|execute|put|remove|replace|optimize|vacuum|refresh|cache|uncache|assert_true|raise_error|secret|http_request|ai_query)\b`)
var unsupported = regexp.MustCompile(`(?i)(?:\b(?:from|join|as|table|into)\s*|\.\s*):[\w]+|:[\w]+\s*\.`)
var identifier = regexp.MustCompile(`(?i)\bidentifier\s*\(\s*(:[a-z_][a-z0-9_]*)\s*\)`)
var selectLeading = regexp.MustCompile(`(?i)^select\b`)
var bareIdentifier = regexp.MustCompile(`(?i)\bidentifier\s*\(`)

func Validate(statement string, inputs []Input) ([]sqlexec.Parameter, error) {
	sql := strings.TrimSpace(statement)
	if !selectLeading.MatchString(sql) || strings.ContainsAny(sql, ";?\\\x00") || strings.Contains(sql, "/*") || strings.Contains(sql, "--") || strings.Contains(sql, "::") || strings.Contains(sql, "$$") {
		return nil, errors.New("workbooks require one SELECT without comments, escapes or a semicolon")
	}
	// Blank literals and quoted identifiers before classifying parameter positions.
	clean := []byte(sql)
	for i := 0; i < len(clean); i++ {
		q := clean[i]
		if q != '\'' && q != '"' && q != 96 {
			continue
		}
		clean[i] = ' '
		i++
		for i < len(clean) && clean[i] != q {
			clean[i] = ' '
			i++
		}
		if i == len(clean) {
			return nil, errors.New("unclosed SQL quote")
		}
		clean[i] = ' '
	}
	code := string(clean)
	if forbidden.MatchString(code) || unsupported.MatchString(code) || strings.Contains(marker.ReplaceAllString(code, ""), ":") {
		return nil, errors.New("unsupported operation or parameter position in workbook")
	}
	byName := map[string]Input{}
	for _, p := range inputs {
		if !namePattern.MatchString(p.Name) || byName[p.Name].Name != "" {
			return nil, errors.New("parameter names must be unique SQL identifiers")
		}
		byName[p.Name] = p
	}
	for _, m := range identifier.FindAllStringSubmatch(code, -1) {
		if byName[m[1][1:]].Kind != "choice" {
			return nil, errors.New("IDENTIFIER needs an approved choice parameter")
		}
	}
	if bareIdentifier.MatchString(identifier.ReplaceAllString(code, "")) {
		return nil, errors.New("only IDENTIFIER(:choice) is supported")
	}
	out := []sqlexec.Parameter{}
	used := map[string]bool{}
	for _, m := range marker.FindAllString(code, -1) {
		name := m[1:]
		if used[name] {
			continue
		}
		used[name] = true
		p, ok := byName[name]
		if !ok {
			return nil, fmt.Errorf("define parameter %s", m)
		}
		kind := "STRING"
		valid := false
		switch p.Kind {
		case "text":
			valid = true
		case "number":
			n, err := strconv.ParseFloat(p.Value, 64)
			valid = err == nil && !math.IsInf(n, 0) && !math.IsNaN(n)
			kind = "DOUBLE"
		case "date":
			_, err := time.Parse(time.DateOnly, p.Value)
			valid = err == nil
			kind = "DATE"
		case "choice":
			valid = p.Value != "" && slices.Contains(p.Choices, p.Value)
		}
		if !valid {
			return nil, fmt.Errorf("invalid %s value for %s", p.Kind, m)
		}
		out = append(out, sqlexec.Parameter{Name: name, Type: kind, Value: p.Value})
	}
	return out, nil
}
