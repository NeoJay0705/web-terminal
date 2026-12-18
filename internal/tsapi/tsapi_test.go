package tsapi_test

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"web-terminal/internal/tsapi"
	"web-terminal/internal/tsapi/tsapitest"
)

func TestWhoIsParse(t *testing.T) {
	f := tsapitest.New(t)
	f.SetWhoIs(func(addr string) tsapitest.Resp {
		return tsapitest.OK(tsapitest.WhoIsBody("nodekey:abc", 42, []string{"tag:x"}))
	})
	c := tsapi.New(f.Socket)
	got, err := c.WhoIs(context.Background(), "100.64.0.1:1234")
	if err != nil {
		t.Fatal(err)
	}
	if got.Key != "nodekey:abc" || got.User != 42 || len(got.Tags) != 1 || got.Tags[0] != "tag:x" {
		t.Fatalf("unexpected: %+v", got)
	}
	if a := f.WhoIsAddrs(); len(a) != 1 || a[0] != "100.64.0.1:1234" {
		t.Fatalf("addr not passed through: %v", a)
	}
}

func TestWhoIsErrors(t *testing.T) {
	f := tsapitest.New(t)
	c := tsapi.New(f.Socket)
	for name, r := range map[string]tsapitest.Resp{
		"non200":    {Code: 403, Body: "denied"},
		"badjson":   tsapitest.OK("{not json"),
		"missing":   tsapitest.OK(`{}`),
		"wrongtype": tsapitest.OK(`{"Node":{"Key":"k","User":"x"}}`),
	} {
		f.SetWhoIs(func(string) tsapitest.Resp { return r })
		if _, err := c.WhoIs(context.Background(), "1.2.3.4:5"); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
}

func TestStatusParseIgnoresLastProtocol(t *testing.T) {
	f := tsapitest.New(t)
	f.SetStatus(tsapitest.OK(tsapitest.StatusBody(7, "host.example.ts.net.", []string{"100.64.0.9", "fd7a::9"},
		tsapitest.Peer{Key: "nodekey:a", Protocol: "wg-v1-ts-pqh-v1"},
		tsapitest.Peer{Key: "nodekey:b", LastProtocol: "wg-v1-ts-pqh-v1"},
	)))
	st, err := tsapi.New(f.Socket).Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if st.Self.UserID != 7 || st.Self.DNSName != "host.example.ts.net." || len(st.Self.TailscaleIPs) != 2 {
		t.Fatalf("self: %+v", st.Self)
	}
	if st.Peer["nodekey:a"].Protocol != "wg-v1-ts-pqh-v1" || st.Peer["nodekey:a"].PublicKey != "nodekey:a" {
		t.Fatalf("peer a: %+v", st.Peer["nodekey:a"])
	}
	if st.Peer["nodekey:b"].Protocol != "" {
		t.Fatalf("LastProtocol leaked into Protocol: %+v", st.Peer["nodekey:b"])
	}
}

func TestStatusErrors(t *testing.T) {
	f := tsapitest.New(t)
	c := tsapi.New(f.Socket)
	f.SetStatus(tsapitest.Resp{Code: 500, Body: "boom"})
	if _, err := c.Status(context.Background()); err == nil {
		t.Error("non-200: expected error")
	}
	f.SetStatus(tsapitest.OK("[]"))
	if _, err := c.Status(context.Background()); err == nil {
		t.Error("bad json: expected error")
	}
}

func TestCertPair(t *testing.T) {
	f := tsapitest.New(t)
	var gotDomain string
	f.SetCert(func(d string) tsapitest.Resp { gotDomain = d; return tsapitest.OK("PAIR") })
	b, err := tsapi.New(f.Socket).CertPair(context.Background(), "host.example.ts.net")
	if err != nil || string(b) != "PAIR" || gotDomain != "host.example.ts.net" {
		t.Fatalf("got %q %q %v", b, gotDomain, err)
	}
	f.SetCert(func(string) tsapitest.Resp { return tsapitest.Resp{Code: 403, Body: "no"} })
	if _, err := tsapi.New(f.Socket).CertPair(context.Background(), "x"); err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatalf("expected 403 error, got %v", err)
	}
}

func TestMissingSocket(t *testing.T) {
	c := tsapi.New(filepath.Join(t.TempDir(), "nope.sock"))
	if _, err := c.Status(context.Background()); err == nil {
		t.Fatal("expected error")
	}
}
