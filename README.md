# Revision Tracker

A lightweight, static web app for revising markdown notes and source code stored in a private GitHub repository.

No repository names, filenames, or note contents are bundled here. The app opens to a locked screen until you authenticate with a valid GitHub token.

## Features

- **Token-gated access** — nothing is displayed until your token authenticates against the GitHub API.
- **Remember-token toggle** — store your token in `localStorage` on trusted devices, or leave unchecked to keep it only in `sessionStorage` until the tab closes.
- **Cross-device progress sync** — automatically saves your cycle state, streak, hard-marked items, and history to a **private (secret) GitHub Gist**.
- **Shuffled cycle** — picks random unrevised items without repeats until the entire cycle is finished, then reshuffles automatically.
- **Topic filter & Hard priority** — filter today's pick to a specific folder, and star tough items so they reappear sooner.
- **Live pace & ETA** — adjust your daily target to update remaining days and your estimated completion date.
- **Built-in viewer** — renders Markdown notes with **KaTeX LaTeX math** (`$$...$$`, `\[...\]`, `\(...\)`, `$...$`), syntax-highlighted code with **soft line wrapping by default** (plus a Wrap / Scroll toggle and copy button), text-size controls (`A−` / `A+`), and a reading progress bar.
- **Full-screen reading** — edge-to-edge full-screen reader on mobile with safe-area support, plus an expandable full-screen toggle on desktop.
- **Keyboard shortcuts** — `Enter` / `O` open, `D` mark revised, `S` skip, `H` toggle hard, `F` toggle full screen in reader, `Esc` close reader.

## Setup

### 1. Host on GitHub Pages
1. Open this repository's **Settings → Pages**.
2. Set **Source** to **Deploy from a branch** → `main` / `/ (root)` and click **Save**.

### 2. Create a Fine-Grained Token
1. Go to GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Under **Repository access**, select **Only select repositories** and choose your private notes repository.
3. Under **Permissions**:
   - **Repository permissions → Contents**: `Read-only`
   - **Account permissions → Gists**: `Read and write` *(optional, for cross-device progress sync)*
4. Paste your repository (`owner/repo`), branch, and token on the locked screen to unlock. Leave **Gist ID** blank to auto-create a private Gist on first save.
