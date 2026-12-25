/**
 * server.js
 * 
 * Unified Node.js server that:
 * 1. Serves the public website (Vite built files from /dist)
 * 2. Provides the private /admin panel, protected by password
 * 3. Handles API requests for blocking dates & generates .ics files
 */

import express from 'express';
import serverless from 'serverless-http';
import { getStore } from '@netlify/blobs';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import cors from 'cors';
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import crypto, { randomUUID } from 'crypto';
import * as Rules from '../lib/booking-rules.js';
import * as wp from 'web-push';
import { neon } from '@neondatabase/serverless';
const webpush = wp.default || wp;

const neonSql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
let neonTableReady = false;
async function ensureNeonTable() {
  if (!neonSql || neonTableReady) return;
  await neonSql`CREATE TABLE IF NOT EXISTS app_data (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`;
  neonTableReady = true;
}
async function neonGetJson(filename) {
  if (!neonSql) return null;
  await ensureNeonTable();
  const rows = await neonSql`SELECT value FROM app_data WHERE key = ${filename} LIMIT 1`;
  return rows.length ? rows[0].value : null;
}
async function neonSetJson(filename, data) {
  if (!neonSql) return;
  await ensureNeonTable();
  const json = JSON.stringify(data);
  await neonSql`INSERT INTO app_data (key, value, updated_at) VALUES (${filename}, ${json}::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;
}

if (typeof process.loadEnvFile === 'function' && fs.existsSync(path.join(process.cwd(), '.env'))) {
  try { process.loadEnvFile(path.join(process.cwd(), '.env')); } catch (_) {}
}

// Data Storage File Map (Supabase Storage on Vercel / local data/ on localhost)
const BLOB_FILES = {
  BOOKINGS_FILE: 'direct-bookings.json',
  PENDING_FILE: 'pending-requests.json',
  HISTORY_FILE: 'booking-history.json',
  EXTERNAL_ICAL_FILE: 'external-icals.json',
  HOMESTAYS_FILE: 'homestays.json',
  SETTINGS_FILE: 'site-settings.json',
  PUSH_SUBSCRIPTIONS_FILE: 'push-subscriptions.json'
};

const LOCAL_FILES = {
  BOOKINGS_FILE: path.join(process.cwd(), 'data', 'direct-bookings.json'),
  PENDING_FILE: path.join(process.cwd(), 'data', 'pending-requests.json'),
  HISTORY_FILE: path.join(process.cwd(), 'data', 'booking-history.json'),
  EXTERNAL_ICAL_FILE: path.join(process.cwd(), 'data', 'external-icals.json'),
  HOMESTAYS_FILE: path.join(process.cwd(), 'data', 'homestays.json'),
  SETTINGS_FILE: path.join(process.cwd(), 'data', 'site-settings.json'),
  PUSH_SUBSCRIPTIONS_FILE: path.join(process.cwd(), 'data', 'push-subscriptions.json')
};

// Web Push VAPID Configuration
const VAPID_FILE = path.join(process.cwd(), 'data', 'vapid-keys.json');
let vapidKeys = {
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY
};
if (!vapidKeys.publicKey || !vapidKeys.privateKey) {
  try {
    if (fs.existsSync(VAPID_FILE)) {
      vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf-8'));
    } else {
      vapidKeys = webpush.generateVAPIDKeys();
      fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys, null, 2));
    }
  } catch (e) {
    console.error("VAPID keys initialization error:", e);
  }
}
if (vapidKeys?.publicKey && vapidKeys?.privateKey) {
  try {
    webpush.setVapidDetails(
      'mailto:admin@volgohomestay.com',
      vapidKeys.publicKey,
      vapidKeys.privateKey
    );
  } catch (e) {
    console.error("Error setting VAPID details:", e);
  }
}

const OBJECT_FILES = new Set(['SETTINGS_FILE']); // stored as {...}, not [...]

// In-memory cache for instant 0ms responses on refresh
const memoryCache = new Map();

function isBlobsConfigured() {
  const siteID = (process.env.NETLIFY_BLOBS_SITE_ID || process.env.SITE_ID || '').trim();
  const token = (process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_AUTH_TOKEN || '').trim();
  return Boolean((siteID && token) || (process.env.NETLIFY && process.env.NETLIFY_BLOBS_CONTEXT));
}

function getBlobStore(name = 'data') {
  let siteID = process.env.NETLIFY_BLOBS_SITE_ID || process.env.SITE_ID;
  let token = process.env.NETLIFY_BLOBS_TOKEN || process.env.NETLIFY_AUTH_TOKEN;
  if (siteID) siteID = siteID.trim();
  if (token) token = token.trim();

  if (siteID && token) {
    return getStore({
      name,
      siteID,
      token
    });
  }
  return getStore(name);
}

function readLocalJson(fileKey, fallback) {
  try {
    if (fs.existsSync(LOCAL_FILES[fileKey])) return JSON.parse(fs.readFileSync(LOCAL_FILES[fileKey], 'utf-8'));
  } catch (err) {
    console.error('Local file read failed for', fileKey, err.message);
  }
  return fallback;
}

/**
 * Brings things that ship in code into the live copy, without ever overwriting
 * what the admin panel has saved:
 *   • stays in data/homestays.json that the live copy doesn't have yet are
 *     added (unless an admin deleted that stay);
 *   • fields a stay doesn't have at all yet (e.g. nearbyPlaces, houseRules
 *     added in a new version) are filled in from the repo file.
 * Returns the updated list, or null if nothing changed.
 */
function syncFromRepo(liveStays, deletedIds) {
  const repoStays = readLocalJson('HOMESTAYS_FILE', []);
  const deleted = new Set(deletedIds || []);
  let changed = false;
  const result = liveStays.map(live => {
    const repo = repoStays.find(r => r.id === live.id);
    if (!repo) return live;
    const missing = Object.keys(repo).filter(k => !(k in live));
    if (!missing.length) return live;
    changed = true;
    const filled = { ...live };
    missing.forEach(k => { filled[k] = repo[k]; });
    return filled;
  });
  const known = new Set(liveStays.map(h => h.id));
  repoStays.forEach(h => {
    if (h && h.id && !known.has(h.id) && !deleted.has(h.id)) { result.push(h); changed = true; }
  });
  return changed ? result : null;
}

// Production-only Supabase Storage persistence (used on Vercel where local disk is ephemeral)
const IS_VERCEL_PROD = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://fxzaxavtwvnkrsyacpyg.supabase.co').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_KEY || '';
const SUPABASE_BUCKET = 'volgo-data';
let supabaseBucketReady = false;

function useSupabaseProd() {
  return IS_VERCEL_PROD && Boolean(SUPABASE_URL && SUPABASE_KEY);
}

async function ensureSupabaseBucket() {
  if (supabaseBucketReady) return;
  try {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/bucket/${SUPABASE_BUCKET}`, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }
    });
    if (res.status === 404 || !res.ok) {
      await fetch(`${SUPABASE_URL}/storage/v1/bucket`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id: SUPABASE_BUCKET, name: SUPABASE_BUCKET, public: false })
      });
    }
    supabaseBucketReady = true;
  } catch (e) {
    console.warn('Supabase bucket check error:', e.message);
  }
}

async function supabaseGetJson(filename) {
  await ensureSupabaseBucket();
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${filename}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }
  });
  if (!res.ok) return null;
  return await res.json();
}

async function supabaseSetJson(filename, data) {
  await ensureSupabaseBucket();
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${filename}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'x-upsert': 'true'
    },
    body: JSON.stringify(data)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error(`Supabase upload failed for ${filename}:`, res.status, errText);
  }
}

async function getBlob(fileKey) {
  if (!useSupabaseProd() && memoryCache.has(fileKey)) {
    const cached = memoryCache.get(fileKey);
    if (fileKey === 'HOMESTAYS_FILE' && neonSql && Array.isArray(cached)) {
      try {
        const customMap = await neonGetJson('custom-pricing.json');
        if (customMap && typeof customMap === 'object') {
          return cached.map(s => customMap[s.id] ? { ...s, pricing: { ...(s.pricing || {}), roomCustomDates: customMap[s.id] } } : s);
        }
      } catch (_) {}
    }
    return cached;
  }

  // Production on Vercel: read from Supabase Storage so all serverless instances share live data
  if (useSupabaseProd()) {
    try {
      let data = await supabaseGetJson(BLOB_FILES[fileKey]);
      if (fileKey === 'BOOKINGS_FILE' && neonSql) {
        const neonBookings = await neonGetJson('direct-bookings.json').catch(() => null);
        if (Array.isArray(neonBookings) && neonBookings.length > 0) {
          data = neonBookings;
        }
      }
      if (data === null || ((fileKey === 'EXTERNAL_ICAL_FILE' || fileKey === 'BOOKINGS_FILE') && Array.isArray(data) && data.length === 0)) {
        const neonKey = fileKey === 'EXTERNAL_ICAL_FILE' ? 'external-icals.json' : (fileKey === 'BOOKINGS_FILE' ? 'direct-bookings.json' : null);
        const neonBackup = (neonKey && neonSql) ? await neonGetJson(neonKey).catch(() => null) : null;
        if (Array.isArray(neonBackup) && neonBackup.length > 0) {
          data = neonBackup;
          await supabaseSetJson(BLOB_FILES[fileKey], data);
        } else if (data === null) {
          data = readLocalJson(fileKey, OBJECT_FILES.has(fileKey) ? {} : []);
          await supabaseSetJson(BLOB_FILES[fileKey], data);
        }
      }
      if (fileKey === 'HOMESTAYS_FILE') {
        const settings = (await supabaseGetJson(BLOB_FILES.SETTINGS_FILE)) || {};
        const withNew = syncFromRepo(data, settings.deletedStayIds);
        if (withNew) {
          data = withNew;
          await supabaseSetJson(BLOB_FILES[fileKey], data);
        }
        // Ensure volgo-le-milan has the full PDF details synced from data/homestays.json
        const repoLeMilan = readLocalJson('HOMESTAYS_FILE', []).find(h => h && h.id === 'volgo-le-milan');
        if (repoLeMilan && Array.isArray(data)) {
          const idx = data.findIndex(h => h && h.id === 'volgo-le-milan');
          if (idx === -1) {
            data.push(repoLeMilan);
            await supabaseSetJson(BLOB_FILES[fileKey], data);
          } else if (!data[idx].propertySize || !data[idx].areaName || data[idx].bookingMode !== 'rooms' || data[idx].roomBooking?.wholeVilla !== false || (data[idx].thumbnail && (data[idx].thumbnail.includes('qno30b90y9bqawryabe8') || data[idx].thumbnail.includes('le_milan_cover.jpg'))) || Array.isArray(data[idx].coordinates) || !Array.isArray(data[idx].rooms) || data[idx].rooms.length !== 3 || !data[idx].rooms?.[0]?.price?.weekday || !data[idx].pricing?.weekday || !data[idx].roomBooking?.enabled || !data[idx].nearbyPlaces?.[0]?.lat || !data[idx].amenityCategories?.[0]?.items?.[0]?.icon || !Array.isArray(data[idx].amenityCategories) || !data[idx].amenityCategories.length || !Array.isArray(data[idx].imageCategories) || !data[idx].imageCategories.length || !Array.isArray(data[idx].roomTypes) || data[idx].roomTypes.length < 5) {
            data[idx] = {
              ...repoLeMilan,
              images: (Array.isArray(data[idx].images) && data[idx].images.length) ? data[idx].images : repoLeMilan.images,
              imageCategories: (Array.isArray(data[idx].imageCategories) && data[idx].imageCategories.length) ? data[idx].imageCategories : repoLeMilan.imageCategories,
              bookedDates: Array.isArray(data[idx].bookedDates) ? data[idx].bookedDates : []
            };
            await supabaseSetJson(BLOB_FILES[fileKey], data);
          }
        }
      }
      if (fileKey === 'SETTINGS_FILE') {
        data = { ...readLocalJson('SETTINGS_FILE', {}), ...(data || {}) };
      }
      memoryCache.set(fileKey, data);
      return data;
    } catch (e) {
      console.error('Supabase getBlob error for', fileKey, e.message);
    }
  }

  // Fast path: if Netlify Blobs is not configured (e.g. local dev, custom server),
  // read local JSON directly without hanging or logging unconfigured errors.
  if (!isBlobsConfigured()) {
    let data = readLocalJson(fileKey, OBJECT_FILES.has(fileKey) ? {} : []);
    if (fileKey === 'HOMESTAYS_FILE') {
      const settings = readLocalJson('SETTINGS_FILE', {});
      const withNew = syncFromRepo(data, settings.deletedStayIds);
      if (withNew) data = withNew;
    }
    if (fileKey === 'SETTINGS_FILE') {
      data = { ...readLocalJson('SETTINGS_FILE', {}), ...(data || {}) };
    }
    memoryCache.set(fileKey, data);
    return data;
  }

  try {
    const store = getBlobStore();
    let data = await store.get(BLOB_FILES[fileKey], { type: 'json' });

    if (fileKey === 'HOMESTAYS_FILE') {
      if (!data) {
        // First run: seed the live copy from the repo file.
        data = readLocalJson('HOMESTAYS_FILE', []);
        await store.setJSON(BLOB_FILES[fileKey], data);
      } else {
        const settings = (await store.get(BLOB_FILES.SETTINGS_FILE, { type: 'json' })) || {};
        const withNew = syncFromRepo(data, settings.deletedStayIds);
        if (withNew) {
          console.log('Adding new stays / new fields from data/homestays.json to the live copy');
          data = withNew;
          await store.setJSON(BLOB_FILES[fileKey], data);
        }
        // Ensure volgo-le-milan has the full PDF details synced from data/homestays.json
        const repoLeMilan = readLocalJson('HOMESTAYS_FILE', []).find(h => h && h.id === 'volgo-le-milan');
        if (repoLeMilan && Array.isArray(data)) {
          const idx = data.findIndex(h => h && h.id === 'volgo-le-milan');
          if (idx === -1) {
            data.push(repoLeMilan);
            await store.setJSON(BLOB_FILES[fileKey], data);
          } else if (!data[idx].propertySize || !data[idx].areaName || data[idx].bookingMode !== 'rooms' || data[idx].roomBooking?.wholeVilla !== false || (data[idx].thumbnail && (data[idx].thumbnail.includes('qno30b90y9bqawryabe8') || data[idx].thumbnail.includes('le_milan_cover.jpg'))) || Array.isArray(data[idx].coordinates) || !Array.isArray(data[idx].rooms) || data[idx].rooms.length !== 3 || !data[idx].rooms?.[0]?.price?.weekday || !data[idx].pricing?.weekday || !data[idx].roomBooking?.enabled || !data[idx].nearbyPlaces?.[0]?.lat || !data[idx].amenityCategories?.[0]?.items?.[0]?.icon || !Array.isArray(data[idx].amenityCategories) || !data[idx].amenityCategories.length || !Array.isArray(data[idx].imageCategories) || !data[idx].imageCategories.length || !Array.isArray(data[idx].roomTypes) || data[idx].roomTypes.length < 5) {
            data[idx] = {
              ...repoLeMilan,
              images: (Array.isArray(data[idx].images) && data[idx].images.length) ? data[idx].images : repoLeMilan.images,
              imageCategories: (Array.isArray(data[idx].imageCategories) && data[idx].imageCategories.length) ? data[idx].imageCategories : repoLeMilan.imageCategories,
              bookedDates: Array.isArray(data[idx].bookedDates) ? data[idx].bookedDates : []
            };
            await store.setJSON(BLOB_FILES[fileKey], data);
          }
        }
      }
    }

    if (fileKey === 'SETTINGS_FILE') {
      data = { ...readLocalJson('SETTINGS_FILE', {}), ...(data || {}) };
    } else {
      data = data || [];
    }
    memoryCache.set(fileKey, data);
    return data;
  } catch(e) { 
    console.error("Blob Fetch Error for", fileKey, e.message); 
    const fallback = readLocalJson(fileKey, OBJECT_FILES.has(fileKey) ? {} : []);
    memoryCache.set(fileKey, fallback);
    return fallback;
  }
}

async function setBlob(fileKey, data) {
  // Always update in-memory cache immediately for 0ms reads
  memoryCache.set(fileKey, data);

  if (neonSql && fileKey === 'EXTERNAL_ICAL_FILE' && Array.isArray(data) && data.length > 0) {
    try {
      await neonSetJson('external-icals.json', data);
    } catch (err) {
      console.error('Neon external-icals.json save failed:', err.message);
    }
  }
  if (neonSql && fileKey === 'BOOKINGS_FILE' && Array.isArray(data)) {
    try {
      await neonSetJson('direct-bookings.json', data);
    } catch (err) {
      console.error('Neon direct-bookings.json save failed:', err.message);
    }
  }
  if (neonSql && fileKey === 'HOMESTAYS_FILE' && Array.isArray(data)) {
    try {
      const customMap = {};
      data.forEach(s => { if (s?.id && s?.pricing?.roomCustomDates) customMap[s.id] = s.pricing.roomCustomDates; });
      await neonSetJson('custom-pricing.json', customMap);
      await neonSetJson('homestays.json', data);
    } catch (err) {
      console.error('Neon custom-pricing.json save failed:', err.message);
    }
  }

  // Always update local files so development server and builds stay synchronized (skip on read-only serverless FS)
  if (!process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
    try {
      if (LOCAL_FILES[fileKey]) {
        const dir = path.dirname(LOCAL_FILES[fileKey]);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(LOCAL_FILES[fileKey], JSON.stringify(data, null, 2));

        if (fileKey === 'HOMESTAYS_FILE') {
          const publicPath = path.join(process.cwd(), 'public', 'data', 'homestays.json');
          const distPath = path.join(process.cwd(), 'dist', 'data', 'homestays.json');
          try {
            if (fs.existsSync(path.dirname(publicPath))) fs.writeFileSync(publicPath, JSON.stringify(data, null, 2));
            if (fs.existsSync(path.dirname(distPath))) fs.writeFileSync(distPath, JSON.stringify(data, null, 2));
          } catch (_) {}
        }
      }
    } catch (err) {
      if (err.code !== 'EROFS') {
        console.error("Local file sync failed:", err.message);
      }
    }
  }

  if (useSupabaseProd()) {
    try {
      await supabaseSetJson(BLOB_FILES[fileKey], data);
    } catch (e) {
      console.error('Supabase setBlob error for', fileKey, e.message);
    }
  }

  if (isBlobsConfigured()) {
    try {
      const store = getBlobStore();
      await store.setJSON(BLOB_FILES[fileKey], data);
    } catch(e) {
      console.error("Blob Write Error for", fileKey, e.message);
    }
  }
}


const ROOT_DIR = process.cwd();
const BOOKINGS_FILE = path.join(ROOT_DIR, 'data', 'direct-bookings.json');
const HOMESTAYS_FILE = path.join(ROOT_DIR, 'data', 'homestays.json');
const PENDING_FILE = path.join(ROOT_DIR, 'data', 'pending-requests.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PORT = process.env.PORT || 3000;

const app = express();
app.set('trust proxy', 1); // Enable for Netlify API Gateway
app.use(cookieParser());
// Admin edits (a whole stay with its gallery) need more room than public forms.
const smallJson = express.json({ limit: '10kb' });
const adminJson = express.json({ limit: '300kb' });
app.use((req, res, next) => (req.path.startsWith('/api/admin/') ? adminJson : smallJson)(req, res, next));
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false
}));

// CORS Configuration
const allowedOrigins = [
  'https://www.volgo-stays.com',
  'https://volgo-stays.com',
  'https://homestay-silk.vercel.app'
];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) {
      callback(null, true);
      return;
    }
    const trimmed = origin.trim();
    // Allow localhost
    if (trimmed.startsWith('http://localhost:') || trimmed.startsWith('http://127.0.0.1:')) {
      callback(null, true);
      return;
    }
    // Allow custom domains, subdomains, and Vercel preview/production domains
    const host = trimmed.replace(/^https?:\/\//, '');
    if (host.endsWith('volgo-stays.com') || host.endsWith('volgohomestay.in') || host.endsWith('.vercel.app')) {
      callback(null, true);
      return;
    }
    // Fallback to configured SITE_URL
    if (process.env.SITE_URL) {
      const configuredHost = process.env.SITE_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
      if (host === configuredHost || host.endsWith('.' + configuredHost)) {
        callback(null, true);
        return;
      }
    }
    // Fallback to allowed list
    if (allowedOrigins.indexOf(trimmed) !== -1) {
      callback(null, true);
    } else {
      callback(new Error('Blocked by CORS policy'));
    }
  },
  credentials: true
}));

const JWT_SECRET = process.env.JWT_SECRET || 'volgo-super-secret-key-change-this-in-production';

// Zod Input Validation Schemas
const bookingRequestSchema = z.object({
  homestayId: z.string().min(1),
  homestayName: z.string().min(1),
  checkIn: z.string().min(1),
  checkOut: z.string().min(1),
  adults: z.number().int().min(1),
  children: z.number().int().min(0),
  guestName: z.string().min(2).max(100),
  guestPhone: z.string().regex(/^\+?[0-9]{10,15}$/),
  promoCode: z.string().optional().nullable(),
  note: z.string().optional().nullable(),
  checkInMs: z.number().int().positive(),
  checkOutMs: z.number().int().positive(),
  checkInDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  checkOutDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  totalAmount: z.number().nonnegative(),
  breakfast: z.boolean().optional().nullable(),
  // 'whole' (default) or the ids of the rooms being booked
  units: z.union([z.literal('whole'), z.array(z.string().max(40)).max(10)]).optional().nullable()
});

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const priceSchema = z.object({ weekday: z.number().nonnegative(), weekend: z.number().nonnegative().optional().nullable() });

const pricingSchema = z.object({
  weekday: z.number().nonnegative(),
  weekend: z.number().nonnegative(),
  minWeekday: z.number().nonnegative().optional().nullable(),
  roomCustomDates: z.record(z.string(), z.record(z.string(), z.number().nonnegative())).optional(),
  minWeekend: z.number().nonnegative().optional().nullable(),
  minWeekly: z.number().nonnegative().optional().nullable(),
  dateOverrides: z.record(z.string(), z.number().nonnegative()).optional().nullable(),
  promos: z.array(z.object({
    code: z.string().min(1),
    discount: z.number().min(1).max(100),
    from: dateStr,
    to: dateStr
  })).optional().nullable(),
  // Room-by-room stays (the villa)
  roomPrices: z.record(z.string(), priceSchema).optional().nullable(),
  allowRoomsOnWeekends: z.boolean().optional().nullable(),
  // Price periods, e.g. "Year-end" 10 Dec – 6 Jan. `to` is the last night.
  seasons: z.array(z.object({
    id: z.string().max(40).optional(),
    name: z.string().min(1).max(40),
    from: dateStr,
    to: dateStr,
    pricing: priceSchema,
    roomPrices: z.record(z.string(), priceSchema).optional().nullable()
  })).max(20).optional().nullable()
});

const blockedPeriodSchema = z.object({
  from: dateStr,
  to: dateStr,
  note: z.string().max(200).optional().nullable(),
  units: z.union([z.literal('whole'), z.array(z.string().max(40)).max(10)]).optional().nullable()
});

// Everything about a stay that the admin panel can edit (prices have their own endpoint).
const imagePath = z.string().max(300).regex(/^(\/api\/images\/[\w.-]+|\/?assets\/[\w./-]+|\/uploads\/[\w.-]+|https:\/\/[^\s"'<>()]+)$/, 'Invalid image address');
const shortText = (max) => z.string().max(max).optional().default('');
const textList = z.array(z.string().max(300)).max(30).optional().default([]);
const staySchema = z.object({
  name: z.string().trim().min(2).max(80),
  published: z.boolean().optional().default(true),
  tagline: shortText(160),
  city: shortText(60),
  areaName: shortText(60),
  area: shortText(40),
  description: shortText(4000),
  capacity: z.number().int().min(1).max(40),
  bedrooms: z.number().int().min(0).max(20),
  bathrooms: z.number().min(0).max(20),
  location: shortText(200),
  coordinates: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  phone: shortText(30),
  whatsapp: shortText(30),
  email: shortText(100),
  thumbnail: z.union([imagePath, z.literal('')]).optional().default(''),
  imageCategories: z.array(z.object({
    category: z.string().trim().min(1).max(60),
    images: z.array(imagePath).max(40)
  })).max(20).optional().default([]),
  amenityCategories: z.array(z.object({
    category: z.string().trim().min(1).max(60),
    items: z.array(z.object({ name: z.string().trim().min(1).max(60), icon: z.string().regex(/^[a-z0-9_]{1,40}$/) })).max(40)
  })).max(20).optional().default([]),
  nearbyPlaces: z.array(z.object({
    name: z.string().trim().min(1).max(80),
    type: z.enum(['beach', 'landmark', 'food', 'other']).default('beach'),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    walkMinutes: z.number().int().min(1).max(240).optional().nullable()
  })).max(20).optional().default([]),
  layoutDetails: textList,
  guestInstructions: textList,
  houseRules: textList,
  hostName: shortText(60),
  hostBio: shortText(1000),
  bookingMode: z.enum(['whole', 'rooms']).optional().default('whole'),
  wholeLabel: shortText(40),
  rooms: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/),
    name: z.string().trim().min(1).max(80),
    description: shortText(400),
    capacity: z.number().int().min(1).max(20)
  })).max(10).optional().default([])
});

const settingsSchema = z.object({
  contact: z.object({ phone: shortText(30), whatsapp: shortText(30), email: shortText(100) }).optional(),
  backgroundImages: z.array(imagePath).max(10).optional().default([])
});

function zodMessage(parsed) {
  return parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).slice(0, 5).join('; ');
}

function slugify(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'stay';
}

function isAdminRequest(req) {
  try { return Boolean(req.cookies?.volgo_session && jwt.verify(req.cookies.volgo_session, JWT_SECRET)); }
  catch (_) { return false; }
}

/** Booked periods for a stay: confirmed blocks plus live pending holds. */
async function getAllPeriods(propertyId) {
  const data = await getBlob('BOOKINGS_FILE');
  const record = data.find(b => b.propertyId === propertyId);
  const periods = record ? [...record.blockedPeriods] : [];
  const pending = await getBlob('PENDING_FILE');
  pending
    .filter(p => p.homestayId === propertyId && (!p.expiresAt || p.expiresAt > Date.now()))
    .forEach(hold => {
      const from = hold.checkInDate || hold.checkIn;
      const to = hold.checkOutDate || hold.checkOut;
      if (Rules.isDateStr(from) && Rules.isDateStr(to)) {
        periods.push({ from, to, units: hold.units || 'whole', note: 'Pending (Auto-Hold)', pending: true, requestId: hold.id });
      }
    });
  return periods;
}

function todayInIndia() {
  return new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
}

// Audit Logging Helper
async function logAdminAction(username, ip, action, details) {
  try {
    const history = await getBlob('HISTORY_FILE');
    history.push({
      id: 'LOG-' + randomUUID(),
      timestamp: new Date().toISOString(),
      username,
      ip,
      action,
      details
    });
    await setBlob('HISTORY_FILE', history);
  } catch (err) {
    console.error("Audit log write failed:", err.message);
  }
}

// Session JWT Verification Middleware
function authMiddleware(req, res, next) {
  const token = req.cookies.volgo_session;
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: No session token found.' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.adminUser = decoded.username;
    req.adminRole = decoded.role || 'superadmin';
    req.adminPermissions = Array.isArray(decoded.permissions)
      ? decoded.permissions
      : ['requests', 'blocks', 'audit', 'settings', 'admins'];
    req.adminStays = Array.isArray(decoded.stays) ? decoded.stays : ['*'];
    next();
  } catch (err) {
    res.clearCookie('volgo_session');
    return res.status(401).json({ error: 'Unauthorized: Session expired or invalid.' });
  }
}

function hasAdminPerm(perms, perm) {
  if (!perm) return true;
  if (perm === 'stays' || perm === 'details') return perms.includes('stays') || perms.includes('details');
  return perms.includes(perm);
}

function checkAdminAccess(req, res, perm, propertyId) {
  if (req.adminRole === 'superadmin') return true;
  const perms = Array.isArray(req.adminPermissions) ? req.adminPermissions : [];
  if (perm && !hasAdminPerm(perms, perm)) {
    res.status(403).json({ error: 'Forbidden: missing permission ' + perm });
    return false;
  }
  const stays = Array.isArray(req.adminStays) ? req.adminStays : [];
  if (propertyId && stays.length > 0 && !stays.includes('*') && !stays.includes(propertyId)) {
    res.status(403).json({ error: 'Forbidden: stay not assigned' });
    return false;
  }
  return true;
}


// #9: Public rate limiter applied to all routes before auth
const publicRateLimit = {};
setInterval(() => {
  const now = Date.now();
  for (const ip in publicRateLimit) {
    if (now - publicRateLimit[ip].time > 600000) delete publicRateLimit[ip];
  }
}, 60000);

function applyRateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress;
  if (!publicRateLimit[ip]) publicRateLimit[ip] = { count: 0, time: Date.now() };
  if (Date.now() - publicRateLimit[ip].time > 600000) { publicRateLimit[ip].count = 0; publicRateLimit[ip].time = Date.now(); }
  if (publicRateLimit[ip].count >= 60) return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  publicRateLimit[ip].count++;
  next();
}
// #3: HTML sanitizer for user-submitted fields
function sanitizeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

// GET /api/homestays
app.get('/api/homestays', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Expires', '-1');
  res.setHeader('Pragma', 'no-cache');
  try {
    const data = await getBlob('HOMESTAYS_FILE');
    // Stays switched off in the admin panel (e.g. still waiting for photos) are hidden.
    res.json(data.filter(h => h.published !== false));
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve homestays data.' });
  }
});

// GET /api/admin/me – current logged-in admin role, visible permissions & assigned stays
app.get('/api/admin/me', authMiddleware, (req, res) => {
  res.json({
    username: req.adminUser,
    role: req.adminRole || 'superadmin',
    permissions: req.adminPermissions || ['requests', 'blocks', 'audit', 'settings', 'admins'],
    stays: req.adminStays || ['*']
  });
});

// Super Admin: list, create, and delete sub-admins with section visibility permissions
app.get('/api/admin/admins', authMiddleware, async (req, res) => {
  if (req.adminRole !== 'superadmin') {
    return res.status(403).json({ error: 'Forbidden: Super Admin access required.' });
  }
  try {
    const settings = await getBlob('SETTINGS_FILE');
    const admins = Array.isArray(settings?.admins) ? settings.admins : [];
    res.json(
      admins.map((a) => ({
        id: a.id,
        username: a.username,
        permissions: Array.isArray(a.permissions) ? a.permissions : [],
        stays: Array.isArray(a.stays) ? a.stays : ['*'],
        createdAt: a.createdAt || null
      }))
    );
  } catch (err) {
    res.status(500).json({ error: 'Failed to load admins.' });
  }
});

app.post('/api/admin/admins', authMiddleware, async (req, res) => {
  if (req.adminRole !== 'superadmin') {
    return res.status(403).json({ error: 'Forbidden: Super Admin access required.' });
  }
  try {
    const { username, password, permissions, stays } = req.body || {};
    const cleanUser = typeof username === 'string' ? username.trim() : '';
    const cleanPass = typeof password === 'string' ? password.trim() : '';
    if (!cleanUser || !cleanPass) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }
    const allowedTabs = ['overview', 'requests', 'details', 'pricing', 'blocks', 'sync', 'settings', 'audit'];
    const cleanPerms = Array.isArray(permissions)
      ? permissions.filter((p) => allowedTabs.includes(p))
      : ['requests'];
    const cleanStays = Array.isArray(stays) && stays.length > 0 ? stays : ['*'];

    const settings = (await getBlob('SETTINGS_FILE')) || {};
    const admins = Array.isArray(settings.admins) ? settings.admins : [];
    if (admins.some((a) => String(a.username).toLowerCase() === cleanUser.toLowerCase())) {
      return res.status(409).json({ error: 'An admin with this username already exists.' });
    }

    const newAdmin = {
      id: 'adm_' + Date.now(),
      username: cleanUser,
      passwordHash: crypto.createHash('sha256').update(cleanPass).digest('hex'),
      permissions: cleanPerms.length ? cleanPerms : ['requests'],
      stays: cleanStays,
      createdAt: new Date().toISOString()
    };
    settings.admins = [...admins, newAdmin];
    await setBlob('SETTINGS_FILE', settings);
    res.json({
      success: true,
      admin: {
        id: newAdmin.id,
        username: newAdmin.username,
        permissions: newAdmin.permissions,
        stays: newAdmin.stays,
        createdAt: newAdmin.createdAt
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create admin.' });
  }
});

app.put('/api/admin/admins/:id', authMiddleware, async (req, res) => {
  if (req.adminRole !== 'superadmin') {
    return res.status(403).json({ error: 'Forbidden: Super Admin access required.' });
  }
  try {
    const { password, permissions, stays } = req.body || {};
    const settings = (await getBlob('SETTINGS_FILE')) || {};
    const admins = Array.isArray(settings.admins) ? settings.admins : [];
    const idx = admins.findIndex((a) => a.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Admin not found.' });
    }
    const allowedTabs = ['overview', 'requests', 'details', 'pricing', 'blocks', 'sync', 'settings', 'audit'];
    if (Array.isArray(permissions)) {
      const cleanPerms = permissions.filter((p) => allowedTabs.includes(p));
      admins[idx].permissions = cleanPerms.length ? cleanPerms : ['requests'];
    }
    if (Array.isArray(stays) && stays.length > 0) {
      admins[idx].stays = stays;
    }
    if (typeof password === 'string' && password.trim()) {
      admins[idx].passwordHash = crypto.createHash('sha256').update(password.trim()).digest('hex');
    }
    settings.admins = admins;
    await setBlob('SETTINGS_FILE', settings);
    res.json({
      success: true,
      admin: {
        id: admins[idx].id,
        username: admins[idx].username,
        permissions: admins[idx].permissions,
        stays: admins[idx].stays
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update admin.' });
  }
});

app.delete('/api/admin/admins/:id', authMiddleware, async (req, res) => {
  if (req.adminRole !== 'superadmin') {
    return res.status(403).json({ error: 'Forbidden: Super Admin access required.' });
  }
  try {
    const settings = (await getBlob('SETTINGS_FILE')) || {};
    const admins = Array.isArray(settings.admins) ? settings.admins : [];
    settings.admins = admins.filter((a) => a.id !== req.params.id);
    await setBlob('SETTINGS_FILE', settings);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete admin.' });
  }
});

// GET /api/site-settings – public contact details and background images.
app.get('/api/site-settings', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const settings = await getBlob('SETTINGS_FILE');
    res.json({
      contact: settings.contact || {},
      backgroundImages: Array.isArray(settings.backgroundImages) ? settings.backgroundImages : []
    });
  } catch (err) {
    res.json({ contact: {}, backgroundImages: [] });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  PUSH NOTIFICATIONS SERVICE (Browser Web Push)
// ─────────────────────────────────────────────────────────────────────────────

// Send real-time push notification to registered browsers
async function sendBookingPushNotifications(payload) {
  try {
    const subscribers = (await getBlob('PUSH_SUBSCRIPTIONS_FILE')) || [];
    if (!subscribers || !subscribers.length) {
      console.log("[Push Notification] No browsers registered yet.");
      return;
    }

    const title = `🎉 New Booking: ${payload.homestayName || 'Homestay'}`;
    const amountFormatted = payload.totalAmount ? `₹${Number(payload.totalAmount).toLocaleString('en-IN')}` : '';
    const body = `${payload.guestName || 'Guest'} (${payload.guestPhone || ''}) booked ${payload.unitsLabel || 'Stay'} for ${amountFormatted} (${payload.checkIn} to ${payload.checkOut})`;

    // 2. Dispatch to Web Push Subscriptions (Browser Admin)
    const validSubscribers = [];
    let pruned = false;

    for (const sub of subscribers) {
      if (sub.type === 'web' && sub.subscription) {
        try {
          await webpush.sendNotification(
            sub.subscription,
            JSON.stringify({
              title,
              body,
              icon: '/assets/logo/volg-logo-main.webp',
              badge: '/assets/logo/volg-logo-main.webp',
              url: '/admin',
              id: payload.id
            })
          );
          validSubscribers.push(sub);
        } catch (err) {
          console.warn("[Web Push] Delivery note:", err.statusCode || err.message);
          // 404 or 410 means subscription is expired or unsubscribed
          if (err.statusCode === 404 || err.statusCode === 410) {
            pruned = true;
          } else {
            validSubscribers.push(sub);
          }
        }
      } else {
        validSubscribers.push(sub);
      }
    }

    if (pruned) {
      await setBlob('PUSH_SUBSCRIPTIONS_FILE', validSubscribers);
    }
  } catch (err) {
    console.error("[Push Notification] Overall dispatch error:", err);
  }
}

// Serve Service Worker for Browser Web Push
app.get('/sw.js', (req, res) => {
  const swPath = path.join(process.cwd(), 'public', 'sw.js');
  if (fs.existsSync(swPath)) {
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.sendFile(swPath);
  }
  res.status(404).send('Service worker not found');
});

// Provide public VAPID key to browser
app.get('/api/admin/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: vapidKeys?.publicKey || '' });
});

// Register Mobile Expo Push Token or Web Push Subscription
app.post('/api/admin/push/register', authMiddleware, async (req, res) => {
  try {
    const { type, token, subscription, deviceName, platform } = req.body || {};
    if (!type || (!token && !subscription)) {
      return res.status(400).json({ error: 'Invalid push payload' });
    }

    const list = (await getBlob('PUSH_SUBSCRIPTIONS_FILE')) || [];
    let updated = false;

    for (const item of list) {
      if (type === 'expo' && item.type === 'expo' && item.token === token) {
        item.updatedAt = new Date().toISOString();
        if (deviceName) item.deviceName = deviceName;
        if (platform) item.platform = platform;
        updated = true;
        break;
      }
      if (type === 'web' && item.type === 'web' && item.subscription?.endpoint === subscription?.endpoint) {
        item.updatedAt = new Date().toISOString();
        item.subscription = subscription;
        updated = true;
        break;
      }
    }

    if (!updated) {
      list.push({
        id: randomUUID(),
        type,
        token: token || null,
        subscription: subscription || null,
        deviceName: deviceName || null,
        platform: platform || null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    }

    await setBlob('PUSH_SUBSCRIPTIONS_FILE', list);
    console.log(`[Push Notification] Registered ${type} subscriber (${list.length} total)`);
    res.json({ success: true, count: list.length });
  } catch (err) {
    console.error("[Push Notification] Registration error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Test trigger for push notification (rings both mobile app and browser)
app.post('/api/admin/push/test', authMiddleware, async (req, res) => {
  try {
    await sendBookingPushNotifications({
      id: 'TEST-' + Date.now(),
      homestayName: 'VolGO Heritage Villa (Test)',
      guestName: 'Admin Alert Test',
      guestPhone: '+91 98765 43210',
      unitsLabel: 'Whole Homestay',
      totalAmount: 12500,
      checkIn: 'Today',
      checkOut: 'Tomorrow'
    });
    res.json({ success: true, message: 'Push notifications dispatched to mobile app and browser.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/request-booking', applyRateLimit, async (req, res) => {
  try {
    const parsed = bookingRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid input formatting: ' + parsed.error.issues.map(i => i.message).join(', ') });
    }
    const payload = parsed.data;

    const stays = await getBlob('HOMESTAYS_FILE');
    const stay = stays.find(h => h.id === payload.homestayId && h.published !== false);
    if (!stay) return res.status(404).json({ error: 'This stay is not available for booking.' });

    // Check availability with the same rules the website uses (whole villa vs
    // rooms, Friday/Saturday rule). Dates are the YYYY-MM-DD fields; checkIn /
    // checkOut are display text for emails.
    const selection = Rules.normalizeSelection(stay, Rules.unitsToSelection(payload.units));
    const periods = await getAllPeriods(stay.id);
    const problem = Rules.validateBooking(stay, periods, selection, payload.checkInDate, payload.checkOutDate);
    if (problem) return res.status(409).json({ error: problem });

    const guests = payload.adults + payload.children;
    if (guests > Rules.capacityFor(stay, selection)) {
      return res.status(400).json({ error: 'Too many guests for the rooms selected.' });
    }

    // The server works out the price; the browser's figure is not trusted.
    const priced = Rules.quote(stay, selection, payload.checkInDate, payload.checkOutDate, payload.promoCode);
    let calculatedTotal = priced.total;
    if (payload.breakfast) {
      const nights = Rules.eachNight(payload.checkInDate, payload.checkOutDate).length;
      calculatedTotal += (payload.adults + payload.children) * 200 * nights;
    }
    payload.totalAmount = calculatedTotal;
    payload.units = Rules.selectionToUnits(selection);
    payload.unitsLabel = Rules.selectionLabel(stay, selection);
    payload.homestayName = stay.name;
    // Work out times from the dates (2 PM check-in, 10 AM check-out, India time)
    // instead of trusting the browser's clock.
    payload.checkInMs = Date.parse(payload.checkInDate + 'T14:00:00+05:30');
    payload.checkOutMs = Date.parse(payload.checkOutDate + 'T10:00:00+05:30');
    if (payload.checkOutMs <= Date.now()) return res.status(400).json({ error: 'Please choose dates in the future.' });

    const pending = (await getBlob('PENDING_FILE'));
    
    payload.id = 'VH-' + randomUUID(); // #5: Cryptographically random, unguessable booking ID
    payload.timestamp = new Date().toISOString();
    
    // Set expiration: 6 hours from now OR check-in time (whichever is earlier)
    const sixHoursFromNow = Date.now() + (6 * 60 * 60 * 1000);
    payload.expiresAt = Math.min(sixHoursFromNow, payload.checkInMs);
    
    pending.push(payload);
    await setBlob('PENDING_FILE', pending);

    // Instant Real-Time Push Notification to Mobile Admin App & Browsers
    sendBookingPushNotifications(payload).catch(err => {
      console.error("[Push Notification] Failed to dispatch booking alert:", err);
    });

    // Fire and forget email notification
    if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      const transporter = nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 587,
        secure: false, // STARTTLS is faster and less prone to timeouts in serverless
        auth: {
          user: process.env.EMAIL_USER,
          pass: process.env.EMAIL_PASS
        }
      });

      const siteUrl = process.env.SITE_URL || 'http://localhost:3000'; // #13: Use SITE_URL in production
      const mailOptions = {
        from: '"VolGO Booking Alert" <' + process.env.EMAIL_USER + '>',
        to: process.env.EMAIL_RECEIVER || process.env.EMAIL_USER,
        subject: "\uD83C\uDF89 New Booking Request - " + sanitizeHtml(payload.homestayName),
        html: "<h2>New Booking Request Received!</h2>" +
              "<p><strong>Property:</strong> " + sanitizeHtml(payload.homestayName) + "</p>" +
              "<p><strong>Booking:</strong> " + sanitizeHtml(payload.unitsLabel) + " &mdash; &#8377;" + Number(payload.totalAmount).toLocaleString('en-IN') + "</p>" +
              "<p><strong>Guest Name:</strong> " + sanitizeHtml(payload.guestName) + "</p>" +
              "<p><strong>Phone / WhatsApp:</strong> " + sanitizeHtml(payload.guestPhone) + "</p>" +
              (payload.promoCode ? "<p><strong>Promo Code:</strong> " + sanitizeHtml(payload.promoCode) + "</p>" : "") +
              "<p><strong>Check-in:</strong> " + sanitizeHtml(payload.checkIn) + "</p>" +
              "<p><strong>Check-out:</strong> " + sanitizeHtml(payload.checkOut) + "</p>" +
              "<p><strong>Guests:</strong> " + Number(payload.adults) + " Adults, " + Number(payload.children) + " Children</p>" +
              "<p><strong>Note:</strong> " + sanitizeHtml(payload.note || 'None') + "</p>" +
              "<br/>" +
              '<a href="' + siteUrl + '/admin" style="background:#222; color:#fff; padding:10px 20px; text-decoration:none; border-radius:5px;">Open Admin Panel</a>'
      };

      try {
        const info = await transporter.sendMail(mailOptions);
        console.log("Email successfully dispatched to Gmail:", info.response);
      } catch (err) {
        console.error("Email send failed:", err);
      }
    }

    res.json({ success: true, id: payload.id });
  } catch (err) {
    console.error("Booking request error:", err);
    res.status(500).json({ error: "Server error: " + err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  ADMIN AUTHENTICATION & SESSIONS (JWT + MFA)
// ─────────────────────────────────────────────────────────────────────────────

// Helper to send email OTP
async function sendOtpEmail(otpCode) {
  if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false, // STARTTLS
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });

    const mailOptions = {
      from: '"VolGO Admin Security" <' + process.env.EMAIL_USER + '>',
      to: process.env.EMAIL_RECEIVER || process.env.EMAIL_USER,
      subject: "🔒 VolGO Admin MFA Verification Code",
      html: "<h2>Admin Panel Login Request</h2>" +
            "<p>Your 6-digit Multi-Factor Authentication code is:</p>" +
            "<h1 style='font-size:32px; letter-spacing:5px; background:#f4f4f4; padding:10px 20px; display:inline-block; border-radius:5px; color:#222;'>" + otpCode + "</h1>" +
            "<p>This code will expire in 5 minutes. If you did not request this code, please change your admin password immediately.</p>"
    };

    await transporter.sendMail(mailOptions);
    console.log("MFA OTP email dispatched successfully.");
  } else {
    console.log("No SMTP configured. OTP Code for dev:", otpCode);
  }
}

// Helper to set OTP with local file fallback
async function setOtp(otpData) {
  try {
    const store = getBlobStore();
    await store.setJSON('admin-otp', otpData);
  } catch (err) {
    console.warn("Netlify Blobs setJSON failed, using local fallback for OTP:", err.message);
    const localPath = path.join(ROOT_DIR, 'data', 'admin-otp.json');
    const dir = path.dirname(localPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(localPath, JSON.stringify(otpData));
  }
}

// Helper to get OTP with local file fallback
async function getOtp() {
  try {
    const store = getBlobStore();
    return await store.getJSON('admin-otp');
  } catch (err) {
    console.warn("Netlify Blobs getJSON failed, using local fallback for OTP:", err.message);
    const localPath = path.join(ROOT_DIR, 'data', 'admin-otp.json');
    if (fs.existsSync(localPath)) {
      return JSON.parse(fs.readFileSync(localPath, 'utf-8'));
    }
  }
  return null;
}

// Helper to delete OTP with local file fallback
async function deleteOtp() {
  try {
    const store = getBlobStore();
    await store.delete('admin-otp');
  } catch (err) {
    const localPath = path.join(ROOT_DIR, 'data', 'admin-otp.json');
    if (fs.existsSync(localPath)) {
      try { fs.unlinkSync(localPath); } catch (e) {}
    }
  }
}

// POST /api/admin/login
app.post('/api/admin/login', applyRateLimit, async (req, res) => {
  try {
  const { username, password } = req.body || {};
  const targetUser = process.env.ADMIN_USER || 'admin';
  const targetPass = process.env.ADMIN_PASS || 'volgo123';

  const cleanUser = typeof username === 'string' ? username.trim().toLowerCase() : '';
  const cleanPass = typeof password === 'string' ? password.trim() : '';

  let matchedRole = null;
  let matchedUser = null;
  let matchedPermissions = null;
  let matchedStays = ['*'];

  if (cleanUser === targetUser.toLowerCase() && cleanPass === targetPass) {
    matchedRole = 'superadmin';
    matchedUser = targetUser;
    matchedPermissions = ['requests', 'blocks', 'audit', 'settings', 'admins'];
    matchedStays = ['*'];
  } else {
    try {
      const settings = await getBlob('SETTINGS_FILE');
      const admins = Array.isArray(settings?.admins) ? settings.admins : [];
      const passHash = crypto.createHash('sha256').update(cleanPass).digest('hex');
      const found = admins.find(
        (a) => String(a.username || '').toLowerCase() === cleanUser && a.passwordHash === passHash
      );
      if (found) {
        matchedRole = 'admin';
        matchedUser = found.username;
        matchedPermissions = Array.isArray(found.permissions) ? found.permissions : ['requests'];
        matchedStays = Array.isArray(found.stays) && found.stays.length > 0 ? found.stays : ['*'];
      }
    } catch (_) {}
  }

  if (!matchedRole) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  // OTP turned off as requested (set ENABLE_ADMIN_OTP=true to re-enable)
  const isOtpEnabled = process.env.ENABLE_ADMIN_OTP === 'true';

  if (!isOtpEnabled) {
    const token = jwt.sign(
      { username: matchedUser, role: matchedRole, permissions: matchedPermissions, stays: matchedStays },
      JWT_SECRET,
      { expiresIn: '2h' }
    );
    const isSecure = req.headers.host && !req.headers.host.includes('localhost') && !req.headers.host.includes('127.0.0.1');
    res.cookie('volgo_session', token, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'strict',
      maxAge: 2 * 60 * 60 * 1000 // 2 hours
    });
    return res.json({ success: true, mfaRequired: false });
  }

  // Generate 6-digit OTP
  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();

  try {
    // Generate a secure SHA-256 hash of the OTP code
    const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');

    // Create a signed, short-lived JWT token containing the hash
    const pendingToken = jwt.sign({ hash: otpHash }, JWT_SECRET, { expiresIn: '5m' });

    // Set the token as a secure HttpOnly cookie
    const isSecure = req.headers.host && !req.headers.host.includes('localhost') && !req.headers.host.includes('127.0.0.1');
    res.cookie('volgo_mfa_pending', pendingToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'strict',
      maxAge: 5 * 60 * 1000 // 5 minutes
    });

    await sendOtpEmail(otpCode);
    res.json({ success: true, mfaRequired: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal system error initializing MFA.' });
  }
  } catch (outerErr) {
    res.status(500).json({ error: outerErr.message || 'Login handler error' });
  }
});

// POST /api/admin/verify-otp
app.post('/api/admin/verify-otp', applyRateLimit, async (req, res) => {
  const { otp } = req.body;
  if (!otp || typeof otp !== 'string') {
    return res.status(400).json({ error: 'Verification code is required.' });
  }

  const pendingToken = req.cookies.volgo_mfa_pending;
  if (!pendingToken) {
    return res.status(401).json({ error: 'MFA session expired. Please log in again.' });
  }

  try {
    // Decode and verify the pending MFA token
    let decoded;
    try {
      decoded = jwt.verify(pendingToken, JWT_SECRET);
    } catch (jwtErr) {
      res.clearCookie('volgo_mfa_pending');
      return res.status(401).json({ error: 'Verification session expired. Please try again.' });
    }

    // Verify the submitted OTP against the signed hash
    const inputHash = crypto.createHash('sha256').update(otp.trim()).digest('hex');
    if (decoded.hash !== inputHash) {
      return res.status(401).json({ error: 'Invalid verification code.' });
    }

    // Clear the pending MFA cookie
    res.clearCookie('volgo_mfa_pending');

    // Create the final session JWT
    const token = jwt.sign({ username: process.env.ADMIN_USER || 'admin' }, JWT_SECRET, { expiresIn: '2h' });

    // Set secure HttpOnly cookie for session authorization
    const isSecure = req.headers.host && !req.headers.host.includes('localhost') && !req.headers.host.includes('127.0.0.1');
    res.cookie('volgo_session', token, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'strict',
      maxAge: 2 * 60 * 60 * 1000 // 2 hours
    });

    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ error: 'MFA verification failed.' });
  }
});

// GET /api/admin/check-session
app.get('/api/admin/check-session', (req, res) => {
  const token = req.cookies.volgo_session;
  if (!token) return res.json({ authenticated: false });
  try {
    jwt.verify(token, JWT_SECRET);
    res.json({ authenticated: true });
  } catch (e) {
    res.clearCookie('volgo_session');
    res.json({ authenticated: false });
  }
});

// POST /api/admin/logout
app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('volgo_session');
  res.json({ success: true });
});

// Protect the API routes with JWT middleware
app.use([
  '/api/pending-requests',
  '/api/approve-request',
  '/api/decline-request',
  '/api/external-ical',
  '/api/homestay/:propertyId/pricing'
], (req, res, next) => {
  if (req.baseUrl === '/api/external-ical' && req.path === '/sync-all') return next();
  return authMiddleware(req, res, next);
});

// ─────────────────────────────────────────────────────────────────────────────
//  iCal generator
// ─────────────────────────────────────────────────────────────────────────────
function icalDate(str) { return str.replace(/-/g, ''); }
function icalNow() { return new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'; }
function foldLine(l) {
  const MAX = 75;
  if (l.length <= MAX) return l;
  let out = '';
  while (l.length > MAX) { out += l.substring(0, MAX) + '\r\n '; l = l.substring(MAX); }
  return out + l;
}

function regenerateIcal() {
  // No-op: iCal is now generated dynamically via GET /api/calendar/:propertyId.ics
}

const UNIT_ALIASES = { '3bhk-a': 'ground-floor-3bhk', '2bhk-a': 'first-floor-2bhk-a', '2bhk-b': 'first-floor-2bhk-b' };
async function handleCalendarIcs(req, res, forcedUnit) {
  const propertyId = req.params.propertyId;
  const rawProperties = (await getBlob('HOMESTAYS_FILE')) || [];
  const properties = Array.isArray(rawProperties)
    ? rawProperties.filter(p => !(p && p.published === false && String(p.name || '').toLowerCase().includes('le milan')))
    : [];
  if (Array.isArray(rawProperties) && properties.length !== rawProperties.length) {
    await setBlob('HOMESTAYS_FILE', properties).catch(() => {});
  }
  const prop = properties.find(p => p.id === propertyId);
  
  if (!prop) return res.status(404).send('Property not found');
  
  const allBlocked = (await getBlob('BOOKINGS_FILE'));
  const record = allBlocked.find(b => b.propertyId === propertyId);
  const rawPeriods = record ? record.blockedPeriods : [];
  const unit = forcedUnit || (typeof req.query.unit === 'string' ? req.query.unit : '');
  const periods = unit
    ? rawPeriods.filter(p => !Array.isArray(p.units) || p.units.includes('whole') || p.units.includes(unit))
    : rawPeriods;
  const now = icalNow();

  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    `PRODID:-//VolGO Homestay//Booking Calendar//EN`,
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${prop.name} – Availability`,
    'X-WR-TIMEZONE:Asia/Kolkata',
  ];

  periods.forEach((p) => {
    const unitKey = Array.isArray(p.units) ? [...p.units].sort().join('_') : (p.units || 'whole');
    const stableUid = `booking-${prop.id}-${p.from}-${p.to}-${unitKey}@volgo.in`.replace(/[^a-zA-Z0-9._@-]/g, '-');
    lines.push('BEGIN:VEVENT',
      `UID:${stableUid}`,
      `DTSTAMP:${now}`,
      `DTSTART;VALUE=DATE:${icalDate(p.from)}`,
      `DTEND;VALUE=DATE:${icalDate(p.to)}`,
      'SUMMARY:Booked',
      'STATUS:CONFIRMED', 'TRANSP:OPAQUE', 'END:VEVENT');
  });
  lines.push('END:VCALENDAR');

  const icsContent = lines.map(foldLine).join('\r\n') + '\r\n';
  
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Content-Disposition', `attachment; filename="${propertyId}${unit ? '-' + unit : ''}.ics"`);
  res.send(icsContent);
}
app.get('/api/calendar/:propertyId/:unit.ics', (req, res) => {
  const unit = UNIT_ALIASES[req.params.unit] || req.params.unit;
  return handleCalendarIcs(req, res, unit);
});
app.get('/api/calendar/:propertyId.ics', (req, res) => handleCalendarIcs(req, res, ''));

// ─────────────────────────────────────────────────────────────────────────────
//  API: get blocked periods
// ─────────────────────────────────────────────────────────────────────────────
let lastAutoIcalSyncMs = 0;
let activeAutoIcalSync = null;
async function maybeAutoSyncIcals() {
  const now = Date.now();
  if (activeAutoIcalSync) {
    return activeAutoIcalSync.catch(() => {});
  }
  if (now - lastAutoIcalSyncMs < 15 * 1000) return;
  lastAutoIcalSyncMs = now;
  if (typeof syncAllExternalIcals === 'function') {
    activeAutoIcalSync = Promise.race([
      syncAllExternalIcals().catch(err => console.error('[Auto iCal Sync] Error:', err.message)),
      new Promise(resolve => setTimeout(resolve, 12000))
    ]).finally(() => { activeAutoIcalSync = null; });
    await activeAutoIcalSync;
  }
}

app.get('/api/periods/:propertyId', async (req, res) => {
  await maybeAutoSyncIcals();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const data = (await getBlob('BOOKINGS_FILE'));
  const record = data.find(b => b.propertyId === req.params.propertyId) || { blockedPeriods: [] };

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 3); // 3 days ago
  const cutoffMs = cutoff.getTime();

  // Permanently remove bookings that ended more than 3 days ago
  const originalLength = record.blockedPeriods.length;
  record.blockedPeriods = record.blockedPeriods.filter(p => {
    return new Date(p.to).getTime() >= cutoffMs;
  });

  // If any were removed, save the file
  if (record.propertyId && record.blockedPeriods.length !== originalLength) {
    await setBlob('BOOKINGS_FILE', data);
    regenerateIcal();
  }

  const combinedPeriods = await getAllPeriods(req.params.propertyId);

  // Guests only need the dates. Notes (which hold guest names) are admin-only.
  if (!isAdminRequest(req)) {
    return res.json(combinedPeriods.map(p => ({ from: p.from, to: p.to, units: p.units || 'whole' })));
  }
  res.json(combinedPeriods);
});

// ─────────────────────────────────────────────────────────────────────────────
//  API: add a blocked period
// ─────────────────────────────────────────────────────────────────────────────
// Update Pricing Endpoint
app.post('/api/homestay/:id/pricing', authMiddleware, async (req, res) => {
  const parsed = pricingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input formatting: ' + parsed.error.issues.map(i => i.message).join(', ') });
  }
  const { weekday, weekend, minWeekday, minWeekend, minWeekly, dateOverrides, promos, roomPrices, allowRoomsOnWeekends, seasons, roomCustomDates } = parsed.data;
  await logAdminAction(req.adminUser, req.ip || req.socket.remoteAddress, 'UPDATE_PRICING', { propertyId: req.params.id, weekday, weekend, minWeekday, minWeekend, minWeekly, overridesCount: dateOverrides ? Object.keys(dateOverrides).length : 0, promosCount: promos ? promos.length : 0, seasonsCount: seasons ? seasons.length : 0, allowRoomsOnWeekends });

  if (true) {
    const data = (await getBlob('HOMESTAYS_FILE'));
    const record = data.find(b => b.id === req.params.id);
    if (record) {
      record.pricing = {
        weekday,
        weekend,
        minWeekday: Number(minWeekday) || 0,
        minWeekend: Number(minWeekend) || 0,
        minWeekly: Number(minWeekly) || 0,
        roomCustomDates: (roomCustomDates && typeof roomCustomDates === 'object') ? roomCustomDates : (record.pricing?.roomCustomDates || {})
      };
      record.dateOverrides = (dateOverrides && typeof dateOverrides === 'object') ? dateOverrides : {};
      record.promos = Array.isArray(promos) ? promos : [];
      if (roomPrices && Array.isArray(record.rooms)) {
        record.rooms.forEach(room => {
          const p = roomPrices[room.id];
          if (p) room.price = { weekday: p.weekday, weekend: p.weekend || p.weekday };
        });
      }
      if (typeof allowRoomsOnWeekends === 'boolean') {
        record.roomBooking = { ...(record.roomBooking || {}), allowOnWeekends: allowRoomsOnWeekends };
      }
      if (Array.isArray(seasons)) {
        const bad = seasons.find(se => se.from > se.to);
        if (bad) return res.status(400).json({ error: `Price period "${bad.name}" ends before it starts.` });
        record.seasons = seasons.map(se => ({ ...se, id: se.id || 'season-' + randomUUID().slice(0, 8) }));
      }
      // Clean up old single promo if it exists
      if (record.promo) delete record.promo;
      await setBlob('HOMESTAYS_FILE', data);
      return res.json({ success: true });
    }
  }
  return res.status(404).json({ error: 'Property not found.' });
});

app.post('/api/periods/:propertyId', authMiddleware, async (req, res) => {
  const parsed = blockedPeriodSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input formatting: ' + parsed.error.issues.map(i => i.message).join(', ') });
  }
  const { from, to, note } = parsed.data;
  const stays = await getBlob('HOMESTAYS_FILE');
  const stay = stays.find(h => h.id === req.params.propertyId) || {};
  const selection = Rules.normalizeSelection(stay, Rules.unitsToSelection(parsed.data.units));
  const units = Rules.selectionToUnits(selection);

  if (from >= to) {
    return res.status(400).json({ error: 'Invalid dates. "from" must be before "to".' });
  }

  // Warn if overlaps with pending
  if (true) {
    const pending = (await getBlob('PENDING_FILE'));
    const d1 = new Date(from).getTime();
    const d2 = new Date(to).getTime();
    const overlapPending = pending.some(p => p.homestayId === req.params.propertyId && d1 < p.checkOutMs && d2 > p.checkInMs &&
      Rules.periodBlocksSelection({ units: p.units }, selection));
    if (overlapPending && !req.query.force) {
      return res.status(409).json({ error: 'OVERLAP_PENDING', msg: 'These dates overlap with a pending booking request! Confirm to overwrite.' });
    }
  }

  const data = (await getBlob('BOOKINGS_FILE'));
  let record = data.find(b => b.propertyId === req.params.propertyId);

  if (!record) {
    record = { propertyId: req.params.propertyId, blockedPeriods: [] };
    data.push(record);
  }

  const overlap = record.blockedPeriods.some(p => from < p.to && to > p.from && Rules.periodBlocksSelection(p, selection));
  if (overlap) {
    return res.status(409).json({ error: 'These dates overlap with an existing blocked period.' });
  }

  record.blockedPeriods.push({ from, to, ...(note ? { note } : {}), ...(units !== 'whole' ? { units } : {}) });
  record.blockedPeriods.sort((a, b) => a.from.localeCompare(b.from));

  await setBlob('BOOKINGS_FILE', data);
  await logAdminAction(req.adminUser, req.ip || req.socket.remoteAddress, 'ADD_BLOCKED_PERIOD', { propertyId: req.params.propertyId, from, to, note, units });
  regenerateIcal();
  res.json({ success: true, periods: record.blockedPeriods });
});

// ─────────────────────────────────────────────────────────────────────────────
//  API: remove a blocked period by index
// ─────────────────────────────────────────────────────────────────────────────
app.delete('/api/periods/:propertyId/:index', authMiddleware, async (req, res) => {
  const idx = parseInt(req.params.index, 10);
  const data = (await getBlob('BOOKINGS_FILE'));
  const rec = data.find(b => b.propertyId === req.params.propertyId);

  if (!rec || idx < 0 || idx >= rec.blockedPeriods.length) {
    return res.status(404).json({ error: 'Period not found.' });
  }

  const removedPeriod = rec.blockedPeriods[idx];
  rec.blockedPeriods.splice(idx, 1);
  await setBlob('BOOKINGS_FILE', data);
  await logAdminAction(req.adminUser, req.ip || req.socket.remoteAddress, 'REMOVE_BLOCKED_PERIOD', { propertyId: req.params.propertyId, period: removedPeriod });
  regenerateIcal();
  res.json({ success: true, periods: rec.blockedPeriods });
});

// ─────────────────────────────────────────────────────────────────────────────
//  API: get, approve, decline pending requests
// ─────────────────────────────────────────────────────────────────────────────
async function saveToHistory(reqObj, status) {
  
  const history = (await getBlob('HISTORY_FILE'));
  reqObj.status = status;
  reqObj.updatedAt = new Date().toISOString();
  history.push(reqObj);
  await setBlob('HISTORY_FILE', history);
}

app.get('/api/pending-requests', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const _tPENDING_FILE = await getBlob('PENDING_FILE'); if (!_tPENDING_FILE || _tPENDING_FILE.length===0) return res.json([]);
  let pending = (await getBlob('PENDING_FILE'));
  
  // Auto-expire >24h old requests and save to history
  const now = Date.now();
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const validPending = [];
  for (const r of pending) {
    if ((now - new Date(r.timestamp).getTime()) >= ONE_DAY) await saveToHistory(r, 'Expired');
    else validPending.push(r);
  }
  if (validPending.length !== pending.length) await setBlob('PENDING_FILE', validPending);
  pending = validPending;
  
  // Filter pending requests by assigned stays for sub-admins
  try {
    const token = req.cookies?.volgo_session;
    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.role !== 'superadmin' && Array.isArray(decoded.stays) && !decoded.stays.includes('*')) {
        pending = pending.filter(r => decoded.stays.includes(r.homestayId || r.propertyId));
      }
    }
  } catch (_) {}

  // Check for overlaps among pending requests
  const requestsWithOverlap = pending.map(r => {
    const hasOverlap = pending.some(other => 
      other.id !== r.id && 
      other.homestayId === r.homestayId &&
      r.checkInMs < other.checkOutMs && r.checkOutMs > other.checkInMs
    );
    return { ...r, hasOverlap };
  });
  
  res.json(requestsWithOverlap);
});

app.post('/api/approve-request/:id', authMiddleware, async (req, res) => {
  const id = req.params.id;
  const _tPENDING_FILE = await getBlob('PENDING_FILE'); if (!_tPENDING_FILE || _tPENDING_FILE.length===0) return res.status(404).json({error: 'Not found'});
  let pending = (await getBlob('PENDING_FILE'));
  const reqObj = pending.find(r => r.id === id);
  
  if (!reqObj) return res.status(404).json({error: 'Request not found'});
  
  if (typeof syncAllExternalIcals === 'function') {
    await syncAllExternalIcals().catch(() => {});
  }
  if (!req.body?.force) {
    const icals = (await getBlob('EXTERNAL_ICAL_FILE')) || [];
    const rec = icals.find(d => d.propertyId === reqObj.homestayId);
    const failed = (rec?.feeds || []).filter(f => f.enabled && f.status === 'Failed');
    if (failed.length) {
      return res.status(409).json({
        error: 'ICAL_SYNC_WARNING',
        msg: `Warning: External iCal sync failed for ${failed.map(f => f.name).join(', ')}. Approve anyway?`
      });
    }
  }
  // Add to direct-bookings.json
  const data = (await getBlob('BOOKINGS_FILE'));
  let record = data.find(b => b.propertyId === reqObj.homestayId);
  if (!record) {
    record = { propertyId: reqObj.homestayId, blockedPeriods: [] };
    data.push(record);
  }
  
  // Use the YYYY-MM-DD fields; checkIn/checkOut are display text like "Fri, Dec 4, 2026".
  const fromStr = reqObj.checkInDate || reqObj.checkIn;
  const toStr = reqObj.checkOutDate || reqObj.checkOut;
  const selection = Rules.unitsToSelection(reqObj.units);
  
  // FINAL AVAILABILITY CHECK BEFORE APPROVING
  const overlap = record.blockedPeriods.some(p => fromStr < p.to && toStr > p.from && Rules.periodBlocksSelection(p, selection));
  if (overlap) {
    return res.status(409).json({error: 'These dates were booked on another platform (or manually). This request can no longer be approved.'});
  }
  
  record.blockedPeriods.push({
    from: fromStr,
    to: toStr,
    note: '[Approved] ' + reqObj.guestName + (reqObj.unitsLabel && reqObj.units !== 'whole' ? ' — ' + reqObj.unitsLabel : ''),
    ...(Array.isArray(reqObj.units) ? { units: reqObj.units } : {})
  });
  record.blockedPeriods.sort((a, b) => a.from.localeCompare(b.from));
  
  await setBlob('BOOKINGS_FILE', data);
  
  // Remove from pending and save to history
  pending = pending.filter(r => r.id !== id);
  await setBlob('PENDING_FILE', pending);
  await saveToHistory(reqObj, 'Approved');
  await logAdminAction(req.adminUser, req.ip || req.socket.remoteAddress, 'APPROVE_REQUEST', { requestId: id, guestName: reqObj.guestName, checkIn: reqObj.checkInDate, checkOut: reqObj.checkOutDate });
  
  res.json({ success: true });
});

app.delete('/api/decline-request/:id', authMiddleware, async (req, res) => {
  const id = req.params.id;
  const _tPENDING_FILE = await getBlob('PENDING_FILE'); if (!_tPENDING_FILE || _tPENDING_FILE.length===0) return res.json({success: true});
  let pending = (await getBlob('PENDING_FILE'));
  const reqObj = pending.find(r => r.id === id);
  if (reqObj) {
    await saveToHistory(reqObj, 'Declined');
    await logAdminAction(req.adminUser, req.ip || req.socket.remoteAddress, 'DECLINE_REQUEST', { requestId: id, guestName: reqObj.guestName, checkIn: reqObj.checkInDate, checkOut: reqObj.checkOutDate });
  }
  
  pending = pending.filter(r => r.id !== id);
  await setBlob('PENDING_FILE', pending);
  res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────────────────────
//  API: External Calendar Sync
// ─────────────────────────────────────────────────────────────────────────────
async function syncIcalTextToProperty(text, propertyId, feedId, feedName, feedUnit) {
  const events = text.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
  
  const data = (await getBlob('BOOKINGS_FILE'));
  let record = data.find(b => b.propertyId === propertyId);
  if (!record) { record = { propertyId, blockedPeriods: [] }; data.push(record); }
  
  // Remove previously imported events from THIS SPECIFIC FEED
  record.blockedPeriods = record.blockedPeriods.filter(p => p.source !== feedId);
  
  let warning = null;

  events.forEach(ev => {
    if (/STATUS\s*:\s*CANCELLED/i.test(ev)) return;
    const startMatch = ev.match(/DTSTART(?:;[^:]+)?:(\d{8})/);
    const endMatch = ev.match(/DTEND(?:;[^:]+)?:(\d{8})/);
    if (startMatch && endMatch) {
      const s = startMatch[1];
      const e = endMatch[1];
      const from = `${s.substring(0,4)}-${s.substring(4,6)}-${s.substring(6,8)}`;
      const to = `${e.substring(0,4)}-${e.substring(4,6)}-${e.substring(6,8)}`;
      
      const days = (new Date(to) - new Date(from)) / 86400000;
      if (days > 30) {
        warning = `Warning: A massive block of ${days} days was detected from ${feedName} and was ignored to prevent locking your calendar.`;
      } else {
        // Don't import our own generated iCals back (infinite loop safety)
        if (!ev.includes('@volgo.in') && !ev.includes('@volgohomestay')) {
          record.blockedPeriods.push({ from, to, note: `[Auto] ${feedName}`, external: true, source: feedId, ...(feedUnit && feedUnit !== 'whole' ? { units: [feedUnit] } : {}) });
        }
      }
    }
  });
  
  record.blockedPeriods.sort((a, b) => a.from.localeCompare(b.from));
  await setBlob('BOOKINGS_FILE', data);
  
  return warning;
}

async function syncAllExternalIcals() {
  const records = (await getBlob('EXTERNAL_ICAL_FILE')) || [];
  if (!Array.isArray(records) || !records.length) return { ok: true, synced: 0 };

  const tasks = [];
  for (const rec of records) {
    if (!rec || !rec.propertyId || !Array.isArray(rec.feeds)) continue;
    for (const feed of rec.feeds) {
      if (!feed || !feed.enabled || !feed.url) continue;
      tasks.push({ propertyId: rec.propertyId, feed });
    }
  }
  if (!tasks.length) return { ok: true, synced: 0 };

  const results = await Promise.allSettled(
    tasks.map(async ({ propertyId, feed }) => {
      const resp = await fetch(feed.url, { headers: { 'User-Agent': 'VolGO-Stays-iCal-Sync/1.0' } });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const text = await resp.text();
      return { propertyId, feed, text };
    })
  );

  const bookingsData = (await getBlob('BOOKINGS_FILE')) || [];
  let synced = 0;
  let bookingsDirty = false;
  const newExternalAlerts = [];
  const nowIso = new Date().toISOString();

  results.forEach((res, idx) => {
    const { propertyId, feed } = tasks[idx];
    feed.lastSync = nowIso;
    if (res.status === 'fulfilled') {
      const { text } = res.value;
      const events = text.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
      let record = bookingsData.find(b => b.propertyId === propertyId);
      if (!record) { record = { propertyId, blockedPeriods: [] }; bookingsData.push(record); }
      const existingKeys = new Set(
        (record.blockedPeriods || [])
          .filter(p => p.source === feed.id)
          .map(p => `${p.from}|${p.to}`)
      );
      record.blockedPeriods = (record.blockedPeriods || []).filter(p => p.source !== feed.id);

      events.forEach(ev => {
        const startMatch = ev.match(/DTSTART(?:;[^:]+)?:(\d{8})/);
        const endMatch = ev.match(/DTEND(?:;[^:]+)?:(\d{8})/);
        if (startMatch && endMatch) {
          const s = startMatch[1];
          const e = endMatch[1];
          const from = `${s.substring(0,4)}-${s.substring(4,6)}-${s.substring(6,8)}`;
          const to = `${e.substring(0,4)}-${e.substring(4,6)}-${e.substring(6,8)}`;
          const days = (new Date(to) - new Date(from)) / 86400000;
          if (days <= 30 && !ev.includes('@volgo.in') && !ev.includes('@volgohomestay')) {
            if (!existingKeys.has(`${from}|${to}`)) {
              newExternalAlerts.push({ propertyId, feedName: feed.name || 'External iCal', unit: feed.unit || 'whole', from, to });
            }
            record.blockedPeriods.push({
              from,
              to,
              note: `[Auto] ${feed.name || 'External iCal'}`,
              external: true,
              source: feed.id,
              ...(feed.unit && feed.unit !== 'whole' ? { units: [feed.unit] } : {})
            });
          }
        }
      });
      record.blockedPeriods.sort((a, b) => a.from.localeCompare(b.from));
      feed.status = 'Success';
      bookingsDirty = true;
      synced++;
    } else {
      feed.status = 'Failed';
      console.error('iCal sync error for', feed.id, res.reason?.message || res.reason);
    }
  });

  if (bookingsDirty) {
    await setBlob('BOOKINGS_FILE', bookingsData);
  }
  if (newExternalAlerts.length > 0 && typeof sendBookingPushNotifications === 'function') {
    newExternalAlerts.forEach(a => {
      sendBookingPushNotifications({
        id: 'EXT-' + randomUUID(),
        homestayId: a.propertyId,
        homestayName: `${a.propertyId}${a.unit && a.unit !== 'whole' ? ` (${a.unit})` : ''}`,
        guestName: `[Auto] ${a.feedName} Booking`,
        checkIn: a.from,
        checkOut: a.to,
        type: 'external-booking',
        external: true
      }).catch(() => {});
    });
  }
  await setBlob('EXTERNAL_ICAL_FILE', records).catch(() => {});
  return { ok: true, synced };
}

app.get('/api/external-ical/sync-all', async (req, res) => {
  try {
    const result = await syncAllExternalIcals();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || 'iCal sync-all failed' });
  }
});

app.get('/api/external-ical/:propertyId', async (req, res) => {
  const _tEXTERNAL_ICAL_FILE = await getBlob('EXTERNAL_ICAL_FILE'); if (!_tEXTERNAL_ICAL_FILE || _tEXTERNAL_ICAL_FILE.length===0) return res.json({ feeds: [] });
  const data = (await getBlob('EXTERNAL_ICAL_FILE'));
  const rec = data.find(d => d.propertyId === req.params.propertyId);
  res.json(rec || { feeds: [] });
});

app.post('/api/external-ical/:propertyId/add', async (req, res) => {
  const { name, url } = req.body;
  if (!name || !url) return res.status(400).json({error: 'Name and URL required'});
  
  // #6: Block SSRF - only allow https:// URLs for external calendars
  if (!url.startsWith('https://')) {
    return res.status(400).json({error: 'Only HTTPS URLs are allowed for external calendars.'});
  }
  
  
  const data = (await getBlob('EXTERNAL_ICAL_FILE'));
  
  let rec = data.find(d => d.propertyId === req.params.propertyId);
  if (!rec) { rec = { propertyId: req.params.propertyId, feeds: [] }; data.push(rec); }
  if (!rec.feeds) rec.feeds = [];
  
  const feedId = 'feed-' + Date.now();
  const newFeed = { id: feedId, name, url, enabled: true, lastSync: null, status: 'Pending', ...(req.body.unit && req.body.unit !== 'whole' ? { unit: req.body.unit } : {}) };
  rec.feeds.push(newFeed);
  await setBlob('EXTERNAL_ICAL_FILE', data);
  
  // Try immediate sync
  let syncError = null;
  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'VolGO-Stays-iCal-Sync/1.0' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await syncIcalTextToProperty(await response.text(), req.params.propertyId, feedId, name, req.body.unit);
    newFeed.status = 'Success';
    newFeed.lastError = null;
    newFeed.lastSync = new Date().toISOString();
  } catch(e) {
    syncError = e.message || 'Fetch failed';
    newFeed.status = 'Failed';
    newFeed.lastError = syncError;
    newFeed.lastSync = new Date().toISOString();
  }
  await setBlob('EXTERNAL_ICAL_FILE', data);
  res.json({ success: true, status: newFeed.status, error: syncError });
});

app.post('/api/external-ical/:propertyId/toggle/:feedId', async (req, res) => {
  const _tEXTERNAL_ICAL_FILE = await getBlob('EXTERNAL_ICAL_FILE'); if (!_tEXTERNAL_ICAL_FILE || _tEXTERNAL_ICAL_FILE.length===0) return res.json({success: false});
  const data = (await getBlob('EXTERNAL_ICAL_FILE'));
  const rec = data.find(d => d.propertyId === req.params.propertyId);
  if (rec && rec.feeds) {
    const feed = rec.feeds.find(f => f.id === req.params.feedId);
    if (feed) {
      feed.enabled = !feed.enabled;
      if (!feed.enabled) {
        // Remove existing external blocks for this feed when disabled
        const bData = (await getBlob('BOOKINGS_FILE'));
        let bRecord = bData.find(b => b.propertyId === req.params.propertyId);
        if (bRecord) {
          bRecord.blockedPeriods = bRecord.blockedPeriods.filter(p => p.source !== feed.id);
          await setBlob('BOOKINGS_FILE', bData);
        }
      }
      await setBlob('EXTERNAL_ICAL_FILE', data);
    }
  }
  res.json({success: true});
});

app.delete('/api/external-ical/:propertyId/:feedId', async (req, res) => {
  const _tEXTERNAL_ICAL_FILE = await getBlob('EXTERNAL_ICAL_FILE'); if (!_tEXTERNAL_ICAL_FILE || _tEXTERNAL_ICAL_FILE.length===0) return res.json({success: false});
  const data = (await getBlob('EXTERNAL_ICAL_FILE'));
  const rec = data.find(d => d.propertyId === req.params.propertyId);
  if (rec && rec.feeds) {
    rec.feeds = rec.feeds.filter(f => f.id !== req.params.feedId);
    await setBlob('EXTERNAL_ICAL_FILE', data);
    
    // Clean up blocks
    const bData = (await getBlob('BOOKINGS_FILE'));
    let bRecord = bData.find(b => b.propertyId === req.params.propertyId);
    if (bRecord) {
      bRecord.blockedPeriods = bRecord.blockedPeriods.filter(p => p.source !== req.params.feedId);
      await setBlob('BOOKINGS_FILE', bData);
    }
  }
  res.json({success: true});
});

app.post('/api/external-ical/:propertyId/sync/:feedId', async (req, res) => {
  const _tEXTERNAL_ICAL_FILE = await getBlob('EXTERNAL_ICAL_FILE'); if (!_tEXTERNAL_ICAL_FILE || _tEXTERNAL_ICAL_FILE.length===0) return res.status(404).json({error:'No feeds'});
  const data = (await getBlob('EXTERNAL_ICAL_FILE'));
  const rec = data.find(d => d.propertyId === req.params.propertyId);
  if (!rec || !rec.feeds) return res.status(404).json({error:'Not found'});
  const feed = rec.feeds.find(f => f.id === req.params.feedId);
  if (!feed) return res.status(404).json({error:'Feed not found'});
  
  try {
    const response = await fetch(feed.url, { headers: { 'User-Agent': 'VolGO-Stays-iCal-Sync/1.0' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await syncIcalTextToProperty(await response.text(), req.params.propertyId, feed.id, feed.name, feed.unit);
    feed.status = 'Success';
    feed.lastError = null;
    feed.lastSync = new Date().toISOString();
    await setBlob('EXTERNAL_ICAL_FILE', data);
    res.json({ success: true, status: 'Success', lastSync: feed.lastSync });
  } catch(e) {
    const errMsg = e.message || 'Failed to fetch iCal feed';
    feed.status = 'Failed';
    feed.lastError = errMsg;
    feed.lastSync = new Date().toISOString();
    await setBlob('EXTERNAL_ICAL_FILE', data);
    res.status(502).json({ success: false, status: 'Failed', error: errMsg, lastSync: feed.lastSync });
  }
});

// GET /api/cron/sync - Triggered by scheduled Netlify Function
app.get('/api/cron/sync', async (req, res) => {
  const authHeader = req.headers.authorization;
  const secretToken = process.env.CRON_SECRET || 'volgo-cron-secret-123';
  if (authHeader !== `Bearer ${secretToken}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const data = await getBlob('EXTERNAL_ICAL_FILE');
    if (!data || data.length === 0) {
      return res.json({ success: true, message: 'No feeds configured.' });
    }
    
    let changed = false;
    const tasks = [];
    for (const rec of data) {
      if (!rec.feeds) continue;
      for (const feed of rec.feeds) {
        if (!feed.enabled) continue;
        tasks.push((async () => {
          try {
            const response = await fetch(feed.url, { signal: AbortSignal.timeout(5000) });
            feed.httpStatus = response.status;
            if (!response.ok) throw new Error('Bad status');
            const warning = await syncIcalTextToProperty(await response.text(), rec.propertyId, feed.id, feed.name, feed.unit);
            feed.status = 'Success';
            feed.warning = warning || null;
            feed.lastSync = new Date().toISOString();
          } catch (e) {
            console.error(`Sync failed for feed ${feed.name}:`, e.message);
            feed.status = 'Failed';
            feed.lastSync = new Date().toISOString();
          }
          changed = true;
        })());
      }
    }
    await Promise.allSettled(tasks);
    if (changed) {
      await setBlob('EXTERNAL_ICAL_FILE', data);
    }
    res.json({ success: true, syncExecuted: changed, data });
  } catch (err) {
    console.error("Scheduled sync execution failed:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/history', authMiddleware, async (req, res) => {
  try {
    let history = (await getBlob('HISTORY_FILE')) || [];
    if (req.adminRole !== 'superadmin' && Array.isArray(req.adminStays) && !req.adminStays.includes('*')) {
      history = history.filter((entry) => {
        const text = JSON.stringify(entry || {}).toLowerCase();
        return req.adminStays.some((s) => {
          const sl = String(s).toLowerCase();
          if (text.includes(sl)) return true;
          if (sl.includes('eden') && (text.includes('princess') || text.includes('eden'))) return true;
          if (sl.includes('first') && text.includes('white town')) return true;
          return false;
        });
      });
    }
    res.json(history);
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve audit log history.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  ADMIN: stays, photos and site settings (everything the website shows)
// ─────────────────────────────────────────────────────────────────────────────

// All stays, including hidden ones, for the admin editor.
app.get('/api/admin/homestays', authMiddleware, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const list = (await getBlob('HOMESTAYS_FILE')) || [];
  if (!Array.isArray(list)) return res.json([]);
  const cleaned = list.filter(h => !(h && h.published === false && String(h.name || '').toLowerCase().includes('le milan')));
  if (cleaned.length !== list.length) {
    await setBlob('HOMESTAYS_FILE', cleaned).catch(() => {});
  }
  res.json(cleaned);
});

// Create a new stay without touching code.
app.post('/api/admin/homestays', authMiddleware, async (req, res) => {
  const parsed = staySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: zodMessage(parsed) });
  const data = await getBlob('HOMESTAYS_FILE');
  let id = slugify(parsed.data.name);
  while (data.some(h => h.id === id)) id = slugify(parsed.data.name).slice(0, 33) + '-' + randomUUID().slice(0, 6);
  const stay = {
    id,
    ...parsed.data,
    pricing: { weekday: 0, weekend: 0 },
    promos: [],
    seasons: [],
    bookedDates: [],
    rooms: parsed.data.rooms.map(r => ({ ...r, price: { weekday: 0, weekend: 0 } }))
  };
  data.push(stay);
  await setBlob('HOMESTAYS_FILE', data);
  await logAdminAction(req.adminUser, req.ip, 'CREATE_STAY', { id, name: stay.name });
  res.json({ success: true, stay });
});

// Save a stay's details (name, overview, gallery, amenities, map places, rooms…).
// Prices, promos and price periods are saved by /api/homestay/:id/pricing.
app.put('/api/admin/homestays/:id', authMiddleware, async (req, res) => {
  const parsed = staySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: zodMessage(parsed) });
  const data = await getBlob('HOMESTAYS_FILE');
  const stay = data.find(h => h.id === req.params.id);
  if (!stay) return res.status(404).json({ error: 'Stay not found.' });

  const oldRooms = Array.isArray(stay.rooms) ? stay.rooms : [];
  Object.assign(stay, parsed.data);
  // Keep each room's prices when its details are edited.
  stay.rooms = parsed.data.rooms.map(r => ({ ...r, price: oldRooms.find(o => o.id === r.id)?.price || { weekday: 0, weekend: 0 } }));
  if (stay.mapEmbedUrl) delete stay.mapEmbedUrl; // built from coordinates now

  await setBlob('HOMESTAYS_FILE', data);
  await logAdminAction(req.adminUser, req.ip, 'UPDATE_STAY', { id: stay.id, name: stay.name, published: stay.published });
  res.json({ success: true, stay });
});

app.delete('/api/admin/homestays/:id', authMiddleware, async (req, res) => {
  const data = await getBlob('HOMESTAYS_FILE');
  const stay = data.find(h => h.id === req.params.id);
  if (!stay) return res.status(404).json({ error: 'Stay not found.' });
  if (data.length <= 1) return res.status(400).json({ error: 'The website needs at least one stay.' });

  const bookings = await getBlob('BOOKINGS_FILE');
  const record = bookings.find(b => b.propertyId === stay.id);
  const upcoming = (record?.blockedPeriods || []).some(p => p.to >= todayInIndia() && !p.external);
  if (upcoming && !req.query.force) {
    return res.status(409).json({ error: 'This stay has upcoming bookings. Hide it instead, or confirm to delete anyway.' });
  }

  await setBlob('HOMESTAYS_FILE', data.filter(h => h.id !== stay.id));
  // Remember the deletion so the repo's data/homestays.json doesn't bring it back.
  const settings = await getBlob('SETTINGS_FILE');
  settings.deletedStayIds = [...new Set([...(settings.deletedStayIds || []), stay.id])];
  await setBlob('SETTINGS_FILE', settings);
  await logAdminAction(req.adminUser, req.ip, 'DELETE_STAY', { id: stay.id, name: stay.name });
  res.json({ success: true });
});

app.get('/api/admin/site-settings', authMiddleware, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await getBlob('SETTINGS_FILE'));
});

app.put('/api/admin/site-settings', authMiddleware, async (req, res) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: zodMessage(parsed) });
  const settings = await getBlob('SETTINGS_FILE');
  if (parsed.data.contact) settings.contact = parsed.data.contact;
  if (Array.isArray(parsed.data.backgroundImages)) settings.backgroundImages = parsed.data.backgroundImages;
  delete settings.festiveThemes;
  await setBlob('SETTINGS_FILE', settings);
  await logAdminAction(req.adminUser, req.ip, 'UPDATE_SITE_SETTINGS', { backgroundImages: (settings.backgroundImages || []).length });
  res.json({ success: true, settings });
});

// Photo upload. The admin page shrinks photos to WebP before sending.
const IMAGE_TYPES = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };
const UPLOADS_DIR = path.join(process.cwd(), 'public', 'uploads');
app.post('/api/admin/images', authMiddleware, express.raw({ type: Object.keys(IMAGE_TYPES), limit: '4mb' }), async (req, res) => {
  const type = (req.headers['content-type'] || '').split(';')[0].trim();
  if (!IMAGE_TYPES[type] || !Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ error: 'Please upload a JPG, PNG or WebP photo under 4 MB.' });
  }
  const key = `img-${Date.now()}-${randomUUID().slice(0, 8)}.${IMAGE_TYPES[type]}`;
  const cldCloud = process.env.CLOUDINARY_CLOUD_NAME || '';
  const cldKey = process.env.CLOUDINARY_API_KEY || '';
  const cldSecret = process.env.CLOUDINARY_API_SECRET || '';
  if (cldCloud && cldKey && cldSecret) {
    try {
      const timestamp = Math.floor(Date.now() / 1000);
      const folder = 'volgo-stays';
      const sigStr = `folder=${folder}&timestamp=${timestamp}${cldSecret}`;
      const signature = crypto.createHash('sha1').update(sigStr).digest('hex');
      const form = new URLSearchParams();
      form.append('file', `data:${type};base64,${req.body.toString('base64')}`);
      form.append('api_key', cldKey);
      form.append('timestamp', String(timestamp));
      form.append('folder', folder);
      form.append('signature', signature);
      const cldRes = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cldCloud)}/image/upload`, {
        method: 'POST',
        body: form
      });
      const cldJson = await cldRes.json();
      if (cldRes.ok && cldJson.secure_url) {
        return res.json({ url: cldJson.secure_url });
      }
    } catch (_) {}
  }
  if (useSupabaseProd()) {
    try {
      await ensureSupabaseBucket();
      const upRes = await fetch(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/images/${key}`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
          'Content-Type': type,
          'x-upsert': 'true'
        },
        body: req.body
      });
      if (!upRes.ok) {
        const errText = await upRes.text().catch(() => '');
        console.error('Supabase image upload failed:', upRes.status, errText);
        return res.status(500).json({ error: 'Could not save the photo to storage.' });
      }
      return res.json({ success: true, url: `/api/images/${key}` });
    } catch (e) {
      console.error('Supabase image upload error:', e.message);
      return res.status(500).json({ error: 'Could not save the photo.' });
    }
  }
  try {
    const bytes = req.body.buffer.slice(req.body.byteOffset, req.body.byteOffset + req.body.byteLength);
    await getBlobStore('images').set(key, bytes, { metadata: { contentType: type } });
    return res.json({ success: true, url: `/api/images/${key}` });
  } catch (err) {
    // Local development without Netlify Blobs: save next to the site's other files.
    try {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      fs.writeFileSync(path.join(UPLOADS_DIR, key), req.body);
      return res.json({ success: true, url: `/uploads/${key}` });
    } catch (e) {
      console.error('Image upload failed:', err.message, e.message);
      return res.status(500).json({ error: 'Could not save the photo.' });
    }
  }
});

app.get('/api/images/:key', async (req, res) => {
  const key = req.params.key;
  if (!/^img-[\w-]+\.(webp|jpg|png)$/.test(key)) return res.status(404).end();
  if (useSupabaseProd()) {
    try {
      const imgRes = await fetch(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/images/${key}`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }
      });
      if (!imgRes.ok) return res.status(404).end();
      const ct = imgRes.headers.get('content-type') || 'image/webp';
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.send(buf);
    } catch (e) {
      return res.status(404).end();
    }
  }
  try {
    const found = await getBlobStore('images').getWithMetadata(key, { type: 'arrayBuffer' });
    if (!found) return res.status(404).end();
    res.setHeader('Content-Type', found.metadata?.contentType || 'image/webp');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.send(Buffer.from(found.data));
  } catch (err) {
    const local = path.join(UPLOADS_DIR, key);
    if (fs.existsSync(local)) return res.sendFile(local);
    return res.status(404).end();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  GET /admin → Serve the protected admin UI
// ─────────────────────────────────────────────────────────────────────────────
app.get('/admin', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Expires', '-1');
  res.setHeader('Pragma', 'no-cache');
  const rawProperties = (await getBlob('HOMESTAYS_FILE')) || [];
  const properties = Array.isArray(rawProperties)
    ? rawProperties.filter(p => !(p && p.published === false && String(p.name || '').toLowerCase().includes('le milan')))
    : [];
  if (Array.isArray(rawProperties) && properties.length !== rawProperties.length) {
    await setBlob('HOMESTAYS_FILE', properties).catch(() => {});
  }
  const propertyOptions = properties.map(p =>
    `<option value="${sanitizeHtml(p.id)}">${sanitizeHtml(p.name)}${p.published === false ? ' (hidden)' : ''}</option>`
  ).join('');

  let calendarStyles = '';
  let calendarJs = '';
  let adminExtraJs = '';
  let adminExtraCss = '';
  try {
    adminExtraJs = fs.readFileSync(path.join(ROOT_DIR, 'admin', 'admin-extra.js'), 'utf-8');
    adminExtraCss = fs.readFileSync(path.join(ROOT_DIR, 'admin', 'admin-extra.css'), 'utf-8');
  } catch (e) { console.error('Admin extras missing:', e.message); }
  try {
    const stylesCss = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf-8');
    calendarJs = fs.readFileSync(path.join(ROOT_DIR, 'calendar.js'), 'utf-8');
    const startIdx = stylesCss.indexOf('/* Tab: Calendar styling */');
    const endIdx = stylesCss.indexOf('/* Booking Action Area */');
    if (startIdx !== -1 && endIdx !== -1) {
      calendarStyles = stylesCss.substring(startIdx, endIdx);
    }
  } catch(e) {}

  res.send(`<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>VolGO Homestay — Booking Admin</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@300;400;500;600;700;800&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          colors: {
            brand: {
              50: '#fdfbf6',
              100: '#f9f5e8',
              200: '#f2e8cc',
              300: '#ebd7a7',
              400: '#e0c075',
              500: '#d6af37',
              600: '#be962b',
              700: '#9b7524',
              800: '#7e5e23',
              900: '#694e20',
            },
            surface: {
              DEFAULT: '#11131a',
              card: '#161924',
              cardHover: '#1c202e',
              input: '#1d2130',
              border: 'rgba(255, 255, 255, 0.08)',
              borderLight: 'rgba(255, 255, 255, 0.15)',
            }
          },
          fontFamily: {
            sans: ['"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
          }
        }
      }
    }
  </script>
  <script>window.homestaysData = ${JSON.stringify(properties).replace(/</g, '\\u003c')};</script>
  <style>
    ${calendarStyles}
    #adminCalendar .selection-summary, #adminCalendar .guest-selector-container { display: none !important; }
    ${adminExtraCss}
    *, *::before, *::after { box-sizing: border-box; }

    :root {
      --bg: #090a0f;
      --surface: #12141c;
      --border: rgba(255, 255, 255, 0.08);
      --accent: #d6af37;
      --accent2: #e0c075;
      --text: #f4f4f5;
      --muted: #a1a1aa;
      --danger: #ef4444;
      --success: #10b981;
    }

    body {
      font-family: 'Plus Jakarta Sans', 'Inter', sans-serif;
      background: #090a0f;
      color: #f4f4f5;
      min-height: 100vh;
      margin: 0;
      padding: 0;
      -webkit-font-smoothing: antialiased;
    }

    /* Form controls custom styling matching Tailwind */
    input[type="date"], input[type="text"], input[type="number"], input[type="password"], select {
      width: 100%;
      background: rgba(22, 25, 36, 0.85);
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 12px;
      color: #f4f4f5;
      font-family: inherit;
      font-size: 14px;
      padding: 10px 14px;
      transition: all 0.2s ease;
      outline: none;
    }
    input[type="date"]:focus, input[type="text"]:focus, input[type="number"]:focus, input[type="password"]:focus, select:focus {
      border-color: #d6af37;
      box-shadow: 0 0 0 2px rgba(214, 175, 55, 0.2);
      background: rgba(26, 30, 44, 0.95);
    }
    input[type="date"]::-webkit-calendar-picker-indicator { filter: invert(0.8); cursor: pointer; }
    select option { background: #161924; color: #f4f4f5; }
    label {
      display: block;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: #a1a1aa;
      margin-bottom: 6px;
      font-weight: 600;
    }

    /* Dynamic period row & request cards */
    .period-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: rgba(22, 25, 36, 0.6);
      border: 1px solid rgba(255, 255, 255, 0.07);
      border-radius: 14px;
      padding: 14px 18px;
      margin-bottom: 10px;
      transition: all 0.2s ease;
    }
    .period-row:hover {
      border-color: rgba(214, 175, 55, 0.3);
      background: rgba(22, 25, 36, 0.9);
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.2);
    }
    .period-dates { font-size: 14.5px; font-weight: 600; color: #f4f4f5; }
    .period-duration { font-size: 12.5px; color: #a1a1aa; margin-top: 3px; }
    .period-note { font-size: 12px; color: #d6af37; margin-top: 3px; font-weight: 500; }

    .request-card {
      background: rgba(22, 25, 36, 0.7);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 16px;
      padding: 20px;
      margin-bottom: 14px;
      backdrop-filter: blur(8px);
      transition: all 0.2s ease;
    }
    .request-card:hover {
      border-color: rgba(214, 175, 55, 0.35);
      transform: translateY(-1px);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
    }
    .request-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      padding-bottom: 10px;
    }
    .request-guest { font-weight: 700; font-size: 16px; color: #f4f4f5; }
    .request-prop {
      color: #d6af37;
      font-size: 12px;
      font-weight: 600;
      background: rgba(214, 175, 55, 0.1);
      border: 1px solid rgba(214, 175, 55, 0.2);
      padding: 3px 10px;
      border-radius: 9999px;
    }
    .request-dates { font-size: 14.5px; font-weight: 600; color: #f4f4f5; margin-bottom: 6px; }
    .request-details { font-size: 13px; color: #a1a1aa; margin-bottom: 12px; }
    .request-note {
      font-size: 13px;
      font-style: italic;
      color: #e4e4e7;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.06);
      padding: 12px 14px;
      border-radius: 10px;
      margin-bottom: 16px;
      border-left: 3px solid #d6af37;
    }
    .request-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

    .btn-approve {
      background: #059669;
      color: #fff;
      border: none;
      padding: 8px 16px;
      border-radius: 10px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s;
    }
    .btn-approve:hover { background: #10b981; transform: translateY(-1px); }
    .btn-decline {
      background: rgba(239, 68, 68, 0.1);
      color: #f87171;
      border: 1px solid rgba(239, 68, 68, 0.25);
      padding: 8px 14px;
      border-radius: 10px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      transition: all 0.15s;
    }
    .btn-decline:hover { background: rgba(239, 68, 68, 0.2); border-color: #ef4444; }
    .btn-whatsapp {
      background: #25d366;
      color: #fff;
      border: none;
      padding: 8px 16px;
      border-radius: 10px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s;
    }
    .btn-whatsapp:hover { background: #22c35e; transform: translateY(-1px); }
    .btn-delete {
      background: rgba(239, 68, 68, 0.1);
      border: 1px solid rgba(239, 68, 68, 0.25);
      color: #f87171;
      border-radius: 9px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s;
    }
    .btn-delete:hover { background: rgba(239, 68, 68, 0.2); border-color: #ef4444; color: #fff; }

    .btn-primary {
      background: linear-gradient(135deg, #d6af37, #be962b);
      color: #090a0f;
      font-weight: 700;
      border-radius: 12px;
      padding: 10px 20px;
      font-size: 13.5px;
      cursor: pointer;
      border: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      box-shadow: 0 4px 16px rgba(214, 175, 55, 0.2);
      transition: all 0.2s ease;
    }
    .btn-primary:hover {
      background: linear-gradient(135deg, #e0c075, #d6af37);
      transform: translateY(-1px);
      box-shadow: 0 6px 20px rgba(214, 175, 55, 0.3);
    }
    .empty-state {
      text-align: center;
      padding: 36px 20px;
      color: #71717a;
      font-size: 13.5px;
      font-style: italic;
    }

    #toast {
      position: fixed;
      bottom: 32px;
      right: 32px;
      background: #161924;
      border: 1px solid rgba(214, 175, 55, 0.3);
      border-radius: 14px;
      padding: 14px 22px;
      font-size: 14px;
      font-weight: 600;
      opacity: 0;
      transform: translateY(15px);
      transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
      z-index: 9999;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
      pointer-events: none;
    }
    #toast.show { opacity: 1; transform: translateY(0); }
    #toast.success { border-color: #10b981; color: #34d399; }
    #toast.error { border-color: #ef4444; color: #f87171; }
  </style>
</head>
<body class="bg-[#090a0f] text-zinc-100 font-sans min-h-screen">

<!-- Secure Login Panel Overlay -->
<div id="loginOverlay" style="display: none;" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#090a0f] bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(214,175,55,0.18),rgba(255,255,255,0))]">
  <div class="w-full max-w-md bg-[#12141c]/90 border border-zinc-800 rounded-3xl p-8 shadow-2xl backdrop-blur-xl">
    <div class="flex flex-col items-center text-center mb-7">
      <img src="/assets/logo/volg-logo-main.webp" alt="VOLGO" class="h-12 w-auto object-contain filter invert opacity-95 mb-3 drop-shadow-[0_0_15px_rgba(214,175,55,0.35)]">
      <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/20">
        <span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span>
        Admin Gateway
      </span>
    </div>
    
    <!-- Step 1: Username & Password -->
    <div id="loginCredentialsForm" class="space-y-4">
      <div class="text-sm font-semibold text-zinc-300 text-center">Sign in with administrator credentials</div>
      <div>
        <label for="adminUserField">Username</label>
        <input type="text" id="adminUserField" placeholder="admin" autocomplete="username">
      </div>
      <div>
        <label for="adminPassField">Password</label>
        <input type="password" id="adminPassField" placeholder="••••••••" autocomplete="current-password">
      </div>
      <div id="loginErrorMsg" class="text-xs text-rose-400 font-medium text-center hidden"></div>
      <button onclick="submitAdminCredentials()" class="btn-primary w-full py-3 mt-2">
        Send Verification Code →
      </button>
    </div>

    <!-- Step 2: 6-digit OTP Code -->
    <div id="loginOtpForm" class="space-y-4 hidden">
      <div class="text-sm font-semibold text-amber-400 text-center">Two-Factor Authentication</div>
      <div class="text-xs text-zinc-400 text-center">We sent a 6-digit verification code to your email inbox.</div>
      <div>
        <label for="adminOtpField" class="text-center">6-Digit Code</label>
        <input type="text" id="adminOtpField" placeholder="••••••" maxlength="6" class="text-center tracking-[8px] font-bold text-xl">
      </div>
      <div id="otpErrorMsg" class="text-xs text-rose-400 font-medium text-center hidden"></div>
      <button onclick="submitMfaOtp()" class="btn-primary w-full py-3">
        Verify & Authorize
      </button>
      <button onclick="goBackToLogin()" class="w-full py-2.5 rounded-xl border border-zinc-700 text-zinc-400 hover:text-zinc-200 text-xs font-medium transition-all">
        Back to Login
      </button>
    </div>
  </div>
</div>

<!-- Main Application Wrap -->
<div id="appContainer" style="display: none;" class="min-h-screen bg-[#090a0f] text-zinc-100 flex flex-col lg:flex-row antialiased">

  <!-- Desktop & Mobile Sidebar -->
  <aside class="w-full lg:w-64 bg-[#10121a] border-b lg:border-b-0 lg:border-r border-zinc-800/80 flex flex-col flex-shrink-0 z-30">
    <!-- Brand Header -->
    <div class="h-16 px-5 flex items-center justify-between border-b border-zinc-800/80">
      <div class="flex items-center gap-3">
        <img src="/assets/logo/volg-logo-main.webp" alt="VOLGO" class="h-7 w-auto object-contain filter invert opacity-90">
        <span class="text-[11px] font-bold uppercase tracking-wider text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded-md">Admin</span>
      </div>
      <button type="button" onclick="submitAdminLogout()" class="lg:hidden px-2.5 py-1.5 rounded-lg text-xs font-semibold text-rose-400 bg-rose-500/10 border border-rose-500/20">
        🚪 Sign Out
      </button>
    </div>

    <!-- Navigation Tabs -->
    <nav class="p-3 space-y-1.5 flex-1 overflow-x-auto lg:overflow-y-auto flex lg:flex-col">
      <button type="button" id="nav-overview" onclick="switchAdminTab('overview')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-amber-400 bg-amber-500/10 border border-amber-500/20 transition-all">
        <span>📊</span><span>Overview</span>
      </button>
      <button type="button" id="nav-requests" onclick="switchAdminTab('requests')" class="flex-shrink-0 lg:w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <div class="flex items-center gap-3">
          <span>📥</span><span>Pending Requests</span>
        </div>
        <span id="pendingBadge" class="hidden text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-500 text-white">0</span>
      </button>
      <button type="button" id="nav-stays" onclick="switchAdminTab('stays')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <span>🏡</span><span>Stay Details</span>
      </button>
      <button type="button" id="nav-pricing" onclick="switchAdminTab('pricing')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <span>💰</span><span>Pricing & Promos</span>
      </button>
      <button type="button" id="nav-blocks" onclick="switchAdminTab('blocks')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <span>📅</span><span>Block Dates</span>
      </button>
      <button type="button" id="nav-sync" onclick="switchAdminTab('sync')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <span>🔄</span><span>iCal Sync</span>
      </button>
      <button type="button" id="nav-settings" onclick="switchAdminTab('settings')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <span>⚙️</span><span>Website Settings</span>
      </button>
      <button type="button" id="nav-audit" onclick="switchAdminTab('audit')" class="flex-shrink-0 lg:w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-medium text-sm text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/50 transition-all">
        <span>🛡️</span><span>Audit Logs</span>
      </button>
    </nav>

    <!-- Sidebar Bottom Info -->
    <div class="hidden lg:block p-4 border-t border-zinc-800/80 space-y-2">
      <a href="/" target="_blank" class="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-medium text-zinc-400 hover:text-amber-400 hover:bg-zinc-800/50 border border-zinc-800 transition-all">
        <span>👁️ View Live Website</span>
      </a>
      <button onclick="submitAdminLogout()" class="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-rose-400 hover:bg-rose-500/10 border border-rose-500/20 transition-all">
        <span>🚪 Sign Out</span>
      </button>
    </div>
  </aside>

  <!-- Main Content Column -->
  <div class="flex-1 flex flex-col min-w-0">
    <!-- Top Bar Header -->
    <header class="h-16 px-6 bg-[#10121a]/90 backdrop-blur-md border-b border-zinc-800/80 sticky top-0 z-20 flex items-center justify-between gap-4">
      <div>
        <h1 id="currentTabTitle" class="text-sm lg:text-base font-bold text-zinc-100 tracking-tight">Executive Dashboard & Overview</h1>
        <p class="text-[11px] text-zinc-500 hidden sm:block">VolGO Homestay Booking & Availability Operations</p>
      </div>

      <!-- Header Actions -->
      <div class="flex items-center gap-3">
        <!-- Property Switcher -->
        <div class="flex items-center gap-2 bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-1.5 shadow-sm">
          <label for="propertySelect" class="text-[10.5px] font-bold uppercase tracking-wider text-amber-400 m-0">Stay:</label>
          <select id="propertySelect" onchange="window.onAdminPropertyChange()" class="bg-transparent text-xs font-semibold text-zinc-100 outline-none cursor-pointer pr-2 border-0 p-0">
            ${propertyOptions}
          </select>
        </div>

        <!-- Add Stay Button -->
        <button type="button" id="addStayBtn" class="bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-400 text-xs font-semibold px-3 py-2 rounded-xl transition-all flex items-center gap-1.5 whitespace-nowrap">
          <span>＋ Add Stay</span>
        </button>

        <!-- Test Alert Sound -->
        <button onclick="testNotificationSystem()" title="Test Alert Bell & Sound" class="p-2 rounded-xl text-zinc-400 hover:text-amber-400 hover:bg-zinc-800/80 border border-zinc-800 transition-all">
          🔔
        </button>
      </div>
    </header>

    <!-- Main Content Tab Containers -->
    <main class="flex-1 p-4 lg:p-8 max-w-7xl w-full mx-auto space-y-6">

      <!-- System Notifications Alert Banner -->
      <div id="systemNotificationsCard" class="hidden p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 space-y-2">
        <div class="flex items-center gap-2 font-bold text-sm text-rose-400">
          <span>⚠️ System Warnings</span>
        </div>
        <div id="systemNotificationsList" class="space-y-2 text-xs"></div>
      </div>

      <!-- VIEW: OVERVIEW -->
      <div id="view-overview" class="space-y-6">
        <!-- 4 KPI Stat Widgets -->
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-5 shadow-lg relative overflow-hidden">
            <div class="flex items-center justify-between text-zinc-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>Managed Stays</span>
              <span class="text-base">🏡</span>
            </div>
            <div id="statStaysCount" class="text-2xl lg:text-3xl font-extrabold text-zinc-100">${properties.filter(p => p && p.published !== false).length}</div>
            <div class="text-[11px] text-zinc-500 mt-1">Active property inventory</div>
          </div>

          <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-5 shadow-lg relative overflow-hidden cursor-pointer hover:border-amber-500/30 transition-all" onclick="switchAdminTab('requests')">
            <div class="flex items-center justify-between text-zinc-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>Pending Requests</span>
              <span class="text-base">📥</span>
            </div>
            <div id="statPendingCount" class="text-2xl lg:text-3xl font-extrabold text-amber-400">0</div>
            <div class="text-[11px] text-amber-500/80 mt-1">Awaiting approval / contact</div>
          </div>

          <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-5 shadow-lg relative overflow-hidden cursor-pointer hover:border-zinc-700 transition-all" onclick="switchAdminTab('blocks')">
            <div class="flex items-center justify-between text-zinc-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>Blocked Dates</span>
              <span class="text-base">📅</span>
            </div>
            <div id="statPeriodsCount" class="text-2xl lg:text-3xl font-extrabold text-zinc-100">0</div>
            <div class="text-[11px] text-zinc-500 mt-1">Manual & booked ranges</div>
          </div>

          <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-5 shadow-lg relative overflow-hidden cursor-pointer hover:border-zinc-700 transition-all" onclick="switchAdminTab('sync')">
            <div class="flex items-center justify-between text-zinc-400 text-xs font-semibold uppercase tracking-wider mb-2">
              <span>Sync Feeds</span>
              <span class="text-base">🔄</span>
            </div>
            <div id="statFeedsCount" class="text-2xl lg:text-3xl font-extrabold text-emerald-400">0</div>
            <div class="text-[11px] text-zinc-500 mt-1">iCal channels connected</div>
          </div>
        </div>

        <!-- 2-Column Overview Workspace -->
        <div class="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          <!-- Left: Recent Pending Requests -->
          <div class="lg:col-span-2 bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl">
            <div class="flex items-center justify-between mb-5">
              <div>
                <h2 class="text-sm font-bold uppercase tracking-wider text-amber-400">Booking Inquiries</h2>
                <p class="text-xs text-zinc-500">Guests requesting stay reservations</p>
              </div>
              <button onclick="switchAdminTab('requests')" class="text-xs font-semibold text-amber-400 hover:text-amber-300">
                View All →
              </button>
            </div>
            <div id="pendingListOverview">
              <div class="empty-state">Loading booking inquiries...</div>
            </div>
          </div>

          <!-- Right: Visual Calendar Host -->
          <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-4">
            <div class="flex items-center justify-between">
              <h2 class="text-sm font-bold uppercase tracking-wider text-amber-400">Availability Map</h2>
              <button onclick="switchAdminTab('blocks')" class="text-xs font-semibold text-zinc-400 hover:text-zinc-200">
                Manage Blocks →
              </button>
            </div>
            <select id="adminCalRoomSelect" class="hidden bg-zinc-900 border border-zinc-700 text-zinc-200 text-xs rounded-lg px-2.5 py-1.5 w-full"></select>
            <div id="adminCalendarOverviewHost" class="overflow-hidden flex justify-center">
              <div id="adminCalendar"></div>
            </div>
          </div>
        </div>
      </div>

      <!-- VIEW: REQUESTS -->
      <div id="view-requests" class="hidden space-y-6">
        <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl">
          <div class="flex items-center justify-between mb-6">
            <div>
              <h2 class="text-base font-bold text-zinc-100">All Pending Booking Requests</h2>
              <p class="text-xs text-zinc-400">Review guest details, verify dates, contact via WhatsApp or approve instantly.</p>
            </div>
          </div>
          <div id="pendingList">
            <div class="empty-state">Loading requests...</div>
          </div>
        </div>
      </div>

      <!-- VIEW: STAYS -->
      <div id="view-stays" class="hidden space-y-6">
        <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl" id="stayEditorCard">
          <div class="flex items-center justify-between mb-6 border-b border-zinc-800/80 pb-4">
            <div>
              <h2 class="text-base font-bold text-zinc-100">Stay Details & Website Presentation</h2>
              <p class="text-xs text-zinc-400">Edit titles, description, bedrooms, amenities, and photo galleries.</p>
            </div>
          </div>
          <div id="stayEditor">
            <div class="empty-state">Loading stay details...</div>
          </div>
        </div>
      </div>

      <!-- VIEW: PRICING -->
      <div id="view-pricing" class="hidden space-y-6">
        <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl" id="pricingSettingsCard">
          <div class="border-b border-zinc-800/80 pb-4 mb-6">
            <h2 class="text-base font-bold text-zinc-100">Pricing Settings & Rates</h2>
            <p class="text-xs text-zinc-400">Base night rates, weekend surcharges, promo discount codes, and room breakdown.</p>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-5 mb-6">
            <div>
              <label for="weekdayPrice">Weekday Price (per night)</label>
              <input type="number" id="weekdayPrice" placeholder="e.g. 5000">
            </div>
            <div>
              <label for="weekendPrice">Weekend Price (Fri & Sat night)</label>
              <input type="number" id="weekendPrice" placeholder="e.g. 6500">
            </div>
          </div>

          <!-- Minimum Price Floors -->
          <div class="border-t border-zinc-800/80 pt-5 mb-6">
            <h3 class="text-xs font-bold uppercase tracking-wider text-amber-400 mb-3">Minimum Price Floors (Never drop below)</h3>
            <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label for="minWeekdayPrice">Min Weekday Price (₹)</label>
                <input type="number" id="minWeekdayPrice" placeholder="e.g. 2500">
              </div>
              <div>
                <label for="minWeekendPrice">Min Weekend Price (₹)</label>
                <input type="number" id="minWeekendPrice" placeholder="e.g. 3200">
              </div>
              <div>
                <label for="minWeeklyPrice">Min Weekly Price (₹ / 7 nights)</label>
                <input type="number" id="minWeeklyPrice" placeholder="e.g. 16000">
              </div>
            </div>
          </div>

          <!-- Future Date Multi-Select Pricing Calendar -->
          <div class="border-t border-zinc-800/80 pt-5 mb-6" hidden style="display:none">
            <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h3 class="text-xs font-bold uppercase tracking-wider text-amber-400">Future Date Custom Pricing</h3>
                <p class="text-[11px] text-zinc-400 mt-0.5">Click one or multiple future dates on the calendar, then assign a custom nightly price.</p>
              </div>
              <div class="flex items-center gap-2">
                <button type="button" onclick="shiftPricingCalMonth(-1)" class="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold">◀</button>
                <span id="pricingCalMonthLabel" class="text-xs font-bold text-zinc-200 min-w-[120px] text-center">Month</span>
                <button type="button" onclick="shiftPricingCalMonth(1)" class="px-2.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold">▶</button>
              </div>
            </div>

            <div class="grid grid-cols-7 gap-1.5 text-center text-[11px] font-bold text-zinc-500 mb-2">
              <div>Sun</div><div>Mon</div><div>Tue</div><div>Wed</div><div>Thu</div><div>Fri</div><div>Sat</div>
            </div>
            <div id="pricingCalendarGrid" class="grid grid-cols-7 gap-1.5 mb-4"></div>

            <div class="flex flex-wrap items-end gap-3 bg-zinc-900/60 border border-zinc-800/80 rounded-xl p-4">
              <div class="flex-1 min-w-[160px]">
                <label for="customDatePrice">Price for Selected Dates (₹)</label>
                <input type="number" id="customDatePrice" placeholder="e.g. 4500">
              </div>
              <button type="button" onclick="applySelectedDatesPrice()" class="px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-bold text-xs transition-all">
                Apply to Selected (<span id="selectedDatesCount">0</span>)
              </button>
              <button type="button" onclick="clearSelectedDatesPrice()" class="px-3.5 py-2.5 rounded-xl border border-zinc-700 hover:bg-zinc-800 text-zinc-300 font-semibold text-xs transition-all">
                Clear Overrides
              </button>
            </div>
          </div>

          <!-- Active Promo Codes -->
          <div class="border-t border-zinc-800/80 pt-6 mb-6">
            <h3 class="text-xs font-bold uppercase tracking-wider text-amber-400 mb-4">Active Promo Codes</h3>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
              <div>
                <label for="newPromoCode">New Promo Code</label>
                <input type="text" id="newPromoCode" placeholder="e.g. SUMMER20" class="uppercase" oninput="this.value = this.value.toUpperCase()">
              </div>
              <div>
                <label for="newPromoDiscount">Discount Percentage (%)</label>
                <input type="number" id="newPromoDiscount" placeholder="e.g. 20">
              </div>
            </div>
            <div class="grid grid-cols-1 md:grid-cols-3 gap-4 items-end mb-4">
              <div>
                <label for="newPromoFrom">Active From</label>
                <input type="date" id="newPromoFrom">
              </div>
              <div>
                <label for="newPromoTo">Active To</label>
                <input type="date" id="newPromoTo">
              </div>
              <div>
                <button class="btn-primary w-full h-[42px]" onclick="addPromo()">⊕ Add Promo</button>
              </div>
            </div>
            <div id="promoListContainer" class="space-y-2 mt-4">
              <!-- Rendered dynamically -->
            </div>
          </div>

          <div id="pricingExtras" class="border-t border-zinc-800/80 pt-4"></div>

          <button class="btn-primary w-full py-3 mt-6 text-sm" onclick="updatePricing()">
            💾 Save All Pricing & Promos
          </button>
        </div>
      </div>

      <!-- VIEW: BLOCKS & CALENDAR -->
      <div id="view-blocks" class="hidden space-y-6">
        <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <!-- Manual Block Form -->
          <div class="lg:col-span-5 bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-4">
            <div class="border-b border-zinc-800/80 pb-3">
              <h2 class="text-base font-bold text-zinc-100">Manual Date Blocking</h2>
              <p class="text-xs text-zinc-400">Lock dates for direct booking, renovation, or offline reservations.</p>
            </div>
            <div class="grid grid-cols-2 gap-4">
              <div>
                <label for="fromDate">Check-in Date</label>
                <input type="date" id="fromDate">
              </div>
              <div>
                <label for="toDate">Check-out Date</label>
                <input type="date" id="toDate">
              </div>
            </div>
            <div id="blockUnitsBlock"></div>
            <div>
              <label for="noteInput">Note (optional reference)</label>
              <input type="text" id="noteInput" placeholder="e.g. Family from Chennai, 3 nights">
            </div>
            <button class="btn-primary w-full py-3 text-sm" onclick="addPeriod()">
              ⊕ Block These Dates
            </button>
          </div>

          <!-- Currently Blocked List -->
          <div class="lg:col-span-7 bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-4">
            <div class="border-b border-zinc-800/80 pb-3 flex items-center justify-between">
              <div>
                <h2 class="text-base font-bold text-zinc-100">Currently Blocked Periods</h2>
                <p class="text-xs text-zinc-400">Active reservation locks on the selected stay.</p>
              </div>
            </div>
            <div id="periodsList">
              <div class="empty-state">Loading...</div>
            </div>
          </div>
        </div>
      </div>

      <!-- VIEW: SYNC -->
      <div id="view-sync" class="hidden space-y-6">
        <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-6">
          <div class="border-b border-zinc-800/80 pb-4">
            <h2 class="text-base font-bold text-zinc-100">External Calendar Sync (iCal)</h2>
            <p class="text-xs text-zinc-400">Connect Airbnb, Vrbo, Booking.com external calendar feeds with two-way auto sync.</p>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
            <div>
              <label for="feedName">Platform Name</label>
              <input type="text" id="feedName" placeholder="e.g. Airbnb">
            </div>
            <div id="feedRoomWrap" class="hidden">
              <label for="feedRoom">Room / Unit</label>
              <select id="feedRoom" class="bg-zinc-900 border border-zinc-700 text-zinc-200 rounded-lg px-3 py-2 w-full"></select>
            </div>
            <div class="md:col-span-2">
              <label for="feedUrl">iCal Feed URL</label>
              <input type="text" id="feedUrl" placeholder="https://www.airbnb.com/calendar/ical/...">
            </div>
          </div>
          <button class="btn-primary" onclick="addExternalIcal()">
            ⊕ Add & Sync Calendar Feed
          </button>

          <div class="border-t border-zinc-800/80 pt-6">
            <div class="flex items-center justify-between mb-4">
              <h3 class="text-xs font-bold uppercase tracking-wider text-amber-400">Configured Calendars</h3>
              <span class="text-xs text-zinc-500">Auto-syncs every 5 minutes</span>
            </div>
            <div id="feedsList" class="space-y-2">
              <div class="empty-state">Loading external feeds...</div>
            </div>
          </div>
        </div>
      </div>

      <!-- VIEW: AUTO-SYNC REPORT -->
      <div id="view-sync-report" class="hidden space-y-6">
        <div id="icalSyncReportCard" class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-3">
          <div class="flex items-center justify-between border-b border-zinc-800/80 pb-3">
            <div>
              <h3 class="text-sm font-bold text-zinc-100">Live Auto-Sync Report (Every 1 Minute)</h3>
              <p class="text-xs text-zinc-400">Tracks whether each stay's external iCal feeds synced successfully.</p>
            </div>
            <span id="icalReportLastRun" class="text-xs text-amber-400 font-semibold">Waiting...</span>
          </div>
          <div id="icalSyncReportBody" class="space-y-2 text-xs text-zinc-300">
            <div class="empty-state">Running initial sync check...</div>
          </div>
        </div>
      </div>

      <!-- VIEW: SETTINGS -->
      <div id="view-settings" class="hidden space-y-6">
        <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-4">
          <div class="border-b border-zinc-800/80 pb-4">
            <h2 class="text-base font-bold text-zinc-100">Website Global Settings</h2>
            <p class="text-xs text-zinc-400">Contact telephone number, WhatsApp lines, and website hero background photography.</p>
          </div>
          <div id="siteSettingsBody">
            <div class="empty-state">Loading settings...</div>
          </div>
        </div>
      </div>

      <!-- VIEW: AUDIT -->
      <div id="view-audit" class="hidden space-y-6">
        <div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-4">
          <div class="border-b border-zinc-800/80 pb-4 flex items-center justify-between">
            <div>
              <h2 class="text-base font-bold text-zinc-100">Security & Action Audit Logs</h2>
              <p class="text-xs text-zinc-400">Comprehensive audit record of administrator sign-ins, booking approvals, and stay modifications.</p>
            </div>
            <button onclick="loadAuditLogs()" class="btn-delete" style="color:var(--text); border-color:var(--border);">
              🔄 Refresh Logs
            </button>
          </div>
          <div id="auditLogList" class="max-h-[500px] overflow-y-auto space-y-2 pr-2">
            <div class="empty-state">Loading audit logs...</div>
          </div>
        </div>
      </div>

    </main>
  </div>
</div>

<div id="toast"></div>

<script>
  ${calendarJs}
  function showToast(msg, type = 'success') {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'show ' + type;
    setTimeout(() => { t.className = ''; }, 3000);
  }

  function nights(from, to) {
    const ms = new Date(to) - new Date(from);
    const n  = Math.round(ms / 86400000);
    return n === 1 ? '1 night' : n + ' nights';
  }

  function fmtDate(str) {
    if (!str) return '';
    const parts = str.split('-');
    if (parts.length === 3) {
      const [y, m, d] = parts.map(Number);
      return new Date(y, m - 1, d).toLocaleDateString('en-IN', {
        day: 'numeric', month: 'short', year: 'numeric'
      });
    }
    return str;
  }

  function getPropertyId() { return document.getElementById('propertySelect').value; }
  (function restoreSelectedStay() {
    try {
      const saved = localStorage.getItem('volgo_admin_selected_stay');
      const sel = document.getElementById('propertySelect');
      if (saved && sel && Array.from(sel.options).some(o => o.value === saved)) {
        sel.value = saved;
      }
    } catch (_) {}
  })();
  (async function ensurePropertyOptions() {
    const sel = document.getElementById('propertySelect');
    if (sel && sel.options.length === 0) {
      try {
        const res = await fetch('/api/homestays');
        const list = await res.json();
        if (Array.isArray(list) && list.length) {
          sel.innerHTML = list.map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
          window.allHomestays = list;
          if (typeof window.onAdminPropertyChange === 'function') window.onAdminPropertyChange();
        }
      } catch (_) {}
    }
  })();
  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  let pendingDataCache = [];
  
  async function loadPendingRequests() {
    const res = await fetch('/api/pending-requests');
    const requests = await res.json();
    pendingDataCache = requests;
    const list = document.getElementById('pendingList');
    const overviewList = document.getElementById('pendingListOverview');
    const statPending = document.getElementById('statPendingCount');
    const pendingBadge = document.getElementById('pendingBadge');

    if (statPending) statPending.textContent = requests.length;
    if (pendingBadge) {
      pendingBadge.textContent = requests.length;
      if (requests.length > 0) {
        pendingBadge.classList.remove('hidden');
      } else {
        pendingBadge.classList.add('hidden');
      }
    }
    
    if (!requests.length) {
      const emptyMsg = '<div class="p-8 text-center text-zinc-500 text-sm">No pending booking inquiries right now.</div>';
      if (list) list.innerHTML = emptyMsg;
      if (overviewList) overviewList.innerHTML = emptyMsg;
      return;
    }
    
    list.innerHTML = requests.map(r => {
      const wNumber = r.guestPhone.replace(/[^+\d]/g, '');
      const d1 = fmtDate(r.checkIn);
      const d2 = fmtDate(r.checkOut);
      
      const overlapBadge = r.hasOverlap ? '<div style="color:var(--danger); font-size:12px; font-weight:600; margin-bottom:8px;">⚠️ Overlaps with another pending request!</div>' : '';
      
      return \`
        <div class="request-card">
          <div class="request-header">
            <div>
              <span class="request-guest">\${esc(r.guestName)}</span>
              <span style="font-size:11px; color:var(--muted); margin-left:8px;">\${r.id || ''}</span>
            </div>
            <span class="request-prop">\${esc(r.homestayName)}</span>
          </div>
          \${overlapBadge}
          <div class="request-dates">\${d1} → \${d2}</div>
          <div class="request-details">\${r.unitsLabel ? '<strong style="color:var(--text)">' + esc(r.unitsLabel) + '</strong> · ' : ''}\${r.totalAmount ? '₹' + Number(r.totalAmount).toLocaleString('en-IN') + ' · ' : ''}\${r.adults} Adults, \${r.children} Children | Phone: \${esc(r.guestPhone)}</div>
          \${r.note ? \`<div class="request-note">"\${esc(r.note)}"</div>\` : ''}
          <div class="request-actions">
            <button class="btn-approve" id="approve-\${r.id}" onclick="approveRequest('\${r.id}', this)">Approve</button>
            <button class="btn-decline" id="decline-\${r.id}" onclick="declineRequest('\${r.id}', this)">Decline</button>
            <a class="btn-whatsapp" href="https://wa.me/\${wNumber}?text=\${encodeURIComponent('Hi ' + r.guestName + ', regarding your booking at ' + r.homestayName + '...')}" target="_blank">WhatsApp</a>
            <a href="tel:\${wNumber}" style="padding: 10px; border-radius: 8px; border: 1px solid var(--border); color: var(--text); text-decoration: none; font-size: 13px;">Call</a>
          </div>
        </div>
      \`;
    }).join('');
    if (overviewList) overviewList.innerHTML = list.innerHTML;
  }
  
  async function approveRequest(id, btn) {
    const reqObj = pendingDataCache.find(r => r.id === id);
    if (!reqObj) return;
    const d1 = new Date(reqObj.checkInMs).toLocaleDateString();
    const d2 = new Date(reqObj.checkOutMs).toLocaleDateString();
    const msg = 'Confirm Booking?\\n\\nGuest: ' + reqObj.guestName + '\\nDates: ' + d1 + ' - ' + d2 + '\\n\\nThis action will block these dates.';
    if (!confirm(msg)) return;
    
    const orig = btn.textContent;
    btn.textContent = '...'; btn.disabled = true;
    const res = await fetch('/api/approve-request/' + id, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: !!window._forceApproveReq })
    });
    window._forceApproveReq = false;
    if (res.ok) { showToast('Approved!'); loadPendingRequests(); loadPeriods(); }
    else { 
      const err = await res.json();
      btn.textContent = orig; btn.disabled = false; 
      if (err.error === 'ICAL_SYNC_WARNING' && confirm(err.msg)) {
        window._forceApproveReq = true;
        return approveRequest(id, btn);
      }
      alert(err.error || 'Error'); 
    }
  }
  
  async function declineRequest(id, btn) {
    if (!confirm('Decline?')) return;
    const orig = btn.textContent;
    btn.textContent = '...'; btn.disabled = true;
    const res = await fetch('/api/decline-request/' + id, { method: 'DELETE' });
    if (res.ok) { showToast('Declined'); loadPendingRequests(); }
    else { btn.textContent = orig; btn.disabled = false; }
  }

  async function loadPeriods() {
    const pid = getPropertyId();
    if (!pid) return;
    if (!(window.homestaysData && window.homestaysData.length)) {
      try { window.homestaysData = await (await fetch('/api/homestays')).json(); } catch (_) {}
    }
    const res = await fetch('/api/periods/' + pid);
    const periods = await res.json();
    const list = document.getElementById('periodsList');
    const statPeriods = document.getElementById('statPeriodsCount');
    const todayIso = new Date().toISOString().slice(0, 10);
    if (statPeriods) statPeriods.textContent = periods.filter(p => !p.end || p.end >= todayIso).length;

    if (!periods.length) {
      list.innerHTML = '<div class="empty-state">No dates blocked yet.</div>';
    }

    // Group identical periods for display
    const displayGroups = [];
    periods.forEach((p, index) => {
      // Only merge if they are external and have exactly identical dates
      const existing = displayGroups.find(g => g.from === p.from && g.to === p.to && g.external === p.external);
      if (existing && p.external) { 
        if (p.note && !existing.note.includes(p.note)) {
          // Clean up the "[Auto]" prefix if it's repeated to keep it readable
          const cleanNote = p.note.replace('[Auto] ', '');
          existing.note += ' + ' + cleanNote;
        }
      } else {
        displayGroups.push({ ...p, originalIndex: index });
      }
    });
    const uniqueDays = new Set();
    periods.forEach(p => {
      const d = new Date(p.from);
      const end = new Date(p.to);
      while (d < end) {
        uniqueDays.add(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'));
        d.setDate(d.getDate() + 1);
      }
    });
    if (statPeriods) statPeriods.textContent = uniqueDays.size;

    list.innerHTML = displayGroups.map(p => {
      const isFinished = new Date(p.to).getTime() < Date.now();
      const finishedStyle = isFinished ? 'opacity: 0.4; filter: grayscale(1);' : '';
      const finishedBadge = isFinished ? '<span style="font-size:11px; padding: 2px 6px; background: rgba(255,255,255,0.1); border-radius:4px; margin-left: 8px;">Completed</span>' : '';
      
      return \`
        <div class="period-row" style="\${finishedStyle}">
          <div>
            <div class="period-dates">\${fmtDate(p.from)} &nbsp;→&nbsp; \${fmtDate(p.to)} \${finishedBadge}</div>
            <div class="period-duration">\${nights(p.from, p.to)}</div>
            \${p.note ? \`<div class="period-note">\${esc(p.note)}</div>\` : ''}
            \${Array.isArray(p.units) ? \`<div class="period-note" style="color:var(--text)">Rooms: \${esc(p.units.map(id => (((window.homestaysData || []).find(s => s.id === getPropertyId()) || {}).rooms || []).find(r => r.id === id)?.name || id).join(', '))}</div>\` : ''}
          </div>
          \${p.external ? '<span style="font-size:12px; color:var(--muted); font-style:italic;">External</span>' : (p.pending ? '<span style="font-size:12px; color:var(--muted); font-style:italic;">Pending request</span>' : \`<button class="btn-delete" onclick="removePeriod(\${p.originalIndex})">Remove</button>\`)}
        </div>
      \`;
    }).join('');

    // Update Visual Calendar (separate calendar per room when stay has rooms)
    const calHost = document.getElementById('adminCalendarOverviewHost');
    const calRoomSel = document.getElementById('adminCalRoomSelect');
    if (calRoomSel) calRoomSel.classList.add('hidden');
    if (!(window.homestaysData && window.homestaysData.length)) {
      try { window.homestaysData = await (await fetch('/api/homestays')).json(); } catch (_) {}
    }
    const curStay = (window.homestaysData || window.allHomestays || []).find(s => s.id === pid);
    const rooms = Array.isArray(curStay?.rooms) ? curStay.rooms : [];
    const feedRoomWrap = document.getElementById('feedRoomWrap');
    const feedRoomSel = document.getElementById('feedRoom');
    if (feedRoomWrap && feedRoomSel) {
      if (rooms.length) {
        if (feedRoomWrap.parentElement) feedRoomWrap.parentElement.classList.add('hidden');
        const mainBtn = feedRoomWrap.parentElement?.nextElementSibling;
        if (mainBtn && mainBtn.tagName === 'BUTTON') mainBtn.classList.add('hidden');
        feedRoomSel.innerHTML = rooms.map(r => '<option value="' + r.id + '">' + r.name + '</option>').join('');
        feedRoomWrap.classList.remove('hidden');
        let perRoomSyncHost = document.getElementById('perRoomSyncSections');
        if (!perRoomSyncHost) {
          perRoomSyncHost = document.createElement('div');
          perRoomSyncHost.id = 'perRoomSyncSections';
          perRoomSyncHost.className = 'space-y-4 mt-4';
          const syncView = document.getElementById('view-sync');
          if (syncView) syncView.appendChild(perRoomSyncHost);
        }
        perRoomSyncHost.innerHTML = rooms.map(r =>
          '<div class="bg-[#12141c] border border-zinc-800/90 rounded-2xl p-6 shadow-xl space-y-4">' +
            '<div class="border-b border-zinc-800/80 pb-3">' +
              '<h3 class="text-sm font-bold text-amber-400">' + r.name + ' — External Calendar Sync (iCal)</h3>' +
            '</div>' +
            '<div class="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">' +
              '<div><label>Platform Name</label><input type="text" id="feedName_' + r.id + '" placeholder="e.g. Airbnb"></div>' +
              '<div class="md:col-span-2"><label>iCal Feed URL</label><input type="text" id="feedUrl_' + r.id + '" placeholder="https://www.airbnb.com/calendar/ical/..."></div>' +
            '</div>' +
            '<button class="btn-primary" data-unit="' + r.id + '" onclick="addExternalIcal(this.dataset.unit)">⊕ Add & Sync ' + r.name + ' Feed</button>' +
          '</div>'
        ).join('');
      } else {
        if (feedRoomWrap.parentElement) feedRoomWrap.parentElement.classList.remove('hidden');
        const mainBtn = feedRoomWrap.parentElement?.nextElementSibling;
        if (mainBtn && mainBtn.tagName === 'BUTTON') mainBtn.classList.remove('hidden');
        feedRoomWrap.classList.add('hidden');
        const perRoomSyncHost = document.getElementById('perRoomSyncSections');
        if (perRoomSyncHost) perRoomSyncHost.innerHTML = '';
      }
    }
    if (calHost && window.HomestayCalendar) {
      if (rooms.length) {
        calHost.className = 'grid grid-cols-1 gap-4';
        calHost.innerHTML = rooms.map(r =>
          '<div class="bg-zinc-900/60 border border-zinc-800 rounded-xl p-3">' +
            '<div class="text-xs font-bold text-amber-400 mb-2 text-center">' + r.name + '</div>' +
            '<div id="adminCal_' + r.id + '"></div>' +
          '</div>'
        ).join('');
        rooms.forEach(r => {
          const roomBlocked = [];
          periods.forEach(p => {
            const units = Array.isArray(p.units) ? p.units : ['whole'];
            if (!units.includes('whole') && !units.includes(r.id)) return;
            const d = new Date(p.from);
            const end = new Date(p.to);
            while (d < end) {
              roomBlocked.push(d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'));
              d.setDate(d.getDate() + 1);
            }
          });
          new HomestayCalendar('adminCal_' + r.id, { bookedDates: roomBlocked });
        });
      } else {
        calHost.className = 'overflow-hidden flex justify-center';
        calHost.innerHTML = '<div id="adminCalendar"></div>';
        const blockedDates = [];
        periods.forEach(p => {
          const d = new Date(p.from);
          const end = new Date(p.to);
          while (d < end) {
            blockedDates.push(d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'));
            d.setDate(d.getDate() + 1);
          }
        });
        window.adminCal = new HomestayCalendar('adminCalendar', { bookedDates: blockedDates });
      }
    }
  }

  async function addPeriod(force = false) {
    const from = document.getElementById('fromDate').value;
    const to = document.getElementById('toDate').value;
    const note = document.getElementById('noteInput').value;
    if (!from || !to) return showToast('Please select dates', 'error');
    
    let url = '/api/periods/' + getPropertyId();
    if (force) url += '?force=true';
    
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, note, units: window.getBlockUnits ? window.getBlockUnits() : 'whole' })
    });
    
    if (res.status === 409) {
      const err = await res.json();
      if (err.error === 'OVERLAP_PENDING') {
        if (confirm(err.msg)) addPeriod(true);
        return;
      }
      return showToast(err.error || 'Conflict', 'error');
    }
    
    if (res.ok) {
      showToast('Dates blocked');
      document.getElementById('fromDate').value = '';
      document.getElementById('toDate').value = '';
      document.getElementById('noteInput').value = '';
      loadPeriods();
    }
  }

  async function removePeriod(index) {
    if (!confirm('Remove this blocked period?')) return;
    const res  = await fetch('/api/periods/' + getPropertyId() + '/' + index, { method: 'DELETE' });
    if (res.ok) {
      showToast('Dates unblocked');
      loadPeriods();
    }
  }

  async function runAutoIcalSyncReport() {
    const body = document.getElementById('icalSyncReportBody');
    const lastRun = document.getElementById('icalReportLastRun');
    if (!body) return;
    try {
      const syncRes = await fetch('/api/external-ical/sync-all?_t=' + Date.now(), { cache: 'no-store' });
      const syncOk = syncRes.ok;
      const syncJson = syncOk ? await syncRes.json().catch(() => ({})) : {};
      const syncList = Array.isArray(syncJson.data) ? syncJson.data : [];
      const stays = window.homestaysData && window.homestaysData.length
        ? window.homestaysData
        : await (await fetch('/api/homestays')).json();
      const rows = await Promise.all((stays || []).map(async (s) => {
        const fromSync = syncList.find(x => x.propertyId === s.id);
        let feeds = fromSync?.feeds || [];
        if (!feeds.length) {
          try {
            const fr = await fetch('/api/external-ical/' + encodeURIComponent(s.id) + '?_t=' + Date.now(), { cache: 'no-store' });
            if (fr.ok) feeds = (await fr.json()).feeds || [];
          } catch (_) {}
        }
        const checkedAt = new Date().toLocaleTimeString();
        const items = feeds.length ? feeds.map(f => {
          const ts = f.lastSync ? new Date(f.lastSync).toLocaleTimeString() : 'Never';
          const ok = f.status === 'Success';
          const httpTag = f.httpStatus ? 'HTTP ' + f.httpStatus : 'HTTP ' + syncRes.status;
          return '<div class="flex items-center justify-between bg-zinc-900/60 border border-zinc-800 rounded-lg px-3 py-2">' +
            '<span class="font-medium text-zinc-200">' + esc(f.name) + '</span>' +
            '<span>Last Check: ' + checkedAt + ' · Last Sync: ' + ts + ' · <span class="text-zinc-400">' + httpTag + '</span> · <b style="color:' + (ok ? '#4ade80' : '#f87171') + '">' + esc(f.status || 'Pending') + '</b></span>' +
          '</div>';
        }).join('') : '<div class="text-xs text-zinc-500 bg-zinc-900/40 border border-zinc-800/60 rounded-lg px-3 py-2">No external iCal feeds configured.</div>';
        return '<div class="space-y-1.5">' +
          '<div class="text-xs font-bold uppercase tracking-wider text-amber-400 pt-2">' + esc(s.name) + '</div>' +
          items +
        '</div>';
      }));
      body.innerHTML = rows.join('') || '<div class="empty-state">No stays found.</div>';
      if (lastRun) lastRun.textContent = 'Last checked: ' + new Date().toLocaleTimeString() + ' (HTTP ' + syncRes.status + ')';
      if (syncOk && typeof loadExternalIcal === 'function') loadExternalIcal();
    } catch (err) {
      body.innerHTML = '<div class="text-red-400">Sync error: ' + esc(err.message) + '</div>';
    }
  }
  runAutoIcalSyncReport();
  setInterval(() => {
    if (!document.hidden) runAutoIcalSyncReport();
  }, 2 * 60 * 1000);

  async function loadExternalIcal() {
    const pid = getPropertyId();
    if (!pid) return;
    const res = await fetch('/api/external-ical/' + pid + '?_t=' + Date.now(), { cache: 'no-store' });
    const list = document.getElementById('feedsList');
    if (!res.ok) { list.innerHTML = '<div class="empty-state">Failed to load</div>'; return; }
    const data = await res.json();
    const feeds = data.feeds || [];
    const statFeeds = document.getElementById('statFeedsCount');
    if (statFeeds) statFeeds.textContent = feeds.length;
    
    let warningsHTML = '';

    if (!feeds.length) {
      list.innerHTML = '<div class="empty-state">No external calendars configured.</div>';
    }
    
    list.innerHTML = feeds.map(f => {
      if (f.warning) {
        warningsHTML += '<div style="background: rgba(224, 85, 85, 0.1); padding: 12px 16px; border-radius: 8px; border: 1px solid var(--danger);">' +
                        '<strong style="color: var(--danger); font-size: 14px;">⚠️ ' + f.name + ' Sync Warning:</strong><br>' +
                        '<span style="color: var(--text); font-size: 13px;">' + f.warning + '</span>' +
                        '</div>';
      }

      const d = f.lastSync ? new Date(f.lastSync).toLocaleString() : 'Never';
      const statusBadge = f.status === 'Success' 
        ? '<span style="color:var(--success)">✓ Success</span>' 
        : (f.status === 'Failed' ? '<span style="color:var(--danger)">❌ Failed</span>' : '<span>⏳ Pending</span>');
        
      return '<div class="period-row" style="opacity: ' + (f.enabled ? '1' : '0.5') + '">' +
               '<div>' +
                 '<div class="period-dates">' + f.name + '</div>' +
                 '<div class="period-duration" style="font-family:monospace; margin-top:5px; font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:250px;">' + f.url + '</div>' +
                 '<div class="period-note">Last Sync: ' + d + ' &nbsp;|&nbsp; ' + statusBadge + '</div>' +
                 (f.warning ? '<div class="period-note" style="color:var(--danger); font-weight:bold; margin-top:5px;">' + f.warning + '</div>' : '') +
               '</div>' +
               '<div style="display:flex; gap:8px;">' +
                 '<button class="btn-delete" style="color:var(--text); border-color:var(--border);" onclick="syncFeed(\\'' + f.id + '\\')">Sync</button>' +
                 '<button class="btn-delete" style="color:var(--text); border-color:var(--border);" onclick="toggleFeed(\\'' + f.id + '\\')">' + (f.enabled ? 'Disable' : 'Enable') + '</button>' +
                 '<button class="btn-delete" onclick="removeFeed(\\'' + f.id + '\\')">Remove</button>' +
                '</div>' +
              '</div>';
    }).join('');

    const systemNotificationsCard = document.getElementById('systemNotificationsCard');
    const systemNotificationsList = document.getElementById('systemNotificationsList');
    if (warningsHTML !== '') {
      systemNotificationsList.innerHTML = warningsHTML;
      systemNotificationsCard.style.display = 'block';
    } else {
      systemNotificationsCard.style.display = 'none';
    }
  }

  async function addExternalIcal(roomUnit) {
    const pid = getPropertyId();
    const name = document.getElementById(roomUnit ? 'feedName_' + roomUnit : 'feedName').value;
    const url = document.getElementById(roomUnit ? 'feedUrl_' + roomUnit : 'feedUrl').value;
    const unitEl = document.getElementById('feedRoom');
    const unit = roomUnit || ((unitEl && !document.getElementById('feedRoomWrap')?.classList.contains('hidden')) ? unitEl.value : 'whole');
    if (!name || !url) return showToast('Please enter a name and URL', 'error');
    
    const btn = event.currentTarget;
    const orig = btn.innerHTML;
    btn.innerHTML = 'Adding...'; btn.disabled = true;
    
    const res = await fetch('/api/external-ical/' + pid + '/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, url, unit })
    });
    
    btn.innerHTML = orig; btn.disabled = false;
    if (res.ok) {
      showToast('Calendar Added & Synced!');
      document.getElementById('feedName').value = '';
      document.getElementById('feedUrl').value = '';
      loadExternalIcal();
      loadPeriods();
    } else {
      const err = await res.json();
      showToast(err.error || 'Failed to add', 'error');
    }
  }

  async function toggleFeed(feedId) {
    await fetch('/api/external-ical/' + getPropertyId() + '/toggle/' + feedId, { method: 'POST' });
    loadExternalIcal();
    loadPeriods();
  }

  async function removeFeed(feedId) {
    if (!confirm('Remove this calendar feed?')) return;
    await fetch('/api/external-ical/' + getPropertyId() + '/' + feedId, { method: 'DELETE' });
    loadExternalIcal();
    loadPeriods();
  }

  async function syncFeed(feedId) {
    showToast('Syncing feed...');
    const res = await fetch('/api/external-ical/' + getPropertyId() + '/sync/' + feedId, { method: 'POST' });
    if (res.ok) {
      showToast('Sync complete!');
      loadExternalIcal();
      loadPeriods();
    } else {
      showToast('Sync failed', 'error');
    }
  }

  let currentPromos = [];

  let currentDateOverrides = {};
  let selectedPricingDates = new Set();
  let pricingCalDate = new Date();
  pricingCalDate.setDate(1);

  function shiftPricingCalMonth(delta) {
    pricingCalDate.setMonth(pricingCalDate.getMonth() + delta);
    renderPricingCalendar();
  }
  window.shiftPricingCalMonth = shiftPricingCalMonth;

  function togglePricingDate(dateStr) {
    if (selectedPricingDates.has(dateStr)) selectedPricingDates.delete(dateStr);
    else selectedPricingDates.add(dateStr);
    const cnt = document.getElementById('selectedDatesCount');
    if (cnt) cnt.textContent = selectedPricingDates.size;
    renderPricingCalendar();
  }
  window.togglePricingDate = togglePricingDate;

  function applySelectedDatesPrice() {
    if (selectedPricingDates.size === 0) return showToast('Select at least one date on the calendar', 'error');
    const val = parseFloat(document.getElementById('customDatePrice').value);
    if (isNaN(val) || val < 0) return showToast('Enter a valid price', 'error');
    selectedPricingDates.forEach(d => { currentDateOverrides[d] = val; });
    selectedPricingDates.clear();
    const cnt = document.getElementById('selectedDatesCount');
    if (cnt) cnt.textContent = '0';
    renderPricingCalendar();
    updatePricing();
  }
  window.applySelectedDatesPrice = applySelectedDatesPrice;

  function clearSelectedDatesPrice() {
    if (selectedPricingDates.size === 0) return showToast('Select dates to clear their overrides', 'error');
    selectedPricingDates.forEach(d => { delete currentDateOverrides[d]; });
    selectedPricingDates.clear();
    const cnt = document.getElementById('selectedDatesCount');
    if (cnt) cnt.textContent = '0';
    renderPricingCalendar();
    updatePricing();
  }
  window.clearSelectedDatesPrice = clearSelectedDatesPrice;

  function renderPricingCalendar() {
    const grid = document.getElementById('pricingCalendarGrid');
    const label = document.getElementById('pricingCalMonthLabel');
    if (!grid || !label) return;

    const year = pricingCalDate.getFullYear();
    const month = pricingCalDate.getMonth();
    label.textContent = pricingCalDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const todayStr = new Date().toISOString().split('T')[0];

    let html = '';
    for (let i = 0; i < firstDay; i++) {
      html += '<div class="h-14 rounded-xl bg-zinc-900/20"></div>';
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const mm = String(month + 1).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      const dateStr = year + '-' + mm + '-' + dd;
      const isPast = dateStr < todayStr;
      const isSelected = selectedPricingDates.has(dateStr);
      const overridePrice = currentDateOverrides[dateStr];

      let cls = 'h-14 rounded-xl border p-1.5 flex flex-col justify-between text-left transition-all ';
      if (isPast) {
        cls += 'border-zinc-800/40 bg-zinc-900/30 text-zinc-600 cursor-not-allowed opacity-50';
      } else if (isSelected) {
        cls += 'border-amber-400 bg-amber-500/20 text-amber-200 cursor-pointer ring-1 ring-amber-400';
      } else if (overridePrice !== undefined) {
        cls += 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300 cursor-pointer hover:border-emerald-400';
      } else {
        cls += 'border-zinc-800 bg-zinc-900/60 text-zinc-300 cursor-pointer hover:border-zinc-600';
      }

      const onclick = isPast ? '' : 'onclick="togglePricingDate(\\'' + dateStr + '\\')"';
      const priceTag = overridePrice !== undefined ? '<span class="text-[10px] font-bold truncate">₹' + Number(overridePrice).toLocaleString('en-IN') + '</span>' : '<span class="text-[10px] text-zinc-500">—</span>';
      html += '<button type="button" ' + onclick + ' class="' + cls + '"><span class="text-xs font-bold">' + d + '</span>' + priceTag + '</button>';
    }
    grid.innerHTML = html;
  }

  function loadPricing() {
    if (window.homestaysData) {
      const pid = getPropertyId();
      const prop = window.homestaysData.find(p => p.id === pid);
      if (prop && prop.pricing) {
        document.getElementById('weekdayPrice').value = prop.pricing.weekday;
        document.getElementById('weekendPrice').value = prop.pricing.weekend;
        document.getElementById('minWeekdayPrice').value = prop.pricing.minWeekday || '';
        document.getElementById('minWeekendPrice').value = prop.pricing.minWeekend || '';
        document.getElementById('minWeeklyPrice').value = prop.pricing.minWeekly || '';
      }
      currentDateOverrides = (prop && prop.dateOverrides) ? JSON.parse(JSON.stringify(prop.dateOverrides)) : {};
      selectedPricingDates.clear();
      const cnt = document.getElementById('selectedDatesCount');
      if (cnt) cnt.textContent = '0';
      renderPricingCalendar();
      currentPromos = [];
      if (prop && prop.promos) {
        currentPromos = JSON.parse(JSON.stringify(prop.promos)).map(p => ({
          ...p,
          from: p.from || '2026-01-01',
          to: p.to || '2030-12-31'
        }));
      } else if (prop && prop.promo && prop.promo.code) { // legacy fallback
        currentPromos = [{
          code: prop.promo.code,
          discount: prop.promo.discount,
          from: '2026-01-01',
          to: '2030-12-31'
        }];
      }
      renderPromos();
    }
  }

  function renderPromos() {
    const container = document.getElementById('promoListContainer');
    if (currentPromos.length === 0) {
      container.innerHTML = '<div class="empty-state" style="padding: 16px;">No promo codes active.</div>';
      return;
    }
    container.innerHTML = currentPromos.map((p, index) => 
      '<div class="period-row">' +
        '<div>' +
          '<div style="font-weight: 600; color: var(--accent); font-size: 15px;">' + p.code + 
            '<span style="color: var(--success); font-size: 13px; margin-left: 8px;">' + p.discount + '% OFF</span>' +
          '</div>' +
          '<div style="font-size: 12px; color: var(--muted); margin-top: 4px;">Active: ' + p.from + ' to ' + p.to + '</div>' +
        '</div>' +
        '<button class="btn-delete" onclick="removePromo(' + index + ')">Remove</button>' +
      '</div>'
    ).join('');
  }

  function addPromo() {
    const codeInput = document.getElementById('newPromoCode');
    const discountInput = document.getElementById('newPromoDiscount');
    const fromInput = document.getElementById('newPromoFrom');
    const toInput = document.getElementById('newPromoTo');
    const code = codeInput.value.trim().toUpperCase();
    const discount = parseFloat(discountInput.value);
    const from = fromInput.value;
    const to = toInput.value;
    
    if (!code || isNaN(discount) || discount <= 0 || discount >= 100) {
      return showToast('Please enter a valid code and discount between 1-99%', 'error');
    }
    if (!from || !to) {
      return showToast('Please select the active period dates', 'error');
    }
    if (from > to) {
      return showToast('From date must be before or equal to To date', 'error');
    }
    if (currentPromos.find(p => p.code.toLowerCase() === code.toLowerCase())) {
      return showToast('Promo code already exists', 'error');
    }
    
    currentPromos.push({ code, discount, from, to });
    codeInput.value = '';
    discountInput.value = '';
    fromInput.value = '';
    toInput.value = '';
    renderPromos();
    updatePricing();
  }

  function removePromo(index) {
    currentPromos.splice(index, 1);
    renderPromos();
    updatePricing();
  }
  
  async function updatePricing() {
    const pid = getPropertyId();
    const weekday = parseFloat(document.getElementById('weekdayPrice').value);
    const weekend = parseFloat(document.getElementById('weekendPrice').value);
    const minWeekday = parseFloat(document.getElementById('minWeekdayPrice').value) || 0;
    const minWeekend = parseFloat(document.getElementById('minWeekendPrice').value) || 0;
    const minWeekly = parseFloat(document.getElementById('minWeeklyPrice').value) || 0;
    
    if (isNaN(weekday) || isNaN(weekend)) {
      return showToast('Please enter valid numeric prices', 'error');
    }
    let extra = {};
    try { extra = window.collectExtraPricing ? window.collectExtraPricing() : {}; }
    catch (err) { return showToast(err.message, 'error'); }
    const pricingBody = { weekday, weekend, minWeekday, minWeekend, minWeekly, dateOverrides: currentDateOverrides, promos: currentPromos, ...extra };
    
    const res = await fetch('/api/homestay/' + pid + '/pricing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pricingBody)
    });
    
    if (res.ok) {
      showToast('Settings updated successfully!');
      if (window.afterPricingSaved) window.afterPricingSaved(pricingBody);
      // Update local data so it stays in sync
      const prop = window.homestaysData.find(p => p.id === pid);
      if (prop) {
        prop.pricing = { weekday, weekend, minWeekday, minWeekend, minWeekly };
        prop.dateOverrides = JSON.parse(JSON.stringify(currentDateOverrides));
        prop.promos = JSON.parse(JSON.stringify(currentPromos));
      }
    } else {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Failed to update settings', 'error');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  //  TAB NAVIGATION & WORKSPACE SWITCHER
  // ─────────────────────────────────────────────────────────────────────────────
  const ADMIN_TABS = {
    overview: { view: 'view-overview', title: 'Dashboard Overview' },
    requests: { view: 'view-requests', title: 'Booking Inquiries & Approvals' },
    stays: { view: 'view-stays', title: 'Homestay Details & Room Specs' },
    pricing: { view: 'view-pricing', title: 'Seasonal Pricing & Promo Codes' },
    blocks: { view: 'view-blocks', title: 'Manual Date Blocks' },
    sync: { view: 'view-sync', title: 'External Calendar Sync (iCal)' },
    settings: { view: 'view-settings', title: 'Website Brand & Contact Settings' },
    audit: { view: 'view-audit', title: 'Security Audit & Activity Logs' }
  };

  function switchAdminTab(tabKey) {
    if (!ADMIN_TABS.admins) ADMIN_TABS.admins = { view: 'tab-admins', title: 'Manage Admins' };
    if (!ADMIN_TABS['sync-report']) ADMIN_TABS['sync-report'] = { view: 'view-sync-report', title: 'Auto-Sync Report' };
    const config = ADMIN_TABS[tabKey] || ADMIN_TABS.overview;
    Object.keys(ADMIN_TABS).forEach(k => {
      const el = document.getElementById(ADMIN_TABS[k].view);
      if (el) el.classList.add('hidden');
      const btn = document.getElementById('nav-' + k);
      if (btn) {
        btn.classList.remove('bg-amber-400/10', 'text-amber-400', 'border-amber-400/30');
        btn.classList.add('text-zinc-400', 'border-transparent');
      }
    });

    const activeEl = document.getElementById(config.view);
    if (activeEl) activeEl.classList.remove('hidden');

    const activeBtn = document.getElementById('nav-' + tabKey);
    if (activeBtn) {
      activeBtn.classList.remove('text-zinc-400', 'border-transparent');
      activeBtn.classList.add('bg-amber-400/10', 'text-amber-400', 'border-amber-400/30');
    }

    const titleEl = document.getElementById('currentTabTitle');
    if (titleEl) titleEl.textContent = config.title;

    if (tabKey === 'audit') loadAuditLogs();
    if (tabKey === 'requests') loadPendingRequests();
    if (tabKey === 'blocks') loadPeriods();
    if (tabKey === 'settings') loadSiteSettings();
    if (tabKey === 'admins') loadAdminUsers();
  }
  window.switchAdminTab = switchAdminTab;

  async function initRolePermissions() {
    try {

      const res = await fetch('/api/admin/me');
      if (!res.ok) return;
      const me = await res.json();
      const perms = Array.isArray(me.permissions) ? me.permissions : ['requests'];
      const isSuper = me.role === 'superadmin';

      // Always enforce exact sidebar tab visibility for sub-admins by element ID
      if (!isSuper) {
        const tabMap = {
          'nav-overview': 'overview',
          'nav-requests': 'requests',
          'nav-stays': 'details',
          'nav-pricing': 'pricing',
          'nav-blocks': 'blocks',
          'nav-sync': 'sync',
          'nav-settings': 'settings',
          'nav-audit': 'audit'
        };
        Object.keys(tabMap).forEach((id) => {
          const el = document.getElementById(id);
          if (!el) return;
          const key = tabMap[id];
          const allowed = key !== 'sync' && key !== 'settings' && (perms.includes(key) || (key === 'details' && perms.includes('stays')));
          el.style.setProperty('display', allowed ? '' : 'none', 'important');
        });
        if (Array.isArray(me.stays) && !me.stays.includes('*')) {
          const sel = document.getElementById('propertySelect');
          if (sel) {
            Array.from(sel.options).forEach((opt) => {
              if (!me.stays.includes(opt.value)) opt.remove();
            });
            if (sel.options.length > 0 && !me.stays.includes(sel.value)) {
              sel.value = sel.options[0].value;
            }
            if (typeof loadPeriods === 'function') loadPeriods();
          }
        }
      }

      try {
        if (typeof window.onAdminPropertyChange === 'function') {
          window.onAdminPropertyChange();
        }
      } catch (_) {}
      // Hide nav buttons not allowed for this admin
      document.querySelectorAll('[onclick*="switchAdminTab("]').forEach((btn) => {
        const m = (btn.getAttribute('onclick') || '').match(/switchAdminTab\('([^']+)'\)/);
        if (!m) return;
        const tab = m[1];
        if (!isSuper && (tab === 'ical' || tab === 'sync' || tab === 'settings')) {
          btn.style.display = 'none';
          return;
        }
        const permKey = tab === 'stays' ? 'details' : tab;
        if (!isSuper && tab !== 'admins' && !perms.includes(tab) && !perms.includes(permKey)) {
          btn.style.display = 'none';
        }
      });

      // Inject "Manage Admins" tab & panel for Super Admin
      if (isSuper && !document.getElementById('tab-admins')) {
        const sampleBtn = document.querySelector('[onclick*="settings"]');
        if (sampleBtn && sampleBtn.parentElement) {
          const adminBtn = document.createElement('button');
          adminBtn.type = 'button';
          adminBtn.id = 'nav-admins';
          adminBtn.className = sampleBtn.className;
          adminBtn.setAttribute('onclick', "switchAdminTab('admins')");
          adminBtn.innerHTML = '<span>🛡️</span> <span>Manage Admins</span>';
          sampleBtn.parentElement.appendChild(adminBtn);
        }
      if (!document.querySelector('[onclick*="sync-report"]')) {
        const sampleBtn2 = document.querySelector('[onclick*="settings"]');
        if (sampleBtn2 && sampleBtn2.parentElement) {
          const syncRepBtn = sampleBtn2.cloneNode(true);
          syncRepBtn.classList.remove('active');
          syncRepBtn.setAttribute('onclick', "switchAdminTab('sync-report')");
          syncRepBtn.innerHTML = '<span>🔄</span> <span>Auto-Sync Report</span>';
          sampleBtn2.parentElement.appendChild(syncRepBtn);
        }
      }
        const settingsTab = document.getElementById((ADMIN_TABS.settings && ADMIN_TABS.settings.view) || 'view-settings');
        if (settingsTab && settingsTab.parentElement) {
          const adminsTab = document.createElement('div');
          adminsTab.id = 'tab-admins';
          adminsTab.className = 'hidden space-y-6';
          adminsTab.innerHTML = '<div id="adminUsersBody" class="space-y-6"></div>';
          settingsTab.parentElement.appendChild(adminsTab);
        }
      }

      // If current tab isn't allowed, switch to first allowed tab
      if (!isSuper && perms.length > 0 && !perms.includes('requests')) {
        switchAdminTab(perms[0]);
      }

      // Restrict sub-admin to their assigned stays only
      const assignedStays = Array.isArray(me.stays) ? me.stays : ['*'];
      if (!isSuper && !assignedStays.includes('*')) {
        // Hide "+ Add Stay" button for sub-admins
        document.querySelectorAll('button').forEach((b) => {
          if ((b.textContent || '').includes('Add Stay')) b.style.display = 'none';
        });
        // Update Managed Stays count to reflect assigned stays only, and hide Sync Feeds (iCal) card
        const feedsCard = document.getElementById('statFeedsCount')?.parentElement;
        if (feedsCard) feedsCard.style.display = 'none';
        document.querySelectorAll('div').forEach((el) => {
          const txt = (el.textContent || '').toLowerCase();
          if (el.children.length >= 2 && txt.includes('managed stays')) {
            const numEl = el.querySelector('.text-2xl, .text-3xl');
            if (numEl) numEl.textContent = String(assignedStays.length);
          }
        });

        const matchesStay = (opt) => {
          const val = (opt.value || '').toLowerCase();
          const txt = (opt.text || '').toLowerCase();
          return assignedStays.some((s) => {
            const sl = String(s).toLowerCase();
            if (val === sl) return true;
            if (sl.includes('eden') && (val.includes('eden') || txt.includes('princess') || txt.includes('eden'))) return true;
            if (sl.includes('first') && (val.includes('first') || txt.includes('white town'))) return true;
            return false;
          });
        };

        const filterPropertySelect = () => {
          const sel = document.getElementById('propertySelect');
          if (!sel || sel.options.length === 0) return;
          let removedAny = false;
          Array.from(sel.options).forEach((opt) => {
            if (!matchesStay(opt)) {
              opt.remove();
              removedAny = true;
            }
          });
          if (removedAny && sel.options.length > 0) {
            sel.value = sel.options[0].value;
            sel.dispatchEvent(new Event('change'));
          }
        };
        filterPropertySelect();
        setTimeout(filterPropertySelect, 400);
        setTimeout(filterPropertySelect, 1200);
      }
    } catch (_) {}
  }

  async function loadAdminUsers() {
    const body = document.getElementById('adminUsersBody');
    if (!body) return;
    body.innerHTML = '<p class="text-sm text-zinc-400">Loading admins...</p>';
    try {
      const res = await fetch('/api/admin/admins');
      if (!res.ok) {
        body.innerHTML = '<p class="text-sm text-red-400">Super Admin access required.</p>';
        return;
      }
      const admins = await res.json();
      const rowsHtml = admins.length === 0
        ? '<p class="text-sm text-zinc-400">No sub-admins created yet.</p>'
        : admins.map(function(a) {
            return '<div class="flex items-center justify-between gap-3 p-3 rounded-xl bg-zinc-950 border border-zinc-800">' +
              '<div>' +
                '<div class="font-semibold text-white text-sm">' + a.username + '</div>' +
                '<div class="text-xs text-zinc-400">Visible: ' + (a.permissions || []).join(', ') + '</div>' +
                '<div class="text-xs text-amber-300/80">Stays: ' + (a.stays || ['*']).join(', ') + '</div>' +
              '</div>' +
              '<div class="flex items-center gap-2">' +
                '<button type="button" data-id="' + a.id + '" onclick="window.editSubAdmin(this.dataset.id)" class="px-3 py-1 rounded-lg bg-amber-400/20 text-amber-300 text-xs font-semibold hover:bg-amber-400/30">Edit</button>' +
                '<button type="button" data-id="' + a.id + '" onclick="window.deleteSubAdmin(this.dataset.id)" class="px-3 py-1 rounded-lg bg-red-500/20 text-red-300 text-xs font-semibold hover:bg-red-500/30">Delete</button>' +
              '</div>' +
            '</div>';
          }).join('');

      body.innerHTML =
        '<div class="bg-zinc-900/70 border border-zinc-800 rounded-2xl p-5 space-y-4">' +
          '<h3 class="text-base font-bold text-amber-400">Create Sub-Admin</h3>' +
          '<div class="grid grid-cols-1 md:grid-cols-2 gap-3">' +
            '<input id="newAdminUser" type="text" placeholder="Username" class="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-700 text-sm text-white" />' +
            '<input id="newAdminPass" type="password" placeholder="Password" class="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-700 text-sm text-white" />' +
          '</div>' +
          '<div class="flex flex-wrap gap-4 text-sm text-zinc-200">' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="overview" checked /> Overview</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="requests" checked /> Pending Requests</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="details" checked /> Stay Details</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="pricing" checked /> Pricing &amp; Promos</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="blocks" checked /> Block Dates</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="sync" /> iCal Sync</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="settings" /> Website Settings</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-perm" value="audit" /> Audit Logs</label>' +
          '</div>' +
          '<div class="flex flex-wrap gap-4 text-sm text-zinc-200 pt-1 border-t border-zinc-800">' +
            '<span class="text-xs font-semibold text-zinc-400 uppercase tracking-wider w-full">Assigned Stays:</span>' +
            ((window.homestaysData || []).length ? window.homestaysData : [
              { id: 'volgo-homestay-first', name: 'VolGO White Town Stay' },
              { id: 'volgo-villa-eden-beach', name: 'Princess Villa Homestay' },
              { id: 'volgo-le-milan', name: 'Le Milan' }
            ]).map(function(s) {
              return '<label class="flex items-center gap-2"><input type="checkbox" class="new-adm-stay" value="' + esc(s.id) + '" checked /> ' + esc(s.name) + '</label>';
            }).join('') +
          '</div>' +
          '<button type="button" onclick="window.createSubAdmin()" class="px-4 py-2 rounded-lg bg-amber-400 text-zinc-950 font-bold text-sm hover:bg-amber-300">Create Admin</button>' +
        '</div>' +
        '<div class="bg-zinc-900/70 border border-zinc-800 rounded-2xl p-5 space-y-3">' +
          '<h3 class="text-base font-bold text-white">Existing Sub-Admins (' + admins.length + ')</h3>' +
          rowsHtml +
        '</div>';
    } catch (_) {
      body.innerHTML = '<p class="text-sm text-red-400">Failed to load admins.</p>';
    }
  }

  window.editSubAdmin = async function(id) {
    const res = await fetch('/api/admin/admins');
    if (!res.ok) return;
    const admins = await res.json();
    const adm = admins.find(function(a) { return a.id === id; });
    if (!adm) return;
    const userEl = document.getElementById('newAdminUser');
    const passEl = document.getElementById('newAdminPass');
    if (userEl) { userEl.value = adm.username; userEl.disabled = true; }
    if (passEl) { passEl.value = ''; passEl.placeholder = 'New password (leave blank to keep)'; }
    document.querySelectorAll('.new-adm-perm').forEach(function(cb) {
      cb.checked = (adm.permissions || []).includes(cb.value);
    });
    document.querySelectorAll('.new-adm-stay').forEach(function(cb) {
      cb.checked = (adm.stays || ['*']).includes('*') || (adm.stays || []).includes(cb.value);
    });
    window._editingAdminId = id;
    const btn = document.querySelector('[onclick="window.createSubAdmin()"]');
    if (btn) btn.textContent = 'Save Changes';
  };

  window.createSubAdmin = async function() {
    const username = (document.getElementById('newAdminUser')?.value || '').trim();
    const password = (document.getElementById('newAdminPass')?.value || '').trim();
    const permissions = Array.from(document.querySelectorAll('.new-adm-perm:checked')).map(cb => cb.value);
    const stays = Array.from(document.querySelectorAll('.new-adm-stay:checked')).map(cb => cb.value);
    if (window._editingAdminId) {
      const editId = window._editingAdminId;
      window._editingAdminId = null;
      const res = await fetch('/api/admin/admins/' + encodeURIComponent(editId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, permissions, stays })
      });
      const data = await res.json();
      if (!res.ok) return alert(data.error || 'Failed to update admin.');
      return loadAdminUsers();
    }
    if (!username || !password) return alert('Please enter username and password.');
    const res = await fetch('/api/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, permissions, stays })
    });
    const data = await res.json();
    if (!res.ok) return alert(data.error || 'Failed to create admin.');
    loadAdminUsers();
  };

  window.deleteSubAdmin = async function(id) {
    if (!confirm('Delete this admin?')) return;
    await fetch('/api/admin/admins/' + encodeURIComponent(id), { method: 'DELETE' });
    loadAdminUsers();
  };

  function attachPhotoGroupReorderButtons() {
    document.querySelectorAll('button').forEach((btn) => {
      if ((btn.textContent || '').trim() !== 'Remove group') return;
      const parent = btn.parentElement;
      if (!parent || parent.querySelector('.pg-move-up')) return;
      // Walk up to the direct child of the groups list container
      let groupRow = parent;
      while (groupRow && groupRow.parentElement && !Array.from(groupRow.parentElement.children).some(ch => ch !== groupRow && ch.textContent && ch.textContent.includes('Remove group'))) {
        if (groupRow.parentElement === document.body) { groupRow = null; break; }
        groupRow = groupRow.parentElement;
      }
      if (!groupRow || !groupRow.parentElement) return;

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'pg-move-up px-2.5 py-1.5 rounded-lg bg-zinc-800 text-zinc-200 text-xs font-bold hover:bg-zinc-700';
      upBtn.textContent = '↑';
      upBtn.title = 'Move group up';
      upBtn.onclick = () => {
        const prev = groupRow.previousElementSibling;
        if (prev && prev.querySelector('.pg-move-up')) {
          groupRow.parentElement.insertBefore(groupRow, prev);
        }
      };

      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'pg-move-down px-2.5 py-1.5 rounded-lg bg-zinc-800 text-zinc-200 text-xs font-bold hover:bg-zinc-700';
      downBtn.textContent = '↓';
      downBtn.title = 'Move group down';
      downBtn.onclick = () => {
        const next = groupRow.nextElementSibling;
        if (next && next.querySelector('.pg-move-down')) {
          groupRow.parentElement.insertBefore(next, groupRow);
        }
      };

      parent.insertBefore(upBtn, btn);
      parent.insertBefore(downBtn, btn);
    });

    // Add Upload button next to Cover Photo input
    document.querySelectorAll('label').forEach((lbl) => {
      if ((lbl.textContent || '').trim().toUpperCase() !== 'COVER PHOTO') return;
      const wrap = lbl.parentElement;
      if (!wrap || wrap.querySelector('.cover-upload-btn')) return;
      const input = wrap.querySelector('input');
      if (!input) return;

      const row = document.createElement('div');
      row.className = 'flex items-center gap-2';
      input.parentElement.insertBefore(row, input);
      row.appendChild(input);
      input.classList.add('flex-1');

      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/*';
      fileInput.className = 'hidden';

      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'cover-upload-btn px-3 py-2 rounded-lg bg-amber-400/20 text-amber-300 text-xs font-semibold hover:bg-amber-400/30 whitespace-nowrap';
      upBtn.textContent = '📁 Upload Cover';
      upBtn.onclick = () => fileInput.click();

      fileInput.onchange = async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        upBtn.textContent = 'Uploading...';
        try {
          const reader = new FileReader();
          reader.onload = async () => {
            const resp = await fetch('/api/admin/images', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ dataUrl: reader.result, filename: file.name })
            });
            const data = await resp.json();
            if (resp.ok && data.url) {
              input.value = data.url;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              alert(data.error || 'Upload failed.');
            }
            upBtn.textContent = '📁 Upload Cover';
          };
          reader.readAsDataURL(file);
        } catch (_) {
          upBtn.textContent = '📁 Upload Cover';
        }
      };

      row.appendChild(upBtn);
      row.appendChild(fileInput);
    });
  }
  setInterval(attachPhotoGroupReorderButtons, 1000);

  // Ensure Save sends imageCategories in the exact DOM order after ↑ / ↓ reordering
  if (!window._pgFetchWrapped) {
    window._pgFetchWrapped = true;
    const origFetch = window.fetch.bind(window);
    window.fetch = function(url, opts) {
      try {
        if (typeof url === 'string' && url.includes('/api/admin/homestays') && opts && (opts.method === 'PUT' || opts.method === 'POST') && typeof opts.body === 'string') {
          const domNames = Array.from(document.querySelectorAll('.pg-move-up')).map((b) => {
            let r = b.parentElement;
            while (r && r.parentElement && !Array.from(r.parentElement.children).some(ch => ch !== r && ch.textContent && ch.textContent.includes('Remove group'))) {
              if (r.parentElement === document.body) { r = null; break; }
              r = r.parentElement;
            }
            const inp = r ? r.querySelector('input[type="text"], input:not([type])') : null;
            return inp ? inp.value.trim() : null;
          }).filter(Boolean);
          if (domNames.length > 0) {
            const bodyObj = JSON.parse(opts.body);
            if (Array.isArray(bodyObj.imageCategories) && bodyObj.imageCategories.length > 1) {
              bodyObj.imageCategories.sort((a, b) => {
                const ia = domNames.indexOf((a.category || a.name || '').trim());
                const ib = domNames.indexOf((b.category || b.name || '').trim());
                return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
              });
              opts = Object.assign({}, opts, { body: JSON.stringify(bodyObj) });
            }
          }
        }
      } catch (_) {}
      return origFetch(url, opts);
    };
  }

  window.initRolePermissions = initRolePermissions;
  initRolePermissions();

  let siteSettingsState = { contact: { phone: '', whatsapp: '', email: '' }, backgroundImages: [] };

  async function loadSiteSettings() {
    const body = document.getElementById('siteSettingsBody');
    if (!body) return;
    try {
      const res = await fetch('/api/admin/site-settings');
      if (!res.ok) throw new Error('Failed to load settings');
      const data = await res.json();
      siteSettingsState = {
        contact: { phone: '', whatsapp: '', email: '', ...(data.contact || {}) },
        backgroundImages: Array.isArray(data.backgroundImages) ? data.backgroundImages : []
      };
      renderSiteSettings();
    } catch (e) {
      body.innerHTML = '<div class="empty-state">Could not load settings.</div>';
    }
  }

  function renderSiteSettings() {
    const body = document.getElementById('siteSettingsBody');
    if (!body) return;
    const c = siteSettingsState.contact || {};
    const imgs = siteSettingsState.backgroundImages || [];
    body.innerHTML = \`
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <div>
          <label class="block text-xs font-semibold text-zinc-400 uppercase mb-1">Phone</label>
          <input id="settingPhone" type="text" value="\${esc(c.phone || '')}" class="w-full px-3 py-2 rounded-lg bg-[#0c0e14] border border-zinc-700 text-zinc-100 text-sm" placeholder="+91 95005 08790">
        </div>
        <div>
          <label class="block text-xs font-semibold text-zinc-400 uppercase mb-1">WhatsApp</label>
          <input id="settingWhatsapp" type="text" value="\${esc(c.whatsapp || '')}" class="w-full px-3 py-2 rounded-lg bg-[#0c0e14] border border-zinc-700 text-zinc-100 text-sm" placeholder="+91 95005 08790">
        </div>
        <div>
          <label class="block text-xs font-semibold text-zinc-400 uppercase mb-1">Email</label>
          <input id="settingEmail" type="email" value="\${esc(c.email || '')}" class="w-full px-3 py-2 rounded-lg bg-[#0c0e14] border border-zinc-700 text-zinc-100 text-sm" placeholder="chandru.volgo@gmail.com">
        </div>
      </div>

      <div class="border-t border-zinc-800 pt-5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-bold text-zinc-100">Hero Background Images (\${imgs.length}/10)</h3>
            <p class="text-xs text-zinc-400">Upload JPG, PNG, or WebP photos (max 4 MB) for the website background.</p>
          </div>
          <label class="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-amber-400 text-zinc-950 font-semibold text-xs cursor-pointer hover:bg-amber-300 transition">
            <span>📤 Upload Background Image</span>
            <input id="bgImageUploadInput" type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" class="hidden" onchange="uploadBackgroundImage(this)">
          </label>
        </div>

        <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3 pt-2">
          \${imgs.length === 0 ? '<div class="col-span-full text-xs text-zinc-500 py-4 text-center border border-dashed border-zinc-800 rounded-xl">No custom background images uploaded yet (using default theme background).</div>' : imgs.map((url, idx) => \`
            <div class="relative group rounded-xl overflow-hidden border border-zinc-800 bg-zinc-900 aspect-video">
              <img src="\${esc(url)}" alt="Background \${idx + 1}" class="w-full h-full object-cover">
              <button type="button" onclick="removeBackgroundImage(\${idx})" class="absolute top-1.5 right-1.5 px-2 py-1 rounded-md bg-red-600/90 text-white text-[11px] font-semibold hover:bg-red-500">✕ Remove</button>
            </div>
          \`).join('')}
        </div>
      </div>

      <div class="pt-5 flex justify-end">
        <button type="button" onclick="saveSiteSettings()" class="px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs">💾 Save Settings</button>
      </div>
    \`;
  }

  function compressImageToWebP(file, maxWidth = 1920, quality = 0.85) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (w > maxWidth) {
          h = Math.round((h * maxWidth) / w);
          w = maxWidth;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          blob => (blob ? resolve(blob) : reject(new Error('Could not process image'))),
          'image/webp',
          quality
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Invalid image file'));
      };
      img.src = url;
    });
  }

  async function uploadBackgroundImage(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;
    if ((siteSettingsState.backgroundImages || []).length >= 10) {
      showToast('Maximum 10 background images allowed.', 'error');
      input.value = '';
      return;
    }
    try {
      showToast('Compressing & uploading background image...');
      let payload = file;
      let contentType = file.type || 'image/jpeg';
      try {
        payload = await compressImageToWebP(file);
        contentType = 'image/webp';
      } catch (_) {
        if (file.size > 4 * 1024 * 1024) {
          throw new Error('Please choose an image under 4 MB.');
        }
      }
      const res = await fetch('/api/admin/images', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': contentType },
        body: payload
      });
      const data = await res.json();
      if (!res.ok || !data.url) throw new Error(data.error || 'Upload failed');
      siteSettingsState.backgroundImages = [...(siteSettingsState.backgroundImages || []), data.url];
      await saveSiteSettings(true);
      renderSiteSettings();
      showToast('Background image uploaded!');
    } catch (e) {
      showToast(e.message || 'Could not upload background image.', 'error');
    } finally {
      input.value = '';
    }
  }
  window.uploadBackgroundImage = uploadBackgroundImage;

  async function removeBackgroundImage(idx) {
    siteSettingsState.backgroundImages = (siteSettingsState.backgroundImages || []).filter((_, i) => i !== idx);
    await saveSiteSettings(true);
    renderSiteSettings();
    showToast('Background image removed.');
  }
  window.removeBackgroundImage = removeBackgroundImage;

  async function saveSiteSettings(silent = false) {
    const phoneEl = document.getElementById('settingPhone');
    const waEl = document.getElementById('settingWhatsapp');
    const emailEl = document.getElementById('settingEmail');
    if (phoneEl) siteSettingsState.contact.phone = phoneEl.value.trim();
    if (waEl) siteSettingsState.contact.whatsapp = waEl.value.trim();
    if (emailEl) siteSettingsState.contact.email = emailEl.value.trim();
    try {
      const res = await fetch('/api/admin/site-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(siteSettingsState)
      });
      if (!res.ok) throw new Error('Failed to save settings');
      if (!silent) showToast('Settings saved!');
    } catch (e) {
      showToast(e.message || 'Could not save settings.', 'error');
    }
  }
  window.saveSiteSettings = saveSiteSettings;

  // ─────────────────────────────────────────────────────────────────────────────
  //  PUSH NOTIFICATIONS (Web Push Service Worker & Expo Mobile App Integration)
  // ─────────────────────────────────────────────────────────────────────────────

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  async function initPushNotifications() {
    if ('serviceWorker' in navigator && 'PushManager' in window) {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        console.log('[Web Push] Service Worker active:', reg.scope);
        if (Notification.permission === 'granted') {
          subscribeToWebPush(reg);
        }
      } catch (err) {
        console.warn('[Web Push] Service worker registration error:', err);
      }
    }
  }

  async function subscribeToWebPush(reg) {
    try {
      if (!reg && navigator.serviceWorker) reg = await navigator.serviceWorker.ready;
      if (!reg) return;

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const res = await fetch('/api/admin/push/vapid-public-key');
        if (!res.ok) return;
        const { publicKey } = await res.json();
        if (!publicKey) return;

        const convertedKey = urlBase64ToUint8Array(publicKey);
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: convertedKey
        });
      }

      if (sub) {
        await fetch('/api/admin/push/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'web', subscription: sub })
        });
        console.log('[Web Push] Successfully registered with server!');
      }
    } catch (e) {
      console.warn('[Web Push] Subscription notice:', e);
    }
  }

  // Hook for Expo React Native mobile admin app
  window.registerExpoPushToken = async function(token) {
    try {
      await fetch('/api/admin/push/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'expo', token, deviceName: navigator.userAgent })
      });
      console.log('[Push] Registered Expo mobile token.');
    } catch (e) {}
  };

  // Check if token was injected from mobile webview
  if (window.__VOLGO_EXPO_PUSH_TOKEN__) {
    window.registerExpoPushToken(window.__VOLGO_EXPO_PUSH_TOKEN__);
  }

  // Load everything on startup
  function loadAll() {
    switchAdminTab('overview');
    loadPeriods();
    loadPricing();
    loadExternalIcal();
    if (typeof runAutoIcalSyncReport === 'function') runAutoIcalSyncReport();
    loadPendingRequests();
    initPushNotifications();
    if (window.initAdminExtras) window.initAdminExtras();
    
    // Background polling for new requests every 4 seconds (uninterrupted by background tabs)
    setInterval(() => {
      pollForNewRequests();
    }, 4000);
  }

  // --- Browser Notifications & Audio Alert System ---
  let knownRequestIds = new Set();
  let isFirstLoad = true;
  let audioContextUnlocked = false;

  // Request Notification permission automatically on interaction
  if ("Notification" in window && Notification.permission !== "granted" && Notification.permission !== "denied") {
    Notification.requestPermission().then(perm => {
      if (perm === 'granted') initPushNotifications();
    });
  }

  async function testNotificationSystem() {
    playBeep(1);
    showToast('Triggering push test to mobile app & browser...', 'info');

    if ("Notification" in window) {
      if (Notification.permission === "granted") {
        new Notification("🔔 Push Alerts Active!", {
          body: "Your mobile app and desktop notifications are fully synced.",
          icon: "/assets/logo/volg-logo-main.webp"
        });
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.ready;
          subscribeToWebPush(reg);
        }
      } else if (Notification.permission !== "denied") {
        Notification.requestPermission().then(async permission => {
          if (permission === "granted") {
            new Notification("🔔 Push Alerts Active!", {
              body: "Your mobile app and desktop notifications are fully synced.",
              icon: "/assets/logo/volg-logo-main.webp"
            });
            if ('serviceWorker' in navigator) {
              const reg = await navigator.serviceWorker.ready;
              subscribeToWebPush(reg);
            }
          }
        });
      }
    }

    // Trigger backend broadcast push to both Mobile App and Browser
    try {
      const res = await fetch('/api/admin/push/test', { method: 'POST' });
      const data = await res.json();
      showToast(data.message || 'Push alerts dispatched to mobile app & browsers!');
    } catch(err) {
      console.error('Push test error:', err);
    }
  }

  // Unlock AudioContext on first interaction
  function unlockAudio() {
    if (audioContextUnlocked) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      osc.connect(ctx.destination);
      osc.start(0);
      osc.stop(0.001); // Tiny silent beep to unlock
      audioContextUnlocked = true;
      document.removeEventListener('click', unlockAudio);
      document.removeEventListener('keydown', unlockAudio);
    } catch(e) {}
  }
  document.addEventListener('click', unlockAudio);
  document.addEventListener('keydown', unlockAudio);

  function playBeep(volume = 1) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.connect(gainNode);
      gainNode.connect(ctx.destination);
      osc.type = 'sine';
      osc.frequency.setValueAtTime(800, ctx.currentTime);
      gainNode.gain.setValueAtTime(volume, ctx.currentTime);
      osc.start();
      osc.stop(ctx.currentTime + 0.3);
      
      setTimeout(() => {
        const osc2 = ctx.createOscillator();
        const gain2 = ctx.createGain();
        osc2.connect(gain2);
        gain2.connect(ctx.destination);
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(1200, ctx.currentTime);
        gain2.gain.setValueAtTime(volume, ctx.currentTime);
        osc2.start();
        osc2.stop(ctx.currentTime + 0.5);
      }, 300);
    } catch(e) { console.error("Audio beep failed", e); }
  }

  async function pollForNewRequests() {
    try {
      const res = await fetch('/api/pending-requests');
      if (!res.ok) return;
      const requests = await res.json();
      
      let hasNew = false;
      requests.forEach(r => {
        if (!knownRequestIds.has(r.id)) {
          knownRequestIds.add(r.id);
          
          if (!isFirstLoad) {
            hasNew = true;
            playBeep();
            if ("Notification" in window && Notification.permission === "granted") {
              new Notification("🎉 New Booking Request!", {
                body: r.guestName + " requested dates for " + r.homestayName + ".",
                icon: "/assets/logo/volg-logo-main.webp"
              });
            }
          }
        }
      });

      if (hasNew) {
        loadPendingRequests();
      }
      isFirstLoad = false;
    } catch(err) {
      console.error("Polling error", err);
    }
  }

  // --- Security: MFA, Session & Audit Log Client Functions ---

  async function loadAuditLogs() {
    try {
      const res = await fetch('/api/admin/history');
      if (!res.ok) return;
      const logs = await res.json();
      const list = document.getElementById('auditLogList');
      if (!logs || !logs.length) {
        list.innerHTML = '<div class="empty-state">No security logs recorded yet.</div>';
        return;
      }
      // Sort descending (latest first)
      logs.sort((a,b) => b.timestamp.localeCompare(a.timestamp));
      list.innerHTML = logs.map(l => {
        const date = new Date(l.timestamp).toLocaleString('en-IN');
        let detailsStr = '';
        try {
          detailsStr = JSON.stringify(l.details);
        } catch (e) { detailsStr = l.details; }
        return '<div class="request-card" style="padding: 12px 16px; margin-bottom: 8px;">' +
                 '<div style="display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 4px;">' +
                   '<span>' + date + '</span>' +
                   '<span>IP: ' + l.ip + '</span>' +
                 '</div>' +
                 '<div style="font-weight: 600; font-size: 13px; color: var(--accent); margin-bottom: 2px;">' +
                   l.action + ' (' + l.username + ')' +
                 '</div>' +
                 '<div style="font-size: 12px; color: var(--text); word-break: break-all; opacity: 0.85;">' +
                   detailsStr +
                 '</div>' +
               '</div>';
      }).join('');
    } catch (e) {
      console.error("Failed to load audit logs", e);
    }
  }

  async function submitAdminCredentials() {
    const username = document.getElementById('adminUserField').value.trim();
    const password = document.getElementById('adminPassField').value.trim();
    const errorEl = document.getElementById('loginErrorMsg');
    errorEl.style.display = 'none';

    if (!username || !password) {
      errorEl.textContent = 'Please fill out both fields.';
      errorEl.style.display = 'block';
      return;
    }

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const rawText = await res.text();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (parseErr) {
        errorEl.textContent = 'HTTP ' + res.status + ' (' + res.url + '): ' + rawText.slice(0, 80);
        errorEl.style.display = 'block';
        return;
      }
      if (!res.ok) {
        errorEl.textContent = data.error || 'Authentication failed.';
        errorEl.style.display = 'block';
        return;
      }
      if (data.mfaRequired) {
        document.getElementById('loginCredentialsForm').style.display = 'none';
        document.getElementById('loginOtpForm').style.display = 'flex';
      } else {
        // Direct authentication without OTP
        document.getElementById('loginOverlay').style.display = 'none';
      if (window.initRolePermissions) window.initRolePermissions();
        if (window.initRolePermissions) window.initRolePermissions();
        document.getElementById('appContainer').style.display = '';
        document.getElementById('adminUserField').value = '';
        document.getElementById('adminPassField').value = '';
        loadAll();
        loadAuditLogs();
      }
    } catch (err) {
      errorEl.textContent = 'Error connecting to authorization service: ' + (err && err.message ? err.message : 'Unknown error');
      errorEl.style.display = 'block';
    }
  }

  async function submitMfaOtp() {
    const otp = document.getElementById('adminOtpField').value.trim();
    const errorEl = document.getElementById('otpErrorMsg');
    errorEl.style.display = 'none';

    if (!otp || otp.length !== 6) {
      errorEl.textContent = 'Please enter the 6-digit verification code.';
      errorEl.style.display = 'block';
      return;
    }

    try {
      const res = await fetch('/api/admin/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ otp })
      });
      const rawText = await res.text();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (parseErr) {
        errorEl.textContent = 'HTTP ' + res.status + ' (' + res.url + '): ' + rawText.slice(0, 80);
        errorEl.style.display = 'block';
        return;
      }
      if (!res.ok) {
        errorEl.textContent = data.error || 'Invalid verification code.';
        errorEl.style.display = 'block';
        return;
      }
      
      // Successfully authenticated!
      document.getElementById('loginOverlay').style.display = 'none';
      if (window.initRolePermissions) window.initRolePermissions();
      document.getElementById('appContainer').style.display = '';
      
      // Clear inputs
      document.getElementById('adminUserField').value = '';
      document.getElementById('adminPassField').value = '';
      document.getElementById('adminOtpField').value = '';
      
      // Load all admin modules
      loadAll();
      loadAuditLogs();
    } catch (err) {
      errorEl.textContent = 'Verification service error.';
      errorEl.style.display = 'block';
    }
  }

  function goBackToLogin() {
    document.getElementById('loginOtpForm').style.display = 'none';
    document.getElementById('loginCredentialsForm').style.display = 'flex';
    document.getElementById('adminOtpField').value = '';
  }

  async function submitAdminLogout() {
    await fetch('/api/admin/logout', { method: 'POST' });
    window.location.reload();
  }

  async function initSession() {
    try {
      const res = await fetch('/api/admin/check-session');
      const rawText = await res.text();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (parseErr) {
        errorEl.textContent = 'HTTP ' + res.status + ' (' + res.url + '): ' + rawText.slice(0, 80);
        errorEl.style.display = 'block';
        return;
      }
      if (data.authenticated) {
        document.getElementById('loginOverlay').style.display = 'none';
      if (window.initRolePermissions) window.initRolePermissions();
        if (window.initRolePermissions) window.initRolePermissions();
        document.getElementById('appContainer').style.display = '';
        loadAll();
        loadAuditLogs();
      } else {
        document.getElementById('appContainer').style.display = 'none';
        document.getElementById('loginOverlay').style.display = 'flex';
      }
    } catch (e) {
      document.getElementById('appContainer').style.display = 'none';
      document.getElementById('loginOverlay').style.display = 'flex';
    }
  }

  // Keybind Enter key on login inputs for convenience
  document.getElementById('adminUserField').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAdminCredentials();
  });
  document.getElementById('adminPassField').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAdminCredentials();
  });
  document.getElementById('adminOtpField').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitMfaOtp();
  });

  ${adminExtraJs}

  initSession();
</script>
</body>
</html>`);
});

// Serve static assets
app.use(express.static(DIST_DIR));
app.use(express.static(PUBLIC_DIR));
app.use('/admin', express.static(path.join(ROOT_DIR, 'admin')));

const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
// NOTE: /data is intentionally NOT served as static to protect JSON files (#15)
app.use('/assets', express.static(ASSETS_DIR));

// Fallback for SPA routing (never return HTML for unmatched /api/* routes)
app.get(/.*/, (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  const distIndex = path.join(DIST_DIR, 'index.html');
  if (fs.existsSync(distIndex)) {
    return res.sendFile(distIndex);
  }
  return res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

// ─────────────────────────────────────────────────────────────────────────────
//  Start Server
// ─────────────────────────────────────────────────────────────────────────────
// Photos are binary, so tell serverless-http to base64 them for Netlify.
export const handler = serverless(app, { binary: ['image/*'] });
export default app;

if (!process.env.NETLIFY && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
  app.listen(PORT, () => {
    const adminUser = process.env.ADMIN_USER || 'admin';
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(' VOLGO HOMESTAY — Unified Server Running Locally');
    console.log(`\n  Public Website : http://localhost:${PORT}`);
    console.log(`  Admin Panel    : http://localhost:${PORT}/admin`);
    console.log(`\n  Login credentials for Admin:`);
    console.log(`    Username: ${adminUser}`);
    console.log(`    Password: ${process.env.ADMIN_PASS ? '***' : 'volgo123 (default)'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  });
}

