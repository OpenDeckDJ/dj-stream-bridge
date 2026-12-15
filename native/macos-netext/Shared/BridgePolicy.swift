import Foundation

public enum FlowDecision: String, Codable {
    case ignore
    case redirect
}

public struct BridgePolicy: Codable {
    public var schemaVersion: Int
    public var allowedSigningIdentifiers: [String]
    public var excludedSigningIdentifiers: [String]

    public static let current = BridgePolicy(
        schemaVersion: 1,
        allowedSigningIdentifiers: [],
        excludedSigningIdentifiers: []
    )

    public func decide(signingIdentifier: String?, auditTokenPresent: Bool) -> FlowDecision {
        guard auditTokenPresent, let signingIdentifier, !signingIdentifier.isEmpty else { return .ignore }
        let normalized = signingIdentifier.lowercased()
        if normalized.hasPrefix("com.apple.") { return .ignore }
        if normalized.contains("rekordboxagent") { return .ignore }
        if normalized == "com.google.chrome" || normalized == "com.google.chrome.helper" { return .ignore }
        if excludedSigningIdentifiers.contains(where: { $0.caseInsensitiveCompare(signingIdentifier) == .orderedSame }) {
            return .ignore
        }
        if allowedSigningIdentifiers.contains(where: { $0.caseInsensitiveCompare(signingIdentifier) == .orderedSame }) {
            return .redirect
        }
        return .ignore
    }
}
