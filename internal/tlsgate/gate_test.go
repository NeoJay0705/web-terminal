package tlsgate_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net"
	"slices"
	"testing"
	"time"

	"web-terminal/internal/tlsgate"
	"web-terminal/internal/tsapi"
	"web-terminal/internal/tsapi/tsapitest"
)

const (
	host    = "host.example.ts.net"
	selfUID = int64(100)
	peerKey = "nodekey:peer"
	pqProto = "wg-v1-ts-pqh-v1"
)

var ips = []string{"100.64.0.1"}

type env struct {
	fake  *tsapitest.Fake
	gate  *tlsgate.Gate
	certs *tlsgate.CertCache
	roots *x509.CertPool
}

// newEnv builds a gate over a fake LocalAPI where the peer is the owner's
// non-tagged device with the given status peer entry.
func newEnv(t *testing.T, peers ...tsapitest.Peer) *env {
	t.Helper()
	f := tsapitest.New(t)
	f.SetWhoIs(func(string) tsapitest.Resp {
		return tsapitest.OK(tsapitest.WhoIsBody(peerKey, selfUID, nil))
	})
	f.SetStatus(tsapitest.OK(tsapitest.StatusBody(selfUID, host+".", ips, peers...)))
	pair, certPEM := tsapitest.NewCertPair(t, host)
	f.SetCert(func(string) tsapitest.Resp { return tsapitest.OK(string(pair)) })
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(certPEM)

	api := tsapi.New(f.Socket)
	certs := tlsgate.NewCertCache(api, host, t.Logf)
	if err := certs.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	return &env{fake: f, gate: tlsgate.NewGate(api, certs, t.Logf), certs: certs, roots: roots}
}

type stubConn struct {
	net.Conn
	addr net.Addr
}

func (c stubConn) RemoteAddr() net.Addr { return c.addr }

func hello() *tls.ClientHelloInfo {
	return &tls.ClientHelloInfo{Conn: stubConn{addr: &net.TCPAddr{IP: net.ParseIP("100.64.0.2"), Port: 5555}}}
}

func TestWhoIsErrorRejects(t *testing.T) {
	e := newEnv(t)
	e.fake.SetWhoIs(func(string) tsapitest.Resp { return tsapitest.Resp{Code: 404, Body: "unknown"} })
	if cfg, err := e.gate.GetConfigForClient(hello()); err == nil || cfg != nil {
		t.Fatalf("expected rejection, got %v %v", cfg, err)
	}
	if a := e.fake.WhoIsAddrs(); len(a) != 1 || a[0] != "100.64.0.2:5555" {
		t.Fatalf("whois should receive RemoteAddr, got %v", a)
	}
}

func TestOtherUserRejects(t *testing.T) {
	e := newEnv(t)
	e.fake.SetWhoIs(func(string) tsapitest.Resp {
		return tsapitest.OK(tsapitest.WhoIsBody(peerKey, selfUID+1, nil))
	})
	if _, err := e.gate.GetConfigForClient(hello()); err == nil {
		t.Fatal("expected rejection for other user")
	}
}

func TestTaggedNodeRejects(t *testing.T) {
	e := newEnv(t)
	e.fake.SetWhoIs(func(string) tsapitest.Resp {
		return tsapitest.OK(tsapitest.WhoIsBody(peerKey, selfUID, []string{"tag:server"}))
	})
	if _, err := e.gate.GetConfigForClient(hello()); err == nil {
		t.Fatal("expected rejection for tagged node")
	}
}

func TestStatusErrorRejects(t *testing.T) {
	e := newEnv(t)
	e.fake.SetStatus(tsapitest.Resp{Code: 500, Body: "boom"})
	if _, err := e.gate.GetConfigForClient(hello()); err == nil {
		t.Fatal("expected rejection when status fails")
	}
	e.fake.SetStatus(tsapitest.OK("garbage"))
	if _, err := e.gate.GetConfigForClient(hello()); err == nil {
		t.Fatal("expected rejection when status is undecodable")
	}
}

func TestMissingSelfUserRejects(t *testing.T) {
	e := newEnv(t)
	e.fake.SetStatus(tsapitest.OK(tsapitest.StatusBody(0, host+".", ips)))
	e.fake.SetWhoIs(func(string) tsapitest.Resp {
		return tsapitest.OK(tsapitest.WhoIsBody(peerKey, 0, nil))
	})
	if _, err := e.gate.GetConfigForClient(hello()); err == nil {
		t.Fatal("expected rejection when Self.UserID is unknown")
	}
}

func checkConfigA(t *testing.T, cfg *tls.Config) {
	t.Helper()
	if cfg.MinVersion != tls.VersionTLS13 {
		t.Errorf("A: MinVersion = %x", cfg.MinVersion)
	}
	if cfg.CurvePreferences != nil {
		t.Errorf("A: CurvePreferences = %v, want nil", cfg.CurvePreferences)
	}
	if cfg.GetCertificate == nil {
		t.Error("A: no GetCertificate")
	}
}

func checkConfigB(t *testing.T, cfg *tls.Config) {
	t.Helper()
	if cfg.MinVersion != tls.VersionTLS13 {
		t.Errorf("B: MinVersion = %x", cfg.MinVersion)
	}
	want := []tls.CurveID{tls.X25519MLKEM768, tls.SecP256r1MLKEM768, tls.SecP384r1MLKEM1024}
	if !slices.Equal(cfg.CurvePreferences, want) {
		t.Errorf("B: CurvePreferences = %v, want %v", cfg.CurvePreferences, want)
	}
	if cfg.GetCertificate == nil {
		t.Error("B: no GetCertificate")
	}
}

func TestProtocolPQHGivesConfigA(t *testing.T) {
	e := newEnv(t, tsapitest.Peer{Key: peerKey, Protocol: pqProto})
	cfg, err := e.gate.GetConfigForClient(hello())
	if err != nil {
		t.Fatal(err)
	}
	checkConfigA(t, cfg)
}

func TestMissingProtocolWithLastProtocolGivesConfigB(t *testing.T) {
	e := newEnv(t, tsapitest.Peer{Key: peerKey, LastProtocol: pqProto})
	cfg, err := e.gate.GetConfigForClient(hello())
	if err != nil {
		t.Fatal(err)
	}
	checkConfigB(t, cfg)
}

func TestOtherProtocolGivesConfigB(t *testing.T) {
	e := newEnv(t, tsapitest.Peer{Key: peerKey, Protocol: "wg-v1"})
	cfg, err := e.gate.GetConfigForClient(hello())
	if err != nil {
		t.Fatal(err)
	}
	checkConfigB(t, cfg)
}

func TestUnknownPeerGivesConfigB(t *testing.T) {
	// No status peer matches the whois key (e.g. self-connection).
	e := newEnv(t, tsapitest.Peer{Key: "nodekey:other", Protocol: pqProto})
	cfg, err := e.gate.GetConfigForClient(hello())
	if err != nil {
		t.Fatal(err)
	}
	checkConfigB(t, cfg)
}

func TestCertRefreshPicksUpNewCert(t *testing.T) {
	e := newEnv(t)
	first, err := e.certs.GetCertificate(nil)
	if err != nil {
		t.Fatal(err)
	}
	pair2, _ := tsapitest.NewCertPair(t, host)
	e.fake.SetCert(func(string) tsapitest.Resp { return tsapitest.OK(string(pair2)) })
	if err := e.certs.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	second, _ := e.certs.GetCertificate(nil)
	if string(first.Certificate[0]) == string(second.Certificate[0]) {
		t.Fatal("certificate was not replaced by refresh")
	}

	// Refresh failure keeps the old certificate.
	e.fake.SetCert(func(string) tsapitest.Resp { return tsapitest.Resp{Code: 500, Body: "down"} })
	if err := e.certs.Refresh(context.Background()); err == nil {
		t.Fatal("expected refresh error")
	}
	e.fake.SetCert(func(string) tsapitest.Resp { return tsapitest.OK("not a pem") })
	if err := e.certs.Refresh(context.Background()); err == nil {
		t.Fatal("expected parse error")
	}
	third, _ := e.certs.GetCertificate(nil)
	if string(third.Certificate[0]) != string(second.Certificate[0]) {
		t.Fatal("old certificate not kept after failed refresh")
	}
}

func TestEmptyCacheHasNoCertificate(t *testing.T) {
	c := tlsgate.NewCertCache(nil, host, nil)
	if _, err := c.GetCertificate(nil); err == nil {
		t.Fatal("expected error from empty cache")
	}
}

func TestPQLabel(t *testing.T) {
	for _, c := range []tls.CurveID{tls.X25519MLKEM768, tls.SecP256r1MLKEM768, tls.SecP384r1MLKEM1024} {
		if got := tlsgate.PQLabel(&tls.ConnectionState{CurveID: c}); got != "PQ-TLS" {
			t.Errorf("%v: %s", c, got)
		}
	}
	for _, c := range []tls.CurveID{tls.X25519, tls.CurveP256, tls.CurveP384, 0} {
		if got := tlsgate.PQLabel(&tls.ConnectionState{CurveID: c}); got != "PQ-TS" {
			t.Errorf("%v: %s", c, got)
		}
	}
	if tlsgate.PQLabel(nil) != "PQ-TS" {
		t.Error("nil state should be PQ-TS")
	}
}

// handshake runs a real TLS handshake over loopback with the gate on the
// server side and returns the client's result.
func (e *env) handshake(t *testing.T, client *tls.Config) (*tls.ConnectionState, error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	srvCfg := &tls.Config{
		MinVersion:         tls.VersionTLS13,
		GetCertificate:     e.certs.GetCertificate,
		GetConfigForClient: e.gate.GetConfigForClient,
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		s := tls.Server(c, srvCfg)
		_ = s.SetDeadline(time.Now().Add(5 * time.Second))
		_ = s.Handshake()
	}()
	d := &net.Dialer{Timeout: 5 * time.Second}
	c, err := tls.DialWithDialer(d, "tcp", ln.Addr().String(), client)
	var cs *tls.ConnectionState
	if err == nil {
		st := c.ConnectionState()
		cs = &st
		c.Close()
	}
	<-done
	return cs, err
}

func (e *env) clientCfg(curves ...tls.CurveID) *tls.Config {
	return &tls.Config{RootCAs: e.roots, ServerName: host, CurvePreferences: curves}
}

func TestHandshakeConfigB(t *testing.T) {
	e := newEnv(t) // no Protocol -> config B
	if _, err := e.handshake(t, e.clientCfg(tls.X25519)); err == nil {
		t.Fatal("X25519-only client must fail under config B")
	}
	cs, err := e.handshake(t, e.clientCfg())
	if err != nil {
		t.Fatalf("default client must succeed: %v", err)
	}
	if cs.CurveID != tls.X25519MLKEM768 || cs.Version != tls.VersionTLS13 {
		t.Fatalf("curve=%v version=%x", cs.CurveID, cs.Version)
	}
	if tlsgate.PQLabel(cs) != "PQ-TLS" {
		t.Fatal("expected PQ-TLS label")
	}
	// TLS 1.2-only client is refused too.
	c12 := e.clientCfg()
	c12.MaxVersion = tls.VersionTLS12
	if _, err := e.handshake(t, c12); err == nil {
		t.Fatal("TLS 1.2 client must fail")
	}
}

func TestHandshakeConfigAAllowsClassicalKeyExchange(t *testing.T) {
	e := newEnv(t, tsapitest.Peer{Key: peerKey, Protocol: pqProto})
	cs, err := e.handshake(t, e.clientCfg(tls.X25519))
	if err != nil {
		t.Fatalf("config A should accept X25519: %v", err)
	}
	if cs.CurveID != tls.X25519 || tlsgate.PQLabel(cs) != "PQ-TS" {
		t.Fatalf("curve=%v label=%s", cs.CurveID, tlsgate.PQLabel(cs))
	}
}

func TestHandshakeRejectedPeer(t *testing.T) {
	e := newEnv(t)
	e.fake.SetWhoIs(func(string) tsapitest.Resp { return tsapitest.Resp{Code: 500} })
	if _, err := e.handshake(t, e.clientCfg()); err == nil {
		t.Fatal("handshake must fail when whois fails")
	}
}
