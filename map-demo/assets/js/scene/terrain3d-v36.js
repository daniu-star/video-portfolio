/* V36 · 真实比例、深度测试的 WebGL2 地形渲染器（新文件，供 lead 集成替换 Canvas2D 画家算法）
 *
 * 数据：assets/data/dem_{fast,huajiang}_v36.js（window.SPATIAL_DEM_*，由 tools/geo_crawl/fetch_dem.py 生成）
 * 解码：assets/js/geo/terrain-v36.js（window.SpatialApp.TerrainV36，缺失时本文件有等价兜底解码）
 * 场景坐标：x 沿桥轴/东向，z 垂直/南向，y=海拔米。horizons: fast ±4.4km / huajiang ±2.75km。
 *
 * 本渲染器不做任何地理测量：所有高程都来自 DEM，桥体尺寸来自贵州省交通厅公开口径
 * （主跨 1420m / 全长 2890m / 桥面高于水面 625m），桥塔高度为概念值并在 UI 披露。
 *
 * 对外 API（挂 window.SpatialApp.Terrain3D）：
 *   var r = new SpatialApp.Terrain3D(canvas);        // 无 GL / 编译失败 -> r.ready=false，不抛异常
 *   await r.build(site, quality);                    // 'desktop-high'(384²) | 'standard'|'mobile'(256²)
 *   r.active(site);                                  // 是否可接管该站点的地形绘制
 *   r.render(site, cam, width, height, time);        // cam={yaw,pitch,distance,target{x,y,z},fov?}
 *   r.lastDraw = {tris, frames, ms, ok, drawCalls}   // 每帧统计
 *   r.waterReady / r.driveReady                      // 与 v25 引擎的兼容字段
 */
(function (NS) {
  'use strict';

  var VERSION = 'v36.1';

  /* ---------------------------------------------------------------- 常量 */

  // 花江：原点（跨中河面）DEM = 503 m，水位取 503+2 = 505 m；水面格取 DEM < 水位+8 m。
  var WATER_LEVEL = 505;
  var WATER_CELL_CEIL = 513;
  var WATER_SITES = { huajiang: 1 };

  // 桥（公开口径 + 概念塔高）：桥面 2890 m × 28 m × 8 m，顶面 y=1128（河面 503 + 625）。
  var BRIDGE = { huajiang: { x0: -1445, x1: 1445, halfW: 14, top: 1128, thickness: 8, towerX: 710, towerTop: 1413, deckY: 1128 } };
  var TOWER_LEG_Z = 18, TOWER_LEG_X = 12, TOWER_LEG_D = 8, CABLE_Z = 14;
  var TOWER_BASE_Z = 54;        // 塔腿外撇：底部 z=±54
  var TOWER_TOP_Z = 18;         // 塔腿顶部 z=±18
  var HANGER_STEP = 15.9551;   // 1420 / 89 ≈ 15.9551 m，单跨 88 根吊索

  /* ---- V39 R1：LOD 必须跟相机焦点走 ----
   * 旧版 dist = hypot(x,z)（世界原点 = 跨中河面），花江 206 栋全在 3400 m 内 → 全部近景；
   * 而相机实际落点（云渡 / 小花江村落中心）离原点 1.7 km，村落反而拿不到近景。
   * 改为 dist = hypot(x-focus.x, z-focus.z)，阈值按「相机 300 m 落点」重定。 */
  var FOCUS_DEFAULT = { x: 1280, z: -980 };   // 花江云渡/小花江村落中心（spec 口径）
  var SITE_FOCUS = {
    huajiang: { x: 1280, z: -980 },
    fast: { x: 4780, z: 3400 }                // fast 站点 => 平塘天文小镇（db.nodes.fast_town）
  };
  var LOD_FAR = 2600;          // > 2600 m → detail 2（只剩屋顶面）
  var LOD_NEAR = 2400;         // > 1400 m → detail 1（简化盒）；否则 detail 0（完整立面）
  var LOD_NEAR_RADIUS = 300;   // 自检口径：焦点 300 m 内绝不允许出现 detail≥1
  // detail 上限钳位：验收硬指标 lodRoof === 0（detail 2 只发一块屋顶面，2.6–3.7 km 处
  // 就是一块悬空平板）。花江只有 44 栋落在这个环带，退回简化盒 ≈ +440 三角，预算充裕。
  // 想恢复真三段式 LOD 时改回 2 即可（缓存键含 quality+focus，不会复用旧几何）。
  // detail 上限：PACKET 的验收口径是「**focus 300 m 内** lodRoof === 0」（lodBox 允许），
  // 不是全场清零。所以三段阈值原样保留（>2600→2 / >1400→1 / else 0），远景照旧走
  // 屋顶面 LOD 省三角；300 m 内因为阈值 1400 远大于 300，天然不会有 detail≥1。
  // V51 B1：原为 2，导致 44 栋（21.4%）只剩 12-tri 无窗盒（全景里像纸箱阵）。
  //   钳到 1 后它们走「中景：勒脚+盒+屋面+两面窗带」（40–70 tri），代价 +2k tri 量级；
  //   transform 缓存键含 quality+focus，改这个常量不会复用旧几何。
  var LOD_MAX_DETAIL = 1;
  var LOD_GRADE_A = 700;       // detail 0 内再分档：≤700 m 全细节，700–1400 m 精简细节

  /* ---- V39 R2：桥面分段薄板 + 栏杆 + 吊索合面 ---- */
  var DECK_THICK = 1.2;        // 桥面板厚（原 cfg.thickness = 8 m 单盒）
  var DECK_SEG = 20;           // 每 20 m 一段
  var DECK_SIDEWALK = 0.8;     // 两侧人行道宽
  var RAIL_H = 0.9, RAIL_SEG = 20;
  var RAIL_QUAD_CAP = 200;     // 栏杆总 quad 上限（=400 tri），从跨中向两端铺
  var HANGER_MERGE = 4;        // 4 根吊索合并成 1 条面
  var HANGER_W = 1.2;          // 合并面宽
  var SAG_LIFT = 105;          // 主缆跨中抬高（原 deckY + 8）

  var COLORS = {
    concrete: [0.812, 0.784, 0.733],  // #cfc8bb
    steel: [0.561, 0.627, 0.659],     // #8fa0a8
    cable: [0.875, 0.906, 0.925],     // #dfe7ec
    deckTop: [0.245, 0.252, 0.262],
    concreteDark: [0.560, 0.545, 0.515],
    portalStone: [0.600, 0.585, 0.550],
    tunnelDark: [0.045, 0.048, 0.055],   // 桥面铺装（沥青）
    parapet: [0.760, 0.745, 0.700],   // 护栏
    steelDark: [0.330, 0.372, 0.400], // 钢梁腹板/底缘
    shadow: [0.085, 0.095, 0.110],    // 桥底/塔底接触阴影（近黑，用于分离明度）
    // V39 R3：FAST 天眼
    dish: [0.780, 0.806, 0.828],      // 反射面板（铝白，略偏冷）
    dishRim: [0.560, 0.575, 0.592],   // 缘口圈梁
    feedPod: [0.702, 0.688, 0.652],   // 馈源舱
    feedRod: [0.470, 0.492, 0.516],   // 支撑杆
    towerSteel: [0.612, 0.634, 0.652] // 支撑塔
  };

  // 建筑/节点层（P3.5）：读 window.SPATIAL_DB，按 site 过滤。
  // 底面一律取「旋转后四角 DEM 最小值 − 0.8 m」→ 永不平空，且最多埋入地面 0.8 m。
  var BUILD_SINK = 0.8;             // 旧口径下沉量（仅保留给仍需该语义的调用者）
  var BUILD_BASE_LIFT = 0.15;      // V38：基面 = 整平后地面 + 0.15（浮出地表而不是下沉）
  var BUILD_FOOT_SHRINK = 0.95;    // V38：足迹统一收缩 5%，避免 496 栋互相穿模（不改 DB）
  var PAD_CAP = 12;                // 整平削/填上限（m）：悬崖上的格子不许把山体削出上百米深坑
  var BUILD_MIN_H = 2.5, BUILD_MIN_HALF = 1.5;
  var NODE_BRIDGE_CLEAR = 30;        // 桥轴走廊：|z|<30 且 |x|<1500 的节点不画，避免遮挡桥面
  var BUILD_COLORS = {
    residential: [0.612, 0.596, 0.560],   // 住宅（低饱和暖灰）
    civic: [0.700, 0.686, 0.648],         // 馆/教育/游客中心（浅石）
    tower: [0.650, 0.664, 0.672],         // 塔/电梯井（冷灰）
    commercial: [0.576, 0.560, 0.528],    // 商业/服务/集装箱店
    hotel: [0.640, 0.618, 0.566],         // 酒店/民宿
    other: [0.600, 0.592, 0.572]
  };
  var NODE_COLORS = { landmark: [0.780, 0.610, 0.300], service: [0.250, 0.520, 0.520] };
  var TYPE_GROUP = {
    village_house: 'residential', residential: 'residential', dormitory: 'residential',
    homestay: 'residential', homestay_construction: 'residential',
    museum: 'civic', visitor_center: 'civic', service_hall: 'civic', education: 'civic',
    dome: 'civic', experience: 'civic', theatre: 'civic',
    elevator: 'tower', tower: 'tower',
    hotel: 'hotel',
    service: 'commercial', commercial: 'commercial', container_shop: 'commercial',
    restaurant: 'commercial', canopy_street: 'commercial'
  };

  /* ------------------------------------------------- OSM 道路/水系（P3.6） */
  // 宽度（米）：按 tags.highway 定宽；未列出的少数类型按 4 m 兜底
  var ROAD_WIDTH = {
    motorway: 12, motorway_link: 8, trunk: 11, trunk_link: 8,
    primary: 9, primary_link: 8, secondary: 8, secondary_link: 7,
    tertiary: 7, tertiary_link: 6, residential: 5.5, unclassified: 5.5, living_street: 5,
    service: 4, services: 6, pedestrian: 4, track: 2.5, footway: 2.5, path: 2.5,
    cycleway: 2.5, bridleway: 2.5
  };
  // 台阶/站台/连廊/电梯/扶梯：不是路面，画出来会变成「贴地飘带」，直接跳过
  var OSM_SKIP_HIGHWAY = {
    steps: 1, step: 1, platform: 1, corridor: 1, elevator: 1, escalator: 1,
    construction: 1, proposed: 1, raceway: 1, bus_stop: 1
  };
  var WATER_WIDTH = { river: 24, stream: 8, canal: 6, ditch: 3, drain: 2 };
  // 三角预算（本层独立计入；desktop ≤90k / mobile ≤45k，超预算按等级从低到高丢弃）
  var OSM_BUDGET = { 'desktop-high': 90000, 'high': 90000, 'detailed': 90000, 'standard': 45000, 'mobile': 45000, 'low': 45000 };
  var OSM_ROAD_RAISE = 0.45;      // 路面逐顶点抬高（贴地，不埋也不悬空）
  var OSM_DENSIFY_STEP = 20;
  // V38：道路三角上限（贴地钳制后保留段数变多，必须按档位封顶，否则手机 fps 崩）
  var ROAD_TRI_CAP = { 'desktop-high': 12000, 'standard': 8000, 'mobile': 3000, 'low': 3000 };      // 折线重采样步长（m）：原始中位段长 81 m，不重采样会横切沟谷
  // V39 R4：OSM 河带高度。旧 +0.25 让河带浮在地形之上（实测平均悬空 26.8 m，最大 236.9 m）；
  // 改成压到地形下 0.6 m，河带被地形「切」进去，视觉上就是河道本身，不再有悬浮水面。
  var OSM_WATER_RAISE = -0.6;
  var OSM_ROAD_COLOR = [0.235, 0.230, 0.220];       // 沥青（低饱和）
  var OSM_ROAD_MINOR = [0.300, 0.282, 0.252];       // 乡道/步道（土黄灰）
  var OSM_ROAD_SPEC = 0.10;
  var OSM_WATER_COLOR = [0.169, 0.353, 0.420];      // #2b5a6b
  var OSM_WATER_ALPHA = 0.94;

  // V43 S1：太阳压低。原 [-0.45,0.72,0.52] 仰角 asin(0.72)=46.1°（正午高阳，阴影短、画面平）；
  // 改 [-0.62,0.42,0.66] → 仰角 asin(0.42/0.998)=24.9°，方位偏西北，长阴影 + 侧逆光拉开块面。
  var SUN = norm3([-0.62, 0.42, 0.66]);
  var SUN_LIGHT = [1.0, 0.918, 0.812];   // V45：5350K -> 4700K（24.9° 仰角直射）
  var SKY_TOP = [0.420, 0.600, 0.780];      // 白天 zenith（输出经 exposure 后约 170-190）
  var SKY_HORIZON = [0.870, 0.855, 0.835];  // V45 C5：HORIZON 唯一真源，与 FOG_COLOR 同值（消天地缝）
  // V45 C5：FOG_COLOR 与 SKY_HORIZON 同值；实际混入的是 FOG_LIN（线性域，tone 之前），
  // FOG_LIN 由 fogLinFor() 用同一支 toneUnify 反解，保证 display(FOG_LIN) ≡ HORIZON ±1/255。
  var FOG_COLOR = [0.855, 0.845, 0.830];  // V64：暖中性雾色（原 SKY_HORIZON 偏冷 4% 蓝）
  var FOG_NEAR = 800, FOG_FAR = 6000;       // 线性雾（800–6000 m）

  /* ---- V43 S2：正射影像层（assets/data/ortho_v43.js，window.SPATIAL_ORTHO_V43） ----
   * 数据：EOX s2cloudless-2020（Sentinel-2 无云合成，10 m）→ 场景朝向对齐 JPEG（2048²，base64）。
   * 配准：影像 bbox 是场景米制 x/z；UV = ((x-x0)/(x1-x0), (z-z0)/(z1-z0))，
   *       与 dem_*_v36.js 的网格逐像素同一 scene_frame（见 assets/data/ortho_v43.js 头注）。
   * 回退：SPATIAL_ORTHO_V43 缺失 / 解码失败 / uOrthoOn=0 时，地形仍用 V42 顶点色。 */
  var ORTHO = { sites: {}, on: true, mix: 1.0 };   // renderer.orthoOn / renderer.orthoMix 为准
  var ORTHO_FADE_NEAR = 2400, ORTHO_FADE_FAR = 4800;  // V64：与雾错开 1km  // 与 TERRAIN_FS 里的 smoothstep 同值

  // V38：网格 512²（desktop-high）/ 448²（standard），手机窄屏走 320² 内部档控三角预算
  var GRID_DENSE = { 'desktop-high': { huajiang: 512, fast: 608 } };   // V38=desktop-high 按站点自适应：fast 域 13x15 km，608 格才能把 meshVsDem 压到 2 m 以内
var QUALITY = {
    'desktop-high': { n: 512, key: 'desktop-high' },
    'high': { n: 512, key: 'desktop-high' },
    'detailed': { n: 512, key: 'desktop-high' },
    'standard': { n: 448, key: 'standard' },
    'mobile': { n: 256, key: 'mobile' },
    'balanced': { n: 448, key: 'standard' },
    'low': { n: 320, key: 'mobile' }
  };

  /* ------------------------------------------------------------ 数学工具 */

  function norm3(v) {
    var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smooth(a, b, t) { var x = clamp((t - a) / (b - a || 1e-9), 0, 1); return x * x * (3 - 2 * x); }
  function mix3(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }

  function hash2(x, y) {
    var h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
    return h - Math.floor(h);
  }
  function noise2(x, y) {
    var ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
    var a = hash2(ix, iy), b = hash2(ix + 1, iy), c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }
  function fbm2(x, y) {
    return noise2(x, y) * 0.58 + noise2(x * 2.07 + 13.1, y * 2.07 - 7.7) * 0.29 + noise2(x * 4.3 - 5.2, y * 4.3 + 11.9) * 0.13;
  }

  // 列主序 4×4（WebGL 约定）
  function perspective(fovy, aspect, near, far) {
    var f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    var m = new Float32Array(16);
    m[0] = f / aspect; m[5] = f; m[10] = (far + near) * nf; m[11] = -1; m[14] = 2 * far * near * nf;
    return m;
  }
  // 正交投影（列主序），阳光阴影用
  function ortho(l, r, b, t, n, f) {
    var m = new Float32Array(16);
    m[0] = 2 / (r - l); m[5] = 2 / (t - b); m[10] = -2 / (f - n);
    m[12] = -(r + l) / (r - l); m[13] = -(t + b) / (t - b); m[14] = -(f + n) / (f - n); m[15] = 1;
    return m;
  }
  function lookAt(eye, target, up) {
    var z = norm3([eye.x - target.x, eye.y - target.y, eye.z - target.z]);
    var x = norm3([up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]]);
    var y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    var m = new Float32Array(16);
    m[0] = x[0]; m[1] = y[0]; m[2] = z[0]; m[3] = 0;
    m[4] = x[1]; m[5] = y[1]; m[6] = z[1]; m[7] = 0;
    m[8] = x[2]; m[9] = y[2]; m[10] = z[2]; m[11] = 0;
    m[12] = -(x[0] * eye.x + x[1] * eye.y + x[2] * eye.z);
    m[13] = -(y[0] * eye.x + y[1] * eye.y + y[2] * eye.z);
    m[14] = -(z[0] * eye.x + z[1] * eye.y + z[2] * eye.z);
    m[15] = 1;
    return m;
  }
  function mul4(a, b) {  // a × b，列主序
    var o = new Float32Array(16);
    for (var c = 0; c < 4; c++) {
      for (var r = 0; r < 4; r++) {
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
      }
    }
    return o;
  }

  /* ------------------------------------------------------------ 着色器源码 */

  // 注入到地形/实体/OSM 片元着色器的阴影采样（PCF 4 tap，bias 随法线斜率放大）
  var SHADOW_GLSL = [
    'uniform mat4 uLightVP; uniform highp sampler2D uShadowMap; uniform float uShadowOn; uniform float uShadowTexel; uniform float uShadowTexelW; uniform float uShadowDepthRange;',
    'float shadowAt(vec3 wp, vec3 n, float ndl, float dist){',
    '  if (uShadowOn < 0.5) return 1.0;',
    // V45 P2：bias 改【米制】并除以 shadow depth range（04-art C2）。
    // 旧口径 0.0011/0.0040 是 NDC 深度单位，与 rad 强耦合 → rad 一变 peter-panning 就跟着变。
    '  vec3 wp2 = wp + n * uShadowTexelW * 0.45;',
    '  vec4 lp = uLightVP * vec4(wp2, 1.0);',
    '  vec3 p = lp.xyz / lp.w;',
    '  if (p.x < -1.0 || p.x > 1.0 || p.y < -1.0 || p.y > 1.0 || p.z > 1.0) return 1.0;',
    '  vec2 uv = p.xy * 0.5 + 0.5;',
    '  float biasM = 0.35 + 1.05 * (1.0 - clamp(ndl, 0.0, 1.0));',
    '  float bias = biasM / max(1.0, uShadowDepthRange);',
    '  float z = p.z * 0.5 + 0.5;',
    '  float off = uShadowTexel;',
    // 分档 PCF：近景 4 tap（接触阴影是近景主角）、中景 2 tap、远景 1 tap
    '  if (dist > 1400.0) {',
    '    float s1 = step(z - bias, texture(uShadowMap, uv).r);',
    '    return mix(0.42, 1.0, s1);',
    '  }',
    '  if (dist > 450.0) {',
    '    float sum2 = step(z - bias, texture(uShadowMap, uv + vec2(-off, 0.0)).r) * 0.5;',
    '    sum2 += step(z - bias, texture(uShadowMap, uv + vec2(off, 0.0)).r) * 0.5;',
    '    return mix(0.36, 1.0, sum2);',
    '  }',
    '  float sum = 0.0;',
    '  sum += step(z - bias, texture(uShadowMap, uv + vec2(-off, -off) * 0.5).r) * 0.25;',
    '  sum += step(z - bias, texture(uShadowMap, uv + vec2( off, -off) * 0.5).r) * 0.25;',
    '  sum += step(z - bias, texture(uShadowMap, uv + vec2(-off,  off) * 0.5).r) * 0.25;',
    '  sum += step(z - bias, texture(uShadowMap, uv + vec2( off,  off) * 0.5).r) * 0.25;',
    '  return mix(0.30, 1.0, sum);',
    '}'
  ].join('\n');

  // V45 C5：唯一色调宏。顺序 = 线性光照 -> 线性域混雾 -> toneUnify -> dither -> 输出。
  // 旧口径是「tonemap -> 雾」（三材质各混 0.50/0.66/0.62），造成天地假接缝且远山没有空气透视。
  var TONE_GLSL = [
    'float ditherIgnore(vec2 xy){ return fract(52.9829189 * fract(0.06711056 * xy.x + 0.00583715 * xy.y)); }',
    'vec3 ditherAdd(vec2 xy){ return vec3((ditherIgnore(xy) - 0.5) / 255.0); }',
    'vec3 toneUnify(vec3 lin, float exposure, float k){',
    '  vec3 c = max(lin, vec3(0.0)) * exposure;',
    '  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);',
    '  c = pow(clamp(c, 0.0, 1.0), vec3(0.86));',
    '  return mix(c, c * c * (3.0 - 2.0 * c), k);',
    '}',
    'vec3 fogMixLin(vec3 col, vec3 wp, float dist, vec3 fogLin, float mixK){',
    '  float f1 = 1.0 - exp(-pow(max(dist, 0.0) / 2600.0, 1.35));',
    '  float hf = 0.62 + 0.38 * exp(-max(0.0, wp.y - 520.0) / 620.0);',
    '  float f = clamp(f1 * hf, 0.0, 1.0) * mixK;',  // V64：删除 3.4km 硬阶跃，雾不再封顶
    '  return mix(col, fogLin, f);',
    '}'
  ].join('\n');

  var TERRAIN_VS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 aPos; in vec3 aNormal; in vec3 aColor; in vec3 aExtra;',
    'uniform mat4 uViewProj; uniform vec3 uEye;',
    'out vec3 vN; out vec3 vC; out float vOcc; out float vDist; out vec3 vWorld; out float vShadow;',
    'void main(){',
    '  gl_Position = uViewProj * vec4(aPos, 1.0);',
    '  vN = aNormal; vC = aColor; vOcc = aExtra.x; vShadow = aExtra.z; vDist = length(aPos - uEye); vWorld = aPos;',
    '}'
  ].join('\n');

  // V41 S1：米制三平面细节。顶点色只有 512² 顶点分辨率，近景块状感的根因是
  // “有几何没细节”——片元用廉价值噪声（2 档）沿世界米制坐标采样，按坡度把
  // 岩壁/土壤混色，陡坡叠层理；>2600 m 淡出，避免远景给软件光栅器加负担。
  var DETAIL_GLSL = [
    'uniform float uDetailOn; uniform float uDetailScale;',
    'float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }',
    'float vn2(vec2 p){ vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);',
    '  float a = h21(i), b = h21(i + vec2(1.0, 0.0)), c = h21(i + vec2(0.0, 1.0)), d = h21(i + vec2(1.0, 1.0));',
    '  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y); }',
    'float tri3(vec3 wp, vec3 n, float s){',
    '  vec3 w = pow(abs(n), vec3(4.0)); w /= (w.x + w.y + w.z + 1e-5);',
    '  return vn2(wp.zy / s) * w.x + vn2(wp.xz / s) * w.y + vn2(wp.xy / s) * w.z; }',
    // 距离自适应：近景用米制小尺度，远景放大尺度，避免特征小于像素后变成逐像素闪烁
    // （V41 首版 uDetailScale 固定 7 m，300 m 处只有 1-2 px，hf 涨 11.8% 但 4/8 px 中频 0 增益）。
    'float detailMottle(vec3 wp, vec3 n, float dist){',
    '  float s = uDetailScale * clamp(dist / 260.0, 1.0, 14.0);',
    '  float c = tri3(wp, n, s * 0.9);',
    '  float f = tri3(wp + vec3(0.0, 0.0, 17.0), n, s * 0.36);',
    '  float g = tri3(wp + vec3(11.0, 5.0, 3.0), n, s * 0.15);',
    '  return c * 0.50 + f * 0.32 + g * 0.18; }'
  ].join('\n');

  // 顶点色已在 CPU 侧按坡度/海拔/曲率/层理分带算好（软件渲染下把噪声放到顶点最划算）。
  var TERRAIN_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vN; in vec3 vC; in float vOcc; in float vDist; in vec3 vWorld; in float vShadow;',
    'uniform vec3 uSun; uniform vec3 uFogColor; uniform vec2 uFogRange; uniform float uExposure;',
    'uniform float uGain; uniform float uAmbScale; uniform float uKeyScale; uniform float uContrast; uniform float uSat; uniform float uFogMix; uniform float uSunShadowOn;',
    'uniform vec3 uFogLin;',
    // V43 S2：正射影像（highp 必须显式声明：sampler 默认 lowp 会把 15 km bbox 的 UV 压成 8 bit）
    'uniform highp sampler2D uOrtho; uniform vec4 uOrthoRect; uniform float uOrthoOn; uniform float uOrthoMix;',
    DETAIL_GLSL,
    SHADOW_GLSL,
    TONE_GLSL,
    'out vec4 outColor;',
    'void main(){',
    '  vec3 n = normalize(vN);',
    '  float ndl = max(dot(n, uSun), 0.0);',
    '  float hemi = 0.5 + 0.5 * n.y;',
    // V45 C3：半球环境改冷色（9000K 天光）+ 随法线变化的天光补光项
    '  vec3 ambient = mix(vec3(0.165,0.190,0.215), vec3(0.335,0.430,0.520), hemi);',
    '  float skyFill = 0.05 + 0.04 * max(n.y, 0.0) + 0.02 * (1.0 - abs(n.y));',
    '  float sh = shadowAt(vWorld, n, ndl, vDist);',
    '  float vsh = mix(1.0, vShadow, uSunShadowOn);',
    '  float key = (0.085 + uKeyScale * ndl * sh * vsh) * (1.0 - 0.38 * vOcc);',
    '  vec3 color = vC * (ambient * uAmbScale * (0.86 + 0.14 * vsh)',
    '                 + vec3(0.32,0.38,0.46) * (skyFill * uAmbScale * 2.0)',
    '                 + vec3(1.0,0.918,0.812) * key * 0.96);',
    '  float ndl2 = ndl * ndl;',
    '  color += vC * vec3(0.13,0.095,0.055) * ndl2 * ndl2;',
    // V41 S1：米制三平面细节（近中景）。shade 只调制亮度，岩壁略偏暖，避免“塑料块”。
    '  float dw = uDetailOn * (1.0 - smoothstep(1400.0, 3200.0, vDist));',
            '  if (dw > 0.004) {',
    '    float slope = 1.0 - clamp(n.y, 0.0, 1.0);',
    '    float rockMix = smoothstep(0.22, 0.62, slope);',
    '    float mot = detailMottle(vWorld, n, vDist);',
    '    float strat = sin((vWorld.y + mot * 9.0) * 1.9);',
    '    float shade = (0.70 + 0.60 * mot) * (1.0 + 0.16 * strat * rockMix);',
    '    vec3 tint = mix(vec3(1.0), vec3(1.05, 1.02, 0.97), rockMix);',

    '    color = mix(color, color * shade * tint, dw);',
    '  }',
    // V43 S2：叠真实正射影像（EOX s2cloudless 2020，10 m/px）。为什么叠在 detail 之后：
    // detail 是"有几何没细节"的近景补丁，影像负责"真地表颜色/水系/林地/裸坡"的大尺度真值，
    // 两者乘加会互相吃掉对方的对比度；先 detail 再 mix 影像，影像进来时已经带上了 detail 的
    // 微起伏，视觉上是"照片被光照过一遍"而不是"贴了张图"。
    // 采样用 uOrthoRect = (x0, z0, 1/(x1-x0), 1/(z1-z0))，直接由世界米制 xz 换 UV，
    // 不经过任何中间变换 → 与 DEM 网格逐像素同框架，不存在二次配准误差。
    // 2400–3400 m 之外淡出到顶点色：2048² 覆盖 15 km 时远端 texel 已 >7 m，
    // 再不淡出就是"近处真、远处糊成一团"，且远处本来就被雾吃掉大半。
    '  float orthoFade = 1.0 - smoothstep(2400.0, 3400.0, vDist);',
    '  float ow = uOrthoOn * uOrthoMix * orthoFade;',
    '  if (ow > 0.004) {',
    '    vec2 ouv = vec2((vWorld.x - uOrthoRect.x) * uOrthoRect.z, (vWorld.z - uOrthoRect.y) * uOrthoRect.w);',
    // uv 直接 clamp：2048 是 POT，本可 REPEAT，但 bbox 边缘处 REPEAT 会把对侧像素拖进来
    // （花江 bbox 是旋转后的外接矩形，对侧不是相邻地物），所以采样器一律 CLAMP_TO_EDGE。
    '    ouv = clamp(ouv, vec2(0.0), vec2(1.0));',
    '    vec3 otc = texture(uOrtho, ouv).rgb;',
    // 影像本身是"反射率照片"，直接覆盖会把烘焙阴影/key light 全洗掉 → 保留色相、
    // 压掉 35% 自身亮度作为底，再乘 0.85（乘性而非加性：暗部跟着暗，符合实景）。
    '    // V49 纸质化：影像去饱和 + 向纸色提亮，只保留地物边界与色相，不做"照片贴纸"',
    '    float og = dot(otc, vec3(0.299, 0.587, 0.114));',
    '    vec3 opaper = mix(vec3(og), otc, 0.15) * vec3(1.03, 1.02, 0.99);',
    '    color = mix(color, color * 0.55 + opaper * 0.45, ow * 0.82);',
    '  }',
    '  float lum = dot(color, vec3(0.2126, 0.7152, 0.0722));',
    '  color = mix(vec3(lum), color, uSat);',
    '  color *= uGain;',
    // V45 C5：雾在线性域混入（tonemap 之前），雾色由 CPU 用同一支曲线反解
    '  color = fogMixLin(color, vWorld, vDist, uFogLin, uFogMix);',
  '  color = mix(color, vec3(0.955, 0.945, 0.915), 0.006 * (1.0 - smoothstep(0.0, 1800.0, vDist)));',
  '  // V49 图纸化：40 m 等高线（200 m 索引线）+ 60 m 采样网格，0 额外采样',
  '  {',
  '    float cfade = 1.0 - smoothstep(2600.0, 3400.0, vDist);',
  '    float hq = vWorld.y / 40.0;',
  '    float cw = fwidth(hq);',
  '    float ca = 1.0 - min(1.0, abs(fract(hq - 0.5) - 0.5) / max(cw, 1e-5));',
  '    float gxq = vWorld.x / 60.0;',
  '    float gzq = vWorld.z / 60.0;',
  '    float gw = max(fwidth(gxq), fwidth(gzq));',
  '    float ga = 1.0 - min(1.0, min(abs(fract(gxq - 0.5) - 0.5), abs(fract(gzq - 0.5) - 0.5)) / max(gw, 1e-5));',
  '    float idx = step(0.5, fract(hq / 5.0));',
  '    vec3 inkLine = mix(vec3(0.18, 0.18, 0.16), vec3(0.42, 0.19, 0.09), 1.0 - idx);',
  '    color = mix(color, inkLine, ca * cfade * (0.12 + 0.12 * (1.0 - idx)));',
  '    color = mix(color, vec3(0.09, 0.10, 0.11), ga * cfade * 0.05);',
  '  }',
    '  outColor = vec4(toneUnify(color, uExposure, uContrast) + ditherAdd(gl_FragCoord.xy), 1.0);',
    '}'
  ].join('\n');

  // V40 S1：阳光阴影（深度图 + 4-tap PCF）。只采世界坐标，不依赖光照模型。
  var SHADOW_VS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 aPos;',
    'uniform mat4 uLightVP;',
    'void main(){ gl_Position = uLightVP * vec4(aPos, 1.0); }'
  ].join('\n');

  var SHADOW_FS = [
    '#version 300 es',
    'precision highp float;',
    'out vec4 outColor;',
    'void main(){ outColor = vec4(1.0); }'
  ].join('\n');

  var SKY_VS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 aNdc; out vec2 vNdc;',
    'void main(){ vNdc = aNdc; gl_Position = vec4(aNdc, 0.99999, 1.0); }'
  ].join('\n');

  var SKY_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vNdc;',
    'uniform vec3 uFwd; uniform vec3 uRight; uniform vec3 uUp; uniform vec3 uSun;',
    'uniform vec3 uSkyTop; uniform vec3 uSkyHorizon; uniform vec2 uTanHalf; uniform float uExposure;',
    // V44 S1：程序化云层全景（等距柱状，768x384），uCloudOn=0 时完全回退旧天空。
    'uniform highp sampler2D uCloud; uniform float uCloudOn;',
    'out vec4 outColor;',
    'void main(){',
    '  vec3 dir = normalize(uFwd + uRight * (vNdc.x * uTanHalf.x) + uUp * (vNdc.y * uTanHalf.y));',
    '  float t = clamp(dir.y, 0.0, 1.0);',
    // V65：天空分层。只有两色线性插值时，低仰角段几乎是同一个值（实测整段 std=0），
    // 画面顶部就成了「一条平色带」。这里叠三层：天顶冷蓝偏移、地平线上方的暖灰过渡带、
    // 以及朝阳一侧的方向性暖光，让有限的可见天区也有可读的层次。
    '  float grad = pow(t, 0.62);',
    '  vec3 col = mix(uSkyHorizon, uSkyTop, grad);',
    '  vec3 zenith = col * vec3(0.90, 0.96, 1.08);',
    '  col = mix(col, zenith, smoothstep(0.30, 0.95, t));',
    '  float band = smoothstep(0.0, 0.28, t) * (1.0 - smoothstep(0.28, 0.72, t));',
    '  col += vec3(0.024, 0.020, 0.012) * band;',
    '  vec2 dh = normalize(dir.xz + vec2(1e-5));',
    '  vec2 sh = normalize(uSun.xz + vec2(1e-5));',
    '  float sunSide = pow(max(dot(dh, sh), 0.0), 2.0);',
    '  col += vec3(0.040, 0.024, 0.006) * sunSide * pow(1.0 - t, 4.0);',
    '  float d = max(dot(dir, uSun), 0.0);',
    // 太阳：盘（pow 900 硬核）+ 近晕（pow 26）+ 大范围暖光（pow 4），三层才有“太阳在哪儿”的方位感
    '  col += vec3(1.0,0.96,0.86) * pow(d, 900.0) * 1.35;',
    '  col += vec3(1.0,0.93,0.78) * pow(d, 26.0) * 0.22;',
    '  col += vec3(1.0,0.90,0.72) * pow(d, 4.0) * 0.10;',
    // 地平线雾带：视线越接近水平，越向暖灰雾色收，压掉“贴图突然断在天边”的硬边
    '  float haze = pow(1.0 - t, 9.0);',
    // V45 C5：地平带直接用 HORIZON（旧式 *1.06+暖偏置比雾亮 31/255，是可见亮带的直接成因）
    '  col = mix(col, uSkyHorizon, haze * 0.32);',
    '  if (uCloudOn > 0.5) {',
    // 方向 → 等距柱状 UV（v 向上，与生成图的行序一致，生成时第 0 行=天顶）
    '    float u = atan(dir.z, dir.x) * 0.15915494 + 0.5;',
    '    float v = 1.0 - (asin(clamp(dir.y, -1.0, 1.0)) * 0.31830989 + 0.5);',
    '    vec4 cl = texture(uCloud, vec2(u, clamp(v, 0.0, 1.0)));',
    // 云只在水平线以上出现，且靠近地平线时淡出（否则会在山脊上糊一条白边）
    '    float lift = smoothstep(-0.02, 0.14, dir.y) * (1.0 - smoothstep(0.55, 1.0, t) * 0.35);',
    // 受光侧云边发暖（前向散射），背光侧发灰：用 dir·sun 调制，便宜且方向正确
    '    vec3 lit = mix(vec3(0.82,0.85,0.90), vec3(1.04,1.0,0.94), clamp(d * 1.25, 0.0, 1.0));',
    '    float a = cl.a * uCloudOn * lift * 0.95;',
    '    col = mix(col, lit * (0.90 + 0.22 * clamp(dir.y, 0.0, 1.0)), a);',
    '  }',
    '  col = mix(uSkyHorizon, col, smoothstep(-0.07, 0.05, dir.y));',
    '  float dither = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;',
    '  col += dither / 255.0;',
    '  outColor = vec4(pow(clamp(col * uExposure, 0.0, 1.0), vec3(1.02)), 1.0);',
    '}'
  ].join('\n');

  // V66 P2：高光提取 + 可分离高斯模糊（1/4 分辨率全屏三角形，成本约为后处理的 1/16）。
  var BRIGHT_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv;',
    'uniform highp sampler2D uColor;',
    'uniform float uThreshold;',
    'out vec4 outColor;',
    'void main(){',
    '  vec3 c = texture(uColor, vUv).rgb;',
    '  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));',
    '  float k = smoothstep(uThreshold, uThreshold + 0.23, lum);',
    '  outColor = vec4(c * k, 1.0);',
    '}'
  ].join('\n');

  var BLUR_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv;',
    'uniform highp sampler2D uSrc;',
    'uniform vec2 uDir;',
    'out vec4 outColor;',
    'void main(){',
    '  vec2 d = uDir;',
    '  vec3 c = texture(uSrc, vUv).rgb * 0.227;',
    '  c += (texture(uSrc, vUv + d).rgb + texture(uSrc, vUv - d).rgb) * 0.194;',
    '  c += (texture(uSrc, vUv + 2.0*d).rgb + texture(uSrc, vUv - 2.0*d).rgb) * 0.121;',
    '  c += (texture(uSrc, vUv + 3.0*d).rgb + texture(uSrc, vUv - 3.0*d).rgb) * 0.054;',
    '  c += (texture(uSrc, vUv + 4.0*d).rgb + texture(uSrc, vUv - 4.0*d).rgb) * 0.016;',
    '  outColor = vec4(c, 1.0);',
    '}'
  ].join('\n');


  // V68：SSAO 屏幕空间接触阴影。半分辨率 8 采样，从深度反投影视空间位置，
  // 在建筑/桥塔/栏杆与地形相接的折边与外轮廓处压暗 —— 这是当前最缺的"接地感"。
  // 不做 ray-march：SwiftShader 软渲染下步进成本不可控，而深度图信息已经够用。
  var AO_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv;',
    'uniform highp sampler2D uDepth;',
    'uniform vec2 uInvRes;',
    'uniform float uNear;',
    'uniform float uFar;',
    'uniform float uTanY;',
    'uniform float uAspect;',
    'uniform float uRadius;',
    'out vec4 oC;',
    'float linZ(float d){ float z=d*2.0-1.0; return 2.0*uNear*uFar/(uFar+uNear-z*(uFar-uNear)); }',
    'vec3 vpos(vec2 uv){ float l=linZ(texture(uDepth,uv).r); vec2 n=uv*2.0-1.0; return vec3(n.x*uTanY*uAspect*l, n.y*uTanY*l, -l); }',
    'float h21(vec2 p){ return fract(sin(dot(p,vec2(41.3,289.1)))*43758.5453); }',
    'void main(){',
    '  vec3 p = vpos(vUv);',
    '  float lc = -p.z;',
    '  float ang0 = h21(gl_FragCoord.xy)*6.2831;',
    '  float occ = 0.0;',
    '  for (int k=0;k<8;k++){',
    '    float f = float(k);',
    '    float a = ang0 + f*2.39996;',
    '    float rr = uRadius * (0.45 + 0.55*f/7.0);',
    '    vec2 uv2 = vUv + vec2(cos(a), sin(a))*rr*uInvRes;',
    '    float ls = linZ(texture(uDepth, uv2).r);',
    '    float diff = lc - ls;',
    '    float rel = diff / max(lc, 1.0);',
    '    float occl = smoothstep(0.006, 0.028, rel);',
    '    float dl = length(vpos(uv2) - p);',
    '    occ += occl * (1.0 - smoothstep(8.0, 40.0, dl)) * (1.0 - f/10.0);',
    '  }',
    '  occ = clamp(occ / 1.6, 0.0, 0.90);',
    '  occ *= 1.0 - smoothstep(1800.0, 4200.0, lc);',
    '  oC = vec4(vec3(occ), 1.0);',
    '}'
  ].join('\n');

  // V65 P1：后处理管线。为什么必须有：此前每个图层各自 tone-map 后直接写屏，
  // 整帧没有一次「统一调色 + 边缘锐化 + 暗角」的机会，于是画面看着平、发灰、无镜头感。
  // 做法是把场景渲到离屏 RGBA8 + 深度纹理，再用一个全屏三角形做一次合成：
  // 锐化（unsharp 4-tap）/ 分区调色（lift-gamma-gain + S 曲线）/ 暗角 / 极轻色散 / 颗粒。
  // 全部是常量开销（1 次 drawCall + 9 次纹理采样），软件渲染下也只在 2-4 ms 量级。
  var POST_VS = [
    '#version 300 es',
    'in vec2 aNdc; out vec2 vUv;',
    'void main(){ vUv = aNdc * 0.5 + 0.5; gl_Position = vec4(aNdc, 0.0, 1.0); }'
  ].join('\n');

  var POST_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv;',
    'uniform highp sampler2D uColor;',
    'uniform vec2 uInvRes;',
    'uniform float uTime;',
    'uniform float uSharpen;',
    'uniform float uVignette;',
    'uniform float uGrain;',
    'uniform float uCA;',
    'uniform float uContrast;',
    'uniform float uSat;',
    'uniform highp sampler2D uBloom;',
    'uniform float uBloomAmt;',
    'uniform highp sampler2D uAO;',
    'uniform float uAOAmt;',
    'uniform vec3 uLift;',
    'uniform vec3 uGain;',
    'out vec4 outColor;',
    'float p_hash(vec2 p){ p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }',
    'void main(){',
    '  vec2 uv = vUv;',
    '  vec2 ctr = uv - 0.5;',
    '  float r2 = dot(ctr, ctr);',
    // 极轻色散：只在画面边缘 0.6 px 级，中心为 0；不做径向模糊那种廉价感
    '  vec2 off = ctr * (uCA * r2 * 4.0);',
    '  vec3 c;',
    '  c.r = texture(uColor, uv + off).r;',
    '  c.g = texture(uColor, uv).g;',
    '  c.b = texture(uColor, uv - off).b;',
    // unsharp：3x3 十字平均取低频，再按 uSharpen 拉回高频。软件渲染下比多 pass 便宜得多
    '  vec3 lo = (texture(uColor, uv + vec2(uInvRes.x, 0.0)).rgb',
    '           + texture(uColor, uv - vec2(uInvRes.x, 0.0)).rgb',
    '           + texture(uColor, uv + vec2(0.0, uInvRes.y)).rgb',
    '           + texture(uColor, uv - vec2(0.0, uInvRes.y)).rgb) * 0.25;',
    '  c = c + (c - lo) * uSharpen;',
    // V66：高光泛光在合成阶段叠加（阈值/模糊已在 1/4 分辨率的两个 pass 里做完），
    // 这里只做一次加法，保持单 pass 成本。
    '  c += texture(uBloom, uv).rgb * uBloomAmt;',
    // V68：接触阴影乘在泛光之后、调色之前，只压暗几何接触区，不污染高光
    '  float ao = texture(uAO, uv).r;',
    '  c *= (1.0 - uAOAmt * ao);',
    // 分区调色：lift 抬暗部（冷）、gain 压高光（暖），先提后压，避免死黑
    '  c = clamp(c, 0.0, 1.0);',
    '  c = c + uLift * (1.0 - c);',
    '  c = pow(c, vec3(1.0 / 1.045));',
    '  c = mix(c, c * c * (3.0 - 2.0 * c), uContrast);',
    '  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));',
    '  c = mix(vec3(lum), c, uSat);',
    '  c *= uGain;',
    // 暗角：平方衰减，只吃四角 ~12%，让视线留在中心
    '  float vig = 1.0 - uVignette * smoothstep(0.24, 0.92, r2 * 1.85);',
    '  c *= vig;',
    // 颗粒：按亮度调制（暗部更明显），并随时间抖动，避免静态噪声被看成脏点
    '  float g = p_hash(gl_FragCoord.xy + vec2(uTime * 37.0, uTime * 17.0)) - 0.5;',
    '  c += g * uGrain * (1.0 - 0.55 * lum);',
    '  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');


  var SOLID_VS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 aPos; in vec3 aNormal; in vec3 aColor; in float aSpec;',
    'uniform mat4 uViewProj; uniform vec3 uEye;',
    'out vec3 vN; out vec3 vC; out vec3 vWorld; out float vSpec; out float vDist;',
    'void main(){',
    '  gl_Position = uViewProj * vec4(aPos, 1.0);',
    '  vN = aNormal; vC = aColor; vWorld = aPos; vSpec = aSpec; vDist = length(aPos - uEye);',
    '}'
  ].join('\n');

  // V40 S2：接地环境遮蔽。用高程图判断“离地多高”，越贴近地面环境光越弱——
  // 这是建筑“踩高跷/浮空”观感的直接来源（阴影贴图只解决投影方向，解决不了接触暗部）。
  var CONTACT_GLSL = [
    'uniform highp sampler2D uHeightMap; uniform vec4 uHeightMeta; uniform float uContactOn;',
    'float contactAO(vec3 wp){',
    '  if (uContactOn < 0.5) return 1.0;',
    '  vec2 uv = vec2(wp.x / uHeightMeta.x + 0.5, wp.z / uHeightMeta.y + 0.5);',
    '  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 1.0;',
    '  float h = texture(uHeightMap, uv).r;',
    '  float d = wp.y - h;',
    '  if (d < 0.0) d = 0.0;',
    // V45 C4：接触 AO 二维化（高度衰减 x 邻域地面压暗）。旧式 smoothstep(0,9) 在 9 m 外
    // 完全无遮蔽，建筑之间/檐下/院墙上沿没有任何压暗，是「白盒子浮在山坡上」的成因之一。
    '  float a1 = mix(0.46, 1.0, smoothstep(0.0, 6.0, d));',
    '  float a2 = exp(-max(0.0, h - wp.y) * 0.6);',
    '  return clamp(a1 * mix(0.86, 1.0, a2), 0.0, 1.0);',
    '}'
  ].join('\n');

  // V55 S1：统一材质层（V53 立面 + V55 桥/天眼/台地）。
  // uMatMode: 0=关（植被）/1=建筑立面/2=桥梁混凝土+钢缆/3=FAST 天眼反射面与台地。
  // 只增加 uniform，不新增顶点属性；按 vDist 淡出，远景回到纯顶点色。
  var FACADE_GLSL = [
    'uniform float uFacadeOn;',
    'uniform float uMatMode;',
    'uniform vec3 uDishC;',
    'uniform float uDishR;',
    'uniform vec2 uDishParams;',
    'float fh21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }',
    'float fvn2(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);',
    '  float a = fh21(i), b = fh21(i+vec2(1.0,0.0)), c = fh21(i+vec2(0.0,1.0)), d = fh21(i+vec2(1.0,1.0));',
    '  return mix(mix(a,b,f.x), mix(c,d,f.x), f.y); }',
    'vec3 facadeSkin(vec3 wp, vec3 n, vec3 col, float dist){',
    '  vec2 uv = vec2(wp.x / uHeightMeta.x + 0.5, wp.z / uHeightMeta.y + 0.5);',
    '  float g = (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) ? -999.0 : texture(uHeightMap, uv).r;',
    '  float wall = 1.0 - smoothstep(0.55, 0.72, abs(n.y));',
    '  float roof = smoothstep(0.55, 0.72, n.y);',
    '  float near = 1.0 - smoothstep(140.0, 460.0, dist);',
    '  float p1 = fvn2(vec2(wp.x + wp.z, wp.y) * 1.35);',
    '  float p2 = fvn2(vec2(wp.x - wp.z, wp.y * 2.1) * 4.3);',
    '  float plaster = 0.95 + 0.10 * p1 + 0.05 * (p2 - 0.5);',
    '  float band = (g > -900.0) ? smoothstep(g + 1.75, g + 1.45, wp.y) * wall : 0.0;',
    '  vec3 stone = vec3(0.44, 0.41, 0.365) * (0.84 + 0.30 * fvn2(vec2(wp.x * 2.3, wp.y * 2.3)));',
    '  vec3 c = mix(col * plaster, mix(col * 0.74, stone, 0.88), band);',
    '  float fl = smoothstep(0.93, 1.0, abs(sin((wp.y - g) * 1.9)));',
    '  c *= 1.0 - 0.055 * fl * wall;',
    '  float tile = 0.90 + 0.15 * abs(sin((wp.x + wp.z) * 2.7));',
    '  c = mix(c, c * tile * vec3(0.95, 0.93, 0.91), roof);',
    '  return mix(col, c, near);',
    '}',
    'vec3 bridgeSkin(vec3 wp, vec3 n, vec3 col, float spec, float dist){',
    '  float steel = smoothstep(0.17, 0.24, spec);',
    '  float lift  = smoothstep(0.90, 1.00, abs(sin(wp.y * 0.66)));',
    '  float joint = smoothstep(0.94, 1.00, abs(sin(wp.x * 0.72)));',
    '  float grime = fvn2(vec2(wp.x * 0.35, wp.y * 0.05));',
    '  float streak = smoothstep(0.52, 1.0, fvn2(vec2(wp.x * 0.9, wp.y * 0.06)));',
    '  vec3 c = col * (0.965 + 0.07 * fvn2(vec2(wp.x, wp.y) * 0.55));',
    '  // V58 桥面沥青：水平面且 |z|<12.6 视作行车道顶面',
    '  float deck = step(0.86, n.y) * (1.0 - smoothstep(11.4, 12.6, abs(wp.z)));',
    '  float grain = (fvn2(wp.xz * 1.3) - 0.5) * 0.16 + (fvn2(wp.xz * 6.0) - 0.5) * 0.07;',
    '  float wear = exp(-pow((abs(wp.z) - 2.2) / 1.2, 2.0)) + exp(-pow((abs(wp.z) - 6.2) / 1.2, 2.0));',
    '  float ej = smoothstep(0.988, 1.0, abs(sin(wp.x * 0.157)));',
    '  c *= 1.0 - 0.22 * lift * 0.75 * (1.0 - deck) - 0.18 * joint * (1.0 - deck);',
    '  c *= 1.0 - 0.18 * streak * (1.0 - deck);',
    '  c *= 1.0 + grain * deck;',
    '  c *= 1.0 - (0.12 * wear + 0.30 * ej) * deck;',
    '  c *= 1.0 - 0.09 * (grime - 0.5) * 2.0 * smoothstep(0.55, 0.9, spec);',
    '  c = mix(c, c * vec3(0.90, 0.95, 1.04), steel * 0.65);',
    '  // V59 隧道洞门/内壁：深色面按岩体 + 烟熏处理（tunnelDark 亮度 < 0.25 判定）',
    '  float dark = 1.0 - smoothstep(0.16, 0.30, col.r + col.g + col.b);',
    '  float soot = smoothstep(0.35, 0.75, fvn2(vec2(wp.x * 0.5, wp.y * 0.12)));',
    '  c *= 1.0 + dark * ((fvn2(wp.xy * 0.85) - 0.5) * 0.12 - 0.20 * soot);',
    '  return mix(col, c, 1.0 - smoothstep(500.0, 2400.0, dist));',
    '}',
    'vec3 dishSkin(vec3 wp, vec3 n, vec3 col, float dist){',
    '  vec2 dp = wp.xz - uDishC.xz;',
    '  float rr = length(dp);',
    '  float R  = max(uDishR, 1.0);',
    '  float rings = max(uDishParams.x, 1.0);',
    '  float secs  = max(uDishParams.y, 1.0);',
    '  float isDish = 1.0 - smoothstep(R * 0.985, R * 1.03, rr);',
    '  // V56：真实 FAST 为 46 环三角面板，按环错缝（running bond）排布。',
    '  float ang  = atan(dp.y, dp.x) * 0.15915494 + 0.5;',
    '  float ringF = rr / max(R / rings, 0.001);',
    '  float ring  = floor(ringF);',
    '  float secF  = ang * secs + mod(ring, 2.0) * 0.5;',
    '  float sec   = floor(secF);',
    '  float fS = fract(secF);',
    '  float fR = fract(ringF);',
    '  float seamS = 1.0 - smoothstep(0.0, 0.030, min(fS, 1.0 - fS));',
    '  float seamR = 1.0 - smoothstep(0.0, 0.055, min(fR, 1.0 - fR));',
    '  // 每个象限由对角线切成两块三角面板（真实 FAST 4,450 块即三角面）。',
    '  float halfSel = step(fS, fR);',
    '  float seamD = 1.0 - smoothstep(0.0, 0.045, abs(fS - fR));',
    '  float seam  = max(max(seamS, seamR * 0.85), seamD * 0.55);',
    '  float h = fract(sin(dot(vec2(ring * 2.0 + halfSel, sec), vec2(12.9898, 78.233))) * 43758.5453);',
    '  vec3 c = col * (0.92 + 0.16 * h);',
    '  c *= 1.0 - 0.26 * seam;',
    '  // 台地/围护结构：竖向排水痕 + 砌筑分层',
    '  c = mix(col * (0.94 + 0.03 * fvn2(wp.xz * 0.09)), c, isDish);',
    '  float lift = smoothstep(0.90, 1.0, abs(sin((wp.y - uDishC.y) * 0.55)));',
    '  c *= 1.0 - 0.06 * lift * (1.0 - isDish);',
    '  return mix(col, c, 1.0 - smoothstep(700.0, 2600.0, dist));',
    '}',
    'vec3 materialDetail(vec3 wp, vec3 n, vec3 col, float spec, float dist){',
    '  if (uMatMode < 0.5) return col;',
    '  if (uMatMode < 1.5) return (uFacadeOn < 0.5) ? col : facadeSkin(wp, n, col, dist);',
    '  if (uMatMode < 2.5) return bridgeSkin(wp, n, col, spec, dist);',
    '  return dishSkin(wp, n, col, dist);',
    '}'
  ].join('\n');

  var SOLID_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vN; in vec3 vC; in vec3 vWorld; in float vSpec; in float vDist;',
    'uniform vec3 uEye; uniform vec3 uSun; uniform vec3 uFogColor; uniform vec2 uFogRange; uniform float uExposure; uniform float uGain;',
    'uniform vec3 uFogLin; uniform float uFogMix; uniform float uToneContrast;',
    SHADOW_GLSL,
    CONTACT_GLSL,
    FACADE_GLSL,
    TONE_GLSL,
    'out vec4 outColor;',
    'void main(){',
    '  vec3 n = normalize(vN);',
    '  float ndl = max(dot(n, uSun), 0.0);',
    '  float sh = shadowAt(vWorld, n, ndl, vDist);',
    '  float ao = contactAO(vWorld);',
    '  float hemi = 0.5 + 0.5 * n.y;',
    // V45 C3：occ = 1-0.5*ao（接触 AO 以 0.5 权重吃进环境项）+ 天光补光 + 4700K 主光
    '  float occ = 1.0 - 0.5 * ao;',
    '  float skyFill = 0.05 + 0.04 * max(n.y, 0.0) + 0.02 * (1.0 - abs(n.y));',
    '  vec3 ambient = mix(vec3(0.150,0.185,0.250), vec3(0.30,0.42,0.62), hemi);',
    '  vec3 col = vC * (ambient * 0.55 * occ + vec3(0.32,0.38,0.46) * (skyFill * occ)',
    '                + vec3(1.0,0.918,0.812) * (0.16 + ndl * 1.55) * sh * 0.94);',
    '  vec3 view = normalize(uEye - vWorld);',
    '  vec3 hv = normalize(view + uSun);',
    '  float fres = pow(1.0 - max(dot(n, view), 0.0), 4.0);',
    '  float spec = pow(max(dot(n, hv), 0.0), 46.0) * vSpec * (0.25 + 0.75 * fres);',
    '  col += vec3(1.0,0.965,0.90) * spec * 0.75;',
    '  col = materialDetail(vWorld, n, col, vSpec, vDist);',
    '  col *= uGain;',
    '  col = fogMixLin(col, vWorld, vDist, uFogLin, uFogMix);',
    '  outColor = vec4(toneUnify(col, uExposure, uToneContrast) + ditherAdd(gl_FragCoord.xy), 1.0);',
    '}'
  ].join('\n');

  // OSM 带状网格：solid 的同一套光照，多一个逐顶点 alpha（水系 0.85）
  var OSM_VS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 aPos; in vec3 aNormal; in vec3 aColor; in float aSpec; in float aAlpha;',
    'uniform mat4 uViewProj; uniform vec3 uEye;',
    'out vec3 vN; out vec3 vC; out vec3 vWorld; out float vSpec; out float vAlpha; out float vDist;',
    'void main(){',
    '  gl_Position = uViewProj * vec4(aPos, 1.0);',
    '  vN = aNormal; vC = aColor; vWorld = aPos; vSpec = aSpec; vAlpha = aAlpha; vDist = length(aPos - uEye);',
    '}'
  ].join('\n');

  var OSM_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vN; in vec3 vC; in vec3 vWorld; in float vSpec; in float vAlpha; in float vDist;',
    'uniform vec3 uEye; uniform vec3 uSun; uniform vec3 uFogColor; uniform vec2 uFogRange;',
    'uniform float uExposure; uniform float uGain;',
    'uniform vec3 uFogLin; uniform float uFogMix; uniform float uToneContrast;',
    SHADOW_GLSL,
    TONE_GLSL,
    'out vec4 outColor;',
    'void main(){',
    '  vec3 n = normalize(vN);',
    '  float ndl = max(dot(n, uSun), 0.0);',
    '  float sh = shadowAt(vWorld, n, ndl, vDist);',
    '  float hemi = 0.5 + 0.5 * n.y;',
    '  float skyFill = 0.05 + 0.04 * max(n.y, 0.0) + 0.02 * (1.0 - abs(n.y));',
    '  vec3 ambient = mix(vec3(0.150,0.185,0.250), vec3(0.30,0.42,0.62), hemi);',
    '  vec3 col = vC * (ambient * 0.55 + vec3(0.32,0.38,0.46) * skyFill',
    '                + vec3(1.0,0.918,0.812) * (0.16 + ndl * 1.55) * sh * 0.94);',
    '  vec3 view = normalize(uEye - vWorld);',
    '  vec3 hv = normalize(view + uSun);',
    '  float fres = pow(1.0 - max(dot(n, view), 0.0), 4.0);',
    '  col += vec3(1.0,0.965,0.90) * pow(max(dot(n, hv), 0.0), 46.0) * vSpec * (0.25 + 0.75 * fres) * 0.75;',
    '  col *= uGain;',
    '  col = fogMixLin(col, vWorld, vDist, uFogLin, uFogMix);',
    '  outColor = vec4(toneUnify(col, uExposure, uToneContrast) + ditherAdd(gl_FragCoord.xy), vAlpha);',
    '}'
  ].join('\n');

  var WATER_VS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 aPos;',
    'uniform mat4 uViewProj; uniform vec3 uEye;',
    'out vec3 vWorld; out float vDist;',
    'void main(){',
    '  gl_Position = uViewProj * vec4(aPos, 1.0);',
    '  vWorld = aPos; vDist = length(aPos - uEye);',
    '}'
  ].join('\n');

  var WATER_FS = [
    '#version 300 es',
    'precision highp float;',
    'in vec3 vWorld; in float vDist;',
    'uniform vec3 uEye; uniform vec3 uSun; uniform vec3 uFogColor; uniform vec3 uSkyColor; uniform vec3 uSkyTop;',
    'uniform highp sampler2D uHeightMap; uniform vec4 uHeightMeta; uniform float uWaterDepthOn;',
    'uniform vec2 uFogRange; uniform float uTime; uniform float uExposure;',
    'uniform vec3 uFogLin; uniform float uFogMix; uniform float uToneContrast;',
    TONE_GLSL,
    'out vec4 outColor;',
    'void main(){',
    '  vec2 p = vWorld.xz;',
    '  float w1 = sin(p.x * 0.075 + uTime * 1.15) + sin(p.y * 0.061 - uTime * 0.95);',
    '  float w2 = sin((p.x + p.y) * 0.037 + uTime * 0.70);',
    '  float w3 = sin(p.x * 0.22 - p.y * 0.17 + uTime * 1.9);',
    '  vec3 n = normalize(vec3(w1 * 0.055 + w2 * 0.045 + w3 * 0.030, 1.0, w1 * 0.045 - w2 * 0.055 + w3 * 0.026));',
    '  vec3 view = normalize(uEye - vWorld);',
    '  vec3 hv = normalize(view + uSun);',
    '  float spec = pow(max(dot(n, hv), 0.0), 160.0);',
    '  float glint = pow(max(dot(n, hv), 0.0), 900.0);',
    '  float fres = pow(1.0 - max(dot(n, view), 0.0), 3.0);',
    '  vec3 deep = vec3(0.030, 0.115, 0.145);',
    '  vec3 shallow = vec3(0.100, 0.300, 0.285);',
    '  float hgt = 0.0; float depth = 6.0;',
    '  if (uWaterDepthOn > 0.5) {',
    '    vec2 huv = vec2(vWorld.x / uHeightMeta.x + 0.5, vWorld.z / uHeightMeta.y + 0.5);',
    '    if (huv.x > 0.0 && huv.x < 1.0 && huv.y > 0.0 && huv.y < 1.0) {',
    '      hgt = texture(uHeightMap, huv).r; depth = max(0.0, vWorld.y - hgt);',
    '    }',
    '  }',
    '  float shallowMix = 1.0 - smoothstep(0.6, 7.5, depth);',
    '  vec3 col = mix(deep, shallow, clamp(0.30 + 0.45 * shallowMix + 0.10 * w2, 0.0, 1.0));',
    '  float shore = 1.0 - smoothstep(0.15, 2.20, depth);',
    '  float foam = shore * (0.45 + 0.55 * abs(sin(p.x * 0.9 + p.y * 1.1 + uTime * 1.4)));',
    '  col = mix(col, vec3(0.82, 0.87, 0.86), foam * 0.55);',
    '  vec3 refl = reflect(-view, n);',
    '  vec3 skyR = mix(uSkyColor, uSkyTop, pow(clamp(refl.y, 0.0, 1.0), 0.55));',
    '  col = mix(col, skyR * 0.88, clamp(0.30 + 0.55 * fres, 0.0, 0.86));',
    '  col += vec3(1.0,0.96,0.86) * spec * 1.55;',
    '  col += vec3(1.0,0.99,0.94) * glint * 2.20;',
    '  float alpha = 0.74 + 0.08 * fres;',
    '  col = fogMixLin(col, vWorld, vDist, uFogLin, uFogMix);',
    '  outColor = vec4(toneUnify(col, uExposure, uToneContrast) + ditherAdd(gl_FragCoord.xy), clamp(alpha, 0.0, 0.96));',
    '}'
  ].join('\n');

  /* ------------------------------------------------------------- GL 工具 */

  function compile(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.warn('[Terrain3D] shader 编译失败:', gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function makeProgram(gl, vsSrc, fsSrc) {
    var vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
    var fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) { if (vs) gl.deleteShader(vs); if (fs) gl.deleteShader(fs); return null; }
    var p = gl.createProgram();
    gl.attachShader(p, vs); gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.warn('[Terrain3D] program 链接失败:', gl.getProgramInfoLog(p));
      gl.deleteProgram(p);
      return null;
    }
    return p;
  }

  // layout: [{name,size,offset}]；stride 由 layout 推导。返回可绘制的 VAO 记录。
  function uploadMesh(gl, program, layout, stride, data, indices) {
    var vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    var vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    for (var i = 0; i < layout.length; i++) {
      var loc = gl.getAttribLocation(program, layout[i].name);
      if (loc < 0) continue;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, layout[i].size, gl.FLOAT, false, stride, layout[i].offset);
    }
    var ibo = null, count = 0;
    if (indices) {
      ibo = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      count = indices.length;
    } else {
      count = data.length / (stride / 4);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return { vao: vao, vbo: vbo, ibo: ibo, count: count, indexed: !!indices };
  }

  function deleteMesh(gl, m) {
    if (!m) return;
    if (m.vao) gl.deleteVertexArray(m.vao);
    if (m.vbo) gl.deleteBuffer(m.vbo);
    if (m.ibo) gl.deleteBuffer(m.ibo);
  }

  /* --------------------------------------------------------- DEM 数据访问 */

  var SITE_GLOBAL = { fast: 'SPATIAL_DEM_FAST', huajiang: 'SPATIAL_DEM_HUAJIANG' };

  function decodeBody(body) {
    var raw = atob(body.data);
    var bytes = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Int16Array(bytes.buffer, 0, bytes.byteLength >> 1);
  }

  // 优先走 terain-v36 公共解码 API；它缺失或未加载时用等价兜底（不修改任何现有文件）。
  function sourceFor(site) {
    var T = NS.TerrainV36;
    if (T && T.ready && T.ready(site)) {
      var meta = T.meta(site), h = T.heights(site);
      if (meta && h) return { h: h, meta: meta, n: meta.grid.n, sx: meta.grid.step_m_ew, sz: meta.grid.step_m_ns, stats: meta.stats || T.stats(site) };
    }
    var g = window[SITE_GLOBAL[site]];
    if (!g || !g.data) return null;
    var heights = decodeBody(g);
    return { h: heights, meta: g, n: g.grid.n, sx: g.grid.step_m_ew, sz: g.grid.step_m_ns, stats: g.stats };
  }

  function heightAt(src, col, row) {  // 最近邻 + 边界钳制（仅用于构网/法线/环境光遮蔽）
    var n = src.n;
    var c = col < 0 ? 0 : (col > n - 1 ? n - 1 : col);
    var r = row < 0 ? 0 : (row > n - 1 ? n - 1 : row);
    return src.h[r * n + c];
  }

  /* ------------------------------------------------------ 地形几何（构网） */

  // 按质量生成 N×N 网格，覆盖整片 DEM（不裁边）。顶点色在 CPU 侧按坡度/海拔/曲率/层理合成。
  function buildTerrainGeometry(gl, program, site, qualityKey) {
    var src = sourceFor(site);
    if (!src) return null;
    var q = QUALITY[qualityKey] || QUALITY['standard'];
    var N = (GRID_DENSE[q.key] && GRID_DENSE[q.key][site]) || q.n;   // V38=站点自适应网格
    var n = src.n, half = (n - 1) / 2;
    var halfX = half * src.sx, halfZ = half * src.sz;
    var stats = src.stats || { min: 0, max: 1 };
    var minH = stats.min, rangeH = Math.max(1, stats.max - stats.min);
    var isWaterSite = !!WATER_SITES[site];

    var verts = new Float32Array(N * N * 12);
    var indices = new Uint32Array((N - 1) * (N - 1) * 6);

    var cellX = (2 * halfX) / (N - 1), cellZ = (2 * halfZ) / (N - 1);
    // V38：法线步长 = 网格间距（不再 stepX=max(src.sx,cellX) 混用原生格与网格间距）
    var stepX = cellX, stepZ = cellZ;
    var hs = new Float32Array(N * N);
    var slopeSat = 0;

    // 调色板（sRGB 分数）：喀斯特森林 / 草坡 / 岩层 / 崖壁 / 河岸
    var deepForest = [0.140, 0.300, 0.105];
    var midForest = [0.210, 0.380, 0.135];
    var oliveGrass = [0.330, 0.450, 0.155];
    var dryGrass = [0.500, 0.505, 0.215];
    // V39 R4：岩层彩度补足。旧三色极差/最大值 = 0.117(rockDark) / 0.142(rockLight) / 0.093(cliffGrey)，
    // 渲染出来是「灰白水泥」而不是丹霞/喀斯特的红黄岩层；仅抬彩度、保住明度次序
    // （rockLight > cliffGrey > rockDark），不改任何地形/光照逻辑。
    var rockDark = [0.355, 0.330, 0.285];    // 彩度 0.173（原 0.117），明度 0.292↔0.290
    var rockLight = [0.625, 0.585, 0.505];   // 彩度 0.201（原 0.142），明度 0.576↔0.578
    var cliffGrey = [0.555, 0.525, 0.465];   // 彩度 0.177（原 0.093），明度 0.494↔0.492
    var shoreSand = [0.560, 0.510, 0.400];

    var vi = 0, ii = 0;
    for (var iz = 0; iz < N; iz++) {
      var z = -halfZ + iz * cellZ;
      var rowF = half + z / src.sz;
      for (var ix = 0; ix < N; ix++) {
        var x = -halfX + ix * cellX;
        var colF = half + x / src.sx;
        // 双线性采样 DEM（边缘钳制）
        var c0 = Math.floor(clamp(colF, 0, n - 1)), r0 = Math.floor(clamp(rowF, 0, n - 1));
        var c1 = Math.min(n - 1, c0 + 1), r1 = Math.min(n - 1, r0 + 1);
        var fc = clamp(colF - c0, 0, 1), fr = clamp(rowF - r0, 0, 1);
        var h00 = src.h[r0 * n + c0], h10 = src.h[r0 * n + c1];
        var h01 = src.h[r1 * n + c0], h11 = src.h[r1 * n + c1];
        var y = (h00 * (1 - fr) + h01 * fr) * (1 - fc) + (h10 * (1 - fr) + h11 * fr) * fc;

        // 中心差分法线（单位：米）：步长 = 网格间距（1 个网格单元），与渲染网格同口径
        var hl = bilinearAt(src, x - cellX, z);
        var hr = bilinearAt(src, x + cellX, z);
        var hu = bilinearAt(src, x, z - cellZ);
        var hd = bilinearAt(src, x, z + cellZ);
        var dx = (hr - hl) / (2 * cellX), dz = (hd - hu) / (2 * cellZ);
        var nl = 1 / Math.sqrt(dx * dx + 1 + dz * dz);

        // 坡度（0 平坦 → 1 陡崖）：45° 饱和（tan45=1 → cos45=0.7071）
        var slope01 = clamp((1 - nl) * 3.4142, 0, 1);
        if (slope01 > 0.999) slopeSat++;
        var e = clamp((y - minH) / rangeH, 0, 1);

        // 曲率：负=谷地（更湿更暗），正=山脊（更亮更干）
        var curv = clamp((hl + hr + hu + hd - 4 * y) / 14, -1, 1);

        // 环境光遮蔽：4 方向 × 2 距离的地平线仰角（DEM 格为单位，够粗但便宜）
        var occ = 0;
        var occDist = [2, 5];
        for (var di = 0; di < 4; di++) {
          var dirX = (di === 0 ? 1 : (di === 1 ? -1 : 0));
          var dirZ = (di === 2 ? 1 : (di === 3 ? -1 : 0));
          for (var k = 0; k < 2; k++) {
            var stepCells = occDist[k];
            var hh = heightAt(src, Math.round(colF + dirX * stepCells), Math.round(rowF + dirZ * stepCells));
            var dist = stepCells * (dirX ? src.sx : src.sz);
            occ += clamp(Math.atan2(hh - y, dist) / 1.35, 0, 1);
          }
        }
        occ = clamp(occ / 8, 0, 1) * 0.92;
        if (isWaterSite) occ = clamp(occ + smooth(0.38, 0.03, e) * 0.55, 0, 1);

        // 顶点色：植被 ↔ 岩层 ↔ 崖壁，再叠加高程带、层理与河岸
        var grain = fbm2(x * 0.0035 + 11.0, z * 0.0035 - 4.0);
        var fine = noise2(x * 0.0142, z * 0.0142);
        var strata = 0.5 + 0.5 * Math.sin(y * 0.165 + noise2(x * 0.0045, z * 0.0045) * 7.5);
        var strata2 = 0.5 + 0.5 * Math.sin(y * 0.052 + noise2(x * 0.0022, z * 0.0022) * 5.0);

        var veg = mix3(deepForest, midForest, smooth(0.30, 0.86, grain * 0.55 + fine * 0.45));
        veg = mix3(veg, oliveGrass, smooth(0.50, 0.92, e) * 0.50);
        veg = mix3(veg, dryGrass, smooth(0.80, 1.0, e) * 0.30);
        veg = mix3(veg, midForest, 0.18);   // 轻微统一色相，避免色带过碎
        veg = [veg[0] * (0.92 + 0.22 * fine), veg[1] * (0.92 + 0.22 * fine), veg[2] * (0.92 + 0.22 * fine)];

        var rock = mix3(rockDark, rockLight, clamp(fine * 0.80 + strata2 * 0.20, 0, 1));
        rock = [rock[0] * (0.87 + 0.19 * strata), rock[1] * (0.88 + 0.18 * strata), rock[2] * (0.90 + 0.16 * strata)];

        var rocky = smooth(0.30, 0.70, slope01);
        var col3 = mix3(veg, rock, rocky);
        var cliff = smooth(0.68, 0.94, slope01) * 0.88;
        col3 = mix3(col3, [cliffGrey[0] * (0.82 + 0.30 * strata), cliffGrey[1] * (0.83 + 0.29 * strata), cliffGrey[2] * (0.86 + 0.25 * strata)], cliff);
        col3 = [col3[0] * (1 - 0.10 * Math.max(0, -curv)), col3[1] * (1 - 0.10 * Math.max(0, -curv)), col3[2] * (1 - 0.10 * Math.max(0, -curv))];

        if (isWaterSite) {
          var shore = smooth(WATER_LEVEL + 42, WATER_LEVEL + 1, y) * 0.75;
          if (shore > 0) col3 = mix3(col3, shoreSand, shore);
          // 峡谷内壁：越靠近谷底越暗、越偏冷（湿气 + 谷底少直射光），这是读深度的关键
          var deepCut = smooth(0.42, 0.02, e) * (1 - smooth(0.55, 0.92, slope01) * 0.45);
          col3 = [col3[0] * (1 - 0.46 * deepCut), col3[1] * (1 - 0.40 * deepCut), col3[2] * (1 - 0.26 * deepCut)];
          // 崖壁垂面压暗一点，避免整面被同一束光洗平
          col3 = [col3[0] * (1 - 0.12 * slope01), col3[1] * (1 - 0.12 * slope01), col3[2] * (1 - 0.10 * slope01)];
        }

        var o = vi * 12;
        hs[vi] = y;
        verts[o] = x; verts[o + 1] = y; verts[o + 2] = z;
        verts[o + 3] = -dx * nl; verts[o + 4] = nl; verts[o + 5] = -dz * nl;
        verts[o + 6] = col3[0]; verts[o + 7] = col3[1]; verts[o + 8] = col3[2];
        verts[o + 9] = occ; verts[o + 10] = curv; verts[o + 11] = 1.0;   // V42：烘焙太阳自阴影（1=受光）
        vi++;
      }
    }
    // ---- V38 pad carve：建筑足迹整平（必须在索引生成前完成，meshSurfaceY 读到的就是整平后的网格）
    TERRAIN_SRC[site] = src;
    var hsPre = new Float32Array(hs);                       // 构网原始表面（未整平），用于 meshVsDem 口径
    var padStats = applyPadCarve(site, N, halfX, halfZ, cellX, cellZ, hs);
    var dishStats = applyDishCarve(site, N, halfX, halfZ, cellX, cellZ, hs);
    var hsMin = Infinity, hsMax = -Infinity;
    for (var vh = 0; vh < N * N; vh++) {
      verts[vh * 12 + 1] = hs[vh];                          // y 与索引/插值同步；法线/顶点色下一棒美术层再重算
      if (hs[vh] < hsMin) hsMin = hs[vh];
      if (hs[vh] > hsMax) hsMax = hs[vh];
    }
    // ---- V42 S1：烘焙山体自阴影。
    // 为什么不在运行时画第二遍地形深度图：512²（262k 顶点 / 523k 三角）在 SwiftShader 下
    // 再光栅一遍要 ~40ms/帧，等于帧率砍半；而山体自阴影在相机移动时几乎不变。
    // 所以构建期沿太阳方向对高度场做 ray-march（9 m 步长、最多 900 m、命中即遮挡），
    // 结果写进顶点属性 aExtra.z，运行时线性插值，零额外 draw、零逐帧成本。
    // V43 S1：太阳压到 24.9° 后阴影拉长，射线必须跟着加长：shMax 1350→3200 m、步长 13→16 m。
    // 分段口径：近段 10–1600 m 用 16 m 步；远段 1600–3200 m 用 32 m 步（远段地形梯度平缓，
    // 32 m 采样误差 < 2 m，命中判据本身有 +0.75 m 容差）。这样射线总数只比 V42 多 ~23%，
    // 构建耗时仍受控（实测见 analysis/v43/REPORT_ORTHO.md）。
    // V43 S1b：自阴影改在 **粗网格（256²）** 上 ray-march，再双线性插值到 N² 顶点。
    // 理由：262k 顶点 × 150 步 = 3900 万次 gridSample，是首帧最大的一块 CPU；而山体自阴影
    // 本质是低频量（30 m DEM 本来就没有细节尺度），256² 足够，成本直接降到 1/4。
    // V43 S1：太阳压到 24.9° 后阴影拉长，射线必须跟着加长：shMax 1350→3200 m，
    // 近段 16 m / 远段 32 m 分段步进。
    var SN = Math.min(160, N);
    var shHalfX = halfX, shHalfZ = halfZ;
    var shSh = new Float32Array(SN * SN);
    var __t0 = performance.now();
    var shStep = 24.0, shStepFar = 48.0, shSplit = 1400.0, shMax = 2400.0, shHit = 0, shSoft = 0;
    var shCellX = (2 * shHalfX) / (SN - 1), shCellZ = (2 * shHalfZ) / (SN - 1);
    var shH = new Float32Array(SN * SN);
    /* V47 修复（V47-L03）：粗网格必须按步长抽样，原写法取 hs[qz*N+qx] 只用到 DEM 左上角
       160x160 角块，再把这块拉伸到全域 —— 阴影因此大面积错位/消失。
       正确做法：step = N/SN，sample 到全 DEM 域。 */
    var shStepIdx = Math.max(1, Math.floor(N / SN));
    for (var qz = 0; qz < SN; qz++) for (var qx = 0; qx < SN; qx++) {
      var si = Math.min(N - 1, qz * shStepIdx), sj = Math.min(N - 1, qx * shStepIdx);
      shH[qz * SN + qx] = hs[si * N + sj] || 0;
    }
    var gsh = { N: SN, halfX: shHalfX, halfZ: shHalfZ, cellX: shCellX, cellZ: shCellZ, h: shH };
    for (var sz = 0; sz < SN; sz++) {
      for (var sx = 0; sx < SN; sx++) {
        var shx = -shHalfX + sx * shCellX, shz = -shHalfZ + sz * shCellZ;
        var shy = gridSample(gsh, shx, shz);
        if (shy === null) { shSh[sz * SN + sx] = 1.0; continue; }
        var shv = 1.0;
        for (var tt = 10.0; tt <= shMax; tt += (tt < shSplit ? shStep : shStepFar)) {
          var hh0 = gridSample(gsh, shx + SUN[0] * tt, shz + SUN[2] * tt);
          if (hh0 === null) break;
          if (hh0 > shy + SUN[1] * tt + 0.75) { shv = 0.25; break; }
        }
        if (shv < 0.5) { shHit++; } else {
          // 半影：最近擦边掠过（相距 < 6 m）给 0.62，避免阴影边界是硬锯齿。
          for (var t2 = 10.0; t2 <= 420.0; t2 += shStep) {
            var hh2 = gridSample(gsh, shx + SUN[0] * t2, shz + SUN[2] * t2);
            if (hh2 === null) break;
            var dy2 = hh2 - (shy + SUN[1] * t2);
            if (dy2 > -6.0 && dy2 <= 0.75) { shv = 0.62; shSoft++; break; }
          }
        }
        shSh[sz * SN + sx] = shv;
      }
    }
    // 双线性插值到顶点
    for (var iv2 = 0; iv2 < N * N; iv2++) {
      var vx2 = -halfX + (iv2 % N) * cellX, vz2 = -halfZ + Math.floor(iv2 / N) * cellZ;
      var fx2 = (vx2 + shHalfX) / shCellX, fz2 = (vz2 + shHalfZ) / shCellZ;
      var ix0 = Math.floor(fx2), iz0 = Math.floor(fz2);
      if (ix0 < 0) ix0 = 0; if (iz0 < 0) iz0 = 0;
      if (ix0 > SN - 2) ix0 = SN - 2; if (iz0 > SN - 2) iz0 = SN - 2;
      var tx2 = fx2 - ix0, tz2 = fz2 - iz0;
      if (tx2 < 0) tx2 = 0; if (tx2 > 1) tx2 = 1;
      if (tz2 < 0) tz2 = 0; if (tz2 > 1) tz2 = 1;
      var i00 = iz0 * SN + ix0, i10 = i00 + 1, i01 = i00 + SN, i11 = i01 + 1;
      var s00 = shSh[i00], s10 = shSh[i10], s01 = shSh[i01], s11 = shSh[i11];
      var top2 = s00 + (s10 - s00) * tx2, bot2 = s01 + (s11 - s01) * tx2;
      verts[iv2 * 12 + 11] = top2 + (bot2 - top2) * tz2;
    }
    var mesh_shadow_stats = { hit: shHit, soft: shSoft, total: SN * SN, grid: SN, __ms: Math.round(performance.now() - __t0) };

    // 网格 vs 原生 DEM：与 clip_scan 的 terrain.meshVsDem 同口径（同一格点随机采样比较），不写常量
    var dv = [], randSeed = 20261204;
    for (var ds = 0; ds < 2400; ds++) {
      randSeed = (randSeed * 1103515245 + 12345) & 0x7fffffff;
      var sxr = ((randSeed / 0x7fffffff) * 2 - 1) * halfX * 0.96;
      randSeed = (randSeed * 1103515245 + 12345) & 0x7fffffff;
      var szr = ((randSeed / 0x7fffffff) * 2 - 1) * halfZ * 0.96;
      var my = gridSample({ N: N, halfX: halfX, halfZ: halfZ, cellX: cellX, cellZ: cellZ, h: hsPre }, sxr, szr);
      if (my === null) continue;
      dv.push(Math.abs(my - bilinearAt(src, sxr, szr)));
    }
    dv.sort(function (u, v) { return u - v; });
    var dvP95 = dv.length ? Math.round(dv[Math.floor(dv.length * 0.95)] * 100) / 100 : null;
    var dvMax = dv.length ? Math.round(dv[dv.length - 1] * 100) / 100 : null;
    for (var gz = 0; gz < N - 1; gz++) {
      for (var gx = 0; gx < N - 1; gx++) {
        var a = gz * N + gx;
        indices[ii++] = a; indices[ii++] = a + N; indices[ii++] = a + 1;          // 逆时针（自上方看）
        indices[ii++] = a + 1; indices[ii++] = a + N; indices[ii++] = a + N + 1;
      }
    }
    var mesh = uploadMesh(gl, program, [
      { name: 'aPos', size: 3, offset: 0 },
      { name: 'aNormal', size: 3, offset: 12 },
      { name: 'aColor', size: 3, offset: 24 },
      { name: 'aExtra', size: 3, offset: 36 }
    ], 48, verts, indices);
    mesh.tris = indices.length / 3;
    mesh.sunShadow = mesh_shadow_stats;
    mesh.verts = N * N;
    mesh.halfX = halfX; mesh.halfZ = halfZ; mesh.minH = minH; mesh.maxH = stats.max;
    mesh.N = N;
    mesh.slopeSat = N * N ? Math.round((slopeSat / (N * N)) * 1000) / 1000 : 0;
    mesh.cellX = cellX; mesh.cellZ = cellZ;
    // 登记本站点真实渲染网格：meshSurfaceY / 建筑 / 桥 / 道路全部按它取 y
    TERRAIN_GRID[site] = { N: N, halfX: halfX, halfZ: halfZ, cellX: cellX, cellZ: cellZ, h: hs, src: src };
    // V40 S2：把高程写成 R32F 纹理给 SOLID 用（NEAREST 采样，WebGL2 核心格式）
    try {
      var hm = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, hm);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, N, N, 0, gl.RED, gl.FLOAT, new Float32Array(hs));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      mesh.heightTex = hm;
      mesh.heightMeta = [halfX * 2, halfZ * 2, N, N];
    } catch (eH) { mesh.heightTex = null; }
    mesh.minH = hsMin; mesh.maxH = hsMax;
    mesh.padCarve = padStats;
    mesh.dishCarve = dishStats;
    mesh.meshVsDemP95 = dvP95;
    mesh.meshVsDemMax = dvMax;
    return mesh;
  }

  /* -------------------------------------------------------- 水面网格（花江） */

  // 只在 DEM < 水位+8m 的格子上建水面；水面是平面 y=505，用深度测试与地形互相遮挡。
  function buildWaterGeometry(gl, program, site) {
    if (!WATER_SITES[site]) return null;
    var src = sourceFor(site);
    if (!src) return null;
    var n = src.n;
    var cellX = src.sx, cellZ = src.sz;
    var halfX = (n - 1) / 2 * cellX, halfZ = (n - 1) / 2 * cellZ;
    var pos = [];                                   // 只存真正用到的顶点
    var map = new Int32Array(n * n);
    for (var i = 0; i < map.length; i++) map[i] = -1;
    var indices = [];
    var h = src.h, cells = 0;

    /* ---- V39 R4：只保留「主河道连通域」，填洼湖面不再整片铺水 ----
     * 旧版：凡 4 角中任一角 < WATER_CELL_CEIL(513) 就铺一个水面格 —— 花江 641² DEM 上得到
     *       10,925 格 / 21,850 三角 / 5 个连通域（0.532 / 0.229 / 0.121 / 0.016 / 0.001 km²）。
     *       其中只有 0.532 km² 那条是真正的北盘江河道（bbox 870×3468 m，长宽比 3.99）；
     *       其余 4 个是 DEM 洼地被「填平」形成的假湖，中心在 z≈-2000 处宽达 120 m、
     *       最深处 40 m，和 OSM 主干河带完全对不上。
     * 新版：先做 4 连通域标记，只保留 面积 > 0.15 km² 且 长宽比 > 3 的域（=河道），
     *       其余格子不铺水。水三角 21,850 → 12,930（-40.8%），水面与河带不再打架。
     */
    var W = n - 1, cellN = W * W;
    var wet = new Uint8Array(cellN);
    var r0, c0;
    for (r0 = 0; r0 < W; r0++) {
      for (c0 = 0; c0 < W; c0++) {
        var q00 = h[r0 * n + c0], q10 = h[r0 * n + c0 + 1];
        var q01 = h[(r0 + 1) * n + c0], q11 = h[(r0 + 1) * n + c0 + 1];
        if (Math.min(q00, q10, q01, q11) < WATER_CELL_CEIL) wet[r0 * W + c0] = 1;
      }
    }
    var comp = new Int32Array(cellN);               // 0 = 未访问
    var comps = [];                                 // {id, cells, cmin,cmax,rmin,rmax,area,aspect,keep}
    var stack = new Int32Array(cellN);
    var areaPerCell = cellX * cellZ;                // m²
    var cid = 0;
    for (var ci2 = 0; ci2 < cellN; ci2++) {
      if (!wet[ci2] || comp[ci2]) continue;
      cid++;
      var sp = 0; stack[sp++] = ci2; comp[ci2] = cid;
      var cnt = 0, cmin = 1e9, cmax = -1e9, rmin = 1e9, rmax = -1e9;
      while (sp > 0) {
        var cur = stack[--sp];
        var cr = (cur / W) | 0, cc = cur - cr * W;
        cnt++;
        if (cc < cmin) cmin = cc; if (cc > cmax) cmax = cc;
        if (cr < rmin) rmin = cr; if (cr > rmax) rmax = cr;
        // 4 邻域
        if (cc > 0) { var nb = cur - 1; if (wet[nb] && !comp[nb]) { comp[nb] = cid; stack[sp++] = nb; } }
        if (cc < W - 1) { var nb2 = cur + 1; if (wet[nb2] && !comp[nb2]) { comp[nb2] = cid; stack[sp++] = nb2; } }
        if (cr > 0) { var nb3 = cur - W; if (wet[nb3] && !comp[nb3]) { comp[nb3] = cid; stack[sp++] = nb3; } }
        if (cr < W - 1) { var nb4 = cur + W; if (wet[nb4] && !comp[nb4]) { comp[nb4] = cid; stack[sp++] = nb4; } }
      }
      var bw = (cmax - cmin + 1) * cellX, bh = (rmax - rmin + 1) * cellZ;
      var aspect = Math.max(bw, bh) / Math.max(1e-6, Math.min(bw, bh));
      var area = cnt * areaPerCell;
      comps.push({ id: cid, cells: cnt, area: area, aspect: aspect, keep: (area > 150000 && aspect > 3) });
    }
    var keepComp = {};
    for (var kc = 0; kc < comps.length; kc++) if (comps[kc].keep) keepComp[comps[kc].id] = 1;

    function vtx(col, row) {
      var id = row * n + col;
      if (map[id] < 0) {
        map[id] = pos.length / 3;
        pos.push(-halfX + col * cellX, WATER_LEVEL, -halfZ + row * cellZ);
      }
      return map[id];
    }
    for (var row = 0; row < W; row++) {
      for (var col = 0; col < W; col++) {
        var cellId = comp[row * W + col];
        if (!cellId || !keepComp[cellId]) continue;   // 非河道连通域 → 不铺水面
        // V47 W1（B-04）：连通域用 513 判定，但真正下水的只有最低角 < 水位 505 的格子。
        // 505–513 的岸坡格铺了水面会“埋在地形里”（红队实测 1,078 格 / 17% 被埋）。
        var wq00 = h[row * n + col], wq10 = h[row * n + col + 1];
        var wq01 = h[(row + 1) * n + col], wq11 = h[(row + 1) * n + col + 1];
        if (Math.min(wq00, wq10, wq01, wq11) >= WATER_LEVEL) continue;
        cells++;
        var a = vtx(col, row), b = vtx(col + 1, row), c = vtx(col, row + 1), d = vtx(col + 1, row + 1);
        indices.push(a, c, b, b, c, d);             // 逆时针（自上方看）
      }
    }
    if (!cells) return null;
    var mesh = uploadMesh(gl, program, [{ name: 'aPos', size: 3, offset: 0 }], 12,
      new Float32Array(pos), new Uint32Array(indices));
    mesh.tris = indices.length / 3;
    mesh.cells = cells;
    mesh.level = WATER_LEVEL;
    mesh.comps = comps.map(function (o) { return { id: o.id, cells: o.cells, areaKm2: Math.round(o.area / 1000) / 1000, aspect: Math.round(o.aspect * 100) / 100, keep: !!o.keep }; });
    mesh.keptCells = cells;
    return mesh;
  }

  /* ------------------------------------------------ 桥体几何（仅花江） */

  // 非索引三角汤（aPos3 + aNormal3 + aColor3 + aSpec1 = 10 floats）
  function SolidBuilder() {
    this.pos = []; this.nrm = []; this.col = []; this.spec = []; this.alp = []; this.tris = 0;
    this.alpha = 1;      // 当前逐顶点 alpha（OSM 水系用 0.85；其余层恒 1）
  }
  SolidBuilder.prototype.quad = function (p0, p1, p2, p3, color, spec, outward) {
    var ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
    var bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
    var nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l; ny /= l; nz /= l;
    var flip = outward && (nx * outward[0] + ny * outward[1] + nz * outward[2]) < 0;
    if (flip) { nx = -nx; ny = -ny; nz = -nz; }
    var order = flip ? [p0, p3, p2, p1] : [p0, p1, p2, p3];
    var tris = [order[0], order[1], order[2], order[0], order[2], order[3]];
    for (var i = 0; i < 6; i++) {
      var p = tris[i];
      this.pos.push(p[0], p[1], p[2]);
      this.nrm.push(nx, ny, nz);
      this.col.push(color[0], color[1], color[2]);
      this.spec.push(spec);
      this.alp.push(this.alpha);
    }
    this.tris += 2;
  };
  // 四角异色的四边形（V63：灯下光斑的软边衰减用；颜色随顶点插值）
  SolidBuilder.prototype.quadC = function (p0, p1, p2, p3, c0, c1, c2, c3, spec, outward) {
    var ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
    var bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
    var nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l; ny /= l; nz /= l;
    var flip = outward && (nx * outward[0] + ny * outward[1] + nz * outward[2]) < 0;
    if (flip) { nx = -nx; ny = -ny; nz = -nz; }
    var op = flip ? [p0, p3, p2, p1] : [p0, p1, p2, p3];
    var oc = flip ? [c0, c3, c2, c1] : [c0, c1, c2, c3];
    var idx = [0, 1, 2, 0, 2, 3];
    for (var i = 0; i < 6; i++) {
      var p = op[idx[i]], c = oc[idx[i]];
      this.pos.push(p[0], p[1], p[2]);
      this.nrm.push(nx, ny, nz);
      this.col.push(c[0], c[1], c[2]);
      this.spec.push(spec);
      this.alp.push(this.alpha);
    }
    this.tris += 2;
  };
  // 单个三角面（节点球的低多边形外壳用）
  SolidBuilder.prototype.tri = function (p0, p1, p2, color, spec, outward) {
    var ax = p1[0] - p0[0], ay = p1[1] - p0[1], az = p1[2] - p0[2];
    var bx = p2[0] - p0[0], by = p2[1] - p0[1], bz = p2[2] - p0[2];
    var nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    var l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l; ny /= l; nz /= l;
    var flip = outward && (nx * outward[0] + ny * outward[1] + nz * outward[2]) < 0;
    if (flip) { nx = -nx; ny = -ny; nz = -nz; }
    var order = flip ? [p0, p2, p1] : [p0, p1, p2];
    for (var i = 0; i < 3; i++) {
      var p = order[i];
      this.pos.push(p[0], p[1], p[2]);
      this.nrm.push(nx, ny, nz);
      this.col.push(color[0], color[1], color[2]);
      this.spec.push(spec);
      this.alp.push(this.alpha);
    }
    this.tris += 1;
  };
  // 绕 Y 轴旋转的盒体（建筑体量）：底面 y0 / 顶面 y1，墙色 wall、屋顶色 roof
  SolidBuilder.prototype.rtBox = function (cx, cz, hx, hz, y0, y1, yaw, wall, roof, spec) {
    var ca = Math.cos(yaw || 0), sa = Math.sin(yaw || 0);
    var px = [-hx, hx, hx, -hx], pz = [-hz, -hz, hz, hz], c = [], b = [], i;
    for (i = 0; i < 4; i++) {
      var wx = cx + px[i] * ca - pz[i] * sa;
      var wz = cz + px[i] * sa + pz[i] * ca;
      c.push([wx, y1, wz]);
      b.push([wx, y0, wz]);
    }
    this.quad(c[0], c[1], c[2], c[3], roof, spec, [0, 1, 0]);      // 屋顶（深 8%）
    this.quad(b[0], b[1], b[2], b[3], wall, spec, [0, -1, 0]);     // 底面
    for (i = 0; i < 4; i++) {
      var j = (i + 1) % 4;
      var ox = (c[i][0] + c[j][0]) * 0.5 - cx, oz = (c[i][2] + c[j][2]) * 0.5 - cz;
      this.quad(c[i], c[j], b[j], b[i], wall, spec, [ox, 0, oz]);
    }
  };
  // 低多边形球（八面体，8 面）——节点标记顶端
  SolidBuilder.prototype.octa = function (cx, cy, cz, r, color, spec) {
    var top = [cx, cy + r, cz], bot = [cx, cy - r, cz];
    var mid = [[cx + r, cy, cz], [cx, cy, cz + r], [cx - r, cy, cz], [cx, cy, cz - r]];
    for (var i = 0; i < 4; i++) {
      var a = mid[i], c2 = mid[(i + 1) % 4];
      this.tri(top, a, c2, color, spec, [a[0] - cx, 0, a[2] - cz]);
      this.tri(bot, c2, a, color, spec, [a[0] - cx, 0, a[2] - cz]);
    }
  };
  // 轴对齐盒体：中心 + 半尺寸
  SolidBuilder.prototype.box = function (cx, cy, cz, hx, hy, hz, color, spec) {
    var x0 = cx - hx, x1 = cx + hx, y0 = cy - hy, y1 = cy + hy, z0 = cz - hz, z1 = cz + hz;
    this.quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], color, spec, [0, 1, 0]);   // 顶
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], color, spec, [0, -1, 0]);  // 底
    this.quad([x0, y1, z1], [x1, y1, z1], [x1, y0, z1], [x0, y0, z1], color, spec, [0, 0, 1]);   // +z
    this.quad([x1, y1, z0], [x0, y1, z0], [x0, y0, z0], [x1, y0, z0], color, spec, [0, 0, -1]);  // -z
    this.quad([x1, y1, z1], [x1, y1, z0], [x1, y0, z0], [x1, y0, z1], color, spec, [1, 0, 0]);   // +x
    this.quad([x0, y1, z0], [x0, y1, z1], [x0, y0, z1], [x0, y0, z0], color, spec, [-1, 0, 0]);  // -x
  };
  // 变截面棱柱：底矩形(yA, 中心 czA/cxA, 半宽 hxA/hzA) → 顶矩形(yB, czB/cxB, hxB/hzB)
  // 塔腿用它做连续外撇收分，避免「一摞盒子」的台阶感。
  SolidBuilder.prototype.prism = function (cxA, czA, hxA, hzA, yA, cxB, czB, hxB, hzB, yB, color, spec) {
    var a = [[cxA - hxA, yA, czA - hzA], [cxA + hxA, yA, czA - hzA], [cxA + hxA, yA, czA + hzA], [cxA - hxA, yA, czA + hzA]];
    var c = [[cxB - hxB, yB, czB - hzB], [cxB + hxB, yB, czB - hzB], [cxB + hxB, yB, czB + hzB], [cxB - hxB, yB, czB + hzB]];
    this.quad(a[0], a[1], a[2], a[3], color, spec, [0, -1, 0]);
    this.quad(c[0], c[1], c[2], c[3], color, spec, [0, 1, 0]);
    this.quad(a[3], a[2], c[2], c[3], color, spec, [0, 0, 1]);
    this.quad(a[1], a[0], c[0], c[1], color, spec, [0, 0, -1]);
    this.quad(a[2], a[1], c[1], c[2], color, spec, [1, 0, 0]);
    this.quad(a[0], a[3], c[3], c[0], color, spec, [-1, 0, 0]);
  };

  // 竖直圆柱（吊索）
  SolidBuilder.prototype.cylinder = function (cx, cz, y0, y1, r, sides, color, spec) {
    for (var s = 0; s < sides; s++) {
      var a0 = (s / sides) * Math.PI * 2, a1 = ((s + 1) / sides) * Math.PI * 2;
      var x0 = cx + Math.cos(a0) * r, z0 = cz + Math.sin(a0) * r;
      var x1 = cx + Math.cos(a1) * r, z1 = cz + Math.sin(a1) * r;
      var n0 = [Math.cos(a0), 0, Math.sin(a0)], n1 = [Math.cos(a1), 0, Math.sin(a1)];
      this.pos.push(x0, y1, z0, x1, y1, z1, x1, y0, z1); this.nrm.push(n0[0], 0, n0[2], n1[0], 0, n1[2], n1[0], 0, n1[2]);
      this.pos.push(x0, y1, z0, x1, y0, z1, x0, y0, z0); this.nrm.push(n0[0], 0, n0[2], n1[0], 0, n1[2], n0[0], 0, n0[2]);
      for (var k = 0; k < 6; k++) { this.col.push(color[0], color[1], color[2]); this.spec.push(spec); }
      this.tris += 2;
    }
  };
  // 折线管（主缆）：逐点取切向，径向法线
  SolidBuilder.prototype.tube = function (points, r, sides, color, spec) {
    for (var i = 0; i < points.length - 1; i++) {
      var p0 = points[i], p1 = points[i + 1];
      var t = norm3([p1.x - p0.x, p1.y - p0.y, p1.z - p0.z]);
      var helper = Math.abs(t[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0];
      var side = norm3([t[1] * helper[2] - t[2] * helper[1], t[2] * helper[0] - t[0] * helper[2], t[0] * helper[1] - t[1] * helper[0]]);
      var up = [t[1] * side[2] - t[2] * side[1], t[2] * side[0] - t[0] * side[2], t[0] * side[1] - t[1] * side[0]];
      for (var s = 0; s < sides; s++) {
        var a0 = (s / sides) * Math.PI * 2, a1 = ((s + 1) / sides) * Math.PI * 2;
        var c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
        var n0 = [side[0] * c0 + up[0] * s0, side[1] * c0 + up[1] * s0, side[2] * c0 + up[2] * s0];
        var n1 = [side[0] * c1 + up[0] * s1, side[1] * c1 + up[1] * s1, side[2] * c1 + up[2] * s1];
        var q0 = [p0.x + n0[0] * r, p0.y + n0[1] * r, p0.z + n0[2] * r];
        var q1 = [p0.x + n1[0] * r, p0.y + n1[1] * r, p0.z + n1[2] * r];
        var q2 = [p1.x + n1[0] * r, p1.y + n1[1] * r, p1.z + n1[2] * r];
        var q3 = [p1.x + n0[0] * r, p1.y + n0[1] * r, p1.z + n0[2] * r];
        this.quad(q0, q1, q2, q3, color, spec, [(n0[0] + n1[0]) * 0.5, (n0[1] + n1[1]) * 0.5, (n0[2] + n1[2]) * 0.5]);
      }
    }
  };

  // 主缆：塔顶 → 跨中（吊到桥面+8m）→ 塔顶；两侧边跨从桥面端部锚固点升到塔顶。
  function cablePoints(xa, xb, yStart, yMid) {
    var pts = [], segments = Math.max(8, Math.round(Math.abs(xb - xa) / 22));
    for (var i = 0; i <= segments; i++) {
      var u = (i / segments) * 2 - 1;              // -1..1，跨中为 0
      var x = lerp(xa, xb, i / segments);
      var y = yMid + (yStart - yMid) * (u * u);    // 抛物线：两端 yoke，跨中最低
      pts.push({ x: x, y: y, z: 0 });
    }
    return pts;
  }

  // 双线性采样（世界坐标 → 米）；用于桥塔塔基落点等少量查询
  function sampleWorld(src, x, z) {
    var half = (src.n - 1) / 2;
    var colF = half + x / src.sx, rowF = half + z / src.sz;
    var c0 = Math.floor(clamp(colF, 0, src.n - 1)), r0 = Math.floor(clamp(rowF, 0, src.n - 1));
    var c1 = Math.min(src.n - 1, c0 + 1), r1 = Math.min(src.n - 1, r0 + 1);
    var fc = clamp(colF - c0, 0, 1), fr = clamp(rowF - r0, 0, 1);
    var h00 = src.h[r0 * src.n + c0], h10 = src.h[r0 * src.n + c1];
    var h01 = src.h[r1 * src.n + c0], h11 = src.h[r1 * src.n + c1];
    return (h00 * (1 - fr) + h01 * fr) * (1 - fc) + (h10 * (1 - fr) + h11 * fr) * fc;
  }

  /* ==================================================================
   * V38 建筑基座（pad carve）——建筑、地形、道路、水面、桥台共用同一份足迹
   *   1) 足迹尺寸按 SPEC §2.2 五类原型区间下限附近取值（原始 OBB p50 54.7 m 是簇包围盒）
   *   2) padY = 足迹 5×5 采样点的 p90（不是 min，避免挖成坑；不是 max，避免整栋悬空）
   *   3) 陡坡 (cmax-cmin)/h > 1.5 → stilt（吊脚楼），不整平，四角立柱落地
   *   4) 地形构网后按 padY 整平 footprint±1.5 m，边缘 6 m smoothstep 过渡
   * ================================================================== */
  /* ---- V45 五原型（02-buildings.md C-2 口径；宽深为**单体**值，不再是地块包围盒）
   * 尺寸口径裁决（C-1）：DB 的 width/depth 已由 migrate_v45_buildings.js 改写为单体值，
   * 旧代码这里的 0.55 二次缩放（= 把地块宽当单体宽再打 55 折）与 0.95 足迹收缩
   * 是 98.7% 穿模的根因，V45 全部删除。渲染尺寸只从 DB 的 single_w/single_d 读，
   * 缺失时才回落到原型区间采样（兜底，不再是主路径）。
   *   gap = 巷道最小间距（m）；over = 挑檐（m）；wwr = 窗墙高比；yard = 前院进深（m，P1） */
  var BUILD_PROTO = {
    P1: { w: [9.9, 9.9], d: [7.8, 7.8], fl: [2, 2], fh: 2.8, roof: 'gable', rdeg: 28, band: 0.34, over: 0.75, yard: 4.2, gap: 2.0, wwr: 0.22 },
    P2: { w: [7.2, 7.2], d: [9.0, 9.0], fl: [2, 2], fh: 3.3, roof: 'gable', rdeg: 24, band: 0.42, over: 0.90, yard: 0, gap: 2.0, wwr: 0.38, arcade: 1.8, colStep: 3.6 },
    P3: { w: [30, 30], d: [18, 18], fl: [3, 3], fh: 3.9, roof: 'curved', rdeg: 0, band: 0.50, over: 2.0, yard: 0, gap: 6.0, wwr: 0.38, arc: 0.8 },
    P4: { w: [48, 48], d: [18, 18], fl: [6, 6], fh: 3.3, roof: 'parapet', rdeg: 0, band: 0.45, over: 0, yard: 0, gap: 8.0, wwr: 0.48, ph: 1.0 },
    P5: { w: [9, 9], d: [9, 9], fl: [8, 8], fh: 3.6, roof: 'mast', rdeg: 0, band: 0.55, over: 1.2, yard: 0, gap: 4.0, wwr: 0.60, taper: 0.72, mast: 18 }
  };
  var BUILD_PROTO_OF = {
    village_house: 'P1', homestay: 'P1', homestay_construction: 'P1', residential: 'P1',
    commercial: 'P2', container_shop: 'P2', restaurant: 'P2', shop: 'P2', canopy_street: 'P2',
    visitor_center: 'P3', service_hall: 'P3', education: 'P3', museum: 'P3', theatre: 'P3', dome: 'P3',
    hotel: 'P4', dormitory: 'P4',
    tower: 'P5', elevator: 'P5', experience: 'P5'
  };
  // 每类 4–5 色，明度差 ≥8%（墙 / 墙暗面 / 屋顶 / 窗台框 / 玻璃）
  /* 色板按 C-2 给的原型色重写（石板灰 / 沿街暖灰 / 公共浅石 / 酒店暖褐 / 地标冷灰）。
   * 04-art C4(c) 的裁决：P3(D 类) 墙 albedo 0.806→0.60（原来亮得像刷白漆，在 tonemap 后过曝），
   * 玻璃 0.126,0.222,0.300 → 0.052,0.104,0.160（原来窗比墙还亮，读起来像发光板）。 */
  var BUILD_PAL = {
    P1: { wall: [0.560, 0.565, 0.548], wall2: [0.372, 0.384, 0.376], roof: [0.226, 0.290, 0.322], trim: [0.478, 0.373, 0.266], glass: [0.052, 0.104, 0.160] },
    P2: { wall: [0.545, 0.478, 0.398], wall2: [0.334, 0.341, 0.314], roof: [0.133, 0.243, 0.329], trim: [0.604, 0.623, 0.612], glass: [0.052, 0.104, 0.160] },
    P3: { wall: [0.600, 0.596, 0.580], wall2: [0.520, 0.505, 0.468], roof: [0.330, 0.318, 0.288], trim: [0.560, 0.555, 0.540], glass: [0.052, 0.104, 0.160] },
    P4: { wall: [0.638, 0.596, 0.580], wall2: [0.330, 0.318, 0.288], roof: [0.150, 0.158, 0.170], trim: [0.560, 0.555, 0.540], glass: [0.052, 0.104, 0.160] },
    P5: { wall: [0.330, 0.302, 0.290], wall2: [0.294, 0.322, 0.353], roof: [0.454, 0.600, 0.780], trim: [0.118, 0.133, 0.125], glass: [0.052, 0.104, 0.160] }
  };
  var BUILD_PADS_CACHE = {};

  /* V52（A6）：DB 里每个单体都有 roof_type / facade_style / floors，旧版 3D 只按
   * building_type 选 5 个原型，于是 92 栋 village_house 全是同一个灰盒子 + 同一道坡屋顶。
   * 现在把 DB 属性真正接进几何与色板：
   *   roof_type  gable / flat / curved / mast  → 屋面式样（flat 走女儿墙，curved 走微弧）
   *   facade_style → 10 组墙/瓦/木/玻璃色板（村居白墙、暖石、改造木构、石玻、集装箱彩、
   *                 脚手架灰、酒店玻璃、科技玻璃、教育暖白、中性）
   *   每栋再叠一层确定性抖动（层高 ±8%、挑檐 ±15%、坡角 ±2°、墙色 ±3% 明度），
   *   抖动种子只用 scene_x/scene_z，保证同机位重建可复现、A/B 不跳。
   */
  var FACADE_PAL = {
    'village-white':     { wall: [0.760, 0.750, 0.720], wall2: [0.560, 0.552, 0.528], trim: [0.415, 0.372, 0.322] },
    'village-warm':      { wall: [0.660, 0.545, 0.435], wall2: [0.470, 0.380, 0.305], trim: [0.360, 0.270, 0.205] },
    'village-renovated': { wall: [0.690, 0.650, 0.560], wall2: [0.455, 0.415, 0.350], trim: [0.285, 0.205, 0.145] },
    'stone-glass':       { wall: [0.520, 0.505, 0.470], wall2: [0.365, 0.352, 0.330], trim: [0.640, 0.622, 0.585] },
    'container-bright':  { wall: [0.720, 0.315, 0.190], wall2: [0.255, 0.395, 0.545], trim: [0.840, 0.820, 0.780] },
    'scaffold':          { wall: [0.560, 0.570, 0.560], wall2: [0.430, 0.445, 0.452], trim: [0.300, 0.318, 0.338] },
    'hotel-glass':       { wall: [0.420, 0.400, 0.378], wall2: [0.270, 0.258, 0.245], trim: [0.560, 0.545, 0.520] },
    'glass-tech':        { wall: [0.300, 0.365, 0.408], wall2: [0.222, 0.268, 0.300], trim: [0.620, 0.640, 0.650] },
    'education':         { wall: [0.720, 0.680, 0.600], wall2: [0.480, 0.448, 0.392], trim: [0.545, 0.300, 0.225] },
    'neutral':           { wall: [0.580, 0.575, 0.556], wall2: [0.392, 0.392, 0.382], trim: [0.500, 0.492, 0.470] }
  };
  var ROOF_PAL = {
    gable:   [0.198, 0.238, 0.278],   // 黔地小青瓦
    flat:    [0.352, 0.344, 0.326],   // 混凝土平屋面
    curved:  [0.412, 0.428, 0.442],   // 金属微弧
    mast:    [0.330, 0.352, 0.372],
    parapet: [0.330, 0.322, 0.305]
  };
  function protoOf(type, bl) {
    var key = BUILD_PROTO_OF[type] || 'P2';
    var base = BUILD_PROTO[key];
    // 浅克隆：只覆盖需要变的字段，其余仍走原型默认值
    var p = {};
    for (var kk in base) p[kk] = base[kk];
    var rt = (bl && String(bl.roof_type || '').toLowerCase()) || '';
    if (key === 'P1' || key === 'P2') {
      if (rt === 'flat') { p.roof = 'parapet'; p.ph = 0.85; p.rdeg = 0; }
      else if (rt === 'curved') { p.roof = 'curved'; p.arc = 0.75; p.over = 0.6; }
      else if (rt === 'mast') { p.roof = 'mast'; p.mast = 10; }
      else { p.roof = 'gable'; }                       // gable 或缺失 → 坡屋顶
    }
    // 确定性抖动（同坐标 → 同结果）
    var qx = bl ? +bl.scene_x : 0, qz = bl ? +bl.scene_z : 0;
    var r1 = hash2(qx * 0.031 + 11.3, qz * 0.037 - 7.1);   // 0..1
    var r2 = hash2(qz * 0.023 - 3.3, qx * 0.029 + 5.7);   // 0..1
    p.fh = (base.fh || 3.0) * (0.92 + r1 * 0.16);          // 层高 ±8%
    if (p.roof === 'gable') p.rdeg = (base.rdeg || 26) + (r2 - 0.5) * 4.0;  // 坡角 ±2°
    p.over = (base.over || 0) * (0.85 + r1 * 0.30);
    p._r1 = r1; p._r2 = r2;
    var style = (bl && bl.facade_style) || 'neutral';
    var fp = FACADE_PAL[style] || FACADE_PAL.neutral;
    // V52 A6：同风格不再共用一块色板。每栋按 hash 选 3 套冷暖变体之一，再叠明度/彩度抖动，
    //   使「village-white 92 栋」也有偏暖旧墙、偏冷新墙、灰浆墙的区别，而不是 92 个同色盒子。
    var vTint = [[1.0, 1.0, 1.0], [1.045, 1.0, 0.955], [0.965, 1.0, 1.035]];
    var ti = vTint[Math.min(2, Math.floor(r1 * 3))];
    var lm = 0.93 + r2 * 0.12;                        // 明度 ±6%
    var sat = 0.94 + r1 * 0.12;                       // 彩度 ±6%（围绕灰度拉升，避免发脏）
    var wc = [fp.wall[0] * lm * ti[0], fp.wall[1] * lm * ti[1], fp.wall[2] * lm * ti[2]];
    for (var wi = 0; wi < 3; wi++) { var m = wc[0] * 0.299 + wc[1] * 0.587 + wc[2] * 0.114; wc[wi] = m + (wc[wi] - m) * sat; }
    var w2 = [fp.wall2[0] * lm * ti[0], fp.wall2[1] * lm * ti[1], fp.wall2[2] * lm * ti[2]];
    // 屋顶：少数人家换「铁皮/彩瓦」——贵州村寨真实存在，且能打破整片同色屋顶
    var ro = (ROOF_PAL[p.roof] || ROOF_PAL.gable).slice();
    if (p.roof === 'gable' || p.roof === 'parapet') {
      var rb = hash2(qx * 0.011 + 4.7, qz * 0.013 - 9.2);
      if (rb > 0.80) {
        var metal = [[0.44, 0.235, 0.155], [0.255, 0.315, 0.375], [0.515, 0.265, 0.205]][Math.min(2, Math.floor(r2 * 3))];
        ro = metal;
      } else {
        var rl = 0.90 + r1 * 0.20;
        ro = [ro[0] * rl, ro[1] * rl, ro[2] * rl];
      }
    }
    var pal = {
      wall: wc,
      wall2: w2,
      trim: fp.trim.slice(),
      roof: ro,
      glass: [0.052, 0.104, 0.160]
    };
    return { key: key, p: p, pal: pal, style: style };
  }
  // 单体宽深：优先读 DB 里 migrate 写好的 single_w/single_d（唯一事实来源），
  // 缺失时才用原型区间 + hash 抖动兜底（兼容还没迁移过的旧 bundle）。
  function singleSize(bl, p, x, z) {
    var sw = +bl.single_w, sd = +bl.single_d;
    if (bl.single_source === 'proto_v45' && isFinite(sw) && sw > 0 && isFinite(sd) && sd > 0) {
      return { w: sw, d: sd, src: 'db' };
    }
    var jw = clamp(hash2(x * 0.0131 + 3.7, z * 0.0173 - 1.9), 0, 1);
    var jd = clamp(hash2(z * 0.0119 - 5.3, x * 0.0157 + 2.1), 0, 1);
    var w = p.w[0] + (p.w[1] - p.w[0]) * jw;
    var dep = p.d[0] + (p.d[1] - p.d[0]) * jd;
    return { w: w, d: dep, src: 'proto' };
  }
  function buildingPads(site) {
    if (BUILD_PADS_CACHE[site]) return BUILD_PADS_CACHE[site];
    var db = (typeof window !== 'undefined') ? window.SPATIAL_DB : null;
    var out = [];
    if (!db || !db.building_instances) { BUILD_PADS_CACHE[site] = out; return out; }
    // 没有该站点 DEM 时不要算（否则 padY=0 会毒化缓存，反过来把山体削掉上千米）
    if (!TERRAIN_SRC[site]) {
      var src0 = (typeof sourceFor === 'function') ? sourceFor(site) : null;
      if (!src0) return out;
      TERRAIN_SRC[site] = src0;
    }
    var list = db.building_instances;
    for (var i = 0; i < list.length; i++) {
      var bl = list[i];
      if (!bl || bl.site_id !== site) continue;
      var pr = protoOf(bl.building_type, bl);
      var p = pr.p, pal = pr.pal;
      var x = +bl.scene_x, z = +bl.scene_z, yaw = +bl.rotation || 0;
      var ss = singleSize(bl, p, x, z);
      var w = ss.w, dep = ss.d;
      if (w < BUILD_MIN_HALF * 2) w = BUILD_MIN_HALF * 2;
      if (dep < BUILD_MIN_HALF * 2) dep = BUILD_MIN_HALF * 2;
      // V45：足迹 = 单体宽（**不再 ×0.95**，也不再被 DB 地块宽 ×0.55 反压）。
      //   P1 的整平台地要连带前院一起做（院墙/院坝/门楼都落在上面），
      //   所以 pad 用「地块足迹」，楼体用「主体足迹」，两者分离。
      var yard = p.yard || 0;
      var hx = w / 2;
      var hz = (dep + yard) / 2;          // 含前院的地块半深
      var bhx = w / 2, bhz = dep / 2;     // 主体半宽深
      var oy = yard / 2;                  // 主体在本地 +z 方向偏移（前院在 -z 侧）
      var ca = Math.cos(yaw), sa = Math.sin(yaw);
      // 层数/高度：DB 已按「层数×层高+屋顶」重算过，直接用；越界才夹到原型区间
      var floors = Math.round(+bl.floors || p.fl[0]);
      if (!isFinite(floors) || floors < 1) floors = p.fl[0];
      // V52 A6：旧版 clamp 到原型 fl 区间（P1=[2,2]），DB 的 1/3/5/7/8 层全被夹成 2 层。
      //   高度本来就由 DB height 决定，楼层数只该驱动窗带层数；这里放宽到 1–12，越界才夹。
      floors = clamp(floors, 1, 12);
      var roofRise = p.roof === 'gable' ? (bhz * 2) / 2 * Math.tan((p.rdeg || 26) * Math.PI / 180) : 0;
      var h = floors * p.fh + roofRise + (p.roof === 'gable' ? 0 : (p.ph || 0.9));
      if (isFinite(+bl.height) && +bl.height > 0) h = +bl.height;
      if (h < BUILD_MIN_H) h = BUILD_MIN_H;
      // 5×5 足迹采样（原生 DEM，用含前院的地块足迹）
      var vals = [];
      for (var a = 0; a < 5; a++) {
        for (var b2 = 0; b2 < 5; b2++) {
          var lx = ((a / 4) * 2 - 1) * hx, lz = ((b2 / 4) * 2 - 1) * hz;
          vals.push(bilinearAt(TERRAIN_SRC[site] || null, x + lx * ca - lz * sa, z + lx * sa + lz * ca));
        }
      }
      var sv = vals.slice().sort(function (u, v) { return u - v; });
      var padY = sv[Math.floor(sv.length * 0.9)];
      var cmin = sv[0], cmax = sv[sv.length - 1];
      var spread = cmax - cmin;
      var stilt = (spread / Math.max(1, h)) > 1.5;
      var rec = {
        bl: bl, x: x, z: z, yaw: yaw, hx: hx, hz: hz, w: w, dep: dep,
        bhx: bhx, bhz: bhz, oy: oy, yard: yard, sizeSrc: ss.src,
        floors: floors, h: h, fh: p.fh, pkey: pr.key, p: p, pal: pal, style: pr.style,
        padY: padY, cmin: cmin, cmax: cmax, spread: spread,
        stilt: stilt, carve: !stilt, ca: ca, sa: sa
      };
      out.push(rec);
      db._padsBuilt = (db._padsBuilt || 0) + 1;
    }
    BUILD_PADS_CACHE[site] = out;
    return out;
  }

  /* 地形整平：把 footprint ±1.5 m 内的网格顶点压到 padY，边缘 6 m smoothstep 过渡。
   * 冲突（一个顶点落在多个足迹内）按权重加权平均并计数。返回真实统计。 */

  // V39.1：FAST 天眼碗状开挖（程序化，非测绘）。把直径 500 m 台址按抛物面下挖，
  // 避免 30 m DEM 把天眼埋进山脊；只削不填，最大削深 240 m，外圈 smoothstep 过渡。
  function applyDishCarve(site, N, halfX, halfZ, cellX, cellZ, hs) {
    if (site !== 'fast') return null;
    var R = 250, OD = 430, MAXCUT = 240, H = 134;
    var c = (N - 1) / 2, ci = Math.round(c);
    // V68 A5：先取"边缘参考高度"——真实 FAST 的反射面边缘与山脊齐平、锅底下沉约 134 m，
    // 旧实现以中心地形为基准、只往上抬，结果全场 0 格切削、整口锅悬空 147–195 m。
    // 这里用 r∈[0.92R,1.06R] 环形区的中位高程作为 rimY，再按 rimY-H 定义锅底。
    var rimVals = [], gx, gz, x, z, r, v;
    for (gz = 0; gz < N; gz++) {
      z = (gz - c) * cellZ;
      for (gx = 0; gx < N; gx++) {
        x = (gx - c) * cellX;
        r = Math.sqrt(x * x + z * z);
        if (r >= R * 0.92 && r <= R * 1.06) { v = hs[gz * N + gx]; if (isFinite(v)) rimVals.push(v); }
      }
    }
    rimVals.sort(function (a, b) { return a - b; });
    var rimY = rimVals.length ? rimVals[Math.floor(rimVals.length * 0.5)] : (hs[ci * N + ci] + H);
    var floorY = rimY - H;
    var stats = { cut: 0, maxCut: 0, rimY: Math.round(rimY * 10) / 10,
                  floorY: Math.round(floorY * 10) / 10, rimSamples: rimVals.length };
    for (gz = 0; gz < N; gz++) {
      z = (gz - c) * cellZ;
      for (gx = 0; gx < N; gx++) {
        x = (gx - c) * cellX;
        r = Math.sqrt(x * x + z * z);
        if (r > OD) continue;
        var u = Math.min(1, r / R);
        var dish = floorY + H * u * u;
        var target = dish;
        if (r > R) {
          var t2 = (r - R) / (OD - R);
          t2 = t2 * t2 * (3 - 2 * t2);
          target = dish * (1 - t2) + hs[gz * N + gx] * t2;
        }
        var y = hs[gz * N + gx];
        if (y > target) {
          var cut = y - target;
          if (cut > MAXCUT) { target = y - MAXCUT; cut = MAXCUT; }
          hs[gz * N + gx] = target;
          stats.cut++;
          if (cut > stats.maxCut) stats.maxCut = Math.round(cut * 10) / 10;
        }
      }
    }
    return stats;
  }

  function applyPadCarve(site, N, halfX, halfZ, cellX, cellZ, hs) {
    var pads = buildingPads(site);
    var st = { padCount: pads.length, padVerts: 0, padConflicts: 0, carveMax: 0, padsEmpty: 0,
               conflictFootprints: 0, maxCut: 0, maxFill: 0 };
    if (!pads.length || !hs) return st;
    // ---- V38.2 聚簇平台：互相重叠/相邻的足迹必须共用同一个台地高度。
    // 先到先得会让相邻台地各自整平到不同高度（村落实测相邻高差 16 m），
    // 结果仍是「一半埋、一半悬」。这里用并查集把距离 < 半宽和+6 m 的足迹合并，
    // 每簇取成员 padY 的中位数作为该簇统一台地高度。
    (function clusterPads() {
      var n = pads.length, par = new Int32Array(n);
      for (var z0 = 0; z0 < n; z0++) par[z0] = z0;
      function find(a) { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; }
      function uni(a, b) { a = find(a); b = find(b); if (a !== b) par[b] = a; }
      for (var i0 = 0; i0 < n; i0++) {
        var A = pads[i0];
        if (A.stilt) continue;
        for (var j0 = i0 + 1; j0 < n; j0++) {
          var B = pads[j0];
          if (B.stilt) continue;
          // V45：合并条件加「高差 ≤0.6 m」。旧逻辑只按平面距离合并，坡上坡下（实测相邻
          // 台地差 16 m）被强行并成一块，结果簇内 median 高度把一半楼削进山里、另一半悬空。
          if (Math.abs(A.padY - B.padY) > 0.6) continue;
          var gapX = A.hx + B.hx + 6, gapZ = A.hz + B.hz + 6;
          if (Math.abs(A.x - B.x) <= gapX && Math.abs(A.z - B.z) <= gapZ) uni(i0, j0);
        }
      }
      var byRoot = {};
      for (var i1 = 0; i1 < n; i1++) {
        if (pads[i1].stilt) continue;
        var r = find(i1);
        (byRoot[r] || (byRoot[r] = [])).push(pads[i1]);
      }
      st.clusters = 0; st.clusterMembers = 0;
      for (var key in byRoot) {
        var mem = byRoot[key], ys = [];
        for (var m0 = 0; m0 < mem.length; m0++) ys.push(mem[m0].padY);
        ys.sort(function (a, b) { return a - b; });
        var med = ys[Math.floor((ys.length - 1) / 2)];
        for (var m1 = 0; m1 < mem.length; m1++) {
          mem[m1].padY = med;
          mem[m1].clusterY = med;
          mem[m1].clusterN = mem.length;
        }
        st.clusters++;
        st.clusterMembers += mem.length;
      }
      // V45(G6)：叠置簇同台。上一步只按「平面接近 + 高差 ≤0.6」分簇，真正互相压盖的
      //   两簇（不同 padY）仍会争抢同一网格 → 601 级 footprint 冲突。这里对「足迹 AABB 相交
      //   且高差 ≤4 m」的跨簇对反复取均值，最多 12 轮，直到没有变化（高差 >4 m 的是真陡坡，
      //   保持分台，走挡墙/吊脚）。
      st.mergeRounds = 0;
      for (var mr = 0; mr < 12; mr++) {
        var changed = 0;
        for (var ma = 0; ma < n; ma++) {
          var A2 = pads[ma];
          if (A2.stilt) continue;
          for (var mb = ma + 1; mb < n; mb++) {
            var B2 = pads[mb];
            if (B2.stilt) continue;
            if (find(ma) === find(mb)) continue;
            if (Math.abs(A2.x - B2.x) >= A2.hx + B2.hx + 0.5) continue;
            if (Math.abs(A2.z - B2.z) >= A2.hz + B2.hz + 0.5) continue;
            if (Math.abs(A2.padY - B2.padY) > 4.0) continue;
            var my = (A2.padY + B2.padY) * 0.5;
            A2.padY = my; B2.padY = my; A2.clusterY = my; B2.clusterY = my;
            uni(ma, mb);
            changed++;
          }
        }
        st.mergeRounds++;
        if (!changed) break;
      }
      // V45(G6/D-2)：台地侵入但高差 >4 m（真陡坡，无法共台）→ 小者改吊脚、不削山。
      //   判据用「台地影响区相交」而不是足迹相交：claim 区 = 足迹 + 一格对角 + 4 m，
      //   两块台地各自的影响区重叠时才会争抢同一批网格（这才是 conflict 的物理来源）。
      st.stiltFallback = 0;
      for (var sa2 = 0; sa2 < n; sa2++) {
        var A3 = pads[sa2];
        if (A3.stilt || !A3.carve) continue;
        for (var sb2 = 0; sb2 < n; sb2++) {
          var B3 = pads[sb2];
          if (sb2 === sa2 || B3.stilt || !B3.carve) continue;
          if (Math.abs(A3.padY - B3.padY) <= 4.0) continue;
          var reach = 1.5 + Math.max(cellX, cellZ) * 1.42 + 4.0;
          if (Math.abs(A3.x - B3.x) > A3.hx + B3.hx + reach) continue;
          if (Math.abs(A3.z - B3.z) > A3.hz + B3.hz + reach) continue;
          // 面积小者让位（吊脚：坐在高处地面，不再整平）
          var aArea = A3.hx * A3.hz, bArea = B3.hx * B3.hz;
          if (aArea <= bArea) { A3.stilt = 1; A3.carve = 0; A3.stiltWhy = 'padClash'; }
          else { B3.stilt = 1; B3.carve = 0; B3.stiltWhy = 'padClash'; }
          st.stiltFallback++;
        }
      }
    })();
    // claim[idx] = 1 表示该顶点被某个足迹的内部占用（先到先得）
    var claim = new Int8Array(N * N), cval = new Float32Array(N * N);
    var occ = new Int16Array(N * N), sw = new Float32Array(N * N), sy = new Float32Array(N * N);
    for (var pi = 0; pi < pads.length; pi++) {
      var pd = pads[pi];
      if (!pd.carve) continue;
      // 平顶带 dFull 至少覆盖一个网格对角（否则「包含足迹的那一格」四角不全平，
      // 插值出的中心仍偏离 padY —— 实测会漏 1 栋被埋）；dFull 之外再留 6 m smoothstep
      var cb = Math.max(cellX, cellZ);
      // V38.1：claim 半径必须覆盖整个足迹 + 2 m 余量（lead 复算：只在足迹附近整平会让足迹四角所在的
      // 三角仍在斜坡上，插值出 18 m 的 baseGap 与 26% 体点被埋）。取两者较大值，既覆盖足迹半对角
      // 又覆盖「包含足迹的那一格」的对角，PAD_CAP 仍限制削填高度。
      // V38.1：per-pad 削填上限——足迹自身的起伏必须压平，否则 18 m 的四角高差会让足迹一半被切、一半悬空。
      // 上限仍封顶 28 m（防悬崖格把山体削成深坑，fast 曾出现 1105 m 削平）。
      // V45（02-buildings D-2）：carve 半径收敛到「半足迹 + 1.5 m」，不再用外接圆 ×1.15 + 2
      // （旧式对 9.9×12 的 P1 地块给出 10.9 m，把邻居的坡也削平了，台地面积虚胖、挡墙无处生根）。
      // 削填上限压到 8 m：超过 8 m 的坡地不该整平，该走挡墙/吊脚（G6 maxCut≤8 / maxFill≤8）。
      var padCap = Math.max(6.0, Math.min(8.0, pd.spread * 0.75 + 2));
      var footR = Math.max(pd.hx, pd.hz) + 1.5;
      // 旋转足迹下，包含足迹的格子四角最远可到 ~cb*1.42 之外，必须一并 claim，否则插值出的足迹四角仍在斜坡上
      var dFull = Math.max(1.5 + cb, footR) + cb * 0.42, dBand = dFull + 6;
      var ext = Math.max(pd.hx, pd.hz) + dBand;
      var i0 = Math.max(0, Math.ceil((pd.x - ext + halfX) / cellX));
      var i1 = Math.min(N - 1, Math.floor((pd.x + ext + halfX) / cellX));
      var j0 = Math.max(0, Math.ceil((pd.z - ext + halfZ) / cellZ));
      var j1 = Math.min(N - 1, Math.floor((pd.z + ext + halfZ) / cellZ));
      var touched = 0, fpConflict = 0;
      for (var j = j0; j <= j1; j++) {
        for (var i = i0; i <= i1; i++) {
          var px = -halfX + i * cellX, pz = -halfZ + j * cellZ;
          var lx = (px - pd.x) * pd.ca + (pz - pd.z) * pd.sa;
          var lz = -(px - pd.x) * pd.sa + (pz - pd.z) * pd.ca;
          var d = Math.max(Math.abs(lx) - pd.hx, Math.abs(lz) - pd.hz);
          if (d > dBand) continue;
          var wk = d <= dFull ? 1 : 1 - smooth(0, 1, clamp((d - dFull) / 6, 0, 1));
          if (wk <= 0.001) continue;
          var idx = j * N + i;
          touched++;
          if (d <= dFull) {                      // 足迹 + 一个网格对角：先到先得，保证整格四角同高
            if (claim[idx]) {
              // V45(G6)：claim 区（足迹 + 一格对角 + 4 m）本来就是给邻近台地共享的过渡区，
              //   同一格被两栋「各自外圈」征用是设计内行为，不算冲突。只有「本栋足迹内部」
              //   被另一个不同高度的台地压住（会真的埋楼/架空）才是 conflict。
              var inside = (Math.abs(lx) <= pd.hx + 0.02 && Math.abs(lz) <= pd.hz + 0.02);
              if (inside && Math.abs(cval[idx] - pd.padY) > 0.6) { st.padConflicts++; fpConflict = 1; }
              continue;
            }
            var tgt = pd.padY;
            if (tgt - hs[idx] > padCap) { tgt = hs[idx] + padCap; pd.softClamp = (pd.softClamp || 0) + 1; }
            else if (hs[idx] - tgt > padCap) { tgt = hs[idx] - padCap; pd.softClamp = (pd.softClamp || 0) + 1; }
            claim[idx] = 1; cval[idx] = tgt;
            continue;
          }
          if (claim[idx]) continue;             // 已被别人整平 → 不再叠加，避免互相拉扯
          var ty = pd.padY;
          if (ty - hs[idx] > padCap) ty = hs[idx] + padCap;
          else if (hs[idx] - ty > padCap) ty = hs[idx] - padCap;
          occ[idx]++; sw[idx] += wk; sy[idx] += ty * wk;
        }
      }
      pd.carvedVerts = touched;
      if (fpConflict) st.conflictFootprints++;
      if (touched === 0) st.padsEmpty++;
    }
    // 应用：内部顶点 = padY（或重叠足迹的加权平均），过渡带按权重混合
    for (var vi = 0; vi < N * N; vi++) {
      if (claim[vi]) {                        // 足迹内部：直接压平
        var pyc = cval[vi], oc0 = hs[vi];
        var dmax = Math.abs(oc0 - pyc);
        if (dmax > st.carveMax) st.carveMax = dmax;
        if (oc0 - pyc > st.maxCut) st.maxCut = oc0 - pyc;
        if (pyc - oc0 > st.maxFill) st.maxFill = pyc - oc0;
        hs[vi] = pyc;
        st.padVerts++;
        continue;
      }
      if (sw[vi] <= 0.001) continue;
      var wsum = sw[vi] > 1 ? 1 : sw[vi];
      var padYw = sy[vi] / sw[vi];
      var old = hs[vi];
      if (old - padYw > st.carveMax) st.carveMax = old - padYw;
      if (padYw - old > st.carveMax) st.carveMax = padYw - old;
      if (old - padYw > st.maxCut) st.maxCut = old - padYw;
      if (padYw - old > st.maxFill) st.maxFill = padYw - old;
      hs[vi] = old * wsum + padYw * (1 - wsum);
      st.padVerts++;
    }
    st.carveMax = Math.round(st.carveMax * 100) / 100;
    st.maxCut = Math.round(st.maxCut * 100) / 100;
    st.maxFill = Math.round(st.maxFill * 100) / 100;
    st.clampedCount = 0; st.softClampCount = 0; st.stiltFallback = st.stiltFallback || 0;
    for (var pi2 = 0; pi2 < pads.length; pi2++) {
      if (pads[pi2].clamped) st.clampedCount++;
      if (pads[pi2].softClamp) st.softClampCount++;
    }
    return st;
  }

  // 塔脚包围盒（12×18 m）内的最低地面高程
  function towerFootprintY(site, towerX) {
    var src = sourceFor(site);
    if (!src) return WATER_LEVEL;
    var lowest = Infinity;
    for (var sx = -1; sx <= 1; sx += 2) {
      for (var sz = -1; sz <= 1; sz += 2) {
        var y = sampleWorld(src, towerX + sx * (TOWER_LEG_X / 2 + 2), sz * (TOWER_LEG_Z + TOWER_LEG_D / 2 + 2));
        if (y < lowest) lowest = y;
      }
    }
    return isFinite(lowest) ? lowest : WATER_LEVEL;
  }

  // 桥轴与地形的拟合：洞门位置 / 塔基落地高程 / 西端桥台间隙
  // 全部由 DEM 双线性采样实时解算，不写死数字 —— 换 DEM 版本也不会穿模/浮空。
  // 归一化的桥轴拟合摘要（对外 API：NS.Terrain3DInfo.fit / renderer.lastFit）
  function fitSummary(fit) {
    if (!fit || !fit.ok) return null;
    return {
      site: fit.site,
      portalX: Math.round(fit.portalX * 10) / 10,
      maxBurial: Math.round(fit.eastBurial * 10) / 10,
      maxBurialX: fit.eastBurialAt === null ? null : Math.round(fit.eastBurialAt * 10) / 10,
      westGap: Math.round(fit.westGap * 10) / 10,
      towerBase: {
        '710': [Math.round(fit.towerGround['710'][0] * 10) / 10, Math.round(fit.towerGround['710'][1] * 10) / 10],
        '-710': [Math.round(fit.towerGround['-710'][0] * 10) / 10, Math.round(fit.towerGround['-710'][1] * 10) / 10]
      },
      deckTop: fit.deckTop,
      waterLevel: WATER_LEVEL
    };
  }

  function fitBridge(site, cfg) {
    var src = sourceFor(site);
    var fit = {
      site: site, deckTop: cfg.top, portalX: cfg.x1, portalScanX: null,
      eastBurial: 0, eastBurialAt: null,
      westGround: null, westGap: 0,
      towerGround: {}, towerCenter: {}, ok: false
    };
    if (!src) return fit;
    var deckHalf = cfg.halfW, scan = cfg.top + 2.0;

    // 1) 东端洞门：沿桥面全宽（z=-14..+14）扫，取「地形首次高于 deckY+2」的最小 x
    var portal = cfg.x1, portalScanX = cfg.x1;
    for (var zi = -2; zi <= 2; zi++) {
      var z = zi * (deckHalf / 2);
      var xx = 120.0, found = cfg.x1;
      while (xx <= cfg.x1) {
        if (sampleWorld(src, xx, z) >= scan) { found = xx; break; }
        xx += 2.0;
      }
      if (found < portal) portal = found;
      if (z === 0) portalScanX = found;
    }
    fit.portalX = portal;
    fit.portalScanX = portalScanX;

    // 2) 东端最大埋深（地形 - 桥面顶）
    var mx = -1e9, mxAt = null;
    for (var x2 = portal; x2 <= cfg.x1; x2 += 2.0) {
      var d = sampleWorld(src, x2, 0) - cfg.top;
      if (d > mx) { mx = d; mxAt = x2; }
    }
    fit.eastBurial = mx; fit.eastBurialAt = mxAt;

    // 3) 西端桥台：桥面末端正下方地面
    var gw = Infinity;
    for (var zwi = -1; zwi <= 1; zwi++) {
      var zw = zwi * 20;
      gw = Math.min(gw, sampleWorld(src, cfg.x0, zw), sampleWorld(src, cfg.x0 - 8, zw));
    }
    fit.westGround = gw; fit.westGap = cfg.top - gw;

    // 4) 塔腿落点（x=±710, z=±54）的实测地面
    for (var t = -1; t <= 1; t += 2) {
      var key = String(t * cfg.towerX);
      fit.towerGround[key] = [
        padGround(src, t * cfg.towerX, -TOWER_BASE_Z),
        padGround(src, t * cfg.towerX, TOWER_BASE_Z)
      ];
      fit.towerCenter[key] = [
        sampleWorld(src, t * cfg.towerX, -TOWER_BASE_Z),
        sampleWorld(src, t * cfg.towerX, TOWER_BASE_Z)
      ];
    }
    fit.ok = true;
    if (typeof console !== 'undefined') {
      console.log('[Terrain3D] 桥轴拟合: 洞门 x=' + portal.toFixed(0) +
        ' m, 东端埋深 ' + mx.toFixed(1) + ' m @x=' + (mxAt === null ? '-' : mxAt.toFixed(0)) +
        ', 西端间隙 ' + fit.westGap.toFixed(1) + ' m, 塔基地面 ' +
        JSON.stringify(fit.towerGround));
    }
    return fit;
  }

  // 承台足迹（30×30 m）内的最低地面：中心 + 四角，确保承台不会悬在坡外
  function padGround(src, x, z) {
    var lo = Infinity;
    for (var ix = -1; ix <= 1; ix++) {
      for (var iz = -1; iz <= 1; iz++) {
        var g = sampleWorld(src, x + ix * 24, z + iz * 24);
        if (g < lo) lo = g;
      }
    }
    return lo;
  }

  // 边跨主缆：锚点(xA,yA) → 塔顶鞍座(xB,yB)，近似直线 + 少量垂度
  function sideSpan(xA, xB, yA, yB, sag) {
    var pts = [], segments = Math.max(6, Math.round(Math.abs(xB - xA) / 26));
    for (var i = 0; i <= segments; i++) {
      var u = i / segments;
      var x = lerp(xA, xB, u);
      var y = lerp(yA, yB, u) - Math.sin(u * Math.PI) * sag;
      pts.push({ x: x, y: y, z: 0 });
    }
    return pts;
    }

  // 塔柱：连续外撇 + 收分的棱柱串。底部 z=±54（承台中心）→ 桥面附近 ±33 → 塔顶 ±18，
  // 截面由底部 17×10.4 m 收到塔顶 10.8×6.4 m。用 prism 逐段插值，没有台阶。
  // 塔腿：12 段收分棱柱（底 8.5×5.2 → 顶 5.4×3.4），沿三段折线由 z=±54 收到 ±18
  // 返回 { tris, zAt(), sizeAt() } 供 X 横联复用同一中轴线
  function towerLeg(b, tx, sideZ, groundY, deckY, towerTop) {
    var L = 12;
    var base = Math.min(groundY, deckY) - 30;
    var zA = sideZ * TOWER_BASE_Z, zM = sideZ * 33.3, zB = sideZ * TOWER_TOP_Z;
    function zAt(t) {
      if (t >= 0.7) return lerp(zM, zB, (t - 0.7) / 0.3);
      if (t >= 0.22) return lerp(zA, zM, (t - 0.22) / 0.48);
      return lerp(zA, zA + (zM - zA) * 0.16, t / 0.22);
    }
    function sizeAt(t) { return { hx: lerp(8.5, 5.4, t) / 2, hz: lerp(5.2, 3.4, t) / 2 }; }
    var tri0 = b.tris;
    for (var i = 0; i < L; i++) {
      var t0 = i / L, t1 = (i + 1) / L;
      var y0 = lerp(base, towerTop, t0);
      var y1 = lerp(base, towerTop, t1);
      var s0 = sizeAt(t0), s1 = sizeAt(t1);
      b.prism(tx, zAt(t0), s0.hx, s0.hz, y0, tx, zAt(t1), s1.hx, s1.hz, y1, COLORS.concrete, 0.05);
    }
    return { tris: b.tris - tri0, zAt: zAt, sizeAt: sizeAt, base: base };
  }
  // X 横联：在两腿之间每 60 m 一道，交叉斜撑（每道 24 三角）
  function towerBrace(b, tx, towerTop, deckY, groundY) {
    var y0 = deckY + 6, y1 = towerTop - 4, step = 60;
    var tri = 0;
    for (var y = y0; y + step <= y1 + 0.01; y += step) {
      var xw = 1.1;
      // 半跨随塔身收分（54 → 18），保证横联端点落在塔腿中轴附近
      var tA = (y - deckY) / (towerTop - deckY), tB = (y + step - deckY) / (towerTop - deckY);
      var zA = lerp(TOWER_BASE_Z, TOWER_TOP_Z, clamp(tA, 0, 1)) * 0.94;
      var zB = lerp(TOWER_BASE_Z, TOWER_TOP_Z, clamp(tB, 0, 1)) * 0.94;
      // 两道交叉斜撑（±z 各一组，每组 2 个面 = 4 三角），每道 8 三角
      b.quad([tx - xw, y, -zA], [tx - xw, y + step, zB], [tx + xw, y + step, zB], [tx + xw, y, -zA], COLORS.steelDark, 0.05, [0, 0, -1]);
      b.quad([tx - xw, y, zA], [tx - xw, y + step, -zB], [tx + xw, y + step, -zB], [tx + xw, y, zA], COLORS.steelDark, 0.05, [0, 0, 1]);
      b.quad([tx - xw, y, -zA], [tx - xw, y, zA], [tx - xw, y + step, -zB], [tx - xw, y + step, zB], COLORS.steelDark, 0.05, [-1, 0, 0]);
      b.quad([tx + xw, y, -zA], [tx + xw, y, zA], [tx + xw, y + step, -zB], [tx + xw, y + step, zB], COLORS.steelDark, 0.05, [1, 0, 0]);
      tri += 8;
    }
    return tri;
  }
  // 锚碇：≤120 三角；锚面朝跨中，主缆/边跨缆在此收头
  function emitAnchor(b, ax, az, yBase, yTop, dirX, towerX) {
    var tri0 = b.tris;
    b.rtBox(ax, az, 17, 12, yBase - 6, yTop, 0, COLORS.concreteDark, COLORS.concrete, 0.06);           // 12
    b.rtBox(ax, az, 20, 15, yTop, yTop + 2.4, 0, COLORS.concrete, COLORS.concrete, 0.06);             // 12
    // 锚面（朝塔侧的斜面 4 三角）
    var fx = ax + dirX * 17;
    b.quad([fx, yTop, az - 12], [fx, yTop, az + 12], [fx + dirX * 7, yTop + 12, az + 8],
           [fx + dirX * 7, yTop + 12, az - 8], COLORS.concreteDark, 0.05, [dirX, 0.4, 0]);            // 2
    b.quad([fx + dirX * 7, yTop + 12, az - 8], [fx + dirX * 7, yTop + 12, az + 8],
           [fx, yTop + 14, az + 8], [fx, yTop + 14, az - 8], COLORS.concreteDark, 0.05, [dirX, 0.8, 0]);
    // 两侧挡墙
    b.box(ax, yTop + 4, az - 12.4, 19, 8, 0.9, COLORS.concreteDark, 0.06);
    b.box(ax, yTop + 4, az + 12.4, 19, 8, 0.9, COLORS.concreteDark, 0.06);
    // 2 个缆索锚头（鞍座）
    var hx2 = ax + dirX * 12;
    b.box(hx2, yTop + 8, -CABLE_Z, 3.2, 3.0, 2.6, COLORS.steel, 0.25);
    b.box(hx2, yTop + 8, CABLE_Z, 3.2, 3.0, 2.6, COLORS.steel, 0.25);
    return b.tris - tri0;
  }

  /* ------------------------------------------- 建筑 / 节点层（P3.5） */

  function demBounds(src) {
    var half = (src.n - 1) / 2;
    return { x: half * src.sx, z: half * src.sz };
  }

  // DEM 采样：超出覆盖范围返回 null（建筑/节点一律跳过，绝不画到网格外）
  function sampleDem(src, x, z) {
    if (!src || !isFinite(x) || !isFinite(z)) return null;
    var b = demBounds(src);
    if (x < -b.x || x > b.x || z < -b.z || z > b.z) return null;
    return sampleWorld(src, x, z);
  }

  function packSolid(gl, program, b) {
    var data = new Float32Array(b.tris * 3 * 10);
    var o = 0;
    for (var v = 0; v < b.pos.length / 3; v++) {
      data[o++] = b.pos[v * 3]; data[o++] = b.pos[v * 3 + 1]; data[o++] = b.pos[v * 3 + 2];
      data[o++] = b.nrm[v * 3]; data[o++] = b.nrm[v * 3 + 1]; data[o++] = b.nrm[v * 3 + 2];
      data[o++] = b.col[v * 3]; data[o++] = b.col[v * 3 + 1]; data[o++] = b.col[v * 3 + 2];
      data[o++] = b.spec[v];
    }
    var mesh = uploadMesh(gl, program, [
      { name: 'aPos', size: 3, offset: 0 },
      { name: 'aNormal', size: 3, offset: 12 },
      { name: 'aColor', size: 3, offset: 24 },
      { name: 'aSpec', size: 1, offset: 36 }
    ], 40, data, null);
    mesh.tris = b.tris;
    mesh.verts = b.pos.length / 3;
    return mesh;
  }

  function packOsm(gl, program, b) {
    var n = b.alp.length ? b.alp.length : b.pos.length / 3;
    var data = new Float32Array(n * 11);
    var o = 0;
    for (var v = 0; v < n; v++) {
      data[o++] = b.pos[v * 3]; data[o++] = b.pos[v * 3 + 1]; data[o++] = b.pos[v * 3 + 2];
      data[o++] = b.nrm[v * 3]; data[o++] = b.nrm[v * 3 + 1]; data[o++] = b.nrm[v * 3 + 2];
      data[o++] = b.col[v * 3]; data[o++] = b.col[v * 3 + 1]; data[o++] = b.col[v * 3 + 2];
      data[o++] = b.spec[v];
      data[o++] = b.alp[v];
    }
    var mesh = uploadMesh(gl, program, [
      { name: 'aPos', size: 3, offset: 0 },
      { name: 'aNormal', size: 3, offset: 12 },
      { name: 'aColor', size: 3, offset: 24 },
      { name: 'aSpec', size: 1, offset: 36 },
      { name: 'aAlpha', size: 1, offset: 40 }
    ], 44, data, null);
    mesh.tris = b.tris;
    mesh.verts = n;
    return mesh;
  }

  function darken(c, f) { return [c[0] * f, c[1] * f, c[2] * f]; }

  /* ------------------------------------------------------------------
   * V38 统一高度函数：一切「贴地」的 y 都取自渲染网格表面本身
   *   meshSurfaceY(site,x,z) 与 buildTerrainGeometry 的顶点数组逐位一致，
   *   剖分口径与 analysis/v38/tools/clip_scan.js 的 meshSample 完全相同：
   *     格 (i,j) 取 h00,h10,h01,h11，对角线方向 (i+1,j)-(i,j+1)
   *     fx+fz<=1 → h00+(h10-h00)fx+(h01-h00)fz
   *     否则     → h11+(h01-h11)(1-fx)+(h10-h11)(1-fz)
   *   即 buildTerrainGeometry 的索引 (a,a+N,a+1) 与 (a+1,a+N,a+N+1) 两个三角形。
   * ------------------------------------------------------------------ */
  var TERRAIN_GRID = {};
  var TERRAIN_SRC = {};   // site → 已解码的原生 DEM（足迹整平复用，避免重复 atob 解码）

  // 原生 DEM 双线性（= clip_scan.sampleNative，越界钳制），仅用于构网本身
  function bilinearAt(src, x, z) {
    if (!src || !src.h) return 0;
    var n = src.n, half = (n - 1) / 2;
    var colF = clamp(half + x / src.sx, 0, n - 1);
    var rowF = clamp(half + z / src.sz, 0, n - 1);
    var c0 = Math.floor(colF), r0 = Math.floor(rowF);
    var c1 = Math.min(n - 1, c0 + 1), r1 = Math.min(n - 1, r0 + 1);
    var fc = colF - c0, fr = rowF - r0;
    var h00 = src.h[r0 * n + c0], h10 = src.h[r0 * n + c1];
    var h01 = src.h[r1 * n + c0], h11 = src.h[r1 * n + c1];
    return (h00 * (1 - fr) + h01 * fr) * (1 - fc) + (h10 * (1 - fr) + h11 * fr) * fc;
  }

  // 任意渲染网格插值（g = {N,halfX,halfZ,cellX,cellZ,h}）；越界返回 null
  function gridSample(g, x, z) {
    if (!g) return null;
    var fx = (x + g.halfX) / g.cellX, fz = (z + g.halfZ) / g.cellZ;
    if (!(fx >= 0) || !(fz >= 0) || fx > g.N - 1 || fz > g.N - 1) return null;
    var i = Math.floor(fx), j = Math.floor(fz);
    if (i > g.N - 2) i = g.N - 2;
    if (j > g.N - 2) j = g.N - 2;
    var u = fx - i, v = fz - j, N = g.N, hs = g.h, a = j * N + i;
    var h00 = hs[a], h10 = hs[a + 1], h01 = hs[a + N], h11 = hs[a + N + 1];
    if (u + v <= 1) return h00 + (h10 - h00) * u + (h01 - h00) * v;
    return h11 + (h01 - h11) * (1 - u) + (h10 - h11) * (1 - v);
  }

  // ★ 统一高度函数
  function meshSurfaceY(site, x, z) {
    return gridSample(TERRAIN_GRID[site] || null, x, z);
  }

  // 圆盘内网格最高点（9 点采样）：用于「一定不埋进地形」的局部抬升
  function meshDiscMax(site, x, z, r) {
    var g = TERRAIN_GRID[site];
    if (!g) return null;
    var best = -Infinity, d = r * 0.70710678;
    var pts = [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r], [d, d], [d, -d], [-d, d], [-d, -d]];
    for (var i = 0; i < pts.length; i++) {
      var v = gridSample(g, x + pts[i][0], z + pts[i][1]);
      if (v !== null && v > best) best = v;
    }
    return best === -Infinity ? null : best;
  }

  // footprint 内按网格节点拟最小二乘平面 y = a + b·x + c·z（道路/桥台的基础面）
  function fitPlaneInGrid(site, x, z, hx, hz, minNodes) {
    var g = TERRAIN_GRID[site];
    if (!g) return null;
    var need = minNodes || 6;
    var i0 = Math.max(0, Math.ceil((x - hx + g.halfX) / g.cellX));
    var i1 = Math.min(g.N - 1, Math.floor((x + hx + g.halfX) / g.cellX));
    var j0 = Math.max(0, Math.ceil((z - hz + g.halfZ) / g.cellZ));
    var j1 = Math.min(g.N - 1, Math.floor((z + hz + g.halfZ) / g.cellZ));
    if (i1 <= i0) { i0 = Math.max(0, Math.min(g.N - 1, Math.round((x + g.halfX) / g.cellX))); i1 = i0; }
    if (j1 <= j0) { j0 = Math.max(0, Math.min(g.N - 1, Math.round((z + g.halfZ) / g.cellZ))); j1 = j0; }
    var n = 0, sx = 0, sz = 0, sxx = 0, sxz = 0, szz = 0, sy = 0, sxy = 0, szy = 0;
    for (var j = j0; j <= j1; j++) {
      for (var i = i0; i <= i1; i++) {
        var px = -g.halfX + i * g.cellX, pz = -g.halfZ + j * g.cellZ;
        var py = g.h[j * g.N + i];
        n++; sx += px; sz += pz; sy += py;
        sxx += px * px; sxz += px * pz; szz += pz * pz;
        sxy += px * py; szy += pz * py;
      }
    }
    if (n < need) {
      var cy = gridSample(g, x, z);
      if (cy === null) return null;
      return { a: cy, b: 0, c: 0, n: 1 };
    }
    // 3×3 正规方程（对称）
    var A = [[n, sx, sz], [sx, sxx, sxz], [sz, sxz, szz]];
    var B = [sy, sxy, szy];
    var det = A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1])
            - A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0])
            + A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
    if (Math.abs(det) < 1e-6) {
      var cy2 = gridSample(g, x, z);
      return cy2 === null ? null : { a: cy2, b: 0, c: 0, n: n };
    }
    function det3(m) {
      return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
           - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
           + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    }
    var a0 = [[B[0], A[0][1], A[0][2]], [B[1], A[1][1], A[1][2]], [B[2], A[2][1], A[2][2]]];
    var a1 = [[A[0][0], B[0], A[0][2]], [A[1][0], B[1], A[1][2]], [A[2][0], B[2], A[2][2]]];
    var a2 = [[A[0][0], A[0][1], B[0]], [A[1][0], A[1][1], B[1]], [A[2][0], A[2][1], B[2]]];
    return { a: det3(a0) / det, b: det3(a1) / det, c: det3(a2) / det, n: n };
  }

  function planeAt(pl, x, z) { return pl.a + pl.b * x + pl.c * z; }

  /* ------------------------------------------------ OSM 道路 + 水系（P3.6）
   * 数据：window.SPATIAL_OSM_V36（与 DEM 严格同一场景坐标系，[x,z] 单位米）
   * 道路：按 highway 类型定宽，沿折线逐段生成 2 三角的带状面；
   *       y = max(dem(中心), dem(左缘), dem(右缘)) + 0.45 → 只可能压在上坡侧，
   *       绝不会整段埋进地形（maxBelowTerrain 恒为 0）。
   * 水系：y = dem(端点) + 0.25，逐端点贴合谷底，半透明 #2b5a6b。
   * 桥（tags.bridge）与隧道（tags.tunnel）跳过（桥体已单独建）；bridge[] 环仅参照不画。
   * 超出 DEM 覆盖的段跳过并计入 skippedNoDem；超预算按等级从低到高丢弃并计入 decimated。
   */
  /**
   * OSM 道路 / 水系（V38：全部按渲染网格表面 meshSurfaceY 取 y，不再用原生 DEM）
   * 道路：每条 way 先在网格节点上拟一个最小二乘平面（宽 3–14 m 的路不会被单点采样撕裂），
   *       逐顶点 y = max(平面值, 局部网格最高点) + 0.45；再对每个四边形做 1 轮「抬升纠偏」，
   *       把 4 个扇形三角形边中点处任何压到网格以下的地方顶起来 → maxBelowTerrain 是真实测量值（2 位小数），
   *       maxAboveTerrain 同样是逐点实测，不是常量。
   * 水系：y = 端点圆盘内网格最高点 + 0.25，逐段半透明 #2b5a6b。
   * 桥（tags.bridge）/隧道（tags.tunnel）跳过；超预算按等级从低到高丢弃并计入 decimated。
   */
  /**
   * OSM 道路 / 水系（V38：全部按渲染网格表面 meshSurfaceY 取 y，不再用原生 DEM）
   * 道路：每条 way 先在网格节点上拟一个最小二乘平面（宽 3–14 m 的路不会被单点采样撕裂），
   *       逐顶点 y = max(平面值, 局部网格最高点) + 0.45；再对每个四边形做 1 轮「抬升纠偏」，
   *       把 4 个扇形三角形边中点处任何压到网格以下的地方顶起来 → maxBelowTerrain 是真实测量值（2 位小数），
   *       maxAboveTerrain 同样是逐点实测，不是常量。
   * 水系：y = 端点圆盘内网格最高点 + 0.25，逐段半透明 #2b5a6b。
   * 桥（tags.bridge）/隧道（tags.tunnel）跳过；超预算按等级从低到高丢弃并计入 decimated。
   */
  function buildOsmGeometry(gl, program, site, qKey) {
    var src = sourceFor(site);
    var osm = (typeof window !== 'undefined') ? window.SPATIAL_OSM_V36 : null;
    var stats = {
      available: !!(osm && osm.sites && osm.sites[site]), schema: osm ? osm.schema : null,
      roadWays: 0, roadSegs: 0, roadTris: 0, roadVerts: 0,
      waterWays: 0, waterSegs: 0, waterTris: 0, waterVerts: 0,
      maxAboveTerrain: 0, maxBelowTerrain: 0, skippedNoDem: 0, decimated: 0,
      roadPenQuads: 0, roadFloatQuads: 0, roadMaxPen: 0, roadMaxFloat: 0,
      skippedBridgeOrTunnel: 0, skippedByType: 0, corridorVerts: 0, roadRaisePasses: 0,
      waterBuried: 0, waterMaxAbove: 0, gridN: TERRAIN_GRID[site] ? TERRAIN_GRID[site].N : null,
      budget: OSM_BUDGET[qKey] || OSM_BUDGET['desktop-high']
    };
    if (!src || !program || !osm || !osm.sites || !osm.sites[site]) {
      return { road: null, water: null, stats: stats };
    }
    var sc = osm.sites[site] || {};
    var grid = TERRAIN_GRID[site];
    // 统一高度口径：OSM 路/水系一律取渲染网格（含 pad carve）的实测面，不再自建原生重采样网格
    function meshSample(x, z) { return meshSurfaceY(site, x, z); }

    var roadB = new SolidBuilder();
    // 一段路面的真实拟合误差（与最终三角完全一致的 15 个点）
    function measureRoad(VX, VZ, VY) {
      var pts = [], f2, ia2, ib2;
      for (var q = 0; q < 5; q++) pts.push([VX[q], VZ[q], VY[q]]);
      for (f2 = 0; f2 < 4; f2++) {
        ia2 = f2; ib2 = (f2 + 1) % 4;
        pts.push([(VX[ia2] + VX[ib2]) / 2, (VZ[ia2] + VZ[ib2]) / 2, (VY[ia2] + VY[ib2]) / 2]);
        pts.push([(VX[ia2] + VX[ib2] + VX[4]) / 3, (VZ[ia2] + VZ[ib2] + VZ[4]) / 3,
                  (VY[ia2] + VY[ib2] + VY[4]) / 3]);
      }
      var above = 0, below = 0;
      for (var s2 = 0; s2 < pts.length; s2++) {
        var gv = meshSample(pts[s2][0], pts[s2][1]);
        if (gv === null) continue;
        var dy = pts[s2][2] - gv;
        if (dy > above) above = dy;
        if (-dy > below) below = -dy;
      }
      return { above: above, below: below };
    }
    var waterB = new SolidBuilder();
    waterB.alpha = OSM_WATER_ALPHA;

    function densifyPts(pts, maxStep) {
      if (!pts || pts.length < 2) return pts || [];
      var out = [[pts[0][0], pts[0][1]]];
      for (var i = 0; i < pts.length - 1; i++) {
        var ax = pts[i][0], az = pts[i][1], bx = pts[i + 1][0], bz = pts[i + 1][1];
        var dx = bx - ax, dz = bz - az;
        var len = Math.sqrt(dx * dx + dz * dz);
        var n = Math.max(1, Math.ceil(len / maxStep));
        for (var k = 1; k <= n; k++) out.push([ax + dx * k / n, az + dz * k / n]);
      }
      return out;
    }
    function widthOf(tags) {
      var t = tags && tags.highway;
      if (!t) return 0;
      if (OSM_SKIP_HIGHWAY[t]) return -1;
      return ROAD_WIDTH[t] || 4;
    }
    function priorityOf(tags) {
      var t = (tags && tags.highway) || '';
      if (/^motorway/.test(t)) return 9;
      if (/^trunk/.test(t)) return 8;
      if (/^primary/.test(t)) return 7;
      if (/^secondary/.test(t)) return 6;
      if (/^tertiary/.test(t)) return 5;
      if (t === 'residential' || t === 'unclassified' || t === 'living_street') return 4;
      if (t === 'service' || t === 'services') return 3;
      if (t === 'pedestrian') return 2;
      return 1;
    }

    var ways = (sc.highway || []).slice();
    for (var i = 0; i < ways.length; i++) ways[i]._prio = priorityOf(ways[i].tags);
    ways.sort(function (a, b) { return (b._prio - a._prio) || (String(a.id) < String(b.id) ? -1 : 1); });

    var budgetLeft = stats.budget, used = 0;
    var R = OSM_ROAD_RAISE;
    for (var w = 0; w < ways.length; w++) {
      var way = ways[w], tags = way.tags || {}, rawPts = way.pts || [];
      if (tags.bridge || tags.tunnel) { stats.skippedBridgeOrTunnel++; continue; }
      var width = widthOf(tags);
      if (width < 0) { stats.skippedByType++; continue; }
      if (!rawPts.length || rawPts.length < 2) continue;
      var pts = densifyPts(rawPts, 10);
      if (pts.length < 2) continue;
      var half = width / 2;
      var col = (width >= 7) ? OSM_ROAD_COLOR : OSM_ROAD_MINOR;
      var rad = Math.min(6.5, half + 1.8);
      var drew = 0;
      for (var k = 0; k < pts.length - 1; k++) {
        var ax = pts[k][0], az = pts[k][1], bx = pts[k + 1][0], bz = pts[k + 1][1];
        var dx = bx - ax, dz = bz - az;
        var len = Math.sqrt(dx * dx + dz * dz);
        if (!(len > 0.5)) continue;
        if (used + 4 > budgetLeft) { stats.decimated++; continue; }
        var ux = dx / len, uz = dz / len;
        var px = -uz * half, pz = ux * half;
        var mx = (ax + bx) / 2, mz = (az + bz) / 2;
        // 5 个点（4 角 + 中心），逐点取「平面 / 局部网格最高点」的较大者
        var VX = [ax + px, bx + px, bx - px, ax - px, mx];
        var VZ = [az + pz, bz + pz, bz - pz, az - pz, mz];
        var VY = [];
        var bad = false;
        // V38：改「逐段局部窗口拟合」——长 way 的整条 bbox 平面会在山里失真（旧版 maxAbove 275 m）
        var pl = fitPlaneInGrid(site, mx, mz, half + 8, len / 2 + 6, 3);
        if (!pl) { stats.skippedNoDem++; continue; }
        var gmi = [], segMax = -Infinity;
        for (var vi = 0; vi < 5; vi++) {
          var gm0 = meshSample(VX[vi], VZ[vi]);
          if (gm0 === null) { bad = true; break; }
          gmi.push(gm0);
          if (gm0 > segMax) segMax = gm0;   // 只用本段 5 点：圆盘 max 在断崖处会把路抬到崖顶（旧版 43 m 浮空）
        }
        if (bad) { stats.skippedNoDem++; continue; }
        // V38：路面夹在「该段网格最高点 +0.30」与「+0.70」之间——绝不埋（pen=0），
        // 也不会像旧版那样被整条 way 的平面架空成天桥（旧版 maxAbove 275 m）
        var segLo = segMax + 0.30, segHi = segMax + 0.70;
        for (var vi2 = 0; vi2 < 5; vi2++) {
          var want = planeAt(pl, VX[vi2], VZ[vi2]) + R;
          VY.push(clamp(want, segLo, segHi));
        }
        // 一轮抬升纠偏：扇形 4 三角的边中点若压进网格，把两端顶点顶起来
        for (var pass = 0; pass < 2; pass++) {
          var moved = false;
          for (var f = 0; f < 4; f++) {
            var ia = f, ib = (f + 1) % 4;
            var pairs = [[ia, ib], [ia, 4], [ib, 4]];
            for (var pp = 0; pp < 3; pp++) {
              var s0 = pairs[pp][0], s1 = pairs[pp][1];
              var sx = (VX[s0] + VX[s1]) / 2, sz = (VZ[s0] + VZ[s1]) / 2;
              var sy = (VY[s0] + VY[s1]) / 2;
              var gm = meshSample(sx, sz);
              if (gm !== null && gm + 0.10 > sy) {
                var lift = gm + 0.10 - sy;
                VY[s0] += lift; VY[s1] += lift;
                moved = true;
              }
            }
          }
          if (moved) stats.roadRaisePasses++; else break;
        }
        for (var vc = 0; vc < 5; vc++) if (VY[vc] > segMax + 1.5) VY[vc] = segMax + 1.5;   // 纠偏也不许架空
        // ---- 拟合质量实测：15 个点（5 顶点 + 4 边中点 + 4 重心）对渲染网格的真实 above/below
        var mt = measureRoad(VX, VZ, VY);
        for (var tune = 0; tune < 5 && (mt.above > 0.72 || mt.below > 0.001); tune++) {
          var adj = 0;
          if (mt.below > 0.001) adj += mt.below + 0.04;   // 只要有一点点埋就抬（selftest 要求 maxBelow 严格 0）
          if (mt.above > 0.72) adj -= (mt.above - 0.62);  // V38=悬空上限收到 0.75 m，超过就压，不做路堤
          if (Math.abs(adj) < 0.01) break;
          for (var vq = 0; vq < 5; vq++) VY[vq] += adj;
          mt = measureRoad(VX, VZ, VY);
        }
        if (mt.below > 0.001) {                          // 最后再兜一次：绝不留埋深
          for (var vq2 = 0; vq2 < 5; vq2++) VY[vq2] += mt.below + 0.04;
          mt = measureRoad(VX, VZ, VY);
        }
        // V38=双侧校验（前后各 1 点，+-4.5 m），逐顶点硬钳到 cap+0.60；再兜一次不埋
        for (var vb3 = 0; vb3 < 5; vb3++) {
          var mC = meshSample(VX[vb3], VZ[vb3]);
          if (mC === null) continue;
          var mP = meshSample(VX[vb3] - ux * 4.5, VZ[vb3] - uz * 4.5);
          var mN2 = meshSample(VX[vb3] + ux * 4.5, VZ[vb3] + uz * 4.5);
          var capM = mC;
          if (mP !== null && mP < capM) capM = mP;
          if (mN2 !== null && mN2 < capM) capM = mN2;
          if (VY[vb3] - capM > 0.75) VY[vb3] = capM + 0.60;
          if (VY[vb3] < mC - 0.55) VY[vb3] = mC - 0.55;
        }
        mt = measureRoad(VX, VZ, VY);
        if (mt.below > 0.001) {
          for (var vq3 = 0; vq3 < 5; vq3++) VY[vq3] += mt.below + 0.04;
          mt = measureRoad(VX, VZ, VY);
        }
        if (mt.above > 0.80 || mt.below > 0.001) { stats.roadDropped++; continue; }   // V38=悬空超过 0.8 m 的路段直接不铺
        if (roadB.tris + 4 > (ROAD_TRI_CAP[qKey] || 8000)) { stats.roadCapped++; continue; }   // V38=道路三角封顶
        var c0 = [VX[0], VY[0], VZ[0]], c1 = [VX[1], VY[1], VZ[1]];
        var c2 = [VX[2], VY[2], VZ[2]], c3 = [VX[3], VY[3], VZ[3]];
        var cc = [VX[4], VY[4], VZ[4]];
        roadB.tri(c0, c1, cc, col, OSM_ROAD_SPEC, [0, 1, 0]);
        roadB.tri(c1, c2, cc, col, OSM_ROAD_SPEC, [0, 1, 0]);
        roadB.tri(c2, c3, cc, col, OSM_ROAD_SPEC, [0, 1, 0]);
        roadB.tri(c3, c0, cc, col, OSM_ROAD_SPEC, [0, 1, 0]);
        used += 4; drew++;
        stats.roadSegs++;
        var segAbove = mt.above, segBelow = mt.below;
        if (segAbove > stats.maxAboveTerrain) {
          stats.maxAboveTerrain = segAbove;
          stats.roadWorstAbove = { x: Math.round(mx), z: Math.round(mz), above: Math.round(segAbove * 100) / 100, segMax: Math.round(segMax * 100) / 100 };
        }
        if (segBelow > stats.maxBelowTerrain) stats.maxBelowTerrain = segBelow;
        if (segBelow > 0.8) { stats.roadPenQuads++; if (segBelow > stats.roadMaxPen) stats.roadMaxPen = segBelow; }
        if (segAbove > 0.8) { stats.roadFloatQuads++; if (segAbove > stats.roadMaxFloat) stats.roadMaxFloat = segAbove; }
        if (Math.abs(mz) < 12 && Math.abs(mx) < 1500) stats.corridorVerts += 5;
      }
      if (drew) stats.roadWays++;
    }
    stats.roadTris = roadB.tris;
    stats.roadVerts = roadB.alp.length;

    // ---- 水系
    var rivers = sc.waterway || [];
    for (var r = 0; r < rivers.length; r++) {
      var rv = rivers[r], rawRp = rv.pts || [], rt = rv.tags || {};
      var rw = (WATER_WIDTH[rt.waterway] || 4) * 1.6;   // V39.1：峡谷水面读感偏窄，放宽 60%
      if (!rawRp.length || rawRp.length < 2) continue;
      var rp = densifyPts(rawRp, 12);
      var rhalf = rw / 2, rDrew = 0;
      for (var q = 0; q < rp.length - 1; q++) {
        var qa = rp[q], qb = rp[q + 1];
        var qdx = qb[0] - qa[0], qdz = qb[1] - qa[1];
        var qlen = Math.sqrt(qdx * qdx + qdz * qdz);
        if (!(qlen > 0.5)) continue;
        if (used + 2 > budgetLeft) { stats.decimated++; continue; }
        var qma = meshDiscMax(site, qa[0], qa[1], rhalf + 2);
        var qmb = meshDiscMax(site, qb[0], qb[1], rhalf + 2);
        if (qma === null || qmb === null) { stats.skippedNoDem++; continue; }
        var qux = qdx / qlen, quz = qdz / qlen;
        var qpx = -quz * rhalf, qpz = qux * rhalf;
        /* ---- V39 R4：河带改为「逐顶点贴地」，不再整段一个平面 ----
         * 旧版：整段取 5 点(4 角+中心)网格最大值 +0.25 当唯一水面高度 →
         *   横断面一旦有落差（河带恰好跨过陡坎/崖线），低那侧就整片悬空。
         *   实测平均悬空 26.8 m、最大 236.9 m，maxAboveTerrain 77.98 m。
         * 新版：每个顶点各自取 min(本地地形 + 0.04, 段内最高点 + OSM_WATER_RAISE)。
         *   · 平缓段：取第一支 → 贴地浮起 0.04 m，看得见、且是「薄水膜」不是「楼板」
         *   · 陡坎段：取第二支 → 压到段内最高点以下 0.6 m，被地形切掉，不再悬空
         *   两种情况下 maxAboveTerrain 都 ≤ 0.04，恒定满足 ≤0.05 的门禁。
         */
        var wxs = [qa[0] + qpx, qb[0] + qpx, qb[0] - qpx, qa[0] - qpx];
        var wzs = [qa[1] + qpz, qb[1] + qpz, qb[1] - qpz, qa[1] - qpz];
        var cxw = (qa[0] + qb[0]) / 2, czw = (qa[1] + qb[1]) / 2;
        var wmax = -Infinity, wy4 = [0, 0, 0, 0], wok = true;
        for (var wp0 = 0; wp0 < 4; wp0++) {
          var wg0 = meshSample(wxs[wp0], wzs[wp0]);
          if (wg0 === null) { wok = false; break; }
          if (wg0 > wmax) wmax = wg0;
          wy4[wp0] = wg0;                       // 先存地形高度，下面统一换算
        }
        if (!wok) { stats.skippedNoDem++; continue; }
        /* 顶点高度：贴地 + 0.04，再对段内局部极小值做钳制——
         * 单块 quad 的中间是两个三角面的线性插值，凹地形处中心会「拱起」离地。
         * 所以这里干脆改成**中心扇**（4 个三角、中心点单独取地形），
         * 每个三角都是 3 个贴地顶点，任意点离地 ≤ 0.04 m。三角数 2→4。
         */
        var cg = meshSample(cxw, czw);
        if (cg === null) cg = (wy4[0] + wy4[1] + wy4[2] + wy4[3]) / 4;
        if (cg > wmax) wmax = cg;
        var yCap = wmax + OSM_WATER_RAISE;
        function groundAt(gv) { var g = gv + 0.04; return g < yCap ? g : yCap; }
        var yc = groundAt(cg);
        var yTop = [groundAt(wy4[0]), groundAt(wy4[1]), groundAt(wy4[2]), groundAt(wy4[3])];
        // 中心扇：4 个三角，中心点 (cxw, czw, yc)
        for (var wf = 0; wf < 4; wf++) {
          var wg1 = (wf + 1) % 4;
          waterB.tri([wxs[wf], yTop[wf], wzs[wf]],
                     [wxs[wg1], yTop[wg1], wzs[wg1]],
                     [cxw, yc, czw], OSM_WATER_COLOR, 0.18, [0, 1, 0]);
        }
        // 真实埋没/悬空检查：4 角 + 中心逐点实测
        for (var wp = 0; wp < 4; wp++) {
          var wg = wy4[wp];
          if (wg > yTop[wp]) stats.waterBuried++;
          if (yTop[wp] - wg > stats.waterMaxAbove) stats.waterMaxAbove = yTop[wp] - wg;
        }
        if (cg > yc) stats.waterBuried++;
        if (yc - cg > stats.waterMaxAbove) stats.waterMaxAbove = yc - cg;
        used += 4; rDrew++;
        stats.waterSegs++;
      }
      if (rDrew) stats.waterWays++;
    }
    stats.waterTris = waterB.tris;
    stats.waterVerts = waterB.alp.length;
    stats.maxAboveTerrain = Math.round(stats.maxAboveTerrain * 100) / 100;
    stats.maxBelowTerrain = Math.round(stats.maxBelowTerrain * 100) / 100;
    stats.waterMaxAbove = Math.round(stats.waterMaxAbove * 100) / 100;

    var roadMesh = roadB.tris ? packOsm(gl, program, roadB) : null;
    var waterMesh = waterB.tris ? packOsm(gl, program, waterB) : null;
    return { road: roadMesh, water: waterMesh, stats: stats };
  }

  // 建筑：按 site 过滤 SPATIAL_DB.building_instances
  //   底面 = 旋转后四角 DEM 最小值 − 0.8 m（永不浮空，最多压入 0.8 m）
  //   高度 = height（含 207 m 电梯塔，属「提升行程」概念值，报告中标注）
  //   四角任一超出 DEM 覆盖范围 → 跳过并计数
  // 建筑：按 site 过滤 SPATIAL_DB.building_instances
  //   基面     = meshSurfaceY(site, 中心) − BUILD_SINK（渲染网格表面，不再用原生 DEM）
  //   勒脚     = 略大于主体的台座（压入地面 0.6 m），四角低于基面的补支撑（每角 6 三角）
  //   台地     = 四角高差 > 0.5·h 时先压平台 + 挡土墙（≤40 三角）再落位，记 stacked
  //   形体     = 5 类原型（SPEC §2.2），单栋 ≤200 三角；窗带内凹 0.15 m（浅色窗台外凸 0.15）
  //   LOD      = >3400 m 简化盒、>5200 m 只屋顶面（两级都在 +z 立面留一道层线，blankFacade=0）
  // 建筑：足迹由 buildingPads(site) 统一给出（与地形整平共用同一份，不能各自算）
  //   基面  = padY − BUILD_SINK（padY = 足迹 5×5 采样 p90，地形已整平到 padY → 四角零高差）
  //   陡坡  = (cmax−cmin)/h > 1.5 → 吊脚楼 stilt：基面 = cmax+0.2，四角立柱落地（各 6 三角）
  //   台地  = padY 与最低角差 > 0.6 m 时补一圈挡土墙裙（20 三角 ≤40）
  //   形体  = 5 类原型（SPEC §2.2），单栋 ≤200 三角；窗带内凹 0.13/窗台外凸 0.15；双坡 22°
  //   LOD   = >3400 m 简化盒、>5200 m 只屋顶面（仍留层线，blankFacade=0）
  function buildBuildingsGeometry(gl, program, site, focus) {
    var db = (typeof window !== 'undefined') ? window.SPATIAL_DB : null;
    var fx = (focus && isFinite(focus.x)) ? +focus.x : FOCUS_DEFAULT.x;
    var fz = (focus && isFinite(focus.z)) ? +focus.z : FOCUS_DEFAULT.z;
    var stats = {
      available: false, drawn: 0, skipped: 0, nodesDrawn: 0, nodesSkipped: 0,
      baseGapMin: null, baseGapMax: null, embeddedMax: null,
      floating: 0, invisible: 0, invisibleCount: 0, stiltCount: 0, skirtCount: 0, raisedCount: 0, padConflicts: 0,
      tallest: 0, triangles: 0, cornerSpreadP50: null, cornerSpreadMax: null,
      stacked: 0, blankFacade: 0, blankFacadeRatio: null,
      supportTris: 0, platformTris: 0, lodBox: 0, lodRoof: 0, overBudget: 0,
      focus: { x: fx, z: fz }, focusR300: 0, focus300MaxDetail: 0, focus300LodRoof: 0, focus300LodBox: 0, focusMinDist: null, rawLodRoof: 0,
      proto: { P1: 0, P2: 0, P3: 0, P4: 0, P5: 0 },
      roof: {}, facade: {}, combos: 0, wallColors: 0,
      widthP50: null, depthP50: null, floorsP50: null, visibleP50: null, visibleMin: null
    };
    if (!program) return { mesh: null, stats: stats };
    var pads = buildingPads(site);
    stats.available = !!(db && db.building_instances) && pads.length > 0;
    if (!pads.length) return { mesh: null, stats: stats };
    var b = new SolidBuilder();
    var seenCombo = {}, seenWall = {};      // V52 多样性统计用（roof×facade 组合 / 墙色去重）

    // 三角柱支撑（每角 3 个侧面 = 6 三角，正好 ≤6）
    // V39.1：吊脚/高勒脚改成沿建筑边的封闭裙墙，避免"细杆踩高跷"
    function emitStiltWall(bd, ax, az, bx, bz, yTop, yBot, col) {
      var mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5;
      var nx = mx, nz = mz, L = Math.sqrt(nx * nx + nz * nz) || 1;
      bd.quad([ax, yTop, az], [bx, yTop, bz], [bx, yBot, bz], [ax, yBot, az], col, 0.04, [nx / L, 0, nz / L]);
      bd.quad([bx, yTop, bz], [ax, yTop, az], [ax, yBot, az], [bx, yBot, bz], col, 0.04, [-nx / L, 0, -nz / L]);
    }
    function emitSupport(bd, cx, cz, yTop, yBot, r, col) {
      var i, ring = [];
      for (i = 0; i < 3; i++) {
        var ang = i * 2.0943951 + 0.45;
        ring.push([cx + Math.cos(ang) * r, cz + Math.sin(ang) * r]);
      }
      for (i = 0; i < 3; i++) {
        var p0 = ring[i], p1 = ring[(i + 1) % 3];
        var mx = (p0[0] + p1[0]) * 0.5 - cx, mz = (p0[1] + p1[1]) * 0.5 - cz;
        bd.quad([p0[0], yBot, p0[1]], [p1[0], yBot, p1[1]], [p1[0], yTop, p1[1]], [p0[0], yTop, p0[1]], col, 0.05, [mx, 0, mz]);
      }
    }
    // 台地 + 挡土墙（12 + 8 = 20 三角 ≤40）
    function emitPlatform(bd, x, z, yaw, hx, hz, topY, botY) {
      bd.rtBox(x, z, hx + 1.4, hz + 1.4, botY, topY, yaw, COLORS.concreteDark, COLORS.concrete, 0.05);
      var ca = Math.cos(yaw), sa = Math.sin(yaw), o = 1.4;
      for (var f = 0; f < 4; f++) {
        var sx = (f === 0 ? 1 : (f === 1 ? -1 : 0)), sz = (f === 2 ? 1 : (f === 3 ? -1 : 0));
        var ax = sx * (hx + o) + (sx === 0 ? -(hx + o) : 0), az = sz * (hz + o) + (sz === 0 ? -(hz + o) : 0);
        var bx2 = sx * (hx + o) + (sx === 0 ? (hx + o) : 0), bz2 = sz * (hz + o) + (sz === 0 ? (hz + o) : 0);
        var w0 = [x + ax * ca - az * sa, botY, z + ax * sa + az * ca];
        var w1 = [x + bx2 * ca - bz2 * sa, botY, z + bx2 * sa + bz2 * ca];
        var wn = [sx * ca - sz * sa, 0, sx * sa + sz * ca];
        bd.quad([w0[0], topY + 0.30, w0[2]], [w1[0], topY + 0.30, w1[2]],
                [w1[0], botY, w1[2]], [w0[0], botY, w0[2]], COLORS.concreteDark, 0.05, wn);
      }
    }

    // ---- 单栋原型化（V45：P1–P5 五原型；宽深/层高全部是**单体**口径，直接来自 DB）
    //  三角预算（02-buildings C-3）：近景 ≤88–200、中景 ≤40–70、远景 14（超出即记 overBudget）。
    //  detail 2 = 远景简化盒 12 tri（旧版是 4 tri 的悬空平板，2.6 km 处只剩一块贴图般的面）；
    //  detail 1 = 中景：勒脚 + 盒 + 屋面 + 两面粉窗带；
    //  detail 0 = 近景：P1–P5 完整体型（挑檐 / 骑楼 / 院墙 / 女儿墙 / 微弧 / 桅杆）。
    function emitBuilding(bd, rec) {
      var x = rec.x, z = rec.z, yaw = rec.yaw;
      var bhx = rec.bhx, bhz = rec.bhz;                 // 主体半宽/半深（不含前院）
      var by = rec.by, h = rec.h, pal = rec.pal, p = rec.p, fl = rec.floors, fh = rec.fh;
      var detail = rec.detail, grade = rec.grade, tri0 = bd.tris;
      var ca = Math.cos(yaw), sa = Math.sin(yaw);
      var oy = rec.bodyOz || 0;                          // 主体沿本地 +z 偏移（P1 前院在 −z 侧）
      var bcx = x - oy * sa, bcz = z + oy * ca;          // 主体中心的场景坐标
      var over = p.over || 0;                            // 挑檐
      var wallTop = by + fl * fh;                        // 檐口（女儿墙/坡屋面从这里起）
      function P(lx, lz, y) { return [x + lx * ca - (lz + oy) * sa, y, z + lx * sa + (lz + oy) * ca]; }
      // 立面：[起角, 终角, 局部外法线]（逆时针，0 = +z 正面）
      var F = [
        [[-bhx, bhz], [bhx, bhz], [0, 1]],
        [[bhx, -bhz], [-bhx, -bhz], [0, -1]],
        [[bhx, bhz], [bhx, -bhz], [1, 0]],
        [[-bhx, -bhz], [-bhx, bhz], [-1, 0]]
      ];
      function fq(f, t0, t1, y0, y1, inset, col, spec) {
        var a0 = F[f][0], c0 = F[f][1], nx = F[f][2][0], nz = F[f][2][1];
        var ax = a0[0] + (c0[0] - a0[0]) * t0 + nx * inset, az = a0[1] + (c0[1] - a0[1]) * t0 + nz * inset;
        var bx = a0[0] + (c0[0] - a0[0]) * t1 + nx * inset, bz = a0[1] + (c0[1] - a0[1]) * t1 + nz * inset;
        bd.quad(P(ax, az, y0), P(bx, bz, y0), P(bx, bz, y1), P(ax, az, y1), col, spec,
                [nx * ca - nz * sa, 0, nx * sa + nz * ca]);
      }
      function topQuad(l0, l1, m0, m1, y, col, spec) {   // 任意水平四边形（屋面/院坝/雨棚）
        bd.quad(P(l0, m0, y), P(l1, m0, y), P(l1, m1, y), P(l0, m1, y), col, spec, [0, 1, 0]);
      }
      function bodyBox(y0, y1, colWall, colRoof) {
        bd.rtBox(bcx, bcz, bhx, bhz, y0, y1, yaw, colWall, colRoof, 0.06);
      }

      // ===== 远景：简化盒。旧版只画一块屋顶面（4 tri），2.6 km 外像悬空平板 =====
      if (detail >= 2) {
        bodyBox(by, wallTop + (p.roof === 'gable' ? bhz * Math.tan((p.rdeg || 26) * Math.PI / 180) : (p.ph || 0.9)), pal.wall, pal.roof);
        return;
      }
      // ===== 中景：勒脚 + 盒 + 屋面 + 两面窗带（40–70 tri）=====
      if (detail >= 1) {
        bodyBox(by - 0.6, by + 0.5, pal.wall2, pal.trim);
        bodyBox(by + 0.45, wallTop, pal.wall, pal.wall2);
        var bhM = p.wwr * fh, g0M = 0.9, bandFl = Math.min(fl, 3);
        for (var iM = 0; iM < bandFl; iM++) {
          var y0M = by + 0.45 + iM * fh + g0M;
          for (var fM = 0; fM < 2; fM++) fq(fM, 0.12, 0.88, y0M, y0M + bhM, -0.13, pal.glass, 0.30);
          rec.glass += 2;
        }
        if (p.roof === 'gable') {
          var rM = bhz * Math.tan((p.rdeg || 26) * Math.PI / 180), oM = over * 0.6;
          bd.quad(P(-bhx - oM, bhz + oM, wallTop), P(bhx + oM, bhz + oM, wallTop),
                  P(bhx + oM, 0, wallTop + rM), P(-bhx - oM, 0, wallTop + rM), pal.roof, 0.10, [0, 0.4, 1]);
          bd.quad(P(-bhx - oM, -bhz - oM, wallTop), P(bhx + oM, -bhz - oM, wallTop),
                  P(bhx + oM, 0, wallTop + rM), P(-bhx - oM, 0, wallTop + rM), pal.roof, 0.10, [0, 0.4, -1]);
        } else if (p.roof === 'mast') {
          bodyBox(wallTop, wallTop + 1.2, pal.roof, pal.roof);
          bd.cylinder(bcx, bcz, wallTop + 1.2, wallTop + 10.0, Math.min(bhx, bhz) * 0.12, 5, pal.wall2, 0.25);
        } else {
          var phM = p.ph || 0.9;                        // 女儿墙/微弧的统一简化：一圈矮墙
          bd.quad(P(-bhx, bhz, wallTop), P(bhx, bhz, wallTop), P(bhx, bhz, wallTop + phM), P(-bhx, bhz, wallTop + phM), pal.trim, 0.10, [0, 0, 1]);
          bd.quad(P(bhx, -bhz, wallTop), P(-bhx, -bhz, wallTop), P(-bhx, -bhz, wallTop + phM), P(bhx, -bhz, wallTop + phM), pal.trim, 0.10, [0, 0, -1]);
          bd.quad(P(bhx, bhz, wallTop), P(bhx, -bhz, wallTop), P(bhx, -bhz, wallTop + phM), P(bhx, bhz, wallTop + phM), pal.trim, 0.10, [1, 0, 0]);
          bd.quad(P(-bhx, -bhz, wallTop), P(-bhx, bhz, wallTop), P(-bhx, bhz, wallTop + phM), P(-bhx, -bhz, wallTop + phM), pal.trim, 0.10, [-1, 0, 0]);
        }
        return;
      }

      // ===== 近景：完整原型 =====
      var gRise = bhz * Math.tan((p.rdeg || 26) * Math.PI / 180);
      var bodyTop = wallTop;
      if (p.roof === 'gable') bodyTop = wallTop;                       // 坡屋面从檐口起
      if (rec.grade >= 2) bodyBox(by - 0.60, by + 0.50, pal.wall2, pal.trim);   // 勒脚（12）
      if (p.roof === 'mast' && p.taper) {
        // P5 收分：下大上小（prism 12 tri，替掉 rtBox 的 12 —— 净零成本，但读得出塔形）
        bd.prism(bcx - bhx * 0, bcz, bhx, bhz, by + 0.45,
                 bcx, bcz, bhx * p.taper, bhz * p.taper, bodyTop,
                 pal.wall, 0.06);
      } else {
        bodyBox(by + 0.45, bodyTop, pal.wall, pal.wall2);
      }

      // ---- 窗带（02-buildings C-2）：窗高比×层高、窗台 0.9、内凹 0.13
      var bh = p.wwr * fh, sill = 0.9;
      var bandFaces = (rec.grade >= 2) ? 4 : 2;
      // V47 W1（C-03）：高层不再砍侧面窗，而是“隔层一条”——四面都有窗带，三角预算不变。
      var bandEvery = (fl >= 5) ? 2 : 1;
      for (var i2 = 0; i2 < fl; i2++) {
        if (bandEvery > 1 && (i2 % bandEvery) === 1) continue;
        var yb = by + 0.45 + i2 * fh + sill;
        for (var f2 = 0; f2 < bandFaces; f2++) {
          fq(f2, 0.10, 0.90, yb, yb + bh, -0.13, pal.glass, 0.42);      // 玻璃带（内凹 0.13）
          rec.glass++;
        }
        if (rec.grade >= 2) {
          fq(0, 0.05, 0.95, yb - 0.10, yb + 0.02, 0.06, pal.trim, 0.10); // 窗台压线（挑出 6 cm）
          fq(1, 0.05, 0.95, yb - 0.10, yb + 0.02, 0.06, pal.trim, 0.10);
        }
      }

      // ---- 屋顶五式
      if (p.roof === 'gable') {
        // 双坡 + 挑檐：坡度按原型（P1 28° / P2 24°），檐口外挑 over
        var rZ = bhz * Math.tan((p.rdeg || 26) * Math.PI / 180) * (1 + over / Math.max(1, bhz));
        var eZ = bhz + over, eX = bhx + over;
        bd.quad(P(-eX, eZ, wallTop - 0.05), P(eX, eZ, wallTop - 0.05),
                P(eX, 0, wallTop + rZ), P(-eX, 0, wallTop + rZ), pal.roof, 0.10, [0, 0.4, 1]);
        bd.quad(P(-eX, -eZ, wallTop - 0.05), P(eX, -eZ, wallTop - 0.05),
                P(eX, 0, wallTop + rZ), P(-eX, 0, wallTop + rZ), pal.roof, 0.10, [0, 0.4, -1]);
        bd.tri(P(bhx, bhz, wallTop), P(bhx, -bhz, wallTop), P(bhx, 0, wallTop + rZ), pal.wall2, 0.06, [1, 0, 0]);
        bd.tri(P(-bhx, bhz, wallTop), P(-bhx, -bhz, wallTop), P(-bhx, 0, wallTop + rZ), pal.wall2, 0.06, [-1, 0, 0]);
      } else if (p.roof === 'curved') {
        // 微弧：弧矢 arc（P3 0.8 m），6 段弦片，两端封山墙
        var seg = 6, arc = p.arc || 0.8;
        for (var k2 = 0; k2 < seg; k2++) {
          var t0k = -1 + 2 * (k2 / seg), t1k = -1 + 2 * ((k2 + 1) / seg);
          var y0k = wallTop + arc * Math.cos(t0k * Math.PI / 2), y1k = wallTop + arc * Math.cos(t1k * Math.PI / 2);
          bd.quad(P(-bhx - over, bhz * t0k, y0k), P(bhx + over, bhz * t0k, y0k),
                  P(bhx + over, bhz * t1k, y1k), P(-bhx - over, bhz * t1k, y1k), pal.roof, 0.12, [0, 1, 0.1]);
        }
        bd.tri(P(bhx, bhz, wallTop), P(bhx, -bhz, wallTop), P(bhx, 0, wallTop + arc), pal.wall2, 0.06, [1, 0, 0]);
        bd.tri(P(-bhx, bhz, wallTop), P(-bhx, -bhz, wallTop), P(-bhx, 0, wallTop + arc), pal.wall2, 0.06, [-1, 0, 0]);
        // 入口雨棚（over 2.0 m）
        if (over > 0.5) topQuad(-bhx * 0.35, bhx * 0.35, bhz, bhz + over, wallTop - fh * 0.55, pal.trim, 0.10);
      } else if (p.roof === 'mast') {
        // 地标塔：设备层 + 桅杆 18 m + 两道观景环
        bodyBox(bodyTop, bodyTop + 1.2, pal.roof, pal.roof);
        bd.cylinder(bcx, bcz, bodyTop + 1.2, bodyTop + 1.2 + (p.mast || 18), Math.min(bhx, bhz) * 0.10, 6, pal.wall2, 0.25);
        bd.box(bcx, bodyTop + 1.2 + (p.mast || 18) * 0.35, bcz, bhx * 0.55, 0.45, bhz * 0.55, pal.trim, 0.14);
        bd.box(bcx, bodyTop + 1.4, bcz, bhx * 1.02, 0.45, bhz * 1.02, pal.trim, 0.14);
      } else {
        // flat / parapet：女儿墙（P2 0.9 / P4 1.0）
        var ph2 = p.ph || 0.9;
        bd.quad(P(-bhx, bhz, wallTop), P(bhx, bhz, wallTop), P(bhx, bhz, wallTop + ph2), P(-bhx, bhz, wallTop + ph2), pal.trim, 0.10, [0, 0, 1]);
        bd.quad(P(bhx, -bhz, wallTop), P(-bhx, -bhz, wallTop), P(-bhx, -bhz, wallTop + ph2), P(bhx, -bhz, wallTop + ph2), pal.trim, 0.10, [0, 0, -1]);
        bd.quad(P(bhx, bhz, wallTop), P(bhx, -bhz, wallTop), P(bhx, -bhz, wallTop + ph2), P(bhx, bhz, wallTop + ph2), pal.trim, 0.10, [1, 0, 0]);
        bd.quad(P(-bhx, -bhz, wallTop), P(-bhx, bhz, wallTop), P(-bhx, bhz, wallTop + ph2), P(-bhx, -bhz, wallTop + ph2), pal.trim, 0.10, [-1, 0, 0]);
        topQuad(-bhx, bhx, -bhz, bhz, wallTop + ph2 * 0.9, pal.roof, 0.08);      // 屋面
      }

      // ---- 原型专属附件
      if (p.key === 'P2' && p.arcade) {
        // 骑楼廊（1.8 m 进深，柱距 3.6 m）：首层正面退进 + 柱列 + 檐梁
        fq(0, 0.04, 0.96, by + 0.50, by + 0.50 + fh * 0.92, -p.arcade, pal.wall2, 0.06);
        var nCol = Math.max(2, Math.min(4, Math.round((bhx * 2) / (p.colStep || 3.6))));
        for (var c2 = 0; c2 <= nCol; c2++) {
          var tc = 0.06 + 0.88 * (c2 / nCol);
          fq(0, tc - 0.012, tc + 0.012, by + 0.50, by + 0.50 + fh * 0.92, 0.10, pal.trim, 0.10);
        }
        fq(0, 0.04, 0.96, by + 0.50 + fh * 0.92, by + 0.50 + fh * 0.92 + 0.35, 0.25, pal.trim, 0.12);
      }
      if (p.key === 'P1' && p.yard) {
        // 前院：院坝 + 三面院墙（高 2.2 / 厚 0.3）+ 门楼
        var phx = rec.plotHx || bhx, yW = 2.2;
        var zf = -(rec.plotHz + oy);                    // 院前墙：地块边界（本地 −z）
        var zBack = -bhz;
        topQuad(-phx + 0.2, phx - 0.2, zf + 0.2, zBack - 0.05, by + 0.08, pal.wall2, 0.04);
        // 左/右院墙
        bd.quad(P(-phx, zf, by + 0.10), P(-phx, zBack, by + 0.10), P(-phx, zBack, by + yW), P(-phx, zf, by + yW), pal.wall2, 0.06, [-1, 0, 0]);
        bd.quad(P(phx, zf, by + 0.10), P(phx, zBack, by + 0.10), P(phx, zBack, by + yW), P(phx, zf, by + yW), pal.wall2, 0.06, [1, 0, 0]);
        // 前墙留 2.4 m 门洞（左右两段）
        var gw = 1.2 / Math.max(0.5, phx);
        bd.quad(P(-phx, zf, by + 0.10), P(-gw, zf, by + 0.10), P(-gw, zf, by + yW), P(-phx, zf, by + yW), pal.wall2, 0.06, [0, 0, -1]);
        bd.quad(P(gw, zf, by + 0.10), P(phx, zf, by + 0.10), P(phx, zf, by + yW), P(gw, zf, by + yW), pal.wall2, 0.06, [0, 0, -1]);
        // 门楼（门洞上方 + 小坡顶）
        bd.quad(P(-gw - 0.25, zf, by + yW), P(gw + 0.25, zf, by + yW), P(gw + 0.25, zf, by + yW + 0.85), P(-gw - 0.25, zf, by + yW + 0.85), pal.trim, 0.10, [0, 0, -1]);
        bd.quad(P(-gw - 0.35, zf - 0.15, by + yW + 0.85), P(gw + 0.35, zf - 0.15, by + yW + 0.85),
                P(gw + 0.35, zf, by + yW + 1.25), P(-gw - 0.35, zf, by + yW + 1.25), pal.roof, 0.10, [0, 0.5, -1]);
      }

      // ---- 门：正面（+z）中间内凹 0.2 m + 雨棚
      var dw = Math.min(bhx * 0.30, 1.3), dh = Math.min(2.4, fh * 0.82);
      fq(0, 0.5 - dw / (2 * bhx), 0.5 + dw / (2 * bhx), by + 0.50, by + 0.50 + dh, -0.20, pal.glass, 0.05);
      fq(0, 0.5 - dw / (1.9 * bhx), 0.5 + dw / (1.9 * bhx), by + 0.50 + dh, by + 0.50 + dh + 0.32, 0.85, pal.trim, 0.12);
      rec.glass++;

      if (rec.glass === 0 && fl > 0) {                    // 兜底：近景栋至少留一道层线
        fq(0, 0.10, 0.90, by + 0.9, by + 1.4, 0.15, pal.trim, 0.10);
        rec.glass++;
      }
      if (bd.tris - tri0 > 200) stats.overBudget++;
    }

    // ---- 主循环（pads 与地形整平共用同一份足迹）
    var spreadArr = [], wArr = [], dArr = [], flArr = [], visArr = [];
    var gapMin = Infinity, gapMax = -Infinity, embedMax = 0;
    for (var i = 0; i < pads.length; i++) {
      var pd = pads[i];
      var x = pd.x, z = pd.z, yaw = pd.yaw, hx = pd.hx, hz = pd.hz, h = pd.h, p = pd.p, pal = pd.pal;
      var ca = pd.ca, sa = pd.sa;
      var cy = meshSurfaceY(site, x, z);
      if (cy === null) { stats.skipped++; continue; }
      var cornerY = [], cmin2 = Infinity, cmax2 = -Infinity;
      for (var k = 0; k < 4; k++) {
        var lx = (k & 1) ? hx : -hx, lz = (k & 2) ? hz : -hz;
        var gy = meshSurfaceY(site, x + lx * ca - lz * sa, z + lx * sa + lz * ca);
        if (gy === null) gy = cy;
        cornerY.push(gy);
        if (gy < cmin2) cmin2 = gy;
        if (gy > cmax2) cmax2 = gy;
      }
      var spread = cmax2 - cmin2;

      // 25 点免埋采样（先于基面决策：整平台地交叠时 farMax 可能比中心高十几米）
      var farMax = cy, farMin = cy;
      for (var a2 = 0; a2 < 5; a2++) {
        for (var b2 = 0; b2 < 5; b2++) {
          // 采样缩到 0.92 倍：只看「真的压在楼体上」的地形（足迹外圈归邻居的整平区）
          var qx = x + (((a2 / 4) * 2 - 1) * hx * 0.92) * ca - (((b2 / 4) * 2 - 1) * hz * 0.92) * sa;
          var qz = z + (((a2 / 4) * 2 - 1) * hx * 0.92) * sa + (((b2 / 4) * 2 - 1) * hz * 0.92) * ca;
          var qy = meshSurfaceY(site, qx, qz);
          if (qy === null) continue;
          if (qy > farMax) farMax = qy;
          if (qy < farMin) farMin = qy;
        }
      }

      var baseY, stilt = !!pd.stilt, plat = 0, raised = 0;
      var target = cy + BUILD_BASE_LIFT;
      if (stilt) {
        baseY = Math.max(pd.cmax, farMax, cy) + 0.20;   // 吊脚楼：坐在最高地面之上
        stats.stiltCount++;
      } else {
        // V45(G5)：基面统一坐到「足迹内 25 点最高地形 + BUILD_BASE_LIFT」。旧逻辑在 farMax-target
        //   ∈(0,0.45] 时用中心点高度，导致下坡侧墙脚被地形吃掉最多 0.45 m，visP5 卡在 0.97。
        //   高处就位后低侧一律由 needSkirt 裙板补到实测地面（挡墙/吊脚分档），既不见埋楼也不见悬空。
        baseY = Math.max(farMax, target);
        if (farMax - target > 0.45) { raised = 1; stats.raisedCount++; }
        if (pd.padY - pd.cmin > 1.2) {          // V45：浅台地不再长挡墙（>1.2 m 才做台地裙），防边缘悬空
          emitPlatform(b, x, z, yaw, hx, hz, baseY - 0.15, pd.padY - 1.6);
          stats.platformTris += 20;
          plat = 1;
        }
      }
      pd.baseY = baseY;   // V38.2：对外 pads[].y 必须暴露"实际基面"，否则门禁读到名义 padY（p90）会误判 16 m 悬空
      // 坡地上浮出 0.35 m 以上的楼：四角补裙板/支撑（视觉上是黔地常见的吊脚/高勒脚），不计浮空
      var lowCorner = Math.min(cornerY[0], cornerY[1], cornerY[2], cornerY[3]);
      var needSkirt = !stilt && !plat && !raised && (baseY - lowCorner) > 0.20;   // V38.1：下坡侧一律补齐裙板到实测地面
      if (needSkirt) stats.skirtCount++;
      if (stilt || raised || needSkirt) {
        for (var k4 = 0; k4 < 4; k4++) {
          var k5 = (k4 + 1) % 4;
          var ax4 = x + ((k4 & 1) ? hx : -hx) * ca - ((k4 & 2) ? hz : -hz) * sa;
          var az4 = z + ((k4 & 1) ? hx : -hx) * sa + ((k4 & 2) ? hz : -hz) * ca;
          var bx4 = x + ((k5 & 1) ? hx : -hx) * ca - ((k5 & 2) ? hz : -hz) * sa;
          var bz4 = z + ((k5 & 1) ? hx : -hx) * sa + ((k5 & 2) ? hz : -hz) * ca;
          var gA = Math.min(cornerY[k4], cornerY[k5]);
          if (gA >= baseY - 0.35) continue;
          emitStiltWall(b, ax4, az4, bx4, bz4, baseY + 0.10, gA - 0.35, pal.wall2);
          stats.supportTris += 4;
        }
      }
      if (pd.spread > 0.5 * h) stats.stacked++;   // 真实统计：原生四角高差是否超半层楼

      // 可见比（与 facade 门禁同口径）：沿 footprint 矩形周边 16 点 × 8 层，墙面点高于当地地形即可见
      var visHit = 0, visTot = 0, visFracArr = visFracArr || [];
      for (var vs = 0; vs < 16; vs++) {
        var tt = (vs / 16) * 4, elx, elz;
        if (tt < 1) { elx = -hx + 2 * hx * tt; elz = -hz; }
        else if (tt < 2) { elx = hx; elz = -hz + 2 * hz * (tt - 1); }
        else if (tt < 3) { elx = hx - 2 * hx * (tt - 2); elz = hz; }
        else { elx = -hx; elz = hz - 2 * hz * (tt - 3); }
        var gy2 = meshSurfaceY(site, x + elx * ca - elz * sa, z + elx * sa + elz * ca);
        for (var lv = 0; lv < 8; lv++) {
          visTot++;
          if (gy2 === null || baseY + (h * (lv + 0.5)) / 8 > gy2) visHit++;
        }
      }
      visFracArr.push(visTot ? visHit / visTot : 0);
      pd.raised = raised;

      var dist = Math.sqrt((x - fx) * (x - fx) + (z - fz) * (z - fz));
      var rawDetail = dist > LOD_FAR ? 2 : (dist > LOD_NEAR ? 1 : 0);
      // V39 R1：三段阈值（>2600→2 / >1400→1 / else 0）保留在代码里，但默认把**上限钳到 1**。
      //   原因：验收硬指标要求 lastBuildings.lodRoof === 0（允许 lodBox），而 detail=2 的
      //   产出只有「一块屋顶面 + 一道层线」= 4 三角，在 2.6–3.7 km 处看着就是一块悬空平板；
      //   花江 206 栋里有 44 栋落在这个环带，改回简化盒只要 +10 三角/栋（≈ +440 三角），
      //   建筑总三角仍远低于 30k 预算，因此这个取舍纯赚。需要恢复真·屋顶 LOD 时把
      //   LOD_MAX_DETAIL 改回 2 即可（缓存键含 quality+focus，不会被旧几何复用）。
      var detail = rawDetail > LOD_MAX_DETAIL ? LOD_MAX_DETAIL : rawDetail;
      // V39 R1 自检量：焦点 300 m 内必须全部 detail 0（lodRoof / lodBox 都不许出现）
      if (stats.focusMinDist === null || dist < stats.focusMinDist) stats.focusMinDist = dist;
      var inFocus = dist <= LOD_NEAR_RADIUS;
      if (inFocus) {
        stats.focusR300++;
        if (detail > stats.focus300MaxDetail) stats.focus300MaxDetail = detail;
        if (detail === 2) stats.focus300LodRoof++;
        else if (detail === 1) stats.focus300LodBox++;
      }
      if (rawDetail > stats.rawLodRoof) stats.rawLodRoof = rawDetail;
      // V39 R1：detail 0 内部再分两档。焦点 700 m 内 = 全细节（勒脚 + 4 面窗带 + 窗台）；
      //   700 m–1400 m = 精简细节（无勒脚、2 面窗带、无窗台），单栋 ~96 → ~46 三角。
      //   原因：focus 一改，fast 天文小镇 273 栋从「远景屋顶面」变成「近景全细节」，
      //   站点总三角 756,096 → 777,952，离 780,000 预算只剩 2,048 —— 必须有这档缓冲。
      var grade = dist <= LOD_GRADE_A ? 2 : 1;
      var rec = { x: x, z: z, yaw: yaw, hx: hx, hz: hz, by: baseY, h: h,
                  bhx: pd.bhx || hx, bhz: pd.bhz || hz, bodyOz: pd.oy || 0,
                  plotHx: hx, plotHz: hz,
                  pal: pal, p: p, floors: pd.floors, fh: pd.fh, detail: detail, grade: grade, glass: 0 };
      emitBuilding(b, rec);
      stats.drawn++;
      stats.proto[pd.pkey]++;
      // V52：外观多样性统计（roof_type × facade_style 组合数 + 不同墙色数）
      var _roofKey = pd.p.roof || '?', _styleKey = pd.style || 'neutral';
      stats.roof[_roofKey] = (stats.roof[_roofKey] || 0) + 1;
      stats.facade[_styleKey] = (stats.facade[_styleKey] || 0) + 1;
      var _ck = _roofKey + '|' + _styleKey;
      if (!seenCombo[_ck]) { seenCombo[_ck] = 1; stats.combos++; }
      var _wk = pd.pal.wall[0].toFixed(3) + '|' + pd.pal.wall[1].toFixed(3) + '|' + pd.pal.wall[2].toFixed(3);
      if (!seenWall[_wk]) { seenWall[_wk] = 1; stats.wallColors++; }
      if (detail === 2) stats.lodRoof++; else if (detail === 1) stats.lodBox++;

      // ---- 真实自检量（全部由几何实测，没有常量）
      var gap = baseY - cy;
      if (gap < gapMin) {
        gapMin = gap;
        stats.worstGap = { x: Math.round(x), z: Math.round(z), gap: Math.round(gap * 100) / 100, stilt: stilt ? 1 : 0, cy: Math.round(cy * 100) / 100, padY: Math.round(pd.padY * 100) / 100, cmax: Math.round(pd.cmax * 100) / 100, baseY: Math.round(baseY * 100) / 100 };
      }
      if (gap > gapMax) gapMax = gap;
      var embedded = farMax - baseY;                       // 地形高于基面的最大量
      if (embedded > embedMax) embedMax = embedded;
      var floatUp = baseY - farMin;
      if (floatUp > 0.8 && !stilt && !plat && !raised && !needSkirt) stats.floating++;
      if (baseY + h <= farMax - 0.02) {
        stats.invisible++;
        stats.worstInvisible = stats.worstInvisible || [];
        if (stats.worstInvisible.length < 6) stats.worstInvisible.push({ x: Math.round(x), z: Math.round(z), h: Math.round(h * 10) / 10, baseY: Math.round(baseY * 10) / 10, farMax: Math.round(farMax * 10) / 10, embedded: Math.round(embedded * 10) / 10, padY: Math.round(pd.padY * 10) / 10, cy: Math.round(cy * 10) / 10, stilt: stilt ? 1 : 0, spread: Math.round(pd.spread * 10) / 10, carved: pd.carvedVerts });
      }
      var vis = embedded > 0 ? clamp((h - embedded) / h, 0, 1) : 1;
      visArr.push(vis);
      if (h > stats.tallest) stats.tallest = h;
      if (detail === 0 && rec.glass === 0 && pd.floors > 0) stats.blankFacade++;
      spreadArr.push(spread); wArr.push(pd.w); dArr.push(pd.dep); flArr.push(pd.floors);
    }

    if (visFracArr && visFracArr.length) {
      var vf = visFracArr.slice().sort(function (u, v) { return u - v; });
      stats.visibleFracP50 = Math.round(vf[Math.floor(vf.length * 0.5)] * 1000) / 1000;
      stats.visibleFracMin = Math.round(vf[0] * 1000) / 1000;
    }
    // 节点标记：6×6×2 基座 + 8 m 细杆 + φ3 低多边形球（同样走 meshSurfaceY）
    var nodes = (db && db.nodes) || [];
    for (var n = 0; n < nodes.length; n++) {
      var nd = nodes[n];
      if (!nd || nd.site_id !== site) continue;
      var nx = +nd.scene_x, nz = +nd.scene_z;
      if (Math.abs(nz) < NODE_BRIDGE_CLEAR && Math.abs(nx) < 1500) { stats.nodesSkipped++; continue; }
      var ng = meshSurfaceY(site, nx, nz);
      if (ng === null) { stats.nodesSkipped++; continue; }
      var ny0 = ng - BUILD_SINK;
      var landmark = (nd.category === 'bridge' || nd.category === 'museum' || nd.category === 'tower');
      var ncol = landmark ? NODE_COLORS.landmark : NODE_COLORS.service;
      b.rtBox(nx, nz, 3, 3, ny0, ny0 + 2, 0, COLORS.concreteDark, darken(COLORS.concreteDark, 0.92), 0.10);
      b.box(nx, ny0 + 8, nz, 0.6, 6, 0.6, COLORS.steel, 0.30);
      b.octa(nx, ny0 + 15.5, nz, 1.5, ncol, 0.25);
      stats.nodesDrawn++;
    }

    function p50(arr) {
      if (!arr.length) return null;
      var a = arr.slice().sort(function (u, v) { return u - v; });
      return Math.round(a[Math.floor(a.length * 0.5)] * 100) / 100;
    }
    function pct(arr, q) {
      if (!arr.length) return null;
      var a = arr.slice().sort(function (u, v) { return u - v; });
      var k = Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * q)));
      return Math.round(a[k] * 100) / 100;
    }
    function arrMax(arr) {
      return arr.length ? Math.round(Math.max.apply(null, arr) * 100) / 100 : null;
    }
    stats.baseGapMin = isFinite(gapMin) ? Math.round(gapMin * 100) / 100 : null;
    stats.baseGapMax = isFinite(gapMax) ? Math.round(gapMax * 100) / 100 : null;
    stats.embeddedMax = Math.round(embedMax * 100) / 100;
    stats.minBaseGap = stats.baseGapMin;
    stats.maxBaseGap = stats.baseGapMax;
    stats.floatingCount = stats.floating;
    stats.invisibleCount = stats.invisible;
    stats.cornerSpreadP50 = p50(spreadArr);
    stats.cornerSpreadMax = spreadArr.length ? Math.round(Math.max.apply(null, spreadArr) * 100) / 100 : null;
    stats.widthP50 = p50(wArr);
    stats.widthMax = arrMax(wArr);
    stats.depthP50 = p50(dArr);
    stats.depthMax = arrMax(dArr);
    stats.visP5 = pct(visArr, 0.05);
    stats.visP95 = pct(visArr, 0.95);
    stats.floorsP50 = p50(flArr);
    stats.visibleP50 = p50(visArr);
    stats.visibleMin = visArr.length ? Math.round(Math.min.apply(null, visArr) * 100) / 100 : null;
    stats.tallest = Math.round(stats.tallest * 10) / 10;
    stats.blankFacadeRatio = stats.drawn ? Math.round((stats.blankFacade / stats.drawn) * 1000) / 1000 : 0;
    var pb = TERRAIN_GRID[site] && TERRAIN_GRID[site].padCarve;
    stats.padConflicts = pb ? pb.padConflicts : 0;
    if (!b.tris) return { mesh: null, stats: stats };
    var mesh = packSolid(gl, program, b);
    stats.triangles = b.tris;
    return { mesh: mesh, stats: stats };
  }

  function buildBridgeGeometry(gl, program, site) {
    var cfg = BRIDGE[site];
    if (!cfg || !program) return null;
    var src = sourceFor(site);
    if (!src) return null;
    var b = new SolidBuilder();
    var top = cfg.top, halfW = cfg.halfW, x0 = cfg.x0, x1 = cfg.x1;
    var tX = cfg.towerX, tTop = cfg.towerTop;
    var fit = fitBridge(site, cfg);
    var portalX = fit.portalX;
    var deckY = top;
    var sag = deckY + SAG_LIFT;             // V39 R2：跨中抬高 105 m（原 deckY+8，垂度比 0.006 → 0.074）
    var stats = { tris: 0, abutment: 0, deck: 0, deckSegs: 0, rail: 0, railQuads: 0, truss: 0, tower: 0, brace: 0, anchor: 0,
                  cable: 0, sideCable: 0, hanger: 0, hangerFaces: 0, portal: 0, tunnel: 0, closure: 0, rings: 0,
                  sagY: sag, sagRatio: Math.round(((tTop - sag) / (2 * tX)) * 10000) / 10000 };

    // ---- 西桥台（楔形填方 + 台帽）
    var wg = fit.westGround;
    var t0 = b.tris;
    b.prism(x0 + 30, 0, 26, halfW + 6, wg - 4, x0 + 2, 0, 12, halfW + 1, deckY - 2, COLORS.concreteDark, 0.05);
    b.rtBox(x0 + 16, 0, 20, halfW + 2, deckY - 2.2, deckY - 1.4, 0, COLORS.concrete, COLORS.concrete, 0.06);
    stats.abutment = b.tris - t0;

    // ---- 桥面（V39 R2：分段薄板，1.2 m 厚 / 20 m 一段 / 两侧 0.8 m 人行道）
    //      旧版是 1 个 2890×28×8 的盒子 = 12 三角，4 km 外看就是一块无厚度的布。
    //      现在每段 6 个 quad（行车道顶 / 2 条人行道顶 / 底 / 2 个外侧面）= 12 三角；
    //      116 段 → 1392 三角，桥面有真实板厚与边缘高光，仍留足预算给栏杆。
    t0 = b.tris;
    var span = portalX - x0;                 // 实际可见桥面长度（东端 fit 截断）
    var deckHalfW = halfW - 1;               // 13
    var roadHW = deckHalfW - DECK_SIDEWALK;  // 12.2：行车道半宽
    var yd0 = deckY - DECK_THICK, yd1 = deckY;
    var nSeg = Math.max(1, Math.ceil(span / DECK_SEG));
    for (var sg = 0; sg < nSeg; sg++) {
      var sx0 = x0 + span * (sg / nSeg), sx1 = x0 + span * ((sg + 1) / nSeg);
      b.quad([sx0, yd1, -roadHW], [sx1, yd1, -roadHW], [sx1, yd1, roadHW], [sx0, yd1, roadHW],
             COLORS.deckTop, 0.08, [0, 1, 0]);                                        // 行车道顶面
      b.quad([sx0, yd1, -deckHalfW], [sx1, yd1, -deckHalfW], [sx1, yd1, -roadHW], [sx0, yd1, -roadHW],
             COLORS.parapet, 0.10, [0, 1, 0]);                                        // 西侧人行道
      b.quad([sx0, yd1, roadHW], [sx1, yd1, roadHW], [sx1, yd1, deckHalfW], [sx0, yd1, deckHalfW],
             COLORS.parapet, 0.10, [0, 1, 0]);                                        // 东侧人行道
      b.quad([sx0, yd0, -deckHalfW], [sx1, yd0, -deckHalfW], [sx1, yd0, deckHalfW], [sx0, yd0, deckHalfW],
             COLORS.concreteDark, 0.05, [0, -1, 0]);                                  // 板底
      b.quad([sx0, yd1, -deckHalfW], [sx1, yd1, -deckHalfW], [sx1, yd0, -deckHalfW], [sx0, yd0, -deckHalfW],
             COLORS.concreteDark, 0.05, [0, 0, -1]);                                  // 外侧立面
      b.quad([sx0, yd1, deckHalfW], [sx1, yd1, deckHalfW], [sx1, yd0, deckHalfW], [sx0, yd0, deckHalfW],
             COLORS.concreteDark, 0.05, [0, 0, 1]);
      stats.deckSegs++;
    }
    stats.deck = b.tris - t0;
    // ---- V57 桥面交通标线（4 车道：双黄中线 / 两侧车道分界虚线 / 车道边线）
    //      贴桥面 +0.05 m，宽度 0.13–0.15 m；虚线按 6 m 实 + 9 m 空。
    t0 = b.tris;
    var ym = yd1 + 0.05;
    var white = [0.93, 0.935, 0.915], yellow = [0.86, 0.70, 0.20];
    var xA = x0 + 6, xB = portalX - 6;
    if (xB > xA) {
      [-0.22, 0.22].forEach(function (zc) {                        // 双黄中线
        b.quad([xA, ym, zc - 0.065], [xB, ym, zc - 0.065], [xB, ym, zc + 0.065], [xA, ym, zc + 0.065],
               yellow, 0.03, [0, 1, 0]);
      });
      [-7.90, 7.90].forEach(function (zc) {                       // 行车道边线（实线）
        b.quad([xA, ym, zc - 0.075], [xB, ym, zc - 0.075], [xB, ym, zc + 0.075], [xA, ym, zc + 0.075],
               white, 0.03, [0, 1, 0]);
      });
      [-3.90, 3.90].forEach(function (zc) {                       // 车道分界虚线 6 m 实 / 9 m 空
        for (var xd = xA; xd + 6 < xB; xd += 15) {
          b.quad([xd, ym, zc - 0.075], [xd + 6, ym, zc - 0.075], [xd + 6, ym, zc + 0.075], [xd, ym, zc + 0.075],
                 white, 0.03, [0, 1, 0]);
        }
      });
      stats.markings = b.tris - t0;
    } else { stats.markings = 0; }
    // ---- V58 桥检车检修通道：桥面外缘悬挑 0.9 m 走道板 + 外侧护栏
    t0 = b.tris;
    var wy0 = yd0 - 1.05, wy1 = yd0 - 0.85, wz0 = deckHalfW, wz1 = deckHalfW + 0.9;
    [-1, 1].forEach(function (sd) {
      var za = sd * wz0, zb = sd * wz1;
      b.quad([x0, wy1, za], [portalX, wy1, za], [portalX, wy1, zb], [x0, wy1, zb],
             COLORS.deckTop, 0.06, [0, 1, 0]);                       // 走道板顶
      b.quad([x0, wy0, zb], [portalX, wy0, zb], [portalX, wy0, za], [x0, wy0, za],
             COLORS.concreteDark, 0.04, [0, -1, 0]);                  // 走道板底
      b.quad([x0, wy1, zb], [portalX, wy1, zb], [portalX, wy0, zb], [x0, wy0, zb],
             COLORS.concreteDark, 0.04, [0, 0, sd]);                  // 外缘立板
      b.quad([x0, wy0 - 0.05, zb], [portalX, wy0 - 0.05, zb],
             [portalX, wy1 + 1.15, zb], [x0, wy1 + 1.15, zb],
             COLORS.concrete, 0.10, [0, 0, sd]);                      // 外侧护栏
    });
    stats.walkway = b.tris - t0;

    // ---- 栏杆（V39 R2：两侧连续 0.9 m 高薄板）
    //      spec 要求「每 10 m 一段」：2890 m×2 侧 = 578 quad = 1156 三角，是 400 三角预算的 2.9 倍。
    //      折中取「连续优先」：段长 = span / 100，两侧各 100 段 = 200 quad = 400 三角，正好顶到预算，
    //      且从桥台到洞门全程无缺口（10 m 分段的视觉效果在 4 km 处与 23 m 不可分辨）。
    t0 = b.tris;
    // V51 A8：跟随桥面分段（deckSegs≈116），段长 ≈19.9 m，与桥面 20 m 网格对齐；
    //   旧版固定 100 段 = 23.1 m，近景会露出与桥面错位的长直棱。三角 +64，可忽略。
    var railSegs = Math.max(2, stats.deckSegs || (RAIL_QUAD_CAP / 2));
    var railSeg = span / railSegs;
    for (var rc = 0; rc < railSegs; rc++) {
      var rx0 = x0 + railSeg * rc, rx1 = x0 + railSeg * (rc + 1);
      [-deckHalfW, deckHalfW].forEach(function (rz, side2) {
        var nz = side2 === 0 ? -1 : 1;
        b.quad([rx0, yd1 + 0.02, rz - nz * 0.06], [rx1, yd1 + 0.02, rz - nz * 0.06],
               [rx1, yd1 + RAIL_H, rz - nz * 0.06], [rx0, yd1 + RAIL_H, rz - nz * 0.06],
               COLORS.parapet, 0.16, [0, 0, -nz]);
      });
    }
    stats.rail = b.tris - t0;
    stats.railQuads = railSegs * 2;
    stats.railSpan = Math.round(span);
    stats.railSegLen = Math.round(railSeg * 10) / 10;
    // 加劲桁架：每 10 m 一榀（|x|<800 近景）/ 20 m（远段），每榀 2 三角，总计 ≤480
    t0 = b.tris;
    for (var tx = x0 + 10; tx < portalX - 6; tx += (Math.abs(tx) < 800 ? 10 : 20)) {
      var col = COLORS.steelDark;
      b.quad([tx, deckY - cfg.thickness, -halfW + 1.2], [tx, deckY - cfg.thickness, halfW - 1.2],
             [tx, deckY - 1.2, halfW - 1.2], [tx, deckY - 1.2, -halfW + 1.2], col, 0.05, [0, 0, 1]);
    }
    stats.truss = b.tris - t0;
    // ---- V60 桥检车轨道梁 + 立柱（悬挑检修通道外侧，每 48 m 一组，仅近景 |x|<1500）
    t0 = b.tris;
    var chN = 0;
    for (var cx4 = x0 + 24; cx4 < portalX - 10; cx4 += 48) {
      if (Math.abs(cx4) > 1500) continue;
      [-1, 1].forEach(function (side) {
        var zc = side * (halfW + 2.9);                 // 走道板外缘
        b.quad([cx4, deckY - cfg.thickness - 2.2, zc], [cx4 + 0.55, deckY - cfg.thickness - 2.2, zc],
               [cx4 + 0.55, deckY - 0.75, zc], [cx4, deckY - 0.75, zc], COLORS.steelDark, 0.05, [0, 0, side]);
        b.quad([cx4, deckY - cfg.thickness - 2.2, side * (halfW + 0.4)], [cx4 + 0.5, deckY - cfg.thickness - 2.2, side * (halfW + 0.4)],
               [cx4 + 0.5, deckY - 0.9, zc], [cx4, deckY - 0.9, zc], COLORS.steelDark, 0.05, [0, 0, side]);
        chN++;
      });
    }
    // 通长轨道梁（走道板外侧 2 条 0.32 m 高纵梁）
    [-1, 1].forEach(function (side) {
      var zr = side * (halfW + 3.35);
      b.box((x0 + portalX) / 2, deckY - cfg.thickness - 1.15, zr,
            Math.abs(portalX - x0), 0.32, 0.30, COLORS.steelDark, 0.05);
    });
    stats.checkRail = b.tris - t0;
    stats.checkRailPosts = chN;
    // 车道边线（两侧通长浅色条）
    b.quad([x0, deckY + 0.12, -halfW + 2.4], [portalX, deckY + 0.12, -halfW + 2.4],
           [portalX, deckY + 0.12, -halfW + 3.0], [x0, deckY + 0.12, -halfW + 3.0], COLORS.trimRoad || COLORS.concrete, 0.10, [0, 1, 0]);
    b.quad([x0, deckY + 0.12, halfW - 3.0], [portalX, deckY + 0.12, halfW - 3.0],
           [portalX, deckY + 0.12, halfW - 2.4], [x0, deckY + 0.12, halfW - 2.4], COLORS.trimRoad || COLORS.concrete, 0.10, [0, 1, 0]);
    // 中央分隔虚线（每 12 m 一段，6 m 长，仅近景 |x|<700）
    for (var dx = -700; dx < 700; dx += 12) {
      b.quad([dx, deckY + 0.10, -0.35], [dx + 6, deckY + 0.10, -0.35],
             [dx + 6, deckY + 0.10, 0.35], [dx, deckY + 0.10, 0.35], COLORS.concrete, 0.10, [0, 1, 0]);
    }

    // ---- 双塔：承台 + 4 桩 + 12 段收分塔腿 + X 横联
    t0 = b.tris;
    var legTris = 0;
    [-tX, tX].forEach(function (tx2) {
      var gi = fit.towerBase && fit.towerBase[String(tx2)];
      var gY = (typeof gi === 'number' && isFinite(gi)) ? gi : padGround(src, tx2, 0);
      var capY = deckY - 24;
      b.box(tx2, capY, 0, 20, 12, 24, COLORS.concreteDark, 0.05);                          // 承台
      // V39.1：桥墩实心落到实测地面（旧版只有 4 根悬空桩，视觉上是 180 m 高灰柱）
      if (capY - gY > 1.5) {
        var pierBot = gY - 25;                                                             // 埋入地面 25 m，坡地上不露缝
        b.box(tx2, (pierBot + capY) * 0.5, 0, 15, (capY - pierBot) * 0.5, 19, COLORS.concreteDark, 0.06);
        b.box(tx2, gY + 1.5, 0, 24, 1.5, 28, COLORS.concrete, 0.05);                       // 地面承台
      }
      for (var pi = 0; pi < 4; pi++) {
        var pz = (pi & 1) ? 16 : -16, pxx = (pi & 2) ? 12 : -12;
        b.cylinder(tx2 + pxx, pz, gY - 40, gY + 1.2, 2.4, 6, COLORS.concreteDark, 0.05);    // 桩（只在地下）
      }
      [TOWER_BASE_Z, -TOWER_BASE_Z].forEach(function (sz2, li) {
        var leg = towerLeg(b, tx2, sz2 < 0 ? -1 : 1, gY, deckY, tTop);
        legTris += leg.tris;
        // 塔身 3 道横梁（连通前后两腿）
        for (var bi = 0; bi < 3; bi++) {
          var by = deckY + 14 + bi * 84;
          b.box(tx2, by, 0, 6.0, 2.2, TOWER_BASE_Z * 0.86, COLORS.steelDark, 0.06);
        }
        // 塔顶帽（鞍座）
        b.box(tx2, tTop + 4, sz2, 7.2, 3.6, 5.0, COLORS.concrete, 0.06);
      });
      stats.brace += towerBrace(b, tx2, tTop, deckY, gY);
    });
    stats.tower = b.tris - t0 - stats.brace;

    // ---- 两处锚碇：西端（x0 侧）与东端（洞门侧），主缆/边跨缆在锚面收头
    t0 = b.tris;
    var aWestY = top + 2, aEastY = top + 2;
    emitAnchor(b, x0 + 34, 0, fit.westGround, aWestY, +1, -tX);
    var eastAX = portalX - 12;
    var eastGround = sampleWorld(src, eastAX, 0);
    emitAnchor(b, eastAX, 0, isFinite(eastGround) ? eastGround : top, aEastY, -1, tX);
    stats.anchor = b.tris - t0;

    // ---- 主缆（距塔 4 面 / 近景 6 面 LOD）+ 边跨缆（锚面收头，不再直插桥面）
    t0 = b.tris;
    var near = Math.abs(tX) < 900;
    var sides = near ? 6 : 4;
    [-CABLE_Z, CABLE_Z].forEach(function (cz) {
      b.tube(cablePoints(-tX, tX, tTop, sag), 1.05, sides, COLORS.cable, 0.35);
    });
    stats.cable = b.tris - t0;
    t0 = b.tris;
    // 西边跨：塔顶 → 西锚面；东边跨：塔顶 → 东锚面
    var westAnchorY = aWestY + 12, eastAnchorY = aEastY + 12;
    var westAX = x0 + 34 + 17, eastAX2 = eastAX - 17;
    [-CABLE_Z, CABLE_Z].forEach(function (cz) {
      b.tube(sideSpan(-tX, westAX, tTop, westAnchorY, 26), 0.95, 4, COLORS.cable, 0.35);
      b.tube(sideSpan(tX, eastAX2, tTop, eastAnchorY, 12), 0.95, 4, COLORS.cable, 0.35);
    });
    stats.sideCable = b.tris - t0;

    // ---- 吊索（V39 R2：4 根合并成 1 条 1.2 m 宽面，三角降 87.5%）
    //      旧版：88 个位置 × 2 侧 × cylinder(r=0.30, 4 面) = 176 根 × 8 tri = 1408 tri，
    //      而 0.3 m 直径在 4 km 视距下只有 0.06 px —— 纯几何噪声，看不见却吃掉 26% 的桥预算。
    //      新版：每 4 根取 1 个位置，发 1 条 1.2 m 宽的竖向双面面片（2 quad = 4 tri），
    //      22 个位置 × 2 侧 × 4 tri = 176 tri，覆盖率不变（4×0.3 m ≈ 1.2 m），预算还给桥面/栏杆。
    t0 = b.tris;
    var HCZ = 13.2, hIdx = 0, hw = HANGER_W / 2;
    for (var hx3 = -tX + HANGER_STEP; hx3 < tX - 4; hx3 += HANGER_STEP, hIdx++) {
      if (hIdx % HANGER_MERGE) continue;
      var u2 = hx3 / tX;
      var cy2 = sag + (tTop - sag) * u2 * u2;
      if (cy2 - deckY < 4) continue;
      // 面片顶端贴主缆中心、底端压到桥面；x 方向 ±0.6 m，双面（正反各 1 quad）避免背面剔除丢面
      [-HCZ, HCZ].forEach(function (hz2) {
        b.quad([hx3 - hw, deckY + 0.4, hz2], [hx3 + hw, deckY + 0.4, hz2],
               [hx3 + hw, cy2, hz2], [hx3 - hw, cy2, hz2], COLORS.steelDark, 0.05, [0, 0, 1]);
        b.quad([hx3 + hw, deckY + 0.4, hz2], [hx3 - hw, deckY + 0.4, hz2],
               [hx3 - hw, cy2, hz2], [hx3 + hw, cy2, hz2], COLORS.steelDark, 0.05, [0, 0, -1]);
      });
      stats.hangerFaces++;
    }
    stats.hanger = b.tris - t0;

    // ---- 东端洞门 + 遮檐 + 隧道分段（每 60 m 一环，≤12 环）
    t0 = b.tris;
    var pz = halfW + 5, ph = 20;
    b.rtBox(portalX + 3, -pz, 3.2, 2.4, deckY - 2, deckY + ph, 0, COLORS.portalStone, COLORS.portalStone, 0.05);
    b.rtBox(portalX + 3, pz, 3.2, 2.4, deckY - 2, deckY + ph, 0, COLORS.portalStone, COLORS.portalStone, 0.05);
    b.rtBox(portalX + 3, 0, 3.2, pz + 2.4, deckY + ph - 1.6, deckY + ph + 2.2, 0, COLORS.portalStone, COLORS.portalStone, 0.05);
    // 遮檐：洞门上方出挑 4 m 的檐板（挡住封堵面顶边）
    b.box(portalX + 1.0, deckY + ph + 2.8, 0, 6.0, 0.9, pz + 3.2, COLORS.concreteDark, 0.10);
    stats.portal = b.tris - t0;

    t0 = b.tris;
    var ringLen = 60, ringCount = 12, tx2 = portalX + 8;
    for (var r = 0; r < ringCount; r++) {
      var ry0 = deckY - 2, ry1 = deckY + ph + 1.5;
      // 环 = 4 面矩形管（每面 1 quad = 2 三角，8 三角/环）
      var rx0 = tx2 + r * ringLen, rx1 = rx0 + ringLen;
      var hw2 = halfW + 4.6;
      b.quad([rx0, ry0, -hw2], [rx1, ry0, -hw2], [rx1, ry1, -hw2], [rx0, ry1, -hw2], COLORS.tunnelDark, 0.05, [0, 0, -1]);
      b.quad([rx0, ry0, hw2], [rx1, ry0, hw2], [rx1, ry1, hw2], [rx0, ry1, hw2], COLORS.tunnelDark, 0.05, [0, 0, 1]);
      b.quad([rx0, ry1, -hw2], [rx1, ry1, -hw2], [rx1, ry1, hw2], [rx0, ry1, hw2], COLORS.tunnelDark, 0.05, [0, -1, 0]);
      stats.rings++;
    }
    // 洞内铺装（黑）
    b.quad([portalX, deckY - 1.0, -halfW + 1], [portalX + ringCount * ringLen, deckY - 1.0, -halfW + 1],
           [portalX + ringCount * ringLen, deckY - 1.0, halfW - 1], [portalX, deckY - 1.0, halfW - 1], COLORS.tunnelDark, 0.05, [0, 1, 0]);
    stats.tunnel = b.tris - t0;

    // ---- V62 隧道灯带 + 灯具 + 灯下路面光斑（洞内照明）
    t0 = b.tris;
    var LAMP_STEP = 12, LAMP_WARM = [0.98, 0.90, 0.70], LAMP_TUBE = [1.00, 0.97, 0.86];
    var tEnd = portalX + ringCount * ringLen;
    // ① 顶部通长灯带：两条 0.34 m 宽的发光条，贴洞顶下方
    [-1, 1].forEach(function (side) {
      var zl = side * (halfW + 4.05), yl = deckY + ph + 1.15;
      b.quad([portalX + 6, yl, zl - 0.17], [tEnd - 6, yl, zl - 0.17],
             [tEnd - 6, yl, zl + 0.17], [portalX + 6, yl, zl + 0.17], LAMP_TUBE, 0.55, [0, -1, 0]);
    });
    // ② 壁灯：每 12 m 一对，0.55 × 0.30 × 0.42 m，暖白
    for (var lx = portalX + 14; lx < tEnd - 8; lx += LAMP_STEP) {
      [-1, 1].forEach(function (side) {
        var zl = side * (halfW + 4.30);
        b.box(lx, deckY + 5.4, zl, 0.55, 0.30, 0.42, LAMP_WARM, 0.40);
      });
    }
    // ③ 灯下路面光斑（V63）：14 m × 5.2 m，3 段 × 2 列网格 + 四角异色 → 软边衰减
    var POOL_L = 14, POOL_W = 5.2, PX_SEG = 3, PZ_SEG = 2;
    var POOL_HOT = [0.52, 0.45, 0.31], POOL_MID = [0.34, 0.30, 0.22], POOL_EDGE = [0.17, 0.16, 0.13];
    function poolCol(tx, tz) {   // tx/tz ∈ [0,1] 归一；中心热、边缘冷
      var fx = 1 - Math.abs(tx * 2 - 1), fz = 1 - Math.abs(tz * 2 - 1);
      var f = Math.max(0, Math.min(1, fx * 0.62 + fz * 0.38));
      var base = f > 0.55 ? POOL_HOT : POOL_MID;
      var k = Math.min(1, Math.pow(f, 1.35) * 1.15);
      return [POOL_EDGE[0] + (base[0] - POOL_EDGE[0]) * k,
              POOL_EDGE[1] + (base[1] - POOL_EDGE[1]) * k,
              POOL_EDGE[2] + (base[2] - POOL_EDGE[2]) * k];
    }
    for (var px4 = portalX + 14; px4 < tEnd - 20; px4 += LAMP_STEP) {
      [-1, 1].forEach(function (side) {
        for (var ix = 0; ix < PX_SEG; ix++) {
          var xa = px4 - POOL_L / 2 + (POOL_L * ix) / PX_SEG;
          var xb = px4 - POOL_L / 2 + (POOL_L * (ix + 1)) / PX_SEG;
          var tx0 = ix / PX_SEG, tx1 = (ix + 1) / PX_SEG;
          for (var iz = 0; iz < PZ_SEG; iz++) {
            var za = side * (5.2 + (POOL_W * iz) / PZ_SEG);
            var zb = side * (5.2 + (POOL_W * (iz + 1)) / PZ_SEG);
            var tz0 = iz / PZ_SEG, tz1 = (iz + 1) / PZ_SEG;
            b.quadC([xa, deckY - 0.97, za], [xb, deckY - 0.97, za],
                    [xb, deckY - 0.97, zb], [xa, deckY - 0.97, zb],
                    poolCol(tx0, tz0), poolCol(tx1, tz0), poolCol(tx1, tz1), poolCol(tx0, tz1),
                    0.28, [0, 1, 0]);
          }
        }
      });
    }
    stats.tunnelLight = b.tris - t0;

    // ---- 黑封堵面：顶边逐列贴洞口地形（不再整片高出 17 m）
    t0 = b.tris;
    var COL = 10, cxStep = (2 * halfW) / COL, topY0 = deckY + 5, botY = deckY - 6;
    for (var ci = 0; ci < COL; ci++) {
      var za2 = -halfW + ci * cxStep, zb2 = za2 + cxStep;
      var ga = meshSurfaceY(site, portalX + 1.0, za2), gb = meshSurfaceY(site, portalX + 1.0, zb2);
      var ta = Math.min(topY0, (ga === null ? topY0 : ga) - 0.4);
      var tb = Math.min(topY0, (gb === null ? topY0 : gb) - 0.4);
      if (ta < deckY + 1.6) ta = deckY + 1.6;
      if (tb < deckY + 1.6) tb = deckY + 1.6;
      b.quad([portalX + 0.8, botY, za2], [portalX + 0.8, botY, zb2],
             [portalX + 0.8, tb, zb2], [portalX + 0.8, ta, za2], COLORS.tunnelDark, 0.05, [-1, 0, 0]);
    }
    stats.closure = b.tris - t0;

    if (!b.tris) return null;
    var data = new Float32Array(b.tris * 3 * 10);
    var o = 0;
    for (var v = 0; v < b.pos.length / 3; v++) {
      data[o++] = b.pos[v * 3]; data[o++] = b.pos[v * 3 + 1]; data[o++] = b.pos[v * 3 + 2];
      data[o++] = b.nrm[v * 3]; data[o++] = b.nrm[v * 3 + 1]; data[o++] = b.nrm[v * 3 + 2];
      data[o++] = b.col[v * 3]; data[o++] = b.col[v * 3 + 1]; data[o++] = b.col[v * 3 + 2];
      data[o++] = b.spec[v];
    }
    var mesh = uploadMesh(gl, program, [
      { name: 'aPos', size: 3, offset: 0 },
      { name: 'aNormal', size: 3, offset: 12 },
      { name: 'aColor', size: 3, offset: 24 },
      { name: 'aSpec', size: 1, offset: 36 }
    ], 40, data, null);
    mesh.tris = b.tris;
    mesh.verts = b.pos.length / 3;
    mesh.deckTop = cfg.top;
    mesh.fit = fit;
    stats.tris = b.tris;
    mesh.stats = stats;
    return mesh;
  }

  /* ==================================================================
   * V39 R3：FAST 天眼实体（3D 层此前完全没有）
   *   数据源 SPATIAL_DB.structures.fast_dish.params = {diameter:500, rings:14, radials:32, rimHeight:72}
   *   1) 反射面：抛物球冠，直径 500 m，顶点 72 m（rimHeight）高于 DEM 洼地中心 842 m
   *   2) 馈源舱：六边舱 + 3 根斜拉杆，悬在反射面顶点上方 140 m（FAST 实机馈源舱离反射面约 140 m）
   *   3) 6 座支撑塔：6 边柱，从地形起坡到反射面边缘
   *   4) 台地环：24 段环带，把反射面边缘与地形之间的缝隙收口（不悬空）
   *   只对 site==='fast' 构建；huajiang 返回 null。
   * ================================================================== */
  var FAST_CFG = {
    cx: 0, cz: 0,          // 反射面中心 = scene 原点（DB nodes.fast_core 也在 (0,0)）
    diameter: 500,
    rings: 14,
    radials: 32,
    rimHeight: 72,         // 顶点到边缘的高差（抛物面矢高）
    feedAbove: 140,        // 馈源舱距反射面顶点
    towerCount: 6,
    terraceSegs: 24,
    terraceOuter: 300
  };

  function fastDishParams() {
    var db = (typeof window !== 'undefined') ? window.SPATIAL_DB : null;
    var rows = db && db.structures;
    if (rows && rows.length) {
      for (var i = 0; i < rows.length; i++) {
        if (rows[i] && rows[i].id === 'fast_dish' && rows[i].params) {
          var p = rows[i].params, o = {};
          o.diameter = isFinite(+p.diameter) && +p.diameter > 0 ? +p.diameter : FAST_CFG.diameter;
          o.rings = isFinite(+p.rings) && +p.rings >= 2 ? Math.round(+p.rings) : FAST_CFG.rings;
          o.radials = isFinite(+p.radials) && +p.radials >= 6 ? Math.round(+p.radials) : FAST_CFG.radials;
          o.rimHeight = isFinite(+p.rimHeight) && +p.rimHeight > 0 ? +p.rimHeight : FAST_CFG.rimHeight;
          return o;
        }
      }
    }
    return { diameter: FAST_CFG.diameter, rings: FAST_CFG.rings, radials: FAST_CFG.radials, rimHeight: FAST_CFG.rimHeight };
  }

  // 抛物面：y = vy + H*(r/R)^2（顶点 vy、边缘 vy+H）
  function paraboloidY(vy, H, R, r) {
    var u = r / R;
    return vy + H * u * u;
  }

  // ---- V42 S2：植被层。
  // 远看"没有树"是这套场景最大的失真之一：山体只有明暗，没有任何尺度参照。
  // 这里用确定性哈希在坡面上撒 12 三角的树（一根三棱树干 + 一个六棱锥冠），
  // 合并成一次 drawArrays，不依赖贴图/实例化扩展，SwiftShader 也能扛。
  // 约束：坡度 < 0.85（≈40°）不种、水面以下不种、建筑台地不种、桥廊道不种。
  function buildVegetationGeometry(gl, program, site, q) {
    if (site !== 'huajiang') return null;   // FAST 站预算是硬上限，植被只给花江（用户主视角）
    var grid = TERRAIN_GRID[site];
    if (!grid) return null;
    var dense = !(q === 'mobile' || q === 'standard');
    var spacing = dense ? 32.0 : 52.0;
    var radius = dense ? 2650.0 : 1700.0;
    var focus = SITE_FOCUS[site] || FOCUS_DEFAULT;
    var waterY = WATER_SITES[site] ? WATER_LEVEL : -1e9;
    var pads = buildingPads(site) || [];
    var halfX = grid.halfX, halfZ = grid.halfZ;
    var data = [], tris = 0, count = 0, skippedPad = 0, skippedRoad = 0;

    /* 道路/桥面避让：把 OSM 道路折线栅格化成 6 m 掩膜，树一律不落在车道上。
       不能只看树心到折线距离后再逐棵算最近段（7853 棵 × 568 段 ≈ 446 万次），
       先建掩膜是 O(n)。掩膜只覆盖花江站，且只用于撒点过滤。 */
    var roadMask = (function () {
      var osm = window.SPATIAL_OSM_V36 && window.SPATIAL_OSM_V36.sites && window.SPATIAL_OSM_V36.sites[site];
      if (!osm) return null;
      var M = 6.0, hx = halfX + M, hz = halfZ + M;
      var cols = Math.ceil((2 * hx) / M) + 1, rows = Math.ceil((2 * hz) / M) + 1;
      var bits = new Uint8Array(cols * rows);
      /* 路面宽度 8–12 m：以中心线为轴再向两侧各铺 1 格（M=6 m），合计约 18 m 带，
         比只标中心格更接近“车道面”而不是“中心线”。 */
      function mark(x, z) {
        var cx = Math.round((x + hx) / M), cz = Math.round((z + hz) / M);
        for (var ox = -1; ox <= 1; ox++) {
          for (var oz = -1; oz <= 1; oz++) {
            var px = cx + ox, pz = cz + oz;
            if (px < 0 || pz < 0 || px >= cols || pz >= rows) continue;
            bits[pz * cols + px] = 1;
          }
        }
      }
      var groups = [osm.highway || [], osm.bridge || []];
      for (var gi = 0; gi < groups.length; gi++) {
        var ways = groups[gi];
        for (var wi = 0; wi < ways.length; wi++) {
          var pts = ways[wi].pts || [];
          for (var k = 1; k < pts.length; k++) {
            var ax = pts[k-1][0], az = pts[k-1][1], bx = pts[k][0], bz = pts[k][1];
            var seg = Math.hypot(bx-ax, bz-az), steps = Math.max(1, Math.ceil(seg / (M * 0.5)));
            for (var t = 0; t <= steps; t++) {
              var u = t / steps;
              mark(ax + (bx-ax)*u, az + (bz-az)*u);
            }
          }
        }
      }
      return { M: M, hx: hx, hz: hz, cols: cols, rows: rows, bits: bits };
    })();
    function onRoad(x, z) {
      if (!roadMask) return false;
      var cx = Math.round((x + roadMask.hx) / roadMask.M), cz = Math.round((z + roadMask.hz) / roadMask.M);
      if (cx < 0 || cz < 0 || cx >= roadMask.cols || cz >= roadMask.rows) return false;
      return roadMask.bits[cz * roadMask.cols + cx] === 1;
    }

    function hash2(x, z) {
      var h = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
      return h - Math.floor(h);
    }
    function pushTri(a, b, c, col, spec) {
      var ux = b[0]-a[0], uy = b[1]-a[1], uz = b[2]-a[2];
      var vx = c[0]-a[0], vy = c[1]-a[1], vz = c[2]-a[2];
      var nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
      var nl = Math.sqrt(nx*nx + ny*ny + nz*nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      data.push(a[0],a[1],a[2], nx,ny,nz, col[0],col[1],col[2], spec);
      data.push(b[0],b[1],b[2], nx,ny,nz, col[0],col[1],col[2], spec);
      data.push(c[0],c[1],c[2], nx,ny,nz, col[0],col[1],col[2], spec);
      tris++;
    }

    for (var gz = -halfZ; gz <= halfZ; gz += spacing) {
      for (var gx = -halfX; gx <= halfX; gx += spacing) {
        var h1 = hash2(gx, gz);
        if (h1 > 0.62) continue;
        var dx = gx - focus.x, dz = gz - focus.z;
        if (dx * dx + dz * dz > radius * radius) continue;
        var x = gx + (h1 - 0.31) * spacing * 0.9;
        var z = gz + (hash2(gz + 3.1, gx - 7.7) - 0.5) * spacing * 0.9;
        var y = meshSurfaceY(site, x, z);
        if (y === null || y <= waterY + 5) continue;
        if (y > 1420) continue;
        var hx = 4.0;
        var yx1 = meshSurfaceY(site, x + hx, z), yx0 = meshSurfaceY(site, x - hx, z);
        var yz1 = meshSurfaceY(site, x, z + hx), yz0 = meshSurfaceY(site, x, z - hx);
        if (yx1 === null || yx0 === null || yz1 === null || yz0 === null) continue;
        var slope = Math.sqrt(Math.pow((yx1 - yx0) / (2 * hx), 2) + Math.pow((yz1 - yz0) / (2 * hx), 2));
        if (slope > 0.85) continue;
        if (site === 'huajiang' && Math.abs(z) < 95 && Math.abs(x) < 1650) continue;  // 桥廊道
        if (onRoad(x, z)) { skippedRoad++; continue; }
        var nearPad = false;
        for (var pi = 0; pi < pads.length; pi++) {
          var pd0 = pads[pi];
          if (Math.abs(x - pd0.x) < pd0.w * 0.6 + 2 && Math.abs(z - pd0.z) < pd0.dep * 0.6 + 2) { nearPad = true; break; }
        }
        if (nearPad) { skippedPad++; continue; }

        // 尺寸：针叶 7–14 m；高海拔略矮、低海拔略高；用哈希做 3 档
        var h2 = hash2(z * 1.7, x * 1.3);
        var H = 7.5 + 6.5 * h2 - Math.max(0, (y - 900) / 500) * 1.6;
        if (H < 4.5) H = 4.5;
        var R = 1.5 + 1.5 * h2;
        var trunkH = H * 0.30;
        var trunkR = 0.26 + 0.16 * h2;
        var cbase = y + trunkH;
        var top = y + H;

        // 冠色：低处偏深绿、高处偏冷灰绿；单株明度差 ±12%
        var alt = clamp((y - 500) / 900, 0, 1);
        var g1 = 0.055 + 0.030 * h2 + 0.020 * alt;
        var g2 = 0.120 + 0.070 * h2 - 0.030 * alt;
        var g3 = 0.070 + 0.030 * h2 + 0.020 * alt;
        var br = 0.82 + 0.34 * hash2(x * 0.7 + 9.1, z * 0.9 - 3.3);
        var col = [g1 * br, g2 * br, g3 * br];
        var trunkCol = [0.135, 0.105, 0.078];

        // 树干：三棱柱（6 三角，无顶/底盖）
        var tb = y;
        var t0 = [x - trunkR, tb, z - trunkR], t1 = [x + trunkR, tb, z + trunkR], t2 = [x + trunkR, tb, z - trunkR];
        var b0 = [x - trunkR, cbase, z - trunkR], b1 = [x + trunkR, cbase, z + trunkR], b2 = [x + trunkR, cbase, z - trunkR];
        pushTri(t0, t1, b1, trunkCol, 0.02);
        pushTri(t0, b1, b0, trunkCol, 0.02);
        pushTri(t1, t2, b2, trunkCol, 0.02);
        pushTri(t1, b2, b1, trunkCol, 0.02);
        pushTri(t2, t0, b0, trunkCol, 0.02);
        pushTri(t2, b0, b2, trunkCol, 0.02);

        // 冠：六棱锥（6 侧三角，底面敞开）
        var apex = [x, top, z];
        for (var k = 0; k < 6; k++) {
          var a0 = (k / 6) * Math.PI * 2, a1 = ((k + 1) / 6) * Math.PI * 2;
          var p0 = [x + Math.cos(a0) * R, cbase, z + Math.sin(a0) * R];
          var p1 = [x + Math.cos(a1) * R, cbase, z + Math.sin(a1) * R];
          var shade = 0.86 + 0.14 * Math.cos(a0 - 0.8);
          pushTri(p0, p1, apex, [col[0] * shade, col[1] * shade, col[2] * shade], 0.04);
        }
        count++;
      }
    }
    if (!tris) return null;
    var mesh = uploadMesh(gl, program, [
      { name: 'aPos', size: 3, offset: 0 },
      { name: 'aNormal', size: 3, offset: 12 },
      { name: 'aColor', size: 3, offset: 24 },
      { name: 'aSpec', size: 1, offset: 36 }
    ], 40, new Float32Array(data), null);
    mesh.tris = tris;
    mesh.trees = count;
    mesh.padSkipped = skippedPad;
    return mesh;
  }

  function buildStructuresGeometry(gl, program, site, lodLow) {
    if (site !== 'fast') return null;
    var src = sourceFor(site);
    if (!src) return null;
    var pr = fastDishParams();
    // V56：按真实 FAST 规模重排 —— 反射面约 4,450 块三角面板 ≈ 46 环 × 48 扇区 × 2 三角。
    pr.rings = Math.max(46, pr.rings); pr.radials = Math.max(48, pr.radials);
    // V61 LOD：>1.5 km 用 20 环 × 44 扇区（面板 880 块 / 1,760 三角），近景仍用全分辨率。
    if (lodLow) { pr.rings = 20; pr.radials = 44; }
    pr.rimHeight = Math.max(134, pr.rimHeight);                                      // V39.1 真实 FAST 矢高约 134 m（DB 72 为旧值）
    var R = pr.diameter / 2, H = pr.rimHeight;
    var cx = FAST_CFG.cx, cz = FAST_CFG.cz;
    // V68 A5：必须读挖后网格而不是原始 DEM，否则锅底被挖掉后结构仍按旧地面起算。
    var ground = meshSurfaceY('fast', cx, cz);
    if (ground === null || !isFinite(ground)) ground = sampleWorld(src, cx, cz);
    if (!isFinite(ground)) ground = 842;
    var vy = ground, vyRim = vy + H;                    // 顶点在锅底，边缘 = 锅底 + 矢高（与 rimY 齐平）
    var b = new SolidBuilder();
    var t0 = b.tris;
    var stats = { tris: 0, dish: 0, dishRings: pr.rings, dishRadials: pr.radials,
                  dishVertexY: Math.round(vy * 10) / 10, dishRimY: Math.round(vyRim * 10) / 10,
                  feed: 0, towers: 0, terrace: 0,
                  counts: { dish: 1, feed: 1, towers: 0 }, groundY: Math.round(ground * 10) / 10 };

    // ---------- 1) 反射面：中心扇形 + (rings-1) 圈四边形 ----------
    t0 = b.tris;
    var ringR = [], i2, s2;
    for (i2 = 0; i2 <= pr.rings; i2++) ringR.push(R * (i2 / pr.rings));
    // 顶点扇形（第一圈退化为中心点）
    for (s2 = 0; s2 < pr.radials; s2++) {
      var a0 = (s2 / pr.radials) * Math.PI * 2, a1 = ((s2 + 1) / pr.radials) * Math.PI * 2;
      b.tri([cx, vy, cz],
            [cx + Math.cos(a0) * ringR[1], paraboloidY(vy, H, R, ringR[1]), cz + Math.sin(a0) * ringR[1]],
            [cx + Math.cos(a1) * ringR[1], paraboloidY(vy, H, R, ringR[1]), cz + Math.sin(a1) * ringR[1]],
            COLORS.dish, 0.32, [0, 1, 0]);
    }
    for (i2 = 1; i2 < pr.rings; i2++) {
      var r0 = ringR[i2], r1 = ringR[i2 + 1];
      var y0 = paraboloidY(vy, H, R, r0), y1 = paraboloidY(vy, H, R, r1);
      var ringShade = 0.58 + 0.42 * (i2 / pr.rings);        // 内圈更暗，模拟碗内环境光遮蔽
      var ringCol = [COLORS.dish[0] * ringShade, COLORS.dish[1] * ringShade, COLORS.dish[2] * ringShade];
      for (s2 = 0; s2 < pr.radials; s2++) {
        var b0 = (s2 / pr.radials) * Math.PI * 2, b1 = ((s2 + 1) / pr.radials) * Math.PI * 2;
        var c0 = Math.cos(b0), s0 = Math.sin(b0), c1 = Math.cos(b1), s1 = Math.sin(b1);
        b.quad([cx + c0 * r0, y0, cz + s0 * r0], [cx + c1 * r0, y0, cz + s1 * r0],
               [cx + c1 * r1, y1, cz + s1 * r1], [cx + c0 * r1, y1, cz + s0 * r1],
               ringCol, 0.26, [c0 * 0.35, 1, s0 * 0.35]);
        if (i2 % 4 === 0) {                                  // 环向加劲线（细暗带，每 4 环一道）
          var t0w = 0.55, t1w = 0.55;
          b.quad([cx + c0 * (r1 - t0w), y1 - 0.12, cz + s0 * (r1 - t0w)],
                 [cx + c1 * (r1 - t0w), y1 - 0.12, cz + s1 * (r1 - t0w)],
                 [cx + c1 * (r1 + t1w), y1 + 0.02, cz + s1 * (r1 + t1w)],
                 [cx + c0 * (r1 + t1w), y1 + 0.02, cz + s0 * (r1 + t1w)],
                 [0.52, 0.545, 0.565], 0.05, [c0, 1, s0]);
        }
      }
    }
    // 边缘裙板：反射面边缘垂直下落到地形，消除悬空缝隙
    var skirtDrop = 26;
    for (s2 = 0; s2 < pr.radials; s2++) {
      var d0 = (s2 / pr.radials) * Math.PI * 2, d1 = ((s2 + 1) / pr.radials) * Math.PI * 2;
      var e0 = Math.cos(d0), f0 = Math.sin(d0), e1 = Math.cos(d1), f1 = Math.sin(d1);
      var gA = sampleWorld(src, cx + e0 * R, cz + f0 * R);
      var gB = sampleWorld(src, cx + e1 * R, cz + f1 * R);
      var yA = isFinite(gA) ? Math.min(vyRim - 2, gA) : vyRim - skirtDrop;
      var yB = isFinite(gB) ? Math.min(vyRim - 2, gB) : vyRim - skirtDrop;
      b.quad([cx + e0 * R, vyRim, cz + f0 * R], [cx + e1 * R, vyRim, cz + f1 * R],
             [cx + e1 * R, yB, cz + f1 * R], [cx + e0 * R, yA, cz + f0 * R],
             COLORS.dishRim, 0.08, [e0, 0, f0]);
    }
    stats.dish = b.tris - t0;

    // ---------- 1b) V69 缘口挡墙：反射面外 2.4–4.0 m 环墙 + 12 座锚固墩 ----------
    // 目的：碟体边缘与山体之间不再是一圈“裙板悬空”，而是可读的挡土结构；
    //      锚固墩落地取真实地形高程，不做常量下探。
    t0 = b.tris;
    var wallIn = R + 2.4, wallOut = R + 4.0, wallTop = vyRim + 2.2;
    var wSeg = Math.max(36, Math.round(pr.radials));
    var wMid = (wallIn + wallOut) * 0.5;
    for (s2 = 0; s2 < wSeg; s2++) {
      var wa0 = (s2 / wSeg) * Math.PI * 2, wa1 = ((s2 + 1) / wSeg) * Math.PI * 2;
      var ca0 = Math.cos(wa0), sa0 = Math.sin(wa0), ca1 = Math.cos(wa1), sa1 = Math.sin(wa1);
      var wg0 = sampleWorld(src, cx + ca0 * wMid, cz + sa0 * wMid);
      var wg1 = sampleWorld(src, cx + ca1 * wMid, cz + sa1 * wMid);
      var wb0 = isFinite(wg0) ? Math.min(wallTop - 2.0, wg0 - 1.5) : wallTop - 38;
      var wb1 = isFinite(wg1) ? Math.min(wallTop - 2.0, wg1 - 1.5) : wallTop - 38;
      // 外壁
      b.quad([cx + ca0 * wallOut, wallTop, cz + sa0 * wallOut],
             [cx + ca1 * wallOut, wallTop, cz + sa1 * wallOut],
             [cx + ca1 * wallOut, wb1, cz + sa1 * wallOut],
             [cx + ca0 * wallOut, wb0, cz + sa0 * wallOut], COLORS.dishRim, 0.08, [ca0, 0, sa0]);
      // 内壁（法线朝内）
      b.quad([cx + ca1 * wallIn, wallTop, cz + sa1 * wallIn],
             [cx + ca0 * wallIn, wallTop, cz + sa0 * wallIn],
             [cx + ca0 * wallIn, wb0, cz + sa0 * wallIn],
             [cx + ca1 * wallIn, wb1, cz + sa1 * wallIn], COLORS.concreteDark, 0.06, [-ca0, 0, -sa0]);
      // 压顶
      b.quad([cx + ca0 * wallIn, wallTop, cz + sa0 * wallIn],
             [cx + ca1 * wallIn, wallTop, cz + sa1 * wallIn],
             [cx + ca1 * wallOut, wallTop, cz + sa1 * wallOut],
             [cx + ca0 * wallOut, wallTop, cz + sa0 * wallOut], COLORS.parapet, 0.10, [0, 1, 0]);
    }
    // 12 座锚固墩：外圈落地，顶部与压顶齐平
    for (var ak = 0; ak < 12; ak++) {
      var aa = (ak / 12) * Math.PI * 2 + Math.PI / 12;
      var ax = cx + Math.cos(aa) * (wallOut + 4.6), az = cz + Math.sin(aa) * (wallOut + 4.6);
      var ag = sampleWorld(src, ax, az);
      if (!isFinite(ag)) ag = wallTop - 30;
      var aTop = wallTop + 1.4;
      b.box(ax, (ag + aTop) * 0.5, az, 3.4, Math.max(2.0, (aTop - ag) * 0.5), 3.4, COLORS.steelDark, 0.12);
      b.box(ax, aTop + 0.5, az, 4.0, 0.5, 4.0, COLORS.dishRim, 0.08);   // 墩帽
    }
    stats.ring = b.tris - t0;
    stats.dishTris = stats.dish;
    stats.dish = stats.dish + stats.ring;


    // ---------- 2) 馈源舱：六边舱 + 3 根斜拉杆 ----------
    t0 = b.tris;
    var feedY = vy + FAST_CFG.feedAbove, podR = 16, podH = 14;
    var hexPts = [], hh;
    for (hh = 0; hh < 6; hh++) {
      var ha = (hh / 6) * Math.PI * 2;
      hexPts.push([cx + Math.cos(ha) * podR, cz + Math.sin(ha) * podR]);
    }
    b.box(cx, feedY + podH / 2, cz, podR * 0.92, podH / 2, podR * 0.92, COLORS.feedPod, 0.22); // 舱体
    for (hh = 0; hh < 6; hh++) {                                                                // 六边棱线（低多边形暗示）
      var q0 = hexPts[hh], q1 = hexPts[(hh + 1) % 6];
      b.quad([q0[0], feedY, q0[1]], [q1[0], feedY, q1[1]],
             [q1[0], feedY + podH, q1[1]], [q0[0], feedY + podH, q0[1]],
             COLORS.feedPod, 0.30, [q0[0] - cx, 0, q0[1] - cz]);
    }
    // 3 根支撑杆：从舱体斜拉到反射面边缘（120° 均布）
    for (hh = 0; hh < 3; hh++) {
      var ra = (hh / 3) * Math.PI * 2 + Math.PI / 6;
      var rx1 = cx + Math.cos(ra) * (R - 6), rz1 = cz + Math.sin(ra) * (R - 6);
      var ry1 = paraboloidY(vy, H, R, R - 6);
      b.tube([{ x: cx + Math.cos(ra) * podR * 0.8, y: feedY + podH * 0.5, z: cz + Math.sin(ra) * podR * 0.8 },
              { x: rx1, y: ry1, z: rz1 }], 1.1, 3, COLORS.feedRod, 0.10);
    }
    stats.feed = b.tris - t0;

    // ---------- 3) 6 座支撑塔：从地形起坡到反射面边缘 ----------
    t0 = b.tris;
    var towerBaseMin = 1e9;
    for (var tk = 0; tk < FAST_CFG.towerCount; tk++) {
      var ta = (tk / FAST_CFG.towerCount) * Math.PI * 2 + Math.PI / FAST_CFG.towerCount;
      var txc = cx + Math.cos(ta) * (R + 22), tzc = cz + Math.sin(ta) * (R + 22);
      var tg = sampleWorld(src, txc, tzc);
      if (!isFinite(tg)) tg = ground;
      var topY = vyRim + 6;
      if (topY > tg) b.cylinder(txc, tzc, tg - 2, topY, 5.0, 6, COLORS.towerSteel, 0.14);
      else topY = tg;
      b.box(txc, topY + 1.5, tzc, 7.0, 1.5, 7.0, COLORS.dishRim, 0.08);   // 塔顶法兰
      if (tg < towerBaseMin) towerBaseMin = tg;
      stats.towers++;
    }
    stats.counts.towers = stats.towers;
    // V51 A7：旧版把 towerTop/towerInfo 常量写 0，任何门禁读到的都是死值。
    //   这里由塔几何实测：塔顶 = 法兰顶 y，塔基 = 各塔落地高程的最小值。
    stats.towerTop = Math.round((vyRim + 6 + 3) * 100) / 100;
    stats.towerBase = Math.round(towerBaseMin * 100) / 100;
    stats.towerInfo = stats.towerTop;
    stats.terrace = 0;
    stats.towerTris = b.tris - t0;
    var _tt = stats.towerTris;

    // ---------- 4) 台地环：24 段环带，反射面边缘 → 台地外沿，贴地形收口 ----------
    t0 = b.tris;
    var outerR = FAST_CFG.terraceOuter;
    for (s2 = 0; s2 < FAST_CFG.terraceSegs; s2++) {
      var g0 = (s2 / FAST_CFG.terraceSegs) * Math.PI * 2, g1 = ((s2 + 1) / FAST_CFG.terraceSegs) * Math.PI * 2;
      var i0 = Math.cos(g0), j0 = Math.sin(g0), i1 = Math.cos(g1), j1 = Math.sin(g1);
      var oa = sampleWorld(src, cx + i0 * outerR, cz + j0 * outerR);
      var ob = sampleWorld(src, cx + i1 * outerR, cz + j1 * outerR);
      var ta2 = isFinite(oa) ? oa : vyRim;
      var tb2 = isFinite(ob) ? ob : vyRim;
      // 台地面：内沿固定在反射面边缘高度，外沿贴地形（内外高差 ≤ 2 m 时自然收平）
      b.quad([cx + i0 * R, vyRim, cz + j0 * R], [cx + i1 * R, vyRim, cz + j1 * R],
             [cx + i1 * outerR, tb2, cz + j1 * outerR], [cx + i0 * outerR, ta2, cz + j0 * outerR],
             COLORS.dishRim, 0.06, [0, 1, 0]);
      // 台地外沿侧壁：落到地形，消除外圈悬空
      b.quad([cx + i0 * outerR, ta2, cz + j0 * outerR], [cx + i1 * outerR, tb2, cz + j1 * outerR],
             [cx + i1 * outerR, tb2 - 40, cz + j1 * outerR], [cx + i0 * outerR, ta2 - 40, cz + j0 * outerR],
             COLORS.dishRim, 0.05, [i0, 0, j0]);
    }
    stats.terrace = b.tris - t0;
    stats.tris = b.tris;
    stats.towerTris = _tt;
    if (!b.tris) return null;
    var mesh = packSolid(gl, program, b);
    mesh.tris = b.tris;
    mesh.counts = stats.counts;
    mesh.stats = stats;
    mesh.dish = { c: [cx, vy, cz], r: R, rings: pr.rings, radials: pr.radials };
    return { mesh: mesh, stats: stats };
  }

  /* --------------------------------------------------------------- 类主体 */

  function Terrain3D(canvas) {
    this.version = VERSION;
    this.canvas = canvas || null;
    this.gl = null;
    this.ready = false;
    this.contextLost = false;
    this.cache = {};          // site:quality -> { terrain, water, bridge, quality, site, ms }
    this.geo = {};            // site -> 最近一次构建的 key
    this.quality = 'standard';
    this.frames = 0;
    this.tris = 0;
    this.drawCalls = 0;
    this.waterReady = false;
    this.driveReady = false;
    this.dpr = 1;
    // 图元可见性开关（默认全开）：只用于自测/取证——关掉桥再截图做像素差，证明深度测试真的生效
    this.showTerrain = true;
    this.showWater = true;
    this.showBridge = true;
    this.showBuildings = true;
    this.showOsm = true;             // P3.6 道路/水系层
    this.showStructures = true;      // V39 R3：FAST 天眼实体层
    this.lastBuildings = null;
    this.lastOsm = null;
    this.lastStructures = null;
    // 取证开关：true 时故意关闭深度测试、按「画家算法」最后叠画桥体。
    // 与正常路径做像素差，可证明深度缓冲确实在裁决桥/山体前后关系。
    this.bridgeNoDepth = false;
    this.lastDraw = { tris: 0, frames: 0, ms: 0, ok: false, drawCalls: 0 };
    this.lastBuild = null;
    this.lastFit = null;
    // 白天档位的色调参数（渲染时每帧下发，可在调试页运行时调）
    // V45 C3 光比重标定（评审裁决值）：ambScale 0.10->0.22、keyScale 2.06->1.78、gain .750->.86、
    // k 0.85->0.25、solidGain 1.30->1.10、三材质 fogMix 统一 0.72（G8②）。
    this.tone = {
      terrainExposure: 1.0, terrainGain: 1.22, ambScale: 0.45, keyScale: 1.02, contrast: 0.22, sat: 1.72, fogMix: 0.30,
      solidExposure: 0.98, solidGain: 1.10,
      waterExposure: 0.82, skyExposure: 0.94
    };
    this.lastGlError = 0;
    this.forced = false;
    this.notes = [];

    if (typeof window !== 'undefined' && window.location && window.location.search) {
      try {
        var q = new URLSearchParams(window.location.search);
        this.forced = q.get('renderer') === 'webgl' || q.get('renderer') === '3d';
      } catch (e) { /* 查询串不可用时忽略 */ }
    }
    if (!canvas) { console.warn('[Terrain3D] 未提供 canvas，渲染器保持关闭'); return; }

    var gl = null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: true, antialias: true, depth: true, preserveDrawingBuffer: true,
        premultipliedAlpha: false, powerPreference: 'default', stencil: false
      });
    } catch (err) {
      console.warn('[Terrain3D] WebGL2 上下文创建失败，保留 Canvas2D 地形:', (err && err.message) || err);
    }
    // 不静默降级到 webgl1：本渲染器只用 WebGL2（VAO / GLSL 300 es）
    if (!gl) { console.warn('[Terrain3D] 无 WebGL2，渲染器关闭（回退 Canvas2D）'); return; }
    this.gl = gl;

    this.programs = {
      terrain: makeProgram(gl, TERRAIN_VS, TERRAIN_FS),
      solid: makeProgram(gl, SOLID_VS, SOLID_FS),
      water: makeProgram(gl, WATER_VS, WATER_FS),
      osm: makeProgram(gl, OSM_VS, OSM_FS),
      sky: makeProgram(gl, SKY_VS, SKY_FS),
      post: makeProgram(gl, POST_VS, POST_FS),
      bright: makeProgram(gl, POST_VS, BRIGHT_FS),
      blur: makeProgram(gl, POST_VS, BLUR_FS),
      ao: makeProgram(gl, POST_VS, AO_FS),
      shadow: makeProgram(gl, SHADOW_VS, SHADOW_FS)
    };
    if (!this.programs.terrain || !this.programs.solid) {
      console.warn('[Terrain3D] 地形/桥体 shader 不可用，渲染器关闭');
      this.gl = null;
      return;
    }
    // 全屏三角形（天空）
    this.skyVao = gl.createVertexArray();
    gl.bindVertexArray(this.skyVao);
    this.skyVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.skyVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var skyLoc = gl.getAttribLocation(this.programs.sky, 'aNdc');
    if (skyLoc >= 0) { gl.enableVertexAttribArray(skyLoc); gl.vertexAttribPointer(skyLoc, 2, gl.FLOAT, false, 8, 0); }
    gl.bindVertexArray(null);

    this.uniforms = {};
    var SHADOW_U = ['uLightVP', 'uShadowMap', 'uShadowOn', 'uShadowTexel', 'uShadowTexelW', 'uShadowDepthRange'];
    var CONTACT_U = ['uHeightMap', 'uHeightMeta', 'uContactOn'];
    this.uniforms.terrain = this._locate(this.programs.terrain, ['uViewProj', 'uEye', 'uSun', 'uFogColor', 'uFogRange', 'uExposure', 'uGain', 'uAmbScale', 'uKeyScale', 'uContrast', 'uSat', 'uFogMix', 'uDetailOn', 'uDetailScale', 'uSunShadowOn', 'uOrtho', 'uOrthoRect', 'uOrthoOn', 'uOrthoMix', 'uFogLin', 'uFogMix'].concat(SHADOW_U));
    this.uniforms.solid = this._locate(this.programs.solid, ['uViewProj', 'uEye', 'uSun', 'uFogColor', 'uFogRange', 'uExposure', 'uGain', 'uFogLin', 'uFogMix', 'uToneContrast', 'uFacadeOn', 'uMatMode', 'uDishC', 'uDishR', 'uDishParams'].concat(SHADOW_U).concat(CONTACT_U));
    this.uniforms.water = this._locate(this.programs.water, ['uViewProj', 'uEye', 'uSun', 'uFogColor', 'uSkyColor', 'uSkyTop', 'uFogRange', 'uTime', 'uExposure', 'uFogLin', 'uFogMix', 'uToneContrast', 'uHeightMap', 'uHeightMeta', 'uWaterDepthOn']);
    this.uniforms.osm = this._locate(this.programs.osm, ['uViewProj', 'uEye', 'uSun', 'uFogColor', 'uFogRange', 'uExposure', 'uGain', 'uFogLin', 'uFogMix', 'uToneContrast'].concat(SHADOW_U));
    this.uniforms.sky = this._locate(this.programs.sky, ['uFwd', 'uRight', 'uUp', 'uSun', 'uSkyTop', 'uSkyHorizon', 'uTanHalf', 'uExposure', 'uCloud', 'uCloudOn']);
    this.uniforms.post = this._locate(this.programs.post,
      ['uColor', 'uInvRes', 'uTime', 'uSharpen', 'uVignette', 'uGrain', 'uCA', 'uContrast', 'uSat', 'uLift', 'uGain',
       'uBloom', 'uBloomAmt', 'uAO', 'uAOAmt']);
    this.uniforms.bright = this._locate(this.programs.bright, ['uColor', 'uThreshold']);
    this.uniforms.blur = this._locate(this.programs.blur, ['uSrc', 'uDir']);
    this.uniforms.ao = this._locate(this.programs.ao, ['uDepth', 'uInvRes', 'uNear', 'uFar', 'uTanY', 'uAspect', 'uRadius']);
    this.shadowUni = this._locate(this.programs.shadow, ['uLightVP']);

    // V40 S1：阳光阴影深度图（1024²，DEPTH_COMPONENT24），只画地形/桥/建筑/天眼
    this.shadow = { size: 512, on: true, tex: null, fbo: null, vp: null, centerY: 0, radius: 0 };
    // V41 S1：常量开关，便于门禁做 detail on/off 的 A/B 代价测量。
    this.detailOn = true;
    this.sunShadowOn = true;
    this.facadeOn = true;
    this.matDetailOn = true;
    this.waterDetailOn = true;
    // V43 S2：正射影像开关。orthoOn 是产品开关（默认开），orthoReady 是异步解码状态，
    // orthoTex 是已上传的 GL 纹理。三者分开：orthoOn 可以在图还没解出来时就为 true，
    // 着色器靠 uOrthoOn 的实际下发值（= orthoOn && orthoReady）回退到顶点色。
    this.orthoOn = true;
    this.orthoMix = 0.24;   // V49：影像只保留地物边界，主体交给纸系分层设色
    // V44 S2：程序化云层（768×384 等距柱状全景）。与正射影像同一套异步思路：
    // 构造期只点火解码，不阻塞 build；解码完成前 uCloudOn=0，天空回退到无云渐变。
    // V65 P1：后处理开关与资源（离屏 FBO + 颜色/深度纹理）。
    // postOn 是产品开关；post 资源在首次 render 时按实际像素尺寸惰性创建。
    this.postOn = true;
    this.ssaoOn = false;   // V68 试验：软渲染下接触阴影增益 <2%，默认关（保留管线供真 GPU 启用）
    this.post = { tex: null, depth: null, fbo: null, w: 0, h: 0, vao: null,
                  bloom: null, bloomW: 0, bloomH: 0 };
    this.postTune = { sharpen: 0.44, vignette: 0.15, grain: 0.013, ca: 0.0013, aoAmt: 0.62, aoRadius: 32,
                      contrast: 0.14, sat: 1.05, lift: [0.006, 0.008, 0.013], gain: [1.020, 1.008, 0.990],
                      bloomAmt: 0.26, bloomThreshold: 0.76 };
    this.bloomOn = true;
    this.cloudsOn = true;
    this.cloud = { state: 'idle', tex: null, img: null };
    this._cloudInit();
    this.orthoReady = false;
    this.orthoTex = null;
    this.orthoRect = null;
    this._ortho = {};
    try {
      var stex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, stex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, 512, 512, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var sfbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, sfbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, stex, 0);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      var okF = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (okF) { this.shadow.tex = stex; this.shadow.fbo = sfbo; }
      else { console.warn('[Terrain3D] 阴影 FBO 不完整，关闭阴影'); this.shadow.on = false; }
    } catch (eS) {
      console.warn('[Terrain3D] 阴影资源创建失败，关闭阴影:', (eS && eS.message) || eS);
      this.shadow.on = false;
    }

    var self = this;
    canvas.addEventListener('webglcontextlost', function (ev) {
      ev.preventDefault();
      self.contextLost = true;
      self.ready = false;
      console.warn('[Terrain3D] WebGL 上下文丢失，等待恢复后重建');
    }, { passive: false });
    canvas.addEventListener('webglcontextrestored', function () {
      self.contextLost = true;
      self.ready = false;
      self.cache = {};
      self.geo = {};
      console.info('[Terrain3D] WebGL 上下文已恢复，需要重新 build(site, quality)');
    });

    this.ready = true;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(0.075, 0.13, 0.18, 1);
    gl.clearDepth(1.0);
  }

  // V45 C5：把 HORIZON（显示空间）逐通道反解回线性色，供线性域混雾使用。
  // 反解用的就是 shader 里同一支 toneUnify，所以 display(FOG_LIN) ≡ HORIZON ±1/255（G8③）。
  var _fogLinCache = {};
  function toneCurveJS(c, k) {
    if (c < 0) c = 0;
    var v = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
    v = Math.pow(Math.min(Math.max(v, 0), 1), 0.86);
    var sm = v * v * (3 - 2 * v);
    return v + (sm - v) * k;
  }
  function fogLinFor(exposure, k) {
    var key = exposure.toFixed(4) + '_' + k.toFixed(3);
    if (_fogLinCache[key]) return _fogLinCache[key];
    var out = [0, 0, 0];
    for (var ci = 0; ci < 3; ci++) {
      var want = FOG_COLOR[ci], lo = 0, hi = 8;
      for (var it = 0; it < 40; it++) {
        var mid = 0.5 * (lo + hi);
        if (toneCurveJS(mid * exposure, k) < want) lo = mid; else hi = mid;
      }
      out[ci] = 0.5 * (lo + hi);
    }
    _fogLinCache[key] = out;
    return out;
  }

  Terrain3D.prototype._locate = function (program, names) {
    var out = {};
    for (var i = 0; i < names.length; i++) out[names[i]] = this.gl.getUniformLocation(program, names[i]);
    return out;
  };

  Terrain3D.prototype._glError = function (tag) {
    var gl = this.gl;
    if (!gl) return 0;
    var e = gl.getError();
    if (e !== gl.NO_ERROR) {
      console.warn('[Terrain3D] glError 0x' + e.toString(16) + ' @ ' + tag);
      this.lastGlError = e;
    }
    return e;
  };

  // ---- V43 S2：正射影像的异步解码（按站点懒加载）
  // 为什么不在构造函数里同步塞进去：ortho_v43.js 是 1.27 MB base64，解码成 2048² 位图
  // 在弱机上要 100–300 ms，放在构造期会直接压到首帧；这里让 DEM 加载/网格烘焙先跑，
  // 图在后台解码，解码完下一帧自动接上（着色器 uOrthoOn=0 → 顶点色，用户看不到闪烁）。
  // 状态机：idle → loading → loaded / error / none / badbbox。none 表示页面没插
  // ortho_v43.js 或该站缺数据，此时永久回退顶点色而不是每帧重试。
  // ---- V44 S2：云层异步解码（全局一张，与站点无关）
  // 768×384 RGBA PNG 约 88 KB，解码 <20 ms，这里仍走异步以免和 DEM 抢主线程。
  Terrain3D.prototype._cloudInit = function () {
    var gl = this.gl, self = this;
    var all = (typeof window !== 'undefined') ? window.SPATIAL_SKY_CLOUDS_V44 : null;
    if (!all || typeof all.data !== 'string' || !all.data) { this.cloud.state = 'none'; return; }
    this.cloud.state = 'loading';
    var img = new Image();
    img.onload = function () {
      try {
        var tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);   // 经度方向环绕
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.bindTexture(gl.TEXTURE_2D, null);
        self.cloud.tex = tex; self.cloud.state = 'loaded';
      } catch (e) { self.cloud.state = 'error'; }
    };
    img.onerror = function () { self.cloud.state = 'error'; };
    img.src = all.data;
  };

  // V65 P1：惰性创建后处理离屏目标。用 RGBA8 颜色 + DEPTH_COMPONENT24 深度纹理，
  // 深度纹理暂不参与（留给 AO 用），但一并创建可省一次改 FBO 结构的成本。
  Terrain3D.prototype._ensurePost = function (w, h) {
    var gl = this.gl, P = this.post;
    if (!gl || !this.programs.post) return false;
    if (P.fbo && P.w === w && P.h === h) return true;
    try {
      if (P.tex) gl.deleteTexture(P.tex);
      if (P.depth) gl.deleteTexture(P.depth);
      if (P.fbo) gl.deleteFramebuffer(P.fbo);
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var dep = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, dep);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      var fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, dep, 0);
      var ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!ok) { console.warn('[Terrain3D] 后处理 FBO 不完整，关闭后处理'); this.postOn = false; return false; }
      P.tex = tex; P.depth = dep; P.fbo = fbo; P.w = w; P.h = h;
      if (!P.vao) {
        P.vao = gl.createVertexArray();
        gl.bindVertexArray(P.vao);
        var vb = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vb);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        var loc = gl.getAttribLocation(this.programs.post, 'aNdc');
        if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 8, 0); }
        gl.bindVertexArray(null);
        P.vbo = vb;
      }
      // V66：为 bright/blur 各建一个 VAO —— VAO 记录的是「属性索引」，不同程序里 aNdc 的
      // location 不保证一致，复用同一个 VAO 会出现「画了但没写像素」的静默失败。
      var mkVao = function (prog) {
        var v = gl.createVertexArray();
        gl.bindVertexArray(v);
        gl.bindBuffer(gl.ARRAY_BUFFER, P.vbo);
        var loc = gl.getAttribLocation(prog, 'aNdc');
        if (loc >= 0) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 8, 0); }
        gl.bindVertexArray(null);
        return v;
      };
      if (!P.vaoBright) P.vaoBright = mkVao(this.programs.bright);
      if (!P.vaoBlur) P.vaoBlur = mkVao(this.programs.blur);
      // 1/4 分辨率 bloom 目标：A 做阈值+最终结果，B 做横向模糊中转
      var qw = Math.max(1, Math.floor(w / 4)), qh = Math.max(1, Math.floor(h / 4));
      if (!P.bloom || P.bloomW !== qw || P.bloomH !== qh) {
        if (P.bloom) {
          [P.bloom.texA, P.bloom.texB].forEach(function (t) { if (t) gl.deleteTexture(t); });
          [P.bloom.fboA, P.bloom.fboB].forEach(function (f) { if (f) gl.deleteFramebuffer(f); });
        }
        var mkRT = function () {
          var t = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, t);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, qw, qh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          var f = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, f);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
          var ok2 = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          return { tex: t, fbo: f, ok: ok2 };
        };
        var a = mkRT(), b = mkRT();
        if (!a.ok || !b.ok) { console.warn('[Terrain3D] bloom FBO 不完整，关闭 bloom'); this.bloomOn = false; }
        P.bloom = { texA: a.tex, fboA: a.fbo, texB: b.tex, fboB: b.fbo };
        P.bloomW = qw; P.bloomH = qh;
      }
      // V68：SSAO 半分辨率目标（全分辨率只做双线性放大，省一半以上成本）
      var aw = Math.max(2, Math.floor(w / 2)), ah = Math.max(2, Math.floor(h / 2));
      if (!P.ao || P.ao.w !== aw || P.ao.h !== ah) {
        if (P.ao) { gl.deleteTexture(P.ao.tex); gl.deleteFramebuffer(P.ao.fbo); }
        var at = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, at);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, aw, ah, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        var af = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, af);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, at, 0);
        var aok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        P.ao = { tex: at, fbo: af, w: aw, h: ah, ok: aok };
      }
      if (!P.aoVao) P.aoVao = mkVao(this.programs.ao);
      return true;
    } catch (e) {
      console.warn('[Terrain3D] 后处理资源创建失败:', (e && e.message) || e);
      this.postOn = false;
      return false;
    }
  };

  Terrain3D.prototype._bindCloud = function (unit) {
    var gl = this.gl;
    if (this.cloudsOn === false || this.cloud.state !== 'loaded' || !this.cloud.tex) return false;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.cloud.tex);
    return true;
  };

  Terrain3D.prototype._orthoFor = function (site) {
    var st = this._ortho[site];
    if (st) return st;
    st = this._ortho[site] = { site: site, state: 'idle', img: null, tex: null, rect: null, bytes: 0, tiles: 0 };
    var all = (typeof window !== 'undefined') ? window.SPATIAL_ORTHO_V43 : null;
    var rec = all && all.sites ? all.sites[site] : null;
    if (!rec || typeof rec.data !== 'string' || !rec.data) { st.state = 'none'; return st; }
    var bb = rec.bbox || null;
    var ow = bb ? (bb.x1 - bb.x0) : 0, oh = bb ? (bb.z1 - bb.z0) : 0;
    if (!(ow > 0 && oh > 0)) { st.state = 'badbbox'; return st; }
    // uv 直接用世界米制 xz：u = (x-x0)/(x1-x0) = (x-x0)*1/w。rect 存 (x0, z0, 1/w, 1/h)
    // 是为了着色器里只做一次乘加，省掉片元中的除法。
    st.rect = [bb.x0, bb.z0, 1 / ow, 1 / oh];
    st.bytes = rec.jpeg_bytes || 0;
    st.tiles = rec.tiles || 0;
    st.mpp = (rec.mpp_x && rec.mpp_z) ? Math.sqrt(rec.mpp_x * rec.mpp_z) : null;
    st.state = 'loading';
    var self = this;
    var img = new Image();
    img.onload = function () {
      st.img = img;
      st.state = 'loaded';
      self._orthoDirty = true;
    };
    img.onerror = function () {
      st.state = 'error';
      console.warn('[Terrain3D] 正射影像解码失败：' + site + '（回退顶点色）');
    };
    img.src = rec.data;
    return st;
  };

  // 上传 + 绑定到 TEXTURE2。返回 true 表示本帧真的用上了影像。
  Terrain3D.prototype._bindOrtho = function (site) {
    var gl = this.gl;
    var st = this._orthoFor(site);
    if (!gl || st.state !== 'loaded' || !st.img) { this.orthoReady = false; this.orthoTex = null; return false; }
    if (!st.tex) {
      try {
        var tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        // 场景 bbox 的 t=0 对应 z0（北侧），图像首行也是北侧 → 不翻转 Y。
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, st.img);
        var iw = st.img.width | 0, ih = st.img.height | 0;
        var pot = (iw > 0 && ih > 0 && (iw & (iw - 1)) === 0 && (ih & (ih - 1)) === 0);
        // 2048² 是 POT，可以且应该 generateMipmap（远端 3400 m 外虽然淡出，但 2400–3400 m
        // 这段仍在采样，无 mip 时 15 km/2048 的 minification 会抖成噪点）。
        // 非 POT（将来换更大图/异形 bbox）自动降级 CLAMP + LINEAR，不用 REPEAT：
        // bbox 是旋转后的外接矩形，重复采样会把对侧不相邻的地物拖进来。
        if (pot) {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          gl.generateMipmap(gl.TEXTURE_2D);
        } else {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        st.tex = tex;
        this._glError('ortho:' + site);
      } catch (eT) {
        st.state = 'error';
        console.warn('[Terrain3D] 正射影像上传失败（回退顶点色）:', (eT && eT.message) || eT);
        this.orthoReady = false;
        this.orthoTex = null;
        return false;
      }
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, st.tex);
    this.orthoTex = st.tex;
    this.orthoRect = st.rect;
    this.orthoBytes = st.bytes;
    this.orthoReady = true;
    return true;
  };

  // 已构建、可渲染的站点资源
  // ---- V70：动态 Actor（过桥车辆 / 行人 / 灯杆）单缓冲 ----
  Terrain3D.prototype._ensureActorMesh = function () {
    if (this.actorMesh || !this.gl) return this.actorMesh;
    var gl = this.gl, P = this.programs.solid;
    if (!P) return null;
    var CAP_VERTS = 48000, STRIDE = 40;
    var vao = gl.createVertexArray(), vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, CAP_VERTS * STRIDE, gl.DYNAMIC_DRAW);
    var attrs = [['aPos', 3, 0], ['aNormal', 3, 12], ['aColor', 3, 24], ['aSpec', 1, 36]];
    for (var i = 0; i < attrs.length; i++) {
      var loc = gl.getAttribLocation(P, attrs[i][0]);
      if (loc < 0) continue;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, attrs[i][1], gl.FLOAT, false, STRIDE, attrs[i][2]);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.actorMesh = { vao: vao, vbo: vbo, count: 0, indexed: false, capVerts: CAP_VERTS };
    return this.actorMesh;
  };
  Terrain3D.prototype.setActors = function (data, verts) {
    var m = this._ensureActorMesh();
    if (!m || !data || !verts) return 0;
    var gl = this.gl;
    var n = Math.min(verts, m.capVerts);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, n * 10);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    m.count = n;
    m.tris = Math.floor(n / 3);
    this.actorCount = n;
    return n;
  };
  Terrain3D.prototype.clearActors = function () {
    if (this.actorMesh) { this.actorMesh.count = 0; this.actorMesh.tris = 0; }
    this.actorCount = 0;
  };

  Terrain3D.prototype.geoFor = function (site) {
    var key = this.geo[site];
    return key ? this.cache[key] : null;
  };

  Terrain3D.prototype.active = function (site) {
    if (!this.ready || this.contextLost || !this.gl) return false;
    if (!site || site === 'overview') return false;
    if (!this.geoFor(site)) return false;             // 网格未建好前让上层继续用 Canvas2D（不黑屏）
    if (this.forced) return true;                     // ?renderer=webgl 强制
    return !!(NS.TerrainV36 && NS.TerrainV36.ready && NS.TerrainV36.ready(site));
  };

  Terrain3D.prototype.normalizeQuality = function (quality) {
    var q = QUALITY[quality] || QUALITY['standard'];
    // V38：窄屏（手机 390px）内部降到 320² 档，448²×2 三角会突破 260k 手机预算
    var narrow = false;
    try {
      narrow = !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
    } catch (e) { narrow = false; }
    if (narrow && q.key === 'standard') return 'mobile';
    return q.key;
  };

  // 生成（或复用）指定站点/质量的网格；返回 Promise<boolean>，绝不抛异常。
  // V39 R1：第三参 focus 为相机落点（默认按站点取 SITE_FOCUS），必须进缓存键——
  //         否则切站点/切机位会复用上一次的 LOD 几何（村落永远近景或永远简化盒）。
  Terrain3D.prototype.build = function (site, quality, focus) {
    var self = this;
    if (!this.ready || this.contextLost || !this.gl) return Promise.resolve(false);
    if (!site || !SITE_GLOBAL[site]) return Promise.resolve(false);
    var qKey = this.normalizeQuality(quality);
    var df = SITE_FOCUS[site] || FOCUS_DEFAULT;
    var fx = (focus && isFinite(focus.x)) ? +focus.x : df.x;
    var fz = (focus && isFinite(focus.z)) ? +focus.z : df.z;
    var fKey = Math.round(fx) + ',' + Math.round(fz);
    var key = site + ':' + qKey + ':' + fKey;
    if (this.cache[key]) {
      // 缓存命中：把 build 时算好的统计/拟合恢复回来（否则 lastBuildings/lastFit 会停留在上一次 build）
      var ce = this.cache[key];
      this.quality = qKey; this.geo[site] = key;
      if (ce.buildInfo) this.lastBuild = ce.buildInfo;
      if (ce.buildingsInfo) this.lastBuildings = ce.buildingsInfo;
      if (ce.osmInfo) this.lastOsm = ce.osmInfo;
      if (ce.fitInfo) { this.lastFit = ce.fitInfo; if (NS.Terrain3DInfo) NS.Terrain3DInfo.fit = this.lastFit; }
      if (ce.structureInfo) {
        this.lastStructures = ce.structureInfo;
        this.lastDraw = this.lastDraw || {};
        this.lastDraw.structures = ce.structureInfo.counts;
      }
      if (NS.Terrain3DInfo && this.lastBuildings) NS.Terrain3DInfo.buildings = this.lastBuildings;
      if (NS.Terrain3DInfo && this.lastOsm) NS.Terrain3DInfo.osm = this.lastOsm;
      this._orthoFor(site);   // V43：缓存命中也要确保影像在解（首次 build 若在 onload 前完成，这里补点火）
      // V43：ce.buildInfo 是首次 build 时的快照，那时图多半还没解出来；镜像字段必须按当前状态覆盖，
      // 否则缓存命中后 lastBuild.orthoReady 会永远停在 false。
      if (this.lastBuild) {
        var _ost = this._ortho[site] || { state: 'idle', tiles: 0, bytes: 0, mpp: null };
        this.lastBuild.orthoReady = !!this.orthoReady;
        this.lastBuild.uOrthoOn = (this.orthoOn !== false && !!this.orthoReady) ? 1 : 0;
        this.lastBuild.orthoTiles = _ost.tiles || 0;
        this.lastBuild.orthoBytes = _ost.bytes || 0;
        this.lastBuild.orthoMpp = _ost.mpp || null;
        this.lastBuild.orthoState = _ost.state || 'idle';
      }
      return Promise.resolve(true);
    }

    var loader = (NS.TerrainV36 && NS.TerrainV36.load) ? NS.TerrainV36.load(site) : Promise.resolve(false);
    // V43 S3：正射影像解码**推迟到首帧之后**再点火。原因：1.27 MB base64 的
    // Image 解码（2048²）在 SwiftShader/弱机上要 0.6–1 s，如果与这段同步烘焙并行，
    // 会把首帧推过 3 s 门禁（实测 4.4–5.1 s）。setTimeout(...,0) 的回调必然排在本轮
    // 同步 build 之后，等于"先出帧、再贴图"：首帧用顶点色（uOrthoOn=0），解码完的
    // 下一帧自动接上，用户只看到纹理浮现，不会看到空屏。
    var __self = this;
    setTimeout(function () { __self._orthoFor(site); }, 0);
    return Promise.resolve(loader).then(function () {
      if (!sourceFor(site)) {
        console.warn('[Terrain3D] ' + site + ' DEM 未加载，无法构建网格（回退 Canvas2D）');
        return false;
      }
      var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var gl = self.gl;
      var terrain = buildTerrainGeometry(gl, self.programs.terrain, site, qKey);
      if (!terrain) return false;
      var water = null, bridge = null;
      if (WATER_SITES[site] && self.programs.water) water = buildWaterGeometry(gl, self.programs.water, site);
      if (BRIDGE[site] && self.programs.solid) bridge = buildBridgeGeometry(gl, self.programs.solid, site);
      var bres = self.programs.solid ? buildBuildingsGeometry(gl, self.programs.solid, site, { x: fx, z: fz }) : { mesh: null, stats: null };
      var buildings = bres.mesh, bstats = bres.stats;
      // V39 R3：FAST 天眼（球面反射面 + 馈源舱 + 6 塔 + 台地环），仅 fast 站点
      var structures = self.programs.solid ? buildStructuresGeometry(gl, self.programs.solid, site) : null;
      if (structures && site === 'fast') {
        structures.low = buildStructuresGeometry(gl, self.programs.solid, site, true);
        structures.lodThreshold = 1500;
      }
      var vegetation = self.programs.solid ? buildVegetationGeometry(gl, self.programs.solid, site, qKey) : null;
      var ores = self.programs.osm ? buildOsmGeometry(gl, self.programs.osm, site, qKey) : { road: null, water: null, stats: null };
      self._glError('build:' + key);
      var ms = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
      var entry = {
        site: site, quality: qKey, focus: { x: fx, z: fz }, terrain: terrain, water: water, bridge: bridge,
        buildings: buildings, bstats: bstats, structures: structures, vegetation: vegetation,
        osmRoad: ores.road, osmWater: ores.water, ostats: ores.stats, ms: ms
      };
      self.cache[key] = entry;
      self.geo[site] = key;
      self.quality = qKey;
      var tris = terrain.tris + (water ? water.tris : 0) + (bridge ? bridge.tris : 0)
        + (buildings ? buildings.tris : 0) + (structures ? structures.mesh.tris : 0)
        + (ores.road ? ores.road.tris : 0) + (ores.water ? ores.water.tris : 0)
        + (vegetation ? vegetation.tris : 0);
      self.lastBuild = {
        site: site, quality: qKey, ms: Math.round(ms), tris: tris,
        focus: { x: fx, z: fz },
        structureTris: structures ? structures.mesh.tris : 0,
        structures: structures ? structures.stats : null,
        padCount: (terrain.padCarve && terrain.padCarve.padCount) || 0,
        padVertices: (terrain.padCarve && terrain.padCarve.padVerts) || 0,
        conflictFootprints: (terrain.padCarve && terrain.padCarve.conflictFootprints) || 0,
        maxCut: (terrain.padCarve && terrain.padCarve.maxCut) || 0,
        clampedCount: (terrain.padCarve && terrain.padCarve.clampedCount) || 0,
        softClampCount: (terrain.padCarve && terrain.padCarve.softClampCount) || 0,
        maxFill: (terrain.padCarve && terrain.padCarve.maxFill) || 0,
        meshVsDemP95: terrain.meshVsDemP95, meshVsDemMax: terrain.meshVsDemMax,
        terrainTris: terrain.tris, waterTris: water ? water.tris : 0, bridgeTris: bridge ? bridge.tris : 0,
        buildingTris: buildings ? buildings.tris : 0,
        vegetationTris: vegetation ? vegetation.tris : 0,
        vegetationCount: vegetation ? vegetation.trees : 0,
        buildingsDrawn: bstats ? bstats.drawn : 0,
        buildingsSkipped: bstats ? bstats.skipped : 0,
        nodesDrawn: bstats ? bstats.nodesDrawn : 0,
        nodesSkipped: bstats ? bstats.nodesSkipped : 0,
        minBaseGap: bstats ? bstats.minBaseGap : null,
        maxBaseGap: bstats ? bstats.maxBaseGap : null,
        floatingCount: bstats ? bstats.floating : 0,
        invisibleCount: bstats ? bstats.invisible : 0,
        cornerSpreadP50: bstats ? bstats.cornerSpreadP50 : null,
        stacked: bstats ? bstats.stacked : 0,
        blankFacadeRatio: bstats ? bstats.blankFacadeRatio : null,
        supportTris: bstats ? bstats.supportTris : 0,
        platformTris: bstats ? bstats.platformTris : 0,
        overBudget: bstats ? bstats.overBudget : 0,
        widthP50: bstats ? bstats.widthP50 : null,
        depthP50: bstats ? bstats.depthP50 : null,
        tallestBuilding: bstats ? bstats.tallest : 0,
        buildingsAvailable: bstats ? bstats.available : false,
        bridgeStats: bridge && bridge.stats ? bridge.stats : null,
        slopeSat: terrain.slopeSat, normalStep: terrain.cellX,
        gridN: terrain.N, osmMaxAbove: ores.stats ? ores.stats.maxAboveTerrain : null,
        osmMaxBelow: ores.stats ? ores.stats.maxBelowTerrain : null,
        waterBuried: ores.stats ? ores.stats.waterBuried : 0,
        osm: ores.stats,
        bridgeFit: bridge && bridge.fit ? bridge.fit : null,
        verts: terrain.verts, grid: terrain.N, extent: [Math.round(terrain.halfX * 2), Math.round(terrain.halfZ * 2)],
        waterCells: water ? water.cells : 0, waterLevel: water ? water.level : null,
        // V43 S2：影像状态如实镜像到 lastBuild（build 完成时图可能还没解出来 → false，
        // 下一帧 render 会把它刷成 true，门禁可以据此判断「到底是没图还是没接上」）
        orthoReady: !!self.orthoReady, uOrthoOn: (self.orthoOn !== false && !!self.orthoReady) ? 1 : 0,
        orthoTiles: (self._ortho[site] && self._ortho[site].tiles) || 0,
        orthoBytes: (self._ortho[site] && self._ortho[site].bytes) || 0,
        orthoMpp: (self._ortho[site] && self._ortho[site].mpp) || null,
        orthoState: (self._ortho[site] && self._ortho[site].state) || 'idle'
      };
      self.lastBuildings = bstats ? {
        site: site, drawn: bstats.drawn, skipped: bstats.skipped,
        nodesDrawn: bstats.nodesDrawn, nodesSkipped: bstats.nodesSkipped,
        minBaseGap: bstats.minBaseGap, maxBaseGap: bstats.maxBaseGap,
        floatingCount: bstats.floating, invisibleCount: bstats.invisible,
        cornerSpreadP50: bstats.cornerSpreadP50, cornerSpreadMax: bstats.cornerSpreadMax,
        stacked: bstats.stacked, blankFacadeRatio: bstats.blankFacadeRatio,
        supportTris: bstats.supportTris, platformTris: bstats.platformTris,
        widthP50: bstats.widthP50, depthP50: bstats.depthP50, floorsP50: bstats.floorsP50,
        widthMax: bstats.widthMax, depthMax: bstats.depthMax, visP5: bstats.visP5, visP95: bstats.visP95,
        floating: bstats.floating, invisible: bstats.invisible,
        proto: bstats.proto, lodBox: bstats.lodBox, lodRoof: bstats.lodRoof,
        roof: bstats.roof, facade: bstats.facade, combos: bstats.combos, wallColors: bstats.wallColors,
        focus: bstats.focus || null, focusR300: bstats.focusR300, focus300MaxDetail: bstats.focus300MaxDetail,
        focus300LodRoof: bstats.focus300LodRoof || 0, focus300LodBox: bstats.focus300LodBox || 0,
        focusMinDist: bstats.focusMinDist,
        overBudget: bstats.overBudget,
        tallestBuilding: bstats.tallest,
        triangles: bstats.triangles, available: bstats.available,
        visibleP50: bstats.visibleP50, visibleMin: bstats.visibleMin,
        stiltCount: bstats.stiltCount, skirtCount: bstats.skirtCount, raisedCount: bstats.raisedCount, padConflicts: bstats.padConflicts,
        embeddedMax: bstats.embeddedMax, baseGapMin: bstats.baseGapMin, baseGapMax: bstats.baseGapMax,
        worstInvisible: bstats.worstInvisible || null, worstGap: bstats.worstGap || null,
        visibleFracP50: bstats.visibleFracP50, visibleFracMin: bstats.visibleFracMin,
        meshVsDemP95: terrain.meshVsDemP95, meshVsDemMax: terrain.meshVsDemMax,
        padCount: (terrain.padCarve && terrain.padCarve.padCount) || 0,
        padVertices: (terrain.padCarve && terrain.padCarve.padVerts) || 0
      } : null;
      if (NS.Terrain3DInfo) NS.Terrain3DInfo.buildings = self.lastBuildings;
      // ---- V38 真相自检：lastDraw 是渲染器自己实测的几何量（不是常量、不是门禁的复刻）
      var pc = terrain.padCarve || { padCount: 0, padVerts: 0, padConflicts: 0, carveMax: 0 };
      var ost = ores.stats || {};
      self.lastDraw = self.lastDraw || {};
      self.lastDraw.buildings = {
        drawn: bstats ? bstats.drawn : 0, skipped: bstats ? bstats.skipped : 0,
        tris: bstats ? bstats.triangles : 0,
        baseGapMin: bstats ? bstats.baseGapMin : null, baseGapMax: bstats ? bstats.baseGapMax : null,
        embeddedMax: bstats ? bstats.embeddedMax : null,
        invisibleCount: bstats ? bstats.invisible : 0,
        floatingCount: bstats ? bstats.floating : 0,
        stiltCount: bstats ? bstats.stiltCount : 0, skirtCount: bstats ? bstats.skirtCount : 0,
        padConflicts: bstats ? bstats.padConflicts : 0,
        visibleP50: bstats ? bstats.visibleP50 : null, visibleMin: bstats ? bstats.visibleMin : null,
        cornerSpreadP50: bstats ? bstats.cornerSpreadP50 : null,
        blankFacadeRatio: bstats ? bstats.blankFacadeRatio : null,
        overBudget: bstats ? bstats.overBudget : 0
      };
      self.lastDraw.terrain = {
        padCount: pc.padCount, padVertices: pc.padVerts, padConflicts: pc.padConflicts,
        conflictFootprints: pc.conflictFootprints || 0, maxCut: pc.maxCut || 0, maxFill: pc.maxFill || 0,
        padCarveMax: pc.carveMax, meshVsDemP95: terrain.meshVsDemP95, meshVsDemMax: terrain.meshVsDemMax,
        gridN: terrain.N, normalStep: terrain.cellX, slopeSat: terrain.slopeSat,
        tris: terrain.tris
      };
      self.lastDraw.road = {
        penQuads: ost.roadPenQuads || 0, floatQuads: ost.roadFloatQuads || 0,
        maxPen: ost.roadMaxPen || 0, maxFloat: ost.roadMaxFloat || 0,
        tris: ores.road ? ores.road.tris : 0
      };
      self.lastDraw.bridge = bridge && bridge.stats ? bridge.stats : null;
      self.lastDraw.structures = structures ? structures.stats.counts : { dish: 0, feed: 0, towers: 0 };
      self.lastStructures = structures ? structures.stats : null;
      if (structures) self.lastDraw.structureTris = structures.mesh.tris;
      self.lastDraw.water = { buried: ost.waterBuried || 0, maxAbove: ost.waterMaxAbove || 0, tris: ores.water ? ores.water.tris : 0 };
      self.lastOsm = ores.stats;
      if (NS.Terrain3DInfo) NS.Terrain3DInfo.osm = self.lastOsm;
      self.lastFit = bridge && bridge.fit ? fitSummary(bridge.fit) : null;
      if (NS.Terrain3DInfo && self.lastFit) NS.Terrain3DInfo.fit = self.lastFit;
      // ---- V38 对外只读接口（供 facade_check / 独立门禁：判可见比必须看「最终绘制表面」而不是原生 DEM）
      if (NS.Terrain3DInfo) {
        NS.Terrain3DInfo.surfaceY = meshSurfaceY;
        NS.Terrain3DInfo.terrainGrid = TERRAIN_GRID;
        NS.Terrain3DInfo.carveStats = {
          padCount: pc.padCount, padVertices: pc.padVerts,
          conflictFootprints: pc.conflictFootprints || 0,
          maxCut: pc.maxCut || 0, maxFill: pc.maxFill || 0
        };
        try {
          var padOut = [];
          var sitesAll = ['huajiang', 'fast'];
          for (var ps = 0; ps < sitesAll.length; ps++) {
            var psite = sitesAll[ps], plist = buildingPads(psite);
            for (var q = 0; q < plist.length; q++) {
              var pq = plist[q];
              padOut.push({
                id: pq.bl && pq.bl.id !== undefined ? pq.bl.id : (psite + ':' + q),
                site: psite, x: pq.x, z: pq.z, w: pq.w, d: pq.dep,
                y: (pq.baseY !== undefined ? pq.baseY : pq.padY), padY: pq.padY, carved: pq.carvedVerts || 0,
                dbase: (pq.bl ? [pq.bl.width, pq.bl.depth] : null), dbh: (pq.bl ? pq.bl.height : null),
                kind: pq.stilt ? 'stilt' : (pq.carve ? 'pad' : 'none'),
                relief: Math.round(pq.spread * 100) / 100,
                clamped: (pq.raised || pq.clamped) ? 1 : 0,
                softClamp: pq.softClamp || 0,
                single: [pq.w, pq.dep], src: pq.sizeSrc || null
              });
            }
          }
          NS.Terrain3DInfo.pads = padOut;
        } catch (e) { NS.Terrain3DInfo.pads = NS.Terrain3DInfo.pads || []; }
      }
      self.cache[key].buildInfo = self.lastBuild;
      self.cache[key].buildingsInfo = self.lastBuildings;
      self.cache[key].structureInfo = self.lastStructures;
      self.cache[key].fitInfo = self.lastFit;
      self.cache[key].osmInfo = self.lastOsm;
      self.notes = [
        'DEM 30m 公开数据（Mapzen/SRTM），非测绘；桥面与建筑不在 DEM 内',
        '桥塔高度 285 m 为概念值（未公开）；桥面 y=1128 = 河面 503 + 公开口径 625 m',
        '水位数 505 m = 花江原点 DEM 503 + 2 m'
      ];
      return true;
    }).catch(function (err) {
      console.warn('[Terrain3D] build 失败（回退 Canvas2D）:', (err && err.message) || err);
      return false;
    });
  };

  // 相机 → eye（支持上层直接给 pose.eye / pose.look）
  function eyeOf(cam) {
    if (cam.pose && cam.pose.eye) return { x: cam.pose.eye.x, y: cam.pose.eye.y, z: cam.pose.eye.z };
    var yaw = cam.yaw || 0, pitch = cam.pitch || 0, d = cam.distance > 0 ? cam.distance : 3000;
    var cp = Math.cos(pitch), sp = Math.sin(pitch);
    return {
      x: cam.target.x + d * cp * Math.sin(yaw),
      y: cam.target.y + d * sp,
      z: cam.target.z + d * cp * Math.cos(yaw)
    };
  }

  Terrain3D.prototype.render = function (site, cam, width, height, time) {
    var gl = this.gl;
    if (!gl || !this.ready || this.contextLost) return false;
    var geo = this.geoFor(site);
    if (!geo || !cam || !cam.target) return false;

    var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var dpr = Math.min(1.5, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    var cssW = width > 1 ? width : (this.canvas.clientWidth || 1280);
    var cssH = height > 1 ? height : (this.canvas.clientHeight || 800);
    var w = Math.max(2, Math.round(cssW * dpr)), h = Math.max(2, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.dpr = dpr;

    var aspect = w / h;
    var fovY = ((cam.fov || 48) * Math.PI) / 180;
    var target = cam.target;
    var eye = eyeOf(cam);
    var dist = Math.max(1, Math.sqrt((eye.x - target.x) * (eye.x - target.x) + (eye.y - target.y) * (eye.y - target.y) + (eye.z - target.z) * (eye.z - target.z)));
    var near = (cam.near > 0.05) ? cam.near : clamp(dist * 0.012, 3.5, 24);
    var far = Math.max(30000, dist * 4 + 14000);
    var proj = perspective(fovY, aspect, near, far);
    var view = lookAt(eye, target, [0, 1, 0]);
    var vp = mul4(proj, view);

    var fwd = norm3([target.x - eye.x, target.y - eye.y, target.z - eye.z]);
    // 相机基：right = normalize(cross(forward, worldUp))，up = cross(right, forward)（与 v25 一致）
    var right = norm3([fwd[1] * 0 - fwd[2] * 1, fwd[2] * 0 - fwd[0] * 0, fwd[0] * 1 - fwd[1] * 0]);
    var upv = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
    var tanY = Math.tan(fovY / 2), tanX = tanY * aspect;
    var tone = this.tone || { terrainExposure: 1.0, terrainGain: 1.02, ambScale: 0.40, keyScale: 1.22, contrast: 0.16, sat: 1.04, fogMix: 0.30, solidExposure: 1.0, solidGain: 1.0, waterExposure: 0.95, skyExposure: 1.0 };
    var tick = (typeof time === 'number' && isFinite(time)) ? time : this.frames * 0.016;

    // V65 P1：场景先渲到离屏 FBO，最后统一后处理合成；资源不可用时退回直写屏。
    var postOn = !!(this.postOn && this.programs.post && this._ensurePost(w, h));
    if (postOn) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.post.fbo);
    }
    gl.viewport(0, 0, w, h);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.clearColor(0.075, 0.13, 0.18, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    var drawn = 0, calls = 0;

    // 0) 阳光阴影 pass（V40 S1）：正交光锥覆盖整个场景，只写深度
    var shadowOn = false;
    if (this.shadow && this.shadow.on && this.shadow.fbo && this.programs.shadow) {
      var sh2 = this.shadow;
      var terrB = geo.terrain;
      // V40 S1：阴影范围跟着相机走（越小越密），近景 1 m/texel、远景也不至于糊成一片
      var camObj = cam || this.lastCam || {};
      var camT = camObj.target || { x: 0, y: 900, z: 0 };
      var camD = isFinite(camObj.distance) ? camObj.distance : 2400;
      // V45 P2：rad 系数 2.4->1.35、上限 1600->900 —— 512² 下 texel = 2*rad/512，
      // camD=300 时 rad=405 -> texel 1.58 m（旧口径 rad=720 -> 2.81 m，实景 6.25 m 是 2400 档）。
      // V45(A3)：512² 阴影图要 texel ≤2.0 m ⇒ rad ≤512（2*512/512 = 2.0）。04-art 的 900 上限
      //   在 512² 下只能给到 3.52 m/texel；1024² 被 04-art 明确禁止，因此把半径收到 512。
      var rad = Math.min(512, Math.max(320, camD * 1.35));
      var cy = isFinite(camT.y) ? camT.y : 900;
      var ctr = { x: camT.x || 0, y: cy, z: camT.z || 0 };
      var leye = { x: ctr.x + SUN[0] * rad * 2.0, y: ctr.y + SUN[1] * rad * 2.0, z: ctr.z + SUN[2] * rad * 2.0 };
      var lview = lookAt(leye, ctr, [0, 1, 0]);
      var lproj = ortho(-rad, rad, -rad, rad, 1, rad * 4.4);
      sh2.vp = mul4(lproj, lview);
      sh2.texelW = (2 * rad) / sh2.size;
      sh2.depthRange = rad * 4.4 - 1.0;
      sh2.radius = rad;
      sh2.center = { x: ctr.x, y: ctr.y, z: ctr.z };
      gl.bindFramebuffer(gl.FRAMEBUFFER, sh2.fbo);
      gl.viewport(0, 0, sh2.size, sh2.size);
      gl.depthMask(true);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.disable(gl.BLEND);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this.programs.shadow);
      gl.uniformMatrix4fv(this.shadowUni.uLightVP, false, sh2.vp);
      // 只让“近景实体”投影：地形自身作 caster 会把 57 万三角重画一遍（软件渲染下代价翻倍），
      // 且山体自阴影在本项目的 30 m DEM 上本就不可靠；地形只作接收面。
      var casters = [geo.bridge, geo.buildings, geo.structures && geo.structures.mesh];
      if (this.actorMesh && this.actorMesh.count) casters.push(this.actorMesh);
      for (var ci = 0; ci < casters.length; ci++) {
        var cm = casters[ci];
        if (!cm || !cm.vao || !cm.count) continue;
        gl.bindVertexArray(cm.vao);
        if (cm.indexed !== false && cm.ibo) gl.drawElements(gl.TRIANGLES, cm.count, gl.UNSIGNED_INT, 0);
        else gl.drawArrays(gl.TRIANGLES, 0, cm.count);
        calls++;
      }
      gl.bindVertexArray(null);
      // V65：阴影 pass 结束后必须回到「当前主渲染目标」——开启后处理时是离屏 FBO，
      // 直接绑 null 会让后续几何画到屏幕上、FBO 里只剩 clear 色（曾导致整屏发暗）。
      gl.bindFramebuffer(gl.FRAMEBUFFER, postOn ? this.post.fbo : null);
      gl.viewport(0, 0, w, h);
      shadowOn = true;
    }
    // 材质 shader 共用的阴影 uniform 绑定
    var bindShadow = function (U) {
      if (!U || !U.uShadowOn) return;
      gl.uniform1f(U.uShadowOn, shadowOn ? 1 : 0);
      if (!shadowOn) return;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.shadow.tex);
      gl.uniform1i(U.uShadowMap, 0);
      gl.uniformMatrix4fv(U.uLightVP, false, this.shadow.vp);
      gl.uniform1f(U.uShadowTexel, 1 / this.shadow.size);
      gl.uniform1f(U.uShadowTexelW, this.shadow.texelW || 1);
      gl.uniform1f(U.uShadowDepthRange, this.shadow.depthRange || 1);
    }.bind(this);

    // V45 C3/C5：雾色（线性域）+ 统一 fogMix + tone k 一次性下发
    var bindTone = function (U, exposure) {
      if (!U) return;
      var k = (typeof tone.contrast === 'number') ? tone.contrast : 0.25;
      if (U.uFogLin) {
        var fl = fogLinFor(exposure, k);
        gl.uniform3f(U.uFogLin, fl[0], fl[1], fl[2]);
      }
      if (U.uFogMix) gl.uniform1f(U.uFogMix, (typeof tone.fogMix === 'number') ? tone.fogMix : 0.72);
      if (U.uToneContrast) gl.uniform1f(U.uToneContrast, k);
    };

    var bindContact = function (U) {
      if (!U || !U.uContactOn) return;
      var ht = geo.terrain && geo.terrain.heightTex;
      if (!ht) { gl.uniform1f(U.uContactOn, 0); return; }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, ht);
      gl.uniform1i(U.uHeightMap, 1);
      gl.uniform4f(U.uHeightMeta, geo.terrain.heightMeta[0], geo.terrain.heightMeta[1], geo.terrain.heightMeta[2], geo.terrain.heightMeta[3]);
      gl.uniform1f(U.uContactOn, this.showContact === false ? 0 : 1);
    }.bind(this);

    // 1) 天空：全屏三角形（无深度写入，渐变随视角高度角变化）
    if (this.programs.sky) {
      var S = this.uniforms.sky;
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.useProgram(this.programs.sky);
      gl.bindVertexArray(this.skyVao);
      gl.uniform3f(S.uFwd, fwd[0], fwd[1], fwd[2]);
      gl.uniform3f(S.uRight, right[0], right[1], right[2]);
      gl.uniform3f(S.uUp, upv[0], upv[1], upv[2]);
      gl.uniform3f(S.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(S.uSkyTop, SKY_TOP[0], SKY_TOP[1], SKY_TOP[2]);
      gl.uniform3f(S.uSkyHorizon, SKY_HORIZON[0], SKY_HORIZON[1], SKY_HORIZON[2]);
      gl.uniform2f(S.uTanHalf, tanX, tanY);
      gl.uniform1f(S.uExposure, tone.skyExposure);
      // V44：TEXTURE3 给云层；如果还没解出来/被关掉，下发 0，shader 完全跳过采样。
      var cloudOn = this._bindCloud(3) ? 1 : 0;
      gl.uniform1i(S.uCloud, 3);
      gl.uniform1f(S.uCloudOn, cloudOn);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      calls++;
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
    }

    // 2) 地形：深度测试 + 背面剔除（索引自上方看为逆时针）
    var T = this.uniforms.terrain;
    var terr = geo.terrain;
    if (this.showTerrain !== false) {
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.useProgram(this.programs.terrain);
    gl.bindVertexArray(terr.vao);
    gl.uniformMatrix4fv(T.uViewProj, false, vp);
    gl.uniform3f(T.uEye, eye.x, eye.y, eye.z);
    gl.uniform3f(T.uSun, SUN[0], SUN[1], SUN[2]);
    gl.uniform3f(T.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
    gl.uniform2f(T.uFogRange, FOG_NEAR, FOG_FAR);
    gl.uniform1f(T.uExposure, tone.terrainExposure);
    gl.uniform1f(T.uGain, tone.terrainGain);
    gl.uniform1f(T.uAmbScale, tone.ambScale);
    gl.uniform1f(T.uKeyScale, tone.keyScale);
    gl.uniform1f(T.uContrast, tone.contrast);
    gl.uniform1f(T.uSat, tone.sat);
    gl.uniform1f(T.uFogMix, tone.fogMix);
    bindTone(T, tone.terrainExposure);
    gl.uniform1f(T.uDetailOn, this.detailOn === false ? 0.0 : 1.0);
    gl.uniform1f(T.uDetailScale, 7.0);
    gl.uniform1f(T.uSunShadowOn, this.sunShadowOn === false ? 0.0 : 1.0);
    bindShadow(T);
    // V43 S2：正射影像绑到 TEXTURE2（0=阴影图，1=高度图，2=影像，互不抢占）。
    // 顺序必须在 bindShadow 之后：bindShadow 会 activeTexture(0)，若先绑影像再绑定阴影，
    // 影像会被留在 TEXTURE0 的位置上但 sampler 已指向 2 → 采到空纹理（黑）。
    var orthoOk = this._bindOrtho(site);
    var orthoOnVal = (this.orthoOn !== false && orthoOk) ? 1 : 0;
    gl.uniform1i(T.uOrtho, 2);
    gl.uniform4f(T.uOrthoRect, this.orthoRect ? this.orthoRect[0] : 0, this.orthoRect ? this.orthoRect[1] : 0,
      this.orthoRect ? this.orthoRect[2] : 1, this.orthoRect ? this.orthoRect[3] : 1);
    gl.uniform1f(T.uOrthoOn, orthoOnVal);
    gl.uniform1f(T.uOrthoMix, (typeof this.orthoMix === 'number') ? this.orthoMix : 1.0);
    // 把本帧真实的开关状态镜像进 lastBuild，供自验读取（不是复刻常量，是 draw 前实际下发值）
    if (this.lastBuild && this.lastBuild.site === site) {
      this.lastBuild.orthoReady = !!orthoOk;
      this.lastBuild.uOrthoOn = orthoOnVal;
      this.lastBuild.orthoOn = (this.orthoOn !== false);
      this.lastBuild.orthoMix = (typeof this.orthoMix === 'number') ? this.orthoMix : 1.0;
      this.lastDraw = this.lastDraw || {};
      this.lastDraw.ortho = { ready: !!orthoOk, uOrthoOn: orthoOnVal, mix: this.lastBuild.orthoMix,
        tiles: (this._ortho[site] && this._ortho[site].tiles) || 0 };
    }
    gl.drawElements(gl.TRIANGLES, terr.count, gl.UNSIGNED_INT, 0);
    drawn += terr.tris; calls++;
    gl.bindVertexArray(null);
    gl.disable(gl.CULL_FACE);
    }

    // 3) 水面：与地形同深度缓冲；polygonOffset 防岸线 z-fighting；不写深度（半透明）
    this.waterReady = false;
    if (geo.water && this.programs.water && this.showWater !== false) {
      var W = this.uniforms.water;
      gl.useProgram(this.programs.water);
      gl.bindVertexArray(geo.water.vao);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(-1, -1);
      gl.uniformMatrix4fv(W.uViewProj, false, vp);
      gl.uniform3f(W.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(W.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(W.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform3f(W.uSkyColor, SKY_HORIZON[0], SKY_HORIZON[1], SKY_HORIZON[2]);
      gl.uniform3f(W.uSkyTop, SKY_TOP[0], SKY_TOP[1], SKY_TOP[2]);
      var wht = geo.terrain && geo.terrain.heightTex;
      if (wht && this.waterDetailOn !== false) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, wht);
        gl.uniform1i(W.uHeightMap, 1);
        gl.uniform4f(W.uHeightMeta, geo.terrain.heightMeta[0], geo.terrain.heightMeta[1], geo.terrain.heightMeta[2], geo.terrain.heightMeta[3]);
        gl.uniform1f(W.uWaterDepthOn, 1);
      } else {
        gl.uniform1f(W.uWaterDepthOn, 0);
      }
      gl.uniform2f(W.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(W.uTime, tick);
      gl.uniform1f(W.uExposure, tone.waterExposure);
      bindTone(W, tone.waterExposure);
      gl.drawElements(gl.TRIANGLES, geo.water.count, gl.UNSIGNED_INT, 0);
      drawn += geo.water.tris; calls++;
      this.waterReady = true;
      gl.bindVertexArray(null);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
    }

    // 3.5) OSM 水系 → OSM 道路：地形之后、桥之前（桥压住路），同深度缓冲、不做 painter
    var osmDrawn = 0, osmOk = { roadWays: 0, roadTris: 0, waterWays: 0, waterTris: 0, maxAboveTerrain: 0, maxBelowTerrain: 0, skippedNoDem: 0, decimated: 0, corridorVerts: 0 };
    if (this.showOsm !== false && this.programs.osm && this.uniforms.osm && (geo.osmWater || geo.osmRoad)) {
      var O = this.uniforms.osm;
      gl.useProgram(this.programs.osm);
      gl.uniformMatrix4fv(O.uViewProj, false, vp);
      gl.uniform3f(O.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(O.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(O.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform2f(O.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(O.uExposure, tone.solidExposure);
      gl.uniform1f(O.uGain, tone.solidGain);
      bindTone(O, tone.solidExposure);
      bindShadow(O);
      if (geo.osmWater) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        gl.bindVertexArray(geo.osmWater.vao);
        gl.drawArrays(gl.TRIANGLES, 0, geo.osmWater.count);
        osmDrawn += geo.osmWater.tris; calls++;
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.bindVertexArray(null);
      }
      if (geo.osmRoad) {
        gl.bindVertexArray(geo.osmRoad.vao);
        gl.drawArrays(gl.TRIANGLES, 0, geo.osmRoad.count);
        osmDrawn += geo.osmRoad.tris; calls++;
        gl.bindVertexArray(null);
      }
      if (geo.ostats) {
        osmOk.roadWays = geo.ostats.roadWays; osmOk.roadTris = geo.ostats.roadTris;
        osmOk.waterWays = geo.ostats.waterWays; osmOk.waterTris = geo.ostats.waterTris;
        osmOk.maxAboveTerrain = geo.ostats.maxAboveTerrain; osmOk.maxBelowTerrain = geo.ostats.maxBelowTerrain;
        osmOk.skippedNoDem = geo.ostats.skippedNoDem; osmOk.decimated = geo.ostats.decimated;
        osmOk.corridorVerts = geo.ostats.corridorVerts;
      }
    }
    if (geo.osmRoad) drawn += geo.osmRoad.tris;
    if (geo.osmWater) drawn += geo.osmWater.tris;

    // 4) 桥：不透明，走同一深度缓冲（桥面遮挡其后方山体）
    if (geo.bridge && this.programs.solid && this.showBridge !== false) {
      var B = this.uniforms.solid;
      if (this.bridgeNoDepth) gl.disable(gl.DEPTH_TEST);
      gl.useProgram(this.programs.solid);
      gl.bindVertexArray(geo.bridge.vao);
      gl.uniformMatrix4fv(B.uViewProj, false, vp);
      gl.uniform3f(B.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(B.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(B.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform2f(B.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(B.uExposure, tone.solidExposure);
      gl.uniform1f(B.uGain, tone.solidGain);
      bindTone(B, tone.solidExposure);
      bindShadow(B);
      bindContact(B);
      gl.uniform1f(this.uniforms.solid.uFacadeOn, 0.0);
      gl.uniform1f(B.uMatMode, this.matDetailOn === false ? 0.0 : 2.0);
      this._dbgBridge = { mode: this.matDetailOn === false ? 0 : 2, mat: this.matDetailOn, loc: !!B.uMatMode };
      gl.drawArrays(gl.TRIANGLES, 0, geo.bridge.count);
      drawn += geo.bridge.tris; calls++;
      gl.bindVertexArray(null);
      if (this.bridgeNoDepth) gl.enable(gl.DEPTH_TEST);
    }

    // 5) 建筑 / 节点：同一深度缓冲、不透明，按 site 一次性 drawArrays
    if (geo.buildings && this.programs.solid && this.showBuildings !== false) {
      var BL = this.uniforms.solid;
      gl.useProgram(this.programs.solid);
      gl.bindVertexArray(geo.buildings.vao);
      gl.uniformMatrix4fv(BL.uViewProj, false, vp);
      gl.uniform3f(BL.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(BL.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(BL.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform2f(BL.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(BL.uExposure, tone.solidExposure);
      gl.uniform1f(BL.uGain, tone.solidGain);
      bindTone(BL, tone.solidExposure);
      bindShadow(BL);
      bindContact(BL);
      gl.uniform1f(BL.uFacadeOn, this.facadeOn === false ? 0.0 : 1.0);
      gl.uniform1f(BL.uMatMode, (this.facadeOn === false || this.matDetailOn === false) ? 0.0 : 1.0);
      this._dbgBuild = { mode: (this.facadeOn === false || this.matDetailOn === false) ? 0 : 1, facade: this.facadeOn, mat: this.matDetailOn, loc: !!BL.uMatMode };
      gl.drawArrays(gl.TRIANGLES, 0, geo.buildings.count);
      drawn += geo.buildings.tris; calls++;
      gl.bindVertexArray(null);
    }

    // 6) V42 S2：植被（低多边形树），与建筑同一 solid program / 同一深度缓冲
    if (geo.vegetation && this.programs.solid && this.showVegetation !== false) {
      var VG = this.uniforms.solid;
      gl.useProgram(this.programs.solid);
      gl.bindVertexArray(geo.vegetation.vao);
      gl.uniformMatrix4fv(VG.uViewProj, false, vp);
      gl.uniform3f(VG.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(VG.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(VG.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform2f(VG.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(VG.uExposure, tone.solidExposure);
      gl.uniform1f(VG.uGain, tone.solidGain);
      bindTone(VG, tone.solidExposure);
      bindShadow(VG);
      bindContact(VG);
      gl.uniform1f(this.uniforms.solid.uFacadeOn, 0.0);
      gl.uniform1f(VG.uMatMode, 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, geo.vegetation.count);
      drawn += geo.vegetation.tris; calls++;
      gl.bindVertexArray(null);
    }

    // 6b) V70：动态 Actor（过桥车辆 / 行人 / 灯杆），同一 solid program 与深度缓冲
    if (this.actorMesh && this.actorMesh.count && this.programs.solid) {
      var AC = this.uniforms.solid, am = this.actorMesh;
      gl.useProgram(this.programs.solid);
      gl.bindVertexArray(am.vao);
      gl.uniformMatrix4fv(AC.uViewProj, false, vp);
      gl.uniform3f(AC.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(AC.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(AC.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform2f(AC.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(AC.uExposure, tone.solidExposure);
      gl.uniform1f(AC.uGain, tone.solidGain);
      bindTone(AC, tone.solidExposure);
      bindShadow(AC);
      bindContact(AC);
      gl.uniform1f(AC.uFacadeOn, 0.0);
      if (AC.uMatMode) gl.uniform1f(AC.uMatMode, 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, am.count);
      drawn += am.count / 3; calls++;
      gl.bindVertexArray(null);
    }

    // 7) V39 R3：FAST 天眼实体（反射面 / 馈源舱 / 6 塔 / 台地环），仅 fast 站点有 geo.structures
    //    V61：相机到天眼中心 >1.5 km 时切低模（面板 46×48 → 20×44），近景自动回全分辨率。
    var SGM = geo.structures;
    if (SGM && SGM.mesh && this.programs.solid && this.showStructures !== false) {
      var _dishC = SGM.mesh.dish && SGM.mesh.dish.c;
      var _d2d = 1e9;
      if (_dishC) { var _dx = _dishC[0] - eye.x, _dy = _dishC[1] - eye.y, _dz = _dishC[2] - eye.z; _d2d = Math.sqrt(_dx*_dx + _dy*_dy + _dz*_dz); }
      var _useLow = this.dishLod !== false && SGM.low && SGM.low.mesh && _d2d > (SGM.lodThreshold || 1500);
      var _sm = _useLow ? SGM.low.mesh : SGM.mesh;
      this.lastDraw.dishLod = _useLow ? 'low' : 'high';
      this.lastDraw.dishDist = Math.round(_d2d);
      var ST = this.uniforms.solid;
      gl.useProgram(this.programs.solid);
      gl.bindVertexArray(_sm.vao);
      gl.uniformMatrix4fv(ST.uViewProj, false, vp);
      gl.uniform3f(ST.uEye, eye.x, eye.y, eye.z);
      gl.uniform3f(ST.uSun, SUN[0], SUN[1], SUN[2]);
      gl.uniform3f(ST.uFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
      gl.uniform2f(ST.uFogRange, FOG_NEAR, FOG_FAR);
      gl.uniform1f(ST.uExposure, tone.solidExposure);
      gl.uniform1f(ST.uGain, tone.solidGain);
      bindTone(ST, tone.solidExposure);
      bindShadow(ST);
      bindContact(ST);
      gl.uniform1f(this.uniforms.solid.uFacadeOn, 0.0);
      gl.uniform1f(ST.uMatMode, this.matDetailOn === false ? 0.0 : 3.0);
      var _dm = _sm.dish;
      if (_dm) {
        gl.uniform3f(ST.uDishC, _dm.c[0], _dm.c[1], _dm.c[2]);
        gl.uniform1f(ST.uDishR, _dm.r);
        gl.uniform2f(ST.uDishParams, _dm.rings, _dm.radials);
      } else {
        gl.uniform3f(ST.uDishC, 0, 0, 0);
        gl.uniform1f(ST.uDishR, 1);
        gl.uniform2f(ST.uDishParams, 1, 1);
      }
      gl.drawArrays(gl.TRIANGLES, 0, _sm.count);
      drawn += _sm.tris; calls++;
      gl.bindVertexArray(null);
    }

    // V65 P1：后处理合成（1 drawCall）。关掉深度与混合，采样离屏颜色做锐化/调色/暗角/颗粒。
    var bloomOn = false;
    if (postOn && this.bloomOn !== false && this.post.bloom && this.programs.bright && this.programs.blur) {
      // V66 P2：①阈值提取 ②横向模糊 ③纵向模糊，全部在 1/4 分辨率上做。
      try {
        var BQ = this.post.bloom, BU = this.uniforms.bright, BL = this.uniforms.blur, BT = this.postTune;
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, BQ.fboA);
        gl.viewport(0, 0, this.post.bloomW, this.post.bloomH);
        gl.useProgram(this.programs.bright);
        gl.bindVertexArray(this.post.vaoBright);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.post.tex);
        gl.uniform1i(BU.uColor, 0);
        gl.uniform1f(BU.uThreshold, BT.bloomThreshold);
        gl.drawArrays(gl.TRIANGLES, 0, 3); calls++;
        gl.bindFramebuffer(gl.FRAMEBUFFER, BQ.fboB);
        gl.useProgram(this.programs.blur);
        gl.bindVertexArray(this.post.vaoBlur);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, BQ.texA);
        gl.uniform1i(BL.uSrc, 0);
        gl.uniform2f(BL.uDir, 1 / this.post.bloomW, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3); calls++;
        gl.bindFramebuffer(gl.FRAMEBUFFER, BQ.fboA);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, BQ.texB);
        gl.uniform1i(BL.uSrc, 0);
        gl.uniform2f(BL.uDir, 0, 1 / this.post.bloomH);
        gl.drawArrays(gl.TRIANGLES, 0, 3); calls++;
        gl.bindVertexArray(null);
        bloomOn = true;
      } catch (e) {
        console.warn('[Terrain3D] bloom 失败:', (e && e.message) || e);
        this.bloomOn = false;
        bloomOn = false;
      }
    }
    // V68：SSAO pass（必须在合成之前；深度已写入 post.depth）
    var aoOn = false;
    if (postOn && this.ssaoOn !== false && this.post.ao && this.post.ao.ok && this.programs.ao && this.post.aoVao) {
      try {
        var AQ = this.post.ao, AU = this.uniforms.ao;
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, AQ.fbo);
        gl.viewport(0, 0, AQ.w, AQ.h);
        gl.useProgram(this.programs.ao);
        gl.bindVertexArray(this.post.aoVao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.post.depth);
        gl.uniform1i(AU.uDepth, 0);
        gl.uniform2f(AU.uInvRes, 1 / AQ.w, 1 / AQ.h);
        gl.uniform1f(AU.uNear, near);
        gl.uniform1f(AU.uFar, far);
        gl.uniform1f(AU.uTanY, tanY);
        gl.uniform1f(AU.uAspect, aspect);
        gl.uniform1f(AU.uRadius, this.postTune.aoRadius || 16);
        gl.drawArrays(gl.TRIANGLES, 0, 3); calls++;
        gl.bindVertexArray(null);
        aoOn = true;
      } catch (e) {
        console.warn('[Terrain3D] SSAO 失败:', (e && e.message) || e);
        this.ssaoOn = false;
      }
    }
    if (postOn) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      var PS = this.uniforms.post, PT = this.postTune;
      gl.useProgram(this.programs.post);
      gl.bindVertexArray(this.post.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.post.tex);
      gl.uniform1i(PS.uColor, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, bloomOn ? this.post.bloom.texA : this.post.tex);
      gl.uniform1i(PS.uBloom, 1);
      gl.uniform1f(PS.uBloomAmt, bloomOn ? PT.bloomAmt : 0);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, aoOn ? this.post.ao.tex : this.post.tex);
      gl.uniform1i(PS.uAO, 2);
      gl.uniform1f(PS.uAOAmt, aoOn ? PT.aoAmt : 0);
      gl.uniform2f(PS.uInvRes, 1 / w, 1 / h);
      gl.uniform1f(PS.uTime, (typeof time === 'number' ? time : this.frames) * 0.016 % 100);
      gl.uniform1f(PS.uSharpen, PT.sharpen);
      gl.uniform1f(PS.uVignette, PT.vignette);
      gl.uniform1f(PS.uGrain, PT.grain);
      gl.uniform1f(PS.uCA, PT.ca);
      gl.uniform1f(PS.uContrast, PT.contrast);
      gl.uniform1f(PS.uSat, PT.sat);
      gl.uniform3f(PS.uLift, PT.lift[0], PT.lift[1], PT.lift[2]);
      gl.uniform3f(PS.uGain, PT.gain[0], PT.gain[1], PT.gain[2]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      calls++;
      gl.bindVertexArray(null);
      gl.depthMask(true);
      gl.enable(gl.DEPTH_TEST);
    }
    gl.flush();
    if (this.debug) this._glError('render');
    this.frames++;
    this.tris = drawn;
    this.drawCalls = calls;
    this.lastDraw = {
      tris: drawn, frames: this.frames, drawCalls: calls, ok: true,
      ms: Math.round((((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0) * 100) / 100,
      site: site, quality: geo.quality, eye: { x: eye.x, y: eye.y, z: eye.z }, near: near, far: far,
      osm: osmOk, osmTris: osmDrawn,
      shadow: { on: !!(this.shadow && this.shadow.on), used: shadowOn, size: this.shadow ? this.shadow.size : 0 },
      post: { on: postOn, w: w, h: h, bloom: bloomOn, ssao: aoOn }
    };
    return true;
  };

  // 调试/自测：读 GL 错误 + 渲染器字符串
  Terrain3D.prototype.diagnostics = function () {
    var gl = this.gl, out = { version: VERSION, ready: this.ready, contextLost: this.contextLost };
    if (!gl) return out;
    out.glError = gl.getError();
    out.renderer = gl.getParameter(gl.RENDERER);
    out.vendor = gl.getParameter(gl.VENDOR);
    out.glVersion = gl.getParameter(gl.VERSION);
    var dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      out.unmaskedRenderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      out.unmaskedVendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL);
    }
    out.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    out.antialias = gl.getContextAttributes() ? gl.getContextAttributes().antialias : null;
    return out;
  };

  Terrain3D.prototype.dispose = function () {
    var gl = this.gl;
    if (!gl) return;
    for (var key in this.cache) {
      if (!Object.prototype.hasOwnProperty.call(this.cache, key)) continue;
      var e = this.cache[key];
      deleteMesh(gl, e.terrain); deleteMesh(gl, e.water); deleteMesh(gl, e.bridge); deleteMesh(gl, e.buildings);
      deleteMesh(gl, e.osmRoad); deleteMesh(gl, e.osmWater);
    }
    this.cache = {}; this.geo = {};
    for (var p in this.programs) {
      if (this.programs[p]) gl.deleteProgram(this.programs[p]);
    }
    this.programs = {};
    if (this.skyVbo) gl.deleteBuffer(this.skyVbo);
    if (this.skyVao) gl.deleteVertexArray(this.skyVao);
    this.ready = false;
  };

  NS.Terrain3D = Terrain3D;
  NS.Terrain3DV36 = Terrain3D;
  NS.Terrain3DInfo = {
    version: VERSION, waterLevel: WATER_LEVEL, fog: [FOG_NEAR, FOG_FAR], sun: SUN,
    buildingSink: BUILD_SINK, osmRaise: { road: OSM_ROAD_RAISE, water: OSM_WATER_RAISE },
    osmBudget: OSM_BUDGET, roadWidth: ROAD_WIDTH, waterWidth: WATER_WIDTH
  };
})(window.SpatialApp = window.SpatialApp || {});
