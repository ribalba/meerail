"""Unit coverage for the action queue: what it says when something fails, and
what it does with mail it cannot send yet.

Pure unit test: the session, the bridge and SMTP are all stubbed, so this runs
without Postgres, without Bridge and without sending anything.

Two behaviours are pinned here, both from issue #7. A send that fails has to be
visible in the log — before this the failure went to a database column nothing
reads, and the agent printed "applied 1 queued action(s)" for a mail that never
left the machine. And a send that fails has to stay queued, forever: the queue
used to retire a message as failed after five attempts, which on a 30-second
poll is under three minutes of a wrong port or a signed-out Bridge.
"""

import sys
from datetime import timedelta, timezone
from itertools import count
from pathlib import Path

import pytest
from imapclient import IMAPClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent"))
import actions as agent_actions
from core.mail.parse import content_key
import log as agent_log
from core.models import utcnow


# The UID epoch every folder in this file is on. A UID is only unique within
# one of these, so an action and the folder it is applied to have to agree on it
# or the number names a different message — see _select_verified.
EPOCH = 42


class Account:
    """Just enough AccountConfig for the endpoint in a failure line."""

    email = "me@example.com"
    smtp_host = "127.0.0.1"
    smtp_port = 1025
    smtp_security = "starttls"
    save_sent = None          # let the server say whether it files its own copy


class Action:
    """A PendingAction row, without the mapper."""

    _next_id = count(1)

    def __init__(self, type_="send", payload=None, attempts=0, status="pending"):
        self.id = next(Action._next_id)
        self.type = type_
        self.payload = payload or {"outbound_id": 1, "mail_from": "me@example.com",
                                   "rcpt_to": ["arne@example.com"]}
        self.account_id = 1
        self.message_pk = None
        self.status = status
        self.attempts = attempts
        self.error = None
        self.created_at = utcnow()
        self.updated_at = None


class Outbound:
    state = "queued"
    error = None
    sent_at = None
    raw_mime = "From: me@example.com\r\n\r\nhi"


class DB:
    """Answers the two queries drain_actions makes, and hands back one Outbound.

    The first is the queue scan; the second re-reads one row under FOR UPDATE
    SKIP LOCKED to lease it for this pass, and is told apart by the lock clause
    in the SQL. `claimed` is which rows that second query comes back with — by
    default all of them, as it does when no other agent is running.

    The real scan filters for due rows in SQL; returning every row here and
    letting the pass's own checks apply is the stricter test of the two, since
    anything the Python side stopped doing would show up as work happening that
    should not have.
    """

    def __init__(self, actions, outbound=None, claimed=None):
        self._actions = actions
        self._claimable = actions if claimed is None else claimed
        self._rows = actions
        self.outbound = outbound or Outbound()
        self.commits = 0
        self.rollbacks = 0

    def execute(self, stmt):
        try:
            sql = str(stmt)
        except Exception:            # a dialect-specific scan clause; not the lock read
            sql = ""
        if "FOR UPDATE" in sql:
            wanted = set(stmt.compile().params.values())
            self._rows = [a for a in self._claimable if a.id in wanted]
        else:
            self._rows = self._actions
        return self

    def scalars(self):
        return self

    def all(self):
        return self._rows

    def first(self):
        return self._rows[0] if self._rows else None

    def scalar(self, _stmt):
        return None

    def get(self, _model, _pk):
        return self.outbound

    def add(self, row):
        """A row queued mid-pass, the copy of a sent message (see
        _queue_sent_copy). The mapper would fill these in at flush; here the
        row has to be claimable by the same pass's second round, so they are
        filled in now."""
        row.id = next(Action._next_id)
        row.status = "pending"
        row.attempts = 0
        row.error = None
        row.created_at = utcnow()
        row.updated_at = None
        self._actions.append(row)

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


class Bridge:
    """A bridge whose SMTP always times out — Bridge answering an implicit-TLS
    port with `starttls` configured, which is exactly the reported failure.

    It looks like Proton Bridge on the IMAP side too: user folders under the
    \\Noselect "Folders" node, which is how the agent knows the server files
    its own copy of sent mail and keeps its hands off Sent (_server_files_sent).
    """

    acc = Account()

    def ops(self):
        return self

    def has_capability(self, _name):
        return False

    def user_folder_parent(self):
        return "Folders/"


class AccountRow:
    id = 1


@pytest.fixture
def failing_send(monkeypatch):
    def boom(*_a, **_kw):
        raise TimeoutError("timed out")
    monkeypatch.setattr(agent_actions.smtp, "send_raw", boom)


def test_failed_send_is_logged_with_the_endpoint_it_tried(failing_send, capsys):
    action = Action()
    db = DB([action])

    applied, failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed, sent) == (0, 1, 0)
    out = capsys.readouterr().out
    # Who it was for, where it went, and when it will be tried again.
    assert "arne@example.com" in out
    assert "127.0.0.1:1025 (starttls)" in out
    assert "attempt 1, retrying in 1m" in out
    # The hint names the thing that is actually wrong.
    assert "security mode" in out
    # Still queued, so a later pass retries it.
    assert action.status == "pending"
    assert db.outbound.state == "queued"


def test_a_send_is_never_given_up_on(failing_send, capsys):
    """The heart of it: no number of failures turns the user's mail into
    something the agent may throw away."""
    action = Action(attempts=500)
    db = DB([action])

    agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert action.status == "pending"
    assert action.attempts == 501
    assert db.outbound.state == "queued"
    assert db.outbound.raw_mime                      # the bytes are still there
    out = capsys.readouterr().out
    assert "giving up" not in out


def test_an_action_another_agent_is_holding_is_left_alone(failing_send, capsys):
    """Two agents over one database — an old process that has not exited, a
    restart that overlaps itself — must not both hand the same message to SMTP.

    The claim is a locked re-read: rows another agent holds come back skipped,
    and skipped is exactly "not this agent's to send". Without it both passes
    read the same pending row, both send it, and the user's one mail arrives
    twice with nothing able to take it back.
    """
    action = Action()
    db = DB([action], claimed=[])          # the other agent got there first

    applied, failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed, sent) == (0, 0, 0)
    assert action.attempts == 0            # untouched, not failed
    assert capsys.readouterr().out == ""


def test_a_failed_action_waits_before_the_next_attempt(failing_send, capsys):
    """Each failed send costs the pass its full SMTP timeout, at the head of the
    pass. Retrying every time is what made a broken config slow every sync."""
    action = Action()
    db = DB([action])

    agent_actions.drain_actions(db, Bridge(), AccountRow())
    assert action.attempts == 1
    capsys.readouterr()

    # Same pass, seconds later: not due, so not attempted.
    agent_actions.drain_actions(db, Bridge(), AccountRow())
    assert action.attempts == 1
    assert capsys.readouterr().out == ""

    # Once the backoff has elapsed it is picked up again — forever, on a clock
    # that tops out at _RETRY_CEILING.
    action.updated_at = utcnow() - agent_actions.retry_delay(1) - timedelta(seconds=1)
    agent_actions.drain_actions(db, Bridge(), AccountRow())
    assert action.attempts == 2


def test_the_backoff_climbs_and_then_holds():
    delays = [agent_actions.retry_delay(n).total_seconds() for n in range(0, 12)]
    assert delays[0] == delays[1] == agent_actions._RETRY_BASE   # first failure
    assert delays[2] == 2 * agent_actions._RETRY_BASE
    assert max(delays) == agent_actions._RETRY_CEILING
    assert delays == sorted(delays)                              # never goes backwards


def test_an_offline_week_does_not_hold_anything_back(failing_send):
    """A laptop that has been shut for days comes back to a queue where
    everything is long overdue, and works through all of it at once."""
    actions = [Action() for _ in range(3)]
    for a in actions:
        a.attempts = 4
        a.updated_at = utcnow() - timedelta(days=4)
    db = DB(actions)

    _applied, failed, _sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert failed == 3
    assert all(a.attempts == 5 for a in actions)


def test_a_send_that_works_says_so(monkeypatch, capsys):
    """The one action whose success has no other witness.

    A flag or a move is the tail end of something the user watched happen in the
    UI; a send is not, and "did that mail actually go out on Friday" is a
    question the log has to be able to answer months later. Everything else in a
    healthy drain stays quiet — the pass prints its own one-line summary."""
    monkeypatch.setattr(agent_actions.smtp, "send_raw", lambda *_a, **_kw: None)
    action = Action()
    db = DB([action])

    applied, failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed, sent) == (1, 0, 1)
    out = capsys.readouterr().out
    assert "sent to arne@example.com" in out
    assert action.status == "done"
    assert db.outbound.state == "sent"


def test_a_delayed_send_is_left_alone_until_its_time(monkeypatch, capsys):
    """The undo window, from the agent's side.

    A message may be written with a deadline before which it must not go out.
    That is not a backoff — it applies to the first attempt, costs no attempt
    count, and says nothing about anything being wrong — so a pass that meets
    one must walk past it in silence and leave the queue exactly as it found it.
    """
    monkeypatch.setattr(agent_actions.smtp, "send_raw", lambda *_a, **_kw: None)
    action = Action()
    action.payload = dict(action.payload,
                          not_before=(utcnow() + timedelta(minutes=5)).isoformat())
    db = DB([action])

    applied, failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed, sent) == (0, 0, 0)
    assert action.attempts == 0
    assert action.status == "pending"
    assert db.outbound.state == "queued"
    assert capsys.readouterr().out == ""

    # And once the deadline is behind it, the same row goes out on the next pass
    # with nothing else having changed.
    action.payload = dict(action.payload,
                          not_before=(utcnow() - timedelta(seconds=1)).isoformat())
    applied, _failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, sent) == (1, 1)
    assert db.outbound.state == "sent"


def test_an_unreadable_delay_sends_rather_than_stalls(monkeypatch):
    """A not_before that cannot be parsed — hand-edited, or written by something
    that did not share the convention — must not park mail forever. Sending a
    message a few seconds early is a smaller failure than never sending it."""
    monkeypatch.setattr(agent_actions.smtp, "send_raw", lambda *_a, **_kw: None)
    action = Action()
    action.payload = dict(action.payload, not_before="whenever")

    applied, _failed, sent = agent_actions.drain_actions(DB([action]), Bridge(), AccountRow())

    assert (applied, sent) == (1, 1)


def test_a_healthy_flag_push_says_nothing(capsys):
    """Only sends get a line of their own; the rest of the queue is noise."""
    action = Action("setflags",
                    {"uid": 3, "folder": "INBOX", "uidvalidity": 9, "add": ["\\Seen"]})
    db = DB([action])
    client = type("C", (), {"select_folder": lambda *_a: {b"UIDVALIDITY": 9},
                            "add_flags": lambda *_a: None})()
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()

    applied, failed, sent = agent_actions.drain_actions(db, bridge, AccountRow())

    assert (applied, failed, sent) == (1, 0, 0)
    assert capsys.readouterr().out == ""


def test_mail_an_older_agent_abandoned_is_found_and_can_be_requeued(capsys):
    """Rows retired by the version that had an attempt cap are still in the
    database. They are reported on every run, and re-queued only when asked."""
    retired = Action(attempts=5, status="error")
    retired.error = "TimeoutError('timed out')"
    db = DB([retired], outbound=Outbound())
    db.outbound.state = "error"

    assert agent_actions.report_abandoned(db) == 1
    out = capsys.readouterr().out
    assert "never sent" in out
    assert "arne@example.com" in out
    assert "--requeue-abandoned" in out
    # Reporting alone changes nothing.
    assert retired.status == "error"

    assert agent_actions.requeue_abandoned(db) == 1
    assert retired.status == "pending"
    assert retired.attempts == 0
    assert db.outbound.state == "queued"


class Client:
    """An IMAP session that records the commands a move puts to it.

    ``capabilities`` is what the server advertises, ``source_keeps_uid`` whether
    the source folder still holds the UID once the COPY has run — false on a
    server where folders are labels and the COPY was itself the move — and
    ``uidvalidity`` the UID epoch SELECT reports, which is what says whether the
    numbers in the queue still mean anything (see EPOCH). ``in_source`` is
    whether the UID is in the source folder before anything has been done to
    it. False is a message that left before the move came round, deleted for
    good or filed elsewhere by another client.

    Every command that acts on messages records *which folder was selected* when
    it ran, because that is what IMAP acts on: `UID COPY 7 Trash` copies the
    selected mailbox's message 7, and a UID means nothing without the mailbox it
    was issued by. A stub that only recorded the arguments called a move correct
    while it was copying out of the folder it was moving into.
    """

    def __init__(self, capabilities=(), source_keeps_uid=True, uidvalidity=EPOCH,
                 in_target=(), target_body=None, refuses=(), refusal=None, in_source=True,
                 exists=None, uidnext=None, all_uids=None):
        self.calls = []
        self.capabilities = set(capabilities)
        self.source_keeps_uid = source_keeps_uid
        self.in_source = in_source
        self.copied = False
        # What SELECT says about the folder, and what SEARCH ALL lists. Left
        # out, SELECT reports neither count and the list follows in_source.
        self.exists = exists
        self.uidnext = uidnext
        self.all_uids = all_uids
        self.uidvalidity = uidvalidity
        # Folders the server will not accept mail into, and how it says so. A
        # tagged NO ("operation not allowed", the default here) is a verdict on
        # the command; the abort subclass is the connection going away mid-way
        # and no verdict at all. The two have to end differently — see
        # agent/imap.refused.
        self.refuses = set(refuses)
        self.refusal = refusal or (lambda: IMAPClient.Error(
            "move failed: operation not allowed"))
        # Message-IDs the target folder already holds — what a COPY whose answer
        # was lost leaves behind for the retry to find.
        self.in_target = set(in_target)
        # ...and what that message *is*. The default is this message; anything
        # else is a different mail wearing the same id.
        self.target_body = MOVED if target_body is None else target_body

    def fetch(self, uids, what):
        self.calls.append(("fetch", list(uids)))
        return {uid: {b"BODY[]": self.target_body} for uid in uids}

    def has_capability(self, name):
        return name in self.capabilities

    selected = None

    def select_folder(self, name, readonly=False):
        self.selected = name
        self.calls.append(("peek", name) if readonly else ("select", name))
        info = {b"UIDVALIDITY": self.uidvalidity}
        if self.exists is not None:
            info[b"EXISTS"] = self.exists
        if self.uidnext is not None:
            info[b"UIDNEXT"] = self.uidnext
        return info

    def copy(self, uids, to_folder):
        self.calls.append(("copy", self.selected, uids, to_folder))
        self._answer(to_folder)
        self.copied = True

    def move(self, uids, to_folder):
        self.calls.append(("move", self.selected, uids, to_folder))
        self._answer(to_folder)

    def _answer(self, to_folder):
        """What the server says to a message being filed into that folder. The
        command is recorded either way — it was sent."""
        if to_folder in self.refuses:
            raise self.refusal()

    def search(self, criteria):
        self.calls.append(("search", criteria))
        if criteria[0] == "HEADER":                    # "is it in the target already?"
            return [1] if criteria[2] in self.in_target else []
        if criteria == ["ALL"]:
            if self.all_uids is not None:
                return list(self.all_uids)
            return [7] if self.in_source else []
        if self.exists == 0:                           # Bridge, on an empty folder
            raise IMAPClient.Error("SEARCH failed: no such message")
        if not self.in_source:
            return []
        return [criteria[1]] if self.source_keeps_uid or not self.copied else []

    def delete_messages(self, uids):
        self.calls.append(("delete", self.selected, uids))

    def expunge(self, uids=None):
        self.calls.append(("expunge", self.selected) if uids is None
                          else ("expunge", self.selected, uids))


MSGID = "carried@example.com"
# The message being moved, and what it hashes to — which is what a retry
# compares a candidate in the target folder against before deciding the copy has
# already been made.
MOVED = b"Message-ID: <carried@example.com>\r\nSubject: Moved\r\n\r\nthe body\r\n"
MOVED_HASH = content_key(MOVED)


class RoleDB:
    """Answers the two lookups a move makes: the role of its source folder, and
    the identity of the mail it is about (which is how a retry asks whether the
    copy it is about to make has already been made)."""

    def __init__(self, role, message_id=MSGID, content_hash=MOVED_HASH):
        self.role = role
        self.identity = (message_id, content_hash)

    def scalar(self, _stmt):
        return self.role

    def execute(self, _stmt):
        return self

    def first(self):
        return self.identity


def _move(client, role="custom", from_folder="INBOX", to_folder="Trash", db=None):
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()
    action = Action("move", {"uid": 7, "from_folder": from_folder,
                             "uidvalidity": EPOCH, "to_folder": to_folder})
    action.message_pk = 11
    agent_actions.apply_action(db or RoleDB(role), bridge, AccountRow(), action)
    return client.calls


@pytest.mark.parametrize("role, filed_by_the_copy", [("all", True), ("custom", False)])
def test_a_move_out_of_all_mail_stops_at_the_copy(role, filed_by_the_copy):
    """\\All holds everything the account has, so nothing can be taken out of
    it: Proton answers the EXPUNGE with "operation not allowed" and the action
    fails forever over a step that had nothing to do. Archiving from there is
    the COPY alone. Every other folder still gets the full move."""
    calls = _move(Client(capabilities=("UIDPLUS",)), role=role,
                  from_folder="All Mail", to_folder="Archive")

    assert ("copy", "All Mail", [7], "Archive") in calls
    assert (("expunge", "All Mail", [7]) in calls) is not filed_by_the_copy
    assert (("delete", "All Mail", [7]) in calls) is not filed_by_the_copy


def test_a_move_uses_the_servers_own_move_command_where_there_is_one():
    """One command that the server gets to interpret, instead of a COPY plus a
    deletion this side guessed at. Every server that files one message under
    several labels — the ones the guesswork was wrong about — advertises it."""
    calls = _move(Client(capabilities=("MOVE", "UIDPLUS")))

    assert ("move", "INBOX", [7], "Trash") in calls
    assert not [c for c in calls if c[0] in ("copy", "delete", "expunge")]


def test_a_hand_rolled_move_removes_the_source_copy():
    """No MOVE: look in the target, COPY, then take the original out — the UID
    is still in the source folder, so there is genuinely a second copy to
    remove."""
    calls = _move(Client(capabilities=("UIDPLUS",)))

    # Every message-bearing command names the folder it was issued against, and
    # the copy's is the *source*: the check above leaves the target selected, and
    # a COPY sent in that state copies the target's own uid 7 — or nothing — and
    # the source is expunged either way on the strength of it.
    assert calls == [("select", "INBOX"), ("search", ["UID", 7]),
                     ("peek", "Trash"), ("search", ["HEADER", "MESSAGE-ID", MSGID]),
                     ("select", "INBOX"),
                     ("copy", "INBOX", [7], "Trash"),
                     ("search", ["UID", 7]),
                     ("delete", "INBOX", [7]), ("expunge", "INBOX", [7])]


def test_a_message_that_only_shares_an_id_is_not_proof_the_copy_landed():
    """The one that would delete the message outright.

    A retry skips the COPY when the target already holds this message — and a
    Message-ID is not that. Ids are written by senders and two mails can wear
    one, so a colliding message sitting in Trash used to read as "already
    copied": the COPY was skipped, the source was expunged, and the mail the user
    asked to move was then nowhere on the server at all.

    Size and internal date settle it, both read from this server in this session.
    """
    client = Client(capabilities=("UIDPLUS",), in_target=[MSGID],
                    target_body=b"Message-ID: <carried@example.com>\r\n\r\nnot it\r\n")

    calls = _move(client)

    assert ("copy", "INBOX", [7], "Trash") in calls      # copied, not assumed
    assert ("expunge", "INBOX", [7]) in calls            # and only then removed


def test_a_hand_rolled_move_retried_after_a_lost_answer_copies_once():
    """The COPY landed and its response did not: a dropped connection, a Bridge
    restart, the watchdog closing the socket. The action stays queued — a move
    that has not visibly happened is one this module retries forever — and the
    retry used to copy the message a second time, leaving two of it in Trash.

    So the target is asked first, by the one name that survives a copy.
    """
    client = Client(capabilities=("UIDPLUS",), in_target=[MSGID])

    calls = _move(client)

    assert not [c for c in calls if c[0] == "copy"]     # already there from last time
    # ...and the half that did not finish still does: the source copy goes, out
    # of the source folder, which is selected again before anything is removed.
    assert ("delete", "INBOX", [7]) in calls and ("expunge", "INBOX", [7]) in calls


def test_a_move_with_no_message_id_still_copies():
    """Mail whose sender wrote no Message-ID cannot be looked for, and "I cannot
    tell" is not evidence that the copy landed. Copying twice is a duplicate the
    user can delete; not copying at all is a message taken out of the source
    folder and put nowhere."""
    client = Client(capabilities=("UIDPLUS",), in_target=[MSGID])

    calls = _move(client, db=RoleDB("custom", message_id=None))

    assert ("copy", "INBOX", [7], "Trash") in calls
    assert not [c for c in calls if c[0] == "peek"]      # nothing to ask about


def test_a_hand_rolled_move_refuses_rather_than_expunge_the_whole_folder():
    """No UIDPLUS, so the deletion cannot be aimed at this message alone — and a
    bare EXPUNGE would take every \\Deleted message in the folder with it,
    including ones another client flagged and has not expunged yet.

    The action fails, which leaves it queued and retried (see _settle): the move
    has not happened, and a move that has not happened can still happen. The
    \\Deleted flag is not set either — a message left flagged is one the next
    client's EXPUNGE sweeps up, which is the same loss by a slower route.
    """
    client = Client()

    with pytest.raises(RuntimeError, match="UIDPLUS"):
        _move(client)

    assert client.calls == [("select", "INBOX"), ("search", ["UID", 7]),
                            ("peek", "Trash"), ("search", ["HEADER", "MESSAGE-ID", MSGID]),
                            ("select", "INBOX"),
                            ("copy", "INBOX", [7], "Trash"),
                            ("search", ["UID", 7])]


def _delete(client, payload=None, db=None):
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()
    action = Action("delete", payload or {"uid": 7, "folder": "Trash", "uidvalidity": EPOCH})
    agent_actions.apply_action(db or RoleDB("trash"), bridge, AccountRow(), action)
    return action


def test_a_delete_takes_out_the_one_message_it_names():
    client = Client(capabilities=("UIDPLUS",))

    _delete(client)

    assert client.calls == [("select", "Trash"),
                            ("delete", "Trash", [7]), ("expunge", "Trash", [7])]


def test_a_delete_refuses_when_it_cannot_be_aimed():
    """Emptying the trash of one message must not empty it of another client's."""
    client = Client()

    with pytest.raises(RuntimeError, match="UIDPLUS"):
        _delete(client)

    assert client.calls == [("select", "Trash")]


# --- the UID epoch -----------------------------------------------------------
#
# A UID identifies a message only within one UIDVALIDITY. Bridge starts a new
# one whenever its side of the mapping is rebuilt — a re-login, a reinstall, a
# restored cache — and every number then goes back into the pool to be handed
# out again from 1. A queued action carrying only a folder and a number is
# therefore aimed at nothing in particular after that, and for a delete "nothing
# in particular" means whichever message inherited its UID.


def test_an_action_from_an_older_uid_epoch_deletes_nothing():
    """The one that would destroy the wrong mail. The folder has been rebuilt
    since this delete was queued, so uid 7 is no longer the message the user
    emptied out of Trash — it is whatever arrived after the reset."""
    client = Client(capabilities=("UIDPLUS",), uidvalidity=EPOCH + 1)

    with pytest.raises(agent_actions.StaleUid):
        _delete(client)

    assert client.calls == [("select", "Trash")]      # opened, and nothing else


def test_a_move_from_an_older_uid_epoch_moves_nothing():
    client = Client(capabilities=("MOVE", "UIDPLUS"), uidvalidity=EPOCH + 1)

    with pytest.raises(agent_actions.StaleUid):
        _move(client)

    assert [c for c in client.calls if c[0] != "select"] == []


def test_a_flag_change_from_an_older_uid_epoch_flags_nothing():
    """Not just the destructive ones: a flag applied to a stranger's message is
    still a change nobody asked for, in a mailbox nobody was looking at."""
    client = Client(uidvalidity=EPOCH + 1)
    client.add_flags = lambda *_a: client.calls.append(("add_flags",))
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()
    action = Action("setflags", {"uid": 7, "folder": "INBOX", "uidvalidity": EPOCH,
                                 "add": ["\\Seen"]})

    with pytest.raises(agent_actions.StaleUid):
        agent_actions.apply_action(RoleDB("inbox"), bridge, AccountRow(), action)

    assert ("add_flags",) not in client.calls


def test_a_row_queued_before_epochs_were_recorded_is_refused():
    """A legacy row cannot be rescued by reading the epoch off the folder.

    That column says what the *last sync pass* saw, and the thing that moves it
    is a pass noticing the epoch has changed — so a legacy row that outlives one
    such pass (it was in its backoff, or past the pass's limit) would be compared
    against the new epoch, match it, and apply an old UID to whatever message
    inherited the number. The fallback failed hardest in the case it was for.

    The cost of refusing is the actions queued at the moment of an upgrade, all
    of which can be asked for again. The cost of the fallback is somebody's mail.
    """
    client = Client(capabilities=("UIDPLUS",))

    with pytest.raises(agent_actions.StaleUid, match="did not record it"):
        _delete(client, {"uid": 7, "folder": "Trash"})

    assert client.calls == [("select", "Trash")]


def test_a_folder_that_says_nothing_about_its_epoch_is_refused():
    """Both halves have to be known for the check to mean anything, and a delete
    that cannot be checked is a delete that does not happen. UIDVALIDITY is a
    required part of a SELECT response, so this is a server behaving oddly —
    which is exactly when guessing is worst."""
    client = Client(capabilities=("UIDPLUS",))
    client.select_folder = lambda name: client.calls.append(("select", name))

    with pytest.raises(agent_actions.StaleUid):
        _delete(client)

    assert client.calls == [("select", "Trash")]


def test_a_stale_action_is_dropped_rather_than_retried_forever(capsys):
    """The one thing in the queue that is not retried. The UID cannot become
    valid again, so every retry would be the same instruction pointed at the
    same stranger's mail — and a queue row that can never succeed would sit
    there being reported as waiting mail for good."""
    action = Action("delete", {"uid": 7, "folder": "Trash", "uidvalidity": EPOCH})
    db = DB([action])
    client = Client(capabilities=("UIDPLUS",), uidvalidity=EPOCH + 1)
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()

    applied, failed, sent = agent_actions.drain_actions(db, bridge, AccountRow())

    assert (applied, failed, sent) == (0, 0, 0)     # neither applied nor failing
    assert action.status == "stale"
    assert action.attempts == 0                    # nothing was attempted
    out = capsys.readouterr().out
    assert "dropped" in out and "UIDVALIDITY" in out


def test_a_dropped_move_takes_back_the_copy_the_ui_filed(monkeypatch):
    """A move files the message in the target folder here before the server has
    been told anything, and that copy is retired when the real one arrives. If
    the move is dropped, none ever arrives — so the copy goes now, and the
    re-walk the same UIDVALIDITY change triggers puts the message back wherever
    the server actually has it."""
    action = Action("move", {"uid": 7, "from_folder": "INBOX", "to_folder": "Trash",
                             "uidvalidity": EPOCH})
    action.message_pk = 55
    db = DB([action])
    db.scalar = lambda _stmt: 3                    # the Trash folder's id
    dropped = []
    monkeypatch.setattr(agent_actions.store, "drop_pending_placement",
                        lambda _db, pk, mailbox_id: dropped.append((pk, mailbox_id)))
    client = Client(capabilities=("MOVE", "UIDPLUS"), uidvalidity=EPOCH + 1)
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()

    agent_actions.drain_actions(db, bridge, AccountRow())

    assert action.status == "stale"
    assert dropped == [(55, 3)]


@pytest.mark.parametrize("capabilities, role", [
    (("MOVE", "UIDPLUS"), "inbox"),      # the server's own MOVE
    (("UIDPLUS",), "inbox"),             # COPY, then the removal by hand
    (("MOVE", "UIDPLUS"), "all"),        # out of \All, which is the COPY alone
])
def test_a_move_whose_message_has_already_left_the_folder_moves_nothing(capabilities, role):
    """IMAP answers a COPY or MOVE of a UID that is not there with OK. Sent
    anyway, the move was recorded as done, and the placement the UI had filed
    in Trash waited for a copy the server was never going to make. That is how
    622 messages emptied out of Trash came back into it here, a second trash
    from All Mail having been queued before the first delete was applied."""
    client = Client(capabilities=capabilities, in_source=False)

    with pytest.raises(agent_actions.SourceGone):
        _move(client, role=role)

    assert not [c for c in client.calls if c[0] in ("copy", "move", "delete", "expunge")]


def test_a_move_whose_message_has_left_is_dropped_and_its_placement_taken_back(
        monkeypatch, capsys):
    """Dropped like a move from an older epoch, and for the same reason: the UID
    will not name anything again. The placement the UI filed in the target goes
    with it, which is what keeps the folder from showing mail no server holds."""
    action = Action("move", {"uid": 7, "from_folder": "All Mail", "to_folder": "Trash",
                             "uidvalidity": EPOCH})
    action.message_pk = 55
    db = DB([action])
    db.scalar = lambda _stmt: 3                    # the Trash folder's id
    dropped = []
    monkeypatch.setattr(agent_actions.store, "drop_pending_placement",
                        lambda _db, pk, mailbox_id: dropped.append((pk, mailbox_id)))
    monkeypatch.setattr(agent_actions, "_identity", lambda _db, _a: (MSGID, MOVED_HASH))
    client = Client(capabilities=("MOVE", "UIDPLUS"), in_source=False)
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()

    applied, failed, _sent = agent_actions.drain_actions(db, bridge, AccountRow())

    assert (applied, failed) == (0, 0)
    assert action.status == "stale"
    assert dropped == [(55, 3)]
    assert "no longer in All Mail" in capsys.readouterr().out



@pytest.mark.parametrize("exists, uidnext", [(3, None), (0, 5)])
def test_a_short_answer_from_the_source_folder_does_not_drop_the_move(exists, uidnext):
    """Proton Bridge answers SEARCH short, or with nothing, while it is still
    loading a mailbox. "Not there" is only believed on the evidence the sync
    asks for before it prunes, the whole list as long as EXISTS and the UID one
    the folder has handed out. Short of that the move is tried again later."""
    client = Client(capabilities=("MOVE", "UIDPLUS"), in_source=False,
                    exists=exists, uidnext=uidnext, all_uids=[])

    with pytest.raises(RuntimeError) as raised:
        _move(client)

    assert not isinstance(raised.value, agent_actions.StaleUid)
    assert not [c for c in client.calls if c[0] in ("copy", "move")]


def test_a_move_whose_earlier_attempt_landed_is_done_not_dropped():
    """The answer to the first attempt was lost, and the message has already
    left the source folder because it is in the target. That is the move having
    happened, and undo has to be able to take it back like any other."""
    client = Client(capabilities=("MOVE", "UIDPLUS"), in_source=False, in_target=[MSGID])

    calls = _move(client)

    assert not [c for c in calls if c[0] in ("copy", "move")]
    assert ("peek", "Trash") in calls


@pytest.mark.parametrize("in_target, ends_as", [([MSGID], "done"), ([], "stale")])
def test_a_move_out_of_a_folder_that_is_now_empty_is_settled(monkeypatch, in_target, ends_as):
    """Proton Bridge fails a SEARCH for a UID in an empty folder instead of
    finding nothing. Another client had filed the only message in Spam before
    the move out of it came round, and the move was then retried for hours over
    a message that was already where it was going. An empty folder is an answer:
    the move is done if the target has the message, and dropped if it has not."""
    action = Action("move", {"uid": 7, "from_folder": "Spam", "to_folder": "Archive",
                             "uidvalidity": EPOCH})
    action.message_pk = 55
    db = DB([action])
    db.scalar = lambda _stmt: 3                    # the Archive folder's id
    monkeypatch.setattr(agent_actions.store, "drop_pending_placement", lambda *_a: None)
    monkeypatch.setattr(agent_actions, "_identity", lambda _db, _a: (MSGID, MOVED_HASH))
    client = Client(capabilities=("MOVE", "UIDPLUS"), in_source=False, in_target=in_target,
                    exists=0, uidnext=8)
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()

    _applied, failed, _sent = agent_actions.drain_actions(db, bridge, AccountRow())

    assert failed == 0
    assert action.status == ends_as
    assert not [c for c in client.calls if c[0] in ("copy", "move")]


def test_a_move_that_could_not_ask_whether_its_message_is_there_is_retried():
    """Only a definite "not there" drops a move. A SEARCH that failed says
    nothing about the message, and dropping on it would lose a move that may
    still be needed, so it is an ordinary failure and the row stays queued."""
    action = Action("move", {"uid": 7, "from_folder": "INBOX", "to_folder": "Trash",
                             "uidvalidity": EPOCH})
    action.message_pk = 55
    db = DB([action])
    client = Client(capabilities=("MOVE", "UIDPLUS"))

    def broken(_criteria):
        raise OSError("connection reset by peer")

    client.search = broken
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()

    _applied, failed, _sent = agent_actions.drain_actions(db, bridge, AccountRow())

    assert failed == 1
    assert action.status == "pending" and action.attempts == 1
    assert not [c for c in client.calls if c[0] == "move"]


class FoldersDB(DB):
    """A queue that also knows what the account's folders are.

    ``roles`` is imap_name -> role, which is what a move asks the database:
    \\All is not a folder a message can be taken *out* of, and — the half this
    fixture was added for — not one every server will let a message be put
    *into*. ``ids`` answers the second lookup, the one that finds the placement
    a dropped move has to take back.
    """

    def __init__(self, actions, roles, ids=None):
        super().__init__(actions)
        self.roles = roles
        self.ids = ids or {}
        self.updates = []

    def scalar(self, stmt):
        sql = str(stmt)
        name = next((v for v in stmt.compile().params.values() if isinstance(v, str)), None)
        if "mailboxes.role" in sql:
            return self.roles.get(name)
        if "mailboxes.id" in sql:
            return self.ids.get(name)
        return None

    def execute(self, stmt):
        try:
            sql = str(stmt)
        except Exception:                            # not a statement we look at
            sql = ""
        if sql.startswith("UPDATE mailboxes"):
            self.updates.append(stmt.compile().params)
            return self
        return super().execute(stmt)


def _drain_move(from_folder, to_folder, roles, client, message_pk=55):
    """Drain one queued move, out of `from_folder` and into `to_folder`.

    Both folders are named because which refusals are permanent is a question
    about the *route*: the same "operation not allowed" that ends a move is one
    to keep retrying on a route the server has no quarrel with.
    """
    action = Action("move", {"uid": 7, "from_folder": from_folder,
                             "to_folder": to_folder, "uidvalidity": EPOCH})
    action.message_pk = message_pk
    db = FoldersDB([action], roles, ids={to_folder: 9})
    bridge = type("B", (), {"acc": Account(), "ops": lambda _self: client})()
    return action, db, agent_actions.drain_actions(db, bridge, AccountRow())


def _archive_to(to_folder, roles, client, message_pk=55):
    """Drain one queued archive — a move out of the inbox into `to_folder`."""
    return _drain_move("INBOX", to_folder, roles, client, message_pk)


def test_a_move_into_all_mail_the_server_refuses_is_dropped_not_retried_forever(
        monkeypatch, capsys):
    """The loop this whole path exists to end.

    \\All is a real destination on Gmail — "archive" there is exactly INBOX ->
    All Mail — and no destination at all on Proton, which answers the MOVE with
    "operation not allowed". Nothing in a LIST tells the two apart, so the
    command goes out and the answer decides; and this answer will be the same
    answer in fifteen minutes, and in a week.

    Retrying it was not merely wasted: a queued move is also a claim on the local
    view (core.mail.store.move_in_flight), so every retry went on insisting the
    message had been archived while the server had it in the inbox, and the sweep
    that repairs exactly that was told to wait — forever.
    """
    dropped = []
    monkeypatch.setattr(agent_actions.store, "drop_pending_placement",
                        lambda _db, pk, mailbox_id: dropped.append((pk, mailbox_id)))
    client = Client(capabilities=("MOVE", "UIDPLUS"), refuses=("All Mail",))

    action, db, counts = _archive_to(
        "All Mail", {"INBOX": "inbox", "All Mail": "all"}, client)

    assert counts == (0, 0, 0)              # neither applied nor waiting to be
    assert action.status == "refused"       # and out of the queue for good
    # The copy the UI filed goes back, so the next sweep can put the message
    # where the server has actually had it all along.
    assert dropped == [(55, 9)]
    # ...and the folder is marked, so the app stops choosing a destination this
    # server has already said no to.
    assert [p for p in db.updates if p.get("writes_refused_at")]
    # The other kind, which the panel does show as a fault: it will happen again
    # every time until the account has somewhere else to archive to.
    assert action.payload["refused_kind"] == "folder"
    out = capsys.readouterr().out
    assert "dropped" in out and "All Mail" in out and "Archive folder" in out


def test_a_move_into_all_mail_that_the_connection_broke_on_is_still_retried():
    """The difference between an answer and a silence.

    A dropped socket mid-MOVE decided nothing — the server may not even have
    read the command — and dropping the action on the strength of it is a
    filing the user has to do a second time. Only a tagged refusal is a verdict.
    """
    client = Client(capabilities=("MOVE", "UIDPLUS"), refuses=("All Mail",),
                    refusal=lambda: IMAPClient.AbortError("socket error: EOF"))

    action, _db, (applied, failed, _sent) = _archive_to(
        "All Mail", {"INBOX": "inbox", "All Mail": "all"}, client)

    assert (applied, failed) == (0, 1)
    assert action.status == "pending"       # still queued, still due later
    assert action.attempts == 1


def test_a_move_between_sent_and_the_inbox_is_dropped_rather_than_retried_forever(
        monkeypatch, capsys):
    """The other route with nothing to wait for, and the one that was found in a
    log: 82 attempts of `move uid 876 from Sent to INBOX failed`, a quarter of an
    hour apart, for a command Proton Bridge rejects before it reaches the API at
    all (both directions, see agent/actions._UNCROSSABLE). A message is in the
    inbox because it arrived and in Sent because it was sent; there is no mailbox
    to empty or create that makes the eighty-third attempt land.
    """
    dropped = []
    monkeypatch.setattr(agent_actions.store, "drop_pending_placement",
                        lambda _db, pk, mailbox_id: dropped.append((pk, mailbox_id)))
    client = Client(capabilities=("MOVE", "UIDPLUS"), refuses=("INBOX",))

    action, db, counts = _drain_move(
        "Sent", "INBOX", {"Sent": "sent", "INBOX": "inbox"}, client)

    assert counts == (0, 0, 0)              # neither applied nor waiting to be
    assert action.status == "refused"
    assert dropped == [(55, 9)]             # and the copy the UI filed goes back
    # The inbox is *not* condemned. This refusal is about the route, and mail
    # reaches the inbox from every other folder — marking it would refuse an
    # ordinary "put it back" at the keypress for every message on the account.
    assert not [p for p in db.updates if p.get("writes_refused_at")]
    # Which refusal it was, for the status panel: nothing is wrong with the
    # account and nothing is lost, so the notice is a note rather than a day of
    # red. The payload is what carries that, since prose cannot be branched on.
    assert action.payload["refused_kind"] == "route"
    assert action.payload["to_folder"] == "INBOX"   # and the instruction survives
    out = capsys.readouterr().out
    assert "dropped" in out and "Sent" in out and "INBOX" in out


def test_a_move_from_the_inbox_into_sent_is_dropped_the_same_way(monkeypatch):
    """Bridge refuses the pair by name, in either direction — filing a received
    message into Sent is the same rejected label change read backwards."""
    monkeypatch.setattr(agent_actions.store, "drop_pending_placement",
                        lambda _db, _pk, _mailbox_id: None)
    client = Client(capabilities=("MOVE", "UIDPLUS"), refuses=("Sent",))

    action, _db, counts = _drain_move(
        "INBOX", "Sent", {"INBOX": "inbox", "Sent": "sent"}, client)

    assert counts == (0, 0, 0)
    assert action.status == "refused"


def test_a_refusal_moving_out_of_sent_to_somewhere_else_is_still_retried():
    """Sent is not a folder mail cannot leave — only the inbox is closed to it.
    Archiving a sent message is ordinary, and a refusal on that route is a
    condition (a full mailbox, a folder mid-repair) rather than a verdict about
    the two mailboxes involved."""
    client = Client(capabilities=("MOVE", "UIDPLUS"), refuses=("Archive",))

    action, db, (applied, failed, _sent) = _drain_move(
        "Sent", "Archive", {"Sent": "sent", "Archive": "archive"}, client)

    assert (applied, failed) == (0, 1)
    assert action.status == "pending"
    assert not [p for p in db.updates if p.get("writes_refused_at")]


def test_a_refusal_from_an_ordinary_folder_is_still_retried():
    """Over quota, a folder that has not been created yet, a mailbox somebody is
    repairing: those are refusals too, and every one of them stops being a
    refusal when the condition behind it clears — which is the case this module's
    patience is for. Only the routes _permanent_refusal names end here."""
    client = Client(capabilities=("MOVE", "UIDPLUS"), refuses=("Archive",))

    action, _db, (applied, failed, _sent) = _archive_to(
        "Archive", {"INBOX": "inbox", "Archive": "archive", "All Mail": "all"}, client)

    assert (applied, failed) == (0, 1)
    assert action.status == "pending"


def test_a_move_into_all_mail_the_server_does_accept_is_an_ordinary_archive():
    """Gmail publishes no \\Archive: archiving there is dropping the INBOX label
    while the mail stays in the union, which as IMAP is this exact move. It has
    to keep working — the refusal above is the server's to declare, not ours to
    assume from the folder's role."""
    client = Client(capabilities=("MOVE", "UIDPLUS"))

    action, _db, (applied, failed, _sent) = _archive_to(
        "[Gmail]/All Mail", {"INBOX": "inbox", "[Gmail]/All Mail": "all"}, client)

    assert (applied, failed) == (1, 0)
    assert action.status == "done"
    assert ("move", "INBOX", [7], "[Gmail]/All Mail") in client.calls


def test_a_send_the_server_took_from_some_recipients_is_not_sent_again(monkeypatch, capsys):
    """It was delivered — to everyone the server would take. Retrying would send
    it a second time to those people for the sake of the ones no number of
    attempts can reach, so it settles as sent, with the refusals recorded
    against it rather than dropped."""
    refused = agent_actions.smtp.PartlyRefused({"b@x.com": (550, b"No such user")})
    monkeypatch.setattr(agent_actions.smtp, "send_raw",
                        lambda *_a, **_kw: (_ for _ in ()).throw(refused))
    action = Action()
    db = DB([action])

    applied, failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed, sent) == (1, 0, 1)
    assert action.status == "done"
    assert db.outbound.state == "sent"
    assert "b@x.com" in capsys.readouterr().out


def test_a_send_with_no_answer_is_parked_rather_than_retried(monkeypatch, capsys):
    """The connection died between the message going out and the server saying
    it had it. Retrying might deliver it twice and not retrying might never
    deliver it at all; there is no third question to ask, and the choice is the
    user's. So it waits in the Outbox and says what is known."""
    monkeypatch.setattr(agent_actions.smtp, "send_raw", lambda *_a, **_kw: (_ for _ in ()).throw(
        agent_actions.smtp.Delivered("the connection failed while waiting to acknowledge")))
    action = Action()
    db = DB([action])

    applied, failed, _sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed) == (0, 0)         # neither sent nor failed
    assert action.status == "held"             # the drain does not select these
    assert db.outbound.state == "held"
    out = capsys.readouterr().out
    assert "NOT been retried" in out and "Send now" in out


# --- the lease ---------------------------------------------------------------


def test_a_send_is_marked_as_being_sent_before_it_is_sent(monkeypatch):
    """The row has to say "an agent has this" *before* the SMTP conversation,
    and the saying has to be committed — the Outbox reads the database, not this
    process's memory. Without it Cancel could report success for a message
    already delivered, and Send now could re-queue one mid-flight."""
    action = Action()
    db = DB([action])
    seen = {}

    def record(*_a, **_kw):
        seen["status"] = action.status
        seen["commits"] = db.commits
    monkeypatch.setattr(agent_actions.smtp, "send_raw", record)

    agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert seen["status"] == "leased"
    assert seen["commits"] >= 1                     # and written down, not just set
    assert action.status == "done"                  # cleared once it settled


def test_a_send_another_agent_is_already_sending_is_left_alone(monkeypatch, capsys):
    """A lease is a claim two agents can both see, so the second one walks past
    a row the first is inside the SMTP conversation for."""
    monkeypatch.setattr(agent_actions.smtp, "send_raw", lambda *_a, **_kw: None)
    action = Action(status="leased")
    action.updated_at = utcnow()                    # taken a moment ago
    db = DB([action])

    applied, failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, failed, sent) == (0, 0, 0)
    assert action.status == "leased"
    assert capsys.readouterr().out == ""


def test_a_lease_nobody_came_back_for_is_taken_over(monkeypatch):
    """The agent holding it was killed between taking the row and settling it.
    Nothing else would ever pick the row up, and for a send that is mail that
    never goes out — so a lease that has gone stale is reclaimed, as work that
    is due rather than as a failure."""
    monkeypatch.setattr(agent_actions.smtp, "send_raw", lambda *_a, **_kw: None)
    action = Action(status="leased")
    action.updated_at = utcnow() - agent_actions._LEASE_TTL - timedelta(seconds=1)
    db = DB([action])

    applied, _failed, sent = agent_actions.drain_actions(db, Bridge(), AccountRow())

    assert (applied, sent) == (1, 1)
    assert action.status == "done"


def test_a_hand_rolled_move_that_the_copy_already_finished_deletes_nothing():
    """The bug that ate 22 messages.

    On a server where folders are labels, COPY to Trash *is* the move: it clears
    every other label, so the UID is already gone from the source folder. The
    \\Deleted + EXPUNGE that used to follow unconditionally then said "delete
    this message, which is in Trash", and Proton spells that "delete it for
    good" — no copy left in Trash, in \\All, or anywhere else.
    """
    calls = _move(Client(source_keeps_uid=False))

    assert ("copy", "INBOX", [7], "Trash") in calls
    assert ("search", ["UID", 7]) in calls
    assert not [c for c in calls if c[0] in ("delete", "expunge")]


@pytest.mark.parametrize("exc, expected", [
    (Exception("[SSL: WRONG_VERSION_NUMBER] wrong version number"), "security mode"),
    (TimeoutError("timed out"), "implicit-TLS port"),
    (Exception("SMTPAuthenticationError (535, b'Incorrect login credentials')"),
     "Bridge password"),
])
def test_hints_name_the_config_mistake_behind_a_failed_send(exc, expected):
    assert expected in agent_log.hint(exc)


# --- Creating a folder --------------------------------------------------------


class CreateClient:
    """Just enough IMAP to watch a folder being made."""

    def __init__(self, existing=()):
        self.existing = set(existing)
        self.created = []
        self.subscribed = []

    def folder_exists(self, name):
        return name in self.existing

    def create_folder(self, name):
        self.created.append(name)
        self.existing.add(name)

    def subscribe_folder(self, name):
        self.subscribed.append(name)


def _create(payload, *, parent="", delimiter="/", existing=()):
    client = CreateClient(existing)
    bridge = type("B", (), {
        "acc": Account(),
        "ops": lambda _self: client,
        "user_folder_parent": lambda _self: parent,
        "folder_capabilities": lambda _self: {"delimiter": delimiter, "nesting": True},
    })()
    agent_actions.apply_action(RoleDB("custom"), bridge, AccountRow(),
                               Action("create_folder", payload))
    return client


def test_a_flat_folder_gets_the_servers_namespace():
    """Bridge refuses CREATE at the root: user folders belong under "Folders"."""
    client = _create({"name": "Receipts", "segments": ["Receipts"]}, parent="Folders/")
    assert client.created == ["Folders/Receipts"]
    assert client.subscribed == ["Folders/Receipts"]


def test_a_nested_folder_is_made_one_level_at_a_time():
    """Some servers create the parents of a nested name for you and some answer
    "no such parent mailbox". Making each level explicitly is the only version
    that works on both."""
    client = _create({"name": "Archive/2024/Q1", "segments": ["Archive", "2024", "Q1"]})
    assert client.created == ["Archive", "Archive/2024", "Archive/2024/Q1"]


def test_a_nested_folder_is_joined_with_the_servers_own_delimiter():
    """"/" is what a person types; "." is what a Dovecot server wants between a
    parent and a child, and nobody typing a name should have to know that."""
    client = _create({"name": "Archive/2024", "segments": ["Archive", "2024"]},
                     delimiter=".")
    assert client.created == ["Archive", "Archive.2024"]


def test_a_level_that_is_already_there_is_not_made_again():
    """Idempotent: a retry after a timeout that actually landed must not fail
    the action permanently on an ALREADYEXISTS."""
    client = _create({"name": "Archive/2024", "segments": ["Archive", "2024"]},
                     existing=("Archive",))
    assert client.created == ["Archive/2024"]


def test_an_action_from_before_nesting_still_works():
    """A queue row written by an older server carries only `name`."""
    client = _create({"name": "Receipts"})
    assert client.created == ["Receipts"]


# --- deletes, several at a time ----------------------------------------------
#
# The UI queues one delete per message emptied out of Trash, so the queue only
# ever holds them in bulk. Doing that conversation once per message is what left
# an emptied Trash of nine hundred grinding through a pass at a time — see the
# comment above _drain_delete_batch.


class DeleteClient:
    """Records the commands a delete run actually sends."""

    def __init__(self, epoch=EPOCH, uidplus=True, expunge_error=None):
        self._epoch = epoch
        self._uidplus = uidplus
        self._expunge_error = expunge_error
        self.selected = []
        self.flagged = []
        self.expunged = []

    def select_folder(self, folder, **_kw):
        self.selected.append(folder)
        return {b"UIDVALIDITY": self._epoch}

    def has_capability(self, name):
        return self._uidplus if name == "UIDPLUS" else True

    def delete_messages(self, uids):
        self.flagged.append(list(uids))

    def expunge(self, uids=None):
        if self._expunge_error is not None and len(uids or []) > 1:
            raise self._expunge_error
        self.expunged.append(list(uids or []))


class DeleteBridge:
    acc = Account()

    def __init__(self, client):
        self._client = client

    def ops(self):
        return self._client


def _trashed(uid, folder="Trash", epoch=EPOCH):
    return Action(type_="delete",
                  payload={"uid": uid, "folder": folder, "uidvalidity": epoch})


def test_deletes_out_of_one_folder_go_as_a_single_expunge():
    """The point of the batch. Fifty messages emptied out of Trash are one
    SELECT and one EXPUNGE, not fifty of each — which on a server that throttles
    is the difference between a pass that finishes and one that does not."""
    actions = [_trashed(uid) for uid in (11, 12, 13)]
    client = DeleteClient()
    db = DB(actions)

    applied, failed, sent = agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    assert (applied, failed, sent) == (3, 0, 0)
    assert client.selected == ["Trash"]
    assert client.flagged == [[11, 12, 13]]
    assert client.expunged == [[11, 12, 13]]
    assert [a.status for a in actions] == ["done", "done", "done"]


def test_a_delete_run_stops_at_a_different_folder():
    """Two folders cannot share a SELECT, and a UID means nothing outside the
    one it was read in."""
    actions = [_trashed(11), _trashed(12), _trashed(21, folder="Spam")]
    client = DeleteClient()
    db = DB(actions)

    agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    assert client.selected == ["Trash", "Spam"]
    assert client.expunged == [[11, 12], [21]]


def test_a_delete_run_stops_at_a_new_uid_epoch():
    """A UID is only unique within one UIDVALIDITY. Rows queued under different
    epochs name different messages and cannot be expunged in one command — the
    one whose epoch no longer matches has to be refused on its own."""
    actions = [_trashed(11), _trashed(12), _trashed(13, epoch=EPOCH + 1)]
    client = DeleteClient()
    db = DB(actions)

    applied, failed, sent = agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    assert client.expunged == [[11, 12]]           # the stale one is not in it
    assert (applied, failed, sent) == (2, 0, 0)
    assert actions[2].status == "stale"


def test_a_batched_expunge_that_fails_is_retried_one_at_a_time():
    """One command covering fifty UIDs fails as a unit, and the answer does not
    say which UID caused it. Marking all fifty failed would record fifty
    attempts and fifty backoffs for one bad number, so the group falls back to
    the path the drain used before it — where the failure lands on the row that
    caused it and the rest still go through."""
    actions = [_trashed(11), _trashed(12)]
    client = DeleteClient(expunge_error=IMAPClient.Error("EXPUNGE failed"))
    db = DB(actions)

    applied, failed, sent = agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    # Retried singly, and singly they succeed.
    assert (applied, failed, sent) == (2, 0, 0)
    assert client.expunged == [[11], [12]]
    assert [a.status for a in actions] == ["done", "done"]
    # One attempt each — the attempt that succeeded. The failed batch charged
    # neither of them, which is the point: a backoff apiece for one bad UID is
    # what marking the whole group failed would have cost.
    assert [a.attempts for a in actions] == [1, 1]


def test_a_batch_never_reorders_the_queue_around_a_send(failing_send, capsys):
    """due_queue puts sends first on purpose — mail that has been waiting since
    Friday does not queue behind an hour of deletes. Gathering deletes from
    across the queue to make a bigger batch would undo that, so only a
    consecutive run is ever taken."""
    send, first, second = Action(), _trashed(11), _trashed(12)
    client = DeleteClient()
    db = DB([send, first, second])

    agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    assert client.expunged == [[11, 12]]
    assert send.status == "pending"                   # tried, failed, still queued
    assert "arne@example.com" in capsys.readouterr().out


def test_a_batch_refuses_a_server_that_cannot_aim_an_expunge():
    """A bare EXPUNGE takes every \\Deleted message in the folder, including
    ones another client flagged. Batching does not become the reason to reach
    for it — the refusal is the same one a single delete makes, and it happens
    before the \\Deleted flag goes on."""
    actions = [_trashed(11), _trashed(12)]
    client = DeleteClient(uidplus=False)
    db = DB(actions)

    applied, failed, sent = agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    assert (applied, failed, sent) == (0, 2, 0)
    assert client.flagged == []                       # nothing left flagged behind
    assert client.expunged == []
    assert [a.status for a in actions] == ["pending", "pending"]


def test_an_action_another_agent_holds_is_not_expunged_with_the_batch():
    """The lease is per row inside a batch too: a row this pass does not hold is
    not one it may act on, however convenient it would be to include."""
    first, second = _trashed(11), _trashed(12)
    client = DeleteClient()
    db = DB([first, second], claimed=[first])         # the other agent has the second

    applied, failed, sent = agent_actions.drain_actions(db, DeleteBridge(client), AccountRow())

    assert (applied, failed, sent) == (1, 0, 0)
    assert client.expunged == [[11]]
    assert second.attempts == 0                       # untouched, not failed


# --- a copy of sent mail, in Sent -------------------------------------------
#
# On Proton and Gmail the server files what it relays; on a plain IMAP/SMTP
# server nothing does, and a reply sent through the HTW account was nowhere but
# its Outbound row. The agent now queues an APPEND into Sent after every send
# such a server takes, as a row of its own. What these pin: which servers get
# one, that the copy lands in the same pass as the send, that a folder already
# holding the message is left alone, and above all that nothing about the copy
# ever reaches back into the send it follows: a send whose copy failed is
# still done, and its mail is never sent a second time.

SENT_RAW = ("Message-ID: <sent@example.com>\r\nFrom: me@example.com\r\n"
            "To: arne@example.com\r\nSubject: Sent\r\n\r\nthe body\r\n")


class SentOutbound(Outbound):
    raw_mime = SENT_RAW


class PlainServer(Bridge):
    """A server that keeps nothing of what it relays: no Gmail extension and no
    Bridge folder node. Records what is appended where, and can be told the Sent
    folder already holds a message (by Message-ID, answered with SENT_RAW)."""

    def __init__(self, in_sent=(), append_fails=False, folders=()):
        self.calls = []
        self.in_sent = set(in_sent)
        self.append_fails = append_fails
        self.folders = list(folders)          # what LIST says, with SPECIAL-USE

    def user_folder_parent(self):
        return ""

    def list_folders(self):
        return list(self.folders)

    def select_folder(self, name, readonly=False):
        self.calls.append(("peek", name))
        return {b"UIDVALIDITY": EPOCH}

    def search(self, criteria):
        return [1] if criteria[0] == "HEADER" and criteria[2] in self.in_sent else []

    def fetch(self, uids, _what):
        return {uid: {b"BODY[]": SENT_RAW.encode()} for uid in uids}

    def append(self, folder, msg, flags=(), msg_time=None):
        if self.append_fails:
            raise IMAPClient.AbortError("connection closed")
        self.calls.append(("append", folder, msg, list(flags), msg_time))


class SentDB(DB):
    """The DB, plus the one lookup filing a copy makes: which folder is Sent."""

    def __init__(self, actions, sent_folder="Sent", **kw):
        super().__init__(actions, outbound=SentOutbound(), **kw)
        self.sent_folder = sent_folder

    def scalar(self, _stmt):
        return self.sent_folder


def _send(monkeypatch, bridge, db, sends=None):
    def send_raw(*_a, **_kw):
        if sends is not None:
            sends.append(1)
    monkeypatch.setattr(agent_actions.smtp, "send_raw", send_raw)
    return agent_actions.drain_actions(db, bridge, AccountRow())


def _copies(db):
    return [a for a in db._actions if a.type == "save_sent"]


def _appends(server):
    return [c for c in server.calls if c[0] == "append"]


def test_a_send_through_a_server_that_keeps_nothing_files_a_copy_into_sent(monkeypatch):
    """The whole point: the bytes the SMTP server was given, in Sent, read,
    dated when they were sent, and in the same pass, so the folder walk that
    follows the drain finds the message rather than the next one."""
    server = PlainServer()
    db = SentDB([Action()])

    applied, failed, sent = _send(monkeypatch, server, db)

    assert (applied, failed, sent) == (2, 0, 1)
    (copy,) = _copies(db)
    assert copy.status == "done"
    assert copy.payload == {"outbound_id": 1, "rcpt_to": ["arne@example.com"]}
    ((_, folder, raw, flags, when),) = _appends(server)
    assert folder == "Sent"
    assert raw == SENT_RAW.encode()
    assert flags == ["\\Seen"]
    assert when == db.outbound.sent_at.replace(tzinfo=timezone.utc)


def test_the_folder_the_server_flags_sent_wins_over_one_merely_named_sent(monkeypatch):
    """The mailboxes table gives the role to a flagged folder and to one named
    Sent alike, so on a server that flags "Gesendete Objekte" and also has a
    user folder called Sent the table cannot say which is meant. LIST can."""
    server = PlainServer(folders=[{"name": "Sent", "role_hint": ""},
                                  {"name": "Gesendete Objekte", "role_hint": "\\Sent"}])
    db = SentDB([Action()], sent_folder="Sent")

    _send(monkeypatch, server, db)

    ((_, folder, *_rest),) = _appends(server)
    assert folder == "Gesendete Objekte"


def test_a_server_that_files_its_own_copy_is_left_to_it(monkeypatch):
    """Proton keeps the sent message before Bridge sees it and Gmail files
    everything it relays; a copy appended there is a second copy in Sent. Each
    is recognised from the session itself, not from the host name."""
    db = SentDB([Action()])
    _send(monkeypatch, Bridge(), db)                    # the Folders node
    assert _copies(db) == []

    class Gmail(PlainServer):
        def has_capability(self, name):
            return name == "X-GM-EXT-1"

    db = SentDB([Action()])
    _send(monkeypatch, Gmail(), db)
    assert _copies(db) == []


def test_save_sent_in_the_config_overrides_what_the_server_says(monkeypatch):
    class BridgeLike(PlainServer):
        def user_folder_parent(self):
            return "Folders/"

    monkeypatch.setattr(Account, "save_sent", True)
    server = BridgeLike()
    db = SentDB([Action()])
    _send(monkeypatch, server, db)
    assert len(_appends(server)) == 1

    monkeypatch.setattr(Account, "save_sent", False)
    server = PlainServer()
    db = SentDB([Action()])
    _send(monkeypatch, server, db)
    assert _copies(db) == []


def test_a_copy_the_folder_already_holds_is_not_filed_again(monkeypatch):
    """A retry after a lost answer, or a row tools/file_sent.py queued for a
    message the server had filed after all: the folder is asked first, by
    Message-ID and then by the bytes, and a match means nothing to do."""
    server = PlainServer(in_sent={"sent@example.com"})
    db = SentDB([Action()])

    _send(monkeypatch, server, db)

    (copy,) = _copies(db)
    assert copy.status == "done"
    assert _appends(server) == []


def test_a_copy_that_cannot_be_filed_never_reopens_the_send(monkeypatch, capsys):
    """The one thing this must never do. The message has left; an APPEND that
    fails is a copy not yet filed and nothing else. Settling the send as failed
    over it would send the mail a second time on the next pass."""
    sends = []
    server = PlainServer(append_fails=True)
    action = Action()
    db = SentDB([action])

    applied, failed, sent = _send(monkeypatch, server, db, sends)

    assert action.status == "done"
    assert db.outbound.state == "sent"
    assert (applied, failed, sent) == (1, 1, 1)
    (copy,) = _copies(db)
    assert copy.status == "pending" and copy.attempts == 1
    assert "file a copy of the mail to arne@example.com into Sent" in capsys.readouterr().out

    # Once the backoff has run out the copy is tried again, and the send is not.
    server.append_fails = False
    copy.updated_at = utcnow() - agent_actions.retry_delay(1) - timedelta(seconds=1)
    _send(monkeypatch, server, db, sends)
    assert copy.status == "done"
    assert len(_appends(server)) == 1
    assert sends == [1]


def test_an_account_without_a_sent_folder_keeps_the_copy_waiting(monkeypatch):
    """Nothing to file into is a condition somebody can clear by creating the
    folder, so the copy waits, and says what it is waiting for."""
    db = SentDB([Action()], sent_folder=None)

    _send(monkeypatch, PlainServer(), db)

    (copy,) = _copies(db)
    assert copy.status == "pending"
    assert "no Sent folder" in copy.error


def test_a_server_that_cannot_be_asked_does_not_fail_the_send(monkeypatch, capsys):
    """Deciding whether the server files its own copy costs a LIST, and a LIST
    can fail. That is a copy not queued, said in the log with the tool that
    queues it later, and never a send undone."""
    class Deaf(PlainServer):
        def user_folder_parent(self):
            raise IMAPClient.AbortError("socket closed")

    action = Action()
    db = SentDB([action])

    _send(monkeypatch, Deaf(), db)

    assert action.status == "done"
    assert db.outbound.state == "sent"
    assert _copies(db) == []
    assert "tools/file_sent.py" in capsys.readouterr().out


def test_a_partly_refused_send_still_gets_its_copy(monkeypatch):
    """Delivered to everyone the server would take is delivered."""
    def partly(*_a, **_kw):
        raise agent_actions.smtp.PartlyRefused({"nobody@example.com": (550, b"no such user")})
    monkeypatch.setattr(agent_actions.smtp, "send_raw", partly)
    server = PlainServer()
    db = SentDB([Action()])

    agent_actions.drain_actions(db, server, AccountRow())

    (copy,) = _copies(db)
    assert copy.status == "done"
    assert len(_appends(server)) == 1


def test_a_send_whose_outcome_is_unknown_gets_no_copy(monkeypatch):
    """Parked rather than settled (see smtp.Delivered): nobody knows whether
    the server took it, so nothing may claim it was sent, in Sent least of all."""
    def unknown(*_a, **_kw):
        raise agent_actions.smtp.Delivered("the connection failed while waiting")
    monkeypatch.setattr(agent_actions.smtp, "send_raw", unknown)
    db = SentDB([Action()])

    agent_actions.drain_actions(db, PlainServer(), AccountRow())

    assert _copies(db) == []
