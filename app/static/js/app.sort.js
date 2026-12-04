/* meerail list order: the dropdown over the message list, and Sort with AI.

   Four orders come from the server (GET /api/messages?sort=), because the list
   is paged and an order of the rows already loaded would be an order of the
   newest hundred only:
     newest   newest first, the default
     oldest   oldest first, the mail that has waited longest on top
     unread   unread conversations first, newest first within each half
     sender   by sender name, A to Z, newest first within a sender

   The fifth is the AI order. It is computed once, when asked for, by POST
   /api/ai/sort, and kept on the server per list. Picking it again, coming back
   from a search, switching folders or reloading draws the kept order and costs
   nothing. Only "Sort again" asks the model again. The rows themselves are
   fetched newest first and App.list puts them in the kept order.

   The order is remembered per list in localStorage, like other view settings.
   The AI order itself is on the server, so a second device shows the same one. */

App.sort = (function () {
  const $ = (s) => document.querySelector(s);
  const MODE_PREFIX = "meerail.sort.";
  // The server's ceiling (app/triage.py MAX_ITEMS). A longer list sends its
  // newest rows and keeps the rest below, and the bar says so.
  const SORT_MAX = 200;

  const MODES = [
    ["newest", "Newest first"],
    ["oldest", "Oldest first"],
    ["unread", "Unread first"],
    ["sender", "By sender"],
    ["ai", "AI sort"],
  ];

  let key = null;          // the list on screen, see listKey()
  let role = "";           // its folder role, which decides whether AI is offered
  const saved = new Map(); // list key -> kept AI order, or null when there is none
  let sorting = null;      // the list key a model request is running for
  let error = "";          // the last failed request, shown in the bar

  // How a list is named, here and on the server. A folder by its id, a list
  // that spans accounts by its scope. The two sidebar rows for one folder (in
  // Favorites and in its account) are the same list.
  function listKey(params) {
    if (!params) return null;
    if (params.mailbox_id != null) return "mb:" + params.mailbox_id;
    if (params.scope) return "scope:" + params.scope;
    return null;
  }

  function aiOffered() {
    return !!(App.ai && App.ai.enabled()) && role !== "trash";
  }

  function stored(k) {
    const m = k ? localStorage.getItem(MODE_PREFIX + k) : null;
    return MODES.some(([id]) => id === m) ? m : "newest";
  }

  // The order actually in force. A list left in the AI order falls back to
  // newest while no model is configured, and comes back to it when one is.
  function mode() {
    const m = stored(key);
    return m === "ai" && !aiOffered() ? "newest" : m;
  }

  function init() {
    $("#list-sort").addEventListener("change", (e) => choose(e.target.value));
    $("#ai-sort-again").addEventListener("click", () => sortWithAi());
  }

  // Called by App.shell.loadList before it fetches, for every load of a
  // folder list. Says how to ask the server, and hands App.list the kept AI
  // order (or takes it away) before the rows are drawn. `fresh` is a folder
  // being opened, which reads the kept order again in case another device
  // has sorted this list since.
  async function prepare(params, sel, fresh) {
    key = listKey(params);
    role = (sel && sel.role) || "";
    paint();
    const plan = { sort: mode() === "ai" ? "newest" : mode(), rows: 0 };
    if (mode() !== "ai") {
      App.list.clearRanking(false);
      paintBar();
      return plan;
    }
    const k = key;
    if (fresh || !saved.has(k)) {
      try {
        const out = await App.api.aiSortSaved(k);
        saved.set(k, out.saved || null);
      } catch (_) {
        // Drawn by date for now. Not worth a message, the next load asks again.
        if (!saved.has(k)) return plan;
      }
    }
    // Another list was opened while this one was asking. That load has done
    // its own preparing, and this one's rows will be thrown away.
    if (k !== key) return plan;
    const s = saved.get(k);
    if (s) {
      App.list.setRanking(s, false);
      // Load at least as many rows as were sorted. The older ones of those
      // are often the ones on top, and a list that loaded only its first page
      // would leave them out.
      plan.rows = s.sent || 0;
    } else {
      App.list.clearRanking(false);
    }
    paintBar();
    return plan;
  }

  async function choose(m) {
    if (!key) return;
    localStorage.setItem(MODE_PREFIX + key, m);
    error = "";
    await App.shell.reloadList();
    // Picking the AI order for a list that has never had one is the request
    // to make one. The reload above asked the server whether there is a kept
    // order. Only a clear "none" starts the model, never a failed question.
    if (m === "ai" && key && saved.has(key) && !saved.get(key)) sortWithAi();
  }

  // The select over the list. Hidden over a search and the Outbox, where the
  // rows are not a folder's.
  function paint(visible) {
    const sel = $("#list-sort");
    if (visible !== undefined) sel.hidden = !visible;
    const offered = MODES.filter(([id]) => id !== "ai" || aiOffered());
    sel.innerHTML = offered.map(([id, label]) =>
      `<option value="${id}">${App.esc(label)}</option>`).join("");
    sel.value = mode();
    sel.disabled = sorting !== null && sorting === key;
    if (visible === false) $("#ai-sort-bar").hidden = true;
    else paintBar();
  }

  function ago(iso) {
    const d = iso ? App.utcDate(iso) : null;
    if (!d) return "";
    const min = Math.round((Date.now() - d.getTime()) / 60000);
    if (min < 2) return "just now";
    if (min < 60) return `${min} minutes ago`;
    const h = Math.round(min / 60);
    if (h < 24) return h === 1 ? "an hour ago" : `${h} hours ago`;
    const days = Math.round(h / 24);
    return days === 1 ? "yesterday" : `${days} days ago`;
  }

  // The bar under the header, while the list is in the AI order. What the
  // order is and when it was made, or that it is being made, or why it was not.
  function paintBar() {
    const bar = $("#ai-sort-bar");
    const status = $("#ai-sort-status");
    const again = $("#ai-sort-again");
    const searching = !!(App.search && App.search.isActive());
    if (mode() !== "ai" || searching || $("#list-sort").hidden) {
      bar.hidden = true;
      return;
    }
    const s = saved.get(key);
    let text = "";
    if (sorting === key) {
      text = "Asking the model which of these need you first…";
    } else if (error) {
      text = error;
    } else if (s) {
      const parts = [`Sorted ${s.order.length} by what needs you first, ${ago(s.at)}.`];
      if ((s.sent || 0) >= SORT_MAX) parts.push(`Only the newest ${SORT_MAX} were sent, older ones are below.`);
      if (s.skipped && s.skipped.length) {
        const n = s.skipped.length;
        parts.push(`The model left out ${n}, which ${n === 1 ? "is" : "are"} below the sorted ones.`);
      }
      if (s.truncated) parts.push("Its answer was cut short.");
      parts.push("Newer mail goes on top.");
      text = parts.join(" ");
    }
    bar.hidden = !text;
    status.textContent = text;
    status.classList.toggle("error", !!error && sorting !== key);
    status.title = s && s.model ? `Sorted by ${s.model}` : "";
    again.hidden = sorting === key;
    again.textContent = error ? "Try again" : "Sort again";
  }

  // One press, one request. Never on a timer and never on new mail, because
  // every run sends the whole list again and that is the reader's call. The
  // answer is kept on the server under this list's key, and only an order to
  // draw. No mail is moved or marked.
  async function sortWithAi() {
    if (!aiOffered() || !key || sorting) return;
    const ids = App.list.idsByDate().slice(0, SORT_MAX);
    if (!ids.length) return;
    const k = key;
    sorting = k;
    error = "";
    paint();
    try {
      const out = await App.api.aiSort(ids, k);
      saved.set(k, out);
      if (k === key && mode() === "ai") App.list.setRanking(out);
    } catch (e) {
      if (k === key) error = e.message || "Could not sort this list";
    } finally {
      sorting = null;
      if (k === key) paint();
    }
  }

  // The model was configured or turned off. A list kept in the AI order is
  // drawn again either way. Turning it off also forgets every kept order on
  // the server, so the copies here go too.
  function aiChanged() {
    if (!(App.ai && App.ai.enabled())) saved.clear();
    if (key && stored(key) === "ai") App.shell.reloadList();
    else paint();
  }

  return { init, prepare, paint, aiChanged, listKey };
})();
