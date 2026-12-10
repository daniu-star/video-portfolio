/* Read open Mapzen/Tilezen Terrarium elevation pixels directly; no developer keys.
   External CORS or network failures are reported explicitly and do NOT alter the simulated scene. */
(function(NS){'use strict';
/* A02/VA-02：站点经纬度从唯一真源 assets/data/geographic_anchors.js 派生，本文件不保留数字副本。 */
const A=NS.GeoAnchors||{};
const SITES=(()=>{
 const out={};
 for(const site of ['fast','huajiang']){
  const a=A[site];
  if(!a||typeof a.lat!=='number'||typeof a.lon!=='number')return null;
  out[site]=[a.lat,a.lon];
 }
 return out;
})();
const Z=12;
const tilexy=(lat,lon)=>{const r=Math.PI/180*lat,n=2**Z;return{x:(lon+180)/360*n,y:(1-Math.asinh(Math.tan(r))/Math.PI)/2*n}};
const pos=(site,p)=>{const [lat,lon]=SITES[site];return [lat+p[2]/111320,lon+p[0]/(111320*Math.cos(lat*Math.PI/180))]};
const tileUrl=(x,y)=>`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${x}/${y}.png`;
const status=(msg,loading=false)=>{const e=document.getElementById('terrainTruth');if(!e)return;e.querySelector('.terrain-message').textContent=msg;const b=e.querySelector('button');if(b){b.disabled=loading;b.textContent=loading?'下载中…':'重试获取高程'}};
const image=async(url)=>{const img=new Image();img.crossOrigin='anonymous';return await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('瓦片请求超时')),12000);img.onload=()=>{clearTimeout(timer);const cv=document.createElement('canvas');cv.width=img.naturalWidth;cv.height=img.naturalHeight;const c=cv.getContext('2d',{willReadFrequently:true});try{c.drawImage(img,0,0);const d=c.getImageData(0,0,cv.width,cv.height).data;resolve({d,w:cv.width,h:cv.height})}catch(e){reject(Error('外部瓦片跨域访问受限；可使用离线导入脚本'))}};img.onerror=()=>{clearTimeout(timer);reject(Error('公共高程服务器未能返回瓦片'))};img.src=url})};
const DEM={running:false,loaded:!!NS.TerrainStatus?.real,
 async load(){if(this.running||this.loaded)return;
  if(!SITES){status('站点锚点未加载（geographic_anchors.js缺失），已取消高程下载以免使用第二套坐标。');return}
  this.running=true;status('正在下载公开高程 · 不需要任何地图密钥…',true);
 const old={fast:NS.DB.terrain.fast,huajiang:NS.DB.terrain.huajiang};
 try{
  const jobs=[],tiles=new Set(),maps={};for(const site of ['fast','huajiang']){
   const g=old[site];maps[site]=g.samples.map(p=>{const [lat,lon]=pos(site,p),{x,y}=tilexy(lat,lon),tx=Math.floor(x),ty=Math.floor(y);tiles.add(tx+','+ty);return {x,y,tx,ty}})
  }
  const cache={};await Promise.all([...tiles].map(async k=>{const [tx,ty]=k.split(',').map(Number);cache[k]=await image(tileUrl(tx,ty))}))
  const result={};for(const site of ['fast','huajiang']){
   const g=old[site],raw=maps[site].map(p=>{const tile=cache[p.tx+','+p.ty],ix=Math.min(tile.w-1,Math.max(0,Math.floor((p.x-p.tx)*tile.w))),iy=Math.min(tile.h-1,Math.max(0,Math.floor((p.y-p.ty)*tile.h))),i=(iy*tile.w+ix)*4,d=tile.d;return d[i]*256+d[i+1]+d[i+2]/256-32768});
   const mid=Math.floor(raw.length/2),anchor=site==='fast'?-75:-80,offset=anchor-raw[mid];
   result[site]={n:g.n,samples:g.samples.map((v,i)=>[v[0],Math.round((raw[i]+offset)*100)/100,v[2]]),data_status:'OPEN_ELEVATION_OFFSET',source:'Mapzen/Tilezen AWS公开高程瓦片',source_url:'https://registry.opendata.aws/terrain-tiles/',notice:'真实高程相对差值；与原模型统一垂直平移，工程结构仍是示意',center_ground_m:raw[mid],vertical_offset_m:offset,vertical_datum:'EGM96近似的相对高差（已被平移到场景局部基准，绝对高程不可恢复）',horizontal_crs:'EPSG:4326（瓦片采样点由锚点推导）',accuracy:{vertical_relative_m:30,status:'NOMINAL_GLO30',basis:'Terrarium 瓦片在该纬度通常对应 30 m 级源；本值为名义值，未经实地校验'},derived_from:'assets/data/geographic_anchors.js'};
  }
  Object.assign(NS.DB.terrain,result);NS.TerrainStatus.real=true;NS.TerrainStatus.provenance='Mapzen/Tilezen AWS公开高程瓦片';this.loaded=true;
  NS.applyTerrainTruthMeta&&NS.applyTerrainTruthMeta(NS.TerrainStatus,{dem_status:'imported_open_elevation_offset',vertical_datum:'EGM96近似 → 场景局部平移（无绝对高程）',dem_vertical_accuracy_m:30,accuracy_status:'NOMINAL_GLO30',data_asof:'载入时刻的瓦片快照（未记录精确日期）',real_elevation:'PRESENT_OFFSET_MODE',notice:'垂直平移模式：仅有相对高差，绝对高程不可得'});
  status('已载入公开高程 · 桥梁建筑仍为概念模型');const e=document.getElementById('terrainTruth'),btn=e&&e.querySelector?e.querySelector('button'):null;if(btn)btn.hidden=true;
  NS.App?.engine?.render();
 }catch(err){status('地形仍为模拟：'+err.message);console.info('[公开地形]',err.message)}finally{this.running=false}
 }
};
NS.PublicElevation=DEM;
/* V35：状态条文案归 offline-terrain.js 的 paintTerrainTruth() 所有（网格/插值/误差/垂直基准 MISSING 必须常驻）。
 * 本文件只负责补一个幂等的“获取公开地形”按钮，绝不 innerHTML 覆盖，否则 A03/A07 披露会被抹掉。 */
function mountTerrainTruthAction(box){
 if(!box)return null;
 if(DEM.loaded)return null;
 const existing=box.querySelector&&box.querySelector('button');if(existing)return existing;
 const b=document.createElement('button');b.type='button';b.className='terrain-fetch';b.textContent='获取公开地形';
 b.addEventListener('click',()=>DEM.load());box.appendChild(b);return b;
}
NS.mountTerrainTruthAction=mountTerrainTruthAction;
function init(){const box=document.getElementById('terrainTruth');if(!box)return;box.style.pointerEvents='auto';if(NS.paintTerrainTruth)NS.paintTerrainTruth();else mountTerrainTruthAction(box);}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})(window.SpatialApp=window.SpatialApp||{});
