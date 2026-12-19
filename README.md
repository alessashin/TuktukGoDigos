# TuktukGo (DigosRide)

An ordinance-based pedicab & tricycle e-hailing, dynamic fuel-adjusted fare computation, and commuter safety platform built for **Digos City, Davao del Sur, Philippines**.

## Key Features

- **Server-Locked Ordinance Fare Engine (`lib/fare.js`)**: Computes itemized fares (`Base Fare + Distance Charge + Active Fuel Surcharge - 20% Statutory Discount`) strictly on the server with 2-decimal PHP rounding so clients cannot tamper with fares.
- **Dynamic Fuel-Hike Tier Switcher**: Digos LGU Admins can switch active fuel tiers (**Normal `<₱60/L` = ₱0**, **Moderate `₱60–₱70/L` = ₱2**, **High `>₱70/L` = ₱4**) with one click, logging every change to `system_audit_logs` and broadcasting updates immediately via SSE.
- **Zero-Config Database (`lib/db.js`)**: Uses PostgreSQL (`DATABASE_URL` via `pg` for Supabase/production) with an automatic local `node:sqlite` WAL fallback (`data/tuktukgo.sqlite`) so the app runs out-of-the-box with zero external credentials.
- **Real-Time Dispatch, GPS & SOS via SSE (`/api/v1/stream`)**: Instant booking alerts, live tricycle GPS pin tracking, and high-priority SOS notifications across Passenger, Driver, Admin, and Public Share Tracker pages.
- **Public Live Trip Sharing (`/track/:token`)**: Read-only family/friends tracking link displaying live driver GPS, breadcrumb trail, TODA/Body #/Plate/MTOP accountability details, locked fare, and SOS alerts.
- **Offline-Resilient PWA**: Includes `manifest.json`, Service Worker (`sw.js`), and IndexedDB Safety Vault caching active trip details, driver TODA/Body #, locked fare, and Digos City emergency hotlines.
- **Thesis-Defense Ready GPS Simulator**: Drivers can click **"Simulate GPS Move"** (or toggle **Auto-Drive**) on `/driver` to move along the Digos route on a laptop without driving around.

## Tech Stack

- **Runtime**: Node.js v22+ LTS (tested on v26), Express.js
- **Database**: PostgreSQL (`pg`) with automatic `node:sqlite` (WAL mode) fallback
- **Security**: Native `crypto.scrypt` password hashing, HMAC-SHA256 signed `HttpOnly` session cookies, Role-Based Access Control (`passenger`, `driver`, `admin`)
- **Frontend**: Vanilla HTML5, CSS3 (Deep Forest Teal `#0F4C5C`, Warm Amber Gold `#E36414`, Crisp Slate `#F8FAFC` / `#1E293B`), modular ES JavaScript, Leaflet.js + OpenStreetMap + OSRM routing

## Quick Start

```bash
npm install
npm start
```

Open **http://localhost:3000** in your browser.

### Optional Environment Variables

```bash
PORT=3000
DATABASE_URL=postgres://user:pass@host:5432/dbname   # Optional (falls back to data/tuktukgo.sqlite)
SESSION_SECRET=your-long-random-secret               # Optional (auto-persisted locally if omitted)
```

## Seeded Demo Accounts

| Role | Email | Password | Notes |
| :--- | :--- | :--- | :--- |
| **Superadmin** | `super@tuktukgo.local` | `Super123!` | Command center (`/superadmin`) + floating role-preview bar across all 4 portals |
| **Admin (LGU)** | `admin@padyakgo.local` | `Admin123!` | Full LGU portal (`/admin`) |
| **Driver (Verified)** | `driver@padyakgo.local` | `Driver123!` | UM-Digos Market TODA • Body `DG-104` • `MTOP-2026-088` • GCash enabled (`/driver`) |
| **Driver (Pending)** | `pending.driver@padyakgo.local` | `Driver123!` | Digos Public Market TODA • Body `DG-219` (ready for Admin verification demo) |
| **Passenger** | `passenger@padyakgo.local` | `Pass123!` | Student discount (20% automatic) (`/passenger`) |

## Project Structure

```text
├── server.js               # Express API, RBAC, SSE hub & page routes
├── lib/
│   ├── db.js               # Dual PostgreSQL / node:sqlite WAL adapter + 9-table schema & seeds
│   ├── fare.js             # Server-side ordinance & fuel-surcharge fare engine
│   ├── auth.js             # scrypt hashing & HttpOnly signed session cookies
│   └── routing.js          # OSRM road-snapped routing with Haversine fallback
├── public/
│   ├── index.html          # Landing / Login / Register + demo chips
│   ├── passenger.html      # Passenger PWA + Leaflet map + Fare Card + SOS + Safety Vault
│   ├── driver.html         # Driver PWA + Dispatch Queue + GPS Simulator + Earnings
│   ├── admin.html          # 5-tab Digos LGU Admin Web Portal
│   ├── track.html          # Public read-only live trip tracker (/track/:token)
│   ├── css/app.css         # Minimalist 3-color responsive stylesheet
│   ├── js/                 # Modular ES JS (api, ui, offline, map, auth, passenger, driver, admin, track)
│   ├── icons/              # PWA icons
│   ├── manifest.json       # Web App Manifest
│   └── sw.js               # Service Worker
├── scripts/verify.mjs      # End-to-end automated verification suite
└── package.json
```

## Verification

Run the end-to-end verification suite:

```bash
npm test
```
