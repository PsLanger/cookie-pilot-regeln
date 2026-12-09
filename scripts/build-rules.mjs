#!/usr/bin/env node
// Erzeugt rules.json für das Firefox-Add-on "Cookie Pilot".
//
// Eingaben:
//   meine-regeln.json            deine eigenen Regeln (Export-Format des Add-ons)
//   <autoconsent>/rules/autoconsent/*.json   öffentliche Regeln von DuckDuckGo Autoconsent
// Ausgabe:
//   rules.json                   wird vom Add-on abonniert
//
// Aufruf: node scripts/build-rules.mjs [--autoconsent ./autoconsent] [--mine meine-regeln.json] [--out rules.json]
//
// Übernommen werden nur Autoconsent-Regeln, deren "Alle akzeptieren" aus genau einem Klick besteht.
// Mehrstufige Regeln, XPath-Selektoren und zu allgemeine Selektoren werden ausgelassen.
// Keine Abhängigkeiten außer Node.js 18+.

import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));

const AUTOCONSENT_DIR = args.autoconsent || './autoconsent';
const MINE = args.mine || 'meine-regeln.json';
const OUT = args.out || 'rules.json';

const MAX_SELECTOR = 500;
const MAX_PER_HOST = 20;
const MAX_GENERIC = 3000;

const stats = { autoconsentFiles: 0, generic: 0, site: 0, mine: 0, skipped: {}, kinds: {} };
const skip = (why) => { stats.skipped[why] = (stats.skipped[why] || 0) + 1; };

// ---------- Hilfsfunktionen ----------

const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const BAD_SUFFIX = /^(co|com|org|net|gov|ac|edu|or|ne|go)\.[a-z]{2}$/;

function cleanHost(h) {
  const host = String(h || '').trim().toLowerCase().replace(/^www\./, '');
  return HOST_RE.test(host) && !BAD_SUFFIX.test(host) ? host : '';
}

// Selektor (String oder Kette als Array) → Add-on-Format ("a >>> b"); null wenn ungeeignet
function toSelector(sel) {
  const parts = Array.isArray(sel) ? sel : [sel];
  if (!parts.length || parts.some((p) => typeof p !== 'string' || !p.trim())) return null;
  const xp = parts.filter((p) => p.startsWith('xpath/'));
  if (xp.length) {
    // XPath nur als einzelner Selektor (keine Kette); Autoconsent schreibt "xpath/<ausdruck>"
    if (parts.length !== 1) return null;
    const expr = parts[0].slice('xpath/'.length).trim();
    const s = 'xpath:' + expr;
    return expr && s.length <= MAX_SELECTOR ? s : null;
  }
  const s = parts.map((p) => p.trim()).join(' >>> ');
  return s.length <= MAX_SELECTOR ? s : null;
}

// Allgemeine Regeln (für alle Seiten) brauchen einen eindeutigen Selektor.
// ".yes" oder "button" würden auf beliebigen Seiten etwas treffen.
function specificEnough(sel) {
  if (sel.startsWith('xpath:')) return /cookie|consent|gdpr|privacy|cmp|rgpd|dsgvo|datenschutz/i.test(sel);
  return /[#[]/.test(sel) || /cookie|consent|gdpr|privacy|cmp|rgpd|dsgvo|banner|datenschutz/i.test(sel);
}

// "Alle akzeptieren" als genau ein Klick herausziehen. Erkannt werden drei Formen:
//   1. ein einzelner Klick-Schritt
//   2. ein Klick, danach nur Warte-/Prüfschritte              (z. B. "klicke X, prüfe ob weg")
//   3. "wenn A existiert, dann klicke X, sonst …"            → Klick X mit Bedingung A, der Sonst-Zweig entfällt
// Rückgabe: { sel, when? } oder null
const CLICK_KEYS = new Set(['waitForThenClick', 'click']);
const META_KEYS = new Set(['timeout', 'retry', 'retryInterval', 'comment', 'optional', 'check']);
const WAIT_KEYS = new Set(['waitFor', 'waitForVisible', 'wait', 'visible']);

function clicksOnly(steps) {
  if (!Array.isArray(steps) || !steps.length) return null;
  const clicks = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object' || step.all) return null;
    const keys = Object.keys(step).filter((k) => !META_KEYS.has(k));
    if (keys.length && keys.every((k) => CLICK_KEYS.has(k))) {
      clicks.push(step.waitForThenClick !== undefined ? step.waitForThenClick : step.click);
    } else if (keys.length && keys.every((k) => WAIT_KEYS.has(k))) {
      continue;
    } else {
      return null;
    }
  }
  return clicks.length === 1 ? clicks[0] : null;
}

function extractClick(optIn) {
  if (!Array.isArray(optIn) || !optIn.length) return null;
  const sel = clicksOnly(optIn);
  if (sel !== null) return { sel, kind: optIn.length === 1 ? 'single' : 'click+checks' };
  if (optIn.length === 1 && optIn[0].if && optIn[0].then) {
    const cond = optIn[0].if;
    if (Object.keys(cond).length !== 1 || cond.exists === undefined) return null;
    const thenSel = clicksOnly(optIn[0].then);
    if (thenSel === null) return null;
    return { sel: thenSel, when: cond.exists, kind: 'if-then' };
  }
  return null;
}

// Sichtbarer Banner-Container aus detectPopup (als Zusatzbedingung "when")
function popupSelector(detectPopup) {
  if (!Array.isArray(detectPopup) || detectPopup.length !== 1) return '';
  const v = detectPopup[0] && detectPopup[0].visible;
  const s = v !== undefined ? toSelector(v) : null;
  return s || '';
}

// Hosts aus runContext.urlPattern (bestmöglich); [] = nicht eindeutig
// Löst auch Alternativen auf: "shop\\.(de|at|com\\.au)" → shop.de, shop.at, shop.com.au
function hostsFromPattern(p) {
  if (typeof p !== 'string') return [];
  let s = p
    .replace(/\(\[[^\]]*\][^()]*\)\??/g, '')    // ([\w-]+\.)? usw.
    .replace(/\(\\w\+\\\.\)\??/g, '')            // (\w+\.)?
    .replace(/\((?:www|m|de|en)\\?\.\)\??/g, '')  // (www\.)?
    .replace(/\(\?:/g, '(')                        // (?: → (
    .replace(/\\\./g, '.');
  // name.(a|b|c) → (name.a|name.b|name.c)
  for (let i = 0; i < 3; i++) {
    s = s.replace(/([a-z0-9-]+(?:\.[a-z0-9-]+)*)\.\(([a-z0-9.|-]+)\)/gi, (_, name, alts) =>
      '(' + alts.split('|').map((a) => `${name}.${a}`).join('|') + ')');
  }
  const found = s.match(/[a-z0-9-]+(\.[a-z0-9-]+)+/gi) || [];
  return [...new Set(found.map(cleanHost).filter(Boolean))];
}

// ---------- Eigene Regeln ----------

function readMine() {
  if (!fs.existsSync(MINE)) { console.warn(`Hinweis: ${MINE} nicht gefunden – nur öffentliche Regeln.`); return {}; }
  const data = JSON.parse(fs.readFileSync(MINE, 'utf8'));
  const out = {};
  for (const [raw, list] of Object.entries(data.customRules || {})) {
    const host = raw === '*' ? '*' : cleanHost(raw);
    if (!host || !Array.isArray(list)) continue;
    for (const r of list) {
      if (!r || (r.action !== 'click' && r.action !== 'hide')) continue;
      const rule = { action: r.action, selector: String(r.selector || ''), text: String(r.text || '').toLowerCase(), origin: 'meine' };
      if (/^\d{4}-\d{2}-\d{2}$/.test(r.added || '')) rule.added = r.added;
      if (!rule.selector && !rule.text) continue;
      (out[host] = out[host] || []).push(rule);
      stats.mine++;
    }
  }
  return out;
}

// ---------- Autoconsent ----------

function readAutoconsent() {
  const dir = path.join(AUTOCONSENT_DIR, 'rules', 'autoconsent');
  if (!fs.existsSync(dir)) throw new Error(`Autoconsent-Regeln nicht gefunden unter ${dir}`);
  const generic = [];
  const site = {};
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let r;
    try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { skip('JSON-Fehler'); continue; }
    stats.autoconsentFiles++;
    // "cosmetic" = reiner Hinweis-Banner ohne echte Wahl; der Klick ist meist "OK"/"Verstanden"
    const found = extractClick(r.optIn);
    if (!found) { skip('mehrstufig'); continue; }
    const selector = toSelector(found.sel);
    if (!selector) { skip('ungültiger Selektor'); continue; }
    const rule = { action: 'click', selector, text: '', origin: `autoconsent: ${r.name}`.slice(0, 80) };
    const when = found.when !== undefined ? toSelector(found.when) : popupSelector(r.detectPopup);
    if (found.when !== undefined && !when) { skip('ungültige Bedingung'); continue; }
    if (when && when !== selector) rule.when = when;
    stats.kinds[found.kind] = (stats.kinds[found.kind] || 0) + 1;
    if (r.cosmetic) stats.kinds['davon Hinweis-Banner'] = (stats.kinds['davon Hinweis-Banner'] || 0) + 1;

    const pattern = r.runContext && r.runContext.urlPattern;
    if (pattern) {
      const hosts = hostsFromPattern(pattern);
      if (!hosts.length) { skip('Seite nicht eindeutig'); continue; }
      for (const h of hosts) (site[h] = site[h] || []).push(rule);
      stats.site++;
    } else {
      if (!specificEnough(selector)) { skip('Selektor zu allgemein'); continue; }
      generic.push(rule);
      stats.generic++;
    }
  }
  return { generic, site };
}

// ---------- Zusammenführen ----------

const mine = readMine();
const { generic, site } = readAutoconsent();

const customRules = {};
// Reihenfolge = Vorrang: eigene Regeln zuerst
for (const [h, list] of Object.entries(mine)) customRules[h] = [...list];
for (const [h, list] of Object.entries(site)) {
  const target = (customRules[h] = customRules[h] || []);
  for (const r of list) if (!target.some((x) => x.selector === r.selector)) target.push(r);
}
const seen = new Set((customRules['*'] || []).map((r) => r.selector));
customRules['*'] = [...(customRules['*'] || []), ...generic.filter((r) => !seen.has(r.selector) && seen.add(r.selector))];

// Grenzen des Add-ons einhalten
for (const [h, list] of Object.entries(customRules)) {
  const max = h === '*' ? MAX_GENERIC : MAX_PER_HOST;
  if (list.length > max) { stats.skipped['über Grenze'] = (stats.skipped['über Grenze'] || 0) + list.length - max; customRules[h] = list.slice(0, max); }
  if (!customRules[h].length) delete customRules[h];
}

const out = {
  format: 'cookie-pilot',
  version: 2,
  generated: new Date().toISOString(),
  sources: [
    { name: 'Meine Regeln', file: MINE },
    { name: 'DuckDuckGo Autoconsent', url: 'https://github.com/duckduckgo/autoconsent', license: 'MPL-2.0' }
  ],
  customRules
};

const json = JSON.stringify(out);
fs.writeFileSync(OUT, json + '\n');

const kb = (Buffer.byteLength(json) / 1024).toFixed(0);
console.log(`rules.json geschrieben: ${kb} KB`);
console.log(`  eigene Regeln:              ${stats.mine}`);
console.log(`  Autoconsent gelesen:        ${stats.autoconsentFiles}`);
console.log(`  übernommen, alle Seiten:    ${(customRules['*'] || []).length}`);
console.log(`  übernommen, einzelne Seite: ${stats.site}`);
console.log('  übernommen nach Form:', stats.kinds);
console.log('  ausgelassen:', stats.skipped);
if (Buffer.byteLength(json) > 512 * 1024) {
  console.error('FEHLER: rules.json ist größer als 512 KB – das Add-on würde sie ablehnen.');
  process.exit(1);
}
