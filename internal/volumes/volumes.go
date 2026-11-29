// Package volumes holds pure path, preview, and SQL helpers for Unity Catalog
// volumes. All network calls live in the service layer so this logic stays
// portable and easy to test.
package volumes

import (
	"bytes"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"unicode/utf8"
)

const (
	// MaxTextPreviewBytes caps how much of a text/CSV/JSON file is streamed for inline preview.
	MaxTextPreviewBytes = 256 << 10 // 256 KiB
	// MaxImagePreviewBytes caps inline image previews.
	MaxImagePreviewBytes = 8 << 20 // 8 MiB
	// MaxEditableBytes caps inline editing of text files.
	MaxEditableBytes = 1 << 20 // 1 MiB
	// MaxCSVPreviewRows caps how many rows are parsed for tabular CSV/TSV previews.
	MaxCSVPreviewRows = 100
)

// Parts is a parsed Unity Catalog volume path.
type Parts struct {
	// Path is the canonical path, e.g. /Volumes/cat/sch/vol/sub/file.csv.
	Path string
	// Catalog, Schema, and Volume name the enclosing volume.
	Catalog string
	Schema  string
	Volume  string
	// VolumeRoot is /Volumes/<catalog>/<schema>/<volume>.
	VolumeRoot string
	// RelPath is the slash-separated path inside the volume, or "" at the root.
	RelPath string
	// Parent is the parent directory inside the volume, or "" at the volume root.
	Parent string
	// Name is the final path segment (volume name when at the volume root).
	Name string
}

// IsRoot reports whether the path points at the volume root itself.
func (p Parts) IsRoot() bool { return p.RelPath == "" }

// CleanPath normalizes a Unity Catalog volume path. It accepts either a full
// /Volumes/<catalog>/<schema>/<volume>[/...] path or the dotted shorthand
// <catalog>.<schema>.<volume> (used for workspace default volumes).
func CleanPath(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errors.New("volume path cannot be empty")
	}
	if strings.ContainsRune(s, 0) {
		return "", errors.New("volume path contains an invalid character")
	}
	s = strings.ReplaceAll(s, "\\", "/")

	// Accept dotted shorthand "catalog.schema.volume" (with no slashes).
	if !strings.HasPrefix(s, "/") && !strings.Contains(s, "/") {
		segs := strings.Split(s, ".")
		if len(segs) == 3 && segs[0] != "" && segs[1] != "" && segs[2] != "" {
			s = "/Volumes/" + segs[0] + "/" + segs[1] + "/" + segs[2]
		}
	}

	// Allow case-insensitive "/volumes/..." prefix and normalize to "/Volumes/...".
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "/volumes/") {
		s = "/Volumes/" + s[len("/volumes/"):]
	} else if !strings.HasPrefix(s, "/Volumes/") {
		return "", errors.New("volume path must start with /Volumes/<catalog>/<schema>/<volume>")
	}

	// Reject any traversal segments before cleaning.
	for _, seg := range strings.Split(s, "/") {
		if seg == ".." || seg == "." {
			return "", errors.New("volume path cannot contain . or .. segments")
		}
	}

	cleaned := path.Clean(s)
	parts := strings.Split(strings.TrimPrefix(cleaned, "/"), "/")
	if len(parts) < 4 || parts[0] != "Volumes" || parts[1] == "" || parts[2] == "" || parts[3] == "" {
		return "", errors.New("volume path must include catalog, schema, and volume name")
	}
	return cleaned, nil
}

// ParsePath cleans and splits a volume path into its components.
func ParsePath(raw string) (Parts, error) {
	cleaned, err := CleanPath(raw)
	if err != nil {
		return Parts{}, err
	}
	segs := strings.Split(strings.TrimPrefix(cleaned, "/"), "/")
	root := "/Volumes/" + segs[1] + "/" + segs[2] + "/" + segs[3]
	p := Parts{
		Path:       cleaned,
		Catalog:    segs[1],
		Schema:     segs[2],
		Volume:     segs[3],
		VolumeRoot: root,
		Name:       segs[len(segs)-1],
	}
	if len(segs) > 4 {
		p.RelPath = strings.Join(segs[4:], "/")
		p.Parent = path.Dir(cleaned)
	}
	return p, nil
}

// ValidateName checks that name is a single file or folder name (not a path).
func ValidateName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("name cannot be empty")
	}
	if name == "." || name == ".." {
		return "", errors.New("name cannot be . or ..")
	}
	if strings.ContainsAny(name, `/\`) || strings.ContainsRune(name, 0) {
		return "", errors.New("name cannot contain slashes or invalid characters")
	}
	return name, nil
}

// Join appends a validated single-segment child name onto a volume directory path.
func Join(dir, name string) (string, error) {
	cleanDir, err := CleanPath(dir)
	if err != nil {
		return "", err
	}
	cleanName, err := ValidateName(name)
	if err != nil {
		return "", err
	}
	return cleanDir + "/" + cleanName, nil
}

// IsSameOrDescendant reports whether target is equal to or inside ancestor.
func IsSameOrDescendant(ancestor, target string) bool {
	a, err1 := CleanPath(ancestor)
	t, err2 := CleanPath(target)
	if err1 != nil || err2 != nil {
		return false
	}
	return t == a || strings.HasPrefix(t, a+"/")
}

// IsIgnoredLocalName reports OS metadata files that should be skipped when
// uploading a local folder recursively.
func IsIgnoredLocalName(name string) bool {
	switch name {
	case ".DS_Store", "Thumbs.db", "desktop.ini":
		return true
	default:
		return strings.HasPrefix(name, "._")
	}
}

// ImageMIME returns the MIME type for inline-previewable image extensions, or "".
func ImageMIME(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".svg":
		return "image/svg+xml"
	case ".bmp":
		return "image/bmp"
	case ".ico":
		return "image/x-icon"
	default:
		return ""
	}
}

// Preview holds a lightweight inline preview of a volume file.
type Preview struct {
	Path      string     `json:"path"`
	Name      string     `json:"name"`
	Kind      string     `json:"kind"` // text, json, csv, image, binary
	TotalSize int64      `json:"totalSize"`
	Truncated bool       `json:"truncated"`
	Editable  bool       `json:"editable"`
	Text      string     `json:"text,omitempty"`
	DataURL   string     `json:"dataUrl,omitempty"`
	Columns   []string   `json:"columns,omitempty"`
	Rows      [][]string `json:"rows,omitempty"`
	Note      string     `json:"note,omitempty"`
}

// BuildPreview builds a Preview from a downloaded prefix (or full image bytes).
func BuildPreview(filePath string, data []byte, totalSize int64, truncated bool) Preview {
	name := path.Base(filePath)
	ext := strings.ToLower(path.Ext(name))
	if totalSize <= 0 {
		totalSize = int64(len(data))
	}
	out := Preview{
		Path:      filePath,
		Name:      name,
		TotalSize: totalSize,
		Truncated: truncated,
	}

	if mime := ImageMIME(name); mime != "" && mime != "image/svg+xml" {
		if truncated {
			out.Kind = "binary"
			out.Note = fmt.Sprintf("Image is larger than %d MB and cannot be previewed inline.", MaxImagePreviewBytes>>20)
			return out
		}
		out.Kind = "image"
		out.DataURL = "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)
		return out
	}

	// Check for binary content (NUL bytes or invalid UTF-8 outside a trailing
	// incomplete rune caused by truncation).
	sample := data
	if truncated {
		sample = trimIncompleteUTF8(sample)
	}
	if isBinary(sample) {
		out.Kind = "binary"
		out.Note = binaryNote(ext)
		return out
	}

	text := string(sample)
	editable := !truncated && totalSize <= MaxEditableBytes

	switch ext {
	case ".csv", ".tsv":
		delim := ','
		if ext == ".tsv" {
			delim = '\t'
		}
		cols, rows, ok := parseDelimited(text, delim, MaxCSVPreviewRows)
		if ok {
			out.Kind = "csv"
			out.Columns = cols
			out.Rows = rows
			out.Text = text
			out.Editable = editable
			return out
		}
	case ".json":
		out.Kind = "json"
		out.Text = text
		out.Editable = editable
		if !truncated && json.Valid(sample) {
			// Frontend can toggle pretty-printing, raw text kept intact for editing.
		}
		return out
	case ".svg":
		if !truncated {
			out.Kind = "image"
			out.DataURL = "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(sample)
			out.Text = text
			out.Editable = editable
			return out
		}
	}

	out.Kind = "text"
	out.Text = text
	out.Editable = editable
	return out
}

func trimIncompleteUTF8(b []byte) []byte {
	// Walk back up to 3 bytes if truncation cut a multi-byte UTF-8 sequence.
	for i := 1; i <= 3 && i <= len(b); i++ {
		if utf8.Valid(b[:len(b)-i+1]) {
			return b[:len(b)-i+1]
		}
	}
	return b
}

func isBinary(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	if bytes.IndexByte(b, 0) >= 0 {
		return true
	}
	return !utf8.Valid(b)
}

func binaryNote(ext string) string {
	switch ext {
	case ".parquet":
		return "Parquet data file. Use Query in SQL to inspect rows and schema with read_files."
	case ".avro", ".orc":
		return strings.ToUpper(strings.TrimPrefix(ext, ".")) + " data file. Use Query in SQL to inspect rows with read_files."
	case ".zip", ".gz", ".tar", ".tgz", ".7z", ".rar":
		return "Compressed archive. Download to extract locally."
	case ".pdf":
		return "PDF document. Open locally or download to view."
	case ".xlsx", ".xls":
		return "Excel workbook. Open locally or download to view."
	case ".whl":
		return "Python wheel package."
	default:
		return "Binary file cannot be previewed as text. Download or open locally."
	}
}

func parseDelimited(text string, delim rune, maxRows int) ([]string, [][]string, bool) {
	r := csv.NewReader(strings.NewReader(text))
	r.Comma = delim
	r.FieldsPerRecord = -1
	r.LazyQuotes = true

	header, err := r.Read()
	if err != nil || len(header) == 0 {
		return nil, nil, false
	}
	// Strip UTF-8 BOM from first header cell if present.
	header[0] = strings.TrimPrefix(header[0], "\uFEFF")

	rows := make([][]string, 0, min(maxRows, 32))
	for len(rows) < maxRows {
		rec, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			// Truncated last line is normal when previewing large CSVs.
			break
		}
		rows = append(rows, rec)
	}
	return header, rows, true
}

// SQLReadFiles returns a Databricks SQL query using read_files() for the given
// volume path, or "" if the file format is not a standard tabular/data file.
func SQLReadFiles(volumePath string) string {
	clean, err := CleanPath(volumePath)
	if err != nil {
		return ""
	}
	escaped := strings.ReplaceAll(clean, "'", "''")
	ext := strings.ToLower(path.Ext(clean))
	switch ext {
	case ".csv":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'csv',\n  header => true\n)\nLIMIT 100;", escaped)
	case ".tsv":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'csv',\n  delimiter => '\\t',\n  header => true\n)\nLIMIT 100;", escaped)
	case ".parquet":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'parquet'\n)\nLIMIT 100;", escaped)
	case ".json", ".jsonl", ".ndjson":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'json'\n)\nLIMIT 100;", escaped)
	case ".avro":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'avro'\n)\nLIMIT 100;", escaped)
	case ".orc":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'orc'\n)\nLIMIT 100;", escaped)
	case ".xml":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'xml'\n)\nLIMIT 100;", escaped)
	case ".txt", ".log":
		return fmt.Sprintf("SELECT *\nFROM read_files(\n  '%s',\n  format => 'text'\n)\nLIMIT 100;", escaped)
	default:
		return fmt.Sprintf("SELECT *\nFROM read_files('%s')\nLIMIT 100;", escaped)
	}
}
