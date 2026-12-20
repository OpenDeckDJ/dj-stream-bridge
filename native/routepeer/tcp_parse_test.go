package main

import (
	"encoding/binary"
	"testing"
)

func makeTCP4Table(rows ...[]byte) []byte {
	buf := make([]byte, 4+len(rows)*tcp4RowSize)
	binary.LittleEndian.PutUint32(buf[:4], uint32(len(rows)))
	for i, row := range rows {
		copy(buf[4+i*tcp4RowSize:], row)
	}
	return buf
}

func makeTCP4Row(state, localAddr, remoteAddr uint32, localPort, remotePort uint16, pid uint32) []byte {
	row := make([]byte, tcp4RowSize)
	binary.LittleEndian.PutUint32(row[0:4], state)
	binary.BigEndian.PutUint32(row[4:8], localAddr)
	binary.BigEndian.PutUint16(row[8:10], localPort)
	binary.BigEndian.PutUint32(row[12:16], remoteAddr)
	binary.BigEndian.PutUint16(row[16:18], remotePort)
	binary.LittleEndian.PutUint32(row[20:24], pid)
	return row
}

func makeTCP6Table(rows ...[]byte) []byte {
	buf := make([]byte, 4+len(rows)*tcp6RowSize)
	binary.LittleEndian.PutUint32(buf[:4], uint32(len(rows)))
	for i, row := range rows {
		copy(buf[4+i*tcp6RowSize:], row)
	}
	return buf
}

func makeTCP6Row(localAddr, remoteAddr [16]byte, localPort, remotePort uint16, state, pid uint32) []byte {
	row := make([]byte, tcp6RowSize)
	copy(row[0:16], localAddr[:])
	binary.BigEndian.PutUint16(row[20:22], localPort)
	copy(row[24:40], remoteAddr[:])
	binary.BigEndian.PutUint16(row[44:46], remotePort)
	binary.LittleEndian.PutUint32(row[48:52], state)
	binary.LittleEndian.PutUint32(row[52:56], pid)
	return row
}

func TestFindIPv4LoopbackPID(t *testing.T) {
	table := makeTCP4Table(
		makeTCP4Row(2, ipv4Loopback, ipv4Loopback, 50001, 443, 111), // LISTEN ignored
		makeTCP4Row(5, 0x0a000001, ipv4Loopback, 50001, 443, 222),   // non-loopback ignored
		makeTCP4Row(5, ipv4Loopback, ipv4Loopback, 50001, 443, 4321),
	)
	pid, ok := findIPv4LoopbackPID(table, 50001, 443)
	if !ok || pid != 4321 {
		t.Fatalf("expected pid=4321, ok=true; got pid=%d, ok=%v", pid, ok)
	}
	if _, ok := findIPv4LoopbackPID(table, 50002, 443); ok {
		t.Fatalf("unexpected match for non-existent port")
	}
}

func TestFindIPv6LoopbackPID(t *testing.T) {
	var v6Loop [16]byte
	v6Loop[15] = 1
	var v6Other [16]byte
	v6Other[0] = 0xfe
	v6Other[1] = 0x80
	var v4Mapped [16]byte
	v4Mapped[10] = 0xff
	v4Mapped[11] = 0xff
	v4Mapped[12] = 127
	v4Mapped[15] = 1

	table := makeTCP6Table(
		makeTCP6Row(v6Loop, v6Loop, 51234, 443, 2, 100),     // LISTEN ignored
		makeTCP6Row(v6Other, v6Loop, 51234, 443, 5, 101),    // non-loopback ignored
		makeTCP6Row(v6Loop, v6Loop, 51234, 443, 5, 8765),    // ::1 -> ::1
		makeTCP6Row(v4Mapped, v4Mapped, 51235, 443, 8, 9999), // ::ffff:127.0.0.1 CLOSE_WAIT
	)
	pid, ok := findIPv6LoopbackPID(table, 51234, 443)
	if !ok || pid != 8765 {
		t.Fatalf("expected IPv6 ::1 pid=8765, ok=true; got pid=%d, ok=%v", pid, ok)
	}
	pid, ok = findIPv6LoopbackPID(table, 51235, 443)
	if !ok || pid != 9999 {
		t.Fatalf("expected IPv4-mapped IPv6 pid=9999, ok=true; got pid=%d, ok=%v", pid, ok)
	}
	// Truncated buffer should safely return false without panicking.
	if _, ok := findIPv6LoopbackPID([]byte{5, 0, 0, 0, 1, 2, 3}, 51234, 443); ok {
		t.Fatalf("expected truncated buffer to fail cleanly")
	}
}
