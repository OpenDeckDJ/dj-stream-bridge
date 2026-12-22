//go:build darwin

package main

import (
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
)

var allowedDomains = map[string]struct{}{
	"api.tidal.com":               {},
	"auth.tidal.com":              {},
	"login.tidal.com":             {},
	"resources.tidal.com":         {},
	"listen.tidal.com":            {},
	"offer.tidal.com":             {},
	"cloud.kuvo.com":              {},
	"api.soundcloud.com":          {},
	"api-partners.soundcloud.com": {},
	"secure.soundcloud.com":       {},
}

var (
	uuidPattern        = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	receiptLinePattern = regexp.MustCompile(`^(127\.0\.0\.1|::1) ([a-z0-9.-]+) # dj-music-bridge ([0-9a-f-]+)$`)
	fqdnPattern        = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
)

type HostsConfig struct {
	HostsPath           string
	ReceiptPath         string
	BackupPath          string
	LockPath            string
	NoDNSFlush          bool
	ExtraAllowedDomains []string
}

func isValidExtraDomain(d string) bool {
	if len(d) == 0 || len(d) > 253 || !fqdnPattern.MatchString(d) {
		return false
	}
	if d == "localhost" || strings.HasSuffix(d, ".localhost") || strings.HasSuffix(d, ".local") ||
		strings.HasSuffix(d, ".internal") || strings.HasSuffix(d, ".home.arpa") {
		return false
	}
	return true
}

func normalizeExtraDomains(raw []string) []string {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		d := strings.ToLower(strings.TrimSpace(item))
		if !isValidExtraDomain(d) {
			continue
		}
		if _, dup := seen[d]; !dup {
			seen[d] = struct{}{}
			out = append(out, d)
		}
	}
	sort.Strings(out)
	return out
}

func validateDomains(raw []string, _ []string) ([]string, error) {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		d := strings.ToLower(strings.TrimSpace(item))
		if d == "" {
			continue
		}
		if _, okBuiltin := allowedDomains[d]; !okBuiltin && !isValidExtraDomain(d) {
			return nil, fmt.Errorf("invalid or reserved domain: %s", d)
		}
		if _, dup := seen[d]; !dup {
			seen[d] = struct{}{}
			out = append(out, d)
		}
		if len(out) > 128 {
			return nil, errors.New("too many domains")
		}
	}
	if len(out) == 0 {
		return nil, errors.New("domains must not be empty")
	}
	sort.Strings(out)
	return out, nil
}

func newUUIDv4() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

func withHostsLock(lockPath string, fn func() error) error {
	if lockPath == "" {
		return fn()
	}
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return fn()
}

func writeFileAtomic(target string, data []byte, perm os.FileMode) error {
	resolved := target
	if real, err := filepath.EvalSymlinks(target); err == nil {
		resolved = real
	}
	dir := filepath.Dir(resolved)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".dj-music-bridge-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	success := false
	defer func() {
		if !success {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, resolved); err != nil {
		return err
	}
	success = true
	return nil
}

func flushDNS(cfg HostsConfig) {
	if cfg.NoDNSFlush {
		return
	}
	_ = exec.Command("/usr/bin/dscacheutil", "-flushcache").Run()
	_ = exec.Command("/usr/bin/killall", "-HUP", "mDNSResponder").Run()
}

func splitRawLines(data []byte) [][]byte {
	if len(data) == 0 {
		return nil
	}
	var rows [][]byte
	start := 0
	for i := 0; i < len(data); i++ {
		if data[i] == '\n' {
			rows = append(rows, data[start:i+1])
			start = i + 1
		}
	}
	if start < len(data) {
		rows = append(rows, data[start:])
	}
	return rows
}

func trimLineEnding(row []byte) string {
	n := len(row)
	if n > 0 && row[n-1] == '\n' {
		n--
	}
	if n > 0 && row[n-1] == '\r' {
		n--
	}
	return string(row[:n])
}

func collectPreexistingHosts(content []byte, mark string) map[string]bool {
	out := make(map[string]bool)
	for _, row := range splitRawLines(content) {
		line := trimLineEnding(row)
		if mark != "" && strings.Contains(line, " "+mark) {
			continue
		}
		if idx := strings.IndexByte(line, '#'); idx >= 0 {
			line = line[:idx]
		}
		fields := strings.Fields(line)
		for i := 1; i < len(fields); i++ {
			host := strings.TrimSuffix(strings.ToLower(fields[i]), ".")
			if host != "" {
				out[host] = true
			}
		}
	}
	return out
}

func parseReceipt(data []byte) (session string, lead []byte, entries []string, domains []string, err error) {
	rawLines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	if len(rawLines) == 0 {
		return "", nil, nil, nil, errors.New("empty hosts receipt")
	}
	session = strings.TrimSpace(rawLines[0])
	if !uuidPattern.MatchString(session) {
		return "", nil, nil, nil, errors.New("invalid hosts receipt session")
	}
	seenDomains := make(map[string]struct{})
	for _, raw := range rawLines[1:] {
		if raw == "" {
			continue
		}
		if len(entries) == 0 && len(lead) == 0 {
			if raw == "# lead=crlf" {
				lead = []byte("\r\n")
				continue
			}
			if raw == "# lead=lf" {
				lead = []byte("\n")
				continue
			}
		}
		m := receiptLinePattern.FindStringSubmatch(raw)
		if m == nil || m[3] != session {
			return "", nil, nil, nil, errors.New("invalid hosts receipt entry")
		}
		entries = append(entries, raw)
		seenDomains[m[2]] = struct{}{}
	}
	for d := range seenDomains {
		domains = append(domains, d)
	}
	sort.Strings(domains)
	return session, lead, entries, domains, nil
}

func rollbackHostsLocked(cfg HostsConfig) (int, error) {
	receiptBytes, err := os.ReadFile(cfg.ReceiptPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	_, lead, entries, _, err := parseReceipt(receiptBytes)
	if err != nil {
		return 0, err
	}
	current, err := os.ReadFile(cfg.HostsPath)
	if err != nil {
		return 0, err
	}
	remaining := make(map[string]struct{}, len(entries))
	for _, e := range entries {
		remaining[e] = struct{}{}
	}
	rows := splitRawLines(current)
	keep := make([][]byte, 0, len(rows))
	removed := 0
	lastRemovedIdx := -1
	lastKeptIdx := -1
	for i, row := range rows {
		trimmed := trimLineEnding(row)
		if _, match := remaining[trimmed]; match {
			delete(remaining, trimmed)
			removed++
			lastRemovedIdx = i
		} else {
			keep = append(keep, row)
			lastKeptIdx = i
		}
	}
	if removed > 0 && len(lead) > 0 && len(keep) > 0 && lastKeptIdx < lastRemovedIdx {
		last := keep[len(keep)-1]
		if bytes.HasSuffix(last, lead) {
			keep[len(keep)-1] = last[:len(last)-len(lead)]
		}
	}
	if removed > 0 {
		var buf bytes.Buffer
		for _, row := range keep {
			buf.Write(row)
		}
		if err := writeFileAtomic(cfg.HostsPath, buf.Bytes(), 0o644); err != nil {
			return 0, err
		}
	}
	_ = os.Remove(cfg.ReceiptPath)
	if removed > 0 {
		flushDNS(cfg)
	}
	return removed, nil
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func applyHosts(cfg HostsConfig, rawDomains []string) (string, []string, error) {
	domains, err := validateDomains(rawDomains, cfg.ExtraAllowedDomains)
	if err != nil {
		return "", nil, err
	}
	var session string
	var appliedDomains []string
	err = withHostsLock(cfg.LockPath, func() error {
		// If current receipt already covers the exact domain set and all entries exist in hosts, reuse it.
		if receiptBytes, rErr := os.ReadFile(cfg.ReceiptPath); rErr == nil {
			if curSess, _, curEntries, curDomains, pErr := parseReceipt(receiptBytes); pErr == nil && sameStrings(curDomains, domains) {
				if currentHosts, hErr := os.ReadFile(cfg.HostsPath); hErr == nil {
					allPresent := len(curEntries) > 0
					for _, e := range curEntries {
						if !bytes.Contains(currentHosts, []byte(e)) {
							allPresent = false
							break
						}
					}
					if allPresent {
						session = curSess
						appliedDomains = curDomains
						return nil
					}
				}
			}
			if _, rbErr := rollbackHostsLocked(cfg); rbErr != nil {
				return rbErr
			}
		}

		original, err := os.ReadFile(cfg.HostsPath)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return err
			}
			original = nil
		}
		if cfg.BackupPath != "" {
			if _, statErr := os.Stat(cfg.BackupPath); errors.Is(statErr, os.ErrNotExist) {
				_ = writeFileAtomic(cfg.BackupPath, original, 0o644)
			}
		}

		sess, err := newUUIDv4()
		if err != nil {
			return err
		}
		mark := "# dj-music-bridge " + sess
		preexisting := collectPreexistingHosts(original, mark)

		eol := "\n"
		if bytes.Contains(original, []byte("\r\n")) {
			eol = "\r\n"
		}
		lead := ""
		if len(original) > 0 && original[len(original)-1] != '\n' {
			lead = eol
		}

		var entries []string
		for _, d := range domains {
			if preexisting[d] {
				continue
			}
			appliedDomains = append(appliedDomains, d)
			entries = append(entries,
				"127.0.0.1 "+d+" "+mark,
				"::1 "+d+" "+mark,
			)
		}

		var receiptBuf bytes.Buffer
		receiptBuf.WriteString(sess)
		receiptBuf.WriteByte('\n')
		if lead == "\r\n" {
			receiptBuf.WriteString("# lead=crlf\n")
		} else if lead == "\n" {
			receiptBuf.WriteString("# lead=lf\n")
		}
		for _, line := range entries {
			receiptBuf.WriteString(line)
			receiptBuf.WriteByte('\n')
		}
		if err := writeFileAtomic(cfg.ReceiptPath, receiptBuf.Bytes(), 0o644); err != nil {
			return err
		}

		if len(entries) > 0 {
			var next bytes.Buffer
			next.Write(original)
			next.WriteString(lead)
			for _, line := range entries {
				next.WriteString(line)
				next.WriteString(eol)
			}
			if err := writeFileAtomic(cfg.HostsPath, next.Bytes(), 0o644); err != nil {
				_ = os.Remove(cfg.ReceiptPath)
				return err
			}
		}
		session = sess
		flushDNS(cfg)
		return nil
	})
	return session, appliedDomains, err
}

func rollbackHosts(cfg HostsConfig) (int, error) {
	var removed int
	err := withHostsLock(cfg.LockPath, func() error {
		var rErr error
		removed, rErr = rollbackHostsLocked(cfg)
		return rErr
	})
	return removed, err
}

func readHostsStatus(cfg HostsConfig) (managed bool, session string, domains []string) {
	receiptBytes, err := os.ReadFile(cfg.ReceiptPath)
	if err != nil {
		return false, "", nil
	}
	sess, _, _, doms, err := parseReceipt(receiptBytes)
	if err != nil {
		return false, "", nil
	}
	hostsBytes, err := os.ReadFile(cfg.HostsPath)
	if err != nil {
		return false, "", nil
	}
	if !bytes.Contains(hostsBytes, []byte(sess)) {
		return false, "", nil
	}
	return true, sess, doms
}
