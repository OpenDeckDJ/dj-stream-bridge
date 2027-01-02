'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const test = require('node:test');

function captureRealTlsClientHello(servername) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      const chunks = [];
      const timer = setTimeout(() => {
        sock.destroy();
        srv.close(() => resolve(Buffer.concat(chunks)));
      }, 60);
      sock.on('data', (c) => {
        chunks.push(c);
        clearTimeout(timer);
        sock.destroy();
        srv.close(() => resolve(Buffer.concat(chunks)));
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const client = tls.connect({
        host: '127.0.0.1',
        port: srv.address().port,
        servername,
      });
      client.on('error', () => {});
    });
    srv.on('error', reject);
  });
}

test('Swift BridgePolicy, TlsSniParser, HttpConnectParser & Socks5Parser pass process isolation & proxy coexistence invariants', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const helloBuf = await captureRealTlsClientHello('api.tidal.com');
  assert.ok(helloBuf.length > 60 && helloBuf[0] === 0x16);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'djb-swift-policy-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));

  const policySrc = path.resolve(__dirname, '../../native/macos-netext/Shared/BridgePolicy.swift');
  const mainSrc = path.join(tmpDir, 'main.swift');
  const binOut = path.join(tmpDir, 'policy_test');

  fs.writeFileSync(mainSrc, `
import Foundation

func expect(_ cond: @autoclosure () -> Bool, _ msg: String) {
    if !cond() {
        fputs("FAIL: \\(msg)\\n", stderr)
        exit(1)
    }
}

let policy = BridgePolicy(
    schemaVersion: 2,
    revision: 1,
    enabled: true,
    entryPort: 18443,
    handshakeToken: "tok_secret",
    clients: [
        ClientRule(
            client: "serato",
            signingIdentifiers: ["com.serato.seratodj"],
            executablePaths: ["/Applications/Serato DJ Pro.app/"],
            interceptDomains: ["api.tidal.com", "api.soundcloud.com"]
        ),
        ClientRule(
            client: "rekordbox",
            signingIdentifiers: ["com.pioneerdj.rekordboxdj"],
            executablePaths: ["/Applications/rekordbox 7/rekordbox.app/"],
            interceptDomains: ["api.tidal.com", "cloud.kuvo.com"]
        )
    ],
    oauthBrowserDomains: ["login.tidal.com", "secure.soundcloud.com"]
)

// 1. Serato embedded QtWebEngineProcess matches serato, but OBS QtWebEngineProcess is ignored!
expect(policy.matchClient(
    signingIdentifier: "org.qt-project.Qt.QtWebEngineProcess",
    executablePath: "/Applications/Serato DJ Pro.app/Contents/qt/Helpers/QtWebEngineProcess.app/Contents/MacOS/QtWebEngineProcess"
)?.client == "serato", "Serato QtWebEngineProcess must match serato")

expect(policy.matchClient(
    signingIdentifier: "org.qt-project.Qt.QtWebEngineProcess",
    executablePath: "/Applications/OBS.app/Contents/Frameworks/QtWebEngineProcess.app/Contents/MacOS/QtWebEngineProcess"
) == nil, "Other Qt apps must NOT match serato")

// 2. rekordbox matches rekordbox, while rekordboxAgent inside rekordbox.app is strictly excluded!
expect(policy.matchClient(
    signingIdentifier: "com.pioneerdj.rekordboxdj",
    executablePath: "/Applications/rekordbox 7/rekordbox.app/Contents/MacOS/rekordbox"
)?.client == "rekordbox", "rekordbox main binary must match rekordbox")

expect(policy.matchClient(
    signingIdentifier: "com.electron.rekordboxagent",
    executablePath: "/Applications/rekordbox 7/rekordbox.app/Contents/MacOS/rekordboxAgent.app/Contents/MacOS/rekordboxAgent"
) == nil, "rekordboxAgent must be excluded even inside rekordbox.app")

// 3. Proxy / VPN cores (Clash, Mihomo, Sing-box, Xray, Surge, Stash) and our own host are strictly excluded!
for proc in [
    ("com.metacubex.ClashX", "/Applications/Clash Verge.app/Contents/MacOS/clash-verge"),
    ("io.nekohasekai.sfavt", "/usr/local/bin/sing-box"),
    ("com.xray.core", "/opt/homebrew/bin/xray"),
    ("com.nssurge.surge-mac", "/Applications/Surge.app/Contents/MacOS/Surge"),
    ("ws.stash.app.mac", "/Applications/Stash.app/Contents/MacOS/Stash"),
    ("com.opendeck.djmusicbridge", "/Applications/DJ Streaming Bridge.app/Contents/Runtime/node")
] {
    expect(policy.isHardExcluded(signingIdentifier: proc.0, executablePath: proc.1), "Proxy/self must be excluded: \\(proc)")
}

// 4. Real TLS ClientHello SNI parsing (both fragmented and complete)
let helloHex = CommandLine.arguments[1]
var helloBytes: [UInt8] = []
var idx = helloHex.startIndex
while idx < helloHex.endIndex {
    let next = helloHex.index(idx, offsetBy: 2)
    helloBytes.append(UInt8(helloHex[idx..<next], radix: 16)!)
    idx = next
}
let helloData = Data(helloBytes)
expect(TlsSniParser.extractServerName(from: helloData.subdata(in: 0..<12)) == .needMoreData, "Partial TLS ClientHello should request more data")
expect(TlsSniParser.extractServerName(from: helloData) == .found("api.tidal.com"), "Full TLS ClientHello must extract api.tidal.com")
expect(TlsSniParser.extractServerName(from: Data("GET / HTTP/1.1\\r\\n\\r\\n".utf8)) == .notFound, "Plain HTTP is not TLS")

// 5. HTTP CONNECT parser (Clash / Sing-box System HTTP Proxy)
let connectReq = Data("CONNECT api.tidal.com:443 HTTP/1.1\\r\\nHost: api.tidal.com:443\\r\\n\\r\\n\\u{16}\\u{03}".utf8)
expect(HttpConnectParser.parse(from: Data("CON".utf8)) == .needMoreData, "Partial CONNECT")
if case let .connect(host, port, offset) = HttpConnectParser.parse(from: connectReq) {
    expect(host == "api.tidal.com" && port == 443, "HTTP CONNECT host/port")
    expect(connectReq.count - offset == 2 && connectReq[offset] == 0x16, "HTTP CONNECT preserves pipelined TLS bytes")
} else {
    expect(false, "HTTP CONNECT parse failed")
}

// 6. SOCKS5 parser (Clash / Sing-box / Xray System SOCKS5 Proxy)
let greeting = Data([0x05, 0x02, 0x00, 0x02])
expect(Socks5Parser.parseGreeting(greeting) == .ready(supportsNoAuth: true, consumedBytes: 4), "SOCKS5 greeting")
var socksReq = Data([0x05, 0x01, 0x00, 0x03, 14])
socksReq.append(Data("cloud.kuvo.com".utf8))
socksReq.append(contentsOf: [0x01, 0xBB, 0x16])
if case let .connect(host, port, consumed) = Socks5Parser.parseRequest(socksReq) {
    expect(host == "cloud.kuvo.com" && port == 443 && socksReq.count - consumed == 1, "SOCKS5 domain CONNECT")
} else {
    expect(false, "SOCKS5 CONNECT parse failed")
}

print("SWIFT_POLICY_TESTS_OK")
`);

  const sdk = execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], {encoding: 'utf8'}).trim();
  execFileSync('xcrun', ['swiftc', '-sdk', sdk, '-O', policySrc, mainSrc, '-o', binOut], {stdio: 'inherit'});
  const out = execFileSync(binOut, [helloBuf.toString('hex')], {encoding: 'utf8'}).trim();
  assert.equal(out, 'SWIFT_POLICY_TESTS_OK');
});
