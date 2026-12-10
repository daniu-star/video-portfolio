<!-- release:35.0.0 -->
# 黔境 · 大国工程志 ｜ Guizhou Spatial Cinema

**V35 · 35.0.0 ｜概念演示版（concept-preview）｜本文件生成 2026-12-04**

> 版本唯一真源：`config/release.json`。本文件、manifest、DB 声明、页脚、JS 常量五处必须与它一致，
> 校验命令：`python analysis/tools/check_version.py`（VA-01 断言）。

---

## 0. 十秒读懂

| 问题 | 回答 |
|---|---|
| 这是什么 | 贵州 FAST 中国天眼 + 花江峡谷大桥的**概念三维空间叙事**静态网页，纯离线可跑 |
| 怎么跑 | 双击 `index.html`，或 `python -m http.server 8080`（无需 npm / 无需构建） |
| 精度是多少 | **概念级，非测绘**。地形是**模拟地形**，真实高程 `MISSING`（值为 null） |
| 数据什么时候 | 数据截至 **2026-08-22**（数据库内容时间，`config/release.json` 的 `data_asof`） |
| 能不能拿去做导航/规划 | **不能**。不可作为真实路线导航，也不得用于工程规划、执法或测绘成果 |

**三句必读的诚实声明**

1. 本包**不含真实高程**：`assets/data/real_elevation.js` 为 `window.SPATIAL_REAL_ELEVATION = null`，两站点 DEM 均为 `not_downloaded`，地形由程序化模拟生成并明确标注为 `SIMULATED`。
2. 本包**不含开放真实路网**：`assets/data/offline_roads.js` 为 `status: "missing"`，所以只能用“公开道路名 + 连接方向”做事实陈述，不能证明任何现实可达的行车路线。
3. 本包是**非测绘成果**：坐标与高程不得用于工程规划、执法取证或导航。页面上的 **625 m（桥面距水面净空）/ 1420 m（主跨）有公开来源**（贵州省交通运输厅 2025-09-29 公开口径），属 VERIFIED，但**场景渲染值是 650 m（差 10 m，非实测）**；详见 [`analysis/账本勘误_geo复核.md`](analysis/账本勘误_geo复核.md)。**塔高、桥面宽无公开来源**，不得作为真实数值显示。

---

## 1. 能做什么 / 不能做什么

| ✅ 能（离线、随包、可演示） | ❌ 不能（不要这样宣传，也不要现场承诺） |
|---|---|
| 双站点概念场景：总览 / FAST / 花江，可点击、可查资料卡 | 不能查看真实地形：`real_elevation = null`，地形是模拟的 |
| 58 个空间节点 + 图例 + 资料卡（来源与 VERIFIED/SIMULATED 标注） | 不能提供测绘级坐标、高程或 CAD/BIM 成果 |
| 桥梁概念驾驶：4 视角 / 7 幕 / 5 任务（明确标注教学模拟） | 不能作为真实路线导航、不能替代实车或实景 |
| FAST 科普：3 角色 / 5 站点 / 静默区法规判断（教学构造，0 实测射频数据） | 不能证明真实电磁环境或给出科研结论 |
| 时间轴：建筑生长 / 道路成熟度 / 桥梁施工完成度联动 | 不能表示真实工程进度或真实历史演进 |
| 496 个建筑实例、23 条道路、10090 个地形采样点等（见 `config/build_manifest.json`） | 不能声称这些几何来自航拍测绘或 BIM |
| 三套电影化主题、电影镜头预设（相机风格，非航拍素材） | 不能声称提供“航拍影像 / 3D Tiles 实景” |
| 两个 GLB 概念资产可在 Blender 等离线软件导入查看 | 网页**不加载** GLB：运行时几何全部是 JS 程序化生成 |

---

## 2. 真实数据状态（每次对外演示前请先读这一节）

| 项目 | 状态 | 证据位置 |
|---|---|---|
| 真实高程 DEM | **MISSING**（`null`） | `assets/data/real_elevation.js`；`config/terrain_sources_v24.json` 两站点 `not_downloaded` |
| 地形 | **SIMULATED**（程序化，10090 采样点） | `config/build_manifest.json` → `data_status.terrain` |
| 开放真实路网 | **missing**（`lines: []`） | `assets/data/offline_roads.js` |
| GLB 资产 | **deprecated_at_runtime**（`runtime_uses_file: false`） | `assets/models/v32_asset_manifest.json` |
| 现场实景照片 | **未随包**（0 张，模块 V13 已停用） | `config/build_manifest.json` → `counts.media_assets: 0` |
| 高德 / Google 在线地图 | **未实测**（需自备 Key，且坐标系不同） | `config/build_manifest.json` → `online_providers` |
| 真实 GPU 渲染 | **未验收**（无真实着色器编译、无帧时间、无深度附件） | `qa/V33_浏览器验收摘要.json` → `webgl2_available: false` |
| 公开工程指标（净空/主跨） | **VERIFIED 但须双值**：公开 625 / 场景 650 / 主跨 1420；差 10 m 非实测 | [`analysis/账本勘误_geo复核.md`](analysis/账本勘误_geo复核.md)、`assets/data/geo_claims.json` |
| 塔高 / 桥面宽 | **UNVERIFIED**（无公开来源，禁作真实值；显示须标 CONCEPTUAL） | 同上（勘误 §1 B12 行） |

机器可读版本：`config/release.json` → `data_status`；同目录发布声明：`assets/data/release_manifest.json`；**数字口径以 [`analysis/账本勘误_geo复核.md`](analysis/账本勘误_geo复核.md) 为准**（比 88 项清单与审计报告更新）。

**首屏数据状态条**：页面打开后顶部/首屏有一条**数据状态条（地形 / 精度 / 基准 / MISSING）**（`#dataTruthBar`；地形模块另有常驻条 `#terrainTruth`），
把上表的状态直接打给用户看——这是本产品的可信性入口，不是装饰。演示前请确认它显示的仍是「地形：模拟网格 / 垂直基准 MISSING / 非实测」，
一旦它显示“真实地形”或空白，说明数据状态被改动过，**不要演示**。
注意：本包内 `assets/data/database.bundle.js` 的站点经纬度在运行期会被 `assets/js/geo/geo-provider.js` 按唯一真源锚点重算（只改内存、不写文件，并留 `lon_legacy`/`anchor_reconciled_m` 审计字段）；磁盘 bundle 的重生成属 W1 数据任务。

**三条数字纪律**（违反即视为虚假宣传）：

1. 625 / 1420 只能写成「公开口径」+「场景计算值」双值，并注明**非实测**；不得单独写“净空 625 m”暗示场景实测。
2. 塔高、桥面宽**没有公开来源**，UI 与文档不得把它们显示为真实值；必须显示时标 `CONCEPTUAL`。
3. 一切坡度、高差、净空若来自场景网格，必须写「场景网格口径」；例如网格最大坡度 212.9% 折合 **64.8°**（不是 46.6°），且仅 **3/9384 格 >200%**（0.03%）、中位 29.7%；桥下切口站点口径为 **34/19/35/7**（不是 48/58）；道路高差须分站点（FAST −52.1~+83.9 m、花江 −110.6~+719.8 m），禁止拼接区间。

### 2.1 真值条：两条轴正交（VA-09 的判定口径）

界面上的等级标记分成**两条互不替代的轴**，判定规则见 [`analysis/验收标准与评分卡.md`](analysis/验收标准与评分卡.md) §1.1（原文：“精度轴与数据状态轴正交”）：

| 轴 | 取值 | 含义 | 本项目现状 |
|---|---|---|---|
| **精度轴**（站点级） | `SURVEYED` / `DERIVED` / `SIMULATED` / `CONCEPTUAL` | 这个几何是怎么来的 | **`SURVEYED` 恒为 0 且属正确事实**（本项目 0 个实测来源），不判 FAIL；实际出现 `SIMULATED`、`CONCEPTUAL`、`DERIVED` |
| **数据状态轴**（可核验性） | `VERIFIED` / `UNVERIFIED` / `MISSING` | 这条数据有没有外部来源、导没导入 | 出现 `VERIFIED`（625/1420 有公开来源）、`UNVERIFIED`（塔高/桥面宽无公开来源）、`MISSING`（真实高程、开放路网） |

判定要点：两轴各自取值合法、UI 每轴至少可见一项、**不得把精度值当数据状态渲染**（例如把概念几何写成 `VERIFIED`）。图例是否分组展示不计分（W3 若拆组为加分项）。QA 请按这条断言，**不要**要求“四个精度词同时出现”。

真值条的落点（选择器均已在本包实测存在）：

| 用途 | 选择器 / 文件 | 约定 |
|---|---|---|
| 首屏常驻卡 | `#dataTruthBar`（`aside.v35-truth`，`index.html`） | 五问：哪 / 多高 / 什么精度 / 什么来源 / 什么时候 |
| 地形状态条 | `#terrainTruth` | 由 `assets/js/geo/offline-terrain.js` **运行期创建**（故 `index.html` 里搜不到，不是缺失） |
| 三徽章 | `#v35BadgeModel` / `#v35BadgeDem` / `#v35BadgeConcept` | 桌面全称、≤960 px 简写，`title` 始终保留全称（见 `assets/js/ui/truth-bar.js`） |
| 精度栏 | `#v35FactPrecision` + `#v35FactPrecisionKind` | 含「±150 m」「MISSING」等语义 |
| 视图开关 | `#cinemaViewToggle[aria-pressed]`、`#v35TruthToggle[aria-expanded]` | 点击后 `aria-*` 与 `body` class 同步 |

文案以**文件原文**为准（QA 断言请直接比对，不要改写）：图例为
`VERIFIED 公开可核实 · DERIVED 由数据推算 · SIMULATED 概念生成 · MISSING 缺失未导入`（注意是“可核实”不是“可核验”）；
常驻免责句为 `⚠ 概念演示：不是测绘成果，不可用于导航、工程测量或安全决策。`。

**“常驻”的白名单**：真值条在 `is-driving` / `is-boating` / `is-fast-playing` / `pixel-is-open` / `is-prologue` / `is-geo`
六个状态下**有意隐藏**（避免压住全屏交互），其余状态一律可见；≤960 px 折叠成 2 行摘要，**折叠 ≠ 隐藏**（徽章与摘要仍在 DOM）。
因此 T3 截图的“真值条可见”用例必须在**非上述六态**的默认态采集。

---

## 3. 运行

三种方式任选，**都不需要 Node/npm，不需要构建，不需要 API Key**：

1. **直接双击** `index.html`（`file://` 打开，核心场景与数据由 `assets/data/database.bundle.js` 本地加载）。
2. **推荐：本地静态服务器**
   ```bash
   python -m http.server 8080
   # 然后访问 http://127.0.0.1:8080/index.html
   ```
3. **双击脚本**：Windows `run_windows.bat`；macOS / Linux `./run_mac_linux.sh`。

> `file://` 与 `http://` 的差异：`file://` 下部分浏览器的 `fetch` 与内联限制会更严格；若页面元素显示不全，优先改用第 2 种方式。

---

## 4. 离线 / 在线口径（唯一说法，不要再自创）

**默认离线。在线地图是可选项，不是本产品的能力承诺。**

| 模式 | 需要什么 | 坐标系统 | 是否随包 / 是否验收 |
|---|---|---|---|
| 离线概念场景（默认） | 只要浏览器 | 局部平面坐标（示意） | 随包；核心演示路径 |
| 高德 JS API 2.1Beta 地形 | 你自备合法 Key + 安全代理/JSCode + 联网 + 备案域名 | **GCJ-02**（国测局加密偏移） | 不随包；**未实测** |
| Google Maps JavaScript API `maps3d` | 你自备合法 Key + 计费账号 + 联网 | **WGS84** | 不随包；**未实测** |
| AWS Terrarium / Mapzen 公开高程瓦片 | 联网；运行时可选拉取 | 经纬度 + 高程 | 不随包、不缓存、未验收 |

三条硬规则：

1. **离线只修饰“概念场景与随包数据”**，不要写成“离线也能看真实地形”。
2. 在线底图**不在同一坐标系统**（GCJ-02 / WGS84 / 局部坐标），不得把在线底图与离线几何叠加后声称“已配准”。
3. 断网、无 Key、未备案时，在线入口会失败或降级——这是预期行为，不是 bug；演示前请先确认网络与授权。

详见 `docs/版本声明与发布口径.md`。

---

## 5. 版本与发布口径（VA-01）

唯一真源：`config/release.json` → `version = "35.0.0"`。

| # | 声明处 | 文件 | 所有方 | 状态 |
|---|---|---|---|---|
| 1 | manifest | `config/project_manifest.json`、`config/build_manifest.json` | product-manager | ✅ 已同步 |
| 2 | DB 发布声明 | `assets/data/release_manifest.json`（DB 二进制不可改，DB 内 `metadata.version=6.0.0` 是**数据模型版本**） | product-manager | ✅ 已同步 |
| 3 | README | `README.md`（首行 `<!-- release:35.0.0 -->`） | product-manager | ✅ 已同步 |
| 4 | 页脚 | `index.html:237` `<footer id="releaseFooter">` 的 `data-release-version` | uiux-designer | ✅ 已落地（5/5 全绿） |
| 5 | JS 常量 | `assets/js/app.js:3` `window.SPATIAL_RELEASE` | uiux-designer | ✅ 已落地（`assets/js/ui/truth-bar.js` 读取并显示） |

```bash
python analysis/tools/check_version.py          # 人类可读
python analysis/tools/check_version.py --json   # 机器可读（给 QA 的 T1 用）
```

脚本同时检查：五处版本一致、README 相对链接 0 断链、README 无越界卖点词、`real_elevation`/`offline_roads` 状态未被篡改、DB 数据模型版本与声明一致。

**升级版本怎么做**：改 `config/release.json` 的 `version`/`generated_at` → 同步上表五处 → 重跑脚本到 5/5 → 更新 `docs/P0台账.md` 与 `qa/v35/README.md` 里的版本行。详见 `docs/版本声明与发布口径.md`。

> 历史版本号 `10.0-pixel-freight-route-evidence`（V10 代号）与 `6.0.0`（数据模型）**不是发布版本**，已分别在 manifest 与 DB 处标注说明。

---

## 6. 证据在哪（不要只看截图数字）

| 产物 | 位置 | 说明 |
|---|---|---|
| V35 验收标准与评分卡 | `analysis/验收标准与评分卡.md` | 7 个目标 AC-1…AC-7、五道机制 T1–T5、评分卡与一票否决 |
| V35 问题清单（88 项） | `analysis/3D建模问题总清单.md` | 26 个 P0 / 42 P1 / 18 P2 / 2 P3 |
| 19 个历史 P0 台账 | `docs/P0台账.md` | 逐条状态、关闭判据、证据、owner |
| QA 证据包规范 | `docs/QA证据包规范.md`、`qa/v35/README.md` | 目录、命名、manifest 字段、复跑方式 |
| 历史 QA 产物 | `qa/` | V21–V34 的 JSON/PY 证据；**注意**：102 项 Chromium 检查是**离线注入式（set_content）DOM/交互检查**，不是真实 `http://` 导航，也不是真实 GPU |

**关于“102 项通过 / 34 张截图”的正确说法**：在 `about:blank` 注入同源 HTML/CSS/JS 的离线模式下完成 102 项 DOM 与交互检查（`qa/V33_浏览器验收摘要.json` 的 `method` 字段可核）；真实 HTTP 导航、真实 GPU、真机与真实在线 SDK 鉴权**均未验证**。不得把这句话简化成“真实浏览器端到端通过”。

QA 复跑入口（V35 起）：

```bash
python analysis/tools/check_version.py --json   # T1 静态真值：版本/链接/数据状态
# T2/T3/T4 由测试组在 qa/v35/ 下按 docs/QA证据包规范.md 产出
```

---

## 7. 已知缺口（发布前必须逐条披露）

1. **无真实 DEM** → 地形为模拟，禁止“真实高程”表述（`real_elevation = null`）。
2. **无开放路网** → 只有道路名与连接方向，无端到端可导航拓扑。
3. **无真实 GPU 验收** → WebGL2 管线默认关闭，走 Canvas 兼容路径；对外称“实验管线”，不得称“高写实已验收”。
4. **无真机 / 无真实 http 导航验收** → 移动端只有 headless 视口检查。
5. **在线地图未实测** → 无 Key、无备案、无计费验证。
6. **无照片素材** → 实景模块已停用，包内 0 张。
7. **GLB 未接入运行时** → 仅离线可导入资产（deprecated_at_runtime）。
8. **许可已定（不再是缺口）** → 采用「保留所有权利 + 只读演示许可」，见 [`LICENSE`](LICENSE)：可原样完整分发用于学习/评审/验收，**禁商用、禁修改版再分发、禁抽资产**；CC BY-SA 照片与地形数据源各依原许可。选型理由（不用 MIT 以免与 copyleft 数据混用冲突）见 [`NOTICE`](NOTICE) §8。
9. **P0 未闭环 9 条** → 19 个历史 P0 中仍有 9 条为 `PENDING`（详见 `docs/P0台账.md`），因此**当前不满足评分卡“P0 未闭环 = 0”的通过线**。
10. **数字口径已按勘误修订** → 625/1420 双值、塔高桥宽不可作真实值、坡度 64.8°、桥下切口 34/19/35/7；以 [`analysis/账本勘误_geo复核.md`](analysis/账本勘误_geo复核.md) 为准，88 项清单正文为旧口径。

完整门禁：`analysis/验收标准与评分卡.md` §3–§5；P0 收口：`docs/P0台账.md`。

**另加运行时门禁（2026-12-04 事故后新增）**：`assets/js/scene/engine.js` 被重复写入期间曾出现 `SyntaxError`
与页面 `TypeError: NS.Engine is not a constructor`（整页白屏）。因此发布前必须双跑：

1. 静态：`python analysis/tools/check_version.py`（V-8 组：全量 40 个 JS 的 `node --check` + `index.html` 脚本引用可达 + 构造函数配对）；
2. 运行时：T3 必须在真实 chromium 下采集 `page_errors` / `console_errors` / `unhandled_rejections`，**三者必须为空数组**（见 `docs/QA证据包规范.md` 附录）。
   静态语法检查**抓不到**“构造函数缺失”这类运行时错误，只有 T3 能抓。

---

## 8. 署名、许可与合规

- 作者：**陈俊良**
- 数据提供：**中央民族大学新闻与传播学院赴贵州省“大国工程”调研团 联合 贵州民族大学“聚力黔山 共结籽情”实践团**
- 合规声明与第三方许可/署名：见 [`NOTICE`](NOTICE)
- **许可（VA-41 4/4）**：见 [`LICENSE`](LICENSE) —— 保留所有权利 + 只读演示许可（可原样完整分发用于学习/评审/验收；禁商用、禁修改版再分发、禁抽资产）；包内 CC BY-SA 照片与 Mapzen/Tilezen 等地形源各依原许可，不受 `LICENSE` 限制。机器可读摘要：`config/release.json` → `license`。
- 数据来源与授权细节：见 [`docs/地形数据来源与授权.md`](docs/地形数据来源与授权.md) 与 [`docs/DATA_SOURCES.md`](docs/DATA_SOURCES.md)
- **非测绘声明**：本产品不是测绘成果，不提供测绘级坐标/高程，不用于工程规划、执法取证与导航。
- **在线地图条款**：高德 / Google 的地图数据受其各自服务条款约束；本项目不预取、不缓存、不再分发其瓦片或 SDK 响应。
- **开源许可边界**：无 Node 依赖、无 npm 包；第三方仅限公开 API 与公开数据源，逐条列于 `NOTICE`。

---

## 9. 目录结构（V35）

```text
index.html                    入口（唯一 owner：uiux-designer）
README.md                     本文件（版本/口径/证据入口）
NOTICE                        许可、署名、非测绘与第三方声明
LICENSE                       All Rights Reserved + 只读演示许可（中文正文为准）
config/
  release.json                ★ 版本唯一真源（五处声明的源头）
  project_manifest.json       产品声明（features / truth_policy / data_status）
  build_manifest.json         构建声明（counts / ux_audit / glb_assets）
  terrain_sources_v24.json    地形数据源状态（两站点 not_downloaded）
assets/
  css/  js/                   前端资源（不构建，直接引用）
  data/                       database.bundle.js、real_elevation.js、offline_roads.js、
                              release_manifest.json（DB 侧发布声明）
  models/                     v32_asset_manifest.json + 两个 deprecated GLB
database/                     spatial_demo.db / schema.sql / 构建与导出脚本
docs/                         架构、数据来源、DEM 说明、V16–V35 各版说明、P0 台账、版本口径
analysis/                     问题总清单、验收评分卡、执行计划、tools/check_version.py
qa/                           历史 QA 产物；V35 证据包规范见 qa/v35/README.md
```

数据库重建（仅在需要时，普通演示**不需要**这一步）：

```bash
python database/build_database.py
python database/export_frontend_bundle.py
```

> ⚠️ V35 **不允许**改数据库二进制。发布版本由 `config/release.json` 声明；DB 内 `metadata.version=6.0.0` 是数据模型版本，改动需先经 lead 批准。

**文件维护归属**（改之前先看 owner，避免多人同时写同一文件）：

| 文件 / 目录 | 维护方 | 备注 |
|---|---|---|
| `README.md`、`docs/P0台账.md`、`docs/版本声明与发布口径.md`、`docs/QA证据包规范.md`、`docs/V35_W0_版本单一源自检记录.md`、`config/release.json`、两份 `config/*manifest*`、`NOTICE` | 产品组（product-manager） | 本组只写这些 |
| `docs/CRS.md`、`config/terrain_sources_v24.json`、`config/terrain_data_manifest.json`、`assets/data/geographic_anchors.js`、`assets/data/core_geography.geojson` | geo-surveyor | **本 README 只引用，不改写** |
| `assets/data/geo_claims.json`、`analysis/geo/*` | geo-expert | 同上 |
| `index.html`、`assets/css/*`、`assets/js/app.js`、`assets/js/ui/*` | uiux-designer | 页脚版本与 `SPATIAL_RELEASE` 由其实施 |
| `assets/js/scene/*`、`assets/js/geo/*` | modeler-3d / geo-surveyor | 本组不碰 JS |

---

## 10. 文档索引

| 想看什么 | 去哪儿 |
|---|---|
| 这一版到底缺什么、怎么验 | [验收标准与评分卡](analysis/验收标准与评分卡.md)、[P0 台账](docs/P0台账.md) |
| 版本号为什么这么定、怎么升级 | [版本声明与发布口径](docs/版本声明与发布口径.md)、[`config/release.json`](config/release.json) |
| QA 证据怎么放、怎么复跑 | [QA 证据包规范](docs/QA证据包规范.md)、[`qa/v35/README.md`](qa/v35/README.md) |
| 架构与交互 | [ARCHITECTURE](docs/ARCHITECTURE.md)、[INTERACTION_SPEC](docs/INTERACTION_SPEC.md) |
| 数据来源与 DEM 现状 | [DATA_SOURCES](docs/DATA_SOURCES.md)、[地形数据来源与授权](docs/地形数据来源与授权.md)、[DEM 集成说明](docs/DEM_真实高程集成说明.md) |
| 坐标系、锚点与地形数据清单（**只读引用，维护方 geo-surveyor**） | [CRS](docs/CRS.md)、`assets/data/geographic_anchors.js`、`config/terrain_data_manifest.json`、`config/terrain_sources_v24.json`、`assets/data/core_geography.geojson` |
| 数字口径的勘误（**最高优先级**） | [账本勘误_geo复核](analysis/账本勘误_geo复核.md)、`assets/data/geo_claims.json`（归 geo-expert） |
| GLB 资产 | [GL 模型导入说明](docs/V32_GL模型导入说明.md)、[`v32_asset_manifest.json`](assets/models/v32_asset_manifest.json) |
| 发布声明（机读） | [`project_manifest.json`](config/project_manifest.json)、[`build_manifest.json`](config/build_manifest.json)、[`release_manifest.json`](assets/data/release_manifest.json) |
| 88 项问题原清单 | [3D 建模问题总清单](analysis/3D建模问题总清单.md) |
| 逐版历史（V16–V34） | `docs/` 下的 `V*` 文档；当前发布口径只认本 README 与 `config/release.json` |

---

## 11. 变更记录（V35，本文件）

- 删除首行指向不存在文件 `README_V13_请先阅读.md` 的死链（G02）。
- 版本从 V7/V6 堆叠口径收敛为 `35.0.0` 单一源，并新增五处一致性校验脚本（A01/G01/D07，VA-01）。
- 明确离线/在线边界与坐标系统差异（A10，VA-10）。
- 真实高程、开放路网、GPU、照片、在线地图改为逐条显式披露，禁止反向宣传（G03/F08/F01，VA-19）。
- GLB 裁决：保留文件、标记 `deprecated_at_runtime`、网页不加载（F08）。
- 新增 19 个历史 P0 台账与 V35 QA 证据包规范（G04/G06，VA-34/VA-40）。
- 新增 `NOTICE` 与合规边界（G12，VA-41）。

> 早期版本说明保留在 `docs/` 内作为历史记录，但**不再作为对外口径**。任何与本 README 冲突的旧文档，以本 README + `config/release.json` 为准。
