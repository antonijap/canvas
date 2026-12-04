// The share link viewer. Plain browser JavaScript, served as /_s/viewer.js under a CSP that allows only 'self'.
// It builds every node with createElement and sets text with textContent only: nothing from the server or the guest
// is ever parsed as HTML. Boards are grouped by page label, zoom and pan, pictures load as they come into view, and a
// click on a board finds the topmost layer box. A guest sees only the pins they posted in this tab.
(function () {
  "use strict";

  var app = document.getElementById("app");
  if (!app) return;
  var shareId = app.getAttribute("data-share") || "";
  var pageCsrf = app.getAttribute("data-csrf") || "";
  var NAME_KEY = "canvas-guest-name:" + shareId;
  var RECEIPTS_KEY = "canvas-guest-receipts:" + shareId;
  var BODY_MAX = 2000;
  var NAME_MAX = 60;
  var PAGE_GAP = 160;
  var BOARD_GAP = 80;
  var LABEL_SPACE = 44;

  var data = null;
  var view = { x: 0, y: 0, k: 1 };
  var boards = [];
  var layerCache = {};
  var composer = null;
  var dialog = null;
  var toastTimer = 0;

  // ---------- small DOM helpers ----------

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function button(label, cls, onClick) {
    var b = el("button", cls ? "btn " + cls : "btn", label);
    b.type = "button";
    b.addEventListener("click", function (e) { e.stopPropagation(); onClick(e); });
    return b;
  }
  function store(kind, key, value) {
    try {
      if (value === null) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, kind === "json" ? JSON.stringify(value) : value);
    } catch (e) { /* private mode: keep going without memory */ }
  }
  function load(kind, key) {
    try {
      var v = window.sessionStorage.getItem(key);
      if (v === null) return null;
      return kind === "json" ? JSON.parse(v) : v;
    } catch (e) { return null; }
  }
  function guestName() {
    var n = load("text", NAME_KEY);
    return n && n.trim() ? n.trim().slice(0, NAME_MAX) : "";
  }
  function receipts() {
    var list = load("json", RECEIPTS_KEY);
    return Array.isArray(list) ? list : [];
  }
  function newNonce() {
    var bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  // ---------- frame ----------

  var viewport = el("div", "viewport");
  var world = el("div", "world");
  var overlay = el("div", "overlay");
  viewport.appendChild(world);
  app.appendChild(viewport);
  app.appendChild(overlay);

  var bar = el("div", "bar");
  var title = el("div", "title", "");
  var updated = el("div", "updated", "");
  updated.hidden = true;
  var zoomOut = button("−", "icon", function () { zoomBy(1 / 1.25); });
  zoomOut.setAttribute("aria-label", "Zoom out");
  var zoomLabel = button("100%", "zoom", function () { fit(); });
  zoomLabel.setAttribute("aria-label", "Fit to screen");
  var zoomIn = button("+", "icon", function () { zoomBy(1.25); });
  zoomIn.setAttribute("aria-label", "Zoom in");
  var who = el("div", "who");
  bar.appendChild(title);
  bar.appendChild(updated);
  bar.appendChild(el("span", "sep"));
  bar.appendChild(zoomOut);
  bar.appendChild(zoomLabel);
  bar.appendChild(zoomIn);
  bar.appendChild(who);
  overlay.appendChild(bar);

  var hint = el("div", "hint", "Click a layer to comment");
  hint.hidden = true;
  overlay.appendChild(hint);

  var toast = el("div", "toast");
  toast.hidden = true;
  overlay.appendChild(toast);

  function showToast(text) {
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, 2600);
  }

  function renderWho() {
    while (who.firstChild) who.removeChild(who.firstChild);
    var name = guestName();
    if (!data || !data.comments || !name) { who.hidden = true; return; }
    who.hidden = false;
    who.appendChild(el("span", "sep"));
    who.appendChild(el("span", "name", name));
    who.appendChild(button("Change name", "quiet", function () { askName(function () { renderWho(); }); }));
  }

  function notice(heading, line, withReload) {
    while (app.firstChild) app.removeChild(app.firstChild);
    document.body.className = "notice";
    var card = el("main", "card");
    card.appendChild(el("h1", null, heading));
    if (line) card.appendChild(el("p", null, line));
    if (withReload) card.appendChild(button("Reload", "primary", function () { location.reload(); }));
    app.appendChild(card);
  }

  // ---------- layout ----------

  function layout() {
    var groups = [];
    var byLabel = {};
    data.boards.forEach(function (b) {
      var key = b.pageLabel;
      if (!byLabel[key]) { byLabel[key] = { label: key, boards: [] }; groups.push(byLabel[key]); }
      byLabel[key].boards.push(b);
    });
    var y = 0;
    groups.forEach(function (g) {
      var label = el("div", "page-label", g.label);
      label.style.left = "0px";
      label.style.top = (y + LABEL_SPACE - 12) + "px";
      world.appendChild(label);
      y += LABEL_SPACE;
      var x = 0, rowH = 0;
      g.boards.forEach(function (b) {
        var node = el("div", "board");
        node.style.left = x + "px";
        node.style.top = y + "px";
        node.style.width = b.logicalW + "px";
        node.style.height = b.logicalH + "px";
        var img = el("img", "picture");
        img.alt = "";
        img.decoding = "async";
        img.draggable = false;
        img.width = b.w;
        img.height = b.h;
        node.appendChild(img);
        var marks = el("div", "marks");
        node.appendChild(marks);
        world.appendChild(node);
        var entry = { b: b, node: node, img: img, marks: marks, x: x, y: y, loaded: false };
        node.__entry = entry;
        boards.push(entry);
        x += b.logicalW + BOARD_GAP;
        rowH = Math.max(rowH, b.logicalH);
      });
      y += rowH + PAGE_GAP;
    });
  }

  function bounds() {
    var w = 0, h = 0;
    boards.forEach(function (e) { w = Math.max(w, e.x + e.b.logicalW); h = Math.max(h, e.y + e.b.logicalH); });
    return { w: Math.max(w, 1), h: Math.max(h, 1) };
  }

  function apply() {
    world.style.transform = "translate(" + view.x + "px," + view.y + "px) scale(" + view.k + ")";
    world.style.setProperty("--inv", String(1 / view.k));
    zoomLabel.textContent = Math.round(view.k * 100) + "%";
    placeComposer();
    lazyCheck();
  }

  function fit() {
    var r = viewport.getBoundingClientRect();
    var b = bounds();
    var k = Math.min((r.width - 96) / b.w, (r.height - 160) / b.h, 2);
    view.k = Math.max(0.05, k);
    view.x = (r.width - b.w * view.k) / 2;
    view.y = Math.max(88, (r.height - b.h * view.k) / 2);
    apply();
  }

  function zoomAt(k, cx, cy) {
    k = Math.min(8, Math.max(0.05, k));
    view.x = cx - (cx - view.x) * (k / view.k);
    view.y = cy - (cy - view.y) * (k / view.k);
    view.k = k;
    apply();
  }
  function zoomBy(f) {
    var r = viewport.getBoundingClientRect();
    zoomAt(view.k * f, r.width / 2, r.height / 2);
  }

  // ---------- lazy pictures: what is on screen loads first ----------

  function lazyCheck() {
    var r = viewport.getBoundingClientRect();
    var margin = Math.max(r.width, r.height) * 0.5;
    var visible = [], near = [];
    boards.forEach(function (e) {
      if (e.loaded) return;
      var left = view.x + e.x * view.k, top = view.y + e.y * view.k;
      var right = left + e.b.logicalW * view.k, bottom = top + e.b.logicalH * view.k;
      if (right >= 0 && bottom >= 0 && left <= r.width && top <= r.height) visible.push(e);
      else if (right >= -margin && bottom >= -margin && left <= r.width + margin && top <= r.height + margin) near.push(e);
    });
    visible.concat(near).forEach(function (e) {
      e.loaded = true;
      e.img.src = "/s/" + shareId + "/v/" + data.version + "/b/" + e.b.n + ".png";
    });
  }

  // ---------- layers and hit testing ----------

  function layersFor(n) {
    if (!layerCache[n]) {
      layerCache[n] = fetch("/s/" + shareId + "/v/" + data.version + "/l/" + n, { credentials: "same-origin" })
        .then(function (r) { if (!r.ok) throw new Error("layers"); return r.json(); })
        .catch(function () { delete layerCache[n]; return []; });
    }
    return layerCache[n];
  }

  function topmost(boxes, fx, fy) {
    var best = null;
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      if (fx < b.x || fy < b.y || fx > b.x + b.w || fy > b.y + b.h) continue;
      if (!best || b.z >= best.z) best = b;
    }
    return best;
  }

  function pointOn(entry, clientX, clientY) {
    var r = entry.node.getBoundingClientRect();
    return { fx: (clientX - r.left) / r.width, fy: (clientY - r.top) / r.height };
  }

  function clamp01(v) { return Math.min(1, Math.max(0, v)); }

  // ---------- pins: only this tab's own receipts ----------

  function renderPins() {
    boards.forEach(function (e) {
      Array.prototype.slice.call(e.marks.querySelectorAll(".pin")).forEach(function (p) { p.remove(); });
    });
    var mine = receipts().filter(function (r) { return data && r.version === data.version; });
    mine.forEach(function (r, i) {
      if (r.hidden) return;
      var entry = boards.filter(function (e) { return e.b.n === r.n; })[0];
      if (!entry) return;
      layersFor(r.n).then(function (boxes) {
        var box = boxes.filter(function (b) { return b.l === r.layer; })[0];
        if (!box) return;
        var pin = el("button", "pin", String(i + 1));
        pin.type = "button";
        pin.setAttribute("aria-label", "Your comment " + (i + 1));
        pin.style.left = ((box.x + r.fx * box.w) * 100) + "%";
        pin.style.top = ((box.y + r.fy * box.h) * 100) + "%";
        pin.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); pressPin(ev, pin, r); });
        pin.addEventListener("click", function (ev) { ev.stopPropagation(); if (pin.dataset.dragged) return; showPin(pin, r); });
        entry.marks.appendChild(pin);
      });
    });
  }

  // ---------- moving a pin: press and drag it onto another layer (a press that stays within 4px is a click) ----------

  function entryAt(clientX, clientY) {
    for (var i = 0; i < boards.length; i++) {
      var r = boards[i].node.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return boards[i];
    }
    return null;
  }

  function pressPin(ev, pin, r) {
    if (ev.button !== 0 || !data || !data.comments) return;
    var tip = pin.getBoundingClientRect();
    var drag = { from: { x: ev.clientX, y: ev.clientY }, grab: { x: ev.clientX - tip.left, y: ev.clientY - tip.bottom }, moving: false };
    function move(e) {
      if (e.pointerId !== ev.pointerId) return;
      var x = e.clientX - drag.grab.x, y = e.clientY - drag.grab.y;
      if (!drag.moving) {
        if (Math.hypot(e.clientX - drag.from.x, e.clientY - drag.from.y) <= 4) return;
        drag.moving = true;
        pin.classList.add("drag");
        closeComposer();
      }
      var entry = entryAt(x, y);
      if (!entry) { pin.classList.add("off"); return; }
      pin.classList.remove("off");
      if (pin.parentNode !== entry.marks) entry.marks.appendChild(pin);
      var at = pointOn(entry, x, y);
      pin.style.left = (at.fx * 100) + "%";
      pin.style.top = (at.fy * 100) + "%";
    }
    function up(e) {
      if (e.pointerId !== ev.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      if (!drag.moving) return;
      pin.dataset.dragged = "1";
      setTimeout(function () { delete pin.dataset.dragged; }, 0);
      var x = e.clientX - drag.grab.x, y = e.clientY - drag.grab.y;
      var entry = entryAt(x, y);
      if (!entry) { renderPins(); showToast("Drop it on a board"); return; }
      var at = pointOn(entry, x, y);
      layersFor(entry.b.n).then(function (boxes) {
        var box = topmost(boxes, at.fx, at.fy);
        if (!box) { renderPins(); showToast("Drop it on a board"); return; }
        sendMove(r, entry.b.n, box.l, clamp01((at.fx - box.x) / box.w), clamp01((at.fy - box.y) / box.h));
      });
    }
    function cancel() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      if (drag.moving) renderPins();
    }
    // On the window, not the pin: the pin moves between boards while dragged, which drops a pointer capture.
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  }

  function postJson(action, body) {
    return fetch("/s/" + shareId + "/" + action, {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }).then(function (res) {
      return res.text().then(function (t) {
        var json = null;
        try { json = JSON.parse(t); } catch (e) { /* an HTML page */ }
        return { status: res.status, json: json };
      });
    });
  }

  /** Replaces this tab's receipt for a nonce with a newer place (or hidden), keeping the text it remembers. */
  function updateReceipt(nonce, patch) {
    var list = receipts();
    list.forEach(function (x, i) {
      if (x.nonce !== nonce) return;
      var next = { body: x.body };
      Object.keys(x).forEach(function (k) { next[k] = x[k]; });
      Object.keys(patch).forEach(function (k) { next[k] = patch[k]; });
      if (!patch.hidden) delete next.hidden;
      list[i] = next;
    });
    store("json", RECEIPTS_KEY, list);
  }

  function sendMove(r, n, layer, fx, fy) {
    postJson("move", { csrf: data.csrf || pageCsrf, nonce: r.nonce, n: n, layer: layer, fx: fx, fy: fy, version: data.version })
      .then(function (res) {
        if (res.status === 200 && res.json && res.json.nonce === r.nonce) {
          updateReceipt(r.nonce, { n: res.json.n, layer: res.json.layer, fx: res.json.fx, fy: res.json.fy, version: res.json.version });
          renderPins();
          return;
        }
        renderPins();
        showToast(res.status === 409 ? "This link was updated. Reload to move it." : res.status === 429 ? "Too many moves. Wait a minute." : "Could not move it. Try again.");
      })
      .catch(function () { renderPins(); showToast("Could not move it. Check your connection."); });
  }

  // ---------- live pins: a member may move a guest's comment in the app ----------

  var syncing = false;
  function syncPins() {
    if (!data || syncing || document.visibilityState !== "visible") return;
    // Every receipt, not only this version's: after the link updates, the answer places each pin on the new version.
    var mine = receipts().map(function (r) { return r.nonce; });
    if (!mine.length) return;
    syncing = true;
    postJson("pins", { csrf: data.csrf || pageCsrf, nonces: mine.slice(-50) }).then(function (res) {
      syncing = false;
      if (res.status !== 200 || !Array.isArray(res.json)) return;
      var before = JSON.stringify(receipts());
      res.json.forEach(function (p) {
        if (p.hidden) updateReceipt(p.nonce, { hidden: true });
        else updateReceipt(p.nonce, { n: p.n, layer: p.layer, fx: p.fx, fy: p.fy, version: p.version });
      });
      if (JSON.stringify(receipts()) !== before && !document.querySelector(".pin.drag")) renderPins();
    }).catch(function () { syncing = false; });
  }
  setInterval(syncPins, 15000);
  document.addEventListener("visibilitychange", syncPins);

  // ---------- the link keeps itself current: show when, and pick up a newer version without a reload ----------

  function ago(iso) {
    var t = Date.parse(iso || "");
    if (!t) return "";
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return "Updated just now";
    var unit = s < 3600 ? ["minute", 60] : s < 86400 ? ["hour", 3600] : ["day", 86400];
    var n = Math.floor(s / unit[1]);
    return "Updated " + n + " " + unit[0] + (n === 1 ? "" : "s") + " ago";
  }
  function renderUpdated() {
    var text = data ? ago(data.updatedAt) : "";
    updated.textContent = text;
    updated.hidden = !text;
  }
  setInterval(renderUpdated, 30000);

  function busyNow() { return !!(composer || dialog || drag || document.querySelector(".pin.drag")); }

  function swap(d) {
    data = d;
    layerCache = {};
    boards = [];
    while (world.firstChild) world.removeChild(world.firstChild);
    hint.hidden = !d.comments;
    layout();
    apply();
    renderUpdated();
    renderPins();
    syncPins();
  }

  var checking = false;
  function checkVersion() {
    if (!data || checking || document.visibilityState !== "visible") return;
    checking = true;
    fetch("/s/" + shareId + "/version", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (at) {
      if (!at || typeof at.version !== "number" || at.version === data.version || busyNow()) return null;
      return fetch("/s/" + shareId + "/data", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; });
    }).then(function (d) {
      checking = false;
      if (!d || typeof d.version !== "number" || d.version === data.version) return;
      // Never under the guest's hands: a comment being written or a pin being moved waits for the next check.
      if (busyNow()) return;
      swap(d);
      showToast("Updated to the latest version");
    }).catch(function () { checking = false; });
  }
  setInterval(checkVersion, 60000);
  document.addEventListener("visibilitychange", checkVersion);

  function showPin(pin, r) {
    closeComposer();
    var pop = el("div", "popover note");
    pop.appendChild(el("div", "note-who", guestName() || "You"));
    pop.appendChild(el("div", "note-body", r.body || ""));
    pop.appendChild(el("div", "note-meta", "Sent"));
    var rect = pin.getBoundingClientRect();
    composer = { pop: pop, anchor: function () { var b = pin.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.bottom }; } };
    overlay.appendChild(pop);
    placeComposer(rect);
  }

  // ---------- name ----------

  function askName(then) {
    closeDialog();
    var shade = el("div", "shade");
    var box = el("div", "dialog");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    var heading = el("h2", null, "How should we call you?");
    heading.id = "name-heading";
    box.setAttribute("aria-labelledby", "name-heading");
    var input = el("input", "field");
    input.type = "text";
    input.maxLength = NAME_MAX;
    input.autocomplete = "name";
    input.placeholder = "Your name";
    input.value = guestName();
    var line = el("p", "small", "Shown with your comments. Kept only in this tab.");
    var row = el("div", "row");
    var go = button("Continue", "primary", function () { save(); });
    row.appendChild(button("Cancel", null, function () { closeDialog(); }));
    row.appendChild(go);
    function save() {
      var name = input.value.replace(/\s+/g, " ").trim();
      if (!name) { input.focus(); return; }
      store("text", NAME_KEY, name.slice(0, NAME_MAX));
      closeDialog();
      renderWho();
      if (then) then(name);
    }
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); save(); }
    });
    box.appendChild(heading);
    box.appendChild(input);
    box.appendChild(line);
    box.appendChild(row);
    shade.appendChild(box);
    shade.addEventListener("pointerdown", function (e) { if (e.target === shade) closeDialog(); });
    overlay.appendChild(shade);
    dialog = shade;
    setTimeout(function () { input.focus(); input.select(); }, 0);
  }
  function closeDialog() { if (dialog) { dialog.remove(); dialog = null; } }

  // ---------- composer ----------

  function closeComposer() {
    if (!composer) return;
    if (composer.widget !== undefined && window.turnstile) { try { window.turnstile.remove(composer.widget); } catch (e) { /* gone */ } }
    composer.pop.remove();
    if (composer.highlight) composer.highlight.remove();
    composer = null;
  }

  function placeComposer() {
    if (!composer) return;
    var a = composer.anchor();
    var r = viewport.getBoundingClientRect();
    var w = composer.pop.offsetWidth || 300, h = composer.pop.offsetHeight || 160;
    var left = Math.min(Math.max(12, a.x - w / 2), r.width - w - 12);
    var top = a.y + 12;
    if (top + h > r.height - 12) top = Math.max(12, a.y - h - 16);
    composer.pop.style.left = left + "px";
    composer.pop.style.top = top + "px";
  }

  function openComposer(entry, box, fx, fy) {
    closeComposer();
    var highlight = el("div", "highlight");
    highlight.style.left = box.x * 100 + "%";
    highlight.style.top = box.y * 100 + "%";
    highlight.style.width = box.w * 100 + "%";
    highlight.style.height = box.h * 100 + "%";
    entry.marks.appendChild(highlight);

    var pop = el("div", "popover composer");
    var text = el("textarea", "field");
    text.maxLength = BODY_MAX;
    text.rows = 3;
    text.placeholder = "Add a comment";
    text.setAttribute("aria-label", "Comment");
    var count = el("div", "count");
    var status = el("div", "status");
    status.setAttribute("role", "status");
    var check = el("div", "check");
    var row = el("div", "row");
    var send = button("Send", "primary", function () { submit(); });
    row.appendChild(count);
    row.appendChild(button("Cancel", null, function () { closeComposer(); }));
    row.appendChild(send);
    pop.appendChild(text);
    pop.appendChild(check);
    pop.appendChild(status);
    pop.appendChild(row);
    pop.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    pop.addEventListener("wheel", function (e) { e.stopPropagation(); });
    overlay.appendChild(pop);

    var px = (box.x + fx * box.w), py = (box.y + fy * box.h);
    var state = {
      pop: pop, highlight: highlight, nonce: newNonce(), token: "", widget: undefined, sending: false,
      anchor: function () {
        var r = entry.node.getBoundingClientRect();
        return { x: r.left + px * r.width, y: r.top + py * r.height };
      },
    };
    composer = state;

    function update() {
      var left = BODY_MAX - text.value.length;
      count.textContent = left <= 200 ? left.toLocaleString("en-US") + " left" : "";
      send.disabled = state.sending || !text.value.trim() || (!!data.turnstile && !state.token);
    }
    text.addEventListener("input", update);
    text.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
      if (e.key === "Escape") { e.preventDefault(); closeComposer(); }
    });

    if (data.turnstile) {
      check.textContent = "Checking you are a person…";
      var tries = 0;
      (function mount() {
        if (composer !== state) return;
        if (!window.turnstile) { if (++tries < 50) setTimeout(mount, 200); else check.textContent = "The check could not load. Reload the page."; return; }
        check.textContent = "";
        state.widget = window.turnstile.render(check, {
          sitekey: data.turnstile, size: "flexible", appearance: "interaction-only",
          callback: function (t) { state.token = t; update(); },
          "expired-callback": function () { state.token = ""; update(); },
          "error-callback": function () { state.token = ""; update(); },
        });
      })();
    }

    function submit() {
      if (state.sending || !text.value.trim()) return;
      var name = guestName();
      if (!name) { askName(function () { submit(); }); return; }
      state.sending = true;
      status.textContent = "Sending…";
      update();
      var body = {
        csrf: data.csrf || pageCsrf, nonce: state.nonce, name: name, body: text.value.slice(0, BODY_MAX),
        n: entry.b.n, layer: box.l, fx: clamp01(fx), fy: clamp01(fy), version: data.version,
      };
      if (state.token) body.turnstile = state.token;
      fetch("/s/" + shareId + "/comments", {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }).then(function (r) {
        return r.text().then(function (t) {
          var json = null;
          try { json = JSON.parse(t); } catch (e) { /* an HTML page */ }
          return { status: r.status, json: json };
        });
      }).then(function (res) {
        if (composer !== state) return;
        state.sending = false;
        if (res.status === 200 && res.json && res.json.id) {
          var list = receipts();
          var stored = res.json;
          stored.body = body.body;
          if (!list.some(function (x) { return x.nonce === stored.nonce; })) list.push(stored);
          store("json", RECEIPTS_KEY, list);
          closeComposer();
          renderPins();
          showToast("Comment sent");
          return;
        }
        status.textContent = failure(res);
        if (res.status !== 409 && state.widget !== undefined && window.turnstile) { state.token = ""; window.turnstile.reset(state.widget); }
        update();
      }).catch(function () {
        if (composer !== state) return;
        state.sending = false;
        status.textContent = "Could not send. Check your connection and try again.";
        update();
      });
    }

    update();
    placeComposer();
    setTimeout(function () { text.focus(); }, 0);
  }

  function failure(res) {
    var msg = res.json && typeof res.json.message === "string" ? res.json.message : "";
    if (res.status === 404) return "This link is no longer available.";
    if (res.status === 409 && res.json && res.json.code === "stale") return "This link was updated. Reload to comment on the new version.";
    if (res.status === 429 && !res.json) return "Too many comments at once. Wait a minute and try again.";
    if (res.status === 503 && !res.json) return "This link is busy until 00:00 UTC";
    return msg || "Could not send. Try again.";
  }

  // ---------- pointer: pan, pinch and click ----------

  var pointers = {};
  var drag = null;

  viewport.addEventListener("pointerdown", function (e) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    viewport.setPointerCapture(e.pointerId);
    var ids = Object.keys(pointers);
    if (ids.length === 1) {
      var target = e.target && e.target.closest ? e.target.closest(".board") : null;
      drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false, board: target ? target.__entry : null };
      if (drag.board && data.comments) layersFor(drag.board.b.n);
    } else if (ids.length === 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      drag = { pinch: Math.hypot(a.x - b.x, a.y - b.y), k: view.k, moved: true };
    }
  });
  viewport.addEventListener("pointermove", function (e) {
    if (!pointers[e.pointerId] || !drag) return;
    pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    var ids = Object.keys(pointers);
    if (drag.pinch && ids.length === 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      var r = viewport.getBoundingClientRect();
      zoomAt(drag.k * Math.hypot(a.x - b.x, a.y - b.y) / drag.pinch, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      return;
    }
    if (drag.pinch) return;
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    viewport.classList.add("panning");
    view.x = drag.vx + dx;
    view.y = drag.vy + dy;
    apply();
  });
  function release(e) {
    if (!pointers[e.pointerId]) return;
    delete pointers[e.pointerId];
    viewport.classList.remove("panning");
    var d = drag;
    if (Object.keys(pointers).length === 0) drag = null;
    if (e.type !== "pointerup" || !d || d.moved || d.pinch) return;
    if (!d.board) { closeComposer(); return; }
    clicked(d.board, e.clientX, e.clientY);
  }
  viewport.addEventListener("pointerup", release);
  viewport.addEventListener("pointercancel", release);

  function clicked(entry, clientX, clientY) {
    if (!data.comments) return;
    var p = pointOn(entry, clientX, clientY);
    layersFor(entry.b.n).then(function (boxes) {
      var box = topmost(boxes, p.fx, p.fy);
      if (!box) { closeComposer(); showToast("Click a layer to comment"); return; }
      openComposer(entry, box, box.w ? (p.fx - box.x) / box.w : 0, box.h ? (p.fy - box.y) / box.h : 0);
    });
  }

  viewport.addEventListener("wheel", function (e) {
    e.preventDefault();
    var r = viewport.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) zoomAt(view.k * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    else { view.x -= e.deltaX; view.y -= e.deltaY; apply(); }
  }, { passive: false });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { if (dialog) closeDialog(); else closeComposer(); return; }
    var tag = e.target && e.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === "+" || e.key === "=") zoomBy(1.25);
    else if (e.key === "-") zoomBy(1 / 1.25);
    else if (e.key === "0") fit();
  });
  window.addEventListener("resize", function () { apply(); });

  // ---------- start ----------

  fetch("/s/" + shareId + "/data", { credentials: "same-origin" }).then(function (r) {
    if (r.status === 404) { notice("This link is not available", "It may have been turned off, or it changed. Reload to try again.", true); return null; }
    if (!r.ok) { notice("This link is busy", "Try again in a little while.", true); return null; }
    return r.json();
  }).then(function (d) {
    if (!d) return;
    data = d;
    renderUpdated();
    document.title = d.title;
    title.textContent = d.title;
    hint.hidden = !d.comments;
    layout();
    renderWho();
    fit();
    renderPins();
  }).catch(function () { notice("Could not load this link", "Check your connection and reload.", true); });
})();
