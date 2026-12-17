// LOGIN button (top right) and cloud saves. Loaded by home.html and by the build pages, before the
// Unity loader. The Worker keeps one account and the saves in a private GitHub repository (worker.js, /api/*).
//
// The game keeps its save files in IndexedDB "/idbfs" (Emscripten IDBFS: store FILE_DATA, key = path,
// value = {timestamp, mode, contents}). Unity copies that database into memory when it starts and
// writes the memory copy back over it every few seconds, so cloud saves can only be merged in before
// Unity starts: the build pages wait for window.hksCloudReady before they load the game.
//   load: before the game starts, every save file that is newer in another build's folder (same site,
//         same IndexedDB, works without login) or in the cloud (when logged in) is written into this
//         build's folder. If this page then has files the cloud lacks, it uploads them at once.
//   push: the game's IndexedDB writes are watched; the local set is uploaded half a second after each
//         change (one upload at a time; slower past 300 uploads an hour), plus every 60 s if anything
//         changed and when the page is hidden. A file the game deletes is also deleted from the other
//         builds' folders.
// Conflicts: every upload names the cloud version it is based on (its blob sha). If another device
// uploaded since, the Worker refuses it (409); this page then reads the cloud copy, merges file by file
// (the newer timestamp wins; a file deleted here stays deleted unless the cloud copy is newer than what
// this page last saw) and uploads the merge. Newer files from another device reach this game only after
// a reload (Unity overwrites IndexedDB while it runs), so the page says so.
//
// Unity keeps the saves in /idbfs/<md5 of the page URL up to its last "/">, so every build URL (and
// every domain) has its own folder. The cloud copy stores paths as /idbfs/*/..., and each page maps
// "*" (and the other builds' folders) to its own folder: all builds and addresses share one set of
// saves. Only build pages sync; the home page only logs in.
(function () {
  var DB = "/idbfs", STORE = "FILE_DATA", DB_VERSION = 21;
  var isBuild = !!document.getElementById("unity-canvas");
  var isBuild02 = isBuild && location.pathname.replace(/\/+$/, "").split("/").pop() === "Build_02";
  var user = null, lastSig = null, pushing = false, again = false;
  // The cloud version this page last read or wrote: its blob sha ("none" = no cloud file yet; null =
  // unknown) and its files. seen: the timestamp of each file this page's own IndexedDB held at the last
  // sync (cloud paths), to tell a file deleted here from one another device added.
  var baseSha = null, known = null, seen = null;
  // A change is uploaded BATCH_MS after the game's last write (one IDBFS sync writes several files).
  // Each upload is a commit: past HOURLY_CAP uploads in an hour (GitHub allows ~500 commits an hour per
  // token), uploads wait SLOW_MS apart.
  var BATCH_MS = 500, HOURLY_CAP = 300, SLOW_MS = 60000;
  var timer = null, pushTimes = [], selfWrite = false;
  // merged: this page holds the cloud saves, so its local set may replace them. late: the game started
  // before the pull finished; Unity will overwrite IndexedDB, so this page neither merges nor pushes.
  var merged = false, late = false, replacing = false;

  // ---------- save folder ----------
  // MD5 (RFC 1321) of a UTF-8 string, as hex: Unity names the save folder with it.
  function md5(str) {
    var bytes = new TextEncoder().encode(str), n = bytes.length;
    var words = new Uint32Array((((n + 8) >>> 6) + 1) * 16);
    for (var i = 0; i < n; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[n >> 2] |= 0x80 << ((n % 4) * 8);
    words[words.length - 2] = n * 8;
    var S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21], K = [];
    for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
    for (var off = 0; off < words.length; off += 16) {
      var a = a0, b = b0, c = c0, d = d0;
      for (i = 0; i < 64; i++) {
        var f, g, r = i >> 4;
        if (r === 0) { f = (b & c) | (~b & d); g = i; }
        else if (r === 1) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (r === 2) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        var t = d; d = c; c = b;
        var x = (a + f + K[i] + words[off + g]) | 0, sh = S[r * 4 + (i % 4)];
        b = (b + ((x << sh) | (x >>> (32 - sh)))) | 0;
        a = t;
      }
      a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
    }
    var hex = "";
    [a0, b0, c0, d0].forEach(function (v) {
      for (var j = 0; j < 4; j++) hex += ((v >>> (j * 8)) & 255).toString(16).padStart(2, "0");
    });
    return hex;
  }
  var pageUrl = location.href.split("#")[0].split("?")[0];
  var HOME = "/idbfs/" + md5(pageUrl.slice(0, pageUrl.lastIndexOf("/")));
  var FOLDER = /^\/idbfs\/(\*|[0-9a-f]{32})(?=\/|$)/;
  function mine(k) { return k === HOME || k.lastIndexOf(HOME + "/", 0) === 0; }
  function toCloud(k) { return k.replace(FOLDER, "/idbfs/*"); }
  function toLocal(k) { return k.replace(FOLDER, HOME); }

  // ---------- IndexedDB ----------
  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result, tx = e.target.transaction;
        var store = db.objectStoreNames.contains(STORE) ? tx.objectStore(STORE) : db.createObjectStore(STORE);
        if (!store.indexNames.contains("timestamp")) store.createIndex("timestamp", "timestamp", { unique: false });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function readLocal() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var files = {};
        var tx = db.transaction(STORE, "readonly");
        tx.objectStore(STORE).openCursor().onsuccess = function (e) {
          var c = e.target.result;
          if (!c) return;
          files[c.key] = c.value;
          c.continue();
        };
        tx.oncomplete = function () { db.close(); resolve(files); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }
  function writeLocal(entries) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
        selfWrite = true;   // not a game write: do not schedule an upload
        try { Object.keys(entries).forEach(function (k) { store.put(entries[k], k); }); }
        finally { selfWrite = false; }
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  function deleteLocal(keys) {
    if (!keys.length) return Promise.resolve();
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, "readwrite"), store = tx.objectStore(STORE);
        selfWrite = true;
        try { keys.forEach(function (k) { store.delete(k); }); }
        finally { selfWrite = false; }
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  // ---------- encoding ----------
  // IndexedDB may hold file contents as any typed array, an ArrayBuffer or a plain array: always encode
  // the raw bytes (String.fromCharCode on Int8/Uint16/... values would leave the Latin-1 range btoa needs).
  function bytesOf(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    if (typeof x === "string") return new TextEncoder().encode(x);
    return Uint8Array.from(x, function (v) { return v & 255; });
  }
  function toB64(bytes) {
    bytes = bytesOf(bytes);
    var s = "";
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromB64(str) {
    var s = atob(str), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function time(v) { return v instanceof Date ? v.getTime() : Number(v) || 0; }
  function makeBackup() {
    return readLocal().then(function (all) {
      var files = {};
      Object.keys(all).forEach(function (k) {
        if (!mine(k)) return;
        var f = all[k];
        files[toCloud(k)] = { t: time(f.timestamp), m: f.mode, d: toB64(f.contents || new Uint8Array(0)) };
      });
      if (!Object.keys(files).length) throw new Error("No saves found in this build");
      return { format: "hks-silksong-save", version: 1, exportedAt: new Date().toISOString(), files: files };
    });
  }
  function parseBackup(text) {
    var backup;
    try { backup = JSON.parse(text); }
    catch (e) { throw new Error("That file is not valid JSON"); }
    if (!backup || backup.format !== "hks-silksong-save" || backup.version !== 1 ||
        !backup.files || typeof backup.files !== "object" || Array.isArray(backup.files)) {
      throw new Error("This is not a supported save backup");
    }
    var entries = {}, files = {}, now = Date.now(), root = "/idbfs/*";
    Object.keys(backup.files).forEach(function (k) {
      var f = backup.files[k], suffix;
      if (k !== root && k.indexOf(root + "/") !== 0) throw new Error("Backup contains an invalid save path");
      suffix = k.slice(root.length);
      if (/[\u0000-\u001f\\]/.test(suffix) ||
          (suffix && suffix.slice(1).split("/").some(function (part) { return !part || part === "." || part === ".."; }))) {
        throw new Error("Backup contains an invalid save path");
      }
      if (!f || typeof f.m !== "number" || !Number.isFinite(f.m) ||
          typeof f.t !== "number" || !Number.isFinite(f.t) ||
          typeof f.d !== "string" ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.d)) {
        throw new Error("Backup contains an invalid save file");
      }
      var contents;
      try { contents = fromB64(f.d); }
      catch (e) { throw new Error("Backup contains invalid save data"); }
      entries[HOME + suffix] = { timestamp: new Date(now), mode: Number(f.m), contents: contents };
      files[k] = { t: now, m: Number(f.m), d: f.d };
    });
    if (!Object.keys(files).length || !Object.prototype.hasOwnProperty.call(files, root)) {
      throw new Error("Backup is empty or missing its save folder");
    }
    return { entries: entries, files: files };
  }
  function replaceLocal(entries) {
    return readLocal().then(function (all) {
      return deleteLocal(Object.keys(all).filter(function (k) { return FOLDER.test(k); }));
    }).then(function () { return writeLocal(entries); });
  }
  function replaceCloud(files) {
    return getCloud().then(function (cloud) {
      var attempts = 0;
      function attempt(sha) {
        attempts++;
        return upload(files, sha).then(function (res) { return res._sha || null; }, function (e) {
          if (e.status !== 409 || attempts >= 4) throw e;
          return getCloud().then(function (current) { return attempt(current.sha); });
        });
      }
      return attempt(cloud.sha);
    });
  }
  function signature(files) {
    return Object.keys(files).sort().map(function (k) {
      var f = files[k];
      return k + ":" + time(f.timestamp) + ":" + (f.contents ? (f.contents.byteLength != null ? f.contents.byteLength : f.contents.length) : -1);
    }).join("|");
  }

  // ---------- server ----------
  function api(path, options) {
    options = options || {};
    options.credentials = "same-origin";
    options.cache = "no-store";
    return fetch(new URL("/api/" + path, location.origin), options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          var e = new Error(data.error || ("HTTP " + r.status));
          e.status = r.status;
          throw e;
        }
        if (data && typeof data === "object") data._sha = r.headers.get("X-Save-Sha");
        return data;
      });
    });
  }

  // The cloud copy: {files: {cloudPath: {t, m, d}} with one entry per path (newest of old hashed
  // folders), sha}.
  function getCloud() {
    return api("saves").then(function (data) {
      var files = {}, raw = data.files || {};
      Object.keys(raw).forEach(function (k) {
        if (!FOLDER.test(k)) return;
        var ck = toCloud(k);
        if (!files[ck] || raw[k].t > files[ck].t) files[ck] = raw[k];
      });
      return { files: files, sha: data._sha || null, updated: Number(data.updated) || 0 };
    });
  }
  function timesOf(files) {
    var t = {};
    Object.keys(files).forEach(function (k) { t[k] = files[k].t; });
    return t;
  }
  // Merges this page's files with the cloud's, file by file. Returns the merged set and the paths where
  // the cloud copy is newer than this page's (this game does not have them until a reload).
  function merge(local, cloud) {
    var out = {}, newer = [];
    Object.keys(local).forEach(function (k) { out[k] = local[k]; });
    Object.keys(cloud).forEach(function (k) {
      var c = cloud[k], l = local[k];
      if (l) {
        if (c.t > l.t) { out[k] = c; newer.push(k); }
        return;
      }
      // Missing here: deleted on this page if this page had it and the cloud copy is no newer.
      if (seen && seen[k] != null && c.t <= seen[k]) return;
      out[k] = c;
      newer.push(k);
    });
    return { files: out, newer: newer };
  }

  // Before the game starts: brings in the newest copy of every save file from the other builds' folders
  // in this browser (same site, same IndexedDB) and, when logged in, from the cloud. A file is replaced
  // only by a newer one. Resolves {n: files written, from: {build, cloud}, ahead: this page has saves the
  // cloud lacks, cloudError}.
  function pull(withCloud) {
    var cloudError = null;
    var cloudP = withCloud ? getCloud().catch(function (e) { cloudError = e; return null; }) : Promise.resolve(null);
    return Promise.all([cloudP, readLocal()]).then(function (res) {
      var cl = res[0], local = res[1], best = {}, changed = {}, from = { build: 0, cloud: 0 };
      if (cl) { baseSha = cl.sha; known = cl.files; }
      // Other builds' folders: a file the cloud does not have and that is older than the cloud's last
      // update was deleted elsewhere (any build that loaded after it was written would have uploaded it).
      Object.keys(local).forEach(function (k) {
        if (mine(k) || !FOLDER.test(k)) return;
        var ck = toCloud(k), f = local[k], t = time(f.timestamp);
        if (cl && !cl.files[ck] && ck !== "/idbfs/*" && t <= cl.updated) return;
        if (!best[ck] || t > best[ck].t) best[ck] = { t: t, m: f.mode, contents: f.contents, from: "build" };
      });
      if (cl) Object.keys(cl.files).forEach(function (ck) {
        var f = cl.files[ck];
        if (!best[ck] || f.t > best[ck].t) best[ck] = { t: f.t, m: f.m, d: f.d, from: "cloud" };
      });
      Object.keys(best).forEach(function (ck) {
        var k = toLocal(ck), b = best[ck];
        if (local[k] && time(local[k].timestamp) >= b.t) return;
        var entry = { timestamp: new Date(b.t), mode: b.m };
        if (b.contents) entry.contents = b.contents;
        else if (b.d != null) entry.contents = fromB64(b.d);
        changed[k] = entry;
        from[b.from]++;
      });
      var n = Object.keys(changed).length;
      // Too late to merge: the running game will not see these files. Forget the version so that every
      // upload from this page merges with the cloud copy instead of replacing it.
      if (late) { baseSha = null; known = null; seen = null; throw new Error("saves arrived after the game started; reload to load them"); }
      // This page's set after the merge: what it has "seen" (to tell its deletions from new files), and
      // whether the cloud lacks any of it.
      var after = {};
      Object.keys(local).forEach(function (k) { if (mine(k)) after[k] = local[k]; });
      Object.keys(changed).forEach(function (k) { after[k] = changed[k]; });
      seen = {};
      Object.keys(after).forEach(function (k) { seen[toCloud(k)] = time(after[k].timestamp); });
      var ahead = !known || Object.keys(after).some(function (k) {
        var c = known[toCloud(k)];
        return !c || time(after[k].timestamp) > c.t;
      });
      return (n ? writeLocal(changed) : Promise.resolve()).then(function () {
        merged = true;
        var r = { n: n, from: from, ahead: ahead && !!withCloud, cloudError: cloudError };
        // Nothing here the cloud lacks: remember the signature so the same set is not uploaded again.
        if (ahead || !cl) return r;
        return readLocal().then(function (all) {
          var mineOnly = {};
          Object.keys(all).forEach(function (k) { if (mine(k)) mineOnly[k] = all[k]; });
          lastSig = signature(mineOnly);
          return r;
        });
      });
    });
  }

  function upload(files, sha, beacon) {
    // Sent base64-encoded: GitHub stores it that way, so the Worker passes it on without work.
    var body = toB64(new TextEncoder().encode(JSON.stringify({ updated: Date.now(), files: files })));
    return api("saves", {
      method: "PUT",
      headers: { "Content-Type": "text/plain", "X-Base-Sha": sha || "unknown" },
      body: body,
      keepalive: !!beacon && body.length < 60000,
    });
  }

  // Settles when the upload in progress (if any) has finished.
  var inflight = Promise.resolve();

  // Uploads now and settles when the cloud has this page's saves (or the upload failed). The build
  // switcher waits for it before it leaves the page.
  window.hksCloudFlush = function () {
    clearTimeout(timer);
    timer = null;
    return inflight.then(function () { return push(); }).then(function () { return inflight; });
  };

  function push(beacon) {
    if (replacing) return Promise.resolve();
    // An upload is running: it is still the one to wait for; the change goes out right after it.
    if (pushing) { again = true; return inflight; }
    inflight = pushImpl(beacon);
    return inflight;
  }

  function pushImpl(beacon) {
    // Before the start-up pull has finished, a page whose game is not running has nothing new to upload.
    if (!user || (!merged && !late)) return Promise.resolve();
    if (pushing) { again = true; return Promise.resolve(); }
    pushing = true;
    again = false;
    clearTimeout(timer);
    timer = null;
    pushTimes.push(Date.now());
    var newer = [];
    return readLocal().then(function (all) {
      var local = {};
      Object.keys(all).forEach(function (k) { if (mine(k)) local[k] = all[k]; });
      if (!local[HOME]) return;   // the game has not created its folder yet: nothing to upload
      // Files the game deleted here: delete them from the other builds' folders too (unless newer
      // there), or the next build to load would bring them back.
      if (seen) {
        var stale = Object.keys(all).filter(function (k) {
          if (mine(k) || !FOLDER.test(k)) return false;
          var ck = toCloud(k);
          return ck !== "/idbfs/*" && seen[ck] != null && !local[toLocal(ck)] && time(all[k].timestamp) <= seen[ck];
        });
        if (stale.length) deleteLocal(stale).catch(function (e) { console.warn("[cloud]", e); });
      }
      var sig = signature(local);
      if (sig === lastSig) return;
      var files = {};
      Object.keys(local).forEach(function (k) {
        var f = local[k];
        var ck = toCloud(k);
        files[ck] = { t: time(f.timestamp), m: f.mode };
        if (f.contents) files[ck].d = toB64(f.contents);
      });
      status("Syncing…");
      // Upload against the version this page knows; when another device got there first (409), merge
      // with the current cloud copy and try again.
      function attempt(n, set, sha) {
        return upload(set, sha, beacon).then(function (res) {
          baseSha = res.sha || null;
          known = set;
          seen = timesOf(files);
          lastSig = sig;
        }, function (e) {
          if (e.status !== 409 || n >= 3) throw e;
          return getCloud().then(function (cloud) {
            var m = merge(files, cloud.files);
            newer = m.newer;
            return attempt(n + 1, m.files, cloud.sha);
          });
        });
      }
      // Files only the cloud has (from another device, not in this running game) are kept: merge with
      // the version this page knows, or read it first when it knows none.
      var first;
      if (baseSha == null || known == null) {
        first = getCloud().then(function (cloud) { var m = merge(files, cloud.files); newer = m.newer; return attempt(1, m.files, cloud.sha); });
      } else {
        var m0 = merge(files, known);
        newer = m0.newer;
        first = attempt(1, m0.files, baseSha);
      }
      return first.then(function () {
        var at = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        status(newer.length
          ? "Saved " + at + " - newer save from another device, reload to load it"
          : "Saved to cloud " + at);
      });
    }).catch(function (e) {
      status("Cloud save failed: " + e.message);
      console.warn("[cloud]", e);
    }).then(function () {
      pushing = false;
      if (again) schedule();
    });
  }

  // Upload right after a change (one upload at a time; a change during an upload goes out right after).
  function schedule() {
    if (!user || replacing) return;
    clearTimeout(timer);
    var now = Date.now();
    pushTimes = pushTimes.filter(function (t) { return now - t < 3600000; });
    var wait = BATCH_MS;
    if (pushTimes.length >= HOURLY_CAP) wait = Math.max(wait, pushTimes[pushTimes.length - 1] + SLOW_MS - now);
    timer = setTimeout(function () { timer = null; push(); }, wait);
  }

  // Watch the game's writes to its IndexedDB save store (Emscripten IDBFS writes only changed files).
  if (isBuild && window.IDBObjectStore) {
    ["put", "add", "delete", "clear"].forEach(function (name) {
      var orig = IDBObjectStore.prototype[name];
      if (!orig) return;
      IDBObjectStore.prototype[name] = function (value, key) {
        try {
          if (!selfWrite && this.name === STORE && this.transaction.db.name === DB) {
            var k = name === "delete" ? value : key;
            if (name === "clear" || typeof k !== "string" || mine(k)) schedule();
          }
        } catch (e) { /* never break the game's own write */ }
        return orig.apply(this, arguments);
      };
    });
  }

  // ---------- UI ----------
  var css = document.createElement("style");
  css.textContent =
    "#hks-login{position:fixed;top:8px;right:8px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;" +
    "font:12px/1 -apple-system,system-ui,sans-serif;color:#eee}" +
    "#hks-login .row{display:flex;align-items:center;gap:6px}" +
    "#hks-login .glass{background:rgba(0,0,0,.6);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}" +
    "#hks-login button{all:unset;box-sizing:border-box;cursor:pointer;padding:9px 13px;letter-spacing:.06em;color:#eee}" +
    "#hks-login button:disabled{opacity:.55;cursor:default}" +
    "#hks-login .row button,#hks-login .status{border-radius:999px}" +
    "#hks-login .row button:hover{background:rgba(40,40,40,.8)}" +
    "#hks-login .status{padding:9px 12px;color:#ccc}" +
    "#hks-login form{display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:10px;width:180px}" +
    "#hks-login input{all:unset;box-sizing:border-box;padding:7px 9px;border-radius:6px;background:rgba(255,255,255,.12);color:#eee;font-size:13px}" +
    "#hks-login input::placeholder{color:#999}" +
    "#hks-login form button{text-align:center;border-radius:6px;background:rgba(255,255,255,.2)}" +
    "#hks-login form button:hover{background:rgba(255,255,255,.3)}" +
    "#hks-login .err{color:#f99}#hks-login .err:empty{display:none}" +
    "#hks-login [hidden]{display:none!important}" +
    (isBuild02 ?
      "#hks-admin-overlay{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:16px;" +
      "box-sizing:border-box;background:rgba(0,0,0,.78);color:#eee;font:14px/1.45 -apple-system,system-ui,sans-serif}" +
      "#hks-admin-overlay[hidden]{display:none!important}" +
      "#hks-admin{box-sizing:border-box;width:min(850px,100%);max-height:min(90vh,900px);overflow:auto;padding:20px;" +
      "border:1px solid rgba(255,255,255,.2);border-radius:12px;background:#171717;box-shadow:0 12px 50px #000}" +
      "#hks-admin h2{margin:0;font-size:18px;font-weight:600}" +
      "#hks-admin .admin-head,#hks-admin .admin-actions{display:flex;align-items:center;justify-content:space-between;gap:8px}" +
      "#hks-admin .admin-help,#hks-admin .admin-message{color:#aaa}" +
      "#hks-admin .admin-message:empty{display:none}" +
      "#hks-admin label{display:flex;flex-direction:column;gap:5px;margin:12px 0;color:#ccc}" +
      "#hks-admin input,#hks-admin textarea{box-sizing:border-box;width:100%;padding:9px;border:1px solid #444;border-radius:6px;" +
      "background:#101010;color:#eee;font:13px/1.4 ui-monospace,Menlo,monospace}" +
      "#hks-admin textarea{min-height:180px;resize:vertical;overflow-wrap:anywhere}" +
      "#hks-admin .admin-files{display:flex;flex-direction:column;gap:6px;margin:14px 0}" +
      "#hks-admin .admin-file{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px;" +
      "border:1px solid #333;border-radius:6px}" +
      "#hks-admin .admin-file-group{margin:12px 0}" +
      "#hks-admin .admin-file-group>summary{cursor:pointer;padding:9px 0;color:#ddd;font-weight:600}" +
      "#hks-admin .admin-file-group .admin-files{margin:6px 0}" +
      "#hks-admin .admin-file-role{display:block;color:#9ca3af;font-size:12px}" +
      "#hks-admin .admin-file-name{min-width:0;overflow-wrap:anywhere;color:#ddd}" +
      "#hks-admin .admin-file-meta{color:#999;font-size:12px}" +
      "#hks-admin button{cursor:pointer;padding:8px 11px;border:0;border-radius:6px;background:#333;color:#eee;font:inherit}" +
      "#hks-admin button:hover{background:#484848}" +
      "#hks-admin .admin-file button{flex:none;padding:6px 9px}" +
      "#hks-admin .admin-danger{color:#ffb0b0}" +
      "#hks-admin .admin-help{margin:12px 0}" +
      "#hks-admin .admin-editor-tools{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0}" +
      "#hks-admin .admin-editor-tools button[aria-pressed=true]{background:#555}" +
      "#hks-admin .admin-cheats{display:flex;flex-direction:column;gap:10px;margin:12px 0}" +
      "#hks-admin .admin-cheat-group{padding:12px;border:1px solid #333;border-radius:8px;background:#1d1d1d}" +
      "#hks-admin .admin-cheat-group h3{margin:0 0 8px;font-size:15px}" +
      "#hks-admin .admin-cheat-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;border-top:1px solid #333}" +
      "#hks-admin .admin-cheat-name{min-width:0;overflow-wrap:anywhere;color:#ddd}" +
      "#hks-admin .admin-cheat-value{color:#999;font-size:12px}" +
      "#hks-admin .admin-cheat-row input{width:120px;max-width:35%;padding:7px}" +
      "#hks-admin .admin-cheat-row button{flex:none}" +
      "#hks-admin .admin-json-tree{display:flex;flex-direction:column;gap:6px;margin:12px 0}" +
      "#hks-admin .admin-json-node{min-width:0;padding:8px;border:1px solid #333;border-radius:6px;background:#1d1d1d}" +
      "#hks-admin .admin-json-node>summary{cursor:pointer;color:#ddd;overflow-wrap:anywhere}" +
      "#hks-admin .admin-json-children{display:flex;flex-direction:column;gap:6px;margin:8px 0 0 12px}" +
      "#hks-admin .admin-json-value{display:grid;grid-template-columns:minmax(100px,1fr) minmax(120px,2fr) auto;align-items:center;gap:8px}" +
      "#hks-admin .admin-json-label{min-width:0;overflow-wrap:anywhere;color:#ddd}" +
      "#hks-admin .admin-json-input{box-sizing:border-box;min-width:0;width:100%;padding:7px;border:1px solid #444;border-radius:5px;background:#101010;color:#eee;font:inherit}" +
      "#hks-admin .admin-json-input[type=checkbox]{width:18px;height:18px;justify-self:start}" +
      "#hks-admin .admin-json-actions{display:flex;flex-wrap:wrap;gap:5px}" +
      "#hks-admin .admin-json-add{display:grid;grid-template-columns:minmax(90px,1fr) minmax(110px,2fr) auto;gap:6px;margin-top:8px}" +
      "#hks-admin .admin-json-add input{box-sizing:border-box;min-width:0;width:100%;padding:7px;border:1px solid #444;border-radius:5px;background:#101010;color:#eee;font:13px/1.4 ui-monospace,Menlo,monospace}" +
      "#hks-admin .admin-raw[hidden],#hks-admin .admin-json-tree[hidden],#hks-admin .admin-cheats[hidden]{display:none!important}" +
      "@media(max-width:600px){#hks-admin{padding:14px}#hks-admin .admin-file{align-items:flex-start}#hks-admin .admin-json-value{grid-template-columns:1fr auto}#hks-admin .admin-json-label{grid-column:1/-1}#hks-admin .admin-json-add{grid-template-columns:1fr}#hks-admin .admin-actions{flex-wrap:wrap}}"
      : "");
  document.head.appendChild(css);

  var box = document.createElement("div");
  box.id = "hks-login";
  box.hidden = !isBuild;
  box.innerHTML =
    '<div class="row"><span class="status glass" hidden></span>' +
    (isBuild ? '<button class="save glass" type="button" title="Download a save backup">SAVE</button>' +
      '<button class="import glass" type="button" title="Import and replace saves">IMPORT</button>' : '') +
    (isBuild02 ? '<button class="admin glass" type="button" title="Open the save admin menu">ADMIN</button>' : '') +
    '<button class="login glass" type="button" hidden>LOGIN</button></div>' +
    '<form class="glass" hidden autocomplete="on">' +
    '<input name="username" placeholder="Username" autocomplete="username" required>' +
    '<input name="password" type="password" placeholder="Password" autocomplete="current-password" required>' +
    '<button type="submit">LOGIN</button><span class="err"></span></form>';
  var btn = box.querySelector(".login"), saveBtn = box.querySelector(".save"), importBtn = box.querySelector(".import");
  var adminBtn = box.querySelector(".admin");
  var statusEl = box.querySelector(".status");
  var form = box.querySelector("form"), err = box.querySelector(".err");
  var fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".json,application/json";
  fileInput.hidden = true;
  if (isBuild) box.appendChild(fileInput);

  var adminOverlay = null, adminMessage = null, adminFiles = null, adminEditor = null;
  var adminCode = null, adminWorkspace = null, adminEditPath = null, adminContents = null, adminMode = null;
  var adminJsonTree = null, adminCheats = null, adminRaw = null, adminCheatsTab = null;
  var adminFieldsTab = null, adminRawTab = null;
  var adminUnlocked = false, adminSelectedKey = null;
  if (isBuild02) {
    adminOverlay = document.createElement("div");
    adminOverlay.id = "hks-admin-overlay";
    adminOverlay.hidden = true;
    adminOverlay.innerHTML =
      '<section id="hks-admin" role="dialog" aria-modal="true" aria-labelledby="hks-admin-title">' +
      '<div class="admin-head"><h2 id="hks-admin-title">Save Admin</h2>' +
      '<button class="admin-close" type="button" aria-label="Close save admin">Close</button></div>' +
      '<div class="admin-gate"><p>Enter the access code to manage this Build_02 save data.</p>' +
      '<label>Access code<input class="admin-code" type="password" inputmode="numeric" autocomplete="off"></label>' +
      '<button class="admin-unlock" type="button">Unlock</button></div>' +
      '<p class="admin-message" role="status" aria-live="polite"></p>' +
      '<div class="admin-workspace" hidden><p class="admin-help">This menu edits saves already loaded in this browser. Use IMPORT to load a backup first. Silksong .dat saves can be decrypted, edited, and re-encrypted here; use Download .dat to export an original file. Changes are written to this browser and the game reloads to apply them.</p>' +
      '<div class="admin-actions"><button class="admin-refresh" type="button">Refresh files</button>' +
      '<button class="admin-lock" type="button">Lock</button></div>' +
      '<div class="admin-files"></div>' +
      '<div class="admin-editor" hidden><label>File path<input class="admin-path" type="text" readonly></label>' +
      '<div class="admin-editor-tools"><button class="admin-cheats-tab" type="button" aria-pressed="true">Cheat tools</button>' +
      '<button class="admin-fields-tab" type="button" aria-pressed="false">Edit fields</button>' +
      '<button class="admin-raw-tab" type="button" aria-pressed="false">Raw base64</button></div>' +
      '<div class="admin-cheats"></div>' +
      '<div class="admin-json-tree"></div>' +
      '<div class="admin-raw" hidden><label>Contents (base64)<textarea class="admin-contents" spellcheck="false"></textarea></label></div>' +
      '<label>File mode<input class="admin-mode" type="number" step="1"></label>' +
      '<div class="admin-actions"><button class="admin-save" type="button">Save and reload</button>' +
      '<button class="admin-cancel" type="button">Cancel edit</button></div></div>' +
      '</div></section>';
    box.appendChild(adminOverlay);
    adminMessage = adminOverlay.querySelector(".admin-message");
    adminFiles = adminOverlay.querySelector(".admin-files");
    adminEditor = adminOverlay.querySelector(".admin-editor");
    adminCode = adminOverlay.querySelector(".admin-code");
    adminWorkspace = adminOverlay.querySelector(".admin-workspace");
    adminEditPath = adminOverlay.querySelector(".admin-path");
    adminContents = adminOverlay.querySelector(".admin-contents");
    adminMode = adminOverlay.querySelector(".admin-mode");
    adminJsonTree = adminOverlay.querySelector(".admin-json-tree");
    adminCheats = adminOverlay.querySelector(".admin-cheats");
    adminRaw = adminOverlay.querySelector(".admin-raw");
    adminCheatsTab = adminOverlay.querySelector(".admin-cheats-tab");
    adminFieldsTab = adminOverlay.querySelector(".admin-fields-tab");
    adminRawTab = adminOverlay.querySelector(".admin-raw-tab");
  }

  function status(text) { statusEl.textContent = text || ""; statusEl.hidden = !text; }
  function render() {
    btn.textContent = user ? "LOGOUT" : "LOGIN";
    btn.title = user ? "Logged in as " + user : "";
    if (user) form.hidden = true;
  }

  if (isBuild) {
    saveBtn.addEventListener("click", function () {
      saveBtn.disabled = true;
      status("Preparing save backup…");
      Promise.resolve(ready).then(makeBackup).then(function (backup) {
        var blob = new Blob([JSON.stringify(backup)], { type: "application/json" });
        var url = URL.createObjectURL(blob), link = document.createElement("a");
        link.href = url;
        link.download = "silksong-save-" + new Date().toISOString().slice(0, 10) + ".json";
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        status("Save backup downloaded");
      }).catch(function (e) {
        status("Save download failed: " + e.message);
        console.warn("[cloud]", e);
      }).then(function () { saveBtn.disabled = false; });
    });

    importBtn.addEventListener("click", function () {
      fileInput.value = "";
      fileInput.click();
    });

    fileInput.addEventListener("change", function () {
      var file = fileInput.files && fileInput.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onerror = function () { status("Import failed: could not read the selected file"); };
      reader.onload = function () {
        var imported;
        try { imported = parseBackup(String(reader.result)); }
        catch (e) { status("Import failed: " + e.message); return; }
        if (!confirm("Replace the current saves with this backup? Current progress will be overwritten. " +
            (user ? "Your cloud save will also be replaced." : "Only this browser will be updated; log in to update cloud saves."))) return;
        if (replacing) return;
        replacing = true;
        saveBtn.disabled = true;
        importBtn.disabled = true;
        clearTimeout(timer);
        status("Importing save backup…");
        var cloudReplaced = false;
        Promise.resolve(ready).then(function () { return inflight; }).then(function () {
          return user ? replaceCloud(imported.files) : null;
        }).then(function (sha) {
          if (user) {
            cloudReplaced = true;
            baseSha = sha;
            known = imported.files;
            seen = timesOf(imported.files);
          }
          return replaceLocal(imported.entries);
        }).then(function () {
          status(user ? "Backup imported. Reloading…" : "Backup imported locally. Reloading…");
          setTimeout(function () { location.reload(); }, 100);
        }).catch(function (e) {
          if (cloudReplaced) {
            status("Cloud backup imported; reloading to load it…");
            setTimeout(function () { location.reload(); }, 100);
            console.warn("[cloud]", e);
            return;
          }
          replacing = false;
          saveBtn.disabled = false;
          importBtn.disabled = false;
          status("Import failed: " + e.message);
          console.warn("[cloud]", e);
        });
      };
      reader.readAsText(file);
    });
  }

  if (isBuild02) {
    var adminGate = adminOverlay.querySelector(".admin-gate");
    var adminClose = adminOverlay.querySelector(".admin-close");
    var adminUnlock = adminOverlay.querySelector(".admin-unlock");
    var adminRefresh = adminOverlay.querySelector(".admin-refresh");
    var adminLockButton = adminOverlay.querySelector(".admin-lock");
    var adminSave = adminOverlay.querySelector(".admin-save");
    var adminCancel = adminOverlay.querySelector(".admin-cancel");
    var adminJsonData = null, adminHasJson = false, adminEditingRaw = false, adminEncodedDat = false;

    function adminParseSave(bytes) {
      try {
        return {
          data: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
          encodedDat: false,
        };
      } catch (jsonError) {
        if (!window.hksSaveCodec) throw new Error("The .dat save decoder is unavailable");
        try {
          return { data: JSON.parse(window.hksSaveCodec.decode(bytes)), encodedDat: true };
        } catch (datError) {
          throw new Error("This file is neither JSON nor a supported encrypted Silksong .dat save");
        }
      }
    }

    function adminJsonKind(value) {
      if (value === null) return "null";
      if (Array.isArray(value)) return "array";
      return typeof value === "object" ? "object" : typeof value;
    }

    function adminSetJsonValue(path, value) {
      if (!path.length) {
        adminJsonData = value;
        return;
      }
      if (path.length === 2 && path[0] === "playerData" &&
          (path[1] === "maxHealth" || path[1] === "maxHealthBase") &&
          adminJsonData.playerData && typeof adminJsonData.playerData === "object") {
        ["health", "maxHealth", "maxHealthBase", "prevHealth"].forEach(function (key) {
          if (Object.prototype.hasOwnProperty.call(adminJsonData.playerData, key)) {
            adminJsonData.playerData[key] = value;
          }
        });
        return;
      }
      var parent = path.slice(0, -1).reduce(function (node, part) { return node[part]; }, adminJsonData);
      var key = path[path.length - 1];
      if (Array.isArray(parent)) parent[key] = value;
      else Object.defineProperty(parent, key, { value: value, enumerable: true, configurable: true, writable: true });
    }

    function adminWriteSave(entry) {
      return readLocal().then(function (all) {
        var update = {};
        update[adminSelectedKey] = entry;
        var path = adminSelectedKey, slash = path.lastIndexOf("/");
        var folder = path.slice(0, slash + 1), filename = path.slice(slash + 1);
        var match = /^user(\d+)(?:_(.+))?\.dat$/i.exec(filename);
        if (match && !/\.bak/i.test(filename)) {
          var pairedName = match[2] ? "user" + match[1] + ".dat" : null;
          if (!match[2] && adminJsonData && adminJsonData.playerData && adminJsonData.playerData.version) {
            pairedName = "user" + match[1] + "_" + adminJsonData.playerData.version + ".dat";
          }
          var pairedPath = pairedName && folder + pairedName;
          if (pairedPath !== path && pairedPath && all[pairedPath]) {
            update[pairedPath] = {
              timestamp: entry.timestamp,
              mode: Number(all[pairedPath].mode) || entry.mode,
              contents: entry.contents,
            };
          }
        }
        return writeLocal(update);
      });
    }

    function adminRenderJsonNode(label, value, path, depth, count) {
      count.value++;
      var kind = adminJsonKind(value), node;
      if (kind === "object" || kind === "array") {
        node = document.createElement("details");
        node.className = "admin-json-node";
        if (!depth) node.open = true;
        var summary = document.createElement("summary");
        summary.textContent = label + " · " + kind + " (" + (kind === "array" ? value.length : Object.keys(value).length) + ")";
        node.appendChild(summary);
        if (depth >= 25 || count.value >= 3000) {
          var limit = document.createElement("div");
          limit.className = "admin-help";
          limit.textContent = "Nested data is too large to display here; use Raw base64 to edit this file.";
          node.appendChild(limit);
          return node;
        }
        var children = document.createElement("div");
        children.className = "admin-json-children";
        (kind === "array" ? value.map(function (_, index) { return String(index); }) : Object.keys(value)).forEach(function (key) {
          if (count.value >= 3000) return;
          children.appendChild(adminRenderJsonNode(key, value[key], path.concat(kind === "array" ? Number(key) : key), depth + 1, count));
        });
        var add = document.createElement("form");
        add.className = "admin-json-add";
        var field = null;
        if (kind === "object") {
          field = document.createElement("input");
          field.placeholder = "Field name";
          field.setAttribute("aria-label", "New field name");
          add.appendChild(field);
        }
        var valueInput = document.createElement("input");
        valueInput.placeholder = "Value as JSON";
        valueInput.setAttribute("aria-label", kind === "array" ? "New array item as JSON" : "New field value as JSON");
        add.appendChild(valueInput);
        var addButton = document.createElement("button");
        addButton.type = "submit";
        addButton.textContent = kind === "array" ? "Add item" : "Add field";
        add.appendChild(addButton);
        add.addEventListener("submit", function (event) {
          event.preventDefault();
          var parsed;
          try { parsed = JSON.parse(valueInput.value); }
          catch (error) {
            adminMessage.textContent = "New value must be valid JSON (for example: \"value\", 1, true, or {}).";
            return;
          }
          if (kind === "array") value.push(parsed);
          else {
            var name = field.value;
            if (!name) {
              adminMessage.textContent = "Enter a field name.";
              field.focus();
              return;
            }
            if (Object.prototype.hasOwnProperty.call(value, name)) {
              adminMessage.textContent = "That field already exists.";
              field.focus();
              return;
            }
            Object.defineProperty(value, name, { value: parsed, enumerable: true, configurable: true, writable: true });
          }
          adminMessage.textContent = "";
          adminRenderJsonTree();
        });
        children.appendChild(add);
        node.appendChild(children);
        if (path.length) {
          var remove = document.createElement("button");
          remove.type = "button";
          remove.className = "admin-danger";
          remove.textContent = "Remove";
          remove.addEventListener("click", function (event) {
            event.preventDefault();
            event.stopPropagation();
            if (!confirm("Remove this " + (kind === "array" ? "array item" : "field") + "?\n\n" + label)) return;
            var parent = path.slice(0, -1).reduce(function (current, part) { return current[part]; }, adminJsonData);
            if (Array.isArray(parent)) parent.splice(path[path.length - 1], 1);
            else delete parent[path[path.length - 1]];
            adminRenderJsonTree();
          });
          children.insertBefore(remove, children.firstChild);
        }
        return node;
      }

      node = document.createElement("div");
      node.className = "admin-json-node admin-json-value";
      var name = document.createElement("span");
      name.className = "admin-json-label";
      name.textContent = label + " · " + kind;
      var input = document.createElement("input");
      input.className = "admin-json-input";
      if (kind === "boolean") {
        input.type = "checkbox";
        input.checked = value;
      } else {
        input.type = kind === "number" ? "number" : "text";
        input.value = kind === "null" ? "" : String(value);
        input.placeholder = kind === "null" ? "Replace null with text" : "";
        if (kind === "number") input.step = "any";
      }
      var actions = document.createElement("div");
      actions.className = "admin-json-actions";
      var change = document.createElement("button");
      change.type = "button";
      change.textContent = "Change";
      change.addEventListener("click", function () {
        var next = input.type === "checkbox" ? input.checked :
          kind === "number" ? Number(input.value) : input.value;
        if (kind === "number" && (!input.value.trim() || !Number.isFinite(next))) {
          adminMessage.textContent = "Enter a finite number for " + label + ".";
          input.focus();
          return;
        }
        adminSetJsonValue(path, next);
        adminMessage.textContent = "";
        adminRenderJsonTree();
      });
      actions.appendChild(change);
      if (path.length) {
        var removeValue = document.createElement("button");
        removeValue.type = "button";
        removeValue.className = "admin-danger";
        removeValue.textContent = "Remove";
        removeValue.addEventListener("click", function () {
          if (!confirm("Remove this field?\n\n" + label)) return;
          var parent = path.slice(0, -1).reduce(function (current, part) { return current[part]; }, adminJsonData);
          if (Array.isArray(parent)) parent.splice(path[path.length - 1], 1);
          else delete parent[path[path.length - 1]];
          adminRenderJsonTree();
        });
        actions.appendChild(removeValue);
      }
      node.appendChild(name);
      node.appendChild(input);
      node.appendChild(actions);
      return node;
    }

    function adminRenderJsonTree() {
      adminJsonTree.textContent = "";
      adminJsonTree.appendChild(adminRenderJsonNode("Save data", adminJsonData, [], 0, { value: 0 }));
      adminRenderCheats();
    }

    function adminWalkJson(node, path, visit, depth, count) {
      if (node === null || typeof node !== "object") {
        visit(node, path);
        return;
      }
      if (depth >= 25 || count.value >= 3000) return;
      Object.keys(node).forEach(function (key) {
        if (count.value >= 3000) return;
        count.value++;
        adminWalkJson(node[key], path.concat(Array.isArray(node) ? Number(key) : key), visit, depth + 1, count);
      });
    }

    function adminDisplayPath(path) {
      return path.reduce(function (name, part) {
        return name + (typeof part === "number" ? "[" + part + "]" : (name ? "." : "") + part);
      }, "");
    }

    function adminRenderCheats() {
      adminCheats.textContent = "";
      if (!adminHasJson) {
        var unsupported = document.createElement("section");
        unsupported.className = "admin-cheat-group";
        var title = document.createElement("h3");
        title.textContent = "Cheat tools unavailable for this file";
        unsupported.appendChild(title);
        var explanation = document.createElement("p");
        explanation.className = "admin-help";
        explanation.textContent = "This file is not decoded JSON or a supported Silksong .dat save. Raw base64 editing remains available.";
        unsupported.appendChild(explanation);
        adminCheats.appendChild(unsupported);
        return;
      }
      var invincibility = [], resources = [], progress = [], count = { value: 0 };
      adminWalkJson(adminJsonData, [], function (value, path) {
        if (!path.length) return;
        var key = String(path[path.length - 1]);
        var item = { value: value, path: path, name: adminDisplayPath(path) };
        if (typeof value === "boolean" && /invinc|invulner|god.?mode|damage.?immune|no.?damage/i.test(key)) {
          invincibility.push(item);
        } else if (typeof value === "number" && /health|(?:^|[^a-z])hp(?:$|[^a-z])|silk|geo|currency|money|coin/i.test(key)) {
          resources.push(item);
        } else if (typeof value === "boolean" && /unlock|quest|ability|tool|crest|item|charm|permit/i.test(key)) {
          progress.push(item);
        }
      }, 0, count);

      function group(title, description) {
        var section = document.createElement("section");
        section.className = "admin-cheat-group";
        var heading = document.createElement("h3");
        heading.textContent = title;
        section.appendChild(heading);
        if (description) {
          var help = document.createElement("p");
          help.className = "admin-help";
          help.textContent = description;
          section.appendChild(help);
        }
        adminCheats.appendChild(section);
        return section;
      }

      var invGroup = group("Invincibility", "This changes the saved isInvincible flag. Changes are applied after the game reloads.");
      if (!invincibility.length) {
        var unavailable = document.createElement("button");
        unavailable.type = "button";
        unavailable.disabled = true;
        unavailable.textContent = "No invincibility flag in this save";
        invGroup.appendChild(unavailable);
        var explanation = document.createElement("p");
        explanation.className = "admin-help";
        explanation.textContent = "No invincibility flag was found in the decoded save.";
        invGroup.appendChild(explanation);
      } else {
        invincibility.forEach(function (item) {
          var row = document.createElement("div");
          row.className = "admin-cheat-row";
          var name = document.createElement("span");
          name.className = "admin-cheat-name";
          name.textContent = item.name + " · " + (item.value ? "On" : "Off");
          var enable = document.createElement("button");
          enable.type = "button";
          enable.textContent = item.value ? "Already on" : "Enable";
          enable.disabled = item.value;
          enable.addEventListener("click", function () {
            if (!confirm("Enable this saved invincibility flag and reload the game?\n\n" + item.name)) return;
            adminSetJsonValue(item.path, true);
            adminPersistJson();
          });
          row.appendChild(name);
          row.appendChild(enable);
          invGroup.appendChild(row);
        });
      }

      var resourceGroup = group("Resources", "Quickly change recognized health, silk, and currency values. Changes save and reload the game.");
      var player = adminJsonData.playerData;
      if (player && typeof player === "object" &&
          (typeof player.maxHealth === "number" || typeof player.maxHealthBase === "number")) {
        var healthRow = document.createElement("div");
        healthRow.className = "admin-cheat-row";
        var healthName = document.createElement("span");
        healthName.className = "admin-cheat-name";
        healthName.textContent = "Max and current player health · " +
          (player.maxHealth == null ? player.maxHealthBase : player.maxHealth);
        var healthInput = document.createElement("input");
        healthInput.type = "number";
        healthInput.step = "1";
        healthInput.value = String(player.maxHealth == null ? player.maxHealthBase : player.maxHealth);
        healthInput.setAttribute("aria-label", "Set max and current player health");
        var healthApply = document.createElement("button");
        healthApply.type = "button";
        healthApply.textContent = "Set health";
        healthApply.addEventListener("click", function () {
          var next = Number(healthInput.value);
          if (!healthInput.value.trim() || !Number.isSafeInteger(next) || next < 1) {
            adminMessage.textContent = "Enter a whole number of health points greater than zero.";
            healthInput.focus();
            return;
          }
          if (!confirm("Set current and maximum player health to " + next + " and reload the game?")) return;
          ["health", "maxHealth", "maxHealthBase", "prevHealth"].forEach(function (key) {
            if (Object.prototype.hasOwnProperty.call(player, key)) player[key] = next;
          });
          adminPersistJson();
        });
        healthRow.appendChild(healthName);
        healthRow.appendChild(healthInput);
        healthRow.appendChild(healthApply);
        resourceGroup.appendChild(healthRow);
      }
      if (!resources.length) {
        var noResources = document.createElement("p");
        noResources.className = "admin-help";
        noResources.textContent = "No matching health, silk, or currency fields were found.";
        resourceGroup.appendChild(noResources);
      } else {
        resources.forEach(function (item) {
          if (item.path.length === 2 && item.path[0] === "playerData" &&
              ["health", "maxHealth", "maxHealthBase", "prevHealth"].indexOf(item.path[1]) >= 0) return;
          var row = document.createElement("div");
          row.className = "admin-cheat-row";
          var name = document.createElement("span");
          name.className = "admin-cheat-name";
          name.textContent = item.name + " · " + item.value;
          var input = document.createElement("input");
          input.type = "number";
          input.step = "any";
          input.value = String(item.value);
          input.setAttribute("aria-label", "New value for " + item.name);
          var apply = document.createElement("button");
          apply.type = "button";
          apply.textContent = "Set";
          apply.addEventListener("click", function () {
            var next = Number(input.value);
            if (!input.value.trim() || !Number.isFinite(next)) {
              adminMessage.textContent = "Enter a finite number for " + item.name + ".";
              input.focus();
              return;
            }
            if (!confirm("Set this save value and reload the game?\n\n" + item.name + " = " + next)) return;
            adminSetJsonValue(item.path, next);
            adminPersistJson();
          });
          row.appendChild(name);
          row.appendChild(input);
          row.appendChild(apply);
          resourceGroup.appendChild(row);
        });
      }

      var progressGroup = group("Progress and equipment flags", "Enable or disable matching boolean fields already present in this save.");
      if (!progress.length) {
        var noProgress = document.createElement("p");
        noProgress.className = "admin-help";
        noProgress.textContent = "No matching progress or equipment flags were found.";
        progressGroup.appendChild(noProgress);
      } else {
        progress.forEach(function (item) {
          var row = document.createElement("div");
          row.className = "admin-cheat-row";
          var name = document.createElement("span");
          name.className = "admin-cheat-name";
          name.textContent = item.name + " · " + (item.value ? "On" : "Off");
          var toggle = document.createElement("button");
          toggle.type = "button";
          toggle.textContent = item.value ? "Disable" : "Enable";
          toggle.addEventListener("click", function () {
            if (!confirm((item.value ? "Disable" : "Enable") + " this saved flag and reload the game?\n\n" + item.name)) return;
            adminSetJsonValue(item.path, !item.value);
            adminPersistJson();
          });
          row.appendChild(name);
          row.appendChild(toggle);
          progressGroup.appendChild(row);
        });
      }
    }

    function adminPersistJson() {
      if (!adminSelectedKey || !mine(adminSelectedKey) || !adminHasJson) {
        adminMessage.textContent = "Select a JSON save file before using cheat tools.";
        return;
      }
      var modeText = adminMode.value.trim(), mode = Number(modeText);
      if (!modeText || !Number.isSafeInteger(mode)) {
        adminMessage.textContent = "File mode must be a whole number.";
        return;
      }
      var contents;
      try {
        var json = JSON.stringify(adminJsonData);
        contents = adminEncodedDat ? window.hksSaveCodec.encode(json) : new TextEncoder().encode(json);
      } catch (error) {
        adminShowError(error);
        return;
      }
      var entry = { timestamp: new Date(), mode: mode, contents: contents };
      adminMessage.textContent = "Writing save file…";
      Promise.resolve(ready).then(function () { return adminWriteSave(entry); })
        .then(adminFinishChange, adminShowError);
    }

    function adminSelectView(view) {
      if (view === "raw" && !adminEditingRaw && adminHasJson) {
        try {
          var json = JSON.stringify(adminJsonData);
          adminContents.value = toB64(adminEncodedDat
            ? window.hksSaveCodec.encode(json)
            : new TextEncoder().encode(json));
        } catch (error) {
          adminMessage.textContent = "Could not encode the save: " + error.message;
          return;
        }
      } else if (view !== "raw" && adminEditingRaw && adminHasJson) {
        try {
          var parsed = adminParseSave(fromB64(adminContents.value.trim()));
          adminJsonData = parsed.data;
          adminEncodedDat = parsed.encodedDat;
          adminHasJson = true;
        } catch (error) {
          adminMessage.textContent = "Fields view needs valid JSON or a supported .dat save: " + error.message;
          return;
        }
        adminRenderJsonTree();
      }
      adminEditingRaw = view === "raw";
      adminRaw.hidden = view !== "raw";
      adminJsonTree.hidden = view !== "fields";
      adminCheats.hidden = view !== "cheats";
      adminCheatsTab.setAttribute("aria-pressed", String(view === "cheats"));
      adminFieldsTab.setAttribute("aria-pressed", String(view === "fields"));
      adminRawTab.setAttribute("aria-pressed", String(view === "raw"));
      adminMessage.textContent = "";
    }

    function adminLock() {
      adminUnlocked = false;
      adminSelectedKey = null;
      adminJsonData = null;
      adminHasJson = false;
      adminEncodedDat = false;
      adminCode.value = "";
      adminGate.hidden = false;
      adminWorkspace.hidden = true;
      adminEditor.hidden = true;
      adminMessage.textContent = "";
    }

    function adminLoadFiles() {
      if (!adminUnlocked) return;
      adminMessage.textContent = "Reading save files…";
      adminFiles.textContent = "";
      adminEditor.hidden = true;
      Promise.resolve(ready).then(readLocal).then(function (all) {
        var keys = Object.keys(all).filter(function (key) {
          return mine(key) && (Number(all[key].mode) & 0xF000) !== 0x4000;
        });
        adminFiles.textContent = "";
        if (!keys.length) {
          adminMessage.textContent = "No save files found for this build yet.";
          return;
        }
        adminMessage.textContent = "";
        var groups = [
          { title: "Player saves", help: "Edit the versioned file for this build. The matching userN.dat compatibility copy is updated with it.", test: function (name) { return /^user\d+(?:_[^/]+)?\.dat$/i.test(name); }, open: true },
          { title: "Settings and shared data", help: "PlayerPrefs and shared.dat are settings/shared state, not the player progress save.", test: function (name) { return name === "PlayerPrefs" || name === "shared.dat"; }, open: true },
          { title: "Backups and restore points", help: "Automatic recovery copies. Usually leave these alone; they are not the active player save.", test: function (name, key) { return /\.bak\d*$/i.test(name) || /\/Restore_Points[^/]*\//i.test(key); }, open: false },
          { title: "Other files", help: "Additional game data files.", test: function () { return true; }, open: false },
        ];
        var grouped = groups.map(function (group) {
          return { definition: group, keys: [] };
        });
        keys.forEach(function (key) {
          var filename = key.slice(key.lastIndexOf("/") + 1);
          for (var i = 0; i < grouped.length; i++) {
            if (grouped[i].definition.test(filename, key)) {
              grouped[i].keys.push(key);
              break;
            }
          }
        });
        grouped.forEach(function (group) {
          if (!group.keys.length) return;
          group.keys.sort(function (a, b) {
            var aName = a.slice(a.lastIndexOf("/") + 1), bName = b.slice(b.lastIndexOf("/") + 1);
            var aVersioned = /^user\d+_[^/]+\.dat$/i.test(aName), bVersioned = /^user\d+_[^/]+\.dat$/i.test(bName);
            return Number(bVersioned) - Number(aVersioned) || aName.localeCompare(bName);
          });
          var details = document.createElement("details");
          details.className = "admin-file-group";
          details.open = group.definition.open;
          var summary = document.createElement("summary");
          summary.textContent = group.definition.title + " (" + group.keys.length + ")";
          details.appendChild(summary);
          var help = document.createElement("p");
          help.className = "admin-help";
          help.textContent = group.definition.help;
          details.appendChild(help);
          var rows = document.createElement("div");
          rows.className = "admin-files";
          details.appendChild(rows);
          adminFiles.appendChild(details);
          group.keys.forEach(function (key) {
          var entry = all[key], row = document.createElement("div");
          var info = document.createElement("div"), name = document.createElement("div");
          var meta = document.createElement("div"), edit = document.createElement("button");
          var size = bytesOf(entry.contents || new Uint8Array(0)).byteLength;
          var filename = key.slice(key.lastIndexOf("/") + 1);
          row.className = "admin-file";
          info.className = "admin-file-info";
          name.className = "admin-file-name";
          name.textContent = filename;
          if (/^user\d+_[^/]+\.dat$/i.test(filename)) {
            var role = document.createElement("span");
            role.className = "admin-file-role";
            role.textContent = "Version-specific player save";
            name.appendChild(role);
          } else if (/^user\d+\.dat$/i.test(filename)) {
            var legacyRole = document.createElement("span");
            legacyRole.className = "admin-file-role";
            legacyRole.textContent = "Compatibility copy; kept in sync with its versioned save";
            name.appendChild(legacyRole);
          } else if (/\.bak\d*$/i.test(filename) || /\/Restore_Points[^/]*\//i.test(key)) {
            var backupRole = document.createElement("span");
            backupRole.className = "admin-file-role";
            backupRole.textContent = "Automatic backup / restore data";
            name.appendChild(backupRole);
          }
          meta.className = "admin-file-meta";
          meta.textContent = size + " bytes · mode " + Number(entry.mode || 0) +
            " · " + new Date(time(entry.timestamp)).toLocaleString();
          edit.type = "button";
          edit.textContent = "Edit";
          edit.addEventListener("click", function () {
            adminSelectedKey = key;
            adminEditPath.value = key;
            adminContents.value = toB64(entry.contents || new Uint8Array(0));
            adminMode.value = String(Number(entry.mode) || 0);
            adminEditor.hidden = false;
            adminEditingRaw = false;
            try {
              var parsed = adminParseSave(bytesOf(entry.contents || new Uint8Array(0)));
              adminJsonData = parsed.data;
              adminEncodedDat = parsed.encodedDat;
              adminHasJson = true;
              adminFieldsTab.hidden = false;
              adminJsonTree.hidden = false;
              adminRenderJsonTree();
              adminCheatsTab.hidden = false;
              adminSelectView("cheats");
            } catch (error) {
              adminJsonData = null;
              adminHasJson = false;
              adminEncodedDat = false;
              adminJsonTree.textContent = "This file is neither JSON nor a supported encrypted Silksong .dat save.";
              adminJsonTree.hidden = true;
              adminFieldsTab.hidden = true;
              adminCheatsTab.hidden = false;
              adminRenderCheats();
              adminSelectView("cheats");
            }
          });
          info.appendChild(name);
          info.appendChild(meta);
          row.appendChild(info);
          row.appendChild(edit);
          if ((Number(entry.mode) & 0xF000) === 0x8000) {
            var download = document.createElement("button");
            var downloadName = filename.replace(/[^A-Za-z0-9._-]/g, "_") || "save.dat";
            download.type = "button";
            download.textContent = /\.dat$/i.test(downloadName) ? "Download .dat" : "Download";
            download.title = "Download the original save file bytes";
            download.addEventListener("click", function () {
              var blob = new Blob([bytesOf(entry.contents || new Uint8Array(0))], { type: "application/octet-stream" });
              var url = URL.createObjectURL(blob), link = document.createElement("a");
              link.href = url;
              link.download = downloadName;
              document.body.appendChild(link);
              link.click();
              link.remove();
              setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
            });
            row.appendChild(download);
          }
          var remove = document.createElement("button");
          remove.type = "button";
          remove.className = "admin-danger";
          remove.textContent = "Delete";
          remove.addEventListener("click", function () {
            if (!confirm("Delete this save file and reload the game?\n\n" + key)) return;
            adminMessage.textContent = "Deleting save file…";
            Promise.resolve(ready).then(function () { return deleteLocal([key]); })
              .then(adminFinishChange, adminShowError);
          });
          row.appendChild(remove);
          rows.appendChild(row);
          });
        });
      }).catch(adminShowError);
    }

    function adminShowError(error) {
      adminMessage.textContent = "Save admin failed: " + error.message;
      console.warn("[save admin]", error);
    }

    function adminFinishChange() {
      adminMessage.textContent = "Save updated. Syncing when possible, then reloading…";
      var flush = window.hksCloudFlush ? window.hksCloudFlush() : Promise.resolve();
      Promise.resolve(flush).then(function () { location.reload(); }, adminShowError);
    }

    function adminUnlockNow() {
      if (adminCode.value.trim() !== "26842") {
        adminMessage.textContent = "Incorrect access code.";
        adminCode.value = "";
        adminCode.focus();
        return;
      }
      adminUnlocked = true;
      adminGate.hidden = true;
      adminWorkspace.hidden = false;
      adminLoadFiles();
    }

    adminBtn.addEventListener("click", function () {
      adminLock();
      adminOverlay.hidden = false;
      adminCode.focus();
    });
    adminClose.addEventListener("click", function () {
      adminOverlay.hidden = true;
      adminLock();
    });
    adminOverlay.addEventListener("click", function (event) {
      if (event.target === adminOverlay) {
        adminOverlay.hidden = true;
        adminLock();
      }
    });
    adminUnlock.addEventListener("click", adminUnlockNow);
    adminCode.addEventListener("keydown", function (event) {
      if (event.key === "Enter") adminUnlockNow();
    });
    adminRefresh.addEventListener("click", adminLoadFiles);
    adminLockButton.addEventListener("click", adminLock);
    adminCancel.addEventListener("click", function () {
      adminSelectedKey = null;
      adminEditor.hidden = true;
    });
    adminCheatsTab.addEventListener("click", function () { adminSelectView("cheats"); });
    adminFieldsTab.addEventListener("click", function () { adminSelectView("fields"); });
    adminRawTab.addEventListener("click", function () { adminSelectView("raw"); adminContents.focus(); });
    adminSave.addEventListener("click", function () {
      if (!adminSelectedKey || !mine(adminSelectedKey)) {
        adminMessage.textContent = "Select a save file from this build first.";
        return;
      }
      var modeText = adminMode.value.trim(), mode = Number(modeText), contents;
      if (!modeText || !Number.isSafeInteger(mode)) {
        adminMessage.textContent = "File mode must be a whole number.";
        return;
      }
      try {
        if (adminEditingRaw) contents = fromB64(adminContents.value.trim());
        else {
          var json = JSON.stringify(adminJsonData);
          contents = adminEncodedDat ? window.hksSaveCodec.encode(json) : new TextEncoder().encode(json);
        }
      } catch (error) {
        adminMessage.textContent = adminEditingRaw
          ? "Contents must be valid base64."
          : "Could not encode the save data: " + error.message;
        return;
      }
      if (!confirm("Replace this save file's contents and reload the game?\n\n" + adminSelectedKey)) return;
      var entry = { timestamp: new Date(), mode: mode, contents: contents };
      adminMessage.textContent = "Writing save file…";
      Promise.resolve(ready).then(function () { return adminWriteSave(entry); })
        .then(adminFinishChange, adminShowError);
    });
  }

  // Unity listens for keys on window (capture phase) and calls preventDefault, which blocks typing in the
  // panel's inputs. This script runs before the Unity loader, so a capture listener on window added here
  // runs first and keeps key events aimed at the panel away from the game.
  ["keydown", "keyup", "keypress"].forEach(function (t) {
    window.addEventListener(t, function (e) {
      if (e.target && e.target.nodeType === 1 && box.contains(e.target)) {
        if (t === "keydown" && e.key === "Escape" && isBuild02 && !adminOverlay.hidden) {
          adminOverlay.hidden = true;
          adminLock();
        }
        e.stopImmediatePropagation();
      }
    }, true);
  });

  btn.addEventListener("click", function () {
    if (!user) {
      form.hidden = !form.hidden;
      if (!form.hidden) form.username.focus();
      return;
    }
    if (!confirm("Log out? Your saves stay on this device; cloud sync stops.")) return;
    push().then(function () { return api("logout", { method: "POST" }); }).then(function () {
      user = null; lastSig = null; merged = false; baseSha = null; known = null; seen = null; status(""); render();
    });
  });

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    err.textContent = "";
    api("login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.username.value, password: form.password.value }),
    }).then(function (data) {
      user = data.user;
      form.reset();
      render();
      // A running game would overwrite merged saves: reload so they are merged before it starts.
      if (isBuild) { status("Loading cloud saves…"); location.reload(); return; }
      status("Logged in");   // the home page has no game folder: saves sync on the build pages
    }).catch(function (e2) { err.textContent = e2.message; });
  });

  function mount() { document.body.appendChild(box); }
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);

  // ---------- start ----------
  // Resolves when the game may start: saves merged (other builds' folders, and the cloud when logged
  // in), or the server did not answer in time.
  var ready = api("me").then(function (data) {
    box.hidden = false;
    btn.hidden = false;
    user = data.user;
    render();
  }, function (e) { console.warn("[cloud]", e); }).then(function () {
    if (!isBuild) return;
    if (user) status("Syncing…");
    return pull(!!user).then(function (r) {
      var parts = [];
      if (r.from.cloud) parts.push(r.from.cloud + " from cloud");
      if (r.from.build) parts.push(r.from.build + " from another build");
      if (r.cloudError) { status("Cloud sync failed" + (parts.length ? " · loaded " + parts.join(", ") : "")); console.warn("[cloud]", r.cloudError); }
      else if (r.ahead) { status("Uploading this device's newer saves…"); schedule(); }
      else if (parts.length) status("Loaded " + parts.join(", "));
      else if (user) status("Cloud saves up to date");
    });
  }).catch(function (e) {
    if (user) status("Cloud sync failed");
    console.warn("[cloud]", e);
  });
  var timeout = new Promise(function (resolve) { setTimeout(function () { late = isBuild; resolve(); }, 15000); });
  window.hksCloudReady = Promise.race([ready, timeout]);

  if (isBuild) {
    ready.then(function () {
      setInterval(function () { push(); }, 60000);   // each upload is a commit
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") push(true); });
      window.addEventListener("pagehide", function () { push(true); });
    });
  }
})();
