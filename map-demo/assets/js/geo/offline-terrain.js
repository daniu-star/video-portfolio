/* V8 No-secret-key terrain importer; truthfully labels simulation versus elevation data.
 * V35 / A03+A07：除既有 {real, provenance} 外，追加机器可读的真值元数据
 * （dem_status / vertical_datum / accuracy / data_asof / grid / interpolation / real_elevation），
 * 并把“网格间距 + 插值方式 + 误差量级 + 垂直基准缺失”写进常驻状态条文案。
 * 兼容性：.real 仍是布尔，.provenance 仍是字符串或 null——既有消费者
 * （v28-quality-ui.js:10、webgl-terrain-v25.js:80,95、v22-resource-report.js:10）不受影响。
 */
(function(NS){'use strict';
const SITES=['fast','huajiang'];
/* NS.DB 由 assets/js/db.js（index.html:218）赋值，晚于本脚本（index.html:191），故一律用此安全访问器。 */
const DB=()=>NS.DB||null;
const r=window.SPATIAL_REAL_ELEVATION, valid=!!(r&&r.grids&&SITES.every(site=>{
 const g=r.grids[site],orig=DB()&&DB().terrain?DB().terrain[site]:null;return g&&orig&&Number.isInteger(g.n)&&g.n>=33&&g.n<=257&&g.samples.length===g.n*g.n&&g.samples.every(p=>Array.isArray(p)&&p.length===3&&p.every(Number.isFinite));
}));

/* 网格真值：直接从当前 DB 网格量测，不写死常数（网格若被替换，声明自动跟随）。
 * 注意：本脚本在 index.html:191 执行，而 NS.DB 由 assets/js/db.js（index.html:218）赋值，
 * 因此这里必须容忍“此刻还没有 DB”，返回 null 并在 meta 里如实标注 pending，绝不可抛异常。 */
const measureGrid=site=>{
 const db=DB();if(!db||!db.terrain)return null;
 const g=db.terrain[site];if(!g||!g.n||!Array.isArray(g.samples)||g.samples.length!==g.n*g.n)return null;
 let minX=Infinity,maxX=-Infinity,minZ=Infinity,maxZ=-Infinity,minY=Infinity,maxY=-Infinity;
 for(const p of g.samples){
  if(p[0]<minX)minX=p[0];if(p[0]>maxX)maxX=p[0];
  if(p[2]<minZ)minZ=p[2];if(p[2]>maxZ)maxZ=p[2];
  if(p[1]<minY)minY=p[1];if(p[1]>maxY)maxY=p[1];
 }
 const dx=(maxX-minX)/(g.n-1),dz=(maxZ-minZ)/(g.n-1);
 return {n:g.n,points:g.samples.length,extent_m:[Number(minX.toFixed(4)),Number(maxX.toFixed(4))],
  spacing_m:Number(((dx+dz)/2).toFixed(4)),spacing_xz_m:[Number(dx.toFixed(4)),Number(dz.toFixed(4))],
  scene_y_range:[Number(minY.toFixed(2)),Number(maxY.toFixed(2))],data_status:g.data_status||null};
};

/* 相对高程误差量级：间距 × tan(坡角)/2；坡角按站点陡度取保守上限（FAST 峰丛 45°，花江崖壁 75°）。 */
const RELIEF={fast:{slopeDeg:45,capM:105},huajiang:{slopeDeg:75,capM:150}};
const relErr=(site,grid)=>{
 const c=RELIEF[site];if(!grid||!c)return null;
 const est=grid.spacing_m*Math.tan(c.slopeDeg*Math.PI/180)/2;
 return {value_m:Number(Math.min(c.capM,Math.round(est*10)/10).toFixed(1)),unit:'m',status:'ESTIMATED_FROM_MODEL',basis:`网格 ${grid.spacing_m} m + 最近邻取值，按 ${c.slopeDeg}° 坡面上限估计半格误差`,caveat:'内部一致性估计，非实测精度'};
};


/* 地形最近邻取值（与 Canvas 渲染取值同法：Math.round 到网格索引）。 */
const terrainAt=(site,x,z)=>{
 const db=DB();if(!db||!db.terrain)return null;
 const g=db.terrain[site];if(!g||!g.n||!Array.isArray(g.samples))return null;
 const n=g.n,S=g.samples,dx=S[1][0]-S[0][0],dz=S[n][2]-S[0][2];
 if(!dx||!dz)return null;
 const gx=Math.round((x-S[0][0])/dx),gz=Math.round((z-S[0][2])/dz);
 if(gx<0||gz<0||gx>=n||gz>=n)return null;
 return S[gz*n+gx][1];
};

/* 水面/桥位垂直基准摘要（B01/B02 数据侧，VA-11/VA-12）。
 * 全部从运行期常量现场推导：水面平面取自 NS.HuajiangRiver，桥面高程取自 DB.structures，
 * 地形取桥中心最近邻 → 得到“水面 − 地形”的悬空量。绝不写死 105 m 之类的结论。
 * 详细台账见 assets/data/geo_water_datum.json（由 analysis/tools/gen_geo_water_datum.mjs 生成）。 */
const bridgeWaterDatum=()=>{
 const db=DB(),river=NS.HuajiangRiver;
 if(!db||!river||typeof river.at!=='function'){
  return {status:'PENDING',vertical_datum:'MISSING',note:'运行期缺少 NS.DB 或 NS.HuajiangRiver，水面基准待 DOMContentLoaded 后重算'};
 }
 /* NS.DB 有两种形态：assets/js/db.js 暴露 {raw, structuresBySite, ...}；未经过 db.js 时是原始 bundle。
  * 两种都要能读，否则 meta 在“早/晚”两个时刻会拿到不同结果。 */
 const raw=db.raw||db;
 const structures=db.structuresBySite?Object.values(db.structuresBySite).reduce((a,b)=>a.concat(b),[]):(db.structures||raw.structures||[]);
 const bridge=structures.find(s=>s&&s.id==='huajiang_bridge_model')||structures.find(s=>s&&/bridge/i.test(s.kind||''))||{};
 const params=bridge.params||{};
 const waterY=Number(river.bridgeWaterY);
 /* NS.HuajiangRiver.at(t) 只有一个参数：t∈[0,1] 沿河道归一化位置（不是米制 z）。
  * 纵坡必须用两端点的 Δy/Δz（米），不能拿 Δy/t 当坡度。 */
 const w0=river.at(0)||{},w1=river.at(1)||{};
 const grade=(Number.isFinite(w0.y)&&Number.isFinite(w1.y)&&Number.isFinite(w0.z)&&Number.isFinite(w1.z)&&w1.z!==w0.z)
   ?Math.abs((w1.y-w0.y)/(w1.z-w0.z)):null;
 const terrainY=terrainAt('huajiang',0,0);
 const gap=Number.isFinite(waterY)&&Number.isFinite(terrainY)?Number((waterY-terrainY).toFixed(2)):null;
 /* 河槽判据：水面应压在河床上方 1–15 m。悬空/埋入都算不成槽。 */
 const inChannel=gap!==null&&gap>=1&&gap<=15;
 return {
  status:'AUTHORED_SIMULATED',
  vertical_datum:'MISSING',
  vertical_datum_note:'本包无实测水位/水文基准；水面只是场景几何约定，禁止解读为海拔或真实水位',
  water_y_at_bridge:Number.isFinite(waterY)?Number(waterY.toFixed(2)):null,
  grade_permille:Number.isFinite(grade)?Number(Math.abs(grade*1000).toFixed(4)):null,
  grade_threshold_permille:3,
  grade_verdict:Number.isFinite(grade)?(Math.abs(grade*1000)<=3?'PASS':'FAIL'):null,
  deck_y_db:Number.isFinite(Number(params.deckY))?Number(params.deckY):null,
  deck_y_render:(NS.BridgeGeom&&Number.isFinite(NS.BridgeGeom.deckY))?NS.BridgeGeom.deckY:650,
  /* V35 W2 起渲染侧桥常量冻结在 assets/js/math.js 的 NS.BridgeGeom（index.html:217 早于本文件）。 */
  deck_y_canonical:Number.isFinite(Number(NS.BridgeGeom&&NS.BridgeGeom.deckY))?Number(NS.BridgeGeom.deckY):null,
  tower_top_y_canonical:Number.isFinite(Number(NS.BridgeGeom&&NS.BridgeGeom.towerTopY))?Number(NS.BridgeGeom.towerTopY):null,
  canonical_source:NS.BridgeGeom?'assets/js/math.js → NS.BridgeGeom':null,
  height_above_water_published:Number.isFinite(Number(params.heightAboveWater))?Number(params.heightAboveWater):null,
  deck_conflict_m:Number.isFinite(Number(params.deckY))?Number(Math.abs(650-Number(params.deckY)).toFixed(2)):null,
  deck_conflict_note:(Number.isFinite(Number(params.deckY))&&Math.abs(650-Number(params.deckY))<0.5)
    ?'B12 已统一（W1）：DB structures.params.deckY 与渲染 deckY 均为 650，towerTopY=910；水面反推值不再随口径变化'
    :'渲染侧 deckY 与 DB 侧 deckY 存在双口径（B12），水面反推值随桥面口径变化',
  terrain_y_at_bridge:terrainY===null?null:Number(terrainY.toFixed(2)),
  water_minus_terrain_m:gap,
  channel_criterion_m:[1,15],
  suspension_verdict:gap===null?'UNKNOWN':(inChannel?'PASS_IN_CHANNEL':'FAIL_NO_CHANNEL'),
  owner_of_geometry_fix:'3d-modeler（W2 几何）',
  ledger:'assets/data/geo_water_datum.json',
 };
};

/* 道路点经纬度覆盖率摘要（VA-20）。完整逐点表见 assets/data/geo_road_frame.json。 */
const roadCoordSummary=()=>{
 const db=DB();
 const collect=()=>{
  if(!db)return null;
  if(db.roadPoints&&typeof db.roadPoints==='object')return Object.keys(db.roadPoints).reduce((a,k)=>a.concat(db.roadPoints[k]||[]),[]);
  const raw=db.raw||db;
  return Array.isArray(db.road_points)?db.road_points:(Array.isArray(raw.road_points)?raw.road_points:null);
 };
 const pts=collect();
 if(!pts)return {status:'PENDING',note:'运行期缺少 NS.DB.roadPoints / NS.DB.raw.road_points'};
 const roadsRaw=db.roads?(typeof db.roads==='object'&&!Array.isArray(db.roads)?Object.values(db.roads):db.roads):((db.raw||db).roads||[]);
 const siteOf={};(roadsRaw||[]).forEach(r=>{siteOf[r.id]=r.site_id});
 const bySite={};let withLL=0;
 for(const pt of pts){
  const site=siteOf[pt.road_id]||'unknown';
  const s=bySite[site]=bySite[site]||{points:0,with_lonlat:0};
  s.points+=1;
  if(typeof pt.lon==='number'&&typeof pt.lat==='number'){s.with_lonlat+=1;withLL+=1}
 }
 return {
  status:'PRESENT',
  total_points:pts.length,
  with_lonlat:withLL,
  without_lonlat:pts.length-withLL,
  by_site:bySite,
  coord_method:'anchor_local_linear（lon=anchor.lon+scene_x/(111320cos φ)，lat=anchor.lat+scene_z/111320）',
  unavailable_note:'总览场景为压缩示意比例，几何上不可反算，保持 lon/lat=null 并显式标注 UNAVAILABLE_OVERVIEW_SCALE_COMPRESSED',
  accuracy_status:'DERIVED_NOT_SURVEYED',
  ledger:'assets/data/geo_road_frame.json',
 };
};

const buildMeta=()=>{
	const grids={},acc={},asof={};
	for(const site of SITES){grids[site]=measureGrid(site);acc[site]=relErr(site,grids[site]);asof[site]='2026-08-22';}
	/* 打通 DB 元数据（VA-08）：bundle 里 metadata 是 [{key,value}] 数组，db.js 会 map 成
	 * {key: {key,value}} 对象；两种形态都要能读，且只能是字符串标量。 */
	const metaOf=()=>{
		const db=DB();if(!db)return {};
		const m=db.metadata;if(!m)return {};
		const pick=(v)=>v&&typeof v==='object'?(typeof v.value!=='undefined'?v.value:null):v;
		if(Array.isArray(m)){const o={};for(const it of m){if(it&&it.key)o[it.key]=pick(it);}return o;}
		if(typeof m==='object'){const o={};for(const k of Object.keys(m))o[k]=pick(m[k]);return o;}
		return {};
	};
	return {
		schema:'terrain-truth-v1',
		version:'35.1.0',
		dem_status:valid?'imported':'not_downloaded',
		dem_status_detail:valid?'已载入公开高程瓦片（绝对高程仍不可用）':'未获取任何真实 DEM；当前为建模阶段生成的模拟网格',
		terrain_status:valid?'REAL_DEM_IMPORTED':'SIMULATED',
		real_elevation:valid?'PRESENT':'MISSING',
		real_elevation_note:valid?'SPATIAL_REAL_ELEVATION 存在且通过结构校验':'SPATIAL_REAL_ELEVATION 为 null 或校验不通过 → 显式 MISSING，不得改写为“有数据”',
		vertical_datum:valid?'EGM96近似（相对高差，已被垂直平移到场景局部基准）':'MISSING',
		vertical_datum_note:valid?'OPEN_ELEVATION_OFFSET 模式下绝对高程不可恢复':'项目未取得带垂直基准的高程；场景 Y ≠ 海拔',
		horizontal_crs:'EPSG:4326',
		anchors_source:'assets/data/geographic_anchors.js',
		grids,accuracy_m:acc,data_asof:asof,
		data_asof_iso:'2026-08-22',
		generated_at:metaOf().generated_at||null,
		db_version:metaOf().version||null,
		interpolation:{canvas_sample:'nearest (assets/js/scene/engine.js:56)',display_upsample:'bicubic Catmull-Rom (assets/js/scene/webgl-terrain-v25.js:84-93)',notice:'插值只增加顶点数，不增加信息量；视觉光滑不等于测量精度'},
		bridge_water_datum:bridgeWaterDatum(),
		road_coord:roadCoordSummary(),
		legend:'网格 / 插值 / 误差 / 垂直基准 / 水面基准见 docs/CRS.md'
	};
};

if(valid&&DB()&&DB().terrain){for(const site of SITES)NS.DB.terrain[site]=r.grids[site]}

/* meta 惰性求值：脚本执行时 DB 尚不存在，若此刻 buildMeta 会给出一份“网格未知”的缓存；
 * 用 getter + 覆盖层保证：DOMContentLoaded（db.js 已执行）后再读，永远是量测后的真值，
 * 且 applyTerrainTruthMeta 的补丁不会被重新计算覆盖掉。 */
let metaOverrides={},metaCache=null;
const currentMeta=()=>{if(!metaCache)metaCache=Object.assign(buildMeta(),metaOverrides);return metaCache;};

NS.TerrainStatus={real:valid,provenance:valid?r.source:null};
Object.defineProperty(NS.TerrainStatus,'meta',{enumerable:true,configurable:true,get:currentMeta,set(v){metaCache=v;}});

/* 供 live-open-elevation.js 在载入公开瓦片后刷新同一份元数据（单一出口，避免两处各写一套）。 */
NS.applyTerrainTruthMeta=(status,patch)=>{
 metaOverrides=Object.assign({},metaOverrides,patch||{});
 metaCache=null;
 const st=status||NS.TerrainStatus;
 Object.assign(st,patch||{});
 paint();
 return currentMeta();
};

const composure=meta=>{
	const g=meta.grids&&meta.grids.fast,h=meta.grids&&meta.grids.huajiang;
	const gs=g?`FAST ${g.spacing_m} m/${g.n}×${g.n}`:'FAST 网格未知', hs=h?`花江 ${h.spacing_m} m/${h.n}×${h.n}`:'花江网格未知';
	return `${gs} · ${hs}`;
};

const paint=()=>{
 const meta=NS.TerrainStatus.meta||buildMeta();
 let e=document.getElementById('terrainTruth');if(!e){e=document.createElement('div');e.id='terrainTruth';e.className='terrain-truth';e.setAttribute('role','status');(document.querySelector('.stage')||document.body).appendChild(e)}
 const head=meta.dem_status==='imported'?'地形：已导入公开 DEM（建筑仍为示意）':'地形：现为模拟网格 · 真实DEM未导入';
 /* 结构契约（V35 UI）：#terrainTruth 内必须是 span.terrain-message 承载文案 + 可选 <button>，
  * assets/css/v35-truth.css:210 与 #dataTruthBar 内嵌槽位依赖该结构；不要退化成裸 textContent。 */
 e.textContent='';
 const msg=document.createElement('span');msg.className='terrain-message';
 msg.textContent=`${head} · 网格 ${composure(meta)} · 垂直基准 ${meta.vertical_datum==='MISSING'?'MISSING':'相对(EGM96近似)'} · 插值 非实测`;
 e.appendChild(msg);
 e.title=[`数据状态：${meta.terrain_status}（real_elevation=${meta.real_elevation}/${meta.dem_status}）`,
  `垂直基准：${meta.vertical_datum} — ${meta.vertical_datum_note}`,
  `网格与误差：${composure(meta)}；插值 取值=${meta.interpolation?.canvas_sample}，显示上采样=${meta.interpolation?.display_upsample}；相对高程误差量级 FAST ±${meta.accuracy_m?.fast?.value_m??'?'} m / 花江 ±${meta.accuracy_m?.huajiang?.value_m??'?'} m（模型估计，非实测）`,
  `水平基准：${meta.horizontal_crs}；锚点真源：${meta.anchors_source}`,
  `水面基准：${meta.bridge_water_datum&&meta.bridge_water_datum.vertical_datum==='MISSING'?'MISSING':'—'}；桥中心水面−地形 ${meta.bridge_water_datum&&meta.bridge_water_datum.water_minus_terrain_m!=null?meta.bridge_water_datum.water_minus_terrain_m+' m（'+meta.bridge_water_datum.suspension_verdict+'，待 W2 重切河槽）':'—'}；纵坡 ${meta.bridge_water_datum&&meta.bridge_water_datum.grade_permille!=null?meta.bridge_water_datum.grade_permille+'‰':'—'}`,
  `道路点：${meta.road_coord&&meta.road_coord.total_points!=null?meta.road_coord.with_lonlat+'/'+meta.road_coord.total_points+' 点带经纬度（其余为总览压缩示意，已显式标注）':'—'}`,
  meta.dem_status==='imported'?'© Mapzen及原始高程数据提供者；建筑与道路仍属示意。':'需要联网运行 tools/下载并构建真实地形.py；无 Google 或高德密钥也可导入。',
  '非测绘成果：坐标与高程不得用于导航、工程规划或执法。'].join('\n');
 /* 常驻文案每次重绘都会清空子节点，故把“获取公开地形”按钮的挂载权交给 live-open-elevation，
  * 由它提供幂等的 mountTerrainTruthAction()，避免两处各自 innerHTML 覆盖。 */
 if(typeof NS.mountTerrainTruthAction==='function'){try{NS.mountTerrainTruthAction(e)}catch(err){console.info('[地形真值]按钮挂载失败',err&&err.message)}}
};
NS.paintTerrainTruth=paint;
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',paint);else paint();
})(window.SpatialApp=window.SpatialApp||{});
