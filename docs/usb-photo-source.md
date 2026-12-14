# Proposal: 可插拔移动媒体（USB / SD 卡）作为独立照片源

> **状态**：Phase 1/2 已实现；Phase 3 的本地 organize、trip、search、translation、source-aware 编辑、owner-only 组合读取 API 和本地 `home.json` 派生已实现。app 读取接入仍未完成。同日合并规则已确定，UI 阶段待草图；初版不支持只读介质。
>
> **核心边界**：本地源的索引、派生文本与缓存只写入本机 `data/local/`，不进入 OneDrive 的归档或同步流程。手机继续只读 OneDrive，不展示本地源。

---

## 1. 目标与边界

**目标**：将一个或多个本地目录注册为独立照片源，与 OneDrive 照片共同进入桌面端的 `scan -> analyze -> organize -> trip -> search` 工作流和统一时间线。拔出介质后，保留已经建立的本地记录与派生结果。

**必须保持的边界**：
- 本地源的记录、日摘要、trip 文本、搜索索引、翻译和缓存均不上传或同步到 OneDrive。
- OneDrive 的 `index.json`、月度 shard、`search.json` 和翻译文件不得包含本地源的照片、ID 或文本。
- 本地源默认只在归档主机的桌面端可读，不经局域网读者 API 暴露。手机及无本地 job server 的浏览器继续只读 OneDrive。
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

- 使用独立布局，例如 `data/local/index.json`、`data/local/photos/<yyyy-mm>.json`、`data/local/search.json`、`data/local/home.json` 和本地翻译文件。所有本地写操作走专用 local store，不调用会上传 Graph 的 `saveIndex`、`saveShard`、`saveSearchIndex` 或 `saveHomeIndex`。
- `sync.ts` 只同步 OneDrive 的归档文件。不得把 `data/local/` 加入同步清单，也不得因本地写入改变 OneDrive 的 dirty 标记。
- `jobs/searchIndex.ts` 当前会把生成的搜索索引上传到 OneDrive。本地搜索索引必须由本地记录单独生成；本地服务可以在响应时组合搜索结果，但不得持久化或上传组合结果。
- 同样检查翻译、trip、home 和其他派生文件。它们只要引用本地照片或包含本地生成文本，就必须留在本地。
- 禁止将组合后的 `ArchiveIndexFile` 或 shard 保存回任一底层存储。组合结果是读取视图，不是可写归档。

### 3.5 统一时间线的读取视图

本地服务通过 loopback-only 的 `/archive/local/view/index`、`/archive/local/view/shard/:month`、`/archive/local/view/search` 和来源分开的 `/archive/local/view/i18n/:lang/...` 提供组合读取 API。现有 `/archive/index`、`/archive/shard/:month`、`/archive/search` 继续只读 OneDrive；客户端须经草图确认后才能切换到组合 API。

- 同一日期显示为一个浏览日期；响应里的 `DayRecord.sourceGroups` 分别保留 OneDrive 与本地的摘要、note、segments、手工编辑和来源 section。保存编辑时必须携带来源并写入对应分区。
- 本地 trip section 使用 `local:` 前缀，与 OneDrive trip ID 区分。每个来源的 section membership 保留在对应 source group 中。
- 同一月份的照片按不同 ID 合并，月份计数合并来源计数；搜索结果只在响应中组合。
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
- 本地源注册是可选项，不改变现有 Microsoft 登录、OneDrive 照片目录确认和首次 OneDrive 扫描/同步的门槛。当前四步 OOBE 顺序先保持不变；本地源入口放在哪一页，实施前结合现有界面出草图确定。
- 注册本地源只保存源配置，不因打开 OOBE、轮询 `/oobe`、保存设置或检测到介质而自动扫描。首次本地扫描使用单独的明确操作，不与首次 OneDrive 扫描或已有归档同步悄悄合并。
- 源注册表继续保存在 `data/local/sources.json`，不要把源列表或扫描状态复制进 `oobe.json`。OOBE 若需显示本地源状态，应读取源注册表；`/oobe` 及新增管理路由维持 loopback-only，局域网读者不能注册或管理源。
- OOBE 的已有归档分支同样要能进入本地源设置；不能因为 OneDrive 已有归档、当前 OOBE 只执行同步，就让本机源管理失去入口。

---

## 4. 分阶段实施与验收

- **Phase 0（冻结边界）**：同日合并和 Analyze/organize/trip 的外部 AI 确认规则已确定；初版不支持只读介质。文件指纹、局域网隔离和存储清单已落实。
- **Phase 1（注册、发现与本地扫描）**：实现 loopback-only 的 `/sources/local` 注册/解析接口和显式 `/jobs/local-scan`、源标记解析、挂载发现、本地独立 shard、逐源完整扫描状态和离线/失败保护。验收离线、空源、忽略路径、部分扫描、取消和读错误都不删除数据；盘符变化不改变 ID；同路径同长度替换会改变指纹并清空旧派生字段。
- **Phase 2（媒体读取与本地分析）**：实现来源路由、指纹变化处理、缓存失效、本地缩略图/原图/视频 `Range`，以及只写本地存储的分析流程。验收同名文件、同路径替换、跨源同月和拔盘后的缓存行为。
- **Phase 3（本地派生数据与桌面读取视图）**：本地 organize、trip、search、translation、日与 trip 编辑、local `home.json` 及 owner-only 组合 index/shard/search/i18n API 已实现；组合 home 读取和 app 接入仍待完成。切换客户端前先展示当前页面与草图并取得确认。验收相同日期的分组、局域网隔离，以及所有 OneDrive 上传内容不含本地 ID、记录或文本。
- **Phase 4（OOBE、Settings 与离线状态 UI）**：在 OOBE 和 Settings 提供本地源管理入口；OOBE 注册可选，且本地扫描由独立的明确操作启动。保留现有四步流程和 OneDrive 首次扫描/已有归档同步语义。灯箱和视频播放器显示明确离线状态。更新 `docs/oobe.md`、OOBE 服务端状态/路由与客户端入口；交互实现前先提供草图供确认。验收 OOBE 轮询和保存设置不会触发扫描，远程读者不能访问管理接口。
- **Phase 5（可选，Portable）**：再评估应用、`data/` 和照片目录同盘携带。除 `desktop/src/main.ts` 的 `userData` / `ARCHIVE_HOME` 路径外，还需处理卷发现、机器绑定的 DPAPI 密钥和换机恢复说明。

每阶段都应有不接触真实 OneDrive 的单元测试；云端隔离测试要验证实际上传目标，而不只是检查调用方的过滤条件。
