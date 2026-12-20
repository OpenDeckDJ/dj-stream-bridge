package main

import "encoding/binary"

const (
	tcpStateEstablished = 5
	tcpStateCloseWait   = 8
	tcp4RowSize         = 24
	tcp6RowSize         = 56
	ipv4Loopback        = 0x7f000001
)

func isIPv6Loopback(addr []byte) bool {
	if len(addr) != 16 {
		return false
	}
	// ::1
	allZeroPrefix := true
	for i := 0; i < 15; i++ {
		if addr[i] != 0 {
			allZeroPrefix = false
			break
		}
	}
	if allZeroPrefix && addr[15] == 1 {
		return true
	}
	// ::ffff:127.0.0.1 (IPv4-mapped IPv6 loopback on dual-stack sockets)
	for i := 0; i < 10; i++ {
		if addr[i] != 0 {
			return false
		}
	}
	return addr[10] == 0xff && addr[11] == 0xff &&
		addr[12] == 127 && addr[13] == 0 && addr[14] == 0 && addr[15] == 1
}

// findIPv4LoopbackPID parses a Windows MIB_TCPTABLE_OWNER_PID buffer.
func findIPv4LoopbackPID(buf []byte, client, listener uint16) (uint32, bool) {
	if len(buf) < 4 {
		return 0, false
	}
	count := uint64(binary.LittleEndian.Uint32(buf[:4]))
	for i := uint64(0); i < count; i++ {
		off := 4 + i*tcp4RowSize
		if off+tcp4RowSize > uint64(len(buf)) {
			break
		}
		row := buf[off : off+tcp4RowSize]
		state := binary.LittleEndian.Uint32(row[0:4])
		if state < tcpStateEstablished || state > tcpStateCloseWait {
			continue
		}
		if binary.BigEndian.Uint16(row[8:10]) == client &&
			binary.BigEndian.Uint16(row[16:18]) == listener &&
			binary.BigEndian.Uint32(row[4:8]) == ipv4Loopback &&
			binary.BigEndian.Uint32(row[12:16]) == ipv4Loopback {
			return binary.LittleEndian.Uint32(row[20:24]), true
		}
	}
	return 0, false
}

// findIPv6LoopbackPID parses a Windows MIB_TCP6TABLE_OWNER_PID buffer.
func findIPv6LoopbackPID(buf []byte, client, listener uint16) (uint32, bool) {
	if len(buf) < 4 {
		return 0, false
	}
	count := uint64(binary.LittleEndian.Uint32(buf[:4]))
	for i := uint64(0); i < count; i++ {
		off := 4 + i*tcp6RowSize
		if off+tcp6RowSize > uint64(len(buf)) {
			break
		}
		row := buf[off : off+tcp6RowSize]
		state := binary.LittleEndian.Uint32(row[48:52])
		if state < tcpStateEstablished || state > tcpStateCloseWait {
			continue
		}
		if binary.BigEndian.Uint16(row[20:22]) == client &&
			binary.BigEndian.Uint16(row[44:46]) == listener &&
			isIPv6Loopback(row[0:16]) &&
			isIPv6Loopback(row[24:40]) {
			return binary.LittleEndian.Uint32(row[52:56]), true
		}
	}
	return 0, false
}
