// Package tlsgate decides, during the TLS handshake, whether a client may
// connect (S3: owner's own non-tagged device) and which key exchanges are
// acceptable (S2: post-quantum protection either from Tailscale or from TLS).
package tlsgate

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"

	"web-terminal/internal/tsapi"
)

// PQTailscaleProtocol is the Tailscale peer Protocol value meaning the
// WireGuard session itself is post-quantum protected.
const PQTailscaleProtocol = "wg-v1-ts-pqh-v1"

// API is the LocalAPI dependency of the gate (injectable for tests).
type API interface {
	WhoIs(ctx context.Context, addr string) (*tsapi.WhoIsInfo, error)
	Status(ctx context.Context) (*tsapi.Status, error)
	CertPair(ctx context.Context, domain string) ([]byte, error)
}

var _ API = (*tsapi.Client)(nil)

// Gate implements tls.Config.GetConfigForClient.
type Gate struct {
	api  API
	cert func(*tls.ClientHelloInfo) (*tls.Certificate, error)
	logf func(format string, args ...any)
}

// NewGate builds a Gate serving certificates from certs.
func NewGate(api API, certs *CertCache, logf func(string, ...any)) *Gate {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Gate{api: api, cert: certs.GetCertificate, logf: logf}
}

// mlkemCurves are the only key exchanges accepted under config B.
func mlkemCurves() []tls.CurveID {
	return []tls.CurveID{tls.X25519MLKEM768, tls.SecP256r1MLKEM768, tls.SecP384r1MLKEM1024}
}

func (g *Gate) configA() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS13, GetCertificate: g.cert}
}

func (g *Gate) configB() *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS13, CurvePreferences: mlkemCurves(), GetCertificate: g.cert}
}

// GetConfigForClient fails the handshake (fail closed) for unknown, foreign or
// tagged peers and any LocalAPI problem; otherwise it picks config A or B.
func (g *Gate) GetConfigForClient(hello *tls.ClientHelloInfo) (*tls.Config, error) {
	if hello == nil || hello.Conn == nil || hello.Conn.RemoteAddr() == nil {
		g.logf("tlsgate: reject: no remote address")
		return nil, errors.New("no remote address")
	}
	remote := hello.Conn.RemoteAddr().String()
	ctx := hello.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	cfg, err := g.decide(ctx, remote)
	if err != nil {
		g.logf("tlsgate: reject %s: %v", remote, err)
		return nil, err
	}
	return cfg, nil
}

func (g *Gate) decide(ctx context.Context, remote string) (*tls.Config, error) {
	ctx, cancel := context.WithTimeout(ctx, fetchTimeout)
	defer cancel()

	who, err := g.api.WhoIs(ctx, remote)
	if err != nil {
		return nil, fmt.Errorf("whois failed: %w", err)
	}
	if who == nil || who.Key == "" {
		return nil, errors.New("whois returned no node key")
	}
	st, err := g.api.Status(ctx)
	if err != nil {
		return nil, fmt.Errorf("status failed: %w", err)
	}
	if st == nil || st.Self.UserID == 0 {
		return nil, errors.New("status has no self user")
	}
	if who.User != st.Self.UserID {
		return nil, errors.New("peer belongs to a different user")
	}
	if len(who.Tags) > 0 {
		return nil, errors.New("peer is a tagged node")
	}
	for _, p := range st.Peer {
		if p.PublicKey == who.Key {
			if p.Protocol == PQTailscaleProtocol {
				return g.configA(), nil
			}
			break
		}
	}
	return g.configB(), nil
}

// PQLabel returns "PQ-TLS" if the negotiated key exchange is an ML-KEM hybrid,
// otherwise "PQ-TS" (protection then comes from the Tailscale layer).
func PQLabel(cs *tls.ConnectionState) string {
	if cs != nil {
		switch cs.CurveID {
		case tls.X25519MLKEM768, tls.SecP256r1MLKEM768, tls.SecP384r1MLKEM1024:
			return "PQ-TLS"
		}
	}
	return "PQ-TS"
}
