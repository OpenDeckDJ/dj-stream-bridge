//go:build darwin

package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

const (
	helperLabel           = "com.opendeck.dj-music-bridge.helper"
	helperProtocolVersion = 1
	defaultSocketPath     = "/var/run/dj-music-bridge-helper.sock"
	defaultConfigPath     = "/Library/PrivilegedHelperTools/com.opendeck.dj-music-bridge.helper.json"
	defaultHostsPath      = "/etc/hosts"
	defaultReceiptPath    = "/etc/hosts.dj-music-bridge-session"
	defaultBackupPath     = "/etc/hosts.bak-dj-music-bridge"
	defaultLockPath       = "/var/run/dj-music-bridge-hosts.lock"
	maxRequestBytes       = 16 * 1024
)

type HelperConfig struct {
	OwnerUID     uint32   `json:"ownerUid"`
	Version      string   `json:"version"`
	ExtraDomains []string `json:"extraDomains,omitempty"`
}

type ServerConfig struct {
	SocketPath   string
	ConfigPath   string
	Hosts        HostsConfig
	OwnerUID     int
	AllowNon443  bool
	Version      string
	WatchdogTick time.Duration
}

type Request struct {
	Op         string   `json:"op"`
	Port       int      `json:"port,omitempty"`
	TargetPort int      `json:"targetPort,omitempty"`
	Domains    []string `json:"domains,omitempty"`
	OwnerPID   int32    `json:"ownerPid,omitempty"`
	LocalPort  int      `json:"localPort,omitempty"`
}

type Response struct {
	OK           bool     `json:"ok"`
	Code         string   `json:"code,omitempty"`
	Error        string   `json:"error,omitempty"`
	Protocol     int      `json:"protocol,omitempty"`
	Version      string   `json:"version,omitempty"`
	Running      bool     `json:"running,omitempty"`
	Port         uint16   `json:"port,omitempty"`
	TargetPort   uint16   `json:"targetPort,omitempty"`
	Domains      []string `json:"domains,omitempty"`
	ExtraDomains []string `json:"extraDomains,omitempty"`
	HostsManaged bool     `json:"hostsManaged,omitempty"`
	Session      string   `json:"session,omitempty"`
	OwnerPID     int32    `json:"ownerPid,omitempty"`
	Removed      int      `json:"removed,omitempty"`
	Path         string   `json:"path,omitempty"`
}

type HelperServer struct {
	cfg      ServerConfig
	ownerUID uint32
	version  string
	tunnel   *Tunnel

	mu        sync.Mutex
	ownerPID  int32
	domains   []string
	watchStop chan struct{}

	ln        *net.UnixListener
	ready     chan struct{}
	readyOnce sync.Once
	done      chan struct{}
	doneOnce  sync.Once
}

func loadConfigFile(path string) (*HelperConfig, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg HelperConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func newHelperServer(cfg ServerConfig) (*HelperServer, error) {
	var ownerUID uint32
	version := cfg.Version
	if cfg.OwnerUID >= 0 {
		ownerUID = uint32(cfg.OwnerUID)
	} else {
		fileCfg, err := loadConfigFile(cfg.ConfigPath)
		if err != nil {
			return nil, fmt.Errorf("read config %s: %w", cfg.ConfigPath, err)
		}
		if fileCfg.OwnerUID == 0 {
			return nil, errors.New("config ownerUid must be a non-root user id")
		}
		ownerUID = fileCfg.OwnerUID
		if version == "" {
			version = fileCfg.Version
		}
		if len(fileCfg.ExtraDomains) > 0 {
			cfg.Hosts.ExtraAllowedDomains = normalizeExtraDomains(append(cfg.Hosts.ExtraAllowedDomains, fileCfg.ExtraDomains...))
		}
	}
	cfg.Hosts.ExtraAllowedDomains = normalizeExtraDomains(cfg.Hosts.ExtraAllowedDomains)
	if version == "" {
		version = "1.0.0"
	}
	if cfg.WatchdogTick <= 0 {
		cfg.WatchdogTick = time.Second
	}
	// Never allow arbitrary non-443 ports when managing the real /etc/hosts as root.
	if os.Geteuid() == 0 && cfg.Hosts.HostsPath == defaultHostsPath {
		cfg.AllowNon443 = false
	}
	return &HelperServer{
		cfg:      cfg,
		ownerUID: ownerUID,
		version:  version,
		tunnel:   newTunnel(),
		ready:    make(chan struct{}),
		done:     make(chan struct{}),
	}, nil
}

func (s *HelperServer) ListenAndServe() error {
	defer s.doneOnce.Do(func() { close(s.done) })
	if len(s.cfg.SocketPath) >= 100 {
		return fmt.Errorf("socket path too long (%d bytes, max 99): %s", len(s.cfg.SocketPath), s.cfg.SocketPath)
	}
	if err := os.MkdirAll(filepath.Dir(s.cfg.SocketPath), 0o755); err != nil {
		return err
	}
	_ = os.Remove(s.cfg.SocketPath)
	addr, err := net.ResolveUnixAddr("unix", s.cfg.SocketPath)
	if err != nil {
		return err
	}
	ln, err := net.ListenUnix("unix", addr)
	if err != nil {
		return err
	}
	if os.Geteuid() == 0 && s.ownerUID > 0 {
		if err := os.Chown(s.cfg.SocketPath, int(s.ownerUID), 0); err != nil {
			_ = ln.Close()
			return err
		}
	}
	if err := os.Chmod(s.cfg.SocketPath, 0o600); err != nil {
		_ = ln.Close()
		return err
	}
	s.mu.Lock()
	s.ln = ln
	s.mu.Unlock()
	s.readyOnce.Do(func() { close(s.ready) })
	defer func() {
		s.stopAll()
		_ = ln.Close()
		_ = os.Remove(s.cfg.SocketPath)
	}()

	for {
		conn, err := ln.AcceptUnix()
		if err != nil {
			return nil
		}
		go s.handleClient(conn)
	}
}

func (s *HelperServer) Close() {
	s.mu.Lock()
	ln := s.ln
	s.mu.Unlock()
	if ln != nil {
		_ = ln.Close()
	}
	<-s.done
}

func (s *HelperServer) stopAll() {
	s.mu.Lock()
	s.stopWatchdogLocked()
	s.ownerPID = 0
	s.domains = nil
	s.tunnel.Stop()
	_, _ = rollbackHosts(s.cfg.Hosts)
	s.mu.Unlock()
}

func (s *HelperServer) stopWatchdogLocked() {
	if s.watchStop != nil {
		close(s.watchStop)
		s.watchStop = nil
	}
}

func (s *HelperServer) startWatchdogLocked(pid int32) {
	s.stopWatchdogLocked()
	if pid <= 1 {
		return
	}
	stopCh := make(chan struct{})
	s.watchStop = stopCh
	tick := s.cfg.WatchdogTick
	go func(target int32, ch chan struct{}) {
		ticker := time.NewTicker(tick)
		defer ticker.Stop()
		for {
			select {
			case <-ch:
				return
			case <-ticker.C:
				if err := syscall.Kill(int(target), 0); errors.Is(err, syscall.ESRCH) {
					log.Printf("[%s] owner pid %d exited; cleaning up tunnel and hosts", helperLabel, target)
					s.mu.Lock()
					if s.ownerPID == target {
						s.stopWatchdogLocked()
						s.ownerPID = 0
						s.domains = nil
						s.tunnel.Stop()
						_, _ = rollbackHosts(s.cfg.Hosts)
					}
					s.mu.Unlock()
					return
				}
			}
		}
	}(pid, stopCh)
}

func (s *HelperServer) handleClient(conn *net.UnixConn) {
	defer conn.Close()
	uid, peerPID, err := unixPeerCreds(conn)
	if err != nil {
		_ = writeJSONLine(conn, Response{OK: false, Code: "AUTH_FAILED", Error: "无法验证调用方身份"})
		return
	}
	if uid != s.ownerUID && uid != 0 {
		_ = writeJSONLine(conn, Response{OK: false, Code: "FORBIDDEN", Error: "仅允许安装此助手的用户访问"})
		return
	}

	reader := bufio.NewReaderSize(conn, maxRequestBytes)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Minute))
		line, err := reader.ReadBytes('\n')
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				return
			}
			if len(line) == 0 {
				return
			}
		}
		if len(line) > maxRequestBytes {
			_ = writeJSONLine(conn, Response{OK: false, Code: "BAD_REQUEST", Error: "请求体积过大"})
			return
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			_ = writeJSONLine(conn, Response{OK: false, Code: "BAD_JSON", Error: "请求格式无效"})
			continue
		}
		resp := s.dispatch(req, peerPID)
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if err := writeJSONLine(conn, resp); err != nil {
			return
		}
	}
}

func writeJSONLine(w io.Writer, resp Response) error {
	b, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	_, err = w.Write(b)
	return err
}

func (s *HelperServer) dispatch(req Request, peerPID int32) Response {
	switch req.Op {
	case "ping":
		return s.handlePing()
	case "lookup":
		if req.LocalPort <= 0 || req.LocalPort > 65535 {
			return Response{OK: false, Code: "BAD_REQUEST", Error: "端口无效"}
		}
		return Response{OK: true, Path: s.tunnel.Lookup(uint16(req.LocalPort))}
	case "start":
		return s.handleStart(req, peerPID)
	case "stop":
		return s.handleStop()
	case "hosts_off":
		return s.handleHostsOff()
	default:
		return Response{OK: false, Code: "UNKNOWN_OP", Error: "不支持的操作"}
	}
}

func (s *HelperServer) handlePing() Response {
	running, port, targetPort := s.tunnel.Status()
	managed, session, hostsDomains := readHostsStatus(s.cfg.Hosts)
	s.mu.Lock()
	ownerPID := s.ownerPID
	domains := append([]string(nil), s.domains...)
	s.mu.Unlock()
	if len(domains) == 0 && len(hostsDomains) > 0 {
		domains = hostsDomains
	}
	return Response{
		OK:           true,
		Protocol:     helperProtocolVersion,
		Version:      s.version,
		Running:      running,
		Port:         port,
		TargetPort:   targetPort,
		Domains:      domains,
		ExtraDomains: append([]string(nil), s.cfg.Hosts.ExtraAllowedDomains...),
		HostsManaged: managed,
		Session:      session,
		OwnerPID:     ownerPID,
	}
}

func (s *HelperServer) handleStart(req Request, peerPID int32) Response {
	listenPort := req.Port
	if listenPort == 0 && !s.cfg.AllowNon443 {
		listenPort = 443
	}
	if !s.cfg.AllowNon443 && listenPort != 443 {
		return Response{OK: false, Code: "FORBIDDEN_PORT", Error: "仅允许监听 443 端口"}
	}
	if listenPort < 0 || listenPort > 65535 {
		return Response{OK: false, Code: "BAD_REQUEST", Error: "监听端口无效"}
	}
	if req.TargetPort < 1024 || req.TargetPort > 65535 {
		return Response{OK: false, Code: "BAD_REQUEST", Error: "目标端口无效"}
	}
	domains, err := validateDomains(req.Domains, s.cfg.Hosts.ExtraAllowedDomains)
	if err != nil {
		return Response{OK: false, Code: "DOMAIN_SCOPE", Error: err.Error()}
	}
	ownerPID := req.OwnerPID
	if ownerPID <= 0 {
		ownerPID = peerPID
	}
	if ownerPID > 1 && !pidBelongsToUID(ownerPID, s.ownerUID) {
		return Response{OK: false, Code: "FORBIDDEN", Error: "目标进程不属于当前用户"}
	}
	if !listenerOwnedByUID(uint16(req.TargetPort), s.ownerUID, ownerPID) {
		return Response{OK: false, Code: "FORBIDDEN_TARGET", Error: "目标本地端口未由当前用户监听"}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	wasRunning, _, _ := s.tunnel.Status()
	boundPort, err := s.tunnel.Start(uint16(listenPort), uint16(req.TargetPort))
	if err != nil {
		if errors.Is(err, ErrPortInUse) {
			return Response{OK: false, Code: "PORT_IN_USE", Error: fmt.Sprintf("端口 %d 已被其他程序占用，请先关闭占用程序", listenPort)}
		}
		return Response{OK: false, Code: "TUNNEL_FAILED", Error: err.Error()}
	}

	session, applied, err := applyHosts(s.cfg.Hosts, domains)
	if err != nil {
		if !wasRunning {
			s.tunnel.Stop()
		}
		return Response{OK: false, Code: "HOSTS_FAILED", Error: err.Error()}
	}

	s.ownerPID = ownerPID
	s.domains = applied
	s.startWatchdogLocked(ownerPID)

	return Response{
		OK:           true,
		Protocol:     helperProtocolVersion,
		Version:      s.version,
		Running:      true,
		Port:         boundPort,
		TargetPort:   uint16(req.TargetPort),
		Domains:      applied,
		HostsManaged: true,
		Session:      session,
		OwnerPID:     ownerPID,
	}
}

func (s *HelperServer) handleStop() Response {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopWatchdogLocked()
	s.ownerPID = 0
	s.domains = nil
	s.tunnel.Stop()
	removed, err := rollbackHosts(s.cfg.Hosts)
	if err != nil {
		return Response{OK: false, Code: "HOSTS_ROLLBACK_FAILED", Error: err.Error()}
	}
	return Response{
		OK:           true,
		Protocol:     helperProtocolVersion,
		Version:      s.version,
		Running:      false,
		HostsManaged: false,
		Removed:      removed,
	}
}

func (s *HelperServer) handleHostsOff() Response {
	s.mu.Lock()
	defer s.mu.Unlock()
	if running, _, _ := s.tunnel.Status(); running {
		s.stopWatchdogLocked()
		s.ownerPID = 0
		s.domains = nil
		s.tunnel.Stop()
	}
	removed, err := rollbackHosts(s.cfg.Hosts)
	if err != nil {
		return Response{OK: false, Code: "HOSTS_ROLLBACK_FAILED", Error: err.Error()}
	}
	return Response{OK: true, HostsManaged: false, Removed: removed}
}

func main() {
	var cfg ServerConfig
	flag.StringVar(&cfg.SocketPath, "socket", defaultSocketPath, "unix socket path")
	flag.StringVar(&cfg.ConfigPath, "config", defaultConfigPath, "helper config json path")
	flag.StringVar(&cfg.Hosts.HostsPath, "hosts-file", defaultHostsPath, "hosts file path")
	flag.StringVar(&cfg.Hosts.ReceiptPath, "receipt-file", defaultReceiptPath, "hosts receipt path")
	flag.StringVar(&cfg.Hosts.BackupPath, "backup-file", defaultBackupPath, "hosts backup path")
	flag.StringVar(&cfg.Hosts.LockPath, "lock-file", defaultLockPath, "hosts lock path")
	flag.IntVar(&cfg.OwnerUID, "owner-uid", -1, "override owner uid (test mode)")
	flag.BoolVar(&cfg.Hosts.NoDNSFlush, "no-dns-flush", false, "skip macOS DNS cache flush (test mode)")
	flag.BoolVar(&cfg.AllowNon443, "allow-non443", false, "allow non-443 listen port (test mode)")
	flag.StringVar(&cfg.Version, "version", "", "helper version label")
	flag.Parse()

	srv, err := newHelperServer(cfg)
	if err != nil {
		log.Fatalf("[%s] init failed: %v", helperLabel, err)
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		srv.Close()
	}()

	if err := srv.ListenAndServe(); err != nil {
		log.Fatalf("[%s] serve failed: %v", helperLabel, err)
	}
}
