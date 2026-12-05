import AVFoundation
import UIKit
import WebKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? AVAudioSession.sharedInstance().setActive(true)
        let w = UIWindow(frame: UIScreen.main.bounds)
        w.rootViewController = WebController()
        w.makeKeyAndVisible()
        window = w
        return true
    }
}

/// Full-screen WKWebView hosting the Warmpixel web client, plus a tiny native
/// bridge: keep-awake during sessions, haptics, immersive mode.
final class WebController: UIViewController, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    private var web: WKWebView!
    private var server: LocalServer?
    private var immersive = false
    private let haptic = UIImpactFeedbackGenerator(style: .light)
    private let paperBg = UIColor(red: 0.953, green: 0.918, blue: 0.847, alpha: 1)

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = paperBg
        haptic.prepare()
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(self, name: "wpr")
        // Let the page know it runs inside the native shell.
        cfg.userContentController.addUserScript(WKUserScript(source: "window.__wprNative = 'ios';", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web = WKWebView(frame: view.bounds, configuration: cfg)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.isOpaque = false
        web.backgroundColor = .clear
        web.uiDelegate = self
        web.navigationDelegate = self
        #if DEBUG
        if #available(iOS 16.4, *) { web.isInspectable = true }
        #endif
        view.addSubview(web)
        NotificationCenter.default.addObserver(self, selector: #selector(appBecameActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        let root = Bundle.main.resourceURL!.appendingPathComponent("web")
        let s = LocalServer(root: root)
        server = s
        s.start { [weak self] port in
            self?.web.load(URLRequest(url: URL(string: "http://127.0.0.1:\(port)/")!))
        }
    }

    @objc private func appBecameActive() {
        guard immersive else { return }
        try? AVAudioSession.sharedInstance().setActive(true)
        // Resume inline WebRTC <video> playback after returning from background/Control Center.
        web.evaluateJavaScript("document.querySelectorAll('video').forEach(v=>{if(v.paused)v.play().catch(()=>{})})", completionHandler: nil)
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
            // Avoid alpha compositing over the whole screen during high-FPS video playback.
            view.backgroundColor = on ? .black : paperBg
            web.backgroundColor = on ? .black : .clear
            web.isOpaque = on
            setNeedsStatusBarAppearanceUpdate()
            setNeedsUpdateOfHomeIndicatorAutoHidden()
            setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
        case "haptic":
            haptic.impactOccurred()
            haptic.prepare()
        default: break
        }
    }

    override var prefersStatusBarHidden: Bool { immersive }
    override var prefersHomeIndicatorAutoHidden: Bool { immersive }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { immersive ? .all : [] }

    // window.confirm / alert from the web UI
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }
}
