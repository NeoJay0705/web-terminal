// Package tsapitest provides a fake tailscaled LocalAPI for tests. It listens
// on a unix socket inside t.TempDir() and never touches the real tailnet.
package tsapitest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Resp is a canned HTTP response.
type Resp struct {
	Code int
	Body string
}

// OK returns a 200 response with body.
func OK(body string) Resp { return Resp{Code: 200, Body: body} }

// Fake is a fake LocalAPI server.
type Fake struct {
	Socket string

	mu     sync.Mutex
	whois  func(addr string) Resp
	status func() Resp
	cert   func(domain string) Resp
	// WhoIsAddrs records the addr argument of every whois call.
	whoisAddrs []string
}

// New starts a fake LocalAPI; all endpoints return 500 until configured.
func New(t testing.TB) *Fake {
	t.Helper()
	dir := t.TempDir()
	sock := filepath.Join(dir, "ts.sock")
	if len(sock) > 100 {
		t.Fatalf("unix socket path too long (%d): %s", len(sock), sock)
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	f := &Fake{Socket: sock}
	fail := Resp{Code: 500, Body: "not configured"}
	f.whois = func(string) Resp { return fail }
	f.status = func() Resp { return fail }
	f.cert = func(string) Resp { return fail }

	mux := http.NewServeMux()
	write := func(w http.ResponseWriter, r Resp) {
		w.WriteHeader(r.Code)
		_, _ = w.Write([]byte(r.Body))
	}
	mux.HandleFunc("/localapi/v0/whois", func(w http.ResponseWriter, r *http.Request) {
		addr := r.URL.Query().Get("addr")
		f.mu.Lock()
		f.whoisAddrs = append(f.whoisAddrs, addr)
		fn := f.whois
		f.mu.Unlock()
		write(w, fn(addr))
	})
	mux.HandleFunc("/localapi/v0/status", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		fn := f.status
		f.mu.Unlock()
		write(w, fn())
	})
	mux.HandleFunc("/localapi/v0/cert/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("type") != "pair" {
			write(w, Resp{Code: 400, Body: "type must be pair"})
			return
		}
		f.mu.Lock()
		fn := f.cert
		f.mu.Unlock()
		write(w, fn(strings.TrimPrefix(r.URL.Path, "/localapi/v0/cert/")))
	})
	srv := httptest.NewUnstartedServer(mux)
	srv.Listener = ln
	srv.Start()
	t.Cleanup(srv.Close)
	return f
}

// SetWhoIs sets the whois handler.
func (f *Fake) SetWhoIs(fn func(addr string) Resp) { f.mu.Lock(); f.whois = fn; f.mu.Unlock() }

// SetStatus sets the status response.
func (f *Fake) SetStatus(r Resp) { f.mu.Lock(); f.status = func() Resp { return r }; f.mu.Unlock() }

// SetCert sets the cert handler.
func (f *Fake) SetCert(fn func(domain string) Resp) { f.mu.Lock(); f.cert = fn; f.mu.Unlock() }

// WhoIsAddrs returns the addr arguments seen so far.
func (f *Fake) WhoIsAddrs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.whoisAddrs...)
}

// WhoIsBody builds a whois JSON body. A nil tags slice yields "Tags": null.
func WhoIsBody(key string, user int64, tags []string) string {
	return mustJSON(map[string]any{"Node": map[string]any{"Key": key, "User": user, "Tags": tags}})
}

// Peer describes a status peer. Empty Protocol / LastProtocol are omitted.
type Peer struct {
	Key          string
	Protocol     string
	LastProtocol string
}

// StatusBody builds a status JSON body.
func StatusBody(selfUser int64, dnsName string, ips []string, peers ...Peer) string {
	pm := map[string]any{}
	for _, p := range peers {
		e := map[string]any{"PublicKey": p.Key}
		if p.Protocol != "" {
			e["Protocol"] = p.Protocol
		}
		if p.LastProtocol != "" {
			e["LastProtocol"] = p.LastProtocol
		}
		pm[p.Key] = e
	}
	return mustJSON(map[string]any{
		"Self": map[string]any{"UserID": selfUser, "DNSName": dnsName, "TailscaleIPs": ips, "PublicKey": "nodekey:self"},
		"Peer": pm,
	})
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// NewCertPair makes a fresh self-signed certificate for host and returns the
// LocalAPI-style PEM bundle (private key first, then certificate) and the
// certificate PEM alone (for building a client trust pool).
func NewCertPair(t testing.TB, host string) (pair, certPEM []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: host},
		DNSNames:              []string{host},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kb, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kb})
	return append(keyPEM, certPEM...), certPEM
}
