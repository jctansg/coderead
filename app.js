/*
 * CodeRead app: scanning, camera, rendering, history.
 *
 * ES module importing { t, tp, applyStaticI18n } from ./i18n.js and
 * { QRParse } from ./parser.js. Translates the static markup on boot,
 * then runs inside an IIFE. All user-facing strings go through t()/tp().
 *
 * Storage (unchanged from the original single-file app):
 *   coderead:theme     light|dark
 *   coderead:settings  { save, beep, vibrate }
 *   coderead:history   scan history (max 50)
 *   coderead:codeKind  qr|barcode (idle preview toggle)
 *
 * Deps: jsQR (vendored, vendor/jsqr.js → global jsQR), ZXing
 * (@zxing/library via jsDelivr CDN, lazy-loaded), BarcodeDetector when
 * the browser provides one.
 */
import { t, tp, applyStaticI18n } from './i18n.js';
import { QRParse } from './parser.js';

applyStaticI18n();

(function () {
  'use strict';

  /**
   * Query-selector shorthand for a single element.
   * @param {string} s - CSS selector
   * @param {Element|Document} [r] - scope to search within (defaults to document)
   * @returns {Element|null} first match or null
   */
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var NS = 'http://www.w3.org/2000/svg';

  /* ------------------------------------------------------------ tiny DOM helpers (all QR content goes in via textContent) */
  /**
   * Append children to an element; nested arrays recurse, falsy values are skipped,
   * strings become text nodes (XSS-safe for QR payloads).
   * @param {Element} el - target element
   * @param {Array} kids - child nodes / strings / arrays of the same
   */
  function append(el, kids) {
    kids.forEach(function (k) {
      if (Array.isArray(k)) return append(el, k);
      if (k === null || k === undefined || k === false) return;
      el.append(k.nodeType ? k : document.createTextNode(String(k)));
    });
  }
  /**
   * Tiny hyperscript helper: create an element, apply attrs (class, on* listeners,
   * boolean attributes), then append the remaining arguments as children.
   * @param {string} tag - element tag name
   * @param {object} [attrs] - attributes; 'onX' keys become event listeners
   * @returns {Element} the built element
   */
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === false || v === null || v === undefined) return;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    append(el, Array.prototype.slice.call(arguments, 2));
    return el;
  }
  /**
   * Build an inline <svg><use> referencing a sprite symbol by name.
   * @param {string} name - sprite id suffix (e.g. 'copy' -> #i-copy)
   * @param {string} [cls] - extra CSS class
   * @returns {SVGElement}
   */
  function icon(name, cls) {
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    var u = document.createElementNS(NS, 'use');
    u.setAttribute('href', '#i-' + name);
    s.appendChild(u);
    return s;
  }
  /**
   * Create an SVG-namespaced element with the given attributes.
   * @param {string} tag - SVG tag name
   * @param {object} [attrs] - attribute map
   * @returns {SVGElement}
   */
  function svgEl(tag, attrs) {
    var el = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  /* ------------------------------------------------------------ state + storage */
  var S = {
    settings: { save: true, beep: true, vibrate: true },
    history: [],
    items: [], active: 0, source: 'scan',
    pc: null, scanId: 0, reading: false,
    stream: null, raf: 0, facing: 'environment', torchOn: false, lastMode: 'upload',
    detector: null, coarse: false, cleanup: []
  };
  /**
   * Read and JSON-parse a localStorage value, returning fallback on any error.
   * @param {string} key - storage key
   * @param {*} fallback - value when missing or unparseable
   * @returns {*} parsed value or fallback
   */
  function loadJSON(key, fallback) { try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; } }
  /**
   * JSON-serialize and store a value in localStorage; silently ignores failures
   * (private mode / quota).
   * @param {string} key - storage key
   * @param {*} val - value to persist
   */
  function saveJSON(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage unavailable */ } }
  var st = loadJSON('coderead:settings', {});
  Object.keys(S.settings).forEach(function (k) { if (typeof st[k] === 'boolean') S.settings[k] = st[k]; });
  var hist = loadJSON('coderead:history', []);
  S.history = Array.isArray(hist) ? hist.filter(function (x) { return x && typeof x.text === 'string'; }).slice(0, 50) : [];

  var stage = $('#stage'), pv = $('#pv'), video = $('#video');

  /* ------------------------------------------------------------ small utilities */
  var toastTimer;
  /**
   * Show a transient toast message for ~1.9s; resets the timer on repeat calls.
   * @param {string} msg - message text
   */
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 1900);
  }
  /**
   * Announce a message to screen readers via the live region (#srStatus).
   * @param {string} msg - message text
   */
  function announce(msg) { var el = $('#srStatus'); el.textContent = ''; setTimeout(function () { el.textContent = msg; }, 30); }
  /**
   * Copy text to the clipboard via the async Clipboard API, falling back to a
   * hidden textarea + execCommand for older browsers. Resolves true on success.
   * @param {string} t - text to copy
   * @returns {Promise<boolean>} whether the copy succeeded
   */
  function copyText(t) {
    /**
     * Fallback copy path: focus a hidden textarea and use document.execCommand.
     * @returns {boolean} whether the copy succeeded
     */
    var legacy = function () {
      var ta = h('textarea', { style: 'position:fixed;opacity:0;top:0;left:0' });
      ta.value = t; document.body.append(ta); ta.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ }
      ta.remove(); return ok;
    };
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t).then(function () { return true; }, function () { return legacy(); });
    return Promise.resolve(legacy());
  }
  /**
   * Copy text and show a toast confirming (or reporting failure of) the copy.
   * @param {string} t - text to copy
   * @param {string} [msg] - success message override
   */
  function copyWithToast(t, msg) { copyText(t).then(function (ok) { toast(ok ? (msg || t('toast.copied')) : t('toast.copyFail')); }); }
  /**
   * Trigger a browser download of a Blob via a temporary anchor element;
   * revokes the object URL after 4s.
   * @param {string} name - file name
   * @param {string} mime - MIME type
   * @param {string|Blob} content - file contents
   */
  function download(name, mime, content) {
    var url = URL.createObjectURL(new Blob([content], { type: mime }));
    var a = h('a', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }
  var actx;
  /**
   * Create/resume the shared AudioContext; must be called from a user gesture
   * (autoplay policy). No-op when Web Audio is unavailable.
   */
  function primeAudio() {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch (e) { /* no audio */ }
  }
  /**
   * Success feedback after a scan: short sine beep and vibration, each gated by
   * the user's settings; all failures are swallowed.
   */
  function feedback() {
    if (S.settings.beep && actx) {
      try {
        var o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime;
        o.type = 'sine'; o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
        o.connect(g); g.connect(actx.destination); o.start(t); o.stop(t + 0.17);
      } catch (e) { /* ignore */ }
    }
    if (S.settings.vibrate && navigator.vibrate) { try { navigator.vibrate(45); } catch (e) { /* ignore */ } }
  }
  /**
   * Relative timestamp ('just now', '5 min ago', ...) via Intl.RelativeTimeFormat;
   * falls back to a locale date beyond ~14 days.
   * @param {number} ts - epoch milliseconds
   * @returns {string}
   */
  function ago(ts) {
    var s = (Date.now() - ts) / 1000;
    if (s < 45) return t('time.justNow');
    var rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    if (s < 3600) return rtf.format(-Math.max(1, Math.round(s / 60)), 'minute');
    if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');
    if (s < 86400 * 14) return rtf.format(-Math.round(s / 86400), 'day');
    return new Date(ts).toLocaleDateString();
  }
  /**
   * UTF-8 encode a string to bytes (TextEncoder).
   * @param {string} s
   * @returns {Uint8Array}
   */
  function enc(s) { return new TextEncoder().encode(s); }

  /* ------------------------------------------------------------ idle code visuals */
  // A real 29x29 QR (error correction M) for https://example.com/coderead.
  var QR_ROWS = [
    '11111110001110011001101111111',
    '10000010001000000000101000001',
    '10111010101110101010101011101',
    '10111010100100001100001011101',
    '10111010101111110111101011101',
    '10000010100001111010001000001',
    '11111110101010101010101111111',
    '00000000100001010001000000000',
    '10111110000110110100101111100',
    '11110000111000011011101110001',
    '01101010000000000110110110000',
    '01011100011110101001110101010',
    '01100111010000001101000001100',
    '10100001100101110111011110001',
    '01101010101101111000101111100',
    '01110001110101010010110010010',
    '00111011111100110101000001100',
    '10101001000110011011111110101',
    '10111011010110000000100010100',
    '10101000010000101001100000010',
    '10111110001110001011111110111',
    '00000000100001110110100011111',
    '11111110011101111101101011100',
    '10000010101001010111100010001',
    '10111010101000110000111110111',
    '10111010110000011011110101100',
    '10111010101101000010011111110',
    '10000010001000101000101111010',
    '11111110111100101011011110100'
  ];
  var EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  var EAN_G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
  var EAN_R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
  // EAN-13 parity string: the first digit picks which L/G pattern the next six
  // digits use; digits 7-12 are always right-side (R) encodings.
  var EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  var EAN_DEMO = '5901234123457';

  /**
   * Render the static QR_ROWS bitmap as a crisp SVG <path>.
   * @returns {SVGElement} the <svg> element
   */
  function qrSvg() {
    var n = QR_ROWS.length, d = '', y, x;
    for (y = 0; y < n; y++) for (x = 0; x < n; x++) if (QR_ROWS[y].charAt(x) === '1') d += 'M' + x + ' ' + y + 'h1v1h-1z';
    var svg = svgEl('svg', { viewBox: '0 0 ' + n + ' ' + n, 'shape-rendering': 'crispEdges' });
    svg.appendChild(svgEl('path', { d: d, fill: 'currentColor' }));
    return svg;
  }
  /**
   * Encode a 13-digit EAN number into the 95-module bit string
   * (start guard + L/G left digits + center guard + R right digits + end guard).
   * @param {string} digits - 13-digit EAN-13 string
   * @returns {string} '0'/'1' module pattern
   */
  function eanBits(digits) {
    var parity = EAN_PARITY[+digits.charAt(0)] || EAN_PARITY[0], left = '', right = '', i;
    for (i = 1; i <= 6; i++) left += (parity.charAt(i - 1) === 'L' ? EAN_L : EAN_G)[+digits.charAt(i)];
    for (i = 7; i <= 12; i++) right += EAN_R[+digits.charAt(i)];
    return '101' + left + '01010' + right + '101';
  }
  /**
   * Render the demo EAN-13 as a barcode SVG with taller guard bars.
   * @returns {SVGElement} the <svg> element
   */
  function barcodeSvg() {
    var bits = eanBits(EAN_DEMO), svg = svgEl('svg', { viewBox: '-9 0 113 58', preserveAspectRatio: 'xMidYMid meet', 'shape-rendering': 'crispEdges' });
    var d = '';
    for (var i = 0; i < bits.length; i++) {
      if (bits.charAt(i) !== '1') continue;
      var guard = i < 3 || (i >= 45 && i <= 49) || i >= 92;
      d += 'M' + i + ' ' + (guard ? 2 : 7) + 'h1v' + (guard ? 50 : 40) + 'h-1z';
    }
    svg.appendChild(svgEl('path', { d: d, fill: 'currentColor' }));
    return svg;
  }

  var glyph = $('#glyph'), vf = document.querySelector('.vf');
  var swapBtns = document.querySelectorAll('.vf-swap button'), swapTimer = 0;
  /**
   * Swap the idle-stage code visual between QR and barcode, update the toggle
   * buttons' aria-pressed, and optionally persist the choice.
   * @param {string} kind - 'qr' | 'barcode'
   * @param {boolean} [remember] - persist to coderead:codeKind
   */
  function paintCode(kind, remember) {
    vf.setAttribute('data-kind', kind);
    glyph.replaceChildren(kind === 'barcode' ? barcodeSvg() : qrSvg());
    Array.prototype.forEach.call(swapBtns, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-kind') === kind)); });
    if (remember) { try { localStorage.setItem('coderead:codeKind', kind); } catch (e) { /* ignore */ } }
  }
  /**
   * Stop the idle auto-swap interval (if running) so manual picks stick.
   */
  function stopSwap() { if (swapTimer) { clearInterval(swapTimer); swapTimer = 0; } }
  Array.prototype.forEach.call(swapBtns, function (b) {
    b.addEventListener('click', function () { stopSwap(); paintCode(b.getAttribute('data-kind'), true); });
  });
  var startKind = 'qr';
  try { var savedKind = localStorage.getItem('coderead:codeKind'); if (savedKind === 'qr' || savedKind === 'barcode') startKind = savedKind; } catch (e) { /* ignore */ }
  paintCode(startKind, false);
  if (startKind === 'qr' && !matchMedia('(prefers-reduced-motion:reduce)').matches) {
    swapTimer = setInterval(function () {
      if (document.hidden || $('#stage').getAttribute('data-state') !== 'idle') return;
      paintCode(vf.getAttribute('data-kind') === 'qr' ? 'barcode' : 'qr', false);
    }, 5600);
  }

  /* ------------------------------------------------------------ barcode decoding */
  var zxLib = null, zxLoad = null;
  var BC_FORMATS = ['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128', 'CODE_39', 'CODE_93', 'ITF', 'CODABAR'];
  /**
   * Lazy-load the ZXing UMD bundle from jsDelivr once; caches the promise and
   * the library. On failure marks S.barcodeUnavailable so ZXing passes stop
   * running. Resolves the ZXing namespace.
   * @returns {Promise<object>} ZXing library
   */
  function loadZXing() {
    if (zxLib) return Promise.resolve(zxLib);
    if (zxLoad) return zxLoad;
    zxLoad = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js';
      s.async = true; s.crossOrigin = 'anonymous';
      s.onload = function () { if (window.ZXing) { zxLib = window.ZXing; resolve(zxLib); } else reject(new Error('zxing')); };
      s.onerror = function () { reject(new Error('zxing')); };
      document.head.appendChild(s);
    }).catch(function (e) { zxLoad = null; S.barcodeUnavailable = true; throw e; });
    return zxLoad;
  }
  /**
   * Approximate the barcode's bounding quad (normalized 0-1 coords) from the
   * decoder's result points, padded generously; falls back to the full frame.
   * @param {object} res - ZXing Result
   * @param {HTMLCanvasElement} cv - source canvas (for pixel dims)
   * @returns {Array<Array<number>>} four [x,y] corner points
   */
  function barcodeQuad(res, cv) {
    var pts = (res.getResultPoints && res.getResultPoints()) || [], xs = [], ys = [], i;
    for (i = 0; i < pts.length; i++) { xs.push(pts[i].getX()); ys.push(pts[i].getY()); }
    if (!xs.length) return [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]];
    var W = cv.width, H = cv.height;
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs), y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    var padX = Math.max(W * 0.02, (x1 - x0) * 0.05), padY = Math.max(H * 0.06, (y1 - y0) * 0.55);
    /**
     * Clamp a normalized coordinate into [0,1] for the quad math.
     */
    var cl = function (v) { return Math.min(1, Math.max(0, v)); };
    var a = cl((x0 - padX) / W), b = cl((y0 - padY) / H), c = cl((x1 + padX) / W), e = cl((y1 + padY) / H);
    return [[a, b], [c, b], [c, e], [a, e]];
  }
  /**
   * Decode 1-D barcodes in a canvas via ZXing (hinted to common retail formats).
   * Returns null when nothing decodes or ZXing failed to load.
   * @param {HTMLCanvasElement} cv - image to scan
   * @returns {Promise<object|null>} normalized hit {text, bytes, note, pts} or null
   */
  function barcodeRead(cv) {
    return loadZXing().then(function (ZX) {
      var hints = new Map();
      var fmts = BC_FORMATS.map(function (n) { return ZX.BarcodeFormat[n]; }).filter(function (v) { return typeof v === 'number'; });
      if (fmts.length) hints.set(ZX.DecodeHintType.POSSIBLE_FORMATS, fmts);
      hints.set(ZX.DecodeHintType.TRY_HARDER, true);
      var reader = new ZX.MultiFormatReader();
      reader.setHints(hints);
      var res = null;
      try {
        var bmp = new ZX.BinaryBitmap(new ZX.HybridBinarizer(new ZX.HTMLCanvasElementLuminanceSource(cv)));
        res = reader.decode(bmp, hints);
      } catch (e) { res = null; }
      try { reader.reset(); } catch (e) { /* ignore */ }
      if (!res) return null;
      var text = res.getText();
      if (!text) return null;
      var name = 'Barcode';
      try { for (var k in ZX.BarcodeFormat) if (ZX.BarcodeFormat[k] === res.getBarcodeFormat()) name = k; } catch (e) { /* ignore */ }
      return { text: text, bytes: enc(text), version: null, note: t('note.barcode', { format: name.replace(/_/g, ' ') }), pts: barcodeQuad(res, cv) };
    });
  }
  /**
   * Return a 90°-rotated copy of the canvas — some barcodes only decode upright.
   * @param {HTMLCanvasElement} cv
   * @returns {HTMLCanvasElement}
   */
  function rotatedCopy(cv) {
    var c = mkCanvas(cv.height, cv.width), x = c.getContext('2d');
    x.translate(c.width / 2, c.height / 2); x.rotate(Math.PI / 2); x.drawImage(cv, -cv.width / 2, -cv.height / 2);
    return c;
  }
  /**
   * Try ZXing on the frame, then on a rotated copy; remaps the rotated hit's
   * quad points back into the original orientation. Never rejects.
   * @param {HTMLCanvasElement} cv
   * @returns {Promise<Array>} zero or more hits
   */
  function decodeBarcodes(cv) {
    return barcodeRead(cv).then(function (hit) {
      if (hit) return [hit];
      return barcodeRead(rotatedCopy(cv)).then(function (rot) {
        if (!rot) return [];
        if (rot.pts) rot.pts = rot.pts.map(function (p) { return [p[1], 1 - p[0]]; });
        return [rot];
      });
    }).catch(function () { return []; });
  }

  /* ------------------------------------------------------------ decoding */
  /**
   * Compute pixel dims preserving aspect ratio, capped at max on the long side.
   * @param {number} w - source width
   * @param {number} hh - source height
   * @param {number} max - max long-side pixels
   * @returns {{w:number,h:number}}
   */
  function fit(w, hh, max) { var s = Math.min(1, max / Math.max(w, hh)); return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(hh * s)) }; }
  /**
   * Create a canvas element with the given backing size.
   * @param {number} w
   * @param {number} hh
   * @returns {HTMLCanvasElement}
   */
  function mkCanvas(w, hh) { var c = document.createElement('canvas'); c.width = w; c.height = hh; return c; }
  /**
   * Yield to the event loop (setTimeout 0) so decode loops stay responsive.
   * @returns {Promise<void>}
   */
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  // jsQR gives raw bytes for byte-mode segments; try strict UTF-8 first, then
  // legacy Japanese/Western encodings so old QR codes still show readable text.
  /**
   * Turn a jsQR result into display text: strict UTF-8 first, then legacy
   * Shift_JIS / Windows-1252 for old byte-mode QRs; records a note about the
   * fallback encoding used.
   * @param {object} c - jsQR result
   * @returns {{text:string,bytes:Uint8Array,note:string}}
   */
  function decodeText(c) {
    var text = c.data || '', bytes = c.binaryData ? Uint8Array.from(c.binaryData) : enc(text), note = '';
    if (c.binaryData && c.binaryData.length) {
      try {
        var u = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (u) text = u;
      } catch (e) {
        if (!text) {
          try { text = new TextDecoder('shift_jis', { fatal: true }).decode(bytes); note = t('note.shiftJis'); }
          catch (e2) { text = new TextDecoder('windows-1252').decode(bytes); note = t('note.win1252'); }
        }
      }
    }
    return { text: text, bytes: bytes, note: note };
  }

  // Paint a white box over an already-found code so the scanner can look for the next one.
  /**
   * Paint a white polygon (25% padded) over found codes in ImageData so the
   * scanner can find the *next* code — scan-and-repeat for multi-QR frames.
   * @param {Uint8ClampedArray} data - RGBA pixel data, modified in place
   * @param {number} w - image width in px
   * @param {number} hh - image height in px
   * @param {Array} pts - four normalized [x,y] corners
   */
  function maskQuad(data, w, hh, pts) {
    var cx = 0, cy = 0, i;
    pts.forEach(function (p) { cx += p[0]; cy += p[1]; }); cx /= 4; cy /= 4;
    var q = pts.map(function (p) { return [cx + (p[0] - cx) * 1.35, cy + (p[1] - cy) * 1.35]; });
    var minY = Math.max(0, Math.floor(Math.min.apply(null, q.map(function (p) { return p[1]; }))));
    var maxY = Math.min(hh - 1, Math.ceil(Math.max.apply(null, q.map(function (p) { return p[1]; }))));
    for (var y = minY; y <= maxY; y++) {
      var xs = [];
      for (i = 0; i < 4; i++) {
        var a = q[i], b = q[(i + 1) % 4];
        if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) xs.push(a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
      }
      xs.sort(function (m, n) { return m - n; });
      for (var k = 0; k + 1 < xs.length; k += 2) {
        var x0 = Math.max(0, Math.floor(xs[k])), x1 = Math.min(w - 1, Math.ceil(xs[k + 1]));
        for (var x = x0; x <= x1; x++) { var o = (y * w + x) * 4; data[o] = data[o + 1] = data[o + 2] = data[o + 3] = 255; }
      }
    }
  }

  // Scan one region of the preview canvas at a chosen output size, finding every code in it.
  /**
   * Extract a sub-rectangle of the preview canvas at ~outMax px, mask out
   * previously found codes, then repeatedly jsQR-scan (max 12) collecting every
   * code; yields via tick() between passes. Coordinates are normalized back to
   * the full preview canvas.
   * @param {HTMLCanvasElement} pc - preview canvas
   * @param {{x:number,y:number,w:number,h:number}} rg - source rect in canvas px
   * @param {number} outMax - target max dimension of the scan canvas
   * @param {Array} masks - normalized quads to white-out first
   * @param {boolean} smooth - image smoothing on/off
   * @returns {Promise<Array>} found codes
   */
  function scanRegion(pc, rg, outMax, masks, smooth) {
    var sc = outMax / Math.max(rg.w, rg.h);
    var ow = Math.max(1, Math.round(rg.w * sc)), oh = Math.max(1, Math.round(rg.h * sc));
    var c = mkCanvas(ow, oh), x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = smooth; x.imageSmoothingQuality = 'high';
    x.fillStyle = '#fff'; x.fillRect(0, 0, ow, oh);
    x.drawImage(pc, rg.x, rg.y, rg.w, rg.h, 0, 0, ow, oh);
    var data = x.getImageData(0, 0, ow, oh).data;
    masks.forEach(function (m) {
      maskQuad(data, ow, oh, m.map(function (p) { return [(p[0] * pc.width - rg.x) * ow / rg.w, (p[1] * pc.height - rg.y) * oh / rg.h]; }));
    });
    var found = [];
    /**
     * Recursive jsQR pass: decode once, record, mask, yield, repeat — up to 12
     * codes per region.
     */
    return (function loop(n) {
      if (n >= 12) return Promise.resolve(found);
      var r = jsQR(data, ow, oh, { inversionAttempts: 'attemptBoth' });
      if (!r) return Promise.resolve(found);
      var l = r.location, corners = [l.topLeftCorner, l.topRightCorner, l.bottomRightCorner, l.bottomLeftCorner];
      var d = decodeText(r);
      found.push({
        text: d.text, bytes: d.bytes, note: d.note, version: r.version,
        pts: corners.map(function (p) { return [(rg.x + p.x * rg.w / ow) / pc.width, (rg.y + p.y * rg.h / oh) / pc.height]; })
      });
      maskQuad(data, ow, oh, corners.map(function (p) { return [p.x, p.y]; }));
      return tick().then(function () { return loop(n + 1); });
    })(0);
  }

  /**
   * Average of a code's four corner points (normalized coords).
   * @param {object} c - code with pts
   * @returns {Array<number>} [x, y]
   */
  function centroid(c) { var s = [0, 0]; c.pts.forEach(function (p) { s[0] += p[0]; s[1] += p[1]; }); return [s[0] / 4, s[1] / 4]; }
  // Drop near-duplicate detections (same text within ~10% of frame diagonal)
  // and order results top-to-bottom, left-to-right for display and numbering.
  /**
   * Deduplicate near-identical detections (same text, centroid within ~10% of
   * frame diagonal) and sort top-to-bottom, left-to-right for display order.
   * @param {Array} codes
   * @returns {Array} sorted, deduped codes
   */
  function tidy(codes) {
    var out = [];
    codes.forEach(function (c) {
      var ct = centroid(c);
      if (out.some(function (o) { var oc = centroid(o); return o.text === c.text && Math.hypot(oc[0] - ct[0], oc[1] - ct[1]) < 0.1; })) return;
      out.push(c);
    });
    out.forEach(function (c) { c._c = centroid(c); });
    out.sort(function (a, b) { return Math.abs(a._c[1] - b._c[1]) > 0.1 ? a._c[1] - b._c[1] : a._c[0] - b._c[0]; });
    return out;
  }

  /**
   * Draw a video/image source onto a white-backed preview canvas capped at
   * 1600px, preserving aspect ratio.
   * @param {CanvasImageSource} src - video element, bitmap or image
   * @param {number} sw - source width
   * @param {number} sh - source height
   * @returns {HTMLCanvasElement}
   */
  function makePreview(src, sw, sh) {
    var b = fit(sw, sh, 1600), pc = mkCanvas(b.w, b.h), x = pc.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, b.w, b.h);
    x.drawImage(src, 0, 0, b.w, b.h);
    return pc;
  }

  // Detection cascade, cheapest first: native BarcodeDetector pass, then jsQR
  // at full resolution, then progressively downscaled passes, quadrant crops
  // (small codes in a corner), and finally 1-D barcodes via ZXing.
  /**
   * Detection cascade, cheapest first: native BarcodeDetector pass, then jsQR
   * at full resolution, downscaled passes, quadrant crops, and finally ZXing
   * 1-D barcodes. Stops early once any code is found per stage; result is
   * tidied. Never rejects.
   * @param {HTMLCanvasElement} pc - preview canvas
   * @returns {Promise<Array>} sorted codes
   */
  function decodePreview(pc) {
    var W = pc.width, H = pc.height, big = Math.max(W, H), codes = [], full = { x: 0, y: 0, w: W, h: H };
    var step0 = Promise.resolve();
    if (S.detector) {
      step0 = S.detector.detect(pc).then(function (res) {
        res.forEach(function (d) {
          if (typeof d.rawValue !== 'string' || !d.cornerPoints || d.cornerPoints.length !== 4) return;
          codes.push({ text: d.rawValue, bytes: enc(d.rawValue), note: '', version: null, pts: d.cornerPoints.map(function (p) { return [p.x / W, p.y / H]; }) });
        });
      }).catch(function () { S.detector = null; });
    }
    /**
     * Merge a scan stage's results into the running code list.
     */
    var add = function (list) { codes = codes.concat(list); };
    return step0
      .then(function () { return scanRegion(pc, full, big, codes.map(function (c) { return c.pts; }), true).then(add); })
      .then(function () {
        if (codes.length) return;
        var seq = Promise.resolve();
        [1000, 640].forEach(function (m) {
          seq = seq.then(function () { if (!codes.length && big > m * 1.15) return scanRegion(pc, full, m, [], true).then(add); });
        });
        if (big < 700) [2, 3].forEach(function (f) {
          seq = seq.then(function () { if (!codes.length) return scanRegion(pc, full, big * f, [], false).then(add); });
        });
        [[0, 0], [0.4, 0], [0, 0.4], [0.4, 0.4]].forEach(function (o) {
          seq = seq.then(function () {
            if (codes.length) return;
            return scanRegion(pc, { x: o[0] * W, y: o[1] * H, w: W * 0.6, h: H * 0.6 }, Math.max(W, H) * 0.6 * 1.6, [], true).then(add);
          });
        });
        return seq;
      })
      .then(function () {
        if (codes.length) return;
        return decodeBarcodes(pc).then(function (list) { codes = codes.concat(list); });
      })
      .then(function () { return tidy(codes); });
  }

  // Prefer createImageBitmap (honours EXIF orientation via 'from-image'); fall
  // back to <img> for browsers lacking it or formats it rejects (e.g. SVG).
  /**
   * Decode an image File to a drawable source. Prefers createImageBitmap
   * (honours EXIF orientation); falls back to <img> for unsupported formats.
   * @param {File} file
   * @returns {Promise<{src:CanvasImageSource,w:number,h:number,bmp?:ImageBitmap}>}
   */
  function loadBitmap(file) {
    /**
     * Fallback image decode path via an <img> element and object URL.
     * @returns {Promise<{src:HTMLImageElement,w:number,h:number}>}
     */
    var viaImg = function () {
      return new Promise(function (res, rej) {
        var url = URL.createObjectURL(file), img = new Image();
        img.onload = function () { URL.revokeObjectURL(url); res({ src: img, w: img.naturalWidth || 1000, h: img.naturalHeight || 1000 }); };
        img.onerror = function () { URL.revokeObjectURL(url); rej(new Error('decode')); };
        img.src = url;
      });
    };
    if (!window.createImageBitmap) return viaImg();
    return createImageBitmap(file, { imageOrientation: 'from-image' })
      .then(function (b) { return { src: b, w: b.width, h: b.height, bmp: b }; })
      .catch(function () { return viaImg(); });
  }

  /* ------------------------------------------------------------ stage state + preview */
  /**
   * Set the stage's data-state attribute ('idle' | 'live' | 'preview').
   * @param {string} s
   */
  function setState(s) { stage.dataset.state = s; }
  /**
   * Toggle the busy spinner overlay and optionally its label.
   * @param {boolean} on
   * @param {string} [text]
   */
  function showBusy(on, text) { $('#busy').hidden = !on; if (text) $('#busyText').textContent = text; }
  /**
   * Hide the 'no code found' panel.
   */
  function hideNoFind() { $('#nofind').hidden = true; }
  /**
   * Show the 'no code found' panel with a title and explanation.
   * @param {string} title
   * @param {string} text
   */
  function showNoFind(title, text) { $('#nfTitle').textContent = title; $('#nfText').textContent = text; $('#nofind').hidden = false; }
  /**
   * Run registered cleanup callbacks (e.g. TOTP timers), reset item state and
   * empty the results area.
   */
  function clearResults() {
    S.cleanup.forEach(function (f) { f(); }); S.cleanup = [];
    S.items = []; $('#results').hidden = true; $('#results').replaceChildren(); $('#empty').hidden = false;
  }

  /**
   * Render the preview canvas plus an SVG overlay of detected-code quads
   * (clickable/keyboard-selectable, numbered tags when multiple).
   * @param {HTMLCanvasElement} pc
   * @param {Array} codes
   */
  function showPreview(pc, codes) {
    S.pc = pc;
    pv.style.setProperty('--ar', pc.width + '/' + pc.height);
    var svg = svgEl('svg', { viewBox: '0 0 ' + pc.width + ' ' + pc.height, 'aria-label': t('preview.detected'), role: 'group' });
    codes.forEach(function (c, i) {
      var ct = centroid(c);
      var pts = c.pts.map(function (p) {
        return [(ct[0] + (p[0] - ct[0]) * 1.1) * pc.width, (ct[1] + (p[1] - ct[1]) * 1.1) * pc.height].join(',');
      }).join(' ');
      var poly = svgEl('polygon', { points: pts, class: 'quad' + (i === S.active ? ' on' : ''), 'data-i': i, tabindex: codes.length > 1 ? '0' : '-1', role: 'button', 'aria-label': t('preview.showCode', { n: i + 1 }) });
      poly.addEventListener('click', function () { select(i); });
      poly.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(i); } });
      svg.appendChild(poly);
      if (codes.length > 1) {
        var g = svgEl('g', { class: 'tag', 'pointer-events': 'none' });
        g.appendChild(svgEl('circle', { cx: ct[0] * pc.width, cy: ct[1] * pc.height, r: Math.max(16, pc.width / 34) }));
        var t = svgEl('text', { x: ct[0] * pc.width, y: ct[1] * pc.height }); t.textContent = String(i + 1);
        t.style.fontSize = Math.max(18, pc.width / 26) + 'px';
        g.appendChild(t); svg.appendChild(g);
      }
    });
    pv.replaceChildren(pc, svg);
  }
  /**
   * Toggle the 'on' class on overlay quads to reflect S.active selection.
   */
  function markQuad() {
    pv.querySelectorAll('.quad').forEach(function (q) { q.classList.toggle('on', +q.getAttribute('data-i') === S.active); });
  }

  /* ------------------------------------------------------------ result pipeline */
  /**
   * Prepend a scan to history (deduped by text, capped at 50) when saving is
   * enabled and the payload type allows it; persists and updates the badge.
   * @param {object} item - {text, result, ...}
   */
  function addHistory(item) {
    var r = item.result;
    if (!S.settings.save || r.noHistory || !item.text) return;
    S.history = S.history.filter(function (x) { return x.text !== item.text; });
    S.history.unshift({ id: Date.now() + Math.random().toString(36).slice(2, 6), ts: Date.now(), text: item.text, type: r.type, label: r.label, icon: r.icon, title: r.title, subtitle: r.subtitle });
    S.history = S.history.slice(0, 50);
    saveJSON('coderead:history', S.history);
    renderHistoryBadge();
  }

  /**
   * Parse every detected code via QRParse, record history, render results and
   * announce the outcome to screen readers; scrolls output into view if needed.
   * @param {Array} list - raw codes {text, bytes, version, note}
   * @param {string} source - 'scan' | 'history' | 'text'
   */
  function showItems(list, source) {
    S.items = list.map(function (c) { return { text: c.text, bytes: c.bytes || enc(c.text), version: c.version || null, note: c.note || '', result: QRParse.parse(c.text) }; });
    S.active = 0; S.source = source;
    S.items.forEach(addHistory);
    renderResults(true);
    var r0 = S.items[0].result;
    announce(S.items.length > 1 ? t('announce.foundMany', { n: S.items.length, label: r0.label, title: r0.title }) : t('announce.found', { label: r0.label, title: r0.title }));
    var out = $('#output');
    if (out.getBoundingClientRect().top > window.innerHeight * 0.55) out.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }

  /**
   * Select the i-th detected code in the multi-code view.
   * @param {number} i - index into S.items
   */
  function select(i) {
    if (i === S.active) return;
    S.active = i; markQuad(); renderResults(false);
  }

  /**
   * End a scan: show preview overlay, then either the 'not found' panel or the
   * parsed result ticket(s). Plays success feedback on hits.
   * @param {HTMLCanvasElement} pc
   * @param {Array} codes
   * @param {string} [label] - source label shown in the info line
   */
  function finish(pc, codes, label) {
    showBusy(false);
    showPreview(pc, codes);
    var info = $('#pvInfo');
    if (!codes.length) {
      info.textContent = label || '';
      clearResults();
      showNoFind(t('preview.notFoundTitle'), t('preview.notFoundText') + (S.barcodeUnavailable ? t('preview.notFoundBarcode') : ''));
      announce(t('preview.notFoundTitle'));
      return;
    }
    hideNoFind();
    info.textContent = (codes.length > 1 ? t('preview.foundMany', { n: codes.length }) : t('preview.foundOne')) + (label ? ', ' + label : '');
    feedback();
    showItems(codes, 'scan');
  }

  /**
   * Handle an uploaded/dropped/pasted image file: type-check (MIME + extension
   * fallback), decode, preview and run the detection cascade. Stale async
   * results are discarded via the scanId generation counter.
   * @param {File} file
   */
  function handleFile(file) {
    if (!file) return;
    // MIME type check plus extension fallback — some platforms report no
    // type for .heic/.svg/etc, so the name is the only signal available.
    if (!/^image\//.test(file.type) && !/\.(png|jpe?g|gif|webp|bmp|avif|svg|heic|heif)$/i.test(file.name || '')) { toast(t('file.notImage')); return; }
    S.lastMode = 'upload';
    stopCamera();
    var id = ++S.scanId;
    setState('preview'); hideNoFind(); clearResults(); showBusy(true, t('preview.reading'));
    $('#pvInfo').textContent = file.name || t('file.image');
    pv.replaceChildren(); pv.style.setProperty('--ar', '4/3');
    loadBitmap(file).then(function (b) {
      if (id !== S.scanId) return null;
      var pc = makePreview(b.src, b.w, b.h);
      if (b.bmp && b.bmp.close) b.bmp.close();
      showPreview(pc, []);
      return decodePreview(pc).then(function (codes) { if (id === S.scanId) finish(pc, codes, file.name || ''); });
    }).catch(function () {
      if (id !== S.scanId) return;
      showBusy(false);
      showNoFind(t('preview.badImageTitle'), t('preview.badImageText'));
    });
  }

  /**
   * Present pasted/shared text directly as a scan result (no image decoding).
   * @param {string} t - raw payload text
   * @param {string} source - 'text' | 'history'
   */
  function showText(t, source) {
    S.scanId++; stopCamera(); setState('idle'); hideNoFind(); showBusy(false);
    showItems([{ text: t, bytes: enc(t) }], source);
  }

  /**
   * Return the stage to the idle state: stop camera, clear results/preview.
   */
  function resetToIdle() {
    S.scanId++; stopCamera(); setState('idle'); hideNoFind(); showBusy(false); clearResults(); pv.replaceChildren();
    $('#camErr').hidden = true;
  }

  /* ------------------------------------------------------------ live camera */
  /**
   * Update the live-camera status line.
   * @param {string} t - status text
   */
  function setLive(t) { $('#liveStatus').textContent = t; }
  /**
   * Map a getUserMedia error (or missing API) to a localized, actionable
   * message mentioning the fallback options.
   * @param {DOMException} [e]
   */
  function camError(e) {
    var alt = S.coarse ? t('idle.photo') + ' ' + t('common.or') + ' ' + t('idle.upload') : t('idle.upload');
    var name = e && e.name, msg;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) msg = window.isSecureContext ? t('cam.noApiSecure', { alt: alt }) : t('cam.noApiInsecure', { alt: alt });
    else if (name === 'NotAllowedError' || name === 'SecurityError') msg = t('cam.denied', { alt: alt });
    else if (name === 'NotFoundError' || name === 'OverconstrainedError') msg = t('cam.notFound', { alt: alt });
    else if (name === 'NotReadableError' || name === 'AbortError') msg = t('cam.busy');
    else msg = t('cam.generic', { alt: alt });
    var el = $('#camErr'); el.textContent = msg; el.hidden = false;
  }

  /**
   * Request the rear camera (ideal 1920x1080), wire torch/zoom/flip controls
   * from track capabilities, and start the scan loop on play.
   */
  function startCamera() {
    S.lastMode = 'camera'; primeAudio();
    $('#camErr').hidden = true;
    S.scanId++; hideNoFind(); showBusy(false); clearResults(); pv.replaceChildren();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setState('idle'); camError(null); return; }
    stopCamera();
    setState('live'); setLive(t('live.starting'));
    var constraints = { audio: false, video: { facingMode: { ideal: S.facing }, width: { ideal: 1920 }, height: { ideal: 1080 } } };
    navigator.mediaDevices.getUserMedia(constraints).then(function (stream) {
      if (stage.dataset.state !== 'live') { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      S.stream = stream;
      video.srcObject = stream;
      var track = stream.getVideoTracks()[0], caps = {}, set = {};
      try { caps = track.getCapabilities ? track.getCapabilities() : {}; set = track.getSettings ? track.getSettings() : {}; } catch (e) { /* ignore */ }
      video.classList.toggle('mirror', set.facingMode === 'user' || (S.facing === 'user' && !set.facingMode));
      $('#btnTorch').hidden = !caps.torch; S.torchOn = false; $('#btnTorch').setAttribute('aria-pressed', 'false');
      var z = $('#zoom'), zw = $('#zoomWrap');
      if (caps.zoom && caps.zoom.max > caps.zoom.min) {
        z.min = caps.zoom.min; z.max = Math.min(caps.zoom.max, caps.zoom.min * 8); z.step = caps.zoom.step || 0.1; z.value = set.zoom || caps.zoom.min; zw.hidden = false;
      } else zw.hidden = true;
      navigator.mediaDevices.enumerateDevices().then(function (d) {
        $('#btnFlip').hidden = d.filter(function (x) { return x.kind === 'videoinput'; }).length < 2;
      }).catch(function () { $('#btnFlip').hidden = true; });
      return video.play().then(function () { setLive(t('live.point')); loopStart(); });
    }).catch(function (e) { setState('idle'); camError(e); });
  }

  /**
   * Stop all camera tracks, cancel the scan rAF loop and clear the video source.
   */
  function stopCamera() {
    cancelAnimationFrame(S.raf); S.raf = 0;
    if (S.stream) { S.stream.getTracks().forEach(function (t) { t.stop(); }); S.stream = null; }
    video.srcObject = null; S.reading = false;
  }

  // Camera scan loop: throttled to ~10fps, downsamples the video to ≤960px,
  // then tries three detectors in order of cost:
  //   1. BarcodeDetector (native, if the browser has one)
  //   2. jsQR on every frame
  //   3. ZXing barcode reader every 5th frame (slower, so it's rationed)
  // A hit triggers captureAndRead, which grabs a full-res still and decodes
  // it properly for the preview/result screen.
  /**
   * Camera scan loop via rAF, throttled to ~10fps on a <=960px downsampled
   * frame: native BarcodeDetector first, else jsQR every frame, else ZXing
   * every 5th frame. Any hit triggers captureAndRead.
   */
  function loopStart() {
    var work = mkCanvas(2, 2), wx = work.getContext('2d', { willReadFrequently: true });
    var last = 0, frame = 0, busy = false;
    /**
     * Single rAF iteration: throttle, downsample, run the detector cascade.
     * @param {number} ts - rAF timestamp
     */
    (function tickLoop(ts) {
      if (!S.stream) return;
      S.raf = requestAnimationFrame(tickLoop);
      if (busy || S.reading || ts - last < 100 || video.readyState < 2 || !video.videoWidth) return;
      last = ts; frame++;
      var b = fit(video.videoWidth, video.videoHeight, 960);
      if (work.width !== b.w || work.height !== b.h) { work.width = b.w; work.height = b.h; }
      wx.drawImage(video, 0, 0, b.w, b.h);
      if (S.detector) {
        busy = true;
        S.detector.detect(work).then(function (r) { busy = false; if (r.length && S.stream) captureAndRead(false); })
          .catch(function () { busy = false; S.detector = null; });
        return;
      }
      var img = wx.getImageData(0, 0, b.w, b.h);
      var r = jsQR(img.data, b.w, b.h, { inversionAttempts: frame % 3 === 0 ? 'attemptBoth' : 'dontInvert' });
      if (r) { captureAndRead(false); return; }
      if (frame % 5 === 0 && !S.barcodeUnavailable) {
        busy = true;
        barcodeRead(work).then(function (hit) {
          busy = false;
          if (hit && S.stream) captureAndRead(false);
        }).catch(function () { busy = false; });
      }
    })(0);
  }

  // Called when the live loop (or the shutter button) spots a code: capture
  // a full-resolution frame, decode all codes in it, and move to preview.
  /**
   * Capture a full-resolution frame and run the full decode cascade on it;
   * moves to preview on success or shows a miss toast for manual shots.
   * @param {boolean} manual - true when triggered by the shutter button
   */
  function captureAndRead(manual) {
    if (S.reading || !S.stream || !video.videoWidth) return;
    S.reading = true;
    setLive(manual ? t('live.reading') : t('live.found'));
    var pc = makePreview(video, video.videoWidth, video.videoHeight);
    decodePreview(pc).catch(function () { return []; }).then(function (codes) {
      S.reading = false;
      if (!S.stream) return;
      if (codes.length) { S.scanId++; stopCamera(); setState('preview'); finish(pc, codes, 'camera'); }
      else { if (manual) toast(t('preview.shotMiss')); setLive(t('live.point')); }
    });
  }

  /* ------------------------------------------------------------ JSON rendering */
  // Hand-rolled JSON scanner (not JSON.parse) so the tree view can keep key
  // order, raw number literals and positions for highlighting.
  /**
   * Hand-rolled JSON scanner producing a node tree that preserves key order and
   * raw literals (numbers stay unparsed) for the collapsible tree view.
   * @param {string} src - valid JSON text
   * @returns {object} root node {t:'obj'|'arr'|'str'|'num'|'bool'|'null', ...}
   */
  function parseJSONNodes(src) {
    var i = 0;
    /**
     * Skip insignificant whitespace, advancing the shared cursor.
     */
    var ws = function () { while (i < src.length && /\s/.test(src[i])) i++; };
    /**
     * Consume a JSON string literal (with escapes) and return its raw source slice.
     */
    var str = function () { var s = i; i++; while (i < src.length && src[i] !== '"') { if (src[i] === '\\') i++; i++; } i++; return src.slice(s, i); };
    /**
     * Recursive-descent parse of one JSON value at the cursor.
     */
    var val = function () {
      ws();
      var c = src[i], kids = [];
      if (c === '{') {
        i++; ws();
        if (src[i] === '}') { i++; return { t: 'obj', kids: kids }; }
        for (;;) { ws(); var k = str(); ws(); i++; var v = val(); kids.push({ key: k, node: v }); ws(); if (src[i] === ',') { i++; continue; } i++; break; }
        return { t: 'obj', kids: kids };
      }
      if (c === '[') {
        i++; ws();
        if (src[i] === ']') { i++; return { t: 'arr', kids: kids }; }
        for (;;) { var v2 = val(); kids.push({ key: null, node: v2 }); ws(); if (src[i] === ',') { i++; continue; } i++; break; }
        return { t: 'arr', kids: kids };
      }
      if (c === '"') return { t: 'str', raw: str() };
      var s = i; while (i < src.length && !/[,\]}\s]/.test(src[i])) i++;
      var raw = src.slice(s, i);
      return { t: raw === 'true' || raw === 'false' ? 'bool' : raw === 'null' ? 'null' : 'num', raw: raw };
    };
    return val();
  }

  /**
   * Render a scalar JSON node as a syntax-colored span; string values that look
   * like http(s) URLs become clickable links.
   * @param {object} n - leaf node
   * @returns {Element}
   */
  function jsonLeaf(n) {
    var cls = { str: 'js', num: 'jn', bool: 'jb', null: 'jz' }[n.t];
    if (n.t === 'str') {
      var v = ''; try { v = JSON.parse(n.raw); } catch (e) { /* keep raw */ }
      if (/^https?:\/\/\S+$/i.test(v)) return h('span', { class: cls }, h('a', { href: v, target: '_blank', rel: 'noopener noreferrer' }, n.raw));
    }
    return h('span', { class: cls }, n.raw);
  }
  /**
   * Render a JSON node as a row or a collapsible <details> subtree; 'last' marks
   * the final child to suppress its trailing comma.
   * @param {object} node - parsed node
   * @param {string|null} key - object key or null for array items/root
   * @param {boolean} last - is the last child (no trailing comma)
   * @param {number} depth - nesting level (controls initial open state)
   * @returns {Element}
   */
  function jsonTree(node, key, last, depth) {
    var prefix = key !== null ? [h('span', { class: 'jk' }, key), h('span', { class: 'jp' }, ': ')] : [];
    var comma = last ? '' : ',';
    if (node.t !== 'obj' && node.t !== 'arr') return h('div', { class: 'jrow' }, prefix, jsonLeaf(node), h('span', { class: 'jp' }, comma));
    var o = node.t === 'obj', open = o ? '{' : '[', close = o ? '}' : ']', n = node.kids.length;
    if (!n) return h('div', { class: 'jrow' }, prefix, h('span', { class: 'jp' }, open + close + comma));
    var noun = t(o ? (n === 1 ? 'json.key.one' : 'json.key.many') : (n === 1 ? 'json.item.one' : 'json.item.many'));
    var det = h('details', { open: depth < 2 },
      h('summary', null, prefix, h('span', { class: 'jp' }, open), h('span', { class: 'jfold' }, ' ' + t('json.fold', { n: n, noun: noun, close: close }) + comma)),
      h('div', { class: 'jkids' }, node.kids.map(function (k, idx) { return jsonTree(k.node, k.key, idx === n - 1, depth + 1); })),
      h('div', { class: 'jend' }, h('span', { class: 'jp' }, close + comma))
    );
    return det;
  }
  /**
   * Syntax-highlight formatted JSON text into a document fragment using one
   * regex pass (strings, keywords, numbers, punctuation).
   * @param {string} text
   * @returns {DocumentFragment}
   */
  function highlightJSON(text) {
    var frag = document.createDocumentFragment(), re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\],:]/g, last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.append(text.slice(last, m.index));
      var tok = m[0], cls;
      if (m[1]) { frag.append(h('span', { class: m[2] ? 'jk' : 'js' }, m[1])); if (m[2]) frag.append(h('span', { class: 'jp' }, m[2])); last = re.lastIndex; continue; }
      cls = /^(true|false)$/.test(tok) ? 'jb' : tok === 'null' ? 'jz' : /^[-\d]/.test(tok) ? 'jn' : 'jp';
      frag.append(h('span', { class: cls }, tok));
      last = re.lastIndex;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }
  /**
   * Build the interactive JSON result view: tree/formatted toggle,
   * expand/collapse-all and a copy button, plus key/depth stats.
   * @param {object} r - result with view {value,text,stats}
   * @returns {Element}
   */
  function jsonView(r) {
    var v = r.view, mode = 'tree', st = v.stats;
    var body = h('div');
    var treeNode = null;
    var b1 = h('button', { type: 'button', 'aria-pressed': 'true' }, t('json.tree'));
    var b2 = h('button', { type: 'button', 'aria-pressed': 'false' }, t('json.formatted'));
    var expand = h('button', { class: 'btn ghost sm', type: 'button' }, t('json.expandAll'));
    var collapse = h('button', { class: 'btn ghost sm', type: 'button' }, t('json.collapseAll'));
    var copy = h('button', { class: 'btn soft sm', type: 'button', onclick: function () { copyWithToast(v.text, t('json.copied')); } }, icon('copy'), t('toast.copied'));
    /**
     * Re-render the JSON view body for the current mode (tree vs formatted).
     */
    function draw() {
      b1.setAttribute('aria-pressed', mode === 'tree'); b2.setAttribute('aria-pressed', mode === 'text');
      expand.hidden = collapse.hidden = mode !== 'tree';
      if (mode === 'tree') {
        if (!treeNode) {
          var root = parseJSONNodes(v.text);
          treeNode = h('div', { class: 'jtree' }, jsonTree(root, null, true, 0));
        }
        body.replaceChildren(treeNode);
      } else {
        var pre = h('pre', { class: 'codeblock' }); pre.append(highlightJSON(v.text)); body.replaceChildren(pre);
      }
    }
    b1.onclick = function () { mode = 'tree'; draw(); };
    b2.onclick = function () { mode = 'text'; draw(); };
    expand.onclick = function () { body.querySelectorAll('details').forEach(function (d) { d.open = true; }); };
    collapse.onclick = function () { body.querySelectorAll('details').forEach(function (d, i) { d.open = false; }); var first = body.querySelector('details'); if (first) first.open = true; };
    var bar = h('div', { class: 'jbar' }, h('div', { class: 'seg' }, b1, b2), expand, collapse, copy,
      h('span', { class: 'stat' }, tp(st.keys, 'json.statKeys') + ', ' + tp(st.depth, 'json.statDepth')));
    draw();
    return h('div', null, bar, body);
  }

  /* ------------------------------------------------------------ other views */
  /**
   * Render a parsed URL as a colored protocol + userinfo + host + path line,
   * with an assumed-https/hostnote hint when relevant.
   * @param {object} v - view model from QRParse
   * @returns {Element}
   */
  function urlView(v) {
    var box = h('div', { class: 'urlview' });
    box.append(h('span', { class: 'u-proto ' + (v.protocol === 'https:' ? 'ok' : v.protocol === 'http:' ? 'bad' : '') }, v.protocol + '//'));
    if (v.username || v.password) box.append(h('span', { class: 'u-user' }, v.username + (v.password ? ':' + v.password : '') + '@'));
    box.append(h('span', { class: 'u-host' }, v.host));
    if (v.port) box.append(h('span', { class: 'u-rest' }, ':' + v.port));
    box.append(h('span', { class: 'u-rest' }, v.path + v.search + v.hash));
    var note = v.assumed ? t('url.assumed') : v.web ? t('url.hostnote') : '';
    return h('div', null, box, note && h('p', { class: 'url-note' }, note));
  }
  /**
   * Render a string matrix as an HTML table (first row = header).
   * @param {Array<Array<string>>} rows
   * @returns {Element}
   */
  function tableView(rows) {
    var head = rows[0];
    return h('div', { class: 'tbl' }, h('table', null,
      h('thead', null, h('tr', null, head.map(function (c) { return h('th', { scope: 'col' }, c); }))),
      h('tbody', null, rows.slice(1).map(function (r) { return h('tr', null, r.map(function (c) { return h('td', null, c); })); }))));
  }
  /**
   * Build the live TOTP widget: current code, copy button and a countdown ring;
   * registers a 1s interval in S.cleanup so it stops on re-render.
   * @param {object} v - {secret, algorithm, digits, period}
   * @returns {Element}
   */
  function totpView(v) {
    var C = 2 * Math.PI * 19;
    var codeEl = h('span', null, '------');
    var fg = svgEl('circle', { class: 'fg', cx: 23, cy: 23, r: 19, 'stroke-dasharray': C.toFixed(1), 'stroke-dashoffset': '0' });
    var ring = svgEl('svg', { viewBox: '0 0 46 46', 'aria-hidden': 'true' });
    ring.appendChild(svgEl('circle', { class: 'bg', cx: 23, cy: 23, r: 19 })); ring.appendChild(fg);
    var secs = h('b', null, '');
    var cur = '';
    var wrap = h('div', { class: 'totp' },
      h('div', { class: 'totp-code' }, h('small', null, t('totp.current')), codeEl),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('totp.copyAria'), onclick: function () { if (cur) copyWithToast(cur, t('totp.copied')); } }, icon('copy')),
      h('div', { class: 'ring', 'aria-hidden': 'true' }, ring, secs));
    /**
     * Refresh the TOTP code, seconds-left label and ring offset.
     */
    function update() {
      QRParse.totp(v.secret, { period: v.period, digits: v.digits, algorithm: v.algorithm }).then(function (r) {
        cur = r.code;
        codeEl.textContent = v.digits === 8 ? r.code.slice(0, 4) + ' ' + r.code.slice(4) : r.code.slice(0, 3) + ' ' + r.code.slice(3);
        secs.textContent = r.remaining;
        fg.setAttribute('stroke-dashoffset', (C * (1 - r.remaining / r.period)).toFixed(1));
      }).catch(function () { wrap.hidden = true; });
    }
    update();
    var id = setInterval(update, 1000);
    S.cleanup.push(function () { clearInterval(id); });
    return wrap;
  }
  /**
   * Dispatch to the right view renderer by r.view.kind.
   * @param {object} r - result object
   * @returns {Element|null}
   */
  function viewEl(r) {
    var v = r.view;
    switch (v.kind) {
      case 'json': return jsonView(r);
      case 'url': return urlView(v);
      case 'table': return tableView(v.rows);
      case 'totp': return totpView(v);
      case 'image': return h('img', { class: 'dataimg', src: v.src, alt: t('view.imageAlt') });
      case 'code': return h('pre', { class: 'codeblock' }, v.text);
      case 'text': return v.text ? h('p', { class: 'textview' }, v.text) : null;
    }
    return null;
  }

  /**
   * Render one label/value row: secrets get a show/hide eye toggle, hrefs become
   * links, everything gets a copy button.
   * @param {object} f - field {label, value, mono, kind, href}
   * @returns {Element}
   */
  function fieldRow(f) {
    var dd = h('dd', { class: (f.mono ? 'mono' : '') + (f.kind === 'block' ? ' block' : '') });
    var tools = h('dd', { class: 'tools' });
    if (f.kind === 'secret') {
      var shown = false, span = h('span', { class: 'mono' }, '\u2022'.repeat(Math.min(12, Math.max(6, f.value.length))));
      var eye = h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': t('fld.show', { label: f.label.toLowerCase() }), 'aria-pressed': 'false', onclick: function () {
        shown = !shown; span.textContent = shown ? f.value : '\u2022'.repeat(Math.min(12, Math.max(6, f.value.length)));
        eye.setAttribute('aria-pressed', shown); eye.replaceChildren(icon(shown ? 'eyeoff' : 'eye'));
      } }, icon('eye'));
      dd.append(span); tools.append(eye);
    } else if (f.href) {
      dd.append(h('a', { href: f.href, target: /^https?:/i.test(f.href) ? '_blank' : null, rel: /^https?:/i.test(f.href) ? 'noopener noreferrer' : null }, f.value));
    } else dd.append(f.value);
    var cb = h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': t('fld.copy', { label: f.label.toLowerCase() }), onclick: function () {
      copyText(f.value).then(function (ok) {
        if (!ok) return toast(t('toast.couldNotCopy'));
        cb.replaceChildren(icon('check')); toast(t('fld.copied', { label: f.label }));
        setTimeout(function () { cb.replaceChildren(icon('copy')); }, 1200);
      });
    } }, icon('copy'));
    tools.append(cb);
    return h('div', { class: 'row' }, h('dt', null, f.label), dd, tools);
  }
  /**
   * Render a <dl> of field rows.
   * @param {Array} fields
   * @returns {Element}
   */
  function fieldList(fields) { return h('dl', { class: 'kv' }, fields.map(fieldRow)); }

  /**
   * Compose the 'Details' tab body: type-specific view plus field list, with
   * special layouts for JWT (decoded JSON) and URL (params + fields).
   * @param {object} r - result object
   * @returns {Element}
   */
  function detailsPanel(r) {
    var wrap = h('div'), view = r.view ? viewEl(r) : null, fields = r.fields.length ? fieldList(r.fields) : null;
    if (r.type === 'jwt') {
      append(wrap, [fields, view && h('h3', { class: 'sec-title' }, t('det.decoded')), view]);
    } else if (r.type === 'url') {
      var params = r.view.params;
      append(wrap, [view,
        params.length ? h('h3', { class: 'sec-title' }, t('det.parameters')) : null,
        params.length ? fieldList(params.map(function (p) { return { label: p[0], value: p[1] || t('det.empty'), mono: true }; })) : null,
        fields ? h('div', { style: 'margin-top:14px' }, fields) : null]);
    } else {
      append(wrap, [view, fields && (view ? h('div', { style: 'margin-top:16px' }, fields) : fields)]);
      if (r.links && r.links.length) {
        append(wrap, [h('h3', { class: 'sec-title' }, t('det.links')),
          h('div', { class: 'links' }, r.links.map(function (l) { return h('a', { href: l.href, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), l.label); }))]);
      }
    }
    return wrap;
  }

  /**
   * Format bytes as a classic hex+ASCII dump, capped at 512 bytes.
   * @param {Uint8Array} bytes
   * @returns {string}
   */
  function hexdump(bytes) {
    var n = Math.min(bytes.length, 512), lines = [];
    for (var o = 0; o < n; o += 16) {
      var row = Array.prototype.slice.call(bytes.subarray(o, Math.min(o + 16, n)));
      var hex = row.map(function (b) { return ('0' + b.toString(16)).slice(-2); }).join(' ');
      var asc = row.map(function (b) { return b >= 32 && b < 127 ? String.fromCharCode(b) : '.'; }).join('');
      lines.push(('000' + o.toString(16)).slice(-4) + '  ' + (hex + new Array(16 * 3).join(' ')).slice(0, 47) + '  ' + asc);
    }
    if (bytes.length > n) lines.push(t('raw.more', { n: bytes.length - n }));
    return lines.join('\n');
  }
  /**
   * Build a titled raw-text block with a copy button and <pre>.
   * @param {string} title
   * @param {string} text
   * @param {string} [copyMsg]
   * @returns {Array<Element>}
   */
  function rawBlock(title, text, copyMsg) {
    return [
      h('div', { class: 'rawhead' }, h('h3', null, title), h('button', { class: 'btn ghost sm', type: 'button', onclick: function () { copyWithToast(text, copyMsg || t('toast.copied')); } }, icon('copy'), t('toast.copied'))),
      h('pre', { class: 'codeblock' }, text)
    ];
  }
  /**
   * Build the 'Raw' tab: scanned text, alternate decodings, and a hexdump of
   * the payload bytes with metadata.
   * @param {object} item - scan item {text, bytes, version, note, result}
   * @returns {Element}
   */
  function rawPanel(item) {
    var r = item.result, wrap = h('div');
    append(wrap, rawBlock(r.encodedAs ? t('raw.scannedAs', { enc: r.encodedAs }) : t('raw.scanned'), item.text, t('raw.textCopied')));
    (r.alt || []).forEach(function (a) { append(wrap, rawBlock(a.label, a.value, t('toast.copied'))); });
    var meta = tp(item.bytes.length, 'raw.byte') + (item.version ? t('raw.qrVersion', { v: item.version }) : '') + (item.note ? '. ' + item.note : '');
    append(wrap, [h('div', { class: 'rawhead' }, h('h3', null, t('raw.bytes', { meta: meta }))), h('pre', { class: 'codeblock' }, hexdump(item.bytes))]);
    return wrap;
  }

  /* ------------------------------------------------------------ ticket */
  /**
   * Render a result action as a link (href), download button, or copy button.
   * @param {object} a - action {id,label,icon,href,copy,download,primary,external}
   * @returns {Element}
   */
  function actionEl(a) {
    var cls = 'btn ' + (a.primary ? 'primary' : 'soft');
    if (a.href) return h('a', { class: cls, href: a.href, target: a.external ? '_blank' : null, rel: a.external ? 'noopener noreferrer' : null }, icon(a.icon), a.label);
    var fn = a.copy !== undefined ? function () { copyWithToast(a.copy, 'Copied'); }
      : a.download ? function () { download(a.download.name, a.download.mime, a.download.content); toast(t('toast.downloaded', { name: a.download.name })); } : function () {};
    return h('button', { class: cls, type: 'button', onclick: fn }, icon(a.icon), a.label);
  }

  /**
   * Build the full result 'ticket' card: header with pills, action buttons,
   * warnings, and a Details/Raw tab switcher.
   * @param {object} item - scan item
   * @param {boolean} animate - enable entrance animation
   * @returns {Element}
   */
  function ticket(item, animate) {
    var r = item.result, mode = 'details';
    var pills = [h('span', { class: 'pill' }, icon(r.icon), r.label)];
    if (r.risk === 'danger') pills.push(h('span', { class: 'pill risk-danger' }, icon('alert'), t('act.unsafe')));
    else if (r.risk === 'warn') pills.push(h('span', { class: 'pill risk-warn' }, icon('alert'), t('act.careful')));
    if (S.source === 'history') pills.push(h('span', { class: 'pill' }, icon('history'), t('act.fromHistory')));
    if (S.source === 'text') pills.push(h('span', { class: 'pill' }, icon('text'), t('act.pasted')));

    var acts = h('div', { class: 'acts' }, r.actions.map(actionEl));
    var hasCopyAll = r.actions.some(function (a) { return a.copy === item.text; });
    if (item.text && !hasCopyAll) acts.append(actionEl({ id: 'copy-all', label: t('act.copyText'), icon: 'copy', copy: item.text, primary: !r.actions.length }));
    if (navigator.share && item.text) acts.append(h('button', { class: 'btn soft', type: 'button', onclick: function () { navigator.share({ text: item.text }).catch(function () {}); } }, icon('share'), t('act.share')));

    var content = h('div');
    var tD = h('button', { type: 'button', 'aria-pressed': 'true' }, t('act.details'));
    var tR = h('button', { type: 'button', 'aria-pressed': 'false' }, t('act.raw'));
    var detailsEl = detailsPanel(r), rawEl = null;
    /**
     * Switch the ticket body between the Details and Raw panels.
     */
    function draw() {
      tD.setAttribute('aria-pressed', mode === 'details'); tR.setAttribute('aria-pressed', mode === 'raw');
      if (mode === 'details') content.replaceChildren(detailsEl);
      else { rawEl = rawEl || rawPanel(item); content.replaceChildren(rawEl); }
    }
    tD.onclick = function () { mode = 'details'; draw(); };
    tR.onclick = function () { mode = 'raw'; draw(); };
    draw();

    var warns = r.warnings.length ? h('div', { class: 'warns' }, r.warnings.map(function (w) {
      return h('div', { class: 'warn w-' + w.level, role: w.level === 'danger' ? 'alert' : null }, icon(w.level === 'info' ? 'info' : 'alert'), h('span', null, w.text));
    })) : null;

    return h('article', { class: 'ticket' + (animate ? '' : ' still'), 'aria-label': r.label + ': ' + r.title },
      h('div', { class: 't-head' },
        h('div', { class: 't-icon', 'aria-hidden': 'true' }, icon(r.icon)),
        h('div', { class: 't-titles' }, h('h2', { class: 't-title' }, r.title), r.subtitle ? h('p', { class: 't-sub' }, r.subtitle) : null, h('div', { class: 'pills' }, pills))),
      acts,
      h('div', { class: 'perf' }),
      h('div', { class: 't-body' }, warns, h('div', { class: 'tabs' }, tD, tR), content));
  }

  /**
   * Re-render the results area: optional multi-code chip selector plus the
   * active ticket. Clears registered cleanup callbacks first.
   * @param {boolean} animate
   */
  function renderResults(animate) {
    S.cleanup.forEach(function (f) { f(); }); S.cleanup = [];
    var box = $('#results'), parts = [];
    if (S.items.length > 1) {
      parts.push(h('div', { class: 'codes', role: 'group', 'aria-label': t('codes.found') }, S.items.map(function (it, i) {
        return h('button', { class: 'chip', type: 'button', 'aria-pressed': i === S.active, onclick: function () { select(i); } }, h('i', null, i + 1), it.result.label);
      })));
    }
    parts.push(ticket(S.items[S.active], animate));
    box.replaceChildren.apply(box, parts);
    box.hidden = false; $('#empty').hidden = true;
  }

  /* ------------------------------------------------------------ history sheet */
  var sheet = $('#sheet');
  /**
   * Update the history button's count badge (99+ cap, hidden when empty).
   */
  function renderHistoryBadge() {
    var c = $('#histCount'); c.textContent = S.history.length > 99 ? '99+' : S.history.length; c.hidden = !S.history.length;
  }
  /**
   * Rebuild the history list items (open / delete buttons), empty state and
   * export/clear button disabled state.
   */
  function renderHistory() {
    var list = $('#histList');
    list.replaceChildren.apply(list, S.history.map(function (x) {
      return h('li', null,
        h('button', { class: 'open', type: 'button', onclick: function () { sheet.close(); showText(x.text, 'history'); } },
          h('span', { class: 'hi' }, icon(x.icon || 'text')),
          h('span', { class: 'ht' }, h('b', null, x.title || x.label), h('span', null, x.label + ', ' + ago(x.ts)))),
        h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': t('hist.remove'), onclick: function () {
          S.history = S.history.filter(function (y) { return y.id !== x.id; }); saveJSON('coderead:history', S.history); renderHistory(); renderHistoryBadge();
        } }, icon('x')));
    }));
    $('#histEmpty').hidden = S.history.length > 0;
    $('#expJson').disabled = $('#expCsv').disabled = $('#clearAll').disabled = !S.history.length;
  }
  /**
   * Escape one value for CSV output (quote when it contains , " or newline).
   * @param {*} s
   * @returns {string}
   */
  function csvCell(s) { s = String(s == null ? '' : s); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  var sheetSettings = $('#sheetSettings');
  $('#btnHistory').addEventListener('click', function () { renderHistory(); sheet.showModal(); });
  $('#sheetClose').addEventListener('click', function () { sheet.close(); });
  sheet.addEventListener('click', function (e) { if (e.target === sheet) sheet.close(); });
  $('#btnSettings').addEventListener('click', function () { sheetSettings.showModal(); });
  $('#settingsClose').addEventListener('click', function () { sheetSettings.close(); });
  sheetSettings.addEventListener('click', function (e) { if (e.target === sheetSettings) sheetSettings.close(); });
  $('#clearAll').addEventListener('click', function () { S.history = []; saveJSON('coderead:history', S.history); renderHistory(); renderHistoryBadge(); toast(t('toast.historyCleared')); });
  $('#expJson').addEventListener('click', function () {
    download('coderead-history.json', 'application/json', JSON.stringify(S.history.map(function (x) { return { scanned_at: new Date(x.ts).toISOString(), type: x.label, text: x.text }; }), null, 2) + '\n');
  });
  $('#expCsv').addEventListener('click', function () {
    var rows = [['scanned_at', 'type', 'text']].concat(S.history.map(function (x) { return [new Date(x.ts).toISOString(), x.label, x.text]; }));
    download('coderead-history.csv', 'text/csv', rows.map(function (r) { return r.map(csvCell).join(','); }).join('\n') + '\n');
  });
  [['setSave', 'save'], ['setBeep', 'beep'], ['setVibrate', 'vibrate']].forEach(function (p) {
    var el = $('#' + p[0]); el.checked = S.settings[p[1]];
    el.addEventListener('change', function () { S.settings[p[1]] = el.checked; saveJSON('coderead:settings', S.settings); });
  });
  if (!navigator.vibrate) $('#setVibrate').closest('.sw').hidden = true;
  renderHistoryBadge();

  /* ------------------------------------------------------------ wiring */
  S.coarse = matchMedia('(any-pointer: coarse)').matches;
  if (!S.coarse) { $('#btnPhoto').hidden = true; $('#btnUpload').classList.add('span2'); }

  $('#btnCamera').addEventListener('click', startCamera);
  $('#btnUpload').addEventListener('click', function () { $('#fileUpload').click(); });
  $('#btnPhoto').addEventListener('click', function () { $('#filePhoto').click(); });
  ['fileUpload', 'filePhoto'].forEach(function (id) {
    var el = document.getElementById(id);
    el.addEventListener('change', function () { var f = el.files && el.files[0]; el.value = ''; if (f) handleFile(f); });
  });
  $('#btnLiveClose').addEventListener('click', resetToIdle);
  $('#btnShutter').addEventListener('click', function () { captureAndRead(true); });
  $('#btnAgain').addEventListener('click', function () { var again = S.lastMode === 'camera'; resetToIdle(); if (again) startCamera(); });
  $('#btnFlip').addEventListener('click', function () { S.facing = S.facing === 'environment' ? 'user' : 'environment'; startCamera(); });
  $('#btnTorch').addEventListener('click', function () {
    var track = S.stream && S.stream.getVideoTracks()[0]; if (!track) return;
    var on = !S.torchOn;
    track.applyConstraints({ advanced: [{ torch: on }] }).then(function () { S.torchOn = on; $('#btnTorch').setAttribute('aria-pressed', on); }).catch(function () { toast(t('toast.torch')); });
  });
  $('#zoom').addEventListener('input', function (e) {
    var track = S.stream && S.stream.getVideoTracks()[0];
    if (track) track.applyConstraints({ advanced: [{ zoom: parseFloat(e.target.value) }] }).catch(function () {});
  });
  /**
   * Localized aria-label/title for the theme toggle based on current theme.
   * @returns {string}
   */
  function themeLabel() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return dark ? t('nav.toLight') : t('nav.toDark');
  }
  /**
   * Apply the current theme's label to the theme toggle button.
   */
  function paintThemeBtn() {
    var b = $('#btnTheme');
    b.setAttribute('aria-label', themeLabel());
    b.setAttribute('title', themeLabel());
  }
  $('#btnTheme').addEventListener('click', function () {
    var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    var meta = document.getElementById('themeColor');
    if (meta) meta.setAttribute('content', next === 'dark' ? '#070b14' : '#f5f7fc');
    try { localStorage.setItem('coderead:theme', next); } catch (e) { /* ignore */ }
    paintThemeBtn();
  });
  paintThemeBtn();
  document.addEventListener('pointerdown', primeAudio, { once: true });
  document.addEventListener('visibilitychange', function () { if (document.hidden && S.stream) resetToIdle(); });
  window.addEventListener('pagehide', stopCamera);

  // drag and drop
  /**
   * Whether a drag event carries files; dragDepth counts nested dragenter/leave.
   * @param {DragEvent} e
   * @returns {boolean}
   */
  var dragDepth = 0, hasFiles = function (e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; };
  window.addEventListener('dragenter', function (e) { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', function (e) { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
  window.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
    var files = Array.prototype.slice.call(e.dataTransfer.files), f = files.filter(function (x) { return /^image\//.test(x.type) || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(x.name); })[0];
    if (f) handleFile(f); else toast(t('file.dropImage'));
  });

  // paste an image or text
  document.addEventListener('paste', function (e) {
    if (e.target && e.target.closest && e.target.closest('input,textarea,[contenteditable]')) return;
    var cd = e.clipboardData; if (!cd) return;
    var item = Array.prototype.slice.call(cd.items || []).filter(function (i) { return i.kind === 'file' && /^image\//.test(i.type); })[0];
    if (item) { e.preventDefault(); handleFile(item.getAsFile()); return; }
    var t = cd.getData('text/plain');
    if (t && t.trim()) { e.preventDefault(); showText(t, 'text'); }
  });

  // use the browser's own detector when there is one, as a first pass before jsQR
  if ('BarcodeDetector' in window) {
    try {
      BarcodeDetector.getSupportedFormats().then(function (f) {
        var want = ['qr_code', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'codabar'].filter(function (n) { return f.indexOf(n) >= 0; });
        if (want.length) S.detector = new BarcodeDetector({ formats: want });
      }).catch(function () {});
    } catch (e) { /* ignore */ }
  }


  /* ------------------------------------------------------------ language selector + share */
  // Each language is a separate HTML file; the dropdown navigates to it.
  var langSelect = document.getElementById('langSelect');
  if (langSelect) {
    var langBtn = langSelect.querySelector('.lang-btn');
    var langMenu = langSelect.querySelector('.lang-menu');
    var langItems = Array.prototype.slice.call(langMenu.querySelectorAll('li'));
    var langFull = langBtn.querySelector('.lang-full');
    var langCode = langBtn.querySelector('.lang-code');
    var curFile = location.pathname.split('/').pop() || 'index.html';
    /**
     * Highlight the current language in the dropdown and update the button label.
     */
    function markLang() {
      langItems.forEach(function (li) {
        var on = li.getAttribute('data-value') === curFile;
        li.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) { langFull.textContent = li.getAttribute('data-full'); langCode.textContent = li.getAttribute('data-code'); }
      });
    }
    /**
     * Close the language dropdown and reset aria-expanded.
     */
    function closeLang() { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); }
    markLang();
    langBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var open = langMenu.hidden;
      langMenu.hidden = !open;
      langBtn.setAttribute('aria-expanded', String(open));
    });
    langItems.forEach(function (li) { li.addEventListener('click', function () { location.href = li.getAttribute('data-value'); }); });
    document.addEventListener('click', function (e) { if (!langSelect.contains(e.target)) closeLang(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeLang(); });
  }

  // navigator.share where available (mobile share sheet); otherwise copy
  // the URL and confirm with a toast.
  var shareBtn = document.getElementById('shareBtn');
  if (shareBtn) shareBtn.addEventListener('click', function () {
    var data = { title: document.title, url: location.href };
    if (navigator.share) { navigator.share(data).catch(function () {}); return; }
    copyText(location.href).then(function (ok) { if (ok) toast(t('nav.copied')); });
  });
  // ---------- Footer share + contact dialog ----------
  var footShare = document.getElementById('footShare');
  if (footShare && shareBtn) footShare.addEventListener('click', function () { shareBtn.click(); });

  var contactSheet = document.getElementById('contactSheet');
  var contactBtns = document.querySelectorAll('[data-contact-open]');
  var contactForm = document.getElementById('contactForm');
  var contactStatus = document.getElementById('contactStatus');
  var cfSend = document.getElementById('cfSend');

  /**
   * Hide the contact dialog.
   */
  function closeContact(){ if (contactSheet) contactSheet.hidden = true; }
  contactBtns.forEach(function (btn) { btn.addEventListener('click', function () {
    if (!contactSheet) return;
    contactStatus.hidden = true; contactStatus.textContent = '';
    contactStatus.className = 'cStatus';
    contactSheet.hidden = false;
    var n = document.getElementById('cfName'); if (n) n.focus();
  }); });
  document.querySelectorAll('[data-close-contact]').forEach(function (el) { el.addEventListener('click', closeContact); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact(); });

  if (contactForm) contactForm.addEventListener('submit', async function (ev) {
    ev.preventDefault();
    if (cfSend.disabled) return;
    /**
     * Show a success/error status line inside the contact dialog.
     * @param {string} msg
     * @param {boolean} ok
     */
    var status = function (msg, ok) {
      contactStatus.hidden = false;
      contactStatus.textContent = msg;
      contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
    };
    var name = document.getElementById('cfName').value.trim();
    var email = document.getElementById('cfEmail').value.trim();
    var message = document.getElementById('cfMessage').value.trim();
    if (!name) { status(t('contact.errName'), false); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(t('contact.errEmail'), false); return; }
    if (message.length < 10) { status(t('contact.errMessage'), false); return; }
    cfSend.disabled = true;
    var sendLabel = cfSend.querySelector('span');
    var oldLabel = sendLabel ? sendLabel.textContent : '';
    if (sendLabel) sendLabel.textContent = t('contact.sending');
    try {
      var body = new URLSearchParams({
        name: name, email: email, message: message,
        // Honeypot: bots fill the hidden "website" field; humans never see it.
        website: (document.querySelector('#contactForm [name="website"]') || {}).value || ''
      });
      var res = await fetch('https://jctansg.alwaysdata.net/contact/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body
      });
      var data = await res.json().catch(function () { return {}; });
      if (res.ok && data.ok) {
        contactForm.reset();
        status(t('contact.success'), true);
        setTimeout(closeContact, 2200);
      } else {
        status(t('contact.error'), false);
      }
    } catch (e) {
      status(t('contact.error'), false);
    } finally {
      cfSend.disabled = false;
      if (sendLabel) sendLabel.textContent = oldLabel;
    }
  });

})();
