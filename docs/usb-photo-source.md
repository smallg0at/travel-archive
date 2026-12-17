# Proposal: 可插拔移动媒体（USB / SD 卡）作为独立照片源

> **状态**：Phase 1/2 已实现；Phase 3 的本地 organize、trip、search、translation、owner-only 组合读取 API 和本地 `home.json` 派生已有基础实现。但多个本地源目前共用索引和派生数据分区，尚不满足来源选择器。桌面 app 接入前要先改为每源分区，再展示 UI 草图并取得确认。初版不支持只读介质。
>
> **核心边界**：本地源的索引、派生文本与缓存只写入本机 `data/local/`，不进入 OneDrive 的归档或同步流程。手机继续只读 OneDrive，不展示本地源。

---

## 1. 目标与边界

**目标**：将一个或多个本地目录注册为独立照片源，与 OneDrive 照片共同进入桌面端的 `scan -> analyze -> organize -> trip -> search` 工作流和统一时间线。拔出介质后，保留已经建立的本地记录与派生结果。

**必须保持的边界**：
- 本地源的记录、日摘要、trip 文本、搜索索引、翻译和缓存均不上传或同步到 OneDrive。
- OneDrive 的 `index.json`、月度 shard、`search.json` 和翻译文件不得包含本地源的照片、ID 或文本。
- 本地源默认只在归档主机的桌面端可读，不经局域网读者 API 暴露。桌面 app 的来源选择器把 OneDrive、每个本地源和“全部”列为同级选项；手机及无本地 job server 的浏览器继续只读 OneDrive。
- 原图保留在注册目录中；本功能不复制原图到 `data/`。
- 初版只注册可写入源标记的目录，不支持只读介质。除注册标记外，不重命名、删除或修改源照片；若后续要支持照片写操作，另行设计并加入明确的确认与恢复规则。
- `analyze` 会把待分析图像发送给当前配置的 AI 服务商；`organize`、`trip` 和 `translate` 会发送本地照片说明、日记、行程文字或翻译文本。执行这些任务前必须明确确认。不上 OneDrive 不代表不上其他服务；若要求图像或文字完全不离开本机，只能使用本地模型或禁用相应任务。

**明确不做（Non-Goals）**：
- 不以 Windows 盘符作为稳定 ID 或唯一挂载依据。
- 不在介质离线时删除其索引记录或派生结果。
- 初版不支持可移动介质换电脑后自动搬迁整套应用数据。便携模式单独评估。

---

## 2. 必须防住的失败模式（Failure Modes）

1. **盘符变化造成失联或重复入库**：稳定身份来自介质标记和源 ID；运行时路径只用于访问，不能参与 ID。
2. **离线、权限错误或部分扫描被当成删除**：仅对已确认在线、且本次完整扫描成功的单个源执行删除对比。范围扫描、取消、遍历错误或读取错误都不得清理未见记录。
3. **同路径文件被替换后沿用旧描述**：`PhotoRecord.bytes` 是文件大小，不是内容校验和。单靠路径或文件大小不足以确认照片未变；需要记录内容指纹，检测变化后重置该照片的 AI 派生字段并使相关缓存失效。
4. **原图或视频离线时错误含糊**：未缓存的媒体无法读取时，应返回源标签和离线状态；已缓存的缩略图仍可浏览。
5. **路径逃逸或链接越界**：ID 中的相对路径不能直接拼成可读文件路径。解析后要验证目标仍在注册根目录内，并明确处理符号链接。
6. **本地数据泄漏到云端或局域网**：不仅 shard，搜索、索引、翻译、摘要、trip、home 派生数据都必须有边界测试；局域网读者不得通过合并 API 获取本地源数据。
7. **同名或同日照片互相覆盖**：不同源中允许同名文件和同一月份、同一日期的照片并存，ID、分片合并和日视图都必须按来源稳定区分。

---

## 3. 核心设计

### 3.1 介质识别与挂载解析

- **源标记**：注册目录时写入 `.travel-archive-source.json`，保存 `version`、随机 `sourceId`、标签和创建时间。标记写入失败时不应静默降级成依赖绝对路径的源。
- **本机注册表**：`data/local/sources.json` 记录 `sourceId`、标签、忽略规则、目录相对卷根的位置、上次完整扫描时间和上次挂载路径。盘符或绝对路径只作诊断信息。
- **挂载发现**：枚举系统当前挂载卷，通过卷根目录和已保存的相对目录定位标记；同时尝试上次路径作为快速路径。当前 Windows 实现只枚举固定盘和可移动盘根目录，PowerShell 子进程有 4 秒超时，只在本机显式注册/解析/扫描时调用，不在 `/health`、OOBE 轮询或后台任务中运行。只探测注册目录的标记，不递归搜索磁盘。卷与注册目录无法唯一匹配时标为 `offline` 或 `ambiguous`，不得猜测。
- **可写限制**：初版只注册能在源目录写入标记的目录；只读介质不支持，不提供本机注册表身份回退。
- **状态作用域**：在线状态和扫描时间按 `sourceId` 分别保存，不能复用 OneDrive 的 `lastScanAt`。

### 3.2 `PhotoRecord` 与 ID 契约（`shared/src/types.ts`）

保留现有 OneDrive 记录的读取兼容性：

- OneDrive 继续使用 Graph `driveItem.id`。缺少 `source` 的旧记录按 OneDrive 处理。
- 本地 ID 使用 `local:<sourceId>:<normalizedRelativePath>`，不含盘符或绝对路径。文件重命名会形成新 ID；旧 ID 只有在完整成功的扫描后才能清理。
- 增加可选来源和内容指纹字段，例如：
  ```ts
  export type PhotoSourceRef =
    | { kind: "onedrive" }
    | { kind: "local"; sourceId: string; relativePath: string; fingerprint: string };
  ```
- 初版对每个已识别媒体文件流式计算完整 SHA-256 内容指纹，不以文件大小或修改时间代替；指纹变化时不能沿用旧 caption、tags、OCR、地点或分析时间。缩略图缓存也必须随内容变化失效，不能只按稳定路径 ID 命中旧图。
- `oneDrivePath` 当前是必填字段且有多个调用方。初版本地记录可填空值维持类型兼容，但展示和媒体定位必须读取 `source`，不能把伪造的 OneDrive 路径当真实路径。

### 3.3 媒体读取与持久化必须分层

当前 OneDrive 假设分散在 `graph.ts`、`jobs/scan.ts`、`jobs/analyze.ts`、`server/media.ts`、`server/routes/archive.ts` 和 `app/src/graphPhoto.ts`。改造时分开处理两个责任：

- **媒体来源接口**：负责列目录、读取元数据、打开照片或视频字节。OneDrive 与本地卷分别实现。
- **归档存储接口**：负责读写 OneDrive shard，或本地 `data/local/`。本地记录不能先进入共享 shard，再靠上传前过滤。

| 能力 | OneDrive | Local Volume |
|---|---|---|
| 扫描与元数据 | Graph listing | 有界并发遍历；复用 `exifr`、`sharp`、`dateSource`、`timeSuspect` 和截图规则；大文件不应一次性全部载入内存 |
| 删除对比 | 按已覆盖目录处理 | 只对单个源的完整、成功且有可索引媒体的扫描执行；离线、空源、部分扫描、取消、忽略目录、符号链接和读取错误都保护旧记录 |
| 分析图像 | Graph thumbnail / 原图路径 | 在线时从注册目录读取并按现有规则准备分析图像；分析结果只写本地 shard |
| 缩略图 | `thumbStore`，未命中时从 Graph 获取 | 先读共享缓存；未命中且源在线时本地生成并缓存；离线时已有缓存可用 |
| 原图与视频 | Graph 下载路径；视频由 Graph 提供流 | 在线时由服务端读取；视频需正确支持 `Range`、`206` 和不可满足范围的 `416`；禁止路径越界 |
| 时间修改等写操作 | 现有 Graph 操作 | 初版拒绝修改源文件，并在界面说明本地源为只读 |

### 3.4 本地存储和 OneDrive 严格分离

- 本机来源注册表位于 `data/local/sources.json`。每个源必须有自己的归档分区，例如 `data/local/sources/<sourceId>/index.json`、`photos/<yyyy-mm>.json`、`search.json`、`home.json`、`trips.json` 和 `i18n/`。所有本地写操作走专用 local store，不调用会上传 Graph 的 `saveIndex`、`saveShard`、`saveSearchIndex` 或 `saveHomeIndex`。
- 各来源独立组织日摘要、trip、搜索、地图和翻译。旧版平铺数据不会被当成空归档，也不会自动拆分；如果某来源分区缺失而旧索引、月份 shard、trip 定义或翻译仍存在，读取会明确要求迁移，并保留旧文件。独立迁移必须验证每条照片记录的 sourceId；遇到跨来源同日摘要时先停止，不把一段摘要归给任一来源。旧 search/home 是派生数据，可在来源分区建立后重建。
- 注册表接受 v1 读取，但显式注册、挂载记录或首次分区索引写入会升级到 v2。v2 让旧版程序拒绝继续写入平铺数据，避免新旧布局分叉。
- `sync.ts` 只同步 OneDrive 的归档文件。不得把 `data/local/` 加入同步清单，也不得因本地写入改变 OneDrive 的 dirty 标记。
- `jobs/searchIndex.ts` 当前会把生成的搜索索引上传到 OneDrive。本地搜索索引必须由本地记录单独生成；本地服务可以在响应时组合搜索结果，但不得持久化或上传组合结果。
- 同样检查翻译、trip、home 和其他派生文件。它们只要引用本地照片或包含本地生成文本，就必须留在本地。
- 禁止将组合后的 `ArchiveIndexFile` 或 shard 保存回任一底层存储。组合结果是读取视图，不是可写归档。

### 3.5 统一时间线的读取视图

桌面 app 的当前来源可选 OneDrive、每个已注册本地源或“全部”，它们是同级选项。来源选择同时筛选时间线、地图、搜索和 trip；无本地服务时，以及手机和局域网读者，选择器只提供 OneDrive。OneDrive 的扫描与同步设置归在 `OneDrive > 扫描/同步`；每个本地源只提供自己的扫描和状态，不提供 OneDrive 同步。

- 来源选择器属于全局导航，在页面间保持当前选择。已放在侧栏品牌标题下方，复用 Fluent 控件与已有 tokens。
- “全部”是只读组合视图。同一日期只显示一次，响应里的 `DayRecord.sourceGroups` 按 OneDrive 和各本地源分别保留摘要、note、segments、手工编辑和 section membership；每个本地 group 必须带 `sourceId`。编辑操作必须指定来源并写入该来源的分区。
- 单一来源视图只读该来源自己的索引、照片和派生数据。trip ID 在各自分区内稳定，组合响应为本地 trip 加来源前缀以避免冲突。
- “全部”按不同照片 ID 合并月份和搜索结果；照片及摘要保留来源标记。组合索引、分片、搜索和地图结果只存在于响应中。
- OneDrive 的原始索引和 shard 保持不变。本地组合结果只存在于响应中。
- 组合读取不写回任一底层存储，也不把本地 ID、摘要或编辑放入 OneDrive。
- 当请求来自局域网读者时，只返回 OneDrive 数据。不能仅依赖“没有写入 OneDrive”来保证本地照片保密。
- 无本地服务时，客户端继续使用现有 OneDrive 路径，因此手机端自然看不到本地源。

### 3.6 安全与删除语义

- 从 photo ID 解析来源后，只允许从已注册源读取。相对路径需规范化，拒绝绝对路径、盘符、`..` 逃逸和越界符号链接。
- 缓存键不能只代表路径；同路径内容变化后必须重新生成对应缓存。
- “移除源”与“忘记源数据”是不同操作。移除注册默认保留本地索引和缓存；清除记录或缓存应作为单独的、明确确认的操作设计。

### 3.7 首次启动设置（OOBE）

- OOBE 也属于本功能的设置入口，不能只在 Settings 提供本地源管理。新安装、已有 OneDrive 归档的安装和已完成设置的安装，都要有找到本地源管理入口的路径。
- 注册一个或多个本地源是可选项，不改变现有 Microsoft 登录、OneDrive 照片目录确认和首次 OneDrive 扫描/同步的门槛。当前四步 OOBE 顺序先保持不变；本地源入口放在哪一页，实施前结合现有界面出草图确定。
- 注册本地源只保存源配置，不因打开 OOBE、轮询 `/oobe`、保存设置或检测到介质而自动扫描。首次本地扫描使用单独的明确操作，不与首次 OneDrive 扫描或已有归档同步悄悄合并。
- 源注册表继续保存在 `data/local/sources.json`，不要把源列表或扫描状态复制进 `oobe.json`。OOBE 若需显示本地源状态，应读取源注册表；`/oobe` 及新增管理路由维持 loopback-only，局域网读者不能注册或管理源。
- OOBE 的已有归档分支同样要能进入本地源设置；不能因为 OneDrive 已有归档、当前 OOBE 只执行同步，就让本机源管理失去入口。
- Settings 与 OOBE 的新控件使用 Fluent UI 设计语言，复用 app 现有组件和 tokens，不另造一套样式。

---

## 4. 分阶段实施与验收

- **Phase 0（冻结边界）**：同日合并和 Analyze/organize/trip 的外部 AI 确认规则已确定；初版不支持只读介质。文件指纹、局域网隔离和存储清单已落实。
- **Phase 1（注册、发现与本地扫描）**：实现 loopback-only 的 `/sources/local` 注册/解析接口和显式 `/jobs/local-scan`、源标记解析、挂载发现、本地独立 shard、逐源完整扫描状态和离线/失败保护。验收离线、空源、忽略路径、部分扫描、取消和读错误都不删除数据；盘符变化不改变 ID；同路径同长度替换会改变指纹并清空旧派生字段。
- **Phase 2（媒体读取与本地分析）**：实现来源路由、指纹变化处理、缓存失效、本地缩略图/原图/视频 `Range`，以及只写本地存储的分析流程。验收同名文件、同路径替换、跨源同月和拔盘后的缓存行为。
- **Phase 3（本地派生数据与桌面读取视图）**：每源独立存储、来源选择器 API、OneDrive/单一本地源/全部组合视图和分源编辑后端已实现。app 端已接入来源读取、选择器、逐源编辑和本地 jobs。验收各来源同日摘要和 trip 互不覆盖、“全部”只组合、不保存组合结果、局域网隔离，以及 OneDrive 上传内容不含本地数据。
- **Phase 4（OOBE、Settings 与离线状态 UI）**：Settings 已提供本地源注册、检查、显式扫描和保留数据的取消注册；OOBE 在 OneDrive 首次扫描或已有归档同步完成后提供可选注册入口。本地扫描仍由独立操作启动。来源选择器位于桌面 app 的侧栏品牌标题下方，OneDrive 扫描与同步设置位于 `OneDrive > 扫描/同步`。控件复用 Fluent UI 组件与现有 tokens。保留现有四步 OOBE 流程和 OneDrive 首次扫描/已有归档同步语义。灯箱和视频播放器在本地源离线时显示行内状态，说明来源离线并提示重新连接；Offline 状态不触发扫描。更新 `docs/oobe.md`。验收 OOBE 轮询和来源注册不会触发扫描，远程读者不能访问管理接口。
- **Phase 5（可选，Portable）**：再评估应用、`data/` 和照片目录同盘携带。除 `desktop/src/main.ts` 的 `userData` / `ARCHIVE_HOME` 路径外，还需处理卷发现、机器绑定的 DPAPI 密钥和换机恢复说明。

每阶段都应有不接触真实 OneDrive 的单元测试；云端隔离测试要验证实际上传目标，而不只是检查调用方的过滤条件。

---

## 5. 2026-12-14 UI 补充

- 照片来源切换器从侧栏顶部移到标题栏面包屑（Photo Archive / 当前来源），使用自定义 Fluent 2 弹出菜单，展示各来源图标、路径提示、照片数量、离线状态和“管理照片来源…”入口；支持方向键、Enter、Esc 与点击外部关闭。远程读者和手机端仍只显示 OneDrive。
- 全部来源视图里，同一天各来源的摘要去掉来源标签和外层卡片，以纯文本并列展示；照片格不再叠加来源角标。单来源视图保持原有摘要样式。
- Settings 的本地来源卡片增加行内“重命名”：新增 loopback-only 的 `POST /sources/local/rename`，只修改显示名；在线时同步来源 marker 的 label，离线时先更新注册表，保留 `sourceId`、索引和扫描记录，不触发扫描。
- 当前来源中，一年少于 100 张照片时，侧栏该年份直接作为入口打开 `#year/YYYY` 年视图：按月份分组铺照片网格，不显示日摘要；达到阈值的年份继续使用月份树。路由支持刷新、前进后退和灯箱在同一年照片间切换。
- 切换来源时路由回到该来源的首页，侧栏、首页地图与统计即时刷新。
- 后台每 8 秒（窗口不可见时暂停，重新聚焦时立即检查）探测本地来源目录是否仍存在：只检查记录的上次挂载目录和 marker，枚举卷留给 Settings 的显式“检查”。离线、多卷歧义会同步显示在标题栏状态点、来源菜单、页面底部提示和 Settings 状态行，不触发扫描或索引写入。

### 2026-12-14 本地索引镜像与可用性提示

- 每个本地来源注册项新增 `mirror`（默认开启）：除了本机 `data/local/sources/<sourceId>/`，每次本地索引写入（index、月度 shard、home、search、翻译）也会以字节一致的内容原子写入来源目录下的 `.travel-archive/`。只镜像 JSON 元数据，不复制照片和视频；扫描器跳过 `.travel-archive/`。
- 本机副本仍是权威读源；来源目录只读、写保护、空间不足或离线时，镜像失败不会让本机保存失败，原因记录在注册项的 `mirrorLastError` 并在 Settings 来源卡片显示。来源目录可再次写入后，下一次成功写入清除错误。开关通过 loopback-only `POST /sources/local/mirror` 保存，不改文件、不触发扫描。
- 从 U 盘镜像导入与同步已于 2026-12-18 实现，见下。
- 标题栏离线状态点复用 `contentStatus` 的 OneDrive 可用性检查；全部来源只在 OneDrive 与所有本地来源都不可用时显示状态点，单来源视图仍显示该来源自己的离线或歧义状态。提示复用现有 `.server-banner` Toast 样式。

### 2026-12-15 增量/全量扫描与视频抽样指纹

- `POST /jobs/local-scan` 接受 `mode: "incremental" | "full"`（缺省为 `incremental`）。增量扫描仍完整遍历目录并核对文件，但对已记录 `source.fileMtimeMs` 且大小、mtime、路径和指纹都一致的文件直接复用旧记录，不再读取文件内容；首次升级时旧记录（没有 `fileMtimeMs`）按大小匹配并写入当前 mtime 作为缓存种子，之后按 mtime 判断。`pendingFingerprint` 存在时强制重读。全量扫描忽略缓存，始终重新读取并计算指纹，用于校验同大小同 mtime 被替换的文件。
- 视频指纹改为 `video-sha256:`：对大于 2 MiB 的文件只哈希文件大小 + 首 1 MiB + 尾 1 MiB；不超过 2 MiB 的视频整文件哈希。旧记录中的整文件 `sha256:` 视频指纹在仍匹配时保留，避免升级时丢失已有分析结果；Analyze 的视频变更检查会按旧指纹类型选择同一算法。

### 2026-12-15 本地批量分析的 TTFT 与 Unsloth 设置

- 本地提供者（Ollama / LM Studio / Unsloth Desktop）每请求最多 4 张照片，云端 OpenAI 兼容提供者仍为 6 张；批次之间按 `ANALYZE_CONCURRENCY` 并发。8K 上下文下两路并发各批不超过约 3.2K tokens，留出输出余量。
- 本地分析的 800px 图片在 Unsloth 的视觉投影器（mmproj）跑在 GPU 时，4 张一批真实照片的请求约 9–20 秒；Unsloth Desktop 自动内存设置曾选择 46,848 上下文并给 llama-server 加 `--no-mmproj-offload`，视觉编码改走 CPU，导致首 token 25–160 秒。把该模型 Run settings 的 Context 固定为 8192，在 Extra llama-server arguments 填写 `--mmproj-offload` 并勾选 Always load with these settings 后，视觉投影器随 LLM 进 GPU，首 token 降到数秒量级，GPU 利用率可达 100%。
- 取消任务会通过 AbortSignal 中止正在进行的模型请求，已完成照片逐张落盘，剩余项下次可继续。

### 2026-12-15 Unsloth 自动加载与批量失败保护

- Unsloth Desktop 只服务一个常驻模型，模型未加载时 `/v1/chat/completions` 返回 400 `No model loaded`。管道现在在任务开始前检查 `/v1/models`：未加载或上下文长度不是 8192 时，从 `/api/models/local` 找到匹配的本地 GGUF 条目（优先 LM Studio 的 `ref:...` id），调用 `/v1/load` 并传 `max_seq_length: 8192`、`n_parallel: 2`、`llama_extra_args: ["--mmproj-offload"]`。不要用 Hub 风格的 `unsloth/Qwen3.5-9B-GGUF` 调用 `/v1/load` 加载本地模型，Unsloth 会把它当仓库 id 并开始下载默认量化（实测触发了 UD-Q4_K_XL 下载）；没有本地条目时 loader 直接报错。
- 任务进行中模型被卸载或切换时，请求收到 400 `No model loaded` 会自动重新加载并重试同一请求；并发请求共享同一次加载。任务日志会记录 `Loading <model> in Unsloth Desktop...` 与 `<model> loaded in Xs.`，已按正确设置常驻时只检查不重载。
- 批量失败保护：`captionPhotos` 只在回复无法解析或返回数量与输入不一致时逐张重试；整批被 400/413/422 拒绝时也改为逐张请求，单张失败不再拖垮整批。401/403/404、模型无法加载、网络不可达等系统性错误不会退化成逐张请求。本地分析在连续 3 次系统性失败后以 `Stopped local analysis after 3 consecutive provider failures: ...` 失败收尾，不再刷完整个图库；已完成的照片保留，剩余照片下次继续。provider 的 `prepare` 失败时在发送任何照片前结束任务。

### 2026-12-18 从 U 盘镜像导入与同步

- Settings → 本地来源的“添加文件夹”卡片改为先检查再确认：输入或选择目录后点击“添加文件夹”，只调用 loopback-only `POST /sources/local/inspect` 读取目录，不改注册表、来源标记、U 盘或本机索引，也不创建扫描任务。结果行显示三种分支之一的预览与确认按钮：发现镜像且本机未注册时显示“确认导入”，发现镜像且本机已注册时显示“确认同步”，没有 `.travel-archive` 时按现有流程注册并显示“确认添加”。取消或编辑路径会清除预览；检查使用镜像来源名称时隐藏来源名称输入框，注册普通目录时保留。
- 镜像检查拒绝缺失来源标记、缺失 `index.json`、缺少月份 shard、JSON 损坏、版本高于当前 schema、照片 ID 或 `sourceId` 不匹配其他来源、不安全的 `relativePath`、超出上限和符号链接。损坏镜像不会退化成普通目录注册。
- `POST /sources/local/import` 在用户确认后执行。本机未注册时把有效镜像的 JSON 元数据原子导入 `data/local/sources/<sourceId>/`，清理本机未注册遗留的旧 JSON，按来源标记的 `sourceId` 与名称注册，不复制照片、不扫描、不修改 `.travel-archive` 或来源标记。已注册时执行同步。
- 同步使用本机源目录旁 `.mirror-sync.json` 记录最后一次两边一致的 SHA-256 基线。自动镜像写入（逐文件保存与扫描回填）成功后同步更新基线。同步时只 U 盘改了就拉回本机；只本机改且镜像开关开启就写回 U 盘；两边相同或都改成同一内容则更新基线；镜像开关关闭时本机单边更改只计入 `localOnly` 不写 U 盘。两边改成不同内容时返回 409 `sync-conflict` 和冲突文件列表，不覆盖任何一方，状态行列出文件并提供“以这台电脑为准”或“以 U 盘为准”的行内选择（镜像关闭时只提供 U 盘版本），再次请求带上 `resolution` 才执行。写回 U 盘失败会记录镜像错误并保留本机索引。
- 真实 App 界面已核对 Settings 卡片、预览和结果行：真实 U 盘来源 `188 个月、6,697 张照片` 的同步预览与“全部未变化”结果，以及合成 U 盘镜像 `1 个月、1 张照片` 的导入预览与导入结果。测试夹具已清理，`F test` 仍为唯一注册来源，18419 服务保持空闲。截图保存在 `private/ui-usb-sync-preview.png`、`private/ui-usb-sync-result.png`、`private/ui-usb-import-preview.png`、`private/ui-usb-import-result.png`、`private/ui-usb-add-card.png`。
