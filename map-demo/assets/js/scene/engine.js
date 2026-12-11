(function(NS){'use strict';
const M=NS.Math3D,DB=NS.DB,S=NS.state;
const PAL=Object.freeze({
  skyTop:'#0b1622',skyMid:'#0e1c2a',far:'#13293a',horizon:'#1a3346',cliffHi:'#2f5a70',
  near:'#1f4054',water:'#0d2b3a',waterMid:'#123a4a',reflection:'#6de8ff',
  steel:'#dfe7ec',steelDark:'#8fa0a8',steelShadow:'#0a1a24',
  // E-1 bridge material: warm neutral deck surface vs cold steel superstructure gives the
  // boom close-up a distinct steel/deck luma split instead of one pale band.
  deck:'#b9b2a3',deckEdge:'#fff8e6',
  wall:'#c9d3da',roof:'#9fb0bb',roofLit:'#e9eff3',wallShadow:'#2f3f49',
  terrainBands:['#16303f','#1f4054','#2b5468','#3f6c80'],
  fogNear:1200,fogFar:5200,fogMax:.55
});
NS.ScenePalette=PAL;

// J5.1 / E10: five maturity stages (0/25/50/75/100 % timeline) must be readable at a
// glance. These stops keep one cinematic grade (golden survey haze -> deep blue night)
// but spread sky, fog, landform, accent and sun intensity well past the "barely changed"
// threshold. All values are interpolated in rgb so canvas and WebGL agree.
const MAT={
 keys:['skyTop','skyMid','far','horizon','cliffHi','fog','terrainLow','terrainHigh','accent','hot','water','waterMid','band0','band1','band2','band3'],
 // V35 E-1/E-2 night readability: band0..band3 are explicit elevation-band anchors used
 // after the atmospheric pass. They keep the four DEM bands separable at night, where a
 // pure exposure/fog model collapsed every band into one luma bucket (MA-01b/MA-02/LOD-02).
 stops:[
  ['#3d5a6a','#4d6c7a','#7b8f8c','#c9a06a','#7fa39b','#dccfa9','#8f8f6e','#d8c49a','#ffe2b0','#ffd08c','#4a8a80','#6fa090','#5b6a5a','#8c9070','#a99b76','#e8d6a6'],
  ['#2b4a61','#3a5c72','#537a8c','#a98a62','#6a8f86','#b7b7a8','#6f8f7c','#a7ae93','#a8ecff','#ffc07a','#3a7a75','#5a8a80','#4a5a52','#6f7f68','#96a37e','#bfb894'],
  ['#1d374b','#2b4860','#3e6274','#8a7d70','#4f7472','#8f9c98','#547a70','#889580','#86dcf8','#ffad62','#2b6568','#44716d','#33474a','#4c6158','#6e7f68','#93a07e'],
  ['#112536','#1c3348','#2b4a5c','#6a747e','#3a5c60','#677e84','#3a5f63','#6a7c75','#62c6e6','#f59649','#1c5158','#30575c','#243647','#34505a','#4f6a6c','#748a76'],
  ['#05101c','#0b1d2e','#16303f','#4a5d6b','#25424a','#2d4652','#22424c','#4a5d63','#43aac9','#dd7f30','#0d3b45','#1c4149','#111d23','#33505a','#789288','#c3cda8']
 ],
 sun:[1.0,.82,.66,.50,.34],tintMix:[.30,.38,.46,.54,.62],haze:[.16,.19,.22,.25,.28],
 exposure:[1.14,1.04,.94,.84,.78],fogMax:[.55,.50,.44,.34,.26]
};
const maturityAt=t=>{
 const f=M.clamp(t,0,1)*4,i=Math.min(3,Math.floor(f)),q=f-i,edge=i>3?3:i;
 const A=MAT.stops[i],B=MAT.stops[Math.min(4,i+1)],out={};
 for(let k=0;k<MAT.keys.length;k++)out[MAT.keys[k]]=q>0?M.mix(A[k],B[k],q):A[k];
 out.sun=MAT.sun[i]+((MAT.sun[i+1]??MAT.sun[i])-MAT.sun[i])*q;
 out.exposure=MAT.exposure[i]+((MAT.exposure[i+1]??MAT.exposure[i])-MAT.exposure[i])*q;
 out.tintMix=MAT.tintMix[i]+((MAT.tintMix[i+1]??MAT.tintMix[i])-MAT.tintMix[i])*q;
 out.haze=MAT.haze[i]+((MAT.haze[i+1]??MAT.haze[i])-MAT.haze[i])*q;
 out.fogMax=MAT.fogMax[i]+((MAT.fogMax[i+1]??MAT.fogMax[i])-MAT.fogMax[i])*q;
 out.phase=M.clamp(t,0,1);
 return out;
};
const Maturity={at:maturityAt,stage:()=>Math.min(4,Math.round(S.timeline*4)),stopAt:i=>maturityAt(i*.25)};
NS.SceneMaturity=Maturity;

class Engine{
 constructor(canvas){
  this.c=canvas;this.ctx=canvas.getContext('2d',{alpha:true});this.glTerrain=NS.CinematicTerrain3D?new NS.CinematicTerrain3D(document.getElementById('cinematicTerrainCanvas')):null;this.quality="balanced";this.dpr=Math.min(1.55,devicePixelRatio||1);
  this.cam=JSON.parse(JSON.stringify(S.camera));this.targetCam=null;this.mouse={down:false,x:0,y:0,moved:false};this.time=0;this.nodeScreens=[];this.buildingScreens=[];this.roadScreens=[];this._tqPts=[];this._tqDep=[];this._tqBox=[];this._tqColor=[];this._tqMaxY=[];this._tqN=0;this._frame=0;this._terrainFrameId=-1;this._labelRects=[];this._blockRects=[];this._roadLabelQueue=[];this._roadLabelCount=0;this._hudRects=null;this._hudAt=0;this._hudBottom=0;this.hovered=null;this.timelineShock=0;this.temporalWave=0;this.temporalDirection=1;this.lastPulse=S.timelinePulse;this.lastInteraction=performance.now();
  this.bind();this.resize();NS.onState((s,p)=>{if('timelinePulse' in p){this.timelineShock=1;this.lastPulse=p.timelinePulse}});requestAnimationFrame(t=>this.loop(t));
 }
 bind(){
  addEventListener('resize',()=>this.resize());
  this.c.addEventListener('pointerdown',e=>{if(NS.Drive?.active)return;this.lastInteraction=performance.now();this.mouse.down=true;this.mouse.x=e.clientX;this.mouse.y=e.clientY;this.mouse.moved=false;this.c.setPointerCapture(e.pointerId)});
  this.c.addEventListener('pointermove',e=>{if(NS.Drive?.active)return;const dx=e.clientX-this.mouse.x,dy=e.clientY-this.mouse.y;if(this.mouse.down){if(Math.abs(dx)+Math.abs(dy)>3)this.mouse.moved=true;this.cam.yaw-=dx*.006;this.cam.pitch=M.clamp(this.cam.pitch+dy*.004,.18,1.38);this.mouse.x=e.clientX;this.mouse.y=e.clientY}else this.hover(e)});
  this.c.addEventListener('pointerup',e=>{this.mouse.down=false;try{this.c.releasePointerCapture(e.pointerId)}catch(_){}});
  this.c.addEventListener('wheel',e=>{if(NS.Drive?.active){e.preventDefault();return}this.lastInteraction=performance.now();e.preventDefault();this.cam.distance=M.clamp(this.cam.distance*Math.exp(e.deltaY*.001),520,22000)},{passive:false});
  this.c.addEventListener('click',e=>{if(NS.Drive?.active)return;if(!this.mouse.moved)this.pick(e)});
 }
 setQuality(quality){this.quality=quality==="detailed"?"detailed":"balanced";this.dpr=Math.min(this.quality==="detailed"?2:1.4,devicePixelRatio||1);this.resize()}
 resize(){const r=this.c.getBoundingClientRect();this.w=Math.max(1,r.width);this.h=Math.max(1,r.height);this.c.width=Math.round(this.w*this.dpr);this.c.height=Math.round(this.h*this.dpr);this.ctx.setTransform(this.dpr,0,0,this.dpr,0,0)}
 temporalPulse(v,delta=.2){this.timelineShock=1;this.temporalWave=1;this.temporalDirection=v>=(this._lastTimeline??v)?1:-1;this._lastTimeline=v;const kick=M.clamp(delta*180,8,65);this.cam.target.y+=this.temporalDirection*kick;this.lastInteraction=performance.now()}
 fly(cam,duration=1.35){this.lastInteraction=performance.now();this.targetCam={from:JSON.parse(JSON.stringify(this.cam)),to:{...cam,target:{...cam.target}},t:0,d:duration}}
 update(dt){
  if(NS.Drive?.active){if(NS.Drive.route)NS.Drive.advance(dt);return;}
  if(NS.Boat?.active){NS.Boat.advance(dt);return;}
  if(this.targetCam){this.targetCam.t+=dt;const q=M.ease(Math.min(1,this.targetCam.t/this.targetCam.d)),a=this.targetCam.from,b=this.targetCam.to;['yaw','pitch','distance'].forEach(k=>this.cam[k]=M.lerp(a[k],b[k],q));['x','y','z'].forEach(k=>this.cam.target[k]=M.lerp(a.target[k],b.target[k],q));if(q>=1)this.targetCam=null}
  this.timelineShock=Math.max(0,this.timelineShock-dt*1.8);this.temporalWave=Math.max(0,this.temporalWave-dt*1.35);if(!this.targetCam&&S.entered&&performance.now()-this.lastInteraction>6500){this.cam.yaw+=dt*.006*Math.sin(this.time*.18);this.cam.pitch+=dt*.0015*Math.sin(this.time*.11)}
 }
 loop(ts){const dt=Math.min(.05,(ts-(this.last||ts))/1000);this.last=ts;this.time+=dt;if(!NS.FastGame?.active&&!NS.RelationGame?.openState){try{this.update(dt);NS.PhysicsLab?.tick(dt)}catch(err){this.renderFailure(err)}if(ts-(this._lastPaint||0)>(NS.Drive?.active&&this.glTerrain?.ready?17:34)){this._lastPaint=ts;try{this.render()}catch(err){this.renderFailure(err)}}}requestAnimationFrame(t=>this.loop(t))}
 theme(){const base=DB.themes[S.theme]||DB.themes.nebula;
  if(S.theme!=='cinema')return base;
  const k=Math.round(S.timeline*20);if(this._themeMat&&this._themeMat.k===k)return this._themeMat.t;
  const m=Maturity.at(S.timeline);
  const t={...base,palette:{...base.palette,accent:m.accent,hot:m.hot}};
  this._themeMat={k,t};return t;}
 timeline(){if(S.site==='overview'){const a=DB.timelineState('fast',S.timeline),b=DB.timelineState('huajiang',S.timeline);return{year_label:`${a.year_label} / ${b.year_label}`,title:'双区域演化',subtitle:'道路与基础设施同步变化',infrastructure:(a.infrastructure+b.infrastructure)/2,roads:(a.roads+b.roads)/2,buildings:(a.buildings+b.buildings)/2,flow:(a.flow+b.flow)/2,atmosphere:(a.atmosphere+b.atmosphere)/2}}return DB.timelineState(S.site,S.timeline)}
 clear(){
  const ctx=this.ctx,T=this.theme(),tl=this.timeline();if(this.glTerrain?.active(S.site)&&!NS.Drive?.active){ctx.clearRect(0,0,this.w,this.h);return}
  // E07: sky + haze + glow are six full-screen gradients. Build them once per theme/size on an
  // offscreen layer and blit it, instead of re-creating gradients on every frame.
  if(S.theme==='cinema'){
   const fi=M.clamp(S.timeline,0,1)*4,i0=Math.min(3,Math.floor(fi)),q=fi-i0;
   ctx.drawImage(this._matSky(i0),0,0);
   if(q>0){ctx.globalAlpha=q;ctx.drawImage(this._matSky(Math.min(4,i0+1)),0,0);ctx.globalAlpha=1}
  }else{
  const atmKey=S.theme+'|'+this.w+'x'+this.h+'|'+(S.theme==='dark'?Math.round(tl.atmosphere*20):'');
  let layer=this._skyCache?.[atmKey];
  if(!layer){
    layer=document.createElement('canvas');layer.width=this.w;layer.height=this.h;
    const lc=layer.getContext('2d');
    if(S.theme==='cinema'){
      const sky=lc.createLinearGradient(0,0,0,this.h);
      sky.addColorStop(0,PAL.skyTop);sky.addColorStop(.38,PAL.skyMid);sky.addColorStop(.62,PAL.far);
      sky.addColorStop(.82,PAL.horizon);sky.addColorStop(1,PAL.cliffHi);
      lc.fillStyle=sky;lc.fillRect(0,0,this.w,this.h);
      const haze=lc.createLinearGradient(0,this.h*.40,0,this.h*.96);
      haze.addColorStop(0,'rgba(19,41,58,0)');haze.addColorStop(.52,'rgba(19,41,58,.62)');haze.addColorStop(1,'rgba(31,64,84,.30)');
      lc.fillStyle=haze;lc.fillRect(0,this.h*.40,this.w,this.h*.56);
      const glow=lc.createRadialGradient(this.w*.5,this.h*.30,0,this.w*.5,this.h*.30,Math.max(this.w,this.h)*.62);
      glow.addColorStop(0,'rgba(109,232,255,.055)');glow.addColorStop(1,'rgba(0,0,0,0)');
      lc.fillStyle=glow;lc.fillRect(0,0,this.w,this.h);
      const sun=lc.createRadialGradient(this.w*.78,this.h*.18,2,this.w*.78,this.h*.18,Math.max(150,this.w*.42));
      sun.addColorStop(0,'rgba(233,203,146,.13)');sun.addColorStop(.2,'rgba(240,201,138,.055)');sun.addColorStop(1,'rgba(240,201,138,0)');
      lc.fillStyle=sun;lc.fillRect(0,0,this.w,this.h);
    }else{
      const g=lc.createLinearGradient(0,0,this.w,this.h);g.addColorStop(0,T.gradient[0]);g.addColorStop(.42,M.mix(T.gradient[0],T.gradient[1],.68));g.addColorStop(.74,M.mix('#02050c',T.gradient[2]||T.palette.accent,.18+tl.atmosphere*.1));g.addColorStop(1,T.gradient[T.gradient.length-1]);lc.fillStyle=g;lc.fillRect(0,0,this.w,this.h);
      const radial=lc.createRadialGradient(this.w*.35,this.h*.24,0,this.w*.35,this.h*.24,Math.max(this.w,this.h)*.7);radial.addColorStop(0,M.rgba(T.palette.accent,.09+.09*tl.atmosphere));radial.addColorStop(1,'rgba(0,0,0,0)');lc.fillStyle=radial;lc.fillRect(0,0,this.w,this.h);
      if(S.theme==='daylight'){
        const sx=this.w*.77,sy=this.h*.19,rad=Math.max(150,this.w*.45);
        const light=lc.createRadialGradient(sx,sy,2,sx,sy,rad);
        light.addColorStop(0,'rgba(255,230,181,.23)');light.addColorStop(.15,'rgba(249,213,159,.11)');light.addColorStop(1,'rgba(242,199,146,0)');
        lc.fillStyle=light;lc.fillRect(0,0,this.w,this.h);
        const air=lc.createLinearGradient(0,this.h*.40,0,this.h*.96);
        air.addColorStop(0,'rgba(208,213,190,0)');air.addColorStop(.44,'rgba(206,206,187,.075)');air.addColorStop(1,'rgba(3,17,23,.08)');
        lc.fillStyle=air;lc.fillRect(0,this.h*.40,this.w,this.h*.60);
      }
    }
    this._skyCache=this._skyCache||{};this._skyCache[atmKey]=layer;
    if(Object.keys(this._skyCache).length>6){for(const k of Object.keys(this._skyCache))if(k!==atmKey)delete this._skyCache[k]}
  }
  ctx.drawImage(layer,0,0);
  }
  // cinematic stars / atmospheric points (time-varying, kept on the live context)
  ctx.save();ctx.globalAlpha=S.theme==='cinema'?.05:(S.theme==='daylight'?.015:(.13+.12*tl.atmosphere));ctx.fillStyle='#fff';for(let i=0;i<42;i++){const x=(i*137.7+Math.sin(i*9.1)*231)%this.w,y=(i*83.3+Math.cos(i*2.3)*171)%Math.max(80,this.h*.58);ctx.fillRect(x,y,1+(i%7===0),1)}ctx.restore();
  if(this.timelineShock>0){ctx.save();ctx.globalAlpha=this.timelineShock*.11;ctx.fillStyle=T.palette.accent;ctx.fillRect(0,0,this.w,this.h);ctx.restore()}if(this.temporalWave>0){const r=(1-this.temporalWave)*Math.hypot(this.w,this.h)*.72+40;ctx.save();ctx.globalAlpha=this.temporalWave*.48;ctx.strokeStyle=T.palette.hot;ctx.lineWidth=1.5+this.temporalWave*2;ctx.shadowColor=T.palette.accent;ctx.shadowBlur=24;ctx.beginPath();ctx.ellipse(this.w*.5,this.h*.72,r,r*.28,0,0,Math.PI*2);ctx.stroke();ctx.restore()}
 }

 // J5.1: one cached sky plate per maturity stop, cross-faded at render time so the
 // five states read as a continuous film grade instead of a hard re-skin.
 _matSky(i){this._mSky=this._mSky||{};const key=i+'|'+this.w+'x'+this.h;let L=this._mSky[key];
  if(!L){L=document.createElement('canvas');L.width=this.w;L.height=this.h;const lc=L.getContext('2d');
   const m=Maturity.stopAt(i),h=this.h,w=this.w;
   const sky=lc.createLinearGradient(0,0,0,h);
   sky.addColorStop(0,m.skyTop);sky.addColorStop(.38,m.skyMid);sky.addColorStop(.62,m.far);
   sky.addColorStop(.82,m.horizon);sky.addColorStop(1,m.horizon);
   lc.fillStyle=sky;lc.fillRect(0,0,w,h);
   const haze=lc.createLinearGradient(0,h*.40,0,h*.96);
   haze.addColorStop(0,M.rgba(m.fog,0));haze.addColorStop(.52,M.rgba(m.fog,.30+m.haze*.9));haze.addColorStop(1,M.rgba(m.accent,.08+m.haze*.16));
   lc.fillStyle=haze;lc.fillRect(0,h*.40,w,h*.56);
   const glow=lc.createRadialGradient(w*.5,h*.30,0,w*.5,h*.30,Math.max(w,h)*.62);
   glow.addColorStop(0,M.rgba(m.accent,.05+.10*m.sun));glow.addColorStop(1,M.rgba(m.accent,0));
   lc.fillStyle=glow;lc.fillRect(0,0,w,h);
   const sun=lc.createRadialGradient(w*.78,h*.18,2,w*.78,h*.18,Math.max(150,w*.42));
   sun.addColorStop(0,M.rgba(m.hot,.10+.16*m.sun));sun.addColorStop(.2,M.rgba(m.hot,.04+.07*m.sun));sun.addColorStop(1,M.rgba(m.hot,0));
   lc.fillStyle=sun;lc.fillRect(0,0,w,h);
   this._mSky[key]=L;
   const ks=Object.keys(this._mSky);if(ks.length>8)for(const k of ks)if(k!==key)delete this._mSky[k];
  }
  return L}
 proj(p){const q=M.project(p,this.cam,this.w,this.h);if(q&&this.w<700&&NS.PhysicsLab?.openState)q.y-=this.h*.18;return q}
 // Canvas compatibility adapter: approximate visible projected shapes, not 3D ray casting.
 hull(points){const a=points.filter(Boolean).map(p=>({x:p.x,y:p.y,z:p.z})).sort((p,q)=>p.x-q.x||p.y-q.y);if(a.length<3)return[];const cross=(o,p,q)=>(p.x-o.x)*(q.y-o.y)-(p.y-o.y)*(q.x-o.x),lo=[],up=[];for(const p of a){while(lo.length>1&&cross(lo[lo.length-2],lo[lo.length-1],p)<=0)lo.pop();lo.push(p)}for(let i=a.length-1;i>=0;i--){const p=a[i];while(up.length>1&&cross(up[up.length-2],up[up.length-1],p)<=0)up.pop();up.push(p)}lo.pop();up.pop();return lo.concat(up)}
 buildingShape(b,growth){const a=b.rotation||0,h=Math.max(1,b.height*growth),corners=[];for(const y of [b.scene_y,b.scene_y+h])for(const xx of [-.5,.5])for(const zz of [-.5,.5]){const o=M.rotateXZ(b.width*xx,b.depth*zz,a);corners.push(this.proj({x:b.scene_x+o.x,y,z:b.scene_z+o.z}))}if(corners.some(p=>!p))return null;const hull=this.hull(corners);if(hull.length<3)return null;return{polygon:hull,depth:Math.min(...corners.map(p=>p.z)),id:'building:'+b.id}}
 drawFeatureOutline(f,color){if(!f||!f.polygon)return;const ctx=this.ctx;ctx.save();ctx.beginPath();f.polygon.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.closePath();ctx.strokeStyle=color;ctx.lineWidth=2;ctx.shadowColor=color;ctx.shadowBlur=15;ctx.stroke();ctx.fillStyle='rgba(255,255,255,.04)';ctx.fill();ctx.restore()}

 line(points,style,width=1,dash=[]){const ps=points.map(p=>this.proj(p)).filter(Boolean);if(ps.length<2)return;const ctx=this.ctx;ctx.save();ctx.beginPath();ctx.moveTo(ps[0].x,ps[0].y);for(let i=1;i<ps.length;i++)ctx.lineTo(ps[i].x,ps[i].y);ctx.strokeStyle=style;ctx.lineWidth=width;ctx.setLineDash(dash);ctx.stroke();ctx.restore()}
 poly(points,fill,stroke,width=1){const ps=points.map(p=>this.proj(p));if(ps.some(x=>!x))return;const ctx=this.ctx;ctx.beginPath();ctx.moveTo(ps[0].x,ps[0].y);for(let i=1;i<ps.length;i++)ctx.lineTo(ps[i].x,ps[i].y);ctx.closePath();ctx.fillStyle=fill;ctx.fill();if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=width;ctx.stroke()}}
 circle3(center,r,y,color,width=1,alpha=1,segments=96){const pts=[];for(let i=0;i<=segments;i++){const a=i/segments*Math.PI*2;pts.push({x:center.x+Math.cos(a)*r,y,z:center.z+Math.sin(a)*r})}this.ctx.save();this.ctx.globalAlpha=alpha;this.line(pts,color,width);this.ctx.restore()}
 terrainHeight(site,x,z){const t=DB.terrain[site];if(!t||!t.n)return 0;const N=t.n,sm=t.samples;let best=sm[0],bd=Infinity;const span=Math.max(1,N-1),minX=sm[0][0],maxX=sm[N-1][0],minZ=sm[0][2],maxZ=sm[(N-1)*N][2];const gx=Math.round(M.clamp((x-minX)/(maxX-minX),0,1)*span),gz=Math.round(M.clamp((z-minZ)/(maxZ-minZ),0,1)*span);const p=sm[gz*N+gx];return p?p[1]:0}
 // V35 P1-D: single bilinear ground sampler used by every object that must sit on the
 // terrain (buildings, piers, towers). Nearest-neighbour sampling moved objects by up
 // to 70 m on this 100 m grid; bilinear keeps |baseY - terrain| inside the 2 m gate.
 terrainBilinear(site,x,z){const t=DB.terrain[site];if(!t||!t.n)return 0;const N=t.n,sm=t.samples,
   minX=sm[0][0],maxX=sm[N-1][0],minZ=sm[0][2],maxZ=sm[(N-1)*N][2],span=N-1;
  const fx=M.clamp((x-minX)/(maxX-minX),0,1)*span,fz=M.clamp((z-minZ)/(maxZ-minZ),0,1)*span;
  const x0=Math.floor(fx),z0=Math.floor(fz),x1=Math.min(span,x0+1),z1=Math.min(span,z0+1),tx=fx-x0,tz=fz-z0;
  const h=(i,j)=>sm[j*N+i][1],a=h(x0,z0),b=h(x1,z0),c=h(x0,z1),d=h(x1,z1);
  return (a*(1-tx)+b*tx)*(1-tz)+(c*(1-tx)+d*tx)*tz}
 // Height of the terrain as actually rendered: the Huajiang DEM is re-shaped by the
 // river landform and the road cut, so object bases must sample that composite, not raw DEM.
 groundY(site,x,z){
  // DEM/cut/river samplers are static per site; memoise so building + plinth draws do not
  // re-run three samplers per corner per frame (measured 40ms -> 144ms per frame without).
  const cache=this._groundCache||(this._groundCache=new Map());
  const key=site+'|'+x.toFixed(2)+'|'+z.toFixed(2);
  const hit=cache.get(key);
  if(hit!==undefined)return hit;
  let y=this.terrainBilinear(site,x,z);
  if(site==='huajiang'&&NS.HuajiangRiver&&NS.BridgeRoadClearanceV30)
   y=NS.BridgeRoadClearanceV30.height(x,z,NS.HuajiangRiver.landHeight(x,z,y));
  cache.set(key,y);
  return y}

 // V34: clip terrain patches against the actual perspective near plane. Before
 // this change, one vertex behind the camera caused an entire mountain quad to
 // vanish; this is particularly destructive for low-elevation cockpit views.
 clipTerrainNear(poly,near=9){
  const pose=this.cam.pose;if(!pose)return poly;
  const eye=pose.eye,forward=M.norm({x:pose.look.x-eye.x,y:pose.look.y-eye.y,z:pose.look.z-eye.z});
  const d=p=>(p.x-eye.x)*forward.x+(p.y-eye.y)*forward.y+(p.z-eye.z)*forward.z-near;
  const out=[];
  for(let i=0;i<poly.length;i++){
   const a=poly[i],b=poly[(i+1)%poly.length],da=d(a),db=d(b);
   if(da>=0)out.push(a);
   if((da<0&&db>=0)||(da>=0&&db<0)){
    const t=da/(da-db);out.push({x:M.lerp(a.x,b.x,t),y:M.lerp(a.y,b.y,t),z:M.lerp(a.z,b.z,t)});
   }
  }
  return out;
 }
 renderTerrain(site){
  if(site==='overview'){this.clear();return;}
  const t=DB.terrain[site];if(!t)return;
  const T=this.theme(),N=t.n,sm=t.samples,ctx=this.ctx,cinema=S.theme==='cinema';
  const targetCells=this.quality==='detailed'?6800:5200;
  const step=Math.max(1,Math.ceil((N-1)/Math.sqrt(targetCells)));
  // E07: the terrain is static height data with a fixed sun. Shading, bands and self-shadow
  // are camera independent, so cache them per site/theme/quality and only project per frame.
  const mat=Maturity.at(S.timeline);
  const ckey=site+'|'+S.theme+'|'+step+'|'+(this.quality==='detailed'?'d':'s')+'|'+N+'|m'+Math.round(S.timeline*16);
  let cache=this._terrainCache?.[ckey];
  if(!cache){
    const sun=M.norm({x:-.75,y:.66,z:.38});
    const mn=t._min??(t._min=Math.min(...sm.map(p=>p[1]))),mx=t._max??(t._max=Math.max(...sm.map(p=>p[1]))),range=Math.max(1,mx-mn);
    const quads=[];const sample=(xx,zz)=>{const at=sm[Math.max(0,Math.min(N-1,zz))*N+Math.max(0,Math.min(N-1,xx))];return at?at[1]:mn};
    for(let z=0;z<N-step;z+=step)for(let x=0;x<N-step;x+=step){
      const ids=[z*N+x,z*N+x+step,(z+step)*N+x+step,(z+step)*N+x];
      const pts=ids.map(i=>({x:sm[i][0],y:site==='huajiang'?(NS.BridgeRoadClearanceV30?.height(sm[i][0],sm[i][2],NS.HuajiangRiver?NS.HuajiangRiver.landHeight(sm[i][0],sm[i][2],sm[i][1]):sm[i][1])??sm[i][1]):sm[i][1],z:sm[i][2]}));
      const h=pts.reduce((a,v)=>a+v.y,0)/4;
      const sx=(pts[1].y-pts[0].y)/Math.max(1,pts[1].x-pts[0].x);
      const sz=(pts[3].y-pts[0].y)/Math.max(1,pts[3].z-pts[0].z);
      const normal=M.norm({x:-sx,y:1,z:-sz});
      const lambert=Math.max(0,M.dot(normal,sun)),h01=M.clamp((h-mn)/range,0,1),rawSlope=Math.hypot(sx,sz),slope=M.clamp(rawSlope/1.4,0,1);
      const sceneStep=Math.max(1,Math.hypot(pts[1].x-pts[0].x,pts[3].z-pts[0].z));
      const cx=Math.min(N-1,x+Math.floor(step/2)),cz=Math.min(N-1,z+Math.floor(step/2));
      const nearby=(sample(cx+step,cz)+sample(cx-step,cz)+sample(cx,cz+step)+sample(cx,cz-step))/4;
      const ridge=M.clamp((h-nearby)/Math.max(25,range*.075),-.8,.8);
      const dirX=-.82,dirZ=.42;let horizonBlock=0;
      for(let k=2;k<=7;k+=2){const px=cx+Math.round(dirX*step*k),pz=cz+Math.round(dirZ*step*k);
        const elev=sample(px,pz),dist=Math.max(1,k*sceneStep*.7);
        horizonBlock=Math.max(horizonBlock,(elev-h-dist*.31)/Math.max(35,range*.22));}
      const reliefShadow=M.clamp(horizonBlock,0,.75),ao=M.clamp((nearby-h)/Math.max(30,range*.11),0,.44);
      let exposed,col;
      if(cinema){
        const bands=[M.mix(mat.terrainLow,mat.terrainHigh,.06),M.mix(mat.terrainLow,mat.terrainHigh,.36),
          M.mix(mat.terrainLow,mat.terrainHigh,.66),M.mix(mat.terrainLow,mat.terrainHigh,.92)];
        exposed=bands[Math.min(3,Math.floor(h01*4))];
        const cliff=M.clamp((slope-.44)*1.7,0,.55)*(.30+.70*lambert);
        exposed=M.mix(exposed,mat.cliffHi,cliff);
        const light=M.clamp((.34+.84*Math.pow(lambert,.88)+ridge*.15-reliefShadow*.52-ao*.24)*mat.exposure,.15,1.18);
        col=M.mix('#07131b',exposed,light);
      }else{
        const natural=M.mix(T.palette.terrainLow,T.palette.terrainHigh,Math.pow(h01,.84));
        const rockAmount=M.clamp((slope-.18)*1.08,0,.62);
        exposed=M.mix(natural,'#a3aaa2',rockAmount);
        const light=M.clamp(.34+.84*Math.pow(lambert,.88)+ridge*.15-reliefShadow*.44-ao*.20,.24,1);
        col=M.mix('#1e3530',exposed,light);
      }
      quads.push({pts,col,slope,lambert,ridge,h01});
    }
    cache={quads,mn,mx};this._terrainCache=this._terrainCache||{};
    if(Object.keys(this._terrainCache).length>4){for(const k of Object.keys(this._terrainCache))if(k!==ckey)delete this._terrainCache[k]}
    this._terrainCache[ckey]=cache;
  }
  const farView=this.cam.distance>4200,storeOcclusion=site==='huajiang'&&!this.cam.pose;
  if(storeOcclusion){this._tqN=0;this._tqPts.length=0;this._tqDep.length=0;this._tqBox.length=0;this._tqColor.length=0;this._tqMaxY.length=0}
  if(site==='huajiang'&&!this.cam.pose)this._terrainFrameId=this._frame;
  const sky=cinema?mat.far:'#8da5a4',fogColor=cinema?M.mix(mat.far,mat.fog,.55):sky,out=[];
  for(const q of cache.quads){
    const visible=this.cam.pose?this.clipTerrainNear(q.pts):q.pts;
    if(visible.length<3)continue;
    const pr=visible.map(v=>this.proj(v));if(pr.some(v=>!v))continue;
    const b={x0:Math.min(...pr.map(p=>p.x)),x1:Math.max(...pr.map(p=>p.x)),
      y0:Math.min(...pr.map(p=>p.y)),y1:Math.max(...pr.map(p=>p.y))};
    if(this.cam.pose&&(b.x1< -8||b.x0>this.w+8||b.y1< -8||b.y0>this.h+8))continue;
    const dep=pr.reduce((a,v)=>a+v.z,0)/pr.length;
    const fog=cinema?Math.min(mat.fogMax??PAL.fogMax,Math.max(0,(dep-PAL.fogNear)/(PAL.fogFar-PAL.fogNear))*.85):M.clamp((dep-6500)/21500,0,S.theme==='cinema'?.13:.10);
    let color=M.mix(q.col,fogColor,Math.min(.60,fog));
    // E-1/E-2: re-anchor the DEM band after fog so night bands stay separable (MA-01b/02, LOD-02).
    if(cinema){const mb=[mat.band0,mat.band1,mat.band2,mat.band3],bandIdx=Math.min(3,Math.floor(q.h01*4));
      color=M.mix(color,mb[bandIdx],.18+.40*Math.min(1,S.timeline))}
    if(farView&&cinema)color=M.mix(color,'#0c1b26',.10);
    out.push({pts:visible,dep,color,slope:q.slope,lambert:q.lambert,ridge:q.ridge});
    if(storeOcclusion){const i=this._tqN++;this._tqPts[i]=visible;this._tqDep[i]=dep;this._tqBox[i]=[b.x0,b.y0,b.x1,b.y1];this._tqColor[i]=color;let my=-Infinity;for(const v of visible)if(v.y>my)my=v.y;this._tqMaxY[i]=my}
  }
  out.sort((a,b)=>b.dep-a.dep);
  ctx.globalAlpha=.95;
  const outline=ctx;outline.beginPath();let hasOutline=false;
  for(const q of out){
    this.poly(q.pts,q.color,null);
    if(!this.cam.pose&&((q.slope>.31&&q.lambert<.7)||(q.ridge>.38&&q.slope>.19))){const a=this.proj(q.pts[0]),b=this.proj(q.pts[1]);if(a&&b){outline.moveTo(a.x,a.y);outline.lineTo(b.x,b.y);hasOutline=true}}
  }
  if(hasOutline){outline.strokeStyle=cinema?'rgba(6,16,22,.30)':(S.theme==='cinema'?'rgba(22,30,33,.24)':'rgba(17,35,40,.17)');outline.lineWidth=.6;outline.stroke()}
  ctx.globalAlpha=1;
  // E02: elevation contours stay a near-view aid; far views rely on the atmospheric bands.
  if(!this.cam.pose&&(this.quality==='detailed'||this.cam.distance<4200)){
    const contourGap=site==='fast'?110:80;
    ctx.save();ctx.strokeStyle=cinema?'rgba(223,231,236,.15)':'rgba(233,241,223,.18)';ctx.lineWidth=.7;
    ctx.beginPath();let count=0;
    for(const q of out){if(count>520)break;const levels=q.pts.map(p=>p.y);const low=Math.min(...levels),high=Math.max(...levels);
      if(high-low<1e-4)continue;const base=Math.floor(low/contourGap)*contourGap;
      for(let v=base;v<=high;v+=contourGap){if(v<=low||v>=high)continue;
       const hits=[];for(let i=0;i<4;i++){const a=q.pts[i],b=q.pts[(i+1)%4];if((a.y-v)*(b.y-v)<0){const u=(v-a.y)/(b.y-a.y);hits.push(this.proj({x:a.x+(b.x-a.x)*u,y:v+1,z:a.z+(b.z-a.z)*u}))}}
       if(hits.length>=2&&hits[0]&&hits[1]){ctx.moveTo(hits[0].x,hits[0].y);ctx.lineTo(hits[1].x,hits[1].y);count++}
      }
    }
    ctx.stroke();ctx.restore();
  }
  if(!this.cam.pose&&NS.PhysicsLab?.showWire){
    const gridStep=Math.max(4,step*3);
    for(let z=0;z<N;z+=gridStep){const pts=[];for(let x=0;x<N;x+=step)pts.push({x:sm[z*N+x][0],y:sm[z*N+x][1]+3,z:sm[z*N+x][2]});this.line(pts,'rgba(180,225,226,.14)',.65)}
  }
 }

 renderOverviewTerrain(){
  // Two coordinated geological dioramas derived from the same terrain sample arrays as each site.
  // Actual survey status remains unchanged: each source is currently an illustrative heightfield.
  const ctx=this.ctx,sun=M.norm({x:-.8,y:.78,z:.48}),quads=[];
  const sites=[{id:'huajiang',cx:-1050,cz:665,scale:.345,yScale:.72,color:'#c9b290'},
               {id:'fast',cx:1010,cz:-675,scale:.173,yScale:.52,color:'#8db5a0'}];
  for(const site of sites){
   const data=DB.terrain[site.id],src=data.samples,N=data.n,step=3;
   const min=data._min??(data._min=Math.min(...src.map(v=>v[1])));
   const max=data._max??(data._max=Math.max(...src.map(v=>v[1]))),range=Math.max(1,max-min);
   const edgeR=(N-1)/2,local=(ix,iz)=>{
     const v=src[Math.max(0,Math.min(N-1,iz))*N+Math.max(0,Math.min(N-1,ix))];
     const rad=Math.hypot((ix-edgeR)/edgeR,(iz-edgeR)/edgeR);
     const mask=M.smooth(M.clamp((1.26-rad)/.36,0,1));
     return {x:site.cx+v[0]*site.scale,y:-280+mask*(56+(v[1]-min)*site.yScale),z:site.cz+v[2]*site.scale,raw:v[1]};
   };
   // E07: the diorama shading is camera independent; cache it per site and only project live.
   const okey=site.id+'|'+N;let oq=this._overQuads?.[okey];
   if(!oq){
     oq=[];
     for(let z=0;z<N-step;z+=step)for(let x=0;x<N-step;x+=step){
       const q=[local(x,z),local(x+step,z),local(x+step,z+step),local(x,z+step)];
       const dx=(q[1].y-q[0].y)/Math.max(1,q[1].x-q[0].x),dz=(q[3].y-q[0].y)/Math.max(1,q[3].z-q[0].z);
       const normal=M.norm({x:-dx,y:1,z:-dz}),light=M.clamp(.18+.96*Math.max(0,M.dot(normal,sun)),.12,1);
       const raw=q.reduce((acc,v)=>acc+v.raw,0)/4;
       const height=M.clamp((raw-min)/range,0,1),rock=M.clamp(Math.hypot(dx,dz)*.32,0,.76);
       const low=site.id==='huajiang'?'#153b46':'#21454b',high=site.id==='huajiang'?'#a2a68b':'#86aa94';
       const base=M.mix(low,high,height*.91),surface=M.mix(base,site.color,rock*.48);
       oq.push({q,color:M.mix('#112432',surface,Math.min(1,light*1.16))});
     }
     this._overQuads=this._overQuads||{};this._overQuads[okey]=oq;
   }
   for(const o of oq){
     const pp=o.q.map(v=>this.proj(v));if(pp.some(v=>!v))continue;
     quads.push({q:o.q,color:o.color,depth:pp.reduce((t,v)=>t+v.z,0)/4});
   }
  }
  quads.sort((a,b)=>b.depth-a.depth);
  for(const q of quads)this.poly(q.q,q.color,null);
  // Site-specific landmarks make the two reliefs recognizable before opening them.
  const bridgeY=60,bx=-1050,bz=665;
  this.poly([{x:bx-170,y:bridgeY,z:bz},{x:bx+170,y:bridgeY,z:bz},{x:bx+170,y:bridgeY+10,z:bz+17},{x:bx-170,y:bridgeY+10,z:bz+17}],'#d5d0b4','#f2e8cb',1);
  for(const x of [bx-120,bx+120]){
    this.line([{x,y:bridgeY,z:bz},{x,y:bridgeY+112,z:bz}],'#edf0e7',3.6);
  }
  this.line([{x:bx-180,y:bridgeY+50,z:bz},{x:bx-120,y:bridgeY+112,z:bz},{x:bx+120,y:bridgeY+112,z:bz},{x:bx+180,y:bridgeY+50,z:bz}],'#efdcad',2.1);
  const fx=1010,fz=-675;
  this.circle3({x:fx,z:fz},132,37,'#e4ece3',3,.9,72);
  for(const rad of [55,98,132])this.circle3({x:fx,z:fz},rad,37-rad*.11,'rgba(200,230,228,.58)',1,.9,60);
 }
 renderRiver(){
  // V26. Geometry uses scene-relative heights with a bridge crossing reference of 625 units.
  // The surveyed channel centerline, bathymetry and changing water levels are unavailable.
  const river=NS.HuajiangRiver;if(!river)return;
  const ctx=this.ctx,T=this.theme(),n=150,segments=[],cinema=S.theme==='cinema';
  for(let i=0;i<n;i++){
    const a=river.at(i/n),b=river.at((i+1)/n);
    const corners=[{x:a.x-a.width,y:a.y,z:a.z},{x:a.x+a.width,y:a.y,z:a.z},{x:b.x+b.width,y:b.y,z:b.z},{x:b.x-b.width,y:b.y,z:b.z}];
    const center=this.proj({x:(a.x+b.x)/2,y:(a.y+b.y)/2,z:(a.z+b.z)/2});if(!center)continue;
    segments.push({corners,depth:center.z,i,a,b});
  }
  segments.sort((a,b)=>b.depth-a.depth);
  // On WebGL terrain use real depth-tested water mesh; Canvas water is the compatible fallback.
  if(this.glTerrain?.active('huajiang')&&this.glTerrain?.waterReady)return;
  ctx.save();
  for(const s of segments){
   const k=s.i;
   if(cinema){
    // E03: bank→channel gradient + shore foam. The centre line is lighter so the channel
    // reads as water instead of a flat blue polygon.
    const a=s.a,b=s.b;
    const A=(u)=>({x:a.x-a.width+2*a.width*u,y:a.y,z:a.z});
    const B=(u)=>({x:b.x-b.width+2*b.width*u,y:b.y,z:b.z});
    const strip=(u0,u1,col)=>this.poly([A(u0),A(u1),B(u1),B(u0)],col,null);
    const rm=Maturity.at(S.timeline);
    const expo=rm.exposure||1;
    strip(0,1,M.mix('#000000',rm.water,expo*1.06));
    strip(.30,.70,M.mix('#000000',rm.waterMid,expo*1.06));
    strip(.40,.60,M.mix(rm.waterMid,rm.accent,.55));
    if(k%3===0){
     const foam='rgba(210,240,245,.30)';
     this.line([A(0),B(0)],foam,1.1);this.line([A(1),B(1)],foam,1.1);
    }
    if(k%5===0){const p={x:a.x+Math.sin(k*2.4)*a.width*.5,y:a.y+.6,z:a.z},q={x:b.x+Math.sin(k*2.4)*b.width*.4,y:b.y+.6,z:b.z};
     this.line([p,q],M.rgba(Maturity.at(S.timeline).accent,.10),.9)}
   }else{
    const tone=.5+.5*Math.sin(this.time*.16+k*.24);const col=M.mix('#184c54','#438b93',.31+.26*tone);
    this.poly(s.corners,col,null);
    if(k%3===0){const a=s.a,b=s.b,w=a.width*.72;
      const p={x:a.x+Math.sin(k*2.4)*w,y:a.y+.9,z:a.z};const q={x:b.x+Math.sin(k*2.4)*w*.7,y:b.y+.9,z:b.z};
      this.line([p,q],'rgba(183,238,227,'+(.10+.13*tone)+')',.8)}
   }
  }
  // E03: soft cast shadows from the deck and towers sit on the water surface (illustrative,
  // derived from the canonical bridge geometry, never from sun-angle simulation).
  if(!this.cam.pose&&cinema){
   const y=NS.BridgeGeom?NS.BridgeGeom.waterY+.7:25.7;
   this.poly([{x:-1445,y,z:-40},{x:1445,y,z:-40},{x:1445,y,z:40},{x:-1445,y,z:40}],'rgba(3,10,16,.30)');
   for(const tx of [-710,710])this.poly([{x:tx-30,y,z:-74},{x:tx+30,y,z:-74},{x:tx+66,y,z:74},{x:tx-66,y,z:74}],'rgba(3,10,16,.20)');
   this.line([{x:-900,y:y+.4,z:0},{x:900,y:y+.4,z:0}],M.rgba(Maturity.at(S.timeline).accent,.10),1.2);
  }
  ctx.restore();
 }

 renderBoatDock(){
  if(S.site!=='huajiang')return;
  const river=NS.HuajiangRiver;if(!river)return;
  const a=river.at(river.boardingT),edge=a.x+a.width+12,z=a.z;
  const pier=[{x:edge-15,y:a.y+1.8,z:z-34},{x:edge+64,y:a.y+1.8,z:z-34},{x:edge+64,y:a.y+1.8,z:z+34},{x:edge-15,y:a.y+1.8,z:z+34}];
  this.poly(pier,'#b0a58d','#dfdfcb',1.3);
  this.line([{x:edge+43,y:a.y+2,z:z-32},{x:edge+43,y:a.y+10,z:z-32},{x:edge+43,y:a.y+10,z:z+32},{x:edge+43,y:a.y+2,z:z+32}],'#d1dfd6',2);
  const btn=document.getElementById('v27BoatBoard');if(!btn)return;
  const screen=this.proj({x:edge+42,y:a.y+19,z});
  const visible=!!(screen&&screen.x>15&&screen.x<this.w-15&&screen.y>95&&screen.y<this.h-70);
  const hide=NS.Boat?.active||NS.Drive?.active||document.body.classList.contains('is-fast-playing');
  btn.hidden=hide||!document.body.classList.contains('is-map-entered');
  if(!btn.hidden){btn.style.left=Math.round(visible?M.clamp(screen.x,90,this.w-90):this.w*.57)+'px';
   btn.style.top=Math.round(visible?M.clamp(screen.y-29,95,this.h-155):this.h*.65)+'px';
   btn.dataset.position=visible?'world':'fallback';}
 }
 renderRiverLandmarks(){
  // Stable shoreline references make forward movement visible in a tracking camera.
  // They are illustrative river facilities, not surveyed piers or real operating sites.
  if(S.site!=='huajiang')return;
  const river=NS.HuajiangRiver,ctx=this.ctx;if(!river)return;
  const fractions=[.19,.31,.43,.57,.7,.82,.94];
  for(let i=0;i<fractions.length;i++){
    const a=river.at(fractions[i]),side=i%2?1:-1,x=a.x+side*(a.width+36),z=a.z;
    const foot={x,y:a.y-1,z},top={x,y:a.y+30+i%3*7,z},p=this.proj(top);
    if(!p||p.scale<.03)continue;
    this.line([foot,top],'rgba(239,220,167,.85)',Math.max(.8,Math.min(2,2*p.scale)));
    this.poly([{x:x-8,y:a.y+30,z:z-3},{x:x+8,y:a.y+30,z:z-3},{x:x+8,y:a.y+30,z:z+3},{x:x-8,y:a.y+30,z:z+3}],i%2?'#e7c69c':'#d3d9c4');
    if(NS.Boat?.active&&p.x>28&&p.x<this.w-28&&p.y>45&&p.y<this.h-80){ctx.save();ctx.fillStyle='rgba(243,242,219,.8)';ctx.font='10px sans-serif';ctx.fillText('岸线观察点 '+(i+1),p.x+9,p.y-8);ctx.restore()}
  }
 }
 renderBoat(){if(!NS.Boat?.active)return;const boat=NS.Boat;
  if(boat.mode==='first'){
    const ctx=this.ctx,w=this.w,h=this.h;ctx.save();
    const y=h*.89;ctx.fillStyle='#e2e9df';ctx.strokeStyle='#7faab2';ctx.lineWidth=2;
    ctx.beginPath();ctx.moveTo(w*.31,h);ctx.lineTo(w*.39,y);ctx.quadraticCurveTo(w*.5,h*.80,w*.61,y);ctx.lineTo(w*.69,h);ctx.closePath();ctx.fill();ctx.stroke();
    ctx.fillStyle='#27535d';ctx.fillRect(w*.445,h*.91,w*.11,h*.018);
    ctx.strokeStyle='rgba(223,244,238,.72)';ctx.lineWidth=3;ctx.beginPath();ctx.moveTo(w*.39,y);ctx.quadraticCurveTo(w*.5,h*.805,w*.61,y);ctx.stroke();ctx.restore();return;
  }
  const u=boat.progress,p=NS.HuajiangRiver.at(u),q=NS.HuajiangRiver.at(Math.min(1,u+.006)),forward=M.norm({x:q.x-p.x,y:0,z:q.z-p.z}),side=M.norm({x:forward.z,y:0,z:-forward.x});
  const point=(f,s,h)=>({x:p.x+forward.x*f+side.x*s,y:p.y+h,z:p.z+forward.z*f+side.z*s});
  // Non-bathymetric tour vessel concept model. All part lengths are scene units.
  const wobble=Math.sin(this.time*.9)*.11;
  const bottom=[point(16,-4,wobble-1),point(20,0,wobble-1),point(16,4,wobble-1),point(-17,6,wobble-1),point(-21,0,wobble-1),point(-17,-6,wobble-1)];
  const top=[point(18,-6,wobble+2.4),point(22,0,wobble+2.4),point(18,6,wobble+2.4),point(-17,7,wobble+2.4),point(-21,0,wobble+2.4),point(-17,-7,wobble+2.4)];
  for(let i=0;i<top.length;i++){const j=(i+1)%top.length;
    this.poly([bottom[i],bottom[j],top[j],top[i]],i%2?'#8eaaad':'#e2e7df','#4b7c85',.9);
  }
  this.poly(top,'#e7eadf','#b6c6c1',1.5);
  const wallL=[point(-9,-5,3.4),point(7,-5,3.4),point(7,-5,10),point(-9,-5,10)];
  const wallR=[point(-9,5,3.4),point(7,5,3.4),point(7,5,10),point(-9,5,10)];
  const roof=[point(-11,-5.7,11),point(9,-5.7,11),point(9,5.7,11),point(-11,5.7,11)];
  this.poly(wallL,'#2b5b65','#aacdd2',1);
  this.poly(wallR,'#356875','#aacdd2',1);
  this.poly([wallL[2],wallR[2],roof[2],roof[1]],'#417581','#e5f6f3',1.2);
  this.poly(roof,'#f6f4e9','#c8d9d7',1.6);
  for(const sideX of [-5.07,5.07]){
    for(const pos of [-7,-1,5]){
      const w0=point(pos-2.1,sideX,5),w1=point(pos+1.4,sideX,5),w2=point(pos+1.4,sideX,9.1),w3=point(pos-2.1,sideX,9.1);
      this.poly([w0,w1,w2,w3],'#0b394b','#c6e8e7',.95);
    }
    this.line([point(-18,sideX*1.19,5),point(18,sideX*1.19,5)],'rgba(247,251,241,.93)',1.9);
    for(const pos of [-16,-10,-4,2,8,14,17])this.line([point(pos,sideX*1.19,2.4),point(pos,sideX*1.19,5)],'#eff9f3',1.1);
  }
  this.line([point(-11,-5,11.2),point(-11,5,11.2)],'#7aadaf',1.5);
  this.poly([point(10,-5,2.9),point(17,-4.3,2.9),point(17,4.3,2.9),point(10,5,2.9)],'#d9d6c5','#f9f3dd',1);
  for(const row of [-5,0,5])this.line([point(row,-3,3.5),point(row,3,3.5)],'#beae88',1.4);
  for(let i=1;i<6;i++){const off=13+i*6;const wake=point(-off,0,.6);
     this.line([point(-off,-(3+i*2),.8),wake,point(-off,3+i*2,.8)],`rgba(208,246,236,${.36/(1+i*.25)})`,1.1)}
 }

 boxRot(b,color,heightScale=1,roof=true){
  const h=Math.max(1,b.height*heightScale),w=b.width/2,d=b.depth/2,a=b.rotation||0,y=b.scene_y,cinema=S.theme==='cinema';
  const base=[[-w,-d],[w,-d],[w,d],[-w,d]].map(([x,z])=>{const r=M.rotateXZ(x,z,a);return{x:b.scene_x+r.x,y,z:b.scene_z+r.z}});
  const top=base.map(p=>({...p,y:y+h}));
  const faces=[];for(let i=0;i<4;i++){const j=(i+1)%4,poly=[base[i],base[j],top[j],top[i]],pr=poly.map(p=>this.proj(p)).filter(Boolean);if(pr.length===4)faces.push({poly,dep:pr.reduce((s,p)=>s+p.z,0)/4,shade:.62+i*.10})}
  faces.sort((x,y)=>y.dep-x.dep);
  const wallBase=cinema?M.mix(PAL.wall,color,.10):color;
  faces.forEach(f=>this.poly(f.poly,cinema?M.mix(PAL.wallShadow,wallBase,.30+f.shade*.52):M.mix('#050812',color,f.shade),M.rgba(cinema?'#0b1a22':color,.15),.5));
  this.poly(top,cinema?M.mix(PAL.roof,PAL.roofLit,.20):M.mix(color,'#ffffff',.18),M.rgba('#ffffff',.08),.5);
  // E10: window bands carry scale at street range; they are illustrative strips, not surveyed facades.
  if(cinema&&roof&&this.cam.distance<3400&&h>=9){
   const st=Maturity.stage(),night=st>=2,winCol=night?M.rgba(st>=4?'#ffe4b4':'#ffd79a',.55+.11*st):'rgba(32,52,62,.62)';const bands=night?(h>=16?[.30,.50,.70]:[.38,.62]):(h>=16?[.34,.62]:[.46]);
   for(const frac of bands){const yy=y+h*frac;
    this.line([{x:base[0].x,y:yy,z:base[0].z},{x:base[1].x,y:yy,z:base[1].z}],winCol,night?1.7:.9);
    if(this.cam.distance<2400)this.line([{x:base[1].x,y:yy,z:base[1].z},{x:base[2].x,y:yy,z:base[2].z}],night?M.rgba('#ffcf90',.42+.06*st):'rgba(32,52,62,.44)',night?1.3:.8)}
  }
  if(roof&&['gable','pitched'].includes(b.roof_type)){const leftMid={x:(top[0].x+top[3].x)/2,y:y+h+b.depth*.22,z:(top[0].z+top[3].z)/2},rightMid={x:(top[1].x+top[2].x)/2,y:y+h+b.depth*.22,z:(top[1].z+top[2].z)/2};
   this.poly([top[0],top[1],rightMid,leftMid],cinema?M.mix(PAL.roof,PAL.roofLit,.34):M.mix(color,'#fff',.28));
   this.poly([top[3],top[2],rightMid,leftMid],cinema?M.mix('#4f636f','#22333c',.45):M.mix('#421b18',color,.34))}
 }

 renderWinged(b,growth,col){const a=b.rotation||0;const main={...b,width:b.width*.66,depth:b.depth*.66,height:b.height};this.boxRot(main,col,growth,false);for(const side of [-1,1]){const off=M.rotateXZ(side*b.width*.31,0,a),wing={...b,scene_x:b.scene_x+off.x,scene_z:b.scene_z+off.z,width:b.width*.36,depth:b.depth*.86,height:b.height*.58,rotation:a+side*.18};this.boxRot(wing,M.mix(col,'#ffffff',.08),growth,true)}const crown={x:b.scene_x,y:b.scene_y+b.height*growth+5,z:b.scene_z};this.circle3(crown,b.width*.36,crown.y,M.rgba(col,.7),1.3,.75,34)}
 renderTerraced(b,growth,col){for(let i=0;i<3;i++){const off=M.rotateXZ(0,(i-1)*b.depth*.27,b.rotation||0),q={...b,scene_x:b.scene_x+off.x,scene_z:b.scene_z+off.z,width:b.width*(1-i*.11),depth:b.depth*.43,height:b.height*(.72+i*.14),scene_y:b.scene_y+i*4};this.boxRot(q,M.mix(col,'#ffffff',i*.045),growth,true)}}
 renderCurvedHall(b,growth,col){this.boxRot({...b,height:b.height*.72},col,growth,false);const h=b.scene_y+b.height*.72*growth;for(let i=0;i<=8;i++){const q=i/8,xx=(q-.5)*b.width*.92,off=M.rotateXZ(xx,0,b.rotation||0),r=b.depth*.47*Math.sin(q*Math.PI);this.circle3({x:b.scene_x+off.x,z:b.scene_z+off.z},Math.max(3,r),h+Math.sin(q*Math.PI)*b.height*.16*growth,M.rgba(col,.42),.8,.7,18)}}
 renderConstruction(b,growth,col){this.boxRot({...b,height:b.height*.6},M.rgba(col,.4),growth,false);const h=b.height*growth;for(let y=0;y<h;y+=10){this.line([{x:b.scene_x-b.width*.6,y:b.scene_y+y,z:b.scene_z-b.depth*.6},{x:b.scene_x+b.width*.6,y:b.scene_y+y,z:b.scene_z-b.depth*.6}],M.rgba('#ffcc78',.42),.65)}for(const x of [-.55,.55])for(const z of [-.55,.55])this.line([{x:b.scene_x+b.width*x,y:b.scene_y,z:b.scene_z+b.depth*z},{x:b.scene_x+b.width*x,y:b.scene_y+h,z:b.scene_z+b.depth*z}],M.rgba('#ffcc78',.38),.7)}
 renderVillageCompound(b,growth,col){this.boxRot(b,col,growth,true);if(b.width>22){const a=b.rotation||0,o=M.rotateXZ(b.width*.38,b.depth*.34,a),annex={...b,scene_x:b.scene_x+o.x,scene_z:b.scene_z+o.z,width:b.width*.42,depth:b.depth*.52,height:b.height*.58,rotation:a+.12};this.boxRot(annex,M.mix(col,'#6e5847',.22),growth,true)}}
 renderPlinth(b,growth){
  // V35 P1-D / VA-24: footprints that straddle a slope get explicit supports instead of a
  // long retaining slab (a 78 m skirt would read as a wall). Each support runs from the
  // deck base down to its own ground sample; spacing stays under 6 scene units.
  const a=b.rotation||0,halfW=b.width*.5,halfD=b.depth*.5;
  const corners=[[-halfW,-halfD],[halfW,-halfD],[halfW,halfD],[-halfW,halfD]];
  const ground=[];let low=Infinity;
  for(const [wx,wz] of corners){const o=M.rotateXZ(wx,wz,a),g=this.groundY(S.site,b.scene_x+o.x,b.scene_z+o.z);
   ground.push(g);low=Math.min(low,g)}
  if(low>b.scene_y-.35)return;
  if(this.cam.distance>=5200)return;
  const top=b.scene_y+.4,ctx=this.ctx,pad=1;
  ctx.save();ctx.strokeStyle=M.rgba('#8fb3bd',.5);ctx.fillStyle=M.rgba('#22454f',.85);
  for(let i=0;i<4;i++){
   const [wx,wz]=corners[i],o=M.rotateXZ(wx,wz,a),g=ground[i];
   if(g>=top-.05)continue;   // uphill corner: the DEM embeds the corner, nothing to support
   const px=b.scene_x+o.x,pz=b.scene_z+o.z;
   const pTop=this.proj({x:px,y:top,z:pz}),pBot=this.proj({x:px,y:g-pad,z:pz});
   if(!pTop||!pBot)continue;
   const w=Math.max(.6,Math.min(4,pTop.scale*.5)),span=Math.min(78,Math.abs(pBot.y-pTop.y));
   ctx.beginPath();ctx.rect(pTop.x-w/2,Math.min(pTop.y,pBot.y),w,span);ctx.fill();ctx.stroke();
  }
  ctx.restore();
 }
 renderBuildings(site){
  if(site==='overview')return;this.buildingScreens=[];const T=this.theme(),tl=this.timeline(),all=DB.buildingsBySite[site]||[],draw=[],cinema=S.theme==='cinema',far=this.cam.distance>5200;
  // V35 P1-D: base every building on the rendered ground (bilinear DEM + river/cut composite)
  // without touching the DB. The DB scene_y values stay the audited source of truth; the
  // renderer snaps each structure to groundY and draws a visible plinth where the footprint
  // spans a slope, so nothing floats silently.
  for(const b0 of all){const threshold=b0.phase_start||0;if(S.timeline<threshold-.08)continue;const raw=M.clamp((S.timeline-threshold+.08)/.18,0,1),growth=M.smooth(raw)*M.clamp(tl.buildings+.35,0,1.15);
   const floorY=this.groundY(site,b0.scene_x,b0.scene_z),b=Math.abs(floorY-b0.scene_y)>0.01?{...b0,scene_y:floorY}:b0;
   const p=this.proj({x:b.scene_x,y:b.scene_y+b.height*.5*growth,z:b.scene_z});if(!p)continue;draw.push({b,depth:p.z,growth})}draw.sort((a,b)=>b.depth-a.depth);
  for(const {b,growth} of draw){if(growth>.25){const shape=this.buildingShape(b,growth);if(shape)this.buildingScreens.push(shape);
    if(shape&&this._blockRects.length<460){const xs=shape.polygon.map(pt=>pt.x),ys=shape.polygon.map(pt=>pt.y);this._blockRects.push({x:Math.min(...xs),y:Math.min(...ys),w:Math.max(...xs)-Math.min(...xs),h:Math.max(...ys)-Math.min(...ys)})}}
   if(far){
    // E06/E10 far LOD: two-tone blocks keep the silhouette and roof line without windows or supports.
    const shape=this.buildingScreens.find(f=>f.id==='building:'+b.id);
    if(shape){this.poly(shape.polygon,cinema?M.mix(PAL.wall,'#33424c',.30):T.palette.building,null);
     const t=this.proj({x:b.scene_x,y:b.scene_y+b.height*growth,z:b.scene_z});if(t)this.line([{x:b.scene_x-b.width*.5,y:b.scene_y+b.height*growth,z:b.scene_z},{x:b.scene_x+b.width*.5,y:b.scene_y+b.height*growth,z:b.scene_z}],cinema?PAL.roof:T.palette.building,1.1)}
    continue}
   this.renderPlinth(b,growth);const isVillage=b.building_type==='village_house',base=isVillage?T.palette.village:T.palette.building;let col=base;
   if(cinema)col=M.mix(PAL.wall,'#a9b6bf',.22);
   if(b.facade_style&&b.facade_style.includes('glass'))col=M.mix(cinema?PAL.wall:base,cinema?'#dfe7ec':T.palette.accent,.38);
   if(b.building_type==='container_shop')col=M.mix(cinema?PAL.wall:T.palette.hot,'#ffffff',.08);
   if(b.building_type==='restaurant')col=M.mix(cinema?PAL.wall:base,'#d39a61',.25);
   if(b.building_type==='homestay')col=M.mix(cinema?PAL.wall:base,'#d5b78e',.18);
   if(b.building_type==='tower'){this.renderTower(b,growth,col);continue}if(b.building_type==='canopy_street'){this.renderCanopyStreet(b,growth);continue}if(b.building_type==='dome'){this.renderDome(b,growth,col);continue}if(b.roof_type==='winged'){this.renderWinged(b,growth,col);continue}if(b.roof_type==='terraced'){this.renderTerraced(b,growth,col);continue}if(b.roof_type==='curved'){this.renderCurvedHall(b,growth,col);continue}if(b.building_type==='homestay_construction'){this.renderConstruction(b,growth,col);continue}if(['village_house','homestay','restaurant'].includes(b.building_type)){this.renderVillageCompound(b,growth,col);continue}this.boxRot(b,col,growth,true);
   const st=Maturity.stage();
   if(growth>.7&&b.floors>2&&this.cam.distance<2100+st*850){const night=st>=2,winCol=night?M.rgba(st>=4?'#ffe0a8':'#ffd79a',.56+.11*st):M.rgba('#ffffff',.07);
    for(let f=1;f<Math.min(b.floors,1+st+1);f++){const y=b.scene_y+b.height*growth*f/Math.min(b.floors,6);
     this.line([{x:b.scene_x-b.width*.44,y,z:b.scene_z-b.depth*.51},{x:b.scene_x+b.width*.44,y,z:b.scene_z-b.depth*.51}],winCol,night?1.6:.4)}}
  }
  const chosen=this.buildingScreens.find(f=>f.id===S.selectedFeature),hot=this.buildingScreens.find(f=>f.id===S.hoveredFeature);
  if(hot&&hot!==chosen)this.drawFeatureOutline(hot,M.rgba(T.palette.accent,.7));
  if(chosen)this.drawFeatureOutline(chosen,T.palette.hot);
  // F04: selected/hovered buildings get a label (the building layer previously had bodies but no names).
  if(cinema&&S.showLabels){const focusId=S.selectedFeature||S.hoveredFeature;if(focusId){const f=this.buildingScreens.find(x=>x.id==='building:'+focusId);const b=(DB.buildingsBySite[site]||[]).find(x=>x.id===focusId);
   if(f&&b){const xs=f.polygon.map(p=>p.x),ys=f.polygon.map(p=>p.y),cx=(Math.min(...xs)+Math.max(...xs))/2,topY=Math.min(...ys)-18;
    this.tryLabel(b.name||focusId,cx,topY,'600 11px sans-serif','rgba(238,244,251,.94)',true)}}}
 }

 renderTower(b,growth,col){const h=b.height*growth,segments=16;for(let i=0;i<segments;i++){const a=i/segments*Math.PI*2,aa=(i+1)/segments*Math.PI*2,r=b.width*.22;const q=[{x:b.scene_x+Math.cos(a)*r,y:b.scene_y,z:b.scene_z+Math.sin(a)*r},{x:b.scene_x+Math.cos(aa)*r,y:b.scene_y,z:b.scene_z+Math.sin(aa)*r},{x:b.scene_x+Math.cos(aa)*r*.72,y:b.scene_y+h,z:b.scene_z+Math.sin(aa)*r*.72},{x:b.scene_x+Math.cos(a)*r*.72,y:b.scene_y+h,z:b.scene_z+Math.sin(a)*r*.72}];this.poly(q,M.rgba(col,.58),M.rgba(col,.2),.5)}if(growth>.7){this.circle3({x:b.scene_x,z:b.scene_z},b.width*.42,b.scene_y+h*.82,col,2,.65,32);this.circle3({x:b.scene_x,z:b.scene_z},b.width*.31,b.scene_y+h,col,2,.7,32)}}
 renderDome(b,growth,col){const levels=7;for(let j=0;j<levels;j++){const q=j/(levels-1),r=b.width*.5*Math.cos(q*Math.PI*.48),y=b.scene_y+b.height*growth*Math.sin(q*Math.PI*.5);this.circle3({x:b.scene_x,z:b.scene_z},r,y,M.rgba(col,.5+.2*q),1,.75,28)}}
 renderCanopyStreet(b,growth){const T=this.theme(),a=b.rotation||0,len=b.width,w=b.depth*.5;for(let i=0;i<=26;i++){const q=i/26,x=(q-.5)*len,r=M.rotateXZ(x,0,a),c={x:b.scene_x+r.x,y:b.scene_y+b.height*growth,z:b.scene_z+r.z},side=M.rotateXZ(0,w,a);this.line([{x:c.x-side.x,y:b.scene_y,z:c.z-side.z},{x:c.x-side.x,y:c.y,z:c.z-side.z},{x:c.x+side.x,y:c.y,z:c.z+side.z},{x:c.x+side.x,y:b.scene_y,z:c.z+side.z}],M.rgba(T.palette.accent,.28),.7)}const r1=M.rotateXZ(-len*.5,0,a),r2=M.rotateXZ(len*.5,0,a);this.line([{x:b.scene_x+r1.x,y:b.scene_y+b.height*growth,z:b.scene_z+r1.z},{x:b.scene_x+r2.x,y:b.scene_y+b.height*growth,z:b.scene_z+r2.z}],T.palette.accent,2)}
 renderRoads3D(site){
  this.roadScreens=[];const roads=DB.roadsBySite[site]||[],T=this.theme(),tl=this.timeline();for(const r of roads){if(S.timeline<(r.phase_start||0)-.12&&site!=='overview')continue;const growth=site==='overview'?tl.roads:M.clamp((S.timeline-(r.phase_start||0)+.12)/.24,0,1)*M.clamp(tl.roads+.3,0,1.2),src=(DB.roadPoints[r.id]||[]),count=Math.max(2,Math.ceil(src.length*M.clamp(.18+growth,.18,1))),pts=src.slice(0,count).map(p=>({x:p.scene_x,y:p.scene_y+5,z:p.scene_z}));if(pts.length<2)continue;const screenPts=pts.map(p=>this.proj(p));if(screenPts.every(Boolean))this.roadScreens.push({id:'road:'+r.id,points:screenPts,width:r.width||10,depth:Math.min(...screenPts.map(p=>p.z))});const w=(r.width||10)*.5*Math.max(.3,growth),isHigh=r.road_class==='expressway';
   for(let i=0;i<pts.length-1;i++){const a=pts[i],b=pts[i+1],dx=b.x-a.x,dz=b.z-a.z,l=Math.hypot(dx,dz)||1,px=-dz/l*w,pz=dx/l*w;const top=[{x:a.x+px,y:a.y,z:a.z+pz},{x:a.x-px,y:a.y,z:a.z-pz},{x:b.x-px,y:b.y,z:b.z-pz},{x:b.x+px,y:b.y,z:b.z+pz}];this.poly(top,M.rgba(isHigh?'#3f6376':'#385465',.96),M.rgba('#bee5ef',.56),.85);const side=6+(isHigh?7:2);this.poly([top[1],top[2],{...top[2],y:top[2].y-side},{...top[1],y:top[1].y-side}],M.rgba('#02040a',.76));
    const mid=[{x:(a.x+b.x)/2,y:(a.y+b.y)/2+1,z:(a.z+b.z)/2}];if(i%2===0)this.line([a,b],M.rgba('#eaf6f7',isHigh?.88:.65),isHigh?1.45:1.0,[6,9]);
   }
   // lane/traffic particles always visible, density follows timeline
   const density=Math.max(2,Math.round((isHigh?14:6)*(.22+tl.flow*.9)));for(let k=0;k<density;k++){const q=(this.time*(isHigh?.035:.052)*(0.35+tl.flow)+k/density)%1,p=M.pointOnPolyline(pts,q),sp=this.proj(p);if(sp){this.ctx.save();this.ctx.fillStyle=k%3===0?T.palette.hot:T.palette.accent;this.ctx.globalAlpha=.28+.55*tl.flow;this.ctx.shadowColor=this.ctx.fillStyle;this.ctx.shadowBlur=9+8*tl.flow;this.ctx.beginPath();this.ctx.arc(sp.x,sp.y,isHigh?1.8:1.35,0,7);this.ctx.fill();this.ctx.restore()}}
  }
 }
 renderTransportAssets(site){
  const T=this.theme(),tl=this.timeline(),assets=DB.transportAssetsBySite[site]||[];
  // V35 task-12 / T2-FIT-04: roadside furniture (lights, gantries, portals, piers, markers)
  // stands on the rendered ground (bilinear DEM + river/cut composite), not on the authored
  // DB scene_y. Assets that sit on the bridge deck keep the deck level so they do not fall
  // into the canyon. Rendered bases are recorded for audit.
  this.transportAssetScreens=this.transportAssetScreens||[];
  this.transportAssetScreens.length=0;
  const G=NS.BridgeGeom,far=this.cam.distance>5200&&site!=='overview';
  for(const a of assets){
   if(S.timeline<(a.phase_start||0)-.04)continue;
   const onDeck=(a.asset_type==='guardrail_marker'||a.asset_type==='street_light')
     &&a.scene_y>=600&&Math.abs(a.scene_x)<=1525&&Math.abs(a.scene_z)<=60;
   const ground=this.groundY(site,a.scene_x,a.scene_z);
   let baseY=onDeck?a.scene_y:ground;
   // Piers are the visible support between the deck and the valley floor.
   if(a.asset_type==='viaduct_pier')baseY=Math.min(a.scene_y,ground);
   const p={x:a.scene_x,y:baseY,z:a.scene_z},s=this.proj(p);
   this.transportAssetScreens.push({id:a.id,type:a.asset_type,x:a.scene_x,z:a.scene_z,
     baseY:+baseY.toFixed(2),ground:+ground.toFixed(2),deck:!!onDeck});
   if(far||!s||s.scale<.08)continue;
   const sc=Math.min(1.5,Math.max(.5,a.scale||1));
   if(a.asset_type==='street_light'){const st=Maturity.stage();this.line([p,{...p,y:p.y+18*sc}],M.rgba(T.palette.road,.42),.6);const q=this.proj({...p,y:p.y+18*sc});if(q&&(st>=2||this.cam.distance<2000)){this.ctx.save();this.ctx.fillStyle=T.palette.accent;this.ctx.globalAlpha=.18+.22*st+.30*tl.flow;this.ctx.shadowColor=T.palette.accent;this.ctx.shadowBlur=6+3*st;this.ctx.beginPath();this.ctx.arc(q.x,q.y,1.1+st*.4,0,7);this.ctx.fill();this.ctx.restore()}}
   else if(a.asset_type==='toll_gantry'){this.line([{x:p.x-36,y:p.y,z:p.z},{x:p.x-36,y:p.y+26,z:p.z},{x:p.x+36,y:p.y+26,z:p.z},{x:p.x+36,y:p.y,z:p.z}],T.palette.hot,2)}
   else if(a.asset_type==='tunnel_portal'){this.circle3({x:p.x,z:p.z},32,p.y,T.palette.accent,2,.45,24)}
   else if(a.asset_type==='viaduct_pier'){
    const topY=Math.max(baseY+2,(Math.abs(a.scene_x)<=1445&&a.scene_y>=600)?(G?G.deckY:a.scene_y):a.scene_y);
    this.line([{x:p.x,y:ground,z:p.z},{x:p.x,y:topY,z:p.z}],M.rgba('#6d7f86',.82),Math.max(1.2,Math.min(4.5,s.scale*.7)));
    this.line([{x:p.x-6,y:ground,z:p.z-6},{x:p.x+6,y:ground,z:p.z+6}],M.rgba('#54666e',.6),1.1);
   }else{this.ctx.save();this.ctx.fillStyle=M.rgba(T.palette.road,.28);this.ctx.fillRect(s.x-1,s.y-1,2,2);this.ctx.restore()}
  }
 }
 renderDish(progress){
  const lab=NS.PhysicsLab,quality=this.quality==='detailed',ctx=this.ctx;
  const segments=quality?64:40,rings=quality?18:11,r=250;
  const built=M.clamp(progress,0,1),deform=lab?.openState&&lab.mode==='fast'?lab.fast.deform:0;
  const sceneY=(rr,a)=>{const x=rr*Math.cos(a);return -35+rr*rr/(4*104.1667)+deform*.05*Math.sin(x*.037)*(x/150)**2};
  const sun=M.norm({x:-.6,y:.95,z:.2}),faces=[];
  for(let j=0;j<rings;j++)for(let k=0;k<segments;k++){
   const t0=j/rings,t1=(j+1)/rings,ta=k/segments*2*Math.PI,tb=(k+1)/segments*2*Math.PI;
   const rr0=r*t0,rr1=r*t1;
   if(t0>built)continue;
   const points=[{x:Math.cos(ta)*rr0,y:sceneY(rr0,ta),z:Math.sin(ta)*rr0},
   {x:Math.cos(ta)*rr1,y:sceneY(rr1,ta),z:Math.sin(ta)*rr1},
   {x:Math.cos(tb)*rr1,y:sceneY(rr1,tb),z:Math.sin(tb)*rr1},
   {x:Math.cos(tb)*rr0,y:sceneY(rr0,tb),z:Math.sin(tb)*rr0}];
   const projections=points.map(p=>this.proj(p));if(projections.some(p=>!p))continue;
   const avg=(ta+tb)/2,rr=(rr0+rr1)/2,slope=rr*300/(r*r);
   const normal=M.norm({x:-slope*Math.cos(avg),y:1,z:-slope*Math.sin(avg)});
   const diff=Math.max(0,M.dot(normal,sun));
   const faceted=((k+2*j)%7===0)?-.028:0;
   const color=M.mix('#344f60','#d3e7e9',M.clamp(.35+diff*.59+faceted,0,1));
   faces.push({points,depth:projections.reduce((sum,v)=>sum+v.z,0)/4,color});
  }
  faces.sort((a,b)=>b.depth-a.depth);
  for(const f of faces)this.poly(f.points,f.color,'rgba(25,65,81,.18)',quality?.35:.22);
  for(let j=2;j<=rings;j+=3){const rr=r*j/rings*built;this.circle3({x:0,z:0},rr,sceneY(rr,0),'rgba(245,252,250,.31)',.66,.8,64)}
  if(built>.72){
   const y=140;
   for(let i=0;i<6;i++){const a=i/6*Math.PI*2;
    this.line([{x:Math.cos(a)*310,y:255,z:Math.sin(a)*310},{x:0,y,z:0}], 'rgba(221,239,241,.5)',1.15)}
   this.circle3({x:0,z:0},24,y,'#e5c68e',2,.85,32);
   this.line([{x:0,y:134,z:0},{x:0,y:172,z:0}],'#f5dba9',2.2);
  }
  if(lab?.openState&&lab.mode==='fast')this.renderRadioRays();
 }
 renderRadioRays(){
  const lab=NS.PhysicsLab;if(!lab)return;
  const f=104.1667,c=lab.fast,ctx=this.ctx;
  const focus={x:0,y: -35+f+c.focusShift*.75,z:0};
  for(let i=0;i<9;i++){
   const x=(i-4)*48,z=0,r=Math.abs(x),y=-35+x*x/(4*f)+c.deform*.05*Math.sin(x*.037)*(x/150)**2;
   const hit={x,y,z};const start={x,y:y+220,z};
   this.line([start,hit],'rgba(126,222,237,.44)',1.3,[4,4]);
   const slope=x/(2*f)+c.deform*.05*(2*x/22500*Math.sin(x*.037)+(x/150)**2*.037*Math.cos(x*.037));
   const n=M.norm({x:-slope,y:1,z:0}),v={x:0,y:-1,z:0},d=M.dot(v,n),ref={x:v.x-2*d*n.x,y:v.y-2*d*n.y,z:0};
   const dist=Math.abs(ref.x)>1e-5?-x/ref.x:0;
   const dest={x:x+ref.x*Math.max(0,dist),y:y+ref.y*Math.max(0,dist),z:0};
   this.line([hit,dest],'rgba(250,221,156,.7)',1.5);
  }
  const p=this.proj(focus);if(p){ctx.save();ctx.strokeStyle='#ffe8a7';ctx.lineWidth=2;ctx.beginPath();ctx.arc(p.x,p.y,6,0,7);ctx.stroke();ctx.restore()}
 }
 renderQuiet(){if(!S.showQuiet&&S.mode!=='radiation')return;const T=this.theme(),O=NS.OverviewScale,rings=(O&&O.quietRings)||[525,1050,3150];[0,1,2].forEach(i=>{const pulse=1+Math.sin(this.time*1.2-i*.7)*.016,r=rings[i]*pulse;this.circle3({x:0,z:0},r,105+i*10,[T.palette.accent,T.palette.hot,'#ffffff'][i],2-i*.25,.38-i*.05,88);this.circle3({x:0,z:0},r*.985,107+i*10,T.palette.accent,.7,.14,88)})}
 computeStructureAnchors(){
  // T2-FIT-05/06: single computation of the pier footing / approach abutment landing
  // values. The renderer and the QA harness must read the same published numbers.
  const G=NS.BridgeGeom,site='huajiang';
  const corners=x=>{const cs=[];for(const dz of [-G.towerLegZ,G.towerLegZ])for(const dx of [-9,9])cs.push(this.groundY(site,x+dx,dz));return cs};
  const westC=corners(-G.towerX),eastC=corners(G.towerX);
  const ends=[-G.totalLength/2,G.totalLength/2];
  const restingEnds={west:this.groundY(site,ends[0],0),east:this.groundY(site,ends[1],0)};
  const rawEnds={west:this.terrainBilinear(site,ends[0],0),east:this.terrainBilinear(site,ends[1],0)};
  const round=a=>a.map(v=>Math.round(v*100)/100);
  const anchors={
   towerFoundationBottom:{west:Math.min(...westC)-3,east:Math.min(...eastC)-3},
   approachAbutmentBottom:restingEnds,
   terrainAtTowerCorners:{west:round(westC),east:round(eastC)},
   terrainAtApproachEnds:{west:Math.round(rawEnds.west*100)/100,east:Math.round(rawEnds.east*100)/100}
  };
  G.bindStruct({towerFoundationBottom:anchors.towerFoundationBottom,approachAbutmentBottom:anchors.approachAbutmentBottom});
  this._structAnchors=anchors;this.__v35Struct=anchors;return anchors;
 }
 towerFoundation(x){const st=this._structAnchors||this.computeStructureAnchors();
  return x<0?st.towerFoundationBottom.west:st.towerFoundationBottom.east;
 }
 renderBridge(progress){
  const T=this.theme(),G=NS.BridgeGeom;
  if(!G)return;
  const cinema=S.theme==='cinema',steel=cinema?PAL.steel:'#d9d6c5',steelDim=cinema?PAL.steelDark:'#a9b7bc';
  const deckP=M.clamp((progress-.34)/.4,0,1),towerP=M.clamp((progress-.18)/.3,0,1),cableP=M.clamp((progress-.55)/.33,0,1);
  const half=G.totalLength/2,start=-half,end=start+G.totalLength*deckP,deckColor=cinema?PAL.steel:M.mix(T.palette.road,'#ffffff',.2);
  const bbox=[Infinity,Infinity,-Infinity,-Infinity];let minZ=Infinity;
  const track=p=>{const q=this.proj(p);if(!q)return;if(q.x<bbox[0])bbox[0]=q.x;if(q.y<bbox[1])bbox[1]=q.y;if(q.x>bbox[2])bbox[2]=q.x;if(q.y>bbox[3])bbox[3]=q.y;if(q.z<minZ)minZ=q.z};
  // V35 canonical 25 m deck ribbon (VA-04-09); a 10 px stroke under-stated the width.
  if(end>start){const seg=Math.max(4,Math.min(42,Math.ceil((end-start)/110)));
   for(let i=0;i<seg;i++){const x0=M.lerp(start,end,i/seg),x1=M.lerp(start,end,(i+1)/seg);
    const shade=cinema?M.mix(PAL.deck,'#c7bda8',i%2?.14:0):deckColor;
    this.poly([{x:x0,y:G.deckY,z:-G.deckHalfZ},{x:x1,y:G.deckY,z:-G.deckHalfZ},{x:x1,y:G.deckY,z:G.deckHalfZ},{x:x0,y:G.deckY,z:G.deckHalfZ}],shade);
    this.line([{x:x0,y:G.deckY,z:0},{x:x1,y:G.deckY,z:0}],cinema?'rgba(255,251,238,.55)':'rgba(255,255,255,.55)',1.1);
    if(cinema){for(const ze of [-G.deckHalfZ+1.3,G.deckHalfZ-1.3])
      this.line([{x:x0,y:G.deckY,z:ze},{x:x1,y:G.deckY,z:ze}],'rgba(255,252,240,.92)',1.8)}
    track({x:x0,y:G.deckY,z:-G.deckHalfZ});track({x:x1,y:G.deckY,z:G.deckHalfZ});
   }
   // E09 deck underside: one dark girder face per edge so the deck reads as a solid box,
   // not a paper strip. Only drawn when the camera can actually see below the deck.
   if(cinema&&this.cam.target.y<G.deckY+220&&this.cam.distance<9000){
    for(const z of [-G.deckHalfZ,G.deckHalfZ])this.poly([{x:start,y:G.deckY,z},{x:end,y:G.deckY,z},{x:end,y:G.deckY-7,z},{x:start,y:G.deckY-7,z}],PAL.steelShadow);
    this.line([{x:start,y:G.deckY-4,z:0},{x:end,y:G.deckY-4,z:0}],'rgba(143,160,168,.35)',.9);
   }
  }
  if(deckP>0)for(const z of [-G.railingZ,G.railingZ])this.line([{x:start,y:G.deckY+1.2,z},{x:end,y:G.deckY+1.2,z}],cinema?'rgba(223,231,236,.55)':(z<0?T.palette.accent:T.palette.hot),1.0);
  // V35 P1-D / VA-24-C: the cut corridor puts the ±1445 ground at 627, i.e. 23 m under the
  // deck. Draw the approach abutment so the end span rests on something instead of floating.
  if(deckP>.92)for(const x of [start,end]){const st=this._structAnchors||this.computeStructureAnchors();
   const g=x<0?st.approachAbutmentBottom.west:st.approachAbutmentBottom.east,
   top=Math.min(G.deckY-2,Math.max(g+1,G.deckY-G.approachAbutmentClearance));
   for(const z of [-G.deckHalfZ,G.deckHalfZ])this.poly([{x:x-15,y:g,z},{x:x+15,y:g,z},{x:x+15,y:top,z},{x:x-15,y:top,z}],M.rgba(cinema?'#40525a':'#5c6f77',.9));
   this.line([{x,y:top,z:-G.deckHalfZ},{x,y:top,z:G.deckHalfZ}],M.rgba(steelDim,.8),3);}
  if(towerP>0)for(const x of [-G.towerX,G.towerX]){
   const h=G.towerH*towerP,top=G.deckY+h,saddle=M.lerp(G.deckY,G.saddleY,towerP);
   // V35 P1-D / VA-14: the canonical towerBaseY=615 sits up to 37.8 m above the east
   // slope, so each leg gets a visible caisson down to min(footprint ground) - 3 m.
   const foot=this.towerFoundation(x);
   // E09 concrete gradient: three offset passes fake a lit/shaded cylindrical leg.
   for(const z of [-G.towerLegZ,G.towerLegZ]){
    if(cinema){this.line([{x,y:foot,z},{x,y:top,z}],'#5f7079',10);this.line([{x,y:foot,z},{x,y:top,z}],M.mix(PAL.steelDark,PAL.steel,.45),7.2);this.line([{x:x-1.2,y:foot,z},{x:x-1.2,y:top,z}],PAL.steel,2.6)}
    else this.line([{x,y:foot,z},{x,y:top,z}],'rgba(238,245,248,.76)',8);
    track({x,y:foot,z});track({x,y:top,z});
   }
   this.line([{x,y:top,z:-G.towerLegZ},{x,y:top,z:G.towerLegZ}],cinema?PAL.steel:'rgba(255,255,255,.58)',5);
   // Caisson body + cap beam: concrete grey, wider than the leg so it reads as a foundation.
   if(this.cam.distance<7200){for(const z of [-G.towerLegZ,G.towerLegZ]){const w=7.2,hw=17;
    this.poly([{x:x-w,y:foot,z:z-hw},{x:x+w,y:foot,z:z-hw},{x:x+w,y:G.towerBaseY,z:z-hw},{x:x-w,y:G.towerBaseY,z:z-hw}],M.rgba(cinema?'#53656d':'#6d7f86',.92));
    this.poly([{x:x-w,y:foot,z:z-hw},{x:x-w,y:foot,z:z+hw},{x:x-w,y:G.towerBaseY,z:z+hw},{x:x-w,y:G.towerBaseY,z:z-hw}],M.rgba(cinema?'#3d4e56':'#54666e',.92))}
    this.line([{x:x-22,y:G.towerBaseY,z:-G.towerLegZ},{x:x+22,y:G.towerBaseY,z:-G.towerLegZ}],M.rgba(steelDim,.8),6);
    this.line([{x:x-22,y:G.towerBaseY,z:G.towerLegZ},{x:x+22,y:G.towerBaseY,z:G.towerLegZ}],M.rgba(steelDim,.8),6);}
   // Cable saddle = tower top - 2 m (VA-18-02), shared with the drive layer.
   this.line([{x,y:saddle,z:-G.cablePlaneZ},{x,y:saddle,z:G.cablePlaneZ}],M.rgba(cinema?PAL.steel:T.palette.accent,.6),4);
  }
  if(cableP>0){
   const n=Math.max(2,Math.round(90*cableP));
   for(const z of [-G.cablePlaneZ,G.cablePlaneZ]){
    const pts=[];for(let i=0;i<=n;i++){const x=M.lerp(-G.towerX,G.towerX,i/n);pts.push({x,y:G.cableY(x),z})}
    if(cinema){
     // E09 cable hierarchy: dark core, steel body, thin specular filament.
     this.line(pts,'rgba(4,12,18,.75)',3.4);
     this.line(pts,PAL.steel,2.2);
     this.line(pts.map(p=>({...p,y:p.y+1.2})),'rgba(255,255,255,.42)',.9);
    }else this.line(pts,T.palette.hot,2.3);
    // Side spans: main cable continues from each saddle to the anchor (matches the V32
    // drive layer and keeps towers from reading as free-standing masts).
    if(cableP>.999)for(const s of [-1,1]){const sd=[];for(let i=0;i<=12;i++){const x=s*M.lerp(G.towerX,G.totalLength/2,i/12);sd.push({x,y:G.cableYSide(x),z})}this.line(sd,M.rgba(cinema?PAL.steel:T.palette.hot,.8),2.1)}
    // 88 hangers at 15.955 m spacing (VA-21); hidden on far-map views for frame budget.
    if(this.cam.distance<6200)for(let k=0;k<G.hangerCount;k++){if((k+1)/G.hangerCount>cableP)break;const x=G.hangerX(k);
     const alpha=cinema?.30+(k%8===0?.14:0):.32;
     this.line([{x,y:G.hangerBottomY,z},{x,y:G.cableY(x),z}],M.rgba(cinema?PAL.steel:T.palette.accent,alpha),.7)}
   }
  }
  if(NS.PhysicsLab?.openState&&NS.PhysicsLab.mode==='bridge')this.renderBridgeResponse();
  if(S.measure==='625'){this.line([{x:0,y:G.deckY,z:0},{x:0,y:G.waterY,z:0}],T.palette.accent,2,[8,6])}
  if(S.measure==='1420'){this.line([{x:-G.towerX,y:G.deckY,z:0},{x:G.towerX,y:G.deckY,z:0}],T.palette.hot,2,[8,5])}
  // GV-05b: the painter draws the bridge after the height field, so a nearer ridge can be
  // overpainted by the deck. Re-stamp the terrain cells that are genuinely closer than the
  // whole bridge body (camera depth), which keeps hills in front of the structure.
  if(!this.cam.pose&&this._tqN&&this._terrainFrameId===this._frame&&minZ<Infinity){const refZ=this.proj({x:0,y:G.deckY,z:0});this._bridgeBBox=bbox;this._bridgeMinZ=minZ;this._bridgeRefZ=refZ?refZ.z:minZ;this.repaintTerrainOccluders();this._bridgeBBox=null}
 }

 renderBridgeResponse(){
  const G=NS.BridgeGeom,lab=NS.PhysicsLab;if(!lab||!G)return;
  const vibration=lab.bridge.response*12,pts=[];
  for(let i=0;i<=54;i++){
   const u=i/54,x=-G.towerX+G.mainSpan*u;
   const mode=Math.sin(Math.PI*u),wave=Math.sin(lab.bridge.phase+Math.PI*u*.5);
   pts.push({x,y:G.deckY+5+vibration*mode*wave,z:0});
  }
  this.line(pts,'rgba(245,185,109,.96)',2.5);
  // This overlay exaggerates a normalized oscillator response, not actual bridge deflection.
 }
 renderRelationFlows(site){const tl=this.timeline();if(!['flow','infrastructure','timeline'].includes(S.mode)&&tl.flow<.42)return;const T=this.theme(),rels=DB.relationsBySite[site]||[];for(const rel of rels){const a=DB.nodes[rel.from_node],b=DB.nodes[rel.to_node];if(!a||!b)continue;const pts=[];for(let i=0;i<=20;i++){const q=i/20;pts.push({x:M.lerp(a.scene_x,b.scene_x,q),y:M.lerp(a.scene_y,b.scene_y,q)+Math.sin(Math.PI*q)*(rel.relation_type.includes('visitor')?55:85),z:M.lerp(a.scene_z,b.scene_z,q)})}this.line(pts,M.rgba(T.palette.accent,.12+.13*tl.flow),.7,[3,6]);const n=Math.max(1,Math.round(1+rel.weight*3*tl.flow));for(let k=0;k<n;k++){const p=M.pointOnPolyline(pts,(this.time*(.035+.04*tl.flow)+k/n)%1),s=this.proj(p);if(s){this.ctx.save();this.ctx.fillStyle=k%2?T.palette.hot:T.palette.accent;this.ctx.globalAlpha=.5+.38*tl.flow;this.ctx.shadowColor=this.ctx.fillStyle;this.ctx.shadowBlur=16;this.ctx.beginPath();this.ctx.arc(s.x,s.y,2.2,0,7);this.ctx.fill();this.ctx.restore()}}}}
 renderTemporalTrails(site){if(this.temporalWave<=0)return;const T=this.theme(),tl=this.timeline(),roads=(DB.roadsBySite[site]||[]).slice(0,6);this.ctx.save();this.ctx.globalCompositeOperation='screen';for(let ri=0;ri<roads.length;ri++){const pts=(DB.roadPoints[roads[ri].id]||[]).map(p=>({x:p.scene_x,y:p.scene_y+13,z:p.scene_z}));if(pts.length<2)continue;const reveal=M.clamp(1-this.temporalWave+ri*.08,0,1),n=Math.max(2,Math.floor(pts.length*reveal));this.ctx.globalAlpha=this.temporalWave*(.12+.1*tl.flow);this.line(pts.slice(0,n),ri%2?T.palette.hot:T.palette.accent,1.2+this.temporalWave*2)}this.ctx.restore()}
 renderNodes(site){
  const T=this.theme(),ctx=this.ctx,nodes=DB.nodesBySite[site]||[];this.nodeScreens=[];
  const dist=this.cam.distance,labels=!!S.showLabels,cinema=S.theme==='cinema',cands=[];
  for(const n of nodes){
   const s=this.proj({x:n.scene_x,y:n.scene_y+18,z:n.scene_z});if(!s)continue;
   const selected=S.selected===n.id,hover=S.hovered===n.id,major=['science','bridge','tourism_cluster','service_area','village','landmark','visitor_center'].includes(n.category);
   if(!major&&dist>3000)continue;
   const r=selected?7:hover?6:major?4.8:3.2,fill=n.data_status==='VERIFIED'?T.palette.accent:T.palette.hot;
   this.ctx.save();this.ctx.fillStyle=fill;this.ctx.globalAlpha=n.data_status==='VERIFIED'?.95:.75;
   // E07: halo shadow is the most expensive 2D primitive; drop it when the camera is far.
   this.ctx.shadowColor=fill;this.ctx.shadowBlur=dist>3200?0:(selected?20:major?12:7);
   this.ctx.beginPath();this.ctx.arc(s.x,s.y,r,0,7);this.ctx.fill();
   this.ctx.globalAlpha=selected?.42:.18;this.ctx.beginPath();this.ctx.arc(s.x,s.y,r+7+Math.sin(this.time*2+n.scene_x)*2,0,7);this.ctx.strokeStyle=fill;this.ctx.lineWidth=1;this.ctx.stroke();this.ctx.restore();
   this.nodeScreens.push({id:n.id,x:s.x,y:s.y,r:Math.max(16,r+10),depth:s.z});
   if(!labels||dist>6000)continue;
   // F04 priority: selected > hover > VERIFIED > major > secondary. Hero nodes keep their
   // label even at panorama range; secondary nodes fall back to a dot marker.
   const hero=['bridge_core','hj_tower_west','hj_tower_east','yundu','keli_viewpoint','hj_river_dock','toll_hj'].includes(n.id);
   let rank=selected?0:hover?1:(n.data_status==='VERIFIED'?2:(major?3:4));
   if(hero&&rank>3&&dist<5200)rank=3;
   if(rank>3&&dist>4600)continue;
   if(rank>1&&rank<3&&dist>6000)continue;
   cands.push({n,s,rank,dist});
  }
  // F04: greedy screen-space placement; priority order, cap 12 labels per frame.
  cands.sort((a,b)=>a.rank-b.rank||a.dist-b.dist);
  let placed=0;
  for(const c of cands){
   if(placed>=12)break;
   const font=c.rank===0?'600 12px sans-serif':'11px sans-serif';
   const color=c.rank===0?'#ffffff':'rgba(238,244,251,.92)';
   if(this.tryLabel(c.n.name,c.s.x+12,c.s.y+4,font,color,false))placed++;
  }
 }

 hudRects(){
  const now=performance.now();if(this._hudRects&&now-(this._hudAt||0)<1200)return this._hudRects;
  const out=[];for(const sel of ['.v28-render-hud','#nodeLegend','#dataTruthBar']){const el=document.querySelector(sel);if(!el)continue;
   const r=el.getBoundingClientRect();if(r.width>1&&r.height>1)out.push({x:r.left,y:r.top,w:r.width,h:r.height})}
  // #dataTruthBar is body-fixed and covers y16-266 at 1280x800; keep it explicit so a CSS
  // restyle cannot silently reintroduce label-under-panel bugs.
  const truth=document.getElementById('dataTruthBar');if(truth&&!truth.hidden){const r=truth.getBoundingClientRect();if(r.width>1&&r.height>1)out.push({x:r.left,y:r.top,w:r.width,h:r.height})}
  this._hudBottom=out.length?Math.max(...out.map(r=>r.y+r.h)):0;this._hudRects=out;this._hudAt=now;return out;
 }
 labelFree(x,y,w,h){
  const rects=this._labelRects,blocks=this._blockRects;
  for(let i=0;i<rects.length;i++){const r=rects[i];if(x<r.x+r.w&&x+w>r.x&&y<r.y+r.h&&y+h>r.y)return false}
  // Building obstacles are broad screen boxes; only block when the label would sit ON the body.
  for(let i=0;i<blocks.length;i++){const r=blocks[i];const ox=Math.min(x+w,r.x+r.w)-Math.max(x,r.x),oy=Math.min(y+h,r.y+r.h)-Math.max(y,r.y);if(ox>0&&oy>0&&ox*oy>w*h*.34)return false}
  const hud=this.hudRects();
  for(let i=0;i<hud.length;i++){const r=hud[i];if(x<r.x+r.w&&x+w>r.x&&y<r.y+r.h&&y+h>r.y)return false}
  // Roads are thin and long: test a sparse sample of their projected points, not a bbox.
  const roads=this.roadScreens?this.roadScreens.slice(0,90):[];
  for(let i=0;i<roads.length;i++){const pts=roads[i].points;if(!pts||pts.length<2)continue;
   for(let k=0;k<pts.length;k+=6){const q=pts[k];if(q&&q.x>=x-6&&q.x<=x+w+6&&q.y>=y-4&&q.y<=y+h+4)return false}}
  return true;
 }
 tryLabel(text,x,y,font,color,center){
  const ctx=this.ctx;ctx.save();ctx.font=font;const tw=Math.min(this.w*.42,ctx.measureText(text).width);ctx.restore();
  // Candidate offsets are a cheap alternative-placement search: right, left, above, below.
  const trials=center?[[x-tw/2,y-11]]:[[x,y-11],[-tw-26,-11],[2,-18],[2,16],[-tw-26,-26],[2,-32]];
  // Anchors that project under the fixed HUD panel are pushed just below it instead of being dropped.
  const hudB=this._hudBottom||0;if(!center&&hudB>0&&y<hudB+13)trials.push([2,hudB+8-y],[-tw-26,hudB+8-y]);
  for(const [ox,oy] of trials){const bx=x+ox,by=y+oy;
   if(bx<6||bx+tw>this.w-6||by<6||by+13>this.h-6)continue;
   if(!this.labelFree(bx,by,tw,13))continue;
   this._labelRects.push({x:bx,y:by,w:tw,h:13});
   ctx.save();ctx.font=font;ctx.fillStyle=color;ctx.shadowColor='rgba(0,0,0,.7)';ctx.shadowBlur=4;ctx.fillText(text,bx,by+11);ctx.restore();
   return true}
  return false;
 }
 flushRoadLabels(){
  // F04: roads are the lowest-priority label class, capped at 8 and only drawn on free rects.
  const queue=this._roadLabelQueue||[];const ctx=this.ctx;ctx.save();ctx.font='bold 11px sans-serif';
  for(const item of queue){if(this._roadLabelCount>=8)break;
   const tw=Math.min(this.w*.42,ctx.measureText(item.text).width),bx=item.x,by=item.y-11;
   if(bx<6||bx+tw>this.w-6||by<6)continue;
   if(!this.labelFree(bx,by,tw,13))continue;
   this._labelRects.push({x:bx,y:by,w:tw,h:13});this._roadLabelCount++;
   ctx.lineWidth=3;ctx.strokeStyle='#12364a';ctx.strokeText(item.text,bx,by+11);
   ctx.fillStyle='#fff1cf';ctx.fillText(item.text,bx,by+11);
  }
  ctx.restore();
 }
 deckYForOcclusion(){return (NS.BridgeGeom&&NS.BridgeGeom.deckY)||650}
 repaintTerrainOccluders(){
  const bbox=this._bridgeBBox;if(!bbox||!this._tqN)return;
  const x0=bbox[0]-2,y0=bbox[1]-2,x1=bbox[2]+2,y1=bbox[3]+2,minZ=this._bridgeMinZ,refZ=this._bridgeRefZ||minZ,lim=refZ*.95;
  const pick=[];
  for(let i=0;i<this._tqN;i++){
   if(this._tqDep[i]>=lim)continue;
   if((this._tqMaxY[i]||0)<=this.deckYForOcclusion())continue;
   const b=this._tqBox[i];if(!b)continue;
   if(b[2]<x0||b[0]>x1||b[3]<y0||b[1]>y1)continue;
   pick.push(i);
  }
  if(!pick.length)return;
  pick.sort((a,b)=>this._tqDep[b]-this._tqDep[a]);
  this._occlPicked=(this._occlPicked||0)+pick.length;this._occlFrames=(this._occlFrames||0)+1;
  if(typeof window!=='undefined'){window.__v35occl={picked:this._occlPicked,frames:this._occlFrames,limit:240}}
  const ctx=this.ctx,limit=Math.min(pick.length,240);
  for(let k=0;k<limit;k++){const i=pick[k],pts=this._tqPts[i];
   const pr=pts.map(p=>this.proj(p));if(pr.some(q=>!q))continue;
   ctx.beginPath();ctx.moveTo(pr[0].x,pr[0].y);for(let m=1;m<pr.length;m++)ctx.lineTo(pr[m].x,pr[m].y);
   ctx.closePath();ctx.fillStyle=this._tqColor[i];ctx.fill();ctx.strokeStyle=this._tqColor[i];ctx.lineWidth=.8;ctx.stroke();
  }
 }

 renderSceneTelemetry(){const tl=this.timeline(),T=this.theme(),ctx=this.ctx;ctx.save();ctx.globalAlpha=.78;ctx.font='9px ui-monospace';ctx.fillStyle=M.rgba(T.palette.accent,.72);const lines=[`${tl.year_label} · ${tl.title}`,`工程 ${(tl.infrastructure*100|0)}%  道路 ${(tl.roads*100|0)}%  建筑 ${(tl.buildings*100|0)}%  流动 ${(tl.flow*100|0)}%`,S.site==='fast'?`${(DB.buildingsBySite.fast||[]).length} 处建筑 · 电磁宁静区分级示意`:S.site==='huajiang'?`${(DB.buildingsBySite.huajiang||[]).length} 处建筑 · 概念高速公路 · 科力寨`:`区域交通联系 · 六安高速等`];if(S.site==='huajiang'){lines.push(NS.HuajiangRiver?.waterLabel||'水面 示意 · 纵坡 9‰（非实测）');lines.push('概念桥：吊索布置示意（非设计索力布置）')}lines.forEach((x,i)=>ctx.fillText(x,22,this.h-130+i*14));ctx.restore()}
 renderOverview(){
  this._labelRects=[];this._blockRects=[];this._roadLabelQueue=[];this._roadLabelCount=0;
  this.renderOverviewTerrain();
  this.renderRegionalLinks();
  const T=this.theme();
  const anchors=NS.GeoAnchors||{};
  for(const [key,color] of [['fast',T.palette.accent],['huajiang',T.palette.hot]]){
   const a=anchors[key];if(a){const loc=this.geoOverview(a.lon,a.lat);this.drawBeacon({...loc,y:340},a.name,a.code,color)}
  }
  this.renderNodes('overview');this.flushRoadLabels();
 }
 // Only render road centre-lines when a real OpenStreetMap extract has been imported.
 // Do not draw a made-up FAST-to-Huajiang highway while that extract is missing.
 geoOverview(lon,lat){
  // Regional coordinates are deliberately compressed and skewed for the 3D display;
  // road geometry itself comes unchanged from its source longitude/latitude.
  return {x:(lon-106.223)*1600,y:56,z:(106.223-lon)*986+(lat-25.68)*1050};
 }
 renderRegionalLinks(){
  const data=NS.OpenRoads;
  const real=data?.status==='osm-odbl'&&Array.isArray(data.lines)&&data.lines.length>0;
  if(!real){this.renderIllustrativeLocalRoads();return;}
  const ctx=this.ctx;
  const weights={motorway:3.7,motorway_link:2.4,trunk:2.8,trunk_link:2,primary:2.25,primary_link:1.4,secondary:1.65,secondary_link:1.2,tertiary:1.05,tertiary_link:.8,unclassified:.72,residential:.65,service:.5};
  const shades={motorway:'#ffe39e',trunk:'#e4bb83',primary:'#b0eef5',secondary:'#73cbdc',tertiary:'#6b9fb2'};
  if(this._osmSorted?.source!==data){
   // Balance source segments by road importance and location rather than cutting all local roads.
   const sorted=[...data.lines].sort((a,b)=>(weights[b.highway]||.5)-(weights[a.highway]||.5));
   const primary=sorted.slice(0,1250);
   const local=sorted.slice(1250).filter((_,i)=>i%Math.max(1,Math.ceil((sorted.length-1250)/420))===0).slice(0,420);
   this._osmSorted={source:data,lines:primary.concat(local)};
  }
  const paint=(road,rail=false)=>{
   const pts=(road.geometry||[]).map(p=>this.proj(this.geoOverview(p[0],p[1]))).filter(Boolean);
   if(pts.length<2)return;
   ctx.save();ctx.beginPath();ctx.moveTo(pts[0].x,pts[0].y);for(let i=1;i<pts.length;i++)ctx.lineTo(pts[i].x,pts[i].y);
   const weight=rail?1.9:(weights[road.highway]||.6);
   ctx.lineWidth=rail?weight+2:weight+1.2;ctx.strokeStyle=rail?'#072b39':'#173b49';ctx.globalAlpha=.85;ctx.stroke();
   ctx.strokeStyle=rail?'#f8e6ce':(shades[road.highway]||'#6aa5b4');ctx.lineWidth=weight;ctx.globalAlpha=rail?.91:.85;
   if(rail)ctx.setLineDash([4,3]);else if(weight>3){ctx.shadowBlur=5;ctx.shadowColor=ctx.strokeStyle}
   ctx.stroke();ctx.restore();
  };
  for(const road of this._osmSorted.lines)paint(road);
  for(const rail of (data.railways||[]).slice(0,340))paint(rail,true);
  for(const road of data.lines){const tag=(road.ref||road.name||'').trim();if(!tag||!(road.ref||/高速|国道|省道/.test(tag)))continue;
   const seq=road.geometry||[];if(seq.length<2)continue;const c=seq[Math.floor(seq.length/2)],pt=this.proj(this.geoOverview(c[0],c[1]));
   if(!pt||pt.x<15||pt.x>this.w-50||pt.y<100||pt.y>this.h-140)continue;
   this._roadLabelQueue.push({text:tag.slice(0,18),x:pt.x+4,y:pt.y-6});
  }
 }
 renderIllustrativeLocalRoads(){
  // These are pre-existing artistic model roads, NOT OSM geography. A subtle double-cluster
  // reference display prevents an empty overview without inventing a connecting highway.
  const clusters=[{site:'fast',cx:980,cz:-650,ox:2550,oz:1850,scale:.19,color:'#8cdbe0'},
   {site:'huajiang',cx:-1050,cz:650,ox:0,oz:0,scale:.25,color:'#e8cfac'}];
  const ctx=this.ctx;
  for(const cfg of clusters){
   const roads=(DB.roadsBySite[cfg.site]||[]);
   for(const r of roads){const pts=(DB.roadPoints[r.id]||[]).map(q=>({x:cfg.cx+(q.scene_x-cfg.ox)*cfg.scale,y:115,z:cfg.cz+(q.scene_z-cfg.oz)*cfg.scale}));
    if(pts.length<2)continue;
    ctx.save();ctx.globalAlpha=r.road_class==='expressway'?.66:.4;
    this.line(pts,'#0b2637',r.road_class==='expressway'?5:3);
    this.line(pts,cfg.color,r.road_class==='expressway'?2.3:1.25,[r.road_class==='expressway'?9:5,7]);ctx.restore();
   }
   const center=this.proj({x:cfg.cx,y:180,z:cfg.cz-410});
   if(center){ctx.save();ctx.font='bold 11px sans-serif';ctx.fillStyle='#def9f8';ctx.shadowColor='#092d3d';ctx.shadowBlur=5;ctx.fillText(cfg.site==='fast'?'天眼片区 · 概念道路':'花江片区 · 概念道路',center.x-65,center.y);ctx.restore()}
  }
 }

 drawBeacon(p,name,code,color){const s=this.proj(p);if(!s)return;const ctx=this.ctx;ctx.save();ctx.strokeStyle=color;ctx.fillStyle=color;ctx.shadowColor=color;ctx.shadowBlur=22;ctx.beginPath();ctx.arc(s.x,s.y,5,0,Math.PI*2);ctx.fill();ctx.shadowBlur=0;ctx.globalAlpha=.32;ctx.beginPath();ctx.arc(s.x,s.y,17+Math.sin(this.time*2)*3,0,Math.PI*2);ctx.stroke();ctx.globalAlpha=1;ctx.font='10px ui-monospace';ctx.fillText(code,s.x+18,s.y-4);ctx.font='12px sans-serif';ctx.fillStyle='rgba(255,255,255,.9)';ctx.fillText(name,s.x+18,s.y+12);ctx.restore()}
 render(){
  this._frame++;
  this._labelRects=[];this._blockRects=[];this._roadLabelQueue=[];this._roadLabelCount=0;
  this.clear();const site=S.site,tl=this.timeline();
  if(site==='overview'){ this.buildingScreens=[]; this.clear(); return; }  // 总览由 NS.Overview3D 接管（V72）
  const gpuActive=!!this.glTerrain?.active(site);
  if(gpuActive){try{this.glTerrain.render(site,this.cam,this.w,this.h,this.time)}catch(e){console.warn('WebGL terrain renderer fell back:',e?.message||e);this.glTerrain.ready=false}}
  // V35 D16: always build the Canvas world, even while the GPU driving layer is live.
  // Returning after clearRect turned any WebGL hiccup into a black screen with no status.
  if(!gpuActive||!this.glTerrain?.ready||NS.Drive?.active)this.renderTerrain(site);
  // Keep the GPU-only CSS layer only when it really produced a drive frame. Otherwise the
  // 2D canvas is transparent with opacity:0, so a lost WebGL context reads as a black screen.
  const gpuDrive=!!(gpuActive&&this.glTerrain?.driveReady&&NS.RenderSafetyV33?.preview&&NS.Drive?.active);
  if(!gpuDrive){const b=document.body;if(b.classList.contains('v32-depth-drive'))b.classList.remove('v32-depth-drive','v33-gpu-opt-in')}
  if(site==='huajiang'){this.renderRiver();this.renderRiverLandmarks();this.renderBoatDock()}else{const board=document.getElementById('v27BoatBoard');if(board)board.hidden=true}
  // E09 layer order is sky → terrain → water → road furniture → bridge → buildings → labels.
  if(!NS.Boat?.active){this.renderRoads3D(site);this.renderTransportAssets(site)}
  if(site==='fast'){this.renderDish(tl.infrastructure);this.renderQuiet()}
  else if(site==='huajiang')this.renderBridge(tl.infrastructure);
  if(!NS.Boat?.active)this.renderBuildings(site);
  if(NS.Drive?.active){
   if(!DB?.terrain?.[site])this.drawDriveFallback('地形数据缺失','已保留场景与驾驶叠加，按 Esc 可退出');
   this.renderDriveRoad();return;
  }
  if(NS.Boat?.active){this.renderBoat();return;}
  this.renderRelationFlows(site);this.renderTemporalTrails(site);this.renderNodes(site);this.renderSceneTelemetry();
  if(site==='huajiang')this.flushRoadLabels();
 }

 renderDriveRoad(){
  const ctrl=NS.Drive,route=ctrl.route;if(!route){this.drawDriveFallback('驾驶路线数据缺失','场景已保留，可退出驾驶后重试');return}
  const ctx=this.ctx,pose=this.cam.pose;if(!pose){this.drawDriveFallback('驾驶镜头尚未就绪','正在等待相机姿态，场景继续渲染');return}
  // V29: clip road polygons against the camera near plane instead of discarding
  // every near quad. That discard created the conspicuous void under the cockpit.
  const eye=pose.eye,forward=M.norm({x:pose.look.x-eye.x,y:pose.look.y-eye.y,z:pose.look.z-eye.z});
  const depth=p=>(p.x-eye.x)*forward.x+(p.y-eye.y)*forward.y+(p.z-eye.z)*forward.z;
  const near=4.2;
  const clip=poly=>{
    const out=[];for(let i=0;i<poly.length;i++){
      const a=poly[i],b=poly[(i+1)%poly.length],da=depth(a)-near,db=depth(b)-near;
      if(da>=0)out.push(a);
      if((da<0&&db>0)||(da>0&&db<0)){
        const t=da/(da-db);out.push({x:M.lerp(a.x,b.x,t),y:M.lerp(a.y,b.y,t),z:M.lerp(a.z,b.z,t)});
      }
    }return out;
  };
  const fill=(poly,color,stroke)=>{
    const pts=clip(poly).map(p=>this.proj(p)).filter(Boolean);
    if(pts.length<3)return;
    ctx.beginPath();pts.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.closePath();
    ctx.fillStyle=color;ctx.fill();if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=.85;ctx.stroke()}
  };
  // Slightly behind the camera means the visible deck always meets the windscreen.
  // Fractions are sampled from the current moving frame for a continuous surface.
  const n=250,from=Math.max(0,ctrl.progress-.003),out=[];
  for(let i=0;i<=n;i++){
    const u=from+(1-from)*i/n,f=route.at(u),a=f.position,side=f.side,w=11.4;
    out.push({u, side, l:{x:a.x-side.x*w,y:a.y+1.2,z:a.z-side.z*w},
      r:{x:a.x+side.x*w,y:a.y+1.2,z:a.z+side.z*w},
      c:{x:a.x,y:a.y+1.45,z:a.z}});
  }
  // Back-to-front ordering keeps near asphalt above distant roadway.
  for(let i=n-1;i>=0;i--){const a=out[i],b=out[i+1];
    const shaded=i%19<9?'#263944':'#233640';
    fill([a.l,a.r,b.r,b.l],shaded,i%7===0?'rgba(204,222,222,.045)':null);
    // Dashes start beyond the immediate windscreen, with proper transverse
    // offsets along each local road frame (never screen-aligned giant wedges).
    if(i>11&&i%14<7){
      const pa=(v,side,k)=>({x:v.c.x+side.x*k,y:v.c.y+.12,z:v.c.z+side.z*k});
      fill([pa(a,a.side,-.68),pa(a,a.side,.68),pa(b,b.side,.68),pa(b,b.side,-.68)],'rgba(240,241,218,.84)');
    }
  }
  // Edge marks are drawn from the same geometry so they cannot float away.
  for(const side of ['l','r'])for(let i=0;i<n;i++){
    if(i%2)continue;const a=out[i][side],b=out[i+1][side],d1=depth(a),d2=depth(b);
    if(d1<=near&&d2<=near)continue;
    const pa=d1<=near?{x:M.lerp(a.x,b.x,(near-d1)/(d2-d1)),y:M.lerp(a.y,b.y,(near-d1)/(d2-d1)),z:M.lerp(a.z,b.z,(near-d1)/(d2-d1))}:a;
    const pb=d2<=near?{x:M.lerp(a.x,b.x,(near-d1)/(d2-d1)),y:M.lerp(a.y,b.y,(near-d1)/(d2-d1)),z:M.lerp(a.z,b.z,(near-d1)/(d2-d1))}:b;
    const x=this.proj(pa),y=this.proj(pb);if(!x||!y)continue;
    ctx.beginPath();ctx.moveTo(x.x,x.y);ctx.lineTo(y.x,y.y);ctx.lineWidth=1.4;ctx.strokeStyle='#b6d3d4';ctx.stroke();
  }
  // Continuous shoulders and steel guardrails: all fixed in route space, with
  // perspective projection; do not attach them to the screen/camera.
  const p0=ctrl.progress,interval=22,railY=5.1;
  const railPoint=(fr,lat,y)=>({x:fr.position.x+fr.side.x*lat,y:fr.position.y+y,z:fr.position.z+fr.side.z*lat});
  const railEnd=Math.min(route.length,route.length*p0+1250);
  for(const sideSign of [-1,1]){
    let prev=null,first=true;
    for(let d=Math.floor(route.length*p0/interval)*interval;d<=railEnd;d+=interval){
      const fr=route.at(Math.min(.9999,d/route.length));
      const low=railPoint(fr,sideSign*11.4,2.0),high=railPoint(fr,sideSign*11.4,railY);
      const nearHigh=depth(high)>near;const projectHigh=nearHigh?this.proj(high):null;
      const projectLow=depth(low)>near?this.proj(low):null;
      if(projectHigh&&projectLow&&Number.isFinite(projectHigh.x)&&Number.isFinite(projectHigh.y)){
        ctx.beginPath();ctx.moveTo(projectLow.x,projectLow.y);ctx.lineTo(projectHigh.x,projectHigh.y);
        ctx.lineWidth=Math.max(.7,Math.min(3.2,projectHigh.scale*.26));ctx.strokeStyle='#73898a';ctx.stroke();
        if(prev){ctx.beginPath();ctx.moveTo(prev.x,prev.y);ctx.lineTo(projectHigh.x,projectHigh.y);
         ctx.lineWidth=Math.max(1,Math.min(5,projectHigh.scale*.32));ctx.strokeStyle='#b5c8ca';ctx.stroke()}
        prev=projectHigh;
      }else prev=null;
    }
  }
  // Small, repeated roadside reflective studs provide optical flow at speed.
  for(let d=Math.ceil(route.length*ctrl.progress/35)*35;d<railEnd;d+=35){
    const fr=route.at(Math.min(.9999,d/route.length));
    for(const sign of [-1,1]){
      const p=railPoint(fr,sign*10.5,1.7);if(depth(p)<=near)continue;
      const pr=this.proj(p);if(!pr)continue;
      ctx.fillStyle='#e2d4a2';ctx.fillRect(pr.x-1,pr.y-1,2,2);
    }
  }
  if(['follow','cinematic'].includes(ctrl.mode))this.drawVehicle(ctrl.pose().frame);
 }
 // Visible status plate for degraded drive states. Never leave the user with an empty frame.
 drawDriveFallback(title,detail){
  const ctx=this.ctx,w=this.w,h=this.h,panel=Math.min(w-40,520),ph=112,rh=9;
  try{
   ctx.save();
   ctx.fillStyle='rgba(4,14,20,.88)';ctx.strokeStyle='rgba(180,226,246,.62)';ctx.lineWidth=1.6;
   const x=(w-panel)/2,y=h*.40;
   if(ctx.roundRect){ctx.beginPath();ctx.roundRect(x,y,panel,ph,rh);ctx.fill();ctx.stroke()}else{ctx.fillRect(x,y,panel,ph);ctx.strokeRect(x,y,panel,ph)}
   ctx.textAlign='center';ctx.fillStyle='#dff3fb';ctx.font='bold 19px sans-serif';ctx.fillText(title,w/2,y+40);
   ctx.fillStyle='rgba(214,236,244,.9)';ctx.font='12.5px sans-serif';ctx.fillText(detail,w/2,y+70);
   ctx.fillStyle='rgba(180,226,246,.55)';ctx.font='11px sans-serif';ctx.fillText('V35 · 驾驶场景安全回退',w/2,y+94);
   ctx.restore();
  }catch(_){ }
 }
 // A thrown frame must not kill requestAnimationFrame; isolate and keep the loop alive.
 renderFailure(err){
  try{
   this.drawDriveFallback('渲染异常已隔离','画面已回退到安全底图，场景仍在运行');
  }catch(_){ }
  const now=performance.now();if(now-(this._lastRenderErrorAt||0)>8000){this._lastRenderErrorAt=now;console.error('V35 render isolated:',err&&err.message||err)}
 }
 drawVehicle(fr){
  const p=fr.position,f=fr.forward,s=fr.side,offset=NS.Drive?.laneOffset||0;
  const scale=.16,heave=NS.Drive?.physics?.heave||0;
  const at=(lat,lng,y)=>({x:p.x+s.x*(lat*scale+offset)+f.x*lng*scale,y:p.y+f.y*lng*scale+y*scale+heave,z:p.z+s.z*(lat*scale+offset)+f.z*lng*scale});
  // 全车模型：底盘、前后保险杠、车门、车窗、前后挡风玻璃、四车轮与灯组，均为教育模拟通用车型。
  const a=at(-9,-16,5),b=at(9,-16,5),c=at(9,17,5),d=at(-9,17,5),
        ar=at(-9,-16,11),br=at(9,-16,11),cr=at(9,17,11),dr=at(-9,17,11),
        rl=at(-7,-5,19),rr=at(7,-5,19),fl=at(-7,9,18),frt=at(7,9,18);
  this.poly([a,b,c,d],'#0d2433','#a5e1fa',1.5);
  // 尾部完整实体面，补上第三人称视角中最重要的车厢轮廓。
  this.poly([a,b,br,ar],'#225a77','#a5e1fa',1.8);
  this.poly([at(-7,-16.1,7),at(7,-16.1,7),at(7,-16.1,10),at(-7,-16.1,10)],'#14354c','#95cede',.8);
  this.line([at(-8,-16.2,6),at(8,-16.2,6)],'#b9e1ec',2.2);
  this.poly([a,d,dr,ar],'#17688c','#82bbd8',.8);this.poly([b,c,cr,br],'#17688c','#82bbd8',.8);
  this.poly([ar,br,rr,rl],'#204b61','#bde8fa',1);this.poly([rl,rr,frt,fl],'#1b4255','#e0f4fd',1.3);
  this.poly([fl,frt,cr,dr],'#2f7990','#bde2f1',1);
  this.poly([at(-7,8,17),at(7,8,17),at(7,12,10),at(-7,12,10)],'#16445e','#b9f4ff',1);
  this.poly([ar,rl,rr,br],'#235a76','#d9f2fa',1);
  this.poly([at(-6,-9,12),at(6,-9,12),at(6,-5,18),at(-6,-5,18)],'#103850','#83c1dd',1.2);
  this.poly([dr,fl,rl,ar],'#0b2e46','#7daaca',1);this.poly([cr,br,rr,frt],'#0b2e46','#7daaca',1);
  this.line([at(-9,-2,12),at(9,-2,12)],'#a9e2ef',1.5);
  // 车轮的轮胎轮廓：车轮平面由行车方向与垂直方向张成
  for(const l of [-9.6,9.6])for(const z of [-10,10]){
    const wheel=[];for(let k=0;k<=14;k++){const t=k/14*Math.PI*2;wheel.push(at(l,z+4.2*Math.cos(t),5+4.2*Math.sin(t)))}
    this.poly(wheel,'#071219','#8ab9c4',1.4);
    const spin=(NS.Drive?.physics?.distance||0)/.67;
    for(let sp=0;sp<3;sp++){
      const a=spin+sp*Math.PI*2/3;
      this.line([at(l,z,5),at(l,z+3.2*Math.cos(a),5+3.2*Math.sin(a))],'#8ca5ac',1);
    }
    this.circle3(at(l,z,5),1,5,'#0b2531',1,.2,12);
  }
  this.poly([at(-7.4,17.2,8),at(-4.4,17.3,8),at(-4.4,17.3,10),at(-7.4,17.2,10)],'#fdf9d8');
  this.poly([at(4.4,17.3,8),at(7.4,17.2,8),at(7.4,17.2,10),at(4.4,17.3,10)],'#fdf9d8');
  this.poly([at(-8,-16.8,8),at(-4.4,-16.8,8),at(-4.4,-16.8,10),at(-8,-16.8,10)],'#ed4854');
  this.poly([at(4.4,-16.8,8),at(8,-16.8,8),at(8,-16.8,10),at(4.4,-16.8,10)],'#ed4854');
  this.poly([at(-3,-16.85,6),at(3,-16.85,6),at(3,-16.85,9),at(-3,-16.85,9)],'#071927','#a4dce6',.8);
 }
 pointInPoly(x,y,points){let inside=false;for(let i=0,j=points.length-1;i<points.length;j=i++){const a=points[i],b=points[j];if((a.y>y)!==(b.y>y)&&x<(b.x-a.x)*(y-a.y)/(b.y-a.y)+a.x)inside=!inside}return inside}
 distanceToRoad(x,y,line){let best=Infinity;for(let i=1;i<line.length;i++){const a=line[i-1],b=line[i],dx=b.x-a.x,dy=b.y-a.y,len=dx*dx+dy*dy;if(!len)continue;const t=M.clamp(((x-a.x)*dx+(y-a.y)*dy)/len,0,1),d=Math.hypot(x-a.x-t*dx,y-a.y-t*dy);best=Math.min(best,d)}return best}
 pickObjectAt(x,y){
  // Node markers retain exact-point priority; avoid stealing large building surfaces.
  const nodes=this.nodeScreens.filter(n=>Math.hypot(n.x-x,n.y-y)<Math.min(13,n.r)).sort((a,b)=>a.depth-b.depth);
  if(nodes.length)return{type:'node',id:nodes[0].id};
  const buildings=this.buildingScreens.filter(f=>this.pointInPoly(x,y,f.polygon)).sort((a,b)=>a.depth-b.depth);
  if(buildings.length)return{type:'feature',id:buildings[0].id};
  const roads=this.roadScreens.map(r=>({r,d:this.distanceToRoad(x,y,r.points)})).filter(x=>x.d<=Math.max(7,Math.min(13,x.r.width*.35))).sort((a,b)=>a.d-b.d||a.r.depth-b.r.depth);
  if(roads.length)return{type:'feature',id:roads[0].r.id};
  // T3 J4.1: on a 390 px canvas a whole building can project to sub-pixel size, so the
  // exact polygon test above never fires even though the anchor is visible. Fall back to
  // the nearest building anchor inside a small screen radius (12 px phones / 10 px wider),
  // keeping the same depth tie-break and only returning interactive objects.
  const tol=this.w<640?12:10;let anchor=null;
  for(const f of this.buildingScreens){const n=f.polygon.length;if(!n)continue;let cx=0,cy=0;
   for(const p of f.polygon){cx+=p.x;cy+=p.y}cx/=n;cy/=n;
   const d=Math.hypot(cx-x,cy-y);if(d>tol)continue;
   if(!anchor||d<anchor.d||(d===anchor.d&&f.depth>anchor.f.depth))anchor={f,d};}
  if(anchor)return{type:'feature',id:anchor.f.id};
  // Fallback for node markers with large minimum touch target.
  const near=this.nodeScreens.filter(n=>Math.hypot(n.x-x,n.y-y)<n.r).sort((a,b)=>Math.hypot(a.x-x,a.y-y)-Math.hypot(b.x-x,b.y-y));
  return near.length?{type:'node',id:near[0].id}:null;
 }
 objectFromEvent(e){const r=this.c.getBoundingClientRect();return this.pickObjectAt(e.clientX-r.left,e.clientY-r.top)}
 hover(e){if(!S.entered||NS.Drive?.active)return;const obj=this.objectFromEvent(e),id=obj&&obj.type==='feature'?obj.id:null,node=obj&&obj.type==='node'?obj.id:null;if(id!==S.hoveredFeature||node!==S.hovered){NS.setState({hoveredFeature:id,hovered:node});this.c.style.cursor=obj?'pointer':'grab'}}
 pick(e){if(!S.entered||NS.Drive?.active)return;const obj=this.objectFromEvent(e);if(!obj)return;if(obj.type==='node')NS.App.selectNode(obj.id,{focus:true,legend:true});else NS.App.selectSpatialFeature(obj.id)}
}
NS.Engine=Engine;
})(window.SpatialApp=window.SpatialApp||{});
