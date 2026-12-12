<div align="center">

<img src="logo-transparent.png" alt="Ouroboros logo" width="120" />

# Ouroboros App

**The internal team app for Ouroboros Art Hub, Ahmedabad — attendance, tasks, leave and announcements for the whole centre, in one installable web app.**

![Platform](https://img.shields.io/badge/Platform-Installable%20PWA-1C1C1E)
![Frontend](https://img.shields.io/badge/Frontend-HTML%20%C2%B7%20CSS%20%C2%B7%20JavaScript-D4A024)
![Backend](https://img.shields.io/badge/Backend-Supabase%20(PostgreSQL)-3ECF8E?logo=supabase&logoColor=white)
![Hosting](https://img.shields.io/badge/Hosting-Vercel-000000?logo=vercel&logoColor=white)
![Status](https://img.shields.io/badge/Status-Live%20with%20real%20team-brightgreen)

**Live app:** https://ouroboros-team.vercel.app

</div>

---

## Overview

Ouroboros Art Hub is a gallery and theatre space in Ahmedabad. The centre runs on people — four teams, daily shows, vendors, and a lot of small jobs that have to happen on time.

The Ouroboros App replaced scattered phone calls and chat messages with one place where the team can:

- mark attendance from inside the centre,
- receive, do and prove tasks with photos,
- apply for leave,
- read announcements from management,
- and log their own work.

It is built to be simple enough that every team member can use it from day one, and strict enough that management can trust the record.

## Key Features

### Attendance with location
- **Geofenced check-in / check-out** — attendance only works inside a 250 m radius of the centre
- Strong GPS handling: continuous location watch for up to 15 seconds, keeps the most accurate reading, shows live accuracy (± metres), and gives GPS error a fair buffer so nobody standing at the gate is rejected by mistake
- **Clear problem messages** — if location is off, weak or outside the area, the app says exactly what is wrong and what to do
- **Request flow** — outside the area or with location off, a member sends a request with a reason; a manager or admin approves it, and the recorded time is the request time, not the approval time
- Nobody can approve their own request
- Every check-in and check-out **syncs live to a Google Sheet** for management, with a nightly export as backup

### Tasks
- Managers assign tasks with description, checklist, priority and optional due date/time
- Members work only on their own tasks; **after-photo proof** can be required per task
- Photos are compressed on the phone (about 200 KB) before upload, so the app stays fast on weak networks
- Manager approval before a task counts as done
- Search, filters, and a personal **My Work** log where members record work they did on their own

### Leave
- Apply with type, dates and reason
- Manager approval with instant in-app notification

### Announcements
- Manager/admin posts with title, optional message and optional image
- Pin important posts, set an expiry date and time, target one team or everyone
- **Seen-by tracking** for managers — who has read it and who has not
- Push notification to the whole team the moment it is posted

### Notifications
- Web Push notifications for tasks, approvals, leave and announcements
- WhatsApp-style inbox: unread items carry a green dot and bold title; opening one marks only that one as read
- Due-date reminders sent automatically before a task is due

### Roles and privacy
- **Admin** sees and manages all teams; **Manager** sees only their own team; **Member** sees only their own work
- Members cannot see the team roster, other people's attendance or task counts
- Database-level security (Row Level Security) on every table — the rules are enforced by the database, not just hidden in the interface
- Every member can change their own password inside the app

### Built for real phones
- Installable PWA — add to home screen, no Play Store needed
- Compulsory update popup: when a new version ships, every phone updates with one tap, so nobody runs an old version
- Self-hosted fonts, no third-party trackers, fast first load

## How It Works

```mermaid
flowchart LR
    PHONE["Team member's phone<br/>(installed PWA)"] --> APP["Ouroboros App<br/>HTML · CSS · JavaScript"]
    APP --> DB[("Supabase PostgreSQL<br/>attendance · tasks · leave<br/>announcements · notifications")]
    APP --> STORE[("Supabase Storage<br/>task photos · announcement images")]
    DB --> PUSH["Edge Function: send-push<br/>Web Push notifications"]
    DB --> SHEET["Edge Function: sync-sheet<br/>live Google Sheet update"]
    DB --> CRON["Scheduled jobs<br/>due reminders · expiry cleanup"]
```

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, JavaScript (no framework — small, fast, easy to maintain) |
| App type | Progressive Web App (installable, home-screen icon, push notifications) |
| Backend | Supabase — PostgreSQL, Auth, Storage, Edge Functions |
| Security | Row Level Security on all tables, role-based access (Admin / Manager / Member) |
| Hosting | Vercel |
| Reporting | Live Google Sheet sync + nightly export |
| Notifications | Web Push (VAPID) via Edge Function |

## Why No Framework?

The app is one fast page of plain HTML, CSS and JavaScript. There is no build step to break, no dependency tree to update, and a fix can be tested and shipped to every phone in minutes through the compulsory update popup. For a centre tool that must simply work every morning, that reliability matters more than fashion.

## Getting Started (for team members)

1. Open https://ouroboros-team.vercel.app in Chrome (Android) or Safari (iPhone).
2. Add it to your home screen when asked.
3. Sign in with the phone number and password given by your manager.
4. Allow notifications on first login so task and announcement alerts reach you.
5. Change your password from **You → Change password**.

## For Developers

```bash
git clone https://github.com/roh4n-13/ouroboros-team.git
cd ouroboros-team
# Any static server works, for example:
npx serve .
```

- `index.html` — the whole app (interface + logic)
- `sw.js` — service worker: offline shell, update flow, push handling
- `supabase/migrations/` — database changes, applied in order
- `supabase/functions/` — Edge Functions (`send-push`, `sync-sheet`, `due-reminders`, `cleanup-announcements`)

Backend secrets (service keys, VAPID keys, sheet credentials) live only in Supabase and Vercel settings — never in this repository.

## Project Status

Live and in daily use by the Art team at Ouroboros Art Hub since December 2026. Attendance, tasks, leave and announcements run on it every working day.

---

<div align="center">
<sub>Built for Ouroboros Art Hub, Ahmedabad · Gallery · Theatre</sub>
</div>
