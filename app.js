/* =====================================================================
   DSA Revision Tracker — Core Logic
   - Groups files by (folder + leading lecture number)
   - Shuffled cycle without repeats until all items are revised
   - Live daily pace & ETA calculator
   - Supports GitHub repo sync (public or private), local folder, and demo
   ===================================================================== */

(() => {
  "use strict";

  const STORAGE_KEY = "dsa_revision_state_v1";
  const THEME_KEY = "dsa_revision_theme";
  const CODE_EXTS = new Set(["cpp", "cc", "cxx", "c", "h", "hpp", "py", "java", "js", "ts", "go", "rs"]);
  const IGNORE_TOP = new Set(["readme.md", ".gitignore", "license", "license.md", "index.html", "styles.css", "app.js", "sample-data.js"]);

  // In-memory runtime state (local File objects & fetched file cache)
  const localFileMap = new Map();
  const contentCache = new Map();
  let activeReaderProblemId = null;
  let activeReaderTabIndex = 0;
  let lastUndoSnapshot = null;
  let currentView = "today";

  // Persistent state
  let state = loadState();

  function defaultState() {
    return {
      sourceMode: "demo", // "demo" | "github" | "local"
      github: {
        repo: "",
        branch: "main",
        token: ""
      },
      lastSyncedAt: null,
      problems: [],
      cycleNumber: 1,
      queue: [], // shuffled problem IDs remaining in current cycle
      revisedInCycle: {}, // { [id]: "YYYY-MM-DD" }
      skippedToday: { date: todayISO(), ids: [] },
      lastCompletedId: null,
      history: [], // [{ id, title, folder, number, date, timestamp, cycle }]
      dailyTarget: 2,
      selectedTopic: "all"
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return {
        ...defaultState(),
        ...parsed,
        github: { ...defaultState().github, ...(parsed.github || {}) },
        skippedToday: parsed.skippedToday || { date: todayISO(), ids: [] }
      };
    } catch {
      return defaultState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (err) {
      console.warn("Could not persist state:", err);
    }
  }

  // ===================================================================
  // Date & Utility Helpers
  // ===================================================================

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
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
    const words = stripped
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!words) return noExt;
    return words
      .split(" ")
      .map((w) => {
        if (/^(bst|dp|dfs|bfs|stl|lca|gcd|lcm|kmp|dsu)$/i.test(w)) return w.toUpperCase();
        return w.charAt(0).toUpperCase() + w.slice(1);
      })
      .join(" ");
  }

  // ===================================================================
  // Repo Parser: Group by (folder + leading lecture number)
  // Handles: 17-note.md, 109-node.md, 111-BST note.md, multiple 47-*.cpp
  // ===================================================================

  function parseRepoFiles(paths) {
    const groups = new Map();

    for (const rawPath of paths) {
      const cleanPath = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!cleanPath || cleanPath.startsWith(".git/")) continue;

      const parts = cleanPath.split("/");
      const filename = parts[parts.length - 1];
      if (filename.startsWith(".")) continue;

      // Ignore root boilerplate files
      if (parts.length === 1 && IGNORE_TOP.has(filename.toLowerCase())) continue;

      const extMatch = filename.match(/\.([^.]+)$/);
      if (!extMatch) continue;
      const ext = extMatch[1].toLowerCase();
      const isMd = ext === "md";
      const isCode = CODE_EXTS.has(ext);
      if (!isMd && !isCode) continue;

      // Folder path (everything before filename, or "General" if at root)
      const folder = parts.length > 1 ? parts.slice(0, -1).join(" / ") : "General";

      // Extract leading lecture number (e.g. "47", "109", "111")
      const numMatch = filename.match(/^(\d+)[\s_-]+/);
      const num = numMatch ? parseInt(numMatch[1], 10) : null;
      const key = num !== null ? `${folder}::${num}` : `${folder}::${filename.toLowerCase()}`;

      if (!groups.has(key)) {
        groups.set(key, {
          id: key,
          folder,
          number: num,
          notes: [],
          codes: []
        });
      }

      const entry = groups.get(key);
      const fileObj = { name: filename, path: cleanPath, ext, kind: isMd ? "md" : "code" };
      if (isMd) entry.notes.push(fileObj);
      else entry.codes.push(fileObj);
    }

    const problems = [];
    for (const g of groups.values()) {
      g.notes.sort((a, b) => a.name.localeCompare(b.name));
      g.codes.sort((a, b) => a.name.localeCompare(b.name));

      // Prefer a code filename for the readable title, fall back to note name
      let title = "";
      if (g.codes.length === 1) {
        title = humanizeFilename(g.codes[0].name);
      } else if (g.codes.length > 1) {
        title = g.codes.map((c) => humanizeFilename(c.name)).join(" · ");
      } else if (g.notes.length > 0) {
        const noteName = humanizeFilename(g.notes[0].name);
        title = /^note$/i.test(noteName) || /^node$/i.test(noteName)
          ? `${g.folder} Lecture ${g.number ?? ""}`.trim()
          : noteName;
      }

      problems.push({
        id: g.id,
        folder: g.folder,
        number: g.number,
        title,
        files: [...g.notes, ...g.codes]
      });
    }

    problems.sort((a, b) => {
      if (a.folder !== b.folder) return a.folder.localeCompare(b.folder);
      if (a.number !== null && b.number !== null) return a.number - b.number;
      if (a.number !== null) return -1;
      if (b.number !== null) return 1;
      return a.title.localeCompare(b.title);
    });

    return problems;
  }

  // Merge newly parsed problems into state while preserving existing cycle progress
  function applyProblemsToState(newProblems, resetProgress = false) {
    const validIds = new Set(newProblems.map((p) => p.id));
    state.problems = newProblems;

    if (resetProgress) {
      state.cycleNumber = 1;
      state.revisedInCycle = {};
      state.queue = shuffle(newProblems.map((p) => p.id));
      state.skippedToday = { date: todayISO(), ids: [] };
      state.lastCompletedId = null;
      return { added: newProblems.length };
    }

    // Remove deleted problems from queue & revised map
    state.queue = state.queue.filter((id) => validIds.has(id));
    for (const id of Object.keys(state.revisedInCycle)) {
      if (!validIds.has(id)) delete state.revisedInCycle[id];
    }

    // Inject newly added problems into random spots in the remaining queue
    const known = new Set([...state.queue, ...Object.keys(state.revisedInCycle)]);
    const brandNew = newProblems.map((p) => p.id).filter((id) => !known.has(id));
    for (const id of brandNew) {
      const insertAt = Math.floor(Math.random() * (state.queue.length + 1));
      state.queue.splice(insertAt, 0, id);
    }

    // If queue ended up empty and problems exist, start a fresh cycle
    if (state.queue.length === 0 && newProblems.length > 0) {
      startNextCycle(false);
    }

    return { added: brandNew.length };
  }

  // ===================================================================
  // Shuffled Cycle Engine
  // ===================================================================

  function startNextCycle(increment = true) {
    if (increment && Object.keys(state.revisedInCycle).length > 0) {
      state.cycleNumber += 1;
    }
    state.revisedInCycle = {};
    let ids = shuffle(state.problems.map((p) => p.id));
    // Avoid immediately picking the very last problem from the previous cycle
    if (ids.length > 1 && state.lastCompletedId && ids[0] === state.lastCompletedId) {
      const swapIdx = 1 + Math.floor(Math.random() * (ids.length - 1));
      [ids[0], ids[swapIdx]] = [ids[swapIdx], ids[0]];
    }
    state.queue = ids;
    state.skippedToday = { date: todayISO(), ids: [] };
    saveState();
  }

  function ensureSkippedDate() {
    const today = todayISO();
    if (!state.skippedToday || state.skippedToday.date !== today) {
      state.skippedToday = { date: today, ids: [] };
    }
  }

  function getCurrentPick() {
    if (state.problems.length === 0) return null;
    if (state.queue.length === 0) {
      startNextCycle(true);
    }
    ensureSkippedDate();
    const skipped = new Set(state.skippedToday.ids);
    const nextId = state.queue.find((id) => !skipped.has(id)) || state.queue[0];
    return state.problems.find((p) => p.id === nextId) || null;
  }

  function markRevised(problemId) {
    const problem = state.problems.find((p) => p.id === problemId);
    if (!problem) return;

    lastUndoSnapshot = JSON.stringify({
      cycleNumber: state.cycleNumber,
      queue: state.queue,
      revisedInCycle: state.revisedInCycle,
      history: state.history,
      lastCompletedId: state.lastCompletedId,
      skippedToday: state.skippedToday
    });

    const today = todayISO();
    const alreadyInCycle = Boolean(state.revisedInCycle[problemId]);
    state.revisedInCycle[problemId] = today;
    state.queue = state.queue.filter((id) => id !== problemId);
    state.lastCompletedId = problemId;

    state.history.unshift({
      id: problem.id,
      title: problem.title,
      folder: problem.folder,
      number: problem.number,
      date: today,
      timestamp: Date.now(),
      cycle: state.cycleNumber
    });

    // Keep history reasonable size (last 1000 entries)
    if (state.history.length > 1000) state.history.length = 1000;

    let completedCycle = false;
    if (state.queue.length === 0 && state.problems.length > 0) {
      completedCycle = true;
      startNextCycle(true);
    } else {
      saveState();
    }

    renderAll();

    if (completedCycle) {
      showToast(`Cycle ${state.cycleNumber - 1} complete! Starting Cycle ${state.cycleNumber}.`, true);
    } else if (alreadyInCycle) {
      showToast(`Re-revised "${problem.title}".`, true);
    } else {
      showToast(`Marked "${problem.title}" as revised.`, true);
    }
  }

  function unmarkRevisedInCycle(problemId) {
    if (!state.revisedInCycle[problemId]) return;
    delete state.revisedInCycle[problemId];
    if (!state.queue.includes(problemId)) {
      state.queue.unshift(problemId);
    }
    saveState();
    renderAll();
    showToast("Moved back to remaining queue.", false);
  }

  function skipCurrentPick() {
    const current = getCurrentPick();
    if (!current || state.queue.length <= 1) {
      showToast("Only one problem left in this cycle.", false);
      return;
    }
    ensureSkippedDate();
    if (!state.skippedToday.ids.includes(current.id)) {
      state.skippedToday.ids.push(current.id);
    }
    // If all remaining were skipped today, reset skip list so user cycles cleanly
    if (state.skippedToday.ids.length >= state.queue.length) {
      state.skippedToday.ids = [current.id];
    }
    saveState();
    renderToday();
  }

  function undoLastRevision() {
    if (!lastUndoSnapshot) return;
    const snap = JSON.parse(lastUndoSnapshot);
    state.cycleNumber = snap.cycleNumber;
    state.queue = snap.queue;
    state.revisedInCycle = snap.revisedInCycle;
    state.history = snap.history;
    state.lastCompletedId = snap.lastCompletedId;
    state.skippedToday = snap.skippedToday;
    lastUndoSnapshot = null;
    saveState();
    renderAll();
    showToast("Revision undone.", false);
  }

  function getTodayCount() {
    const today = todayISO();
    return state.history.filter((h) => h.date === today).length;
  }

  function getStreak() {
    const activeDates = new Set(state.history.map((h) => h.date));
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
    if (state.sourceMode !== "github" || !state.github.repo) return null;
    const encoded = filePath.split("/").map(encodeURIComponent).join("/");
    return `https://github.com/${state.github.repo}/blob/${encodeURIComponent(state.github.branch || "main")}/${encoded}`;
  }

  // ===================================================================
  // Data Sources: Demo, GitHub API, Local Folder
  // ===================================================================

  function loadDemoData(resetProgress = false) {
    state.sourceMode = "demo";
    contentCache.clear();
    const paths = (window.DSA_SAMPLE_FILES || []).map((f) => f.path);
    const parsed = parseRepoFiles(paths);
    applyProblemsToState(parsed, resetProgress);
    saveState();
    renderAll();
  }

  async function syncGithubRepo(repoInput, branchInput, tokenInput) {
    const repo = (repoInput ?? state.github.repo).trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
    const branch = (branchInput ?? state.github.branch ?? "main").trim() || "main";
    const token = (tokenInput ?? state.github.token ?? "").trim();

    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new Error("Enter repo in owner/repo format (e.g. xabhishek54/striver-a2z).");
    }

    const headers = { Accept: "application/vnd.github+json" };
    if (token) headers.Authorization = `Bearer ${token}`;

    const treeUrl = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
    const res = await fetch(treeUrl, { headers });
    if (!res.ok) {
      if (res.status === 404) {
        throw new Error("Repo or branch not found. If it's private, add a read-only Personal Access Token.");
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error("GitHub access denied or rate limited. Check your token or try again later.");
      }
      throw new Error(`GitHub API error (${res.status}).`);
    }

    const data = await res.json();
    const blobPaths = (data.tree || [])
      .filter((item) => item.type === "blob")
      .map((item) => item.path);

    const parsed = parseRepoFiles(blobPaths);
    if (parsed.length === 0) {
      throw new Error("Connected, but no .md or code files were found in that branch.");
    }

    const switchingSource = state.sourceMode !== "github" || state.github.repo !== repo;
    state.sourceMode = "github";
    state.github = { repo, branch, token };
    state.lastSyncedAt = new Date().toISOString();
    contentCache.clear();

    const { added } = applyProblemsToState(parsed, switchingSource);
    saveState();
    renderAll();
    return { total: parsed.length, added, switchingSource };
  }

  async function fetchFileContent(fileObj) {
    const cacheKey = `${state.sourceMode}:${fileObj.path}`;
    if (contentCache.has(cacheKey)) return contentCache.get(cacheKey);

    if (state.sourceMode === "demo") {
      const found = (window.DSA_SAMPLE_FILES || []).find((f) => f.path === fileObj.path);
      const text = found ? found.content : "Sample file content not found.";
      contentCache.set(cacheKey, text);
      return text;
    }

    if (state.sourceMode === "local") {
      const file = localFileMap.get(fileObj.path);
      if (!file) {
        throw new Error("Re-select your local folder in Settings to read files after refreshing the browser.");
      }
      const text = await file.text();
      contentCache.set(cacheKey, text);
      return text;
    }

    if (state.sourceMode === "github") {
      const { repo, branch, token } = state.github;
      const encoded = fileObj.path.split("/").map(encodeURIComponent).join("/");
      const url = `https://api.github.com/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch || "main")}`;
      const headers = { Accept: "application/vnd.github.raw+json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`Could not load ${fileObj.name} from GitHub (${res.status}).`);
      }
      const text = await res.text();
      contentCache.set(cacheKey, text);
      return text;
    }

    throw new Error("Unknown data source.");
  }

  // ===================================================================
  // Rendering
  // ===================================================================

  function renderAll() {
    renderHeader();
    renderToday();
    renderQueue();
    renderHistory();
    renderSettings();
  }

  function renderHeader() {
    const sourceBadge = document.getElementById("source-badge");
    const demoBanner = document.getElementById("demo-banner");
    const syncBtn = document.getElementById("sync-btn");

    if (state.sourceMode === "github" && state.github.repo) {
      sourceBadge.textContent = state.github.repo;
      demoBanner.hidden = true;
      syncBtn.hidden = false;
    } else if (state.sourceMode === "local") {
      sourceBadge.textContent = `Local folder · ${state.problems.length} items`;
      demoBanner.hidden = true;
      syncBtn.hidden = true;
    } else {
      sourceBadge.textContent = "Demo data";
      demoBanner.hidden = false;
      syncBtn.hidden = true;
    }
  }

  function renderToday() {
    const pick = getCurrentPick();
    const total = state.problems.length;
    const revisedCount = Object.keys(state.revisedInCycle).length;
    const remaining = state.queue.length;
    const todayCount = getTodayCount();
    const target = Math.max(1, Number(state.dailyTarget) || 1);

    document.getElementById("cycle-pill").textContent = `Cycle ${state.cycleNumber}`;
    document.getElementById("today-ratio").textContent = `${todayCount} / ${target}`;
    document.getElementById("today-progress-fill").style.width = `${Math.min(100, (todayCount / target) * 100)}%`;
    document.getElementById("streak-value").textContent = String(getStreak());
    document.getElementById("total-revisions-value").textContent = String(state.history.length);

    document.getElementById("cycle-ratio").textContent = `${revisedCount} / ${total}`;
    document.getElementById("cycle-progress-fill").style.width = total > 0 ? `${(revisedCount / total) * 100}%` : "0%";

    // Sync pace controls
    document.getElementById("pace-input").value = String(target);
    document.getElementById("pace-slider").value = String(Math.min(15, target));

    // ETA Calculation
    const remainingTodayQuota = Math.max(0, target - todayCount);
    const daysLeft = remaining === 0 ? 0 : Math.ceil(remaining / target);
    const finishOffset = remaining === 0
      ? 0
      : todayCount >= target
        ? daysLeft
        : Math.max(0, Math.ceil((remaining - remainingTodayQuota) / target));

    document.getElementById("eta-days").textContent = remaining === 0 ? "0" : String(daysLeft);
    document.getElementById("eta-unit").textContent = daysLeft === 1 ? "day left" : "days left";
    document.getElementById("eta-date").textContent = remaining === 0
      ? "Cycle complete!"
      : finishOffset === 0
        ? "Estimated finish: Today"
        : `Estimated finish: ${formatFinishDate(finishOffset)}`;
    document.getElementById("eta-breakdown").textContent = `${remaining} remaining at ${target}/day`;

    // Goal banner
    const goalCard = document.getElementById("goal-card");
    goalCard.hidden = !(todayCount >= target && total > 0);
    if (todayCount >= target) {
      document.getElementById("goal-card-text").textContent =
        `You revised ${todayCount} today (target: ${target}). Stop here or keep going with the next pick above.`;
    }

    // Current pick card
    const pickCard = document.getElementById("pick-card");
    if (!pick) {
      pickCard.innerHTML = `<p class="empty-inline">No problems loaded yet. Connect your GitHub repo or choose a local folder in Settings.</p>`;
    } else {
      document.getElementById("pick-folder").textContent = pick.folder;
      document.getElementById("pick-num").textContent = pick.number !== null ? `#${pick.number}` : "";
      document.getElementById("pick-title").textContent = pick.title;

      const mdCount = pick.files.filter((f) => f.kind === "md").length;
      const codeCount = pick.files.filter((f) => f.kind === "code").length;
      const metaParts = [];
      if (mdCount) metaParts.push(`${mdCount} note${mdCount > 1 ? "s" : ""}`);
      if (codeCount) metaParts.push(`${codeCount} code file${codeCount > 1 ? "s" : ""}`);
      document.getElementById("pick-meta").textContent = metaParts.join(" · ");

      const chipsEl = document.getElementById("pick-files");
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
        btn.addEventListener("click", () => {
          openReader(pick.id, Number(btn.dataset.openIdx));
        });
      });

      const ghLink = document.getElementById("github-link-btn");
      const firstFile = pick.files[0];
      const url = firstFile ? getGithubFileUrl(firstFile.path) : null;
      if (url) {
        ghLink.href = url;
        ghLink.hidden = false;
      } else {
        ghLink.hidden = true;
      }
    }

    // Revised today log
    const todayEntries = state.history.filter((h) => h.date === todayISO());
    document.getElementById("today-log-count").textContent = String(todayEntries.length);
    const todayLogEl = document.getElementById("today-log-list");
    if (todayEntries.length === 0) {
      todayLogEl.innerHTML = `<p class="empty-inline">Nothing revised yet today — start with the pick above.</p>`;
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
  }

  function renderQueue() {
    const topics = [...new Set(state.problems.map((p) => p.folder))].sort();
    document.getElementById("queue-summary").textContent =
      `${state.problems.length} problem${state.problems.length === 1 ? "" : "s"} across ${topics.length} topic${topics.length === 1 ? "" : "s"}`;

    // Topic filter select
    const topicSelect = document.getElementById("queue-topic-filter");
    const currentTopic = topics.includes(state.selectedTopic) ? state.selectedTopic : "all";
    state.selectedTopic = currentTopic;
    topicSelect.innerHTML =
      `<option value="all">All topics</option>` +
      topics.map((t) => `<option value="${escapeHtml(t)}" ${t === currentTopic ? "selected" : ""}>${escapeHtml(t)}</option>`).join("");

    // Topic progress cards
    const topicBars = document.getElementById("topic-bars");
    topicBars.innerHTML = topics
      .map((topic) => {
        const items = state.problems.filter((p) => p.folder === topic);
        const done = items.filter((p) => state.revisedInCycle[p.id]).length;
        const pct = items.length ? Math.round((done / items.length) * 100) : 0;
        return `
          <button type="button" class="topic-card ${topic === currentTopic ? "selected" : ""}" data-topic="${escapeHtml(topic)}">
            <div class="topic-card-top">
              <span class="topic-card-name">${escapeHtml(topic)}</span>
              <span class="topic-card-count">${done}/${items.length}</span>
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
        state.selectedTopic = state.selectedTopic === t ? "all" : t;
        renderQueue();
      });
    });

    // Filtered items list
    const query = (document.getElementById("queue-search").value || "").trim().toLowerCase();
    const statusFilter = document.getElementById("queue-status-filter").value;

    const filtered = state.problems.filter((p) => {
      if (state.selectedTopic !== "all" && p.folder !== state.selectedTopic) return false;
      const isRevised = Boolean(state.revisedInCycle[p.id]);
      if (statusFilter === "remaining" && isRevised) return false;
      if (statusFilter === "revised" && !isRevised) return false;
      if (query) {
        const hay = `${p.folder} ${p.number ?? ""} ${p.title} ${p.files.map((f) => f.name).join(" ")}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const listEl = document.getElementById("queue-list");
    if (filtered.length === 0) {
      listEl.innerHTML = `<p class="empty-inline">No problems match your current filter.</p>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((p) => {
        const revDate = state.revisedInCycle[p.id];
        const isRevised = Boolean(revDate);
        return `
          <div class="queue-item ${isRevised ? "is-revised" : ""}">
            <div class="queue-item-left">
              <button type="button" class="queue-status-btn" data-toggle-id="${escapeHtml(p.id)}" title="${isRevised ? "Move back to remaining" : "Mark revised"}" aria-label="${isRevised ? "Unmark revised" : "Mark revised"}">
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
                  ${isRevised ? `<span>· Revised ${formatDisplayDate(revDate)}</span>` : ""}
                </div>
              </div>
            </div>
            <div class="queue-item-actions">
              <button type="button" class="btn-subtle" data-study-id="${escapeHtml(p.id)}">Open</button>
            </div>
          </div>`;
      })
      .join("");

    listEl.querySelectorAll("[data-toggle-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.toggleId;
        if (state.revisedInCycle[id]) unmarkRevisedInCycle(id);
        else markRevised(id);
      });
    });

    listEl.querySelectorAll("[data-study-id]").forEach((btn) => {
      btn.addEventListener("click", () => openReader(btn.dataset.studyId, 0));
    });
  }

  function renderHistory() {
    const listEl = document.getElementById("history-list");
    document.getElementById("history-summary").textContent =
      state.history.length === 0
        ? "No revisions logged yet"
        : `${state.history.length} total revision${state.history.length === 1 ? "" : "s"} · ${getStreak()}-day streak`;

    if (state.history.length === 0) {
      listEl.innerHTML = `<p class="empty-inline">Once you mark a problem as revised, your daily log will show up here.</p>`;
      return;
    }

    const grouped = new Map();
    for (const h of state.history) {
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
    document.getElementById("gh-repo").value = state.github.repo || "";
    document.getElementById("gh-branch").value = state.github.branch || "main";
    document.getElementById("gh-token").value = state.github.token || "";
  }

  // ===================================================================
  // Study Reader Modal
  // ===================================================================

  async function openReader(problemId, tabIndex = 0) {
    const problem = state.problems.find((p) => p.id === problemId);
    if (!problem || problem.files.length === 0) return;

    activeReaderProblemId = problem.id;
    activeReaderTabIndex = Math.min(tabIndex, problem.files.length - 1);

    document.getElementById("reader-folder").textContent = problem.folder;
    document.getElementById("reader-num").textContent = problem.number !== null ? `#${problem.number}` : "";
    document.getElementById("reader-title").textContent = problem.title;

    const markBtn = document.getElementById("reader-mark-btn");
    const isRevised = Boolean(state.revisedInCycle[problem.id]);
    markBtn.textContent = isRevised ? "Revise again" : "Mark revised";

    const tabsEl = document.getElementById("reader-tabs");
    tabsEl.innerHTML = problem.files
      .map(
        (f, i) => `
        <button type="button" class="reader-tab ${i === activeReaderTabIndex ? "active" : ""}" role="tab" data-tab-idx="${i}">
          ${escapeHtml(f.name)}
        </button>`
      )
      .join("");

    tabsEl.querySelectorAll(".reader-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        activeReaderTabIndex = Number(tab.dataset.tabIdx);
        tabsEl.querySelectorAll(".reader-tab").forEach((t) => t.classList.remove("active"));
        tab.classList.add("active");
        loadReaderTab(problem, activeReaderTabIndex);
      });
    });

    document.getElementById("reader-modal").hidden = false;
    document.body.style.overflow = "hidden";
    await loadReaderTab(problem, activeReaderTabIndex);
  }

  async function loadReaderTab(problem, idx) {
    const fileObj = problem.files[idx];
    const loadingEl = document.getElementById("reader-loading");
    const mdEl = document.getElementById("reader-markdown");
    const codeWrap = document.getElementById("reader-code-wrap");
    const codeEl = document.getElementById("reader-code");
    const ghLink = document.getElementById("reader-github-link");

    const url = getGithubFileUrl(fileObj.path);
    if (url) {
      ghLink.href = url;
      ghLink.hidden = false;
    } else {
      ghLink.hidden = true;
    }

    loadingEl.hidden = false;
    loadingEl.textContent = `Loading ${fileObj.name}...`;
    mdEl.hidden = true;
    codeWrap.hidden = true;

    try {
      const text = await fetchFileContent(fileObj);
      loadingEl.hidden = true;

      if (fileObj.kind === "md") {
        if (window.marked) {
          mdEl.innerHTML = window.marked.parse(text);
          if (window.hljs) {
            mdEl.querySelectorAll("pre code").forEach((block) => window.hljs.highlightElement(block));
          }
        } else {
          mdEl.textContent = text;
        }
        mdEl.hidden = false;
      } else {
        document.getElementById("reader-code-filename").textContent = fileObj.name;
        const langMap = { cpp: "cpp", cc: "cpp", cxx: "cpp", c: "cpp", h: "cpp", hpp: "cpp", py: "python", java: "java" };
        const lang = langMap[fileObj.ext] || "cpp";
        codeEl.className = `language-${lang}`;
        codeEl.textContent = text;
        codeEl.removeAttribute("data-highlighted");
        if (window.hljs) window.hljs.highlightElement(codeEl);
        codeWrap.hidden = false;
      }
    } catch (err) {
      loadingEl.hidden = false;
      loadingEl.textContent = err.message || "Failed to load file.";
    }
  }

  function closeReader() {
    document.getElementById("reader-modal").hidden = true;
    document.body.style.overflow = "";
    activeReaderProblemId = null;
  }

  // ===================================================================
  // Theme, Navigation, Toasts, Backup
  // ===================================================================

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const lightSheet = document.getElementById("hljs-theme-light");
    const darkSheet = document.getElementById("hljs-theme-dark");
    if (lightSheet && darkSheet) {
      lightSheet.disabled = theme === "dark";
      darkSheet.disabled = theme !== "dark";
    }
    localStorage.setItem(THEME_KEY, theme);
  }

  function switchView(viewName) {
    currentView = viewName;
    document.querySelectorAll(".view").forEach((el) => {
      el.classList.toggle("active", el.id === `view-${viewName}`);
    });
    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === viewName);
    });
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
    const payload = {
      exportedAt: new Date().toISOString(),
      state: { ...state, github: { ...state.github, token: "" } } // never export token!
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `dsa-revision-backup-${todayISO()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast("Progress exported (token excluded for safety).", false);
  }

  function setStatus(id, text, kind = "") {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.className = `form-status ${kind}`.trim();
  }

  // ===================================================================
  // Event Wiring
  // ===================================================================

  function bindEvents() {
    // Navigation
    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    document.getElementById("demo-connect-btn").addEventListener("click", () => switchView("settings"));

    // Theme toggle
    document.getElementById("theme-toggle").addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-theme") || "light";
      applyTheme(current === "dark" ? "light" : "dark");
    });

    // Quick sync button in header
    document.getElementById("sync-btn").addEventListener("click", async () => {
      const btn = document.getElementById("sync-btn");
      if (state.sourceMode !== "github" || !state.github.repo) return;
      btn.classList.add("spinning");
      try {
        const { total, added } = await syncGithubRepo();
        showToast(added > 0 ? `Synced! Found ${added} new problem${added > 1 ? "s" : ""}.` : `Up to date (${total} problems).`);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.classList.remove("spinning");
      }
    });

    // Today actions
    document.getElementById("open-note-btn").addEventListener("click", () => {
      const pick = getCurrentPick();
      if (pick) openReader(pick.id, 0);
    });

    document.getElementById("mark-done-btn").addEventListener("click", () => {
      const pick = getCurrentPick();
      if (pick) markRevised(pick.id);
    });

    document.getElementById("skip-btn").addEventListener("click", skipCurrentPick);

    // Pace controls
    const updatePace = (val) => {
      const n = Math.max(1, Math.min(30, parseInt(val, 10) || 1));
      state.dailyTarget = n;
      saveState();
      renderToday();
    };
    document.getElementById("pace-slider").addEventListener("input", (e) => updatePace(e.target.value));
    document.getElementById("pace-input").addEventListener("change", (e) => updatePace(e.target.value));

    // Queue filters
    document.getElementById("queue-search").addEventListener("input", renderQueue);
    document.getElementById("queue-topic-filter").addEventListener("change", (e) => {
      state.selectedTopic = e.target.value;
      renderQueue();
    });
    document.getElementById("queue-status-filter").addEventListener("change", renderQueue);

    // Export / Import
    document.getElementById("export-history-btn").addEventListener("click", exportProgress);
    document.getElementById("export-btn").addEventListener("click", exportProgress);
    document.getElementById("import-input").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const raw = JSON.parse(await file.text());
        const incoming = raw.state || raw;
        if (!Array.isArray(incoming.problems)) throw new Error("Invalid backup file.");
        const keepToken = state.github.token;
        state = {
          ...defaultState(),
          ...incoming,
          github: { ...(incoming.github || {}), token: incoming.github?.token || keepToken }
        };
        saveState();
        renderAll();
        setStatus("backup-status", "Progress imported successfully.", "ok");
      } catch (err) {
        setStatus("backup-status", err.message || "Could not import backup.", "err");
      } finally {
        e.target.value = "";
      }
    });

    // GitHub form
    document.getElementById("github-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("gh-save-sync-btn");
      btn.disabled = true;
      setStatus("gh-status", "Syncing repository...", "");
      try {
        const res = await syncGithubRepo(
          document.getElementById("gh-repo").value,
          document.getElementById("gh-branch").value,
          document.getElementById("gh-token").value
        );
        const msg = res.switchingSource
          ? `Connected! Loaded ${res.total} problems into Cycle 1.`
          : `Synced ${res.total} problems (${res.added} new added).`;
        setStatus("gh-status", msg, "ok");
        showToast(msg);
      } catch (err) {
        setStatus("gh-status", err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("gh-clear-btn").addEventListener("click", () => {
      state.github = { repo: "", branch: "main", token: "" };
      loadDemoData(true);
      setStatus("gh-status", "Disconnected. Switched back to sample data.", "");
    });

    // Local folder picker
    document.getElementById("local-folder-input").addEventListener("change", (e) => {
      const files = [...(e.target.files || [])];
      if (files.length === 0) return;

      localFileMap.clear();
      contentCache.clear();
      const paths = [];
      for (const f of files) {
        const rel = f.webkitRelativePath || f.name;
        // Strip top-level chosen folder name so subfolders match repo layout
        const segments = rel.split("/");
        const trimmed = segments.length > 1 ? segments.slice(1).join("/") : rel;
        paths.push(trimmed);
        localFileMap.set(trimmed, f);
      }

      const parsed = parseRepoFiles(paths);
      if (parsed.length === 0) {
        setStatus("local-status", "No .md or code files found in that folder.", "err");
        return;
      }

      const switching = state.sourceMode !== "local";
      state.sourceMode = "local";
      applyProblemsToState(parsed, switching);
      saveState();
      renderAll();
      setStatus("local-status", `Loaded ${parsed.length} problems from local folder.`, "ok");
      showToast(`Loaded ${parsed.length} problems from local folder.`);
      e.target.value = "";
    });

    document.getElementById("load-demo-btn").addEventListener("click", () => {
      loadDemoData(true);
      setStatus("local-status", "Loaded sample Striver A2Z data.", "ok");
      switchView("today");
    });

    // Cycle controls
    document.getElementById("reshuffle-btn").addEventListener("click", () => {
      state.queue = shuffle(state.queue);
      state.skippedToday = { date: todayISO(), ids: [] };
      saveState();
      renderAll();
      showToast("Remaining queue reshuffled.");
    });

    document.getElementById("new-cycle-btn").addEventListener("click", () => {
      if (!confirm("Start a brand new cycle and reshuffle all problems? Your revision history will be kept.")) return;
      startNextCycle(true);
      renderAll();
      showToast(`Started Cycle ${state.cycleNumber}.`);
    });

    document.getElementById("reset-all-btn").addEventListener("click", () => {
      if (!confirm("Reset all revision history and cycle progress? Your connected repo settings will stay.")) return;
      state.history = [];
      state.cycleNumber = 1;
      state.revisedInCycle = {};
      state.queue = shuffle(state.problems.map((p) => p.id));
      state.skippedToday = { date: todayISO(), ids: [] };
      state.lastCompletedId = null;
      saveState();
      renderAll();
      showToast("All progress reset.");
    });

    // Reader modal controls
    document.getElementById("reader-close-btn").addEventListener("click", closeReader);
    document.getElementById("reader-skip-btn").addEventListener("click", closeReader);
    document.getElementById("reader-modal").addEventListener("click", (e) => {
      if (e.target.id === "reader-modal") closeReader();
    });
    document.getElementById("reader-mark-btn").addEventListener("click", () => {
      const id = activeReaderProblemId;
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

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !document.getElementById("reader-modal").hidden) {
        closeReader();
      }
    });
  }

  // ===================================================================
  // Boot
  // ===================================================================

  const savedTheme = localStorage.getItem(THEME_KEY)
    || (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(savedTheme);

  if (state.problems.length === 0) {
    loadDemoData(true);
  } else {
    renderAll();
  }

  bindEvents();
})();
