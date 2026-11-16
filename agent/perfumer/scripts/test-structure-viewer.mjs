/** Actual structure render functions under a viewer double; no WebGL or calculation. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
const source=html.slice(html.indexOf('function xyzString('),html.indexOf('function updateStructTable('));
const controls=new Map(),viewers=[];
const handlers=new Map();
const host={innerHTML:'',addEventListener(name,handler){handlers.set(name,handler);},removeEventListener(name){handlers.delete(name);},querySelector(selector){if(!controls.has(selector))controls.set(selector,{remove(){}});return controls.get(selector);}};
const Jmol={Si:0xf0c8a0,Ge:0x668f8f};
const mol={elementColors:{Jmol},createViewer(element,config){
  const viewer={element,config,lines:[],models:[],zooms:[],renders:0,
    clear(){this.models=[];this.lines=[];},setViewStyle(style){this.viewStyle=style;},addModel(xyz,format){this.models.push({xyz,format});},
    setStyle(selection,style){this.style=style;},addCylinder(spec){this.lines.push(spec);},zoomTo(){this.fit=true;},
    zoom(scale){this.zooms.push(scale);},render(){this.renders++;}};
  viewers.push(viewer);return viewer;
}};
const st={formula:'GeSi',lattice:[[3,1,0],[.5,4,.25],[-.75,0,7]],sites:[
  {element:'Si',frac:[0,0,0]},{element:'Ge',frac:[.25,.25,.25]}]};
const before=JSON.stringify(st);
const context=vm.createContext({window:{$3Dmol:mol},$3Dmol:mol,$:()=>host,ui:(zh,en)=>en,lastStruct:st,_mol:null});
vm.runInContext(source,context);context.structure=st;vm.runInContext('drawStruct3D(structure)',context);
const viewer=viewers[0];
assert.equal(viewer.config.backgroundColor,'#ffffff');assert.equal(viewer.config.backgroundAlpha,1);
assert.equal(viewer.viewStyle.style,'');assert.equal(viewer.style.sphere.scale,.26);assert.equal(viewer.style.stick.radius,.1);
assert.equal(viewer.style.sphere.colorscheme.map,Jmol);assert.equal(viewer.style.stick.colorscheme.map,Jmol);
assert.equal(viewer.models[0].format,'xyz');assert.match(viewer.models[0].xyz,/Ge 0.68750 1.25000 1.81250/);
assert.equal(viewer.lines.length,12);
const degree=new Map();
for(const line of viewer.lines){
  assert.equal(line.color,'#a1a1a6');assert.equal(line.radius,viewer.lines[0].radius);assert(line.radius>=.025&&line.radius<=.07);
  for(const end of [line.start,line.end]){const key=JSON.stringify(end);degree.set(key,(degree.get(key)||0)+1);}
  const vector=['x','y','z'].map(axis=>line.end[axis]-line.start[axis]);
  assert(st.lattice.some(row=>row.every((value,axis)=>Math.abs(value-vector[axis])<1e-12)),JSON.stringify(vector));
}
assert.equal(degree.size,8);assert([...degree.values()].every(value=>value===3));
assert(degree.has(JSON.stringify({x:2.75,y:5,z:7.25})),'Oblique cell opposite corner uses full lattice vectors');
assert.equal(JSON.stringify(st),before,'Rendering must preserve saved scientific data');
assert.equal(controls.get('#btnResetView').textContent,'Reset view');
controls.get('#btnResetView').onclick();assert.equal(viewers.length,1,'Reset reuses the existing viewer and resize observers');assert.equal(viewers[0].zooms.at(-1),1.4);
handlers.get('wheel')({deltaY:-100,deltaMode:0,preventDefault(){},stopImmediatePropagation(){}});assert(viewers[0].zooms.at(-1)>1,'Wheel up zooms in');
handlers.get('wheel')({deltaY:100,deltaMode:0,preventDefault(){},stopImmediatePropagation(){}});assert(viewers[0].zooms.at(-1)<1,'Wheel down zooms out');
console.log('PASS opaque-white viewer, element palette, atom/bond scales, exact oblique cell edges drawn as uniform tubes, unchanged input and reset behavior.');
