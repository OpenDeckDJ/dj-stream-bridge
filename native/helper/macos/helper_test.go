//go:build darwin

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sendRPC(t *testing.T, sock string, req Request) Response {
	t.Helper()
	conn, err := net.DialTimeout("unix", sock, 2*time.Second)
	if err != nil {
		t.Fatalf("dial unix: %v", err)
	}
	defer conn.Close()
	b, _ := json.Marshal(req)
	b = append(b, '\n')
	if _, err := conn.Write(b); err != nil {
		t.Fatalf("write rpc: %v", err)
	}
	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil {
		t.Fatalf("read rpc: %v", err)
	}
	var resp Response
	if err := json.Unmarshal(line, &resp); err != nil {
		t.Fatalf("unmarshal rpc: %v", err)
	}
	return resp
}

func TestHostsByteExactRollbackAndAllowlist(t *testing.T) {
	dir := t.TempDir()
	hostsFile := filepath.Join(dir, "hosts")
	receiptFile := filepath.Join(dir, "hosts.session")
	backupFile := filepath.Join(dir, "hosts.bak")
	lockFile := filepath.Join(dir, "hosts.lock")
	cfg := HostsConfig{
		HostsPath:   hostsFile,
		ReceiptPath: receiptFile,
		BackupPath:  backupFile,
		LockPath:    lockFile,
		NoDNSFlush:  true,
	}

	// No trailing newline + pre-existing entry for login.tidal.com (must be preserved).
	orig := []byte("127.0.0.1 localhost\n10.0.0.9 login.tidal.com")
	if err := os.WriteFile(hostsFile, orig, 0o644); err != nil {
		t.Fatal(err)
	}

	// Reject invalid and reserved local domains.
	for _, bad := range []string{"localhost", "printer.local", "sub.localhost", "*.example.com", "bad host", "127.0.0.1"} {
		if _, _, err := applyHosts(cfg, []string{bad}); err == nil {
			t.Fatalf("expected invalid/reserved domain %q to fail", bad)
		}
	}

	// Accept arbitrary valid user-confirmed plugin virtual-host FQDNs.
	if doms, err := validateDomains([]string{"API.Vendor.Test", "api.tidal.com"}, nil); err != nil || len(doms) != 2 || doms[1] != "api.vendor.test" {
		t.Fatalf("expected valid plugin virtual-host domain to pass, got %v err=%v", doms, err)
	}

	sess, applied, err := applyHosts(cfg, []string{"api.tidal.com", "login.tidal.com"})
	if err != nil {
		t.Fatalf("applyHosts: %v", err)
	}
	if sess == "" || len(applied) != 1 || applied[0] != "api.tidal.com" {
		t.Fatalf("unexpected apply result: sess=%q applied=%v", sess, applied)
	}

	// Switch domain set: old entries must be rolled back before applying new ones.
	sess2, applied2, err := applyHosts(cfg, []string{"api.soundcloud.com"})
	if err != nil {
		t.Fatalf("second applyHosts: %v", err)
	}
	if sess2 == sess || len(applied2) != 1 || applied2[0] != "api.soundcloud.com" {
		t.Fatalf("unexpected second apply result: sess=%q applied=%v", sess2, applied2)
	}
	mid, _ := os.ReadFile(hostsFile)
	if strings.Contains(string(mid), "api.tidal.com") {
		t.Fatalf("stale api.tidal.com left in hosts:\n%s", string(mid))
	}

	removed, err := rollbackHosts(cfg)
	if err != nil {
		t.Fatalf("rollbackHosts: %v", err)
	}
	if removed != 2 {
		t.Fatalf("expected 2 removed lines, got %d", removed)
	}
	after, _ := os.ReadFile(hostsFile)
	if !bytes.Equal(after, orig) {
		t.Fatalf("hosts not restored byte-for-byte:\nwant=%q\ngot =%q", string(orig), string(after))
	}
	if _, err := os.Stat(receiptFile); !os.IsNotExist(err) {
		t.Fatalf("receipt should be removed after rollback")
	}
}

func TestHelperDialChild(t *testing.T) {
	addr := os.Getenv("HELPER_DIAL_ADDR")
	if addr == "" {
		return
	}
	c, err := net.DialTimeout("tcp4", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("child dial: %v", err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("hello"))
	reply, err := io.ReadAll(c)
	if err != nil || string(reply) != "echo:hello" {
		t.Fatalf("child unexpected reply: %q err=%v", string(reply), err)
	}
}

func TestHelperTunnelLookupAndWatchdog(t *testing.T) {
	dir := t.TempDir()
	sockDir, err := os.MkdirTemp("/tmp", "djb-h-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "h.sock")
	hostsFile := filepath.Join(dir, "hosts")
	_ = os.WriteFile(hostsFile, []byte("127.0.0.1 localhost\n"), 0o644)

	srv, err := newHelperServer(ServerConfig{
		SocketPath:   sock,
		OwnerUID:     os.Getuid(),
		AllowNon443:  true,
		Version:      "test-1",
		WatchdogTick: 80 * time.Millisecond,
		Hosts: HostsConfig{
			HostsPath:   hostsFile,
			ReceiptPath: filepath.Join(dir, "hosts.session"),
			BackupPath:  filepath.Join(dir, "hosts.bak"),
			LockPath:    filepath.Join(dir, "hosts.lock"),
			NoDNSFlush:  true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.ListenAndServe() }()
	defer srv.Close()

	select {
	case <-srv.ready:
	case err := <-serveErr:
		t.Fatalf("ListenAndServe failed early: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatalf("timeout waiting for helper socket")
	}

	ping := sendRPC(t, sock, Request{Op: "ping"})
	if !ping.OK || ping.Protocol != helperProtocolVersion || ping.Running {
		t.Fatalf("unexpected ping: %+v", ping)
	}

	// Start a local echo server owned by current user.
	backend, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer backend.Close()
	backendPort := backend.Addr().(*net.TCPAddr).Port

	peerPathCh := make(chan string, 1)
	go func() {
		conn, err := backend.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 32)
		n, _ := conn.Read(buf)
		remotePort := conn.RemoteAddr().(*net.TCPAddr).Port
		look := sendRPC(t, sock, Request{Op: "lookup", LocalPort: remotePort})
		peerPathCh <- look.Path
		_, _ = conn.Write([]byte("echo:" + string(buf[:n])))
	}()

	started := sendRPC(t, sock, Request{
		Op:         "start",
		Port:       0,
		TargetPort: backendPort,
		Domains:    []string{"api.tidal.com"},
		OwnerPID:   int32(os.Getpid()),
	})
	if !started.OK || !started.Running || started.Port == 0 || !started.HostsManaged {
		t.Fatalf("unexpected start: %+v", started)
	}

	// Connect through the helper tunnel from a separate OS child process so libproc resolves its real executable path.
	child := exec.Command(os.Args[0], "-test.run=^TestHelperDialChild$")
	child.Env = append(os.Environ(), fmt.Sprintf("HELPER_DIAL_ADDR=127.0.0.1:%d", started.Port))
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("child tunnel test failed: %v\n%s", err, string(out))
	}
	peerPath := <-peerPathCh
	if peerPath == "" || !strings.HasSuffix(peerPath, filepath.Base(os.Args[0])) {
		t.Fatalf("expected child executable path from lookup, got %q", peerPath)
	}

	// Verify watchdog cleans up when owner process exits.
	sleeper := exec.Command("/bin/sleep", "30")
	if err := sleeper.Start(); err != nil {
		t.Fatal(err)
	}
	restarted := sendRPC(t, sock, Request{
		Op:         "start",
		Port:       int(started.Port),
		TargetPort: backendPort,
		Domains:    []string{"api.tidal.com"},
		OwnerPID:   int32(sleeper.Process.Pid),
	})
	if !restarted.OK {
		_ = sleeper.Process.Kill()
		t.Fatalf("restart with sleeper pid failed: %+v", restarted)
	}
	_ = sleeper.Process.Kill()
	_ = sleeper.Wait()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		p := sendRPC(t, sock, Request{Op: "ping"})
		if !p.Running && !p.HostsManaged {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("watchdog did not stop tunnel and rollback hosts after owner pid exited")
}
