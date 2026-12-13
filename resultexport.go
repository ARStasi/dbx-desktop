package main

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"dbx-desktop/internal/resultfile"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// SaveResult exports only the supplied projection. A pre-existing sidecar
// must never be overwritten as a side effect of a CSV file dialog.
func (s *SQLService) SaveResult(name, format string, table resultfile.Table, png string) (string, error) {
	var content []byte
	var err error
	switch format {
	case "csv":
		content, err = table.CSV()
	case "xlsx":
		content, err = table.XLSX()
	case "png":
		content, err = base64.StdEncoding.DecodeString(png)
		if err == nil && !strings.HasPrefix(string(content), "\x89PNG\r\n\x1a\n") {
			err = errors.New("invalid chart image")
		}
	default:
		return "", errors.New("unknown export format")
	}
	if err != nil {
		return "", err
	}
	app := application.Get()
	if app == nil {
		return "", errors.New("file dialog unavailable")
	}
	path, err := app.Dialog.SaveFile().SetFilename(filepath.Base(name)+"."+format).AddFilter(strings.ToUpper(format), "*."+format).PromptForSingleSelection()
	if err != nil || path == "" {
		return "", err
	}
	if !strings.EqualFold(filepath.Ext(path), "."+format) {
		return "", errors.New("choose a filename ending in ." + format)
	}
	if err = writeResult(path, content, table.Scope, format == "csv"); err != nil {
		return "", err
	}
	return path, nil
}

func writeResult(path string, content []byte, scope string, companion bool) error {
	side := path + ".scope.txt"
	if companion {
		f, err := os.OpenFile(side, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return errors.New("cannot create the scope file, choose a new filename")
		}
		_, err = f.WriteString(scope + "\n")
		closeErr := f.Close()
		if err != nil || closeErr != nil {
			os.Remove(side)
			return errors.New("could not write the scope file")
		}
	}
	if err := os.WriteFile(path, content, 0600); err != nil {
		if companion {
			os.Remove(side)
		}
		return cleanFileErr(err)
	}
	return nil
}
