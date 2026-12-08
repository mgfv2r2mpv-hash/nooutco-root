/*
 * notes-clear-popover.js - "Is this a name?" on a tapped highlighted word.
 *
 * The user's D3 ruling of 7 Dec (DEV-110): a checkbox "Is this a name?",
 * ticked by default, a two-way switch "This time" or "This document" ("This
 * time" by default), and a Confirm button. Escape or a click elsewhere closes
 * it and changes nothing. Nothing opens unless a word is tapped, and Generate
 * never waits on it: the popover holds no promise anybody awaits.
 *
 * It listens for the notes-phi-mark seam that notes-scrub.js raises on a tap
 * and answers through NotesScrub.pageClear. Every login gets the same popover.
 */
(function () {
  "use strict";

  var open = null;

  var CSS =
    ".ncp{position:absolute;z-index:1000;background:#fff;border:1px solid #c0d4a8;border-radius:8px;" +
    "box-shadow:0 6px 18px rgba(45,58,31,.18);padding:10px 12px;font-size:13px;color:#2d3a1f;" +
    "min-width:210px;max-width:min(300px,calc(100vw - 16px));}" +
    ".ncp-word{font-weight:700;margin-bottom:6px;word-break:break-word;}" +
    ".ncp-row{display:flex;align-items:center;gap:6px;margin:6px 0;}" +
    ".ncp-seg{display:inline-flex;border:1px solid #c0d4a8;border-radius:6px;overflow:hidden;}" +
    ".ncp-seg label{padding:4px 9px;cursor:pointer;}" +
    ".ncp-seg input{position:absolute;opacity:0;pointer-events:none;}" +
    ".ncp-seg label.is-on{background:#374528;color:#fff;}" +
    ".ncp-note{color:#5a6b4a;font-size:12px;margin:4px 0;}" +
    ".ncp-confirm{margin-top:6px;padding:5px 12px;border-radius:6px;border:1.5px solid #374528;" +
    "background:#374528;color:#fff;font-weight:600;cursor:pointer;}";

  function ensureStyle() {
    if (document.getElementById("ncp-style")) return;
    var s = document.createElement("style");
    s.id = "ncp-style";
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function close() {
    if (!open) return;
    var el = open.el;
    open = null;
    if (el && el.parentNode) el.parentNode.removeChild(el);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("mousedown", onOutside, true);
    document.removeEventListener("touchstart", onOutside, true);
  }

  function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); close(); } }
  function onOutside(e) { if (open && !open.el.contains(e.target)) close(); }

  /* A textarea the engine does not scrub (a model-written section, a read-only
     prompt) gets no popover: clearing a word there would change nothing sent. */
  function eligible(ta) {
    if (!ta || ta.readOnly) return false;
    if (ta.hasAttribute("data-section-id") || ta.hasAttribute("data-raw-section")) return false;
    return true;
  }

  function placeAt(el, ta, start) {
    var mark = null;
    var layer = ta.parentNode && ta.parentNode.querySelector(".phi-hl-layer");
    if (layer) mark = layer.querySelector('[data-start="' + start + '"]');
    var r = (mark || ta).getBoundingClientRect();
    var top = window.scrollY + r.bottom + 4;
    var left = window.scrollX + r.left;
    var maxLeft = window.scrollX + document.documentElement.clientWidth - el.offsetWidth - 8;
    el.style.top = top + "px";
    el.style.left = Math.max(window.scrollX + 8, Math.min(left, maxLeft)) + "px";
  }

  function text(tag, cls, t) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (t != null) n.textContent = t;
    return n;
  }

  function show(detail) {
    var ta = detail.field;
    if (!eligible(ta) || !window.NotesClears || !window.NotesScrub) return;
    close();
    ensureStyle();
    var C = window.NotesClears;
    var field = C.fieldKeyOf(ta);
    var st = C.status(field, ta.value, detail.start, detail.end);
    var locked = st.twoWord || st.cued || st.identifier;

    var el = text("div", "ncp");
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Is this a name?");
    el.setAttribute("data-clear-popover", "");
    el.appendChild(text("div", "ncp-word", detail.word));

    var row = text("label", "ncp-row");
    var box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.disabled = locked;
    box.setAttribute("data-clear-name", "");
    row.appendChild(box);
    row.appendChild(document.createTextNode("Is this a name?"));
    el.appendChild(row);

    if (locked) {
      el.appendChild(text("div", "ncp-note",
        st.twoWord ? "Read as a full name" : st.cued ? "A role word is next to it" : "Part of a date, phone, address or record number"));
    }

    var seg = text("div", "ncp-seg");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", "Scope");
    var scope = "time";
    var labels = [];
    [["time", "This time"], ["document", "This document"]].forEach(function (p) {
      var lab = text("label", p[0] === "time" ? "is-on" : "");
      var r = document.createElement("input");
      r.type = "radio";
      r.name = "ncp-scope";
      r.value = p[0];
      r.checked = p[0] === "time";
      r.setAttribute("data-clear-scope", p[0]);
      r.addEventListener("change", function () {
        scope = p[0];
        labels.forEach(function (l) { l.classList.toggle("is-on", l === lab); });
      });
      lab.appendChild(r);
      lab.appendChild(document.createTextNode(p[1]));
      labels.push(lab);
      seg.appendChild(lab);
    });
    var segRow = text("div", "ncp-row");
    segRow.appendChild(seg);
    el.appendChild(segRow);

    if (st.cleared && C.alreadySent(detail.word)) {
      el.appendChild(text("div", "ncp-note", "Already sent in this note. Regenerate to take it out."));
    }

    var ok = text("button", "ncp-confirm", "Confirm");
    ok.type = "button";
    ok.setAttribute("data-clear-confirm", "");
    ok.addEventListener("click", function () {
      window.NotesScrub.pageClear({
        field: field,
        text: ta.value,
        start: detail.start,
        end: detail.end,
        name: box.checked,
        scope: scope,
      });
      close();
      try { ta.dispatchEvent(new Event("blur")); } catch (e) {}
    });
    el.appendChild(ok);

    document.body.appendChild(el);
    placeAt(el, ta, detail.start);
    open = { el: el };
    /* Attached now, not on a timer: the popover opens on click or touchend,
       so the mousedown or touchstart that opened it has already passed, and
       a click elsewhere a moment later must still close it. */
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("touchstart", onOutside, true);
  }

  document.addEventListener("notes-phi-mark", function (e) { if (e && e.detail) show(e.detail); });

  window.NotesClearPopover = { close: close, _isOpen: function () { return !!open; } };
})();
