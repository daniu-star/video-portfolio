(function(NS){'use strict';const DB=NS.DB,S=NS.state;
/* V35 · 版本单一源（VA-01）：真源 config/release.json；全仓仅此一处定义 */
window.SPATIAL_RELEASE=Object.freeze({version:"35.0.0",label:"V35",channel:"concept-preview",truth:"concept_not_surveyed"});
const App={
 init(){
  this.engine=new NS.Engine(document.getElementById('worldCanvas'));
  document.body.classList.add('cinema-focus','v26-cinematic-default');
  this.syncCinemaToggle();
  NS.UI.init();document.body.dataset.theme=S.theme;document.body.classList.add('is-prologue');
  this.storyTimer=null;
  document.getElementById('exploreStart').addEventListener('click',()=>this.startBuildingExplore());
  document.getElementById('cinemaViewToggle')?.addEventListener('click',()=>this.toggleCinematic());
  const enter=document.getElementById('enterMapBtn');
  if(enter)enter.addEventListener('click',()=>this.enterMap());
  document.getElementById('worldCanvas').addEventListener('dblclick',()=>{if(S.entered&&!NS.Drive.active)this.engine.fly(this.resetCamera(S.site),1.1)});
  this.bindHudCamera();
  // V45 首屏静默：引导卡不再自动弹出后，用它盖住的浮层会全露到第一帧。
  // 先压成「顶栏 + 真值带 + 场景」，任意一次真实交互即全部放回。
  document.body.classList.add('v45-calm');
  const calmOff=()=>{document.body.classList.remove('v45-calm');['pointerdown','wheel','keydown','touchstart'].forEach(t=>removeEventListener(t,calmOff,true))};
  ['pointerdown','wheel','keydown','touchstart'].forEach(t=>addEventListener(t,calmOff,{capture:true,passive:true}));
  // V15: first render is the bridge, not the former empty regional overview.
  this.setSite('huajiang',false);
  NS.setState({entered:true,site:'huajiang',selected:'bridge_core',timeline:.99,mode:'infrastructure'});
  this.engine.cam=JSON.parse(JSON.stringify(this.cinemaCamera('huajiang')));
  document.body.dataset.site='huajiang';
  document.body.classList.remove('is-prologue','is-entering');
  document.body.classList.add('is-map-entered','v15-direct-entry');
  document.getElementById('prologue').hidden=true;
  NS.UI.renderRail();NS.UI.renderTimeline();NS.UI.renderMiniMap();NS.UI.renderInspector();NS.UI.renderHud();
  // Guidance is available on demand; never obscure the initial bridge with a dialog.
  
 },
 cinemaCamera(site){
  if(site==='fast')return{yaw:-.44,pitch:.52,distance:1950,target:{x:0,y:45,z:0}};
  if(site==='huajiang')return{yaw:.44,pitch:.44,distance:3200,target:{x:0,y:560,z:0}};
  return this.siteCamera(site)
 },
 /* V45 相机规则（评审 §3 E9 + 任务 6）：全部在 view 层接管，不改 scene/engine.js
    ① 滚轮下界 520 → 260：入场落点 300 才能落进合法区间，首滚不再 +73%（跳 220 m）
    ② 单次滚轮 |Δd|/d ≤ 8%
    ③ 双击复位距离 3200 → 1500
    ④ 拖拽松手后 yaw 惯性衰减 exp(-6t)（λ≈6/s） */
 bindHudCamera(){
  const cv=document.getElementById('worldCanvas');
  if(!cv||this._camBound)return;this._camBound=true;
  const engine=this.engine;
  const clampD=d=>Math.max(260,Math.min(22000,d));
  const free=()=>!(NS.Drive&&NS.Drive.active)&&!document.body.classList.contains('v36-true3d');
  window.addEventListener('wheel',e=>{
   if(!free()||e.target!==cv)return;
   const raw=e.deltaMode===1?e.deltaY*16:e.deltaMode===2?e.deltaY*360:e.deltaY;
   if(!raw)return;
   e.preventDefault();e.stopPropagation();
   engine.targetCam=null;engine.lastInteraction=performance.now();
   const cur=Math.max(260,engine.cam.distance||300);
   let next=clampD(cur*Math.exp(raw*.0012));
   if(Math.abs(next-cur)/cur>.08)next=clampD(cur*(next>cur?1.08:.92));
   engine.cam.distance=next;
  },{capture:true,passive:false});
  let dragging=false,raf=0,lx=0,ly=0,lt=0,vx=0,vp=0;
  cv.addEventListener('pointerdown',e=>{
   if(e.button!==0||!free())return;
   dragging=true;vx=0;vp=0;lx=e.clientX;ly=e.clientY;lt=performance.now();
   if(raf){cancelAnimationFrame(raf);raf=0}
  },{capture:true});
  window.addEventListener('pointermove',e=>{
   if(!dragging)return;
   const now=performance.now(),dt=Math.max(8,now-lt)/1000,dx=e.clientX-lx,dy=e.clientY-ly;
   if(!dx&&!dy){lt=now;return}
   vx=(-dx*.006)/dt;vp=(dy*.004)/dt;lx=e.clientX;ly=e.clientY;lt=now;
  },{capture:true,passive:true});
  const settle=()=>{
   if(!dragging)return;
   dragging=false;
   if(!free()||Math.abs(vx)+Math.abs(vp)<.05){vx=vp=0;return}
   const t0=performance.now();let last=t0;const ax=vx,ap=vp;
   const step=now=>{
    const dt=Math.min(.05,(now-last)/1000);last=now;
    const k=Math.exp(-6*((now-t0)/1000));
    engine.cam.yaw+=ax*k*dt;
    engine.cam.pitch=Math.min(1.38,Math.max(.18,engine.cam.pitch+ap*k*dt));
    engine.lastInteraction=now;
    if(k>0.01&&now-t0<1400)raf=requestAnimationFrame(step);else{vx=vp=0;raf=0}
   };
   raf=requestAnimationFrame(step);
  };
  window.addEventListener('pointerup',settle,{capture:true});
  window.addEventListener('pointercancel',()=>{dragging=false;vx=vp=0},{capture:true});
 },
 resetCamera(site){
  const base=this.siteCamera(site)||this.cinemaCamera(site);
  return Object.assign({},base,{distance:1500,target:Object.assign({},base.target)})
 },
 toggleCinematic(){
  // V35（D15/VA-01同步）：改为真开关——此前 const on=true 硬编码，导致 aria-pressed 恒为 true 且无法复原
  const on=!document.body.classList.contains('cinema-focus');
  document.body.classList.toggle('cinema-focus',on);
  this.syncCinemaToggle();
  if(on){NS.UI.hideNodeLegend?.();this.engine.fly(this.cinemaCamera(S.site),1.25)}
  else this.engine.fly(this.siteCamera(S.site),1.2);
 },
 syncCinemaToggle(){
  const btn=document.getElementById('cinemaViewToggle');if(!btn)return;
  const on=document.body.classList.contains('cinema-focus');
  btn.setAttribute('aria-pressed',String(on));
  btn.textContent=on?'◉ 全景':'▣ 电影';
  btn.title=on?'恢复可交互全景':'切换到电影构图';
 },
 prologueCamera(){return{yaw:-.58,pitch:.78,distance:6500,target:{x:0,y:80,z:0}}},
 enterMap(){
  /* V38：静态 boot 门控兜底解除（正常由 v17-entry 关闭引导时移除） */
  setTimeout(()=>document.body.classList.remove('v38-boot'),2400);
  if(S.entered)return;
  const startButton=document.getElementById('enterMapBtn');if(startButton){startButton.disabled=true;startButton.querySelector('span').textContent='地图正在打开…'}
  NS.setState({entered:true,site:'huajiang',selected:'bridge_core',selectedFeature:null,mode:'infrastructure',timeline:.99});
  document.body.classList.add('is-entering');
  this.engine.temporalPulse(.72,.9);
  this.engine.fly(this.siteCamera('huajiang'),1.2);
  setTimeout(()=>{document.body.classList.remove('is-prologue','is-entering');document.body.classList.add('is-map-entered');NS.UI.renderRail();NS.UI.renderTimeline();NS.UI.renderMiniMap();NS.UI.renderInspector();NS.UI.renderHud();NS.UI.toast('已进入 · 点桥梁或建筑');NS.Journey?.firstVisit()},1120);
 },
 siteCamera(site){
  if(site==='fast')return{yaw:-.63,pitch:.63,distance:4250,target:{x:0,y:65,z:0}};
  if(site==='huajiang')return{yaw:.53,pitch:.57,distance:4500,target:{x:0,y:410,z:0}};
  return{yaw:-.36,pitch:.58,distance:3750,target:{x:0,y:-40,z:0}}
 },
 setSite(site,fly=true){
  document.body.dataset.site=site;
  if(NS.Drive?.active)NS.Drive.exit();
  const selected=site==='fast'?'fast_core':site==='huajiang'?'bridge_core':null;
  NS.setState({site,selected,selectedFeature:null,hoveredFeature:null,mode:site==='overview'?'infrastructure':S.mode==='radiation'&&site!=='fast'?'infrastructure':S.mode,measure:null,selectionEpoch:S.selectionEpoch+1});
  const sel=document.getElementById('siteSelect');if(sel)sel.value=site;
  if(fly&&S.entered)this.engine.fly(document.body.classList.contains('cinema-focus')?this.cinemaCamera(site):this.siteCamera(site),site==='fast'?1.5:1.4);
  NS.UI.renderRail();NS.UI.renderTimeline();NS.UI.renderMiniMap();NS.UI.renderInspector();NS.UI.renderHud();
  if(selected)NS.UI.showNodeLegend(selected,true); else NS.UI.hideNodeLegend();
  if(S.entered)NS.UI.toast('场景切换 · '+(DB.sites[site]?.name||site));
 },
 selectNode(id,{focus=true,legend=true}={}){
  const n=DB.nodes[id];if(!n)return;
  NS.setState({selected:id,selectedFeature:null,inspectorTab:'overview',selectionEpoch:S.selectionEpoch+1});
  if(legend)NS.UI.showNodeLegend(id,true);
  if(innerWidth<=600)NS.Journey?.expandInspector();
  if(id==='yundu'||id==='hj_hotel'){if(S.timeline<.92){NS.setState({timeline:.98,timelinePulse:S.timelinePulse+1});NS.UI.renderTimeline();}}if(focus)this.focusNode(id);
 },
 selectSpatialFeature(featureId){
  const feature=DB.features[featureId];if(!feature||!S.entered||feature.site_id!==S.site)return;
  if(S.story){clearTimeout(this.storyTimer);NS.setState({story:false})}
  if(feature.object_type==='node')return this.selectNode(feature.object_id);
  NS.setState({selected:null,selectedFeature:featureId,hoveredFeature:null,selectionEpoch:S.selectionEpoch+1});
  NS.UI.hideNodeLegend();NS.FeaturePanel.open(featureId);
 },
 focusFeature(featureId){
  const f=DB.features[featureId];if(!f)return;
  if(f.object_type==='building'){
   const b=DB.buildings[f.object_id];if(!b)return;
   if(S.timeline<(b.phase_start||0)+.06){NS.setState({timeline:Math.min(1,(b.phase_start||0)+.16),timelinePulse:S.timelinePulse+1});NS.UI.renderTimeline()}
   this.engine.fly({yaw:-.55,pitch:.53,distance:Math.max(1700,Math.min(2700,b.width*6)),target:{x:b.scene_x,y:b.scene_y+b.height*.35,z:b.scene_z}},1.35);
  }else if(f.object_type==='road'){
   const pts=DB.roadPoints[f.object_id]||[];if(!pts.length)return;const q=pts[Math.floor(pts.length/2)];
   this.engine.fly({yaw:this.engine.cam.yaw,pitch:.55,distance:1250,target:{x:q.scene_x,y:q.scene_y,z:q.scene_z}},1.1);
  }
 },
 startBuildingExplore(){
  this.setSite('huajiang',false);
  NS.setState({timeline:.99,timelinePulse:S.timelinePulse+1});NS.UI.renderTimeline();this.selectSpatialFeature('building:b_yundu_main');this.focusFeature('building:b_yundu_main');
  NS.UI.toast('探索开始 · 现在可以直接点击地图中的建筑及道路');
 },
 focusNode(id){
  const n=DB.nodes[id];if(!n)return;let distance=1100;
  if(['tourism_cluster','village','service_area'].includes(n.category))distance=1700;
  if(n.id==='fast_core')distance=1900;
  if(n.id==='fast_town')distance=3600;
  if(n.id==='bridge_core')distance=2800;
  if(n.id==='xiaohuajiang_village'||n.id==='keli_village')distance=2100;
  const yawHint=n.id.startsWith('xh_')||n.id==='xiaohuajiang_village'?2.32:n.id.startsWith('keli')?-.72:this.engine.cam.yaw-.08;
  this.engine.fly({yaw:yawHint,pitch:.49,distance,target:{x:n.scene_x,y:n.scene_y+55,z:n.scene_z}},1.18);
 },
 measure(type){
  if(S.site!=='huajiang')this.setSite('huajiang');NS.setState({measure:type,mode:'structure'});NS.UI.renderRail();
  /* V35/W3 · F05：同一 HUD 内并列「公开工程指标」与「场景计算值」，避免 625 m 被误读为实测 */
  const hud=document.getElementById('measureHud'),G=NS.BridgeGeom,d=G?G.deckY-G.waterY:null,scene=type==='625'?(d==null?'—':Math.round(d)+' m'):(G?Math.round(G.mainSpan)+' m':'—');
  document.getElementById('measureValue').textContent=type==='625'?'625 m':'1420 m';
  document.getElementById('measureLabel').textContent=type==='625'?'桥面高差 · 公开口径':'主桥跨径 · 公开口径';
  if(hud)hud.setAttribute('title','公开口径，非场景实测');hud.classList.add('is-visible');clearTimeout(this.mt);this.mt=setTimeout(()=>hud.classList.remove('is-visible'),4400);
  this.engine.temporalPulse(S.timeline,.5);this.engine.fly(type==='625'?{yaw:.08,pitch:.34,distance:2750,target:{x:0,y:300,z:0}}:{yaw:.2,pitch:.51,distance:3550,target:{x:0,y:650,z:0}},1.25)
 },
 playQuiet(){if(S.site!=='fast')this.setSite('fast');NS.setState({showQuiet:true,mode:'radiation'});NS.UI.renderRail();this.engine.fly({yaw:-.72,pitch:.82,distance:7200,target:{x:0,y:90,z:0}},1.55);NS.UI.toast('电磁宁静区 · 5 / 10 / 30 km 空间场')},
 startTimelineFocus(){document.body.classList.add('v50-timeline');NS.UI.toast('时间轴已打开 · 拖动滑块推演建设时序')},closeTimelineFocus(){document.body.classList.remove('v50-timeline')},
 onTimelineScrub(v,prev){this.engine.temporalPulse(v,Math.abs(v-prev));},
 toggleStory(){if(NS.Drive?.active)return;if(S.story){clearTimeout(this.storyTimer);NS.setState({story:false});NS.UI.toast('故事播放已暂停');return}NS.setState({story:true,storyIndex:0});this.playStoryChapter(0)},
 playStoryChapter(i){
  const ch=DB.stories[i];if(!ch){NS.setState({story:false});return}
  NS.setState({storyIndex:i});this.setSite(ch.site_id,false);const a=ch.action||{};
  if(a.mode)NS.setState({mode:a.mode});if(a.quiet)NS.setState({showQuiet:true});if(a.measure)NS.setState({measure:a.measure});
  if(a.selected)this.selectNode(a.selected,{focus:false,legend:true});
  if(typeof a.timeline==='number'){NS.setState({timeline:a.timeline,timelinePulse:S.timelinePulse+1});this.engine.temporalPulse(a.timeline,.8)}
  const target=a.selected&&DB.nodes[a.selected]?{x:DB.nodes[a.selected].scene_x,y:DB.nodes[a.selected].scene_y+50,z:DB.nodes[a.selected].scene_z}:ch.site_id==='fast'?{x:2500,y:180,z:1800}:ch.site_id==='huajiang'?{x:80,y:350,z:0}:{x:0,y:0,z:0};
  this.engine.fly({...ch.camera,target},1.7);document.getElementById('hudTitle').textContent=ch.title;document.getElementById('hudSub').textContent=ch.subtitle;NS.UI.renderRail();NS.UI.renderTimeline();NS.UI.renderInspector();
  clearTimeout(this.storyTimer);this.storyTimer=setTimeout(()=>{if(NS.state.story)this.playStoryChapter(i+1)},5600)
 }
};NS.App=App;addEventListener('DOMContentLoaded',()=>App.init())
})(window.SpatialApp=window.SpatialApp||{});
