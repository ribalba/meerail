"""Sort with AI from the outside. What is sent about each conversation, how the
answer is read back, and how it becomes an order.

The sketch is the part with decisions in it. It is what leaves the building, and
three of its facts (whose the last word was, whether the reader is in To or Cc,
whether they have written to the sender) are worked out from other rows rather
than read off the message, so each is pinned here. No model is called.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

import pytest

import dbfixture
from helpers import api, make_message

T0 = datetime(2026, 3, 2, 9, 30)
NOW = datetime(2026, 3, 16, 9, 30)


def _ids(email: str, folder: str = "INBOX") -> dict[str, int]:
    """Subject to message id, for one account's folder."""
    from core.models import Account, Mailbox, Message, MessageLocation

    with dbfixture.session() as db:
        rows = (db.query(Message.subject, Message.id)
                .join(Account, Account.id == Message.account_id)
                .join(MessageLocation, MessageLocation.message_pk == Message.id)
                .join(Mailbox, Mailbox.id == MessageLocation.mailbox_id)
                .filter(Account.email == email, Mailbox.imap_name == folder).all())
    return {subject: pk for subject, pk in rows}


def _collect(ids: list[int]):
    from app import triage

    with dbfixture.session() as db:
        items = triage.collect(db, ids)
        return items, triage.render(items, NOW)


def _mid() -> str:
    return f"<{uuid.uuid4().hex}@t>"


# --- What is said about each conversation ------------------------------------


def test_a_conversation_the_reader_answered_last_says_so(account):
    """The row in the inbox is the newest message *in the inbox*. The reader's
    reply sits in Sent, and a conversation where they had the last word is
    waiting on somebody else. Read off the row alone it looks like the opposite."""
    me = account["email"]
    root = _mid()
    dbfixture.ingest_raw_message(me, make_message(
        root, "Contract", "Ada <ada@example.com>", me, "Can you sign this?", T0), uid=1)
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Re: Contract", me, "ada@example.com", "Signed, attached.",
        T0 + timedelta(hours=2), in_reply_to=root, refs=[root]),
        uid=1, folder="Sent", role_hint="sent")

    items, text = _collect([_ids(me)["Contract"]])
    assert items[0].count == 2
    assert items[0].last_is_mine is True
    assert "the newest is from the reader" in text


def test_to_cc_and_neither_are_told_apart(account):
    me = account["email"]
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Direct", "ada@example.com", me, "x", T0), uid=1)
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Copied", "ada@example.com", "grace@example.com", "x", T0, cc=me), uid=2)
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "List", "news@example.com", "list@example.com", "x", T0), uid=3)

    ids = _ids(me)
    items, text = _collect([ids["Direct"], ids["Copied"], ids["List"]])
    assert [it.addressed for it in items] == ["to", "cc", "none"]
    assert "the reader is only in Cc" in text


def test_a_sender_the_reader_has_written_to_is_known(account):
    """The cheapest line there is between a person and a newsletter."""
    me = account["email"]
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Hello", "grace@example.com", me, "x", T0), uid=1)
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Offer", "shop@example.com", me, "x", T0), uid=2)
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Earlier", me, "grace@example.com", "x", T0 - timedelta(days=30)),
        uid=1, folder="Sent", role_hint="sent")

    ids = _ids(me)
    items, _ = _collect([ids["Hello"], ids["Offer"]])
    assert [it.known_sender for it in items] == [True, False]


def test_the_excerpt_leaves_the_quoted_history_out(account):
    me = account["email"]
    body = ("Short new text.\n\nOn Mon, 2 Mar 2026, Ada wrote:\n> the old message\n"
            "> that was quoted")
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Quoted", "ada@example.com", me, body, T0), uid=1)

    items, _ = _collect([_ids(me)["Quoted"]])
    assert items[0].excerpt == "Short new text."


def test_the_age_is_spelled_out(account):
    """Older mail that is still here counts for more, and the model can only
    weigh that if it is told how long each one has waited."""
    me = account["email"]
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Old one", "ada@example.com", me, "x", T0), uid=1)

    _, text = _collect([_ids(me)["Old one"]])
    assert "(14 days ago)" in text


def test_deleted_mail_is_not_sent(account):
    """still_filed() on this path too. Mail emptied out of Trash must not leave
    the building as part of a sort."""
    me = account["email"]
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Gone", "ada@example.com", me, "secret words", T0), uid=1)
    dbfixture.ingest_raw_message(me, make_message(
        _mid(), "Kept", "ada@example.com", me, "x", T0), uid=2)
    ids = _ids(me)

    from core.models import MessageLocation
    with dbfixture.session() as db:
        for loc in db.query(MessageLocation).filter_by(message_pk=ids["Gone"]):
            loc.deleted = True

    items, text = _collect([ids["Gone"], ids["Kept"]])
    assert [it.id for it in items] == [ids["Kept"]]
    assert "secret words" not in text


# --- Reading the answer, and the order it makes ------------------------------


def test_the_answer_is_read_entry_by_entry():
    """A reply cut off mid-array still sorts what came before the cut. Numbers
    outside the list and repeats are ignored, and scores are clamped."""
    from app.aiprompts import parse_sort_reply

    reply = ('```json\n[{"i": 1, "s": 85, "r": "Ada waits"}, {"i": 2, "s": 130, "r": "x"},'
             ' {"i": 9, "s": 50}, {"i": 1, "s": 3, "r": "again"}, {"i": 3, "s": 4')
    assert parse_sort_reply(reply, 3) == {1: (85, "Ada waits"), 2: (100, "x")}
    assert parse_sort_reply("no json here", 3) == {}


def test_equal_scores_put_the_older_first_and_skipped_ones_go_last():
    from app.triage import Item, order

    def item(index, days):
        return Item(index=index, id=100 + index, account_id=1, thread_id=None,
                    subject="s", from_name="", from_addr="a@example.com",
                    date=NOW - timedelta(days=days), excerpt="", has_attachments=False)

    items = [item(1, 1), item(2, 9), item(3, 3), item(4, 5)]
    out, skipped = order(items, {1: (50, "a"), 2: (50, "b"), 3: (90, "c")})
    assert [o["id"] for o in out] == [103, 102, 101]
    assert skipped == [104]


# --- The endpoint --------------------------------------------------------------


@pytest.fixture
def unconfigured(require_server):
    from core.models import Setting

    keys = ("ai_provider", "ai_model", "ai_key_anthropic")
    with dbfixture.session() as db:
        for key in keys:
            row = db.get(Setting, key)
            if row:
                db.delete(row)
    yield


def test_sorting_refuses_rather_than_fails_when_nothing_is_set_up(unconfigured):
    code, _ = api("POST", "/api/ai/sort", {"message_ids": [1]})
    assert code == 409


def test_an_empty_or_oversized_list_is_a_validation_error(require_server):
    code, _ = api("POST", "/api/ai/sort", {"message_ids": []})
    assert code == 422
    code, _ = api("POST", "/api/ai/sort", {"message_ids": list(range(1, 202))})
    assert code == 422


# --- The kept order -------------------------------------------------------------


def _setting(key: str, value: str | None) -> None:
    from core.models import Setting

    with dbfixture.session() as db:
        row = db.get(Setting, key)
        if value is None:
            if row:
                db.delete(row)
        elif row:
            row.value = value
        else:
            db.add(Setting(key=key, value=value))


def test_a_list_never_sorted_has_no_kept_order(require_server):
    _setting("ai_sort:mb:424242", None)
    code, body = api("GET", "/api/ai/sort?list_key=mb:424242")
    assert code == 200
    assert body == {"saved": None}


def test_the_kept_order_comes_back_as_it_was_saved(require_server):
    """What a search, a folder switch or a reload draw again, without asking
    the model a second time."""
    saved = {"order": [{"id": 7, "thread_id": "t", "score": 90, "reason": "r"}],
             "newest": "2026-03-02T09:30:00", "sent": 1}
    import json
    _setting("ai_sort:scope:unified_inbox", json.dumps(saved))
    try:
        code, body = api("GET", "/api/ai/sort?list_key=scope:unified_inbox")
        assert code == 200
        assert body["saved"] == saved
    finally:
        _setting("ai_sort:scope:unified_inbox", None)


def test_a_list_key_that_names_no_list_is_refused(require_server):
    """It becomes part of a settings key, so it is held to the two shapes the
    browser makes."""
    code, _ = api("GET", "/api/ai/sort?list_key=ai_key_anthropic")
    assert code == 422
    code, _ = api("POST", "/api/ai/sort", {"message_ids": [1], "list_key": "../x"})
    assert code == 422


def test_turning_ai_off_forgets_the_kept_orders(require_server):
    _setting("ai_sort:mb:424243", '{"order": []}')
    code, _ = api("DELETE", "/api/ai/config")
    assert code == 200
    code, body = api("GET", "/api/ai/sort?list_key=mb:424243")
    assert body == {"saved": None}
