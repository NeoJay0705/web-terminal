// Package auth manages the web password, login sessions, cookies, and
// brute-force rate limiting.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

const (
	// CookieName is the login session cookie name. The __Host- prefix binds the
	// cookie to the exact origin over HTTPS with Path=/.
	CookieName = "__Host-wt"

	// SessionTTL is the fixed lifetime of a login session (no sliding expiry).
	SessionTTL = 30 * 24 * time.Hour

	// MaxFailures is the number of consecutive wrong passwords before cooldown.
	MaxFailures = 5

	// CooldownDuration is how long login is blocked after MaxFailures errors.
	CooldownDuration = 15 * time.Minute

	// MinPasswordRunes is the minimum password length in Unicode code points.
	MinPasswordRunes = 12

	argonAlgorithm = "argon2id"
	argonTime      = 3
	argonMemory    = 64 * 1024 // KiB (64 MiB)
	argonThreads   = 4
	argonKeyLen    = 32
	saltLen        = 16
	epochLen       = 16
	tokenLen       = 32

	passwordFileName = "password.json"
	sessionsFileName = "sessions.json"
)

var (
	// ErrNoPassword indicates password.json does not exist yet.
	ErrNoPassword = errors.New("password file does not exist")

	// ErrPasswordTooShort indicates a password shorter than MinPasswordRunes.
	ErrPasswordTooShort = fmt.Errorf("password must be at least %d characters", MinPasswordRunes)
)

// StateDir returns $XDG_CONFIG_HOME/web-terminal, falling back to
// ~/.config/web-terminal when XDG_CONFIG_HOME is unset or empty.
func StateDir() (string, error) {
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "web-terminal"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("determine home directory: %w", err)
	}
	return filepath.Join(home, ".config", "web-terminal"), nil
}

type passwordRecord struct {
	Algorithm string `json:"algorithm"`
	Time      uint32 `json:"time"`
	Memory    uint32 `json:"memory"`
	Threads   uint8  `json:"threads"`
	KeyLen    uint32 `json:"key_len"`
	Salt      string `json:"salt"`
	Hash      string `json:"hash"`
	Epoch     string `json:"epoch"`
}

type loadedPassword struct {
	rec  passwordRecord
	salt []byte
	hash []byte
}

type sessionEntry struct {
	TokenHash string    `json:"token_hash"`
	ExpiresAt time.Time `json:"expires_at"`
	Epoch     string    `json:"epoch"`
}

type sessionsFile struct {
	Sessions []sessionEntry `json:"sessions"`
}

// SetPassword validates password, hashes it with argon2id using a fresh random
// salt and epoch, and atomically writes password.json (mode 0600) in dir
// (mode 0700). Writing a new password invalidates all prior logins.
func SetPassword(dir, password string) error {
	if utf8.RuneCountInString(password) < MinPasswordRunes {
		return ErrPasswordTooShort
	}
	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return fmt.Errorf("generate salt: %w", err)
	}
	epochBytes := make([]byte, epochLen)
	if _, err := rand.Read(epochBytes); err != nil {
		return fmt.Errorf("generate epoch: %w", err)
	}
	hash := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	rec := passwordRecord{
		Algorithm: argonAlgorithm,
		Time:      argonTime,
		Memory:    argonMemory,
		Threads:   argonThreads,
		KeyLen:    argonKeyLen,
		Salt:      base64.StdEncoding.EncodeToString(salt),
		Hash:      base64.StdEncoding.EncodeToString(hash),
		Epoch:     hex.EncodeToString(epochBytes),
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return fmt.Errorf("encode password record: %w", err)
	}
	data = append(data, '\n')
	return WriteFileAtomic(dir, filepath.Join(dir, passwordFileName), data)
}

// LoginResult describes the outcome of a Login attempt.
type LoginResult struct {
	// Token is non-empty on success.
	Token string
	// Invalid is true when the password did not match (and cooldown has not started).
	Invalid bool
	// Remaining is the number of wrong attempts left before cooldown starts.
	Remaining int
	// RateLimited is true when login is rejected due to cooldown (including on
	// the MaxFailures-th consecutive failure).
	RateLimited bool
	// RetryAfterSec is the remaining cooldown in whole seconds (>= 1).
	RetryAfterSec int
}

// Manager holds login sessions, password verification, and global rate-limit state.
type Manager struct {
	dir string
	now func() time.Time

	mu            sync.Mutex
	pw            *loadedPassword
	pwInfo        os.FileInfo
	sessions      map[string]sessionEntry
	failures      int
	cooldownUntil time.Time
}

// NewManager loads password.json (returning ErrNoPassword if absent) and any
// existing sessions.json from dir. If now is nil, time.Now is used.
func NewManager(dir string, now func() time.Time) (*Manager, error) {
	if now == nil {
		now = time.Now
	}
	m := &Manager{
		dir:      dir,
		now:      now,
		sessions: make(map[string]sessionEntry),
	}
	if err := m.reloadPasswordLocked(); err != nil {
		return nil, err
	}
	if err := m.loadSessionsLocked(); err != nil {
		return nil, err
	}
	return m, nil
}

func (m *Manager) passwordPath() string {
	return filepath.Join(m.dir, passwordFileName)
}

func (m *Manager) sessionsPath() string {
	return filepath.Join(m.dir, sessionsFileName)
}

func (m *Manager) reloadPasswordLocked() error {
	path := m.passwordPath()
	fi, err := os.Stat(path)
	if err != nil {
		m.pw = nil
		m.pwInfo = nil
		if errors.Is(err, os.ErrNotExist) {
			return ErrNoPassword
		}
		return fmt.Errorf("stat password file: %w", err)
	}
	if m.pw != nil && m.pwInfo != nil &&
		os.SameFile(m.pwInfo, fi) &&
		fi.ModTime().Equal(m.pwInfo.ModTime()) &&
		fi.Size() == m.pwInfo.Size() {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		m.pw = nil
		m.pwInfo = nil
		if errors.Is(err, os.ErrNotExist) {
			return ErrNoPassword
		}
		return fmt.Errorf("read password file: %w", err)
	}
	lp, err := parsePassword(data)
	if err != nil {
		m.pw = nil
		m.pwInfo = nil
		return err
	}
	m.pw = lp
	m.pwInfo = fi
	return nil
}

func parsePassword(data []byte) (*loadedPassword, error) {
	var rec passwordRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return nil, fmt.Errorf("parse password file: %w", err)
	}
	if rec.Algorithm != argonAlgorithm {
		return nil, fmt.Errorf("unsupported password algorithm %q", rec.Algorithm)
	}
	if rec.Time == 0 || rec.Memory == 0 || rec.Threads == 0 || rec.KeyLen == 0 {
		return nil, errors.New("invalid argon2id parameters in password file")
	}
	if rec.Epoch == "" {
		return nil, errors.New("missing epoch in password file")
	}
	salt, err := base64.StdEncoding.DecodeString(rec.Salt)
	if err != nil || len(salt) == 0 {
		return nil, errors.New("invalid salt in password file")
	}
	hash, err := base64.StdEncoding.DecodeString(rec.Hash)
	if err != nil || len(hash) != int(rec.KeyLen) {
		return nil, errors.New("invalid hash in password file")
	}
	return &loadedPassword{rec: rec, salt: salt, hash: hash}, nil
}

func (m *Manager) loadSessionsLocked() error {
	data, err := os.ReadFile(m.sessionsPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read sessions file: %w", err)
	}
	var sf sessionsFile
	if err := json.Unmarshal(data, &sf); err != nil {
		return fmt.Errorf("parse sessions file: %w", err)
	}
	for _, e := range sf.Sessions {
		if e.TokenHash != "" {
			m.sessions[e.TokenHash] = e
		}
	}
	return nil
}

func (m *Manager) saveSessionsLocked() error {
	now := m.now()
	var currentEpoch string
	if m.pw != nil {
		currentEpoch = m.pw.rec.Epoch
	}
	kept := make([]sessionEntry, 0, len(m.sessions))
	for k, e := range m.sessions {
		if !now.Before(e.ExpiresAt) || currentEpoch == "" || e.Epoch != currentEpoch {
			delete(m.sessions, k)
			continue
		}
		kept = append(kept, e)
	}
	data, err := json.MarshalIndent(sessionsFile{Sessions: kept}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode sessions: %w", err)
	}
	data = append(data, '\n')
	return WriteFileAtomic(m.dir, m.sessionsPath(), data)
}

// Login checks rate-limit cooldown, verifies password against password.json,
// and on success records and returns a new session token.
func (m *Manager) Login(password string) (LoginResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now()
	if !m.cooldownUntil.IsZero() {
		if now.Before(m.cooldownUntil) {
			return LoginResult{
				RateLimited:   true,
				RetryAfterSec: ceilSeconds(m.cooldownUntil.Sub(now)),
			}, nil
		}
		m.cooldownUntil = time.Time{}
		m.failures = 0
	}

	if err := m.reloadPasswordLocked(); err != nil {
		return LoginResult{}, err
	}

	derived := argon2.IDKey(
		[]byte(password),
		m.pw.salt,
		m.pw.rec.Time,
		m.pw.rec.Memory,
		m.pw.rec.Threads,
		m.pw.rec.KeyLen,
	)
	if subtle.ConstantTimeCompare(derived, m.pw.hash) != 1 {
		m.failures++
		if m.failures >= MaxFailures {
			m.cooldownUntil = now.Add(CooldownDuration)
			m.failures = 0
			return LoginResult{
				RateLimited:   true,
				RetryAfterSec: int(CooldownDuration / time.Second),
			}, nil
		}
		return LoginResult{
			Invalid:   true,
			Remaining: MaxFailures - m.failures,
		}, nil
	}

	m.failures = 0
	m.cooldownUntil = time.Time{}

	tokBytes := make([]byte, tokenLen)
	if _, err := rand.Read(tokBytes); err != nil {
		return LoginResult{}, fmt.Errorf("generate token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(tokBytes)
	hash := hashToken(token)
	m.sessions[hash] = sessionEntry{
		TokenHash: hash,
		ExpiresAt: now.Add(SessionTTL),
		Epoch:     m.pw.rec.Epoch,
	}
	if err := m.saveSessionsLocked(); err != nil {
		delete(m.sessions, hash)
		return LoginResult{}, err
	}
	return LoginResult{Token: token}, nil
}

// Logout removes token from the session store and persists the pruned store.
func (m *Manager) Logout(token string) error {
	if token == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	_ = m.reloadPasswordLocked()
	delete(m.sessions, hashToken(token))
	return m.saveSessionsLocked()
}

// Valid reports whether token belongs to an existing, unexpired session whose
// epoch matches the current password.json on disk.
func (m *Manager) Valid(token string) bool {
	if token == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	if err := m.reloadPasswordLocked(); err != nil || m.pw == nil {
		return false
	}
	e, ok := m.sessions[hashToken(token)]
	if !ok {
		return false
	}
	if !m.now().Before(e.ExpiresAt) {
		return false
	}
	if e.Epoch != m.pw.rec.Epoch {
		return false
	}
	return true
}

// TokenFromRequest extracts the login token from the __Host-wt cookie, or
// returns "" if absent.
func TokenFromRequest(r *http.Request) string {
	c, err := r.Cookie(CookieName)
	if err != nil {
		return ""
	}
	return c.Value
}

// Cookie builds the Set-Cookie header value for a newly issued login token.
func Cookie(token string) *http.Cookie {
	return &http.Cookie{
		Name:     CookieName,
		Value:    token,
		Path:     "/",
		MaxAge:   int(SessionTTL / time.Second),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	}
}

// ClearCookie builds the Set-Cookie header value that clears the login cookie.
func ClearCookie() *http.Cookie {
	return &http.Cookie{
		Name:     CookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1, // renders Max-Age=0
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	}
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func ceilSeconds(d time.Duration) int {
	s := int(math.Ceil(d.Seconds()))
	if s < 1 {
		return 1
	}
	return s
}

func ensureDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

// WriteFileAtomic ensures dir exists with mode 0700 and atomically writes data
// to path with mode 0600 via a temporary file, fsync, and rename.
func WriteFileAtomic(dir, path string, data []byte) error {
	if err := ensureDir(dir); err != nil {
		return fmt.Errorf("create state dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("rename temp file: %w", err)
	}
	cleanup = false
	return nil
}
