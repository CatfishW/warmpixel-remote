import Foundation

// Rust serves the web bundle with bounded workers and supports atomic root swaps for signed OTA updates.
// Process-wide state keeps start() idempotent across UIScene disconnect/reconnect cycles.
final class LocalServer {
    private static let lock = NSLock()
    private static var activePort: UInt16 = 0
    private static var activeRoot: URL?

    private var root: URL
    private(set) var port: UInt16 = 0

    init(root: URL) { self.root = root }

    func start(ready: (UInt16) -> Void) {
        Self.lock.lock()
        let resolvedPort: UInt16
        if Self.activePort != 0 {
            if Self.activeRoot != root {
                if root.path.withCString({ wpr_set_assets_root($0) == 1 }) {
                    Self.activeRoot = root
                }
            }
            resolvedPort = Self.activePort
        } else {
            let saved = UserDefaults.standard.integer(forKey: "assetServerPort")
            let p = root.path.withCString { wpr_start_assets($0, UInt16(exactly: saved) ?? 0) }
            if p != 0 {
                Self.activePort = p
                Self.activeRoot = root
                UserDefaults.standard.set(Int(p), forKey: "assetServerPort")
            }
            resolvedPort = p
        }
        Self.lock.unlock()

        port = resolvedPort
        guard port != 0 else { return }
        ready(port)
    }

    @discardableResult
    func switchRoot(_ newRoot: URL) -> Bool {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        let ok = newRoot.path.withCString { wpr_set_assets_root($0) == 1 }
        if ok {
            root = newRoot
            Self.activeRoot = newRoot
        }
        return ok
    }
}
