// Package tsapi is a minimal tailscaled LocalAPI client over a unix socket.
//
// It only parses the fields web-terminal needs. It deliberately never reads
// the status field "LastProtocol" (it describes the last connection, not the
// current one).
package tsapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// DefaultSocket is the default tailscaled socket path.
const DefaultSocket = "/run/tailscale/tailscaled.sock"

const (
	baseURL      = "http://local-tailscaled.sock/localapi/v0/"
	maxJSONBytes = 8 << 20
	maxCertBytes = 1 << 20
)

// WhoIsInfo is the subset of the whois Node we use.
type WhoIsInfo struct {
	Key  string
	User int64
	Tags []string
}

// Status is the subset of the status response we use.
type Status struct {
	Self StatusSelf
	Peer map[string]StatusPeer
}

// StatusSelf is the subset of Status.Self we use.
type StatusSelf struct {
	UserID       int64
	TailscaleIPs []string
	DNSName      string
}

// StatusPeer is the subset of a Status.Peer entry we use.
type StatusPeer struct {
	PublicKey string
	Protocol  string
}

// Client talks to tailscaled's LocalAPI.
type Client struct {
	hc *http.Client
}

// New returns a Client that connects to the tailscaled unix socket.
func New(socket string) *Client {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socket)
		},
		DisableKeepAlives: true,
	}
	return &Client{hc: &http.Client{Transport: tr, Timeout: 30 * time.Second}}
}

func (c *Client) get(ctx context.Context, path string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+path, nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("localapi request: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("localapi read: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(body))
		if len(msg) > 200 {
			msg = msg[:200]
		}
		return nil, fmt.Errorf("localapi status %d: %s", resp.StatusCode, msg)
	}
	if int64(len(body)) > limit {
		return nil, errors.New("localapi response too large")
	}
	return body, nil
}

// WhoIs identifies the peer owning addr ("ip:port").
func (c *Client) WhoIs(ctx context.Context, addr string) (*WhoIsInfo, error) {
	body, err := c.get(ctx, "whois?"+url.Values{"addr": {addr}}.Encode(), maxJSONBytes)
	if err != nil {
		return nil, err
	}
	var raw struct {
		Node *struct {
			Key  string
			User int64
			Tags []string
		}
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("decode whois: %w", err)
	}
	if raw.Node == nil {
		return nil, errors.New("whois: missing Node")
	}
	return &WhoIsInfo{Key: raw.Node.Key, User: raw.Node.User, Tags: raw.Node.Tags}, nil
}

// Status returns the local node status.
func (c *Client) Status(ctx context.Context) (*Status, error) {
	body, err := c.get(ctx, "status", maxJSONBytes)
	if err != nil {
		return nil, err
	}
	var raw struct {
		Self struct {
			UserID       int64
			TailscaleIPs []string
			DNSName      string
		}
		Peer map[string]struct {
			PublicKey string
			Protocol  string
		}
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("decode status: %w", err)
	}
	st := &Status{
		Self: StatusSelf{UserID: raw.Self.UserID, TailscaleIPs: raw.Self.TailscaleIPs, DNSName: raw.Self.DNSName},
		Peer: make(map[string]StatusPeer, len(raw.Peer)),
	}
	for k, p := range raw.Peer {
		st.Peer[k] = StatusPeer{PublicKey: p.PublicKey, Protocol: p.Protocol}
	}
	return st, nil
}

// CertPair fetches the certificate and private key for domain. The result is
// the raw PEM bundle (private key and certificate chain) returned by
// tailscaled; callers must keep it in memory only.
func (c *Client) CertPair(ctx context.Context, domain string) ([]byte, error) {
	return c.get(ctx, "cert/"+url.PathEscape(domain)+"?type=pair", maxCertBytes)
}
