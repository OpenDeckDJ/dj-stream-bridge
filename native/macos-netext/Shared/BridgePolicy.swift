import Foundation

public struct ClientRule: Codable, Equatable {
    public var client: String
    public var signingIdentifiers: [String]
    public var executablePaths: [String]
    public var interceptDomains: [String]

    public init(
        client: String,
        signingIdentifiers: [String] = [],
        executablePaths: [String] = [],
        interceptDomains: [String] = []
    ) {
        self.client = client
        self.signingIdentifiers = signingIdentifiers
        self.executablePaths = executablePaths
        self.interceptDomains = interceptDomains
    }
}

public struct BridgePolicy: Codable, Equatable {
    public var schemaVersion: Int
    public var revision: Int
    public var enabled: Bool
    public var entryPort: UInt16
    public var handshakeToken: String
    public var clients: [ClientRule]
    public var oauthBrowserDomains: [String]
    public var standaloneDomains: [String]
    public var oauthAssistUntilMs: Int64
    public var excludedSigningIdentifiers: [String]

    public init(
        schemaVersion: Int = 2,
        revision: Int = 1,
        enabled: Bool = false,
        entryPort: UInt16 = 0,
        handshakeToken: String = "",
        clients: [ClientRule] = [],
        oauthBrowserDomains: [String] = [],
        standaloneDomains: [String] = [],
        oauthAssistUntilMs: Int64 = 0,
        excludedSigningIdentifiers: [String] = []
    ) {
        self.schemaVersion = schemaVersion
        self.revision = revision
        self.enabled = enabled
        self.entryPort = entryPort
        self.handshakeToken = handshakeToken
        self.clients = clients
        self.oauthBrowserDomains = oauthBrowserDomains
        self.standaloneDomains = standaloneDomains
        self.oauthAssistUntilMs = oauthAssistUntilMs
        self.excludedSigningIdentifiers = excludedSigningIdentifiers
    }

    public static let disabled = BridgePolicy()

    private static let proxyProcessHints: [String] = [
        "clash", "mihomo", "sing-box", "singbox", "xray", "v2ray",
        "surge", "stash", "shadowsocks", "hysteria", "nekobox",
        "tailscale", "wireguard", "openvpn", "quantumult", "loon",
        "proxifier", "proxyman", "charles", "mitmproxy"
    ]

    private static let browserSigningPrefixes: [String] = [
        "com.apple.safari",
        "com.apple.webkit",
        "com.apple.authenticationservices",
        "com.google.chrome",
        "company.thebrowser.browser",
        "com.microsoft.edgemac",
        "org.mozilla.firefox",
        "com.brave.browser",
        "com.operasoftware.opera",
        "com.vivaldi.vivaldi",
        "org.chromium.chromium"
    ]

    public static func normalizeHost(_ raw: String?) -> String {
        guard var text = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !text.isEmpty else { return "" }
        if text.hasPrefix("[") {
            if let close = text.firstIndex(of: "]") {
                return String(text[text.index(after: text.startIndex)..<close])
            }
        }
        if let colon = text.firstIndex(of: ":") {
            text = String(text[..<colon])
        }
        while text.hasSuffix(".") {
            text.removeLast()
        }
        return text
    }

    public static func domainMatches(_ rawHost: String?, in patterns: [String]) -> Bool {
        let host = normalizeHost(rawHost)
        guard !host.isEmpty, !patterns.isEmpty else { return false }
        for rawPattern in patterns {
            let pat = normalizeHost(rawPattern)
            if pat.isEmpty { continue }
            if pat.hasPrefix("*.") {
                let suffix = String(pat.dropFirst(1)) // ".example.com"
                let bare = String(pat.dropFirst(2))   // "example.com"
                if host == bare || host.hasSuffix(suffix) { return true }
            } else if host == pat {
                return true
            }
        }
        return false
    }

    public func isHardExcluded(signingIdentifier: String?, executablePath: String?) -> Bool {
        let sig = (signingIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let path = (executablePath ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        if sig == "com.opendeck.djmusicbridge" || sig.hasPrefix("com.opendeck.djmusicbridge.") {
            return true
        }
        if path.contains("/dj streaming bridge.app/") || path.contains("/dj music bridge.app/") {
            return true
        }
        if sig.contains("rekordboxagent") || path.contains("/rekordboxagent.app/") || path.hasSuffix("/rekordboxagent") {
            return true
        }
        for hint in Self.proxyProcessHints {
            if sig.contains(hint) || path.contains("/\(hint)") {
                return true
            }
        }
        if !sig.isEmpty, excludedSigningIdentifiers.contains(where: { $0.caseInsensitiveCompare(sig) == .orderedSame }) {
            return true
        }
        return false
    }

    public static func isAuthSessionAgent(signingIdentifier: String?) -> Bool {
        let sig = (signingIdentifier ?? "").lowercased()
        return sig.hasPrefix("com.apple.authenticationservices")
    }

    public static func isBrowserOrAuthAgent(signingIdentifier: String?, executablePath: String?) -> Bool {
        let sig = (signingIdentifier ?? "").lowercased()
        if !sig.isEmpty {
            for prefix in browserSigningPrefixes where sig.hasPrefix(prefix) {
                return true
            }
        }
        let path = (executablePath ?? "").lowercased()
        if path.contains("/safari.app/") || path.contains("/google chrome.app/") || path.contains("/firefox.app/")
            || path.contains("/arc.app/") || path.contains("/microsoft edge.app/") || path.contains("/brave browser.app/") {
            return true
        }
        return false
    }

    public func isOauthAssistActive(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        return !oauthBrowserDomains.isEmpty && oauthAssistUntilMs > nowMs
    }

    public func matchClient(signingIdentifier: String?, executablePath: String?) -> ClientRule? {
        if isHardExcluded(signingIdentifier: signingIdentifier, executablePath: executablePath) {
            return nil
        }
        let sig = (signingIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let path = (executablePath ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let lowerPath = path.lowercased()

        // 1. Match by resolved executable path or .app bundle prefix first (distinguishes embedded helpers like Serato QtWebEngineProcess).
        if !lowerPath.isEmpty {
            for rule in clients {
                for candidate in rule.executablePaths {
                    let norm = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if norm.isEmpty { continue }
                    if norm.hasSuffix("/") {
                        if lowerPath.hasPrefix(norm) { return rule }
                    } else if lowerPath == norm {
                        return rule
                    } else if norm.hasSuffix(".app"), lowerPath.hasPrefix(norm + "/") {
                        return rule
                    }
                }
            }
        }

        // 2. Match by code-signing bundle identifier (skip generic QtWebEngineProcess unless path matched above).
        if !sig.isEmpty && sig.caseInsensitiveCompare("org.qt-project.Qt.QtWebEngineProcess") != .orderedSame {
            if sig.lowercased().hasPrefix("com.apple.") {
                return nil
            }
            for rule in clients {
                if rule.signingIdentifiers.contains(where: { $0.caseInsensitiveCompare(sig) == .orderedSame }) {
                    return rule
                }
            }
        }
        return nil
    }

    public func allowedDomains(for rule: ClientRule?) -> [String] {
        var result: [String] = []
        if let rule {
            result.append(contentsOf: rule.interceptDomains)
        }
        if !standaloneDomains.isEmpty {
            result.append(contentsOf: standaloneDomains)
        }
        return result
    }
}

public enum TlsSniParseResult: Equatable {
    case found(String)
    case needMoreData
    case notFound
}

public enum TlsSniParser {
    private static let maxInspectBytes = 24 * 1024

    /// Parses TLS 1.0 - 1.3 ClientHello records (including multi-record post-quantum ClientHellos) to extract the SNI server_name.
    public static func extractServerName(from data: Data) -> TlsSniParseResult {
        let bytes = [UInt8](data)
        if bytes.isEmpty { return .needMoreData }
        if bytes[0] != 0x16 { return .notFound } // Not TLS Handshake record
        if bytes.count < 5 { return .needMoreData }
        if bytes[1] != 0x03 { return .notFound }

        // Collect handshake payload across one or more TLS Handshake records (0x16)
        var handshake: [UInt8] = []
        var offset = 0
        var sawIncompleteRecord = false
        while offset < bytes.count {
            if bytes[offset] != 0x16 { break }
            if offset + 5 > bytes.count {
                sawIncompleteRecord = true
                break
            }
            let recLen = (Int(bytes[offset + 3]) << 8) | Int(bytes[offset + 4])
            if recLen <= 0 || recLen > 16384 + 2048 { return .notFound }
            let start = offset + 5
            let available = min(bytes.count - start, recLen)
            if available > 0 {
                handshake.append(contentsOf: bytes[start..<(start + available)])
            }
            if available < recLen {
                sawIncompleteRecord = true
                break
            }
            offset = start + recLen
        }

        let needMoreOrFail: TlsSniParseResult = bytes.count >= maxInspectBytes ? .notFound : .needMoreData
        if handshake.count < 4 { return needMoreOrFail }
        if handshake[0] != 0x01 { return .notFound } // Not ClientHello
        let helloLen = (Int(handshake[1]) << 16) | (Int(handshake[2]) << 8) | Int(handshake[3])
        if helloLen <= 0 || helloLen > maxInspectBytes { return .notFound }

        // ClientHello body: client_version(2) + random(32) = 34 bytes
        var pos = 4 + 34
        if handshake.count < pos + 1 {
            return (sawIncompleteRecord || handshake.count < 4 + helloLen) ? needMoreOrFail : .notFound
        }

        // Session ID
        let sessionIdLen = Int(handshake[pos])
        pos += 1 + sessionIdLen
        if handshake.count < pos + 2 {
            return (sawIncompleteRecord || handshake.count < 4 + helloLen) ? needMoreOrFail : .notFound
        }

        // Cipher Suites
        let cipherSuitesLen = (Int(handshake[pos]) << 8) | Int(handshake[pos + 1])
        pos += 2 + cipherSuitesLen
        if handshake.count < pos + 1 {
            return (sawIncompleteRecord || handshake.count < 4 + helloLen) ? needMoreOrFail : .notFound
        }

        // Compression Methods
        let compressionLen = Int(handshake[pos])
        pos += 1 + compressionLen
        if pos == 4 + helloLen { return .notFound } // No extensions present
        if handshake.count < pos + 2 {
            return (sawIncompleteRecord || handshake.count < 4 + helloLen) ? needMoreOrFail : .notFound
        }

        // Extensions
        let extensionsLen = (Int(handshake[pos]) << 8) | Int(handshake[pos + 1])
        pos += 2
        let extensionsEnd = min(pos + extensionsLen, 4 + helloLen)

        while pos < extensionsEnd {
            if handshake.count < pos + 4 {
                return (sawIncompleteRecord || handshake.count < extensionsEnd) ? needMoreOrFail : .notFound
            }
            let extType = (Int(handshake[pos]) << 8) | Int(handshake[pos + 1])
            let extLen = (Int(handshake[pos + 2]) << 8) | Int(handshake[pos + 3])
            pos += 4
            if extLen < 0 || pos + extLen > extensionsEnd { return .notFound }
            if handshake.count < pos + extLen {
                return needMoreOrFail
            }
            if extType == 0x0000 { // server_name
                if extLen < 2 { return .notFound }
                let listLen = (Int(handshake[pos]) << 8) | Int(handshake[pos + 1])
                var sniPos = pos + 2
                let sniEnd = min(pos + 2 + listLen, pos + extLen)
                while sniPos + 3 <= sniEnd {
                    let nameType = handshake[sniPos]
                    let nameLen = (Int(handshake[sniPos + 1]) << 8) | Int(handshake[sniPos + 2])
                    sniPos += 3
                    if nameLen < 0 || sniPos + nameLen > sniEnd { return .notFound }
                    if nameType == 0x00 { // host_name
                        if let name = String(bytes: handshake[sniPos..<(sniPos + nameLen)], encoding: .utf8) {
                            let clean = BridgePolicy.normalizeHost(name)
                            return clean.isEmpty ? .notFound : .found(clean)
                        }
                        return .notFound
                    }
                    sniPos += nameLen
                }
                return .notFound
            }
            pos += extLen
        }
        return .notFound
    }
}

public enum HttpConnectParseResult: Equatable {
    case connect(host: String, port: UInt16, bodyOffset: Int)
    case needMoreData
    case notConnect
}

public enum HttpConnectParser {
    private static let maxHeaderBytes = 8192

    public static func parse(from data: Data) -> HttpConnectParseResult {
        if data.isEmpty { return .needMoreData }
        let prefix = "CONNECT "
        let prefixBytes = Array(prefix.utf8)
        let checkCount = min(data.count, prefixBytes.count)
        for i in 0..<checkCount {
            let b = data[data.startIndex + i]
            let upper = (b >= 97 && b <= 122) ? (b - 32) : b
            if upper != prefixBytes[i] { return .notConnect }
        }
        if data.count < prefixBytes.count { return .needMoreData }

        let crlfcrlf = Data([0x0D, 0x0A, 0x0D, 0x0A])
        let lflf = Data([0x0A, 0x0A])
        let endRange = data.range(of: crlfcrlf) ?? data.range(of: lflf)
        guard let endRange else {
            return data.count >= maxHeaderBytes ? .notConnect : .needMoreData
        }
        let headerData = data.subdata(in: 0..<endRange.lowerBound)
        guard let headerText = String(data: headerData, encoding: .isoLatin1),
              let firstLine = headerText.components(separatedBy: .newlines).first else {
            return .notConnect
        }
        let parts = firstLine.trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2, parts[0].uppercased() == "CONNECT" else {
            return .notConnect
        }
        let target = String(parts[1])
        let (host, port) = splitHostPort(target, defaultPort: 443)
        guard !host.isEmpty, port > 0 else { return .notConnect }
        return .connect(host: BridgePolicy.normalizeHost(host), port: port, bodyOffset: endRange.upperBound)
    }

    private static func splitHostPort(_ target: String, defaultPort: UInt16) -> (String, UInt16) {
        if target.hasPrefix("["), let close = target.firstIndex(of: "]") {
            let host = String(target[target.index(after: target.startIndex)..<close])
            let rest = target[target.index(after: close)...]
            if rest.hasPrefix(":"), let p = UInt16(rest.dropFirst()) {
                return (host, p)
            }
            return (host, defaultPort)
        }
        if let colon = target.lastIndex(of: ":"),
           let p = UInt16(target[target.index(after: colon)...]) {
            return (String(target[..<colon]), p)
        }
        return (target, defaultPort)
    }
}

public enum Socks5GreetingResult: Equatable {
    case ready(supportsNoAuth: Bool, consumedBytes: Int)
    case needMoreData
    case notSocks5
}

public enum Socks5RequestResult: Equatable {
    case connect(host: String, port: UInt16, consumedBytes: Int)
    case otherCommand
    case needMoreData
    case invalid
}

public enum Socks5Parser {
    public static func parseGreeting(_ data: Data) -> Socks5GreetingResult {
        if data.isEmpty { return .needMoreData }
        let bytes = [UInt8](data)
        if bytes[0] != 0x05 { return .notSocks5 }
        if bytes.count < 2 { return .needMoreData }
        let nMethods = Int(bytes[1])
        if nMethods <= 0 || nMethods > 64 { return .notSocks5 }
        if bytes.count < 2 + nMethods { return .needMoreData }
        let methods = bytes[2..<(2 + nMethods)]
        return .ready(supportsNoAuth: methods.contains(0x00), consumedBytes: 2 + nMethods)
    }

    public static func parseRequest(_ data: Data) -> Socks5RequestResult {
        let bytes = [UInt8](data)
        if bytes.count < 4 { return .needMoreData }
        if bytes[0] != 0x05 { return .invalid }
        let cmd = bytes[1]
        if cmd != 0x01 { return .otherCommand } // Only CONNECT
        let atyp = bytes[3]
        switch atyp {
        case 0x01: // IPv4
            if bytes.count < 10 { return .needMoreData }
            let host = "\(bytes[4]).\(bytes[5]).\(bytes[6]).\(bytes[7])"
            let port = (UInt16(bytes[8]) << 8) | UInt16(bytes[9])
            return .connect(host: host, port: port, consumedBytes: 10)
        case 0x03: // Domain
            if bytes.count < 5 { return .needMoreData }
            let len = Int(bytes[4])
            if bytes.count < 5 + len + 2 { return .needMoreData }
            guard let domain = String(bytes: bytes[5..<(5 + len)], encoding: .utf8) else { return .invalid }
            let port = (UInt16(bytes[5 + len]) << 8) | UInt16(bytes[5 + len + 1])
            return .connect(host: BridgePolicy.normalizeHost(domain), port: port, consumedBytes: 5 + len + 2)
        case 0x04: // IPv6
            if bytes.count < 22 { return .needMoreData }
            var groups: [String] = []
            for i in stride(from: 4, to: 20, by: 2) {
                let val = (UInt16(bytes[i]) << 8) | UInt16(bytes[i + 1])
                groups.append(String(format: "%x", val))
            }
            let port = (UInt16(bytes[20]) << 8) | UInt16(bytes[21])
            return .connect(host: groups.joined(separator: ":"), port: port, consumedBytes: 22)
        default:
            return .invalid
        }
    }
}
