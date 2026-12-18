package server_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"web-terminal/internal/auth"
	"web-terminal/internal/server"
	"web-terminal/internal/tsapi"
	"web-terminal/internal/tsapi/tsapitest"
	"web-terminal/web"
)

const host = "host.example.ts.net"

func setupAuth(t *testing.T, password string, now func() time.Time) (*auth.Manager, string) {
	t.Helper()
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	dir := filepath.Join(xdg, "web-terminal")
	if err := auth.SetPassword(dir, password); err != nil {
		t.Fatal(err)
	}
	mgr, err := auth.NewManager(dir, now)
	if err != nil {
		t.Fatal(err)
	}
	return mgr, dir
}

func setup(t *testing.T, ips []string) (*tsapitest.Fake, *x509.CertPool) {
	t.Helper()
	f := tsapitest.New(t)
	f.SetStatus(tsapitest.OK(tsapitest.StatusBody(5, host+".", ips)))
	f.SetWhoIs(func(string) tsapitest.Resp {
		return tsapitest.OK(tsapitest.WhoIsBody("nodekey:p", 5, nil))
	})
	pair, certPEM := tsapitest.NewCertPair(t, host)
	f.SetCert(func(d string) tsapitest.Resp {
		if d != host { // trailing dot must be stripped
			return tsapitest.Resp{Code: 404, Body: "bad domain"}
		}
		return tsapitest.OK(string(pair))
	})
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(certPEM)
	return f, roots
}

func TestServeStaticAndShutdown(t *testing.T) {
	f, roots := setup(t, []string{"127.0.0.1"})
	mgr, _ := setupAuth(t, "test-password-1234", nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv, err := server.New(ctx, server.Options{Port: 0, API: tsapi.New(f.Socket), Static: web.Static(), Auth: mgr, Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	addrs := srv.Addrs()
	if len(addrs) != 1 || addrs[0].(*net.TCPAddr).IP.String() != "127.0.0.1" {
		t.Fatalf("unexpected listeners: %v", addrs)
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx) }()

	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: host},
	}}
	resp, err := client.Get("https://" + addrs[0].String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "<title>web-terminal</title>") {
		t.Fatalf("status=%d body=%q", resp.StatusCode, body)
	}
	if resp.TLS == nil || resp.TLS.Version != tls.VersionTLS13 {
		t.Fatalf("not TLS 1.3: %+v", resp.TLS)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Serve: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("shutdown timed out")
	}
	if c, err := net.DialTimeout("tcp", addrs[0].String(), time.Second); err == nil {
		c.Close()
		t.Fatal("still listening after shutdown")
	}
}

func TestRefusesWildcardAndBadIPs(t *testing.T) {
	mgr, _ := setupAuth(t, "test-password-1234", nil)
	for _, ip := range []string{"0.0.0.0", "::", "not-an-ip"} {
		f, _ := setup(t, []string{"127.0.0.1", ip})
		_, err := server.New(context.Background(), server.Options{Port: 0, API: tsapi.New(f.Socket), Static: web.Static(), Auth: mgr, Logf: t.Logf})
		if err == nil {
			t.Errorf("%q: expected error", ip)
		}
	}
}

func TestNewFailsWithoutCertOrIPs(t *testing.T) {
	mgr, _ := setupAuth(t, "test-password-1234", nil)
	f, _ := setup(t, nil)
	if _, err := server.New(context.Background(), server.Options{API: tsapi.New(f.Socket), Static: web.Static(), Auth: mgr, Logf: t.Logf}); err == nil {
		t.Error("expected error without IPs")
	}
	f, _ = setup(t, []string{"127.0.0.1"})
	f.SetCert(func(string) tsapitest.Resp { return tsapitest.Resp{Code: 403, Body: "no"} })
	if _, err := server.New(context.Background(), server.Options{API: tsapi.New(f.Socket), Static: web.Static(), Auth: mgr, Logf: t.Logf}); err == nil {
		t.Error("expected error when cert fetch fails")
	}
}
