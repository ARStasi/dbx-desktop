package main

import (
	"embed"
	"log"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"dbx-desktop/internal/bundles"
	"dbx-desktop/internal/geniecli"
)

// The built frontend is embedded into the binary.
//
//go:embed all:frontend/dist
var assets embed.FS

func init() {
	// Sent to the frontend with the paths of files dropped onto the window.
	application.RegisterEvent[[]string]("files-dropped")
	application.RegisterEvent[VolumeFileDrop]("volume-files-dropped")
	application.RegisterEvent[Completion]("completion-open")
	application.RegisterEvent[TransferProgress]("volume-transfer")
	application.RegisterEvent[geniecli.StreamEvent]("genie-event")
	application.RegisterEvent[bundles.StreamEvent]("bundle-event")
}

func main() {
	workspaces, err := NewWorkspaceService()
	if err != nil {
		log.Fatal(err)
	}
	sqlService, err := NewSQLService(workspaces)
	if err != nil {
		log.Fatal(err)
	}
	notebooks, err := NewNotebookService(workspaces)
	if err != nil {
		log.Fatal(err)
	}
	volumes, err := NewVolumeService(workspaces)
	if err != nil {
		log.Fatal(err)
	}
	secretsService := NewSecretService(workspaces)
	accessService := NewAccessService(workspaces)
	projectService := NewProjectService(workspaces)
	gitService := NewGitService(workspaces, projectService)
	desktop, err := NewDesktopService(workspaces.store)
	if err != nil {
		log.Fatal(err)
	}

	app := application.New(application.Options{
		Name:        "dbx-desktop",
		Description: "A desktop companion for Databricks",
		Services: []application.Service{
			application.NewService(desktop),
			application.NewService(workspaces),
			application.NewService(sqlService),
			application.NewService(notebooks),
			application.NewService(volumes),
			application.NewService(secretsService),
			application.NewService(NewCloudStatusService(workspaces)),
			application.NewService(accessService),
			application.NewService(NewInsightsService(workspaces, accessService)),
			application.NewService(NewGenieService(workspaces)),
			application.NewService(projectService),
			application.NewService(gitService),
		},
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assets),
		},
		Mac: application.MacOptions{
			// DesktopService handles close vs. quit. macOS can otherwise
			// terminate the app when its last window is ordered out.
			ApplicationShouldTerminateAfterLastWindowClosed: false,
		},
	})

	window := app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:     "dbx-desktop",
		Width:     1180,
		Height:    760,
		MinWidth:  860,
		MinHeight: 560,
		Mac: application.MacWindow{
			InvisibleTitleBarHeight: 44,
			TitleBar:                application.MacTitleBarHiddenInset,
		},
		BackgroundColour: application.NewRGB(27, 49, 57),
		URL:              "/",
		EnableFileDrop:   true,
	})
	desktop.attach(app, window)

	// The webview cannot see the real paths of dropped files, so the window
	// reports them and the frontend decides what to do with them.
	window.OnWindowEvent(events.Common.WindowFilesDropped, func(e *application.WindowEvent) {
		files := e.Context().DroppedFiles()
		if len(files) == 0 {
			return
		}
		if drop, ok := volumeDropFromTarget(files, e.Context().DropTargetDetails()); ok {
			app.Event.Emit("volume-files-dropped", drop)
			return
		}
		app.Event.Emit("files-dropped", files)
	})

	if err := app.Run(); err != nil {
		log.Fatal(err)
	}
}
