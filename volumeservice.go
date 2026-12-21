package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/databricks/databricks-sdk-go/service/catalog"
	"github.com/databricks/databricks-sdk-go/service/files"
	"github.com/wailsapp/wails/v3/pkg/application"

	"dbx-desktop/internal/settings"
	"dbx-desktop/internal/volumes"
)

const (
	transferTimeout       = 30 * time.Minute
	volumeTransferWorkers = 4
	volumeDeleteWorkers   = 8
)

// VolumeState is the initial state loaded when opening the Volumes view.
type VolumeState struct {
	LastPath      string                `json:"lastPath"`
	Bookmarks     []string              `json:"bookmarks"`
	DefaultVolume string                `json:"defaultVolume"`
	CatalogPrefs  settings.CatalogPrefs `json:"catalogPrefs"`
}

// VolumeSummary describes one Unity Catalog volume.
type VolumeSummary struct {
	Name            string `json:"name"`
	Catalog         string `json:"catalog"`
	Schema          string `json:"schema"`
	FullName        string `json:"fullName"`
	RootPath        string `json:"rootPath"`
	Type            string `json:"type"`
	Comment         string `json:"comment"`
	StorageLocation string `json:"storageLocation"`
	Owner           string `json:"owner"`
	UpdatedAt       int64  `json:"updatedAt"`
}

// VolumeEntry is a file or folder inside a Unity Catalog volume directory.
type VolumeEntry struct {
	Path     string `json:"path"`
	Name     string `json:"name"`
	IsDir    bool   `json:"isDir"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"`
	Ext      string `json:"ext"`
}

// VolumeItemRef identifies a file or folder in a volume for batch actions.
type VolumeItemRef struct {
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
}

// LocalUploadPlan summarizes a local selection before uploading it to a volume.
type LocalUploadPlan struct {
	FileCount   int      `json:"fileCount"`
	FolderCount int      `json:"folderCount"`
	TotalBytes  int64    `json:"totalBytes"`
	Conflicts   []string `json:"conflicts"`
}

// VolumeFileDrop is emitted on the "volume-files-dropped" event when local
// files or folders are dropped onto a Volumes drop target.
type VolumeFileDrop struct {
	Files   []string `json:"files"`
	Profile string   `json:"profile"`
	DestDir string   `json:"destDir"`
}

func volumeDropFromTarget(files []string, details *application.DropTargetDetails) (VolumeFileDrop, bool) {
	if len(files) == 0 || details == nil || details.Attributes == nil {
		return VolumeFileDrop{}, false
	}
	if details.Attributes["data-drop-view"] != "volumes" {
		return VolumeFileDrop{}, false
	}
	return VolumeFileDrop{
		Files:   files,
		Profile: details.Attributes["data-drop-profile"],
		DestDir: details.Attributes["data-drop-dest"],
	}, true
}

// TransferProgress is emitted on the "volume-transfer" event while uploads,
// downloads, moves, copies, or recursive deletes run.
type TransferProgress struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // upload, download, move, copy, delete
	Profile     string `json:"profile"`
	Status      string `json:"status"` // running, done, failed, cancelled
	CurrentItem string `json:"currentItem"`
	FilesDone   int    `json:"filesDone"`
	FilesTotal  int    `json:"filesTotal"`
	BytesDone   int64  `json:"bytesDone"`
	BytesTotal  int64  `json:"bytesTotal"`
	DestPath    string `json:"destPath"`
	Error       string `json:"error,omitempty"`
}

// TransferSummary is returned when an upload or download completes.
type TransferSummary struct {
	FilesDone  int      `json:"filesDone"`
	Skipped    int      `json:"skipped"`
	BytesDone  int64    `json:"bytesDone"`
	LocalPath  string   `json:"localPath,omitempty"`
	Errors     []string `json:"errors"`
	Cancelled  bool     `json:"cancelled"`
}

// BatchResult summarizes a multi-item volume operation (delete, move, copy).
type BatchResult struct {
	Succeeded []string `json:"succeeded"`
	Skipped   []string `json:"skipped"`
	Errors    []string `json:"errors"`
}

// VolumeService backs the Unity Catalog Volumes file manager.
type VolumeService struct {
	pool     *clientPool
	store    *settings.Store
	cacheDir string

	mu        sync.Mutex
	transfers map[string]context.CancelFunc
	emit      func(TransferProgress)
}

// NewVolumeService shares the workspace service's API clients and settings store.
func NewVolumeService(ws *WorkspaceService) (*VolumeService, error) {
	settingsPath, err := settings.DefaultPath()
	if err != nil {
		return nil, err
	}
	return &VolumeService{
		pool:      ws.pool,
		store:     ws.store,
		cacheDir:  filepath.Join(filepath.Dir(settingsPath), "volumes-cache"),
		transfers: map[string]context.CancelFunc{},
	}, nil
}

func (s *VolumeService) emitProgress(p TransferProgress) {
	if s.emit != nil {
		s.emit(p)
		return
	}
	if app := application.Get(); app != nil {
		app.Event.Emit("volume-transfer", p)
	}
}

func (s *VolumeService) startTransfer(id string) (context.Context, func()) {
	ctx, cancel := context.WithTimeout(context.Background(), transferTimeout)
	if id == "" {
		return ctx, cancel
	}
	s.mu.Lock()
	s.transfers[id] = cancel
	s.mu.Unlock()
	return ctx, func() {
		s.mu.Lock()
		delete(s.transfers, id)
		s.mu.Unlock()
		cancel()
	}
}

// CancelTransfer cancels an in-flight upload, download, copy, move, or delete.
func (s *VolumeService) CancelTransfer(transferID string) {
	s.mu.Lock()
	cancel, ok := s.transfers[transferID]
	s.mu.Unlock()
	if ok {
		cancel()
	}
}

// State returns saved bookmarks, last visited path, workspace default volume,
// and catalog visibility preferences for a profile.
func (s *VolumeService) State(profile string) (VolumeState, error) {
	prefs, err := s.store.Volumes(profile)
	if err != nil {
		return VolumeState{}, err
	}
	catPrefs, err := s.store.Catalogs(profile)
	if err != nil {
		return VolumeState{}, err
	}
	_, metas, err := s.store.Snapshot()
	if err != nil {
		return VolumeState{}, err
	}
	defVol := ""
	if raw := strings.TrimSpace(metas[profile].DefaultVolume); raw != "" {
		if cleaned, err := volumes.CleanPath(raw); err == nil {
			defVol = cleaned
		}
	}
	if prefs.Bookmarks == nil {
		prefs.Bookmarks = []string{}
	}
	if catPrefs.Visible == nil {
		catPrefs.Visible = []string{}
	}
	if catPrefs.Favorites == nil {
		catPrefs.Favorites = []settings.CatalogFavorite{}
	}
	return VolumeState{
		LastPath:      prefs.LastPath,
		Bookmarks:     prefs.Bookmarks,
		DefaultVolume: defVol,
		CatalogPrefs:  catPrefs,
	}, nil
}

// SavePrefs saves the last visited volume path and pinned bookmarks.
func (s *VolumeService) SavePrefs(profile string, prefs settings.VolumePrefs) error {
	if prefs.LastPath != "" {
		cleaned, err := volumes.CleanPath(prefs.LastPath)
		if err != nil {
			prefs.LastPath = ""
		} else {
			prefs.LastPath = cleaned
		}
	}
	seen := map[string]bool{}
	cleanMarks := make([]string, 0, len(prefs.Bookmarks))
	for _, b := range prefs.Bookmarks {
		cleaned, err := volumes.CleanPath(b)
		if err != nil || seen[cleaned] {
			continue
		}
		seen[cleaned] = true
		cleanMarks = append(cleanMarks, cleaned)
	}
	prefs.Bookmarks = cleanMarks
	return s.store.SetVolumes(profile, prefs)
}

// ListVolumes returns the Unity Catalog volumes inside a catalog and schema.
func (s *VolumeService) ListVolumes(profile, catalogName, schemaName string) ([]VolumeSummary, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	list, err := c.volumes.ListAll(ctx, catalog.ListVolumesRequest{
		CatalogName: catalogName,
		SchemaName:  schemaName,
	})
	if err != nil {
		return nil, remoteErr(err)
	}
	out := make([]VolumeSummary, 0, len(list))
	for _, v := range list {
		out = append(out, volumeSummary(v))
	}
	sort.SliceStable(out, func(i, j int) bool {
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// GetVolume fetches metadata for a single volume by catalog, schema, and name.
func (s *VolumeService) GetVolume(profile, catalogName, schemaName, volumeName string) (VolumeSummary, error) {
	c, err := s.pool.get(profile)
	if err != nil {
		return VolumeSummary{}, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	v, err := c.volumes.ReadByName(ctx, fmt.Sprintf("%s.%s.%s", catalogName, schemaName, volumeName))
	if err != nil {
		return VolumeSummary{}, remoteErr(err)
	}
	return volumeSummary(*v), nil
}

func volumeSummary(v catalog.VolumeInfo) VolumeSummary {
	full := v.FullName
	if full == "" && v.CatalogName != "" && v.SchemaName != "" && v.Name != "" {
		full = v.CatalogName + "." + v.SchemaName + "." + v.Name
	}
	return VolumeSummary{
		Name:            v.Name,
		Catalog:         v.CatalogName,
		Schema:          v.SchemaName,
		FullName:        full,
		RootPath:        fmt.Sprintf("/Volumes/%s/%s/%s", v.CatalogName, v.SchemaName, v.Name),
		Type:            string(v.VolumeType),
		Comment:         v.Comment,
		StorageLocation: v.StorageLocation,
		Owner:           v.Owner,
		UpdatedAt:       v.UpdatedAt,
	}
}

// ListDir lists files and folders in a volume directory. Folders come first,
// then files, each sorted alphabetically.
func (s *VolumeService) ListDir(profile, dirPath string) ([]VolumeEntry, error) {
	cleanDir, err := volumes.CleanPath(dirPath)
	if err != nil {
		return nil, err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return nil, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	return listDir(ctx, c.files, cleanDir)
}

func listDir(ctx context.Context, api *files.FilesAPI, cleanDir string) ([]VolumeEntry, error) {
	raw, err := api.ListDirectoryContentsAll(ctx, files.ListDirectoryContentsRequest{DirectoryPath: cleanDir})
	if err != nil {
		if isMissing(err) {
			return nil, fmt.Errorf("%s does not exist", cleanDir)
		}
		return nil, remoteErr(err)
	}
	out := make([]VolumeEntry, 0, len(raw))
	for _, e := range raw {
		entryPath := strings.TrimRight(e.Path, "/")
		if entryPath == "" {
			if e.Name == "" {
				continue
			}
			entryPath = cleanDir + "/" + e.Name
		}
		name := e.Name
		if name == "" {
			name = path.Base(entryPath)
		}
		ext := ""
		if !e.IsDirectory {
			ext = strings.ToLower(strings.TrimPrefix(path.Ext(name), "."))
		}
		out = append(out, VolumeEntry{
			Path:     entryPath,
			Name:     name,
			IsDir:    e.IsDirectory,
			Size:     e.FileSize,
			Modified: e.LastModified,
			Ext:      ext,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// StatPath reports whether targetPath is a "file", "dir", or "" (not found).
func (s *VolumeService) StatPath(profile, targetPath string) (string, error) {
	clean, err := volumes.CleanPath(targetPath)
	if err != nil {
		return "", err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return "", remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	return statPath(ctx, c.files, clean)
}

func statPath(ctx context.Context, api *files.FilesAPI, clean string) (string, error) {
	var (
		fileErr error
		dirErr  error
		wg      sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, fileErr = api.GetMetadataByFilePath(ctx, clean)
	}()
	go func() {
		defer wg.Done()
		dirErr = api.GetDirectoryMetadataByDirectoryPath(ctx, clean)
	}()
	wg.Wait()

	if fileErr == nil {
		return "file", nil
	}
	if dirErr == nil {
		return "dir", nil
	}
	if isMissing(fileErr) && isMissing(dirErr) {
		return "", nil
	}
	if !isMissing(fileErr) {
		return "", remoteErr(fileErr)
	}
	return "", remoteErr(dirErr)
}

// PreviewFile streams a bounded prefix of a volume file for Quick Look preview.
func (s *VolumeService) PreviewFile(profile, filePath string) (volumes.Preview, error) {
	clean, err := volumes.CleanPath(filePath)
	if err != nil {
		return volumes.Preview{}, err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return volumes.Preview{}, remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()

	name := path.Base(clean)
	mime := volumes.ImageMIME(name)
	limit := int64(volumes.MaxTextPreviewBytes)
	var totalSize int64
	// Only pre-check metadata for binary images so we can skip downloading
	// images larger than MaxImagePreviewBytes. Text/CSV/JSON previews get
	// ContentLength directly from DownloadByFilePath, saving an entire RTT.
	if mime != "" && mime != "image/svg+xml" {
		limit = int64(volumes.MaxImagePreviewBytes)
		if meta, err := c.files.GetMetadataByFilePath(ctx, clean); err == nil && meta != nil {
			totalSize = meta.ContentLength
		}
		if totalSize > limit {
			return volumes.BuildPreview(clean, nil, totalSize, true), nil
		}
	}

	resp, err := c.files.DownloadByFilePath(ctx, clean)
	if err != nil {
		if isMissing(err) {
			return volumes.Preview{}, fmt.Errorf("%s no longer exists", name)
		}
		return volumes.Preview{}, remoteErr(err)
	}
	defer resp.Contents.Close()

	if resp.ContentLength > 0 && totalSize == 0 {
		totalSize = resp.ContentLength
	}
	buf, err := io.ReadAll(io.LimitReader(resp.Contents, limit+1))
	if err != nil {
		return volumes.Preview{}, remoteErr(err)
	}
	truncated := int64(len(buf)) > limit
	if truncated {
		buf = buf[:limit]
	}
	return volumes.BuildPreview(clean, buf, totalSize, truncated), nil
}

// SaveTextContent writes edited text back to a volume file.
func (s *VolumeService) SaveTextContent(profile, filePath, content string) error {
	clean, err := volumes.CleanPath(filePath)
	if err != nil {
		return err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	err = c.files.Upload(ctx, files.UploadRequest{
		FilePath:        clean,
		Contents:        io.NopCloser(strings.NewReader(content)),
		Overwrite:       true,
		ForceSendFields: []string{"Overwrite"},
	})
	if err != nil {
		return remoteErr(err)
	}
	return nil
}

// CreateFolder creates a new subdirectory inside parentDir and returns its path.
func (s *VolumeService) CreateFolder(profile, parentDir, name string) (string, error) {
	target, err := volumes.Join(parentDir, name)
	if err != nil {
		return "", err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return "", remoteErr(err)
	}
	ctx, cancel := withTimeout()
	defer cancel()
	if kind, err := statPath(ctx, c.files, target); err == nil && kind != "" {
		return "", fmt.Errorf("%s already exists in this folder", path.Base(target))
	}
	if err := c.files.CreateDirectory(ctx, files.CreateDirectoryRequest{DirectoryPath: target}); err != nil {
		return "", remoteErr(err)
	}
	return target, nil
}

// RenameItem renames a file or folder within its parent directory.
func (s *VolumeService) RenameItem(profile, itemPath, newName string, isDir bool, transferID string) (string, error) {
	parts, err := volumes.ParsePath(itemPath)
	if err != nil {
		return "", err
	}
	if parts.IsRoot() {
		return "", errors.New("a volume itself cannot be renamed here")
	}
	cleanName, err := volumes.ValidateName(newName)
	if err != nil {
		return "", err
	}
	destPath := parts.Parent + "/" + cleanName
	if destPath == parts.Path {
		return parts.Path, nil
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return "", remoteErr(err)
	}
	ctx, cleanup := s.startTransfer(transferID)
	defer cleanup()

	if kind, err := statPath(ctx, c.files, destPath); err == nil && kind != "" {
		return "", fmt.Errorf("%s already exists in this folder", cleanName)
	}

	if isDir {
		if err := s.copyRemoteDir(ctx, c.files, profile, transferID, "move", parts.Path, destPath, false); err != nil {
			return "", err
		}
		if err := s.deleteRemoteDir(ctx, c.files, profile, transferID, parts.Path, false); err != nil {
			return "", fmt.Errorf("renamed copy succeeded, but could not remove old folder: %w", err)
		}
	} else {
		if err := copyRemoteFile(ctx, c.files, parts.Path, destPath, false); err != nil {
			return "", err
		}
		if err := c.files.DeleteByFilePath(ctx, parts.Path); err != nil {
			return "", fmt.Errorf("renamed copy succeeded, but could not remove old file: %w", err)
		}
	}
	return destPath, nil
}

// TransferItems copies or moves files and folders into destDir (within the
// same volume or across volumes).
func (s *VolumeService) TransferItems(profile string, items []VolumeItemRef, destDir string, move bool, overwrite bool, transferID string) (BatchResult, error) {
	out := BatchResult{Succeeded: []string{}, Skipped: []string{}, Errors: []string{}}
	cleanDest, err := volumes.CleanPath(destDir)
	if err != nil {
		return out, err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return out, remoteErr(err)
	}
	ctx, cleanup := s.startTransfer(transferID)
	defer cleanup()

	kind := "copy"
	if move {
		kind = "move"
	}
	total := len(items)
	s.emitProgress(TransferProgress{
		ID: transferID, Kind: kind, Profile: profile, Status: "running",
		FilesTotal: total, DestPath: cleanDest,
	})

	for idx, it := range items {
		if ctx.Err() != nil {
			out.Errors = append(out.Errors, "operation cancelled")
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: kind, Profile: profile, Status: "cancelled",
				FilesDone: idx, FilesTotal: total, DestPath: cleanDest,
			})
			return out, nil
		}
		parts, err := volumes.ParsePath(it.Path)
		if err != nil {
			out.Errors = append(out.Errors, err.Error())
			continue
		}
		if parts.IsRoot() {
			out.Errors = append(out.Errors, fmt.Sprintf("cannot %s a volume root", kind))
			continue
		}
		if it.IsDir && volumes.IsSameOrDescendant(parts.Path, cleanDest) {
			out.Errors = append(out.Errors, fmt.Sprintf("cannot %s %s into itself", kind, parts.Name))
			continue
		}
		target := cleanDest + "/" + parts.Name
		if target == parts.Path {
			if move {
				out.Skipped = append(out.Skipped, parts.Name)
				continue
			}
			// Copying into the same folder creates a "copy" name automatically, like Finder/Explorer.
			var pickErr error
			target, pickErr = uniqueRemoteCopyPath(ctx, c.files, cleanDest, parts.Name, it.IsDir)
			if pickErr != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", parts.Name, pickErr))
				continue
			}
		} else if !overwrite {
			if existing, err := statPath(ctx, c.files, target); err == nil && existing != "" {
				out.Skipped = append(out.Skipped, parts.Name)
				continue
			}
		}

		s.emitProgress(TransferProgress{
			ID: transferID, Kind: kind, Profile: profile, Status: "running",
			CurrentItem: parts.Name, FilesDone: idx, FilesTotal: total, DestPath: cleanDest,
		})

		var opErr error
		if it.IsDir {
			opErr = s.copyRemoteDir(ctx, c.files, profile, transferID, kind, parts.Path, target, overwrite)
			if opErr == nil && move {
				opErr = s.deleteRemoteDir(ctx, c.files, profile, transferID, parts.Path, false)
			}
		} else {
			opErr = copyRemoteFile(ctx, c.files, parts.Path, target, overwrite)
			if opErr == nil && move {
				if err := c.files.DeleteByFilePath(ctx, parts.Path); err != nil {
					opErr = remoteErr(err)
				}
			}
		}
		if opErr != nil {
			out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", parts.Name, opErr))
			continue
		}
		out.Succeeded = append(out.Succeeded, target)
	}

	status := "done"
	errMsg := ""
	if len(out.Errors) > 0 {
		status = "failed"
		errMsg = out.Errors[0]
	}
	s.emitProgress(TransferProgress{
		ID: transferID, Kind: kind, Profile: profile, Status: status,
		FilesDone: len(out.Succeeded), FilesTotal: total, DestPath: cleanDest, Error: errMsg,
	})
	return out, nil
}

func uniqueRemoteCopyPath(ctx context.Context, api *files.FilesAPI, destDir, name string, isDir bool) (string, error) {
	ext := ""
	stem := name
	if !isDir {
		ext = path.Ext(name)
		stem = strings.TrimSuffix(name, ext)
	}
	// List destination directory once instead of probing up to 100 candidates serially.
	entries, err := listDir(ctx, api, destDir)
	if err != nil {
		return "", err
	}
	taken := make(map[string]struct{}, len(entries))
	for _, e := range entries {
		taken[e.Name] = struct{}{}
	}
	for i := 1; i <= 100; i++ {
		var cand string
		if i == 1 {
			cand = fmt.Sprintf("%s copy%s", stem, ext)
		} else {
			cand = fmt.Sprintf("%s copy %d%s", stem, i, ext)
		}
		if _, exists := taken[cand]; !exists {
			return destDir + "/" + cand, nil
		}
	}
	return "", errors.New("could not pick a unique copy name")
}

// copyRemoteFile streams a remote file through a temp file so the upload has a
// known Content-Length and can safely retry without holding the file in RAM.
func copyRemoteFile(ctx context.Context, api *files.FilesAPI, srcPath, dstPath string, overwrite bool) error {
	resp, err := api.DownloadByFilePath(ctx, srcPath)
	if err != nil {
		return remoteErr(err)
	}
	tmp, err := os.CreateTemp("", "dbx-vol-copy-*")
	if err != nil {
		resp.Contents.Close()
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)

	_, copyErr := io.Copy(tmp, resp.Contents)
	resp.Contents.Close()
	if copyErr != nil {
		tmp.Close()
		return remoteErr(copyErr)
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		tmp.Close()
		return err
	}
	defer tmp.Close()

	err = api.Upload(ctx, files.UploadRequest{
		FilePath:        dstPath,
		Contents:        tmp,
		Overwrite:       overwrite,
		ForceSendFields: []string{"Overwrite"},
	})
	if err != nil {
		return remoteErr(err)
	}
	return nil
}

func (s *VolumeService) copyRemoteDir(ctx context.Context, api *files.FilesAPI, profile, transferID, kind, srcDir, dstDir string, overwrite bool) error {
	if err := api.CreateDirectory(ctx, files.CreateDirectoryRequest{DirectoryPath: dstDir}); err != nil {
		return remoteErr(err)
	}
	entries, err := listDir(ctx, api, srcDir)
	if err != nil {
		return err
	}
	var subDirs []VolumeEntry
	var fileEntries []VolumeEntry
	for _, e := range entries {
		if e.IsDir {
			subDirs = append(subDirs, e)
		} else {
			fileEntries = append(fileEntries, e)
		}
	}
	if len(fileEntries) > 0 {
		copyCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		workers := min(volumeTransferWorkers, len(fileEntries))
		ch := make(chan VolumeEntry, len(fileEntries))
		for _, e := range fileEntries {
			ch <- e
		}
		close(ch)
		var (
			firstErr error
			errOnce  sync.Once
			wg       sync.WaitGroup
		)
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				for e := range ch {
					if copyCtx.Err() != nil {
						return
					}
					if err := copyRemoteFile(copyCtx, api, e.Path, dstDir+"/"+e.Name, overwrite); err != nil {
						errOnce.Do(func() {
							firstErr = err
							cancel()
						})
						return
					}
				}
			}()
		}
		wg.Wait()
		if firstErr != nil {
			return firstErr
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	for _, e := range subDirs {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := s.copyRemoteDir(ctx, api, profile, transferID, kind, e.Path, dstDir+"/"+e.Name, overwrite); err != nil {
			return err
		}
	}
	return nil
}

// DeleteItems deletes selected files and folders (recursively for non-empty
// folders). Volume roots are never deleted here.
func (s *VolumeService) DeleteItems(profile string, items []VolumeItemRef, transferID string) (BatchResult, error) {
	out := BatchResult{Succeeded: []string{}, Skipped: []string{}, Errors: []string{}}
	c, err := s.pool.get(profile)
	if err != nil {
		return out, remoteErr(err)
	}
	ctx, cleanup := s.startTransfer(transferID)
	defer cleanup()

	total := len(items)
	if total > 1 || (total == 1 && items[0].IsDir) {
		s.emitProgress(TransferProgress{
			ID: transferID, Kind: "delete", Profile: profile, Status: "running",
			FilesTotal: total,
		})
	}

	for idx, it := range items {
		if ctx.Err() != nil {
			out.Errors = append(out.Errors, "delete cancelled")
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: "delete", Profile: profile, Status: "cancelled",
				FilesDone: idx, FilesTotal: total,
			})
			return out, nil
		}
		parts, err := volumes.ParsePath(it.Path)
		if err != nil {
			out.Errors = append(out.Errors, err.Error())
			continue
		}
		if parts.IsRoot() {
			out.Errors = append(out.Errors, "cannot delete a volume root")
			continue
		}
		if it.IsDir {
			if err := s.deleteRemoteDir(ctx, c.files, profile, transferID, parts.Path, true); err != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", parts.Name, err))
				continue
			}
		} else {
			if err := c.files.DeleteByFilePath(ctx, parts.Path); err != nil && !isMissing(err) {
				out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", parts.Name, remoteErr(err)))
				continue
			}
		}
		out.Succeeded = append(out.Succeeded, parts.Path)
	}

	if total > 1 || (total == 1 && items[0].IsDir) {
		status := "done"
		errMsg := ""
		if len(out.Errors) > 0 {
			status = "failed"
			errMsg = out.Errors[0]
		}
		s.emitProgress(TransferProgress{
			ID: transferID, Kind: "delete", Profile: profile, Status: status,
			FilesDone: len(out.Succeeded), FilesTotal: total, Error: errMsg,
		})
	}
	return out, nil
}

func (s *VolumeService) deleteRemoteDir(ctx context.Context, api *files.FilesAPI, profile, transferID, dirPath string, emit bool) error {
	entries, err := listDir(ctx, api, dirPath)
	if err != nil {
		return err
	}
	var subDirs []VolumeEntry
	var fileEntries []VolumeEntry
	for _, e := range entries {
		if e.IsDir {
			subDirs = append(subDirs, e)
		} else {
			fileEntries = append(fileEntries, e)
		}
	}
	if len(fileEntries) > 0 {
		delCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		workers := min(volumeDeleteWorkers, len(fileEntries))
		ch := make(chan VolumeEntry, len(fileEntries))
		for _, e := range fileEntries {
			ch <- e
		}
		close(ch)
		var (
			firstErr error
			errOnce  sync.Once
			lastEmit atomic.Int64
			wg       sync.WaitGroup
		)
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				for e := range ch {
					if delCtx.Err() != nil {
						return
					}
					if emit && transferID != "" {
						now := time.Now().UnixMilli()
						prev := lastEmit.Load()
						if now-prev >= 100 && lastEmit.CompareAndSwap(prev, now) {
							s.emitProgress(TransferProgress{
								ID: transferID, Kind: "delete", Profile: profile, Status: "running",
								CurrentItem: e.Name,
							})
						}
					}
					if err := api.DeleteByFilePath(delCtx, e.Path); err != nil && !isMissing(err) {
						errOnce.Do(func() {
							firstErr = remoteErr(err)
							cancel()
						})
						return
					}
				}
			}()
		}
		wg.Wait()
		if firstErr != nil {
			return firstErr
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	for _, e := range subDirs {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if emit && transferID != "" {
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: "delete", Profile: profile, Status: "running",
				CurrentItem: e.Name,
			})
		}
		if err := s.deleteRemoteDir(ctx, api, profile, transferID, e.Path, emit); err != nil {
			return err
		}
	}
	if err := api.DeleteDirectoryByDirectoryPath(ctx, dirPath); err != nil && !isMissing(err) {
		return remoteErr(err)
	}
	return nil
}

// InspectLocalPaths walks dropped or selected local files/folders to count
// items and check which top-level names already exist in destDir.
func (s *VolumeService) InspectLocalPaths(profile, destDir string, localPaths []string) (LocalUploadPlan, error) {
	out := LocalUploadPlan{Conflicts: []string{}}
	cleanDest, err := volumes.CleanPath(destDir)
	if err != nil {
		return out, err
	}
	existing := map[string]bool{}
	if entries, err := s.ListDir(profile, cleanDest); err == nil {
		for _, e := range entries {
			existing[e.Name] = true
		}
	}
	seenConflict := map[string]bool{}

	for _, lp := range localPaths {
		info, err := os.Stat(lp)
		if err != nil {
			return out, cleanFileErr(err)
		}
		base := filepath.Base(lp)
		if volumes.IsIgnoredLocalName(base) {
			continue
		}
		if existing[base] && !seenConflict[base] {
			seenConflict[base] = true
			out.Conflicts = append(out.Conflicts, base)
		}
		if !info.IsDir() {
			out.FileCount++
			out.TotalBytes += info.Size()
			continue
		}
		out.FolderCount++
		err = filepath.WalkDir(lp, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if p == lp {
				return nil
			}
			if volumes.IsIgnoredLocalName(d.Name()) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				out.FolderCount++
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				return err
			}
			out.FileCount++
			out.TotalBytes += fi.Size()
			return nil
		})
		if err != nil {
			return out, cleanFileErr(err)
		}
	}
	sortFold(out.Conflicts)
	return out, nil
}

type uploadFileJob struct {
	localPath  string
	remotePath string
	display    string
	size       int64
}

// UploadPaths uploads local files and folders (recursively) into destDir,
// streaming directly from disk and emitting "volume-transfer" progress events.
func (s *VolumeService) UploadPaths(profile, destDir string, localPaths []string, overwrite bool, transferID string) (TransferSummary, error) {
	out := TransferSummary{Errors: []string{}}
	cleanDest, err := volumes.CleanPath(destDir)
	if err != nil {
		return out, err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return out, remoteErr(err)
	}
	ctx, cleanup := s.startTransfer(transferID)
	defer cleanup()

	var dirsToCreate []string
	var jobs []uploadFileJob
	var totalBytes int64

	for _, lp := range localPaths {
		info, err := os.Stat(lp)
		if err != nil {
			out.Errors = append(out.Errors, cleanFileErr(err).Error())
			continue
		}
		base := filepath.Base(lp)
		if volumes.IsIgnoredLocalName(base) {
			continue
		}
		if !info.IsDir() {
			remote, err := volumes.Join(cleanDest, base)
			if err != nil {
				out.Errors = append(out.Errors, err.Error())
				continue
			}
			jobs = append(jobs, uploadFileJob{localPath: lp, remotePath: remote, display: base, size: info.Size()})
			totalBytes += info.Size()
			continue
		}
		rootRemote, err := volumes.Join(cleanDest, base)
		if err != nil {
			out.Errors = append(out.Errors, err.Error())
			continue
		}
		dirsToCreate = append(dirsToCreate, rootRemote)
		err = filepath.WalkDir(lp, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if p == lp {
				return nil
			}
			if volumes.IsIgnoredLocalName(d.Name()) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			rel, err := filepath.Rel(lp, p)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(rel)
			remote := rootRemote + "/" + relSlash
			if d.IsDir() {
				dirsToCreate = append(dirsToCreate, remote)
				return nil
			}
			fi, err := d.Info()
			if err != nil {
				return err
			}
			jobs = append(jobs, uploadFileJob{
				localPath:  p,
				remotePath: remote,
				display:    base + "/" + relSlash,
				size:       fi.Size(),
			})
			totalBytes += fi.Size()
			return nil
		})
		if err != nil {
			out.Errors = append(out.Errors, cleanFileErr(err).Error())
		}
	}

	s.emitProgress(TransferProgress{
		ID: transferID, Kind: "upload", Profile: profile, Status: "running",
		FilesTotal: len(jobs), BytesTotal: totalBytes, DestPath: cleanDest,
	})

	for _, d := range dirsToCreate {
		if ctx.Err() != nil {
			out.Cancelled = true
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: "upload", Profile: profile, Status: "cancelled",
				FilesDone: out.FilesDone, FilesTotal: len(jobs), BytesDone: out.BytesDone, BytesTotal: totalBytes, DestPath: cleanDest,
			})
			return out, nil
		}
		if err := c.files.CreateDirectory(ctx, files.CreateDirectoryRequest{DirectoryPath: d}); err != nil {
			out.Errors = append(out.Errors, fmt.Sprintf("create folder %s: %v", path.Base(d), remoteErr(err)))
		}
	}

	// Pre-list target directories once when !overwrite instead of calling statPath per file.
	var existingByDir map[string]map[string]struct{}
	if !overwrite && len(jobs) > 0 {
		dirSet := map[string]struct{}{}
		for _, job := range jobs {
			dirSet[path.Dir(job.remotePath)] = struct{}{}
		}
		existingByDir = make(map[string]map[string]struct{}, len(dirSet))
		var dirMu sync.Mutex
		dirCh := make(chan string, len(dirSet))
		for d := range dirSet {
			dirCh <- d
		}
		close(dirCh)
		workers := min(volumeTransferWorkers, len(dirSet))
		var dirWg sync.WaitGroup
		dirWg.Add(workers)
		for range workers {
			go func() {
				defer dirWg.Done()
				for d := range dirCh {
					if ctx.Err() != nil {
						return
					}
					if entries, err := listDir(ctx, c.files, d); err == nil {
						names := make(map[string]struct{}, len(entries))
						for _, e := range entries {
							names[e.Name] = struct{}{}
						}
						dirMu.Lock()
						existingByDir[d] = names
						dirMu.Unlock()
					}
				}
			}()
		}
		dirWg.Wait()
	}

	var (
		filesDone atomic.Int64
		bytesDone atomic.Int64
		skipped   atomic.Int64
		lastEmit  atomic.Int64
		resMu     sync.Mutex
	)
	emitUpload := func(item string, force bool) {
		now := time.Now().UnixMilli()
		prev := lastEmit.Load()
		if !force && now-prev < 100 {
			return
		}
		if force || lastEmit.CompareAndSwap(prev, now) {
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: "upload", Profile: profile, Status: "running",
				CurrentItem: item, FilesDone: int(filesDone.Load()), FilesTotal: len(jobs),
				BytesDone: bytesDone.Load(), BytesTotal: totalBytes, DestPath: cleanDest,
			})
		}
	}

	if len(jobs) > 0 {
		workers := min(volumeTransferWorkers, len(jobs))
		jobCh := make(chan uploadFileJob, len(jobs))
		for _, j := range jobs {
			jobCh <- j
		}
		close(jobCh)
		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				for job := range jobCh {
					if ctx.Err() != nil {
						return
					}
					if !overwrite {
						parent := path.Dir(job.remotePath)
						if names, ok := existingByDir[parent]; ok {
							if _, exists := names[path.Base(job.remotePath)]; exists {
								skipped.Add(1)
								bytesDone.Add(job.size)
								continue
							}
						} else if kind, err := statPath(ctx, c.files, job.remotePath); err == nil && kind != "" {
							skipped.Add(1)
							bytesDone.Add(job.size)
							continue
						}
					}

					emitUpload(job.display, false)

					f, err := os.Open(job.localPath)
					if err != nil {
						resMu.Lock()
						out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", job.display, cleanFileErr(err)))
						resMu.Unlock()
						continue
					}
					var prevRead int64
					pr := &progressReadSeeker{
						f: f,
						onProgress: func(read int64) {
							delta := read - prevRead
							prevRead = read
							if delta != 0 {
								bytesDone.Add(delta)
							}
							emitUpload(job.display, false)
						},
					}
					upErr := c.files.Upload(ctx, files.UploadRequest{
						FilePath:        job.remotePath,
						Contents:        pr,
						Overwrite:       overwrite,
						ForceSendFields: []string{"Overwrite"},
					})
					f.Close()
					if upErr != nil {
						if ctx.Err() != nil {
							return
						}
						if prevRead != 0 {
							bytesDone.Add(-prevRead)
						}
						resMu.Lock()
						out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", job.display, remoteErr(upErr)))
						resMu.Unlock()
						continue
					}
					if rem := job.size - prevRead; rem != 0 {
						bytesDone.Add(rem)
					}
					filesDone.Add(1)
					emitUpload(job.display, false)
				}
			}()
		}
		wg.Wait()
	}

	out.FilesDone = int(filesDone.Load())
	out.BytesDone = bytesDone.Load()
	out.Skipped = int(skipped.Load())
	if ctx.Err() != nil {
		out.Cancelled = true
		s.emitProgress(TransferProgress{
			ID: transferID, Kind: "upload", Profile: profile, Status: "cancelled",
			FilesDone: out.FilesDone, FilesTotal: len(jobs),
			BytesDone: out.BytesDone, BytesTotal: totalBytes, DestPath: cleanDest,
		})
		return out, nil
	}

	status := "done"
	errMsg := ""
	if len(out.Errors) > 0 {
		status = "failed"
		errMsg = out.Errors[0]
	}
	s.emitProgress(TransferProgress{
		ID: transferID, Kind: "upload", Profile: profile, Status: status,
		FilesDone: out.FilesDone, FilesTotal: len(jobs),
		BytesDone: out.BytesDone, BytesTotal: totalBytes, DestPath: cleanDest, Error: errMsg,
	})
	return out, nil
}

// DownloadFile downloads a single volume file to localPath atomically (via a
// temporary .part file) with live progress events.
func (s *VolumeService) DownloadFile(profile, remotePath, localPath, transferID string) (TransferSummary, error) {
	out := TransferSummary{LocalPath: localPath, Errors: []string{}}
	clean, err := volumes.CleanPath(remotePath)
	if err != nil {
		return out, err
	}
	c, err := s.pool.get(profile)
	if err != nil {
		return out, remoteErr(err)
	}
	ctx, cleanup := s.startTransfer(transferID)
	defer cleanup()

	name := path.Base(clean)
	n, dlErr := s.downloadOneFile(ctx, c.files, profile, transferID, clean, localPath, name, 0, 1, 0, 0)
	if dlErr != nil {
		if ctx.Err() != nil {
			out.Cancelled = true
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: "download", Profile: profile, Status: "cancelled",
				CurrentItem: name, FilesTotal: 1, DestPath: localPath,
			})
			return out, nil
		}
		out.Errors = append(out.Errors, dlErr.Error())
		s.emitProgress(TransferProgress{
			ID: transferID, Kind: "download", Profile: profile, Status: "failed",
			CurrentItem: name, FilesTotal: 1, DestPath: localPath, Error: dlErr.Error(),
		})
		return out, dlErr
	}
	out.FilesDone = 1
	out.BytesDone = n
	s.emitProgress(TransferProgress{
		ID: transferID, Kind: "download", Profile: profile, Status: "done",
		CurrentItem: name, FilesDone: 1, FilesTotal: 1, BytesDone: n, BytesTotal: n, DestPath: localPath,
	})
	return out, nil
}

type downloadFileJob struct {
	remotePath string
	localPath  string
	display    string
	size       int64
}

// DownloadItemsToDir downloads one or more selected files and folders
// (recursively) into localDir, preserving their relative directory structure.
func (s *VolumeService) DownloadItemsToDir(profile string, items []VolumeItemRef, localDir, transferID string) (TransferSummary, error) {
	out := TransferSummary{LocalPath: localDir, Errors: []string{}}
	c, err := s.pool.get(profile)
	if err != nil {
		return out, remoteErr(err)
	}
	ctx, cleanup := s.startTransfer(transferID)
	defer cleanup()

	var jobs []downloadFileJob
	var dirs []string
	var totalBytes int64

	var collect func(remoteDir, targetLocalDir, displayPrefix string) error
	collect = func(remoteDir, targetLocalDir, displayPrefix string) error {
		dirs = append(dirs, targetLocalDir)
		entries, err := listDir(ctx, c.files, remoteDir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			childLocal := filepath.Join(targetLocalDir, e.Name)
			childDisplay := e.Name
			if displayPrefix != "" {
				childDisplay = displayPrefix + "/" + e.Name
			}
			if e.IsDir {
				if err := collect(e.Path, childLocal, childDisplay); err != nil {
					return err
				}
			} else {
				jobs = append(jobs, downloadFileJob{
					remotePath: e.Path,
					localPath:  childLocal,
					display:    childDisplay,
					size:       e.Size,
				})
				totalBytes += e.Size
			}
		}
		return nil
	}

	s.emitProgress(TransferProgress{
		ID: transferID, Kind: "download", Profile: profile, Status: "running",
		CurrentItem: "Scanning files…", DestPath: localDir,
	})

	for _, it := range items {
		parts, err := volumes.ParsePath(it.Path)
		if err != nil {
			out.Errors = append(out.Errors, err.Error())
			continue
		}
		target := filepath.Join(localDir, parts.Name)
		if it.IsDir {
			if err := collect(parts.Path, target, parts.Name); err != nil {
				out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", parts.Name, err))
			}
		} else {
			var sz int64
			if meta, err := c.files.GetMetadataByFilePath(ctx, parts.Path); err == nil && meta != nil {
				sz = meta.ContentLength
			}
			jobs = append(jobs, downloadFileJob{
				remotePath: parts.Path,
				localPath:  target,
				display:    parts.Name,
				size:       sz,
			})
			totalBytes += sz
		}
	}

	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			out.Errors = append(out.Errors, cleanFileErr(err).Error())
		}
	}

	var (
		dlFilesDone atomic.Int64
		dlBytesDone atomic.Int64
		dlLastEmit  atomic.Int64
		dlResMu     sync.Mutex
	)
	if len(jobs) == 1 {
		job := jobs[0]
		n, dlErr := s.downloadOneFile(ctx, c.files, profile, transferID, job.remotePath, job.localPath, job.display, 0, 1, 0, totalBytes)
		if dlErr != nil {
			if ctx.Err() != nil {
				out.Cancelled = true
				s.emitProgress(TransferProgress{
					ID: transferID, Kind: "download", Profile: profile, Status: "cancelled",
					CurrentItem: job.display, FilesDone: 0, FilesTotal: 1,
					BytesDone: 0, BytesTotal: totalBytes, DestPath: localDir,
				})
				return out, nil
			}
			out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", job.display, dlErr))
		} else {
			out.FilesDone = 1
			out.BytesDone = n
		}
	} else if len(jobs) > 1 {
		workers := min(volumeTransferWorkers, len(jobs))
		jobCh := make(chan downloadFileJob, len(jobs))
		for _, j := range jobs {
			jobCh <- j
		}
		close(jobCh)
		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				for job := range jobCh {
					if ctx.Err() != nil {
						return
					}
					n, dlErr := s.downloadOneFileShared(ctx, c.files, profile, transferID, job.remotePath, job.localPath, job.display, localDir, len(jobs), totalBytes, &dlFilesDone, &dlBytesDone, &dlLastEmit)
					if dlErr != nil {
						if ctx.Err() != nil {
							return
						}
						dlResMu.Lock()
						out.Errors = append(out.Errors, fmt.Sprintf("%s: %v", job.display, dlErr))
						dlResMu.Unlock()
						continue
					}
					_ = n
					dlFilesDone.Add(1)
				}
			}()
		}
		wg.Wait()
		out.FilesDone = int(dlFilesDone.Load())
		out.BytesDone = dlBytesDone.Load()
		if ctx.Err() != nil {
			out.Cancelled = true
			s.emitProgress(TransferProgress{
				ID: transferID, Kind: "download", Profile: profile, Status: "cancelled",
				FilesDone: out.FilesDone, FilesTotal: len(jobs),
				BytesDone: out.BytesDone, BytesTotal: totalBytes, DestPath: localDir,
			})
			return out, nil
		}
	}

	status := "done"
	errMsg := ""
	if len(out.Errors) > 0 {
		status = "failed"
		errMsg = out.Errors[0]
	}
	s.emitProgress(TransferProgress{
		ID: transferID, Kind: "download", Profile: profile, Status: status,
		FilesDone: out.FilesDone, FilesTotal: len(jobs),
		BytesDone: out.BytesDone, BytesTotal: totalBytes, DestPath: localDir, Error: errMsg,
	})
	return out, nil
}

func (s *VolumeService) downloadOneFileShared(
	ctx context.Context,
	api *files.FilesAPI,
	profile, transferID, remotePath, localPath, display, destDir string,
	filesTotal int,
	totalBytes int64,
	filesDone, bytesDone, lastEmit *atomic.Int64,
) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return 0, cleanFileErr(err)
	}
	resp, err := api.DownloadByFilePath(ctx, remotePath)
	if err != nil {
		return 0, remoteErr(err)
	}
	defer resp.Contents.Close()

	partPath := localPath + ".dbx-part"
	f, err := os.Create(partPath)
	if err != nil {
		return 0, cleanFileErr(err)
	}
	var written int64
	buf := make([]byte, 64<<10)
	for {
		if ctx.Err() != nil {
			f.Close()
			os.Remove(partPath)
			return written, ctx.Err()
		}
		nr, rerr := resp.Contents.Read(buf)
		if nr > 0 {
			nw, werr := f.Write(buf[:nr])
			written += int64(nw)
			bytesDone.Add(int64(nw))
			if werr != nil {
				f.Close()
				os.Remove(partPath)
				return written, cleanFileErr(werr)
			}
			now := time.Now().UnixMilli()
			prev := lastEmit.Load()
			if now-prev >= 100 && lastEmit.CompareAndSwap(prev, now) {
				s.emitProgress(TransferProgress{
					ID: transferID, Kind: "download", Profile: profile, Status: "running",
					CurrentItem: display, FilesDone: int(filesDone.Load()), FilesTotal: filesTotal,
					BytesDone: bytesDone.Load(), BytesTotal: totalBytes, DestPath: destDir,
				})
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			f.Close()
			os.Remove(partPath)
			return written, remoteErr(rerr)
		}
	}
	if err := f.Close(); err != nil {
		os.Remove(partPath)
		return written, cleanFileErr(err)
	}
	if err := os.Rename(partPath, localPath); err != nil {
		os.Remove(partPath)
		return written, cleanFileErr(err)
	}
	return written, nil
}

func (s *VolumeService) downloadOneFile(
	ctx context.Context,
	api *files.FilesAPI,
	profile, transferID, remotePath, localPath, display string,
	filesDone, filesTotal int,
	baseBytes, totalBytes int64,
) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return 0, cleanFileErr(err)
	}
	resp, err := api.DownloadByFilePath(ctx, remotePath)
	if err != nil {
		return 0, remoteErr(err)
	}
	defer resp.Contents.Close()

	if totalBytes == 0 && resp.ContentLength > 0 {
		totalBytes = resp.ContentLength
	}
	s.emitProgress(TransferProgress{
		ID: transferID, Kind: "download", Profile: profile, Status: "running",
		CurrentItem: display, FilesDone: filesDone, FilesTotal: filesTotal,
		BytesDone: baseBytes, BytesTotal: totalBytes, DestPath: localPath,
	})

	partPath := localPath + ".dbx-part"
	f, err := os.Create(partPath)
	if err != nil {
		return 0, cleanFileErr(err)
	}
	var written int64
	var lastEmit time.Time
	buf := make([]byte, 64<<10)
	for {
		if ctx.Err() != nil {
			f.Close()
			os.Remove(partPath)
			return written, ctx.Err()
		}
		nr, rerr := resp.Contents.Read(buf)
		if nr > 0 {
			nw, werr := f.Write(buf[:nr])
			written += int64(nw)
			if werr != nil {
				f.Close()
				os.Remove(partPath)
				return written, cleanFileErr(werr)
			}
			now := time.Now()
			if now.Sub(lastEmit) >= 120*time.Millisecond {
				lastEmit = now
				s.emitProgress(TransferProgress{
					ID: transferID, Kind: "download", Profile: profile, Status: "running",
					CurrentItem: display, FilesDone: filesDone, FilesTotal: filesTotal,
					BytesDone: baseBytes + written, BytesTotal: totalBytes, DestPath: localPath,
				})
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				break
			}
			f.Close()
			os.Remove(partPath)
			return written, remoteErr(rerr)
		}
	}
	if err := f.Close(); err != nil {
		os.Remove(partPath)
		return written, cleanFileErr(err)
	}
	if err := os.Rename(partPath, localPath); err != nil {
		os.Remove(partPath)
		return written, cleanFileErr(err)
	}
	return written, nil
}

// OpenLocally downloads a volume file into a local cache folder and opens it
// with the operating system's default application.
func (s *VolumeService) OpenLocally(profile, remotePath, transferID string) (string, error) {
	parts, err := volumes.ParsePath(remotePath)
	if err != nil {
		return "", err
	}
	if parts.IsRoot() {
		return "", errors.New("cannot open a volume root as a file")
	}
	safeProfile := strings.NewReplacer("/", "_", "\\", "_", ":", "_").Replace(profile)
	localPath := filepath.Join(s.cacheDir, safeProfile, parts.Catalog, parts.Schema, parts.Volume, filepath.FromSlash(parts.RelPath))
	res, err := s.DownloadFile(profile, parts.Path, localPath, transferID)
	if err != nil {
		return "", err
	}
	if res.Cancelled {
		return "", nil
	}
	if app := application.Get(); app != nil {
		if err := app.Browser.OpenFile(localPath); err != nil {
			return localPath, err
		}
	}
	return localPath, nil
}

// RevealLocalPath opens the file or folder in Finder (macOS), File Explorer
// (Windows), or the default file manager (Linux).
func (s *VolumeService) RevealLocalPath(localPath string) error {
	if strings.TrimSpace(localPath) == "" {
		return errors.New("path is empty")
	}
	info, err := os.Stat(localPath)
	if err != nil {
		return cleanFileErr(err)
	}
	switch runtime.GOOS {
	case "darwin":
		if info.IsDir() {
			return exec.Command("open", localPath).Start()
		}
		return exec.Command("open", "-R", localPath).Start()
	case "windows":
		if info.IsDir() {
			return exec.Command("explorer", localPath).Start()
		}
		return exec.Command("explorer", "/select,"+localPath).Start()
	default:
		target := localPath
		if !info.IsDir() {
			target = filepath.Dir(localPath)
		}
		return exec.Command("xdg-open", target).Start()
	}
}

// PickLocalFiles opens the native OS file picker for uploading one or more files.
func (s *VolumeService) PickLocalFiles() ([]string, error) {
	app := application.Get()
	if app == nil {
		return nil, errors.New("the file dialog is not available")
	}
	return app.Dialog.OpenFile().
		SetTitle("Upload files to volume").
		CanChooseFiles(true).
		CanChooseDirectories(false).
		PromptForMultipleSelection()
}

// PickLocalFolder opens the native OS folder picker.
func (s *VolumeService) PickLocalFolder(title string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("the folder dialog is not available")
	}
	if strings.TrimSpace(title) == "" {
		title = "Choose folder"
	}
	return app.Dialog.OpenFile().
		SetTitle(title).
		CanChooseFiles(false).
		CanChooseDirectories(true).
		CanCreateDirectories(true).
		PromptForSingleSelection()
}

// PickSaveFile opens the native OS save dialog for downloading one file.
func (s *VolumeService) PickSaveFile(suggestedName string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("the save dialog is not available")
	}
	return app.Dialog.SaveFile().
		SetFilename(suggestedName).
		CanCreateDirectories(true).
		PromptForSingleSelection()
}

// SQLSnippet returns a ready-to-run Databricks SQL read_files query for filePath.
func (s *VolumeService) SQLSnippet(filePath string) string {
	return volumes.SQLReadFiles(filePath)
}

// progressReadSeeker wraps *os.File to report streaming upload progress while
// keeping io.ReadSeeker intact for HTTP retries.
type progressReadSeeker struct {
	f          *os.File
	read       int64
	onProgress func(int64)
}

func (p *progressReadSeeker) Read(b []byte) (int, error) {
	n, err := p.f.Read(b)
	if n > 0 {
		p.read += int64(n)
		if p.onProgress != nil {
			p.onProgress(p.read)
		}
	}
	return n, err
}

func (p *progressReadSeeker) Seek(offset int64, whence int) (int64, error) {
	pos, err := p.f.Seek(offset, whence)
	if err == nil {
		p.read = pos
	}
	return pos, err
}

func (p *progressReadSeeker) Close() error {
	return p.f.Close()
}
