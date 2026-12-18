// Package web exposes the embedded frontend files.
package web

import (
	"embed"
	"io/fs"
)

//go:embed static
var content embed.FS

// Static returns the embedded static files rooted at the static/ directory.
func Static() fs.FS {
	sub, err := fs.Sub(content, "static")
	if err != nil {
		panic(err) // static/ is embedded at build time; cannot fail
	}
	return sub
}
