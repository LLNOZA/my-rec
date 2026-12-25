#!/usr/bin/env python3
"""Mac 版 myrec の確定字幕とキャプチャをローカルの SQLite から JSON Lines で読む。"""

import argparse
from contextlib import closing, contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import sqlite3
import stat
import sys


DEFAULT_DB = Path.home() / "Library/Application Support/jp.myrec.desktop/myrec.db"
CURRENT = "m.status='active' AND m.remote=0"
# 終了済みの会議や、以前の回の running が残っていても録音中にしない。
MEETINGS = """
SELECT m.id, m.title, m.t0_utc,
  CASE WHEN m.status!='active' THEN '終了'
       WHEN (SELECT r.stopped_ms IS NULL AND r.status IN ('running','degraded','reconnecting')
             FROM transcription_runs r WHERE r.meeting_id=m.id
             ORDER BY r.started_ms DESC,r.rowid DESC LIMIT 1)
         OR EXISTS(SELECT 1 FROM bot_sessions b WHERE b.meeting_id=m.id AND b.status='recording')
       THEN '録音中' ELSE '開いている' END AS status
FROM meetings m
"""
VISIBLE = "meeting_id=? AND hidden_reason IS NULL"


def emit(kind, *, stream=sys.stdout, **fields):
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False), file=stream, flush=True)


def show(entry):
    emit(entry["type"], **{k: v for k, v in entry.items() if k != "type"})


def connect(path):
    # immutable=1 は使わない。アプリが書き込み中の WAL も読む。
    db = sqlite3.connect(path.expanduser().resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    db.create_function("casefold", 1, str.casefold)
    return db


def meetings(db, where, params=(), limit=-1):
    rows = db.execute(MEETINGS + " WHERE " + where +
                      " ORDER BY m.t0_utc DESC, m.id DESC LIMIT ?", (*params, limit))
    for row in rows:
        started = datetime.fromisoformat(row["t0_utc"].replace("Z", "+00:00"))
        yield dict(id=row["id"], code=row["id"][-6:], title=row["title"],
                   started_at=started.astimezone().isoformat(timespec="seconds"),
                   status=row["status"])


def list_meetings(db, args):
    title = args.title.casefold() if args.title else ""
    with db:
        db.execute("BEGIN")
        match = "instr(casefold(m.title), ?) > 0"
        items = list(meetings(db, CURRENT + " AND " + match, (title,)))
        items.extend(meetings(db, f"NOT ({CURRENT}) AND " + match, (title,), args.limit))
        for item in items:
            item["count"] = db.execute("SELECT count(*) FROM utterances WHERE " + VISIBLE,
                                       (item["id"],)).fetchone()[0]
    for item in items:
        emit("meeting", **item)


def select_meeting(db, args):
    if args.id is not None:
        where, params = "m.id=?", (args.id,)
    elif args.code is not None:
        where, params = "upper(substr(m.id,-6))=?", (args.code.upper(),)
    elif args.title is not None:
        where, params = "instr(casefold(m.title), ?) > 0", (args.title.casefold(),)
    else:
        where, params = CURRENT, ()
    matches = list(meetings(db, where, params, 10))
    if len(matches) != 1:
        reason = "会議が複数あります" if matches else "一致する会議がありません"
        emit("error", stream=sys.stderr, message=reason + "。list で確認し --id で指定してください。",
             candidates=matches)
        raise SystemExit(2)
    return matches[0]["id"]


def captures(root, meeting_id, extra):
    """会議中に撮った画像。中身は渡さず、この Mac のファイルの場所だけを返す（なければ None）。"""
    try:
        found = json.loads(extra or "{}").get("captures") or []
    except (ValueError, AttributeError):
        return
    for c in found if isinstance(found, list) else []:
        if not isinstance(c, dict) or not isinstance(c.get("id"), str) or not isinstance(c.get("ms"), int):
            continue
        name = c.get("file")
        if not isinstance(name, str) or not re.fullmatch(r"cap-[0-9A-Za-z_-]+\.(jpg|png)", name):
            continue
        path = root / "meetings" / meeting_id / name
        yield dict(type="capture", id=c["id"], start_ms=c["ms"], end_ms=c["ms"],
                   source=c.get("source"), path=str(path) if path.is_file() else None)


def snapshot(db, args, meeting_id):
    # 短い読み取りトランザクション。待機や標準出力中に WAL の整理を妨げない。
    with db:
        db.execute("BEGIN")
        item = next(meetings(db, "m.id=?", (meeting_id,)), None)
        if item is None:
            return None, {}
        rows = db.execute("""
            SELECT id,start_ms,end_ms,speaker,
              CASE WHEN json_valid(extra) THEN json_extract(extra,'$.speakerName') END AS speaker_name,
              text,revision FROM utterances WHERE """ + VISIBLE +
                          " ORDER BY start_ms,id", (meeting_id,))
        items = [dict(type="upsert", **row) for row in rows]
        extra = db.execute("SELECT extra FROM meetings WHERE id=?", (meeting_id,)).fetchone()[0]
    item["count"] = len(items)
    # アプリは画像を書き終えてから一覧に足すので、一覧にあれば読める。
    items.extend(captures(args.db.expanduser().resolve().parent, meeting_id, extra))
    return item, {i["id"]: i for i in sorted(items, key=lambda i: (i["start_ms"], i["id"]))}


def initial(db, args, meeting_id, **fields):
    item, entries = snapshot(db, args, meeting_id)
    if item is None:
        raise ValueError("会議が削除されました。")
    emit("meeting", **item, **fields)
    ends = [e["end_ms"] for e in entries.values() if e["type"] == "upsert"]
    latest = max(ends or [e["end_ms"] for e in entries.values()], default=0)
    sent = set()
    for key, entry in entries.items():
        if args.minutes is None or (args.minutes and entry["end_ms"] >= latest - 60000 * args.minutes):
            show(entry)
            sent.add(key)
    return item, entries, sent


def endpoint(watch_id):
    if not re.fullmatch("[0-9a-f]{24}", watch_id):
        raise ValueError("watch_id の形式が違います。")
    # 起動元の TMPDIR に依存せず、同じユーザーの別のシェルからも停止できる。
    root = Path("/tmp") / f"myrec-live-{os.getuid()}"
    root.mkdir(mode=0o700, exist_ok=True)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("監視用ディレクトリの所有者または権限が不正です。")
    return root / watch_id


@contextmanager
def listener():
    watch_id = secrets.token_hex(12)
    path = endpoint(watch_id)
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        sock.bind(str(path))
        try:
            yield watch_id, sock
        finally:
            path.unlink(missing_ok=True)


def stop(watch_id):
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        try:
            sock.sendto(b"stop", str(endpoint(watch_id)))
        except (FileNotFoundError, ConnectionRefusedError):
            raise ValueError("この watch_id は監視中ではありません。")
    emit("stop_requested", watch_id=watch_id)


def watch(db, args, meeting_id):
    def version():
        return db.execute("PRAGMA data_version").fetchone()[0]

    with listener() as (watch_id, sock):
        sock.settimeout(args.interval)
        previous = version()
        item, entries, sent = initial(db, args, meeting_id, watch_id=watch_id)
        reason = "ended"
        try:
            while item["status"] != "終了":
                try:
                    if sock.recv(16) == b"stop":
                        reason = "stopped"
                        break
                except socket.timeout:
                    pass
                current = version()
                if current == previous:
                    continue
                previous = current
                # 同じ revision のまま本文・話者が変わる。時刻順に遅れて入る行も拾う。
                item, updated = snapshot(db, args, meeting_id)
                if item is None:
                    reason = "deleted"
                    break
                for key in sorted(sent - updated.keys()):
                    emit("delete", id=key)
                    sent.remove(key)
                for key, entry in updated.items():
                    if entries.get(key) != entry:
                        show(entry)
                        sent.add(key)
                entries = updated
        except KeyboardInterrupt:
            reason = "stopped"
        emit("end", reason=reason, watch_id=watch_id)


def nonempty(value):
    if not value.strip():
        raise argparse.ArgumentTypeError("空の検索条件は指定できません。")
    return value.strip()


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    commands = parser.add_subparsers(dest="command", required=True)
    listing = commands.add_parser("list", help="この Mac の進行中の会議と最近の会議")
    listing.add_argument("--limit", type=int, default=10, help="進行中を除く最大件数（既定10）")
    listing.add_argument("--title", type=nonempty, help="会議名の部分一致")
    for command, help_text in [("read", "単発で読む"), ("watch", "終了まで差分を読む")]:
        reader = commands.add_parser(command, help=help_text, allow_abbrev=False)
        which = reader.add_mutually_exclusive_group()
        which.add_argument("--current", action="store_true", help="この Mac の進行中の会議が1件のとき（既定）")
        which.add_argument("--title", type=nonempty, help="会議名の部分一致")
        which.add_argument("--code", type=nonempty, help="会議 ID の末尾6文字")
        which.add_argument("--id", type=nonempty, help="完全な会議 ID")
        reader.add_argument("--minutes", type=int, help="初回に最新の字幕から遡る分数（既定は全文）")
        if command == "watch":
            reader.add_argument("--interval", type=float, default=3, help="更新確認の間隔（秒、既定3）")
    commands.add_parser("stop", help="指定した監視だけ停止").add_argument("watch_id")
    args = parser.parse_args()
    if args.command == "list" and not 0 <= args.limit <= sys.maxsize:
        parser.error("--limit に0以上の件数を指定してください。")
    if args.command in ("read", "watch") and args.minutes is not None and args.minutes < 0:
        parser.error("--minutes は0以上です。")
    if args.command == "watch" and not 0.1 <= args.interval <= 3600:
        parser.error("--interval は0.1〜3600秒です。")
    return args


def main():
    args = parse_args()
    if args.command == "stop":
        return stop(args.watch_id)
    with closing(connect(args.db)) as db:
        if args.command == "list":
            return list_meetings(db, args)
        meeting_id = select_meeting(db, args)
        if args.command == "watch":
            signal.signal(signal.SIGTERM, signal.default_int_handler)
            watch(db, args, meeting_id)
        else:
            initial(db, args, meeting_id)


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        # 読み手が先に終了した場合、終了処理でもう一度 flush しない。
        sys.stdout = None
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, sqlite3.Error) as error:
        emit("error", stream=sys.stderr, message=str(error))
        sys.exit(2)
