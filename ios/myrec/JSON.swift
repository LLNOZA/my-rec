import Foundation

/// 会議の文書（MeetingDoc）を、知らない項目も落とさずに持つための JSON
enum JSON: Codable, Equatable {
    case null
    case bool(Bool)
    case num(Double)
    case str(String)
    case arr([JSON])
    case obj([String: JSON])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .num(n) }
        else if let s = try? c.decode(String.self) { self = .str(s) }
        else if let a = try? c.decode([JSON].self) { self = .arr(a) }
        else { self = .obj(try c.decode([String: JSON].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .num(let n):
            if n.rounded() == n, abs(n) < 9e15 { try c.encode(Int64(n)) } else { try c.encode(n) }
        case .str(let s): try c.encode(s)
        case .arr(let a): try c.encode(a)
        case .obj(let o): try c.encode(o)
        }
    }

    subscript(key: String) -> JSON {
        get { if case .obj(let o) = self { return o[key] ?? .null } else { return .null } }
        set {
            var o: [String: JSON] = [:]
            if case .obj(let cur) = self { o = cur }
            o[key] = newValue
            self = .obj(o)
        }
    }

    var string: String? { if case .str(let s) = self { return s } else { return nil } }
    var double: Double? { if case .num(let n) = self { return n } else { return nil } }
    var int: Int? { double.map { Int($0) } }
    var bool: Bool? { if case .bool(let b) = self { return b } else { return nil } }
    var array: [JSON] { if case .arr(let a) = self { return a } else { return [] } }
    var isNull: Bool { self == .null }

    static func from(_ s: String?) -> JSON { s.map { .str($0) } ?? .null }
    static func from(_ n: Int?) -> JSON { n.map { .num(Double($0)) } ?? .null }

    /// 速い読み方。Codable の init(from:) は値ごとに型を試して例外を出すので、大きな会議の文書だと重い
    static func parse(_ data: Data) throws -> JSON { JSON(any: try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) }

    init(any v: Any) {
        switch v {
        case let s as String: self = .str(s)
        case let n as NSNumber:
            self = CFGetTypeID(n) == CFBooleanGetTypeID() ? .bool(n.boolValue) : .num(n.doubleValue)
        case let a as [Any]: self = .arr(a.map(JSON.init(any:)))
        case let o as [String: Any]: self = .obj(o.mapValues(JSON.init(any:)))
        default: self = .null
        }
    }
    /// Foundation の値に戻す（JSONSerialization で書くため）。整数は整数のまま
    var any: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .num(let n): return n.rounded() == n && abs(n) < 9e15 ? NSNumber(value: Int64(n)) : NSNumber(value: n)
        case .str(let s): return s
        case .arr(let a): return a.map(\.any)
        case .obj(let o): return o.mapValues(\.any)
        }
    }
    /// 速い書き方。JSONEncoder は値ごとにコンテナを作るので、長い会議の文書だと重い
    func data() -> Data {
        if case .obj = self {} else if case .arr = self {} else { return (try? JSONEncoder().encode(self)) ?? Data("null".utf8) }
        return (try? JSONSerialization.data(withJSONObject: any, options: [.withoutEscapingSlashes])) ?? Data("null".utf8)
    }
}

/// ULID（ブラウザ版・Mac アプリと同じ形：時刻 10 文字 + 乱数 16 文字）
func ulid(now: Date = Date()) -> String {
    let a = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    var t = UInt64(max(0, now.timeIntervalSince1970 * 1000))
    var time = [Character](repeating: "0", count: 10)
    for i in stride(from: 9, through: 0, by: -1) {
        time[i] = a[Int(t % 32)]
        t /= 32
    }
    var rnd = ""
    for _ in 0..<16 { rnd.append(a[Int.random(in: 0..<32)]) }
    return String(time) + rnd
}

private let isoFrac: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()
private let isoPlain = ISO8601DateFormatter()

func nowIso(_ d: Date = Date()) -> String { isoFrac.string(from: d) }
func parseIso(_ s: String?) -> Date? {
    guard let s else { return nil }
    return isoFrac.date(from: s) ?? isoPlain.date(from: s)
}
