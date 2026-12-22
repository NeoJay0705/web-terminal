// Command web-terminal serves tmux sessions over Tailscale-only HTTPS.
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/term"

	"web-terminal/internal/auth"
	"web-terminal/internal/server"
	"web-terminal/internal/tmux"
	"web-terminal/internal/tsapi"
	"web-terminal/internal/voice"
	"web-terminal/web"
)

const usageLine = "usage: web-terminal <passwd|serve> [flags]"

func main() {
	os.Exit(run(os.Args[1:], os.Geteuid, os.Stdout, os.Stderr))
}

// checkNotRoot refuses to run as root (S6). geteuid is injectable for tests.
func checkNotRoot(geteuid func() int) error {
	if geteuid() == 0 {
		return errors.New("refusing to run as root: run web-terminal as a regular user")
	}
	return nil
}

type ttyReader struct {
	isTTY        func() bool
	readPassword func() ([]byte, error)
}

func defaultTTY(stdin io.Reader) ttyReader {
	f, ok := stdin.(*os.File)
	if !ok {
		return ttyReader{isTTY: func() bool { return false }}
	}
	fd := int(f.Fd())
	return ttyReader{
		isTTY:        func() bool { return term.IsTerminal(fd) },
		readPassword: func() ([]byte, error) { return term.ReadPassword(fd) },
	}
}

func run(args []string, geteuid func() int, stdout, stderr io.Writer) int {
	return runWithIO(args, geteuid, os.Stdin, defaultTTY(os.Stdin), stdout, stderr)
}

func runWithIO(args []string, geteuid func() int, stdin io.Reader, tty ttyReader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, usageLine)
		return 2
	}
	switch args[0] {
	case "passwd":
		return passwd(args[1:], geteuid, stdin, tty, stdout, stderr)
	case "serve":
		return serve(args[1:], geteuid, stderr)
	default:
		fmt.Fprintf(stderr, "unknown command %q\n%s\n", args[0], usageLine)
		return 2
	}
}

func passwd(args []string, geteuid func() int, stdin io.Reader, tty ttyReader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("passwd", flag.ContinueOnError)
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if err := checkNotRoot(geteuid); err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(stderr, "web-terminal: passwd does not accept a password as a command-line argument")
		return 2
	}

	var pw string
	if tty.isTTY != nil && tty.isTTY() {
		fmt.Fprint(stderr, "New password: ")
		p1, err := tty.readPassword()
		fmt.Fprintln(stderr)
		if err != nil {
			fmt.Fprintln(stderr, "web-terminal: read password:", err)
			return 1
		}
		fmt.Fprint(stderr, "Confirm password: ")
		p2, err := tty.readPassword()
		fmt.Fprintln(stderr)
		if err != nil {
			fmt.Fprintln(stderr, "web-terminal: read password:", err)
			return 1
		}
		if string(p1) != string(p2) {
			fmt.Fprintln(stderr, "web-terminal: passwords do not match")
			return 1
		}
		pw = string(p1)
	} else {
		br := bufio.NewReader(stdin)
		line, err := br.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			fmt.Fprintln(stderr, "web-terminal: read password:", err)
			return 1
		}
		pw = strings.TrimRight(line, "\r\n")
	}

	dir, err := auth.StateDir()
	if err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	if err := auth.SetPassword(dir, pw); err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	fmt.Fprintln(stdout, "password updated")
	return 0
}

// resolveAgy resolves the --agy flag to an absolute path. "" disables voice;
// a path that cannot be found disables voice too, logged once. It returns ""
// when disabled.
func resolveAgy(flagValue string, logf func(string, ...any)) string {
	if flagValue == "" {
		return ""
	}
	p, err := exec.LookPath(flagValue)
	if err != nil {
		logf("voice dictation disabled: agy %q not found", flagValue)
		return ""
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		logf("voice dictation disabled: agy %q not found", flagValue)
		return ""
	}
	return abs
}

func serve(args []string, geteuid func() int, stderr io.Writer) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	port := fs.Int("port", 8443, "TCP port to listen on (Tailscale IPs only)")
	socket := fs.String("tailscaled-socket", tsapi.DefaultSocket, "tailscaled unix socket path")
	tmuxSocket := fs.String("tmux-socket", "", "tmux socket name (empty uses default tmux socket)")
	agyFlag := fs.String("agy", "agy", "agy executable for voice dictation (empty disables voice)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if err := checkNotRoot(geteuid); err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	if *port < 1025 || *port > 65535 {
		fmt.Fprintln(stderr, "web-terminal: --port must be an unprivileged port (1025-65535)")
		return 2
	}

	dir, err := auth.StateDir()
	if err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	authMgr, err := auth.NewManager(dir, nil)
	if err != nil {
		if errors.Is(err, auth.ErrNoPassword) {
			fmt.Fprintln(stderr, `web-terminal: password is not set; run "web-terminal passwd" first`)
			return 1
		}
		fmt.Fprintln(stderr, "web-terminal: load auth:", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// The Worker is only constructed here (no process, no files); it is
	// started after server.New succeeds and closed after Serve returns.
	var worker *voice.Worker
	opts := server.Options{
		Port:     *port,
		API:      tsapi.New(*socket),
		Static:   web.Static(),
		Auth:     authMgr,
		Tmux:     &tmux.Client{Socket: *tmuxSocket},
		StateDir: dir,
		Logf:     log.Printf,
	}
	if agy := resolveAgy(*agyFlag, log.Printf); agy != "" {
		worker = voice.NewWorker(voice.WorkerConfig{
			AgyPath: agy,
			WorkDir: filepath.Join(dir, "voice"),
			Logf:    log.Printf,
		})
		opts.Voice = voice.NewService(worker) // only non-nil when voice is enabled
	}
	srv, err := server.New(ctx, opts)
	if err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	if worker != nil {
		worker.StartBackground()
		defer worker.Close()
	}
	for _, a := range srv.Addrs() {
		log.Printf("listening on %s", a)
	}
	if err := srv.Serve(ctx); err != nil {
		fmt.Fprintln(stderr, "web-terminal:", err)
		return 1
	}
	log.Printf("shut down")
	return 0
}
