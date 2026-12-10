/* V35 · 首屏数据真值条（F01 / F02 / A09 / D15 / VA-23 / VA-35）
 * 职责（只做四件事，不改场景、不改数据）：
 *  1. 折叠/展开 + aria-expanded 同步，记住偏好（本地存储失败也不报错）。
 *  2. 首屏五问（哪 / 多高 / 什么精度 / 什么来源 / 什么时候）按当前站点如实填充：
 *     数值取自 NS.DB（metrics / sites / sources / metadata）与 NS.TerrainStatus.meta，
 *     缺失时保留 HTML 里的静态真值文案，绝不把 MISSING 写成「有数据」。
 *  3. 数据状态角标：SIMULATED / DERIVED / MISSING / CONCEPTUAL 随站点与 DEM 状态变化。
 *  4. 把 geo 脚本动态生成的 #terrainTruth（真实高程状态）搬进本卡片内嵌槽位，
 *     使 F02「被 display:none!important 关掉的真值条」恢复常驻；若 geo 脚本缺失则给出兜底文案。
 */
(function (NS) {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var STORE_KEY = 'v35.truthBar.collapsed';

  var db = function () { return NS.DB || {}; };
  var metaValue = function (key) {
    var m = db().metadata;
    return m && m[key] && typeof m[key].value === 'string' ? m[key].value : null;
  };
  var siteRow = function (id) {
    var t = db().sites;
    return t && t[id] ? t[id] : null;
  };
  var sourceRow = function (id) {
    var t = db().sources;
    return t && t[id] ? t[id] : null;
  };
  var metricRow = function (siteId, label) {
    var arr = (db().raw && db().raw.metrics) || [];
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].site_id === siteId && arr[i].label === label) return arr[i];
    }
    return null;
  };
  var terrainMeta = function () { return NS.TerrainStatus && NS.TerrainStatus.meta ? NS.TerrainStatus.meta : null; };
  var releaseLabel = function () {
    /* V38：徽章条只显示版本标签；完整版本号进 title（首屏字符预算） */
    var r = window.SPATIAL_RELEASE;
    var full = r && r.version ? (r.label || 'V35') + ' · ' + r.version : 'V35 · 35.0.0';
    var el = document.getElementById('v35FactRelease');
    if (el) el.title = full;
    return r && r.label ? r.label : 'V35';
  };

  var haversineKm = function (a, b) {
    if (!a || !b || a.lon == null || b.lon == null || a.lat == null || b.lat == null) return null;
    var R = 6371, rad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
  };

  /* 几何来源 → 角标（不得把概念几何写成 VERIFIED） */
  var geometryBadge = function (siteId) {
    var s = siteRow(siteId), q = s ? s.geometry_quality : null;
    /* V38：状态只留一个文字标签，码值进 title，不再「英文码 + 中文」双编码 */
    if (q === 'derived') return { cls: 'is-derived', text: '区域推算', short: '区域推算' };
    if (q === 'official_coordinate') return { cls: 'is-simulated', text: '概念几何', short: '概念几何' };
    if (q === 'public_map_anchor') return { cls: 'is-simulated', text: '概念几何', short: '概念几何' };
    if (siteId === 'overview') return { cls: 'is-derived', text: '区域推算', short: '区域推算' };
    return { cls: 'is-simulated', text: '概念几何', short: '概念几何' };
  };

  /* 地形真值（网格 / 误差 / DEM 状态）——这是 VA-23 要求「披露可见」的核心 */
  var isTrue3d = function () {
    return !!(document.body && document.body.classList && document.body.classList.contains('v36-true3d'));
  };
  /* V36 真视层已接入公开 DEM 的两个站点；overview 不适用 */
  var V36_SITES = { huajiang: true, fast: true };

  var terrainLine = function (siteId, m) {
    /* V38：正文只留两三个数字（首屏预算），完整口径进 title */
    if (!m) return null;
    var grids = m.grids || {}, acc = m.accuracy_m || {};
    var pick = function (key) {
      var g = grids[key], a = acc[key], seg = [];
      if (g && g.spacing_m != null) seg.push(g.spacing_m + ' m 网格');
      if (a && a.value_m != null) seg.push('±' + a.value_m + ' m');
      return seg.join(' · ');
    };
    var one = siteId === 'overview' ? (pick('huajiang') || pick('fast')) : pick(siteId);
    /* V50b：3D 真视开启时，精度必须报"3D 场景网格"而不是 2D 模拟网格，
       否则同屏出现 8.6 m（HUD）/ 100 m（真值条）两套数字，自相矛盾。 */
    if (isTrue3d() && V36_SITES[siteId]) {
      var TV = window.SpatialApp && window.SpatialApp.TerrainV36;
      var step3 = 0;
      try { var mm = TV && TV.meta ? TV.meta(siteId) : null; step3 = (mm && mm.grid && mm.grid.step_m_ew) || 0; } catch (e) { step3 = 0; }
      if (step3 > 0) return '3D 场景网格 ' + (step3 < 10 ? step3.toFixed(1) : step3.toFixed(0)) + ' m · 源 30 m DEM';
    }
    /* 首屏预算：正文只留网格与误差；DEM 状态由 #v35BadgeDem 承担，完整口径进 title */
    return one || null;
  };

  var FACTS = {
    huajiang: {
      site: '花江峡谷大桥',
      place: '贵州 · 关岭—贞丰',
      placeNote: '北盘江峡谷 · 六安高速',
      heightLabel: '桥面距水面',
      heightFallback: '625 m',
      heightNoteFallback: '公开口径，非本场景实测',
      geometryText: '公开资料＋概念采样',
      precisionLevel: '概念级',
      precisionKind: '非 BIM、非测绘',
      precisionFallback: '网格 100 m，误差 ±50–150 m'
    },
    fast: {
      site: '中国天眼（FAST）',
      place: '贵州 · 平塘',
      placeNote: '大窝凼洼地 · 30 km 宁静区',
      heightLabel: '反射面口径',
      heightFallback: '500 m',
      heightNoteFallback: 'FAST 名义口径（公开值），洼地无实测',
      geometryText: '官方坐标＋概念采样',
      precisionLevel: '概念级',
      precisionKind: '非 BIM、非测绘',
      precisionFallback: '网格 211 m，误差 ±105 m'
    },
    overview: {
      site: '双区域总览',
      place: '贵州 · 关岭—贞丰 ↔ 平塘',
      placeNote: '压缩示意，非真实比例',
      heightLabel: '桥面距水面 / 反射面口径',
      heightFallback: '625 m / 500 m',
      heightNoteFallback: '两站点公开口径并列，非实测',
      geometryText: '公开资料＋区域推算',
      precisionLevel: '示意级',
      precisionKind: '非 BIM、非测绘',
      precisionFallback: '方位偏移约 +30.1°，垂直夸张 3.0×，不可量测'
    }
  };

  var setText = function (id, text) {
    var el = $(id);
    if (el && text != null) el.textContent = text;
  };

  var render = function (siteId) {
    var f = FACTS[siteId] || FACTS.huajiang;
    var m = terrainMeta();
    var row = siteRow(siteId);
    var bar = $('dataTruthBar');
    if (bar) bar.setAttribute('aria-label', '数据真值条：' + f.site + ' · 在哪、多高、什么精度、什么来源、什么时候');

    setText('v35TruthSite', f.site);
    setText('v35FactPlace', f.place);

    /* 位置补充：锚点坐标（仅公开锚点站点才有） */
    var coords = row && row.lon != null && row.lat != null
      ? '锚点 ' + Number(row.lon).toFixed(5) + '°E, ' + Number(row.lat).toFixed(5) + '°N（' +
        (row.geometry_quality === 'official_coordinate' ? '官方坐标' : '公开地图锚点') + '）'
      : '';
    /* V38：坐标与跨站距离压进 title，正文只留站点标识（首屏字数预算） */
    var note = [f.placeNote];
    if (siteId === 'overview') {
      var km = haversineKm(siteRow('huajiang'), siteRow('fast'));
      if (km) note.push(km + ' km 示意');
    }
    var placeNoteEl = $('v35FactPlaceNote');
    if (placeNoteEl) {
      placeNoteEl.textContent = note.filter(Boolean).join(' · ');
      placeNoteEl.title = [coords, siteId === 'overview' ? '两站点距离由公开锚点坐标推算（DERIVED）' : '']
        .filter(Boolean).join(' · ');
    }

    /* 多高：取公开口径指标，数值与单位直接来自 DB */
    var hMetric = siteId === 'huajiang' ? metricRow('huajiang', '桥面距水面')
      : siteId === 'fast' ? metricRow('fast', '口径') : null;
    var height = hMetric && hMetric.value != null ? (hMetric.value + ' ' + (hMetric.unit || '')) : f.heightFallback;
    setText('v35FactHeight', height);
    setText('v35FactHeightLabel', hMetric ? hMetric.label : f.heightLabel);
    var hNote = [];
    if (hMetric) hNote.push((hMetric.operator === '≈' ? '约 ' : '') + '公开口径（' + (hMetric.period_label || '公开资料') + '），非本场景实测');
    if (siteId === 'huajiang') {
      var span = metricRow('huajiang', '主跨'), len = metricRow('huajiang', '大桥全长');
      if (span) hNote.push('主跨 ' + span.value + ' m');
      if (len) hNote.push('全长 ' + len.value + ' m');
    } else if (siteId === 'fast') {
      hNote.push('口径为设施名义尺寸，非地形高程');
    } else {
      hNote.push('两站点公开口径并列，非实测');
    }
    setText('v35FactHeightNote', hNote.join('；') || f.heightNoteFallback);

    /* 什么精度：精度等级 + 地形网格/误差/DEM 状态（VA-23 披露） */
    setText('v35FactPrecisionLevel', f.precisionLevel);
    setText('v35FactPrecisionKind', f.precisionKind);
    var terrain = terrainLine(siteId, m);
    if (siteId === 'overview' && !terrain) terrain = f.precisionFallback;
    setText('v35FactPrecision', terrain || f.precisionFallback);

    /* 什么来源：几何来源 + 数据侧公开来源（authority / published_at） */
    setText('v35FactSourceMain', f.geometryText);
    var srcId = (hMetric && hMetric.source_id) || (siteId === 'fast' ? 'SRC_FAST_SCENIC' : 'SRC_HUAJIANG_OFFICIAL_2025');
    var s = sourceRow(srcId);
    var srcNote = [];
    if (s) srcNote.push('数值来源：' + (s.authority || srcId) + (s.published_at ? ' · ' + s.published_at : ''));
    srcNote.push(row && row.geometry_quality === 'derived'
      ? '区域几何由公开资料推算（DERIVED）'
      : '几何为概念生成（SIMULATED），非测绘模型');
    if (m && m.anchors_source) srcNote.push('锚点真源 ' + m.anchors_source);
    /* V38：正文只留来源机构，几何/锚点口径进 title */
    var srcEl = $('v35FactSource');
    if (srcEl) {
      srcEl.textContent = s ? (s.authority || srcId) : f.geometryText;
      srcEl.title = srcNote.join('；');
    }

    /* 什么时候：数据生成时间 + 版本单一源 */
    setText('v35FactDate', metaValue('generated_at') || '2026-08-22');
    setText('v35FactRelease', releaseLabel());

    /* 折叠态摘要（V38）：单行徽章条。五问仍在下面的实实行内逐项可读，
       长解释（误差口径、锚点、两轴图例、地形来源）默认收进「数据说明」展开体。 */
    var sumEl = $('v35TruthSummary');
    if (sumEl) sumEl.textContent = height + ' · ' + f.precisionLevel + ' · 非测绘';

    /* 角标：几何状态 / DEM 状态（V38：一个文字标签，码值只进 title） */
    var geo = geometryBadge(siteId);
    var model = $('v35BadgeModel');
    if (model) {
      model.className = 'v35-badge ' + geo.cls;
      model.textContent = geo.text;
      model.title = 'SIMULATED · 几何为概念生成，不是测绘模型';
    }
    var concept = $('v35BadgeConcept');
    if (concept) {
      concept.textContent = '非测绘';
      concept.title = 'CONCEPTUAL · 非测绘：概念演示几何，不是测绘成果';
    }
    var dem = $('v35BadgeDem');
    if (dem) {
      if (m && m.dem_status === 'imported') {
        dem.className = 'v35-badge is-derived';
        dem.textContent = '公开 DEM';
        dem.title = '已导入公开高程瓦片；仅有相对高差，绝对高程不可得';
      } else if (isTrue3d() && V36_SITES[siteId]) {
        dem.className = 'v35-badge is-derived';
        dem.textContent = '3D 公开 DEM';
        dem.title = '3D 真视层使用 Terrarium z14 公开 DEM（30 m 源，双线性重采样）；2D 概念画布仍为模拟网格，非测绘';
      } else {
        dem.className = 'v35-badge is-missing';
        dem.textContent = '高程缺失';
        dem.title = 'MISSING · SPATIAL_REAL_ELEVATION 为 null：当前地形是模拟网格';
      }
    }
  };

  /* 折叠 / 展开 */
  var applyCollapsed = function (collapsed) {
    var bar = $('dataTruthBar'), btn = $('v35TruthToggle');
    if (!bar || !btn) return;
    bar.classList.toggle('is-collapsed', !!collapsed);
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.textContent = collapsed ? '数据说明' : '收起说明';
  };

  /* 把 geo 脚本的 #terrainTruth 搬进卡片（geo 脚本在 DOMContentLoaded 会重建它，故需重试） */
  /* V38 文案统一：地形块只保留中文状态词（MISSING→缺失、FAST→天眼） */
  var normalizeTerrain = function (root) {
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), n;
    while ((n = walker.nextNode())) {
      var v = n.nodeValue;
      if (!v) continue;
      var nv = v.replace(/MISSING/g, '缺失').replace(/\bFAST\b/g, '天眼');
      if (nv !== v) n.nodeValue = nv;
    }
  };

  var relocateTerrain = function () {
    var slot = $('v35TerrainSlot');
    if (!slot) return false;
    var el = document.getElementById('terrainTruth');
    if (el) {
      if (el.parentElement !== slot) slot.appendChild(el);
      normalizeTerrain(el);
      return true;
    }
    if (!slot.querySelector('.v35-terrain-fallback')) {
      var p = document.createElement('p');
      p.className = 'v35-terrain-fallback';
      p.textContent = '地形：模拟网格 · 真实高程缺失（未导入）';
      slot.appendChild(p);
    }
    return false;
  };

  var init = function () {
    if (!$('dataTruthBar')) return;

    var current = (NS.state && NS.state.site) || document.body.dataset.site || 'huajiang';
    render(current);

    /* V36：真视 3D 开关会改变「画面上的地形来自哪份数据」，真值条必须跟着改口。
       enable/disable 只改 body class，因此监听 class 变化后节流重绘。 */
    if (window.MutationObserver) {
      var rerender = 0;
      new MutationObserver(function () {
        window.clearTimeout(rerender);
        rerender = window.setTimeout(function () { render((NS.state && NS.state.site) || current); }, 80);
      }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    // V38 P0：默认**收起**为单行徽章条（桌面 ≤96px / 390 ≤88px）。
    // 五问仍在收起态逐项可读（QMAP 依赖），长解释移入「数据说明」展开体。
    // 只有用户主动展开过（localStorage 记住的偏好）才保持展开。
    var collapsed = true;
    var stored = null;
    try { stored = window.localStorage.getItem(STORE_KEY); } catch (e) { stored = null; }
    if (stored === '0') collapsed = false;
    applyCollapsed(collapsed);

    var btn = $('v35TruthToggle');
    if (btn) {
      btn.addEventListener('click', function () {
        var bar = $('dataTruthBar');
        // V36 真视 3D：默认紧凑（摘要里五问可读），点按切换“展开/紧凑”，不改 2D 的折叠偏好。
        if (typeof isTrue3d === 'function' && isTrue3d()) {
          var exp = !bar.classList.contains('v36-expanded');
          bar.classList.toggle('v36-expanded', exp);
          btn.setAttribute('aria-expanded', String(exp));
          btn.textContent = exp ? '精简' : '数据说明';
          return;
        }
        var next = !bar.classList.contains('is-collapsed');
        applyCollapsed(next);
        try { window.localStorage.setItem(STORE_KEY, next ? '1' : '0'); } catch (e) { /* 隐私模式忽略 */ }
      });
    }

    var rt = 0;
    window.addEventListener('resize', function () {
      window.clearTimeout(rt);
      rt = window.setTimeout(function () { render((NS.state && NS.state.site) || current); }, 180);
    });

    if (NS.onState) {
      NS.onState(function (s, patch) {
        if (patch && ('site' in patch || 'entered' in patch || 'theme' in patch)) render(s.site || current);
      });
    }

    relocateTerrain();
    var tries = 0;
    var timer = window.setInterval(function () {
      tries += 1;
      var inside = relocateTerrain();
      if (inside || tries >= 6) window.clearInterval(timer);
    }, 700);

    /* geo 元数据可能是异步（公开瓦片）→ 数据就绪后重绘一次 */
    window.setTimeout(function () { render((NS.state && NS.state.site) || current); }, 1400);
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(window.SpatialApp = window.SpatialApp || {});
