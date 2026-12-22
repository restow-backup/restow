//go:build !linux

package main

// hideInput does nothing off Linux; the appliance is Linux only.
func hideInput() (restore func()) { return func() {} }
