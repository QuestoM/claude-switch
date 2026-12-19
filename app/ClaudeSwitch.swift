// Claude Switch.app: a thin AppKit + WKWebView shell over the local claude-switch
// panel server (`claude-switch ui --serve`). See docs/ui-contract.md section 5.
//
// Modes:
//   (none)                 normal window app, single instance
//   --snapshot <png> ...   render the page off-screen and write a PNG, then exit
//   --trash <abs path>     move one path to the Trash, print JSON, exit
//   --version | --paths    print bundle facts, exit
//   --build-iconset <dir>  build-time helper: draw the icon PNGs (used by build.sh)
//   --build-swap <a> <b>   build-time helper: atomically swap two paths (used by build.sh)

import AppKit
import WebKit
import Darwin

let processT0 = Date()   // first statement of main: the start instant for timing

// MARK: - Constants and small helpers

let kBundleID = "local.claude-switch.panel"
let kProtectedPath = "/Users/home/Code/questo/neocortex"
let kSanePATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
let env = ProcessInfo.processInfo.environment

func msSince(_ d: Date) -> Int { Int((Date().timeIntervalSince(d) * 1000).rounded()) }

/// The real process start instant (kernel), for traces; falls back to processT0.
func kernelStart() -> Date {
    var kp = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    if sysctl(&mib, 4, &kp, &size, nil, 0) == 0 {
        let tv = kp.kp_proc.p_un.__p_starttime
        if tv.tv_sec > 0 { return Date(timeIntervalSince1970: Double(tv.tv_sec) + Double(tv.tv_usec) / 1e6) }
    }
    return processT0
}

func trace(_ s: String) {
    guard env["CS_TRACE"] != nil else { return }
    FileHandle.standardError.write("[cs \(msSince(kernelStart())) ms] \(s)\n".data(using: .utf8)!)
}

func jsonEscape(_ s: String) -> String {
    var o = "\""
    for u in s.unicodeScalars {
        switch u {
        case "\"": o += "\\\""
        case "\\": o += "\\\\"
        case "\n": o += "\\n"
        case "\r": o += "\\r"
        case "\t": o += "\\t"
        default:
            if u.value < 0x20 { o += String(format: "\\u%04x", u.value) } else { o.unicodeScalars.append(u) }
        }
    }
    return o + "\""
}

/// Ordered JSON object from (key, value) pairs; values: String, Bool, Int, Double, nil (null).
func jsonObject(_ pairs: [(String, Any?)]) -> String {
    let body = pairs.map { k, v -> String in
        let val: String
        switch v {
        case nil: val = "null"
        case let b as Bool: val = b ? "true" : "false"
        case let i as Int: val = String(i)
        case let d as Double: val = String(d)
        case let s as String: val = jsonEscape(s)
        default: val = jsonEscape(String(describing: v!))
        }
        return jsonEscape(k) + ":" + val
    }
    return "{" + body.joined(separator: ",") + "}"
}

func printLine(_ s: String) {
    FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
}

// One result line per process: the main thread and the watchdog race for this lock.
let resultLock = NSLock()

/// Ends the process for certain. exit() runs atexit handlers and framework teardown, and
/// one such run sat for about 30 minutes after printing its result at load above 100;
/// _exit() does not wait on anything.
func hardExit(_ code: Int32) -> Never {
    fflush(stdout); fflush(stderr)
    _exit(code)
}

func finish(ok: Bool, _ pairs: [(String, Any?)]) -> Never {
    guard resultLock.try() else { sleep(5); hardExit(1) }   // the watchdog is already exiting
    printLine(jsonObject([("ok", ok)] + pairs))
    hardExit(ok ? 0 : 1)
}

// State the watchdog needs when the main run loop is stuck.
var watchdogDemoPgid: pid_t = 0
var watchdogDemoDir: String? = nil
var watchdogTimer: DispatchSourceTimer? = nil

/// Arms a background timer that prints a failure and exits even when the main thread is blocked.
/// A private demo server is killed first.
func armWatchdog(ms: Int, error: String) {
    let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
    t.schedule(deadline: .now() + .milliseconds(ms))
    t.setEventHandler {
        guard resultLock.try() else { sleep(5); hardExit(1) }
        if watchdogDemoPgid > 0 {
            kill(-watchdogDemoPgid, SIGTERM)
            usleep(300_000)
            kill(-watchdogDemoPgid, SIGKILL)
        }
        if let d = watchdogDemoDir { try? FileManager.default.removeItem(atPath: d) }
        printLine(jsonObject([("ok", false), ("error", error)]))
        hardExit(1)
    }
    t.resume()
    watchdogTimer = t
}

enum Info {
    static var dict: [String: Any] { Bundle.main.infoDictionary ?? [:] }
    static var version: String { dict["CFBundleShortVersionString"] as? String ?? "0.0.0" }
    static var nodePath: String? { dict["CSNodePath"] as? String }
    static var repoPath: String? { dict["CSRepoPath"] as? String }

    static let stableNodes = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]

    /// CSNodePath when it is executable; otherwise the first executable stable location
    /// (a Cellar path baked in at build time vanishes at the next `brew upgrade`); else nil.
    static var resolvedNode: String? {
        let fm = FileManager.default
        if let n = nodePath, fm.isExecutableFile(atPath: n) { return n }
        return stableNodes.first { fm.isExecutableFile(atPath: $0) }
    }
}

func homeDir() -> String { FileManager.default.homeDirectoryForCurrentUser.path }

func stateDir() -> String {
    if let d = env["CLAUDE_SWITCH_DIR"], !d.isEmpty { return d }
    return homeDir() + "/.claude-switch"
}

// MARK: - Server location (contract section 5)

struct ServerInfo {
    let pid: Int?
    let port: Int
    let token: String

    func url(screen: String?) -> URL? {
        var c = URLComponents()
        c.scheme = "http"; c.host = "127.0.0.1"; c.port = port; c.path = "/"
        var items = [URLQueryItem(name: "t", value: token)]
        if let s = screen { items.append(URLQueryItem(name: "screen", value: s)) }
        c.queryItems = items
        return c.url
    }
}

func readUIJSON(_ path: String) -> ServerInfo? {
    guard let data = FileManager.default.contents(atPath: path),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let port = (obj["port"] as? NSNumber)?.intValue, port > 0, port < 65536,
          let token = obj["token"] as? String, !token.isEmpty else { return nil }
    return ServerInfo(pid: (obj["pid"] as? NSNumber)?.intValue, port: port, token: token)
}

let pingSession: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 0.4
    c.timeoutIntervalForResource = 0.4
    c.connectionProxyDictionary = [:]
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: c)
}()

/// GET /api/ping with the token; true only on HTTP 200 within 400 ms. Blocking; never call on main.
func ping(_ s: ServerInfo) -> Bool {
    guard let url = URL(string: "http://127.0.0.1:\(s.port)/api/ping") else { return false }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 0.4)
    req.setValue(s.token, forHTTPHeaderField: "x-cs-token")
    let sem = DispatchSemaphore(value: 0)
    var ok = false
    let task = pingSession.dataTask(with: req) { _, resp, _ in
        ok = (resp as? HTTPURLResponse)?.statusCode == 200
        sem.signal()
    }
    task.resume()
    if sem.wait(timeout: .now() + 0.45) == .timedOut { task.cancel(); return false }
    return ok
}

struct LocateFailure: Error {
    let command: String
    let reason: String
}

struct Located {
    let server: ServerInfo
    let spawned: Bool
}

final class ServerLocator {
    let node: String
    let repo: String
    let dir: String          // the CLAUDE_SWITCH_DIR the server uses
    let demo: Bool
    private(set) var childPid: pid_t = 0

    init(node: String, repo: String, dir: String, demo: Bool) {
        self.node = node; self.repo = repo; self.dir = dir; self.demo = demo
    }

    var argv: [String] {
        var a = [node, repo + "/bin/claude-switch.js", "ui", "--serve"]
        if demo { a += ["--demo", "--port", "0"] }
        return a
    }

    var commandLine: String {
        let quoted = argv.map { $0.contains(" ") ? "'\($0)'" : $0 }.joined(separator: " ")
        return demo || env["CLAUDE_SWITCH_DIR"] != nil ? "CLAUDE_SWITCH_DIR='\(dir)' " + quoted : quoted
    }

    /// Blocking. Reuses a live server unless `demo`; otherwise spawns one and polls for up to 8 s.
    func locate() -> Result<Located, LocateFailure> {
        let uiPath = dir + "/ui.json"
        // The real server writes a demo server's endpoint to ui-demo.json (src/ui/server.js uiFile);
        // the contract names ui.json. In demo mode both are read, ui-demo.json first.
        let demoPath = dir + "/ui-demo.json"
        func endpoint() -> ServerInfo? {
            if demo, let s = readUIJSON(demoPath), ping(s) { return s }
            if let s = readUIJSON(uiPath), ping(s) { return s }
            return nil
        }
        if !demo, let s = readUIJSON(uiPath), ping(s) { return .success(Located(server: s, spawned: false)) }
        guard FileManager.default.isExecutableFile(atPath: node) else {
            return .failure(LocateFailure(command: commandLine, reason: "node לא נמצא: \(node) אינו קיים או אינו בר הרצה, וגם אף אחד מאלה: \(Info.stableNodes.joined(separator: ", "))"))
        }
        guard FileManager.default.fileExists(atPath: repo + "/bin/claude-switch.js") else {
            return .failure(LocateFailure(command: commandLine, reason: "הקובץ לא נמצא: \(repo)/bin/claude-switch.js"))
        }
        let pid: pid_t
        switch spawnDetached() {
        case .failure(let e): return .failure(e)
        case .success(let p): pid = p
        }
        childPid = pid
        if demo { watchdogDemoPgid = pid }
        trace("spawned server pid \(pid)")
        let deadline = Date().addingTimeInterval(8)
        var childExit: Int32? = nil
        while Date() < deadline {
            if childExit == nil {
                var st: Int32 = 0
                if waitpid(pid, &st, WNOHANG) == pid {
                    let code = (st & 0x7f) == 0 ? (st >> 8) & 0xff : 128 + (st & 0x7f)
                    childExit = code
                    // Exit 0 can mean "another live server already answers"; keep polling then.
                    if code != 0 {
                        return .failure(LocateFailure(command: commandLine, reason: "השרת יצא מיד עם קוד \(code)"))
                    }
                }
            }
            if let s = endpoint() { return .success(Located(server: s, spawned: true)) }
            usleep(30_000)
        }
        return .failure(LocateFailure(command: commandLine, reason: "השרת לא ענה בתוך 8 שניות"))
    }

    private func spawnDetached() -> Result<pid_t, LocateFailure> {
        var attr: posix_spawnattr_t? = nil
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT
                                               | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK))
        posix_spawnattr_setpgroup(&attr, 0)   // its own process group
        var all = sigset_t(); sigfillset(&all)
        var none = sigset_t(); sigemptyset(&none)
        posix_spawnattr_setsigdefault(&attr, &all)
        posix_spawnattr_setsigmask(&attr, &none)

        var fa: posix_spawn_file_actions_t? = nil
        posix_spawn_file_actions_init(&fa)
        defer { posix_spawn_file_actions_destroy(&fa) }
        posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addchdir_np(&fa, "/")

        var envList = ["PATH=\(kSanePATH)", "HOME=\(homeDir())", "USER=\(env["USER"] ?? NSUserName())"]
        if demo || env["CLAUDE_SWITCH_DIR"] != nil { envList.append("CLAUDE_SWITCH_DIR=\(dir)") }

        let cArgs = argv.map { strdup($0) } + [nil]
        let cEnv = envList.map { strdup($0) } + [nil]
        defer { cArgs.forEach { free($0) }; cEnv.forEach { free($0) } }
        var pid: pid_t = 0
        let rc = posix_spawn(&pid, node, &fa, &attr, cArgs, cEnv)
        if rc != 0 {
            return .failure(LocateFailure(command: commandLine, reason: "ההפעלה נכשלה: \(String(cString: strerror(rc)))"))
        }
        return .success(pid)
    }

    /// Stops a server this locator spawned (demo mode): SIGTERM to its group, then SIGKILL after 2 s.
    func stopChild() {
        guard childPid > 0 else { return }
        kill(-childPid, SIGTERM)
        let until = Date().addingTimeInterval(2)
        var st: Int32 = 0
        while Date() < until {
            let r = waitpid(childPid, &st, WNOHANG)
            if r == childPid || (r == -1 && errno == ECHILD) { if kill(-childPid, 0) != 0 { childPid = 0; return } }
            usleep(20_000)
        }
        kill(-childPid, SIGKILL)
        _ = waitpid(childPid, &st, WNOHANG)
        childPid = 0
    }
    // (watchdogDemoPgid stays set: killing an already-gone group is harmless.)
}

func makeLocator(demo: Bool, demoDir: String?) -> Result<ServerLocator, LocateFailure> {
    guard Info.nodePath != nil, let repo = Info.repoPath else {
        return .failure(LocateFailure(command: "(Info.plist)", reason: "CSNodePath או CSRepoPath חסרים ב-Info.plist"))
    }
    // With no usable node, the missing CSNodePath is kept: a live server is still reused,
    // and locate() reports the missing path before it would spawn.
    let node = Info.resolvedNode ?? Info.nodePath!
    if node != Info.nodePath { trace("CSNodePath \(Info.nodePath!) missing; using \(node)") }
    return .success(ServerLocator(node: node, repo: repo, dir: demoDir ?? stateDir(), demo: demo))
}

// MARK: - Web view host: navigation policy and JavaScript panels

class WebHost: NSObject, WKNavigationDelegate, WKUIDelegate {
    var webView: WKWebView!
    var allowedPort: Int = -1
    let interactive: Bool
    weak var hostWindow: NSWindow?

    init(interactive: Bool) { self.interactive = interactive }

    func makeWebView(frame: NSRect, persistent: Bool) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = persistent ? .default() : .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        let wv = WKWebView(frame: frame, configuration: cfg)
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = false
        wv.allowsMagnification = true
        if #available(macOS 13.3, *) { wv.isInspectable = true }
        webView = wv
        return wv
    }

    func isOwn(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "http" && url.host == "127.0.0.1" && url.port == allowedPort
    }

    func handOut(_ url: URL, userInitiated: Bool) {
        guard interactive, userInitiated, url.scheme?.lowercased() == "https" else { return }
        NSWorkspace.shared.open(url)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if isOwn(url) || url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc" {
            decisionHandler(.allow); return
        }
        decisionHandler(.cancel)
        handOut(url, userInitiated: action.navigationType == .linkActivated)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .cancel)   // no downloads
    }

    // target=_blank and window.open: never a second web view.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if isOwn(url) { webView.load(action.request) }
            else { handOut(url, userInitiated: action.navigationType == .linkActivated || action.navigationType == .other) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard interactive, let w = hostWindow else { trace("alert (auto): \(message)"); completionHandler(); return }
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "אישור")
        a.beginSheetModal(for: w) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard interactive, let w = hostWindow else { trace("confirm (auto false): \(message)"); completionHandler(false); return }
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "אישור")
        a.addButton(withTitle: "ביטול")
        a.beginSheetModal(for: w) { r in completionHandler(r == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard interactive, let w = hostWindow else { completionHandler(nil); return }
        let a = NSAlert()
        a.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = defaultText ?? ""
        a.accessoryView = field
        a.addButton(withTitle: "אישור")
        a.addButton(withTitle: "ביטול")
        a.beginSheetModal(for: w) { r in completionHandler(r == .alertFirstButtonReturn ? field.stringValue : nil) }
    }
}

// MARK: - Normal mode

final class MainController: WebHost, NSApplicationDelegate, NSWindowDelegate {
    var window: NSWindow!
    let loadingLabel = NSTextField(labelWithString: "טוען...")
    var errorView: NSView?
    var pageShown = false
    var locating = false

    // CS_TIMING_FILE measurement (milliseconds since processT0)
    let timingFile = env["CS_TIMING_FILE"].flatMap { $0.hasPrefix("/") ? $0 : nil }
    var tWindow: Int?, tServer: Int?, tNav: Int?, tFinish: Int?
    var spawned = false
    var timingWritten = false

    init() { super.init(interactive: true) }

    // The window goes up as early as AppKit allows; the menu bar (about 40-60 ms, measured)
    // is built after it, in didFinishLaunching.
    func applicationWillFinishLaunching(_ n: Notification) {
        trace("willFinishLaunching at \(msSince(processT0)) ms after main")
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "claude-switch"
        window.contentMinSize = NSSize(width: 900, height: 600)
        window.isRestorable = false
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("ClaudeSwitchMainWindow")   // applies a saved frame when there is one
        hostWindow = window

        let content = NSView(frame: window.contentView!.bounds)
        content.autoresizingMask = [.width, .height]
        window.contentView = content
        loadingLabel.font = .systemFont(ofSize: 16)
        loadingLabel.textColor = .secondaryLabelColor
        loadingLabel.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(loadingLabel)
        NSLayoutConstraint.activate([loadingLabel.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                                     loadingLabel.centerYAnchor.constraint(equalTo: content.centerYAnchor)])

        trace("didFinishLaunching at \(msSince(processT0)) ms after main")
        window.makeKeyAndOrderFront(nil)
        // Also when launched without activation (direct exec, `open -g`): a window left behind
        // others is occluded, and WebKit then stops requestAnimationFrame (measured).
        window.orderFrontRegardless()
        window.display()
        tWindow = msSince(processT0)
        trace("window shown at \(tWindow!) ms after main")

        // The web view (and its WebContent process) is made after the window is up; this block is
        // queued before the locate result can be, so the view exists when the result arrives.
        DispatchQueue.main.async {
            let wv = self.makeWebView(frame: content.bounds, persistent: true)
            wv.autoresizingMask = [.width, .height]
            wv.isHidden = true   // never a blank web view: shown after the page finished loading
            content.addSubview(wv)
            trace("web view made at \(msSince(processT0)) ms after main")
        }
        startLocate()
    }

    func applicationDidFinishLaunching(_ n: Notification) {
        buildMenu()
        trace("menu built at \(msSince(processT0)) ms after main")
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ s: NSApplication) -> Bool { true }

    func startLocate() {
        guard !locating else { return }
        locating = true
        errorView?.removeFromSuperview(); errorView = nil
        loadingLabel.isHidden = false
        DispatchQueue.global(qos: .userInitiated).async {
            let result = makeLocator(demo: false, demoDir: nil).flatMap { $0.locate() }
            DispatchQueue.main.async { self.located(result) }
        }
    }

    func located(_ r: Result<Located, LocateFailure>) {
        locating = false
        switch r {
        case .failure(let f):
            trace("locate failed: \(f.reason)")
            showError(f)
            writeTiming(ready: nil)
        case .success(let l):
            tServer = msSince(processT0)
            spawned = l.spawned
            trace("server on port \(l.server.port) (spawned: \(l.spawned))")
            allowedPort = l.server.port
            guard let url = l.server.url(screen: nil) else { return }
            tNav = msSince(processT0)
            webView.load(URLRequest(url: url))
        }
    }

    func showError(_ f: LocateFailure) {
        webView.isHidden = true
        pageShown = false
        loadingLabel.isHidden = true
        errorView?.removeFromSuperview()
        let title = NSTextField(labelWithString: "לא ניתן להתחבר לשרת המקומי של claude-switch")
        title.font = .boldSystemFont(ofSize: 16)
        let reason = NSTextField(wrappingLabelWithString: f.reason)
        reason.alignment = .center
        let cmdTitle = NSTextField(labelWithString: "הפקודה שנכשלה:")
        let cmd = NSTextField(wrappingLabelWithString: f.command)
        cmd.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        cmd.isSelectable = true
        cmd.alignment = .left
        cmd.baseWritingDirection = .leftToRight
        let button = NSButton(title: "נסה שוב", target: self, action: #selector(retry(_:)))
        button.keyEquivalent = "\r"
        let stack = NSStackView(views: [title, reason, cmdTitle, cmd, button])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 12
        stack.userInterfaceLayoutDirection = .rightToLeft
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = window.contentView!
        content.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                                     stack.centerYAnchor.constraint(equalTo: content.centerYAnchor),
                                     stack.widthAnchor.constraint(lessThanOrEqualToConstant: 760),
                                     cmd.widthAnchor.constraint(lessThanOrEqualToConstant: 740)])
        errorView = stack
    }

    @objc func retry(_ sender: Any?) { startLocate() }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        tFinish = msSince(processT0)
        trace("didFinish; occlusionVisible=\(window.occlusionState.contains(.visible)) active=\(NSApp.isActive)")
        loadingLabel.isHidden = true
        errorView?.removeFromSuperview(); errorView = nil
        webView.isHidden = false
        pageShown = true
        if env["CS_TRACE"] != nil {
            webView.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(() => r(1))); return 1",
                                        arguments: [:], in: nil, in: .page) { _ in trace("first rAF after load") }
        }
        if timingFile != nil && !timingWritten { pollReady(since: Date()) }
    }

    func pollReady(since: Date) {
        webView.evaluateJavaScript("window.__csReady === true") { r, _ in
            if (r as? Bool) == true { trace("__csReady"); self.writeTiming(ready: msSince(processT0)); return }
            if Date().timeIntervalSince(since) > 20 { self.writeTiming(ready: nil); return }
            if env["CS_TRACE"] != nil && msSince(since) % 1000 < 35 {
                trace("not ready; occlusionVisible=\(self.window.occlusionState.contains(.visible)) level=\(self.window.level.rawValue) alpha=\(self.window.alphaValue) onScreen=\(self.window.isOnActiveSpace)")
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { self.pollReady(since: since) }
        }
    }

    func writeTiming(ready: Int?) {
        guard let path = timingFile, !timingWritten else { return }
        timingWritten = true
        let line = jsonObject([
            ("startedAtEpochMs", Int((processT0.timeIntervalSince1970 * 1000).rounded())),
            ("windowShownMs", tWindow), ("serverFoundMs", tServer), ("serverSpawned", spawned),
            ("navStartMs", tNav), ("didFinishMs", tFinish), ("readyMs", ready),
            // Why a page may never get ready: WebKit pauses a page whose window is not visible
            // (another Space, covered by other windows). A launch that is not activated can land there.
            ("windowVisible", window.occlusionState.contains(.visible)), ("onActiveSpace", window.isOnActiveSpace),
        ]) + "\n"
        let fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0o644)
        if fd >= 0 { _ = line.withCString { write(fd, $0, strlen($0)) }; close(fd) }
        if env["CS_EXIT_AFTER_READY"] == "1" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { NSApp.terminate(nil) }
        }
    }

    func failLoad(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }   // frame load interrupted by policy
        showError(LocateFailure(command: webView.url?.absoluteString.components(separatedBy: "?").first ?? "(page)",
                                reason: "טעינת הדף נכשלה: \(e.localizedDescription)"))
        writeTiming(ready: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failLoad(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failLoad(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { trace("web content terminated, reloading"); webView.reload() }

    // MARK: menu

    func buildMenu() {
        let main = NSMenu()
        func sub(_ title: String) -> NSMenu {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let m = NSMenu(title: title)
            item.submenu = m
            main.addItem(item)
            return m
        }
        let app = sub("Claude Switch")
        app.addItem(withTitle: "אודות Claude Switch", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "יציאה מ-Claude Switch", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let edit = sub("עריכה")
        edit.addItem(withTitle: "העתק", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "הדבק", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "בחר הכל", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let view = sub("תצוגה")
        let refresh = NSMenuItem(title: "רענן נתונים", action: #selector(refreshData(_:)), keyEquivalent: "r")
        refresh.target = self
        view.addItem(refresh)
        view.addItem(.separator())
        for (i, (title, screen)) in [("חשבונות", "accounts"), ("סשנים", "sessions"),
                                     ("מחשב ודיסק", "machine"), ("פינוי", "free")].enumerated() {
            let item = NSMenuItem(title: title, action: #selector(showScreen(_:)), keyEquivalent: String(i + 1))
            item.target = self
            item.representedObject = screen
            view.addItem(item)
        }

        let win = sub("חלון")
        win.addItem(withTitle: "סגור", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        win.addItem(withTitle: "מזער", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        NSApp.mainMenu = main
        NSApp.windowsMenu = win
    }

    @objc func refreshData(_ sender: Any?) {
        if !pageShown { startLocate(); return }
        webView.evaluateJavaScript("window.csRefresh && window.csRefresh(); void 0", completionHandler: nil)
    }

    @objc func showScreen(_ sender: NSMenuItem) {
        guard pageShown, let s = sender.representedObject as? String else { return }
        webView.evaluateJavaScript("window.csShow && window.csShow('\(s)'); void 0", completionHandler: nil)
    }
}

// MARK: - Snapshot mode

struct SnapshotOptions {
    var png = ""
    var screen: String? = nil
    var demo = false
    var width = 1180
    var height = 800
    var scale = 1
    var appearance: NSAppearance.Name? = nil
    var timeoutMs = 15000
}

func parseSnapshot(_ a: [String]) -> SnapshotOptions {
    var o = SnapshotOptions()
    var i = 0
    func value() -> String {
        i += 1
        guard i < a.count else { finish(ok: false, [("error", "missing value for \(a[i - 1])")]) }
        return a[i]
    }
    func int(_ name: String, _ lo: Int, _ hi: Int) -> Int {
        guard let v = Int(value()), v >= lo, v <= hi else { finish(ok: false, [("error", "\(name) must be an integer in \(lo)...\(hi)")]) }
        return v
    }
    while i < a.count {
        switch a[i] {
        case "--snapshot": o.png = value()
        case "--screen":
            let s = value()
            guard ["accounts", "sessions", "machine", "free"].contains(s) else {
                finish(ok: false, [("error", "--screen must be accounts, sessions, machine or free")])
            }
            o.screen = s
        case "--demo": o.demo = true
        case "--width": o.width = int("--width", 320, 8000)
        case "--height": o.height = int("--height", 240, 8000)
        case "--scale": o.scale = int("--scale", 1, 3)
        case "--dark": o.appearance = .darkAqua
        case "--light": o.appearance = .aqua
        case "--timeout": o.timeoutMs = int("--timeout", 100, 600_000)
        default: finish(ok: false, [("error", "unknown argument: \(a[i])")])
        }
        i += 1
    }
    guard !o.png.isEmpty else { finish(ok: false, [("error", "--snapshot needs a PNG path")]) }
    if !o.png.hasPrefix("/") { o.png = FileManager.default.currentDirectoryPath + "/" + o.png }
    return o
}

final class SnapshotController: WebHost, NSApplicationDelegate {
    let o: SnapshotOptions
    var window: NSWindow!
    var locator: ServerLocator?
    var demoDir: String?
    var loadStart = Date()
    var done = false
    var finishedLoad = false
    var visibility = "unknown"
    var visibilityRetries = 0
    var activity: NSObjectProtocol?

    init(_ o: SnapshotOptions) { self.o = o; super.init(interactive: false) }

    func applicationDidFinishLaunching(_ n: Notification) {
        // What an off-screen WKWebView needs to paint and to run requestAnimationFrame was measured;
        // see app/README.md. A window outside every screen, or never ordered in, is "occluded" and
        // WebKit then never runs requestAnimationFrame. The default ("alpha"): a borderless window
        // with alpha 0 that ignores the mouse, ordered in on the main screen without activating.
        let strategy = env["CS_OFFSCREEN"] ?? "alpha"
        let size = NSRect(x: 0, y: 0, width: o.width, height: o.height)
        window = NSWindow(contentRect: size, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.hasShadow = false
        window.isExcludedFromWindowsMenu = true
        window.collectionBehavior = [.transient, .ignoresCycle, .stationary, .canJoinAllSpaces, .fullScreenAuxiliary]
        // Above normal windows: another app's window placed over it makes it occluded, and the
        // page then turns "hidden" and stops requestAnimationFrame (measured at load ~115, when a
        // run went visible -> hidden within 2 s). Alpha 0 and no mouse: nothing to see or hit.
        window.level = .statusBar
        if let ap = o.appearance { window.appearance = NSAppearance(named: ap) }
        let wv = makeWebView(frame: size, persistent: false)
        if let ap = o.appearance { wv.appearance = NSAppearance(named: ap) }
        window.contentView = wv
        hostWindow = window
        switch strategy {
        case "none":
            break
        case "alpha":
            window.alphaValue = 0
            window.setFrameOrigin(NSScreen.main?.frame.origin ?? .zero)
            window.orderFrontRegardless()
        case "back":
            window.alphaValue = 0
            window.orderBack(nil)
        default: // "frame"
            let union = NSScreen.screens.reduce(NSRect.zero) { $0.union($1.frame) }
            window.setFrameOrigin(NSPoint(x: union.minX - CGFloat(o.width) - 20000, y: union.minY - CGFloat(o.height) - 20000))
            window.orderFrontRegardless()
        }
        trace("snapshot window strategy=\(strategy) frame=\(window.frame) visible=\(window.isVisible) occlusionVisible=\(window.occlusionState.contains(.visible))")

        // No App Nap or timer throttling for this short, windowless-looking run.
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical],
                                                         reason: "claude-switch snapshot")

        if o.demo {
            let d = NSTemporaryDirectory() + "claude-switch-demo-" + UUID().uuidString
            do { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) }
            catch { fail("cannot create demo dir: \(error.localizedDescription)") }
            demoDir = d
            watchdogDemoDir = d
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let r = makeLocator(demo: self.o.demo, demoDir: self.demoDir).flatMap { loc -> Result<Located, LocateFailure> in
                DispatchQueue.main.sync { self.locator = loc }
                return loc.locate()
            }
            DispatchQueue.main.async { self.located(r) }
        }
        // Test hook for the watchdog: CS_TEST_BLOCK_MAIN=1 wedges the main thread for good.
        if env["CS_TEST_BLOCK_MAIN"] == "1" { DispatchQueue.main.async { while true { sleep(60) } } }
    }

    func located(_ r: Result<Located, LocateFailure>) {
        switch r {
        case .failure(let f): fail("server not reachable: \(f.reason); command: \(f.command)")
        case .success(let l):
            allowedPort = l.server.port
            guard let url = l.server.url(screen: o.screen) else { fail("bad server URL"); return }
            trace("loading \(url.absoluteString.components(separatedBy: "?").first!)")
            loadStart = Date()
            webView.load(URLRequest(url: url))
            // Readiness is waited for after didFinish and the visibility check; this bounds a
            // load that never finishes.
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(o.timeoutMs)) {
                if !self.finishedLoad { self.fail("the page did not finish loading within \(self.o.timeoutMs) ms") }
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !finishedLoad else { return }
        finishedLoad = true
        checkVisibility()
    }

    /// The page must see itself visible, or WebKit never runs requestAnimationFrame. When it is
    /// hidden, order the window front again, up to 3 times 300 ms apart, then wait regardless.
    func checkVisibility() {
        guard !done else { return }
        webView.evaluateJavaScript("document.visibilityState") { r, _ in
            self.visibility = r as? String ?? "unknown"
            trace("visibilityState=\(self.visibility) after \(self.visibilityRetries) retries")
            if self.visibility != "visible" && self.visibilityRetries < 3 {
                self.visibilityRetries += 1
                self.window.orderFrontRegardless()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.checkVisibility() }
                return
            }
            self.poll()
        }
    }

    var visibilityPairs: [(String, Any?)] { [("visibilityState", visibility), ("visibilityRetries", visibilityRetries)] }

    func poll() {
        guard !done else { return }
        if !window.occlusionState.contains(.visible) { window.orderFrontRegardless() }
        webView.evaluateJavaScript("window.__csReady === true") { r, _ in
            if (r as? Bool) == true {
                let waited = msSince(self.loadStart)
                trace("__csReady after \(waited) ms; occlusionVisible=\(self.window.occlusionState.contains(.visible))")
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.shoot(waited: waited) }
                return
            }
            if msSince(self.loadStart) > self.o.timeoutMs {
                let msg = "window.__csReady was not true within \(self.o.timeoutMs) ms"
                // Diagnostics get one second; the failure does not depend on them.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.fail(msg + " (no diagnostics)") }
                self.webView.evaluateJavaScript("document.readyState + ', visibilityState: ' + document.visibilityState") { s, _ in
                    self.fail(msg + " (document.readyState: \(s as? String ?? "?"))")
                }
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { self.poll() }
        }
    }

    func shoot(waited: Int) {
        guard !done else { return }
        let cfg = WKSnapshotConfiguration()
        cfg.rect = webView.bounds
        cfg.afterScreenUpdates = true
        webView.takeSnapshot(with: cfg) { image, error in
            guard let image = image else { self.fail("takeSnapshot failed: \(error?.localizedDescription ?? "no image")"); return }
            let pw = self.o.width * self.o.scale, ph = self.o.height * self.o.scale
            guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pw, pixelsHigh: ph, bitsPerSample: 8,
                                             samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                             colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else {
                self.fail("cannot allocate bitmap"); return
            }
            rep.size = NSSize(width: self.o.width, height: self.o.height)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
            image.draw(in: NSRect(x: 0, y: 0, width: self.o.width, height: self.o.height))
            NSGraphicsContext.restoreGraphicsState()
            guard let data = rep.retagging(with: .sRGB)?.representation(using: .png, properties: [:]) else {
                self.fail("PNG encoding failed"); return
            }
            do { try data.write(to: URL(fileURLWithPath: self.o.png), options: .atomic) }
            catch { self.fail("cannot write \(self.o.png): \(error.localizedDescription)"); return }
            self.cleanup()
            finish(ok: true, [("path", self.o.png), ("width", pw), ("height", ph), ("waitedMs", waited)] + self.visibilityPairs)
        }
    }

    func cleanup() {
        done = true
        if o.demo {
            locator?.stopChild()
            if let d = demoDir { try? FileManager.default.removeItem(atPath: d) }
        }
    }

    func fail(_ msg: String) {
        guard !done else { return }
        cleanup()
        finish(ok: false, [("error", msg)] + visibilityPairs)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail("page load failed: \(error.localizedDescription)")
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail("page load failed: \(error.localizedDescription)")
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail("web content process terminated") }
}

// MARK: - Trash mode

/// Lexical normalisation: no filesystem access. Collapses "//", "." and "..".
func lexicalNormalize(_ p: String) -> String {
    var out: [Substring] = []
    for c in p.split(separator: "/", omittingEmptySubsequences: true) {
        if c == "." { continue }
        if c == ".." { if !out.isEmpty { out.removeLast() }; continue }
        out.append(c)
    }
    return "/" + out.joined(separator: "/")
}

/// Protected trees: the fixed neocortex path plus `protectedPaths` from
/// <state dir>/config.json. nil when the config exists but cannot be used.
func loadProtectedPaths() -> [String]? {
    var paths = [kProtectedPath]
    let file = stateDir() + "/config.json"
    var st = stat()
    guard lstat(file, &st) == 0 else { return paths }   // no config: only the fixed path
    guard let data = FileManager.default.contents(atPath: file),
          let obj = try? JSONSerialization.jsonObject(with: data),
          let dict = obj as? [String: Any] else { return nil }
    guard let extra = dict["protectedPaths"] else { return paths }
    guard let list = extra as? [Any] else { return nil }
    for e in list {
        guard let s = e as? String, s.hasPrefix("/") else { return nil }
        paths.append(lexicalNormalize(s))
    }
    return paths
}

func isInside(_ p: String, _ root: String) -> Bool {
    let a = p.lowercased(), b = root.lowercased()
    return a == b || a.hasPrefix(b == "/" ? "/" : b + "/")
}

/// Refusal by string only (no filesystem access). Case-insensitive because the data volume is.
func trashRefusal(_ path: String, protected: [String]) -> String? {
    let p = lexicalNormalize(path)
    if p == "/" { return "refused: the root directory" }
    for g in protected where isInside(p, g) { return "refused: inside the protected path \(g)" }
    for h in Set([homeDir(), NSHomeDirectory(), "/Users/home"]) where p.lowercased() == lexicalNormalize(h).lowercased() {
        return "refused: the home directory"
    }
    for g in protected where isInside(g, p) { return "refused: an ancestor of the protected path \(g)" }
    if p.split(separator: "/").contains(where: { $0.lowercased() == ".git" }) { return "refused: a path with a .git component" }
    return nil
}

/// Resolves symlinks in an absolute directory path one component at a time, refusing
/// (before any lstat) as soon as the resolved prefix is inside a protected path, so
/// nothing inside a protected tree is ever looked at.
struct TrashRefusal: Error { let message: String }

func resolveDir(_ path: String, protected: [String]) -> Result<String, TrashRefusal> {
    var queue = Array(lexicalNormalize(path).split(separator: "/").map(String.init).reversed())
    var resolved = "/"
    var links = 0
    while let c = queue.popLast() {
        if c == "." || c.isEmpty { continue }
        if c == ".." { resolved = (resolved as NSString).deletingLastPathComponent; continue }
        let cand = resolved == "/" ? "/" + c : resolved + "/" + c
        for g in protected where isInside(cand, g) { return .failure(TrashRefusal(message: "refused: inside the protected path \(g) (via \(cand))")) }
        var st = stat()
        guard lstat(cand, &st) == 0 else { return .failure(TrashRefusal(message: "no such directory: \(cand)")) }
        if (st.st_mode & S_IFMT) == S_IFLNK {
            links += 1
            if links > 40 { return .failure(TrashRefusal(message: "too many symlinks: \(path)")) }
            var buf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
            let n = readlink(cand, &buf, Int(PATH_MAX))
            guard n > 0 else { return .failure(TrashRefusal(message: "cannot read link: \(cand)")) }
            let target = String(cString: buf)
            if target.hasPrefix("/") { resolved = "/" }
            queue.append(contentsOf: target.split(separator: "/").map(String.init).reversed())
        } else {
            resolved = cand
        }
    }
    return .success(resolved)
}

func runTrash(_ a: [String]) -> Never {
    armWatchdog(ms: 30_000, error: "watchdog: trash did not finish")
    guard a.count == 2 else { finish(ok: false, [("error", "usage: --trash <absolute path>")]) }
    let raw = a[1]
    guard raw.hasPrefix("/") else { finish(ok: false, [("error", "refused: not an absolute path")]) }
    guard let protected = loadProtectedPaths() else { finish(ok: false, [("error", "config.json לא נקרא; לא מעביר לפח")]) }
    if let r = trashRefusal(raw, protected: protected) { finish(ok: false, [("error", r)]) }
    // Only now touch the target's tree. The parent is resolved component by component; the
    // final component itself is not followed (a symlink is trashed as a link).
    let norm = lexicalNormalize(raw)
    let parent = (norm as NSString).deletingLastPathComponent
    let name = (norm as NSString).lastPathComponent
    let realParent: String
    switch resolveDir(parent, protected: protected) {
    case .failure(let e): finish(ok: false, [("error", e.message)])
    case .success(let p): realParent = p
    }
    let real = lexicalNormalize(realParent + "/" + name)
    if let r = trashRefusal(real, protected: protected) { finish(ok: false, [("error", r + " (via \(real))")]) }
    // Only targets under the home directory or this user's /private/tmp/claude-<uid>.
    let home = lexicalNormalize(homeDir())
    let roots = [home, "/private/tmp/claude-\(getuid())"]
    guard roots.contains(where: { real.lowercased() != $0.lowercased() && isInside(real, $0) }) else {
        finish(ok: false, [("error", "refused: not inside \(roots.joined(separator: " or ")) (resolved: \(real))")])
    }
    var st = stat()
    guard lstat(real, &st) == 0 else { finish(ok: false, [("error", "no such file: \(norm)")]) }
    do {
        var out: NSURL? = nil
        try FileManager.default.trashItem(at: URL(fileURLWithPath: real), resultingItemURL: &out)
        finish(ok: true, [("trashedTo", out?.path ?? "")])
    } catch {
        finish(ok: false, [("error", "trashItem failed: \(error.localizedDescription)")])
    }
}

// MARK: - Build-time helpers

/// Draws the icon: a dark rounded square with three level bars of different fill.
func drawIcon(px: Int) -> Data? {
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    let s = CGFloat(px) / 1024
    func rr(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> CGPath {
        CGPath(roundedRect: CGRect(x: x * s, y: y * s, width: w * s, height: h * s), cornerWidth: r * s, cornerHeight: r * s, transform: nil)
    }
    // Body (macOS grid: 824 pt square, 100 pt margin), flat slate.
    ctx.addPath(rr(100, 100, 824, 824, 185))
    ctx.setFillColor(CGColor(srgbRed: 0.15, green: 0.18, blue: 0.22, alpha: 1))
    ctx.fillPath()
    // Three bars: track plus fill.
    let fills: [CGFloat] = [0.82, 0.52, 0.24]
    let accent = [CGColor(srgbRed: 0.42, green: 0.80, blue: 0.70, alpha: 1),
                  CGColor(srgbRed: 0.42, green: 0.80, blue: 0.70, alpha: 1),
                  CGColor(srgbRed: 0.95, green: 0.70, blue: 0.36, alpha: 1)]
    let x0: CGFloat = 232, w: CGFloat = 560, h: CGFloat = 92
    for (i, f) in fills.enumerated() {
        let y = 630 - CGFloat(i) * 168
        ctx.addPath(rr(x0, y, w, h, h / 2)); ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.12)); ctx.fillPath()
        ctx.addPath(rr(x0, y, max(h, w * f), h, h / 2)); ctx.setFillColor(accent[i]); ctx.fillPath()
    }
    guard let img = ctx.makeImage() else { return nil }
    return NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:])
}

func runBuildIconset(_ a: [String]) -> Never {
    guard a.count == 2 else { fputs("usage: --build-iconset <dir.iconset>\n", stderr); exit(2) }
    let dir = a[1]
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    for base in [16, 32, 128, 256, 512] {
        for k in [1, 2] {
            let name = "icon_\(base)x\(base)" + (k == 2 ? "@2x" : "") + ".png"
            guard let d = drawIcon(px: base * k), (try? d.write(to: URL(fileURLWithPath: dir + "/" + name))) != nil else {
                fputs("cannot write \(name)\n", stderr); exit(1)
            }
        }
    }
    exit(0)
}

func runBuildSwap(_ a: [String]) -> Never {
    guard a.count == 3 else { fputs("usage: --build-swap <a> <b>\n", stderr); exit(2) }
    if renamex_np(a[1], a[2], UInt32(RENAME_SWAP)) != 0 {
        fputs("renamex_np(RENAME_SWAP) failed: \(String(cString: strerror(errno)))\n", stderr); exit(1)
    }
    exit(0)
}

// MARK: - Entry

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "--version":
    printLine(Info.version); exit(0)
case "--paths":
    printLine(jsonObject([("node", Info.nodePath), ("nodeResolved", Info.resolvedNode), ("repo", Info.repoPath)])); exit(0)
case "--trash":
    runTrash(args)
case "--build-iconset":
    runBuildIconset(args)
case "--build-swap":
    runBuildSwap(args)
case "--snapshot":
    let opts = parseSnapshot(args)
    armWatchdog(ms: opts.timeoutMs + 10_000, error: "watchdog: snapshot did not finish")
    signal(SIGPIPE, SIG_IGN)
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)   // no Dock icon; never activated
    let c = SnapshotController(opts)
    app.delegate = c
    app.run()
default:
    trace("main entered (processT0 is \(Int(processT0.timeIntervalSince(kernelStart()) * 1000)) ms after exec)")
    // Single instance: a second regular launch hands over to the first and exits.
    // Snapshot processes run as accessory apps and are not counted.
    let me = NSRunningApplication.current
    let bid = Bundle.main.bundleIdentifier ?? kBundleID
    if let other = NSRunningApplication.runningApplications(withBundleIdentifier: bid)
        .first(where: { $0.processIdentifier != me.processIdentifier && $0.activationPolicy == .regular }) {
        if let tf = env["CS_TIMING_FILE"], tf.hasPrefix("/") {
            // Tell the measurement harness this launch measured nothing.
            let line = jsonObject([("startedAtEpochMs", Int((processT0.timeIntervalSince1970 * 1000).rounded())),
                                   ("handedOverToPid", Int(other.processIdentifier)), ("readyMs", nil)]) + "\n"
            let fd = open(tf, O_WRONLY | O_CREAT | O_APPEND, 0o644)
            if fd >= 0 { _ = line.withCString { write(fd, $0, strlen($0)) }; close(fd) }
        }
        // A measurement run (CS_TIMING_FILE) leaves the running instance alone.
        if env["CS_TIMING_FILE"] == nil {
            if #available(macOS 14.0, *) { other.activate() } else { other.activate(options: [.activateIgnoringOtherApps]) }
        }
        exit(0)
    }
    trace("single-instance check done at \(msSince(processT0)) ms after main")
    signal(SIGPIPE, SIG_IGN)
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    trace("NSApplication ready at \(msSince(processT0)) ms after main")
    let c = MainController()
    app.delegate = c
    app.run()
}
