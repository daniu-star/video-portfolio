(function(NS){'use strict';const M={};
M.clamp=(v,a,b)=>Math.max(a,Math.min(b,v));M.lerp=(a,b,t)=>a+(b-a)*t;M.ease=t=>1-Math.pow(1-t,3);M.smooth=t=>t*t*(3-2*t);
// V34: color compositing accepts both #RRGGBB and the rgb() strings it produces.
// The previous hex-only parser turned every second terrain blend into rgb(NaN,...),
// causing the terrain fillStyle to be rejected and the mountains to disappear.
M.hex=h=>{
 if(Array.isArray(h))return h.slice(0,3).map(v=>M.clamp(Number(v)||0,0,255));
 const value=String(h||'#000000').trim();
 const match=value.match(/^rgba?\(\s*([\d.]+)\s*[, ]+\s*([\d.]+)\s*[, ]+\s*([\d.]+)/i);
 if(match)return match.slice(1,4).map(v=>M.clamp(Number(v),0,255));
 let hex=value.replace(/^#/,'');
 if(/^[0-9a-f]{3}$/i.test(hex))hex=hex.split('').map(x=>x+x).join('');
 if(/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex))return[parseInt(hex.slice(0,2),16),parseInt(hex.slice(2,4),16),parseInt(hex.slice(4,6),16)];
 return[0,0,0];
};
M.mix=(a,b,t)=>{const A=M.hex(a),B=M.hex(b);return`rgb(${A.map((v,i)=>Math.round(M.lerp(v,B[i],t))).join(',')})`};
M.rgba=(hex,a)=>{const c=M.hex(hex);return`rgba(${c[0]},${c[1]},${c[2]},${a})`};
M.norm=v=>{const l=Math.hypot(v.x,v.y,v.z)||1;return{x:v.x/l,y:v.y/l,z:v.z/l}};M.cross=(a,b)=>({x:a.y*b.z-a.z*b.y,y:a.z*b.x-a.x*b.z,z:a.x*b.y-a.y*b.x});M.dot=(a,b)=>a.x*b.x+a.y*b.y+a.z*b.z;
M.rotateXZ=(x,z,a)=>({x:x*Math.cos(a)-z*Math.sin(a),z:x*Math.sin(a)+z*Math.cos(a)});
M.project=(p,cam,w,h)=>{if(cam.pose){
 const cp=cam.pose.eye,f=M.norm({x:cam.pose.look.x-cp.x,y:cam.pose.look.y-cp.y,z:cam.pose.look.z-cp.z}),
 r=M.norm(M.cross(f,{x:0,y:1,z:0})),u=M.cross(r,f),v={x:p.x-cp.x,y:p.y-cp.y,z:p.z-cp.z},vx=M.dot(v,r),vy=M.dot(v,u),vz=M.dot(v,f);
 if(vz<4)return null;
 const focal=Math.min(w,h)*.91;
 return{x:w/2+vx*focal/vz,y:h/2-vy*focal/vz,z:vz,scale:focal/vz};
 }
 const cp={x:cam.target.x+cam.distance*Math.cos(cam.pitch)*Math.sin(cam.yaw),y:cam.target.y+cam.distance*Math.sin(cam.pitch),z:cam.target.z+cam.distance*Math.cos(cam.pitch)*Math.cos(cam.yaw)};const f=M.norm({x:cam.target.x-cp.x,y:cam.target.y-cp.y,z:cam.target.z-cp.z});const r=M.norm(M.cross(f,{x:0,y:1,z:0}));const u=M.cross(r,f);const v={x:p.x-cp.x,y:p.y-cp.y,z:p.z-cp.z};const vx=M.dot(v,r),vy=M.dot(v,u),vz=M.dot(v,f);if(vz<20)return null;const focal=Math.min(w,h)*1.02;return{x:w/2+vx*focal/vz,y:h/2-vy*focal/vz,z:vz,scale:focal/vz}};
M.pointOnPolyline=(pts,t)=>{if(!pts.length)return{x:0,y:0,z:0};const lens=[];let total=0;for(let i=1;i<pts.length;i++){const a=pts[i-1],b=pts[i],l=Math.hypot(b.x-a.x,b.y-a.y,b.z-a.z);lens.push(l);total+=l}let d=((t%1)+1)%1*total;for(let i=0;i<lens.length;i++){if(d<=lens[i]){const a=pts[i],b=pts[i+1],q=lens[i]?d/lens[i]:0;return{x:M.lerp(a.x,b.x,q),y:M.lerp(a.y,b.y,q),z:M.lerp(a.z,b.z,q)}}d-=lens[i]}return pts[pts.length-1]};
// V35 W2 canonical bridge geometry. Single source of truth for the Canvas scene,
// the V32 WebGL drive layer and the drive route. Only 2890/1420/625 come from public
// engineering data; tower/cable/width values are conceptual modelling, not as-built.
const BG={
 deckY:650,waterY:25,clearance:625,
 mainSpan:1420,towerX:710,totalLength:2890,
 towerTopY:910,towerH:260,towerBaseY:615,pylonTotalH:295,
 saddleY:908,cableMidY:755,sag:153,
 hangerCount:88,hangerSpacing:1420/89,hangerBottomY:658,
 deckWidth:25,deckHalfZ:12.5,railingZ:12.5,cablePlaneZ:11,towerLegZ:13.5,
 platformY:650,platformLength:2890,rampSlopeWest:37/695,rampSlopeEast:16/385,
 riverSurfaceSlope:0.009,anchorY:662,
 // T2-FIT-05/06: render-side landing values are published here so tests and the
 // renderer measure the same numbers. Populated once by engine.computeStructureAnchors().
 approachAbutmentClearance:26,
 struct:{towerFoundationBottom:{west:null,east:null},approachAbutmentBottom:{west:null,east:null}}
};
BG.cableY=x=>{const t=Math.min(Math.abs(x),BG.towerX);return BG.cableMidY+BG.sag*(t/BG.towerX)*(t/BG.towerX)};
BG.cableYSide=x=>{const t=Math.abs(x);if(t<=BG.towerX)return BG.cableY(x);return BG.saddleY-(BG.saddleY-BG.anchorY)*(t-BG.towerX)/(BG.totalLength/2-BG.towerX)};
BG.hangerX=k=>-BG.towerX+(k+1)*BG.hangerSpacing;
BG.clearanceAt=z=>BG.deckY-(BG.waterY-BG.riverSurfaceSlope*z);
BG.bindStruct=v=>{BG.struct.towerFoundationBottom=v.towerFoundationBottom;BG.struct.approachAbutmentBottom=v.approachAbutmentBottom;};
M.bridgeGeom=NS.BridgeGeom=Object.freeze(BG);
// V35 W2 overview scale constants (analysis/specs/overview_scale.md §1/§3.1). HUD,
// legends and screenshots must read these numbers instead of local literals.
M.overviewScale=NS.OverviewScale={
 realDistKm:127.258,sceneUnits:2413.21,mPerUnit:52.7339,azimuthOffsetDeg:30.1,
 panels:{huajiang:{mPerUnit:2.8986,vExag:2.087},fast:{mPerUnit:5.7803,vExag:3.006}},
 quietRings:[525,1050,3150],quietScalePerMetre:0.105,
 text:{compress:'跨区压缩：真实 127.3 km → 画面 2.41 km（1:52.73，非等比）',azimuth:'方位偏移：+30.1°（场景 302.75° vs 真实 272.87°）',exag:'垂直夸张：花江 2.09× / 天眼 3.01×（水平 1:2.90 / 1:5.78）'}
};
NS.SpatialVerticalExag=M.overviewScale.panels;
window.SPATIAL_VERTICAL_EXAG=NS.SpatialVerticalExag;
NS.Math3D=M})(window.SpatialApp=window.SpatialApp||{});
