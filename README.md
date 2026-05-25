# Marathon Display System

Real-time QR scanner → LED display system for running events and marathons.

## Quick Start

```bash
npm install
node server.js
```

Then open:
- **Display (LED screen):** `http://localhost:3000/display`
- **Scanner (operator laptop):** `http://localhost:3000/scanner`
- **Admin Panel:** `http://localhost:3000/admin`

## Network Access

After starting the server, it will print the local network IP. Open pages on other devices using that IP:
- `http://192.168.x.x:3000/display`
- `http://192.168.x.x:3000/scanner`

## Pages

| Page | URL | Purpose |
|------|-----|---------|
| Display | `/display` | Full-screen LED output — broadcast to screen |
| Scanner | `/scanner` | Webcam QR scanner — operator device |
| Admin | `/admin` | Manage participants, settings, bumper |

## CSV Format

```csv
bib,name,category,extra
001,John Doe,Men Open,Team Alpha
002,Jane Smith,Women Open,
```

Accepted column names: `bib/BIB/id/number`, `name/Name/participant`, `category/Category/division`, `extra/Extra/note/team`

## System Flow

1. Camera on `/scanner` continuously scans for QR codes
2. QR code detected → WebSocket sends BIB to server
3. Server looks up participant and broadcasts to all `/display` windows
4. Display animates BIB + Name in broadcast style
5. After configured duration (default 7s), display returns to standby/bumper
6. System ready for next scan — no reload needed

## QR Code Content

QR codes should contain the BIB number. Supported formats:
- Raw: `042`
- Prefixed: `BIB:042`, `ID=042`
- URL: anything ending in the BIB number

## Admin Features

- **Import CSV** — Upload participant list (merge or replace)
- **Edit participants** — Inline table editing
- **Test scan** — Simulate QR scan without camera
- **Display duration** — Set how long overlay shows (3–20 seconds)
- **Scan cooldown** — Prevent rapid repeat triggers for same BIB
- **Bumper media** — Upload standby image or looping video

## Performance Notes

- QR decoding happens entirely on the client (jsQR) — zero server latency for decode
- WebSocket round-trip < 5ms on local network
- Display animates within 1 frame of WebSocket message receipt
- Works offline / no internet required after initial page load (except Google Fonts)
