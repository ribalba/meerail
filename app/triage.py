"""Sort with AI. A short sketch of every conversation in a list, for a model to
rank by what needs the reader first.

The other AI features send one conversation in full. This one sends many at
once, so it sends very little of each. Per conversation it sends these:

  * who wrote, and whether it was written to the reader or only copied to them
  * how long it has been waiting
  * whether the last word in the conversation is the reader's
  * the subject and the opening of the newest message

That is roughly what a person skimming their inbox reads before deciding what to
open first. It keeps a list of a hundred conversations to a few thousand tokens
rather than a few hundred thousand.

Three of those facts are not on the message at all. They are worked out here,
because a model cannot ask:

  * Whether the newest message of the conversation is the reader's own. The row
    in an inbox is the newest message *in the inbox*, and the reader's reply to
    it sits in Sent. A conversation where they had the last word is waiting on
    somebody else, which is the opposite of one waiting on them.
  * Whether the reader is in To, only in Cc, or in neither (a mailing list, a
    Bcc). Mail addressed to you by name is more often mail that wants you.
  * Whether the reader has ever written to the sender. The cheapest reliable
    line between a person and a newsletter there is.

Kept free of FastAPI, like app/threadtext.py, so the decisions in it can be
tested without a server. What leaves the building is decided here and nowhere
else. Deleted mail is filtered with `still_filed()` like on every other read
path, and Bcc is never read.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import func, select, tuple_
from sqlalchemy.orm import Session as DBSession

from core.models import Account, Message, MessageLocation, Recipient, still_filed
from .threadtext import body_of

# How many conversations one press may send. The list loads a hundred at a time
# (app.shell.js PAGE), so the first page always fits, and somebody who has paged
# further gets the newest two hundred sorted and the rest left below in date
# order. The ceiling is on purpose. This is one request to a metered API, and
# an answer has to come back for every conversation in it, so the cost and the
# wait both grow with the count.
MAX_ITEMS = 200

# How much of the newest message is quoted. Enough for the question, the ask or
# the deadline, which sit at the top of nearly every mail. A whole body for each
# of two hundred conversations would be a summary request in disguise.
EXCERPT_CHARS = 500

# The line a mail client writes above the text it quotes. Everything from here
# down is the previous message again, which the model has no use for and which
# would push the new text out of the excerpt.
_ATTRIBUTION_RE = re.compile(
    r"^\s*(on .{4,200} wrote:|am .{4,200} schrieb .{1,200}:|-----original message-----)\s*$",
    re.IGNORECASE)
_WS_RE = re.compile(r"\s+")


@dataclass
class Item:
    """One conversation, as the model reads it. `index` is the number it is
    given in the prompt. It is short, and nothing the model could confuse with a
    real id or be tempted to make up."""
    index: int
    id: int
    account_id: int
    thread_id: str | None
    subject: str
    from_name: str
    from_addr: str
    date: datetime | None
    excerpt: str
    has_attachments: bool
    unread: bool = False
    flagged: bool = False
    count: int = 1
    last_is_mine: bool = False
    replied: bool = False
    addressed: str = "none"      # "to" | "cc" | "none"
    known_sender: bool = False
    mine: bool = False           # the row itself is the reader's own message


def own_addresses(db: DBSession) -> set[str]:
    """Every address the reader sends as, lowercased. Across every account,
    because a conversation in one account's inbox may have been answered from
    another."""
    out: set[str] = set()
    for email, extras in db.execute(select(Account.email, Account.send_addresses)).all():
        if email and email.strip():
            out.add(email.strip().lower())
        for extra in extras if isinstance(extras, list) else []:
            if isinstance(extra, str) and extra.strip():
                out.add(extra.strip().lower())
    return out


def excerpt_of(msg: Message, limit: int = EXCERPT_CHARS) -> str:
    """The opening of a message as one line, with the quoted history cut off."""
    lines: list[str] = []
    for line in body_of(msg).splitlines():
        if _ATTRIBUTION_RE.match(line):
            break
        if line.lstrip().startswith(">"):
            continue
        lines.append(line)
    text = _WS_RE.sub(" ", " ".join(lines)).strip()
    if len(text) > limit:
        text = text[:limit].rstrip() + " …"
    return text


def collect(db: DBSession, message_ids: list[int]) -> list[Item]:
    """The conversations behind these list rows, in the order given.

    An id whose message was deleted, or never existed, is dropped without a
    word. The list it came from can be a minute old, and a sort that refused the
    whole list over one row archived in another tab would be no use. A row id
    that appears twice is sorted once.
    """
    seen: set[int] = set()
    ids = [i for i in message_ids if not (i in seen or seen.add(i))][:MAX_ITEMS]
    if not ids:
        return []
    msgs = {m.id: m for m in db.execute(
        select(Message).where(Message.id.in_(ids), still_filed())).scalars().all()}
    rows = [msgs[i] for i in ids if i in msgs]
    if not rows:
        return []
    own = own_addresses(db)

    items = [Item(index=n + 1, id=m.id, account_id=m.account_id, thread_id=m.thread_id,
                  subject=m.subject or "(no subject)", from_name=m.from_name or "",
                  from_addr=m.from_addr or "", date=m.date_sent, excerpt=excerpt_of(m),
                  has_attachments=bool(m.has_attachments),
                  mine=(m.from_addr or "").lower() in own)
             for n, m in enumerate(rows)]

    _conversation_facts(db, items, own)
    _addressing(db, items, own)
    _known_senders(db, items, own)
    return items


def _conversation_facts(db: DBSession, items: list[Item], own: set[str]) -> None:
    """Size, unread, flagged and who had the last word, per conversation.

    Over the whole conversation in its account, whatever folder each part is
    in. That is what opening the row shows, and it is what "you already
    answered this" means. The answer is in Sent, not in the inbox the row is
    from. Deleted parts do not count, as everywhere else.
    """
    pairs = {(it.account_id, it.thread_id) for it in items if it.thread_id}
    single = {it.id for it in items if not it.thread_id}

    def placed(q):
        return q.join(MessageLocation, MessageLocation.message_pk == Message.id).where(
            MessageLocation.deleted.is_(False))

    facts: dict = {}
    newest: dict = {}
    if pairs:
        mine = func.lower(Message.from_addr).in_(own) if own else None
        cols = [Message.account_id, Message.thread_id,
                func.count(func.distinct(Message.id)),
                func.bool_or(MessageLocation.seen.is_(False)),
                func.bool_or(MessageLocation.flagged)]
        if mine is not None:
            cols.append(func.bool_or(mine))
        q = placed(select(*cols)).where(
            tuple_(Message.account_id, Message.thread_id).in_(pairs)
        ).group_by(Message.account_id, Message.thread_id)
        for row in db.execute(q).all():
            facts[(row[0], row[1])] = (int(row[2]), bool(row[3]), bool(row[4]),
                                       bool(row[5]) if mine is not None else False)
        # The newest message of each conversation, for whose it is. Same order
        # the list elects its row by, so the two agree on what "newest" means.
        q = (select(Message.account_id, Message.thread_id, Message.from_addr)
             .where(tuple_(Message.account_id, Message.thread_id).in_(pairs), still_filed())
             .distinct(Message.account_id, Message.thread_id)
             .order_by(Message.account_id, Message.thread_id,
                       Message.date_sent.desc().nulls_last(), Message.id.desc()))
        for account_id, thread_id, from_addr in db.execute(q).all():
            newest[(account_id, thread_id)] = (from_addr or "").lower()
    if single:
        q = placed(select(Message.id, func.bool_or(MessageLocation.seen.is_(False)),
                          func.bool_or(MessageLocation.flagged))
                   ).where(Message.id.in_(single)).group_by(Message.id)
        for pk, unread, flagged in db.execute(q).all():
            facts[pk] = (1, bool(unread), bool(flagged), False)

    for it in items:
        key = (it.account_id, it.thread_id) if it.thread_id else it.id
        count, unread, flagged, replied = facts.get(key, (1, False, False, False))
        it.count, it.unread, it.flagged = count, unread, flagged
        it.replied = replied or it.mine
        last = newest.get(key) if it.thread_id else (it.from_addr or "").lower()
        it.last_is_mine = bool(last) and last in own


def _addressing(db: DBSession, items: list[Item], own: set[str]) -> None:
    """Whether the reader is in To, only in Cc, or in neither, on the row's own
    message. Bcc is not read. It is the one header whose point is not to be
    passed on, and a model needs nothing from it that "neither" does not say."""
    if not own:
        return
    found: dict[int, set[str]] = {}
    for pk, kind in db.execute(
        select(Recipient.message_pk, Recipient.kind).where(
            Recipient.message_pk.in_([it.id for it in items]),
            Recipient.kind.in_(("to", "cc")),
            func.lower(Recipient.address).in_(own))
    ).all():
        found.setdefault(pk, set()).add(kind)
    for it in items:
        kinds = found.get(it.id, set())
        it.addressed = "to" if "to" in kinds else "cc" if "cc" in kinds else "none"


def _known_senders(db: DBSession, items: list[Item], own: set[str]) -> None:
    """Whether the reader has ever written to this sender. One query for the
    whole list, over the recipients of the reader's own mail."""
    senders = {(it.from_addr or "").lower() for it in items if it.from_addr} - own
    if not senders or not own:
        return
    known = set(db.execute(
        select(func.distinct(Recipient.address))
        .join(Message, Message.id == Recipient.message_pk)
        .where(Recipient.address.in_(senders),
               Recipient.kind.in_(("to", "cc")),
               func.lower(Message.from_addr).in_(own))
    ).scalars().all())
    for it in items:
        it.known_sender = (it.from_addr or "").lower() in known


def _ago(date: datetime | None, now: datetime) -> str:
    if not date:
        return "date unknown"
    days = (now - date).days
    if days < 0:
        return "dated in the future"
    if days == 0:
        hours = int((now - date).total_seconds() // 3600)
        return "under an hour ago" if hours < 1 else f"{hours} hours ago"
    return "1 day ago" if days == 1 else f"{days} days ago"


def render(items: list[Item], now: datetime) -> str:
    """The list as the model reads it. One short block per conversation, under
    the number its answer refers to it by."""
    blocks = []
    for it in items:
        sender = f"{it.from_name} <{it.from_addr}>" if it.from_name and it.from_addr \
            else (it.from_addr or it.from_name or "(unknown)")
        if it.mine:
            sender += " (this is the reader's own address)"
        elif it.known_sender:
            sender += " (the reader has written to them before)"
        else:
            sender += " (the reader has never written to them)"
        state = [f"{'unread' if it.unread else 'read'}"]
        if it.flagged:
            state.append("flagged")
        if it.has_attachments:
            state.append("has attachments")
        convo = ("a single message" if it.count == 1
                 else f"{it.count} messages in the conversation")
        if it.last_is_mine:
            convo += ", the newest is from the reader"
        elif it.replied:
            convo += ", the reader has replied earlier in it"
        addressed = {"to": "addressed to the reader", "cc": "the reader is only in Cc",
                     "none": "not addressed to the reader by name (a list, or Bcc)"}[it.addressed]
        when = it.date.strftime("%Y-%m-%d %H:%M") + " UTC" if it.date else "no date"
        blocks.append("\n".join([
            f"[{it.index}]",
            f"From: {sender}",
            f"Date: {when} ({_ago(it.date, now)})",
            f"Subject: {it.subject}",
            f"About it: {', '.join(state)}; {convo}; {addressed}",
            f"Opening: {it.excerpt or '(no text)'}",
        ]))
    return "\n\n".join(blocks)


def order(items: list[Item], scores: dict[int, tuple[int, str]]) -> tuple[list[dict], list[int]]:
    """The list in the order it should be shown, and the rows the model skipped.

    Highest score first. Between two that scored the same, the one that has
    been waiting longer goes first. It is older and still here, and that is the
    reader's own rule for this feature. A conversation with no date sorts as
    the newest, since nothing says it has been waiting at all.

    A row the model left out of its answer is not guessed at. It goes back
    under the ranked ones in the order it came in, and the browser says how many
    there were, because a sort that quietly put a conversation at the bottom
    would be the one failure nobody could see.
    """
    ranked = [it for it in items if it.index in scores]
    ranked.sort(key=lambda it: (-scores[it.index][0],
                                it.date or datetime.max, it.id))
    # The conversation goes with each row, so a saved order still finds its
    # place after a reply has made a newer message the row (see the browser's
    # App.list.rankKeys).
    out = [{"id": it.id, "thread_id": it.thread_id, "score": scores[it.index][0],
            "reason": scores[it.index][1]}
           for it in ranked]
    skipped = [it.id for it in items if it.index not in scores]
    return out, skipped
