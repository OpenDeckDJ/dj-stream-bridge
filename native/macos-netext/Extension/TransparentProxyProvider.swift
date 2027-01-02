import Darwin
import Foundation
import Network
import NetworkExtension
import os.log

final class TransparentProxyProvider: NETransparentProxyProvider {
    private let log = Logger(subsystem: "com.opendeck.djmusicbridge.netext", category: "proxy")
    private let stateLock = NSLock()
    private let ioQueue = DispatchQueue(label: "com.opendeck.djmusicbridge.netext.io", qos: .userInitiated, attributes: .concurrent)

    private var policy: BridgePolicy = .disabled
    private var systemProxyPorts: Set<UInt16> = []
    private var proxyMonitor: SystemProxyMonitor?
    private var auditPathCache: [Data: String] = [:]
    private var bridgeBackoffUntil: TimeInterval = 0

    private var redirectedFlows: UInt64 = 0
    private var passthroughFlows: UInt64 = 0
    private var systemProxyFlows: UInt64 = 0
    private var failOpenFlows: UInt64 = 0

    override func startProxy(options: [String: Any]? = nil, completionHandler: @escaping (Error?) -> Void) {
        if let optJson = options?["policyJson"] as? String, let decoded = Self.decodePolicy(from: optJson) {
            setPolicy(decoded)
        } else if let proto = protocolConfiguration as? NETunnelProviderProtocol,
                  let cfgJson = proto.providerConfiguration?["policyJson"] as? String,
                  let decoded = Self.decodePolicy(from: cfgJson) {
            setPolicy(decoded)
        }

        let monitor = SystemProxyMonitor { [weak self] newPorts in
            guard let self else { return }
            self.stateLock.lock()
            self.systemProxyPorts = newPorts
            let curPolicy = self.policy
            self.stateLock.unlock()
            self.applyNetworkSettings(policy: curPolicy, proxyPorts: newPorts) { _ in }
        }
        let initialPorts = monitor.start()
        stateLock.lock()
        self.proxyMonitor = monitor
        self.systemProxyPorts = initialPorts
        let activePolicy = self.policy
        stateLock.unlock()

        applyNetworkSettings(policy: activePolicy, proxyPorts: initialPorts, completionHandler: completionHandler)
    }

    override func stopProxy(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        stateLock.lock()
        let monitor = proxyMonitor
        proxyMonitor = nil
        policy = .disabled
        auditPathCache.removeAll()
        stateLock.unlock()
        monitor?.stop()
        completionHandler()
    }

    override func handleAppMessage(_ messageData: Data, completionHandler: ((Data?) -> Void)? = nil) {
        guard let obj = (try? JSONSerialization.jsonObject(with: messageData)) as? [String: Any],
              let action = obj["action"] as? String else {
            completionHandler?(Self.encodeJson(["ok": false, "error": "invalid_message"]))
            return
        }

        switch action {
        case "ping":
            stateLock.lock()
            let cur = policy
            let ports = Array(systemProxyPorts).sorted()
            let stats: [String: Any] = [
                "redirectedFlows": redirectedFlows,
                "passthroughFlows": passthroughFlows,
                "systemProxyFlows": systemProxyFlows,
                "failOpenFlows": failOpenFlows
            ]
            stateLock.unlock()
            completionHandler?(Self.encodeJson([
                "ok": true,
                "running": true,
                "enabled": cur.enabled,
                "revision": cur.revision,
                "entryPort": cur.entryPort,
                "clientCount": cur.clients.count,
                "systemProxyPorts": ports,
                "stats": stats
            ]))

        case "updatePolicy":
            let nextPolicy: BridgePolicy?
            if let policyJson = obj["policyJson"] as? String {
                nextPolicy = Self.decodePolicy(from: policyJson)
            } else if let policyDict = obj["policy"],
                      let raw = try? JSONSerialization.data(withJSONObject: policyDict) {
                nextPolicy = try? JSONDecoder().decode(BridgePolicy.self, from: raw)
            } else {
                nextPolicy = nil
            }
            guard let nextPolicy else {
                completionHandler?(Self.encodeJson(["ok": false, "error": "bad_policy"]))
                return
            }
            let prevPort: UInt16 = {
                stateLock.lock()
                defer { stateLock.unlock() }
                let old = policy.entryPort
                policy = nextPolicy
                bridgeBackoffUntil = 0
                return old
            }()
            if prevPort != nextPolicy.entryPort {
                let ports = currentProxyPorts()
                applyNetworkSettings(policy: nextPolicy, proxyPorts: ports) { err in
                    if let err {
                        completionHandler?(Self.encodeJson(["ok": false, "error": err.localizedDescription]))
                    } else {
                        completionHandler?(Self.encodeJson(["ok": true, "revision": nextPolicy.revision]))
                    }
                }
            } else {
                completionHandler?(Self.encodeJson(["ok": true, "revision": nextPolicy.revision]))
            }

        case "disable":
            stateLock.lock()
            policy.enabled = false
            stateLock.unlock()
            completionHandler?(Self.encodeJson(["ok": true]))

        default:
            completionHandler?(Self.encodeJson(["ok": false, "error": "unknown_action"]))
        }
    }

    override func handleNewFlow(_ flow: NEAppProxyFlow) -> Bool {
        guard let tcp = flow as? NEAppProxyTCPFlow else { return false }

        let (curPolicy, proxyPorts, inBackoff): (BridgePolicy, Set<UInt16>, Bool) = {
            stateLock.lock()
            defer { stateLock.unlock() }
            let now = Date().timeIntervalSince1970
            return (policy, systemProxyPorts, bridgeBackoffUntil > now)
        }()

        guard curPolicy.enabled, curPolicy.entryPort > 0, !inBackoff else {
            return false
        }

        guard let auditToken = tcp.metaData.sourceAppAuditToken, !auditToken.isEmpty else {
            return false
        }
        let signingId = tcp.metaData.sourceAppSigningIdentifier
        let execPath = resolveExecutablePath(auditToken: auditToken)

        if curPolicy.isHardExcluded(signingIdentifier: signingId, executablePath: execPath) {
            return false
        }

        guard let remoteEp = tcp.remoteEndpoint as? NWHostEndpoint else {
            return false
        }
        let destHost = BridgePolicy.normalizeHost(remoteEp.hostname)
        let destPort = UInt16(remoteEp.port) ?? 0
        guard destPort > 0 else { return false }

        // Never intercept traffic directly targeting our own local bridge services.
        let isLoopbackDest = (destHost == "127.0.0.1" || destHost == "::1" || destHost == "localhost")
        if isLoopbackDest && (destPort == 17650 || destPort == curPolicy.entryPort) {
            return false
        }

        let matchedRule = curPolicy.matchClient(signingIdentifier: signingId, executablePath: execPath)

        // Branch A: Local System HTTP / SOCKS5 Proxy port (e.g. Clash / Sing-box / Xray on 127.0.0.1:7890).
        if isLoopbackDest {
            guard proxyPorts.contains(destPort) else {
                return false
            }
            let allowedDomains: [String]
            let clientTag: String
            if let rule = matchedRule {
                allowedDomains = curPolicy.allowedDomains(for: rule)
                clientTag = rule.client
            } else if BridgePolicy.isAuthSessionAgent(signingIdentifier: signingId) && !curPolicy.oauthBrowserDomains.isEmpty {
                allowedDomains = curPolicy.oauthBrowserDomains
                clientTag = "-"
            } else if curPolicy.isOauthAssistActive() && BridgePolicy.isBrowserOrAuthAgent(signingIdentifier: signingId, executablePath: execPath) {
                allowedDomains = curPolicy.oauthBrowserDomains
                clientTag = "-"
            } else {
                return false
            }
            guard !allowedDomains.isEmpty else { return false }

            openAndHandleLocalProxyFlow(
                tcp,
                proxyHost: destHost,
                proxyPort: destPort,
                policy: curPolicy,
                clientTag: clientTag,
                signingId: signingId,
                allowedDomains: allowedDomains
            )
            return true
        }

        // Branch B: Direct / VPN / TUN / Fake-IP outbound HTTPS on port 443.
        guard destPort == 443 else {
            return false
        }

        let knownRemoteHost = BridgePolicy.normalizeHost(tcp.remoteHostname)

        if let rule = matchedRule {
            let allowed = curPolicy.allowedDomains(for: rule)
            guard !allowed.isEmpty else { return false }
            if !knownRemoteHost.isEmpty {
                if !BridgePolicy.domainMatches(knownRemoteHost, in: allowed) {
                    return false
                }
                openAndRedirectToBridge(
                    tcp,
                    originalHost: destHost,
                    originalPort: destPort,
                    policy: curPolicy,
                    clientTag: rule.client,
                    signingId: signingId,
                    targetHost: knownRemoteHost,
                    initialPayload: Data()
                )
                return true
            }
            openAndInspectTlsSni(
                tcp,
                originalHost: destHost,
                originalPort: destPort,
                policy: curPolicy,
                clientTag: rule.client,
                signingId: signingId,
                allowedDomains: allowed
            )
            return true
        }

        // Unmatched process (e.g. external browser / ASWebAuthenticationSession): only intercept OAuth authorize domains.
        if !curPolicy.oauthBrowserDomains.isEmpty {
            if !knownRemoteHost.isEmpty {
                guard BridgePolicy.domainMatches(knownRemoteHost, in: curPolicy.oauthBrowserDomains) else {
                    return false
                }
                openAndRedirectToBridge(
                    tcp,
                    originalHost: destHost,
                    originalPort: destPort,
                    policy: curPolicy,
                    clientTag: "-",
                    signingId: signingId,
                    targetHost: knownRemoteHost,
                    initialPayload: Data()
                )
                return true
            }
            if curPolicy.isOauthAssistActive() && BridgePolicy.isBrowserOrAuthAgent(signingIdentifier: signingId, executablePath: execPath) {
                openAndInspectTlsSni(
                    tcp,
                    originalHost: destHost,
                    originalPort: destPort,
                    policy: curPolicy,
                    clientTag: "-",
                    signingId: signingId,
                    allowedDomains: curPolicy.oauthBrowserDomains
                )
                return true
            }
        }

        if !curPolicy.standaloneDomains.isEmpty && !knownRemoteHost.isEmpty {
            if BridgePolicy.domainMatches(knownRemoteHost, in: curPolicy.standaloneDomains) {
                openAndRedirectToBridge(
                    tcp,
                    originalHost: destHost,
                    originalPort: destPort,
                    policy: curPolicy,
                    clientTag: "-",
                    signingId: signingId,
                    targetHost: knownRemoteHost,
                    initialPayload: Data()
                )
                return true
            }
        }

        return false
    }

    // MARK: - Network Settings

    private func applyNetworkSettings(
        policy: BridgePolicy,
        proxyPorts: Set<UInt16>,
        completionHandler: @escaping (Error?) -> Void
    ) {
        let settings = NETransparentProxyNetworkSettings(tunnelRemoteAddress: "127.0.0.1")

        var included: [NENetworkRule] = [
            NENetworkRule(
                remoteNetwork: NWHostEndpoint(hostname: "0.0.0.0", port: "443"),
                remotePrefix: 0,
                localNetwork: nil,
                localPrefix: 0,
                protocol: .TCP,
                direction: .outbound
            ),
            NENetworkRule(
                remoteNetwork: NWHostEndpoint(hostname: "::", port: "443"),
                remotePrefix: 0,
                localNetwork: nil,
                localPrefix: 0,
                protocol: .TCP,
                direction: .outbound
            )
        ]

        for port in proxyPorts.sorted() {
            if port == 17650 || port == policy.entryPort || port == 53 {
                continue
            }
            included.append(NENetworkRule(
                remoteNetwork: NWHostEndpoint(hostname: "127.0.0.1", port: String(port)),
                remotePrefix: 32,
                localNetwork: nil,
                localPrefix: 0,
                protocol: .TCP,
                direction: .outbound
            ))
            included.append(NENetworkRule(
                remoteNetwork: NWHostEndpoint(hostname: "::1", port: String(port)),
                remotePrefix: 128,
                localNetwork: nil,
                localPrefix: 0,
                protocol: .TCP,
                direction: .outbound
            ))
        }

        var excluded: [NENetworkRule] = [
            NENetworkRule(
                remoteNetwork: NWHostEndpoint(hostname: "127.0.0.1", port: "17650"),
                remotePrefix: 32,
                localNetwork: nil,
                localPrefix: 0,
                protocol: .TCP,
                direction: .outbound
            )
        ]
        if policy.entryPort > 0 && policy.entryPort != 53 {
            excluded.append(NENetworkRule(
                remoteNetwork: NWHostEndpoint(hostname: "127.0.0.1", port: String(policy.entryPort)),
                remotePrefix: 32,
                localNetwork: nil,
                localPrefix: 0,
                protocol: .TCP,
                direction: .outbound
            ))
        }

        settings.includedNetworkRules = included
        settings.excludedNetworkRules = excluded
        setTunnelNetworkSettings(settings, completionHandler: completionHandler)
    }

    // MARK: - TLS SNI Inspection & Bridge / Passthrough Forwarding

    private func openAndInspectTlsSni(
        _ flow: NEAppProxyTCPFlow,
        originalHost: String,
        originalPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        allowedDomains: [String]
    ) {
        flow.open(withLocalEndpoint: nil) { [weak self] error in
            guard let self else { return }
            if let error {
                self.closeFlow(flow, error: error)
                return
            }
            self.readUntilTlsSni(
                flow,
                accumulated: Data(),
                originalHost: originalHost,
                originalPort: originalPort,
                policy: policy,
                clientTag: clientTag,
                signingId: signingId,
                allowedDomains: allowedDomains
            )
        }
    }

    private func readUntilTlsSni(
        _ flow: NEAppProxyTCPFlow,
        accumulated: Data,
        originalHost: String,
        originalPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        allowedDomains: [String]
    ) {
        flow.readData { [weak self] chunk, error in
            guard let self else { return }
            if let error {
                self.closeFlow(flow, error: error)
                return
            }
            guard let chunk, !chunk.isEmpty else {
                self.closeFlow(flow, error: nil)
                return
            }
            var buffer = accumulated
            buffer.append(chunk)

            switch TlsSniParser.extractServerName(from: buffer) {
            case .needMoreData:
                self.readUntilTlsSni(
                    flow,
                    accumulated: buffer,
                    originalHost: originalHost,
                    originalPort: originalPort,
                    policy: policy,
                    clientTag: clientTag,
                    signingId: signingId,
                    allowedDomains: allowedDomains
                )
            case .found(let sni) where BridgePolicy.domainMatches(sni, in: allowedDomains):
                self.connectToBridge(
                    flow,
                    originalHost: originalHost,
                    originalPort: originalPort,
                    policy: policy,
                    clientTag: clientTag,
                    signingId: signingId,
                    targetHost: sni,
                    initialPayload: buffer
                )
            case .found, .notFound:
                self.incrementStat(\.passthroughFlows)
                self.connectPassthrough(
                    flow,
                    host: originalHost,
                    port: originalPort,
                    initialPayload: buffer,
                    preserveMetadata: true
                )
            }
        }
    }

    private func openAndRedirectToBridge(
        _ flow: NEAppProxyTCPFlow,
        originalHost: String,
        originalPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        targetHost: String,
        initialPayload: Data
    ) {
        flow.open(withLocalEndpoint: nil) { [weak self] error in
            guard let self else { return }
            if let error {
                self.closeFlow(flow, error: error)
                return
            }
            self.connectToBridge(
                flow,
                originalHost: originalHost,
                originalPort: originalPort,
                policy: policy,
                clientTag: clientTag,
                signingId: signingId,
                targetHost: targetHost,
                initialPayload: initialPayload
            )
        }
    }

    private func connectToBridge(
        _ flow: NEAppProxyTCPFlow,
        originalHost: String,
        originalPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        targetHost: String,
        initialPayload: Data
    ) {
        guard let port = Network.NWEndpoint.Port(rawValue: policy.entryPort) else {
            closeFlow(flow, error: nil)
            return
        }
        let connection = Network.NWConnection(
            host: Network.NWEndpoint.Host.ipv4(.loopback),
            port: port,
            using: .tcp
        )
        let preface = makeBridgePreface(
            policy: policy,
            clientTag: clientTag,
            signingId: signingId,
            targetHost: targetHost
        )
        var initialOut = Data(preface.utf8)
        if !initialPayload.isEmpty {
            initialOut.append(initialPayload)
        }

        var didBecomeReady = false
        var fallbackTriggered = false

        connection.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                didBecomeReady = true
                self.incrementStat(\.redirectedFlows)
                connection.send(content: initialOut, completion: .contentProcessed { sendErr in
                    if sendErr != nil {
                        self.closeFlow(flow, error: nil)
                        connection.cancel()
                        return
                    }
                    self.pumpFlowToConnection(from: flow, to: connection)
                    self.pumpConnectionToFlow(from: connection, to: flow)
                })
            case .failed, .cancelled:
                if !didBecomeReady && !fallbackTriggered {
                    fallbackTriggered = true
                    connection.cancel()
                    self.markBridgeBackoff()
                    self.incrementStat(\.failOpenFlows)
                    // Fail-open directly to original destination if bridge exited unexpectedly.
                    if originalHost != "127.0.0.1" && originalHost != "::1" && originalHost != "localhost" {
                        self.connectPassthrough(
                            flow,
                            host: originalHost,
                            port: originalPort,
                            initialPayload: initialPayload,
                            preserveMetadata: true
                        )
                        return
                    }
                }
                self.closeFlow(flow, error: nil)
                connection.cancel()
            default:
                break
            }
        }
        connection.start(queue: ioQueue)
    }

    // MARK: - Local System HTTP CONNECT / SOCKS5 Proxy Interception

    private func openAndHandleLocalProxyFlow(
        _ flow: NEAppProxyTCPFlow,
        proxyHost: String,
        proxyPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        allowedDomains: [String]
    ) {
        flow.open(withLocalEndpoint: nil) { [weak self] error in
            guard let self else { return }
            if let error {
                self.closeFlow(flow, error: error)
                return
            }
            self.readLocalProxyHandshake(
                flow,
                accumulated: Data(),
                proxyHost: proxyHost,
                proxyPort: proxyPort,
                policy: policy,
                clientTag: clientTag,
                signingId: signingId,
                allowedDomains: allowedDomains
            )
        }
    }

    private func readLocalProxyHandshake(
        _ flow: NEAppProxyTCPFlow,
        accumulated: Data,
        proxyHost: String,
        proxyPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        allowedDomains: [String]
    ) {
        flow.readData { [weak self] chunk, error in
            guard let self else { return }
            if let error {
                self.closeFlow(flow, error: error)
                return
            }
            guard let chunk, !chunk.isEmpty else {
                self.closeFlow(flow, error: nil)
                return
            }
            var buffer = accumulated
            buffer.append(chunk)

            let firstByte = buffer[buffer.startIndex]
            if firstByte == 0x05 {
                self.handleSocks5Greeting(
                    flow,
                    buffer: buffer,
                    proxyHost: proxyHost,
                    proxyPort: proxyPort,
                    policy: policy,
                    clientTag: clientTag,
                    signingId: signingId,
                    allowedDomains: allowedDomains
                )
                return
            }

            switch HttpConnectParser.parse(from: buffer) {
            case .needMoreData:
                self.readLocalProxyHandshake(
                    flow,
                    accumulated: buffer,
                    proxyHost: proxyHost,
                    proxyPort: proxyPort,
                    policy: policy,
                    clientTag: clientTag,
                    signingId: signingId,
                    allowedDomains: allowedDomains
                )
            case .connect(let targetHost, let targetPort, let bodyOffset)
                where targetPort == 443 && BridgePolicy.domainMatches(targetHost, in: allowedDomains):
                self.incrementStat(\.systemProxyFlows)
                let remainder = bodyOffset < buffer.count ? buffer.subdata(in: bodyOffset..<buffer.count) : Data()
                let established = Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8)
                flow.write(established) { writeErr in
                    if writeErr != nil {
                        self.closeFlow(flow, error: writeErr)
                        return
                    }
                    self.connectToBridge(
                        flow,
                        originalHost: proxyHost,
                        originalPort: proxyPort,
                        policy: policy,
                        clientTag: clientTag,
                        signingId: signingId,
                        targetHost: targetHost,
                        initialPayload: remainder
                    )
                }
            case .connect, .notConnect:
                self.incrementStat(\.passthroughFlows)
                self.connectPassthrough(
                    flow,
                    host: proxyHost,
                    port: proxyPort,
                    initialPayload: buffer,
                    preserveMetadata: false
                )
            }
        }
    }

    private func handleSocks5Greeting(
        _ flow: NEAppProxyTCPFlow,
        buffer: Data,
        proxyHost: String,
        proxyPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        allowedDomains: [String]
    ) {
        switch Socks5Parser.parseGreeting(buffer) {
        case .needMoreData:
            readLocalProxyHandshake(
                flow,
                accumulated: buffer,
                proxyHost: proxyHost,
                proxyPort: proxyPort,
                policy: policy,
                clientTag: clientTag,
                signingId: signingId,
                allowedDomains: allowedDomains
            )
        case .ready(let supportsNoAuth, let consumed) where supportsNoAuth:
            let afterGreeting = consumed < buffer.count ? buffer.subdata(in: consumed..<buffer.count) : Data()
            flow.write(Data([0x05, 0x00])) { [weak self] writeErr in
                guard let self else { return }
                if writeErr != nil {
                    self.closeFlow(flow, error: writeErr)
                    return
                }
                self.readSocks5Request(
                    flow,
                    accumulated: afterGreeting,
                    proxyHost: proxyHost,
                    proxyPort: proxyPort,
                    policy: policy,
                    clientTag: clientTag,
                    signingId: signingId,
                    allowedDomains: allowedDomains
                )
            }
        case .ready, .notSocks5:
            incrementStat(\.passthroughFlows)
            connectPassthrough(flow, host: proxyHost, port: proxyPort, initialPayload: buffer, preserveMetadata: false)
        }
    }

    private func readSocks5Request(
        _ flow: NEAppProxyTCPFlow,
        accumulated: Data,
        proxyHost: String,
        proxyPort: UInt16,
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        allowedDomains: [String]
    ) {
        let evaluate: (Data) -> Void = { [weak self] reqBuf in
            guard let self else { return }
            switch Socks5Parser.parseRequest(reqBuf) {
            case .needMoreData:
                flow.readData { chunk, err in
                    if let err { self.closeFlow(flow, error: err); return }
                    guard let chunk, !chunk.isEmpty else { self.closeFlow(flow, error: nil); return }
                    var next = reqBuf
                    next.append(chunk)
                    self.readSocks5Request(
                        flow,
                        accumulated: next,
                        proxyHost: proxyHost,
                        proxyPort: proxyPort,
                        policy: policy,
                        clientTag: clientTag,
                        signingId: signingId,
                        allowedDomains: allowedDomains
                    )
                }
            case .connect(let host, let port, let consumed)
                where port == 443 && BridgePolicy.domainMatches(host, in: allowedDomains):
                self.incrementStat(\.systemProxyFlows)
                let remainder = consumed < reqBuf.count ? reqBuf.subdata(in: consumed..<reqBuf.count) : Data()
                let reply = Data([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, UInt8(policy.entryPort >> 8), UInt8(policy.entryPort & 0xFF)])
                flow.write(reply) { writeErr in
                    if writeErr != nil { self.closeFlow(flow, error: writeErr); return }
                    self.connectToBridge(
                        flow,
                        originalHost: proxyHost,
                        originalPort: proxyPort,
                        policy: policy,
                        clientTag: clientTag,
                        signingId: signingId,
                        targetHost: host,
                        initialPayload: remainder
                    )
                }
            case .connect, .otherCommand, .invalid:
                self.incrementStat(\.passthroughFlows)
                self.forwardSocks5RequestToRealProxy(flow, proxyHost: proxyHost, proxyPort: proxyPort, requestBytes: reqBuf)
            }
        }
        evaluate(accumulated)
    }

    private func forwardSocks5RequestToRealProxy(
        _ flow: NEAppProxyTCPFlow,
        proxyHost: String,
        proxyPort: UInt16,
        requestBytes: Data
    ) {
        guard let port = Network.NWEndpoint.Port(rawValue: proxyPort) else {
            closeFlow(flow, error: nil)
            return
        }
        let conn = Network.NWConnection(host: Network.NWEndpoint.Host(proxyHost), port: port, using: .tcp)
        conn.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                // Perform upstream SOCKS5 no-auth greeting since we already replied 0x05 0x00 to the client.
                conn.send(content: Data([0x05, 0x01, 0x00]), completion: .contentProcessed { err in
                    if err != nil { self.closeFlow(flow, error: nil); conn.cancel(); return }
                    conn.receive(minimumIncompleteLength: 2, maximumLength: 2) { reply, _, _, recvErr in
                        guard recvErr == nil, let reply, reply.count == 2, reply[0] == 0x05, reply[1] == 0x00 else {
                            self.closeFlow(flow, error: nil)
                            conn.cancel()
                            return
                        }
                        conn.send(content: requestBytes, completion: .contentProcessed { reqErr in
                            if reqErr != nil { self.closeFlow(flow, error: nil); conn.cancel(); return }
                            self.pumpFlowToConnection(from: flow, to: conn)
                            self.pumpConnectionToFlow(from: conn, to: flow)
                        })
                    }
                })
            case .failed, .cancelled:
                self.closeFlow(flow, error: nil)
                conn.cancel()
            default:
                break
            }
        }
        conn.start(queue: ioQueue)
    }

    // MARK: - Passthrough & Stream Pumping

    private func connectPassthrough(
        _ flow: NEAppProxyTCPFlow,
        host: String,
        port: UInt16,
        initialPayload: Data,
        preserveMetadata: Bool
    ) {
        guard let nwPort = Network.NWEndpoint.Port(rawValue: port) else {
            closeFlow(flow, error: nil)
            return
        }
        let params = Network.NWParameters.tcp
        if preserveMetadata, #available(macOS 15.0, *) {
            flow.setMetadata(on: params)
        }
        let connection = Network.NWConnection(
            host: Network.NWEndpoint.Host(host),
            port: nwPort,
            using: params
        )
        connection.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                if initialPayload.isEmpty {
                    self.pumpFlowToConnection(from: flow, to: connection)
                    self.pumpConnectionToFlow(from: connection, to: flow)
                } else {
                    connection.send(content: initialPayload, completion: .contentProcessed { sendErr in
                        if sendErr != nil {
                            self.closeFlow(flow, error: nil)
                            connection.cancel()
                            return
                        }
                        self.pumpFlowToConnection(from: flow, to: connection)
                        self.pumpConnectionToFlow(from: connection, to: flow)
                    })
                }
            case .failed, .cancelled:
                self.closeFlow(flow, error: nil)
                connection.cancel()
            default:
                break
            }
        }
        connection.start(queue: ioQueue)
    }

    private func pumpFlowToConnection(from flow: NEAppProxyTCPFlow, to connection: Network.NWConnection) {
        flow.readData { [weak self] data, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                connection.send(content: data, completion: .contentProcessed { sendError in
                    if sendError != nil {
                        self.closeFlow(flow, error: nil)
                        connection.cancel()
                        return
                    }
                    self.pumpFlowToConnection(from: flow, to: connection)
                })
                return
            }
            connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in })
            if error != nil {
                connection.cancel()
            }
        }
    }

    private func pumpConnectionToFlow(from connection: Network.NWConnection, to flow: NEAppProxyTCPFlow) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                flow.write(data) { writeError in
                    if isComplete || error != nil || writeError != nil {
                        flow.closeWriteWithError(writeError ?? error)
                        if error != nil || writeError != nil { connection.cancel() }
                        return
                    }
                    self.pumpConnectionToFlow(from: connection, to: flow)
                }
                return
            }
            flow.closeWriteWithError(error)
            if error != nil {
                connection.cancel()
            }
        }
    }

    private func closeFlow(_ flow: NEAppProxyTCPFlow, error: Error?) {
        flow.closeReadWithError(error)
        flow.closeWriteWithError(error)
    }

    // MARK: - Helpers

    private func makeBridgePreface(
        policy: BridgePolicy,
        clientTag: String,
        signingId: String,
        targetHost: String
    ) -> String {
        let tok = sanitizeToken(policy.handshakeToken)
        let cli = sanitizeToken(clientTag)
        let sig = sanitizeToken(signingId)
        let host = sanitizeToken(targetHost)
        return "DJB1 \(tok) \(cli) \(sig) \(host)\r\n"
    }

    private func sanitizeToken(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "-" }
        return trimmed.replacingOccurrences(of: " ", with: "_")
            .replacingOccurrences(of: "\r", with: "")
            .replacingOccurrences(of: "\n", with: "")
    }

    private func resolveExecutablePath(auditToken: Data) -> String? {
        guard auditToken.count == MemoryLayout<audit_token_t>.size else { return nil }
        stateLock.lock()
        if let cached = auditPathCache[auditToken] {
            stateLock.unlock()
            return cached.isEmpty ? nil : cached
        }
        stateLock.unlock()

        var token = audit_token_t()
        _ = withUnsafeMutableBytes(of: &token) { auditToken.copyBytes(to: $0) }
        let pid = pid_t(bitPattern: token.val.5)
        guard pid > 0 else { return nil }

        var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let len = proc_pidpath(pid, &buf, UInt32(buf.count))
        let resolved = len > 0 ? String(cString: buf) : ""

        stateLock.lock()
        if auditPathCache.count >= 512 {
            auditPathCache.removeAll(keepingCapacity: true)
        }
        auditPathCache[auditToken] = resolved
        stateLock.unlock()

        return resolved.isEmpty ? nil : resolved
    }

    private func setPolicy(_ next: BridgePolicy) {
        stateLock.lock()
        policy = next
        bridgeBackoffUntil = 0
        stateLock.unlock()
    }

    private func currentProxyPorts() -> Set<UInt16> {
        stateLock.lock()
        defer { stateLock.unlock() }
        return systemProxyPorts
    }

    private func markBridgeBackoff() {
        stateLock.lock()
        bridgeBackoffUntil = Date().timeIntervalSince1970 + 2.0
        stateLock.unlock()
    }

    private func incrementStat(_ keyPath: ReferenceWritableKeyPath<TransparentProxyProvider, UInt64>) {
        stateLock.lock()
        self[keyPath: keyPath] &+= 1
        stateLock.unlock()
    }

    private static func decodePolicy(from jsonString: String) -> BridgePolicy? {
        guard let data = jsonString.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(BridgePolicy.self, from: data)
    }

    private static func encodeJson(_ object: [String: Any]) -> Data? {
        return try? JSONSerialization.data(withJSONObject: object)
    }
}
