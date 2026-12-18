package tlsgate

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"sync"
	"time"
)

// CertAPI fetches the PEM bundle (key + certificate) for a domain.
type CertAPI interface {
	CertPair(ctx context.Context, domain string) ([]byte, error)
}

// RefreshInterval is how often the certificate is refetched.
const RefreshInterval = 24 * time.Hour

const fetchTimeout = 30 * time.Second

// CertCache holds the served certificate in memory only. Nothing is written to
// disk and no certificate or key material is ever logged.
type CertCache struct {
	api    CertAPI
	domain string
	logf   func(format string, args ...any)

	mu   sync.RWMutex
	cert *tls.Certificate
}

// NewCertCache creates an empty cache; call Refresh before serving.
func NewCertCache(api CertAPI, domain string, logf func(string, ...any)) *CertCache {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &CertCache{api: api, domain: domain, logf: logf}
}

// Refresh fetches the pair. On any failure the previous certificate (if any)
// is kept and the error is returned.
func (c *CertCache) Refresh(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, fetchTimeout)
	defer cancel()
	pem, err := c.api.CertPair(ctx, c.domain)
	if err != nil {
		return fmt.Errorf("fetch cert: %w", err)
	}
	cert, err := tls.X509KeyPair(pem, pem)
	if err != nil {
		// tls errors never include key material, only a short description.
		return fmt.Errorf("parse cert pair: %w", err)
	}
	c.mu.Lock()
	c.cert = &cert
	c.mu.Unlock()
	return nil
}

// Run refreshes every interval until ctx is done; failures are logged and the
// old certificate stays in use.
func (c *CertCache) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := c.Refresh(ctx); err != nil {
				c.logf("tlsgate: cert refresh failed, keeping previous certificate: %v", err)
			} else {
				c.logf("tlsgate: certificate refreshed")
			}
		}
	}
}

// GetCertificate implements tls.Config.GetCertificate.
func (c *CertCache) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.cert == nil {
		return nil, errors.New("no certificate loaded")
	}
	return c.cert, nil
}
