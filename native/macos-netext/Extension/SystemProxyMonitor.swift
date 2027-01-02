import Foundation
import SystemConfiguration

final class SystemProxyMonitor {
    private let queue = DispatchQueue(label: "com.opendeck.djmusicbridge.netext.sysproxy")
    private var store: SCDynamicStore?
    private var currentPorts: Set<UInt16> = []
    private let onChange: (Set<UInt16>) -> Void

    init(onChange: @escaping (Set<UInt16>) -> Void) {
        self.onChange = onChange
    }

    func start() -> Set<UInt16> {
        let initial = Self.readLocalProxyPorts()
        queue.sync {
            self.currentPorts = initial
        }
        setupDynamicStore()
        return initial
    }

    func stop() {
        queue.sync {
            if let store {
                SCDynamicStoreSetDispatchQueue(store, nil)
            }
            store = nil
        }
    }

    private func setupDynamicStore() {
        let unmanagedSelf = Unmanaged.passUnretained(self)
        var ctx = SCDynamicStoreContext(
            version: 0,
            info: unmanagedSelf.toOpaque(),
            retain: nil,
            release: nil,
            copyDescription: nil
        )
        let callback: SCDynamicStoreCallBack = { _, _, info in
            guard let info else { return }
            let monitor = Unmanaged<SystemProxyMonitor>.fromOpaque(info).takeUnretainedValue()
            monitor.refresh()
        }
        guard let created = SCDynamicStoreCreate(nil, "com.opendeck.djmusicbridge.netext" as CFString, callback, &ctx) else {
            return
        }
        let key = SCDynamicStoreKeyCreateNetworkGlobalEntity(nil, kSCDynamicStoreDomainState, kSCEntNetProxies)
        SCDynamicStoreSetNotificationKeys(created, [key] as CFArray, nil)
        SCDynamicStoreSetDispatchQueue(created, queue)
        queue.async {
            self.store = created
        }
    }

    private func refresh() {
        let latest = Self.readLocalProxyPorts()
        if latest != currentPorts {
            currentPorts = latest
            onChange(latest)
        }
    }

    static func readLocalProxyPorts() -> Set<UInt16> {
        guard let raw = SCDynamicStoreCopyProxies(nil) as? [String: Any] else {
            return []
        }
        var ports: Set<UInt16> = []
        let triples: [(String, String, String)] = [
            (kSCPropNetProxiesHTTPEnable as String, kSCPropNetProxiesHTTPProxy as String, kSCPropNetProxiesHTTPPort as String),
            (kSCPropNetProxiesHTTPSEnable as String, kSCPropNetProxiesHTTPSProxy as String, kSCPropNetProxiesHTTPSPort as String),
            (kSCPropNetProxiesSOCKSEnable as String, kSCPropNetProxiesSOCKSProxy as String, kSCPropNetProxiesSOCKSPort as String)
        ]
        for (enableKey, hostKey, portKey) in triples {
            let enabled = (raw[enableKey] as? NSNumber)?.intValue ?? 0
            guard enabled != 0,
                  let host = (raw[hostKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  isLoopbackHost(host),
                  let portNum = (raw[portKey] as? NSNumber)?.intValue,
                  portNum > 0 && portNum <= 65535 else {
                continue
            }
            ports.insert(UInt16(portNum))
        }
        return ports
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
    }
}
