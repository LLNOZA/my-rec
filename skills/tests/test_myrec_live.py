"""実際の myrec.db に触れず、合成会議と WAL で CLI を確認する。"""

import json
import os
from pathlib import Path
import runpy
import select
import sqlite3
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "skills/myrec-live/scripts/myrec_live.py"
# アプリと同じテーブル定義を使う。FTS は読み手に不要。
SCHEMA = (ROOT / "app/core/src/db.rs").read_text().split('const SCHEMA: &str = r#"')[1]
SCHEMA = SCHEMA.split("CREATE VIRTUAL TABLE")[0] + """
ALTER TABLE meetings ADD COLUMN remote INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN extra TEXT;
ALTER TABLE utterances ADD COLUMN extra TEXT;
"""
MID = "01KTEST00ABC123"


class LiveReaderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "架空の会議 #1?.db"
        self.env = dict(os.environ, HOME=tmp.name, TZ="Asia/Tokyo")
        self.cmd = [sys.executable, "-B", str(SCRIPT), "--db", str(self.path)]
        self.db = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.meeting(MID, "定例 Meeting")

    def meeting(self, key, title, status="active", remote=0, day=1):
        self.db.execute("""INSERT INTO meetings(id,title,t0_utc,t0_mono,status,remote)
                           VALUES(?,?,?,0,?,?)""",
                        (key, title, f"2026-01-{day:02}T20:15:00.000Z", status, remote))

    def caption(self, uid, start, meeting=MID, hidden=None, text="仮の発言"):
        self.db.execute("""INSERT INTO utterances(id,meeting_id,speaker,start_ms,end_ms,text,
                           engine,finalized_at,hidden_reason,extra) VALUES(?,?,'mic',?,?,?,
                           'mac','2026-01-01T20:15:03Z',?,?)""",
                        (uid, meeting, start, start + 1000, text, hidden, '{"speakerName":"話者A"}'))

    def cli(self, *args, error=False):
        out = subprocess.run([*self.cmd, *args], capture_output=True, timeout=5, env=self.env)
        self.assertEqual(out.returncode, 2 if error else 0, out.stderr)
        if error:
            self.assertEqual(out.stdout, b"")
            return json.loads(out.stderr)
        self.assertEqual(out.stderr, b"")
        return [json.loads(line) for line in out.stdout.splitlines()]

    def watch(self, *args):
        process = subprocess.Popen([*self.cmd, "watch", "--interval", "0.1", *args],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   bufsize=0, env=self.env)
        self.addCleanup(self.cleanup_watch, process)
        first = self.receive(process, "meeting")
        self.assertEqual(first["id"], MID)
        return process, first["watch_id"]

    def cleanup_watch(self, process):
        if process.poll() is None:
            process.terminate()
        process.communicate(timeout=5)

    def receive(self, process, kind):
        self.assertTrue(select.select([process.stdout], [], [], 5)[0], "監視の出力待ちが時間切れ")
        line = process.stdout.readline()
        if not line:
            self.fail(process.stderr.read().decode())
        event = json.loads(line)
        self.assertEqual(event["type"], kind)
        return event

    def finished(self, process, reason):
        self.assertEqual(self.receive(process, "end")["reason"], reason)
        self.assertEqual(process.wait(timeout=5), 0)

    def test_read_only(self):
        db = runpy.run_path(str(SCRIPT))["connect"](self.path)
        self.addCleanup(db.close)
        db.execute("PRAGMA query_only=OFF")
        with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
            db.execute("DELETE FROM meetings")
        missing = str(self.path) + ".absent"
        self.cmd[-1] = missing
        self.cli("list", error=True)
        self.assertFalse(Path(missing).exists())

    def test_list_status_and_limit(self):
        self.meeting("old-DEF456", "過去", "ended", day=3)
        self.meeting("bot-GHI789", "定例Bot", day=2)
        self.meeting("last-JKL123", "過去2", "interrupted", day=4)
        self.db.executescript(f"""
            INSERT INTO transcription_runs VALUES('r1','{MID}','mac',100,NULL,'running');
            INSERT INTO transcription_runs VALUES('r2','{MID}','mac',150,300,'stopped');
            INSERT INTO transcription_runs VALUES('r3','old-DEF456','mac',100,NULL,'running');
            INSERT INTO bot_sessions(meeting_id,status) VALUES('bot-GHI789','recording');
        """)
        self.caption("a", 100)
        self.caption("hidden", 200, hidden="echo")
        bot, current, recent = self.cli("list", "--limit", "1")
        self.assertEqual(bot["status"], "録音中")
        self.assertEqual(current, dict(type="meeting", id=MID, code="ABC123", title="定例 Meeting",
                                      started_at="2026-01-02T05:15:00+09:00", status="開いている", count=1))
        self.assertEqual(recent["id"], "last-JKL123")
        self.assertEqual(recent["status"], "終了")
        self.assertEqual(self.cli("list", "--title", "過去")[1]["status"], "終了")
        self.assertEqual(len(self.cli("list", "--limit", "0")), 2)
        self.db.execute("UPDATE transcription_runs SET stopped_ms=NULL,status='running' WHERE id='r2'")
        self.assertEqual(self.cli("list", "--title", "meeting")[0]["status"], "録音中")

    def test_selection_never_guesses(self):
        self.caption("a", 100, text="字幕非表示テスト")
        self.meeting("another-ABC123", "別の定例")
        for args in [("read",), ("read", "--code", "abc123"), ("watch", "--title", "定例")]:
            err = self.cli(*args, error=True)
            self.assertIn("--id", err["message"])
            self.assertEqual(len(err["candidates"]), 2)
            self.assertNotIn("字幕非表示テスト", str(err))
        self.db.execute("UPDATE meetings SET remote=1 WHERE id!=?", (MID,))
        self.assertEqual(self.cli("read", "--current")[0]["id"], MID)
        self.db.execute("UPDATE meetings SET status='ended' WHERE id=?", (MID,))
        self.cli("read", error=True)
        self.cli("watch", "--id", "unknown", error=True)
        self.assertEqual(self.cli("read", "--id", MID)[0]["status"], "終了")
        self.assertEqual(self.cli("read", "--title", "別の")[0]["id"], "another-ABC123")

    def test_minutes_order_hidden(self):
        self.caption("new", 90000, text="発言\n続き")
        self.caption("old", 500)
        self.caption("mid", 60000)
        self.caption("hidden", 180000, hidden="bot")
        head, mid, new = self.cli("read", "--title", "mEet", "--minutes", "1")
        self.assertEqual(head["count"], 3)
        self.assertEqual([mid["id"], new["id"]], ["mid", "new"])
        self.assertEqual(new["speaker_name"], "話者A")
        self.assertEqual(new["text"], "発言\n続き")
        self.assertEqual(self.cli("read", "--code", "abc123")[1]["id"], "old")

    def test_captures(self):
        folder = self.path.parent / "meetings" / MID
        folder.mkdir(parents=True)

        def shot(uid, ms, name=None, uploaded=False, make=True):
            name = name or f"cap-{uid}.jpg"
            if make:
                (folder / name).write_bytes(b"jpg")
            return dict(id=uid, ms=ms, file=name, source="Zoom：資料", uploaded=uploaded)

        def save(*shots):
            self.db.execute("UPDATE meetings SET extra=? WHERE id=?",
                            (json.dumps(dict(captures=list(shots))), MID))

        self.caption("a", 1000)
        self.caption("b", 200000)
        old, new = shot("old", 1500), shot("new", 200500)
        save(old, new, shot("away", 200600, make=False), shot("bad", 200700, "../../myrec.db", make=False))
        head, a, first, b, second, away = self.cli("read", "--id", MID)
        self.assertEqual(head["count"], 2)
        self.assertEqual([x["id"] for x in (a, first, b, second, away)], ["a", "old", "b", "new", "away"])
        path = str((folder / "cap-new.jpg").resolve())
        self.assertEqual(second, dict(type="capture", id="new", start_ms=200500, end_ms=200500,
                                      source="Zoom：資料", path=path))
        self.assertIsNone(away["path"])
        self.assertEqual([x["id"] for x in self.cli("read", "--minutes", "1")[1:]], ["b", "new", "away"])
        self.db.execute("UPDATE meetings SET extra='壊れた JSON'")
        self.assertEqual(len(self.cli("read")), 3)

        save(old, new)
        proc, _ = self.watch("--minutes", "0")
        # 送信済みの印が付いただけでは出し直さない
        save(old, dict(new, uploaded=True))
        save(old, dict(new, uploaded=True), shot("live", 300000))
        self.assertEqual(self.receive(proc, "capture")["id"], "live")
        self.db.execute("UPDATE meetings SET status='ended'")
        self.finished(proc, "ended")

    def test_pinned_watch_changes_and_end(self):
        self.caption("initial", 1)
        self.caption("recent", 100000)
        proc, _ = self.watch("--title", "定例", "--minutes", "1")
        self.assertEqual(self.receive(proc, "upsert")["id"], "recent")
        self.db.execute("UPDATE meetings SET title='改名'")
        self.meeting("another-MEET99", "定例")
        self.caption("other", 1, meeting="another-MEET99")
        self.caption("late", 20)
        self.assertEqual(self.receive(proc, "upsert")["id"], "late")
        self.db.execute("UPDATE utterances SET text='訂正' WHERE id='recent'")
        self.assertEqual(self.receive(proc, "upsert")["text"], "訂正")
        self.db.execute("UPDATE utterances SET extra=? WHERE id='recent'", ('{"speakerName":"話者B"}',))
        self.assertEqual(self.receive(proc, "upsert")["speaker_name"], "話者B")
        self.db.execute("UPDATE utterances SET hidden_reason='echo' WHERE id='late'")
        self.assertEqual(self.receive(proc, "delete")["id"], "late")
        self.db.execute("DELETE FROM utterances WHERE id='recent'")
        self.assertEqual(self.receive(proc, "delete")["id"], "recent")
        self.db.execute("BEGIN")
        self.caption("last", 400000)
        self.db.execute("UPDATE meetings SET status='ended' WHERE id=?", (MID,))
        self.db.commit()
        self.assertEqual(self.receive(proc, "upsert")["id"], "last")
        self.finished(proc, "ended")

    def test_independent_stop_and_deletion(self):
        self.caption("past", 100)
        first, one = self.watch("--minutes", "0")
        second, two = self.watch("--minutes", "0")
        self.assertNotEqual(one, two)
        self.cli("stop", "../invalid", error=True)
        self.assertEqual(self.cli("stop", one)[0]["watch_id"], one)
        self.finished(first, "stopped")
        self.cli("stop", one, error=True)
        self.caption("after", 300)
        self.assertEqual(self.receive(second, "upsert")["id"], "after")
        self.db.execute("DELETE FROM meetings")
        self.finished(second, "deleted")


if __name__ == "__main__":
    unittest.main()
