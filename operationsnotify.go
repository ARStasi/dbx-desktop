package main

import (
	"errors"
	"fmt"
	"time"

	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

// NotifyIncident intentionally accepts no free-form text or resource data.
// The notification only opens Operations. A drill-down verifies the identity.
func (s *DesktopService) NotifyIncident() error {
	s.mu.Lock()
	enabled := s.ready && s.prefs.Notifications
	s.mu.Unlock()
	if !enabled {
		return errors.New("notifications unavailable or disabled")
	}
	if s.focused != nil && s.focused() {
		return nil
	}
	if allowed, err := s.notifier.CheckNotificationAuthorization(); err != nil || !allowed {
		return errors.New("system notification permission unavailable")
	}
	return s.notifier.SendNotification(notifications.NotificationOptions{
		ID:    fmt.Sprintf("incident-%d", time.Now().UnixNano()),
		Title: "Operations alert", Body: "Open Operations to review the new incident.",
		Data: map[string]interface{}{"kind": "operations", "profile": "operations", "path": "incidents"},
	})
}
