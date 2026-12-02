import Foundation

// Rust serves the read-only bundle with bounded workers and streams large assets.
final class LocalServer {
    private let root: URL
    private(set) var port: UInt16 = 0

    init(root: URL) { self.root = root }

    func start(ready: (UInt16) -> Void) {
        let saved = UserDefaults.standard.integer(forKey: "assetServerPort")
        port = root.path.withCString { wpr_start_assets($0, UInt16(exactly: saved) ?? 0) }
        guard port != 0 else { return }
        UserDefaults.standard.set(Int(port), forKey: "assetServerPort")
        ready(port)
    }
}
