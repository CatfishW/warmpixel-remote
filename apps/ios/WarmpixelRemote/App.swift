import AVFoundation
import Darwin
import UIKit
import WebKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        signal(SIGPIPE, SIG_IGN)
        // Configure playback category upfront; activate only during live remote sessions.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.mixWithOthers])
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

@objc(SceneDelegate)
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private weak var webController: WebController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let hz = windowScene.screen.maximumFramesPerSecond
        let controller = WebController(initialRefreshHz: hz)
        let w = UIWindow(windowScene: windowScene)
        w.rootViewController = controller
        w.makeKeyAndVisible()
        window = w
        webController = controller
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        let hz = (scene as? UIWindowScene)?.screen.maximumFramesPerSecond
        webController?.handleSceneDidBecomeActive(refreshHz: hz)
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        webController?.teardown()
        webController = nil
        window = nil
    }
}

/// Weak proxy breaking WKUserContentController -> handler strong reference cycles.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Enumerate active non-loopback private IPv4 addresses (Wi-Fi / LAN / Tailscale)
/// so same-Wi-Fi WebRTC can pair real IPv4 host candidates alongside *.local mDNS.
private func localLanIPv4s() -> [String] {
    var result: [String] = []
    var seen = Set<String>()
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return result }
    defer { freeifaddrs(ifaddr) }
    var ptr: UnsafeMutablePointer<ifaddrs>? = first
    while let cur = ptr {
        defer { ptr = cur.pointee.ifa_next }
        let flags = Int32(cur.pointee.ifa_flags)
        guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
              let ifaName = cur.pointee.ifa_name,
              let sa = cur.pointee.ifa_addr,
              sa.pointee.sa_family == UInt8(AF_INET),
              Int(sa.pointee.sa_len) >= MemoryLayout<sockaddr_in>.size else { continue }
        let name = String(cString: ifaName)
        if name.hasPrefix("awdl") || name.hasPrefix("llw") || name.hasPrefix("anpi") || name.hasPrefix("lo") { continue }
        var addr = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
        var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        guard inet_ntop(AF_INET, &addr, &buf, socklen_t(INET_ADDRSTRLEN)) != nil else { continue }
        let ip = String(cString: buf)
        let octets = ip.split(separator: ".").compactMap { Int($0) }
        guard octets.count == 4 else { continue }
        let isPrivate = octets[0] == 10
            || (octets[0] == 192 && octets[1] == 168)
            || (octets[0] == 172 && (16...31).contains(octets[1]))
            || (octets[0] == 100 && (64...127).contains(octets[1]))
        if isPrivate && !seen.contains(ip) {
            seen.insert(ip)
            result.append(ip)
        }
    }
    return result
}

/// Full-screen WKWebView hosting the Warmpixel web client, plus native bridges:
/// keep-awake during sessions, crisp Taptic haptics, LAN IP & ProMotion Hz exposure, immersive mode.
final class WebController: UIViewController, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    private var web: WKWebView?
    private var server: LocalServer?
    private var immersive = false
    private var pendingReload = false
    private var refreshHz: Int
    private let lightHaptic = UIImpactFeedbackGenerator(style: .light)
    private let mediumHaptic = UIImpactFeedbackGenerator(style: .medium)
    private let heavyHaptic = UIImpactFeedbackGenerator(style: .heavy)
    private let paperBg = UIColor(red: 0.953, green: 0.918, blue: 0.847, alpha: 1)

    init(initialRefreshHz: Int = 60) {
        self.refreshHz = initialRefreshHz > 0 ? initialRefreshHz : 60
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = paperBg
        lightHaptic.prepare()
        mediumHaptic.prepare()
        heavyHaptic.prepare()
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: "wpr")
        let ipsJson = (try? String(data: JSONSerialization.data(withJSONObject: localLanIPv4s()), encoding: .utf8)) ?? "[]"
        let hz = currentRefreshHz()
        // Let the page know it runs inside the native shell and share Wi-Fi IPv4 + real ProMotion Hz.
        cfg.userContentController.addUserScript(WKUserScript(
            source: "window.__wprNative = 'ios'; window.__wprLanIPs = \(ipsJson); window.__wprRefreshHz = \(hz);",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        let wv = WKWebView(frame: view.bounds, configuration: cfg)
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.bounces = false
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.uiDelegate = self
        wv.navigationDelegate = self
        #if DEBUG
        if #available(iOS 16.4, *) { wv.isInspectable = true }
        #endif
        view.addSubview(wv)
        web = wv
        guard let bundled = Bundle.main.resourceURL?.appendingPathComponent("web") else { return }
        let initialRoot = WebUpdater.shared.initialRoot(bundled: bundled)
        let s = LocalServer(root: initialRoot)
        server = s
        s.start { [weak self] port in
            guard let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
            self?.web?.load(URLRequest(url: url))
            self?.checkWebHotUpdate()
        }
    }

    func teardown() {
        if immersive {
            UIApplication.shared.isIdleTimerDisabled = false
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            immersive = false
        }
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "wpr")
        web?.uiDelegate = nil
        web?.navigationDelegate = nil
    }

    private func currentRefreshHz(overrideHz: Int? = nil) -> Int {
        if let hz = overrideHz, hz > 0 {
            refreshHz = hz
            return hz
        }
        if let hz = viewIfLoaded?.window?.windowScene?.screen.maximumFramesPerSecond, hz > 0 {
            refreshHz = hz
            return hz
        }
        return refreshHz > 0 ? refreshHz : 60
    }

    private func pushLanIPs() {
        let ipsJson = (try? String(data: JSONSerialization.data(withJSONObject: localLanIPv4s()), encoding: .utf8)) ?? "[]"
        web?.evaluateJavaScript("window.__wprLanIPs = \(ipsJson);", completionHandler: nil)
    }

    private func pushRefreshHz(_ overrideHz: Int? = nil) {
        let hz = currentRefreshHz(overrideHz: overrideHz)
        web?.evaluateJavaScript(
            "window.__wprRefreshHz = \(hz); window.dispatchEvent(new CustomEvent('wpr-refresh-hz',{detail:\(hz)}));",
            completionHandler: nil
        )
    }

    private func checkWebHotUpdate() {
        WebUpdater.shared.check(force: false) { [weak self] newRoot, _ in
            guard let self = self else { return }
            guard self.server?.switchRoot(newRoot) == true else { return }
            if self.immersive {
                self.pendingReload = true
            } else {
                self.reloadWebBundle()
            }
        }
    }

    private func reloadWebBundle() {
        guard let port = server?.port, port != 0,
              let url = URL(string: "http://127.0.0.1:\(port)/") else { return }
        pendingReload = false
        let types: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
        WKWebsiteDataStore.default().removeData(ofTypes: types, modifiedSince: .distantPast) { [weak self] in
            self?.web?.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func handleSceneDidBecomeActive(refreshHz hz: Int? = nil) {
        guard isViewLoaded else { return }
        pushLanIPs()
        pushRefreshHz(hz)
        lightHaptic.prepare()
        mediumHaptic.prepare()
        checkWebHotUpdate()
        web?.evaluateJavaScript("window.dispatchEvent(new Event('wpr-app-resume'))", completionHandler: nil)
        guard immersive else { return }
        try? AVAudioSession.sharedInstance().setActive(true)
        // Resume inline WebRTC <video> playback after returning from background/Control Center.
        web?.evaluateJavaScript("document.querySelectorAll('video').forEach(v=>{if(v.paused)v.play().catch(()=>{})})", completionHandler: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = action.request.url, u.scheme == "http", u.host == "127.0.0.1",
              u.port == Int(server?.port ?? 0) else { decisionHandler(.cancel); return }
        decisionHandler(.allow)
    }

    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let m = message.body as? [String: Any], let t = m["t"] as? String else { return }
        switch t {
        case "session":
            let on = (m["on"] as? Bool) ?? false
            UIApplication.shared.isIdleTimerDisabled = on
            immersive = on
            // Deliver the first contact directly during drags and camera turns.
            web?.scrollView.delaysContentTouches = !on
            if on {
                try? AVAudioSession.sharedInstance().setActive(true)
                pushLanIPs()
                pushRefreshHz()
            } else {
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
            // Avoid alpha compositing over the whole screen during high-FPS video playback.
            view.backgroundColor = on ? .black : paperBg
            web?.backgroundColor = on ? .black : .clear
            web?.isOpaque = on
            setNeedsStatusBarAppearanceUpdate()
            setNeedsUpdateOfHomeIndicatorAutoHidden()
            setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
            if !on && pendingReload { reloadWebBundle() }
        case "haptic":
            let ms = (m["ms"] as? NSNumber)?.intValue ?? 8
            if ms >= 20 {
                heavyHaptic.impactOccurred(intensity: 1.0)
                heavyHaptic.prepare()
            } else if ms >= 10 {
                mediumHaptic.impactOccurred(intensity: 0.9)
                mediumHaptic.prepare()
            } else {
                lightHaptic.impactOccurred(intensity: 0.95)
                lightHaptic.prepare()
            }
        case "copy":
            if let text = m["text"] as? String {
                UIPasteboard.general.string = text
            }
        default: break
        }
    }

    override var prefersStatusBarHidden: Bool { immersive }
    override var prefersHomeIndicatorAutoHidden: Bool { immersive }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { immersive ? .all : [] }

    // window.confirm / alert from the web UI — always invoke completionHandler even if presentation is unavailable.
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard presentedViewController == nil, viewIfLoaded?.window != nil else {
            completionHandler(false)
            return
        }
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard presentedViewController == nil, viewIfLoaded?.window != nil else {
            completionHandler()
            return
        }
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }
}
