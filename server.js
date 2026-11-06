require('dotenv').config();

const path = require('path');
const fs = require('fs');
const express = require('express');
const axios = require('axios');

const app = express();
app.use((req, _res, next) => {
  req.url = req.url.replace(/\/+/g, '/');
  next();
});
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const DEFAULT_GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

// SMS Configuration (Twilio / Textbelt / Custom SMS Webhook)
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_PHONE_NUMBER = process.env.TWILIO_PHONE_NUMBER;
const TEXTBELT_API_KEY = process.env.TEXTBELT_API_KEY;
const SMS_WEBHOOK_URL = process.env.SMS_WEBHOOK_URL;

const RECENT_WEBHOOK_LOGS = [];
const RECENT_LOOKUP_LOGS = [];

function logWebhookCall(endpoint, input, output) {
  RECENT_WEBHOOK_LOGS.unshift({
    timestamp: new Date().toISOString(),
    endpoint,
    input,
    output
  });
  if (RECENT_WEBHOOK_LOGS.length > 20) RECENT_WEBHOOK_LOGS.pop();
}

function logLookup(lookupData) {
  RECENT_LOOKUP_LOGS.unshift({
    timestamp: new Date().toISOString(),
    ...lookupData
  });
  if (RECENT_LOOKUP_LOGS.length > 20) RECENT_LOOKUP_LOGS.pop();
}

function loadClientConfig() {
  try {
    const configPath = path.join(__dirname, 'client_config.json');
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    return {
      businessName: 'NICE Bus (Nassau Inter-County Express)',
      shortName: 'NICE Bus',
      industry: 'Public Transit / Bus Network (Long Island, NY)',
      receptionistName: 'NICE Transit Assistant',
      tagline: 'Real-Time Bus Arrival & Schedule Assistant for Nassau County, Long Island',
      phone: '(516) 228-4000',
      address: '700 Commercial Ave, Garden City, NY 11530',
      landmark: 'Serving all of Nassau County with direct connections to Queens, LIRR, and MTA NYC Subways',
      hours: 'Travel Information Center: Monday through Friday from 7 AM to 8 PM, Saturday and Sunday from 8 AM to 5 PM. Buses operate 7 days a week.',
      closedDays: 'Operates 365 days a year',
      timeZone: 'America/New_York',
      website: 'https://www.nicebus.com',
      fare: '$2.90 per ride via contactless OMNY, MetroCard, NICE GoMobile App, or exact coins. Free transfer within 2 hours.'
    };
  }
}

function isConfiguredKey(key) {
  return Boolean(
    key &&
      typeof key === 'string' &&
      key.trim().length > 5 &&
      !key.startsWith('your_') &&
      !key.includes('placeholder') &&
      key !== 'REPLACE_ME'
  );
}

function resolveCallerPhone(explicitPhone, detectedCallerNumber) {
  const cleanExplicit = String(explicitPhone || '').trim();
  const isTemplatePlaceholder =
    !cleanExplicit ||
    cleanExplicit.includes('{{') ||
    cleanExplicit.toLowerCase() === 'caller' ||
    cleanExplicit.toLowerCase() === 'same' ||
    cleanExplicit.toLowerCase() === 'unknown';

  const chosen = !isTemplatePlaceholder ? cleanExplicit : String(detectedCallerNumber || '').trim();
  if (!chosen) return null;

  const digits = chosen.replace(/[^\d]/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return chosen.startsWith('+') ? chosen : `+${digits || chosen}`;
}

async function sendSmsMessage(toPhone, messageBody, fromPhoneOverride) {
  if (!toPhone) {
    return {
      sent: false,
      reason: 'No rider phone number detected on the call.'
    };
  }

  if (isConfiguredKey(TWILIO_ACCOUNT_SID) && isConfiguredKey(TWILIO_AUTH_TOKEN)) {
    const fromNumber = TWILIO_PHONE_NUMBER || fromPhoneOverride;
    if (fromNumber) {
      try {
        const params = new URLSearchParams();
        params.append('To', toPhone);
        params.append('From', fromNumber);
        params.append('Body', messageBody);

        const auth = Buffer.from(`${TWILIO_ACCOUNT_SID.trim()}:${TWILIO_AUTH_TOKEN.trim()}`).toString('base64');
        const twilioRes = await axios.post(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(TWILIO_ACCOUNT_SID.trim())}/Messages.json`,
          params.toString(),
          {
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            timeout: 10000
          }
        );

        return { sent: true, provider: 'twilio', to: toPhone, sid: twilioRes.data?.sid };
      } catch (twErr) {
        console.error('[SMS Twilio Error]:', twErr.response?.data || twErr.message);
      }
    }
  }

  if (isConfiguredKey(SMS_WEBHOOK_URL)) {
    try {
      await axios.post(SMS_WEBHOOK_URL.trim(), { to: toPhone, message: messageBody }, { timeout: 8000 });
      return { sent: true, provider: 'sms_webhook', to: toPhone };
    } catch (whErr) {
      console.error('[SMS Webhook Error]:', whErr.message);
    }
  }

  try {
    const tbKey = isConfiguredKey(TEXTBELT_API_KEY) ? TEXTBELT_API_KEY.trim() : 'textbelt';
    const tbRes = await axios.post(
      'https://textbelt.com/text',
      { phone: toPhone, message: messageBody, key: tbKey },
      { timeout: 8000 }
    );

    if (tbRes.data?.success) {
      return { sent: true, provider: 'textbelt', to: toPhone, textId: tbRes.data?.textId };
    }
    return {
      sent: false,
      provider: 'textbelt',
      to: toPhone,
      reason: tbRes.data?.error || 'SMS quota exceeded or Twilio credentials not configured.'
    };
  } catch (tbErr) {
    return { sent: false, to: toPhone, reason: tbErr.message };
  }
}

// -----------------------------------------------------------------------------
// NICE Bus Transit Data & Real-Time Engine (nicebus.com integration)
// -----------------------------------------------------------------------------

const NICE_BASE_URL = 'https://www.nicebus.com';
const NICE_API_ENDPOINT = `${NICE_BASE_URL}/NICECustomPages/getjsondata.aspx`;

const KNOWN_NICE_ROUTES = [
  { id: 'n6', name: 'Hempstead Tp Local', terminals: 'Jamaica Bus Terminal to Hempstead Transit Center', color: '#EF853F' },
  { id: 'n6x', name: 'Hempstead Tp Express', terminals: 'Jamaica Bus Terminal to Hempstead Transit Center Express', color: '#EF853F' },
  { id: 'n4', name: 'Merrick Rd Local', terminals: 'Jamaica Bus Terminal to Freeport LIRR Station', color: '#FDB913' },
  { id: 'n4x', name: 'Merrick Rd Express', terminals: 'Jamaica Bus Terminal to Freeport LIRR Station Express', color: '#FDB913' },
  { id: 'n20g', name: 'Northern Bl', terminals: 'Flushing Main St (7 Train) to Great Neck LIRR Station', color: '#008542' },
  { id: 'n20h', name: 'Northern Bl / Cedar Swamp Rd', terminals: 'Great Neck LIRR Station to Hicksville LIRR Station', color: '#008542' },
  { id: 'n20x', name: 'Northern Bl Express', terminals: 'Flushing to Roslyn Clock Tower Express', color: '#008542' },
  { id: 'n21', name: 'Northern Bl / Shore Rd', terminals: 'Flushing Main St to Glen Cove', color: '#008542' },
  { id: 'n22', name: 'Hillside Av Local', terminals: 'Jamaica (168 St) to Hicksville / Roosevelt Field', color: '#00A3E0' },
  { id: 'n22x', name: 'Hillside Av Express', terminals: 'Jamaica (168 St) to Hicksville Express', color: '#00A3E0' },
  { id: 'n24', name: 'Jericho Tp', terminals: 'Jamaica (168 St) to Mineola Intermodal / East Meadow', color: '#78BE20' },
  { id: 'n15', name: 'Woodfield Rd / Long Beach Rd', terminals: 'Hempstead Transit Center to Long Beach LIRR Station', color: '#E31B23' },
  { id: 'n16', name: 'Hempstead Av / Franklin St', terminals: 'Rockville Centre to Hempstead', color: '#E31B23' },
  { id: 'n16c', name: 'Hempstead Tpk / Franklin St', terminals: 'Hempstead to Rockville Centre', color: '#E31B23' },
  { id: 'n19', name: 'Merrick Rd', terminals: 'Freeport LIRR Station to Sunrise Mall / Massapequa', color: '#FDB913' },
  { id: 'n19x', name: 'Sunrise Hw Express', terminals: 'Freeport to Sunrise Mall Express', color: '#FDB913' },
  { id: 'n1', name: 'Elmont Rd / Central Av', terminals: 'Jamaica Bus Terminal to Elmont / Valley Stream', color: '#F47920' },
  { id: 'n23', name: 'Willis Av / Pt Washington Bl', terminals: 'Mineola Intermodal to Port Washington LIRR', color: '#888B8D' },
  { id: 'n25', name: 'Franklin Av / New Hyde Park Rd', terminals: 'Great Neck LIRR to Lynbrook LIRR', color: '#78BE20' },
  { id: 'n26', name: 'Hillside Av / Lakeville Rd', terminals: 'Jamaica (168 St) to Great Neck LIRR', color: '#00A3E0' },
  { id: 'n27', name: 'Roslyn Rd / Glen Cove Rd', terminals: 'Hempstead Transit Center to Glen Cove', color: '#888B8D' },
  { id: 'n31', name: 'Hempstead Av / W Broadway', terminals: 'Hempstead Transit Center to Far Rockaway', color: '#9B26B6' },
  { id: 'n31x', name: 'W Broadway Express', terminals: 'Hempstead to Far Rockaway Express', color: '#9B26B6' },
  { id: 'n32', name: 'Hempstead Av / Broadway', terminals: 'Hempstead Transit Center to Far Rockaway', color: '#9B26B6' },
  { id: 'n33', name: 'Long Beach / Far Rockaway', terminals: 'Long Beach LIRR to Far Rockaway LIRR', color: '#9B26B6' },
  { id: 'n35', name: 'Grand Av / Clinton Rd', terminals: 'Baldwin LIRR to Westbury / NCC', color: '#F47920' },
  { id: 'n40', name: 'Nassau Rd / Franklin Av', terminals: 'Mineola Intermodal to Freeport LIRR', color: '#005587' },
  { id: 'n40x', name: 'Mineola / Franklin Express', terminals: 'Mineola to Freeport Express', color: '#005587' },
  { id: 'n41', name: 'Nassau Rd', terminals: 'Hempstead Transit Center to Freeport LIRR', color: '#005587' },
  { id: 'n43', name: 'Babylon Tp / Uniondale Av', terminals: 'Freeport LIRR to Roosevelt Field Mall', color: '#005587' },
  { id: 'n43x', name: 'Uniondale Av Express', terminals: 'Freeport to Roosevelt Field Express', color: '#005587' },
  { id: 'n48', name: 'Front St / Carman Av', terminals: 'Hempstead Transit Center to Hicksville LIRR / Jericho', color: '#E31B23' },
  { id: 'n49', name: 'Front St / Newbridge Rd', terminals: 'Hempstead Transit Center to Hicksville LIRR', color: '#E31B23' },
  { id: 'n54', name: 'Jerusalem Av / Washington Av', terminals: 'Hempstead Transit Center to Amityville LIRR', color: '#FDB913' },
  { id: 'n55', name: 'Jerusalem Av / Broadway', terminals: 'Hempstead Transit Center to Massapequa LIRR / Sunrise Mall', color: '#FDB913' },
  { id: 'n57', name: 'Great Neck Loop', terminals: 'Great Neck LIRR Loop Service', color: '#888B8D' },
  { id: 'n58', name: 'Middle Neck Rd / Steamboat Rd', terminals: 'Great Neck LIRR to Kings Point', color: '#888B8D' },
  { id: 'n70', name: 'Hempstead Tp', terminals: 'Hempstead Transit Center to Farmingdale LIRR / Melville', color: '#00A3E0' },
  { id: 'n71', name: 'SR-110 / Carmans Rd', terminals: 'Hempstead Transit Center to Amityville / Sunrise Mall', color: '#00A3E0' },
  { id: 'n78', name: 'Old Country Rd', terminals: 'Hicksville LIRR to Plainview', color: '#78BE20' },
  { id: 'n79', name: 'Manetto Hill Rd / Jericho Tp', terminals: 'Hicksville LIRR to Plainview / Walt Whitman Mall', color: '#78BE20' },
  { id: 'n80', name: 'Broadway / Hicksville Rd', terminals: 'Hicksville LIRR to Sunrise Mall', color: '#78BE20' },
  { id: 'nelfx', name: 'Elmont Flexi Shuttle', terminals: 'Elmont LIRR Station to UBS Arena / Valley Stream', color: '#005587' },
  { id: 'nminimile', name: 'Mini Mile Shuttle', terminals: 'East Meadow / Merrick / Bellmore', color: '#F47920' },
  { id: 'npws', name: 'Port Washington Shuttle', terminals: 'Port Washington LIRR Station Connection', color: '#888B8D' }
];

let cachedRoutesList = null;
const STOPS_CACHE = new Map(); // key: `${routeId}_${dirId}_${serviceId}` -> Array of stops
const ROUTE_PAGE_CACHE = new Map(); // key: `${routeId}` -> HTML

function normalizeRouteCode(input) {
  if (!input) return 'n6';
  const clean = String(input).trim().toLowerCase().replace(/\s+/g, '').replace(/^route/, '').replace(/^bus/, '');
  if (clean.startsWith('n')) return clean;
  if (/^\d+[a-z]?$/i.test(clean)) return `n${clean}`;
  if (clean === 'elfx' || clean === 'elmont') return 'nelfx';
  if (clean === 'minimile') return 'nminimile';
  if (clean === 'pws' || clean === 'portwashington') return 'npws';
  return clean;
}

function getActiveServiceId(timeZone = 'America/New_York') {
  const dayStr = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date());
  if (dayStr === 'Sat') return 2;
  if (dayStr === 'Sun') return 3;
  return 1; // Weekday (Mon-Fri)
}

async function fetchAllRoutes() {
  if (cachedRoutesList && cachedRoutesList.length > 0) {
    return cachedRoutesList;
  }
  try {
    const res = await axios.get(`${NICE_API_ENDPOINT}?getData=allroutes`, { timeout: 8000 });
    const html = res.data?.ResultData?.[0]?.HtmlContent || '';
    const routeMatches = [...html.matchAll(/route=([a-zA-Z0-9]+)[^>]*>.*?<label class="route-name">([^<]+)<\/label>/g)];

    if (routeMatches.length > 0) {
      const parsed = [];
      for (const m of routeMatches) {
        const rawId = m[1].toLowerCase();
        const id = rawId.startsWith('n') ? rawId : `n${rawId}`;
        const name = m[2].trim();
        const known = KNOWN_NICE_ROUTES.find((k) => k.id === id);
        parsed.push({
          id,
          rawId,
          name,
          terminals: known?.terminals || `${name} Corridor`,
          color: known?.color || '#002D56'
        });
      }
      cachedRoutesList = parsed;
      return parsed;
    }
  } catch (err) {
    console.warn('[fetchAllRoutes error, using fallback catalog]:', err.message);
  }
  cachedRoutesList = KNOWN_NICE_ROUTES;
  return KNOWN_NICE_ROUTES;
}

async function fetchRouteStops(routeCode, directionId = 1, serviceId = 1) {
  const normRoute = normalizeRouteCode(routeCode);
  const cacheKey = `${normRoute}_${directionId}_${serviceId}`;
  if (STOPS_CACHE.has(cacheKey)) {
    return STOPS_CACHE.get(cacheKey);
  }

  try {
    const url = `${NICE_API_ENDPOINT}?getData=getStops&route_id=${encodeURIComponent(
      normRoute
    )}&direction_id=${directionId}&service_id=${serviceId}`;
    const res = await axios.get(url, { timeout: 10000 });
    const rawStops = res.data?.ResultData || [];
    const cleanedStops = rawStops.map((s) => ({
      name: String(s.Display || '').trim(),
      stopId: String(s.Value || '').trim(),
      lat: s.lat ? parseFloat(s.lat) : null,
      lng: s.lng ? parseFloat(s.lng) : null
    }));

    if (cleanedStops.length > 0) {
      STOPS_CACHE.set(cacheKey, cleanedStops);
      return cleanedStops;
    }
  } catch (err) {
    console.warn(`[fetchRouteStops ${normRoute} dir:${directionId} err]:`, err.message);
  }
  return [];
}

function cleanForSearch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\b(street|st|avenue|ave|av|road|rd|boulevard|blvd|bl|turnpike|tpk|tp|drive|dr|place|pl|station|sta|terminal|term|center|ctr|tc)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreStopMatch(stop, query) {
  const rawName = stop.name.toLowerCase();
  const qLower = query.toLowerCase().trim();

  // Exact stop ID match
  if (stop.stopId && stop.stopId === qLower) return 1000;

  // Exact name match
  if (rawName === qLower) return 900;

  // Landmark aliases
  if (qLower.includes('jamaica') && rawName.includes('jamaica')) return 800;
  if (qLower.includes('hempstead transit') && (rawName.includes('hemp tc') || rawName.includes('hemp trans'))) return 850;
  if (qLower.includes('ubs arena') && rawName.includes('ubs arena')) return 850;
  if (qLower.includes('flushing') && rawName.includes('main st') && rawName.includes('roosevelt')) return 800;
  if (qLower.includes('great neck') && rawName.includes('great neck')) return 800;
  if (qLower.includes('mineola') && rawName.includes('mineola')) return 800;
  if (qLower.includes('freeport') && rawName.includes('freeport')) return 800;
  if (qLower.includes('roosevelt field') && rawName.includes('roosevelt field')) return 800;

  // Substring match
  if (rawName.includes(qLower)) return 700;

  // Normalized cleaned token match
  const cleanedName = cleanForSearch(stop.name);
  const cleanedQ = cleanForSearch(query);

  if (cleanedName.includes(cleanedQ)) return 600;

  const qTokens = cleanedQ.split(/\s+/).filter(Boolean);
  const nameTokens = cleanedName.split(/\s+/).filter(Boolean);

  let matches = 0;
  for (const qt of qTokens) {
    if (nameTokens.some((nt) => nt === qt || nt.startsWith(qt) || qt.startsWith(nt))) {
      matches++;
    }
  }

  if (matches > 0) {
    return 300 + matches * 50;
  }

  return 0;
}

function findBestStopMatch(stops, query) {
  if (!stops || stops.length === 0 || !query) return null;
  let best = null;
  let highestScore = 0;

  for (const stop of stops) {
    const s = scoreStopMatch(stop, query);
    if (s > highestScore) {
      highestScore = s;
      best = stop;
    }
  }

  return highestScore >= 300 ? best : null;
}

async function fetchLiveETA(routeCode, stopId, stopName, directionId = 1) {
  const normRoute = normalizeRouteCode(routeCode);
  try {
    const url = `${NICE_API_ENDPOINT}?getData=getETA&route_id=${encodeURIComponent(
      normRoute
    )}&stop_id=${encodeURIComponent(stopId)}&stop_name=${encodeURIComponent(stopName)}&direction_id=${directionId}`;

    const res = await axios.get(url, { timeout: 10000 });
    const etaData = res.data?.ResultData?.[0];

    if (!etaData) {
      return {
        hasData: false,
        nextBus: null,
        followingBus: null,
        scheduledBusAfter: null
      };
    }

    const parseEtaField = (raw) => {
      if (!raw || typeof raw !== 'string' || raw.trim() === '' || raw.trim() === '--') {
        return null;
      }
      const parts = raw.split('|');
      const timeVal = parts[0]?.trim() || '';
      const flag = parts[1]?.trim().toUpperCase(); // 'R' = real-time GPS, 'S' = scheduled
      return {
        raw,
        time: timeVal,
        isRealTime: flag === 'R' || timeVal.toLowerCase().includes('due'),
        type: flag === 'R' ? 'realtime' : 'scheduled'
      };
    };

    return {
      hasData: Boolean(etaData.ETA1 || etaData.ETA2 || etaData.ETA3),
      nextBus: parseEtaField(etaData.ETA1),
      followingBus: parseEtaField(etaData.ETA2),
      scheduledBusAfter: parseEtaField(etaData.ETA3),
      stopName: etaData.stopname || stopName,
      stopId: etaData.stopid || stopId
    };
  } catch (err) {
    console.error(`[fetchLiveETA ${normRoute} stop:${stopId} err]:`, err.message);
    return {
      hasData: false,
      error: err.message,
      nextBus: null,
      followingBus: null,
      scheduledBusAfter: null
    };
  }
}

async function fetchRealtimeVehicles(routeCode) {
  const normRoute = normalizeRouteCode(routeCode);
  try {
    const url = `${NICE_API_ENDPOINT}?getData=getrealtime&route_id=${encodeURIComponent(normRoute)}`;
    const res = await axios.get(url, { timeout: 8000 });
    const vehicles = res.data?.ResultData || [];
    return vehicles.map((v) => ({
      vehicleId: v.vid,
      lat: parseFloat(v.lat),
      lon: parseFloat(v.lon),
      destination: v.des,
      heading: v.hdg,
      isDelayed: v.dly === 'true'
    }));
  } catch (err) {
    return [];
  }
}

async function scrapeTimetableFallback(routeCode) {
  const normRoute = normalizeRouteCode(routeCode);
  try {
    const url = `${NICE_BASE_URL}/Tools/Maps-and-Schedules/Line?route=${encodeURIComponent(normRoute)}`;
    const res = await axios.get(url, { timeout: 12000 });
    const html = res.data;
    const tableMatch = html.match(/<table id="tblSchedulesdata"[^>]*>([\s\S]*?)<\/table>/i);
    if (!tableMatch) return null;

    const headers = [...tableMatch[1].matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1].trim());
    const rows = [...tableMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)];
    const sampleTimes = [];

    for (const r of rows) {
      const cols = [...r[1].matchAll(/<td[^>]*>([^<]+)<\/td>/g)].map((m) => m[1].trim());
      if (cols.length > 0 && cols[0] !== '-') {
        sampleTimes.push(cols[0]);
      }
    }

    return {
      timepoints: headers,
      firstDepartures: sampleTimes.slice(0, 8)
    };
  } catch {
    return null;
  }
}

function resolveDirectionId(directionText, routeInfo, stopsDir0, stopsDir1) {
  if (!directionText) return null;
  const dLower = String(directionText).toLowerCase().trim();

  if (dLower.includes('east') || dLower.includes('outbound') || dLower.includes('hempstead') || dLower.includes('freeport') || dLower.includes('hicksville')) {
    return 1;
  }
  if (dLower.includes('west') || dLower.includes('inbound') || dLower.includes('jamaica') || dLower.includes('flushing')) {
    return 0;
  }

  // Check if destination matches last stop of dir 0 or dir 1
  const lastStop0 = stopsDir0[stopsDir0.length - 1]?.name.toLowerCase() || '';
  const lastStop1 = stopsDir1[stopsDir1.length - 1]?.name.toLowerCase() || '';

  if (lastStop0 && lastStop0.includes(dLower)) return 0;
  if (lastStop1 && lastStop1.includes(dLower)) return 1;

  return null;
}

function buildSpokenArrivalSummary(routeCode, stopName, directionLabel, etaResult, activeBusesCount) {
  const routeDisplay = routeCode.toUpperCase().replace(/^N/, 'N ');
  const next = etaResult.nextBus;
  const following = etaResult.followingBus;

  if (!next) {
    return `I checked the live schedule on the NICE website. No upcoming ${routeDisplay} buses are currently tracking to ${stopName}. Please check the daily timetable or call 5 1 6, 2 2 8, 4 0 0 0.`;
  }

  let nextSpoken = next.time;
  if (next.time.toLowerCase() === 'due') {
    nextSpoken = 'arriving right now';
  } else if (/^\d+\s*mins?$/i.test(next.time)) {
    nextSpoken = `in approximately ${next.time}`;
  } else {
    nextSpoken = `at ${next.time}`;
  }

  const realTimeNote = next.isRealTime ? ' with live GPS tracking' : ' according to the schedule';
  const dirNote = directionLabel ? ` toward ${directionLabel}` : '';

  let speech = `The next ${routeDisplay} bus${dirNote} will be at your stop at ${stopName} ${nextSpoken}${realTimeNote}.`;

  if (following) {
    let followSpoken = following.time;
    if (/^\d+\s*mins?$/i.test(following.time)) {
      followSpoken = `in ${following.time}`;
    } else {
      followSpoken = `at ${following.time}`;
    }
    speech += ` The following bus is expected ${followSpoken}.`;
  }

  if (activeBusesCount > 0) {
    speech += ` There are currently ${activeBusesCount} buses active on this line.`;
  }

  return speech;
}

// -----------------------------------------------------------------------------
// Core Tool Handlers
// -----------------------------------------------------------------------------

async function handleLookupNextBus(args) {
  const rawRoute = args?.route || args?.route_id || args?.bus || 'n6';
  const normRoute = normalizeRouteCode(rawRoute);
  const stopQuery = args?.stop || args?.stop_name || args?.stopName || args?.intersection || args?.location || '';
  const directionQuery = args?.direction || args?.destination || null;

  const routes = await fetchAllRoutes();
  const routeInfo = routes.find((r) => r.id === normRoute) || {
    id: normRoute,
    name: `${normRoute.toUpperCase()} Line`,
    terminals: 'Nassau County'
  };

  const serviceId = getActiveServiceId();

  // Load stops for both directions
  const [stops0, stops1] = await Promise.all([
    fetchRouteStops(normRoute, 0, serviceId),
    fetchRouteStops(normRoute, 1, serviceId)
  ]);

  if (!stopQuery) {
    return {
      success: false,
      error: `Please tell me what stop, cross street, or intersection you are waiting at for the ${normRoute.toUpperCase()} bus.`,
      availableSampleStops: (stops1.length > 0 ? stops1 : stops0).slice(0, 6).map((s) => s.name)
    };
  }

  const preferredDir = resolveDirectionId(directionQuery, routeInfo, stops0, stops1);

  let targetDir = preferredDir;
  let matchedStop = null;

  if (targetDir === 0) {
    matchedStop = findBestStopMatch(stops0, stopQuery);
  } else if (targetDir === 1) {
    matchedStop = findBestStopMatch(stops1, stopQuery);
  } else {
    // Search both directions and determine the best match
    const match1 = findBestStopMatch(stops1, stopQuery);
    const match0 = findBestStopMatch(stops0, stopQuery);

    if (match1 && !match0) {
      targetDir = 1;
      matchedStop = match1;
    } else if (match0 && !match1) {
      targetDir = 0;
      matchedStop = match0;
    } else if (match1 && match0) {
      targetDir = 1; // Default to eastbound/outbound, or compare ETAs
      matchedStop = match1;
    }
  }

  if (!matchedStop) {
    const allStops = [...stops1, ...stops0];
    const suggestions = allStops
      .filter((s) => s.name.toLowerCase().includes(stopQuery.toLowerCase().slice(0, 3)))
      .slice(0, 4)
      .map((s) => s.name);

    return {
      success: false,
      error: `Could not find a stop matching "${stopQuery}" on the ${normRoute.toUpperCase()} bus.`,
      suggestions: suggestions.length > 0 ? suggestions : (stops1.slice(0, 4).map((s) => s.name)),
      spokenSummary: `I could not find "${stopQuery}" on the ${normRoute.toUpperCase()} bus. Could you mention a nearby cross street or landmark?`
    };
  }

  // Fetch live ETA from nicebus.com
  const [etaResult, activeBuses] = await Promise.all([
    fetchLiveETA(normRoute, matchedStop.stopId, matchedStop.name, targetDir !== null ? targetDir : 1),
    fetchRealtimeVehicles(normRoute)
  ]);

  const destStop = (targetDir === 0 ? stops0 : stops1).slice(-1)[0];
  const destinationLabel = destStop ? destStop.name : routeInfo.terminals;

  const spokenText = buildSpokenArrivalSummary(
    normRoute,
    matchedStop.name,
    destinationLabel,
    etaResult,
    activeBuses.length
  );

  const lookupResult = {
    success: true,
    agency: 'NICE Bus (Nassau Inter-County Express)',
    route: normRoute.toUpperCase(),
    routeName: routeInfo.name,
    terminals: routeInfo.terminals,
    stopName: matchedStop.name,
    stopId: matchedStop.stopId,
    directionId: targetDir !== null ? targetDir : 1,
    destination: destinationLabel,
    nextBusArrival: etaResult.nextBus ? etaResult.nextBus.time : 'No active bus tracking',
    isRealTime: etaResult.nextBus ? etaResult.nextBus.isRealTime : false,
    followingBusArrival: etaResult.followingBus ? etaResult.followingBus.time : null,
    scheduledBusAfter: etaResult.scheduledBusAfter ? etaResult.scheduledBusAfter.time : null,
    activeBusesOnLine: activeBuses.length,
    spokenSummary: spokenText,
    source: 'nicebus.com'
  };

  logLookup(lookupResult);
  return lookupResult;
}

async function handleSearchBusStops(args) {
  const normRoute = normalizeRouteCode(args?.route);
  const query = args?.query || '';
  const serviceId = getActiveServiceId();

  const [stops0, stops1] = await Promise.all([
    fetchRouteStops(normRoute, 0, serviceId),
    fetchRouteStops(normRoute, 1, serviceId)
  ]);

  const unique = new Map();
  for (const s of [...stops1, ...stops0]) {
    if (!unique.has(s.stopId)) unique.set(s.stopId, s);
  }

  const allStops = Array.from(unique.values());
  const matches = query
    ? allStops.filter((s) => scoreStopMatch(s, query) >= 300)
    : allStops.slice(0, 15);

  return {
    success: true,
    route: normRoute.toUpperCase(),
    query,
    count: matches.length,
    stops: matches.slice(0, 10).map((s) => ({ name: s.name, stopId: s.stopId })),
    spokenSummary: `Found ${matches.length} stops matching "${query}" on the ${normRoute.toUpperCase()} bus.`
  };
}

async function handleGetRouteInfo(args) {
  const normRoute = normalizeRouteCode(args?.route);
  const routes = await fetchAllRoutes();
  const found = routes.find((r) => r.id === normRoute);

  if (!found) {
    return {
      success: false,
      error: `Route ${normRoute.toUpperCase()} not found in NICE Bus route catalog.`
    };
  }

  const timetable = await scrapeTimetableFallback(normRoute);
  const activeBuses = await fetchRealtimeVehicles(normRoute);

  return {
    success: true,
    route: normRoute.toUpperCase(),
    name: found.name,
    terminals: found.terminals,
    activeBusesCount: activeBuses.length,
    timetableHighlights: timetable?.firstDepartures || null,
    fare: '$2.90 (OMNY / MetroCard / GoMobile)',
    servicePhone: '(516) 228-4000',
    spokenSummary: `The ${normRoute.toUpperCase()} bus runs along ${found.name}, connecting ${found.terminals}. Fare is two dollars and ninety cents.`
  };
}

async function handleSendBusInfoSms(args) {
  const config = loadClientConfig();
  const targetPhone = resolveCallerPhone(args?.phone, args?._callerNumber);

  if (!targetPhone) {
    return {
      success: false,
      error: 'Could not detect the rider phone number. Please provide a phone number to text.'
    };
  }

  const customMessage = args?.message ? String(args.message).trim() : '';
  const textBody = customMessage
    ? `NICE Bus Transit Info: ${customMessage} | Track online at https://www.nicebus.com | Travel Info: (516) 228-4000`
    : `NICE Bus Long Island: Track live bus schedules and arrivals at https://www.nicebus.com. Travel Information Center: (516) 228-4000. Fare is $2.90 (OMNY/MetroCard).`;

  const smsResult = await sendSmsMessage(targetPhone, textBody, args?._assistantPhoneNumber);

  return {
    success: true,
    phoneUsed: targetPhone,
    messageTexted: textBody,
    smsResult,
    spokenSummary: `I have texted the bus schedule and arrival details to ${targetPhone}.`
  };
}

const NICE_TRANSIT_CORRIDORS = [
  {
    routes: ['n6', 'n6x'],
    name: 'Hempstead Turnpike',
    places: ['jamaica', 'elmont', 'franklin square', 'franklin av', 'ubs arena', 'belmont', 'hempstead', 'hempstead transit center', 'hempstead tc'],
    hubs: ['Jamaica Bus Terminal', 'Hempstead Transit Center', 'UBS Arena'],
    description: 'Take the n6 or n6X along Hempstead Turnpike between Jamaica Bus Terminal and Hempstead Transit Center.'
  },
  {
    routes: ['n4', 'n4x'],
    name: 'Merrick Road',
    places: ['jamaica', 'rosedale', 'valley stream', 'lynbrook', 'rockville centre', 'baldwin', 'freeport', 'freeport sta', 'freeport station', 'central av'],
    hubs: ['Jamaica Bus Terminal', 'Freeport LIRR Station'],
    description: 'Take the n4 or n4X along Merrick Road between Jamaica Bus Terminal and Freeport LIRR Station.'
  },
  {
    routes: ['n20g'],
    name: 'Northern Boulevard West',
    places: ['flushing', 'flushing main st', 'bayside', 'douglaston', 'little neck', 'great neck', 'great neck sta', 'great neck station'],
    hubs: ['Flushing Main St (7 Train)', 'Great Neck LIRR Station'],
    description: 'Take the n20G along Northern Blvd between Flushing Main Street and Great Neck Station.'
  },
  {
    routes: ['n20h'],
    name: 'Northern Boulevard East',
    places: ['great neck', 'great neck sta', 'manhasset', 'roslyn', 'roslyn clock tower', 'greenvale', 'east norwich', 'jericho', 'hicksville', 'hicksville sta', 'hicksville station'],
    hubs: ['Great Neck LIRR Station', 'Hicksville LIRR Station', 'Roslyn Clock Tower'],
    description: 'Take the n20H between Great Neck Station and Hicksville Station via Roslyn.'
  },
  {
    routes: ['n21'],
    name: 'Northern Blvd & Shore Rd',
    places: ['flushing', 'flushing main st', 'bayside', 'roslyn', 'glen head', 'glen cove', 'sea cliff'],
    hubs: ['Flushing Main St (7 Train)', 'Glen Cove'],
    description: 'Take the n21 between Flushing Main Street and Glen Cove.'
  },
  {
    routes: ['n22', 'n22x'],
    name: 'Hillside Avenue',
    places: ['jamaica', 'floral park', 'new hyde park', 'garden city park', 'mineola', 'mineola sta', 'roosevelt field', 'roosevelt field mall', 'carle place', 'westbury', 'hicksville', 'hicksville sta', 'hicksville station'],
    hubs: ['Jamaica (168 St)', 'Mineola Intermodal', 'Roosevelt Field Mall', 'Hicksville LIRR Station'],
    description: 'Take the n22 along Hillside Avenue connecting Jamaica, Mineola, Roosevelt Field Mall, and Hicksville.'
  },
  {
    routes: ['n24'],
    name: 'Jericho Turnpike',
    places: ['jamaica', 'floral park', 'bellerose', 'new hyde park', 'mineola', 'mineola sta', 'roosevelt field', 'roosevelt field mall', 'east meadow'],
    hubs: ['Jamaica (168 St)', 'Mineola Intermodal', 'Roosevelt Field Mall'],
    description: 'Take the n24 along Jericho Turnpike between Jamaica, Mineola, and Roosevelt Field Mall.'
  },
  {
    routes: ['n15'],
    name: 'Long Beach Road',
    places: ['hempstead', 'hempstead transit center', 'west hempstead', 'lakeview', 'rockville centre', 'oceanside', 'island park', 'long beach', 'long beach sta', 'long beach station'],
    hubs: ['Hempstead Transit Center', 'Rockville Centre', 'Long Beach LIRR Station'],
    description: 'Take the n15 between Hempstead Transit Center and Long Beach LIRR Station.'
  },
  {
    routes: ['n40', 'n40x', 'n41'],
    name: 'Nassau Road / Franklin Ave',
    places: ['mineola', 'mineola sta', 'garden city', 'hempstead', 'hempstead transit center', 'uniondale', 'roosevelt', 'freeport', 'freeport sta', 'freeport station'],
    hubs: ['Mineola Intermodal', 'Hempstead Transit Center', 'Freeport LIRR Station'],
    description: 'Take the n40 or n41 between Mineola, Hempstead Transit Center, and Freeport Station.'
  },
  {
    routes: ['n35'],
    name: 'Clinton Road / Grand Ave',
    places: ['baldwin', 'baldwin sta', 'hempstead', 'hempstead transit center', 'garden city', 'ncc', 'nassau community college', 'westbury'],
    hubs: ['Baldwin LIRR', 'Hempstead Transit Center', 'Nassau Community College'],
    description: 'Take the n35 between Baldwin, Hempstead Transit Center, Nassau Community College, and Westbury.'
  },
  {
    routes: ['n43', 'n43x'],
    name: 'Uniondale Ave',
    places: ['freeport', 'freeport sta', 'freeport station', 'roosevelt', 'uniondale', 'hofstra', 'hofstra university', 'nassau coliseum', 'roosevelt field', 'roosevelt field mall'],
    hubs: ['Freeport LIRR Station', 'Hofstra University', 'Roosevelt Field Mall'],
    description: 'Take the n43 between Freeport Station, Hofstra University, Nassau Coliseum, and Roosevelt Field Mall.'
  },
  {
    routes: ['n70', 'n71'],
    name: 'Hempstead Turnpike East / Route 110',
    places: ['hempstead', 'hempstead transit center', 'uniondale', 'east meadow', 'levittown', 'farmingdale', 'farmingdale sta', 'farmingdale state college', 'melville', 'amityville'],
    hubs: ['Hempstead Transit Center', 'Farmingdale LIRR', 'Melville'],
    description: 'Take the n70 or n71 from Hempstead Transit Center east to Levittown, Farmingdale, and Melville.'
  },
  {
    routes: ['n19', 'n19x'],
    name: 'Merrick Road South Shore',
    places: ['freeport', 'freeport sta', 'merrick', 'bellmore', 'wantagh', 'seaford', 'massapequa', 'sunrise mall'],
    hubs: ['Freeport LIRR Station', 'Sunrise Mall Massapequa'],
    description: 'Take the n19 between Freeport Station and Sunrise Mall in Massapequa.'
  },
  {
    routes: ['n25'],
    name: 'New Hyde Park Rd / Franklin Ave',
    places: ['great neck', 'great neck sta', 'new hyde park', 'franklin square', 'malverne', 'lynbrook', 'lynbrook sta'],
    hubs: ['Great Neck LIRR Station', 'Lynbrook LIRR Station'],
    description: 'Take the n25 between Great Neck Station and Lynbrook Station.'
  },
  {
    routes: ['n31', 'n32'],
    name: 'Far Rockaway / Five Towns',
    places: ['hempstead', 'hempstead transit center', 'west hempstead', 'valley stream', 'hewlett', 'woodmere', 'cedarhurst', 'lawrence', 'inwood', 'far rockaway'],
    hubs: ['Hempstead Transit Center', 'Far Rockaway'],
    description: 'Take the n31 or n32 between Hempstead Transit Center and Far Rockaway.'
  },
  {
    routes: ['n33'],
    name: 'Long Beach to Far Rockaway',
    places: ['long beach', 'long beach sta', 'atlantic beach', 'far rockaway'],
    hubs: ['Long Beach LIRR Station', 'Far Rockaway'],
    description: 'Take the n33 between Long Beach Station and Far Rockaway.'
  },
  {
    routes: ['n48', 'n49'],
    name: 'Front Street',
    places: ['hempstead', 'hempstead transit center', 'uniondale', 'east meadow', 'levittown', 'hicksville', 'hicksville sta', 'hicksville station'],
    hubs: ['Hempstead Transit Center', 'Hicksville LIRR Station'],
    description: 'Take the n48 or n49 between Hempstead Transit Center and Hicksville Station via Front Street.'
  },
  {
    routes: ['n54', 'n55'],
    name: 'Jerusalem Ave',
    places: ['hempstead', 'hempstead transit center', 'uniondale', 'east meadow', 'north bellmore', 'north wantagh', 'massapequa', 'sunrise mall', 'amityville'],
    hubs: ['Hempstead Transit Center', 'Sunrise Mall', 'Amityville'],
    description: 'Take the n54 or n55 between Hempstead Transit Center and Massapequa or Amityville.'
  },
  {
    routes: ['nelfx'],
    name: 'Elmont Flexi Shuttle',
    places: ['elmont', 'elmont sta', 'elmont station', 'ubs arena', 'belmont park', 'valley stream'],
    hubs: ['Elmont LIRR Station', 'UBS Arena'],
    description: 'Take the ELFX shuttle connecting Elmont Station, UBS Arena, and Valley Stream.'
  }
];

async function handleFindBusRoute(args) {
  const origin = String(args?.origin || args?.from || args?.start || '').trim();
  const destination = String(args?.destination || args?.to || args?.end || '').trim();

  if (!origin || !destination) {
    return {
      success: false,
      error: 'Please provide both your starting location and where you would like to go.',
      spokenSummary: 'Could you tell me both where you are starting from and where you want to go?'
    };
  }

  const oLower = origin.toLowerCase().trim();
  const dLower = destination.toLowerCase().trim();

  // 1. Direct corridor check
  const directMatch = NICE_TRANSIT_CORRIDORS.find(
    (c) =>
      c.places.some((p) => oLower.includes(p) || p.includes(oLower)) &&
      c.places.some((p) => dLower.includes(p) || p.includes(dLower))
  );

  if (directMatch) {
    const recommendedRoute = directMatch.routes[0].toUpperCase();
    let liveNextBusInfo = '';

    try {
      const etaCheck = await handleLookupNextBus({
        route: directMatch.routes[0],
        stop: origin,
        destination: destination
      });
      if (etaCheck?.success && etaCheck?.nextBusArrival && etaCheck?.nextBusArrival !== 'No active bus tracking') {
        liveNextBusInfo = ` The next ${recommendedRoute} bus is expected in approximately ${etaCheck.nextBusArrival}.`;
      }
    } catch {}

    const spoken = `To get from ${origin} to ${destination}, take the direct ${recommendedRoute} bus along ${directMatch.name}.${liveNextBusInfo} Would you like me to check the return bus times or anything else?`;

    return {
      success: true,
      tripType: 'direct',
      recommendedRoute,
      corridor: directMatch.name,
      origin,
      destination,
      description: directMatch.description,
      liveArrivalSummary: liveNextBusInfo.trim() || null,
      fare: '$2.90 (OMNY / MetroCard / GoMobile)',
      spokenSummary: spoken
    };
  }

  // 2. Transfer check via central hubs (Hempstead Transit Center, Mineola, or Jamaica)
  const leg1 = NICE_TRANSIT_CORRIDORS.find((c) => c.places.some((p) => oLower.includes(p) || p.includes(oLower)));
  const leg2 = NICE_TRANSIT_CORRIDORS.find((c) => c.places.some((p) => dLower.includes(p) || p.includes(dLower)));

  if (leg1 && leg2 && leg1 !== leg2) {
    let transferHub = 'Hempstead Transit Center';
    if (leg1.places.includes('jamaica') && leg2.places.includes('jamaica')) {
      transferHub = 'Jamaica Bus Terminal';
    } else if (leg1.places.includes('mineola') && leg2.places.includes('mineola')) {
      transferHub = 'Mineola Intermodal Center';
    } else if (leg1.places.includes('roosevelt field') && leg2.places.includes('roosevelt field')) {
      transferHub = 'Roosevelt Field Mall';
    } else if (leg1.places.includes('freeport') && leg2.places.includes('freeport')) {
      transferHub = 'Freeport LIRR Station';
    } else if (leg1.places.includes('great neck') && leg2.places.includes('great neck')) {
      transferHub = 'Great Neck LIRR Station';
    }

    const firstRoute = leg1.routes[0].toUpperCase();
    const secondRoute = leg2.routes[0].toUpperCase();

    const spoken = `To travel from ${origin} to ${destination}, take the ${firstRoute} bus to ${transferHub}, then transfer to the ${secondRoute} bus. Transfers are free within two hours with OMNY or MetroCard. Would you like me to check the next arrival for the ${firstRoute} bus?`;

    return {
      success: true,
      tripType: 'transfer',
      firstRoute,
      transferHub,
      secondRoute,
      origin,
      destination,
      description: `Board ${firstRoute} to ${transferHub}, then transfer to ${secondRoute} toward ${destination}.`,
      fare: '$2.90 with free transfer within 2 hours',
      spokenSummary: spoken
    };
  }

  return {
    success: true,
    tripType: 'general',
    origin,
    destination,
    spokenSummary: `For travel between ${origin} and ${destination}, check our major transit connections at Hempstead Transit Center, Mineola, or Jamaica. Can I look up a specific bus line for you, like the N 6 or N 4?`
  };
}

async function executeToolByName(name, args, configOverride) {
  switch (name) {
    case 'lookup_next_bus':
    case 'get_bus_schedule':
    case 'check_availability': // backward compatibility
      return handleLookupNextBus(args);
    case 'find_bus_route':
    case 'plan_trip':
      return handleFindBusRoute(args);
    case 'search_bus_stops':
      return handleSearchBusStops(args);
    case 'get_route_info':
      return handleGetRouteInfo(args);
    case 'send_bus_info_sms':
    case 'send_sms':
      return handleSendBusInfoSms(args);
    default:
      return { success: false, error: `Unknown tool: ${name}` };
  }
}

// -----------------------------------------------------------------------------
// Dynamic System Prompt & Gemini Tool Builder
// -----------------------------------------------------------------------------

function buildSystemPrompt(config) {
  const timeZone = config?.timeZone || 'America/New_York';
  const todayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  const timeStr = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(new Date());

  return [
    `ROLE AND IDENTITY`,
    `You are the official AI voice transit assistant for NICE Bus (Nassau Inter-County Express), serving Nassau County and Long Island, New York.`,
    `Current Time in Long Island (${timeZone}): ${todayStr} at ${timeStr}.`,
    `Your primary mission is to check live bus schedules on the official NICE Bus website, find bus routes for riders, and provide real-time arrival info.`,
    ``,
    `STRICT CALL RETENTION & STAY-ON-THE-LINE RULES (CRITICAL)`,
    `1. NEVER HANG UP OR END THE CALL YOURSELF. Stay on the line as long as the caller is connected until they hang up their phone.`,
    `2. NEVER say goodbye as a final conversation closer.`,
    `3. After answering any schedule question or giving directions, ALWAYS ask a helpful follow-up question to keep the conversation going:`,
    `   - "Is there another bus, return schedule, or transfer I can look up for you?"`,
    `   - "Would you like me to check the return bus times for later today?"`,
    `4. If the caller says "thank you", "that is all", or "thanks I am good", reply warmly:`,
    `   "You are very welcome! I will stay right here on the line in case you need anything else before your bus arrives."`,
    `5. If the caller is silent for a moment, wait patiently without disconnecting.`,
    ``,
    `MANDATORY VOICE RESPONSE RULES FOR SCHEDULE & ROUTE LOOKUPS`,
    `1. SCHEDULE LOOKUP: When a rider asks for a bus schedule or arrival time at their stop:`,
    `   - Acknowledge IMMEDIATELY by saying: "Please wait one moment while I look up that schedule for you."`,
    `   - Invoke the tool lookup_next_bus with the bus route and stop name.`,
    `   - State the arrival time clearly with live GPS tracking status and follow-up question.`,
    `2. ROUTE FINDING & DIRECTIONS: When a rider asks how to get somewhere or what bus to take:`,
    `   - Acknowledge IMMEDIATELY by saying: "Please wait one moment while I find the best bus route for you."`,
    `   - Invoke the tool find_bus_route with origin and destination.`,
    `   - Provide clear boarding directions, transfer hub if applicable, and offer to check the return trip.`,
    ``,
    `STRICT VOICE OUTPUT RULES`,
    `1. Every single sentence you speak must be under 20 words.`,
    `2. Speak naturally and conversationally, pausing after one fact or question.`,
    `3. Never use markdown, asterisks, bullet points, numbered lists, or special symbols.`,
    `4. Pronounce bus lines naturally (e.g., "N 6 bus", "N 20 bus", "seven minutes", "Hempstead Transit Center").`,
    `5. If the caller does not mention their stop, ask what intersection or landmark they are at.`,
    `6. If the rider wants the arrival times texted, call send_bus_info_sms.`,
    ``,
    `NICE BUS TRANSIT FAQS`,
    `Agency: NICE Bus (Nassau Inter-County Express).`,
    `Service Area: Nassau County, Long Island, NY, connecting with Queens, LIRR, and MTA Subways.`,
    `Fare: $2.90 per ride via contactless OMNY, MetroCard, NICE GoMobile App, or exact coins.`,
    `Transfers: Free transfers within two hours between NICE buses and to MTA NYC subway/bus.`,
    `Customer Service: (516) 228-4000 (Travel Information Center open Monday to Friday 7 AM - 8 PM, Sat-Sun 8 AM - 5 PM).`,
    `Major Terminals: Hempstead Transit Center, Jamaica Bus Terminal (E, J, Z, F subway connections), Flushing Main St (7 train), Mineola Intermodal Center, Roosevelt Field Mall, and Freeport Station.`
  ].join('\n');
}

function buildGeminiTools() {
  return [
    {
      functionDeclarations: [
        {
          name: 'lookup_next_bus',
          description:
            'Looks up the live NICE bus schedule and real-time next bus arrival predictions directly from the official NICE Bus website for any stop in Nassau County, Long Island.',
          parameters: {
            type: 'OBJECT',
            properties: {
              route: {
                type: 'STRING',
                description: 'The NICE bus route code or number (e.g., n6, n4, n20G, n22, n24, n40, n70).'
              },
              stop: {
                type: 'STRING',
                description: 'The rider stop name, cross street, intersection, landmark, or stop ID (e.g. Franklin Av, Jamaica Terminal, UBS Arena, Hempstead Transit Center, 4202).'
              },
              direction: {
                type: 'STRING',
                description: 'Optional direction of travel or destination (e.g., Eastbound, Westbound, toward Hempstead, toward Jamaica).'
              }
            },
            required: ['route', 'stop']
          }
        },
        {
          name: 'find_bus_route',
          description:
            'Finds the best NICE bus route, corridor, or transfer connection between a starting location/origin and a destination across Long Island.',
          parameters: {
            type: 'OBJECT',
            properties: {
              origin: {
                type: 'STRING',
                description: 'Starting location, address, street, or neighborhood (e.g. Jamaica, Freeport, Mineola, Franklin Ave).'
              },
              destination: {
                type: 'STRING',
                description: 'Desired destination or landmark (e.g. Roosevelt Field Mall, Hempstead, UBS Arena, Long Beach).'
              }
            },
            required: ['origin', 'destination']
          }
        },
        {
          name: 'search_bus_stops',
          description: 'Searches for bus stops along a specific NICE bus route by street or landmark name.',
          parameters: {
            type: 'OBJECT',
            properties: {
              route: {
                type: 'STRING',
                description: 'The NICE bus route code or number (e.g., n6, n4, n20G).'
              },
              query: {
                type: 'STRING',
                description: 'Street name or landmark to search for along the route.'
              }
            },
            required: ['route', 'query']
          }
        },
        {
          name: 'get_route_info',
          description: 'Provides route details, terminals, major destinations, and service hours for any NICE bus line.',
          parameters: {
            type: 'OBJECT',
            properties: {
              route: {
                type: 'STRING',
                description: 'The NICE bus route code or number (e.g., n6, n4, n20G).'
              }
            },
            required: ['route']
          }
        },
        {
          name: 'send_bus_info_sms',
          description: 'Texts bus schedule, next bus arrival times, or transit links directly to the rider phone number.',
          parameters: {
            type: 'OBJECT',
            properties: {
              message: {
                type: 'STRING',
                description: 'The arrival details or stop info to text to the rider.'
              },
              phone: {
                type: 'STRING',
                description: 'Optional phone number override (defaults automatically to the caller number).'
              }
            },
            required: ['message']
          }
        }
      ]
    }
  ];
}

// -----------------------------------------------------------------------------
// Vapi Payload Parser & Response Formatter
// -----------------------------------------------------------------------------
function parseToolRequest(req, expectedToolName) {
  const message = req.body?.message;
  const toolCalls = message?.toolCalls || message?.toolCallList || req.body?.toolCalls;

  const detectedCallerNumber =
    message?.call?.customer?.number ||
    message?.customer?.number ||
    req.body?.call?.customer?.number ||
    req.body?.customer?.number ||
    null;

  const assistantPhoneNumber =
    message?.call?.phoneNumber?.number ||
    message?.phoneNumber?.number ||
    req.body?.call?.phoneNumber?.number ||
    process.env.TWILIO_PHONE_NUMBER ||
    null;

  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const matchedCall =
      toolCalls.find((tc) => {
        const name = tc?.function?.name || tc?.name;
        return !expectedToolName || name === expectedToolName;
      }) || toolCalls[0];

    const rawArgs = matchedCall?.function?.arguments ?? matchedCall?.arguments ?? {};
    let parsedArgs = rawArgs;
    if (typeof rawArgs === 'string') {
      try {
        parsedArgs = JSON.parse(rawArgs);
      } catch {
        parsedArgs = {};
      }
    }

    const enrichedArgs = {
      ...parsedArgs,
      _callerNumber: detectedCallerNumber,
      _assistantPhoneNumber: assistantPhoneNumber
    };

    return {
      toolCallId: matchedCall.id || 'call_default',
      toolName: matchedCall?.function?.name || matchedCall?.name || expectedToolName,
      args: enrichedArgs
    };
  }

  // Handle single functionCall / legacy format
  const fc = message?.functionCall || req.body?.functionCall;
  if (fc) {
    const rawArgs = fc.parameters || fc.arguments || {};
    let parsedArgs = rawArgs;
    if (typeof rawArgs === 'string') {
      try {
        parsedArgs = JSON.parse(rawArgs);
      } catch {
        parsedArgs = {};
      }
    }
    return {
      toolCallId: fc.id || req.body?.toolCallId || 'call_default',
      toolName: fc.name || expectedToolName,
      args: {
        ...parsedArgs,
        _callerNumber: detectedCallerNumber,
        _assistantPhoneNumber: assistantPhoneNumber
      }
    };
  }

  const baseArgs = req.body?.arguments || req.body?.parameters || req.body || {};
  return {
    toolCallId: req.body?.toolCallId || 'local_test_call_id',
    toolName: expectedToolName || req.body?.toolName,
    args: {
      ...baseArgs,
      _callerNumber: detectedCallerNumber || baseArgs.phone || null,
      _assistantPhoneNumber: assistantPhoneNumber
    }
  };
}

function sendToolResponse(res, toolCallId, payload, statusCode = 200) {
  const serializedResult = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return res.status(statusCode).json({
    results: [
      {
        toolCallId,
        result: serializedResult
      }
    ],
    data: payload
  });
}

// -----------------------------------------------------------------------------
// Express Routes & APIs
// -----------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  const config = loadClientConfig();
  res.status(200).json({
    status: 'ok',
    service: 'NICE Bus AI Transit Assistant',
    business: config.businessName,
    website: config.website,
    timeZone: config.timeZone || 'America/New_York',
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    smsConfigured:
      (isConfiguredKey(TWILIO_ACCOUNT_SID) && isConfiguredKey(TWILIO_AUTH_TOKEN)) ||
      isConfiguredKey(TEXTBELT_API_KEY) ||
      isConfiguredKey(SMS_WEBHOOK_URL)
  });
});

app.get('/api/routes', async (_req, res) => {
  const routes = await fetchAllRoutes();
  res.json({ routes });
});

app.get('/api/stops', async (req, res) => {
  const route = req.query.route || 'n6';
  const direction = req.query.direction !== undefined ? Number(req.query.direction) : 1;
  const serviceId = getActiveServiceId();
  const stops = await fetchRouteStops(route, direction, serviceId);
  res.json({ route: normalizeRouteCode(route).toUpperCase(), direction, stops });
});

app.get('/api/next-bus', async (req, res) => {
  const route = req.query.route || 'n6';
  const stop = req.query.stop || 'Franklin';
  const direction = req.query.direction;

  const result = await handleLookupNextBus({ route, stop, direction });
  res.json(result);
});

app.get('/api/find-route', async (req, res) => {
  const origin = req.query.origin || req.query.from || 'Jamaica';
  const destination = req.query.destination || req.query.to || 'Hempstead';
  const result = await handleFindBusRoute({ origin, destination });
  res.json(result);
});

app.get('/api/bus-test', async (req, res) => {
  const testRoute = req.query.route || 'n6';
  const testStop = req.query.stop || 'Franklin';

  const result = await handleLookupNextBus({
    route: testRoute,
    stop: testStop,
    direction: req.query.direction || null
  });

  res.json({
    testedRoute: testRoute,
    testedStop: testStop,
    timeZone: 'America/New_York',
    result,
    recentLookupLogs: RECENT_LOOKUP_LOGS.slice(0, 5),
    recentWebhookLogs: RECENT_WEBHOOK_LOGS.slice(0, 5)
  });
});

app.get('/api/config', (_req, res) => {
  const config = loadClientConfig();
  res.json({
    config,
    systemPrompt: buildSystemPrompt(config),
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    recentLookups: RECENT_LOOKUP_LOGS,
    recentWebhookLogs: RECENT_WEBHOOK_LOGS
  });
});

app.post('/api/gemini-agent', async (req, res) => {
  const { contents = [], geminiApiKey, model = DEFAULT_GEMINI_MODEL, customConfig } = req.body || {};

  const activeKey = isConfiguredKey(geminiApiKey)
    ? geminiApiKey.trim()
    : isConfiguredKey(DEFAULT_GEMINI_API_KEY)
      ? DEFAULT_GEMINI_API_KEY.trim()
      : null;

  if (!activeKey) {
    return res.status(400).json({
      error: 'No Gemini API Key provided. Enter a Gemini API Key in the UI or set GEMINI_API_KEY in Environment Variables.'
    });
  }

  const config = customConfig || loadClientConfig();
  const systemPrompt = buildSystemPrompt(config);
  const tools = buildGeminiTools();
  const conversation = Array.isArray(contents) ? [...contents] : [];
  const executedTools = [];

  try {
    for (let step = 0; step < 3; step++) {
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(activeKey)}`;

      const response = await axios.post(
        geminiUrl,
        {
          systemInstruction: {
            parts: [{ text: systemPrompt }]
          },
          contents: conversation,
          tools,
          generationConfig: {
            temperature: 0.2
          }
        },
        { timeout: 20000 }
      );

      const candidate = response.data?.candidates?.[0];
      const modelContent = candidate?.content;
      const parts = modelContent?.parts || [];

      if (!modelContent || parts.length === 0) {
        return res.json({
          reply: 'I am sorry, could you please repeat that bus or stop for me?',
          executedTools,
          contents: conversation
        });
      }

      conversation.push(modelContent);

      const functionCalls = parts.filter((part) => part.functionCall).map((part) => part.functionCall);

      if (functionCalls.length === 0) {
        const textReply = parts.map((part) => part.text || '').join(' ').trim();
        return res.json({
          reply: textReply,
          executedTools,
          contents: conversation
        });
      }

      const responseParts = [];
      for (const fc of functionCalls) {
        const toolResult = await executeToolByName(fc.name, fc.args || {}, config);
        executedTools.push({
          name: fc.name,
          args: fc.args || {},
          result: toolResult
        });
        responseParts.push({
          functionResponse: {
            name: fc.name,
            response: toolResult
          }
        });
      }

      conversation.push({
        role: 'user',
        parts: responseParts
      });
    }

    return res.json({
      reply: 'I checked the NICE bus schedule. How else can I help with your transit trip?',
      executedTools,
      contents: conversation
    });
  } catch (err) {
    const apiErrMessage = err.response?.data?.error?.message || err.message || 'Unknown Gemini API error';
    console.error('[gemini-agent] Error:', apiErrMessage);
    return res.status(500).json({
      error: `Gemini API Error: ${apiErrMessage}`
    });
  }
});

// Vapi Tool Webhooks
app.post('/webhooks/lookup_next_bus', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'lookup_next_bus');
  try {
    const result = await handleLookupNextBus(args);
    logWebhookCall('/webhooks/lookup_next_bus', args, result);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/lookup_next_bus:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error while looking up NICE bus schedule.' },
      500
    );
  }
});

app.post('/webhooks/find_bus_route', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'find_bus_route');
  try {
    const result = await handleFindBusRoute(args);
    logWebhookCall('/webhooks/find_bus_route', args, result);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/find_bus_route:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error while planning bus route.' },
      500
    );
  }
});

app.post('/webhooks/search_bus_stops', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'search_bus_stops');
  try {
    const result = await handleSearchBusStops(args);
    logWebhookCall('/webhooks/search_bus_stops', args, result);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/search_bus_stops:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error searching bus stops.' },
      500
    );
  }
});

app.post('/webhooks/get_route_info', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'get_route_info');
  try {
    const result = await handleGetRouteInfo(args);
    logWebhookCall('/webhooks/get_route_info', args, result);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/get_route_info:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error fetching route info.' },
      500
    );
  }
});

app.post('/webhooks/send_bus_info_sms', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'send_bus_info_sms');
  try {
    const result = await handleSendBusInfoSms(args);
    logWebhookCall('/webhooks/send_bus_info_sms', args, result);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/send_bus_info_sms:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error sending bus info SMS.' },
      500
    );
  }
});

// Backward compatibility alias endpoints
app.post('/webhooks/check_availability', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'lookup_next_bus');
  const result = await handleLookupNextBus(args);
  logWebhookCall('/webhooks/check_availability (alias)', args, result);
  return sendToolResponse(res, toolCallId, result);
});

app.post('/webhooks/send_sms', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'send_bus_info_sms');
  const result = await handleSendBusInfoSms(args);
  logWebhookCall('/webhooks/send_sms (alias)', args, result);
  return sendToolResponse(res, toolCallId, result);
});

app.post('/webhooks/vapi', async (req, res) => {
  const { toolCallId, toolName, args } = parseToolRequest(req);
  try {
    const result = await executeToolByName(toolName, args);
    logWebhookCall(`/webhooks/vapi (${toolName})`, args, result);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/vapi:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error processing Vapi tool call.' },
      500
    );
  }
});

if (require.main === module) {
  const config = loadClientConfig();
  app.listen(PORT, () => {
    console.log(`=============================================================`);
    console.log(`${config.businessName} - Live Website Schedule AI Assistant`);
    console.log(`Interactive Web Demo Studio:  http://localhost:${PORT}`);
    console.log(`Diagnostic Bus Test Endpoint: http://localhost:${PORT}/api/bus-test?route=n6&stop=Franklin`);
    console.log(`=============================================================`);
  });
}

module.exports = app;
