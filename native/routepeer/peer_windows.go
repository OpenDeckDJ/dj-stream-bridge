package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"syscall"
	"unsafe"
)

var (
	tcpTable  = syscall.NewLazyDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")
	imageName = syscall.NewLazyDLL("kernel32.dll").NewProc("QueryFullProcessImageNameW")
)

// MIB_TCPTABLE_OWNER_PID contains a DWORD count followed by six-DWORD IPv4 rows.
// Addresses and the first two bytes of each port are in network byte order.
func clientPID(client, listener uint16) (uint32, error) {
	const afInet, tableOwnerPIDConnections, rowSize = 2, 4, 24
	const loopback = 0x7f000001
	var size uint32
	var buf []byte
	var ptr uintptr
	for {
		rc, _, _ := tcpTable.Call(ptr, uintptr(unsafe.Pointer(&size)), 0, afInet, tableOwnerPIDConnections, 0)
		if rc == 0 {
			break
		}
		if syscall.Errno(rc) != syscall.ERROR_INSUFFICIENT_BUFFER {
			return 0, fmt.Errorf("GetExtendedTcpTable: %w", syscall.Errno(rc))
		}
		buf = make([]byte, size)
		ptr = uintptr(unsafe.Pointer(&buf[0]))
	}
	count := binary.LittleEndian.Uint32(buf)
	for i := uint32(0); i < count; i++ {
		row := buf[4+i*rowSize:]
		const established, closeWait = 5, 8
		state := binary.LittleEndian.Uint32(row)
		if state < established || state > closeWait {
			continue
		}
		if binary.BigEndian.Uint16(row[8:]) == client && binary.BigEndian.Uint16(row[16:]) == listener &&
			binary.BigEndian.Uint32(row[4:]) == loopback && binary.BigEndian.Uint32(row[12:]) == loopback {
			return binary.LittleEndian.Uint32(row[20:]), nil
		}
	}
	return 0, errors.New("client socket owner unavailable")
}

func peerExecutable(client, listener uint16) (string, error) {
	pid, err := clientPID(client, listener)
	if err != nil {
		return "", err
	}
	const queryLimitedInformation = 0x1000
	handle, err := syscall.OpenProcess(queryLimitedInformation, false, pid)
	if err != nil {
		return "", fmt.Errorf("OpenProcess: %w", err)
	}
	defer syscall.CloseHandle(handle)
	buf := make([]uint16, 32768)
	size := uint32(len(buf))
	ok, _, err := imageName.Call(uintptr(handle), 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return "", fmt.Errorf("QueryFullProcessImageNameW: %w", err)
	}
	return syscall.UTF16ToString(buf[:size]), nil
}
