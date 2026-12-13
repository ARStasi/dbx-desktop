// Package resultfile writes result-only exports. XLSX uses inline strings so
// values round-trip without formula interpretation or numeric precision loss.
package resultfile

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf16"
)

type Table struct {
	Headers []string    `json:"headers"`
	Rows    [][]*string `json:"rows"`
	Scope   string      `json:"scope"`
}

func literal(v string) string {
	t := strings.TrimSpace(v)
	if strings.HasPrefix(v, "\t") || strings.HasPrefix(v, "\r") || strings.HasPrefix(v, "\n") || (len(t) > 0 && strings.ContainsRune("=+-@", rune(t[0]))) {
		return "'" + v
	}
	return v
}

func (t Table) CSV() ([]byte, error) {
	var b bytes.Buffer
	w := csv.NewWriter(&b)
	w.UseCRLF = true
	headers := make([]string, len(t.Headers))
	for i, v := range t.Headers {
		headers[i] = literal(v)
	}
	if err := w.Write(headers); err != nil {
		return nil, err
	}
	for _, row := range t.Rows {
		fields := make([]string, len(t.Headers))
		for i, v := range row {
			if i < len(fields) && v != nil {
				fields[i] = literal(*v)
			}
		}
		if err := w.Write(fields); err != nil {
			return nil, err
		}
	}
	w.Flush()
	return b.Bytes(), w.Error()
}

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const relations = "http://schemas.openxmlformats.org/package/2006/relationships"
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml."

func (t Table) XLSX() ([]byte, error) {
	if len(t.Headers) > 16384 || len(t.Rows) > 1048575 {
		return nil, errors.New("result exceeds Excel dimensions")
	}
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for name, body := range map[string]string{
		"[Content_Types].xml":        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="` + mime + `sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="` + mime + `worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="` + mime + `worksheet+xml"/></Types>`,
		"_rels/.rels":                `<Relationships xmlns="` + relations + `"><Relationship Id="rId1" Type="` + rel + `/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
		"xl/workbook.xml":            `<workbook xmlns="` + ns + `" xmlns:r="` + rel + `"><sheets><sheet name="Rows" sheetId="1" r:id="rId1"/><sheet name="Scope" sheetId="2" r:id="rId2"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships xmlns="` + relations + `"><Relationship Id="rId1" Type="` + rel + `/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="` + rel + `/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
	} {
		w, err := z.Create(name)
		if err != nil {
			return nil, err
		}
		if _, err = io.WriteString(w, body); err != nil {
			return nil, err
		}
	}
	header := make([]*string, len(t.Headers))
	for i := range header {
		header[i] = &t.Headers[i]
	}
	for i, rows := range [][][]*string{append([][]*string{header}, t.Rows...), {{&t.Scope}}} {
		w, err := z.Create("xl/worksheets/sheet" + strconv.Itoa(i+1) + ".xml")
		if err != nil {
			return nil, err
		}
		fmt.Fprintf(w, `<worksheet xmlns="%s"><sheetData>`, ns)
		for _, row := range rows {
			io.WriteString(w, "<row>")
			for _, v := range row {
				if v == nil {
					io.WriteString(w, "<c/>")
					continue
				}
				if len(*v) > 32767 && len(utf16.Encode([]rune(*v))) > 32767 {
					return nil, errors.New("a cell exceeds Excel's text limit, use CSV")
				}
				io.WriteString(w, `<c t="inlineStr"><is><t xml:space="preserve">`)
				if err := xml.EscapeText(w, []byte(*v)); err != nil {
					return nil, err
				}
				io.WriteString(w, "</t></is></c>")
			}
			io.WriteString(w, "</row>")
		}
		io.WriteString(w, "</sheetData></worksheet>")
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}
