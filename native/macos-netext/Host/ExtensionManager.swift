import Foundation
import SystemExtensions

final class ExtensionManager: NSObject, OSSystemExtensionRequestDelegate {
    let identifier: String
    var status = "unsupported"
    var onChange: ((String) -> Void)?

    init(identifier: String) {
        self.identifier = identifier
    }

    func activate() {
        submit(.activationRequest(forExtensionWithIdentifier: identifier, queue: .main))
    }

    func deactivate() {
        submit(.deactivationRequest(forExtensionWithIdentifier: identifier, queue: .main))
    }

    private func submit(_ request: OSSystemExtensionRequest) {
        request.delegate = self
        status = "pending"
        onChange?(status)
        OSSystemExtensionManager.shared.submitRequest(request)
    }

    func request(_ request: OSSystemExtensionRequest, didFinishWithResult result: OSSystemExtensionRequest.Result) {
        status = result == .completed ? "pass" : "pending"
        onChange?(status)
    }

    func request(_ request: OSSystemExtensionRequest, didFailWithError error: Error) {
        status = "unsupported"
        onChange?(status)
    }

    func requestNeedsUserApproval(_ request: OSSystemExtensionRequest) {
        status = "pending"
        onChange?(status)
    }

    func request(_ request: OSSystemExtensionRequest, actionForReplacingExtension existing: OSSystemExtensionProperties, withExtension replacement: OSSystemExtensionProperties) -> OSSystemExtensionRequest.ReplacementAction {
        _ = existing
        _ = replacement
        return .replace
    }
}
