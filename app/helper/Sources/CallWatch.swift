// 会議の見張り（CONTRACTS.md 17.13）：どのアプリがマイクを使っているかを Core Audio のプロセス一覧で見て、call_activity 事件で知らせる。
// 音は聞かない（プロセスの「マイク入力を動かしているか」「音を出しているか」の印だけを読む）。TCC の許可は要らない。
// 補助プロセス（Chrome Helper、us.zoom.CptHost、teams2.modulehost など）は、実行ファイルの場所からいちばん外側の .app に寄せる。
import Foundation
import AppKit
import CoreAudio
import Darwin

/// kAudioProcessPropertyIsRunningInput（そのプロセスがマイク入力を動かしているか）
func processIsRunningInput(_ id: AudioObjectID) -> Bool { caU32(id, kAudioProcessPropertyIsRunningInput) != 0 }

final class CallWatch {
    struct Owner { let bundle: String; let name: String }

    private let queue = DispatchQueue(label: "jp.myrec.helper.callwatch")
    private var timer: DispatchSourceTimer?
    /// プロセスオブジェクト → 持ち主のアプリ（pid が変われば引き直す）
    private var owners: [AudioObjectID: (pid: pid_t, owner: Owner?)] = [:]
    private var lastSent = ""
    private var activeTicks = 0
    private let me = getpid()
    private let parent = getppid()

    func setEnabled(_ on: Bool) {
        queue.async {
            if on {
                guard self.timer == nil else { return }
                let t = DispatchSource.makeTimerSource(queue: self.queue)
                t.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(200))
                t.setEventHandler { [weak self] in self?.tick() }
                self.timer = t
                t.resume()
                stderrLog("callwatch: on")
            } else {
                self.timer?.cancel(); self.timer = nil
                self.lastSent = ""
                stderrLog("callwatch: off")
            }
        }
    }

    /// 1秒ごと。マイクを使うアプリがあれば毎回、なくなったら1回だけ送る（何も使っていないあいだは送らない）
    private var idleSkip = 0
    private func tick() {
        // 何も起きていないあいだは 2 秒に 1 回だけ調べる
        if activeTicks == 0 {
            idleSkip += 1
            if idleSkip % 2 == 1 { return }
        }
        let apps = sample()
        let anyInput = apps.contains { $0["input"] as? Bool == true }
        let key = apps.map { "\($0["bundle"] ?? "")\($0["input"] ?? "")\($0["output"] ?? "")" }.sorted().joined(separator: "|")
        if anyInput {
            activeTicks += 1
            Out.emit(["t": "call_activity", "apps": apps])
        } else {
            if activeTicks > 0 || key != lastSent { Out.emit(["t": "call_activity", "apps": apps]) }
            activeTicks = 0
        }
        lastSent = key
    }

    /// マイク入力か出力を動かしているアプリ（持ち主ごとにまとめる）
    func sample() -> [[String: Any]] {
        var byOwner: [String: (name: String, input: Bool, output: Bool, procs: Set<String>)] = [:]
        var alive = Set<AudioObjectID>()
        for p in audioProcesses() {
            alive.insert(p.id)
            if p.pid == me || p.pid == parent || p.pid <= 0 { continue }
            let input = processIsRunningInput(p.id)
            let output = processIsRunningOutput(p.id)
            if !input && !output { continue }
            guard let o = owner(of: p) else { continue }
            if o.bundle.hasPrefix("jp.myrec") { continue }
            var e = byOwner[o.bundle] ?? (o.name, false, false, [])
            e.input = e.input || input
            e.output = e.output || output
            if !p.bundleID.isEmpty { e.procs.insert(p.bundleID) }
            byOwner[o.bundle] = e
        }
        owners = owners.filter { alive.contains($0.key) }
        return byOwner.map { k, v in ["bundle": k, "name": v.name, "input": v.input, "output": v.output, "procs": Array(v.procs).sorted()] }
            .sorted { ($0["bundle"] as? String ?? "") < ($1["bundle"] as? String ?? "") }
    }

    private func owner(of p: AudioProcess) -> Owner? {
        if let c = owners[p.id], c.pid == p.pid { return c.owner }
        let o = resolveOwner(pid: p.pid, bundleID: p.bundleID)
        owners[p.id] = (p.pid, o)
        return o
    }
}

/// FaceTime・電話は、音声をシステムのデーモンが受け持つ
private let appleCallDaemons = ["com.apple.avconferenced", "com.apple.TelephonyUtilities", "com.apple.FTConversationService", "com.apple.CallHistoryPluginHelper"]

/// 実行ファイルの場所から、いちばん外側の .app（その Contents の中にあるものだけ）
func outermostApp(pid: pid_t) -> Bundle? {
    var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    guard n > 0 else { return nil }
    let path = String(cString: buf)
    let comps = path.split(separator: "/", omittingEmptySubsequences: false)
    guard let i = comps.firstIndex(where: { $0.hasSuffix(".app") }), i + 1 < comps.count, comps[i + 1] == "Contents" else { return nil }
    let appPath = comps[...i].joined(separator: "/")
    return Bundle(path: appPath)
}

func appName(_ b: Bundle) -> String {
    let d = b.localizedInfoDictionary ?? [:]
    let i = b.infoDictionary ?? [:]
    let n = (d["CFBundleDisplayName"] ?? i["CFBundleDisplayName"] ?? d["CFBundleName"] ?? i["CFBundleName"]) as? String
    return n ?? b.bundleURL.deletingPathExtension().lastPathComponent
}

func resolveOwner(pid: pid_t, bundleID: String) -> CallWatch.Owner? {
    if appleCallDaemons.contains(where: { bundleID.hasPrefix($0) }) {
        let ft = NSWorkspace.shared.runningApplications.contains { $0.bundleIdentifier == "com.apple.FaceTime" }
        return .init(bundle: "com.apple.FaceTime", name: ft ? "FaceTime" : "電話（FaceTime）")
    }
    // Safari の音とマイクは WebKit の共有プロセス（.app の外）が受け持つ。Safari が動いていれば Safari とみなす
    if bundleID.hasPrefix("com.apple.WebKit.GPU"),
       NSWorkspace.shared.runningApplications.contains(where: { $0.bundleIdentifier == "com.apple.Safari" }) {
        return .init(bundle: "com.apple.Safari", name: "Safari")
    }
    if let b = outermostApp(pid: pid), let id = b.bundleIdentifier {
        return .init(bundle: id, name: appName(b))
    }
    if let app = NSRunningApplication(processIdentifier: pid), let id = app.bundleIdentifier {
        return .init(bundle: id, name: app.localizedName ?? id)
    }
    // .app の外のデーモン（Siri・音声入力など）：bundle ID のまま。名前は ID の最後
    guard !bundleID.isEmpty else { return nil }
    return .init(bundle: bundleID, name: String(bundleID.split(separator: ".").last ?? Substring(bundleID)))
}
