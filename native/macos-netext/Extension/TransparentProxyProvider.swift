import Foundation
import Network
import NetworkExtension

final class TransparentProxyProvider: NETransparentProxyProvider {
    private let policy = BridgePolicy.current

    override func startProxy(options: [String: Any]? = nil, completionHandler: @escaping (Error?) -> Void) {
        let settings = NETransparentProxyNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        settings.includedNetworkRules = [NENetworkRule(
            remoteNetwork: NWHostEndpoint(hostname: "0.0.0.0", port: "0"),
            remotePrefix: 0,
            localNetwork: nil,
            localPrefix: 0,
            protocol: .TCP,
            direction: .outbound
        )]
        setTunnelNetworkSettings(settings, completionHandler: completionHandler)
    }

    override func stopProxy(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        completionHandler()
    }

    override func handleNewFlow(_ flow: NEAppProxyFlow) -> Bool {
        guard let tcp = flow as? NEAppProxyTCPFlow else { return false }
        let identifier = tcp.metaData.sourceAppSigningIdentifier
        let auditToken = tcp.metaData.sourceAppAuditToken
        guard policy.decide(signingIdentifier: identifier, auditTokenPresent: auditToken != nil) == .redirect else {
            return false
        }
        tcp.open(withLocalEndpoint: nil) { error in
            if let error {
                tcp.closeReadWithError(error)
                tcp.closeWriteWithError(error)
                return
            }
            self.forward(tcp)
        }
        return true
    }

    private func forward(_ flow: NEAppProxyTCPFlow) {
        let connection = NWConnection(host: .ipv4(.loopback), port: 443, using: .tcp)
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                self.pump(from: flow, to: connection)
                self.pump(from: connection, to: flow)
            case .failed, .cancelled:
                flow.closeReadWithError(nil)
                flow.closeWriteWithError(nil)
                connection.cancel()
            default:
                break
            }
        }
        connection.start(queue: .global(qos: .userInitiated))
    }

    private func pump(from flow: NEAppProxyTCPFlow, to connection: NWConnection) {
        flow.readData { data, error in
            if let data, !data.isEmpty {
                connection.send(content: data, completion: .contentProcessed { _ in
                    self.pump(from: flow, to: connection)
                })
                return
            }
            connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in })
            if error != nil { connection.cancel() }
        }
    }

    private func pump(from connection: NWConnection, to flow: NEAppProxyTCPFlow) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, isComplete, error in
            flow.write(data ?? Data()) { writeError in
                if isComplete || error != nil || writeError != nil {
                    flow.closeWriteWithError(writeError ?? error)
                    return
                }
                self.pump(from: connection, to: flow)
            }
        }
    }
}
