/* =====================================================================
   Revision Tracker — Token-Gated Client Application
   - No repository data or notes are bundled in this app
   - Unlocks only after authenticating against the GitHub REST API
   - Syncs cycle progress across devices using a private (secret) Gist
   - Remember-token toggle: localStorage (persistent) or sessionStorage
   ===================================================================== */

(() => {
  "use strict";

  const SESSION_CFG_KEY = "rev_tracker_cfg_v2";
  const LOCAL_CFG_KEY = "rev_tracker_cfg_v2";
  const PROGRESS_KEY = "rev_tracker_progress_v2";
  const PENDING_SYNC_KEY = "rev_tracker_pending_sync_v2";
  const THEME_KEY = "rev_tracker_theme";
  const FONT_SCALE_KEY = "rev_tracker_font_scale_v2";
  const CODE_WRAP_KEY = "rev_tracker_code_wrap_v2";
  const GIST_FILENAME = "revision-progress.json";
  const GIST_DESCRIPTION = "Revision tracker progress";
  const IDB_NAME = "rev_tracker_offline_v1";
  const IDB_VERSION = 1;

  const CODE_EXTS = new Set(["cpp", "cc", "cxx", "c", "h", "hpp", "py", "java", "js", "ts", "go", "rs"]);
  const IGNORE_ROOT = new Set(["readme.md", ".gitignore", "license", "license.md"]);

  // Runtime memory (never rendered before unlock)
  const contentCache = new Map();
  let session = null; // { repo, branch, token, gistId, remember }
  let problems = [];
  let isUnlocked = false;
  let activeReaderId = null;
  let activeReaderTab = 0;
  let lastUndoSnapshot = null;
  let gistSaveTimer = null;
  let dbPromise = null;
  let prefetchToken = 0;
  let readerFontScale = 1;
  let codeWrapEnabled = true;

  let progress = defaultProgress();

  function defaultProgress() {
    return {
      updatedAt: 0,
      cycleNumber: 1,
      queue: [],
      revisedInCycle: {}, // { [id]: "YYYY-MM-DD" }
      hardIds: [], // starred / hard items revisited sooner
      skippedToday: { date: todayISO(), ids: [] },
      lastCompletedId: null,
      history: [], // [{ id, title, folder, number, date, timestamp, cycle }]
      dailyTarget: 2,
      todayTopic: "all",
      queueTopic: "all"
    };
  }

  // ===================================================================
  // Storage Helpers (Token Respects "Remember token" Toggle)
  // ===================================================================

  function loadStoredConfig() {
    try {
      const fromSession = sessionStorage.getItem(SESSION_CFG_KEY);
      if (fromSession) return JSON.parse(fromSession);
      const fromLocal = localStorage.getItem(LOCAL_CFG_KEY);
      if (fromLocal) return JSON.parse(fromLocal);
    } catch {
      // ignore storage errors
    }
    return null;
  }

  function saveStoredConfig(cfg) {
    sessionStorage.removeItem(SESSION_CFG_KEY);
    localStorage.removeItem(LOCAL_CFG_KEY);
    const payload = JSON.stringify({
      repo: cfg.repo,
      branch: cfg.branch,
      token: cfg.token,
      gistId: cfg.gistId || "",
      remember: Boolean(cfg.remember)
    });
    if (cfg.remember) {
      localStorage.setItem(LOCAL_CFG_KEY, payload);
    } else {
      sessionStorage.setItem(SESSION_CFG_KEY, payload);
    }
  }

  function clearStoredConfig() {
    sessionStorage.removeItem(SESSION_CFG_KEY);
    localStorage.removeItem(LOCAL_CFG_KEY);
  }

  function hasPendingGistSync() {
    try {
      return localStorage.getItem(PENDING_SYNC_KEY) === "1";
    } catch {
      return false;
    }
  }

  function setPendingGistSync(flag) {
    try {
      if (flag) localStorage.setItem(PENDING_SYNC_KEY, "1");
      else localStorage.removeItem(PENDING_SYNC_KEY);
    } catch {
      // ignore
    }
  }

  // ===================================================================
  // IndexedDB Offline Cache (Trees & File Contents)
  // ===================================================================

  function openOfflineDb() {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === "undefined") {
      return Promise.resolve(null);
    }
    dbPromise = new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const timer = setTimeout(() => done(null), 1500);
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("trees")) {
            db.createObjectStore("trees", { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains("files")) {
            db.createObjectStore("files", { keyPath: "key" });
          }
        };
        req.onsuccess = () => {
          clearTimeout(timer);
          done(req.result);
        };
        req.onerror = () => {
          clearTimeout(timer);
          done(null);
        };
        req.onblocked = () => {
          clearTimeout(timer);
          done(null);
        };
      } catch {
        clearTimeout(timer);
        done(null);
      }
    });
    return dbPromise;
  }

  function idbGet(storeName, key) {
    return openOfflineDb().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readonly");
          const req = tx.objectStore(storeName).get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    });
  }

  function idbPut(storeName, value) {
    return openOfflineDb().then((db) => {
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(storeName, "readwrite");
          const req = tx.objectStore(storeName).put(value);
          req.onsuccess = () => resolve(true);
          req.onerror = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    });
  }

  async function getCachedTree(repo, branch) {
    const rec = await idbGet("trees", `${repo}:${branch}`);
    return rec && Array.isArray(rec.problems) ? rec.problems : null;
  }

  async function saveCachedTree(repo, branch, problemsList) {
    await idbPut("trees", {
      key: `${repo}:${branch}`,
      problems: problemsList,
      updatedAt: Date.now()
    });
  }

  async function getCachedFileRecord(repo, branch, path) {
    return idbGet("files", `${repo}:${branch}:${path}`);
  }

  async function saveCachedFileRecord(repo, branch, path, content, sha = "") {
    await idbPut("files", {
      key: `${repo}:${branch}:${path}`,
      content,
      sha: sha || "",
      updatedAt: Date.now()
    });
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let idx = 0;
    let val = bytes;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return `${val < 10 && idx > 0 ? val.toFixed(1) : Math.round(val)} ${units[idx]}`;
  }

  async function getCachedFilesStats() {
    const empty = { count: 0, bytes: 0, notesCount: 0, notesBytes: 0, codeCount: 0, codeBytes: 0, byFolder: [] };
    const db = await openOfflineDb();
    if (!db) return empty;

    const pathMeta = new Map();
    for (const p of problems) {
      for (const f of p.files) {
        pathMeta.set(f.path, { folder: p.folder, kind: f.kind });
      }
    }
    const prefix = session ? `${session.repo}:${session.branch}:` : "";

    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const timer = setTimeout(() => done(empty), 2000);

      try {
        const tx = db.transaction("files", "readonly");
        const store = tx.objectStore("files");
        const req = store.openCursor();
        let count = 0;
        let bytes = 0;
        let notesCount = 0;
        let notesBytes = 0;
        let codeCount = 0;
        let codeBytes = 0;
        const folderMap = new Map();

        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            clearTimeout(timer);
            const byFolder = [...folderMap.entries()]
              .map(([folder, stats]) => ({ folder, ...stats }))
              .sort((a, b) => b.bytes - a.bytes || a.folder.localeCompare(b.folder));
            done({ count, bytes, notesCount, notesBytes, codeCount, codeBytes, byFolder });
            return;
          }

          const rec = cursor.value || {};
          const content = rec.content;
          const size = typeof content === "string" ? new Blob([content]).size : 0;
          const key = String(rec.key || "");
          const relPath = prefix && key.startsWith(prefix)
            ? key.slice(prefix.length)
            : key.split(":").slice(2).join(":") || key;

          const meta = pathMeta.get(relPath);
          const isMd = meta ? meta.kind === "md" : /\.md$/i.test(relPath);
          const folder = meta
            ? meta.folder
            : (relPath.includes("/") ? relPath.split("/").slice(0, -1).join(" / ") : "General");

          count += 1;
          bytes += size;
          if (isMd) {
            notesCount += 1;
            notesBytes += size;
          } else {
            codeCount += 1;
            codeBytes += size;
          }

          const prev = folderMap.get(folder) || { count: 0, bytes: 0 };
          prev.count += 1;
          prev.bytes += size;
          folderMap.set(folder, prev);

          cursor.continue();
        };
        req.onerror = () => {
          clearTimeout(timer);
          done(empty);
        };
      } catch {
        clearTimeout(timer);
        done(empty);
      }
    });
  }

  async function clearCachedFilesStore() {
    const db = await openOfflineDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction("files", "readwrite");
        tx.objectStore("files").clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async function getSwCacheCount() {
    if (typeof caches === "undefined") return 0;
    try {
      const names = await caches.keys();
      let total = 0;
      for (const name of names) {
        const c = await caches.open(name);
        const keys = await c.keys();
        total += keys.length;
      }
      return total;
    } catch {
      return 0;
    }
  }

  async function renderStorageStats() {
    const summaryEl = document.getElementById("storage-summary");
    const breakdownEl = document.getElementById("storage-breakdown");
    if (!summaryEl) return;

    const [fileStats, swCount] = await Promise.all([
      getCachedFilesStats(),
      getSwCacheCount()
    ]);

    let localBytes = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const v = localStorage.getItem(k) || "";
        localBytes += (k.length + v.length) * 2;
      }
    } catch {
      // ignore
    }

    let originUsageText = "—";
    let originQuotaText = "";
    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await Promise.race([
          navigator.storage.estimate(),
          new Promise((r) => setTimeout(() => r(null), 1500))
        ]);
        if (est && typeof est.usage === "number") {
          originUsageText = formatBytes(est.usage);
          if (typeof est.quota === "number") {
            originQuotaText = `of ${formatBytes(est.quota)}`;
          }
        }
      } catch {
        // ignore
      }
    }

    summaryEl.textContent =
      `Total browser origin storage: ${originUsageText}${originQuotaText ? ` (${originQuotaText})` : ""}`;

    if (!breakdownEl) return;
    const totalFiles = problems.reduce((sum, p) => sum + p.files.length, 0);

    breakdownEl.innerHTML = `
      <div class="storage-cat-grid">
        <div class="storage-cat-card">
          <span class="storage-cat-label">Markdown notes</span>
          <span class="storage-cat-value">${formatBytes(fileStats.notesBytes)}</span>
          <span class="storage-cat-sub">${fileStats.notesCount} cached file${fileStats.notesCount === 1 ? "" : "s"}</span>
        </div>
        <div class="storage-cat-card">
          <span class="storage-cat-label">Code files</span>
          <span class="storage-cat-value">${formatBytes(fileStats.codeBytes)}</span>
          <span class="storage-cat-sub">${fileStats.codeCount} cached file${fileStats.codeCount === 1 ? "" : "s"}</span>
        </div>
        <div class="storage-cat-card">
          <span class="storage-cat-label">Progress &amp; settings</span>
          <span class="storage-cat-value">${formatBytes(localBytes)}</span>
          <span class="storage-cat-sub">${progress.history.length} history entries</span>
        </div>
        <div class="storage-cat-card">
          <span class="storage-cat-label">Offline app shell</span>
          <span class="storage-cat-value">${swCount} assets</span>
          <span class="storage-cat-sub">${fileStats.count}${totalFiles ? ` / ${totalFiles}` : ""} repo files ready</span>
        </div>
      </div>
      ${
        fileStats.byFolder.length > 0
          ? `<div class="storage-folder-list">
              ${fileStats.byFolder
                .map(
                  (f) => `
                <div class="storage-folder-row">
                  <span class="storage-folder-name">${escapeHtml(f.folder)}</span>
                  <span class="storage-folder-meta">${f.count} file${f.count === 1 ? "" : "s"} · ${formatBytes(f.bytes)}</span>
                </div>`
                )
                .join("")}
            </div>`
          : ""
      }
    `;
  }

  function loadLocalProgress() {
    try {
      const raw = localStorage.getItem(PROGRESS_KEY);
      if (!raw) return defaultProgress();
      return normalizeProgress(JSON.parse(raw));
    } catch {
      return defaultProgress();
    }
  }

  function normalizeProgress(obj) {
    const base = defaultProgress();
    const merged = { ...base, ...(obj || {}) };
    merged.revisedInCycle = merged.revisedInCycle || {};
    merged.queue = Array.isArray(merged.queue) ? merged.queue : [];
    merged.hardIds = Array.isArray(merged.hardIds) ? merged.hardIds : [];
    merged.history = Array.isArray(merged.history) ? merged.history : [];
    merged.skippedToday = merged.skippedToday && merged.skippedToday.date
      ? merged.skippedToday
      : { date: todayISO(), ids: [] };
    merged.dailyTarget = Math.max(1, Math.min(30, Number(merged.dailyTarget) || 2));
    return merged;
  }

  function saveProgress(syncRemote = true) {
    progress.updatedAt = Date.now();
    try {
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(progress));
    } catch {
      // ignore
    }
    if (syncRemote && isUnlocked && session && session.token) {
      if (navigator.onLine) {
        setPendingGistSync(true);
        scheduleGistPush();
      } else {
        setPendingGistSync(true);
        setSyncIndicator("Offline · Pending sync");
      }
    }
  }

  // ===================================================================
  // Date & Formatting Utilities
  // ===================================================================

  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function offsetDateISO(baseISO, deltaDays) {
    const [y, m, d] = baseISO.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + deltaDays);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  }

  function formatDisplayDate(iso) {
    const today = todayISO();
    if (iso === today) return "Today";
    if (iso === offsetDateISO(today, -1)) return "Yesterday";
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: y !== new Date().getFullYear() ? "numeric" : undefined
    });
  }

  function formatFinishDate(daysFromToday) {
    const dt = new Date();
    dt.setDate(dt.getDate() + daysFromToday);
    return dt.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: dt.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined
    });
  }

  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit"
    });
  }

  function shuffle(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function humanizeFilename(name) {
    const noExt = name.replace(/\.[^.]+$/, "");
    const stripped = noExt.replace(/^\d+[\s_-]*/, "");
    const words = stripped.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    if (!words) return noExt;
    return words
      .split(" ")
      .map((w) => (/^(bst|dp|dfs|bfs|stl|lca|gcd|lcm|kmp|dsu)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
  }

  function normalizeRepo(input) {
    return String(input || "")
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
  }

  // ===================================================================
  // Repository Tree Grouping (by folder + leading number)
  // ===================================================================

  function parseRepoFiles(entries) {
    const groups = new Map();

    for (const item of entries) {
      const rawPath = typeof item === "string" ? item : item.path;
      const sha = typeof item === "string" ? "" : (item.sha || "");
      const cleanPath = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!cleanPath || cleanPath.startsWith(".git/")) continue;

      const parts = cleanPath.split("/");
      const filename = parts[parts.length - 1];
      if (filename.startsWith(".")) continue;
      if (parts.length === 1 && IGNORE_ROOT.has(filename.toLowerCase())) continue;

      const extMatch = filename.match(/\.([^.]+)$/);
      if (!extMatch) continue;
      const ext = extMatch[1].toLowerCase();
      const isMd = ext === "md";
      const isCode = CODE_EXTS.has(ext);
      if (!isMd && !isCode) continue;

      const folder = parts.length > 1 ? parts.slice(0, -1).join(" / ") : "General";
      const numMatch = filename.match(/^(\d+)[\s_-]+/);
      const num = numMatch ? parseInt(numMatch[1], 10) : null;
      const key = num !== null ? `${folder}::${num}` : `${folder}::${filename.toLowerCase()}`;

      if (!groups.has(key)) {
        groups.set(key, { id: key, folder, number: num, notes: [], codes: [] });
      }

      const entry = groups.get(key);
      const fileObj = { name: filename, path: cleanPath, ext, kind: isMd ? "md" : "code", sha };
      if (isMd) entry.notes.push(fileObj);
      else entry.codes.push(fileObj);
    }

    const result = [];
    for (const g of groups.values()) {
      g.notes.sort((a, b) => a.name.localeCompare(b.name));
      g.codes.sort((a, b) => a.name.localeCompare(b.name));

      let title = "";
      if (g.codes.length === 1) {
        title = humanizeFilename(g.codes[0].name);
      } else if (g.codes.length > 1) {
        title = g.codes.map((c) => humanizeFilename(c.name)).join(" · ");
      } else if (g.notes.length > 0) {
        const label = humanizeFilename(g.notes[0].name);
        title = /^(note|node|notes)$/i.test(label)
          ? `${g.folder} #${g.number ?? ""}`.trim()
          : label;
      }

      result.push({
        id: g.id,
        folder: g.folder,
        number: g.number,
        title,
        files: [...g.notes, ...g.codes]
      });
    }

    result.sort((a, b) => {
      if (a.folder !== b.folder) return a.folder.localeCompare(b.folder);
      if (a.number !== null && b.number !== null) return a.number - b.number;
      if (a.number !== null) return -1;
      if (b.number !== null) return 1;
      return a.title.localeCompare(b.title);
    });

    return result;
  }

  function reconcileQueueWithProblems() {
    const validIds = new Set(problems.map((p) => p.id));
    progress.queue = progress.queue.filter((id) => validIds.has(id));
    progress.hardIds = progress.hardIds.filter((id) => validIds.has(id));
    for (const id of Object.keys(progress.revisedInCycle)) {
      if (!validIds.has(id)) delete progress.revisedInCycle[id];
    }

    const known = new Set([...progress.queue, ...Object.keys(progress.revisedInCycle)]);
    const brandNew = problems.map((p) => p.id).filter((id) => !known.has(id));
    for (const id of brandNew) {
      const insertAt = Math.floor(Math.random() * (progress.queue.length + 1));
      progress.queue.splice(insertAt, 0, id);
    }

    if (progress.queue.length === 0 && problems.length > 0) {
      startNextCycle(Object.keys(progress.revisedInCycle).length > 0, false);
    }

    return brandNew.length;
  }

  // ===================================================================
  // GitHub API: Repository Fetch + Private Gist Sync
  // ===================================================================

  function ghHeaders(token, accept = "application/vnd.github+json") {
    return {
      Accept: accept,
      Authorization: `Bearer ${token}`
    };
  }

  function isAuthOrRepoError(err) {
    return Boolean(err && (err.status === 401 || err.status === 403 || err.status === 404));
  }

  async function fetchRepoTree(cfg) {
    const url = `https://api.github.com/repos/${cfg.repo}/git/trees/${encodeURIComponent(cfg.branch)}?recursive=1`;
    const res = await fetch(url, { headers: ghHeaders(cfg.token) });
    if (!res.ok) {
      let msg = `GitHub API error (${res.status}).`;
      if (res.status === 401) msg = "Invalid or expired GitHub token.";
      else if (res.status === 403) msg = "Access denied. Check Contents: Read-only permission for this repo.";
      else if (res.status === 404) msg = "Repository or branch not found, or token lacks access.";
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const entries = (data.tree || [])
      .filter((i) => i.type === "blob")
      .map((i) => ({ path: i.path, sha: i.sha || "" }));
    const parsed = parseRepoFiles(entries);
    if (parsed.length === 0) {
      throw new Error("Authenticated, but no markdown or code files were found on that branch.");
    }
    return parsed;
  }

  async function fetchFileFromNetwork(fileObj, cfg = session) {
    const encoded = fileObj.path.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${cfg.repo}/contents/${encoded}?ref=${encodeURIComponent(cfg.branch)}`;
    const res = await fetch(url, { headers: ghHeaders(cfg.token, "application/vnd.github.raw+json") });
    if (!res.ok) throw new Error(`Could not load ${fileObj.name} (${res.status}).`);
    return res.text();
  }

  async function fetchFileContent(fileObj) {
    const key = `${session.repo}:${session.branch}:${fileObj.path}`;
    if (contentCache.has(key)) return contentCache.get(key);

    // Check persistent IndexedDB offline cache
    const cached = await getCachedFileRecord(session.repo, session.branch, fileObj.path);
    if (cached && typeof cached.content === "string") {
      // Use cache immediately when offline or when SHA matches
      if (!navigator.onLine || !fileObj.sha || cached.sha === fileObj.sha) {
        contentCache.set(key, cached.content);
        return cached.content;
      }
    }

    if (!navigator.onLine) {
      if (cached && typeof cached.content === "string") {
        contentCache.set(key, cached.content);
        return cached.content;
      }
      throw new Error(`Offline: "${fileObj.name}" has not been cached yet.`);
    }

    try {
      const text = await fetchFileFromNetwork(fileObj, session);
      contentCache.set(key, text);
      await saveCachedFileRecord(session.repo, session.branch, fileObj.path, text, fileObj.sha);
      return text;
    } catch (err) {
      if (cached && typeof cached.content === "string") {
        contentCache.set(key, cached.content);
        return cached.content;
      }
      throw err;
    }
  }

  async function prefetchRepoFiles(problemsList, cfg) {
    if (!navigator.onLine || !cfg || !cfg.token) return;
    const token = ++prefetchToken;
    const allFiles = [];
    for (const p of problemsList) {
      for (const f of p.files) allFiles.push(f);
    }

    const toFetch = [];
    for (const f of allFiles) {
      if (token !== prefetchToken || !isUnlocked || !navigator.onLine) return;
      const cached = await getCachedFileRecord(cfg.repo, cfg.branch, f.path);
      if (!cached || (f.sha && cached.sha !== f.sha)) {
        toFetch.push(f);
      }
    }

    if (toFetch.length === 0) return;

    let done = 0;
    const concurrency = 4;
    let index = 0;

    async function worker() {
      while (index < toFetch.length) {
        if (token !== prefetchToken || !isUnlocked || !navigator.onLine) return;
        const f = toFetch[index++];
        try {
          const text = await fetchFileFromNetwork(f, cfg);
          const key = `${cfg.repo}:${cfg.branch}:${f.path}`;
          contentCache.set(key, text);
          await saveCachedFileRecord(cfg.repo, cfg.branch, f.path, text, f.sha);
        } catch {
          // Ignore individual file errors; reader will retry on demand
        }
        done += 1;
        if (token === prefetchToken && isUnlocked && done % 5 === 0) {
          setSyncIndicator(`Caching offline (${done}/${toFetch.length})…`);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, toFetch.length) }, worker));
    if (token === prefetchToken && isUnlocked) {
      updateOnlineSyncIndicator();
      renderStorageStats();
    }
  }

  function updateOnlineSyncIndicator() {
    if (!navigator.onLine) {
      setSyncIndicator(hasPendingGistSync() ? "Offline · Pending sync" : "Offline · Cached");
    } else if (hasPendingGistSync()) {
      setSyncIndicator("Pending sync…");
    } else if (session && session.gistId) {
      setSyncIndicator("Gist synced");
    } else {
      setSyncIndicator("Synced");
    }
  }

  async function findOrPullGist(cfg) {
    try {
      let gistId = (cfg.gistId || "").trim();

      if (!gistId) {
        const listRes = await fetch("https://api.github.com/gists?per_page=30", {
          headers: ghHeaders(cfg.token)
        });
        if (!listRes.ok) return { gistId: "", remote: null, supported: false };
        const gists = await listRes.json();
        const found = (gists || []).find((g) => g.files && g.files[GIST_FILENAME]);
        if (found) gistId = found.id;
      }

      if (!gistId) {
        return { gistId: "", remote: null, supported: true };
      }

      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        headers: ghHeaders(cfg.token)
      });
      if (!res.ok) return { gistId, remote: null, supported: false };

      const gist = await res.json();
      const file = gist.files && gist.files[GIST_FILENAME];
      if (!file || !file.content) return { gistId, remote: null, supported: true };

      const parsed = normalizeProgress(JSON.parse(file.content));
      return { gistId, remote: parsed, supported: true };
    } catch {
      return { gistId: cfg.gistId || "", remote: null, supported: false };
    }
  }

  async function pushProgressToGist() {
    if (!session || !session.token) return false;
    if (!navigator.onLine) {
      setPendingGistSync(true);
      setSyncIndicator("Offline · Pending sync");
      return false;
    }
    setSyncIndicator("Syncing Gist…");
    try {
      const payload = {
        description: GIST_DESCRIPTION,
        public: false,
        files: {
          [GIST_FILENAME]: {
            content: JSON.stringify(progress, null, 2)
          }
        }
      };

      if (session.gistId) {
        const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(session.gistId)}`, {
          method: "PATCH",
          headers: { ...ghHeaders(session.token), "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (!res.ok) {
          setSyncIndicator("Gist sync unavailable");
          return false;
        }
        setPendingGistSync(false);
        setSyncIndicator("Gist synced");
        return true;
      }

      const res = await fetch("https://api.github.com/gists", {
        method: "POST",
        headers: { ...ghHeaders(session.token), "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        setSyncIndicator("Local only (add Gists permission)");
        return false;
      }
      const created = await res.json();
      session.gistId = created.id;
      saveStoredConfig(session);
      renderSettings();
      setPendingGistSync(false);
      setSyncIndicator("Gist synced");
      return true;
    } catch {
      if (!navigator.onLine) {
        setPendingGistSync(true);
        setSyncIndicator("Offline · Pending sync");
      } else {
        setSyncIndicator("Gist sync failed");
      }
      return false;
    }
  }

  function scheduleGistPush() {
    if (gistSaveTimer) clearTimeout(gistSaveTimer);
    if (!navigator.onLine) {
      setPendingGistSync(true);
      setSyncIndicator("Offline · Pending sync");
      return;
    }
    setSyncIndicator("Pending sync…");
    gistSaveTimer = setTimeout(() => {
      pushProgressToGist();
    }, 900);
  }

  function setSyncIndicator(text) {
    const el = document.getElementById("sync-indicator");
    if (el) el.textContent = text;
  }

  // ===================================================================
  // Unlock / Lock Flow (Online + Offline-First)
  // ===================================================================

  async function unlockFromCache(cfg) {
    const repo = normalizeRepo(cfg.repo);
    const branch = (cfg.branch || "main").trim() || "main";
    const token = (cfg.token || "").trim();
    const remember = Boolean(cfg.remember);
    if (!repo || !token) return null;

    const cachedProblems = await getCachedTree(repo, branch);
    if (!cachedProblems || cachedProblems.length === 0) return null;

    session = { repo, branch, token, gistId: (cfg.gistId || "").trim(), remember };
    problems = cachedProblems;
    progress = loadLocalProgress();
    contentCache.clear();
    reconcileQueueWithProblems();
    isUnlocked = true;
    saveProgress(false);

    updateOnlineSyncIndicator();
    showUnlockedShell();
    renderAll();
    return { total: problems.length, added: 0, offline: true };
  }

  async function unlockAndSync(cfg) {
    const repo = normalizeRepo(cfg.repo);
    const branch = (cfg.branch || "main").trim() || "main";
    const token = (cfg.token || "").trim();
    const remember = Boolean(cfg.remember);

    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new Error("Enter repository in owner/repo format.");
    }
    if (!token) {
      throw new Error("A valid GitHub token is required.");
    }

    const nextCfg = { repo, branch, token, gistId: (cfg.gistId || "").trim(), remember };

    // If offline, try unlocking from cached tree in IndexedDB
    if (!navigator.onLine) {
      const offlineRes = await unlockFromCache(nextCfg);
      if (offlineRes) {
        saveStoredConfig(nextCfg);
        return offlineRes;
      }
      throw new Error("You are offline and no cached notes exist yet. Connect once to sync.");
    }

    let fetchedProblems;
    try {
      fetchedProblems = await fetchRepoTree(nextCfg);
    } catch (err) {
      if (!isAuthOrRepoError(err)) {
        const offlineRes = await unlockFromCache(nextCfg);
        if (offlineRes) {
          saveStoredConfig(nextCfg);
          return offlineRes;
        }
      }
      throw err;
    }

    await saveCachedTree(repo, branch, fetchedProblems);

    // Pull progress from private Gist (or keep local if newer / pending offline sync)
    const localProg = loadLocalProgress();
    const pendingLocal = hasPendingGistSync();
    const gistResult = await findOrPullGist(nextCfg);
    if (gistResult.gistId) nextCfg.gistId = gistResult.gistId;

    if (gistResult.remote && !pendingLocal && (gistResult.remote.updatedAt || 0) >= (localProg.updatedAt || 0)) {
      progress = gistResult.remote;
    } else if (gistResult.remote && (gistResult.remote.updatedAt || 0) > (localProg.updatedAt || 0)) {
      progress = gistResult.remote;
    } else {
      progress = localProg;
    }

    session = nextCfg;
    problems = fetchedProblems;
    contentCache.clear();
    saveStoredConfig(session);

    const addedCount = reconcileQueueWithProblems();
    isUnlocked = true;
    saveProgress(false);

    // Ensure private Gist exists / stays up to date
    if (gistResult.supported) {
      if (pendingLocal || !gistResult.remote || (progress.updatedAt || 0) > (gistResult.remote.updatedAt || 0)) {
        await pushProgressToGist();
      } else {
        setPendingGistSync(false);
        setSyncIndicator("Gist synced");
      }
    } else {
      setSyncIndicator("Local only (add Gists permission)");
    }

    showUnlockedShell();
    renderAll();

    // Background-cache all notes & code files for full offline access
    prefetchRepoFiles(problems, session);

    return { total: problems.length, added: addedCount, offline: false };
  }

  function lockApp() {
    clearStoredConfig();
    setPendingGistSync(false);
    prefetchToken += 1;
    if (gistSaveTimer) clearTimeout(gistSaveTimer);
    session = null;
    problems = [];
    contentCache.clear();
    isUnlocked = false;
    activeReaderId = null;

    document.getElementById("reader-modal").hidden = true;
    document.body.style.overflow = "";
    document.getElementById("app-shell").hidden = true;
    document.getElementById("lock-screen").hidden = false;

    // Clear sensitive input values
    document.getElementById("unlock-token").value = "";
    document.getElementById("gh-token").value = "";
    setStatus("unlock-status", "Locked. Token cleared from this browser.", "");
  }

  function showUnlockedShell() {
    document.getElementById("lock-screen").hidden = true;
    document.getElementById("app-shell").hidden = false;
  }

  // ===================================================================
  // Shuffled Cycle + Hard Priority Engine
  // ===================================================================

  function startNextCycle(increment = true, persist = true) {
    if (increment && Object.keys(progress.revisedInCycle).length > 0) {
      progress.cycleNumber += 1;
    }
    progress.revisedInCycle = {};
    let ids = shuffle(problems.map((p) => p.id));
    if (ids.length > 1 && progress.lastCompletedId && ids[0] === progress.lastCompletedId) {
      const swapIdx = 1 + Math.floor(Math.random() * (ids.length - 1));
      [ids[0], ids[swapIdx]] = [ids[swapIdx], ids[0]];
    }
    progress.queue = ids;
    progress.skippedToday = { date: todayISO(), ids: [] };
    if (persist) saveProgress(true);
  }

  function ensureSkippedDate() {
    const today = todayISO();
    if (!progress.skippedToday || progress.skippedToday.date !== today) {
      progress.skippedToday = { date: today, ids: [] };
    }
  }

  function isHard(problemId) {
    return progress.hardIds.includes(problemId);
  }

  function toggleHard(problemId) {
    const idx = progress.hardIds.indexOf(problemId);
    let nowHard = false;
    if (idx >= 0) {
      progress.hardIds.splice(idx, 1);
    } else {
      progress.hardIds.push(problemId);
      nowHard = true;
    }
    saveProgress(true);
    renderAll();
    if (activeReaderId === problemId) {
      document.getElementById("reader-hard-btn").classList.toggle("is-hard", nowHard);
    }
    showToast(nowHard ? "Marked as hard — will revisit sooner." : "Removed hard mark.", false);
  }

  function getCandidateQueue() {
    const topic = progress.todayTopic || "all";
    if (topic === "all") return progress.queue;
    const allowed = new Set(problems.filter((p) => p.folder === topic).map((p) => p.id));
    return progress.queue.filter((id) => allowed.has(id));
  }

  function getCurrentPick() {
    if (problems.length === 0) return null;
    if (progress.queue.length === 0) {
      startNextCycle(true, true);
    }
    ensureSkippedDate();
    const candidates = getCandidateQueue();
    if (candidates.length === 0) return null;
    const skipped = new Set(progress.skippedToday.ids);
    const nextId = candidates.find((id) => !skipped.has(id)) || candidates[0];
    return problems.find((p) => p.id === nextId) || null;
  }

  function markRevised(problemId) {
    const problem = problems.find((p) => p.id === problemId);
    if (!problem) return;

    lastUndoSnapshot = JSON.stringify(progress);

    const today = todayISO();
    const hard = isHard(problemId);
    progress.revisedInCycle[problemId] = today;
    progress.queue = progress.queue.filter((id) => id !== problemId);
    progress.lastCompletedId = problemId;

    // Hard items are re-queued sooner inside the current cycle (3 slots ahead)
    let requeuedSoon = false;
    if (hard && progress.queue.length >= 2) {
      const insertAt = Math.min(3, progress.queue.length);
      progress.queue.splice(insertAt, 0, problemId);
      requeuedSoon = true;
    }

    progress.history.unshift({
      id: problem.id,
      title: problem.title,
      folder: problem.folder,
      number: problem.number,
      date: today,
      timestamp: Date.now(),
      cycle: progress.cycleNumber
    });
    if (progress.history.length > 1000) progress.history.length = 1000;

    let completedCycle = false;
    if (progress.queue.length === 0 && problems.length > 0) {
      completedCycle = true;
      startNextCycle(true, true);
    } else {
      saveProgress(true);
    }

    renderAll();

    if (completedCycle) {
      showToast(`Cycle ${progress.cycleNumber - 1} complete! Starting Cycle ${progress.cycleNumber}.`, true);
    } else if (requeuedSoon) {
      showToast(`Revised "${problem.title}" (hard — queued again soon).`, true);
    } else {
      showToast(`Marked "${problem.title}" as revised.`, true);
    }
  }

  function unmarkRevisedInCycle(problemId) {
    if (!progress.revisedInCycle[problemId]) return;
    delete progress.revisedInCycle[problemId];
    if (!progress.queue.includes(problemId)) {
      progress.queue.unshift(problemId);
    }
    saveProgress(true);
    renderAll();
    showToast("Moved back to remaining queue.", false);
  }

  function skipCurrentPick() {
    const current = getCurrentPick();
    const candidates = getCandidateQueue();
    if (!current || candidates.length <= 1) {
      showToast("Only one remaining item matches this topic filter.", false);
      return;
    }
    ensureSkippedDate();
    if (!progress.skippedToday.ids.includes(current.id)) {
      progress.skippedToday.ids.push(current.id);
    }
    const remainingUnskipped = candidates.filter((id) => !progress.skippedToday.ids.includes(id));
    if (remainingUnskipped.length === 0) {
      progress.skippedToday.ids = [current.id];
    }
    saveProgress(false);
    renderToday();
  }

  function undoLastRevision() {
    if (!lastUndoSnapshot) return;
    progress = normalizeProgress(JSON.parse(lastUndoSnapshot));
    lastUndoSnapshot = null;
    saveProgress(true);
    renderAll();
    showToast("Revision undone.", false);
  }

  function getTodayCount() {
    const today = todayISO();
    return progress.history.filter((h) => h.date === today).length;
  }

  function getStreak() {
    const activeDates = new Set(progress.history.map((h) => h.date));
    if (activeDates.size === 0) return 0;
    const today = todayISO();
    let cursor = activeDates.has(today) ? today : offsetDateISO(today, -1);
    let streak = 0;
    while (activeDates.has(cursor)) {
      streak += 1;
      cursor = offsetDateISO(cursor, -1);
    }
    return streak;
  }

  function getGithubFileUrl(filePath) {
    if (!session || !session.repo) return null;
    const encoded = filePath.split("/").map(encodeURIComponent).join("/");
    return `https://github.com/${session.repo}/blob/${encodeURIComponent(session.branch)}/${encoded}`;
  }

  // ===================================================================
  // Rendering
  // ===================================================================

  function renderAll() {
    if (!isUnlocked) return;
    renderToday();
    renderQueue();
    renderHistory();
    renderSettings();
  }

  function renderToday() {
    const topics = [...new Set(problems.map((p) => p.folder))].sort();
    const topicSelect = document.getElementById("today-topic-filter");
    if (progress.todayTopic !== "all" && !topics.includes(progress.todayTopic)) {
      progress.todayTopic = "all";
    }
    topicSelect.innerHTML =
      `<option value="all">All topics</option>` +
      topics.map((t) => `<option value="${escapeHtml(t)}" ${t === progress.todayTopic ? "selected" : ""}>${escapeHtml(t)}</option>`).join("");

    const total = problems.length;
    const revisedCount = Object.keys(progress.revisedInCycle).length;
    const remaining = progress.queue.length;
    const todayCount = getTodayCount();
    const target = Math.max(1, Number(progress.dailyTarget) || 1);

    document.getElementById("cycle-pill").textContent = `Cycle ${progress.cycleNumber}`;
    document.getElementById("today-ratio").textContent = `${todayCount} / ${target}`;
    document.getElementById("today-progress-fill").style.width = `${Math.min(100, (todayCount / target) * 100)}%`;
    document.getElementById("streak-value").textContent = String(getStreak());
    document.getElementById("total-revisions-value").textContent = String(progress.history.length);

    document.getElementById("cycle-ratio").textContent = `${revisedCount} / ${total}`;
    document.getElementById("cycle-progress-fill").style.width = total > 0 ? `${(revisedCount / total) * 100}%` : "0%";

    document.getElementById("pace-input").value = String(target);
    document.getElementById("pace-slider").value = String(Math.min(15, target));

    const remainingTodayQuota = Math.max(0, target - todayCount);
    const daysLeft = remaining === 0 ? 0 : Math.ceil(remaining / target);
    const finishOffset = remaining === 0
      ? 0
      : todayCount >= target
        ? daysLeft
        : Math.max(0, Math.ceil((remaining - remainingTodayQuota) / target));

    document.getElementById("eta-days").textContent = String(daysLeft);
    document.getElementById("eta-unit").textContent = daysLeft === 1 ? "day left" : "days left";
    document.getElementById("eta-date").textContent = remaining === 0
      ? "Cycle complete!"
      : finishOffset === 0
        ? "Estimated finish: Today"
        : `Estimated finish: ${formatFinishDate(finishOffset)}`;
    document.getElementById("eta-breakdown").textContent = `${remaining} remaining at ${target}/day`;

    const goalCard = document.getElementById("goal-card");
    goalCard.hidden = !(todayCount >= target && total > 0);
    if (todayCount >= target) {
      document.getElementById("goal-card-text").textContent =
        `You revised ${todayCount} today (target: ${target}). Stop here or keep going.`;
    }

    const pick = getCurrentPick();
    const pickFolder = document.getElementById("pick-folder");
    const pickNum = document.getElementById("pick-num");
    const pickTitle = document.getElementById("pick-title");
    const pickMeta = document.getElementById("pick-meta");
    const chipsEl = document.getElementById("pick-files");
    const hardBtn = document.getElementById("pick-hard-btn");
    const ghLink = document.getElementById("github-link-btn");
    const openBtn = document.getElementById("open-note-btn");
    const doneBtn = document.getElementById("mark-done-btn");
    const skipBtn = document.getElementById("skip-btn");

    if (!pick) {
      pickFolder.textContent = progress.todayTopic === "all" ? "Complete" : progress.todayTopic;
      pickNum.textContent = "";
      pickTitle.textContent = progress.todayTopic === "all"
        ? "All items revised!"
        : `All items in "${progress.todayTopic}" are done for this cycle.`;
      pickMeta.textContent = "Switch the topic filter back to All topics to continue.";
      chipsEl.innerHTML = "";
      hardBtn.hidden = true;
      ghLink.hidden = true;
      openBtn.disabled = true;
      doneBtn.disabled = true;
      skipBtn.disabled = true;
    } else {
      openBtn.disabled = false;
      doneBtn.disabled = false;
      skipBtn.disabled = false;
      hardBtn.hidden = false;

      pickFolder.textContent = pick.folder;
      pickNum.textContent = pick.number !== null ? `#${pick.number}` : "";
      pickTitle.textContent = pick.title;

      const hard = isHard(pick.id);
      hardBtn.classList.toggle("is-hard", hard);
      document.getElementById("pick-hard-label").textContent = hard ? "Hard" : "Star";

      const mdCount = pick.files.filter((f) => f.kind === "md").length;
      const codeCount = pick.files.filter((f) => f.kind === "code").length;
      const parts = [];
      if (mdCount) parts.push(`${mdCount} note${mdCount > 1 ? "s" : ""}`);
      if (codeCount) parts.push(`${codeCount} code file${codeCount > 1 ? "s" : ""}`);
      if (hard) parts.push("Prioritized (revisits sooner)");
      pickMeta.textContent = parts.join(" · ");

      chipsEl.innerHTML = pick.files
        .map(
          (f, idx) => `
          <button type="button" class="file-chip" data-open-idx="${idx}">
            <span class="file-chip-dot ${f.kind === "code" ? "code" : ""}"></span>
            ${escapeHtml(f.name)}
          </button>`
        )
        .join("");

      chipsEl.querySelectorAll(".file-chip").forEach((btn) => {
        btn.addEventListener("click", () => openReader(pick.id, Number(btn.dataset.openIdx)));
      });

      const firstUrl = pick.files[0] ? getGithubFileUrl(pick.files[0].path) : null;
      if (firstUrl) {
        ghLink.href = firstUrl;
        ghLink.hidden = false;
      } else {
        ghLink.hidden = true;
      }
    }

    const todayEntries = progress.history.filter((h) => h.date === todayISO());
    document.getElementById("today-log-count").textContent = String(todayEntries.length);
    const todayLogEl = document.getElementById("today-log-list");
    if (todayEntries.length === 0) {
      todayLogEl.innerHTML = `<p class="empty-inline">Nothing revised yet today.</p>`;
    } else {
      todayLogEl.innerHTML = todayEntries
        .map(
          (h) => `
          <div class="log-row">
            <div class="log-row-main">
              <span class="problem-num">${h.number !== null ? `#${h.number}` : "·"}</span>
              <span class="log-row-title">${escapeHtml(h.title)}</span>
            </div>
            <span class="log-row-topic">${escapeHtml(h.folder)} · ${formatTime(h.timestamp)}</span>
          </div>`
        )
        .join("");
    }

    const hardItems = progress.hardIds
      .map((id) => problems.find((p) => p.id === id))
      .filter(Boolean);
    document.getElementById("today-hard-count").textContent = String(hardItems.length);
    const todayHardEl = document.getElementById("today-hard-list");
    if (hardItems.length === 0) {
      todayHardEl.innerHTML = `<p class="empty-inline">No starred items yet. Tap Star on any problem to revisit it sooner.</p>`;
    } else {
      todayHardEl.innerHTML = hardItems
        .map(
          (p) => `
          <div class="log-row">
            <div class="log-row-main">
              <span class="problem-num">${p.number !== null ? `#${p.number}` : "·"}</span>
              <span class="log-row-title">${escapeHtml(p.title)}</span>
            </div>
            <div class="log-row-actions">
              <span class="log-row-topic">${escapeHtml(p.folder)}</span>
              <button type="button" class="icon-btn star-icon-btn is-hard" data-hard-unstar="${escapeHtml(p.id)}" title="Remove star" aria-label="Remove star">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </button>
              <button type="button" class="btn-subtle" data-hard-open="${escapeHtml(p.id)}">Open</button>
            </div>
          </div>`
        )
        .join("");

      todayHardEl.querySelectorAll("[data-hard-unstar]").forEach((btn) => {
        btn.addEventListener("click", () => toggleHard(btn.dataset.hardUnstar));
      });
      todayHardEl.querySelectorAll("[data-hard-open]").forEach((btn) => {
        btn.addEventListener("click", () => openReader(btn.dataset.hardOpen, 0));
      });
    }
  }

  function renderQueue() {
    const topics = [...new Set(problems.map((p) => p.folder))].sort();
    document.getElementById("queue-summary").textContent =
      `${problems.length} item${problems.length === 1 ? "" : "s"} across ${topics.length} topic${topics.length === 1 ? "" : "s"}`;

    const topicSelect = document.getElementById("queue-topic-filter");
    if (progress.queueTopic !== "all" && !topics.includes(progress.queueTopic)) {
      progress.queueTopic = "all";
    }
    topicSelect.innerHTML =
      `<option value="all">All topics</option>` +
      topics.map((t) => `<option value="${escapeHtml(t)}" ${t === progress.queueTopic ? "selected" : ""}>${escapeHtml(t)}</option>`).join("");

    const topicBars = document.getElementById("topic-bars");
    topicBars.innerHTML = topics
      .map((topic) => {
        const items = problems.filter((p) => p.folder === topic);
        const done = items.filter((p) => progress.revisedInCycle[p.id]).length;
        const hardCount = items.filter((p) => isHard(p.id)).length;
        const pct = items.length ? Math.round((done / items.length) * 100) : 0;
        return `
          <button type="button" class="topic-card ${topic === progress.queueTopic ? "selected" : ""}" data-topic="${escapeHtml(topic)}">
            <div class="topic-card-top">
              <span class="topic-card-name">${escapeHtml(topic)}</span>
              <span class="topic-card-count">${done}/${items.length}${hardCount ? `<span class="topic-card-hard">★${hardCount}</span>` : ""}</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width:${pct}%"></div>
            </div>
          </button>`;
      })
      .join("");

    topicBars.querySelectorAll(".topic-card").forEach((card) => {
      card.addEventListener("click", () => {
        const t = card.dataset.topic;
        progress.queueTopic = progress.queueTopic === t ? "all" : t;
        renderQueue();
      });
    });

    const query = (document.getElementById("queue-search").value || "").trim().toLowerCase();
    const statusFilter = document.getElementById("queue-status-filter").value;

    const totalHard = problems.filter((p) => isHard(p.id)).length;
    const starredBtn = document.getElementById("queue-starred-btn");
    const starredLabel = document.getElementById("queue-starred-label");
    if (starredLabel) starredLabel.textContent = `Starred (${totalHard})`;
    if (starredBtn) {
      const active = statusFilter === "hard";
      starredBtn.classList.toggle("is-hard", active);
      starredBtn.setAttribute("aria-pressed", String(active));
    }

    const filtered = problems.filter((p) => {
      if (progress.queueTopic !== "all" && p.folder !== progress.queueTopic) return false;
      const isRevised = Boolean(progress.revisedInCycle[p.id]);
      const hard = isHard(p.id);
      if (statusFilter === "remaining" && isRevised) return false;
      if (statusFilter === "revised" && !isRevised) return false;
      if (statusFilter === "hard" && !hard) return false;
      if (query) {
        const hay = `${p.folder} ${p.number ?? ""} ${p.title} ${p.files.map((f) => f.name).join(" ")}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const listEl = document.getElementById("queue-list");
    if (filtered.length === 0) {
      listEl.innerHTML = `<p class="empty-inline">No items match your filter.</p>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((p) => {
        const revDate = progress.revisedInCycle[p.id];
        const isRevised = Boolean(revDate);
        const hard = isHard(p.id);
        return `
          <div class="queue-item ${isRevised ? "is-revised" : ""}">
            <div class="queue-item-left">
              <button type="button" class="queue-status-btn" data-toggle-id="${escapeHtml(p.id)}" title="${isRevised ? "Move back to remaining" : "Mark revised"}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              </button>
              <div class="queue-item-text">
                <div class="queue-item-title">${p.number !== null ? `<span class="problem-num">#${p.number}</span> ` : ""}${escapeHtml(p.title)}</div>
                <div class="queue-item-meta">
                  <span>${escapeHtml(p.folder)}</span>
                  <span>·</span>
                  <span>${p.files.length} file${p.files.length > 1 ? "s" : ""}</span>
                  ${hard ? `<span class="hard-badge">Hard</span>` : ""}
                  ${isRevised ? `<span>· Revised ${formatDisplayDate(revDate)}</span>` : ""}
                </div>
              </div>
            </div>
            <div class="queue-item-actions">
              <button type="button" class="icon-btn star-icon-btn ${hard ? "is-hard" : ""}" data-hard-id="${escapeHtml(p.id)}" title="Toggle hard" aria-label="Toggle hard">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </button>
              <button type="button" class="btn-subtle" data-study-id="${escapeHtml(p.id)}">Open</button>
            </div>
          </div>`;
      })
      .join("");

    listEl.querySelectorAll("[data-toggle-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.toggleId;
        if (progress.revisedInCycle[id]) unmarkRevisedInCycle(id);
        else markRevised(id);
      });
    });

    listEl.querySelectorAll("[data-hard-id]").forEach((btn) => {
      btn.addEventListener("click", () => toggleHard(btn.dataset.hardId));
    });

    listEl.querySelectorAll("[data-study-id]").forEach((btn) => {
      btn.addEventListener("click", () => openReader(btn.dataset.studyId, 0));
    });
  }

  function renderHistory() {
    const listEl = document.getElementById("history-list");
    document.getElementById("history-summary").textContent =
      progress.history.length === 0
        ? "No revisions logged yet"
        : `${progress.history.length} total revision${progress.history.length === 1 ? "" : "s"} · ${getStreak()}-day streak`;

    if (progress.history.length === 0) {
      listEl.innerHTML = `<p class="empty-inline">Your daily revision log will appear here.</p>`;
      return;
    }

    const grouped = new Map();
    for (const h of progress.history) {
      if (!grouped.has(h.date)) grouped.set(h.date, []);
      grouped.get(h.date).push(h);
    }

    listEl.innerHTML = [...grouped.entries()]
      .map(
        ([date, entries]) => `
        <div>
          <div class="history-group-header">
            <span class="history-date">${formatDisplayDate(date)}</span>
            <span class="muted-count">${entries.length} revised</span>
          </div>
          <div class="history-items">
            ${entries
              .map(
                (h) => `
              <div class="log-row">
                <div class="log-row-main">
                  <span class="problem-num">${h.number !== null ? `#${h.number}` : "·"}</span>
                  <span class="log-row-title">${escapeHtml(h.title)}</span>
                </div>
                <span class="log-row-topic">${escapeHtml(h.folder)} · Cycle ${h.cycle || 1}</span>
              </div>`
              )
              .join("")}
          </div>
        </div>`
      )
      .join("");
  }

  function renderSettings() {
    if (!session) return;
    document.getElementById("gh-repo").value = session.repo || "";
    document.getElementById("gh-branch").value = session.branch || "main";
    document.getElementById("gh-gist").value = session.gistId || "";
    document.getElementById("gh-token").value = session.token || "";
    document.getElementById("gh-remember").checked = Boolean(session.remember);
    renderStorageStats();
  }

  // ===================================================================
  // Reader Modal, Markdown + KaTeX Math, Font Scale & Code Wrap
  // ===================================================================

  function applyReaderFontScale(scale) {
    readerFontScale = Math.max(0.75, Math.min(1.5, Math.round(scale * 100) / 100));
    document.documentElement.style.setProperty("--reader-font-scale", String(readerFontScale));
    try {
      localStorage.setItem(FONT_SCALE_KEY, String(readerFontScale));
    } catch {
      // ignore
    }
    const decBtn = document.getElementById("font-dec-btn");
    const incBtn = document.getElementById("font-inc-btn");
    if (decBtn) decBtn.disabled = readerFontScale <= 0.75;
    if (incBtn) incBtn.disabled = readerFontScale >= 1.5;
  }

  function applyCodeWrapState(enabled) {
    codeWrapEnabled = Boolean(enabled);
    try {
      localStorage.setItem(CODE_WRAP_KEY, codeWrapEnabled ? "1" : "0");
    } catch {
      // ignore
    }

    const codeWrap = document.getElementById("reader-code-wrap");
    const toggleBtn = document.getElementById("toggle-wrap-btn");
    if (codeWrap) {
      codeWrap.classList.toggle("no-wrap", !codeWrapEnabled);
    }
    if (toggleBtn) {
      toggleBtn.textContent = codeWrapEnabled ? "Wrap: On" : "Wrap: Off";
      toggleBtn.setAttribute("aria-pressed", String(codeWrapEnabled));
      toggleBtn.classList.toggle("is-active", codeWrapEnabled);
    }

    document.querySelectorAll("#reader-markdown .md-code-block").forEach((block) => {
      block.classList.toggle("no-wrap", !codeWrapEnabled);
      const btn = block.querySelector(".md-wrap-btn");
      if (btn) {
        btn.textContent = codeWrapEnabled ? "Wrap: On" : "Wrap: Off";
        btn.setAttribute("aria-pressed", String(codeWrapEnabled));
        btn.classList.toggle("is-active", codeWrapEnabled);
      }
    });
  }

  function toggleCodeWrap() {
    applyCodeWrapState(!codeWrapEnabled);
  }

  function toggleReaderFullscreen(force) {
    const modal = document.getElementById("reader-modal");
    const sheet = document.getElementById("reader-sheet");
    const btn = document.getElementById("reader-fullscreen-btn");
    if (!modal || !sheet || !btn) return;
    const next = typeof force === "boolean" ? force : !sheet.classList.contains("is-fullscreen");
    modal.classList.toggle("is-fullscreen", next);
    sheet.classList.toggle("is-fullscreen", next);
    btn.setAttribute("aria-pressed", String(next));
  }

  function updateReaderProgress() {
    const body = document.getElementById("reader-body");
    const fill = document.getElementById("reader-progress-fill");
    if (!body || !fill) return;
    const maxScroll = body.scrollHeight - body.clientHeight;
    const pct = maxScroll > 0 ? Math.min(100, Math.max(0, (body.scrollTop / maxScroll) * 100)) : 0;
    fill.style.width = `${pct}%`;
  }

  function renderMathExpression(expr, displayMode) {
    const trimmed = expr.trim();
    if (!window.katex) {
      return `<span class="math-error">${escapeHtml(trimmed)}</span>`;
    }
    try {
      const rendered = window.katex.renderToString(trimmed, {
        displayMode,
        throwOnError: false,
        strict: false
      });
      return displayMode
        ? `<div class="math-display">${rendered}</div>`
        : `<span class="math-inline">${rendered}</span>`;
    } catch {
      return `<span class="math-error">${escapeHtml(trimmed)}</span>`;
    }
  }

  function renderMarkdownWithMath(rawText) {
    const codeTokens = [];
    const mathTokens = [];

    // 1. Protect fenced code blocks and inline code spans from math extraction
    let text = String(rawText || "").replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g, (m) => {
      const id = `ZZZCODE${codeTokens.length}ZZZ`;
      codeTokens.push(m);
      return id;
    });

    const pushMath = (expr, displayMode) => {
      const id = `ZZZMATH${mathTokens.length}ZZZ`;
      mathTokens.push({ expr, displayMode });
      return displayMode ? `\n\n${id}\n\n` : id;
    };

    // 2. Extract display math ($$...$$ and \[...\])
    text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => pushMath(expr, true));
    text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => pushMath(expr, true));

    // 3. Extract inline math (\(...\) and $...$)
    text = text.replace(/\\\(([\s\S]+?)\\\)/g, (_, expr) => pushMath(expr, false));
    text = text.replace(/(^|[^\\])\$(?!\s)([^\n$]+?)\$(?!\d)/g, (full, prefix, expr) => {
      if (/\s$/.test(expr) || /\\$/.test(expr)) return full;
      return `${prefix}${pushMath(expr, false)}`;
    });

    // 4. Restore code blocks/spans before Marked parses Markdown
    text = text.replace(/ZZZCODE(\d+)ZZZ/g, (_, idx) => codeTokens[Number(idx)]);

    let html = window.marked ? window.marked.parse(text) : `<pre>${escapeHtml(rawText)}</pre>`;

    // 5. Unwrap <p> around standalone display math tokens and render KaTeX
    html = html.replace(/<p>\s*(ZZZMATH(\d+)ZZZ)\s*<\/p>/g, (full, token, idx) => {
      const item = mathTokens[Number(idx)];
      return item && item.displayMode ? token : full;
    });

    html = html.replace(/ZZZMATH(\d+)ZZZ/g, (_, idx) => {
      const item = mathTokens[Number(idx)];
      return item ? renderMathExpression(item.expr, item.displayMode) : "";
    });

    return html;
  }

  function enhanceMarkdownDom(mdEl) {
    // Wrap tables in responsive scroll container
    mdEl.querySelectorAll("table").forEach((table) => {
      if (table.parentElement && table.parentElement.classList.contains("md-table-wrap")) return;
      const wrap = document.createElement("div");
      wrap.className = "md-table-wrap";
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    });

    // Highlight code blocks and attach Wrap + Copy toolbar
    mdEl.querySelectorAll("pre").forEach((pre) => {
      const code = pre.querySelector("code");
      if (code && window.hljs) {
        window.hljs.highlightElement(code);
      }
      if (pre.parentElement && pre.parentElement.classList.contains("md-code-block")) return;

      let langLabel = "CODE";
      if (code) {
        const langClass = [...code.classList].find((c) => c.startsWith("language-"));
        if (langClass) langLabel = langClass.replace("language-", "").toUpperCase();
      }

      const wrapper = document.createElement("div");
      wrapper.className = `md-code-block${codeWrapEnabled ? "" : " no-wrap"}`;

      const toolbar = document.createElement("div");
      toolbar.className = "code-toolbar";

      const left = document.createElement("div");
      left.className = "code-toolbar-left";
      const badge = document.createElement("span");
      badge.className = "code-lang-badge";
      badge.textContent = langLabel;
      left.appendChild(badge);

      const actions = document.createElement("div");
      actions.className = "code-toolbar-actions";

      const wrapBtn = document.createElement("button");
      wrapBtn.type = "button";
      wrapBtn.className = `code-action-btn md-wrap-btn${codeWrapEnabled ? " is-active" : ""}`;
      wrapBtn.setAttribute("aria-pressed", String(codeWrapEnabled));
      wrapBtn.title = "Toggle line wrapping";
      wrapBtn.textContent = codeWrapEnabled ? "Wrap: On" : "Wrap: Off";
      wrapBtn.addEventListener("click", toggleCodeWrap);

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-action-btn";
      copyBtn.textContent = "Copy";
      copyBtn.addEventListener("click", async () => {
        const content = code ? code.textContent || "" : pre.textContent || "";
        try {
          await navigator.clipboard.writeText(content);
          showToast("Code copied.");
        } catch {
          showToast("Could not copy automatically.");
        }
      });

      actions.appendChild(wrapBtn);
      actions.appendChild(copyBtn);
      toolbar.appendChild(left);
      toolbar.appendChild(actions);

      pre.parentNode.insertBefore(wrapper, pre);
      wrapper.appendChild(toolbar);
      wrapper.appendChild(pre);
    });
  }

  async function openReader(problemId, tabIndex = 0) {
    const problem = problems.find((p) => p.id === problemId);
    if (!problem || problem.files.length === 0) return;

    activeReaderId = problem.id;
    activeReaderTab = Math.min(tabIndex, problem.files.length - 1);

    document.getElementById("reader-folder").textContent = problem.folder;
    document.getElementById("reader-num").textContent = problem.number !== null ? `#${problem.number}` : "";
    document.getElementById("reader-title").textContent = problem.title;
    document.getElementById("reader-hard-btn").classList.toggle("is-hard", isHard(problem.id));

    const markLabel = document.getElementById("reader-mark-label");
    if (markLabel) {
      markLabel.textContent = progress.revisedInCycle[problem.id] ? "Revise again" : "Mark revised";
    }

    const tabsEl = document.getElementById("reader-tabs");
    tabsEl.innerHTML = problem.files
      .map(
        (f, i) => `
        <button type="button" class="reader-tab ${i === activeReaderTab ? "active" : ""}" role="tab" data-tab-idx="${i}">
          ${escapeHtml(f.name)}
        </button>`
      )
      .join("");

    tabsEl.querySelectorAll(".reader-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        activeReaderTab = Number(tab.dataset.tabIdx);
        tabsEl.querySelectorAll(".reader-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        loadReaderTab(problem, activeReaderTab);
      });
    });

    document.getElementById("reader-modal").hidden = false;
    document.body.style.overflow = "hidden";
    await loadReaderTab(problem, activeReaderTab);
  }

  async function loadReaderTab(problem, idx) {
    const fileObj = problem.files[idx];
    const loadingEl = document.getElementById("reader-loading");
    const mdEl = document.getElementById("reader-markdown");
    const codeWrap = document.getElementById("reader-code-wrap");
    const codeEl = document.getElementById("reader-code");
    const innerEl = document.getElementById("reader-content-inner");
    const bodyEl = document.getElementById("reader-body");
    const ghLink = document.getElementById("reader-github-link");

    const url = getGithubFileUrl(fileObj.path);
    if (url) {
      ghLink.href = url;
      ghLink.hidden = false;
    } else {
      ghLink.hidden = true;
    }

    loadingEl.hidden = false;
    loadingEl.textContent = `Loading ${fileObj.name}…`;
    mdEl.hidden = true;
    codeWrap.hidden = true;
    if (bodyEl) bodyEl.scrollTop = 0;
    updateReaderProgress();

    try {
      const text = await fetchFileContent(fileObj);
      loadingEl.hidden = true;

      if (fileObj.kind === "md") {
        if (innerEl) innerEl.classList.remove("is-code-view");
        if (window.marked) {
          mdEl.innerHTML = renderMarkdownWithMath(text);
          enhanceMarkdownDom(mdEl);
        } else {
          mdEl.textContent = text;
        }
        mdEl.hidden = false;
      } else {
        if (innerEl) innerEl.classList.add("is-code-view");
        document.getElementById("reader-code-lang").textContent = fileObj.ext.toUpperCase();
        document.getElementById("reader-code-filename").textContent = fileObj.name;
        const langMap = {
          cpp: "cpp", cc: "cpp", cxx: "cpp", c: "cpp", h: "cpp", hpp: "cpp",
          py: "python", java: "java", js: "javascript", ts: "typescript",
          go: "go", rs: "rust"
        };
        codeEl.className = `language-${langMap[fileObj.ext] || "cpp"}`;
        codeEl.textContent = text;
        codeEl.removeAttribute("data-highlighted");
        if (window.hljs) window.hljs.highlightElement(codeEl);
        applyCodeWrapState(codeWrapEnabled);
        codeWrap.hidden = false;
      }
      updateReaderProgress();
    } catch (err) {
      loadingEl.hidden = false;
      loadingEl.textContent = err.message || "Failed to load file.";
    }
  }

  function closeReader() {
    document.getElementById("reader-modal").hidden = true;
    document.body.style.overflow = "";
    activeReaderId = null;
  }

  // ===================================================================
  // Theme, Navigation, Toast, Backup
  // ===================================================================

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const lightSheet = document.getElementById("hljs-theme-light");
    const darkSheet = document.getElementById("hljs-theme-dark");
    if (lightSheet && darkSheet) {
      lightSheet.disabled = theme === "dark";
      darkSheet.disabled = theme !== "dark";
    }
    const meta = document.getElementById("theme-color-meta");
    if (meta) {
      meta.setAttribute("content", theme === "dark" ? "#14181d" : "#e6decb");
    }
    localStorage.setItem(THEME_KEY, theme);
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme") || "light";
    applyTheme(current === "dark" ? "light" : "dark");
  }

  function switchView(viewName) {
    document.querySelectorAll(".view").forEach((el) => {
      el.classList.toggle("active", el.id === `view-${viewName}`);
    });
    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === viewName);
    });
    if (viewName === "settings") {
      renderStorageStats();
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function showToast(message, showUndo = false) {
    const container = document.getElementById("toast-container");
    container.innerHTML = "";
    const toast = document.createElement("div");
    toast.className = "toast";
    const span = document.createElement("span");
    span.textContent = message;
    toast.appendChild(span);

    if (showUndo) {
      const undoBtn = document.createElement("button");
      undoBtn.type = "button";
      undoBtn.textContent = "Undo";
      undoBtn.addEventListener("click", () => {
        undoLastRevision();
        toast.remove();
      });
      toast.appendChild(undoBtn);
    }

    container.appendChild(toast);
    setTimeout(() => {
      if (toast.parentNode) toast.remove();
    }, 4500);
  }

  function exportProgress() {
    const payload = { exportedAt: new Date().toISOString(), progress };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `revision-progress-${todayISO()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Progress exported (token excluded).", false);
  }

  function setStatus(id, text, kind = "") {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.className = `form-status ${kind}`.trim();
  }

  // ===================================================================
  // Events & Keyboard Shortcuts
  // ===================================================================

  function bindEvents() {
    // Theme toggles (lock screen + main app)
    document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
    document.getElementById("lock-theme-toggle").addEventListener("click", toggleTheme);

    // Unlock form
    document.getElementById("unlock-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("unlock-submit-btn");
      btn.disabled = true;
      setStatus("unlock-status", "Verifying token and syncing repository…", "");
      try {
        const res = await unlockAndSync({
          repo: document.getElementById("unlock-repo").value,
          branch: document.getElementById("unlock-branch").value,
          gistId: document.getElementById("unlock-gist").value,
          token: document.getElementById("unlock-token").value,
          remember: document.getElementById("unlock-remember").checked
        });
        setStatus("unlock-status", "", "");
        showToast(`Unlocked ${res.total} items.`);
      } catch (err) {
        setStatus("unlock-status", err.message || "Could not unlock repository.", "err");
      } finally {
        btn.disabled = false;
      }
    });

    // Lock buttons
    document.getElementById("lock-btn").addEventListener("click", lockApp);
    document.getElementById("lock-settings-btn").addEventListener("click", lockApp);

    // Navigation
    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    // Sync button
    document.getElementById("sync-btn").addEventListener("click", async () => {
      if (!session) return;
      if (!navigator.onLine) {
        updateOnlineSyncIndicator();
        showToast("You are offline. Changes are saved locally and will sync to Gist when online.");
        return;
      }
      const btn = document.getElementById("sync-btn");
      btn.classList.add("spinning");
      try {
        const res = await unlockAndSync(session);
        showToast(res.added > 0 ? `Synced! ${res.added} new item${res.added > 1 ? "s" : ""} added.` : `Up to date (${res.total} items).`);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.classList.remove("spinning");
      }
    });

    // Today actions
    document.getElementById("today-topic-filter").addEventListener("change", (e) => {
      progress.todayTopic = e.target.value;
      saveProgress(false);
      renderToday();
    });

    document.getElementById("pick-hard-btn").addEventListener("click", () => {
      const pick = getCurrentPick();
      if (pick) toggleHard(pick.id);
    });

    document.getElementById("open-note-btn").addEventListener("click", () => {
      const pick = getCurrentPick();
      if (pick) openReader(pick.id, 0);
    });

    document.getElementById("mark-done-btn").addEventListener("click", () => {
      const pick = getCurrentPick();
      if (pick) markRevised(pick.id);
    });

    document.getElementById("skip-btn").addEventListener("click", skipCurrentPick);

    // Daily pace controls
    const updatePace = (val) => {
      progress.dailyTarget = Math.max(1, Math.min(30, parseInt(val, 10) || 1));
      saveProgress(true);
      renderToday();
    };
    document.getElementById("pace-slider").addEventListener("input", (e) => updatePace(e.target.value));
    document.getElementById("pace-input").addEventListener("change", (e) => updatePace(e.target.value));

    // Queue filters
    document.getElementById("queue-search").addEventListener("input", renderQueue);
    document.getElementById("queue-topic-filter").addEventListener("change", (e) => {
      progress.queueTopic = e.target.value;
      renderQueue();
    });
    document.getElementById("queue-status-filter").addEventListener("change", renderQueue);
    document.getElementById("queue-starred-btn").addEventListener("click", () => {
      const sel = document.getElementById("queue-status-filter");
      sel.value = sel.value === "hard" ? "all" : "hard";
      renderQueue();
    });

    // Settings form
    document.getElementById("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("gh-save-sync-btn");
      btn.disabled = true;
      setStatus("gh-status", "Saving and syncing…", "");
      try {
        const res = await unlockAndSync({
          repo: document.getElementById("gh-repo").value,
          branch: document.getElementById("gh-branch").value,
          gistId: document.getElementById("gh-gist").value,
          token: document.getElementById("gh-token").value,
          remember: document.getElementById("gh-remember").checked
        });
        setStatus("gh-status", `Synced ${res.total} items (${res.added} new).`, "ok");
      } catch (err) {
        setStatus("gh-status", err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("gist-push-btn").addEventListener("click", async () => {
      const ok = await pushProgressToGist();
      setStatus(
        "gh-status",
        ok ? `Progress saved to secret Gist (${session.gistId}).` : "Could not save to Gist. Ensure token has Gists: Read & write.",
        ok ? "ok" : "err"
      );
    });

    // Export / Import
    document.getElementById("export-history-btn").addEventListener("click", exportProgress);
    document.getElementById("export-btn").addEventListener("click", exportProgress);
    document.getElementById("import-input").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const raw = JSON.parse(await file.text());
        progress = normalizeProgress(raw.progress || raw.state || raw);
        reconcileQueueWithProblems();
        saveProgress(true);
        renderAll();
        setStatus("backup-status", "Progress imported and queued for Gist sync.", "ok");
      } catch (err) {
        setStatus("backup-status", err.message || "Invalid JSON backup file.", "err");
      } finally {
        e.target.value = "";
      }
    });

    // Cycle controls
    document.getElementById("reshuffle-btn").addEventListener("click", () => {
      progress.queue = shuffle(progress.queue);
      progress.skippedToday = { date: todayISO(), ids: [] };
      saveProgress(true);
      renderAll();
      showToast("Remaining queue reshuffled.");
    });

    document.getElementById("new-cycle-btn").addEventListener("click", () => {
      if (!confirm("Start a brand new cycle and reshuffle all items? History will be kept.")) return;
      startNextCycle(true, true);
      renderAll();
      showToast(`Started Cycle ${progress.cycleNumber}.`);
    });

    document.getElementById("reset-all-btn").addEventListener("click", () => {
      if (!confirm("Reset all revision history and cycle progress?")) return;
      progress = defaultProgress();
      reconcileQueueWithProblems();
      saveProgress(true);
      renderAll();
      showToast("Progress reset.");
    });

    document.getElementById("refresh-storage-btn").addEventListener("click", () => {
      renderStorageStats();
      showToast("Storage usage refreshed.");
    });

    document.getElementById("clear-cache-btn").addEventListener("click", async () => {
      if (!confirm("Clear all cached notes and code files from offline storage? Your progress and history will be kept.")) return;
      prefetchToken += 1;
      contentCache.clear();
      await clearCachedFilesStore();
      await renderStorageStats();
      showToast("Cached notes cleared.");
    });

    // Reader controls
    document.getElementById("reader-close-btn").addEventListener("click", closeReader);
    document.getElementById("reader-skip-btn").addEventListener("click", closeReader);
    document.getElementById("reader-modal").addEventListener("click", (e) => {
      if (e.target.id === "reader-modal") closeReader();
    });
    document.getElementById("reader-hard-btn").addEventListener("click", () => {
      if (activeReaderId) toggleHard(activeReaderId);
    });
    document.getElementById("reader-fullscreen-btn").addEventListener("click", () => {
      toggleReaderFullscreen();
    });
    document.getElementById("font-dec-btn").addEventListener("click", () => {
      applyReaderFontScale(readerFontScale - 0.1);
    });
    document.getElementById("font-inc-btn").addEventListener("click", () => {
      applyReaderFontScale(readerFontScale + 0.1);
    });
    document.getElementById("toggle-wrap-btn").addEventListener("click", toggleCodeWrap);
    document.getElementById("reader-body").addEventListener("scroll", updateReaderProgress, { passive: true });
    document.getElementById("reader-mark-btn").addEventListener("click", () => {
      const id = activeReaderId;
      closeReader();
      if (id) markRevised(id);
    });
    document.getElementById("copy-code-btn").addEventListener("click", async () => {
      const code = document.getElementById("reader-code").textContent || "";
      try {
        await navigator.clipboard.writeText(code);
        showToast("Code copied.");
      } catch {
        showToast("Could not copy automatically.");
      }
    });

    // Online / offline status & automatic Gist sync when reconnected
    window.addEventListener("online", () => {
      if (!isUnlocked || !session) return;
      if (hasPendingGistSync()) {
        pushProgressToGist().then((ok) => {
          if (ok) showToast("Back online — synced progress to Gist.");
        });
      } else {
        updateOnlineSyncIndicator();
      }
    });

    window.addEventListener("offline", () => {
      if (!isUnlocked) return;
      updateOnlineSyncIndicator();
    });

    // Laptop keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      const modalOpen = !document.getElementById("reader-modal").hidden;
      if (modalOpen) {
        if (e.key === "Escape") {
          closeReader();
          return;
        }
        const tag = (e.target && e.target.tagName) || "";
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.key.toLowerCase() === "f") {
            e.preventDefault();
            toggleReaderFullscreen();
          }
        }
        return;
      }
      if (!isUnlocked) return;

      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.metaKey || e.ctrlKey || e.altKey) return;

      const todayActive = document.getElementById("view-today").classList.contains("active");
      if (!todayActive) return;

      const pick = getCurrentPick();
      if (!pick) return;

      const key = e.key.toLowerCase();
      if (key === "enter" || key === "o") {
        e.preventDefault();
        openReader(pick.id, 0);
      } else if (key === "d") {
        e.preventDefault();
        markRevised(pick.id);
      } else if (key === "s") {
        e.preventDefault();
        skipCurrentPick();
      } else if (key === "h") {
        e.preventDefault();
        toggleHard(pick.id);
      }
    });
  }

  // ===================================================================
  // Boot (stays locked unless a valid saved token authenticates)
  // ===================================================================

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Service worker registration failed (e.g. non-HTTPS non-localhost)
      });
    });
  }

  const savedTheme = localStorage.getItem(THEME_KEY)
    || (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(savedTheme);

  const savedScale = parseFloat(localStorage.getItem(FONT_SCALE_KEY) || "1");
  applyReaderFontScale(Number.isFinite(savedScale) ? savedScale : 1);

  const savedWrap = localStorage.getItem(CODE_WRAP_KEY);
  applyCodeWrapState(savedWrap === null ? true : savedWrap === "1");

  bindEvents();

  const storedCfg = loadStoredConfig();
  if (storedCfg && storedCfg.repo && storedCfg.token) {
    document.getElementById("unlock-repo").value = storedCfg.repo;
    document.getElementById("unlock-branch").value = storedCfg.branch || "main";
    document.getElementById("unlock-gist").value = storedCfg.gistId || "";
    document.getElementById("unlock-remember").checked = Boolean(storedCfg.remember);
    setStatus("unlock-status", "Restoring session…", "");

    (async () => {
      const cachedOk = await unlockFromCache(storedCfg);
      if (cachedOk) {
        if (navigator.onLine) {
          unlockAndSync(storedCfg).catch((err) => {
            if (isAuthOrRepoError(err)) {
              lockApp();
              setStatus("unlock-status", err.message || "Session expired. Re-enter token.", "err");
            } else {
              updateOnlineSyncIndicator();
            }
          });
        }
        return;
      }

      try {
        await unlockAndSync(storedCfg);
      } catch (err) {
        setStatus("unlock-status", err.message || "Session expired. Re-enter token.", "err");
        if (isAuthOrRepoError(err)) {
          document.getElementById("unlock-token").value = "";
        }
      }
    })();
  }
})();
