# Changelog

All notable changes to **Linden Leaf** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-06

### Added
- **Cross-Platform Reading Core (`Windows x64` & `Android arm64`)**:
  - Built on **Tauri 2**, **Rust**, **MuPDF 1.25.4** (with `CVE-2026-7233`, `CVE-2026-3308`, `CVE-2026-25556` security backports), **PDF.js**, and **Foliate.js**.
  - Unified 10-format reading desk (`EPUB`, `PDF`, `DOCX`, `TXT`, `MD`, `MOBI`, `AZW`, `AZW3`, `FB2`, `CBZ`), multi-window desktop reading, Android 3D WebGL page curl, background Android foreground media TTS service, and on-demand offline **ECDICT** / **MDict (`.mdx`)** / **StarDict** dictionaries.
- **EP-SCK+ Sync v3, OPDS & Offline PWA**:
  - Added causality-safe multi-device sync (`WebDAV`, `Local Folder`, `OneDrive`, `Google Drive`) with immutable epoch compaction, PDF freehand ink closure, divergence guard, text-fingerprint relinking, full JSON backup/restore, and Obsidian-safe Markdown Sidecar export.
  - Added native HTTPS OPDS Atom/JSON catalog browser (`js/opds-browser.js`), desktop SQLite FTS5 full-library search (`src-tauri/src/commands/search_db.rs`), and installable offline Service Worker shell support (`manifest.webmanifest`, `sw.js`).
- **Offline PP-OCRv6 + ONNX Runtime Web Engine**:
  - Added on-demand offline download and local import for **PP-OCRv6 Small** and **PP-OCRv6 Tiny** via [`src-tauri/src/commands/ocr_models.rs`](src-tauri/src/commands/ocr_models.rs) with mirror support and automatic fallback to built-in **Tesseract.js**.
  - Added isolated ONNX Web Worker ([`js/ocr-onnx-worker.js`](js/ocr-onnx-worker.js)) with **WebGPU** / **WASM SIMD** execution, horizontal/two-column/**right-to-left vertical** reconstruction ([`js/ocr-layout.js`](js/ocr-layout.js)), per-character selectable overlays, and idle prefetch.
- **PDF Study Workbench, Large TXT & Reader Ergonomics**:
  - Added zero-copy external PDF opening, split reference view, auto-crop with dark-mode color preservation, standard PDF annotation round-trip (highlights, underlines, sticky notes, ink, eraser), Rust streaming large TXT reader with purifier and reversible Simplified/Traditional Chinese conversion, customizable reader top toolbar, Privacy Veil (`Alt+Shift+H`), and Kindle `My Clippings.txt` import.
- **AI Reading Companion (BYOA & BYOK)**:
  - Bundled Chromium Manifest V3 extension ([`extensions/chromium-companion/`](extensions/chromium-companion/README.md)) with user-scoped Native Messaging IPC and side-by-side window docking for ChatGPT, Gemini, Google AI Studio, DeepSeek, and user-authorized custom HTTPS sites.
  - Added optional **Sign in with ChatGPT** PKCE flow alongside BYOK OpenAI-compatible APIs under shared cooldown, daily quota, and audit controls.
- **Desktop Workspace & Android Mobile UI Polish**:
  - Added dedicated full-width Desktop Settings workspace, Editorial Colophon About view, unified Reading Insights (Highlights & Notes, Reading Stats, AI Reading History), responsive container-query library table, instant bilingual switching (`简体中文` / `English`), refreshed Android dual-card Home & compact 3-column shelf, and multi-font Note Share Card studio.
