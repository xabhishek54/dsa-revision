# DSA Revision Tracker

A lightweight, mobile-friendly web app for revising your Striver's A2Z DSA notes (`.md`) and code (`.cpp`) stored in GitHub.

## Features

- **Shuffled cycle selection** — picks a random problem without repeats until every problem in the cycle is revised, then automatically reshuffles for the next cycle.
- **Built-in note & code viewer** — renders Markdown notes and syntax-highlighted C++ files in tabs inside the app.
- **Smart repo grouping** — matches your topic folder layout by pairing each folder + leading lecture number (e.g., `47-note.md` + `47-first-last-occurense-and-count.cpp` + `47-search-rorate-array-noDuplicates.cpp`, `109-node.md`, and note-only files like `111-BST note.md`).
- **Live completion estimate** — adjust your daily pace (questions/day) anytime to update remaining days and your estimated finish date.
- **Works on phone & laptop** — responsive design with light/dark mode and JSON export/import to move progress between devices.
- **3 data sources:**
  1. **Private GitHub repo** — paste a fine-grained read-only Personal Access Token (`Contents: Read-only` on just your notes repo). Stored only in your browser's `localStorage` and excluded from JSON backups.
  2. **Public GitHub repo** — enter `owner/repo` and sync with no token.
  3. **Local folder mode** — pick your cloned folder directly in the browser (offline, no token needed).

## Hosting on GitHub Pages

1. Go to this repository's **Settings → Pages**.
2. Under **Source**, choose **Deploy from a branch**, select **`main`** and **`/ (root)`**, and click **Save**.
3. Wait ~1 minute and open `https://xabhishek54.github.io/dsa-revision/`.

> **Note:** On the free GitHub plan, GitHub Pages requires this tracker repo (`dsa-revision`) to be **public** (unless you have GitHub Pro / Student Developer Pack). You can keep your actual **DSA notes repo private** — this tracker repo contains no personal notes or tokens.

## Connecting a Private Notes Repo

1. On GitHub, open **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Under **Repository access**, select **Only select repositories** → pick your DSA notes repo.
3. Under **Permissions → Repository permissions**, set **Contents** to **Read-only**.
4. Generate the token, copy it, and paste it into the app's **Settings → GitHub repository** tab, then click **Save & sync**.
