/* V35 / A02 — 站点地理锚点【唯一真源】(single source of truth)。
 *
 * 规则（W0 止血，硬约束）：
 *   1. 本文件是站点经纬度的唯一真源（single source of truth）。
 *   2. 以下消费者必须从 `window.SpatialApp.GeoAnchors` 派生（运行期读取或声明 derived_from），
 *      不得再写独立数值副本：assets/data/core_geography.geojson、config/terrain_sources_v24.json、
 *      assets/js/geo/geo-provider.js、assets/js/geo/live-open-elevation.js。
 *   3. 已知遗留发散副本：assets/data/database.bundle.js（及上游 database/seed_data.json）。
 *      该副本由 Python 导出管线生成、运行期无地理消费者，本轮不重建，登记为 WARN 并移交 W1；
 *      详见 docs/CRS.md §7 与 analysis/tools/geo_truth_check.mjs 的 warn 输出。
 *   4. 一致性由 `analysis/tools/geo_truth_check.mjs` 复算校验，容差 1.0 m（VA-02）。
 *
 * 语义：经纬度为公开发布的 WGS84 地理点（经纬度坐标），
 *       NOT an OSM route / NOT a surveyed control point / NOT a DEM。
 *       它不是测绘控制点，不构成导航、工程或执法依据。
 */
window.SpatialApp = window.SpatialApp || {};

window.SpatialApp.GeoAnchors = {
  fast: {
    name: '中国天眼',
    code: '天眼',
    lon: 106.8566259,
    lat: 25.6528077,
    // 公开发布坐标（FAST 台址 / 500 米口径球面射电望远镜）
    source: 'https://www.google.com/maps/place/500%E7%B1%B3%E5%8F%A3%E5%BE%84%E7%90%83%E9%9D%A2%E5%B0%84%E7%94%B5%E6%9C%9B%E8%BF%9C%E5%9C%B0/'
  },
  huajiang: {
    name: '花江峡谷大桥',
    code: '花江',
    lon: 105.588056,
    lat: 25.704722,
    // 公开地理参考中心点（近似），非主桥中线测绘成果
    source: 'https://bridgemeister.com/bridge.php?bid=9593'
  }
};

/* V36 / P1 — 场景坐标框架（Scene Frame）声明。
 * 场景坐标单位=米，y=海拔米（EGM96 近似）；x 沿"桥轴/东向"，z 垂直桥轴/南向。
 * 花江：桥轴方位角 46.58°（顺时针自北），由 OSM way 1352795418 桥面几何两端点反算；
 *       FAST：0°（正北为 z 负方向）。
 * DEM 公共高程来自 Mapzen Terrarium（SRTM 1″ + GMTED2010，AWS Open Data），
 * 花江网格原点 (25.7048788, 105.5878845) 距本锚点 46.1 m（东 27.0 m / 北 37.4 m），
 * 采样时按 dem_anchor_offset_m 平移；该偏移是公开数据配准差，不是测量成果。 */
window.SpatialApp.GeoAnchorsSceneFrame = {
  version: '36.0.0',
  units: 'm',
  vertical: {axis: 'y', datum: 'EGM96_GEOID_APPROX', note: '公开 DEM 大地水准面近似；本地基准偏移未控制，禁止当测绘高程使用'},
  sites: {
    fast: {azimuth_deg: 0.0, dem_file: 'assets/data/dem_fast_v36.js', dem_n: 513, step_m: [17.226, 19.109], dem_anchor_offset_m: [0, 0]},
    huajiang: {azimuth_deg: 46.58, dem_file: 'assets/data/dem_huajiang_v36.js', dem_n: 641, step_m: [8.609, 9.555], dem_anchor_offset_m: [27.0, 37.4],
      note: '桥轴方位由 OSM 桥面 way 两端点反算；桥面/塔高为公开参数+概念几何，非测绘成果'}
  }
};

/* 坐标系统与精度声明（A03 / VA-03 的机器可读部分；人读版本见 docs/CRS.md）。
 * 注意：这是“声明”，不是“测量成果”。未探测的精度一律显式 MISSING，禁止填数字充数。 */
window.SpatialApp.GeoAnchorsMeta = {
  version: '35.0.0',
  role: 'single_source_of_truth',
  consumers: [
    'assets/data/core_geography.geojson',
    'config/terrain_sources_v24.json',
    'assets/js/geo/geo-provider.js',
    'assets/js/geo/live-open-elevation.js'
  ],
  horizontal: {
    crs: 'EPSG:4326',
    datum: 'WGS84',
    axis_order: 'lon, lat',
    units: 'degree',
    representation_precision_m: 0.01,
    representation_note: '7 位小数在该纬度约合 0.01 m（10^-7 deg × 111320 × cos(25.65°) ≈ 0.0100 m）；这是数值表示精度，不是位置精度。'
  },
  positional_accuracy: {
    fast: {accuracy_m: null, status: 'UNPUBLISHED', basis: '公开发布坐标，未附测量精度；不得按测绘成果使用'},
    huajiang: {accuracy_m: null, status: 'UNPUBLISHED', basis: '公开地理参考中心点（近似），非主桥中线测绘成果'}
  },
  tolerance_m: 1.0,
  tolerance_note: 'VA-02 一致性判据：派生副本与真源之间平面距离 ≤ 1.0 m。',
  data_asof: '2026-08-22',
  data_asof_note: '与 database.bundle.js 的 metadata.generated_at 一致的数据截止日；锚点本身来自更早的公开来源，未做实地复核。'
};
