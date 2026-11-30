/*!
 * CodeRead payload parser: turns a decoded QR string into a structured,
 * readable description. ES module — all UI strings go through t()/tp()
 * from ./i18n.js. Exposes the same API the original UMD build did
 * (QRParse.parse, formatJSON, totp, base32Decode, crc16,
 * splitUnescaped, gtinValid, prettyXML).
 */
import { t, tp } from './i18n.js';

const QRParse = (function () {
  'use strict';

  /* ------------------------------------------------------------------ helpers */

  function safeDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  function safeURL(s) { try { return new URL(s); } catch (e) { return null; } }
  function trunc(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '\u2026' : s; }
  function safeHref(u) { return /^https?:\/\//i.test(u || '') ? u : ''; }
  function fileSafe(name, fallback) {
    var s = String(name || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 48);
    return s || fallback;
  }

  function parseQuery(qs, plus) {
    var out = [];
    if (!qs) return out;
    qs.split('&').forEach(function (pair) {
      if (!pair) return;
      var i = pair.indexOf('=');
      var k = i < 0 ? pair : pair.slice(0, i);
      var v = i < 0 ? '' : pair.slice(i + 1);
      if (plus) { k = k.replace(/\+/g, ' '); v = v.replace(/\+/g, ' '); }
      out.push([safeDecode(k), safeDecode(v)]);
    });
    return out;
  }
  function qget(pairs, key) {
    var k = key.toLowerCase();
    for (var i = 0; i < pairs.length; i++) if (pairs[i][0].toLowerCase() === k) return pairs[i][1];
    return '';
  }

  // Split on an unescaped separator, removing backslash escapes as we go.
  function splitUnescaped(str, sep) {
    var out = [], cur = '';
    for (var i = 0; i < str.length; i++) {
      var c = str[i];
      if (c === '\\' && i + 1 < str.length) { cur += str[i + 1]; i++; continue; }
      if (c === sep) { out.push(cur); cur = ''; continue; }
      cur += c;
    }
    out.push(cur);
    return out;
  }
  // "K:V;K:V;;" (Wi-Fi, MeCard, MATMSG) -> [[KEY, value], ...]
  function parseKVBody(body) {
    var out = [];
    splitUnescaped(body, ';').forEach(function (p) {
      if (!p) return;
      var i = p.indexOf(':');
      if (i < 1) return;
      out.push([p.slice(0, i).toUpperCase(), p.slice(i + 1)]);
    });
    return out;
  }

  // iCalendar / vCard content lines
  function unfold(text) { return text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '').split('\n'); }
  function unescVC(v) { return v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1'); }
  // RFC-style "NAME;PARAM=V:VALUE" line — a ':' inside quotes does not end the name part.
  function parseContentLine(line) {
    var q = false, idx = -1;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (c === '"') q = !q;
      else if (c === ':' && !q) { idx = i; break; }
    }
    if (idx < 1) return null;
    var head = line.slice(0, idx).split(';');
    var name = head[0].replace(/^[\w-]+\./, '').toUpperCase();
    var types = [];
    head.slice(1).forEach(function (p) {
      var e = p.indexOf('=');
      if (e < 0) types.push(p.toUpperCase());
      else if (p.slice(0, e).toUpperCase() === 'TYPE') p.slice(e + 1).replace(/"/g, '').split(',').forEach(function (t) { types.push(t.toUpperCase()); });
    });
    return { name: name, types: types, value: line.slice(idx + 1) };
  }
  function typeLabel(types, nounKey) {
    var has = function (x) { return types.indexOf(x) >= 0; };
    if (has('CELL') || has('MOBILE')) return t('p.f.type.mobile');
    if (has('FAX')) return t('p.f.type.fax');
    var noun = t(nounKey);
    var suffix = nounKey.charAt(0).toUpperCase() + nounKey.slice(1);
    if (has('WORK')) return t('p.f.type.work' + suffix);
    if (has('HOME')) return t('p.f.type.home' + suffix);
    return cap(noun);
  }

  function mk(type, label, icon, extra) {
    return Object.assign({
      type: type, label: label, icon: icon, title: '', subtitle: '',
      fields: [], actions: [], warnings: [], view: null, alt: [], links: [], risk: 'ok', noHistory: false
    }, extra || {});
  }
  function addField(r, label, value, opts) {
    if (value === undefined || value === null || value === '') return;
    r.fields.push(Object.assign({ label: label, value: String(value) }, opts || {}));
  }
  function warn(r, level, text) {
    r.warnings.push({ level: level, text: text });
    if (level === 'danger') r.risk = 'danger';
    else if (level === 'warn' && r.risk !== 'danger') r.risk = 'warn';
  }
  function fmtDate(d, allDay) {
    try {
      return allDay
        ? d.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' })
        : d.toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (e) { return d.toISOString(); }
  }
  function fmtMoney(amount, cur) {
    var n = parseFloat(amount);
    if (isNaN(n)) return cur ? cur + ' ' + amount : String(amount);
    try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(n); }
    catch (e) { return (cur ? cur + ' ' : '') + amount; }
  }
  function regionName(code) {
    try { return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) || code; } catch (e) { return code; }
  }
  function groupIban(s) { return s.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim(); }

  /* ------------------------------------------------------------------ JSON */

  // Re-indents the original JSON text without re-serialising, so number literals stay exactly as scanned.
  function formatJSON(src) {
    var out = '', ind = 0, inStr = false, esc = false, i, c, j;
    var pad = function () { return '\n' + new Array(ind + 1).join('  '); };
    var ws = /\s/;
    for (i = 0; i < src.length; i++) {
      c = src[i];
      if (inStr) {
        out += c;
        if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; out += c; continue; }
      if (ws.test(c)) continue;
      if (c === '{' || c === '[') {
        j = i + 1;
        while (j < src.length && ws.test(src[j])) j++;
        if (src[j] === (c === '{' ? '}' : ']')) { out += c + src[j]; i = j; continue; }
        ind++; out += c + pad(); continue;
      }
      if (c === '}' || c === ']') { ind = Math.max(0, ind - 1); out += pad() + c; continue; }
      if (c === ',') { out += ',' + pad(); continue; }
      if (c === ':') { out += ': '; continue; }
      out += c;
    }
    return out;
  }
  function jsonStats(v) {
    var keys = 0, maxDepth = 0, nodes = 0;
    (function walk(x, d) {
      nodes++;
      if (d > maxDepth) maxDepth = d;
      if (Array.isArray(x)) x.forEach(function (y) { walk(y, d + 1); });
      else if (x && typeof x === 'object') Object.keys(x).forEach(function (k) { keys++; walk(x[k], d + 1); });
    })(v, 0);
    return { keys: keys, depth: maxDepth, nodes: nodes };
  }
  function parseJsonPayload(t) {
    if (!/^[\[{]/.test(t) || !/[\]}]$/.test(t)) return null;
    var v;
    try { v = JSON.parse(t); } catch (e) { return { error: e.message }; }
    if (v === null || typeof v !== 'object') return null;
    var isArr = Array.isArray(v), st = jsonStats(v), pretty = formatJSON(t);
    var r = mk('json', isArr ? t('p.t.jsonArray') : t('p.t.jsonObject'), 'braces');
    var named = !isArr && ['name', 'title', 'id', 'type', 'label'].map(function (k) { return v[k]; }).filter(function (x) { return typeof x === 'string' && x; })[0];
    if (isArr) r.title = tp(v.length, 'p.subtitle.jsonItems');
    else r.title = named ? trunc(named, 60) : tp(Object.keys(v).length, 'p.subtitle.jsonKeys');
    r.subtitle = isArr ? t('p.subtitle.jsonArray', { n: st.nodes })
      : trunc(Object.keys(v).slice(0, 5).join(', '), 80) + (Object.keys(v).length > 5 ? ', \u2026' : '');
    r.view = { kind: 'json', value: v, text: pretty, stats: st };
    r.actions.push({ id: 'copy-pretty', label: t('p.a.copyFormatted'), icon: 'copy', copy: pretty, primary: true });
    r.actions.push({ id: 'dl-json', label: t('p.a.dlJson'), icon: 'download', download: { name: 'qr-data.json', mime: 'application/json', content: pretty + '\n' } });
    return r;
  }

  /* ------------------------------------------------------------------ Wi-Fi */

  function parseWifi(t) {
    var kv = parseKVBody(t.replace(/^WIFI:/i, ''));
    var o = {};
    kv.forEach(function (p) { if (!(p[0] in o)) o[p[0]] = p[1]; });
    var pass = o.P || '', ssid = o.S || '';
    var auth = (o.T || (pass ? 'WPA' : 'nopass')).toUpperCase();
    var authLabel = ({ WPA: 'WPA/WPA2', WPA2: 'WPA2', WPA3: 'WPA3', SAE: 'WPA3', WEP: 'WEP', NOPASS: t('p.f.openNetwork'), 'WPA2-EAP': 'WPA2 Enterprise', EAP: 'WPA Enterprise' })[auth] || (o.T || t('p.f.unknown'));
    var hidden = /^true$/i.test(o.H || '');
    var r = mk('wifi', t('p.t.wifi'), 'wifi');
    r.title = ssid || t('p.f.noNetworkName');
    r.subtitle = authLabel + (hidden ? t('p.subtitle.hiddenSuffix') : '');
    addField(r, t('p.f.networkName'), ssid, { mono: true });
    addField(r, t('p.f.security'), authLabel);
    if (auth !== 'NOPASS') addField(r, t('p.f.password'), pass || t('p.f.none'), pass ? { kind: 'secret', mono: true } : {});
    if (hidden) addField(r, t('p.f.hiddenNet'), t('p.f.yes'));
    addField(r, t('p.f.eap'), o.E);
    addField(r, t('p.f.identity'), o.I);
    addField(r, t('p.f.anonIdentity'), o.A);
    addField(r, t('p.f.phase2'), o.PH2);
    if (auth === 'WEP') warn(r, 'warn', t('p.w.wep'));
    if (auth === 'NOPASS') warn(r, 'info', t('p.w.nopass'));
    if (pass) r.actions.push({ id: 'copy-pass', label: t('p.a.copyPass'), icon: 'key', copy: pass, primary: true });
    if (ssid) r.actions.push({ id: 'copy-ssid', label: t('p.a.copySsid'), icon: 'copy', copy: ssid });
    return r;
  }

  /* ------------------------------------------------------------------ contacts */

  function buildVCard(c) {
    var esc = function (s) { return String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,'); };
    var L = ['BEGIN:VCARD', 'VERSION:3.0'];
    L.push('FN:' + esc(c.fn));
    L.push('N:' + esc(c.last) + ';' + esc(c.first) + ';;;');
    if (c.org) L.push('ORG:' + esc(c.org));
    if (c.title) L.push('TITLE:' + esc(c.title));
    (c.tels || []).forEach(function (x) { L.push('TEL;TYPE=VOICE:' + x); });
    (c.emails || []).forEach(function (x) { L.push('EMAIL:' + x); });
    (c.urls || []).forEach(function (x) { L.push('URL:' + x); });
    if (c.adr) L.push('ADR:;;' + esc(c.adr) + ';;;;');
    if (c.bday) L.push('BDAY:' + c.bday);
    if (c.note) L.push('NOTE:' + esc(c.note));
    L.push('END:VCARD');
    return L.join('\r\n') + '\r\n';
  }

  function parseVCard(t) {
    var props = {};
    var lines = unfold(t);
    var begin = -1;
    lines.forEach(function (l, i) { if (begin < 0 && /^BEGIN:VCARD/i.test(l)) begin = i; });
    lines.slice(begin + 1).some(function (l) {
      if (/^END:VCARD/i.test(l)) return true;
      var p = parseContentLine(l);
      if (!p) return false;
      (props[p.name] = props[p.name] || []).push(p);
      return false;
    });
    var first = function (n) { return props[n] ? unescVC(props[n][0].value) : ''; };
    var nParts = props.N ? props.N[0].value.split(';').map(unescVC) : [];
    // vCard N is "Family;Given;Additional;Prefix;Suffix" — rebuild a display
    // name in Western order when FN is missing.
    var fn = first('FN') || [nParts[3], nParts[1], nParts[2], nParts[0], nParts[4]].filter(Boolean).join(' ');
    var org = props.ORG ? props.ORG[0].value.split(';').map(unescVC).filter(Boolean).join(', ') : '';
    var r = mk('contact', t('p.t.contact'), 'contact');
    r.title = fn || org || t('p.f.unnamedContact');
    r.subtitle = [first('TITLE'), org].filter(Boolean).join(', ');
    addField(r, t('p.f.name'), fn);
    addField(r, t('p.f.org'), org);
    addField(r, t('p.f.jobTitle'), first('TITLE'));
    (props.TEL || []).forEach(function (p) {
      var v = unescVC(p.value).replace(/^tel:/i, '');
      addField(r, typeLabel(p.types, 'p.noun.phone'), v, { href: 'tel:' + v.replace(/[^\d+*#]/g, '') });
    });
    (props.EMAIL || []).forEach(function (p) {
      var v = unescVC(p.value);
      addField(r, typeLabel(p.types, 'p.noun.email'), v, { href: 'mailto:' + v });
    });
    (props.URL || []).forEach(function (p) {
      var v = unescVC(p.value);
      addField(r, t('p.f.website'), v, safeHref(v) ? { href: safeHref(v) } : {});
    });
    (props.ADR || []).forEach(function (p) {
      var a = p.value.split(';').map(unescVC);
      addField(r, typeLabel(p.types, 'p.noun.address'), [a[2], a[3], a[4], a[5], a[6]].filter(Boolean).join(', '));
    });
    addField(r, t('p.f.birthday'), first('BDAY'));
    addField(r, t('p.f.nickname'), first('NICKNAME'));
    addField(r, t('p.f.note'), first('NOTE'), { kind: 'block' });
    var content = /END:VCARD/i.test(t) ? t.replace(/\r?\n/g, '\r\n') : t + '\r\nEND:VCARD\r\n';
    r.actions.push({ id: 'dl-vcf', label: t('p.a.saveContact'), icon: 'download', primary: true, download: { name: fileSafe(fn, 'contact') + '.vcf', mime: 'text/vcard', content: content } });
    return r;
  }

  function parseMeCard(t) {
    var kv = parseKVBody(t.replace(/^MECARD:/i, ''));
    var all = function (k) { return kv.filter(function (p) { return p[0] === k; }).map(function (p) { return p[1]; }); };
    var nameRaw = all('N')[0] || '', last = '', first = nameRaw;
    if (nameRaw.indexOf(',') >= 0) { var s = nameRaw.split(','); last = s[0].trim(); first = s.slice(1).join(',').trim(); }
    var fn = (first + ' ' + last).trim();
    var adr = (all('ADR')[0] || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean).join(', ');
    var tels = all('TEL').concat(all('TEL-AV')), emails = all('EMAIL'), urls = all('URL');
    var r = mk('contact', t('p.t.contact'), 'contact');
    r.title = fn || all('ORG')[0] || t('p.f.unnamedContact');
    r.subtitle = all('ORG')[0] || '';
    addField(r, t('p.f.name'), fn);
    addField(r, t('p.f.org'), all('ORG')[0]);
    tels.forEach(function (v) { addField(r, t('p.f.phone'), v, { href: 'tel:' + v.replace(/[^\d+*#]/g, '') }); });
    emails.forEach(function (v) { addField(r, t('p.t.email'), v, { href: 'mailto:' + v }); });
    urls.forEach(function (v) { addField(r, t('p.f.website'), v, safeHref(v) ? { href: safeHref(v) } : {}); });
    addField(r, t('p.f.address'), adr);
    addField(r, t('p.f.birthday'), all('BDAY')[0] || all('BIRTHDAY')[0]);
    addField(r, t('p.f.nickname'), all('NICKNAME')[0]);
    addField(r, t('p.f.note'), all('NOTE')[0], { kind: 'block' });
    var vc = buildVCard({ fn: fn, last: last, first: first, org: all('ORG')[0], tels: tels, emails: emails, urls: urls, adr: adr, bday: all('BDAY')[0] || all('BIRTHDAY')[0], note: all('NOTE')[0] });
    r.actions.push({ id: 'dl-vcf', label: t('p.a.saveContact'), icon: 'download', primary: true, download: { name: fileSafe(fn, 'contact') + '.vcf', mime: 'text/vcard', content: vc } });
    return r;
  }

  /* ------------------------------------------------------------------ calendar event */

  // iCalendar date: either DATE (all-day) or local DATETIME; trailing Z = UTC.
  function parseICalDate(v) {
    var m = String(v).trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
    if (!m) return null;
    var allDay = m[4] === undefined;
    var d = m[7]
      ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)))
      : new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    return { date: d, allDay: allDay };
  }
  function parseEvent(t) {
    var lines = unfold(t).filter(Boolean);
    var s = -1, e = -1;
    lines.forEach(function (l, i) {
      if (s < 0 && /^BEGIN:VEVENT/i.test(l)) s = i;
      else if (s >= 0 && e < 0 && /^END:VEVENT/i.test(l)) e = i;
    });
    var block = s >= 0 ? lines.slice(s + 1, e >= 0 ? e : lines.length) : lines;
    var props = {};
    block.forEach(function (l) {
      var p = parseContentLine(l);
      if (p && !(p.name in props)) props[p.name] = unescVC(p.value);
    });
    var st = props.DTSTART ? parseICalDate(props.DTSTART) : null;
    var en = props.DTEND ? parseICalDate(props.DTEND) : null;
    var r = mk('event', t('p.t.event'), 'calendar');
    r.title = props.SUMMARY || t('p.f.untitledEvent');
    r.subtitle = st ? fmtDate(st.date, st.allDay) : '';
    addField(r, t('p.f.title'), props.SUMMARY);
    if (st) addField(r, t('p.f.starts'), fmtDate(st.date, st.allDay));
    if (en) addField(r, t('p.f.ends'), fmtDate(en.date, en.allDay));
    addField(r, t('p.f.location'), props.LOCATION);
    addField(r, t('p.f.description'), props.DESCRIPTION, { kind: 'block' });
    if (props.ORGANIZER) addField(r, t('p.f.organiser'), props.ORGANIZER.replace(/^mailto:/i, ''));
    if (props.URL) addField(r, t('p.f.link'), props.URL, safeHref(props.URL) ? { href: safeHref(props.URL) } : {});
    addField(r, t('p.f.status'), props.STATUS);
    addField(r, t('p.f.repeats'), props.RRULE, { mono: true });
    var ics = /BEGIN:VCALENDAR/i.test(t) ? t : 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//CodeRead//QR reader//EN\r\n' + t.trim().replace(/\r?\n/g, '\r\n') + '\r\nEND:VCALENDAR\r\n';
    r.actions.push({ id: 'dl-ics', label: t('p.a.dlIcs'), icon: 'calendar', primary: true, download: { name: fileSafe(props.SUMMARY, 'event') + '.ics', mime: 'text/calendar', content: ics } });
    return r;
  }

  /* ------------------------------------------------------------------ mail, phone, SMS, location */

  function mailResult(to, cc, bcc, subject, body, href) {
    var r = mk('email', t('p.t.email'), 'mail');
    r.title = to || t('p.f.noRecipient');
    r.subtitle = subject || '';
    addField(r, t('p.f.to'), to, { href: 'mailto:' + to });
    addField(r, t('p.f.cc'), cc);
    addField(r, t('p.f.bcc'), bcc);
    addField(r, t('p.f.subject'), subject);
    addField(r, t('p.f.message'), body, { kind: 'block' });
    r.actions.push({ id: 'open', label: t('p.a.writeMail'), icon: 'mail', href: href, primary: true });
    return r;
  }
  function parseMailto(t) {
    var m = t.match(/^mailto:([^?]*)(?:\?([\s\S]*))?$/i);
    if (!m) return null;
    var q = parseQuery(m[2]);
    return mailResult(safeDecode(m[1]), qget(q, 'cc'), qget(q, 'bcc'), qget(q, 'subject'), qget(q, 'body'), t);
  }
  function parseMatmsg(t) {
    var o = {};
    parseKVBody(t.replace(/^MATMSG:/i, '')).forEach(function (p) { if (!(p[0] in o)) o[p[0]] = p[1]; });
    var href = 'mailto:' + (o.TO || '') + '?subject=' + encodeURIComponent(o.SUB || '') + '&body=' + encodeURIComponent(o.BODY || '');
    return mailResult(o.TO || '', '', '', o.SUB || '', o.BODY || '', href);
  }
  function parseBareEmail(t) { return mailResult(t, '', '', '', '', 'mailto:' + t); }

  function phoneResult(num, raw) {
    var r = mk('phone', t('p.t.phone'), 'phone');
    var digits = num.replace(/[^\d+*#]/g, '');
    r.title = num;
    r.subtitle = t('p.title.tapCall');
    addField(r, t('p.f.number'), num, { mono: true });
    r.actions.push({ id: 'call', label: t('p.a.call'), icon: 'phone', href: 'tel:' + digits, primary: true });
    r.actions.push({ id: 'sms', label: t('p.a.sms'), icon: 'message', href: 'sms:' + digits });
    return r;
  }
  function parseTel(t) { return phoneResult(safeDecode(t.replace(/^tel:/i, '')), t); }

  function parseSms(t) {
    var m = t.match(/^(?:sms|smsto|mms|mmsto):([^?:;]*)(?:[?;:]([\s\S]*))?$/i);
    if (!m) return null;
    var num = safeDecode(m[1]), rest = m[2] || '', body = '';
    if (/(^|&)body=/i.test(rest)) body = qget(parseQuery(rest), 'body');
    else body = safeDecode(rest);
    var r = mk('sms', t('p.t.sms'), 'message');
    r.title = num || t('p.f.noNumber');
    r.subtitle = trunc(body, 80);
    addField(r, t('p.f.to'), num, { mono: true });
    addField(r, t('p.f.message'), body, { kind: 'block' });
    var href = 'sms:' + num.replace(/[^\d+]/g, '') + (body ? '?body=' + encodeURIComponent(body) : '');
    r.actions.push({ id: 'open', label: t('p.a.openMsgs'), icon: 'message', href: href, primary: true });
    return r;
  }

  function parseGeo(t) {
    var m = t.match(/^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?([;?][\s\S]*)?$/i);
    if (!m) return null;
    var lat = m[1], lon = m[2];
    var r = mk('geo', t('p.t.geo'), 'pin');
    var q = parseQuery((m[4] || '').replace(/^[;?]/, '').replace(/;/g, '&'), true);
    var label = qget(q, 'q');
    r.title = label || lat + ', ' + lon;
    r.subtitle = label ? lat + ', ' + lon : t('p.title.mapCoords');
    addField(r, t('p.f.lat'), lat, { mono: true });
    addField(r, t('p.f.lon'), lon, { mono: true });
    addField(r, t('p.f.alt'), m[3] ? t('p.subtitle.meters', { n: m[3] }) : '');
    addField(r, t('p.f.uncertainty'), qget(q, 'u') ? t('p.subtitle.meters', { n: qget(q, 'u') }) : '');
    r.actions.push({ id: 'gmaps', label: t('p.a.gmaps'), icon: 'pin', href: 'https://www.google.com/maps?q=' + lat + ',' + lon, external: true, primary: true });
    r.actions.push({ id: 'osm', label: 'OpenStreetMap', icon: 'pin', href: 'https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lon + '#map=17/' + lat + '/' + lon, external: true });
    r.actions.push({ id: 'copy-coords', label: t('p.a.copyCoords'), icon: 'copy', copy: lat + ', ' + lon });
    return r;
  }

  /* ------------------------------------------------------------------ one-time passwords */

  function base32Decode(s) {
    var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    s = s.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
    // Streaming bit buffer: each base32 char adds 5 bits; every ≥8 bits emits a byte.
    var bits = 0, val = 0, out = [];
    for (var i = 0; i < s.length; i++) {
      var k = A.indexOf(s[i]);
      if (k < 0) throw new Error('Invalid base32');
      val = ((val << 5) | k) & 0xffffff;
      bits += 5;
      if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
    }
    return new Uint8Array(out);
  }
  function getSubtle() {
    if (typeof crypto !== 'undefined' && crypto.subtle) return crypto.subtle;
    if (typeof require === 'function') { try { return require('crypto').webcrypto.subtle; } catch (e) { /* none */ } }
    return null;
  }
  function totp(secret, opt, nowMs) {
    opt = opt || {};
    nowMs = nowMs === undefined ? Date.now() : nowMs;
    var period = opt.period || 30, digits = opt.digits || 6;
    var alg = ({ SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' })[String(opt.algorithm || 'SHA1').toUpperCase()] || 'SHA-1';
    var subtle = getSubtle();
    if (!subtle) return Promise.reject(new Error('Web Crypto unavailable'));
    // RFC 6238: counter is a 64-bit big-endian timestamp/period fed to HMAC;
    // dynamic truncation (offset = last nibble) picks 4 bytes for the code.
    var counter = Math.floor(nowMs / 1000 / period);
    var buf = new ArrayBuffer(8), dv = new DataView(buf);
    dv.setUint32(0, Math.floor(counter / 0x100000000));
    dv.setUint32(4, counter >>> 0);
    return subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: alg }, false, ['sign'])
      .then(function (key) { return subtle.sign('HMAC', key, buf); })
      .then(function (sig) {
        var h = new Uint8Array(sig), off = h[h.length - 1] & 15;
        var bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
        return { code: String(bin % Math.pow(10, digits)).padStart(digits, '0'), remaining: period - (Math.floor(nowMs / 1000) % period), period: period };
      });
  }
  function parseOtp(t) {
    var r = mk('otp', t('p.t.otp'), 'key', { noHistory: true });
    var mig = t.match(/^otpauth-migration:\/\//i);
    if (mig) {
      r.label = t('p.t.otpExport');
      r.title = t('p.title.otpExportTitle');
      r.subtitle = t('p.title.migrationSub');
      addField(r, t('p.f.format'), t('p.title.migrationFormat'));
      warn(r, 'warn', t('p.w.otpExport'));
      return r;
    }
    var m = t.match(/^otpauth:\/\/(totp|hotp)\/([^?]*)(?:\?([\s\S]*))?$/i);
    if (!m) return null;
    var kind = m[1].toLowerCase(), label = safeDecode(m[2]), q = parseQuery(m[3]);
    var issuer = qget(q, 'issuer'), account = label, ci = label.indexOf(':');
    if (ci >= 0) { if (!issuer) issuer = label.slice(0, ci).trim(); account = label.slice(ci + 1).trim(); }
    var secret = qget(q, 'secret').replace(/\s+/g, '').toUpperCase();
    var algorithm = (qget(q, 'algorithm') || 'SHA1').toUpperCase();
    var digits = parseInt(qget(q, 'digits') || '6', 10) || 6;
    var period = parseInt(qget(q, 'period') || '30', 10) || 30;
    r.label = kind === 'totp' ? t('p.title.otpTotp') : t('p.title.otpHotp');
    r.title = issuer || account || t('p.title.authenticator');
    r.subtitle = issuer && account ? account : '';
    addField(r, t('p.f.issuer'), issuer);
    addField(r, t('p.f.account'), account);
    addField(r, t('p.f.secret'), secret, { kind: 'secret', mono: true });
    addField(r, t('p.f.type'), kind.toUpperCase());
    addField(r, t('p.f.algorithm'), algorithm);
    addField(r, t('p.f.digits'), digits);
    if (kind === 'totp') addField(r, t('p.f.refresh'), t('p.subtitle.seconds', { n: period }));
    else addField(r, t('p.f.counter'), qget(q, 'counter'));
    warn(r, 'warn', t('p.w.otpSecret'));
    if (kind === 'totp' && secret) r.view = { kind: 'totp', secret: secret, algorithm: algorithm, digits: digits, period: period };
    if (secret) r.actions.push({ id: 'copy-secret', label: t('p.a.copySecret'), icon: 'key', copy: secret, primary: true });
    return r;
  }

  /* ------------------------------------------------------------------ payments */

  var COINS = { bitcoin: 'Bitcoin', bitcoincash: 'Bitcoin Cash', litecoin: 'Litecoin', ethereum: 'Ethereum', dogecoin: 'Dogecoin', monero: 'Monero', dash: 'Dash', zcash: 'Zcash', solana: 'Solana', ripple: 'XRP', stellar: 'Stellar', tron: 'TRON', cardano: 'Cardano', polkadot: 'Polkadot', cosmos: 'Cosmos', nano: 'Nano', bnb: 'BNB', lightning: 'Lightning' };
  function parseCrypto(t) {
    var m = t.match(/^([a-z]+):([^?]*)(?:\?([\s\S]*))?$/i);
    if (!m || !COINS[m[1].toLowerCase()]) return null;
    var coin = COINS[m[1].toLowerCase()], q = parseQuery(m[3]);
    var isLn = m[1].toLowerCase() === 'lightning';
    var r = mk('crypto', t(isLn ? 'p.title.cryptoInv' : 'p.title.cryptoPay', { coin: coin }), 'coin');
    r.title = trunc(m[2], 24);
    r.subtitle = coin;
    addField(r, isLn ? t('p.f.invoice') : t('p.f.address'), m[2], { mono: true, kind: 'block' });
    addField(r, t('p.f.amount'), qget(q, 'amount'));
    addField(r, t('p.f.label'), qget(q, 'label'));
    addField(r, t('p.f.message'), qget(q, 'message'));
    q.forEach(function (p) { if (['amount', 'label', 'message'].indexOf(p[0].toLowerCase()) < 0) addField(r, p[0], p[1]); });
    warn(r, 'info', t('p.w.crypto'));
    r.actions.push({ id: 'copy-addr', label: t('p.a.copyAddr'), icon: 'copy', copy: m[2], primary: true });
    r.actions.push({ id: 'open', label: t('p.a.openWallet'), icon: 'external', href: t });
    return r;
  }

  function parseUpi(t) {
    var m = t.match(/^upi:\/\/(\w+)\?([\s\S]*)$/i);
    if (!m) return null;
    var q = parseQuery(m[2], true);
    var cur = qget(q, 'cu') || 'INR';
    var r = mk('payment', t('p.t.upi'), 'card');
    r.title = qget(q, 'pn') || qget(q, 'pa');
    r.subtitle = qget(q, 'am') ? fmtMoney(qget(q, 'am'), cur) : t('p.f.amountUnset');
    addField(r, t('p.f.payee'), qget(q, 'pn'));
    addField(r, t('p.f.upiId'), qget(q, 'pa'), { mono: true });
    if (qget(q, 'am')) addField(r, t('p.f.amount'), fmtMoney(qget(q, 'am'), cur));
    addField(r, t('p.f.note'), qget(q, 'tn'));
    addField(r, t('p.f.reference'), qget(q, 'tr'), { mono: true });
    addField(r, t('p.f.merchantCode'), qget(q, 'mc'));
    warn(r, 'info', t('p.w.payee'));
    r.actions.push({ id: 'open', label: t('p.a.openPay'), icon: 'external', href: t, primary: true });
    r.actions.push({ id: 'copy-upi', label: t('p.a.copyUpi'), icon: 'copy', copy: qget(q, 'pa') });
    return r;
  }

  function crc16(str) {
    var crc = 0xFFFF;
    for (var i = 0; i < str.length; i++) {
      crc ^= (str.charCodeAt(i) & 0xff) << 8;
      for (var j = 0; j < 8; j++) crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF);
    }
    return crc;
  }
  // EMVCo payment-QR TLV: two-digit tag, two-digit length, then that many bytes.
  function parseTLV(s) {
    var out = [], i = 0;
    while (i < s.length) {
      if (i + 4 > s.length) return null;
      var tag = s.substr(i, 2), ls = s.substr(i + 2, 2);
      if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(ls)) return null;
      var len = parseInt(ls, 10), val = s.substr(i + 4, len);
      if (val.length < len) return null;
      out.push({ tag: tag, val: val });
      i += 4 + len;
    }
    return out;
  }
  var ISO_NUM = { '702': 'SGD', '840': 'USD', '978': 'EUR', '826': 'GBP', '392': 'JPY', '156': 'CNY', '344': 'HKD', '458': 'MYR', '360': 'IDR', '764': 'THB', '608': 'PHP', '704': 'VND', '356': 'INR', '036': 'AUD', '124': 'CAD', '410': 'KRW', '554': 'NZD', '784': 'AED', '682': 'SAR', '756': 'CHF', '901': 'TWD', '050': 'BDT', '144': 'LKR', '524': 'NPR', '586': 'PKR', '116': 'KHR', '418': 'LAK', '104': 'MMK', '096': 'BND', '986': 'BRL', '484': 'MXN', '710': 'ZAR', '566': 'NGN', '818': 'EGP' };
  function currencyName(code) {
    try { return new Intl.DisplayNames(undefined, { type: 'currency' }).of(code) || code; } catch (e) { return code; }
  }
  function parseEMV(t) {
    if (!/^000201\d{2}/.test(t)) return null;
    // Payment QR payload: TLV tree where the last tag (63) must carry a valid
    // CRC-16 over the whole string — anything else is not a real EMV payload.
    var tlv = parseTLV(t);
    if (!tlv || !tlv.length) return null;
    var last = tlv[tlv.length - 1];
    if (last.tag !== '63' || last.val.length !== 4) return null;
    var get = function (tag) { var e = tlv.filter(function (x) { return x.tag === tag; })[0]; return e ? e.val : ''; };
    var crcOk = ('0000' + crc16(t.slice(0, -4)).toString(16).toUpperCase()).slice(-4) === last.val.toUpperCase();
    var cur = ISO_NUM[get('53')] || get('53');
    var r = mk('payment', t('p.t.paymentQR'), 'card');
    var networks = [];
    var paynow = null, sgqrId = '';
    tlv.forEach(function (e) {
      var n = parseInt(e.tag, 10);
      if (n < 2 || n > 51) return;
      var sub = parseTLV(e.val);
      if (!sub) return;
      var g = sub.filter(function (x) { return x.tag === '00'; })[0];
      var guid = g ? g.val : t('p.subtitle.networkTag', { tag: e.tag });
      var sv = function (tag) { var x = sub.filter(function (y) { return y.tag === tag; })[0]; return x ? x.val : ''; };
      if (/paynow/i.test(guid)) {
        paynow = { type: sv('01'), proxy: sv('02'), editable: sv('03'), expiry: sv('04') };
        networks.push('PayNow');
      } else if (/sgqr/i.test(guid)) {
        sgqrId = sv('02');
        networks.push('SGQR');
      } else {
        networks.push(guid);
        r._extra = (r._extra || []).concat(sub.filter(function (x) { return x.tag !== '00'; }).slice(0, 4).map(function (x) { return [guid + ' (' + x.tag + ')', x.val]; }));
      }
    });
    var name = get('59');
    r.label = paynow ? t('p.t.paynow') : (sgqrId ? t('p.t.sgqr') : t('p.t.paymentQR'));
    r.title = name || (paynow ? 'PayNow' : t('p.title.merchant'));
    r.subtitle = [get('60'), get('58') ? regionName(get('58')) : ''].filter(Boolean).join(', ');
    addField(r, t('p.f.merchant'), name);
    addField(r, t('p.f.city'), get('60'));
    addField(r, t('p.f.country'), get('58') ? regionName(get('58')) + ' (' + get('58') + ')' : '');
    if (get('54')) addField(r, t('p.f.amount'), fmtMoney(get('54'), cur));
    else addField(r, t('p.f.amount'), t('p.f.amountUnsetPay'));
    if (cur) addField(r, t('p.f.currency'), cur + (currencyName(cur) !== cur ? ' (' + currencyName(cur) + ')' : ''));
    if (paynow) {
      addField(r, paynow.type === '2' ? t('p.f.paynowUen') : (paynow.type === '0' ? t('p.f.paynowMobile') : t('p.f.paynowProxy')), paynow.proxy, { mono: true });
      if (paynow.editable) addField(r, t('p.f.amountEditable'), paynow.editable === '1' ? t('p.f.yes') : t('p.f.no'));
      if (paynow.expiry) addField(r, t('p.f.expires'), paynow.expiry.replace(/^(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'));
    }
    if (sgqrId) addField(r, t('p.f.sgqrId'), sgqrId, { mono: true });
    if (networks.length) addField(r, t('p.f.networks'), networks.join(', '));
    (r._extra || []).forEach(function (p) { addField(r, p[0], p[1], { mono: true }); });
    delete r._extra;
    var ad = parseTLV(get('62') || '') || [];
    var adv = function (tag) { var x = ad.filter(function (y) { return y.tag === tag; })[0]; return x ? x.val : ''; };
    addField(r, t('p.f.billNo'), adv('01'));
    addField(r, t('p.f.reference'), adv('05'), { mono: true });
    addField(r, t('p.f.storeLabel'), adv('03'));
    addField(r, t('p.f.terminal'), adv('07'));
    addField(r, t('p.f.purpose'), adv('08'));
    var init = get('01');
    addField(r, t('p.f.type'), init === '11' ? t('p.f.staticType') : init === '12' ? t('p.f.dynamicType') : init);
    addField(r, t('p.f.checksum'), crcOk ? t('p.f.valid') : t('p.f.invalid'));
    if (!crcOk) warn(r, 'warn', t('p.w.emvCrc'));
    warn(r, 'info', t('p.w.emvPayee'));
    r.actions.push({ id: 'copy-pay', label: t('p.a.copyPay'), icon: 'copy', copy: t, primary: true });
    return r;
  }

  function parseEPC(t) {
    var L = t.split(/\r?\n/);
    if (L[0] !== 'BCD' || L[3] !== 'SCT') return null;
    var r = mk('payment', t('p.t.sepa'), 'card');
    var am = (L[7] || '').match(/^([A-Z]{3})(\d+(?:\.\d{1,2})?)$/);
    r.title = L[5] || t('p.title.bankTransfer');
    r.subtitle = am ? fmtMoney(am[2], am[1]) : t('p.f.amountUnset');
    addField(r, t('p.f.beneficiary'), L[5]);
    addField(r, t('p.f.iban'), groupIban(L[6] || ''), { mono: true });
    addField(r, t('p.f.bic'), L[4], { mono: true });
    if (am) addField(r, t('p.f.amount'), fmtMoney(am[2], am[1]));
    addField(r, t('p.f.purposeCode'), L[8]);
    addField(r, t('p.f.reference'), L[9] || L[10], { mono: true });
    addField(r, t('p.f.information'), L[11]);
    warn(r, 'info', t('p.w.sepa'));
    r.actions.push({ id: 'copy-iban', label: t('p.a.copyIban'), icon: 'copy', copy: (L[6] || '').replace(/\s+/g, ''), primary: true });
    return r;
  }

  /* ------------------------------------------------------------------ URLs */

  var SHORTENERS = ['bit.ly', 't.co', 'tinyurl.com', 'goo.gl', 'is.gd', 'ow.ly', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'shorturl.at', 'tiny.cc', 'rb.gy', 't.ly', 'lnkd.in', 's.id', 'v.gd', 'qr.io', 'qrco.de', 'bl.ink', 'shorte.st', 'adf.ly', 'clck.ru', 'urlz.fr', 'x.co'];
  var SERVICES = { 'youtube.com': 'YouTube', 'youtu.be': 'YouTube', 'wa.me': 'WhatsApp', 'whatsapp.com': 'WhatsApp', 't.me': 'Telegram', 'instagram.com': 'Instagram', 'facebook.com': 'Facebook', 'fb.com': 'Facebook', 'twitter.com': 'X (Twitter)', 'x.com': 'X (Twitter)', 'linkedin.com': 'LinkedIn', 'github.com': 'GitHub', 'spotify.com': 'Spotify', 'apps.apple.com': 'App Store', 'itunes.apple.com': 'App Store', 'play.google.com': 'Google Play', 'maps.app.goo.gl': 'Google Maps', 'maps.google.com': 'Google Maps', 'tiktok.com': 'TikTok', 'zoom.us': 'Zoom', 'meet.google.com': 'Google Meet', 'teams.microsoft.com': 'Microsoft Teams', 'docs.google.com': 'Google Docs', 'drive.google.com': 'Google Drive', 'forms.gle': 'Google Forms', 'paypal.me': 'PayPal', 'paypal.com': 'PayPal', 'venmo.com': 'Venmo', 'wikipedia.org': 'Wikipedia', 'line.me': 'LINE', 'discord.gg': 'Discord', 'discord.com': 'Discord', 'reddit.com': 'Reddit', 'snapchat.com': 'Snapchat', 'pinterest.com': 'Pinterest', 'shopee.sg': 'Shopee', 'lazada.sg': 'Lazada', 'grab.com': 'Grab' };
  function hostIs(host, domain) { return host === domain || host.slice(-domain.length - 1) === '.' + domain; }
  function serviceFor(u) {
    var host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (hostIs(host, 'google.com') && /^\/maps/.test(u.pathname)) return 'Google Maps';
    for (var d in SERVICES) if (hostIs(host, d)) return SERVICES[d];
    return '';
  }
  var TRACKING = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|vero_id)$/i;

  function parseUrl(raw, assumeHttps) {
    var u = safeURL(assumeHttps ? 'https://' + raw : raw);
    if (!u) return null;
    var proto = u.protocol.replace(':', '').toLowerCase();
    if (/^(javascript|vbscript|data|blob)$/.test(proto)) return parseScriptUri(raw);
    var web = proto === 'http' || proto === 'https';
    var host = u.hostname.toLowerCase();
    var r = mk('url', web ? t('p.t.urlWeb') : t('p.t.urlApp'), 'link');
    var svc = web ? serviceFor(u) : '';
    r.title = web ? host.replace(/^www\./, '') : t('p.title.protoLink', { proto: cap(proto) });
    r.subtitle = svc || (web ? (u.pathname.length > 1 ? trunc(u.pathname + u.search, 80) : '') : t('p.title.appOpens'));
    var params = [];
    u.searchParams.forEach(function (v, k) { params.push([k, v]); });
    r.view = {
      kind: 'url', protocol: u.protocol, username: u.username, password: u.password,
      host: u.hostname, port: u.port, path: (u.pathname === '/' && !/\/(\?|#|$)/.test(raw.replace(/^[a-z][a-z0-9+.\-]*:\/\//i, ''))) ? '' : u.pathname,
      search: u.search, hash: u.hash, params: params, web: web, assumed: !!assumeHttps
    };
    if (assumeHttps) r.label = t('p.t.urlAddr');
    if (svc) addField(r, t('p.f.service'), svc);
    if (!web) addField(r, t('p.f.scheme'), proto + '://', { mono: true });

    if (proto === 'http') warn(r, 'warn', t('p.w.http'));
    if (web && (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.indexOf(':') >= 0)) warn(r, 'warn', t('p.w.ip'));
    if (web && /(^|\.)xn--/.test(host)) warn(r, 'warn', t('p.w.puny'));
    if (u.username || u.password) warn(r, 'warn', t('p.w.userinfo'));
    if (web && SHORTENERS.some(function (d) { return hostIs(host, d); })) warn(r, 'warn', t('p.w.shortener'));
    if (u.port && !((proto === 'http' && u.port === '80') || (proto === 'https' && u.port === '443'))) warn(r, 'info', t('p.w.port', { port: u.port }));
    if (proto === 'file') warn(r, 'warn', t('p.w.file'));
    else if (!web) warn(r, 'info', t('p.w.notweb'));
    if (raw.length > 400) warn(r, 'info', t('p.w.longlink', { n: raw.length }));

    var tracked = params.filter(function (p) { return TRACKING.test(p[0]); });
    r.actions.push({ id: 'open', label: assumeHttps ? t('p.a.openHttps') : t('p.a.openLink'), icon: 'external', href: u.href, external: web, primary: true });
    if (tracked.length) {
      var c = new URL(u.href);
      tracked.forEach(function (p) { c.searchParams.delete(p[0]); });
      warn(r, 'info', tp(tracked.length, 'p.w.tracking', { list: tracked.map(function (p) { return p[0]; }).join(', ') }));
      r.actions.push({ id: 'clean', label: t('p.a.copyClean'), icon: 'copy', copy: c.href });
    }
    return r;
  }

  function parseScriptUri(t) {
    var r = mk('script', t('p.t.script'), 'shield');
    r.title = t('p.title.scriptNotOpened');
    r.subtitle = t('p.title.blocked');
    warn(r, 'danger', t('p.w.script'));
    r.view = { kind: 'code', text: t, language: 'js' };
    return r;
  }
  function parseDataUri(t) {
    var m = t.match(/^data:([^,;]*)((?:;[^,]*)?),([\s\S]*)$/i);
    if (!m) return null;
    var mime = (m[1] || 'text/plain').toLowerCase(), b64 = /;base64/i.test(m[2]), data = m[3];
    var r = mk('data', t('p.t.data'), 'file');
    var size = b64 ? Math.floor(data.length * 3 / 4) : data.length;
    r.title = mime;
    r.subtitle = b64 ? t('p.subtitle.bytesB64', { n: size }) : t('p.subtitle.bytes', { n: size });
    addField(r, t('p.f.mediaType'), mime, { mono: true });
    addField(r, t('p.f.encoding'), b64 ? 'Base64' : t('p.f.percentEnc'));
    addField(r, t('p.f.size'), t('p.subtitle.bytes', { n: size }));
    if (/^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/.test(mime) && b64) {
      r.view = { kind: 'image', src: t };
    } else if (/^text\//.test(mime) || /json|xml/.test(mime)) {
      var txt = '';
      try { txt = b64 ? new TextDecoder().decode(Uint8Array.from(atob(data), function (c) { return c.charCodeAt(0); })) : safeDecode(data); } catch (e) { txt = ''; }
      if (txt) r.view = { kind: 'code', text: txt, language: 'text' };
    }
    if (/html|svg|javascript/.test(mime)) warn(r, 'warn', t('p.w.datauri'));
    return r;
  }

  /* ------------------------------------------------------------------ JWT, Base64 */

  function b64ToBytes(s) {
    var b = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    var bin = atob(b), a = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
  function utf8(bytes) { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }

  function parseJwt(t) {
    if (!/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/.test(t)) return null;
    var p = t.split('.'), head, body;
    try { head = JSON.parse(utf8(b64ToBytes(p[0]))); body = JSON.parse(utf8(b64ToBytes(p[1]))); } catch (e) { return null; }
    if (!head || typeof head !== 'object' || !head.alg || !body || typeof body !== 'object') return null;
    var r = mk('jwt', t('p.t.jwt'), 'shield');
    var date = function (n) { return typeof n === 'number' ? fmtDate(new Date(n * 1000), false) : ''; };
    r.title = body.sub || body.iss || 'JWT';
    r.subtitle = t('p.subtitle.alg', { alg: head.alg });
    addField(r, t('p.f.algorithm'), head.alg, { mono: true });
    addField(r, t('p.f.type'), head.typ);
    addField(r, t('p.f.issuer'), body.iss);
    addField(r, t('p.f.subject'), body.sub);
    addField(r, t('p.f.audience'), Array.isArray(body.aud) ? body.aud.join(', ') : body.aud);
    addField(r, t('p.f.issued'), date(body.iat));
    addField(r, t('p.f.notBefore'), date(body.nbf));
    if (typeof body.exp === 'number') {
      var expired = body.exp * 1000 < Date.now();
      addField(r, t('p.f.expires'), date(body.exp) + (expired ? t('p.subtitle.expired') : ''));
      if (expired) warn(r, 'info', t('p.w.tokenExp'));
    }
    warn(r, 'info', t('p.w.tokenSig'));
    var pretty = formatJSON(JSON.stringify({ header: head, payload: body }));
    r.view = { kind: 'json', value: { header: head, payload: body }, text: pretty, stats: jsonStats(body) };
    r.actions.push({ id: 'copy-token', label: t('p.a.copyToken'), icon: 'copy', copy: t, primary: true });
    return r;
  }

  // Heuristic decode check: reject mixed URL-safe/std alphabets and any
  // control characters so plain text is not misread as Base64.
  function tryBase64(t, depth) {
    var s = t.replace(/\s+/g, '');
    if (s.length < 16 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
    if (/[+/]/.test(s) && /[-_]/.test(s)) return null;
    if (s.replace(/=+$/, '').length % 4 === 1) return null;
    var bytes, text;
    try { bytes = b64ToBytes(s); text = utf8(bytes); } catch (e) { return null; }
    if (text.length < 8) return null;
    var bad = 0;
    for (var i = 0; i < text.length; i++) { var c = text.charCodeAt(i); if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0xFFFD) bad++; }
    if (bad > 0) return null;
    var inner = parse(text, { depth: (depth || 0) + 1 });
    inner.label = t('p.b64label', { label: inner.label });
    inner.alt = [{ label: t('p.decodedText'), value: text }].concat(inner.alt || []);
    inner.encodedAs = 'Base64';
    return inner;
  }

  /* ------------------------------------------------------------------ markup and tables */

  function prettyXML(xml) {
    var toks = xml.replace(/>\s+</g, '><').match(/<[^>]+>|[^<]+/g) || [];
    var out = [], depth = 0;
    for (var i = 0; i < toks.length; i++) {
      var t = toks[i], pad = new Array(depth + 1).join('  ');
      if (/^<\//.test(t)) { depth = Math.max(0, depth - 1); out.push(new Array(depth + 1).join('  ') + t); }
      else if (/^<[^\/!?]/.test(t) && !/\/>$/.test(t)) {
        var name = t.slice(1).split(/[\s>]/)[0];
        if (toks[i + 1] && !/^</.test(toks[i + 1]) && toks[i + 2] === '</' + name + '>') { out.push(pad + t + toks[i + 1].trim() + toks[i + 2]); i += 2; }
        else { out.push(pad + t); depth++; }
      } else out.push(pad + t.trim());
    }
    return out.join('\n');
  }
  function parseMarkup(t) {
    if (!/^(<\?xml|<!doctype html|<[a-z][\w:-]*[\s>\/])/i.test(t) || !/>$/.test(t)) return null;
    var isHtml = /^<!doctype html|^<html/i.test(t);
    if (typeof DOMParser !== 'undefined') {
      try {
        var doc = new DOMParser().parseFromString(t, isHtml ? 'text/html' : 'text/xml');
        if (!isHtml && doc.getElementsByTagName('parsererror').length) return null;
      } catch (e) { return null; }
    }
    var r = mk(isHtml ? 'html' : 'xml', isHtml ? t('p.t.html') : t('p.t.xml'), 'code');
    var root = t.match(/<([a-z][\w:-]*)/i);
    r.title = root ? '<' + root[1] + '>' : t('p.title.markup');
    r.subtitle = isHtml ? t('p.title.shownText') : t('p.subtitle.chars', { n: t.length });
    var pretty = isHtml ? t : prettyXML(t);
    r.view = { kind: 'code', text: pretty, language: 'xml' };
    if (isHtml) warn(r, 'info', t('p.w.html'));
    r.actions.push({ id: 'copy-pretty', label: t('p.a.copyFormatted'), icon: 'copy', copy: pretty, primary: true });
    return r;
  }

  function parseCSV(text, d) {
    var rows = [], row = [], cur = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"' && cur === '') q = true;
      else if (c === d) { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (c !== '\r') cur += c;
    }
    row.push(cur); rows.push(row);
    while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
    return rows;
  }
  // Delimiter sniffing: try , \t ; | and keep the first that yields a
  // consistent-width table; commas need ≥3 columns so prose isn't misread.
  function parseTable(t) {
    if (t.indexOf('\n') < 0) return null;
    var delims = [',', '\t', ';', '|'];
    for (var k = 0; k < delims.length; k++) {
      var d = delims[k], rows = parseCSV(t, d);
      if (rows.length < 2 || rows.length > 300) continue;
      var w = rows[0].length;
      if (w < 2 || (d === ',' && w < 3)) continue;
      if (!rows.every(function (r) { return r.length === w; })) continue;
      var r = mk('table', t('p.t.table'), 'table');
      var name = t('p.d.' + { ',': 'comma', '\t': 'tab', ';': 'semicolon', '|': 'pipe' }[d]);
      r.title = t('p.subtitle.rowsCols', { rows: rows.length, cols: w });
      r.subtitle = t('p.subtitle.separated', { name: name });
      r.view = { kind: 'table', rows: rows };
      r.actions.push({ id: 'dl-csv', label: t('p.a.dlCsv'), icon: 'download', primary: true, download: { name: 'qr-table.csv', mime: 'text/csv', content: t + '\n' } });
      return r;
    }
    return null;
  }

  function parseKeyValueLines(t) {
    var lines = t.split(/\r?\n/).filter(function (l) { return l.trim(); });
    if (lines.length < 2 || lines.length > 80) return null;
    var re = /^([^\s:=\/][^:=\/]{0,38}?)\s*[:=]\s*(.*)$/, rows = [];
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(re);
      if (!m || m[2].slice(0, 2) === '//') return null;
      rows.push([m[1].trim(), m[2].trim()]);
    }
    var r = mk('keyvalue', t('p.t.kv'), 'list');
    r.title = rows[0][0] + ': ' + trunc(rows[0][1], 40);
    r.subtitle = tp(rows.length, 'p.subtitle.fields');
    rows.forEach(function (p) { addField(r, p[0], p[1]); });
    return r;
  }
  function parseQueryString(t) {
    if (!/^[\w.\-%\[\]]+=[^&\s]*(&[\w.\-%\[\]]+=[^&\s]*)+$/.test(t)) return null;
    var q = parseQuery(t, true);
    var r = mk('keyvalue', t('p.t.form'), 'list');
    r.title = tp(q.length, 'p.subtitle.params');
    r.subtitle = q.slice(0, 4).map(function (p) { return p[0]; }).join(', ');
    q.forEach(function (p) { addField(r, p[0], p[1]); });
    return r;
  }

  /* ------------------------------------------------------------------ numbers and text */

  // GTIN/ISBN check digit: weights alternate 3,1 counting from the right.
  function gtinValid(d) {
    var a = d.split('').map(Number), check = a.pop(), sum = 0, w = 3;
    for (var i = a.length - 1; i >= 0; i--) { sum += a[i] * w; w = w === 3 ? 1 : 3; }
    return (10 - sum % 10) % 10 === check;
  }
  function parseNumber(t) {
    if (!/^\d+$/.test(t)) return null;
    var r = mk('number', t('p.t.number'), 'hash');
    var n = t.length, fmt = '';
    if (n === 13) fmt = /^97[89]/.test(t) ? t('p.f.isbn13') : t('p.f.ean13');
    else if (n === 12) fmt = t('p.f.upca');
    else if (n === 8) fmt = t('p.f.ean8');
    else if (n === 14) fmt = t('p.f.gtin14');
    r.title = t.length > 24 ? t.slice(0, 24) + '\u2026' : t;
    r.subtitle = fmt || tp(n, 'p.subtitle.digits');
    addField(r, t('p.f.digits'), t, { mono: true });
    addField(r, t('p.f.length'), tp(n, 'p.subtitle.digits'));
    if (fmt) {
      addField(r, t('p.f.format'), fmt);
      addField(r, t('p.f.checkDigit'), gtinValid(t) ? t('p.f.valid') : t('p.f.invalid'));
    }
    r.actions.push({ id: 'search', label: t('p.a.lookup'), icon: 'search', href: 'https://duckduckgo.com/?q=' + encodeURIComponent(t), external: true, primary: !!fmt });
    return r;
  }

  var TLDS = 'com|net|org|io|co|sg|app|dev|me|info|edu|gov|uk|us|de|fr|jp|cn|in|au|ca|xyz|ly|gl|tv|ai|my|id|th|ph|vn|hk|tw|kr|nz|ch|nl|eu|biz|shop|online|site|link|page|store|tech';
  var BARE_DOMAIN = new RegExp('^(?:www\\.[^\\s/]+\\.[a-z]{2,}|[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:' + TLDS + '))(?::\\d+)?(?:[/?#]\\S*)?$', 'i');

  function textResult(t) {
    var r = mk('text', t('p.t.text'), 'text');
    var first = t.split(/\r?\n/).filter(function (l) { return l.trim(); })[0] || t;
    var words = (t.match(/\S+/g) || []).length, lines = t.split(/\r?\n/).length;
    r.title = trunc(first.trim(), 64);
    r.subtitle = (lines > 1 ? (words > 1 ? tp(lines, 'p.subtitle.charsLinesWords', { n: t.length, words: words }) : tp(lines, 'p.subtitle.charsLines', { n: t.length })) : (words > 1 ? tp(words, 'p.subtitle.words', { n: t.length }) : t('p.subtitle.chars', { n: t.length })));
    r.view = { kind: 'text', text: t };
    var seen = {};
    (t.match(/https?:\/\/[^\s<>"']+/gi) || []).forEach(function (u) {
      u = u.replace(/[.,;:!?)\]}]+$/, '');
      if (!seen[u] && safeURL(u)) { seen[u] = 1; r.links.push({ label: u, href: u }); }
    });
    if (t.length <= 200 && t.indexOf('\n') < 0) r.actions.push({ id: 'search', label: t('p.a.searchWeb'), icon: 'search', href: 'https://duckduckgo.com/?q=' + encodeURIComponent(t), external: true });
    return r;
  }

  /* ------------------------------------------------------------------ entry point */

  function parse(input, opts) {
    var depth = (opts && opts.depth) || 0;
    var raw = String(input === undefined || input === null ? '' : input);
    var t = raw.trim();
    var r = null;
    if (!t) {
      r = mk('empty', t('p.t.empty'), 'text');
      r.title = t('p.title.emptyCode');
      r.subtitle = t('p.title.noText');
      r.view = { kind: 'text', text: '' };
      r.raw = raw;
      return r;
    }
    // Ordered sniff list — first match wins, so specific formats must precede
    // generic URL/email/number/text fallbacks near the bottom.
    var steps = [
      [/^WIFI:/i, parseWifi],
      [/^BEGIN:VCARD/i, parseVCard],
      [/^(BEGIN:VCALENDAR|BEGIN:VEVENT)/i, parseEvent],
      [/^MECARD:/i, parseMeCard],
      [/^MATMSG:/i, parseMatmsg],
      [/^mailto:/i, parseMailto],
      [/^tel:/i, parseTel],
      [/^(sms|smsto|mms|mmsto):/i, parseSms],
      [/^geo:/i, parseGeo],
      [/^otpauth(-migration)?:\/\//i, parseOtp],
      [/^upi:\/\//i, parseUpi],
      [/^[a-z]+:/i, parseCrypto],
      [/^000201\d{2}/, parseEMV],
      [/^BCD\r?\n/, parseEPC],
      [/^(javascript|vbscript):/i, parseScriptUri],
      [/^data:/i, parseDataUri],
      [/^[a-z][a-z0-9+.\-]*:\/\/\S+$/i, function (x) { return parseUrl(x, false); }],
      [/^[\[{]/, function (x) { var j = parseJsonPayload(x); return j && !j.error ? j : null; }],
      [/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/, parseJwt],
      [/^</, parseMarkup],
      [/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/, parseBareEmail],
      [/^\+\d[\d\s().-]{6,17}$/, parseTel],
      [BARE_DOMAIN, function (x) { return parseUrl(x, true); }],
      [/\n/, function (x) { return parseTable(x) || parseKeyValueLines(x); }],
      [/^[\w.\-%\[\]]+=/, parseQueryString],
      [/^\d+$/, parseNumber],
      [/^[A-Za-z0-9+/_-]{16,}={0,2}$/, function (x) { return depth < 2 ? tryBase64(x, depth) : null; }]
    ];
    for (var i = 0; i < steps.length && !r; i++) {
      if (!steps[i][0].test(t)) continue;
      try { r = steps[i][1](t); } catch (e) { r = null; }
    }
    if (!r) {
      r = textResult(t);
      if (/^[\[{]/.test(t) && /[\]}]$/.test(t)) {
        try { JSON.parse(t); } catch (e) { warn(r, 'info', t('p.w.badjson', { msg: e.message })); }
      }
    }
    r.raw = raw;
    return r;
  }

  return {
    parse: parse, formatJSON: formatJSON, totp: totp, base32Decode: base32Decode,
    crc16: crc16, splitUnescaped: splitUnescaped, gtinValid: gtinValid, prettyXML: prettyXML
  };
})();

export { QRParse };

