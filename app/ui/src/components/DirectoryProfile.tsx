import type { DirProfileData } from "../types";
import { openMeeting } from "../router";

export const profileGroups = {
  person: [
    ["仕事・連絡先", { department: "部署", phone: "電話", mobile: "携帯電話" }],
    ["人となり", { hobbies: "趣味", interests: "関心", personality: "人柄", communicationStyle: "コミュニケーション", preferences: "好み・配慮事項" }],
    ["SNS・その他", { facebook: "Facebook", line: "LINE", linkedin: "LinkedIn", x: "X", website: "Webサイト", otherContacts: "その他の連絡先" }],
  ],
  company: [
    ["会社概要", { legalName: "正式名称", industry: "業種", business: "事業内容", representative: "代表者", founded: "設立", employees: "従業員数", capital: "資本金", corporateNumber: "法人番号", fiscalYearEnd: "決算期" }],
    ["所在地・連絡先", { postalCode: "郵便番号", address: "住所", phone: "電話", website: "Webサイト", facebook: "Facebook", linkedin: "LinkedIn" }],
  ],
} satisfies Record<string, [string, Record<string, string>][] >;

/** 空文字は手動クリア。未変更・未知の項目は送信しない。 */
export function profileDiff(before: Record<string, string> = {}, draft: Record<string, string> = {}) {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== (before[key] ?? "")));
}

export function DirectoryProfile({ kind, data = {}, draft, onChange }: {
  kind: "person" | "company";
  data?: DirProfileData;
  draft?: Record<string, string>;
  onChange?: (value: Record<string, string>) => void;
}) {
  return <div className="dir-profile">
    {onChange && <p className="muted small">手で変更・クリアして保存した項目は、以後 AI が上書きしません。自由な補足はメモに残せます。各項目は2000文字までです。</p>}
    {profileGroups[kind].map(([group, fields]) => {
      const entries = Object.entries(fields).filter(([key]) => onChange || data.profile?.[key] || data.profileMeta?.[key]);
      if (!entries.length) return null;
      return <fieldset key={group} className="dir-profile-group"><legend>{group}</legend>
        <div className="dir-profile-grid">{entries.map(([key, label]) => {
          const meta = data.profileMeta?.[key];
          const value = draft?.[key] ?? data.profile?.[key] ?? "";
          return <div className="field" key={key}>
            {onChange ? <label className="field">{label}<textarea className="textarea" rows={2} maxLength={2000} value={value} onChange={(e) => onChange({ ...draft, [key]: e.target.value })} /></label>
              : <><span className="muted small">{label}</span><span className="dir-profile-value">{value || "（クリア済み）"}</span></>}
            {meta && <span className="small muted dir-profile-source">
              {meta.source === "ai" ? "AI" : "手動"}・{meta.locked ? "AI 上書き不可" : "AI 更新可"}
              {meta.updatedAt && <time dateTime={meta.updatedAt}>{new Date(meta.updatedAt).toLocaleString("ja-JP")}</time>}
              {meta.meetingId && <button type="button" className="btn-link" onClick={() => openMeeting(meta.meetingId!)}>出典の会議を開く</button>}
            </span>}
          </div>;
        })}</div>
      </fieldset>;
    })}
  </div>;
}
