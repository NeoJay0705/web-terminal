// Package server builds the HTTPS server bound to the Tailscale addresses.
package server

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"web-terminal/internal/auth"
	"web-terminal/internal/tlsgate"
	"web-terminal/internal/tmux"
	"web-terminal/internal/voice"
)

func init() {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

// DefaultWSIdleTimeout is the server-side WebSocket idle timeout when no
// message of any kind is received from the client.
const DefaultWSIdleTimeout = 30 * time.Second

// DefaultWSAuthCheckInterval is how often an open WebSocket re-validates its
// login token on the server side, independent of client ping messages.
const DefaultWSAuthCheckInterval = 10 * time.Second

// Options configures a Server.
type Options struct {
	Port              int
	API               tlsgate.API
	Static            fs.FS
	Auth              *auth.Manager
	Tmux              *tmux.Client
	StateDir          string
	IdleTimeout       time.Duration
	AuthCheckInterval time.Duration
	Logf              func(format string, args ...any)
	// Voice transcribes uploaded WAV audio. nil disables voice dictation
	// (no route, and /api/me reports "voice": false).
	Voice Voice
}

// Voice turns a 16 kHz mono 16-bit WAV file into text. Errors are classified
// with the sentinel errors of package voice.
type Voice interface {
	Transcribe(ctx context.Context, wav []byte, sens voice.Sensitivity) (string, error)
}

type attachKey struct {
	session   string
	tokenHash string
}

// Server is the TLS-gated HTTP server.
type Server struct {
	http              *http.Server
	listeners         []net.Listener
	certs             *tlsgate.CertCache
	auth              *auth.Manager
	tmux              *tmux.Client
	order             *orderStore
	idleTimeout       time.Duration
	authCheckInterval time.Duration
	logf              func(string, ...any)
	voice             Voice

	attachMu   sync.Mutex
	attached   map[attachKey]int
	renameSubs map[string]map[chan string]struct{}

	baseCtx    context.Context
	baseCancel context.CancelFunc
	wsWG       sync.WaitGroup
}

// New reads the Tailscale identity, loads the certificate and opens one
// listener per Tailscale IP. Nothing is accepted until Serve is called.
func New(ctx context.Context, opts Options) (*Server, error) {
	if opts.API == nil || opts.Static == nil || opts.Auth == nil {
		return nil, errors.New("server: API, Static, and Auth are required")
	}
	logf := opts.Logf
	if logf == nil {
		logf = log.Printf
	}
	st, err := opts.API.Status(ctx)
	if err != nil {
		return nil, fmt.Errorf("read tailscale status: %w", err)
	}
	domain := strings.TrimSuffix(st.Self.DNSName, ".")
	if domain == "" {
		return nil, errors.New("tailscale status has no DNSName (is HTTPS/MagicDNS enabled?)")
	}
	if len(st.Self.TailscaleIPs) == 0 {
		return nil, errors.New("tailscale status has no Tailscale IPs")
	}

	certs := tlsgate.NewCertCache(opts.API, domain, logf)
	if err := certs.Refresh(ctx); err != nil {
		return nil, fmt.Errorf("initial certificate: %w", err)
	}
	gate := tlsgate.NewGate(opts.API, certs, logf)

	lns, err := listenAll(st.Self.TailscaleIPs, opts.Port)
	if err != nil {
		return nil, err
	}

	port := opts.Port
	if port == 0 && len(lns) > 0 {
		if ta, ok := lns[0].Addr().(*net.TCPAddr); ok {
			port = ta.Port
		}
	}
	expectedOrigin := fmt.Sprintf("https://%s:%d", domain, port)

	tmuxClient := opts.Tmux
	if tmuxClient == nil {
		tmuxClient = &tmux.Client{}
	}
	idleTimeout := opts.IdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = DefaultWSIdleTimeout
	}
	authCheckInterval := opts.AuthCheckInterval
	if authCheckInterval <= 0 {
		authCheckInterval = DefaultWSAuthCheckInterval
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())

	s := &Server{
		listeners:         lns,
		certs:             certs,
		auth:              opts.Auth,
		tmux:              tmuxClient,
		order:             newOrderStore(opts.StateDir, logf),
		idleTimeout:       idleTimeout,
		authCheckInterval: authCheckInterval,
		logf:              logf,
		voice:             opts.Voice,
		attached:          make(map[attachKey]int),
		renameSubs:        make(map[string]map[chan string]struct{}),
		baseCtx:           baseCtx,
		baseCancel:        baseCancel,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/login", s.handleLogin)
	mux.Handle("POST /api/logout", s.requireAuth(http.HandlerFunc(s.handleLogout)))
	mux.Handle("GET /api/me", s.requireAuth(http.HandlerFunc(s.handleMe)))
	mux.Handle("GET /api/sessions", s.requireAuth(http.HandlerFunc(s.handleListSessions)))
	mux.Handle("POST /api/sessions", s.requireAuth(http.HandlerFunc(s.handleCreateSession)))
	mux.Handle("PUT /api/sessions/order", s.requireAuth(http.HandlerFunc(s.handlePutSessionOrder)))
	mux.Handle("PATCH /api/sessions/{name}", s.requireAuth(http.HandlerFunc(s.handleRenameSession)))
	mux.Handle("DELETE /api/sessions/{name}", s.requireAuth(http.HandlerFunc(s.handleDeleteSession)))
	mux.Handle("GET /api/sessions/{name}/history", s.requireAuth(http.HandlerFunc(s.handleSessionHistory)))
	mux.Handle("POST /api/sessions/{name}/history", s.requireAuth(http.HandlerFunc(s.handlePostSessionHistory)))
	if s.voice != nil {
		mux.Handle("POST "+voiceTranscribePath, s.requireAuth(http.HandlerFunc(s.handleVoiceTranscribe)))
	}
	mux.Handle("GET /ws", s.requireAuth(http.HandlerFunc(s.handleWS)))
	mux.Handle("/", http.FileServerFS(opts.Static))

	handler := securityHeadersMiddleware(
		originCheckMiddleware(expectedOrigin,
			apiBodyLimitMiddleware(mux),
		),
	)

	s.http = &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		TLSConfig: &tls.Config{
			MinVersion:         tls.VersionTLS13,
			GetCertificate:     certs.GetCertificate,
			GetConfigForClient: gate.GetConfigForClient,
		},
	}
	return s, nil
}

// listenAll opens one TCP listener per IP; wildcard addresses are refused.
func listenAll(ips []string, port int) ([]net.Listener, error) {
	var lns []net.Listener
	closeAll := func() {
		for _, l := range lns {
			_ = l.Close()
		}
	}
	for _, s := range ips {
		ip, err := netip.ParseAddr(s)
		if err != nil {
			closeAll()
			return nil, fmt.Errorf("invalid Tailscale IP %q: %w", s, err)
		}
		if ip.IsUnspecified() {
			closeAll()
			return nil, fmt.Errorf("refusing wildcard address %q", s)
		}
		ln, err := net.Listen("tcp", net.JoinHostPort(ip.String(), strconv.Itoa(port)))
		if err != nil {
			closeAll()
			return nil, fmt.Errorf("listen: %w", err)
		}
		lns = append(lns, ln)
	}
	return lns, nil
}

// Addrs returns the local listening addresses.
func (s *Server) Addrs() []net.Addr {
	out := make([]net.Addr, len(s.listeners))
	for i, l := range s.listeners {
		out[i] = l.Addr()
	}
	return out
}

// Serve serves until ctx is cancelled, then shuts down gracefully.
func (s *Server) Serve(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go s.certs.Run(ctx, tlsgate.RefreshInterval)

	errc := make(chan error, len(s.listeners))
	for _, ln := range s.listeners {
		go func() { errc <- s.http.ServeTLS(ln, "", "") }()
	}

	var first error
	select {
	case <-ctx.Done():
	case err := <-errc:
		if !errors.Is(err, http.ErrServerClosed) {
			first = err
		}
		errc <- err // keep the drain count below consistent
	}
	s.baseCancel()
	sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer scancel()
	if err := s.http.Shutdown(sctx); err != nil {
		_ = s.http.Close()
		if first == nil {
			first = err
		}
	}
	for range s.listeners {
		if err := <-errc; err != nil && !errors.Is(err, http.ErrServerClosed) && first == nil {
			first = err
		}
	}
	s.wsWG.Wait()
	return first
}
