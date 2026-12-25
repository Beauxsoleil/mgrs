/* Meshtastic BLE client. Only request the initial snapshot. No mesh transmissions. */
(() => {
  const service = '6ba1b218-15a8-461f-9fa8-5dcae273eafd';
  const fromRadio = '2c55e69e-4993-11ed-b878-0242ac120002';
  const toRadio = 'f75c76d2-129e-4dad-a1dd-7866124401e7';
  const fromNum = 'ed9da18c-a800-4f66-a670-aa7547e34453';

  // Bounded subset of meshtastic/mesh.proto. Skip unrelated fields and frames.
  function fields(view) {
    if (!(view instanceof DataView) || view.byteLength > 1024) throw Error('frame');
    const result = new Map();
    let i = 0;
    function integer() {
      let n = 0;
      for (let j = 0; j < 10; j++) {
        const b = view.getUint8(i++);
        n += (b & 127) * 2 ** (7*j);
        if (b < 128) return n;
      }
      throw Error('varint');
    }
    while (i < view.byteLength) {
      const tag = integer(), key = Math.floor(tag / 8);
      if (!key || key > 536870911) throw Error('tag');
      switch (tag % 8) {
        case 0: result.set(key, integer()); break;
        case 1: i += 8; break;
        case 2: {
          const length = integer();
          if (length > view.byteLength - i) throw Error('length');
          result.set(key, new DataView(view.buffer, view.byteOffset + i, length));
          i += length;
          break;
        }
        case 5: result.set(key, view.getUint32(i, true)); i += 4; break;
        default: throw Error('wire type');
      }
      if (i > view.byteLength) throw Error('truncated');
    }
    return key => result.get(key);
  }

  const validId = id => Number.isInteger(id) && id > 0 && id < 0xffffffff;
  function decode(view) {
    const frame = fields(view);
    if (frame(3)) {
      const local = fields(frame(3))(1);
      return validId(local) ? {local} : null;
    }
    let id, position;
    if (frame(4)) {
      const node = fields(frame(4));
      id = node(1);
      position = node(3);
    } else if (frame(2)) {
      const packet = fields(frame(2));
      if (!packet(4)) return null;
      const data = fields(packet(4));
      if (data(1) !== 3) return null; // POSITION_APP
      id = packet(1);
      position = data(2);
    }
    if (!position || !validId(id)) return null;
    const p = fields(position);
    if (![p(1), p(2)].every(Number.isInteger)) return null;
    const lat = (p(1)|0)/1e7, lon = (p(2)|0)/1e7;
    if ((!lat && !lon) || Math.abs(lat)>85 || Math.abs(lon)>180) return null;
    const time = Number.isInteger(p(4)) ? p(4)*1000 : 0;
    return {id, ll:[lon,lat], time, bits:p(23), sats:p(19)};
  }

  function age(time, now) {
    if (!time || time > now) return 'Age unknown';
    const minutes = Math.floor((now-time)/60000);
    if (minutes >= 5) return 'Stale · '+minutes+' min ago';
    return minutes ? minutes+' min ago' : 'Under 1 min ago';
  }
  if (typeof document === 'undefined') {
    module.exports = {decode, age};
    return;
  }

  const section = document.createElement('details');
  section.className = 'tool-section';
  section.innerHTML = `<summary>Mesh tracking · Beta</summary>
    <div class="hint">Use a trusted Bluetooth browser. Connecting reads the radio snapshot, including private settings. Only positions for these two IDs are displayed.</div>
    <label for="meshPeer">Partner node ID · 8 hex digits</label>
    <div class="row"><input id="meshPeer" placeholder="!1234abcd" maxlength="9" autocomplete="off" spellcheck="false" style="min-width:0;flex:1">
    <button id="meshConnect" class="p">Connect</button></div>
    <div class="hint" id="meshState" role="status"></div>
    <div id="meshList"></div>
    <div class="hint">Reported positions may be approximate. IDs are not proof of identity. Disconnect clears markers.</div>`;
  $('gpsStart').closest('details').after(section);
  const button = $('meshConnect'), peer = $('meshPeer'), status = $('meshState');
  const supported = !!navigator.bluetooth?.requestDevice;
  button.disabled = !supported;
  status.textContent = supported ? 'Close other radio clients before connecting.' :
    'Web Bluetooth unavailable. On iPhone use the Meshtastic app separately. This page needs a compatible Bluetooth bridge.';
  let active;
  const hex = id => '!'+id.toString(16).padStart(8,'0');

  function render(s) {
    for (const [id, fix] of s.fixes) {
      const label = id === s.local ? 'My radio' : 'Partner';
      const elapsed = age(fix.time, Date.now());
      const old = /Stale|unknown/.test(elapsed);
      if (!fix.marker) {
        const el = document.createElement('div');
        el.style.cssText = 'color:white;font:bold 12px system-ui;padding:5px 8px;border:2px solid white;border-radius:12px;pointer-events:none';
        fix.marker = new maplibregl.Marker({element:el}).setLngLat(fix.ll).addTo(map);
        fix.row = document.createElement('button');
        fix.row.style.cssText = 'display:block;width:100%;white-space:normal;margin:6px 0;text-align:left';
        fix.row.onclick = () => map.flyTo({center:fix.ll,zoom:Math.max(14,map.getZoom())});
        $('meshList').append(fix.row);
      }
      const el = fix.marker.getElement();
      el.style.background = old ? '#475569' : id === s.local ? '#075985' : '#166534';
      el.textContent = label+' · '+elapsed;
      fix.marker.setLngLat(fix.ll);
      let grid;
      try { grid = fmtMGRS(...fix.ll); } catch { grid = fix.ll.join(', '); }
      const precision = Number.isInteger(fix.bits) ? ' · '+fix.bits+' bits' : '';
      const sats = Number.isInteger(fix.sats) ? ' · '+fix.sats+' sats' : '';
      fix.row.textContent = label+' '+hex(id)+' · '+elapsed+' · '+grid+precision+sats;
    }
  }

  function stop(s, message) {
    if (active !== s) return;
    active = null;
    clearInterval(s.timer);
    s.device?.removeEventListener('gattserverdisconnected',s.lost);
    s.notify?.removeEventListener('characteristicvaluechanged',s.drain);
    if (s.device?.gatt.connected) s.device.gatt.disconnect();
    for (const fix of s.fixes.values()) fix.marker?.remove();
    $('meshList').replaceChildren();
    peer.disabled = false;
    button.textContent = 'Connect';
    status.textContent = message;
  }

  async function connect(s) {
    const check = () => { if (active !== s) throw Error('cancelled'); };
    s.lost = () => stop(s,'Radio disconnected. Reconnect to resume.');
    try {
      s.device = await navigator.bluetooth.requestDevice({filters:[{services:[service]}]});
      check();
      s.device.addEventListener('gattserverdisconnected',s.lost);
      const server = await s.device.gatt.connect();
      if (active !== s) { if (active?.device !== s.device) server.disconnect(); return; }
      const gatt = await server.getPrimaryService(service);
      check();
      const input = await gatt.getCharacteristic(fromRadio);
      check();
      const output = await gatt.getCharacteristic(toRadio);
      check();
      s.notify = await gatt.getCharacteristic(fromNum);
      check();
      s.drain = async () => {
        if (active !== s || s.busy) return;
        s.busy = true;
        try {
          for (let i=0; i<128 && active===s; i++) {
            const bytes = await input.readValue();
            if (active !== s || !bytes.byteLength) break;
            let update;
            try { update = decode(bytes); } catch { continue; }
            if (!update) continue;
            if (update.local) {
              s.local = update.local;
              if (s.local === s.peer) return stop(s,'Enter the other radio’s ID.');
              continue;
            }
            if (update.id !== s.local && update.id !== s.peer) continue;
            const existing = s.fixes.get(update.id);
            if (existing?.time && existing.time <= Date.now() && update.time < existing.time) continue;
            s.fixes.set(update.id, Object.assign(existing || {}, update));
          }
          if (active === s) {
            render(s);
            status.textContent = s.local ? 'Connected '+hex(s.local)+(s.fixes.has(s.peer)?'':' · waiting for partner position') : 'Waiting for radio identity…';
          }
        } catch { stop(s,'Bluetooth read failed. Reconnect to retry.'); }
        finally { s.busy = false; }
      };
      await s.notify.startNotifications();
      check();
      // ToRadio.want_config_id (field 3), nonzero snapshot request.
      await output.writeValueWithResponse(Uint8Array.of(0x18, 42));
      check();
      s.notify.addEventListener('characteristicvaluechanged',s.drain);
      s.timer = setInterval(() => { render(s); s.drain(); }, 5000);
      s.drain();
    } catch { stop(s,'Connection cancelled or unavailable. Check pairing and close other radio clients.'); }
  }

  button.onclick = () => {
    if (active) return stop(active,'Disconnected.');
    const raw = peer.value.trim().replace(/^!/,''), id = parseInt(raw,16);
    if (!/^[a-f0-9]{8}$/i.test(raw) || !validId(id)) {
      status.textContent = 'Enter the full partner ID, for example !1234abcd.';
      return;
    }
    peer.disabled = true;
    button.textContent = 'Disconnect';
    status.textContent = 'Connecting…';
    active = {peer:id, fixes:new Map()};
    connect(active);
  };
  addEventListener('pagehide', () => { if (active) stop(active,'Disconnected.'); });
})();
