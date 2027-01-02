import AppKit
import Darwin
import Foundation
import NetworkExtension
import SystemExtensions

@objc(BridgeNetExtController)
public final class BridgeNetExtController: NSObject, OSSystemExtensionRequestDelegate {
    @objc public static let shared = BridgeNetExtController()

    public let extensionIdentifier = "com.opendeck.djmusicbridge.netext"
    private let stateLock = NSLock()
    private let acceptQueue = DispatchQueue(label: "com.opendeck.djmusicbridge.netext.ctl", qos: .userInitiated)
    private let clientQueue = DispatchQueue(label: "com.opendeck.djmusicbridge.netext.rpc", qos: .userInitiated, attributes: .concurrent)

    private var listenFd: Int32 = -1
    private var socketPath: String = ""
    private var systemExtensionState: String = "unknown" // unknown | not_installed | activating | needs_approval | activated | disabled | failed | deactivated
    private var lastError: String?
    private var activationWaiters: [(Result<String, Error>) -> Void] = []

    private override init() {
        super.init()
    }

    @objc public func startServerWithStateDir(_ stateDir: String) -> String {
        let dir = (stateDir as NSString).appendingPathComponent(".state")
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let path = (dir as NSString).appendingPathComponent("netext-host.sock")

        stateLock.lock()
        if listenFd >= 0 && socketPath == path {
            stateLock.unlock()
            return path
        }
        if listenFd >= 0 {
            Darwin.close(listenFd)
            listenFd = -1
        }
        socketPath = path
        stateLock.unlock()

        unlink(path)
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return "" }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let utf8 = Array(path.utf8CString)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
        guard utf8.count <= maxLen else {
            Darwin.close(fd)
            return ""
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: maxLen) { dst in
                for i in 0..<utf8.count { dst[i] = utf8[i] }
            }
        }

        let bindRes = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindRes == 0, Darwin.listen(fd, 16) == 0 else {
            Darwin.close(fd)
            unlink(path)
            return ""
        }
        chmod(path, 0o600)

        stateLock.lock()
        listenFd = fd
        stateLock.unlock()

        acceptQueue.async { [weak self] in
            self?.acceptLoop(serverFd: fd)
        }
        return path
    }

    @objc public func stopTunnelOnQuit() {
        let sem = DispatchSemaphore(value: 0)
        stopTunnelInternal { _ in sem.signal() }
        _ = sem.wait(timeout: .now() + 2.0)

        stateLock.lock()
        let fd = listenFd
        let path = socketPath
        listenFd = -1
        stateLock.unlock()
        if fd >= 0 { Darwin.close(fd) }
        if !path.isEmpty { unlink(path) }
    }

    // MARK: - Unix Domain Socket RPC

    private func acceptLoop(serverFd: Int32) {
        while true {
            var clientAddr = sockaddr_un()
            var addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.accept(serverFd, sa, &addrLen)
                }
            }
            if clientFd < 0 {
                if errno == EINTR { continue }
                break
            }
            var noSigPipe: Int32 = 1
            setsockopt(clientFd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            clientQueue.async { [weak self] in
                self?.handleClient(fd: clientFd)
            }
        }
    }

    private func handleClient(fd: Int32) {
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 8192)
        while data.count < 512 * 1024 {
            let n = Darwin.read(fd, &buf, buf.count)
            if n > 0 {
                data.append(buf, count: n)
                if data.contains(0x0A) { break }
            } else if n < 0 && errno == EINTR {
                continue
            } else {
                break
            }
        }

        let lineData: Data
        if let nl = data.firstIndex(of: 0x0A) {
            lineData = data.subdata(in: 0..<nl)
        } else {
            lineData = data
        }

        guard !lineData.isEmpty,
              let req = (try? JSONSerialization.jsonObject(with: lineData)) as? [String: Any],
              let action = req["action"] as? String else {
            writeJsonAndClose(fd: fd, payload: ["ok": false, "code": "BAD_REQUEST", "error": "无效的扩展控制请求"])
            return
        }

        dispatchAction(action, request: req) { [weak self] response in
            self?.writeJsonAndClose(fd: fd, payload: response)
        }
    }

    private func writeJsonAndClose(fd: Int32, payload: [String: Any]) {
        defer { Darwin.close(fd) }
        guard var out = try? JSONSerialization.data(withJSONObject: payload) else { return }
        out.append(0x0A)
        out.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var sent = 0
            while sent < out.count {
                let n = Darwin.write(fd, base.advanced(by: sent), out.count - sent)
                if n > 0 { sent += n }
                else if n < 0 && errno == EINTR { continue }
                else { break }
            }
        }
    }

    private func dispatchAction(_ action: String, request: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        switch action {
        case "status", "ping":
            collectStatus(includeLivePing: action == "status", completion: completion)

        case "activate":
            activateExtension { [weak self] result in
                guard let self else { return }
                switch result {
                case .success(let extState):
                    if extState == "needs_approval" {
                        self.collectStatus(includeLivePing: false) { st in
                            var out = st
                            out["needsApproval"] = true
                            out["message"] = "请在「系统设置 → 通用 → 登录项与扩展 → 网络扩展」中允许 DJ Streaming Bridge，随后回到面板点击「继续启用」。"
                            completion(out)
                        }
                        return
                    }
                    self.ensureProxyManagerSaved(policyJson: nil, enable: false) { err in
                        self.collectStatus(includeLivePing: false) { st in
                            var out = st
                            if let err {
                                out["ok"] = false
                                out["code"] = "VPN_CONFIG_DENIED"
                                out["error"] = "保存网络扩展配置未完成：" + err.localizedDescription
                            }
                            completion(out)
                        }
                    }
                case .failure(let err):
                    completion([
                        "ok": false,
                        "code": self.errorCode(for: err),
                        "error": err.localizedDescription
                    ])
                }
            }

        case "start":
            guard let policyJson = Self.extractPolicyJson(from: request) else {
                completion(["ok": false, "code": "BAD_POLICY", "error": "缺少有效的透明代理策略配置"])
                return
            }
            startTunnelWithPolicy(policyJson: policyJson, completion: completion)

        case "updatePolicy":
            guard let policyJson = Self.extractPolicyJson(from: request) else {
                completion(["ok": false, "code": "BAD_POLICY", "error": "缺少有效的透明代理策略配置"])
                return
            }
            updateLivePolicy(policyJson: policyJson, completion: completion)

        case "stop":
            stopTunnelInternal { [weak self] err in
                if let err {
                    completion(["ok": false, "code": "STOP_FAILED", "error": err.localizedDescription])
                    return
                }
                self?.collectStatus(includeLivePing: false, completion: completion)
            }

        case "deactivate":
            deactivateExtension(completion: completion)

        case "openSettings":
            DispatchQueue.main.async {
                let candidates = [
                    "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
                    "x-apple.systempreferences:com.apple.ExtensionsPreferences",
                    "x-apple.systempreferences:com.apple.preference.security"
                ]
                var opened = false
                for raw in candidates {
                    if let url = URL(string: raw), NSWorkspace.shared.open(url) {
                        opened = true
                        break
                    }
                }
                completion(["ok": true, "opened": opened])
            }

        default:
            completion(["ok": false, "code": "UNKNOWN_ACTION", "error": "未知的网络扩展操作：" + action])
        }
    }

    // MARK: - Status & Environment Checks

    private func bundleEnvironment() -> (bundlePath: String, inApplications: Bool, hasEmbeddedExt: Bool) {
        let bundlePath = Bundle.main.bundlePath
        let userApps = (NSHomeDirectory() as NSString).appendingPathComponent("Applications") + "/"
        let inApps = bundlePath.hasPrefix("/Applications/") || bundlePath.hasPrefix(userApps)
        let extPath = (bundlePath as NSString).appendingPathComponent("Contents/Library/SystemExtensions/\(extensionIdentifier).systemextension")
        let hasExt = FileManager.default.fileExists(atPath: extPath)
        return (bundlePath, inApps, hasExt)
    }

    private final class ExtensionPropertiesProbe: NSObject, OSSystemExtensionRequestDelegate {
        private let lock = NSLock()
        private var finished = false
        private let onComplete: (String?) -> Void

        init(onComplete: @escaping (String?) -> Void) {
            self.onComplete = onComplete
            super.init()
        }

        func finish(_ value: String?) {
            lock.lock()
            if finished {
                lock.unlock()
                return
            }
            finished = true
            lock.unlock()
            onComplete(value)
        }

        func request(
            _ request: OSSystemExtensionRequest,
            actionForReplacingExtension existing: OSSystemExtensionProperties,
            withExtension ext: OSSystemExtensionProperties
        ) -> OSSystemExtensionRequest.ReplacementAction {
            return .replace
        }

        func requestNeedsUserApproval(_ request: OSSystemExtensionRequest) {}

        func request(_ request: OSSystemExtensionRequest, didFinishWithResult result: OSSystemExtensionRequest.Result) {}

        func request(_ request: OSSystemExtensionRequest, didFailWithError error: Error) {
            finish(nil)
        }

        func request(_ request: OSSystemExtensionRequest, foundProperties properties: [OSSystemExtensionProperties]) {
            let active = properties.filter { !$0.isUninstalling }
            if active.contains(where: { $0.isEnabled }) {
                finish("activated")
            } else if active.contains(where: { $0.isAwaitingUserApproval }) {
                finish("needs_approval")
            } else if active.isEmpty {
                finish("not_installed")
            } else {
                finish("disabled")
            }
        }
    }

    private func querySystemExtensionState(completion: @escaping (String?) -> Void) {
        let probe = ExtensionPropertiesProbe(onComplete: completion)
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.0) {
            probe.finish(nil)
        }
        DispatchQueue.main.async {
            let req = OSSystemExtensionRequest.propertiesRequest(
                forExtensionWithIdentifier: self.extensionIdentifier,
                queue: .main
            )
            req.delegate = probe
            OSSystemExtensionManager.shared.submitRequest(req)
        }
    }

    private func collectStatus(includeLivePing: Bool, completion: @escaping ([String: Any]) -> Void) {
        let env = bundleEnvironment()
        querySystemExtensionState { [weak self] probedState in
            guard let self else { return }
            NETransparentProxyManager.loadAllFromPreferences { [weak self] managers, _ in
                guard let self else { return }
                let manager = self.matchingManager(from: managers)
                let connStatus = manager?.connection.status ?? .invalid
                let statusStr = Self.vpnStatusString(connStatus)
                let isConnected = (connStatus == .connected)

                self.stateLock.lock()
                if let probedState {
                    if !(self.systemExtensionState == "activating" && probedState == "not_installed") {
                        self.systemExtensionState = probedState
                    }
                } else if manager != nil && (self.systemExtensionState == "unknown" || self.systemExtensionState == "activating") {
                    self.systemExtensionState = "activated"
                }
                let extState = self.systemExtensionState
                let errText = self.lastError
                self.stateLock.unlock()

                let extApproved = (extState == "activated")
                let awaitingApproval = (extState == "needs_approval" || extState == "disabled")

                var base: [String: Any] = [
                    "ok": true,
                    "supported": true,
                    "available": env.hasEmbeddedExt,
                    "inApplications": env.inApplications,
                    "bundlePath": env.bundlePath,
                    "extensionBundleId": self.extensionIdentifier,
                    "systemExtensionState": extState,
                    "extensionApproved": extApproved,
                    "needsApproval": awaitingApproval,
                    "configured": manager != nil,
                    "enabled": manager?.isEnabled ?? false,
                    "tunnelStatus": statusStr,
                    "running": isConnected,
                    "ready": env.hasEmbeddedExt && env.inApplications && (extApproved || (manager != nil && !awaitingApproval))
                ]
                if let errText { base["lastError"] = errText }

                guard includeLivePing, isConnected, let session = manager?.connection as? NETunnelProviderSession else {
                    completion(base)
                    return
                }

                let pingData = (try? JSONSerialization.data(withJSONObject: ["action": "ping"])) ?? Data()
                var responded = false
                let replyLock = NSLock()
                let finish: ([String: Any]?) -> Void = { live in
                    replyLock.lock()
                    if responded {
                        replyLock.unlock()
                        return
                    }
                    responded = true
                    replyLock.unlock()
                    if let live { base["live"] = live }
                    completion(base)
                }

                DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) {
                    finish(nil)
                }

                do {
                    try session.sendProviderMessage(pingData) { reply in
                        if let reply,
                           let obj = (try? JSONSerialization.jsonObject(with: reply)) as? [String: Any] {
                            finish(obj)
                        } else {
                            finish(nil)
                        }
                    }
                } catch {
                    finish(nil)
                }
            }
        }
    }

    // MARK: - System Extension Activation & Deactivation

    private func activateExtension(completion: @escaping (Result<String, Error>) -> Void) {
        let env = bundleEnvironment()
        guard env.hasEmbeddedExt else {
            completion(.failure(NSError(
                domain: "DJBridgeNetExt",
                code: 1001,
                userInfo: [NSLocalizedDescriptionKey: "当前应用包未内嵌已签名的网络扩展组件。"]
            )))
            return
        }
        guard env.inApplications else {
            completion(.failure(NSError(
                domain: "DJBridgeNetExt",
                code: 1002,
                userInfo: [NSLocalizedDescriptionKey: "macOS 系统要求主程序位于 /Applications（「应用程序」目录）才能启用系统网络扩展。"]
            )))
            return
        }

        stateLock.lock()
        activationWaiters.append(completion)
        let alreadyRunningRequest = (systemExtensionState == "activating")
        systemExtensionState = "activating"
        lastError = nil
        stateLock.unlock()

        if alreadyRunningRequest { return }

        DispatchQueue.main.async {
            let req = OSSystemExtensionRequest.activationRequest(
                forExtensionWithIdentifier: self.extensionIdentifier,
                queue: .main
            )
            req.delegate = self
            OSSystemExtensionManager.shared.submitRequest(req)
        }
    }

    private func finishActivationWaiters(_ result: Result<String, Error>) {
        stateLock.lock()
        let waiters = activationWaiters
        activationWaiters.removeAll()
        stateLock.unlock()
        for waiter in waiters {
            waiter(result)
        }
    }

    public func request(
        _ request: OSSystemExtensionRequest,
        actionForReplacingExtension existing: OSSystemExtensionProperties,
        withExtension ext: OSSystemExtensionProperties
    ) -> OSSystemExtensionRequest.ReplacementAction {
        return .replace
    }

    public func requestNeedsUserApproval(_ request: OSSystemExtensionRequest) {
        stateLock.lock()
        systemExtensionState = "needs_approval"
        stateLock.unlock()
        finishActivationWaiters(.success("needs_approval"))
    }

    public func request(_ request: OSSystemExtensionRequest, didFinishWithResult result: OSSystemExtensionRequest.Result) {
        let nextState = (result == .completed) ? "activated" : "reboot_required"
        stateLock.lock()
        systemExtensionState = nextState
        lastError = nil
        stateLock.unlock()
        finishActivationWaiters(.success(nextState))
    }

    public func request(_ request: OSSystemExtensionRequest, didFailWithError error: Error) {
        stateLock.lock()
        systemExtensionState = "failed"
        lastError = error.localizedDescription
        stateLock.unlock()
        finishActivationWaiters(.failure(error))
    }

    // MARK: - NETransparentProxyManager Lifecycle

    private func matchingManager(from managers: [NETransparentProxyManager]?) -> NETransparentProxyManager? {
        return managers?.first(where: { mgr in
            (mgr.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == extensionIdentifier
        })
    }

    private func ensureProxyManagerSaved(
        policyJson: String?,
        enable: Bool,
        completion: @escaping (Error?) -> Void
    ) {
        NETransparentProxyManager.loadAllFromPreferences { [weak self] managers, loadErr in
            guard let self else { return }
            if let loadErr {
                completion(loadErr)
                return
            }
            let manager = self.matchingManager(from: managers) ?? NETransparentProxyManager()
            let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
            proto.providerBundleIdentifier = self.extensionIdentifier
            proto.serverAddress = "127.0.0.1"
            var cfg = proto.providerConfiguration ?? [:]
            if let policyJson {
                cfg["policyJson"] = policyJson
            }
            proto.providerConfiguration = cfg
            manager.protocolConfiguration = proto
            manager.localizedDescription = "DJ Streaming Bridge"
            if enable || manager.isEnabled {
                manager.isEnabled = enable
            }

            manager.saveToPreferences { saveErr in
                if let saveErr {
                    completion(saveErr)
                    return
                }
                manager.loadFromPreferences { reloadErr in
                    completion(reloadErr)
                }
            }
        }
    }

    private func startTunnelWithPolicy(policyJson: String, completion: @escaping ([String: Any]) -> Void) {
        activateExtension { [weak self] actResult in
            guard let self else { return }
            switch actResult {
            case .failure(let err):
                completion([
                    "ok": false,
                    "code": self.errorCode(for: err),
                    "error": err.localizedDescription
                ])
            case .success(let extState):
                if extState == "needs_approval" {
                    completion([
                        "ok": false,
                        "code": "NEEDS_USER_APPROVAL",
                        "needsApproval": true,
                        "error": "请先在「系统设置 → 通用 → 登录项与扩展 → 网络扩展」中允许 DJ Streaming Bridge。"
                    ])
                    return
                }
                self.saveAndStartSession(policyJson: policyJson, completion: completion)
            }
        }
    }

    private func saveAndStartSession(policyJson: String, completion: @escaping ([String: Any]) -> Void) {
        NETransparentProxyManager.loadAllFromPreferences { [weak self] managers, loadErr in
            guard let self else { return }
            if let loadErr {
                completion(["ok": false, "code": "LOAD_PREFS_FAILED", "error": loadErr.localizedDescription])
                return
            }
            let manager = self.matchingManager(from: managers) ?? NETransparentProxyManager()
            let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
            proto.providerBundleIdentifier = self.extensionIdentifier
            proto.serverAddress = "127.0.0.1"
            var cfg = proto.providerConfiguration ?? [:]
            cfg["policyJson"] = policyJson
            proto.providerConfiguration = cfg
            manager.protocolConfiguration = proto
            manager.localizedDescription = "DJ Streaming Bridge"
            manager.isEnabled = true

            manager.saveToPreferences { saveErr in
                if let saveErr {
                    completion([
                        "ok": false,
                        "code": "VPN_CONFIG_DENIED",
                        "error": "未获得网络代理配置权限：" + saveErr.localizedDescription
                    ])
                    return
                }
                manager.loadFromPreferences { reloadErr in
                    if let reloadErr {
                        completion(["ok": false, "code": "RELOAD_PREFS_FAILED", "error": reloadErr.localizedDescription])
                        return
                    }
                    guard let session = manager.connection as? NETunnelProviderSession else {
                        completion(["ok": false, "code": "SESSION_UNAVAILABLE", "error": "无法创建透明代理会话"])
                        return
                    }

                    if session.status == .connected {
                        self.pushPolicyMessage(session: session, policyJson: policyJson) { pushErr in
                            if let pushErr {
                                completion(["ok": false, "code": "POLICY_UPDATE_FAILED", "error": pushErr.localizedDescription])
                            } else {
                                self.collectStatus(includeLivePing: true, completion: completion)
                            }
                        }
                        return
                    }

                    do {
                        try session.startTunnel(options: ["policyJson": policyJson as NSString])
                    } catch {
                        completion(["ok": false, "code": "START_TUNNEL_FAILED", "error": error.localizedDescription])
                        return
                    }

                    self.waitForConnected(session: session, timeoutSec: 6.0) { connected in
                        if connected {
                            self.pushPolicyMessage(session: session, policyJson: policyJson) { _ in
                                self.collectStatus(includeLivePing: true, completion: completion)
                            }
                        } else {
                            self.collectStatus(includeLivePing: false) { st in
                                var out = st
                                out["ok"] = false
                                out["code"] = "TUNNEL_CONNECT_TIMEOUT"
                                out["error"] = "透明代理隧道启动超时（当前状态：\(Self.vpnStatusString(session.status))）"
                                completion(out)
                            }
                        }
                    }
                }
            }
        }
    }

    private func updateLivePolicy(policyJson: String, completion: @escaping ([String: Any]) -> Void) {
        NETransparentProxyManager.loadAllFromPreferences { [weak self] managers, loadErr in
            guard let self else { return }
            if let loadErr {
                completion(["ok": false, "code": "LOAD_PREFS_FAILED", "error": loadErr.localizedDescription])
                return
            }
            guard let manager = self.matchingManager(from: managers) else {
                completion(["ok": false, "code": "NOT_CONFIGURED", "error": "透明代理尚未初始化"])
                return
            }
            if let proto = manager.protocolConfiguration as? NETunnelProviderProtocol {
                var cfg = proto.providerConfiguration ?? [:]
                cfg["policyJson"] = policyJson
                proto.providerConfiguration = cfg
                manager.protocolConfiguration = proto
            }
            manager.saveToPreferences { _ in
                guard let session = manager.connection as? NETunnelProviderSession, session.status == .connected else {
                    self.collectStatus(includeLivePing: false, completion: completion)
                    return
                }
                self.pushPolicyMessage(session: session, policyJson: policyJson) { err in
                    if let err {
                        completion(["ok": false, "code": "POLICY_UPDATE_FAILED", "error": err.localizedDescription])
                    } else {
                        self.collectStatus(includeLivePing: true, completion: completion)
                    }
                }
            }
        }
    }

    private func pushPolicyMessage(session: NETunnelProviderSession, policyJson: String, completion: @escaping (Error?) -> Void) {
        guard let msg = try? JSONSerialization.data(withJSONObject: [
            "action": "updatePolicy",
            "policyJson": policyJson
        ]) else {
            completion(nil)
            return
        }
        var finished = false
        let lock = NSLock()
        let finish: (Error?) -> Void = { err in
            lock.lock()
            if finished { lock.unlock(); return }
            finished = true
            lock.unlock()
            completion(err)
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 2.0) {
            finish(nil)
        }
        do {
            try session.sendProviderMessage(msg) { _ in
                finish(nil)
            }
        } catch {
            finish(error)
        }
    }

    private func waitForConnected(session: NETunnelProviderSession, timeoutSec: TimeInterval, completion: @escaping (Bool) -> Void) {
        let deadline = Date().addingTimeInterval(timeoutSec)
        func poll() {
            if session.status == .connected {
                completion(true)
                return
            }
            if session.status == .invalid || Date() >= deadline {
                completion(session.status == .connected)
                return
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) {
                poll()
            }
        }
        poll()
    }

    private func stopTunnelInternal(completion: @escaping (Error?) -> Void) {
        NETransparentProxyManager.loadAllFromPreferences { [weak self] managers, err in
            guard let self else { completion(err); return }
            guard let manager = self.matchingManager(from: managers) else {
                completion(nil)
                return
            }
            if let session = manager.connection as? NETunnelProviderSession,
               session.status == .connected || session.status == .connecting || session.status == .reasserting {
                if let disableMsg = try? JSONSerialization.data(withJSONObject: ["action": "disable"]) {
                    try? session.sendProviderMessage(disableMsg, responseHandler: nil)
                }
                session.stopTunnel()
            }
            if manager.isEnabled {
                manager.isEnabled = false
                manager.saveToPreferences { _ in
                    completion(nil)
                }
            } else {
                completion(nil)
            }
        }
    }

    private func deactivateExtension(completion: @escaping ([String: Any]) -> Void) {
        NETransparentProxyManager.loadAllFromPreferences { [weak self] managers, _ in
            guard let self else { return }
            let afterRemove = {
                DispatchQueue.main.async {
                    let req = OSSystemExtensionRequest.deactivationRequest(
                        forExtensionWithIdentifier: self.extensionIdentifier,
                        queue: .main
                    )
                    req.delegate = self
                    OSSystemExtensionManager.shared.submitRequest(req)
                }
                self.stateLock.lock()
                self.systemExtensionState = "deactivated"
                self.stateLock.unlock()
                completion(["ok": true, "deactivated": true])
            }
            guard let manager = self.matchingManager(from: managers) else {
                afterRemove()
                return
            }
            if let session = manager.connection as? NETunnelProviderSession {
                session.stopTunnel()
            }
            manager.removeFromPreferences { _ in
                afterRemove()
            }
        }
    }

    private func errorCode(for error: Error) -> String {
        let ns = error as NSError
        if ns.domain == "DJBridgeNetExt" && ns.code == 1002 {
            return "NOT_IN_APPLICATIONS"
        }
        if ns.domain == "DJBridgeNetExt" && ns.code == 1001 {
            return "NETEXT_MISSING"
        }
        if ns.domain == OSSystemExtensionErrorDomain {
            switch ns.code {
            case OSSystemExtensionError.unsupportedParentBundleLocation.rawValue:
                return "NOT_IN_APPLICATIONS"
            case OSSystemExtensionError.authorizationRequired.rawValue:
                return "AUTH_DENIED"
            default:
                return "SYSEXT_ERROR_\(ns.code)"
            }
        }
        return "NETEXT_ERROR"
    }

    private static func extractPolicyJson(from req: [String: Any]) -> String? {
        if let str = req["policyJson"] as? String, !str.isEmpty {
            return str
        }
        if let dict = req["policy"],
           let data = try? JSONSerialization.data(withJSONObject: dict),
           let str = String(data: data, encoding: .utf8) {
            return str
        }
        return nil
    }

    private static func vpnStatusString(_ status: NEVPNStatus) -> String {
        switch status {
        case .invalid: return "invalid"
        case .disconnected: return "disconnected"
        case .connecting: return "connecting"
        case .connected: return "connected"
        case .reasserting: return "reasserting"
        case .disconnecting: return "disconnecting"
        @unknown default: return "unknown"
        }
    }
}
