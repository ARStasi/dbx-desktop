//go:build !windows

package bundles

import "os/exec"

func hideWindow(*exec.Cmd) {}
