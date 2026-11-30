# CodeRead

Read QR codes and barcodes from your camera, a photo or an image file — links, JSON, Wi-Fi, contacts, payments, EAN and UPC codes and more are decoded and formatted on your device.

**Live:** https://jctansg.github.io/coderead/

## Features
- Live camera scanning, photo capture, image upload, paste and drag-and-drop
- QR codes plus barcodes: EAN-13, EAN-8, UPC-A/E, Code 128, Code 39, ITF, Codabar
- Structured payload parsing: web/app links with safety checks, JSON tree/formatter, Wi-Fi, vCard/MeCard, calendar (.ics), mailto/tel/sms, geo, OTP/TOTP with live code, UPI/PayNow/SGQR/SEPA/crypto payments, JWT and Base64
- Decodes entirely on-device; scan history and settings stay in localStorage (`coderead:*`)
- History sheet with JSON/CSV export, light/dark theme, language picker, share button, works offline (PWA)

## Languages
English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt — pick a language in the topbar.

## How it works
- QR decoding uses vendored jsQR (`vendor/jsqr.js`); barcodes use the browser's `BarcodeDetector` when available, with ZXing (`@zxing/library` via jsDelivr CDN, lazy-loaded) as fallback
- Payload parsing lives in `parser.js` (ES module); all strings go through `i18n.js`
- No API keys, no backend, no uploads — everything runs in the browser

## Run locally
Any static server from the repo root or this folder:
```bash
python3 -m http.server 8000
# → http://localhost:8000/coderead/index.html
```
Camera scanning requires a secure context (https or localhost).

## Structure
```
coderead/
├── index.html … vn.html   # one page per language
├── style.css              # all styles
├── app.js                 # scanning, rendering, history (ES module)
├── parser.js              # QR/barcode payload parser (ES module)
├── i18n.js                # dictionaries + t()/tp()/applyStaticI18n()
├── vendor/jsqr.js         # vendored jsQR (UMD → global jsQR)
├── sw.js                  # service worker (PWA offline cache)
├── manifest.webmanifest   # PWA manifest
└── icon.svg / og-image.png
```

## License
MIT
