import SwiftUI

/// 対面の同時翻訳（17.104）。iPhone を 2 人の間に置き、上半分を相手（英語）、下半分を自分（日本語）が読む
struct TalkView: View {
    @Environment(AppModel.self) private var model
    let talk: TalkSession
    let live: LiveState
    /// 反転：上半分を 180 度回す（向かい合うとき）。通常：上下とも同じ向き（並んで見るとき）
    @AppStorage("talkFlipped") private var flipped = true

    var body: some View {
        VStack(spacing: 0) {
            TalkHalf(side: .en, talk: talk) { model.switchTalk(.en) }
                .rotationEffect(.degrees(flipped ? 180 : 0))
                .background(Color(.secondarySystemBackground).ignoresSafeArea(edges: [.top, .horizontal]))
            strip
            TalkHalf(side: .ja, talk: talk) { model.switchTalk(.ja) }
        }
        .background(Color(.systemBackground).ignoresSafeArea())
    }

    private var strip: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                status
                Spacer(minLength: 0)
                direction
                Spacer(minLength: 0)
                back
            }
            VStack(spacing: 6) {
                HStack(spacing: 10) {
                    status
                    Spacer(minLength: 0)
                    direction
                }
                back
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(Color(.systemBackground).ignoresSafeArea(edges: .horizontal))
        .overlay(alignment: .top) { Divider() }
        .overlay(alignment: .bottom) { Divider() }
    }

    private var status: some View {
        HStack(spacing: 6) {
            Circle().fill(live.interrupted ? Color.orange : Theme.rec).frame(width: 9, height: 9)
            if live.interrupted {
                Text("中断中").font(.footnote.weight(.semibold))
            } else {
                TimelineView(.periodic(from: .now, by: 1)) { c in
                    Text(clock(Int(c.date.timeIntervalSince(live.startedAt) * 1000))).font(.footnote.weight(.semibold)).monospacedDigit()
                }
            }
        }
        .lineLimit(1).fixedSize()
        .accessibilityElement(children: .combine)
        .accessibilityLabel(live.interrupted ? "録音は中断中" : "録音中")
        .accessibilityIdentifier("talk-status")
    }

    private var direction: some View {
        Picker("表示の向き", selection: $flipped) {
            Text("反転").tag(true)
            Text("通常").tag(false)
        }
        .pickerStyle(.segmented)
        .fixedSize()
        .accessibilityHint("反転は向かい合って、通常は並んで見るときの向きです")
    }

    private var back: some View {
        Button { model.endTalk() } label: {
            Text("録音画面に戻る").font(.footnote.weight(.semibold)).lineLimit(1).fixedSize().frame(minHeight: 44).contentShape(Rectangle())
        }
    }
}

/// 片側の半分。その人の言語だけで書く
private struct TalkHalf: View {
    let side: TalkLang
    let talk: TalkSession
    let speak: () -> Void

    private var active: Bool { talk.lang == side }

    var body: some View {
        VStack(spacing: 10) {
            sentences.frame(maxWidth: .infinity, maxHeight: .infinity)
            Button { if !active { speak() } } label: {
                Label(buttonText, systemImage: active ? "waveform" : "mic")
                    .font(.headline).lineLimit(2).minimumScaleFactor(0.6).multilineTextAlignment(.center)
                    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .frame(maxWidth: .infinity, minHeight: 60)
                    .foregroundStyle(active ? Color(.systemBackground) : Color("AccentColor"))
                    .background(active ? Color("AccentColor") : Color("AccentColor").opacity(0.12), in: RoundedRectangle(cornerRadius: 16))
                    .overlay { if !active { RoundedRectangle(cornerRadius: 16).stroke(Color("AccentColor"), lineWidth: 1.5) } }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(spoken(buttonText))
            .accessibilityAddTraits(active ? .isSelected : [])
            .accessibilityIdentifier("talk-\(side.rawValue)-button")
        }
        .padding(.horizontal, 20).padding(.vertical, 12)
        .environment(\.locale, Locale(identifier: side.locale))
    }

    /// 大きく出せるだけ大きく出し、それでも入らない長い文は、この半分の中でスクロールする
    private var sentences: some View {
        let s = talk.board.shown
        return ViewThatFits(in: .vertical) {
            column(s.previous, s.current, .title2)
            column(s.previous, s.current, .title3)
            ScrollViewReader { proxy in
                ScrollView { column(s.previous, s.current, .title3) }
                    .onAppear { proxy.scrollTo("current", anchor: .top) }
                    .onChange(of: s.current) { _, _ in proxy.scrollTo("current", anchor: .top) }
            }
        }
    }

    private func column(_ previous: TalkRow?, _ current: TalkRow?, _ font: Font) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if let previous {
                Text(previous.text(on: side) ?? note(previous))
                    .font(.subheadline).foregroundStyle(.secondary)
                    .accessibilityIdentifier("talk-\(side.rawValue)-previous")
            }
            VStack(alignment: .leading, spacing: 8) {
                if let current {
                    if let t = current.text(on: side) {
                        Text(t).font(font.bold()).accessibilityLabel(spoken(t)).accessibilityIdentifier("talk-\(side.rawValue)-current")
                    }
                    if current.state == .failed || current.text(on: side) == nil {
                        Text(note(current)).font(.body).foregroundStyle(.secondary)
                            .accessibilityLabel(spoken(note(current))).accessibilityIdentifier("talk-\(side.rawValue)-note")
                    }
                } else {
                    Text(side == .ja ? "話すと、ここに日本語で出ます。" : "The conversation will appear here in English.").font(.body).foregroundStyle(.secondary)
                }
            }
            .id("current")
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func note(_ r: TalkRow) -> String {
        if r.busy { return side == .ja ? "混み合っています。少し待ってください。" : "Translation is busy. Please wait a moment." }
        if r.state == .failed { return side == .ja ? "翻訳できませんでした。もう一度話してください。" : "Translation unavailable. Please say it again." }
        return side == .ja ? "翻訳しています…" : "Translating…"
    }
    private var buttonText: String {
        switch (side, active) {
        case (.ja, true): return "日本語を聞き取り中"
        case (.ja, false): return "押して日本語で話す"
        case (.en, true): return "Listening in English"
        case (.en, false): return "Tap to speak English"
        }
    }
    /// VoiceOver に、その言語の声で読ませる
    private func spoken(_ s: String) -> Text {
        var a = AttributedString(s)
        a.languageIdentifier = side.locale
        return Text(a)
    }
}
