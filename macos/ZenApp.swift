// zen.app: the companion for https://zen.dio.la as a small menu bar app (the only install).
// It runs the bundled companion while it's open, and says in the menu bar what it's doing;
// the web page does everything else.

import AppKit
import ServiceManagement

let siteURL = URL(string: "https://zen.dio.la")!
let latestDMG = URL(string: "https://github.com/DaniGuardiola/zen.dio.la/releases/latest/download/zen.dmg")!
let latestRelease = URL(string: "https://api.github.com/repos/DaniGuardiola/zen.dio.la/releases/latest")!
let port = Int(ProcessInfo.processInfo.environment["ZEN_PORT"] ?? "") ?? 47470
let logURL = URL(fileURLWithPath: "\(NSHomeDirectory())/Library/Logs/zen/companion.log")

/// What the menu bar icon shows.
enum Look { case preparing, ready, sitting, needs, away }

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var item: NSStatusItem!
    private var companion: Process?
    private var quitting = false
    private var sigterm: DispatchSourceSignal?
    private var poller: Timer?
    private var breath: Timer?
    private var look: Look?
    private var polling = false
    private var answered = false // the companion has answered /health at least once
    private var startFailed = false
    private var opening = false
    private let status = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private let voice = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let open = NSMenuItem(title: "Open zen", action: #selector(openSite), keyEquivalent: "o")
    private let sleep = NSMenuItem(title: "Put the voice to sleep", action: #selector(sleepVoice), keyEquivalent: "")
    private let login = NSMenuItem(title: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")
    private let logs = NSMenuItem(title: "Show Logs", action: #selector(showLogs), keyEquivalent: "")
    private let update = NSMenuItem(title: "Update", action: #selector(getUpdate), keyEquivalent: "")

    // Short timeouts: the companion is on this Mac, so a slow answer means it isn't there.
    private let local: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 1.5
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: c)
    }()

    func applicationDidFinishLaunching(_ note: Notification) {
        if offerMove() { return }
        retireOld()

        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.toolTip = "zen"

        let menu = NSMenu()
        menu.autoenablesItems = false
        status.isEnabled = false
        voice.isEnabled = false
        voice.isHidden = true
        sleep.isHidden = true
        update.isHidden = true
        // Holding ⌥ turns "Open at Login" into "Show Logs".
        logs.keyEquivalentModifierMask = .option
        logs.isAlternate = true
        for m in [status, voice, open, sleep, .separator(), login, logs, update, .separator(),
                  NSMenuItem(title: "Quit zen", action: #selector(quit), keyEquivalent: "q")] {
            if m.action != nil { m.target = self }
            menu.addItem(m)
        }
        menu.delegate = self
        item.menu = menu
        show(.preparing)

        // A polite kill (logout, `kill`) still takes the companion along.
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in self?.quit() }
        term.resume()
        signal(SIGTERM, SIG_IGN)
        sigterm = term

        // Open at login by default, once. Not from the disk image: that login item would
        // point at a volume that goes away when it's ejected.
        let d = UserDefaults.standard
        if !d.bool(forKey: "loginDefault") && !Self.fromImage() {
            d.set(true, forKey: "loginDefault")
            d.set(true, forKey: "loginAt:" + Bundle.main.bundlePath)
            try? SMAppService.mainApp.register()
        } else if d.bool(forKey: "loginDefault") && !Self.fromImage() && !d.bool(forKey: "loginAt:" + Bundle.main.bundlePath) {
            // A zen that opened at login before, now in a new place (zen.app became zen.dio.la.app):
            // carry the login item over, once. Turning it off later is respected.
            d.set(true, forKey: "loginAt:" + Bundle.main.bundlePath)
            if !d.bool(forKey: "loginOff") && SMAppService.mainApp.status != .enabled { try? SMAppService.mainApp.register() }
        }
        refreshLogin()

        start()
        let t = Timer(timeInterval: 2, repeats: true) { [weak self] _ in self?.poll() }
        t.tolerance = 0.5
        RunLoop.main.add(t, forMode: .common) // keep the status line live while the menu is open
        poller = t
        poll()

        checkForUpdate()
        let u = Timer(timeInterval: 12 * 3600, repeats: true) { [weak self] _ in self?.checkForUpdate() }
        u.tolerance = 600
        RunLoop.main.add(u, forMode: .common)

        // First launch ever: say hello by opening the room.
        if !UserDefaults.standard.bool(forKey: "opened") {
            UserDefaults.standard.set(true, forKey: "opened")
            openUnlessWatched()
        }
    }

    // Opening zen again from Finder, Spotlight or Launchpad while it runs opens the room.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        openSite()
        return false
    }

    // zen://open, the page's "already have zen? open it" link. That page is usually the one
    // waiting, so it carries on by itself; open the room only if nobody is waiting.
    func application(_ application: NSApplication, open urls: [URL]) {
        if urls.contains(where: { $0.scheme == "zen" }) { openUnlessWatched() }
    }

    // MARK: the icon

    /// The open circle (ensō), drawn as a template so it follows the menu bar's light/dark
    /// appearance. Sitting adds a dot in the middle; needing you, a small "!" (a bare upright
    /// line under the gap reads as a power button).
    static func icon(_ look: Look) -> NSImage {
        let img = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in
            let c = NSPoint(x: rect.midX, y: rect.midY)
            NSColor.black.set()
            let path = NSBezierPath()
            path.appendArc(withCenter: c, radius: 6.2, startAngle: 100, endAngle: 100 + 335)
            path.lineWidth = 1.8
            path.lineCapStyle = .round
            path.stroke()
            if look == .sitting {
                NSBezierPath(ovalIn: NSRect(x: c.x - 1.7, y: c.y - 1.7, width: 3.4, height: 3.4)).fill()
            }
            if look == .needs {
                let tick = NSBezierPath()
                tick.move(to: NSPoint(x: c.x, y: c.y + 2.6))
                tick.line(to: NSPoint(x: c.x, y: c.y - 0.4))
                tick.lineWidth = 1.8
                tick.lineCapStyle = .round
                tick.stroke()
                NSBezierPath(ovalIn: NSRect(x: c.x - 0.95, y: c.y - 3.3, width: 1.9, height: 1.9)).fill()
            }
            return true
        }
        img.isTemplate = true
        return img
    }

    private func show(_ next: Look) {
        guard next != look, let button = item.button else { return }
        look = next
        button.image = Self.icon(next)
        breath?.invalidate()
        breath = nil
        switch next {
        case .preparing:
            // Getting ready: half there, breathing slowly. A few redraws a second is plenty.
            let t0 = Date()
            let t = Timer(timeInterval: 1.0 / 12, repeats: true) { [weak button] _ in
                button?.alphaValue = 0.5 + 0.2 * sin(Date().timeIntervalSince(t0) * 2 * .pi / 3.5)
            }
            t.tolerance = 0.04
            RunLoop.main.add(t, forMode: .common)
            breath = t
        case .away: button.alphaValue = 0.3
        default: button.alphaValue = 1
        }
    }

    // MARK: what the companion is doing

    private func call(_ path: String, method: String = "GET", done: @escaping ([String: Any]?) -> Void) {
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
        req.httpMethod = method
        local.dataTask(with: req) { data, res, _ in
            let ok = (res as? HTTPURLResponse)?.statusCode == 200
            let json = ok ? data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } : nil
            DispatchQueue.main.async { done(json) }
        }.resume()
    }

    private func poll() {
        guard !polling, !quitting else { return }
        polling = true
        call("/health") { [weak self] h in
            guard let self else { return }
            self.polling = false
            self.render(h)
            // Another zen was serving the room and has gone: take over.
            if h == nil, self.companion == nil, !self.startFailed { self.start() }
        }
    }

    private func render(_ h: [String: Any]?) {
        var next = Look.ready
        var words: String
        var voiceWords: String?
        var by = "" // whose companion this is, when the status line doesn't say
        var here = false // someone is in the room, or has been
        if let h {
            answered = true
            here = ((h["sitting"] as? [String: Any])?["lines"] as? Int ?? 0) > 0
            if let s = h["state"] as? [String: Any] {
                let voiceState = s["voice"] as? String ?? "asleep"
                let monk = s["monk"] as? String ?? "ready"
                let sitting = s["sitting"] as? Bool ?? false
                let lights = s["lights"] as? Int ?? 0
                here = here || sitting || lights > 0
                (next, words) = describe(s, voice: voiceState, monk: monk, sitting: sitting, lights: lights)
                if voiceState == "awake" { voiceWords = "Voice awake · using memory" }
                // Asleep only matters once nothing else is going on.
                if voiceState == "asleep" && (next == .ready || next == .sitting) { voiceWords = "Voice asleep" }
                if companion == nil { by = " (another zen)" }
                sleep.isHidden = voiceState != "awake" || sitting
            } else {
                // An older companion: it can only say it's there.
                words = companion == nil ? "Running (another zen)" : "Running"
                sleep.isHidden = true
            }
        } else {
            sleep.isHidden = true
            if startFailed { (next, words) = (.needs, "Could not start") }
            else if !answered { (next, words) = (.preparing, "Starting…") }
            else { (next, words) = (.away, "Restarting…") }
        }
        status.title = words
        voice.title = voiceWords ?? ""
        voice.isHidden = voiceWords == nil
        open.title = here ? "Return to the room" : "Open zen"
        item.button?.toolTip = "zen · \(words)\(by)"
        show(next)
    }

    /// The icon and the status line for a companion that reports its state.
    private func describe(_ s: [String: Any], voice: String, monk: String, sitting: Bool, lights: Int) -> (Look, String) {
        if let needs = s["needs"] as? String, !needs.isEmpty { return (.needs, needs) }
        if monk == "needed" { return (.needs, "Needs Claude Code") }
        if monk == "error" { return (.needs, "Claude Code is not answering") }
        if voice == "error" { return (.needs, "The voice could not wake") }
        if voice == "downloading" {
            if let done = s["done"] as? Double, let total = s["total"] as? Double, total > 0 {
                return (.preparing, "Getting the voice · \(Self.gb(done)) of \(Self.gb(total)) GB")
            }
            return (.preparing, "Getting the voice…")
        }
        if voice == "preparing" { return (.preparing, "Preparing the voice…") }
        if voice == "waking" { return (.preparing, "Waking the voice…") }
        if monk == "checking" { return (.preparing, "Checking Claude Code…") }
        if sitting {
            let path = s["room"] as? String == "path" && lights > 0
            return (.sitting, path ? "Sitting · \(lights) \(lights == 1 ? "light" : "lights")" : "Sitting")
        }
        return (.ready, "Ready")
    }

    static func gb(_ bytes: Double) -> String { String(format: "%.1f", bytes / 1e9) }

    func menuWillOpen(_ menu: NSMenu) {
        refreshLogin() // it can change in System Settings while we run
        poll()
    }

    @objc func sleepVoice() {
        sleep.isHidden = true
        call("/sleep", method: "POST") { [weak self] _ in self?.poll() }
    }

    // MARK: the companion

    private func start() {
        guard companion == nil else { return } // a restart and a takeover can both ask
        if Self.portInUse() {
            // Another companion (e.g. the old Homebrew service) is already serving the room.
            return
        }
        let res = Bundle.main.resourceURL!
        let p = Process()
        p.executableURL = res.appendingPathComponent("zen-companion")
        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        env["ZEN_WEB_DIR"] = res.appendingPathComponent("web").path
        env["ZEN_SPEECH_DIR"] = res.appendingPathComponent("speech").path
        env["ZEN_UV"] = res.appendingPathComponent("uv").path
        env["ZEN_INSTALL"] = "app"
        // Apps launch with a minimal PATH; Claude Code usually lives in one of these.
        env["PATH"] = ["\(home)/.local/bin", "\(home)/.claude/local", "/opt/homebrew/bin", "/usr/local/bin",
                       env["PATH"] ?? "/usr/bin:/bin"].joined(separator: ":")
        p.environment = env
        if let h = Self.logHandle() {
            p.standardOutput = h
            p.standardError = h
        }
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, !self.quitting else { return }
                self.companion = nil
                self.render(nil) // "Restarting…" until it answers again
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.start() }
            }
        }
        do {
            try p.run()
            companion = p
            startFailed = false
        } catch {
            startFailed = true
            render(nil)
        }
    }

    static func logHandle() -> FileHandle? {
        try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
        let h = try? FileHandle(forWritingTo: logURL)
        h?.seekToEndOfFile()
        return h
    }

    static func portInUse() -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        return withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }

    // MARK: the room

    @objc func openSite() { NSWorkspace.shared.open(siteURL) }

    /// Opens the room, unless a zen page is already open and waiting for us (it finds the
    /// companion and carries on by itself). That page looks every 2 s, so once the companion
    /// answers, give it a moment to have been seen.
    private func openUnlessWatched() {
        guard !opening else { return } // a first launch by zen://open asks twice
        opening = true
        openOnceAnswered(tries: 20)
    }

    private func openOnceAnswered(tries: Int) {
        call("/health") { [weak self] h in
            guard let self else { return }
            if h == nil && tries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.openOnceAnswered(tries: tries - 1) }
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                self.call("/health") { h in
                    self.opening = false
                    if h?["watched"] as? Bool != true { self.openSite() }
                }
            }
        }
    }

    // MARK: the menu's other items

    private func refreshLogin() {
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
    }

    @objc func toggleLogin() {
        do {
            let on = SMAppService.mainApp.status == .enabled
            if on { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
            UserDefaults.standard.set(on, forKey: "loginOff") // (their choice, kept if zen moves)
        } catch {
            NSAlert(error: error).runModal()
        }
        refreshLogin()
    }

    @objc func showLogs() {
        _ = Self.logHandle() // so there is something to open
        if let console = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Console") {
            NSWorkspace.shared.open([logURL], withApplicationAt: console, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(logURL)
        }
    }

    /// Looks for a newer release on GitHub; the menu offers it when there is one.
    private func checkForUpdate() {
        var req = URLRequest(url: latestRelease, timeoutInterval: 20)
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            guard let tag = json?["tag_name"] as? String else { return }
            let latest = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
            let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
            DispatchQueue.main.async {
                guard let self else { return }
                self.update.title = "Update to \(latest)…"
                self.update.isHidden = !Self.newer(latest, than: mine)
            }
        }.resume()
    }

    static func newer(_ a: String, than b: String) -> Bool {
        let x = a.split(separator: ".").map { Int($0) ?? 0 }, y = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0..<max(x.count, y.count) {
            let p = i < x.count ? x[i] : 0, q = i < y.count ? y[i] : 0
            if p != q { return p > q }
        }
        return false
    }

    @objc func getUpdate() { NSWorkspace.shared.open(latestDMG) }

    // MARK: moving to Applications

    /// Running from the disk image, or from the read-only copy macOS runs a downloaded app
    /// from until it's moved (App Translocation).
    static func fromImage() -> Bool {
        let path = Bundle.main.bundlePath
        return path.hasPrefix("/Volumes/") || path.contains("/AppTranslocation/")
    }

    /// Where zen lives. Not "zen.app": that's Zen Browser's place on a case-insensitive disk.
    static let home = "/Applications/zen.dio.la.app"

    /// Older zens were /Applications/zen.app. Once this one runs from its own place, the
    /// old copy (only if it's really ours) goes to the Trash, so two zens never start at login.
    private func retireOld() {
        guard Bundle.main.bundlePath == Self.home else { return }
        let old = URL(fileURLWithPath: "/Applications/zen.app")
        guard let b = Bundle(url: old), b.bundleIdentifier == Bundle.main.bundleIdentifier else { return }
        for other in NSRunningApplication.runningApplications(withBundleIdentifier: b.bundleIdentifier!) where other != .current {
            other.terminate()
        }
        try? FileManager.default.trashItem(at: old, resultingItemURL: nil)
    }

    /// Offers once to move zen to Applications, where it stays after the disk image is
    /// ejected and can open at login. True when it's moving (and this copy is quitting).
    private func offerMove() -> Bool {
        guard Self.fromImage(), !UserDefaults.standard.bool(forKey: "offeredMove") else { return false }
        UserDefaults.standard.set(true, forKey: "offeredMove")
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Move zen to Applications?"
        alert.informativeText = "zen is running from the disk image. In Applications it stays after you eject it, and can open at login."
        alert.addButton(withTitle: "Move to Applications")
        alert.addButton(withTitle: "Not now")
        guard alert.runModal() == .alertFirstButtonReturn else { return false }

        let fm = FileManager.default
        let dest = URL(fileURLWithPath: Self.home)
        let id = Bundle.main.bundleIdentifier ?? "la.dio.zen"
        do {
            if fm.fileExists(atPath: dest.path) {
                // Only ever replace a zen.
                guard Bundle(url: dest)?.bundleIdentifier == id else {
                    throw NSError(domain: "zen", code: 1, userInfo: [NSLocalizedDescriptionKey:
                        "There is already another app called zen.dio.la in Applications, so zen can't go there. Drag it somewhere else from the disk image."])
                }
                // An older zen that's running holds the companion's port: let it go first.
                for other in NSRunningApplication.runningApplications(withBundleIdentifier: id) where other != .current {
                    other.terminate()
                    for _ in 0..<50 where !other.isTerminated { Thread.sleep(forTimeInterval: 0.1) }
                }
                try fm.trashItem(at: dest, resultingItemURL: nil)
            }
            try fm.copyItem(at: Bundle.main.bundleURL, to: dest)
        } catch {
            NSAlert(error: error).runModal()
            return false
        }
        // Moved by us rather than by Finder, so drop the download flag that would make macOS
        // run it from a translocated copy again. It is signed and notarized either way.
        let x = Process()
        x.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
        x.arguments = ["-dr", "com.apple.quarantine", dest.path]
        try? x.run()
        x.waitUntilExit()
        // Relaunch from Applications once this copy has gone (it's the same app to macOS).
        let relaunch = Process()
        relaunch.executableURL = URL(fileURLWithPath: "/bin/sh")
        relaunch.arguments = ["-c", "while kill -0 \(getpid()) 2>/dev/null; do sleep 0.2; done; /usr/bin/open \"$0\"", dest.path]
        try? relaunch.run()
        NSApp.terminate(nil)
        return true
    }

    // MARK: quitting

    @objc func quit() {
        quitting = true
        companion?.terminate()
        NSApp.terminate(nil)
    }

    func applicationWillTerminate(_ note: Notification) {
        quitting = true
        companion?.terminate()
        companion?.waitUntilExit()
    }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
