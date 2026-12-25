const {test} = require('node:test');
const assert = require('node:assert/strict');
const {decode, age} = require('./mesh.js');
const view = bytes => new DataView(Uint8Array.from(bytes).buffer);
const fixed = n => [n,n>>>8,n>>>16,n>>>24].map(v=>v&255);
const sub = (tag,bytes) => [tag,bytes.length,...bytes];
const pos = [13,...fixed(425000000),21,...fixed(-1145000000),37,...fixed(1700000000)];
const node = id => view(sub(34,[8,id,...sub(26,pos)]));
const packet = (id,port=3) => view(sub(18,[13,...fixed(id),...sub(34,[8,port,...sub(18,pos)])]));
test('snapshot and radio positions preserve signed coordinates',()=>{
  assert.deepEqual(decode(node(1)).ll,[-114.5,42.5]);
  assert.equal(decode(packet(0xf0000001)).id,0xf0000001);
  assert.equal(decode(packet(2)).time,1700000000000);
});
test('skip non-position, invalid and truncated data',()=>{
  assert.equal(decode(packet(2,1)),null);
  assert.equal(decode(node(0)),null);
  assert.equal(decode(view(sub(34,[8,1,...sub(26,[13,1,0,0,0])]))),null);
  assert.throws(()=>decode(view([34,9,0])));
});
test('age never substitutes arrival time for the fix',()=>{
  assert.match(age(0,999),/unknown/);
  assert.match(age(1000,999),/unknown/);
  assert.match(age(1,300001),/Stale/);
  assert.match(age(1,1000),/Under/);
});
test('two radios only, no configuration changes, clean disconnect',async()=>{
  const elements={}, markers=[], writes=[];
  const el=()=>({style:{},children:[],closest(){return this},after(){},append(c){this.children.push(c)},replaceChildren(){this.children=[]}});
  const $=id=>elements[id]??=el();
  const frames=[view([26,2,8,1]),node(1),packet(2),packet(3),view([])];
  const characteristic = Object.assign(new EventTarget(),{
    async readValue(){return frames.shift()},
    async startNotifications(){},
    async writeValueWithResponse(v){writes.push([...v])}
  });
  const device=Object.assign(new EventTarget(),{gatt:{
    connected:true, disconnect(){this.connected=false},async connect(){return this},
    async getPrimaryService(){return this},async getCharacteristic(){return characteristic}
  }});
  const ctx={$,document:{createElement:el},navigator:{bluetooth:{requestDevice:async()=>device}},
    DataView, addEventListener(){},setInterval(){},clearInterval(){},map:{},fmtMGRS:()=> 'grid',
    maplibregl:{Marker:class {
      constructor({element}){this.el=element;markers.push(this)}
      getElement(){return this.el} setLngLat(){return this} addTo(){return this} remove(){this.removed=true}
    }}};
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('./mesh.js'),'utf8'),ctx);
  $('meshPeer').value='!00000002';
  $('meshConnect').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes,[[24,42]]);
  assert.equal(markers.length,2);
  assert.match(markers[1].el.textContent,/Partner.*Stale/);
  device.dispatchEvent(new Event('gattserverdisconnected'));
  assert.ok(markers.every(m=>m.removed));
  assert.equal($('meshList').children.length,0);
});
