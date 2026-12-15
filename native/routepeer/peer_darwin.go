package main

/*
#include <arpa/inet.h>
#include <libproc.h>
#include <netinet/in.h>
#include <stdlib.h>
#include <sys/proc_info.h>
#include <unistd.h>

static struct proc_fdinfo *g_fds = NULL;
static int g_fds_cap = 0;
static pid_t *g_pids = NULL;
static int g_pids_cap = 0;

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
*/
import "C"

import (
	"errors"
	"fmt"
	"sync"
	"unsafe"
)

var (
	darwinMu   sync.Mutex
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

func peerExecutable(client, listener uint16) (string, error) {
	darwinMu.Lock()
	defer darwinMu.Unlock()

	var hintsPtr *C.int
	if recentLen > 0 {
		hintsPtr = &recentPIDs[0]
	}
	pid := C.find_peer_pid(C.uint16_t(client), C.uint16_t(listener), hintsPtr, C.int(recentLen))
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
