// カレンダー（CONTRACTS.md 17.16）：Mac の「カレンダー」に入っているアカウント（Google など、ドメインはばらばらでよい）の
// カレンダーの一覧、期間の予定、予定の作成・変更・削除。書いたものは Mac を通して Google カレンダーなどに反映される。
import Foundation
import AppKit
import EventKit

private func hexColor(_ c: CGColor?) -> String {
    guard let c, let rgb = NSColor(cgColor: c)?.usingColorSpace(.sRGB) else { return "#8a8f98" }
    return String(format: "#%02x%02x%02x", Int(rgb.redComponent * 255), Int(rgb.greenComponent * 255), Int(rgb.blueComponent * 255))
}

private func sourceKind(_ t: EKSourceType) -> String {
    switch t {
    case .local: return "local"
    case .exchange: return "exchange"
    case .calDAV: return "caldav"
    case .mobileMe: return "icloud"
    case .subscribed: return "subscribed"
    case .birthdays: return "birthdays"
    @unknown default: return "other"
    }
}

/// アカウント（source）ごとのカレンダー
func listCalendars() -> [String: Any] {
    let (ok, why) = ensureCalendarAccess()
    guard ok else { return ["authorized": false, "reason": why ?? "denied", "calendars": [Any]()] }
    let def = eventStore.defaultCalendarForNewEvents?.calendarIdentifier
    let cals: [[String: Any]] = eventStore.calendars(for: .event).map { c in
        [
            "id": c.calendarIdentifier,
            "title": c.title,
            "color": hexColor(c.cgColor),
            "account": c.source?.title ?? "",
            "accountId": c.source?.sourceIdentifier ?? "",
            "kind": sourceKind(c.source?.sourceType ?? .local),
            "writable": c.allowsContentModifications,
            "default": c.calendarIdentifier == def,
        ]
    }
    return ["authorized": true, "calendars": cals]
}

/// 17.22 予定の ID：繰り返しの予定はどの回も eventIdentifier が同じなので、その回の元の開始時刻を付けて 1 回ずつの ID にする（「基の ID@開始時刻」）
func occurrenceID(_ e: EKEvent) -> String {
    let base = e.eventIdentifier ?? e.calendarItemIdentifier
    guard e.hasRecurrenceRules || e.occurrenceDate != e.startDate else { return base }
    return "\(base)@\(rfc3339.string(from: e.occurrenceDate ?? e.startDate))"
}

/// ID から、その回の予定を探す。event(withIdentifier:) は繰り返しの予定だとシリーズの初回を返すので、回の開始時刻のまわりを探して同じ回を選ぶ
func findOccurrence(_ id: String) -> EKEvent? {
    guard let at = id.range(of: "@", options: .backwards), let occ = parseDate(String(id[at.upperBound...])) else {
        return eventStore.event(withIdentifier: id)
    }
    let base = String(id[..<at.lowerBound])
    let pred = eventStore.predicateForEvents(withStart: occ.addingTimeInterval(-36 * 3600), end: occ.addingTimeInterval(36 * 3600), calendars: nil)
    let cands = eventStore.events(matching: pred).filter { ($0.eventIdentifier ?? $0.calendarItemIdentifier) == base }
    // 動かした回も、元の開始時刻（occurrenceDate）は変わらない
    return cands.first { abs(($0.occurrenceDate ?? $0.startDate).timeIntervalSince(occ)) < 1 }
}

private func eventJSON(_ e: EKEvent) -> [String: Any] {
    let url = matchMeetingURL(in: [e.url?.absoluteString, e.location, e.notes])
    let people = attendees(of: e)
    let selfOrganizer = e.organizer?.isCurrentUser ?? true
    return [
        "id": occurrenceID(e),
        "calendarId": e.calendar?.calendarIdentifier ?? "",
        "title": e.title ?? "",
        "start": rfc3339.string(from: e.startDate),
        "end": rfc3339.string(from: e.endDate),
        "allDay": e.isAllDay,
        "location": e.location ?? "",
        "notes": e.notes ?? "",
        "url": url ?? NSNull(),
        "attendees": people,
        "organizerIsSelf": selfOrganizer,
        "recurring": e.hasRecurrenceRules,
        "writable": e.calendar?.allowsContentModifications ?? false,
        "uid": e.calendarItemExternalIdentifier ?? NSNull(),
        // 17.23 予定あり／空き・リマインダー（何分前。-1 はなし）
        "busy": e.availability != .free,
        "reminder": (e.alarms?.first?.relativeOffset).map { Int(-$0 / 60) } ?? -1,
    ]
}

/// 期間の予定（終日も含む）。calendars を渡せばそのカレンダーだけ
func listEventsRange(start: Date, end: Date, calendarIds: [String]?) -> [String: Any] {
    let (ok, why) = ensureCalendarAccess()
    guard ok else { return ["authorized": false, "reason": why ?? "denied", "events": [Any]()] }
    var cals: [EKCalendar]? = nil
    if let ids = calendarIds {
        let all = eventStore.calendars(for: .event)
        cals = all.filter { ids.contains($0.calendarIdentifier) }
        if cals!.isEmpty { return ["authorized": true, "events": [Any]()] }
    }
    let pred = eventStore.predicateForEvents(withStart: start, end: end, calendars: cals)
    let evs = eventStore.events(matching: pred).sorted { $0.startDate < $1.startDate }
    return ["authorized": true, "events": evs.map(eventJSON)]
}

/// 予定を作る・変える。id があれば変える（繰り返しの予定はその回だけ）
func saveEvent(_ m: [String: Any]) throws -> [String: Any] {
    let (ok, why) = ensureCalendarAccess()
    guard ok else { throw HelperError(kind: "permission", message: "カレンダーの許可がありません（\(why ?? "denied")）") }
    let id = m["id"] as? String ?? ""
    let e: EKEvent
    if !id.isEmpty {
        guard let found = findOccurrence(id) else { throw HelperError.fatal("予定が見つかりません（ほかで消された可能性があります）") }
        e = found
    } else {
        e = EKEvent(eventStore: eventStore)
    }
    if let cid = m["calendarId"] as? String, !cid.isEmpty {
        guard let cal = eventStore.calendar(withIdentifier: cid) else { throw HelperError.fatal("カレンダーが見つかりません") }
        guard cal.allowsContentModifications else { throw HelperError.fatal("このカレンダーには書き込めません（読むだけのカレンダーです）") }
        e.calendar = cal
    } else if e.calendar == nil {
        guard let cal = eventStore.defaultCalendarForNewEvents else { throw HelperError.fatal("書き込めるカレンダーがありません") }
        e.calendar = cal
    }
    if let t = m["title"] as? String { e.title = t }
    if let s = m["start"] as? String, let d = parseDate(s) { e.startDate = d }
    if let s = m["end"] as? String, let d = parseDate(s) { e.endDate = d }
    if let a = m["allDay"] as? Bool { e.isAllDay = a }
    if let l = m["location"] as? String { e.location = l.isEmpty ? nil : l }
    if let n = m["notes"] as? String { e.notes = n.isEmpty ? nil : n }
    if let u = m["url"] as? String { e.url = u.isEmpty ? nil : URL(string: u) }
    if let b = m["busy"] as? Bool { e.availability = b ? .busy : .free }
    if let r = m["reminder"] as? NSNumber {
        e.alarms?.forEach { e.removeAlarm($0) }
        if r.intValue >= 0 { e.addAlarm(EKAlarm(relativeOffset: TimeInterval(-r.intValue * 60))) }
    }
    guard e.startDate != nil, e.endDate != nil, e.endDate >= e.startDate else { throw HelperError.fatal("終わりは始まりより後にしてください") }
    // 繰り返しの予定：span が future なら、この回とこれ以降（17.20）
    let span: EKSpan = (m["span"] as? String) == "future" ? .futureEvents : .thisEvent
    try eventStore.save(e, span: span, commit: true)
    return ["event": eventJSON(e)]
}

func deleteEvent(id: String, future: Bool = false) throws {
    let (ok, why) = ensureCalendarAccess()
    guard ok else { throw HelperError(kind: "permission", message: "カレンダーの許可がありません（\(why ?? "denied")）") }
    guard let e = findOccurrence(id) else { throw HelperError.fatal("予定が見つかりません（ほかで消された可能性があります）") }
    try eventStore.remove(e, span: future ? .futureEvents : .thisEvent, commit: true)
}

/// カレンダーがほかで変わったら知らせる（Google 側の変更が Mac に届いたときなど）。続けて来ても 1 回にまとめる
final class CalendarWatch {
    private var pending: DispatchWorkItem?
    private var token: NSObjectProtocol?
    func start() {
        guard token == nil else { return }
        token = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: eventStore, queue: .main) { [weak self] _ in
            self?.pending?.cancel()
            let w = DispatchWorkItem { Out.emit(["t": "calendar_changed"]) }
            self?.pending = w
            DispatchQueue.main.asyncAfter(deadline: .now() + 1, execute: w)
        }
    }
}
let calendarWatch = CalendarWatch()
