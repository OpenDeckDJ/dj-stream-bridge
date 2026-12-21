//go:build darwin

package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

var ErrPortInUse = errors.New("listen port already in use")

type peerRecord struct {
	id   uint64
	path string
}

type Tunnel struct {
	mu          sync.Mutex
	running     bool
	listenPort  uint16
	targetPort  atomic.Uint32
	v4          net.Listener
	v6          net.Listener
	wg          sync.WaitGroup
	activeConns map[net.Conn]struct{}

	peerMu  sync.RWMutex
	peers   map[uint16]peerRecord
	nextID  atomic.Uint64
	resolve func(clientPort, listenPort uint16) (string, error)
}

func newTunnel() *Tunnel {
	return &Tunnel{
		activeConns: make(map[net.Conn]struct{}),
		peers:       make(map[uint16]peerRecord),
		resolve:     peerExecutable,
	}
}

func isAddrInUse(err error) bool {
	return errors.Is(err, syscall.EADDRINUSE)
}

func (t *Tunnel) Start(listenPort, targetPort uint16) (uint16, error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	if t.running && (listenPort == 0 || listenPort == t.listenPort) {
		t.targetPort.Store(uint32(targetPort))
		return t.listenPort, nil
	}

	if t.running {
		t.stopLocked()
	}

	v4, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", listenPort))
	if err != nil {
		if isAddrInUse(err) {
			return 0, ErrPortInUse
		}
		return 0, err
	}
	boundPort := uint16(v4.Addr().(*net.TCPAddr).Port)

	// Best-effort IPv6 loopback listener on the same port.
	v6, _ := net.Listen("tcp6", fmt.Sprintf("[::1]:%d", boundPort))

	t.v4 = v4
	t.v6 = v6
	t.listenPort = boundPort
	t.targetPort.Store(uint32(targetPort))
	t.running = true

	t.wg.Add(1)
	go t.acceptLoop(v4, boundPort)
	if v6 != nil {
		t.wg.Add(1)
		go t.acceptLoop(v6, boundPort)
	}
	return boundPort, nil
}

func (t *Tunnel) Stop() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.stopLocked()
}

func (t *Tunnel) stopLocked() {
	if !t.running {
		return
	}
	t.running = false
	t.listenPort = 0
	t.targetPort.Store(0)
	if t.v4 != nil {
		_ = t.v4.Close()
		t.v4 = nil
	}
	if t.v6 != nil {
		_ = t.v6.Close()
		t.v6 = nil
	}
	for c := range t.activeConns {
		_ = c.Close()
	}
	t.mu.Unlock()
	t.wg.Wait()
	t.mu.Lock()
	t.activeConns = make(map[net.Conn]struct{})
	t.peerMu.Lock()
	t.peers = make(map[uint16]peerRecord)
	t.peerMu.Unlock()
}

func (t *Tunnel) Status() (running bool, listenPort uint16, targetPort uint16) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.running, t.listenPort, uint16(t.targetPort.Load())
}

func (t *Tunnel) Lookup(localPort uint16) string {
	t.peerMu.RLock()
	rec, ok := t.peers[localPort]
	t.peerMu.RUnlock()
	if !ok {
		return ""
	}
	return rec.path
}

func (t *Tunnel) trackConn(c net.Conn) {
	t.mu.Lock()
	if t.running {
		t.activeConns[c] = struct{}{}
	} else {
		_ = c.Close()
	}
	t.mu.Unlock()
}

func (t *Tunnel) untrackConn(c net.Conn) {
	t.mu.Lock()
	delete(t.activeConns, c)
	t.mu.Unlock()
}

func (t *Tunnel) acceptLoop(ln net.Listener, listenPort uint16) {
	defer t.wg.Done()
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		t.wg.Add(1)
		go t.handleConn(conn, listenPort)
	}
}

func (t *Tunnel) handleConn(clientConn net.Conn, listenPort uint16) {
	defer t.wg.Done()
	t.trackConn(clientConn)
	defer func() {
		t.untrackConn(clientConn)
		_ = clientConn.Close()
	}()

	var clientPath string
	if addr, ok := clientConn.RemoteAddr().(*net.TCPAddr); ok && addr.Port > 0 && t.resolve != nil {
		if p, err := t.resolve(uint16(addr.Port), listenPort); err == nil {
			clientPath = p
		}
	}

	target := uint16(t.targetPort.Load())
	if target == 0 {
		return
	}
	backendConn, err := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.1:%d", target), 3*time.Second)
	if err != nil {
		return
	}
	t.trackConn(backendConn)
	defer func() {
		t.untrackConn(backendConn)
		_ = backendConn.Close()
	}()

	var localPort uint16
	connID := t.nextID.Add(1)
	if addr, ok := backendConn.LocalAddr().(*net.TCPAddr); ok && addr.Port > 0 {
		localPort = uint16(addr.Port)
		t.peerMu.Lock()
		t.peers[localPort] = peerRecord{id: connID, path: clientPath}
		t.peerMu.Unlock()
		defer func(port uint16, id uint64) {
			time.AfterFunc(2*time.Second, func() {
				t.peerMu.Lock()
				if cur, exists := t.peers[port]; exists && cur.id == id {
					delete(t.peers, port)
				}
				t.peerMu.Unlock()
			})
		}(localPort, connID)
	}

	var copyWG sync.WaitGroup
	copyWG.Add(2)
	go func() {
		defer copyWG.Done()
		_, _ = io.Copy(backendConn, clientConn)
		if tc, ok := backendConn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}()
	go func() {
		defer copyWG.Done()
		_, _ = io.Copy(clientConn, backendConn)
		if tc, ok := clientConn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	}()
	copyWG.Wait()
}
