# VolGO Stays

Homestay & villa booking website for Pondicherry, hosted on **Vercel** with **Supabase Storage** persistence.

## How Vercel Auto-Deploy Works
1. Pushing to `main` triggers Vercel automatically.
2. Vercel runs `npm run build` (`vite build`), which compiles `index.html`, `app.js`, and `styles.css` into `dist/` (including hashed bundles like `dist/assets/index-<hash>.css`).
3. `dist/` is gitignored — never edit or commit files inside `dist/`.
4. All `/api/*` and `/admin*` requests are routed by `vercel.json` to `api/index.js` → `api/app.js`.

## Project Structure
- `index.html`, `app.js`, `calendar.js`, `styles.css` — Public website frontend
- `api/index.js`, `api/app.js` — Vercel serverless backend, Admin Panel HTML, and Supabase Storage sync
- `admin/admin-extra.js` — Admin panel UI helpers
- `lib/booking-rules.js` — Shared pricing, custom dates, promos, and booking validation
- `data/` — Local JSON fallback data (used on `localhost:3000`; Vercel uses Supabase Storage)
- `assets/`, `public/` — Static images and logos
- `server.js` — Local development server (`npm start` → `http://localhost:3000`)
