// 既定のサーバーの URL を、リポジトリ直下の .env.local（または環境変数 MYREC_SERVER_URL）から埋め込む。
// 公開リポジトリには本番の URL を書かない。どちらもなければ空（ログイン画面で URL を入れる）。
use std::path::Path;

fn main() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.env.local");
    println!("cargo:rerun-if-changed={}", file.display());
    println!("cargo:rerun-if-env-changed=MYREC_SERVER_URL");
    let from_file = std::fs::read_to_string(&file).ok().and_then(|s| {
        s.lines()
            .filter_map(|l| l.trim().strip_prefix("MYREC_SERVER_URL="))
            .map(|v| v.trim().trim_matches('"').to_string())
            .last()
    });
    let url = std::env::var("MYREC_SERVER_URL").ok().filter(|s| !s.trim().is_empty()).or(from_file).unwrap_or_default();
    if url.trim().is_empty() && std::env::var("PROFILE").as_deref() == Ok("release") {
        // 配るビルドで既定のサーバーが空だと、ログイン画面の既定が空になる（自動更新はログイン中のサーバーで確かめる）
        println!("cargo:warning=MYREC_SERVER_URL が空です（リポジトリ直下の .env.local がない）。配るビルドなら .env.local を置いてください");
    }
    println!("cargo:rustc-env=MYREC_DEFAULT_SERVER_URL={}", url.trim().trim_end_matches('/'));
}
