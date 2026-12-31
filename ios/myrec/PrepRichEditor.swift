import SwiftUI
import WebKit

/// 本文の編集だけを同梱した Web エディタで行う。ログイン情報は Web 側に渡さない。
struct PrepRichEditor: UIViewRepresentable {
    @Binding var text: String
    let label: String
    let files: [JSON]
    let maxLength: Int?
    let addImage: (String, Data) async throws -> JSON
    let imageURL: (String) async throws -> URL
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    init(text: Binding<String>, label: String, files: [JSON], maxLength: Int?,
         addImage: @escaping (String, Data) async throws -> JSON,
         imageURL: @escaping (String) async throws -> URL) {
        self._text = text
        self.label = label
        self.files = files
        self.maxLength = maxLength
        self.addImage = addImage
        self.imageURL = imageURL
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: WKWebView, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 300, height: verticalSizeClass == .compact ? 186 : 248)
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "prep")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.isScrollEnabled = false
        web.allowsLinkPreview = false
        context.coordinator.load(web)
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.field = self
        context.coordinator.update(web)
    }

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: "prep", contentWorld: .page)
        web.navigationDelegate = nil
        web.stopLoading()
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
        var field: PrepRichEditor
        private var ready = false
        private var revision = 0
        private var previous: Snapshot?
        private struct Snapshot: Equatable, Encodable {
            let text: String
            let label: String
            let files: [JSON]
            let limit: Int?
            let dark: Bool
            let revision: Int
        }

        init(_ field: PrepRichEditor) { self.field = field }

        func load(_ web: WKWebView) {
            ready = false
            revision = 0
            previous = nil
            guard let url = Bundle.main.url(forResource: "PrepEditor", withExtension: "html"),
                  let html = try? String(contentsOf: url, encoding: .utf8) else {
                web.loadHTMLString("エディタを読み込めませんでした", baseURL: nil)
                return
            }
            web.loadHTMLString(html, baseURL: nil)
        }

        func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
        }

        func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            update(web)
        }

        func webViewWebContentProcessDidTerminate(_ web: WKWebView) { load(web) }

        func update(_ web: WKWebView) {
            guard ready else { return }
            let current = Snapshot(text: field.text, label: field.label, files: field.files,
                                   limit: field.maxLength, dark: field.colorScheme == .dark, revision: revision)
            guard previous != current, let data = try? JSONEncoder().encode(current),
                  let value = try? JSONSerialization.jsonObject(with: data) else { return }
            previous = current
            web.callAsyncJavaScript("window.updatePrep(value)", arguments: ["value": value], in: nil, in: .page, completionHandler: nil)
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            guard message.frameInfo.isMainFrame, message.webView?.url?.absoluteString == "about:blank",
                  let body = message.body as? [String: Any], let op = body["op"] as? String else {
                replyHandler(nil, "操作を確認できませんでした")
                return
            }
            if op == "edit", let text = body["text"] as? String, let number = body["revision"] as? Int,
               number > revision, field.maxLength.map({ text.utf16.count <= $0 || text.utf16.count < field.text.utf16.count }) ?? true {
                revision = number
                field.text = text
                replyHandler(true, nil)
                return
            }
            Task {
                do {
                    if op == "source", let id = body["id"] as? String,
                       field.files.contains(where: { $0["id"].string == id }) {
                        let url = try await field.imageURL(id)
                        replyHandler(url.absoluteString, nil)
                    } else if op == "add", let name = body["name"] as? String,
                              let encoded = body["data"] as? String, encoded.utf8.count <= 28_000_000,
                              let data = Data(base64Encoded: encoded), data.count <= 20 * 1024 * 1024 {
                        let file = try await field.addImage(name, data)
                        replyHandler(try JSONSerialization.jsonObject(with: JSONEncoder().encode(file)), nil)
                    } else {
                        replyHandler(nil, "本文または画像を確認してください")
                    }
                } catch {
                    replyHandler(nil, error.localizedDescription)
                }
            }
        }
    }
}
