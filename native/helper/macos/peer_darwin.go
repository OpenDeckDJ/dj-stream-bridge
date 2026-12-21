//go:build darwin

package main

/*
#include <arpa/inet.h>
#include <errno.h>
#include <libproc.h>
#include <netinet/in.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static struct proc_fdinfo *g_fds = NULL;
static int g_fds_cap = 0;
static pid_t *g_pids = NULL;
static int g_pids_cap = 0;

static int get_unix_peer_creds(int fd, uid_t *uid_out, pid_t *pid_out) {
	gid_t gid = 0;
	if (getpeereid(fd, uid_out, &gid) != 0) {
		return -1;
	}
	pid_t pid = 0;
	socklen_t len = (socklen_t)sizeof(pid);
	if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) == 0) {
		*pid_out = pid;
	} else {
		*pid_out = 0;
	}
	return 0;
}

static int pid_uid(pid_t pid, uid_t *uid_out) {
	struct proc_bsdinfo info;
	int got = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info));
	if (got != (int)sizeof(info)) return -1;
	*uid_out = info.pbi_uid;
	return 0;
}

static int pid_owns_tcp_tuple(pid_t pid, uint16_t client_port, uint16_t listener_port) {
	int need = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
	if (need <= 0) return 0;
	int cap = need / (int)sizeof(struct proc_fdinfo) + 16;
	if (cap > g_fds_cap) {
		struct proc_fdinfo *next = (struct proc_fdinfo *)realloc(g_fds, (size_t)cap * sizeof(struct proc_fdinfo));
		if (!next) return 0;
		g_fds = next;
		g_fds_cap = cap;
	}
	int got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, g_fds, g_fds_cap * (int)sizeof(struct proc_fdinfo));
	if (got <= 0) return 0;
	int count = got / (int)sizeof(struct proc_fdinfo);
	uint32_t loopback = htonl(INADDR_LOOPBACK);
	for (int i = 0; i < count; i++) {
		if (g_fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
		struct socket_fdinfo si;
		int sz = proc_pidfdinfo(pid, g_fds[i].proc_fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si));
		if (sz != (int)sizeof(si)) continue;
		if (si.psi.soi_kind != SOCKINFO_TCP) continue;
		struct in_sockinfo *ini = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
		int is_v4_loop = (si.psi.soi_family == AF_INET || (ini->insi_vflag & INI_IPV4))
			&& ini->insi_laddr.ina_46.i46a_addr4.s_addr == loopback
			&& ini->insi_faddr.ina_46.i46a_addr4.s_addr == loopback;
		int is_v6_loop = (si.psi.soi_family == AF_INET6 && (ini->insi_vflag & INI_IPV6))
			&& IN6_IS_ADDR_LOOPBACK(&ini->insi_laddr.ina_6)
			&& IN6_IS_ADDR_LOOPBACK(&ini->insi_faddr.ina_6);
		if (!is_v4_loop && !is_v6_loop) continue;
		if (ntohs((uint16_t)ini->insi_lport) == client_port && ntohs((uint16_t)ini->insi_fport) == listener_port) {
			return 1;
		}
	}
	return 0;
}

static int pid_owns_loopback_listener(pid_t pid, uint16_t listen_port) {
	int need = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
	if (need <= 0) return 0;
	int cap = need / (int)sizeof(struct proc_fdinfo) + 16;
	if (cap > g_fds_cap) {
		struct proc_fdinfo *next = (struct proc_fdinfo *)realloc(g_fds, (size_t)cap * sizeof(struct proc_fdinfo));
		if (!next) return 0;
		g_fds = next;
		g_fds_cap = cap;
	}
	int got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, g_fds, g_fds_cap * (int)sizeof(struct proc_fdinfo));
	if (got <= 0) return 0;
	int count = got / (int)sizeof(struct proc_fdinfo);
	uint32_t loopback = htonl(INADDR_LOOPBACK);
	for (int i = 0; i < count; i++) {
		if (g_fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
		struct socket_fdinfo si;
		int sz = proc_pidfdinfo(pid, g_fds[i].proc_fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si));
		if (sz != (int)sizeof(si)) continue;
		if (si.psi.soi_kind != SOCKINFO_TCP) continue;
		if (si.psi.soi_proto.pri_tcp.tcpsi_state != TSI_S_LISTEN) continue;
		struct in_sockinfo *ini = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
		int is_v4_loop = (si.psi.soi_family == AF_INET || (ini->insi_vflag & INI_IPV4))
			&& ini->insi_laddr.ina_46.i46a_addr4.s_addr == loopback;
		if (!is_v4_loop) continue;
		if (ntohs((uint16_t)ini->insi_lport) == listen_port) {
			return 1;
		}
	}
	return 0;
}

static int find_peer_pid(uint16_t client_port, uint16_t listener_port, const int *hints, int hint_count) {
	pid_t self = getpid();
	for (int i = 0; i < hint_count; i++) {
		pid_t pid = (pid_t)hints[i];
		if (pid > 0 && pid != self && pid_owns_tcp_tuple(pid, client_port, listener_port)) {
			return (int)pid;
		}
	}
	int bytes = proc_listallpids(NULL, 0);
	if (bytes <= 0) return -1;
	int cap = bytes + 64;
	if (cap > g_pids_cap) {
		pid_t *next = (pid_t *)realloc(g_pids, (size_t)cap * sizeof(pid_t));
		if (!next) return -1;
		g_pids = next;
		g_pids_cap = cap;
	}
	int count = proc_listallpids(g_pids, g_pids_cap * (int)sizeof(pid_t));
	if (count <= 0) return -1;
	for (int i = 0; i < count; i++) {
		pid_t pid = g_pids[i];
		if (pid <= 0 || pid == self) continue;
		int seen = 0;
		for (int j = 0; j < hint_count; j++) {
			if (hints[j] == (int)pid) { seen = 1; break; }
		}
		if (seen) continue;
		if (pid_owns_tcp_tuple(pid, client_port, listener_port)) {
			return (int)pid;
		}
	}
	return -1;
}

static int verify_listener_uid(uint16_t listen_port, uid_t expected_uid, pid_t hint_pid) {
	if (hint_pid > 1) {
		uid_t u = 0;
		if (pid_uid(hint_pid, &u) == 0 && (u == expected_uid || u == 0) && pid_owns_loopback_listener(hint_pid, listen_port)) {
			return 1;
		}
	}
	int bytes = proc_listallpids(NULL, 0);
	if (bytes <= 0) return 0;
	int cap = bytes + 64;
	if (cap > g_pids_cap) {
		pid_t *next = (pid_t *)realloc(g_pids, (size_t)cap * sizeof(pid_t));
		if (!next) return 0;
		g_pids = next;
		g_pids_cap = cap;
	}
	int count = proc_listallpids(g_pids, g_pids_cap * (int)sizeof(pid_t));
	if (count <= 0) return 0;
	for (int i = 0; i < count; i++) {
		pid_t pid = g_pids[i];
		if (pid <= 1) continue;
		uid_t u = 0;
		if (pid_uid(pid, &u) != 0) continue;
		if (u != expected_uid && u != 0) continue;
		if (pid_owns_loopback_listener(pid, listen_port)) {
			return 1;
		}
	}
	return 0;
}
*/
import "C"

import (
	"errors"
	"fmt"
	"net"
	"sync"
	"unsafe"
)

var (
	procMu     sync.Mutex
	recentPIDs [8]C.int
	recentLen  int
)

func rememberPID(pid C.int) {
	pos := -1
	for i := 0; i < recentLen; i++ {
		if recentPIDs[i] == pid {
			pos = i
			break
		}
	}
	if pos == 0 {
		return
	}
	if pos == -1 {
		if recentLen < len(recentPIDs) {
			pos = recentLen
			recentLen++
		} else {
			pos = len(recentPIDs) - 1
		}
	}
	for i := pos; i > 0; i-- {
		recentPIDs[i] = recentPIDs[i-1]
	}
	recentPIDs[0] = pid
}

func unixPeerCreds(conn *net.UnixConn) (uint32, int32, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, 0, err
	}
	var (
		uid   C.uid_t
		pid   C.pid_t
		rc    C.int = -1
		ctrlE error
	)
	if err := raw.Control(func(fd uintptr) {
		rc = C.get_unix_peer_creds(C.int(fd), &uid, &pid)
	}); err != nil {
		ctrlE = err
	}
	if ctrlE != nil {
		return 0, 0, ctrlE
	}
	if rc != 0 {
		return 0, 0, errors.New("unable to verify peer credentials")
	}
	return uint32(uid), int32(pid), nil
}

func peerExecutable(clientPort, listenPort uint16) (string, error) {
	procMu.Lock()
	defer procMu.Unlock()

	var hintsPtr *C.int
	if recentLen > 0 {
		hintsPtr = &recentPIDs[0]
	}
	pid := C.find_peer_pid(C.uint16_t(clientPort), C.uint16_t(listenPort), hintsPtr, C.int(recentLen))
	if pid <= 0 {
		return "", errors.New("client socket owner unavailable")
	}
	var image [C.PROC_PIDPATHINFO_MAXSIZE]C.char
	if n, err := C.proc_pidpath(pid, unsafe.Pointer(&image[0]), C.uint32_t(len(image))); n <= 0 {
		return "", fmt.Errorf("proc_pidpath: %w", err)
	}
	rememberPID(pid)
	return C.GoString(&image[0]), nil
}

func pidBelongsToUID(pid int32, expectedUID uint32) bool {
	if pid <= 1 {
		return false
	}
	var u C.uid_t
	if C.pid_uid(C.pid_t(pid), &u) != 0 {
		return false
	}
	return uint32(u) == expectedUID || uint32(u) == 0
}

func listenerOwnedByUID(listenPort uint16, expectedUID uint32, hintPID int32) bool {
	procMu.Lock()
	defer procMu.Unlock()
	return C.verify_listener_uid(C.uint16_t(listenPort), C.uid_t(expectedUID), C.pid_t(hintPID)) != 0
}
