pub(super) fn browser_prefixes(name: &str) -> Vec<String> {
    match name {
        "Zoom" | "zoom.us" | "Zoom Workplace" => vec!["us.zoom.xos".into()],
        "Microsoft Teams" | "Teams" => vec!["com.microsoft.teams2".into(), "com.microsoft.teams".into()],
        "Microsoft Edge" => vec!["com.microsoft.edgemac".into()],
        "Arc" => vec!["company.thebrowser.Browser".into()],
        "Brave" => vec!["com.brave.Browser".into()],
        "Firefox" => vec!["org.mozilla.firefox".into()],
        "Safari" => vec!["com.apple.WebKit.GPU".into()],
        "Google Chrome" => vec!["com.google.Chrome".into()],
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn edge_does_not_capture_chrome() {
        assert_eq!(browser_prefixes("Microsoft Edge"), vec!["com.microsoft.edgemac"]);
    }
    #[test]
    fn native_targets_do_not_fall_back_to_chrome() {
        assert_eq!(browser_prefixes("Zoom Workplace"), vec!["us.zoom.xos"]);
        assert_eq!(browser_prefixes("Microsoft Teams"), vec!["com.microsoft.teams2", "com.microsoft.teams"]);
    }
    #[test]
    fn unknown_target_is_never_silently_chrome() {
        assert!(browser_prefixes("Unknown app").is_empty());
    }
    #[test]
    fn safari_uses_its_audio_process() {
        assert_eq!(browser_prefixes("Safari"), vec!["com.apple.WebKit.GPU"]);
    }
}

/// 入力中のアプリが一意で、予定サービスと紐付けに矛盾しない場合だけ採用する。
pub(super) fn native_handoff(apps: &[crate::detect::Seen], url: Option<&str>, attached: Option<&str>) -> Option<(String, String)> {
    let host = url?.strip_prefix("https://")?.split('/').next()?.split(':').next()?;
    let service = if host == "zoom.us" || host.ends_with(".zoom.us") { "zoom" }
        else if host == "teams.microsoft.com" || host == "teams.live.com" { "teams" }
        else { return None };
    let mut inputs = apps.iter().filter(|a| a.input && crate::detect::classify(&a.bundle, &a.name).tier != crate::detect::Tier::Ignore);
    let app = inputs.next()?;
    if inputs.next().is_some() { return None; }
    let class = crate::detect::classify(&app.bundle, &app.name);
    if class.key != service { return None; }
    if attached.is_some_and(|b| b != app.bundle && crate::detect::classify(b, "").tier != crate::detect::Tier::Browser) { return None; }
    Some((class.label, app.bundle.clone()))
}

#[cfg(test)]
mod handoff_tests {
    use super::*;
    fn app(bundle: &str, input: bool) -> crate::detect::Seen {
        crate::detect::Seen { bundle: bundle.into(), name: String::new(), input, output: true, procs: vec![] }
    }
    #[test]
    fn handoff_requires_unique_input_and_matching_service_and_attachment() {
        let zoom = app("us.zoom.xos", true);
        let url = Some("https://example.zoom.us/j/123456");
        assert!(native_handoff(&[zoom.clone()], url, None).is_some());
        assert!(native_handoff(&[app("us.zoom.xos", false)], url, None).is_none());
        assert!(native_handoff(&[zoom.clone(), app("com.google.Chrome", true)], url, None).is_none());
        assert!(native_handoff(&[zoom.clone()], Some("https://teams.microsoft.com/l/meetup"), None).is_none());
        assert!(native_handoff(&[zoom.clone()], url, Some("com.google.Chrome")).is_some());
        assert!(native_handoff(&[zoom.clone()], url, Some("com.microsoft.teams2")).is_none());
        assert!(native_handoff(&[zoom], Some("https://zoom.us.example.org/j/123456"), None).is_none());
        assert!(native_handoff(&[app("com.microsoft.teams2", true)], Some("https://teams.microsoft.com/l/meetup"), Some("com.microsoft.teams2")).is_some());
    }
}
