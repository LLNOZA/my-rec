import Foundation
import Security

struct APIError: LocalizedError {
    var status: Int
    var code: String
    var message: String
    /// サーバーが待つように言った秒数（なければ 0）
    var retryAfter = 0
    var errorDescription: String? { message }
    static let offline = APIError(status: 0, code: "offline", message: "サーバーにつながりません")
}

/// myrec のサーバー（録音ボットの代理・同期・音声の置き場）を呼ぶ
struct API {
    var base: URL
    var token: String?

    static let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 30
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    func url(_ path: String) -> URL { URL(string: base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + path)! }

    @discardableResult
    func send(_ method: String, _ path: String, json body: JSON? = nil, data: Data? = nil, contentType: String? = nil, timeout: TimeInterval = 30) async throws -> JSON {
        var req = URLRequest(url: url(path))
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = body.data()
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        } else if let data {
            req.httpBody = data
            req.setValue(contentType ?? "application/octet-stream", forHTTPHeaderField: "Content-Type")
        }
        let (d, resp): (Data, URLResponse)
        do { (d, resp) = try await API.session.data(for: req) } catch { throw APIError.offline }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let parsed = (try? JSON.parse(d)) ?? .null
        guard (200..<300).contains(status) else {
            throw APIError(status: status, code: parsed["error"].string ?? "http_\(status)", message: parsed["message"].string ?? "サーバーがエラーを返しました（\(status)）",
                           retryAfter: (resp as? HTTPURLResponse)?.value(forHTTPHeaderField: "Retry-After").flatMap { Int($0) } ?? 0)
        }
        return parsed
    }

    /// ファイルから送る（録音。メモリに全部は載せない）
    func upload(_ path: String, file: URL, contentType: String) async throws {
        var req = URLRequest(url: url(path))
        req.httpMethod = "PUT"
        req.timeoutInterval = 600
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (d, resp): (Data, URLResponse)
        do { (d, resp) = try await API.session.upload(for: req, fromFile: file) } catch { throw APIError.offline }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let parsed = (try? JSON.parse(d)) ?? .null
            throw APIError(status: status, code: parsed["error"].string ?? "http_\(status)", message: parsed["message"].string ?? "サーバーがエラーを返しました（\(status)）")
        }
    }
}

/// 端末トークンはキーチェーンに置く
enum Keychain {
    private static let service = "jp.myrec.ios"

    static func get(_ key: String) -> String? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    static func set(_ key: String, _ value: String?) {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key]
        SecItemDelete(q as CFDictionary)
        guard let value else { return }
        var add = q
        add[kSecValueData as String] = Data(value.utf8)
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        SecItemAdd(add as CFDictionary, nil)
    }
}
