import SwiftUI

/// 録音中の画面
struct LiveView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var marked = 0
    @State private var memo = false
    @State private var talkStarting = false
    @State private var talkError: String?

    var body: some View {
        if let live = model.live {
            content(live)
        } else {
            Color.clear.onAppear { dismiss() }
        }
    }

    private func content(_ live: LiveState) -> some View {
        let utts = model.visibleUtterances(live.meetingId)
        let marks = model.doc(live.meetingId)?.highlights.count ?? 0
        return VStack(spacing: 0) {
            HStack {
                Button { dismiss() } label: { Image(systemName: "chevron.down").font(.title3) }.accessibilityLabel("たたむ")
                Spacer()
                Text(model.doc(live.meetingId)?.title ?? "").font(.subheadline.weight(.medium)).lineLimit(1)
                Spacer()
                Text(live.engine.label).font(.caption).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16).padding(.vertical, 12)

            VStack(spacing: 8) {
                TimelineView(.periodic(from: .now, by: 1)) { c in
                    Text(clock(Int(c.date.timeIntervalSince(live.startedAt) * 1000)))
                        .font(.system(size: 44, weight: .semibold, design: .rounded)).monospacedDigit()
                }
                HStack(spacing: 8) {
                    Circle().fill(live.interrupted ? Color.orange : Theme.rec).frame(width: 8, height: 8)
                    Text(live.interrupted ? "中断中（電話やほかのアプリが音を使っています）" : live.stopping ? "仕上げています…" : live.speaking ? "聞き取っています" : "録音中")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                LevelMeter(state: live)
            }
            .padding(.bottom, 12)

            if live.interrupted {
                Button("録音を再開する") { model.resumeIfInterrupted() }.buttonStyle(.bordered).padding(.bottom, 8)
            }
            if let e = live.error {
                VStack(alignment: .leading, spacing: 8) {
                    Text("文字にできなかった区間が \(live.failedCount) 件あります").font(.footnote.weight(.semibold))
                    Text(e).font(.footnote).foregroundStyle(.secondary)
                    Text("録音は続いています。").font(.footnote).foregroundStyle(.secondary)
                    Button("もう一度試す") { model.retryFailed() }.font(.footnote.weight(.semibold))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                .padding(.horizontal, 16).padding(.bottom, 8)
            }

            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        if utts.isEmpty {
                            Text("話すと、ひと区切りごとにここへ字幕が出ます。画面を消しても録音は続きます。")
                                .font(.footnote).foregroundStyle(.secondary).padding(.top, 24).frame(maxWidth: .infinity)
                        }
                        ForEach(utts) { u in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(clock(u.startMs)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                                Text(u.text)
                            }
                            .id(u.id)
                        }
                        if live.pending > 0 {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text("文字にしています…").font(.footnote).foregroundStyle(.secondary)
                            }
                            .id("pending")
                        }
                    }
                    .padding(16)
                }
                .onChange(of: utts.count) { _, _ in
                    if let last = utts.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
                }
            }

            // 1 列に入らなければ段を分ける（文字を切らない）
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    markButton(marks)
                    talkButton
                    memoButton
                }
                VStack(spacing: 10) {
                    HStack(spacing: 10) {
                        markButton(marks)
                        memoButton
                    }
                    talkButton
                }
                VStack(spacing: 10) {
                    markButton(marks)
                    memoButton
                    talkButton
                }
            }
            .buttonStyle(.bordered)
            .sensoryFeedback(.success, trigger: marked)
            .alert("同時翻訳を始められません", isPresented: Binding(get: { talkError != nil }, set: { if !$0 { talkError = nil } })) {
                Button("閉じる", role: .cancel) {}
            } message: { Text((talkError ?? "") + "\n録音は続いています。") }
            .fullScreenCover(isPresented: Binding(get: { model.talk != nil }, set: { if !$0 { model.endTalk() } })) {
                if let talk = model.talk { TalkView(talk: talk, live: live) }
            }
            .sheet(isPresented: $memo) { MemoSheet(id: live.meetingId, live: true) }
            .disabled(live.stopping)
            .padding(.horizontal, 16).padding(.top, 10)

            Button {
                Task { await model.stopRecording() }
            } label: {
                HStack {
                    if live.stopping { ProgressView().tint(.white) } else { Image(systemName: "stop.fill") }
                    Text(live.stopping ? "仕上げています…" : "録音を終える").fontWeight(.semibold)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 14)
            }
            .buttonStyle(.borderedProminent).tint(Theme.rec)
            .disabled(live.stopping)
            .padding(.horizontal, 16).padding(.vertical, 10)
        }
        .interactiveDismissDisabled()
    }

    private func markButton(_ marks: Int) -> some View {
        Button {
            model.addHighlight()
            marked += 1
        } label: { actionLabel(marks > 0 ? "印をつける（\(marks)）" : "印をつける", "star") }
    }
    private var memoButton: some View {
        Button { memo = true } label: { actionLabel("メモ", "square.and.pencil") }
    }
    private var talkButton: some View {
        Button {
            talkStarting = true
            Task {
                do { try await model.startTalk() } catch { talkError = error.localizedDescription }
                talkStarting = false
            }
        } label: { actionLabel("同時翻訳", "character.bubble") }
        .disabled(talkStarting)
    }
    private func actionLabel(_ text: String, _ icon: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: icon)
            Text(text).font(.subheadline).lineLimit(1).fixedSize()
        }
        .frame(maxWidth: .infinity).padding(.vertical, 4)
        .accessibilityElement(children: .ignore).accessibilityLabel(text)
    }
}

/// マイクの音の大きさ
/// 音の大きさは 1 秒に何度も変わる。ここだけで読むので、録音画面ぜんたい（字幕の一覧）は描き直さない
struct LevelMeter: View {
    let state: LiveState
    var body: some View {
        let level = state.interrupted ? 0 : state.level
        // 小さな声でも動きが見えるよう、対数に近い形でのばす
        let v = min(1, max(0, (log10(max(Double(level), 0.0005)) + 3.3) / 2.6))
        HStack(spacing: 3) {
            ForEach(0..<24, id: \.self) { i in
                Capsule()
                    .fill(Double(i) / 24 < v ? Theme.mint : Color(.systemGray5))
                    .frame(width: 5, height: 18)
            }
        }
        .animation(.linear(duration: 0.08), value: v)
        .accessibilityHidden(true)
    }
}
