// Live home grid — no redeploy needed for photo changes.
//
// The page ships server-rendered tiles (fast first paint, SEO, works with
// JS off). This script then asks the Netlify function for the CURRENT photo
// list from Flickr and, if it succeeds, refreshes the grid head with live
// data — so photos added / removed / reordered on Flickr show up on a plain
// refresh, without a rebuild. It also drives infinite scroll from that same
// live payload.
//
// Graceful degradation: if the live function is unavailable (local dev, a
// Flickr blip, an old browser), we load the build-time
// /data/home-recent.json instead, which has the same shape.
//
// Sorting: the payload carries [uploaded, taken] dates for every photo, so
// "date added" / "date taken" and their reversals happen here, no refetch.
//
// Index integrity with the lightbox: we rebuild the head from fresh tile
// HTML (new anchors, no stale listeners), reset the lightbox dataSource to
// the live order, then append each subsequent batch and extend the
// dataSource in lockstep. anchors[i] always maps to dataSource[i].

(function () {
  "use strict";

  var LIVE_URL = "/.netlify/functions/home-recent";
  var STATIC_URL = "/data/home-recent.json";

  var grid = document.querySelector("[data-home-grid]");
  if (!grid) return;
  var sentinel = grid.querySelector("[data-home-sentinel]");

  var initialCount = intAttr(grid, "data-initial-count", 60);
  var batchSize = intAttr(grid, "data-batch-size", 30);

  var tiles = [];        // tile HTML strings for every photo, in current order
  var lightbox = [];     // aligned lightbox metadata
  var nextOffset = 0;    // index into tiles/lightbox for the next batch
  var observer = null;
  var pumping = false;

  var payload = null;    // { tiles, lightbox, dates } as delivered
  var sort = readSort(); // { by: "added" | "taken", oldest: boolean }

  start();

  function start() {
    fetchJson(LIVE_URL)
      .then(applyPayload)
      .catch(function () {
        // Live path unavailable: fall back to the build-time data.
        return fetchJson(STATIC_URL).then(applyPayload).catch(warn);
      });
  }

  function applyPayload(json) {
    if (!validShape(json)) throw new Error("home payload shape unexpected");
    payload = json;
    if (canSort()) initSortControls();
    else sort = { by: "added", oldest: false };
    render();
  }

  // Lay out the grid from the top in the current sort order.
  function render() {
    var order = sortedIndexes();
    tiles = order.map(function (i) { return payload.tiles[i]; });
    lightbox = order.map(function (i) { return payload.lightbox[i]; });

    // Rebuild the head with fresh nodes, then hand the lightbox the same
    // order so click indices line up with what's now on screen.
    var headAnchors = replaceHead(tiles.slice(0, initialCount));
    if (window.PhotoGallery && typeof window.PhotoGallery.reset === "function") {
      window.PhotoGallery.reset(lightbox.slice(0, initialCount), headAnchors);
    }

    nextOffset = Math.min(initialCount, tiles.length);
    grid.setAttribute("data-remaining", String(tiles.length - nextOffset));
    armInfiniteScroll();
  }

  // -- Sorting -------------------------------------------------------------

  function canSort() {
    return Array.isArray(payload.dates) && payload.dates.length === payload.tiles.length;
  }

  // The payload arrives newest-added first, so that view needs no work.
  function sortedIndexes() {
    var idx = payload.tiles.map(function (_, i) { return i; });
    if (sort.by === "added" && !sort.oldest) return idx;

    var dates = payload.dates;
    var dir = sort.oldest ? 1 : -1;
    return idx.sort(function (a, b) {
      var cmp = 0;
      if (sort.by === "taken") {
        var ta = dates[a][1], tb = dates[b][1];
        if (!ta !== !tb) return ta ? -1 : 1; // undated always last
        cmp = ta < tb ? -1 : ta > tb ? 1 : 0;
      }
      return dir * (cmp || dates[a][0] - dates[b][0] || b - a);
    });
  }

  function initSortControls() {
    var bar = document.querySelector("[data-home-sort]");
    if (!bar) return;
    bar.addEventListener("click", function (e) {
      var btn = e.target.closest("button");
      if (!btn) return;
      var by = btn.getAttribute("data-sort-by");
      if (by === sort.by) return;
      if (by) sort.by = by;
      else sort.oldest = !sort.oldest;
      writeSort();
      paintSortControls(bar);
      render();
    });
    paintSortControls(bar);
    bar.classList.add("is-ready");
  }

  function paintSortControls(bar) {
    bar.querySelectorAll("[data-sort-by]").forEach(function (btn) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-sort-by") === sort.by));
    });
    var order = bar.querySelector("[data-sort-order]");
    order.textContent = sort.oldest ? "oldest first \u2191" : "newest first \u2193";
    order.title = sort.oldest ? "Switch to newest first" : "Switch to oldest first";
    // "recent" would be wrong above a grid that starts with the oldest photo.
    var label = document.querySelector("[data-home-label]");
    if (label) label.textContent = sort.oldest ? "archive" : "recent";
  }

  // The sort lives in the URL so refresh, back and shared links keep it.
  function readSort() {
    var q = new URLSearchParams(window.location.search);
    return {
      by: q.get("sort") === "taken" ? "taken" : "added",
      oldest: q.get("order") === "oldest",
    };
  }

  function writeSort() {
    var url = new URL(window.location.href);
    if (sort.by === "taken") url.searchParams.set("sort", "taken");
    else url.searchParams.delete("sort");
    if (sort.oldest) url.searchParams.set("order", "oldest");
    else url.searchParams.delete("order");
    window.history.replaceState(window.history.state, "", url);
  }

  // Replace the grid's current tiles (everything except the sentinel) with
  // freshly parsed live tiles. Returns the new anchors in order.
  function replaceHead(tileHtml) {
    var liEls = Array.prototype.slice.call(grid.querySelectorAll(":scope > li"));
    for (var i = 0; i < liEls.length; i++) {
      if (liEls[i] !== sentinel) grid.removeChild(liEls[i]);
    }

    var parsed = parseTiles(tileHtml);
    var anchors = [];
    var frag = document.createDocumentFragment();
    for (var j = 0; j < parsed.nodes.length; j++) {
      if (parsed.anchors[j]) anchors.push(parsed.anchors[j]);
      frag.appendChild(parsed.nodes[j]);
    }
    if (sentinel) grid.insertBefore(frag, sentinel);
    else grid.appendChild(frag);
    return anchors;
  }

  // -- Infinite scroll ------------------------------------------------------

  function armInfiniteScroll() {
    stopInfiniteScroll();
    if (!sentinel || nextOffset >= tiles.length) return;
    if (typeof IntersectionObserver !== "function") return;

    observer = new IntersectionObserver(onIntersect, {
      root: null,
      rootMargin: "800px 0px",
      threshold: 0,
    });
    observer.observe(sentinel);
  }

  function onIntersect(entries) {
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].isIntersecting) {
        pump();
        break;
      }
    }
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      appendBatch();
    } finally {
      pumping = false;
    }
  }

  function appendBatch() {
    var sliceTiles = tiles.slice(nextOffset, nextOffset + batchSize);
    var sliceLightbox = lightbox.slice(nextOffset, nextOffset + batchSize);
    if (!sliceTiles.length) {
      stopInfiniteScroll();
      return;
    }

    var parsed = parseTiles(sliceTiles);
    var frag = document.createDocumentFragment();
    var anchors = [];
    for (var i = 0; i < parsed.nodes.length; i++) {
      if (parsed.anchors[i]) anchors.push(parsed.anchors[i]);
      frag.appendChild(parsed.nodes[i]);
    }
    grid.insertBefore(frag, sentinel);

    if (window.PhotoGallery && typeof window.PhotoGallery.extend === "function") {
      window.PhotoGallery.extend(sliceLightbox, anchors);
    }

    nextOffset += sliceTiles.length;
    var remaining = Math.max(0, tiles.length - nextOffset);
    grid.setAttribute("data-remaining", String(remaining));
    if (remaining === 0) stopInfiniteScroll();
  }

  // The sentinel stays in the DOM (it takes no space) so a re-sort can
  // start scrolling again from the top.
  function stopInfiniteScroll() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  // -- helpers -------------------------------------------------------------

  function parseTiles(htmlArr) {
    var scratch = document.createElement("ul");
    scratch.innerHTML = htmlArr.join("\n");
    var nodes = Array.prototype.slice.call(scratch.children);
    var anchors = nodes.map(function (n) { return n.querySelector("a"); });
    return { nodes: nodes, anchors: anchors };
  }

  function fetchJson(url) {
    return fetch(url, { credentials: "omit" }).then(function (res) {
      if (!res.ok) throw new Error(url + " HTTP " + res.status);
      return res.json();
    });
  }

  function validShape(json) {
    return json &&
      Array.isArray(json.tiles) &&
      Array.isArray(json.lightbox) &&
      json.tiles.length === json.lightbox.length;
  }

  function intAttr(el, name, def) {
    var v = parseInt(el.getAttribute(name) || "", 10);
    return v && v > 0 ? v : def;
  }

  function warn(err) {
    if (window.console && console.warn) console.warn("[home-live]", err);
  }
})();
