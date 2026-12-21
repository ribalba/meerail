/* meerail core: shared App namespace — API client, icons, utilities. */

window.App = window.App || {};

// Inert stand-in for the connection watchdog, replaced by app.conn.js when it
// loads. The API client below reports every request outcome here, so a missing
// or late-loading app.conn.js must cost us the offline bar — never the request.
App.conn = App.conn || {
  init() {}, fail() {}, ok() {}, whenRestored() {}, isDown: () => false,
};

// What to put in front of a person when a request came back a failure. Almost
// every route answers with `detail` as a sentence, and that sentence is the
// whole of it. FastAPI's own body validation is the exception: a 422 answers
// with a *list* of field errors instead, and handing that array to `new Error`
// stringifies it to "[object Object]" — so the caller shows the user a failure
// with no reason in it, and the only readable copy of what went wrong is in
// the browser console. Flatten it to the field and the reason instead.
App.errorText = function (detail, fallback) {
  if (typeof detail === "string") return detail;
  if (!Array.isArray(detail)) return fallback || "Request failed";
  const parts = detail.map((e) => {
    // "body" leads every location and names nothing the user can act on; what
    // is left is the field, and for a list the index of the item in it.
    const where = (Array.isArray(e && e.loc) ? e.loc : [])
      .filter((p) => p !== "body" && p !== "query" && p !== "path").join(".");
    const why = (e && e.msg) || "is not valid";
    return where ? `${where}: ${why}` : why;
  }).filter(Boolean);
  return parts.length ? parts.join("; ") : (fallback || "Request failed");
};

// Which copy of a message an action moves, as a query fragment — and nothing
// at all when the caller did not name one, which is the server's spelling of
// "every folder this message is in". `lead` is the separator the route needs,
// which differs only because /move already carries a parameter of its own.
function sourceParam(mailboxId, lead) {
  return mailboxId == null ? "" : `${lead}source_mailbox_id=${mailboxId}`;
}

// The other copies of a message that the same change is meant for, as the
// repeated `also` the server reads. These are the same mail delivered to a
// second account (a BCC to your other address), or one message per other
// account of a conversation for park and remind. With none to name it adds
// nothing, so a call about a mail that lives in one account is the call it
// always was. `lead` is the separator, as in sourceParam.
function alsoParam(also, lead) {
  const ids = (also || []).filter((id) => id != null);
  return ids.length ? lead + ids.map((id) => `also=${encodeURIComponent(id)}`).join("&") : "";
}

// One conversation can be asked for in several accounts at once, because the
// same thread reaches a person at two addresses and the unified lists show it
// as one row. A single number still works, which is how every caller that
// only ever knew one account goes on calling these.
function accountParams(accountIds) {
  return [].concat(accountIds).filter((id) => id != null)
    .map((id) => `account_id=${encodeURIComponent(id)}`).join("&");
}

// --- API client ---
App.api = {
  async ensureSession() {
    const status = await this.get("/api/auth/status");
    if (!status.required) return;
    const probe = await fetch("/api/mailboxes");
    if (probe.ok) return;
    await this.promptLogin();
  },
  // Full-screen password gate. Returns a promise that resolves once a login
  // succeeds; concurrent callers (several requests hitting 401 at once, as
  // happens when the 30-day session expires mid-use) share one overlay and one
  // promise instead of stacking prompts.
  promptLogin() {
    if (this._loginPromise) return this._loginPromise;
    const overlay = document.getElementById("login-overlay");
    const form = document.getElementById("login-form");
    const input = document.getElementById("login-password");
    const error = document.getElementById("login-error");
    const submit = document.getElementById("login-submit");
    this._loginPromise = new Promise((resolve) => {
      overlay.hidden = false;
      input.value = "";
      error.hidden = true;
      setTimeout(() => input.focus(), 0);
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (!input.value) return;
        submit.disabled = true;
        try {
          await this.post("/api/auth/login", { password: input.value });
        } catch (err) {
          error.textContent = err.message || "Login failed";
          error.hidden = false;
          input.select();
          return;
        } finally {
          submit.disabled = false;
        }
        overlay.hidden = true;
        form.onsubmit = null;
        this._loginPromise = null;
        resolve();
      };
    });
    return this._loginPromise;
  },
  async request(method, path, body, signal) {
    const opts = { method, headers: {}, signal };
    if (body instanceof FormData) {
      // No Content-Type of ours: a multipart body needs the browser to write
      // the header, boundary and all. Everything else about the request — the
      // watchdog, the 401 replay — is the same, which is the point of it coming
      // through here at all.
      opts.body = body;
    } else if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    let res;
    // A rejected fetch means the request never landed — the server is gone, DNS
    // failed, or the network is down. HTTP errors below are the opposite: proof
    // that something answered. Both are reported to the connection watchdog,
    // which decides whether to raise the offline bar.
    try {
      res = await fetch(path, opts);
    } catch (err) {
      // An abort is this app hanging up on itself — the caller no longer wants
      // the answer — so it says nothing about the network. Reporting it would
      // raise the offline bar every time somebody typed a second character into
      // the search box.
      if (err.name === "AbortError") throw err;
      App.conn.fail();
      throw err;
    }
    App.conn.ok();
    // A 401 outside the auth endpoints means the session cookie expired (or
    // never existed): raise the password gate, then replay the request. The
    // auth endpoints are excluded so a wrong password surfaces as an error in
    // the login form rather than re-opening it forever.
    if (res.status === 401 && !path.startsWith("/api/auth/")) {
      await this.promptLogin();
      return this.request(method, path, body, signal);
    }
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch (_) {}
      const err = new Error(App.errorText(detail, res.statusText));
      // The code rides along because one caller has to tell two kinds of "no"
      // apart: deleting a folder answers 409 with what is inside it when it has
      // not been confirmed yet, which is a question to put to the user rather
      // than an error to show them. Everything else still only reads .message.
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return null;
    const ct = res.headers.get("content-type") || "";
    // Not `body` — that is this method's own parameter, and shadowing it here
    // threw at parse time, which took the whole file (and so the whole app) with it.
    const answer = ct.includes("application/json") ? await res.json() : await res.text();
    // Anything that files mail hands back the id of the operation it created.
    // Caught here, once, rather than at the five call sites that trash and
    // archive things — the reader, the swipe, the bulk bar, the list and the
    // keyboard all go through this method, and every one of them would
    // otherwise need the same two lines and would be the place somebody forgot
    // them. See app.undo.js::record for what it does with it.
    if (answer && answer.op_id && App.undo) App.undo.record(path, answer);
    return answer;
  },
  get(p, signal) { return this.request("GET", p, undefined, signal); },
  post(p, b, signal) { return this.request("POST", p, b, signal); },
  patch(p, b) { return this.request("PATCH", p, b); },
  put(p, b) { return this.request("PUT", p, b); },
  del(p) { return this.request("DELETE", p); },

  mailboxes() { return this.get("/api/mailboxes"); },
  favoriteMailbox(id, favorite) {
    return this.patch(`/api/mailboxes/${id}/favorite?favorite=${favorite ? 1 : 0}`);
  },
  // Deleting a folder, with whatever is filed in it and every folder under it.
  // Two calls: the first without `confirm` is the question — the server answers
  // 409 with what would go — and the second is the answer. An empty folder with
  // nothing under it needs only the first. Imported accounts only; the server
  // refuses anything else, because a folder a mail server owns has to be
  // deleted there. See app/routers/mailboxes.py::delete_mailbox.
  deleteMailbox(id, confirm) {
    return this.request("DELETE", `/api/mailboxes/${id}${confirm ? "?confirm=true" : ""}`);
  },
  createMailbox(accountId, name) {
    return this.post("/api/mailboxes", { account_id: accountId, name });
  },
  messages(params) {
    const qs = new URLSearchParams(params).toString();
    return this.get("/api/messages?" + qs);
  },
  message(id, images) { return this.get(`/api/messages/${id}?images=${images ? 1 : 0}`); },
  // A PDF attachment's pages, for the phone's viewer (app.mobile.js). It says
  // how many there are and the shape of each. The pictures themselves are
  // plain <img> addresses.
  attachmentPages(id) { return this.get(`/api/attachments/${id}/pages`); },
  // `search` (optional) carries the query the thread was opened from, so the
  // server can point out which attachments the term was found in.
  //
  // `accountIds` is one account or a list of them. The server loads the thread
  // in every one it is given and folds a mail that arrived in two of them into
  // one message, so a conversation that the unified inbox lists as one row
  // also reads as one conversation. See app/routers/messages.py::get_thread.
  thread(id, accountIds, images, search) {
    const p = new URLSearchParams();
    for (const a of [].concat(accountIds)) if (a != null) p.append("account_id", a);
    p.set("images", images ? 1 : 0);
    if (search && search.q) { p.set("q", search.q); p.set("mode", search.mode); }
    return this.get(`/api/threads/${encodeURIComponent(id)}?${p}`);
  },
  // `signal` aborts the request when the next keystroke has already made this
  // one's answer irrelevant. Search runs as you type, so without it every
  // abandoned prefix still occupies a connection until the server is done with
  // a question nobody is waiting for the answer to.
  search(params, signal) {
    return this.get("/api/search?" + new URLSearchParams(params).toString(), signal);
  },
  accounts() { return this.get("/api/accounts"); },
  contacts(q) { return this.get("/api/contacts?q=" + encodeURIComponent(q)); },
  relatedContacts(addresses) {
    const p = new URLSearchParams();
    addresses.forEach((a) => p.append("address", a));
    return this.get("/api/contacts/related?" + p.toString());
  },

  // The stats modal draws every panel from this one payload. tz_offset is sent
  // because hour-of-day and weekday buckets are computed in the database, and
  // the server stores naive UTC — without it every "when do I get mail" panel
  // would be shifted by the reader's own offset.
  analytics(params) {
    return this.get("/api/analytics/overview?" + new URLSearchParams(params).toString());
  },

  // The Cleanup panel: groups of mail that are many copies of one thing, and
  // filing a whole group. The delete takes the group's *name* rather than the
  // ids on screen — the server resolves it again under the same protections it
  // listed it with, so a panel drawn before the last sync cannot talk it into
  // trashing something that has since been flagged. See app/routers/cleanup.py.
  cleanupClusters(params) {
    return this.get("/api/cleanup/clusters?" + new URLSearchParams(params).toString());
  },
  trashCluster(body) { return this.post("/api/cleanup/trash", body); },

  // The Recent actions panel: what the last few keypresses did to the mail, and
  // taking one back. Operations, not queue rows — one bulk delete is one entry.
  recentActions(limit) { return this.get(`/api/actions/recent?limit=${limit}`); },
  undoAction(opId) { return this.post(`/api/actions/${encodeURIComponent(opId)}/undo`); },

  requestSync() { return this.post("/api/sync/refresh"); },
  requestRecheck(email) { return this.post("/api/sync/recheck?email=" + encodeURIComponent(email)); },
  syncStatus() { return this.get("/api/sync/status"); },
  dismissDropped() { return this.post("/api/sync/actions/dismiss"); },
  createArchiveFolder(accountId) {
    return this.post(`/api/sync/actions/create-archive?account_id=${accountId}`);
  },

  // `also` (optional, here and on the verbs below) names the copies of the
  // same mail in the user's other accounts, which get the same change. The
  // reader shows such a pair as one message, so marking it read has to reach
  // both, or the unified inbox goes on calling it unread. See alsoParam.
  markSeen(id, seen, also) {
    return this.post(`/api/messages/${id}/mark?seen=${seen ? 1 : 0}${alsoParam(also, "&")}`);
  },
  flagMsg(id, flagged, also) {
    return this.post(`/api/messages/${id}/flag?flagged=${flagged ? 1 : 0}${alsoParam(also, "&")}`);
  },
  // The source folder is which copy of the message moves, and leaving it out is
  // how a caller says "the message, wherever it is filed". Both are needed: a
  // swipe on a list row means the copy in the folder that row was listed from,
  // while the trash icon on a message card means the mail — and on a label
  // server the same mail is also sitting in \All and under every label it
  // wears. See app/routers/actions.py::_message_move.
  //
  // The source only ever names a folder of the main message. Each copy in
  // `also` leaves every folder it is in for its own account's Trash or
  // Archive, because a folder belongs to one account and cannot name a place
  // in another.
  trashMsg(id, sourceMailboxId, also) {
    const src = sourceParam(sourceMailboxId, "?");
    return this.post(`/api/messages/${id}/trash${src}${alsoParam(also, src ? "&" : "?")}`);
  },
  archiveMsg(id, sourceMailboxId, also) {
    const src = sourceParam(sourceMailboxId, "?");
    return this.post(`/api/messages/${id}/archive${src}${alsoParam(also, src ? "&" : "?")}`);
  },
  moveMsg(id, mailboxId, sourceMailboxId) {
    return this.post(`/api/messages/${id}/move?mailbox_id=${mailboxId}${sourceParam(sourceMailboxId, "&")}`);
  },
  // Whole-conversation versions: the server works out which messages and which
  // folders, so nothing ingested since the reader opened is left behind.
  // `accountIds` is one account or several, like App.api.thread: a
  // conversation that reached two of your addresses is filed out of both in
  // one keypress, and undone as one.
  archiveThread(threadId, accountIds) {
    return this.post(`/api/messages/threads/${encodeURIComponent(threadId)}/archive?${accountParams(accountIds)}`);
  },
  trashThread(threadId, accountIds) {
    return this.post(`/api/messages/threads/${encodeURIComponent(threadId)}/trash?${accountParams(accountIds)}`);
  },
  // Bulk: `items` is the explicit selection, `trashAll` takes the list selector
  // itself and deletes a chunk of everything matching it — see app.bulk.js.
  bulkTrash(items) { return this.request("POST", "/api/messages/bulk/trash", { items }); },
  bulkTrashAll(selector) { return this.request("POST", "/api/messages/bulk/trash-all", selector); },
  // The same two tiers for filing rather than deleting: the ticked rows, or
  // everything the selector matches, a chunk per call. Both take one folder,
  // and the server refuses a selection that is not all in its account.
  bulkMove(items, targetMailboxId) {
    return this.request("POST", "/api/messages/bulk/move",
                        { items, target_mailbox_id: targetMailboxId });
  },
  bulkMoveAll(selector, targetMailboxId) {
    return this.request("POST", "/api/messages/bulk/move-all",
                        { ...selector, target_mailbox_id: targetMailboxId });
  },
  // The one call that destroys mail, and the only one that has to say so: it
  // deletes the Trash folder's contents from the server, a chunk per call.
  // `confirm` is the server's requirement, not a formality — see
  // app/routers/actions.py::bulk_empty_trash.
  emptyTrash(mailboxId) {
    return this.request("POST", "/api/messages/bulk/empty-trash",
                        { mailbox_id: mailboxId, confirm: true });
  },
  // Destroying imported mail outright: the ticked rows, or everything the
  // selector matches a chunk per call. Offered only for accounts nothing syncs,
  // where this app holds the only copy and "delete" can have no other meaning —
  // the server refuses either of these aimed anywhere else. `confirm` is its
  // requirement, like Empty Trash's. See app/routers/actions.py::bulk_purge.
  bulkPurge(items) {
    return this.request("POST", "/api/messages/bulk/purge", { items, confirm: true });
  },
  bulkPurgeAll(selector) {
    return this.request("POST", "/api/messages/bulk/purge-all",
                        { ...selector, confirm: true });
  },
  // "Remind me": the conversation is filed away now and comes back at `due`.
  // The instant is computed here rather than asked for by name because "next
  // Monday, nine o'clock" is a question about this browser's calendar and
  // timezone — the server has neither, and would get it wrong twice a year at
  // the daylight-saving boundary. toISOString() sends it as absolute UTC.
  //
  // `also` is one message from each other account the conversation reached,
  // so the copy at your second address goes away and comes back with this one.
  // It rides in the body here because this route already takes one. Left out
  // when there is nothing to name, which keeps a one-account reminder the
  // request it always was.
  remind(id, due, also) {
    const body = { due_at: due.toISOString() };
    if (also && also.length) body.also = also;
    return this.post(`/api/messages/${id}/remind`, body);
  },
  // restore=1 brings the mail back now, restore=0 leaves it filed and forgets
  // the reminder. Two different intentions, so never inferred from one button.
  unremind(id, restore, also) {
    return this.del(`/api/messages/${id}/remind?restore=${restore ? 1 : 0}${alsoParam(also, "&")}`);
  },
  reminders() { return this.get("/api/reminders"); },
  // Parked. `parked` false is the way back to the inbox. The conversation is
  // resolved by the server from the one message named, as "remind me" is. The
  // bulk pair takes the ticked rows or the list selector, like Delete does.
  // None of these reaches a mail server. See app/mailops.py, "parking".
  // `also` is one message per other account of the conversation, as on remind.
  park(id, parked, also) {
    return this.post(`/api/messages/${id}/park?parked=${parked ? 1 : 0}${alsoParam(also, "&")}`);
  },
  bulkPark(items, parked) {
    return this.request("POST", "/api/messages/bulk/park", { items, parked });
  },
  bulkParkAll(selector, parked) {
    return this.request("POST", "/api/messages/bulk/park-all", { ...selector, parked });
  },

  // The two AI features (app/routers/ai.py). Every one of these is proxied by
  // the server: the provider key is never sent to the page, so there is no
  // endpoint here that returns one and none of these calls carries one except
  // the two that are saving or probing a key the user just typed.
  aiConfig() { return this.get("/api/ai/config"); },
  saveAiConfig(cfg) { return this.put("/api/ai/config", cfg); },
  clearAiConfig() { return this.del("/api/ai/config"); },
  // POST, not GET: the key being tried is in the body, and a key in a query
  // string is a key in an access log.
  aiModels(probe) { return this.post("/api/ai/models", probe); },
  aiSearch(description) { return this.post("/api/ai/search", { description }); },
  aiThread(payload) { return this.post("/api/ai/thread", payload); },
  // "When should this come back?" — the reader's own clock goes with it, because
  // the answer is a moment on *this* calendar and the server has none. Same
  // reason App.api.remind sends an absolute instant rather than a preset name.
  aiRemindSuggest(messageId, now, timezone) {
    return this.post("/api/ai/remind-suggest", { message_id: messageId, now, timezone });
  },
  aiAttachment(payload) { return this.post("/api/ai/attachment", payload); },
  // The list rows on screen, top to bottom. The answer is an order to draw.
  // The list rows on screen, newest first. The answer is an order to draw,
  // and the server keeps it under listKey so it can be drawn again.
  aiSort(messageIds, listKey) {
    return this.post("/api/ai/sort", { message_ids: messageIds, list_key: listKey || "" });
  },
  aiSortSaved(listKey) {
    return this.get(`/api/ai/sort?list_key=${encodeURIComponent(listKey)}`);
  },

  taskConfig() { return this.get("/api/tasks/config"); },
  saveTaskConfig(url) { return this.request("PUT", "/api/tasks/config", { url }); },
  taskOptions() { return this.get("/api/tasks/options"); },
  createTask(payload) { return this.post("/api/tasks", payload); },

  // "Add to meercal" (app/routers/calendar.py), proxied like the task calls
  // above. meercal's password is kept on the server and only ever comes back
  // here as a mask, so every request that reaches meercal is the server's.
  // An empty url removes the integration, and a password equal to the mask
  // keeps the stored one.
  calendarConfig() { return this.get("/api/calendar/config"); },
  saveCalendarConfig(url, password) {
    return this.put("/api/calendar/config", { url, password });
  },
  // What meercal reads in the file, and the calendars it could go into. Asked
  // fresh each time the dialog opens, because both belong to meercal.
  calendarImportOptions(attachmentId) {
    return this.get(`/api/calendar/attachments/${encodeURIComponent(attachmentId)}`);
  },
  importCalendar(attachmentId, calendarId) {
    return this.post("/api/calendar/import",
                     { attachment_id: attachmentId, calendar_id: calendarId });
  },

  replyContext(id, mode) { return this.get(`/api/compose/reply-context/${id}?mode=${mode}`); },
  // Which of the user's own addresses they normally write to these people from.
  // Resolves to null when the mailbox has nothing to say about them.
  senderFor(addresses) {
    const p = new URLSearchParams();
    addresses.forEach((a) => p.append("address", a));
    return this.get("/api/compose/sender-for?" + p.toString());
  },
  sendMail(payload) { return this.post("/api/compose/send", payload); },
  // Drafts the composer keeps while they are written. Rows in meerail's own
  // database only: none of these touches the mail server's Drafts folder.
  drafts() { return this.get("/api/compose/drafts"); },
  createDraft(payload) { return this.post("/api/compose/drafts", payload); },
  updateDraft(id, payload) { return this.put(`/api/compose/drafts/${id}`, payload); },
  deleteDraft(id) { return this.del(`/api/compose/drafts/${id}`); },

  // The outbox: what has been written here and not yet handed to a mail server.
  // A queue of this app's own, not an IMAP folder, so it has endpoints of its
  // own rather than riding on /api/messages.
  outbox() { return this.get("/api/outbox"); },
  outboxMessage(id) { return this.get(`/api/outbox/${id}`); },
  outboxRetry(id) { return this.post(`/api/outbox/${id}/retry`); },
  outboxCancel(id) { return this.post(`/api/outbox/${id}/cancel`); },
  outboxDiscard(id) { return this.del(`/api/outbox/${id}`); },
  outboxSettings() { return this.get("/api/outbox/settings"); },
  saveOutboxSettings(seconds) {
    return this.put("/api/outbox/settings", { send_delay_seconds: seconds });
  },
  // Spelling and grammar (app/routers/grammar.py). The paragraphs of a draft go
  // to this server, which hands them to the LanguageTool it was configured
  // with and to nothing else; the browser never talks to the checker itself.
  grammarConfig() { return this.get("/api/grammar/config"); },
  saveGrammarConfig(cfg) { return this.put("/api/grammar/config", cfg); },
  grammarLanguages() { return this.get("/api/grammar/languages"); },
  // Aborted by the caller when a newer check replaces it mid-flight.
  grammarCheck(payload, signal) { return this.post("/api/grammar/check", payload, signal); },
  grammarIgnore(payload) { return this.post("/api/grammar/ignore", payload); },
  // Dictation (app/routers/dictation.py). A recorded piece goes to this server,
  // which hands it to the Whisper service it was configured with and to
  // nothing else. Multipart, through request() like an attachment upload, so
  // a session that expired mid-dictation raises the password prompt and the
  // piece is sent again after it. Aborted when the draft goes away.
  dictationConfig() { return this.get("/api/dictation/config"); },
  saveDictationConfig(cfg) { return this.put("/api/dictation/config", cfg); },
  dictationTranscribe(form, signal) { return this.request("POST", "/api/dictation/transcribe", form, signal); },
  deleteAttachment(id) { return this.del(`/api/compose/attachments/${encodeURIComponent(id)}`); },
  // Multipart, so it cannot go through request() — that one JSON-encodes the
  // body and sets a Content-Type, and a FormData upload needs the browser to
  // set its own boundary. Everything else about it is the same call, and the
  // part that matters is the 401: an upload is the slowest thing in the UI and
  // therefore the likeliest to outlive a session, and it used to be the one
  // request that answered that with a raw "401" in an alert instead of the
  // password prompt every other request raises.
  uploadAttachment(file) {
    const fd = new FormData();
    fd.append("file", file);
    return this.request("POST", "/api/compose/attachments", fd);
  },
};

// --- Feather-style inline icons (24x24 stroke) ---
const ICON_PATHS = {
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  sent: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
  drafts: '<path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/>',
  archive: '<polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  junk: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  all: '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  move: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="12 11 15 14 12 17"/><line x1="8" y1="14" x2="15" y2="14"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  paperclip: '<path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  reply: '<polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>',
  replyAll: '<polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/><path d="M22 18v-2a4 4 0 0 0-4-4H7"/>',
  forward: '<polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  markunread: '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  chevron: '<polyline points="6 9 12 15 18 9"/>',
  // A sheet with lines of text — the "show me the plain-text part" toggle.
  plaintext: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/>',
  // Angle brackets — "show me the raw message", the way every editor spells it.
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="11"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  minimize: '<line x1="5" y1="18" x2="19" y2="18"/>',
  // A round bomb with a lit fuse, on a draft that is about to be discarded. The
  // body is filled because an outline that small reads as a ring.
  bomb: '<circle cx="10" cy="14.5" r="7" fill="currentColor"/><path d="M15 9.5l1.7-1.7c1-1 .8-2.6 2-3.4"/><line x1="21.6" y1="2" x2="21.6" y2="2.01"/><line x1="22" y1="6.4" x2="22" y2="6.41"/>',
  activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  task: '<polyline points="9 11 12 14 21 5"/><path d="M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10"/>',
  warning: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  // Two stacked speech bubbles — a conversation with more than one message.
  thread: '<path d="M21 9a2 2 0 0 0-2-2H9a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h1v4l4-4h5a2 2 0 0 0 2-2z"/><path d="M17 4a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"/>',
  // Rising bars — the stats modal.
  stats: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
  // A clock — mail whose body is outside the content window.
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  // A wall calendar with its two rings. A mail that carries an event, and the
  // strip that hands it to meercal.
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  // A bell — "remind me", and the folder of mail waiting on one.
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  // A parking sign, the P in a rounded square. Parked, and the key that
  // puts mail there.
  parked: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M9.5 17V7h3.5a3 3 0 0 1 0 6H9.5"/>',
  // Tray with an arrow into it — save the attachment you are looking at.
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  // Arrow leaving a box — hand the attachment to the browser's own viewer.
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  // Asleep rather than broken — the background power-save bar.
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  // A little robot: the two places a language model is asked something. The eyes
  // are zero-length lines, which the round line-cap draws as dots — a circle
  // that small disappears at 15px.
  robot: '<rect x="4" y="9" width="16" height="11" rx="2"/><path d="M12 9V5.5"/><circle cx="12" cy="4" r="1.5"/><line x1="9" y1="14" x2="9" y2="14.01"/><line x1="15" y1="14" x2="15" y2="14.01"/><line x1="2" y1="13" x2="2" y2="16"/><line x1="22" y1="13" x2="22" y2="16"/>',
  // A tick in a speech bubble — "use this answer".
  check: '<polyline points="20 6 9 17 4 12"/>',
  // Three dots — the actions that did not fit on a toolbar. Drawn filled
  // (App.icon's third argument): as outlines at this size they read as rings.
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  // A broom: handle down from the top right into the head, with one bristle
  // line through it. The Cleanup panel. Drawn rather than borrowed because the
  // feather set has no icon for "sweep this away" — the nearest is a bin, and
  // this panel is emphatically not the bin.
  cleanup: '<line x1="20" y1="4" x2="13" y2="11"/><path d="M10 8 L16 14 L12.5 19.5 L4.5 11.5 Z"/><line x1="13" y1="11" x2="8.5" y2="15.5"/>',
  // Two sheets — copy the answer out.
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  // A microphone on its stand. Dictation in the composer.
  mic: '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>',
};

App.icon = function (name, size = 18, fill = false) {
  const p = ICON_PATHS[name] || ICON_PATHS.folder;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="${fill ? 'currentColor' : 'none'}" ` +
    `stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
};

App.roleIcon = function (role) {
  return { inbox: "inbox", sent: "sent", drafts: "drafts", archive: "archive",
    trash: "trash", junk: "junk", all: "all", flagged: "flag", parked: "parked" }[role] || "folder";
};

// Where a message is filed, as chips: an icon for the folder's role and the
// folder's own name. Drawn in a search result (the list cannot say where a
// result came from any other way) and beside the date in the reader, which is
// where Apple Mail puts it.
//
// The name comes from the server, which knows it straight away — a message
// filed into a folder made a minute ago must not go unnamed because the
// sidebar in this tab is a sync pass old. The sidebar's copy is consulted for
// the *path*, which only the tooltip needs: a leaf called "2024" says little
// on its own, and three of them say less.
//
// Past two folders the rest fold into a "+N": a message wearing half a dozen
// Proton labels would otherwise push the date off the row.
//
// \All is left out of that. Bridge and Gmail file *every* message there as well
// as wherever it really is, so a chip for it distinguishes nothing — it would
// simply say "All Mail" down the whole list. It is kept only when it is the one
// place a message is filed, which is the case where it is the answer: mail that
// has been taken out of every folder and is now only in the archive of
// everything.
//
// A parked inbox copy is drawn as Parked. The server still reports its role as
// inbox, because that is where the mail is filed and other things read the
// role. Only the chip says where the user put it. See folders_of in
// app/routers/messages.py.
App.folderChips = function (folders, accountId) {
  const all = folders || [];
  const filed = all.filter((f) => f.role !== "all");
  const list = filed.length ? filed : all;
  if (!list.length) return "";
  const boxes = (App.shell && App.shell.mailboxesFor(accountId)) || [];
  const path = (f) => {
    if (f.parked) return "Parked";
    const mb = boxes.find((b) => b.id === f.mailbox_id);
    return (mb && (mb.path || mb.display_name)) || f.name;
  };
  const chips = list.slice(0, 2).map((f) =>
    `<span class="folder-chip" title="In ${App.esc(path(f))}">` +
    `${App.icon(App.roleIcon(f.parked ? "parked" : f.role), 11)}` +
    `<span class="fc-name">${App.esc(f.parked ? "Parked" : f.name)}</span></span>`).join("");
  const rest = list.slice(2);
  return chips + (rest.length
    ? `<span class="folder-chip" title="Also in ${App.esc(rest.map(path).join(", "))}"
        >+${rest.length}</span>` : "");
};

// --- One row, several accounts ---
//
// The same mail often reaches a person at two addresses (a BCC to the second
// one, a list both are on), and meerail stores it once per account. In the
// lists that already mix accounts (All Inboxes, Parked, Reminders, Flagged)
// the server folds those copies into one row and lists them in `members`,
// one entry per account, the row's own account first. See
// app/routers/messages.py::list_messages.
//
// Search rows carry no `members`, and neither does a payload from a server
// older than this code. Those are one account's mail and nothing else, so the
// row stands in for its own single member. Everything that acts on a row goes
// through here instead of reading `members` itself, which is what makes that
// fallback hold everywhere.
App.members = function (r) {
  if (r && Array.isArray(r.members) && r.members.length) return r.members;
  return [{
    account_id: r.account_id, thread_id: r.thread_id == null ? null : r.thread_id,
    id: r.id, mailbox_id: r.mailbox_id == null ? null : r.mailbox_id,
    account_color: r.account_color,
  }];
};

// The accounts to open the row's conversation in, the row's own first. Only
// the members filed under the same thread id count: a Flagged row folds two
// deliveries of one mail even when the two accounts threaded it differently,
// and asking one account for a thread id it does not have finds nothing.
App.memberAccounts = function (r) {
  const out = [r.account_id];
  if (!r.thread_id) return out;
  for (const m of App.members(r)) {
    if (m.thread_id === r.thread_id && !out.includes(m.account_id)) out.push(m.account_id);
  }
  return out;
};

// What to call an account in a menu that offers more than one: the label the
// user gave it, else its address. The same rule the sidebar and the search
// scope menu follow.
App.accountName = function (accountId) {
  const acc = App.shell && App.shell.accounts().find((a) => a.id === accountId);
  return acc ? acc.label || acc.email : "";
};

// The rows of a move-to-folder menu, shared by the reader's menus and the
// bulk bar's so the same choice never looks like two different controls.
// `entries` is [{ mb, accountId }]. The path, not the leaf: a menu offering
// three folders called "2024" is not a choice anybody can make.
//
// `multi` is a menu that offers the folders of more than one account, which
// happens when the mail it moves is in two of them. Every account has an
// Inbox and an Archive, so each row then leads with the account it belongs
// to. Each row carries its account either way, because the account of the
// folder picked is what decides which copy moves.
App.moveMenuItems = function (entries, multi) {
  return entries.map(({ mb, accountId }) => {
    const path = mb.path || mb.display_name;
    const acct = multi ? App.accountName(accountId) : "";
    return `<button class="move-item" data-mailbox="${mb.id}" data-account="${accountId}"${
        acct ? ` title="${App.esc(`${path} in ${acct}`)}"` : ""}>
      <span class="mm-icon">${App.icon(App.roleIcon(mb.role), 15)}</span>
      ${acct ? `<span class="mm-acct">${App.esc(acct)}</span>` : ""}
      <span class="mm-name">${App.esc(path)}</span></button>`;
  }).join("");
};

// --- Utilities ---
App.esc = function (s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
};

// The API serves naive UTC timestamps, which JS would otherwise read as local
// time. Everything that parses one from the API goes through here.
App.utcDate = function (iso) {
  if (!iso) return null;
  const d = new Date(iso + (iso.endsWith("Z") ? "" : "Z"));
  return isNaN(d) ? null : d;
};

App.ageSeconds = function (iso) {
  const d = App.utcDate(iso);
  return d === null ? null : (Date.now() - d.getTime()) / 1000;
};

App.relTime = function (iso) {
  const d = App.utcDate(iso);
  if (d === null) return "never";
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return d.toLocaleDateString();
};

App.fmtDate = function (iso) {
  const d = App.utcDate(iso);
  if (d === null) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const days = (now - d) / 86400000;
  if (days < 7 && days >= 0) return d.toLocaleDateString([], { weekday: "short" });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString([], { month: "short", day: "numeric" });
  return d.toLocaleDateString([], { year: "2-digit", month: "numeric", day: "numeric" });
};

App.fmtDateFull = function (iso) {
  const d = App.utcDate(iso);
  return d === null ? "" : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};

App.initials = function (name, addr) {
  const s = (name || addr || "?").trim();
  const parts = s.split(/[\s@.]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (s[0] || "?").toUpperCase();
};

App.avatarColor = function (seed) {
  let h = 0;
  for (const c of String(seed || "")) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h}, 62%, 48%)`;
};

// Written for one attachment, but the statistics modal now feeds it a whole
// window's worth of mail, hence the GB step: without it a 4 GB year reads
// "4096.0 MB", which is a number nobody parses at a glance.
App.fmtSize = function (n) {
  if (!n) return "";
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
};
