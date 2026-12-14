package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/databricks/databricks-sdk-go/client"
	"github.com/databricks/databricks-sdk-go/config"
	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/files"
	"github.com/wailsapp/wails/v3/pkg/application"

	"dbx-desktop/internal/settings"
)

// fakeFilesServer simulates the Databricks Files REST API (/api/2.0/fs/...) in memory.
type fakeFilesServer struct {
	mu    sync.Mutex
	dirs  map[string]bool
	files map[string][]byte
}

func newFakeFilesServer() *fakeFilesServer {
	return &fakeFilesServer{
		dirs:  map[string]bool{"/Volumes/main/raw/landing": true},
		files: map[string][]byte{},
	}
}

func (f *fakeFilesServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()

	if strings.HasPrefix(r.URL.Path, "/api/2.0/fs/directories") {
		dirPath := strings.TrimRight(strings.TrimPrefix(r.URL.Path, "/api/2.0/fs/directories"), "/")
		switch r.Method {
		case http.MethodPut:
			f.dirs[dirPath] = true
			w.WriteHeader(http.StatusNoContent)
		case http.MethodHead:
			if f.dirs[dirPath] {
				w.WriteHeader(http.StatusOK)
			} else {
				w.WriteHeader(http.StatusNotFound)
			}
		case http.MethodDelete:
			if !f.dirs[dirPath] {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			prefix := dirPath + "/"
			for k := range f.files {
				if strings.HasPrefix(k, prefix) {
					http.Error(w, `{"error_code":"INVALID_PARAMETER_VALUE","message":"directory not empty"}`, http.StatusBadRequest)
					return
				}
			}
			for k := range f.dirs {
				if strings.HasPrefix(k, prefix) {
					http.Error(w, `{"error_code":"INVALID_PARAMETER_VALUE","message":"directory not empty"}`, http.StatusBadRequest)
					return
				}
			}
			delete(f.dirs, dirPath)
			w.WriteHeader(http.StatusNoContent)
		case http.MethodGet:
			if !f.dirs[dirPath] {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			prefix := dirPath + "/"
			var entries []files.DirectoryEntry
			seen := map[string]bool{}
			for d := range f.dirs {
				if !strings.HasPrefix(d, prefix) {
					continue
				}
				rest := strings.TrimPrefix(d, prefix)
				if strings.Contains(rest, "/") || rest == "" || seen[rest] {
					continue
				}
				seen[rest] = true
				entries = append(entries, files.DirectoryEntry{
					Path:        d + "/", // Databricks often includes a trailing slash on directories.
					Name:        rest,
					IsDirectory: true,
				})
			}
			for fp, data := range f.files {
				if !strings.HasPrefix(fp, prefix) {
					continue
				}
				rest := strings.TrimPrefix(fp, prefix)
				if strings.Contains(rest, "/") || rest == "" {
					continue
				}
				entries = append(entries, files.DirectoryEntry{
					Path:         fp,
					Name:         rest,
					IsDirectory:  false,
					FileSize:     int64(len(data)),
					LastModified: 1700000000000,
				})
			}
			sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"contents": entries})
		}
		return
	}

	if strings.HasPrefix(r.URL.Path, "/api/2.0/fs/files") {
		filePath := strings.TrimPrefix(r.URL.Path, "/api/2.0/fs/files")
		switch r.Method {
		case http.MethodPut:
			if r.URL.Query().Get("overwrite") == "false" {
				if _, exists := f.files[filePath]; exists {
					http.Error(w, `{"error_code":"ALREADY_EXISTS","message":"file already exists"}`, http.StatusConflict)
					return
				}
			}
			body, _ := io.ReadAll(r.Body)
			// Ensure parent directories exist.
			parts := strings.Split(strings.TrimPrefix(filePath, "/"), "/")
			for i := 4; i < len(parts); i++ {
				f.dirs["/"+strings.Join(parts[:i], "/")] = true
			}
			f.files[filePath] = body
			w.WriteHeader(http.StatusNoContent)
		case http.MethodHead:
			data, ok := f.files[filePath]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Length", json.Number(string(rune('0'))).String())
			w.Header().Set("Content-Length", fmtInt(len(data)))
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, ok := f.files[filePath]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Length", fmtInt(len(data)))
			_, _ = w.Write(data)
		case http.MethodDelete:
			if _, ok := f.files[filePath]; !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			delete(f.files, filePath)
			w.WriteHeader(http.StatusNoContent)
		}
		return
	}

	w.WriteHeader(http.StatusNotFound)
}

func fmtInt(n int) string {
	return strings.TrimSpace(json.Number(string([]byte(itoa(n)))).String())
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}

func newTestVolumeService(t *testing.T) (*VolumeService, *fakeFilesServer) {
	t.Helper()
	fake := newFakeFilesServer()
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)

	api, err := client.New(&config.Config{
		Host:  srv.URL,
		Token: "test-token",
	})
	if err != nil {
		t.Fatal(err)
	}
	pool := newClientPool("", func() string { return "" })
	pool.clients["dev"] = &apiClients{
		api:     api,
		volumes: catalog.NewVolumes(api),
		files:   files.NewFiles(api),
	}

	store := settings.New(filepath.Join(t.TempDir(), "settings.json"))
	svc := &VolumeService{
		pool:      pool,
		store:     store,
		cacheDir:  filepath.Join(t.TempDir(), "cache"),
		transfers: map[string]context.CancelFunc{},
		emit:      func(TransferProgress) {},
	}
	return svc, fake
}

func TestVolumeServiceStateAndPrefs(t *testing.T) {
	svc, _ := newTestVolumeService(t)
	if err := svc.store.SetMeta("dev", settings.WorkspaceMeta{DefaultVolume: "main.raw.landing"}); err != nil {
		t.Fatal(err)
	}
	if err := svc.SavePrefs("dev", settings.VolumePrefs{
		LastPath:  "/volumes/main/raw/landing/sub/",
		Bookmarks: []string{"main.raw.landing", "/Volumes/main/raw/landing", "bad/path"},
	}); err != nil {
		t.Fatal(err)
	}
	st, err := svc.State("dev")
	if err != nil {
		t.Fatal(err)
	}
	if st.DefaultVolume != "/Volumes/main/raw/landing" {
		t.Fatalf("DefaultVolume = %q", st.DefaultVolume)
	}
	if st.LastPath != "/Volumes/main/raw/landing/sub" {
		t.Fatalf("LastPath = %q", st.LastPath)
	}
	if len(st.Bookmarks) != 1 || st.Bookmarks[0] != "/Volumes/main/raw/landing" {
		t.Fatalf("Bookmarks = %v", st.Bookmarks)
	}
}

func TestVolumeServiceFileSystemWorkflow(t *testing.T) {
	svc, fake := newTestVolumeService(t)
	root := "/Volumes/main/raw/landing"

	// 1. Create folder + reject duplicate.
	sub, err := svc.CreateFolder("dev", root, "incoming")
	if err != nil || sub != root+"/incoming" {
		t.Fatalf("CreateFolder: (%q, %v)", sub, err)
	}
	if _, err := svc.CreateFolder("dev", root, "incoming"); err == nil {
		t.Fatal("expected duplicate CreateFolder to fail")
	}

	// 2. Upload local folder (with .DS_Store ignored) + inspect conflicts.
	localSrc := t.TempDir()
	batchDir := filepath.Join(localSrc, "batch1")
	if err := os.MkdirAll(filepath.Join(batchDir, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(batchDir, ".DS_Store"), []byte("junk"), 0o644)
	_ = os.WriteFile(filepath.Join(batchDir, "sales.csv"), []byte("id,amount\n1,42\n"), 0o644)
	_ = os.WriteFile(filepath.Join(batchDir, "nested", "notes.txt"), []byte("hello volume"), 0o644)

	plan, err := svc.InspectLocalPaths("dev", sub, []string{batchDir})
	if err != nil {
		t.Fatal(err)
	}
	if plan.FileCount != 2 || plan.FolderCount != 2 || len(plan.Conflicts) != 0 {
		t.Fatalf("unexpected plan: %+v", plan)
	}

	up, err := svc.UploadPaths("dev", sub, []string{batchDir}, true, "up-1")
	if err != nil || up.FilesDone != 2 || len(up.Errors) != 0 {
		t.Fatalf("UploadPaths: %+v %v", up, err)
	}
	if _, junkUploaded := fake.files[sub+"/batch1/.DS_Store"]; junkUploaded {
		t.Fatal(".DS_Store should not have been uploaded")
	}

	// Re-inspecting should detect batch1 conflict, and upload with overwrite=false skips existing files.
	plan2, err := svc.InspectLocalPaths("dev", sub, []string{batchDir})
	if err != nil || len(plan2.Conflicts) != 1 || plan2.Conflicts[0] != "batch1" {
		t.Fatalf("expected conflict on batch1, got %+v %v", plan2, err)
	}
	upSkip, err := svc.UploadPaths("dev", sub, []string{batchDir}, false, "up-2")
	if err != nil || upSkip.Skipped != 2 || upSkip.FilesDone != 0 {
		t.Fatalf("expected 2 skipped files, got %+v %v", upSkip, err)
	}

	// 3. ListDir returns folders first and strips trailing slashes.
	entries, err := svc.ListDir("dev", sub+"/batch1")
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || !entries[0].IsDir || entries[0].Name != "nested" || entries[0].Path != sub+"/batch1/nested" {
		t.Fatalf("unexpected ListDir entries: %+v", entries)
	}

	// 4. Preview + inline edit save.
	prev, err := svc.PreviewFile("dev", sub+"/batch1/sales.csv")
	if err != nil || prev.Kind != "csv" || !prev.Editable || len(prev.Rows) != 1 {
		t.Fatalf("unexpected preview: %+v %v", prev, err)
	}
	if err := svc.SaveTextContent("dev", sub+"/batch1/sales.csv", "id,amount\n1,99\n"); err != nil {
		t.Fatal(err)
	}

	// 5. Copy into same directory creates "... copy.csv".
	cpRes, err := svc.TransferItems("dev", []VolumeItemRef{{Path: sub + "/batch1/sales.csv", IsDir: false}}, sub+"/batch1", false, false, "cp-1")
	if err != nil || len(cpRes.Succeeded) != 1 || cpRes.Succeeded[0] != sub+"/batch1/sales copy.csv" {
		t.Fatalf("copy in same dir: %+v %v", cpRes, err)
	}

	// 6. Rename file.
	renamed, err := svc.RenameItem("dev", sub+"/batch1/sales copy.csv", "sales_v2.csv", false, "rn-1")
	if err != nil || renamed != sub+"/batch1/sales_v2.csv" {
		t.Fatalf("RenameItem: %q %v", renamed, err)
	}
	if _, oldStillThere := fake.files[sub+"/batch1/sales copy.csv"]; oldStillThere {
		t.Fatal("old file should have been removed after rename")
	}

	// 7. Refuse moving folder into itself.
	badMove, err := svc.TransferItems("dev", []VolumeItemRef{{Path: sub + "/batch1", IsDir: true}}, sub+"/batch1/nested", true, true, "mv-bad")
	if err != nil || len(badMove.Errors) == 0 {
		t.Fatalf("expected error moving folder into itself, got %+v %v", badMove, err)
	}

	// 8. Download directory recursively to local disk.
	dlDir := t.TempDir()
	dl, err := svc.DownloadItemsToDir("dev", []VolumeItemRef{{Path: sub + "/batch1", IsDir: true}}, dlDir, "dl-1")
	if err != nil || dl.FilesDone != 3 || len(dl.Errors) != 0 {
		t.Fatalf("DownloadItemsToDir: %+v %v", dl, err)
	}
	gotBytes, err := os.ReadFile(filepath.Join(dlDir, "batch1", "sales.csv"))
	if err != nil || string(gotBytes) != "id,amount\n1,99\n" {
		t.Fatalf("downloaded file mismatch: %q %v", string(gotBytes), err)
	}

	// 9. Recursive delete of non-empty folder + refuse deleting volume root.
	delRoot, err := svc.DeleteItems("dev", []VolumeItemRef{{Path: root, IsDir: true}}, "del-root")
	if err != nil || len(delRoot.Errors) == 0 {
		t.Fatalf("expected error deleting volume root, got %+v %v", delRoot, err)
	}
	delRes, err := svc.DeleteItems("dev", []VolumeItemRef{{Path: sub, IsDir: true}}, "del-sub")
	if err != nil || len(delRes.Succeeded) != 1 || len(delRes.Errors) != 0 {
		t.Fatalf("recursive delete failed: %+v %v", delRes, err)
	}
	if fake.dirs[sub] {
		t.Fatal("incoming folder should be deleted")
	}
}

func TestVolumeDropFromTarget(t *testing.T) {
	files := []string{"/tmp/a.csv", "/tmp/b"}

	if _, ok := volumeDropFromTarget(nil, &application.DropTargetDetails{
		Attributes: map[string]string{"data-drop-view": "volumes"},
	}); ok {
		t.Fatal("expected empty file list to be ignored")
	}
	if _, ok := volumeDropFromTarget(files, nil); ok {
		t.Fatal("expected nil drop target details to fall back")
	}
	if _, ok := volumeDropFromTarget(files, &application.DropTargetDetails{
		Attributes: map[string]string{"data-file-drop-target": ""},
	}); ok {
		t.Fatal("expected non-volume target (e.g. SQL/Notebook) to fall back to files-dropped")
	}

	drop, ok := volumeDropFromTarget(files, &application.DropTargetDetails{
		Attributes: map[string]string{
			"data-file-drop-target": "",
			"data-drop-view":        "volumes",
			"data-drop-profile":     "prod",
			"data-drop-dest":        "/Volumes/main/raw/landing/sub",
		},
	})
	if !ok {
		t.Fatal("expected volume drop target to match")
	}
	if drop.Profile != "prod" || drop.DestDir != "/Volumes/main/raw/landing/sub" || len(drop.Files) != 2 {
		t.Fatalf("unexpected drop payload: %+v", drop)
	}
}
