//go:build !linux && !windows

package systemupgrade

import "errors"

func updaterReady(string) bool            { return false }
func (*Updater) Wake() error              { return ErrApplyUnavailable }
func syncDir(string) error                { return ErrApplyUnavailable }
func publishRequest(string, string) error { return errors.ErrUnsupported }
