/* meerail compose: new message / reply / reply-all / forward. */

App.compose = (function () {
  let accounts = [];
  let identities = [];     // flat [{account_id, address, label}] across all accounts
  let replyTo = null;      // in_reply_to message-id
  let references = [];
  let staged = [];         // [{id, filename, size}]
  let draftGeneration = 0; // which draft an upload belongs to; see stage()
  let generationSeq = 0;   // never reused: restoring puts an *old* generation back
  let body = null;         // markdown live-preview editor over #compose-body
  let prefilledFooter = ""; // footer put in the editor on open; alone it is not a draft
  let footerTail = "";     // text that opened *below* the footer (the quote), if any
  let archiveTicket = null; // the conversation this was opened off, for "Send & Archive"
  let fromPinned = false;  // From was decided (by the user, or by a reply) — stop guessing
  let fromDefault = 0;     // identity index the composer opened with
  let suggestSeq = 0;      // drops out-of-order sender-for replies
  let suggestKey = null;   // recipient set the last lookup was made for
  let suggestTimer = null;
  let relatedSeq = 0;      // same, for the co-recipient suggestions
  let relatedKey = null;
  let lastField = "#compose-to";  // recipient field a suggestion would be added to
  let suggestItems = [];   // the co-recipients currently offered, so a park can keep them
  let htmlMode = false;    // send a formatted copy alongside the plain text
  let forward = null;      // the HTML original this draft forwards; see "Forwarding as HTML"
  let previewSeq = 0;      // drops a preview that lands after its draft left the window
  let minimized = [];      // parked drafts, oldest first — see "Minimize" below
  let parked = false;      // the draft on screen came off the bar — see makeRoom()
  let draftKey = null;     // the on-screen draft's lasting identity; see "Drafts that outlive the page"
  let draftId = null;      // its row on the server, once a save has come back
  let draftRev = 0;        // that row's revision when this copy last matched it
  let savedSig = null;     // what the server last took for it (draftPayload, as JSON)
  let touched = false;     // written in, rather than only opened
  let sendingKey = null;   // the draft a send is under way for: nothing saves it meanwhile
  const $ = (s) => document.querySelector(s);
  const HTML_KEY = "meerail.compose.html";

  // --- The shortcut strip along the bottom of the window ------------------
  // The sidebar cheat sheet is behind the backdrop for as long as a draft is
  // up, and half of these keys are the composer's own and never appear in it
  // anyway — so the window says what it answers to itself. Order follows the
  // way a message is written: fill the headers, reach the offers, send it.
  //
  // `ck` marks the hints that only mean something while there are suggestions
  // on screen; setSuggestions dims those.
  const KEYS = [
    { show: "⇥", label: "Next field" },
    // Only from a header field — in the message itself ↵ is a new line, which
    // is why the hint says where it applies rather than just "Message".
    { show: "↵", label: "Header → message" },
    { show: "⌥/Alt ⇧ C/B", label: "Cc / Bcc" },
    { show: "⌥/Alt ⇧ S", label: "Suggested people", ck: "suggest" },
    { show: "←/→ ↵", label: "Walk / add a suggestion", ck: "suggest" },
    // Hidden by app.grammar.js on an install with no checker configured, and
    // dimmed while the draft has nothing flagged, the way the two above are.
    { show: "⌥/Alt ⇧ G", label: "Next spelling issue", ck: "grammar" },
    // Hidden by app.dictation.js unless dictation is set up and switched on.
    { show: "⌥/Alt ⇧ D", label: "Dictate", ck: "dictation" },
    { show: "⌘/Ctrl F", label: "Find in message" },
    { show: "⌘/Ctrl ↵", label: "Send" },
    // The plain-Send key: ⌘↵ presses whichever button is the primary one, and
    // behind a thread that is Send & Archive. This one only ever sends.
    { show: "⌥/Alt ↵", label: "Send without archiving" },
    { show: "⌥/Alt C", label: "Next parked draft" },
    { show: "Esc", label: "Minimize" },
  ];

  function renderKeys() {
    $("#compose-keys").innerHTML = KEYS.map((k) =>
      `<span class="ck-item"${k.ck ? ` data-ck="${k.ck}"` : ""}>
        <kbd>${App.esc(k.show)}</kbd>${App.esc(k.label)}</span>`).join("");
  }

  // One entry per sendable address: the account primary plus its extra
  // "send as" addresses (Proton aliases). Drives the From dropdown.
  //
  // The name shown is the one configured for that address in the agent config,
  // and so is exactly what the recipient will see on the From header — not the
  // account label, which names the account in the sidebar, is one per account
  // however many addresses it owns, and never goes out on a message.
  function buildIdentities() {
    identities = [];
    for (const a of accounts) {
      const addrs = [a.email, ...(a.send_addresses || []).filter((x) => x && x !== a.email)];
      const names = a.send_names || {};
      for (const address of addrs) {
        identities.push({ account_id: a.id, address, name: names[address.toLowerCase()] || "" });
      }
    }
  }

  function renderAttachments() {
    const host = $("#compose-attachments");
    host.innerHTML = staged.map((a, i) =>
      `<span class="compose-chip">${App.icon("paperclip", 13)}
        <span class="cc-name">${App.esc(a.filename)}</span>
        <span class="cc-size">${App.fmtSize(a.size)}</span>
        <button class="cc-remove" data-i="${i}" title="Remove">×</button></span>`).join("");
    host.querySelectorAll(".cc-remove").forEach((b) =>
      b.addEventListener("click", () => {
        const [removed] = staged.splice(Number(b.dataset.i), 1);
        renderAttachments();
        if (removed) App.api.deleteAttachment(removed.id).catch(() => {});
        edited();
      }));
  }

  function discardStaged() {
    draftGeneration = ++generationSeq;
    const abandoned = staged;
    staged = [];
    if (body) renderAttachments();
    for (const attachment of abandoned) {
      App.api.deleteAttachment(attachment.id).catch(() => {});
    }
  }

  // A draft can be minimized while its files are still going up, so an upload
  // is followed home by its generation rather than assumed to belong to
  // whatever the composer is showing when it finishes. Answers false when that
  // draft is gone for good, which is the signal to delete the upload again.
  function stage(generation, attachment) {
    if (generation === draftGeneration) {
      staged.push(attachment);
      renderAttachments();
      edited();
      return true;
    }
    const parked = minimized.find((d) => d.generation === generation);
    if (!parked) return false;
    parked.staged.push(attachment);
    renderBar();                 // the chip counts what it is carrying
    // A parked draft has no keystrokes coming to save it, so the file that
    // just landed in it is saved from here.
    saveDraft(parked.key);
    persistLocal();
    return true;
  }

  function draftAlive(generation) {
    return generation === draftGeneration || minimized.some((d) => d.generation === generation);
  }

  async function onFiles(files) {
    const status = $("#compose-status");
    const generation = draftGeneration;
    // The status line belongs to the window, so it is only written to while
    // this draft is the one in it.
    const onScreen = () => generation === draftGeneration;
    for (const file of files) {
      if (!draftAlive(generation)) break;
      if (onScreen()) status.textContent = `Uploading ${file.name}…`;
      try {
        const attachment = await App.api.uploadAttachment(file);
        if (!stage(generation, attachment)) {
          App.api.deleteAttachment(attachment.id).catch(() => {});
          break;
        }
        if (onScreen()) status.textContent = "";
      } catch (e) {
        if (onScreen()) status.textContent = e.message || "Upload failed";
      }
    }
    $("#compose-file").value = "";
  }

  // --- Drag & drop attachments -----------------------------------------
  // The backdrop covers the viewport while the composer is open, so a drop
  // anywhere in the window attaches. Dropped folders are skipped: they arrive
  // as unreadable zero-byte Files that the upload would choke on.
  let dragDepth = 0;   // dragenter/leave fire per element, so nesting needs a count

  function hasFiles(e) {
    return Array.from(e.dataTransfer?.types || []).includes("Files");
  }

  function showDropHint(on) {
    if (!on) dragDepth = 0;
    $("#compose-drop").hidden = !on;
  }

  function droppedFiles(dt) {
    const items = Array.from(dt.items || []);
    if (!items.length || !items[0].webkitGetAsEntry) return Array.from(dt.files);
    const out = [];
    items.forEach((item, i) => {
      const entry = item.webkitGetAsEntry();
      if (entry && !entry.isFile) return;       // directory — skip
      const file = item.getAsFile() || dt.files[i];
      if (file) out.push(file);
    });
    return out;
  }

  // Only a drop that carries files is ours. Text dropped into a field is the
  // browser's to insert, and the editor repaints it like anything typed (see
  // sync() in app.markdown.js). This handler used to cancel every drop on the
  // composer before it looked at what was dropped. So nothing dragged in as
  // text ever arrived, whether into the body, the subject or an address field.
  // It showed up as emojis dragged out of the macOS Character Viewer that
  // never landed, while pasting the same emoji worked (reported 2026-11-04).
  // Text that misses the fields is still cancelled. A link dropped there would
  // otherwise load in place of meerail, or in the desktop app open the system
  // browser.
  function onDrop(e) {
    showDropHint(false);
    if (!hasFiles(e)) {
      const field = e.target instanceof Element &&
        (e.target.isContentEditable || e.target.matches("input, textarea"));
      if (!field) e.preventDefault();
      return;
    }
    e.preventDefault();
    const files = droppedFiles(e.dataTransfer);
    if (files.length) onFiles(files);          // sets its own status as it uploads
    else if (e.dataTransfer.items?.length) $("#compose-status").textContent = "Folders can't be attached.";
  }

  function parseAddrs(v) {
    return (v || "").split(",").map((s) => s.trim()).filter(Boolean);
  }

  // Pick the identity index matching an account (and optionally a specific
  // address). Falls back to the account's first identity, then to 0.
  function findIdentity(accountId, address) {
    const lc = address ? address.toLowerCase() : null;
    let byAccount = -1;
    for (let i = 0; i < identities.length; i++) {
      const id = identities[i];
      if (accountId != null && id.account_id !== accountId) continue;
      if (byAccount < 0) byAccount = i;
      if (lc && id.address.toLowerCase() === lc) return i;
    }
    return byAccount >= 0 ? byAccount : 0;
  }

  function fillFrom(accountId, address) {
    const sel = $("#compose-from");
    sel.innerHTML = identities.map((id, i) =>
      `<option value="${i}">${id.name ? `${App.esc(id.name)} &lt;${App.esc(id.address)}&gt;`
                                      : App.esc(id.address)}</option>`).join("");
    sel.value = String(findIdentity(accountId, address));
    $("#compose-from-row").style.display = identities.length > 1 ? "" : "none";
  }

  // --- From follows the recipients ---------------------------------------
  // Someone with a work address and a private one writes to each set of people
  // from a settled one of them. As addresses are added the server is asked
  // which of the user's own it has seen them written to from, and the From
  // dropdown follows the answer — but only while it is still an open question:
  // a From the user picked by hand, or one a reply inherited from the message
  // being answered, is a decision already made and is never overruled.

  const ADDRESS_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

  // Only whole addresses are worth asking about; a half-typed one matches
  // nothing and would just churn requests letter by letter. Cc/Bcc are read
  // from the fields, which showExtra() empties when it folds them away — an
  // invisible recipient must not steer the From either.
  // The address a token names: itself, or the one inside it if the token was
  // pasted as "Name <addr>".
  function tokenAddress(token) {
    const angled = token.match(/<([^>]+)>/);
    return (angled ? angled[1] : token).trim();
  }

  // One recipients field, split into the addresses it names and the tokens that
  // are not addresses at all. Both halves matter at send time: `ok` is what goes
  // on the wire, and `bad` is why the send stops — see send().
  function fieldAddresses(sel) {
    const ok = [];
    const bad = [];
    for (const token of parseAddrs($(sel).value)) {
      const address = tokenAddress(token);
      if (ADDRESS_RE.test(address)) ok.push(address);
      else bad.push(token);
    }
    return { ok, bad };
  }

  function recipientAddresses() {
    const out = [];
    for (const sel of ["#compose-to", "#compose-cc", "#compose-bcc"]) {
      for (const address of fieldAddresses(sel).ok) {
        const lc = address.toLowerCase();
        if (!out.includes(lc)) out.push(lc);
      }
    }
    return out;
  }

  function setFromNote(text) {
    const note = $("#compose-from-note");
    note.textContent = text;
    note.hidden = !text;
  }

  async function suggestFrom() {
    if (fromPinned || identities.length < 2) return;
    const addresses = recipientAddresses();
    const key = addresses.join(",");
    if (key === suggestKey) return;      // the same people as last time — same answer
    suggestKey = key;

    const seq = ++suggestSeq;
    const generation = draftGeneration;
    let hit = null;
    if (addresses.length) {
      try { hit = await App.api.senderFor(addresses); } catch (_) { return; }
    }
    // A newer lookup, a hand-picked From, or a different draft won the race.
    if (seq !== suggestSeq || generation !== draftGeneration || fromPinned) return;

    // No history means no opinion: fall back to what the composer opened with,
    // so deleting the recipient that caused a switch also undoes the switch.
    $("#compose-from").value = String(hit ? findIdentity(hit.account_id, hit.address) : fromDefault);
    swapFooter(currentAccountId());       // a guessed From signs with its own footer too

    // The note says where this From came from, so it belongs on every one the
    // history chose — including a choice that happens to match the default,
    // and including a switch back off an earlier guess. Falling back to the
    // default is not a choice and says nothing.
    setFromNote(hit ? "you usually write to these people from here" : "");
  }

  // --- Who else usually goes on this mail --------------------------------
  // People are written to in groups, and the groups repeat. Once the composer
  // knows one member the server can name the others, from who has actually
  // been addressed alongside them before.
  //
  // Offered, never added. A wrong guess here would put a stranger on a mail
  // silently, so every suggestion costs a click and nothing happens until it
  // is made — and the row says nothing at all when the history has no opinion.

  function setSuggestions(items) {
    const host = $("#compose-suggest");
    suggestItems = items;
    $("#compose-suggest-row").hidden = !items.length;
    // The footer hints for reaching and picking an offer mean nothing while
    // there are none. Dimmed rather than dropped: the strip keeps its shape as
    // suggestions come and go with each recipient typed, and the key stays on
    // screen to be learned for the draft that does have people to offer.
    document.querySelectorAll('#compose-keys [data-ck="suggest"]').forEach((el) =>
      el.classList.toggle("off", !items.length));
    // tabindex="-1" on every chip: these are offers, and a row of them between
    // the recipients and the subject turned Tab from To into a walk past
    // everyone the history could think of before it reached the message. Tab
    // walks the fields; the chips are reached with ↓ from a recipient field
    // (see onHeaderKey) and stay clickable as they always were.
    host.innerHTML = items.map((c, i) =>
      `<button type="button" class="compose-suggest-btn" data-i="${i}" tabindex="-1"
               title="Add ${App.esc(c.address)}">
        <span class="cs-plus">+</span>
        <span class="cs-label">${App.esc(c.name || c.address)}</span>
      </button>`).join("");
    host.querySelectorAll(".compose-suggest-btn").forEach((b) =>
      b.addEventListener("click", () => addRecipient(items[Number(b.dataset.i)])));
  }

  // Whichever recipient field was last used, so adding to Cc keeps adding to
  // Cc — but never a row that has since been folded away, since that clears on
  // close and an address put there would vanish without ever being seen.
  function recipientInput() {
    let sel = lastField;
    if (sel !== "#compose-to" && $(`${sel}-row`).hidden) sel = "#compose-to";
    return $(sel);
  }

  function addRecipient(contact) {
    if (!contact) return;
    const input = recipientInput();
    const current = input.value.trim().replace(/,$/, "").trim();
    input.value = (current ? `${current}, ` : "") + contact.address + ", ";
    input.focus();
    // Scripted .value changes fire nothing, and this is a recipient arriving:
    // the From guess and the next round of suggestions both hang off it.
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // --- Reaching the offers from the keyboard ---------------------------
  // The chips are out of the tab ring, so there has to be a way in that is not
  // the mouse. ↓ from a recipient field is that way: the same key that walks
  // the autocomplete list under the field, one row further down. ←/→ walk the
  // chips, Enter adds the focused one (it is a button — that is free), and
  // Escape or ↑ hands the caret back to the field it would have been added to.
  // Tab from a chip carries on to Subject, since nothing in between is tabbable.

  function suggestButtons() {
    return Array.from($("#compose-suggest").querySelectorAll(".compose-suggest-btn"));
  }

  function enterSuggestions() {
    if ($("#compose-suggest-row").hidden) return false;
    const first = suggestButtons()[0];
    if (first) first.focus();
    return !!first;
  }

  // Alt+Shift+S, from app.keys.js. ↓ only reaches the chips from a recipient
  // field, and by the time the offers are worth taking the caret is usually
  // further down the draft — ↓ out of the subject would be a step backwards,
  // and out of the body it belongs to the text. So there is one key that gets
  // here from anywhere in the composer. Pressed again on a chip it hands the
  // caret back, the way Alt+Shift+C folds away the row it just opened: a
  // shortcut reached for by mistake leaves the draft as it found it.
  function focusSuggestions() {
    if (suggestButtons().includes(document.activeElement)) {
      recipientInput().focus();
      return;
    }
    // Nothing to offer, so nothing happens — and the footer says so before the
    // key is pressed by dimming the hint (see setSuggestions).
    enterSuggestions();
  }

  function onSuggestKey(e) {
    const btns = suggestButtons();
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    // Nothing pressed on a chip belongs to the shortcuts behind the composer.
    // Focus is on a button rather than in a field, which is app.keys.js's test
    // for "not typing" — left alone, ↓ scrolls the list under the window and a
    // bare letter archives the thread the draft is a reply to. Tab is the one
    // key let through, and only to leave: it carries on to Subject.
    if (e.key === "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
    e.stopPropagation();
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      btns[(i + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length].focus();
    } else if (e.key === "Enter" || e.key === " ") {
      // What a focused button answers to anyway — except that app.keys.js
      // takes Enter for "open what is selected" and cancels it before the
      // browser can turn it into a click. So the click is made here.
      e.preventDefault();
      btns[i].click();
    } else if (e.key === "ArrowUp" || e.key === "Escape") {
      // Escape in here means "none of these people", not "put the draft away".
      e.preventDefault();
      recipientInput().focus();
    } else if (e.key.length === 1) {
      // Somebody carried on typing an address instead of picking a name. Hand
      // the caret back without eating the character: focus moves during the
      // keydown, so what was typed lands in the field, which is where it was
      // going before the chips were in the way.
      recipientInput().focus();
    }
  }

  // Enter in a header field means "done addressing": it goes straight to the
  // message rather than one field on, which is the jump people ask for after
  // tabbing past everything between To and the body. Shift+Tab comes back.
  //
  // Neither key reaches here while the autocomplete list is open — Enter picks
  // the highlighted name and ↓ walks the list, and that handler took the key
  // first (it is attached first, and calls preventDefault when it acts).
  function onHeaderKey(e, offers) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === "Enter") { e.preventDefault(); body.focus(false); }
    else if (offers && e.key === "ArrowDown" && enterSuggestions()) e.preventDefault();
  }

  // --- Keeping Tab inside the window --------------------------------------
  // Tab off the last send button used to leave the composer altogether: the
  // focus went to whatever the browser found behind the backdrop, and from
  // where the writer sits that is focus disappearing — the draft is still the
  // only thing on screen and nothing in it is lit any more. So the ring closes
  // on itself, and it closes onto From rather than onto the first tabbable
  // thing in the window, which is the minimize button: From is the top of the
  // message, and one lap of the composer should be one lap of the mail. The
  // two window buttons keep their place ahead of it — one Shift+Tab back from
  // From — so discarding a draft stays something hands on the keyboard can do.
  //
  // Read off the DOM on every press rather than kept in a list: which rows are
  // open, which of the three send buttons are drawn, and how many attachments
  // have a remove button all change while the window is up.
  const TABBABLE = 'button, select, input, a[href], [contenteditable]:not([contenteditable="false"])';

  function tabRing() {
    return Array.from($("#compose-window").querySelectorAll(TABBABLE)).filter((el) =>
      // offsetParent is null for anything display:none — a folded-away Cc row,
      // the hidden file input, a send button that cannot act on this draft.
      // tabindex="-1" is the deliberate exclusions: the Cc/Bcc toggles and the
      // suggestion chips, which have their own keys.
      !el.disabled && el.getAttribute("tabindex") !== "-1" && el.offsetParent !== null);
  }

  function onTab(e) {
    if (e.key !== "Tab" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const ring = tabRing();
    const i = ring.indexOf(document.activeElement);
    // Not on the ring: a suggestion chip, which is off it on purpose and whose
    // Tab carries on to Subject by itself. Nothing to wrap.
    if (i < 0) return;
    if (!e.shiftKey && i === ring.length - 1) {
      e.preventDefault();
      $("#compose-from").focus();
    } else if (e.shiftKey && i === 0) {
      e.preventDefault();
      ring[ring.length - 1].focus();
    }
  }

  async function suggestRelated() {
    const addresses = recipientAddresses();
    const key = addresses.join(",");
    if (key === relatedKey) return;      // same people — same answer
    relatedKey = key;
    if (!addresses.length) return setSuggestions([]);

    const seq = ++relatedSeq;
    const generation = draftGeneration;
    let rows = [];
    try {
      rows = await App.api.relatedContacts(addresses);
    } catch (_) {
      relatedKey = null;                 // let the next keystroke try again
      return;
    }
    // A newer lookup or a different draft won the race.
    if (seq !== relatedSeq || generation !== draftGeneration) return;
    setSuggestions(rows);
  }

  function queueRecipientLookups() {
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(() => { suggestFrom(); suggestRelated(); }, 250);
  }

  // --- Window dragging -------------------------------------------------
  // The window starts centred by the backdrop's flexbox; the first drag pins
  // it to pixel coordinates and it stays where the user left it, as far as the
  // screen allows.

  // All of the window stays on screen. It used to be free to hang off any edge
  // as long as a strip of its header showed, and the send buttons are in the
  // bottom right corner. Once the browser moved from a big monitor to a laptop
  // screen, every reply after a drag opened with them out of sight. The CSS
  // caps the size below the viewport's, so there is always a spot where the
  // whole window fits.
  function placeAt(left, top) {
    const win = $("#compose-window");
    const maxLeft = Math.max(0, window.innerWidth - win.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - win.offsetHeight);
    win.style.left = `${Math.min(Math.max(left, 0), maxLeft)}px`;
    win.style.top = `${Math.min(Math.max(top, 0), maxTop)}px`;
  }

  // Puts a dragged window back inside the viewport, which may have shrunk
  // since it was placed. The browser may have moved from a monitor to the
  // laptop's own screen, or been made smaller while the window sat minimized.
  // Not while it is hidden, since a hidden window measures 0x0 and would be
  // placed for that. show() calls this as it opens instead.
  function refit() {
    const win = $("#compose-window");
    if (!win.classList.contains("dragging-placed") || $("#compose-modal").hidden) return;
    placeAt(parseFloat(win.style.left) || 0, parseFloat(win.style.top) || 0);
  }

  function startDrag(e) {
    if (e.button !== 0 || e.target.closest("button")) return;
    const win = $("#compose-window");
    const rect = win.getBoundingClientRect();
    if (!win.classList.contains("dragging-placed")) {
      // Freeze the current size so leaving the flex layout doesn't reflow it.
      win.style.width = `${rect.width}px`;
      win.style.height = `${rect.height}px`;
      win.classList.add("dragging-placed");
    }
    const dx = e.clientX - rect.left, dy = e.clientY - rect.top;

    const onMove = (ev) => placeAt(ev.clientX - dx, ev.clientY - dy);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    placeAt(rect.left, rect.top);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    e.preventDefault();
  }

  function show(title) {
    $("#compose-title").textContent = title;
    $("#compose-status").textContent = "";
    $("#compose-modal").hidden = false;
    refit();
    // Every way a draft reaches the window comes through here, with its text
    // already in the editor: a fresh one, one back off the bar, one restored
    // after a reload. The checker starts over for it, and so does dictation.
    if (App.grammar) App.grammar.onOpen();
    if (App.dictation) App.dictation.onOpen();
  }

  // Hiding the window does not move the caret out of it: the field keeps the
  // focus while invisible, and every keystroke after that — including the
  // shortcuts that would open the next message — disappears into it. So the
  // keyboard is handed back explicitly whenever the window goes away.
  function dropFocus() {
    const focused = document.activeElement;
    if (focused && $("#compose-modal").contains(focused)) focused.blur();
  }

  function close() {
    showDropHint(false);
    clearTimeout(suggestTimer);      // nothing to suggest to a discarded draft
    // For good, saved copies included. The × only gets here when there is
    // nothing to bring back (see discardWindow). After a send there is nothing
    // left to drop: send() already let go.
    dropDraft(draftKey, draftId);
    forgetOnScreen();
    discardStaged();
    setForward(null);
    dropFocus();
    parked = false;
    $("#compose-modal").hidden = true;
    if (App.grammar) App.grammar.onHide();
    if (App.dictation) App.dictation.onHide();
    if (App.composeFind) App.composeFind.onHide();
  }

  // --- Minimize ---------------------------------------------------------
  // There is one composer window but any number of drafts: minimizing lifts
  // the whole draft out of the window into a chip on the bar at the bottom,
  // which frees the window for the next message. Every field, attachment and
  // reply header travels with it, so bringing it back is the same draft and
  // not an approximation of it. Nothing but a × throws a draft away, and even
  // that takes a minute (see "The fuse" below).
  //
  // Because a draft can be parked rather than lost, opening a second message
  // over a first never has to ask permission — see makeRoom().

  // Everything openWith() sets, plus the bookkeeping that decides how the
  // draft behaves from here on. The From is kept as an address rather than a
  // dropdown index: accounts can be reconfigured while a draft sits parked,
  // and an index would then point at somebody else.
  function snapshot() {
    const from = identities[Number($("#compose-from").value)] || {};
    const def = identities[fromDefault] || {};
    const subject = $("#compose-subject").value;
    return {
      generation: draftGeneration,
      title: $("#compose-title").textContent,
      label: subject.trim() || $("#compose-title").textContent,
      to: $("#compose-to").value,
      cc: $("#compose-cc").value,
      bcc: $("#compose-bcc").value,
      ccShown: !$("#compose-cc-row").hidden,
      bccShown: !$("#compose-bcc-row").hidden,
      subject,
      bodyText: body.getText(),
      status: $("#compose-status").textContent,
      fromNote: $("#compose-from-note").textContent,
      from: { account_id: from.account_id, address: from.address },
      fromDefault: { account_id: def.account_id, address: def.address },
      staged, replyTo, references, archiveTicket, fromPinned, htmlMode, lastField,
      prefilledFooter, footerTail, suggestKey, relatedKey, forward,
      suggestions: suggestItems,
      key: draftKey, draftId, draftRev, savedSig, touched,
    };
  }

  // Put a snapshot back on screen. The staged attachments come back with their
  // original generation, so an upload that was still running when the draft was
  // parked lands in the composer it belongs to.
  function apply(s) {
    draftGeneration = s.generation;
    parked = true;                     // off the bar, and it belongs back on it
    staged = s.staged;
    replyTo = s.replyTo;
    references = s.references;
    archiveTicket = s.archiveTicket;
    fromPinned = s.fromPinned;
    prefilledFooter = s.prefilledFooter;
    footerTail = s.footerTail;
    lastField = s.lastField;
    suggestKey = s.suggestKey;
    relatedKey = s.relatedKey;
    draftKey = s.key;
    draftId = s.draftId;
    draftRev = s.draftRev;
    savedSig = s.savedSig;
    touched = s.touched;
    showSaved("");
    updateSendButtons();
    renderAttachments();
    fillFrom(s.from.account_id, s.from.address);
    fromDefault = findIdentity(s.fromDefault.account_id, s.fromDefault.address);
    showExtra("cc", s.ccShown);        // clears the field when off, so fill after
    showExtra("bcc", s.bccShown);
    $("#compose-to").value = s.to;
    $("#compose-cc").value = s.cc;
    $("#compose-bcc").value = s.bcc;
    $("#compose-subject").value = s.subject;
    setForward(s.forward);
    setHtmlMode(s.htmlMode);
    setSuggestions(s.suggestions);
    setFromNote(s.fromNote);
    body.setText(s.bodyText);
    show(s.title);                     // clears the status line, so say this after
    $("#compose-status").textContent = s.status;
    focusBody();
  }

  // Hand the window over to another draft. Whatever is in it is parked, unless
  // there is nothing in it worth parking — an untouched composer is not a draft
  // and would only leave an empty chip behind.
  //
  // A draft that came off the bar is parked again even when it is empty. The
  // user put it there, and only a × takes it off: judging it by its contents
  // meant that bringing up one blank draft after another threw each previous
  // one away, and the bar emptied as if those drafts had never been parked.
  function makeRoom() {
    if ($("#compose-modal").hidden) return;
    if (parked || hasDraft()) minimize(); else close();
  }

  function minimize() { park(false); }

  // `lit` is the × rather than the −: the same trip to the bar, with a fuse on
  // the end of it.
  function park(lit) {
    if ($("#compose-modal").hidden) return;
    showDropHint(false);
    clearTimeout(suggestTimer);        // the lookups resume when it comes back
    const s = snapshot();
    // Anything on the bar is a draft, however it got there: a reply parked
    // unread to make room for another one is kept across a reload like any
    // draft that was typed into. Except one on its way out: a reply that was
    // opened, read and closed is not saved anywhere just to be deleted again.
    if (!lit) s.touched = true;
    minimized.push(s);
    // Set or cleared, never left as it was. The fuses are shared between tabs,
    // and what was last done with a draft is what counts.
    if (lit) light(s.key); else defuse(s.key);
    // The parked snapshot owns the files now: bumping the generation both stops
    // the next draft's discardStaged() from deleting them and tells an upload
    // still in flight which draft it is landing in.
    staged = [];
    setForward(null);                  // and the original it forwards
    draftGeneration = ++generationSeq;
    parked = false;                    // the snapshot is the parked one now
    forgetOnScreen();
    dropFocus();
    $("#compose-modal").hidden = true;
    if (App.grammar) App.grammar.onHide();
    if (App.dictation) App.dictation.onHide();
    if (App.composeFind) App.composeFind.onHide();
    renderBar();
    // Saved now rather than after the usual pause: nothing more is going to be
    // typed into it to set that timer off again.
    saveDraft(s.key);
    persistLocal();
  }

  // Bring one back. Anything already in the window is parked first, so
  // restoring never costs another draft.
  function restore(draft) {
    if (!draft) return false;
    defuse(draft.key);                 // first, so that nothing below can lose it
    makeRoom();
    minimized = minimized.filter((d) => d !== draft);
    apply(draft);
    renderBar();
    return true;
  }

  // Walks the parked drafts one press at a time: the open one goes to the back
  // of the queue and the one that has waited longest comes up, so holding the
  // key visits every draft in turn and lands back where it started.
  //
  // Drafts with a fuse burning are left out of the walk, because bringing one
  // up saves it, and walking past must not. With nothing else on the bar the
  // key does bring back the one thrown away last: that is the × regretted with
  // the hands still on the keyboard.
  function cycle() {
    if (!minimized.length) return false;
    const fuses = readFuses();
    return restore(minimized.find((d) => !fuses[d.key])
      || minimized.reduce((a, b) => (fuses[b.key].at >= fuses[a.key].at ? b : a)));
  }

  function discard(draft) {
    minimized = minimized.filter((d) => d !== draft);
    dropDraft(draft.key, draft.draftId);
    for (const attachment of draft.staged) {
      App.api.deleteAttachment(attachment.id).catch(() => {});
    }
    renderBar();
  }

  function renderBar() {
    const bar = $("#compose-min-bar");
    const fuses = readFuses();
    bar.hidden = !minimized.length;
    bar.innerHTML = minimized.map((d, i) => {
      const n = d.staged.length;
      const lit = !!fuses[d.key];
      return `<div class="compose-min${lit ? " lit" : ""}" data-i="${i}">
        ${lit ? `<span class="cm-fuse"></span><span class="cm-bomb">${App.icon("bomb", 17)}</span>` : ""}
        <button class="compose-min-label" data-act="restore" data-i="${i}"
                title="${lit ? "Bring it back. It is discarded when the bar runs out"
                             : "Restore (Alt+C walks the minimized drafts)"}">
          ${App.esc(d.label)}${n ? ` <span class="cm-count">${App.icon("paperclip", 11)}${n}</span>` : ""}
        </button>
        <button class="icon-btn" data-act="discard" data-i="${i}"
                title="${lit ? "Discard now" : "Discard (you have a minute to bring it back)"}">${App.icon("close", 16)}</button>
      </div>`;
    }).join("");
    // The bar is redrawn whenever anything on it changes, and a fresh element
    // starts its animation over. Starting it in the past puts each fuse back to
    // where the clock says it is.
    bar.querySelectorAll(".compose-min.lit").forEach((el) => {
      const left = fuses[minimized[Number(el.dataset.i)].key].at - Date.now();
      const fuse = el.querySelector(".cm-fuse");
      fuse.style.animationDuration = `${FUSE_MS}ms`;
      fuse.style.animationDelay = `${Math.min(left, FUSE_MS) - FUSE_MS}ms`;
    });
    bar.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      const draft = minimized[Number(b.dataset.i)];
      if (!draft) return;
      if (b.dataset.act === "restore") return restore(draft);
      const fuse = readFuses()[draft.key];
      if (fuse) {
        // "Discard now" sits where the plain × just was, so the second half of
        // a double click lands on it. That must not skip the minute.
        if (fuse.at - Date.now() < FUSE_MS - DOUBLE_CLICK_MS) discard(draft);
        return;
      }
      light(draft.key);
      renderBar();
    }));
    clearTimeout(fuseTimer);
    const due = minimized.map((d) => fuses[d.key]).filter(Boolean).map((f) => f.at);
    if (due.length) fuseTimer = setTimeout(burnt, Math.max(0, Math.min(...due) - Date.now()));
  }

  // --- The fuse ------------------------------------------------------------
  // The × sits next to the minimize button and used to delete the draft on the
  // spot, so a slip of the mouse cost the whole message. Now it parks the draft
  // like − does, with a bomb on its chip and a bar that burns down for a
  // minute. Clicking the chip brings the message back, its own × discards it at
  // once, and left alone it is discarded when the bar runs out.
  //
  // The deadline is a time on the clock kept in localStorage, not a timer in
  // this page. A reload picks the countdown up where it was, and a draft whose
  // page was closed in the meantime is discarded the next time one opens here
  // instead of coming back for good. The other tabs of this browser show the
  // same fuse, and since every one of them looks here again before it deletes
  // anything, bringing the draft back in one tab saves it in all of them.
  //
  // Other browsers only see an ordinary draft until it goes. Their clocks may
  // be wrong, and a fuse read by a clock two minutes ahead is no fuse at all.

  const FUSE_MS = 60 * 1000;
  const DOUBLE_CLICK_MS = 600;
  const FUSE_KEY = "meerail.compose.fuses";    // draft key -> {at, tab}
  let fuseTimer = null;

  function readFuses() {
    try {
      const v = JSON.parse(localStorage.getItem(FUSE_KEY) || "{}");
      return v && typeof v === "object" ? v : {};
    } catch (_) { return {}; }
  }

  // A fuse that cannot be written is a draft that stays on the bar, which is
  // the right way round for this to fail.
  function writeFuses(fuses) {
    try {
      if (Object.keys(fuses).length) localStorage.setItem(FUSE_KEY, JSON.stringify(fuses));
      else localStorage.removeItem(FUSE_KEY);
    } catch (_) { /* private mode, or over quota */ }
  }

  function light(key) {
    writeFuses({ ...readFuses(), [key]: { at: Date.now() + FUSE_MS, tab: TAB } });
  }

  function defuse(key) {
    const fuses = readFuses();
    if (!(key in fuses)) return;
    delete fuses[key];
    writeFuses(fuses);
  }

  // Whatever has run out goes. Redrawing sets the timer for the next one, and
  // sets this one again if it went off a moment early.
  function burnt() {
    const fuses = readFuses();
    for (const d of minimized.slice()) {
      if (fuses[d.key] && fuses[d.key].at <= Date.now()) discard(d);
    }
    renderBar();
  }

  // The × of the window itself.
  function discardWindow() {
    if ($("#compose-modal").hidden) return;
    // Nothing written, so nothing to bring back. Or sent already, and only
    // still up because the archiving after it failed: a chip that could be
    // brought back is a mail that could be sent twice.
    if (gone.has(draftKey) || !(parked || hasDraft())) return close();
    // On its way out as this was pressed. That is a parked draft and not a
    // discarded one: the send takes the chip away itself, and if it fails the
    // message is still there.
    if (sendingKey && draftKey === sendingKey) return minimize();
    park(true);
  }

  function hasDraft() {
    return ["#compose-to", "#compose-cc", "#compose-bcc", "#compose-subject"]
      .some((s) => $(s).value.trim())
      || body.getText().replace(prefilledFooter, "").trim() !== ""
      || staged.length > 0
      || !!forward;              // a forward with no note yet is still a message
  }

  // --- Drafts that outlive the page ---------------------------------------
  // Drafts used to live in this page's memory and nowhere else, so a reload, a
  // crashed tab or a closed laptop lid lost whatever was being written. Every
  // draft that has been written in is now kept in two places:
  //
  //   * on the server, as an outbound row in state "draft" (see /api/compose/
  //     drafts in app/routers/compose.py). It is saved a moment after typing
  //     stops and straight away when the window is minimized, so every browser
  //     on this install has it, and the drafts come back onto the bar when a
  //     page loads. Only meerail's database: nothing is ever written to the
  //     mail server's own Drafts folder.
  //   * in this browser's localStorage, for as long as the server has not yet
  //     taken the latest edits. That covers the second between a keystroke and
  //     its save, and a server that cannot be reached at all. It is written
  //     synchronously as the page goes away, the one moment a save still on the
  //     wire would otherwise take the text with it.
  //
  // A draft is known by `key`, which it keeps for life, rather than by its
  // server id: the id arrives only with the first save's answer, and is lost
  // again if the row is sent or thrown away from another tab.
  //
  // Opening a composer is not writing one. A reply opened, read and closed
  // leaves nothing behind; `touched` is what makes the window a draft to keep.

  const SAVE_AFTER_MS = 1500;          // quiet after the last keystroke
  const LOCAL_AFTER_MS = 400;
  const RETRY_MS = 20000;              // a save the network ate
  const RECONCILE_AFTER_MS = 2000;     // another tab's saves arrive in bursts
  const LOCAL_KEY = "meerail.compose.drafts";
  const OPEN_KEY = "meerail.compose.open";     // sessionStorage: on screen as the page went
  const TAB_KEY = "meerail.compose.tab";
  // A local copy another tab wrote is left to that tab until it has not been
  // rewritten for this long. An open tab rewrites its copies on every retry,
  // and a background tab's timers still fire once a minute.
  const STALE_MS = 5 * 60 * 1000;

  let saveTimer = null;
  let localTimer = null;
  let retryTimer = null;
  let reconcileTimer = null;
  let loaded = false;                  // the drafts from before this page are on the bar
  const saving = new Map();            // key -> the save on the wire for it
  const again = new Set();             // keys edited while their save was out
  const gone = new Set();              // sent or thrown away here: never brought back

  function newKey() {
    if (window.crypto && crypto.randomUUID) {
      try { return crypto.randomUUID(); } catch (_) { /* not a secure context */ }
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  // Which tab wrote a local copy. sessionStorage, because it is the one store
  // that survives a reload and is not shared with the other tabs.
  const TAB = (() => {
    try {
      let id = sessionStorage.getItem(TAB_KEY);
      if (!id) { id = newKey(); sessionStorage.setItem(TAB_KEY, id); }
      return id;
    } catch (_) { return newKey(); }
  })();

  function showSaved(text) { $("#compose-saved").textContent = text; }

  // The window is being emptied: whatever draft it held is not the one on
  // screen any more, and its timer must not save the next one under its key.
  function forgetOnScreen() {
    clearTimeout(saveTimer);
    draftKey = null;
    draftId = null;
    draftRev = 0;
    savedSig = null;
    touched = false;
    showSaved("");
  }

  // Everything this tab holds as a draft, the one on screen first.
  function liveDrafts() {
    const out = minimized.slice();
    if (draftKey) out.unshift(snapshot());
    return out;
  }

  function idOf(key) {
    const s = key === draftKey ? { draftId } : minimized.find((d) => d.key === key);
    return (s && s.draftId) || null;
  }

  function draftFor(key) {
    if (!key) return null;
    if (key === draftKey) return snapshot();
    return minimized.find((d) => d.key === key) || null;
  }

  // Written back wherever that draft lives now: a save that went out from the
  // window can come back to a draft that has been parked in the meantime.
  function update(key, fields) {
    // A draft that changes key mid-send is still the one being sent.
    if ("key" in fields && key === sendingKey) sendingKey = fields.key;
    if (key && key === draftKey) {
      if ("key" in fields) draftKey = fields.key;
      if ("draftId" in fields) draftId = fields.draftId;
      if ("draftRev" in fields) draftRev = fields.draftRev;
      if ("savedSig" in fields) savedSig = fields.savedSig;
      return;
    }
    const held = minimized.find((d) => d.key === key);
    if (!held) return;
    const fuses = readFuses();
    if ("key" in fields && fuses[key]) {       // the fuse goes by the key too
      const { [key]: fuse, ...rest } = fuses;
      writeFuses({ ...rest, [fields.key]: fuse });
    }
    Object.assign(held, fields);
  }

  // What the server keeps. Recipients go as the tokens typed, unchecked: a
  // draft is allowed a half-written address. `state` is the composer's own and
  // the server stores it without reading it.
  function draftPayload(s) {
    return {
      account_id: s.from.account_id,
      from_address: s.from.address || null,
      to: parseAddrs(s.to),
      cc: parseAddrs(s.cc),
      bcc: parseAddrs(s.bcc),
      subject: s.subject,
      body_text: s.bodyText,
      in_reply_to: s.replyTo || null,
      references: s.references || [],
      attachments: s.staged.map((a) => ({
        id: a.id, filename: a.filename || "", size: a.size || 0, content_type: a.content_type || "",
      })),
      state: {
        key: s.key, title: s.title, ccShown: s.ccShown, bccShown: s.bccShown,
        htmlMode: s.htmlMode, fromPinned: s.fromPinned, fromDefault: s.fromDefault,
        archiveTicket: s.archiveTicket, prefilledFooter: s.prefilledFooter,
        footerTail: s.footerTail, lastField: s.lastField, forward: s.forward || null,
      },
    };
  }

  function signature(s) { return JSON.stringify(draftPayload(s)); }

  // hasDraft(), for a snapshot rather than for the window.
  function hasContent(s) {
    return [s.to, s.cc, s.bcc, s.subject].some((v) => (v || "").trim())
      || (s.bodyText || "").replace(s.prefilledFooter || "", "").trim() !== ""
      || s.staged.length > 0
      || !!s.forward;
  }

  function lostNote(n) {
    return n ? `${n} attachment${n === 1 ? "" : "s"} could not be restored: no longer stored.` : "";
  }

  // A server row as a parked draft, ready for apply().
  function fromServer(d) {
    const st = d.state || {};
    const missing = new Set(d.missing_attachments || []);
    const attachments = d.attachments || [];
    const lost = attachments.filter((a) => missing.has(a.id)).length;
    const title = st.title || "New Message";
    const to = (d.to || []).join(", ");
    const cc = (d.cc || []).join(", ");
    const bcc = (d.bcc || []).join(", ");
    const from = { account_id: d.account_id, address: d.from_address };
    const s = {
      generation: ++generationSeq,
      title,
      label: (d.subject || "").trim() || title,
      to, cc, bcc,
      // A row with a recipient in it is never folded away: showExtra() would
      // clear the field, and an address nobody can see must not be sent to.
      ccShown: !!st.ccShown || !!cc,
      bccShown: !!st.bccShown || !!bcc,
      subject: d.subject || "",
      bodyText: d.body_text || "",
      status: lostNote(lost),
      fromNote: "",
      from,
      fromDefault: st.fromDefault || from,
      staged: attachments.filter((a) => !missing.has(a.id)),
      replyTo: d.in_reply_to || null,
      references: d.references || [],
      archiveTicket: st.archiveTicket || null,
      fromPinned: st.fromPinned == null ? true : !!st.fromPinned,
      htmlMode: !!st.htmlMode,
      lastField: st.lastField || "#compose-to",
      prefilledFooter: st.prefilledFooter || "",
      footerTail: st.footerTail || "",
      forward: st.forward || null,
      suggestKey: null,
      relatedKey: null,
      suggestions: [],
      key: st.key || newKey(),
      draftId: d.id,
      draftRev: d.revision,
      touched: true,
      savedSig: null,
    };
    // With a file gone the row is out of date, and the next save says so.
    s.savedSig = lost ? null : signature(s);
    return s;
  }

  // --- the local copy ---

  function readLocal() {
    try {
      const v = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}");
      return v && typeof v === "object" ? v : {};
    } catch (_) { return {}; }
  }

  function writeLocal(entries) {
    try {
      if (Object.keys(entries).length) localStorage.setItem(LOCAL_KEY, JSON.stringify(entries));
      else localStorage.removeItem(LOCAL_KEY);
    } catch (_) { /* private mode, or over quota: the server copy is all there is */ }
  }

  // Rewrites this tab's entries: a copy for every draft with edits the server
  // has not acknowledged, none for the rest. Other tabs' entries are left be.
  function persistLocal() {
    clearTimeout(localTimer);
    const entries = readLocal();
    for (const s of liveDrafts()) {
      if (gone.has(s.key)) continue;
      if (!s.touched || signature(s) === s.savedSig) {
        delete entries[s.key];
      } else {
        const { generation, suggestions, ...portable } = s;
        entries[s.key] = { owner: TAB, at: Date.now(), draft: portable };
      }
    }
    for (const key of gone) delete entries[key];
    writeLocal(entries);
  }

  function forgetLocal(key) {
    const entries = readLocal();
    if (!(key in entries)) return;
    delete entries[key];
    writeLocal(entries);
  }

  // --- saving ---

  // Somebody typed. The server gets it once they pause; this browser gets it
  // sooner, since it costs nothing to ask and nothing to lose.
  function edited() {
    if (!draftKey) return;
    touched = true;
    const key = draftKey;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveDraft(key), SAVE_AFTER_MS);
    clearTimeout(localTimer);
    localTimer = setTimeout(persistLocal, LOCAL_AFTER_MS);
  }

  function retryLater() {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      for (const s of liveDrafts()) saveDraft(s.key);
      persistLocal();
    }, RETRY_MS);
  }

  // One save per draft on the wire at a time; an edit made while one is out is
  // picked up by another as soon as it lands. Nothing is sent when the server
  // already has exactly this.
  async function saveDraft(key) {
    if (!key || gone.has(key) || key === sendingKey) return;
    if (saving.has(key)) { again.add(key); return; }
    const s = draftFor(key);
    if (!s || !s.touched) return;
    const payload = draftPayload(s);
    if (payload.account_id == null) return;       // no account to keep it under
    const sig = JSON.stringify(payload);
    if (sig === s.savedSig) return;
    // Typed into and emptied again is not worth a row. One that already has a
    // row is saved empty all the same: only the × throws a draft away.
    if (!s.draftId && !hasContent(s)) return;

    let next = null;
    const run = (async () => {
      try {
        const res = s.draftId
          ? await App.api.updateDraft(s.draftId, { ...payload, base_revision: s.draftRev })
          : await App.api.createDraft(payload);
        if (gone.has(key)) {
          // Thrown away or sent while this was out. A row this save created is
          // one the × could not have known to delete.
          if (!s.draftId) App.api.deleteDraft(res.id).catch(() => {});
          return;
        }
        update(key, { draftId: res.id, draftRev: res.revision, savedSig: sig });
        const missing = new Set(res.missing_attachments || []);
        if (missing.size) dropMissing(key, missing);
        if (key === draftKey) showSaved("Draft saved");
        const now = draftFor(key);
        if (now && signature(now) === sig) forgetLocal(key);
      } catch (e) {
        if (e.status === 409) {
          // Another tab saved over this draft since this copy last matched it.
          // Neither version is thrown away: this one becomes a draft of its
          // own, under a key of its own so the two never get matched up again.
          next = newKey();
          forgetLocal(key);
          update(key, { key: next, draftId: null, draftRev: 0, savedSig: null });
        } else if (e.status === 404) {
          // Sent or thrown away somewhere else, and still being written here:
          // those are still somebody's words, so it is saved afresh.
          next = key;
          update(key, { draftId: null, draftRev: 0, savedSig: null });
        } else {
          persistLocal();
          if (key === draftKey) showSaved("Saved in this browser");
          // A refusal will say the same thing again until the draft changes;
          // anything else is the network, and worth another go by itself.
          if (!e.status || e.status >= 500) retryLater();
        }
      }
    })();
    saving.set(key, run);
    await run;
    saving.delete(key);
    if (again.delete(key) && !next) next = key;
    if (next) saveDraft(next);
  }

  // Staged files the server no longer has. They cannot be sent, so they come
  // off the draft, and the draft says why.
  function dropMissing(key, missing) {
    if (key === draftKey) {
      const before = staged.length;
      staged = staged.filter((a) => !missing.has(a.id));
      if (staged.length === before) return;
      renderAttachments();
      $("#compose-status").textContent = lostNote(before - staged.length);
      edited();
      return;
    }
    const held = minimized.find((d) => d.key === key);
    if (!held) return;
    const before = held.staged.length;
    held.staged = held.staged.filter((a) => !missing.has(a.id));
    if (held.staged.length === before) return;
    held.status = lostNote(before - held.staged.length);
    renderBar();
    saveDraft(key);
  }

  // A draft thrown away, or sent, here. Both of its saved copies go.
  function dropDraft(key, id) {
    if (!key) return;
    gone.add(key);
    if (key === draftKey) clearTimeout(saveTimer);
    // Its fuse is only put away once the row is gone. A laptop that wakes up to
    // a burnt fuse has no network yet, and a draft whose delete never arrived
    // is still due the next time a page opens, instead of being a draft again.
    if (id) App.api.deleteDraft(id).then(() => defuse(key)).catch(() => {});
    else defuse(key);
    persistLocal();
  }

  // --- loading, and keeping up with other tabs ---

  // The drafts from before this page: the server's, with this browser's
  // unacknowledged edits laid over them.
  async function loadDrafts() {
    let rows = null;
    try { rows = (await App.api.drafts()).drafts || []; } catch (_) { /* offline: local copies only */ }
    const found = (rows || []).map(fromServer);
    const now = Date.now();
    for (const [key, entry] of Object.entries(readLocal())) {
      if (!entry || !entry.draft || gone.has(key)) continue;
      // Another tab that is still open is still trying to save this one.
      if (entry.owner !== TAB && now - (entry.at || 0) < STALE_MS) continue;
      const s = { ...entry.draft, generation: ++generationSeq, suggestions: [],
                  staged: entry.draft.staged || [], references: entry.draft.references || [],
                  key, touched: true, savedSig: null };
      const at = found.findIndex((x) => x.key === key);
      if (at >= 0) {
        // The local copy is the newer one: the server's only ever lags it. It
        // takes that row over, including a row whose creating save was
        // answered after the page had gone, rather than starting a second.
        s.draftId = found[at].draftId;
        s.draftRev = found[at].draftRev;
        found[at] = s;
      } else if (rows && s.draftId) {
        // It had a row and the row is gone: sent or thrown away elsewhere since.
        forgetLocal(key);
      } else {
        found.push(s);
      }
    }
    loaded = true;
    for (const s of found) {
      if (!liveDrafts().some((x) => x.key === s.key)) minimized.push(s);
    }
    burnt();                             // what ran out while no page was open; draws the bar
    // Fuses of drafts that are nowhere any more, such as an unwritten reply
    // whose tab was closed inside the minute.
    for (const [key, fuse] of Object.entries(rows ? readFuses() : {})) {
      if (fuse.at <= now && !found.some((s) => s.key === key)) defuse(key);
    }
    // The draft that was on screen when this tab went away comes back up, so
    // a reload in the middle of a sentence lands back in that sentence.
    let open = null;
    try { open = sessionStorage.getItem(OPEN_KEY); sessionStorage.removeItem(OPEN_KEY); } catch (_) { /* none */ }
    const wasOpen = open && minimized.find((d) => d.key === open);
    if (wasOpen && $("#compose-modal").hidden) restore(wasOpen);
    for (const s of found) saveDraft(s.key);       // only the ones holding news go anywhere
    persistLocal();
  }

  // The drafts SSE event: some tab, maybe this one, saved or removed a draft.
  function onDraftEvent(ev) {
    if (!loaded || !ev || !ev.id) return;
    if (ev.change === "deleted") return lostElsewhere(ev.id);
    const s = liveDrafts().find((d) => d.draftId === ev.id);
    if (s && s.draftRev >= (ev.revision || 0)) return;   // this tab's own save, coming back
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(reconcile, RECONCILE_AFTER_MS);
  }

  // A draft this tab holds was sent or thrown away somewhere else.
  function lostElsewhere(id) {
    const s = liveDrafts().find((d) => d.draftId === id);
    if (!s || gone.has(s.key)) return;
    // On screen, or carrying edits that never reached the server: those are
    // words nobody has thrown away yet. It lets go of the row and, the next
    // time it is saved, becomes a draft again.
    if (s.key === draftKey || signature(s) !== s.savedSig) {
      update(s.key, { draftId: null, draftRev: 0, savedSig: null });
      if (s.key !== draftKey) saveDraft(s.key);
      return;
    }
    minimized = minimized.filter((d) => d.key !== s.key);
    gone.add(s.key);
    renderBar();
    persistLocal();
  }

  // Brings the bar in line with the server: new drafts from elsewhere are
  // added, parked copies another tab has moved on from are replaced, and ones
  // removed elsewhere go. A draft being written here is never replaced under
  // the writer; if both sides changed it, its next save keeps both (see 409).
  async function reconcile() {
    if (!loaded) return;
    const before = new Set(liveDrafts().map((d) => d.draftId).filter(Boolean));
    let rows;
    try { rows = (await App.api.drafts()).drafts || []; } catch (_) { return; }
    const onServer = new Set(rows.map((d) => d.id));
    for (const d of rows) {
      const key = d.state && d.state.key;
      if (key && gone.has(key)) continue;
      const s = liveDrafts().find((x) => (key && x.key === key) || x.draftId === d.id);
      if (!s) {
        minimized.push(fromServer(d));
        continue;
      }
      if (s.draftId !== d.id) {
        // This tab's own first save of it, answered on the stream before the
        // request came back.
        if (s.draftId == null) update(s.key, { draftId: d.id, draftRev: d.revision });
        continue;
      }
      if (d.revision <= s.draftRev) continue;
      if (s.key === draftKey || signature(s) !== s.savedSig) continue;
      const at = minimized.findIndex((x) => x.key === s.key);
      if (at < 0) continue;
      minimized[at] = fromServer(d);
      // Discarded here and written in somewhere else since, so somebody wants
      // it after all. Only where the fuse was lit: to the other tabs of this
      // browser, the save made by that very × looks just the same.
      const fuse = readFuses()[s.key];
      if (fuse && fuse.tab === TAB) defuse(s.key);
    }
    // Only rows known before the fetch: one created while it was out is not
    // missing, just newer than the answer.
    for (const id of before) if (!onServer.has(id)) lostElsewhere(id);
    renderBar();
  }

  // The account's footer is prefilled into the editor rather than stapled on at
  // send time, so it is visible and can be edited or deleted per message. It
  // goes above any quoted text, where a signature belongs, with the caret
  // landing on the blank line above it.
  function withFooter(text, accountId) {
    prefilledFooter = footerFor(accountId);
    footerTail = text || "";
    if (!prefilledFooter) return footerTail;
    return `\n\n${prefilledFooter}${footerTail}`;
  }

  function footerFor(accountId) {
    const acct = accounts.find((a) => a.id === accountId) || accounts[0];
    return ((acct && acct.footer) || "").replace(/\n+$/, "");
  }

  // The stretches of the draft this composer wrote rather than the user, as
  // [start, end) offsets into `text`: the footer it prefilled and the tail it
  // opened with (the quote under a reply, the original under a text forward).
  // The spelling checker leaves them alone. A forward's original is somebody
  // else's writing, and so is the attribution line above a quote, which is not
  // quoted itself and would otherwise be checked like the rest.
  //
  // Only while they are still as they were put there: once the user has edited
  // the footer or written into the quote, the text is theirs, and it is checked
  // like anything else they typed. Quoted lines are skipped either way, by the
  // checker itself (App.markdown.proseRanges).
  function notYours(text) {
    const out = [];
    if (prefilledFooter) {
      const at = text.indexOf(prefilledFooter);
      if (at >= 0) out.push([at, at + prefilledFooter.length]);
    }
    if (footerTail && text.endsWith(footerTail)) {
      out.push([text.length - footerTail.length, text.length]);
    }
    return out;
  }

  function currentAccountId() {
    const from = identities[Number($("#compose-from").value)] || identities[0];
    return from ? from.account_id : null;
  }

  // The footer signs the message with the address it goes out from, so changing
  // From has to change it too — otherwise a mail sent from the work account
  // arrives carrying the private one's signature.
  //
  // Only the footer this composer put there is swapped. Once the user has
  // edited or deleted it, the text is theirs and rewriting it would throw away
  // something they typed; in that case the From changes alone. The swap is one
  // undoable edit, so Ctrl-Z brings the old footer back.
  function swapFooter(accountId) {
    const next = footerFor(accountId);
    if (next === prefilledFooter) return;
    const text = body.getText();
    let out;
    if (prefilledFooter) {
      const at = text.indexOf(prefilledFooter);
      if (at < 0) return;                       // not ours any more — leave it be
      // An account with no footer at all: the blank line that held it goes too,
      // or the draft keeps a gap where a signature used to be.
      const before = next ? text.slice(0, at) : text.slice(0, at).replace(/\n{1,2}$/, "");
      out = before + next + text.slice(at + prefilledFooter.length);
    } else {
      // Nothing to replace: put the new footer where a prefilled one would have
      // gone — above the quote if the draft still opens onto one, else at the
      // end of what has been written.
      const at = footerTail && text.endsWith(footerTail) ? text.length - footerTail.length : text.length;
      out = `${text.slice(0, at).replace(/\n+$/, "")}\n\n${next}${text.slice(at)}`;
    }
    prefilledFooter = next;
    body.replaceText(out);
  }

  // --- "Send as HTML email" ---------------------------------------------
  // Off, the message is the text that is on screen and nothing else — the way
  // every mail this composer has ever sent went out. On, that text is rendered
  // and the message goes as HTML instead.
  //
  // Instead, not alongside: sending both as a multipart/alternative is the
  // textbook answer and was the first one tried, but the pair does not survive
  // delivery — see _build_mime in app/routers/compose.py. So this really is a
  // choice between two kinds of mail, and the price of the formatted one is
  // that a reader who cannot render HTML sees the markup.
  //
  // It is decided per message, because whether formatting is worth that is a
  // fact about the message: a table of figures wants it, a two-line reply to a
  // mailing list does not. The setting only chooses which way it starts.

  function htmlDefault() { return localStorage.getItem(HTML_KEY) === "1"; }

  function setHtmlDefault(on) { localStorage.setItem(HTML_KEY, on ? "1" : "0"); }

  function setHtmlMode(on) {
    htmlMode = !!on;
    const btn = $("#compose-html");
    btn.setAttribute("aria-pressed", String(htmlMode));
    btn.classList.toggle("on", htmlMode);
    // Forwarding HTML, the message is HTML either way (the original is), so the
    // button only decides what becomes of the note written above it.
    if (forward) {
      btn.title = htmlMode
        ? "On: your note's markdown is rendered; the forwarded original keeps its HTML"
        : "Off: your note goes exactly as written; the forwarded original keeps its HTML";
      return;
    }
    btn.title = htmlMode
      ? "On: the markdown is rendered and the message is sent as HTML"
      : "Off: the message goes out as plain text, exactly as it is written";
  }

  // --- Forwarding as HTML ------------------------------------------------
  // HTML mail is forwarded as HTML, pictures and all, rather than as text
  // quoted into the editor: the editor can only hold text, and the text of an
  // invitation or a newsletter is the least of it. So the editor holds the
  // note, the original is shown under it the way the reader shows it, and /send
  // builds the message out of the two (see "Forwarding as HTML" in
  // app/routers/compose.py). `forward` is what reply-context handed over: which
  // message, how many pictures go along, and the quoted text that a switch to a
  // plain-text forward puts into the editor instead.

  function forwardNote(f, remoteBlocked) {
    const n = f.images || 0;
    const lost = f.images_missing || 0;
    let note = "Forwarding the original as HTML";
    if (n) note += `, with its ${n} picture${n === 1 ? "" : "s"}`;
    note += ".";
    if (lost) note += ` ${lost} picture${lost === 1 ? " it shows is" : "s it shows are"} not stored here and cannot go along.`;
    // The preview blocks remote images the way the reader does; the message
    // itself carries the addresses, and the recipient's client decides.
    if (remoteBlocked) note += " Remote images are hidden here but stay in the message.";
    return note;
  }

  function setForward(f) {
    forward = f || null;
    const frame = $("#compose-forward-frame");
    const seq = ++previewSeq;
    $("#compose-forward-lock").hidden = true;   // a notice about the last original is not about this one
    $("#compose-forward").hidden = !forward;
    $("#compose-window").classList.toggle("has-forward", !!forward);
    setHtmlMode(htmlMode);            // its title says what becomes of the note
    if (!forward) {
      frame.removeAttribute("srcdoc");
      return;
    }
    const f0 = forward;
    $("#compose-forward-note").textContent = forwardNote(f0, 0);
    frame.srcdoc = App.reader.frameDoc("");
    // The same sanitized copy the reader draws, from the same gate: a message
    // deleted since the forward was opened has nothing to show, and cannot go
    // out as HTML either, which the note says rather than leaving a blank box.
    App.api.message(f0.message_id, false).then((m) => {
      if (seq !== previewSeq) return;
      frame.srcdoc = App.reader.frameDoc(m.body_html || "");
      $("#compose-forward-note").textContent = forwardNote(f0, m.remote_blocked);
    }).catch(() => {
      if (seq !== previewSeq) return;
      $("#compose-forward-note").textContent =
        "The original is no longer stored, so it cannot go as HTML. Forward it as plain text instead.";
    });
  }

  // Back to the way every forward used to go: the original quoted into the
  // editor below the footer, the pictures left behind. One way only, since the
  // quote is ordinary text from here and may be edited like the rest. The
  // footer logic is told the quote is now the tail it has to stay above.
  function forwardAsText() {
    if (!forward) return;
    const quote = `\n\n${forward.text}`;
    footerTail = quote;
    body.replaceText(body.getText().replace(/\n+$/, "") + quote);
    setForward(null);
    edited();
    body.focus(false);
  }

  // The preview is not a field and cannot become one: what goes out is the
  // stored original, which /send reads back out of the database, so nothing
  // typed over the preview could ever reach it. But someone who clicks into it
  // and starts typing means to edit it. They used to get the reader's single-key
  // shortcuts instead, and Backspace (the Mac's delete key) moved the very mail
  // being forwarded to Trash. The shortcuts are kept out by data-owns-keys (see
  // isTyping in app.keys.js); this is the other half, saying why the key did
  // nothing and offering the forward that can be edited.
  //
  // Only keys that write or delete count. Space and the arrows scroll the
  // preview as they would in the reader, Enter on a link follows it, and a key
  // with Ctrl, Cmd or Alt held is a shortcut (Ctrl+Enter and Alt+C among them,
  // which have to reach the composer). AltGr is not one of those: it is how @
  // and € are typed on many layouts, and Windows reports it as Ctrl+Alt.
  function wouldEdit(e) {
    if (e.key === "Backspace" || e.key === "Delete") return true;
    const altGr = !!(e.getModifierState && e.getModifierState("AltGraph"));
    if (!altGr && (e.ctrlKey || e.metaKey || e.altKey)) return false;
    if (e.key === "Enter") return !(e.target.closest && e.target.closest("a[href]"));
    return e.key !== " " && /^.$/u.test(e.key);
  }

  function onForwardKey(e) {
    if (!forward || e.defaultPrevented || !wouldEdit(e)) return;
    e.preventDefault();           // which is also what tells App.keys the key is spent
    showForwardLock();
  }

  // The notice takes the keyboard, so the rest of what was being typed lands
  // on the card, where it does nothing, rather than going on into the preview.
  // The card and not one of its buttons: someone still typing would press the
  // focused button with the next Space or Enter. Focused on "Keep HTML" that
  // closed the notice and put the rest of the sentence into the note; focused
  // on the switch it would throw the pictures away, one way. Tab reaches both.
  function showForwardLock() {
    $("#compose-forward-lock").hidden = false;
    $("#compose-forward-lock-card").focus();
  }

  // Closed with the caret in the note, since that is where writing works. Not
  // at its end, which is under the footer.
  function hideForwardLock() {
    $("#compose-forward-lock").hidden = true;
    body.focus(false);
  }

  // Cc/Bcc stay folded away until asked for. Hiding clears the field: a
  // recipient the user cannot see is one they cannot decide to remove, so an
  // invisible row must never carry an address into sendNow().
  function showExtra(which, on) {
    $(`#compose-${which}-row`).hidden = !on;
    $(`#compose-${which}-toggle`).setAttribute("aria-expanded", String(!!on));
    if (!on) $(`#compose-${which}`).value = "";
  }

  function toggleExtra(which) {
    const on = $(`#compose-${which}-row`).hidden;
    showExtra(which, on);
    if (on) $(`#compose-${which}`).focus();
  }

  // Alt+Shift+C / Alt+Shift+B, from app.keys.js. The buttons these stand in for
  // are out of the tab ring, so this is how the keyboard opens a Cc or Bcc row.
  // Pressed again on the row it just opened, with nothing typed in, it folds
  // that row away again — a mistyped shortcut leaves the composer as it found
  // it. A row with an address in it is never closed this way: closing clears
  // the field, and a shortcut must not throw a recipient away silently.
  function focusExtra(which) {
    const input = $(`#compose-${which}`);
    if (!$(`#compose-${which}-row`).hidden
        && document.activeElement === input && !input.value.trim()) {
      showExtra(which, false);
      $("#compose-to").focus();
      return;
    }
    showExtra(which, true);
    input.focus();
  }

  function openWith(ctx) {
    makeRoom();                 // park whatever was in the window first
    parked = false;             // a fresh draft, not one back off the bar
    discardStaged();
    forgetOnScreen();
    draftKey = newKey();        // not saved anywhere until it is written in
    replyTo = ctx.in_reply_to || null;
    references = ctx.references || [];
    archiveTicket = ctx.archiveTicket || null;
    updateSendButtons();
    // A forward opens with the original's attachments already staged (the
    // server copied them into the outbox). They are ordinary staged files from
    // here on: removable one by one, and thrown away with the draft.
    staged = ctx.attachments || [];
    renderAttachments();
    setForward(ctx.forward);
    fillFrom(ctx.account_id, ctx.from_address);
    // A reply's From is the alias the original was addressed to — a better
    // answer than any history could give, so it stands. A new message or a
    // forward starts with the question still open.
    fromDefault = Number($("#compose-from").value);
    fromPinned = !!ctx.in_reply_to;
    suggestKey = null;
    relatedKey = null;
    lastField = "#compose-to";
    setSuggestions([]);         // last draft's people are not this one's
    setFromNote("");
    $("#compose-to").value = (ctx.to || []).join(", ");
    // A reply that already carries Cc/Bcc opens with those rows visible —
    // prefilled recipients have to be seen before the message goes out.
    const cc = (ctx.cc || []).join(", ");
    const bcc = (ctx.bcc || []).join(", ");
    showExtra("cc", !!cc);
    showExtra("bcc", !!bcc);
    $("#compose-cc").value = cc;
    $("#compose-bcc").value = bcc;
    $("#compose-subject").value = ctx.subject || "";
    setHtmlMode(htmlDefault());       // per message, so every draft starts from the setting
    // The footer follows the From that is actually on screen, which is not
    // always ctx.account_id — fillFrom falls back when that account is gone.
    body.setText(withFooter(ctx.body_text, currentAccountId()));
    show(ctx.title || "New Message");     // clears the status line, so say this after
    // An attachment on a message whose content has been pruned is a filename
    // and nothing else — it cannot go along, and silence would read as if it had.
    if (ctx.attachments_missing) {
      const n = ctx.attachments_missing;
      $("#compose-status").textContent =
        `${n} attachment${n === 1 ? "" : "s"} could not be forwarded — no longer stored.`;
    }
    focusBody();
    suggestFrom();          // a forward can open already addressed
    suggestRelated();       // and a reply-all is a group with a known shape
  }

  // A reply is pre-addressed, so the caret belongs in the body; a blank
  // message starts in To. Replies open with a leading blank line above the
  // quote, so the caret goes to the top rather than the end.
  function focusBody() {
    if ($("#compose-to").value) body.focus(false); else $("#compose-to").focus();
  }

  // Always a blank message: a minimized draft is one the user put aside, not
  // the one they are asking for now. Alt+C is how those come back.
  function openNew() {
    openWith({ account_id: accounts[0] && accounts[0].id, title: "New Message" });
  }

  async function openReply(messageId, mode) {
    // The reader is what opened this, so the thread it is showing *now* is the
    // one to archive. Taken before the await rather than after: the reply
    // context is a round trip, and a keystroke landing while it loads can put
    // another conversation on screen.
    const ticket = App.reader && App.reader.archiveTicket();
    try {
      const ctx = await App.api.replyContext(messageId, mode);
      ctx.title = mode === "forward" ? "Forward" : (mode === "replyall" ? "Reply All" : "Reply");
      ctx.archiveTicket = ticket;
      openWith(ctx);
    } catch (e) { alert("Could not open composer: " + e.message); }
  }

  // A block of text somebody wants to send — App.ai's "put it in a reply" and
  // "put it in a new message". With a `messageId` it opens the reply it would
  // have opened anyway, quote, footer and addressing intact, and puts the text
  // at the top where a reply is written; without one it is a blank message with
  // the text in it.
  //
  // It stops at the draft. Nothing here sends, and nothing marks the text as
  // machine-written: it is in the composer, above the quote, waiting to be read
  // and edited like anything else typed into that box.
  async function openWithBody(text, { messageId = null } = {}) {
    if (messageId) await openReply(messageId, "reply");
    else openNew();
    const rest = body.getText();
    body.setText(rest ? `${text}\n\n${rest}` : text);
    body.focus(false);
    edited();                   // asked for, so as much a draft as anything typed
  }

  // --- Sending -----------------------------------------------------------
  // Three buttons share one path. `after` is the extra step the variants add
  // once the mail is away — archiving the thread, filing a ticket — and it is
  // deliberately *after* the send: a failure there is a failed follow-up, not a
  // failed send, and must never read as "the mail didn't go".

  const SEND_BUTTONS = ["#compose-send", "#compose-send-archive", "#compose-send-ticket"];

  // All of them, not just the one clicked — otherwise the other two stay live
  // during an in-flight send and a second click sends the mail twice.
  function busy(on) {
    for (const sel of SEND_BUTTONS) $(sel).disabled = on;
  }

  // What the window says once the server has the message. "Sent ✓" is a small
  // lie even without a delay — the agent has yet to relay it — but with one it
  // is the wrong lie: the mail is deliberately still here, catchable, and the
  // composer is the last place the author looks before they stop thinking about
  // it. So it says how long they have, and where.
  function word(res) {
    const at = res && res.send_at ? App.utcDate(res.send_at) : null;
    if (!at) return "Sent ✓";
    const s = Math.max(1, Math.round((at.getTime() - Date.now()) / 1000));
    const when = s < 90 ? `${s}s` : `${Math.round(s / 60)}m`;
    return `Sending in ${when} — in the Outbox until then`;
  }

  async function send(after) {
    const status = $("#compose-status");
    const to = fieldAddresses("#compose-to");
    const cc = fieldAddresses("#compose-cc");
    const bcc = fieldAddresses("#compose-bcc");
    // Checked here rather than left to the server, which answers a recipient it
    // cannot parse with a 422 naming a field index — and a single stray token
    // (a lone quote left behind while typing a name, a half-finished address)
    // fails the whole send with nothing on screen to say which one. The From
    // suggestion has always skipped these tokens silently; the send must not,
    // because a mistyped address is a recipient the author meant to have.
    const bad = [...to.bad, ...cc.bad, ...bcc.bad];
    if (bad.length) {
      status.textContent = `Not an email address: ${bad.join(", ")}`;
      return false;
    }
    // In any of the three fields: a mail to people who should not see each other
    // is Bcc alone, and has nobody to put in To.
    if (!to.ok.length && !cc.ok.length && !bcc.ok.length) {
      status.textContent = "Add at least one recipient.";
      return false;
    }
    status.textContent = "Sending…";
    let sentWord = "Sent ✓";
    busy(true);
    // No saves while this is out: the send takes the draft's row off the
    // drafts, and a save landing after it would find the row gone and put the
    // mail back as a draft.
    let key = draftKey;
    sendingKey = key;
    clearTimeout(saveTimer);
    try {
      const from = identities[Number($("#compose-from").value)] || identities[0] || {};
      // The editor only decorates; the markdown source the user typed is what
      // goes into body_text, and with the toggle off that is the whole message,
      // sent as text/plain exactly as it always has been. A draft with nothing
      // in it has nothing to render, so it stays plain either way.
      const text = body.getText();
      const mail = {
        account_id: from.account_id,
        from_address: from.address,
        to: to.ok, cc: cc.ok, bcc: bcc.ok,
        subject: $("#compose-subject").value,
        body_text: text,
        body_html: htmlMode && text.trim() ? App.markdown.toMail(text) : "",
        in_reply_to: replyTo, references,
        attachments: staged.map((a) => a.id),
        forward_of: forward ? forward.message_id : null,
      };
      // Read off the window before this waits, so what goes out is what was on
      // screen when Send was pressed. The wait is for a save already on the
      // wire, which may be the one that gives this draft its row.
      await saving.get(key);
      key = sendingKey || key;           // a save that forked the draft renamed it
      const res = await App.api.sendMail({ ...mail, draft_id: idOf(key) });
      // The server took the draft row away with the send. The local copy goes
      // too, and nothing is to bring either back.
      gone.add(key);
      sendingKey = null;
      forgetLocal(key);
      // The server baked these files into the queued MIME and removed them.
      // They are no longer part of a draft, even if a follow-up action fails.
      if (key === draftKey) {
        draftId = null;
        staged = [];
        renderAttachments();
      } else {
        // Parked while it was going out. The chip is a sent mail now, and
        // bringing it back would offer to send it again.
        minimized = minimized.filter((d) => d.key !== key);
        renderBar();
      }
      // The message is queued, not gone: the agent still has to relay it. The
      // sidebar's outbox count is the honest version of the "Sent ✓" below, so
      // read it back now rather than at the next poll.
      App.status.refresh();
      sentWord = word(res);
    } catch (e) {
      status.textContent = e.message || "Send failed";
      busy(false);
      sendingKey = null;
      // Still a draft, and one somebody tried to send: it is kept. One that was
      // parked meanwhile says why when it is opened, rather than "Sending…".
      if (key === draftKey) edited();
      else {
        const held = minimized.find((d) => d.key === key);
        if (held) held.status = e.message || "Send failed";
        saveDraft(key);
      }
      return false;
    }
    status.textContent = sentWord;
    if (after) {
      try {
        // Handed the word the send earned, so a follow-up's own line does not
        // quietly promote a delayed message back to "Sent ✓".
        await after(sentWord);
      } catch (e) {
        // The window stays open on purpose: the follow-up is the only thing
        // left to retry or do by hand, and closing would hide why.
        status.textContent = `${sentWord} — ${e.message || "the follow-up failed"}`;
        busy(false);
        return true;
      }
    }
    // Only if the sent draft is still the one on screen: a new draft opened in
    // the meantime would otherwise be closed, and its saved copy deleted.
    setTimeout(() => { if (draftKey === key) close(); }, 700);
    busy(false);
    return true;
  }

  function sendNow() { return send(null); }

  // Whatever the primary button currently is — Send & Archive when there is a
  // thread behind this, plain Send otherwise. Keeps the keyboard and the
  // buttons saying the same thing about what "the default" means.
  function sendDefault() { return archiveTicket ? sendAndArchive() : sendNow(); }

  function sendAndArchive() {
    return send(async (sent) => {
      $("#compose-status").textContent = "Archiving…";
      // The conversation this draft was opened off, not whatever the reader
      // has moved on to since — those are rarely the same by the time a reply
      // is sent, let alone one that sat minimized.
      await App.reader.archiveTicketed(archiveTicket);
      $("#compose-status").textContent = `${sent} · archived`;
    });
  }

  // The bucket and date are asked for before anything is sent, so backing out
  // of the dialog leaves the draft exactly as it was.
  async function sendAndTicket() {
    if (!ticketable()) return false;
    const choice = await App.tasks.promptTicket();
    if (!choice) return false;
    const title = $("#compose-subject").value.trim();
    const text = body.getText();
    return send(async (sent) => {
      $("#compose-status").textContent = "Creating task…";
      const res = await App.api.createTask({
        title, text,
        bucket_id: choice.bucket_id,
        status: "open",                  // Meerato's Backlog
        schedule_date: choice.date,      // …until it moves itself to Now
      });
      $("#compose-status").textContent = `${sent} · ${res.title} filed`;
    });
  }

  function ticketable() { return !!(App.tasks && App.tasks.enabled()); }

  // A button that cannot act is not shown at all: archiving needs the
  // conversation this is a reply to, ticketing needs a Meerato URL. The default
  // styling follows — Send & Archive carries it when it is there, plain Send
  // when it is not, so whatever is on screen has exactly one obvious default.
  // Both conditions can change while the composer sits minimized, so all three
  // buttons are decided on each open.
  function updateSendButtons() {
    const archive = $("#compose-send-archive");
    const plain = $("#compose-send");
    const archivable = !!archiveTicket;
    archive.hidden = !archivable;
    archive.classList.toggle("btn-primary", archivable);
    archive.classList.toggle("btn-secondary", !archivable);
    plain.classList.toggle("btn-primary", !archivable);
    plain.classList.toggle("btn-secondary", archivable);
    $("#compose-send-ticket").hidden = !ticketable();
  }

  async function init() {
    body = App.markdown.editor($("#compose-body"));
    renderKeys();
    $("#compose-close").innerHTML = App.icon("close", 18);
    $("#compose-minimize").innerHTML = App.icon("minimize", 18);
    $("#compose-attach").innerHTML = App.icon("paperclip", 18);
    $("#compose-close").addEventListener("click", discardWindow);
    $("#compose-minimize").addEventListener("click", minimize);
    $("#compose-send").addEventListener("click", sendNow);
    $("#compose-send-archive").addEventListener("click", sendAndArchive);
    $("#compose-send-ticket").addEventListener("click", sendAndTicket);
    $("#compose-attach").addEventListener("click", () => $("#compose-file").click());
    $("#compose-html").addEventListener("click", () => { setHtmlMode(!htmlMode); edited(); });
    $("#compose-forward-plain").addEventListener("click", forwardAsText);
    // A click into the preview hands it the keyboard, and Esc or Alt+C would
    // stop reaching the composer. Handed back out the way the reader does it,
    // which the sandbox allows because it allows same-origin. onForwardKey goes
    // first so that a key which would have edited the original is answered with
    // the notice, and App.keys sees it already spent.
    $("#compose-forward-frame").addEventListener("load", (e) => {
      try {
        const doc = e.target.contentDocument;
        doc.addEventListener("keydown", onForwardKey);
        doc.addEventListener("paste", (ev) => {
          if (!forward) return;
          ev.preventDefault();
          showForwardLock();
        });
        if (App.keys) {
          doc.addEventListener("keydown", App.keys.handle);
          // Safari calls none of these, so there the box around the preview
          // takes the keyboard instead (see "Mail frames in Safari" in
          // app.keys.js). The box and not the page, because data-owns-keys on
          // it is what keeps a Backspace from reaching the open conversation.
          App.keys.watchFrame(e.target, () => { $("#compose-forward").focus(); });
        }
      } catch (_) { /* not ours to reach into: nothing to hand back */ }
    });
    // Only for the box itself. A key on the notice or on a button in the box
    // is meant for that.
    $("#compose-forward").addEventListener("keydown", (e) => {
      if (e.target === e.currentTarget) onForwardKey(e);
    });
    $("#compose-forward-keep").addEventListener("click", hideForwardLock);
    $("#compose-forward-lock-plain").addEventListener("click", forwardAsText);
    // Escape takes the notice down before it minimizes the composer, and a
    // click on the dimmed preview around the card counts as "Keep HTML", the
    // way a click beside any of the page's modals closes it.
    $("#compose-forward-lock").addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      hideForwardLock();
    });
    $("#compose-forward-lock").addEventListener("click", (e) => {
      if (e.target.id === "compose-forward-lock") hideForwardLock();
    });
    setHtmlMode(htmlDefault());
    $("#compose-cc-toggle").addEventListener("click", () => toggleExtra("cc"));
    $("#compose-bcc-toggle").addEventListener("click", () => toggleExtra("bcc"));
    $("#compose-file").addEventListener("change", (e) => onFiles(e.target.files));
    ["#compose-to", "#compose-cc", "#compose-bcc"].forEach((s) => {
      // Attached first so it gets first refusal on ↵ and ↓: with names on
      // screen those keys belong to the list, and onHeaderKey stands down.
      App.autocomplete.attach($(s));
      $(s).addEventListener("input", queueRecipientLookups);
      $(s).addEventListener("focus", () => { lastField = s; });
      $(s).addEventListener("keydown", (e) => onHeaderKey(e, true));
    });
    // No ↓ from the subject: the offers are the row above it, and a key that
    // means "further down the window" must not send the caret backwards.
    $("#compose-subject").addEventListener("keydown", (e) => onHeaderKey(e, false));
    $("#compose-suggest").addEventListener("keydown", onSuggestKey);
    // Hiding a Cc/Bcc row clears it, which changes who the message is going to.
    ["#compose-cc-toggle", "#compose-bcc-toggle"].forEach((s) =>
      $(s).addEventListener("click", queueRecipientLookups));
    $("#compose-from").addEventListener("change", () => {
      fromPinned = true;                  // an explicit choice ends the guessing
      setFromNote("");
      swapFooter(currentAccountId());
    });
    // Deliberately no backdrop click handler: clicking outside the window
    // leaves the composer exactly as it is. Minimizing is the − button's job.
    $("#compose-head").addEventListener("pointerdown", startDrag);
    // On the window, not the fields: the last stop on the ring is a send
    // button, and the first is the minimize button in the header.
    $("#compose-window").addEventListener("keydown", onTab);
    // What counts as writing in the draft, for saving it. `input` alone misses
    // most of the body: the editor takes Enter, paste and undo for itself and
    // rebuilds the text by hand, which fires nothing. A key that can change a
    // field catches those; saveDraft() sends nothing when nothing changed.
    // Plain typing is not listed: it fires `input`. Neither are arrows and Tab,
    // or reading a reply through would save it.
    const win = $("#compose-window");
    ["input", "change", "cut", "paste", "drop"].forEach((t) => win.addEventListener(t, edited));
    win.addEventListener("keyup", (e) => {
      if (!e.target.matches("input, [contenteditable]")) return;
      if (e.key === "Enter" || ((e.ctrlKey || e.metaKey) && /^[zyxv]$/i.test(e.key))) edited();
    });
    // Lit or put out in another tab of this browser.
    window.addEventListener("storage", (e) => {
      if (e.key === FUSE_KEY) renderBar();
    });
    // Power save freezes every animation but not the clock, so the fuses are
    // drawn again at their real length on the way back.
    App.power.whenResumed(renderBar);
    // The page going away is the last chance to keep what the server has not
    // got yet, and localStorage is written synchronously, so this one lands.
    window.addEventListener("pagehide", () => {
      persistLocal();
      try {
        sessionStorage.setItem(OPEN_KEY, draftKey && touched ? draftKey : "");
      } catch (_) { /* nothing to reopen, then */ }
    });
    // A tab put in the background may never come back to the foreground, so
    // its drafts go to the server now rather than when a timer next fires.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      for (const s of liveDrafts()) saveDraft(s.key);
      persistLocal();
    });

    const modal = $("#compose-modal");
    modal.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (++dragDepth === 1) showDropHint(true);
    });
    modal.addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();                       // required, or the drop never fires
      e.dataTransfer.dropEffect = "copy";
    });
    modal.addEventListener("dragleave", (e) => {
      if (hasFiles(e) && --dragDepth <= 0) showDropHint(false);
    });
    modal.addEventListener("drop", onDrop);
    // Without this the browser navigates away when a file misses the composer.
    document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
    document.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      showDropHint(false);
    });
    // A shrinking viewport must not strand the window off-screen.
    window.addEventListener("resize", refit);
    try { accounts = await App.api.accounts(); } catch (_) { accounts = []; }
    buildIdentities();
    // After the accounts: a restored draft's From is picked out of them.
    loadDrafts();
  }

  return {
    init, openNew, openReply, openWithBody, close, sendNow, sendDefault, sendAndArchive,
    sendAndTicket,
    minimize, cycle, focusExtra, focusSuggestions,
    onDraftEvent, syncDrafts: reconcile,   // the SSE stream in app.shell.js
    htmlDefault, setHtmlDefault,     // the settings modal owns the checkbox, not the state
    isOpen: () => !$("#compose-modal").hidden,
    // For app.grammar.js: the body's editor, and what in it is not the user's.
    editor: () => body,
    notYours,
    refreshAccounts: async () => {
      try { accounts = await App.api.accounts(); } catch (_) { accounts = []; }
      buildIdentities();
    },
  };
})();
