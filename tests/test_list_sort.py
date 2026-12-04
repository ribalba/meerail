"""The order of a folder list, picked in the dropdown over it.

On the server because the list is paged. An order of the rows the browser had
loaded would be an order of the newest hundred, and "oldest first" would never
show the mail that has waited longest. So each order is checked across a page
boundary as well as on one page.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

import dbfixture
from conftest import mailbox
from helpers import api, make_message

T0 = datetime(2026, 3, 2, 9, 30)


def _seed(email: str) -> None:
    """Four conversations, one of them two messages long. Only "Delta" and the
    first message of "Charlie" are unread."""
    rows = [
        ("Alpha", "Zed Zimmer <zed@example.com>", 0, True),
        ("Bravo", "anna@example.com", 5, True),
        ("Delta", "Bert Brown <bert@example.com>", 3, False),
    ]
    for uid, (subject, frm, days, seen) in enumerate(rows, start=1):
        dbfixture.ingest_raw_message(email, make_message(
            f"<{uuid.uuid4().hex}@t>", subject, frm, email, "x", T0 + timedelta(days=days)),
            uid=uid, flags={"seen": seen})
    root = f"<{uuid.uuid4().hex}@t>"
    dbfixture.ingest_raw_message(email, make_message(
        root, "Charlie", "Carl Cole <carl@example.com>", email, "x", T0 + timedelta(days=2)),
        uid=4, flags={"seen": False})
    dbfixture.ingest_raw_message(email, make_message(
        f"<{uuid.uuid4().hex}@t>", "Re: Charlie", "Carl Cole <carl@example.com>", email, "x",
        T0 + timedelta(days=4), in_reply_to=root, refs=[root]),
        uid=5, flags={"seen": True})


def _subjects(email: str, sort: str, limit: int = 50, offset: int = 0) -> list[str]:
    box = mailbox(email, "inbox")["id"]
    code, body = api("GET", f"/api/messages?mailbox_id={box}&sort={sort}"
                            f"&limit={limit}&offset={offset}")
    assert code == 200, body
    return [r["subject"] for r in body["rows"]]


def test_newest_is_the_default(account):
    email = account["email"]
    _seed(email)
    assert _subjects(email, "newest") == ["Bravo", "Re: Charlie", "Delta", "Alpha"]
    box = mailbox(email, "inbox")["id"]
    _, body = api("GET", f"/api/messages?mailbox_id={box}")
    assert [r["subject"] for r in body["rows"]] == ["Bravo", "Re: Charlie", "Delta", "Alpha"]


def test_oldest_first_spans_pages(account):
    email = account["email"]
    _seed(email)
    assert _subjects(email, "oldest") == ["Alpha", "Delta", "Re: Charlie", "Bravo"]
    assert _subjects(email, "oldest", limit=2) == ["Alpha", "Delta"]
    assert _subjects(email, "oldest", limit=2, offset=2) == ["Re: Charlie", "Bravo"]


def test_unread_first_reads_the_whole_conversation(account):
    """Charlie's newest message is read, its first is not. The row reads as
    unread, so the order has to as well."""
    email = account["email"]
    _seed(email)
    # Newest first within each half.
    assert _subjects(email, "unread") == ["Re: Charlie", "Delta", "Bravo", "Alpha"]
    assert _subjects(email, "unread", limit=2, offset=2) == ["Bravo", "Alpha"]


def test_by_sender_uses_the_name_the_row_shows(account):
    """The display name where there is one, the address where there is not."""
    email = account["email"]
    _seed(email)
    # anna@example.com, Bert Brown, Carl Cole, Zed Zimmer
    assert _subjects(email, "sender") == ["Bravo", "Delta", "Re: Charlie", "Alpha"]


def test_an_unknown_order_is_a_validation_error(account):
    _seed(account["email"])
    box = mailbox(account["email"], "inbox")["id"]
    code, _ = api("GET", f"/api/messages?mailbox_id={box}&sort=random")
    assert code == 422
