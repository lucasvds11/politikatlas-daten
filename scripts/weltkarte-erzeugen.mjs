// Politikatlas Weltkarte
// Erzeugt die eingebaute Weltkarte der App (Politikatlas/Politikatlas/Daten/Weltkarte.json) aus
// Natural Earth (Admin 0 – Countries, 1:10 Mio., gemeinfrei) in der flächentreuen Equal-Earth-Projektion.
// Grenzen aus deutscher Sicht (Natural Earth "point of view" DEU): Die Krim gehört zur Ukraine,
// die Westsahara ist eigenes Gebiet. Die Standardfassung zeigt die De-facto-Grenzen.
// Die Geometrie ändert sich praktisch nie und wird deshalb mit der App ausgeliefert. Die Zahlen,
// mit denen die Länder eingefärbt werden, kommen live aus v1/migration.json (siehe aktualisieren.mjs).
//
// Lauf: node weltkarte-erzeugen.mjs [geojson-datei-oder-url] [ziel.json]   (Node 20+, keine Abhängigkeiten)
//
// Ausgabe:
// { quelle, projektion: "Equal Earth", seitenverhaeltnis: Breite/Höhe, skala: 10000,
//   rahmen: [x, y, x, y, …],                     // Umriss der Projektion (abgeschnitten bei 60° Süd)
//   laender: [{ code: "DE", name: "Deutschland", ringe: [[x, y, x, y, …], …] }, …] }
// Koordinaten sind ganze Zahlen: x von 0 bis skala, y von 0 (Nordpol) bis skala/seitenverhaeltnis.
// Wie Daten/Landkarte.swift: geteilt durch skala ergibt x 0…1 und y 0…1/Seitenverhältnis.
// Innenringe (Löcher, z. B. Lesotho in Südafrika) werden in der App per Even-Odd-Füllung frei gelassen.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HIER = dirname(fileURLToPath(import.meta.url));
// Eine Fassung aus deutscher Sicht gibt es nur im Maßstab 1:10 Mio. (1:50 Mio. _deu existiert nicht)
const QUELLE = process.argv[2] ?? "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_0_countries_deu.geojson";
const ZIEL = process.argv[3] ?? join(HIER, "Politikatlas/Politikatlas/Daten/Weltkarte.json");

const SUED = -60;          // Antarktis wird weggelassen, Karte endet hier
const SKALA = 10000;       // Rasterung der Koordinaten
const TOLERANZ = 0.0016;   // Douglas-Peucker in Projektionseinheiten (Breite der Karte ≈ 5,41)
const MIN_FLAECHE = 0.00004; // kleinere Inseln fallen weg, außer sie sind die größte Fläche ihres Landes

// Einige Gebiete führt Natural Earth gesondert, Eurostat zählt sie beim Staat
const ZUORDNUNG = {
  SOL: "SO", // Somaliland → Somalia
  CYN: "CY", // Nordzypern → Zypern
  KAS: "",   // Siachen-Gletscher (umstritten) → ohne Land
  ESB: "GB", // Dekelia (britische Militärbasis auf Zypern) → Vereinigtes Königreich
  WSB: "GB", // Akrotiri (ebenso)
  USG: "CU", // Guantanamo (von den USA gepachtet, kubanisches Staatsgebiet) → Kuba
  BRT: "",   // Bir Tawil (von keinem Staat beansprucht) → ohne Land
  PGA: "",   // Spratly-Inseln (umstritten) → ohne Land
  SCR: "",   // Scarborough-Riff (umstritten) → ohne Land
};
// Fehlende oder falsche deutsche Namen in Natural Earth
const NAMEN = {
  UMI: "Kleinere Amerikanische Überseeinseln",
  PGA: "Spratly-Inseln", // NAME_DE ist dort fälschlich "Wake"
};
const OHNE = new Set(["ATA"]); // Antarktis

// ---------- Equal Earth (Šavrič, Patterson, Jenny 2018) ----------

const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796;
const M = Math.sqrt(3) / 2;

function projiziere(lon, lat) {
  const l = (lon * Math.PI) / 180;
  const p = (Math.max(Math.min(lat, 90), -90) * Math.PI) / 180;
  const t = Math.asin(M * Math.sin(p));
  const t2 = t * t, t6 = t2 * t2 * t2;
  const x = (2 * Math.sqrt(3) * l * Math.cos(t)) / (3 * (9 * A4 * t6 * t2 + 7 * A3 * t6 + 3 * A2 * t2 + A1));
  const y = t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2));
  return [x, y];
}

const [X_MAX] = projiziere(180, 0);
const [, Y_NORD] = projiziere(0, 90);
const [, Y_SUED] = projiziere(0, SUED);
const BREITE = 2 * X_MAX;
const HOEHE = Y_NORD - Y_SUED;

// Projektion → 0…SKALA (x) und 0…SKALA/Seitenverhältnis (y, nach unten)
const raster = ([x, y]) => [Math.round(((x + X_MAX) / BREITE) * SKALA), Math.round(((Y_NORD - y) / BREITE) * SKALA)];

// ---------- Vereinfachung ----------

function abstandZurStrecke(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = a[0] + t * dx - p[0], qy = a[1] + t * dy - p[1];
  return Math.sqrt(qx * qx + qy * qy);
}

function douglasPeucker(punkte, toleranz) {
  if (punkte.length < 3) return punkte;
  const behalten = new Uint8Array(punkte.length);
  behalten[0] = behalten[punkte.length - 1] = 1;
  const stapel = [[0, punkte.length - 1]];
  while (stapel.length) {
    const [a, b] = stapel.pop();
    let max = 0, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = abstandZurStrecke(punkte[i], punkte[a], punkte[b]);
      if (d > max) { max = d; idx = i; }
    }
    if (max > toleranz && idx > 0) {
      behalten[idx] = 1;
      stapel.push([a, idx], [idx, b]);
    }
  }
  return punkte.filter((_, i) => behalten[i]);
}

/** Geschlossener Ring: am weitesten entfernten Punkt teilen, damit der Start nicht als Ecke festklebt */
function vereinfacheRing(ring, toleranz) {
  const offen = ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1] ? ring.slice(0, -1) : ring;
  if (offen.length < 4) return offen;
  let weit = 0, max = -1;
  for (let i = 1; i < offen.length; i++) {
    const d = (offen[i][0] - offen[0][0]) ** 2 + (offen[i][1] - offen[0][1]) ** 2;
    if (d > max) { max = d; weit = i; }
  }
  const erste = douglasPeucker(offen.slice(0, weit + 1), toleranz);
  const zweite = douglasPeucker([...offen.slice(weit), offen[0]], toleranz);
  return [...erste, ...zweite.slice(1, -1)];
}

const flaeche = (ring) => {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(s) / 2;
};

// ---------- Ablauf ----------

async function ladeGeojson(quelle) {
  if (/^https?:/.test(quelle)) {
    const res = await fetch(quelle, { headers: { "user-agent": "Politikatlas-Weltkarte/1.0" } });
    if (!res.ok) throw new Error(`${quelle}: HTTP ${res.status}`);
    return res.json();
  }
  return JSON.parse(await readFile(quelle, "utf8"));
}

const geo = await ladeGeojson(QUELLE);
const jeLand = new Map(); // code → { code, name, polygone: [[ring, …], …] }
let ueberDatumsgrenze = 0;

for (const f of geo.features ?? []) {
  const p = f.properties ?? {};
  const a3 = p.ADM0_A3;
  if (OHNE.has(a3)) continue;
  let code = ZUORDNUNG[a3] ?? p.ISO_A2_EH ?? p.ISO_A2;
  if (!code || code === "-99") code = "";
  const name = NAMEN[a3] ?? p.NAME_DE ?? p.NAME ?? code;
  const schluessel = code || `-${a3}`;
  const land = jeLand.get(schluessel) ?? { code, name, polygone: [] };
  // Bei zusammengelegten Gebieten (Somaliland, Nordzypern, Außengebiete Australiens) gilt der Name des Staats
  if (p.ISO_A2 === code && ZUORDNUNG[a3] === undefined) land.name = name;
  jeLand.set(schluessel, land);

  const g = f.geometry;
  const polygone = g?.type === "Polygon" ? [g.coordinates] : g?.type === "MultiPolygon" ? g.coordinates : [];
  for (const polygon of polygone) {
    const ringe = [];
    for (const ring of polygon) {
      // Natural Earth teilt Russland, Fidschi usw. schon an der Datumsgrenze. Nur zur Kontrolle zählen.
      for (let i = 1; i < ring.length; i++) if (Math.abs(ring[i][0] - ring[i - 1][0]) > 180) ueberDatumsgrenze++;
      if (ring.every(([, lat]) => lat < SUED)) continue;
      ringe.push(ring.map(([lon, lat]) => projiziere(lon, Math.max(lat, SUED))));
    }
    if (ringe.length) land.polygone.push(ringe);
  }
}

const laender = [];
let punkteGesamt = 0;
for (const land of jeLand.values()) {
  // Größte Fläche des Landes bleibt immer, auch wenn sie klein ist (Malta, Singapur, …)
  let groesste = null, groessteFlaeche = -1;
  for (const polygon of land.polygone) {
    const f = flaeche(polygon[0]);
    if (f > groessteFlaeche) { groessteFlaeche = f; groesste = polygon; }
  }
  const ringe = [];
  for (const polygon of land.polygone) {
    const istGroesste = polygon === groesste;
    if (!istGroesste && flaeche(polygon[0]) < MIN_FLAECHE) continue;
    polygon.forEach((ring, i) => {
      if (i > 0 && flaeche(ring) < MIN_FLAECHE) return; // winzige Löcher weglassen
      let einfach = vereinfacheRing(ring, istGroesste && groessteFlaeche < MIN_FLAECHE * 20 ? TOLERANZ / 4 : TOLERANZ);
      let gerastert = einfach.map(raster).filter((p, j, a) => j === 0 || p[0] !== a[j - 1][0] || p[1] !== a[j - 1][1]);
      if (gerastert.length < 3 && i === 0 && istGroesste) {
        // Sehr kleiner Staat: als kleines Quadrat um den Mittelpunkt darstellen, damit er antippbar bleibt
        const [x, y] = raster(ring[0]);
        gerastert = [[x - 4, y - 4], [x + 4, y - 4], [x + 4, y + 4], [x - 4, y + 4]];
      }
      if (gerastert.length < 3) return;
      punkteGesamt += gerastert.length;
      ringe.push(gerastert.flat());
    });
  }
  if (ringe.length) laender.push({ code: land.code, name: land.name, ringe });
}
laender.sort((a, b) => (a.code || "~").localeCompare(b.code || "~") || a.name.localeCompare(b.name, "de"));

// Umriss der Projektion: Nordkante (Pol als Linie), Meridiane ±180° und Südkante bei 60° Süd
const rahmen = [];
for (let lat = 90; lat >= SUED; lat -= 2) rahmen.push(raster(projiziere(180, lat)));
for (let lat = SUED; lat <= 90; lat += 2) rahmen.push(raster(projiziere(-180, lat)));

const aus = {
  quelle: { name: "Natural Earth – Admin 0 Countries 1:10 Mio., Sicht Deutschlands", url: "https://www.naturalearthdata.com/", lizenz: "Gemeinfrei" },
  projektion: "Equal Earth",
  suedgrenze: SUED,
  seitenverhaeltnis: Math.round((BREITE / HOEHE) * 10000) / 10000,
  skala: SKALA,
  rahmen: rahmen.flat(),
  laender,
};
const text = JSON.stringify(aus);
await writeFile(ZIEL, text);

console.log(`${laender.length} Gebiete, ${punkteGesamt} Punkte, ${(text.length / 1024).toFixed(0)} KB → ${ZIEL}`);
console.log(`Seitenverhältnis ${aus.seitenverhaeltnis} (ganze Equal-Earth-Projektion: ${(BREITE / (2 * Y_NORD)).toFixed(3)})`);
if (ueberDatumsgrenze) console.warn(`Achtung: ${ueberDatumsgrenze} Strecken springen über die Datumsgrenze`);
const ohneCode = laender.filter((l) => !l.code).map((l) => l.name);
if (ohneCode.length) console.log(`Ohne Ländercode: ${ohneCode.join(", ")}`);
