# GeoPothole AI — Edge-AI Dashcam System for Multi-Class Road Hazard Detection

A Progressive Web Application (PWA) and municipal dispatch platform that turns any smartphone or external dashcam into a real-time **4-class road hazard scanner** using a custom-trained **YOLO11s ONNX** model running **100% in-browser** — with zero paid AI APIs or rate limits.

## Key Features

- **In-Browser 4-Class Edge AI (`onnxruntime-web`):**
  - Detects **`pothole`**, **`bulk_garbage`**, **`waterlogging`**, and **`open_manhole`** locally on the device using [`models/road-hazard.onnx`](models/road-hazard.onnx) with YOLOv8 letterbox preprocessing.
  - Zero Gemini or Roboflow API costs.
- **Fullscreen Windshield Dashcam Mode:**
  - **External Camera Support:** Phone rear/front cameras, USB/UVC dashcams, external `rtsp://` / HTTP MJPEG / HLS streams (via `/api/stream-proxy` locally), and recorded `.mp4`/`.mov` video files.
  - **Speed-Adaptive Scanning:** `350 ms` (≥ 45 km/h), `500 ms` (20–44 km/h), `1000 ms` (< 20 km/h).
  - **Reliability:** Screen Wake Lock, 2-frame confirmation filter, `IndexedDB` offline queue with auto-sync, and Post-Drive Summary (distance, duration, hazard counts, Road Score).
  - **Bilingual Voice & Proximity Alerts:** English (`en-US`) and Hindi (`hi-IN`) voice warnings + 50 m proximity HUD alerts.
- **Automated Municipal Dispatch:**
  - Category-aware 20 m geohash duplicate merging in **Firebase Firestore**.
  - Keyless **Open-Meteo** weather enrichment.
  - **Gmail SMTP** (`nodemailer`) and **Discord Webhook** alerts with color-coded bounding-box attachments and dynamic repair/clearance cost estimates.
- **Municipal Admin Portal (`/admin`):**
  - Interactive Leaflet map (Pins & Severity Heatmap), 4-class category filters, **Priority Queue** (`severity × confirmations`), **Export CSV**, and **Fix Label** category correction.

---

## Project Structure

```text
├── api/
│   ├── getReports.js          # Fetch Firestore reports
│   ├── submitReport.js        # Deduplication, Open-Meteo weather, Gmail & Discord dispatch
│   ├── updateReportStatus.js  # Update status & hazardCategory
│   ├── verifyReport.js        # Citizen verification voting
│   └── send-email.js          # Gmail SMTP helper endpoint
├── js/
│   └── hazard-detector.js     # In-browser ONNX inference, letterbox preprocessing & NMS
├── ml/
│   ├── data.yaml              # 4-class YOLO dataset config
│   ├── prepare_dataset.py     # Merge & balance multi-source YOLO zips
│   └── train_road_hazard.py   # Train & export ONNX model
├── models/
│   └── road-hazard.onnx       # Custom 4-class YOLO11s ONNX weights
├── index.html                 # Citizen PWA + Dashcam Mode
├── admin.html                 # Municipal Admin Portal
├── server.js                  # Local Node server + RTSP/MJPEG stream proxy
├── sw.js                      # PWA Service Worker
└── vercel.json                # Vercel routing & cache headers
```

---

## Environment Variables

Configure these in `.env` (for local) and **Vercel → Project Settings → Environment Variables** (for production):

| Variable | Description | Requirement |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_KEY` | Single-line JSON from your Firebase service account key | **Required** |
| `GMAIL_USER` | Gmail address for SMTP dispatch | Optional |
| `GMAIL_APP_PASSWORD` | 16-character Google App Password | Optional |
| `MUNICIPAL_EMAIL` | Target email for road/drainage/manhole alerts | Optional |
| `SANITATION_EMAIL` | Target email for `bulk_garbage` alerts | Optional |
| `DISCORD_WEBHOOK_URL` | Discord channel webhook URL | Optional |
| `DISCORD_SANITATION_WEBHOOK_URL` | Separate Discord webhook for bulk garbage | Optional |

---

## Local Development

```bash
npm install
cp .env.example .env   # Fill in your Firebase & Gmail/Discord keys
npm start              # Runs on http://localhost:3000 and http://localhost:3000/admin
```

*(Note: `rtsp://` external camera proxying via `/api/stream-proxy` requires `ffmpeg` installed locally and runs on `node server.js`.)*

---

## Retraining / Expanding the Model

1. Place your YOLO dataset zips in `Dataset Zip/` and merge/balance them:
   ```bash
   python3 ml/prepare_dataset.py --zip-dir "Dataset Zip" --out ml/dataset --max-per-class 4500
   ```
2. Train & export to ONNX (recommended on a GPU / Google Colab T4):
   ```bash
   python3 ml/train_road_hazard.py --data ml/dataset/data.yaml --weights yolo11s.pt --epochs 75 --out models/road-hazard.onnx
   ```
