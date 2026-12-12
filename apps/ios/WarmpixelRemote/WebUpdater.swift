import CryptoKit
import Foundation

/// Ed25519-verified OTA web bundle hot-updater for iOS.
/// Fetches download/latest.json + latest.json.sig, verifies the signature with the
/// Rust Ed25519 verifier compiled into libwarmpixel_runtime.a, downloads and SHA-256-verifies
/// files.web (web-bundle.tar.gz), unpacks atomically into Application Support/web-ota/<version>,
/// and lets LocalServer switch roots live without requiring an App Store reinstall.
final class WebUpdater {
    static let shared = WebUpdater()

    // Hostname-only endpoint ensures full IPv6 / NAT64 compatibility (Apple App Review requirement).
    private let bases = [
        "https://remote.warmpix.com/download/",
    ]
    private let publicKeyBytes: [UInt8] = Array(Data(base64Encoded: "HsImpOTMiJUpwzNOeNUCd6EtlQBTqkA7kRTqKkHiRo8=") ?? Data())
    private let queue = DispatchQueue(label: "wpr.web-updater", qos: .utility)
    private let fm = FileManager.default
    private let otaBase: URL
    private var busy = false
    private var nextCheck: TimeInterval = 0

    private init() {
        let appSup = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory
        let dir = appSup.appendingPathComponent("web-ota", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        self.otaBase = dir
    }

    private var activeFile: URL { otaBase.appendingPathComponent("active.txt") }

    private var bundledVersion: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
    }

    private func installedOTAVersion() -> String? {
        guard let v = try? String(contentsOf: activeFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
              !v.isEmpty, Self.safeVersionName(v) else { return nil }
        let idx = otaBase.appendingPathComponent(v).appendingPathComponent("index.html")
        return fm.fileExists(atPath: idx.path) ? v : nil
    }

    /// Active effective web version (max of app bundle and verified OTA bundle).
    func effectiveVersion() -> String {
        if let ota = installedOTAVersion(), Self.isNewer(ota, than: bundledVersion) {
            return ota
        }
        return bundledVersion
    }

    /// Returns the verified OTA web root if newer than the bundled version; otherwise returns bundled.
    func initialRoot(bundled: URL) -> URL {
        if let ota = installedOTAVersion(), Self.isNewer(ota, than: bundledVersion) {
            return otaBase.appendingPathComponent(ota, isDirectory: true)
        }
        return bundled
    }

    func check(force: Bool = false, onUpdated: @escaping (URL, String) -> Void) {
        queue.async {
            let now = ProcessInfo.processInfo.systemUptime
            if self.busy || (!force && now < self.nextCheck) { return }
            self.busy = true
            defer { self.busy = false }
            if let (dir, ver) = self.doCheck() {
                self.nextCheck = ProcessInfo.processInfo.systemUptime + 600
                DispatchQueue.main.async { onUpdated(dir, ver) }
            } else {
                self.nextCheck = ProcessInfo.processInfo.systemUptime + 180
            }
        }
    }

    private func doCheck() -> (URL, String)? {
        var manifestObj: [String: Any]?
        var usedBase = ""
        for base in bases {
            guard let body = fetch(base + "latest.json", maxBytes: 1 << 20),
                  let sigData = fetch(base + "latest.json.sig", maxBytes: 512),
                  let sigStr = String(data: sigData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let sig = Data(base64Encoded: sigStr), sig.count == 64,
                  verifyEd25519(body: body, sig: sig),
                  let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { continue }
            manifestObj = json
            usedBase = base
            break
        }
        guard let man = manifestObj,
              let ver = man["version"] as? String, Self.safeVersionName(ver),
              Self.isNewer(ver, than: effectiveVersion()),
              let files = man["files"] as? [String: Any],
              let web = files["web"] as? [String: Any],
              let rawURL = web["url"] as? String,
              let sha = (web["sha256"] as? String)?.lowercased(), sha.count == 64,
              let size = (web["size"] as? NSNumber)?.intValue, size > 0, size <= 32 << 20 else {
            return nil
        }
        let dlURL = rawURL.hasPrefix("https://") ? rawURL : usedBase + rawURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard dlURL.hasPrefix("https://"),
              let archive = fetch(dlURL, maxBytes: size),
              archive.count == size,
              sha256Hex(archive) == sha,
              let tar = gunzip(archive, maxBytes: 48 << 20) else {
            return nil
        }
        let stage = otaBase.appendingPathComponent(".stage-\(ver)-\(UUID().uuidString)", isDirectory: true)
        let dest = otaBase.appendingPathComponent(ver, isDirectory: true)
        defer { try? fm.removeItem(at: stage) }
        do {
            try fm.createDirectory(at: stage, withIntermediateDirectories: true)
            guard extractTar(tar, into: stage) else { return nil }
            guard fm.fileExists(atPath: stage.appendingPathComponent("index.html").path) else { return nil }
            if fm.fileExists(atPath: dest.path) { try fm.removeItem(at: dest) }
            try fm.moveItem(at: stage, to: dest)
            try (ver + "\n").write(to: activeFile, atomically: true, encoding: .utf8)
            pruneOld(keeping: ver)
            return (dest, ver)
        } catch {
            return nil
        }
    }

    private func pruneOld(keeping active: String) {
        guard let items = try? fm.contentsOfDirectory(at: otaBase, includingPropertiesForKeys: nil) else { return }
        for item in items {
            let name = item.lastPathComponent
            if name == "active.txt" || name == active || name.hasPrefix(".stage-") { continue }
            try? fm.removeItem(at: item)
        }
    }

    private final class FetchBox: @unchecked Sendable {
        private let lock = NSLock()
        private var data: Data?
        private var timedOut = false

        func store(_ d: Data) {
            lock.lock()
            if !timedOut { data = d }
            lock.unlock()
        }

        func cancel() {
            lock.lock()
            timedOut = true
            data = nil
            lock.unlock()
        }

        func take() -> Data? {
            lock.lock()
            defer { lock.unlock() }
            return data
        }
    }

    private func fetch(_ urlStr: String, maxBytes: Int) -> Data? {
        guard let url = URL(string: urlStr), url.scheme == "https" else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        let sem = DispatchSemaphore(value: 0)
        let box = FetchBox()
        let task = URLSession.shared.dataTask(with: req) { data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  let d = data, d.count <= maxBytes else { return }
            box.store(d)
        }
        task.resume()
        if sem.wait(timeout: .now() + 25) == .timedOut {
            box.cancel()
            task.cancel()
            return nil
        }
        return box.take()
    }

    private func verifyEd25519(body: Data, sig: Data) -> Bool {
        guard publicKeyBytes.count == 32, sig.count == 64, !body.isEmpty else { return false }
        return publicKeyBytes.withUnsafeBufferPointer { keyBuf in
            body.withUnsafeBytes { msgBuf in
                sig.withUnsafeBytes { sigBuf in
                    wpr_verify_ed25519(
                        keyBuf.baseAddress,
                        msgBuf.bindMemory(to: UInt8.self).baseAddress,
                        body.count,
                        sigBuf.bindMemory(to: UInt8.self).baseAddress
                    ) == 1
                }
            }
        }
    }

    private func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func gunzip(_ data: Data, maxBytes: Int) -> Data? {
        guard !data.isEmpty else { return nil }
        var stream = z_stream()
        guard inflateInit2_(&stream, 15 + 32, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return nil }
        defer { inflateEnd(&stream) }
        var out = Data()
        let chunk = 65536
        var buf = [UInt8](repeating: 0, count: chunk)
        let ok: Bool = data.withUnsafeBytes { raw in
            guard let base = raw.bindMemory(to: Bytef.self).baseAddress else { return false }
            stream.next_in = UnsafeMutablePointer(mutating: base)
            stream.avail_in = uInt(data.count)
            while true {
                let status: Int32 = buf.withUnsafeMutableBufferPointer { dst in
                    stream.next_out = dst.baseAddress
                    stream.avail_out = uInt(chunk)
                    return inflate(&stream, Z_NO_FLUSH)
                }
                let produced = chunk - Int(stream.avail_out)
                if produced > 0 {
                    if out.count + produced > maxBytes { return false }
                    out.append(buf, count: produced)
                }
                if status == Z_STREAM_END { return true }
                if status != Z_OK { return false }
            }
        }
        return ok ? out : nil
    }

    private func extractTar(_ tar: Data, into root: URL) -> Bool {
        let total = tar.count
        var off = 0
        var filesExtracted = 0
        let rootPath = root.standardizedFileURL.path + "/"
        while off + 512 <= total {
            let hdr = tar.subdata(in: off..<(off + 512))
            off += 512
            if hdr.allSatisfy({ $0 == 0 }) { break }
            let namePart = tarString(hdr, 0, 100)
            let prefixPart = tarString(hdr, 345, 155)
            let rawPath = prefixPart.isEmpty ? namePart : (prefixPart + "/" + namePart)
            let sizeStr = tarString(hdr, 124, 12).trimmingCharacters(in: .whitespacesAndNewlines)
            let fileSize = Int(sizeStr, radix: 8) ?? 0
            let typeFlag = hdr[156]
            let remaining = total - off
            guard fileSize >= 0, fileSize <= remaining else { return false }
            let rem = fileSize % 512
            let pad = rem == 0 ? 0 : (512 - rem)
            guard pad <= remaining - fileSize else { return false }
            let padded = fileSize + pad
            let payload = tar.subdata(in: off..<(off + fileSize))
            off += padded
            // Skip PAX extended headers (x/g) and AppleDouble metadata files.
            if typeFlag == UInt8(ascii: "x") || typeFlag == UInt8(ascii: "g") { continue }
            var clean = rawPath
            while clean.hasPrefix("./") { clean = String(clean.dropFirst(2)) }
            clean = clean.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if clean.isEmpty || clean == "." { continue }
            let comps = clean.split(separator: "/")
            if comps.contains("..") || comps.contains(".") || comps.contains(where: { $0.hasPrefix("._") }) { continue }
            let target = root.appendingPathComponent(clean).standardizedFileURL
            guard target.path.hasPrefix(rootPath) else { return false }
            if typeFlag == UInt8(ascii: "5") {
                try? fm.createDirectory(at: target, withIntermediateDirectories: true)
            } else if typeFlag == 0 || typeFlag == UInt8(ascii: "0") {
                filesExtracted += 1
                if filesExtracted > 512 { return false }
                do {
                    try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try payload.write(to: target, options: .atomic)
                } catch {
                    return false
                }
            }
        }
        return filesExtracted > 0
    }

    private func tarString(_ hdr: Data, _ start: Int, _ len: Int) -> String {
        let slice = hdr.subdata(in: start..<(start + len))
        let end = slice.firstIndex(of: 0) ?? slice.count
        return String(data: slice.subdata(in: 0..<end), encoding: .utf8) ?? ""
    }

    private static func safeVersionName(_ v: String) -> Bool {
        !v.isEmpty && v.count <= 32 && v.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) || $0 == "." || $0 == "-" }
    }

    private static func versionParts(_ v: String) -> [Int] {
        let base = v.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "vV"))
        let core = base.split(separator: "-", maxSplits: 1).first.map(String.init) ?? base
        let nums = core.split(separator: ".").prefix(3).map { Int($0) ?? 0 }
        return nums + Array(repeating: 0, count: max(0, 3 - nums.count))
    }

    static func isNewer(_ a: String, than b: String) -> Bool {
        let pa = versionParts(a), pb = versionParts(b)
        for i in 0..<3 where pa[i] != pb[i] { return pa[i] > pb[i] }
        return false
    }
}
