//go:build !windows

package geniecli

import "os/exec"

func hideWindow(*exec.Cmd) {}
