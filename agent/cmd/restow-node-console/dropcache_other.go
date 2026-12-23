//go:build !linux

package main

// dropCache: the appliance runs on Linux only; elsewhere this package is only compiled.
func dropCache(string) {}
