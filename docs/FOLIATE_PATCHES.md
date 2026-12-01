# Foliate 本地改动

`55a9f822` 是本仓库中可追溯的 Foliate 基线。该提交已包含 Linden Leaf 的阅读器适配，Git 历史未提供可逐文件对照的上游提交号。下表按基线之后的本地提交记录维护范围。

| 文件 | 本地行为 | 提交 |
| --- | --- | --- |
| `foliate-js-main/txt.js` | 增加中文文本解码、章节标题识别和净化规则，对接 TXT 规则 Worker，改进章节分割和现有阅读位置兼容。后续增加题名推断及段落整理。 | `fe07a444`、`d0437695`、`d47aa19e`、`e4a99803` |
| `foliate-js-main/view.js` | 调整流式阅读器加载和进度定位，改善导航历史去重、搜索标记与跳转，接入当前搜索结果绘制和选区批注。 | `fe07a444`、`d0437695`、`4fab5ff4`、`d47aa19e` |
| `foliate-js-main/mobi.js` | 批量读取相邻 PalmDB 记录，沿用记录边界和 MOBI 文本解码路径，减少大书的独立 Blob 读取。 | `1f376b14` |
| `foliate-js-main/overlayer.js` | 调整搜索和批注叠层的绘制位置、缩放、命中区域与交互。 | `d47aa19e` |

Phase 2 的 OPDS 界面复用 `foliate-js-main/opds.js` 中的 Atom 解析器。Rust 网络访问和书架导入分别由 `src-tauri/src/commands/opds.rs` 与 `js/opds-browser.js` 维护。

更新 Foliate 时可用 `git log --oneline -- foliate-js-main` 查看触及目录的提交，用 `git diff 55a9f822 -- foliate-js-main` 核对基线以来的补丁。完成合并后运行 `node scripts/run-verify.mjs` 并用 EPUB、TXT 和 MOBI 样本验证章节跳转、搜索与批注定位。
