// 録音用の16bitモノラルPCMを100msずつ確認。切替時の残音、微小なノイズ、単発のクリックを除く。
struct BrowserSignal {
    private var consecutive = 0
    private(set) var confirmed = false

    mutating func observe(peak: Int, elapsedChunks: Int) {
        guard !confirmed, elapsedChunks > 10 else { return }  // 最初の1秒は判定外
        consecutive = peak > 32 ? consecutive + 1 : 0          // 約 -60 dBFS
        if consecutive >= 3 { confirmed = true }
    }
}

// タップを作り直しても、機器変更後の確認・再試行・警告はブラウザ系統に残す。
struct BrowserSilenceWatch {
    enum Action: Equatable {
        case retry, warn, resumed, stopped

        var event: [String: Any]? {
            guard self != .retry else { return nil }
            let detail = self == .warn ? "digital silence after audio device change and tap retry"
                : (self == .resumed ? "resumed" : "stopped")
            return ["t": "browser_audio", "reason": "silent_after_change", "ok": self != .warn, "detail": detail]
        }
    }

    private(set) var checking = false
    private var retried = false
    private var warned = false
    private var lastChunks: Int?
    private var quietChunks = 0

    mutating func routeChanged() {
        checking = true
        retried = false
        // 警告中の機器変更は復帰の証拠にならない
        tapReplaced()
    }

    mutating func tapReplaced() {
        lastChunks = nil
        quietChunks = 0
    }

    /// 各タップで変換済みの PCM（100ms 単位）を数える。出力を開いたままの会議でも、
    /// 機器変更後に一度信号を確認したら、その後の発言の間は監視しない。
    mutating func observe(chunks: Int, hasSignal: Bool, playing: Bool) -> Action? {
        guard checking else { return nil }
        if hasSignal {
            let result: Action? = warned ? .resumed : nil
            self = BrowserSilenceWatch()
            return result
        }
        guard playing else { tapReplaced(); return nil }
        let previous = lastChunks
        lastChunks = chunks
        guard let previous, chunks > previous else { quietChunks = 0; return nil }
        quietChunks += chunks - previous
        guard quietChunks >= 120 else { return nil }
        if !retried {
            retried = true
            tapReplaced()
            return .retry
        }
        guard !warned else { return nil }
        warned = true
        return .warn
    }

    mutating func stop() -> Action? {
        defer { self = BrowserSilenceWatch() }
        return warned ? .stopped : nil
    }
}
