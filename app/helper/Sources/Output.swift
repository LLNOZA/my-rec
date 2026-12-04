// stdout への JSON Lines 出力（直列化）と、ログ
import Foundation
import Darwin

enum Out {
    /// プロトコル専用の fd（元の stdout を複製したもの）。fd 1 自体は stderr に付け替え、
    /// フレームワークなどが誤って stdout に書いてもプロトコルが壊れないようにする。
    private static var fd: Int32 = STDOUT_FILENO
    private static let queue = DispatchQueue(label: "jp.myrec.helper.stdout")

    static func setup() {
        signal(SIGPIPE, SIG_IGN)
        let d = dup(STDOUT_FILENO)
        if d >= 0 {
            fd = d
            _ = fcntl(d, F_SETFD, FD_CLOEXEC)
            dup2(STDERR_FILENO, STDOUT_FILENO)
        }
    }

    static func emit(_ obj: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(obj),
              var data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes]) else {
            stderrLog("internal: could not encode event \(obj["t"] ?? "?")")
            return
        }
        data.append(0x0A)
        queue.async { writeAll(data) }
    }

    /// これまでに emit したものを書き切るまで待つ
    static func flush() { queue.sync {} }

    private static func writeAll(_ data: Data) {
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard var p = raw.baseAddress else { return }
            var left = raw.count
            while left > 0 {
                let n = write(fd, p, left)
                if n < 0 {
                    if errno == EINTR { continue }
                    // 親（コア）がいなくなった
                    stderrLog("stdout closed (errno \(errno)); exiting")
                    exit(0)
                }
                p += n; left -= n
            }
        }
    }
}

private let stderrLock = NSLock()
func stderrLog(_ s: String) {
    stderrLock.lock(); defer { stderrLock.unlock() }
    let t = Double(nowNs() / 1_000_000) / 1000
    // FileHandle.write は書けないと例外（-[NSConcreteFileHandle writeData:]）で落ちるので、write(2) で書いて失敗は無視する
    let line = "[myrec-helper \(String(format: "%.3f", t))] " + s + "\n"
    line.withCString { p in _ = write(STDERR_FILENO, p, strlen(p)) }
}

/// level: debug | info | warn | error
func logEvent(_ level: String, _ message: String) {
    stderrLog("\(level): \(message)")
    Out.emit(["t": "log", "level": level, "message": message])
}

func sendAck(_ id: String, _ extra: [String: Any] = [:]) {
    var o = extra; o["t"] = "ack"; o["id"] = id
    Out.emit(o)
}

func sendError(_ id: String, kind: String, _ message: String) {
    stderrLog("error id=\(id) kind=\(kind): \(message)")
    Out.emit(["t": "error", "id": id, "kind": kind, "message": message])
}

func sendTrackState(_ track: String, _ state: String, _ detail: String?) {
    stderrLog("track \(track) → \(state) \(detail ?? "")")
    var o: [String: Any] = ["t": "track_state", "track": track, "state": state]
    if let detail { o["detail"] = detail }
    Out.emit(o)
}

struct HelperError: Error, CustomStringConvertible {
    let kind: String   // fatal | retryable
    let message: String
    static func fatal(_ m: String) -> HelperError { HelperError(kind: "fatal", message: m) }
    static func retryable(_ m: String) -> HelperError { HelperError(kind: "retryable", message: m) }
    var description: String { "\(kind): \(message)" }
}
