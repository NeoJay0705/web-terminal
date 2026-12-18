package auth_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"web-terminal/internal/auth"
)

type fakeClock struct {
	t time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{t: time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time          { return c.t }
func (c *fakeClock) Advance(d time.Duration) { c.t = c.t.Add(d) }

func TestStateDirUsesXDG(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", tmp)
	got, err := auth.StateDir()
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(tmp, "web-terminal")
	if got != want {
		t.Fatalf("StateDir() = %q, want %q", got, want)
	}
}

func TestSetPasswordMinLengthAndRunes(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")

	for _, short := range []string{"", "short", "12345678901", "十一字密碼不夠長喔喔喔"} {
		if err := auth.SetPassword(dir, short); !errors.Is(err, auth.ErrPasswordTooShort) {
			t.Errorf("SetPassword(%q): got %v, want ErrPasswordTooShort", short, err)
		}
	}
	// 12 Unicode runes should succeed.
	if err := auth.SetPassword(dir, "十二個中文字密碼剛剛好長"); err != nil {
		t.Fatalf("12-rune password failed: %v", err)
	}
}

func TestSetPasswordPermissionsAndRandomSaltHashEpoch(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "web-terminal")
	pw := "correct-horse-battery-staple"

	if err := auth.SetPassword(dir, pw); err != nil {
		t.Fatal(err)
	}

	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("dir perm = %04o, want 0700", perm)
	}

	pwPath := filepath.Join(dir, "password.json")
	fi, err := os.Stat(pwPath)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("password.json perm = %04o, want 0600", perm)
	}

	var first struct {
		Algorithm string `json:"algorithm"`
		Time      uint32 `json:"time"`
		Memory    uint32 `json:"memory"`
		Threads   uint8  `json:"threads"`
		KeyLen    uint32 `json:"key_len"`
		Salt      string `json:"salt"`
		Hash      string `json:"hash"`
		Epoch     string `json:"epoch"`
	}
	data1, err := os.ReadFile(pwPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data1, &first); err != nil {
		t.Fatal(err)
	}
	if first.Algorithm != "argon2id" || first.Time != 3 || first.Memory != 64*1024 || first.Threads != 4 || first.KeyLen != 32 {
		t.Fatalf("unexpected argon2 params: %+v", first)
	}
	if first.Salt == "" || first.Hash == "" || len(first.Epoch) != 32 {
		t.Fatalf("missing salt/hash/epoch")
	}

	// Second run with the same password must produce different salt, hash, and epoch.
	if err := auth.SetPassword(dir, pw); err != nil {
		t.Fatal(err)
	}
	var second struct {
		Salt  string `json:"salt"`
		Hash  string `json:"hash"`
		Epoch string `json:"epoch"`
	}
	data2, err := os.ReadFile(pwPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data2, &second); err != nil {
		t.Fatal(err)
	}
	if first.Salt == second.Salt {
		t.Fatal("salt was reused across SetPassword calls")
	}
	if first.Hash == second.Hash {
		t.Fatal("hash was identical across SetPassword calls")
	}
	if first.Epoch == second.Epoch {
		t.Fatal("epoch was reused across SetPassword calls")
	}
}

func TestNewManagerMissingPassword(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "empty")
	_, err := auth.NewManager(dir, nil)
	if !errors.Is(err, auth.ErrNoPassword) {
		t.Fatalf("got %v, want ErrNoPassword", err)
	}
}

func TestLoginRateLimitCooldownAndReset(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	pw := "my-strong-test-password"
	if err := auth.SetPassword(dir, pw); err != nil {
		t.Fatal(err)
	}
	clk := newFakeClock()
	mgr, err := auth.NewManager(dir, clk.Now)
	if err != nil {
		t.Fatal(err)
	}

	// 2 wrong attempts then 1 right attempt should reset counter.
	for _, wantRem := range []int{4, 3} {
		res, err := mgr.Login("wrong-password-1")
		if err != nil {
			t.Fatal(err)
		}
		if !res.Invalid || res.RateLimited || res.Remaining != wantRem {
			t.Fatalf("got %+v, want Invalid remaining=%d", res, wantRem)
		}
	}
	res, err := mgr.Login(pw)
	if err != nil || res.Token == "" || res.Invalid || res.RateLimited {
		t.Fatalf("expected login success, got %+v err=%v", res, err)
	}

	// Now 4 wrong attempts: remaining 4, 3, 2, 1.
	for _, wantRem := range []int{4, 3, 2, 1} {
		res, err := mgr.Login("wrong-password-2")
		if err != nil {
			t.Fatal(err)
		}
		if !res.Invalid || res.RateLimited || res.Remaining != wantRem {
			t.Fatalf("got %+v, want Invalid remaining=%d", res, wantRem)
		}
	}

	// 5th wrong attempt triggers 15-minute cooldown.
	res, err = mgr.Login("wrong-password-2")
	if err != nil {
		t.Fatal(err)
	}
	if !res.RateLimited || res.RetryAfterSec != 900 {
		t.Fatalf("5th failure: got %+v, want RateLimited RetryAfterSec=900", res)
	}

	// During cooldown, even the correct password gets rate-limited.
	clk.Advance(5 * time.Minute)
	res, err = mgr.Login(pw)
	if err != nil {
		t.Fatal(err)
	}
	if !res.RateLimited || res.Token != "" || res.RetryAfterSec != 600 {
		t.Fatalf("during cooldown: got %+v, want RateLimited RetryAfterSec=600", res)
	}

	// Advance past 15 minutes total: login succeeds again.
	clk.Advance(10 * time.Minute)
	res, err = mgr.Login(pw)
	if err != nil {
		t.Fatal(err)
	}
	if res.Token == "" || res.RateLimited || res.Invalid {
		t.Fatalf("after cooldown: got %+v, want success", res)
	}
}

func TestSessionPersistenceExpiryLogoutAndEpochRevocation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	pw := "my-strong-test-password"
	if err := auth.SetPassword(dir, pw); err != nil {
		t.Fatal(err)
	}
	clk := newFakeClock()
	mgr, err := auth.NewManager(dir, clk.Now)
	if err != nil {
		t.Fatal(err)
	}

	res1, err := mgr.Login(pw)
	if err != nil || res1.Token == "" {
		t.Fatalf("login 1 failed: %v", err)
	}
	res2, err := mgr.Login(pw)
	if err != nil || res2.Token == "" {
		t.Fatalf("login 2 failed: %v", err)
	}

	// Check sessions.json permissions and that raw tokens are NOT stored.
	sessPath := filepath.Join(dir, "sessions.json")
	fi, err := os.Stat(sessPath)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o600 {
		t.Fatalf("sessions.json perm = %04o, want 0600", perm)
	}
	raw, err := os.ReadFile(sessPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), res1.Token) || strings.Contains(string(raw), res2.Token) {
		t.Fatal("sessions.json must not store plaintext tokens")
	}
	sum1 := sha256.Sum256([]byte(res1.Token))
	if !strings.Contains(string(raw), hex.EncodeToString(sum1[:])) {
		t.Fatal("sessions.json missing sha256(token) hex")
	}

	// Valid across manager restart.
	mgr2, err := auth.NewManager(dir, clk.Now)
	if err != nil {
		t.Fatal(err)
	}
	if !mgr2.Valid(res1.Token) || !mgr2.Valid(res2.Token) {
		t.Fatal("tokens should remain valid after manager reload")
	}

	// Logout invalidates token 1 only.
	if err := mgr2.Logout(res1.Token); err != nil {
		t.Fatal(err)
	}
	if mgr2.Valid(res1.Token) {
		t.Fatal("logged-out token should be invalid")
	}
	if !mgr2.Valid(res2.Token) {
		t.Fatal("other token should still be valid")
	}

	// Changing password (new epoch) invalidates remaining tokens without restarting manager.
	if err := auth.SetPassword(dir, "another-strong-password"); err != nil {
		t.Fatal(err)
	}
	if mgr2.Valid(res2.Token) {
		t.Fatal("token should be invalidated immediately after SetPassword (new epoch)")
	}

	// New login with new password works and prunes old-epoch entries on write.
	res3, err := mgr2.Login("another-strong-password")
	if err != nil || res3.Token == "" {
		t.Fatalf("login with new password failed: %v", err)
	}
	if !mgr2.Valid(res3.Token) {
		t.Fatal("new token should be valid")
	}
	raw, err = os.ReadFile(sessPath)
	if err != nil {
		t.Fatal(err)
	}
	sum2 := sha256.Sum256([]byte(res2.Token))
	if strings.Contains(string(raw), hex.EncodeToString(sum2[:])) {
		t.Fatal("old-epoch session should have been pruned from sessions.json")
	}

	// Expiry: valid just before 30 days, invalid at 30 days (no sliding).
	clk.Advance(30*24*time.Hour - time.Second)
	if !mgr2.Valid(res3.Token) {
		t.Fatal("token should still be valid 1s before 30d expiry")
	}
	clk.Advance(time.Second)
	if mgr2.Valid(res3.Token) {
		t.Fatal("token should be expired after 30 days")
	}
}

func TestCookieAndTokenFromRequest(t *testing.T) {
	c := auth.Cookie("abc123")
	got := c.String()
	for _, want := range []string{
		"__Host-wt=abc123",
		"Path=/",
		"Max-Age=2592000",
		"HttpOnly",
		"Secure",
		"SameSite=Strict",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("Cookie().String() = %q, missing %q", got, want)
		}
	}
	if strings.Contains(got, "Domain=") {
		t.Errorf("Cookie must not include Domain: %q", got)
	}

	clear := auth.ClearCookie().String()
	for _, want := range []string{
		"__Host-wt=",
		"Path=/",
		"Max-Age=0",
		"HttpOnly",
		"Secure",
		"SameSite=Strict",
	} {
		if !strings.Contains(clear, want) {
			t.Errorf("ClearCookie().String() = %q, missing %q", clear, want)
		}
	}

	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	if auth.TokenFromRequest(req) != "" {
		t.Fatal("expected empty token without cookie")
	}
	req.AddCookie(c)
	if tok := auth.TokenFromRequest(req); tok != "abc123" {
		t.Fatalf("TokenFromRequest = %q, want abc123", tok)
	}
}
