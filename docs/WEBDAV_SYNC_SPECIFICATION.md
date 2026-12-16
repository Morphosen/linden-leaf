# Linden Leaf (菩提叶阅读) 云同步协议 (Sync v4 / ll4) 与全量数据备份规范

本文档定义 Linden Leaf 阅读器跨平台多设备（Windows PC、Android、Web/PWA）云同步协议（Sync v4 / `ll4`）、云端对象布局、CRDT 合并与检查点压缩、多提供方分页与安全不变量，以及本地全量灾备格式。

---

## 一、核心设计哲学：Local-First 本地优先与零数据遗失

1. **本地优先 (Local-First)**：
   - 用户的图书文件、阅读进度、划线笔记、每日统计与排版偏好永久保存在本地数据库（`UniversalReaderDB` IndexedDB v18 与客户端安全配置）。
   - 无网络或脱机状态下，阅读器所有功能 100% 完整可用，无任何启动阻塞或同步延迟。

2. **单库单活与显式绑定**：
   - 每台设备维护单一本地 `UniversalReaderDB` 与单一活动书库身份（永久 `libraryId` / `libraryUid`）。
   - 端点发现、绑定切换与运行会话隔离由 `js/sync-v3/binding.js`（`BindingCoordinator`、`discoverRemoteLibraries`、`activateLibraryBinding`、`openSyncSession`）与 `js/syncEngine.js` 共同保证。同步任务持有不可变的会话与提供方实例，运行期间严格校验 `libraryId`、`endpointGeneration` 与 `bindingRevision`，严禁隐式跨端点/跨书库切换或就地替换活动 `provider`。
   - Sync v4 (`ll4`) 取消了旧版全局 Epoch 代次轮换、双通道封条协调与跨代谱系重放，所有同书库实体在同一永久书库身份与连续因果空间下合并与压实。

   - 手动选择前，`beginBinding` 在活动库登记待处理操作并递增 `bindingRevision`。待选择期间暂停自动同步。取消只清除同版本请求，保留递增后的版本，避免 A → B → A 后旧回调重新获得权限。重启后可在设置页离线取消，或重新发现候选书库。
   - 确认连接同一本书库时，`commitConnection` 提交身份和端点，后续按批发布基线。跨库时，空设备可加入，已有内容的设备先备份再合并。备份的覆盖范围取决于备份方式，不能据此删除原始书体。
   - `library-import.js` 将远端内容拉到隔离的临时 IndexedDB，只读远端。暂存快照不包含书体块。遇到缺包、身份变化、源数据变更或同 ID 书目版本不兼容时保留原库。安装和切换共用活动库上的事务。正常退出准备流程会请求删除临时库，进程被强制结束后重试需重新下载。
   - 进度同步只处理热通道。到期的完整同步由控制器另行安排，启动前核对绑定版本。检查点维护失败与业务发布结果分别记录。

3. **隐私与系统级凭据保护**：
   - WebDAV 账户密码与 OAuth 凭据通过平台原生安全机制加密持久化（Windows DPAPI / Android Keystore），严禁明文或 Base64 写入同期包。
   - 同步包与备份包**绝不携带任何第三方服务密钥（如 AI API Key、TTS Secret）**、本地绝对物理路径或敏感凭据。

---

## 二、云端目录布局与 Sync v4 (`ll4`) 不可变对象规范

无论是 WebDAV（坚果云、Nextcloud、群晖 WebDAV 等）、Google Drive（`appDataFolder` / 应用文件夹）、OneDrive 还是本地文件夹同步，均遵循统一的 `ll4` 内容寻址不可变对象布局：

```text
<RemoteSyncRoot>/
├── ll4/
│   └── <libraryId>/
│       ├── library.json                                                   # 书库身份声明（libraryId, libraryUid, updatedAt）
│       ├── main/                                                          # 书目元数据、划线、书签、书单、设置、预设通道
│       │   └── ll4-<libraryId>-main-h<height>-<streamId>-s<pubSeq>-<sha256>.pack
│       ├── hot/                                                           # 阅读进度与每日阅读会话热通道
│       │   └── ll4-<libraryId>-hot-h<height>-<streamId>-s<pubSeq>-<sha256>.pack
│       ├── trans/                                                         # AI 章节双语对照译文通道（按需选择同步）
│       │   └── ll4-<libraryId>-trans-h<height>-<streamId>-s<pubSeq>-<sha256>.pack
│       ├── ink/                                                           # PDF 手绘矢量笔迹通道（按需选择同步）
│       │   └── ll4-<libraryId>-ink-h<height>-<streamId>-s<pubSeq>-<sha256>.pack
│       └── assets/                                                        # 内容寻址加密/压缩资源分块（长笔记、笔划、书籍分片）
│           └── ll4-<libraryId>-assets-<sha256>-<suffix>.blob
└── LindenLeaf_Reading_Notes_and_Stats.md                                  # 可选导出的人类可读 Markdown 阅读笔记与统计总览
```

### 1. 不可变包格式 (`PACK_MAGIC = 'LL4'`, `SCHEMA_MAJOR = 2`, `SCHEMA_MINOR = 0`)
- 由 `js/sync-v3/codec.js` 编码、gzip 压缩并附带 SHA-256 完整性校验；默认上限为压缩后 `8 MiB`、解压后 `16 MiB`、单包最多 `200,000` 条记录。
- **普通增量包保持平坦尺寸**：发布新增量包时只携带实体增量与 `cover: { mode: 'exact', exact: [] }`，**不再携带传递式历史覆盖表**。
- **有界直接输入检查点**：后台 `checkpointPlan`（`js/sync-v3/compactor.js`）仅在单次最多 `maxDirectInputs = 64` 个可合并直连输入包的范围内合并状态并生成 `cover: { mode: 'exact', exact }` 检查点；删除旧包前须通过 `isDeletionWitness` 验证检查点直接覆盖对象与 `sha256`。对于标注为 `NO_AUTO_DELETE` 的后端目录跳过无收益的自动删除清理。

### 2. WebDAV 多页目录列举与分片上传调度
- **多页 PROPFIND 与截断失败保护**：浏览器端 `FolderStore.list`（`js/sync-v3/transport.js`）与 Rust 原生端 `sync_webdav_list_dir`（`src-tauri/src/commands/sync_webdav.rs` + `sync.rs`）均支持连续游标分页（`Link: rel="next"`、`X-Next-Page-Token`、`X-Continuation-Token`、XML `<next-href>`/`<next-page-token>`/`<nextPageToken>`/`<continuation-token>`），配备同源限制、游标循环检测、最大 200 页上限，以及在服务端返回 `truncated=true` / `X-Truncated: true` 且无续传游标时显式抛出 `WEBDAV_LISTING_TRUNCATED`（拒绝静默返回不完整目录）。
- **高频阅读进度源头合并**：`SyncController.scheduleHotProgressSync` 默认按 `3500 ms` 防抖与 `30000 ms` 最大等待窗口合并同一本书的连续翻页进度；切换书籍或退出阅读器时调用 `flushHotProgressSync` 立即触发仅同步 `hot` 通道的后台同步（跳过整库 `sync_upload_queue` 扫描）。
- **作用域上传队列与前置校验**：`sync_upload_queue`（IndexedDB v18）通过 `byScope` / `byScopeNextAttempt` 索引按 `(libraryId, endpointGeneration, epoch)` 隔离任务并锁定 `jobVersion`；删除书籍、移除本地文件与恢复项操作（`deleteBook` / `removeBookLocalFile` / `applySyncRecoveryItem` / `dismissSyncRecoveryItem`）在 IndexedDB 事务内强制执行版本前置条件（不匹配抛出 `PRECONDITION_FAILED`）；原生本地快照回收队列记录并区分 4 种状态（`removed`、`not_found`、`in_use`、`error`），失败项保留待重试。

### 3. 人类可读总览与大文件策略
- 用户手动同步/导出生成的 `LindenLeaf_Reading_Notes_and_Stats.md` 提供面向 Obsidian、Logseq、Notion 等外部工具的可读 Escape Hatch。
- 书籍二进制文件按 4 MiB 内容寻址分块写入 `assets/` 并由各端点独立记录分块回执，避免重复读库与重复上传；并发修改同一本书的云端书体版本时会产生用户可选的 `book_asset` 版本冲突。

---

## 三、同步覆盖的 7 大实体域（基于 Entity CRDT 模型）

所有有效数据由 `js/sync-v3/kernel.js` 与 `js/sync-v3/domain.js` 编码为带实体因果向量 `V` 与字段点集 `P` 的 CRDT 实体，全量覆盖以下 7 大域：

### 1. 图书元数据与状态 (`booksMeta`)
每个图书对象包含以下完整字段：
| 字段名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | string | 本地图书唯一标识 |
| `stableKey` | string | 跨设备图书匹配锚点（标题+文件尺寸+格式哈希），确保不同设备导入同本书时能准确对应 |
| `identifier` | string/null | EPUB UUID / ISBN 等标准标识 |
| `title` | string | 原始图书标题 |
| `author` | string | 原始作者姓名 |
| `customTitle` | string/null | 用户自定义修改的书籍标题 |
| `customAuthor` | string/null | 用户自定义修改的书籍作者 |
| `format` | string | 格式扩展名 (`epub`, `pdf`, `txt`, `mobi` 等) |
| `size` | number | 文件字节大小 |
| `cover` | string/null | 封面缩略图 DataURL / Cloud 引用 |
| `isFavorite` | boolean | 是否收藏 / 设为特别关注 |
| `favoriteUpdatedAt` | number | 收藏状态最后变更时间戳（用于 LWW 仲裁） |
| `readingStatus` | string | 阅读状态：`unread`（未读）、`want_to_read`（想读）、`reading`（在读）、`on_hold`（搁置）、`finished`（读完） |
| `statusUpdatedAt` | number | 状态最后变更时间戳 |
| `completedAt` | number/null | 读完时间戳（取消读完时显式保留 null 并在多端传播） |
| `rating` | number/null | 5星评分（支持 0.5-5.0 星，null 表示未评分或已清除） |
| `ratingUpdatedAt` | number | 评分最后变更时间戳 |
| `tags` | string[] | 专属分类标签列表（如 `["科幻", "雨果奖"]`） |
| `tagsUpdatedAt` | number | 标签最后变更时间戳 |
| `customListIds` | string[] | 所属自定义书单 ID 列表 |
| `listsUpdatedAt` | number | 书单归属最后变更时间戳 |
| `progress` | object | 精确进度对象（`fraction`, `cfi`, `page`, `timestamp`） |
| `lastReadAt` | number | 最后阅读/翻页时间戳 |
| `totalReadingSeconds`| number | 累计文本阅读时长（秒） |
| `totalListeningSeconds`| number | 累计听书时长（秒） |
| `cloudBackup` | object/null | 云端文件备份元数据（`hasBackup`, `fileName`, `uploadedAt`） |

### 2. 每日读书具体书目明细 (`reading_sessions`)
每一笔阅读与听书会话记录均独立存盘，**核心规范是必须冗余保存 `bookTitle` 与 `bookAuthor`**：
| 字段名 | 类型 | 说明 |
| :--- | :--- | :--- |
| `id` | string | 会话唯一 ID（`sess_<timestamp>_<rand>`） |
| `bookId` | string | 关联图书 ID（跨设备同步时通过 `stableKey` 自动映射） |
| `bookTitle` | string | **具体书名**（确保跨设备尚未导入原书、或删书后，历史日历与柱状图点击依然能展示具体书名！） |
| `bookAuthor` | string | **具体作者** |
| `date` | string | 本地自然日日期字符串（格式 `YYYY-MM-DD`） |
| `startTime` | number | 会话开始时间戳（毫秒） |
| `endTime` | number | 会话结束时间戳（毫秒） |
| `durationSeconds` | number | 有效专注阅读时长（秒，已过滤走开闲置与飞速翻页） |
| `activeIntervals` | array | 连续活跃时间段 `[[start, end], ...]`（用于消除听书与阅读时段重叠统计） |
| `isListening` | boolean | 是否为语音听书会话 |
| `startProgress` | number | 开始阅读进度 fraction (0.0 - 1.0) |
| `endProgress` | number | 结束阅读进度 fraction (0.0 - 1.0) |

> **为什么必须冗余记录 `bookTitle` 和 `bookAuthor`？**
> 传统阅读软件往往在 session 中只存 `bookId`，然后通过 join 查询书籍表。一旦用户在电脑上读完了某本书并将文件移出书架，或者在手机新设备上同步时还没有下载/导入该书，历史统计中点击某一天就会变成“未知书籍”，导致宝贵的历史阅读轨迹残缺不全。Linden Leaf 在会话产生、备份与同步时全程保证 `bookTitle` 与 `bookAuthor` 的独立完整性。

### 3. 划线与想法笔记 (`highlights`)
- 包含 `id`, `bookId`, `bookTitle`, `bookAuthor`, `cfi`, `pdfTarget`（PDF 视口坐标/页码）, `color`, `style`（下划线/背景高亮/波浪线/虚线）, `text`（引文原文）, `note`（用户想法批注）, `chapterTitle`, `createdAt`, `updatedAt`。
- 支持墓碑标记与删除同步。

### 4. 书签 (`bookmarks`) 与 PDF 手绘矢量批注 (`pdfDrawings`)
- 书签：`id`, `bookId`, `cfi` / `pageIndex`, `title`, `snippet`, `createdAt`。
- PDF 手绘矢量批注：按页面组织，包含高精细度的笔划对象数组 `strokes`（颜色、线宽、工具类型、坐标点数组 `points`）。支持多设备增量笔画级合并，设备 A 和设备 B 在同一页的不同涂鸦笔划会自动并集合成。

### 5. 我的书单 (`customLists`)
- 包含 `id`, `name`, `icon`, `bookIds`（书籍 ID 列表）, `createdAt`, `updatedAt`。
- 跨设备同步时，`bookIds` 会自动依据 `stableKey` 重映射至本机对应的图书 ID。

### 6. 排版与偏好设置
| 配置项 | 存储位置 | 说明 |
| :--- | :--- | :--- |
| `settings` | IndexedDB `settings` 表 | 全局阅读器排版配置（字号、字偶间距、段落间距、默认主题、阅读目标设置等） |
| `readingPresets` | `linden_reading_presets_v1` | 用户命名的阅读预设方案（最多 10 套，含预设名称、字体、排版参数） |
| `customPalette` | `linden_custom_semantic_palette_v1` | 全局自定义语义调色板（主背景、次背景、文字、高亮选区颜色等） |
| `userName` | `linden_user_name` | 读者个性化昵称（用于引文卡片与年度报告生成） |
| `bookSettingsOverrides` | `linden_book_settings_<bookId>` | 单书独立排版覆盖（针对特定书籍的单/双栏排版、专属字体与边距） |
| `advancedSettings` | `linden_advanced_settings` | 高级设置（TTS 语速、翻页模式、缓存限制等，脱敏滤除任何敏感密钥） |
| `chapterTranslations` | IndexedDB `chapter_translations` 表 | AI 章节双语对照译文与段落缓存（当开启云同步译文选项时同步） |

### 7. 删除墓碑 (`deletedRecords`)
- 记录 `id`, `type` (`book`, `highlight`, `bookmark`, `custom_list`, `pdfDrawing`, `chapter_translation`), `stableKey`, `deletedAt`。
- 采用 **60 天生存期 (TTL)** 自动老化淘汰，既防止跨设备死灰复燃，又杜绝同步 JSON 无限膨胀。

---

## 四、确定性 CRDT 合并、纯投影与只读冲突查询

在执行多端同步时，`js/sync-v3/kernel.js`、`js/sync-v3/domain.js` 与 `js/sync-v3/projector.js` 遵循确定性的因果与纯投影规则：

1. **因果合并与字段级并发冲突**：
   - 基于 Dotted Version Vector（`joinEntity` / `editEntity`）进行字段级合并；同一字段产生多个不可比较的并发版本时（例如 `highlight`、`chapter_translation`、`pdf_drawing`、`settings`、`book_asset`），保留全部候选并由 `js/sync-v3/conflicts.js`（只读 `queryActiveConflicts`）展示给用户明确选择解决。
   - **纯投影与本机专属字段隔离**：`projector.js` 仅合并允许从远端投影的元数据字段；本机专属文件与缓存状态（如 `blob`、`hasLocalFile`、`nativePath`、`nativeSnapshotPath`、`isCloudOnly`、`availabilityState` 等 `LOCAL_BOOK_FIELDS`）绝不被远端或整库重建幽灵覆盖。
2. **每日阅读时长与进度分歧**：
   - 会话按各自实体与活跃区间合并；同一内容版本的不同阅读进度分歧会汇总到 `progressDivergences` 提示用户。
3. **PDF 笔划级合并**：
   - 按文档内容版本与页码组织 `pdf_drawing`（`js/sync-v3/ink.js`），基于有序事件图进行跨设备笔划并集与擦除合并；大笔划载荷存入内容寻址分块 `assets/`。
4. **双语译文段落级合并**：
   - 校验源文本哈希、模型版本与提示词兼容性，按人工修订与机器译文通道分别保留并发分支。

---

## 五、本地全量数据备份 (Schema v4) 规范

在客户端「高级设置」->「全量数据备份」中，导出为单文件 JSON：
- **格式标识**：`format: "linden-leaf-full-backup"`
- **架构版本**：`schemaVersion: 4`
- **涵盖内容**：
  - `userName`、`readerSettings`、`readingPresets`、`customPalette`、`bookSettingsOverrides`、`config`（脱敏高级设置）；
  - `books`（完整元数据，含 `isFavorite`、`rating`、`tags`、`customTitle`、`customAuthor` 等）；
  - `sessions`（完整每日阅读会话，含 `bookTitle` 与 `bookAuthor`）；
  - `highlights`、`bookmarks`、`drawings`、`customLists`、`chapterTranslations`。
- **向下兼容性**：
  - 恢复引擎完全兼容历史上所有的 v1、v2、v3 备份文件，并平滑升级至 v4。

---

## 六、总结对照表

| 有效信息分类 | 历史状态 | 现行规范 (`ll4` + Schema v4) | 保证效果 |
| :--- | :--- | :--- | :--- |
| **每日读书具体书目** | 仅存 bookId，删书/跨设备显示“未知书籍” | 会话中冗余记录 `bookTitle` 与 `bookAuthor` | 跨设备或删书后，日历与明细依然 100% 正确显示书名与作者 |
| **图书元数据** | 部分漏同步自定义书名、作者、收藏标志 | 覆盖 `customTitle`, `customAuthor`, `isFavorite`, `rating` 等 | 多端元数据完全同步，备份恢复不丢收藏 |
| **排版与预设** | 仅同步部分 readerSettings | 同步 readingPresets, customPalette, bookOverrides, userName | 用户定制的阅读预设与调色板多端同步 |
| **人类可读文档** | 云端仅有不可读的 json | 自动生成 `LindenLeaf_Reading_Notes_and_Stats.md` | 在任意外部 Markdown 查看器或 WebDAV 网页端直接查看每日阅读明细与笔记 |
| **凭据安全** | 曾有明文隐患 | 操作系统 DPAPI / Keystore 加密存储，云端不存密钥 | 零泄露风险 |
