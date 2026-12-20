package main

import (
	"errors"
	"fmt"
	"syscall"
	"unsafe"
)

var (
	tcpTable  = syscall.NewLazyDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")
	imageName = syscall.NewLazyDLL("kernel32.dll").NewProc("QueryFullProcessImageNameW")
)

func extendedTcpTable(af uint32) ([]byte, error) {
	const tableOwnerPIDConnections = 4
	var size uint32
	var buf []byte
	var ptr uintptr
	for {
		rc, _, _ := tcpTable.Call(ptr, uintptr(unsafe.Pointer(&size)), 0, uintptr(af), tableOwnerPIDConnections, 0)
		if rc == 0 {
			if size == 0 || len(buf) == 0 {
				return nil, nil
			}
			return buf[:size], nil
		}
		if syscall.Errno(rc) != syscall.ERROR_INSUFFICIENT_BUFFER {
			return nil, fmt.Errorf("GetExtendedTcpTable(af=%d): %w", af, syscall.Errno(rc))
		}
		buf = make([]byte, size)
		ptr = uintptr(unsafe.Pointer(&buf[0]))
	}
}

func clientPID(client, listener uint16) (uint32, error) {
	const afInet, afInet6 = 2, 23
	var firstErr error
	if buf, err := extendedTcpTable(afInet); err != nil {
		firstErr = err
	} else if pid, ok := findIPv4LoopbackPID(buf, client, listener); ok {
		return pid, nil
	}
	if buf, err := extendedTcpTable(afInet6); err == nil {
		if pid, ok := findIPv6LoopbackPID(buf, client, listener); ok {
			return pid, nil
		}
	} else if firstErr != nil {
		return 0, firstErr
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
