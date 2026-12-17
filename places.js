// Second place search for businesses OpenStreetMap lacks, using Overture Maps' free open data.
// The data is one huge map file read in small tiles, so it can only be searched around a known spot.
const OV_ZOOM = 14;
let ovReady = null;
const ovTiles = new Map();
const searchLayer = L.layerGroup().addTo(map);

function ovOpen() {
  ovReady ||= (async () => {
    const script = new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'places-lib.js';
      s.onload = ok;
      s.onerror = fail;
      document.head.append(s);
    });
    // releases are replaced monthly and old ones are deleted, so the current name is always looked up
    const [cat] = await Promise.all([fetch('https://stac.overturemaps.org/catalog.json').then(r => r.json()), script]);
    return new PlaceTiles.PMTiles(`https://tiles.overturemaps.org/${cat.latest}/places.pmtiles`);
  })().catch(err => { ovReady = null; throw err; });
  return ovReady;
}

async function ovTile(x, y) {
  const key = `${x}/${y}`;
  if (!ovTiles.has(key)) {
    const job = (async () => {
      const tile = await (await ovOpen()).getZxy(OV_ZOOM, x, y);
      const layer = tile && PlaceTiles.decode(tile.data).layers.place;
      const out = [];
      for (let i = 0; i < (layer?.length || 0); i++) {
        const f = layer.feature(i), p = f.properties;
        if (!p['@name'] || /closed/.test(p.operating_status || '')) continue;
        const [lon, lat] = f.toGeoJSON(x, y, OV_ZOOM).geometry.coordinates;
        out.push({ name: p['@name'], lat, lon, p });
      }
      return out;
    })();
    ovTiles.set(key, job);
    job.catch(() => ovTiles.delete(key));
    if (ovTiles.size > 60) ovTiles.delete(ovTiles.keys().next().value);
  }
  return ovTiles.get(key);
}

const ovWords = s => (s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) || [];
const ovJson = s => { try { return JSON.parse(s)[0]; } catch { return undefined; } };

function ovMatch(words, name) {
  const have = ovWords(name);
  return words.every(w => have.some(h => (/^[\x00-\x7f]+$/.test(w) ? h.startsWith(w) : h.includes(w))));
}

// areaText holds the words that only say where the place is ("Ipoh, Perak, Malaysia")
async function ovSearch(q, lat, lon, areaText = '') {
  const area = new Set(ovWords(areaText));
  const all = ovWords(q);
  const words = all.filter(w => !area.has(w));
  if (!words.length) return [];
  const n = 2 ** OV_ZOOM, r = lat * Math.PI / 180;
  const cx = Math.floor((lon + 180) / 360 * n), cy = Math.floor((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * n);
  for (const ring of [[0, 1], [2, 2]]) {
    const jobs = [];
    for (let dx = -ring[1]; dx <= ring[1]; dx++) for (let dy = -ring[1]; dy <= ring[1]; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) >= ring[0]) jobs.push(ovTile(cx + dx, cy + dy));
    }
    const tiles = (await Promise.allSettled(jobs)).filter(t => t.status === 'fulfilled');
    if (!tiles.length) throw new Error('place data unavailable');
    const hits = tiles.flatMap(t => t.value).filter(o => ovMatch(words, o.name));
    // fewest extra words first, then the most trusted record; duplicates at the same spot are dropped
    const extra = o => ovWords(o.name).filter(w => !all.includes(w)).length;
    hits.sort((a, b) => extra(a) - extra(b) || b.p.confidence - a.p.confidence);
    const seen = [];
    for (const h of hits) if (!seen.some(s => map.distance(s, h) < 80)) seen.push(h);
    if (seen.length) return seen.slice(0, 5).map(ovPlace);
  }
  return [];
}

function ovPlace({ name, lat, lon, p }) {
  const a = ovJson(p.addresses) || {};
  const kind = [p.basic_category, p.taxonomy?.match(/"primary":"([^"]+)"/)?.[1]].join(' ').replace(/_/g, ' ');
  const byKind = guessCat(kind);
  return {
    name, lat, lon, cat: byKind === 'other' ? guessCat(name) : byKind,
    address: [a.freeform, a.postcode, a.locality].filter(Boolean).join(', ').replace(/;;/g, '-'),
    tags: { name, phone: ovJson(p.phones), website: ovJson(p.websites) },
  };
}

function showFound(f) {
  searchLayer.clearLayers();
  const m = addBlip(CAT[f.cat], f.tags, f.lat, f.lon, 0, searchLayer);
  map.setView([f.lat, f.lon], 17);
  m.openPopup();
}
