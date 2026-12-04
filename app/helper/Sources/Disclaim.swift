// TCC（許可）の「責任のあるプロセス」を自分自身にするため、責任を放棄（disclaim）した子として自分を起動し直す。
// コアが直接この実行ファイルを起動すると、TCC は親（コア）を責任者とみなし、親の Info.plist に
// 使用目的の文字列がないと音声認識の許可要求でプロセスが落ちる（abort）。子にすると、この .app の
// Info.plist と bundle id（jp.myrec.helper）で許可が扱われる。
// 環境変数 MYREC_HELPER_NO_DISCLAIM=1 で無効にできる（親側が責任を持つ場合）。
import Foundation
import Darwin

private var spawnedChild: pid_t = 0
private typealias SetDisclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32

/// 子として起動し直した場合は、子の終了を待ってその終了コードで exit する（戻らない）。
func reexecAsDisclaimedChildIfNeeded() {
    if getenv("MYREC_HELPER_CHILD") != nil {
        watchForOrphaning()
        return
    }
    if getenv("MYREC_HELPER_NO_DISCLAIM") != nil { return }
    guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim") else { return } // RTLD_DEFAULT
    let setDisclaim = unsafeBitCast(sym, to: SetDisclaim.self)

    var size = UInt32(PATH_MAX)
    var buf = [CChar](repeating: 0, count: Int(size) + 1)
    guard _NSGetExecutablePath(&buf, &size) == 0 else { return }

    var attr: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attr)
    defer { posix_spawnattr_destroy(&attr) }
    guard setDisclaim(&attr, 1) == 0 else { return }

    setenv("MYREC_HELPER_CHILD", "1", 1)
    var pid: pid_t = 0
    let rc = posix_spawn(&pid, buf, nil, &attr, CommandLine.unsafeArgv, environ)
    guard rc == 0 else {
        unsetenv("MYREC_HELPER_CHILD")
        stderrLog("disclaimed spawn failed (\(rc)); running in-process")
        return
    }
    spawnedChild = pid
    for sig in [SIGTERM, SIGINT, SIGHUP, SIGQUIT] {
        signal(sig) { s in if spawnedChild > 0 { kill(spawnedChild, s) } }
    }
    var status: Int32 = 0
    while waitpid(pid, &status, 0) < 0 && errno == EINTR {}
    let sigNo = status & 0x7f
    if sigNo == 0 { exit((status >> 8) & 0xff) }
    signal(sigNo, SIG_DFL)
    kill(getpid(), sigNo)
    exit(128 + sigNo)
}

/// 親（中継役）が消えたら子も終わる
private var orphanTimer: DispatchSourceTimer?
private func watchForOrphaning() {
    let parent = getppid()
    let t = DispatchSource.makeTimerSource(queue: .global())
    t.schedule(deadline: .now() + 1, repeating: 1)
    t.setEventHandler { if getppid() != parent { exit(0) } }
    t.resume()
    orphanTimer = t
}
