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
const CALENDAR_API_KEY = process.env.CALENDAR_API_KEY;
const CALENDAR_EVENT_TYPE_ID = process.env.CALENDAR_EVENT_TYPE_ID;
const GOOGLE_CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const CRM_API_KEY = process.env.CRM_API_KEY;
const CRM_API_BASE_URL = process.env.CRM_API_BASE_URL || 'https://api.example-dental-crm.com/v1';
const DEFAULT_GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';

function loadClientConfig() {
  try {
    const configPath = path.join(__dirname, 'client_config.json');
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.warn('Could not read client_config.json, using fallback metadata.', err.message);
    return {
      businessName: 'Smith Family Dental',
      industry: 'Healthcare / Dental Clinic',
      receptionistName: 'Clara',
      address: '742 Evergreen Terrace, Suite 200, Springfield',
      landmark: 'Across from Community Memorial Park',
      hours: 'Monday through Friday 8 AM to 5 PM, Saturday 9 AM to 1 PM',
      closedDays: 'Sundays and major holidays',
      timeZone: 'America/New_York',
      slotDurationMinutes: 30,
      acceptedInsuranceOrPayment: 'Delta Dental, Cigna, MetLife, Aetna, and major credit cards',
      appointmentTypes: ['general_checkup', 'cleaning', 'consultation', 'root_canal_or_crown', 'emergency_exam'],
      emergencyProtocol: {
        enabled: true,
        lifeThreateningSymptoms: 'trouble breathing, difficulty swallowing, uncontrolled bleeding, or high fever with swelling',
        lifeThreateningAction: 'Instruct the caller to hang up and call 9 1 1 immediately.',
        urgentSymptoms: 'severe pain, trauma, or acute swelling'
      }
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

// -----------------------------------------------------------------------------
// Date & Timezone Helpers for Live Calendar Slot & Booking Conversion
// -----------------------------------------------------------------------------

const recentSlotIsoCache = new Map();
let cachedCalEventType = null;

function getActiveTimeZone(config) {
  return process.env.TIMEZONE || config?.timeZone || 'America/New_York';
}

function formatIsoToSpokenTime(isoString, timeZone) {
  const dateObj = new Date(isoString);
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(dateObj);
}

function normalizeTimeLabel(timeStr) {
  if (!timeStr) return '';
  return String(timeStr)
    .trim()
    .toUpperCase()
    .replace(/^0(\d:)/, '$1')
    .replace(/\s+/g, ' ');
}

function localDateTimeToIso(dateStr, timeStr, timeZone) {
  const cacheKey = `${dateStr}|${normalizeTimeLabel(timeStr)}`;
  if (recentSlotIsoCache.has(cacheKey)) {
    return recentSlotIsoCache.get(cacheKey);
  }

  if (timeStr && timeStr.includes('T') && !isNaN(Date.parse(timeStr))) {
    return new Date(timeStr).toISOString();
  }

  const [year, month, day] = dateStr.split('-').map(Number);
  const cleaned = String(timeStr).trim().toUpperCase();
  const match = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!match) {
    throw new Error(`Unrecognized time format: "${timeStr}". Expected format like "1:30 PM".`);
  }

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2] || '0', 10);
  const meridiem = match[3];

  if (meridiem === 'PM' && hours < 12) hours += 12;
  if (meridiem === 'AM' && hours === 12) hours = 0;

  const approxUtc = new Date(Date.UTC(year, month - 1, day, hours, minutes, 0));
  const tzParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(approxUtc);

  const partMap = {};
  for (const p of tzParts) {
    partMap[p.type] = p.value;
  }
  const tzHour = partMap.hour === '24' ? 0 : parseInt(partMap.hour, 10);
  const asIfUtc = Date.UTC(
    parseInt(partMap.year, 10),
    parseInt(partMap.month, 10) - 1,
    parseInt(partMap.day, 10),
    tzHour,
    parseInt(partMap.minute, 10),
    0
  );

  const offsetMs = asIfUtc - approxUtc.getTime();
  const exactUtc = new Date(approxUtc.getTime() - offsetMs);
  return exactUtc.toISOString();
}

// -----------------------------------------------------------------------------
// Live Cal.com Calendar Integration (Auto Event-Type Discovery + Slots + Bookings)
// -----------------------------------------------------------------------------

async function resolveCalEventType(apiKey) {
  if (CALENDAR_EVENT_TYPE_ID && String(CALENDAR_EVENT_TYPE_ID).trim() !== '') {
    return {
      eventTypeId: Number(String(CALENDAR_EVENT_TYPE_ID).trim()),
      title: 'Configured Event Type'
    };
  }

  if (cachedCalEventType) {
    return cachedCalEventType;
  }

  const diagnostics = [];

  // 1. Try Cal.com v2 /event-types (supports cal_live_... keys)
  try {
    const resV2 = await axios.get('https://api.cal.com/v2/event-types', {
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        'cal-api-version': '2024-06-14'
      },
      timeout: 8000
    });
    const rawData = resV2.data?.data;
    const groups = rawData?.eventTypeGroups || [];
    const flatTypes = Array.isArray(rawData)
      ? rawData
      : Array.isArray(resV2.data?.eventTypes)
        ? resV2.data.eventTypes
        : rawData?.eventTypes || groups.flatMap((g) => g.eventTypes || []) || [];

    const active = flatTypes.find((et) => !et.hidden) || flatTypes[0];
    if (active && active.id) {
      cachedCalEventType = {
        eventTypeId: Number(active.id),
        title: active.title || active.slug,
        length: active.lengthInMinutes || active.length || 30
      };
      return cachedCalEventType;
    }
    diagnostics.push(`v2 /event-types returned ${flatTypes.length} items`);
  } catch (v2Err) {
    diagnostics.push(
      `v2 /event-types error: ${JSON.stringify(v2Err.response?.data || v2Err.message).slice(0, 200)}`
    );
  }

  // 2. Try Cal.com v2 /me -> then /v2/event-types?username=...
  try {
    const meRes = await axios.get('https://api.cal.com/v2/me', {
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`
      },
      timeout: 8000
    });
    const username = meRes.data?.data?.username || meRes.data?.username;
    if (username) {
      const etRes = await axios.get('https://api.cal.com/v2/event-types', {
        params: { username },
        headers: {
          Authorization: `Bearer ${apiKey.trim()}`,
          'cal-api-version': '2024-06-14'
        },
        timeout: 8000
      });
      const rawData = etRes.data?.data;
      const flatTypes = Array.isArray(rawData)
        ? rawData
        : rawData?.eventTypes || [];
      const active = flatTypes.find((et) => !et.hidden) || flatTypes[0];
      if (active && active.id) {
        cachedCalEventType = {
          eventTypeId: Number(active.id),
          title: active.title || active.slug,
          length: active.lengthInMinutes || active.length || 30
        };
        return cachedCalEventType;
      }
      diagnostics.push(`v2 /event-types?username=${username} returned ${flatTypes.length} items`);
    }
  } catch (meErr) {
    diagnostics.push(
      `v2 /me error: ${JSON.stringify(meErr.response?.data || meErr.message).slice(0, 200)}`
    );
  }

  // 3. Try Cal.com v1 /event-types
  try {
    const resV1 = await axios.get('https://api.cal.com/v1/event-types', {
      params: { apiKey: apiKey.trim() },
      timeout: 8000
    });
    const list = resV1.data?.event_types || [];
    const active = list.find((et) => !et.hidden) || list[0];
    if (active && active.id) {
      cachedCalEventType = {
        eventTypeId: Number(active.id),
        title: active.title || active.slug,
        length: active.length || 30
      };
      return cachedCalEventType;
    }
    diagnostics.push(`v1 /event-types returned ${list.length} items`);
  } catch (v1Err) {
    diagnostics.push(
      `v1 /event-types error: ${JSON.stringify(v1Err.response?.data || v1Err.message).slice(0, 200)}`
    );
  }

  throw new Error(
    `Could not auto-discover a Cal.com Event Type. (${diagnostics.join(' | ')})`
  );
}

async function fetchCalComAvailableSlots(apiKey, dateStr, timeZone) {
  const { eventTypeId, title } = await resolveCalEventType(apiKey);

  const startTimeIso = localDateTimeToIso(dateStr, '12:00 AM', timeZone);
  const endTimeIso = localDateTimeToIso(dateStr, '11:59 PM', timeZone);

  let rawSlotObjects = [];

  // 1. Try Cal.com v2 /slots/available first
  try {
    const resV2 = await axios.get('https://api.cal.com/v2/slots/available', {
      params: {
        startTime: startTimeIso,
        endTime: endTimeIso,
        eventTypeId,
        timeZone
      },
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        'cal-api-version': '2024-09-04'
      },
      timeout: 10000
    });

    const slotsByDate = resV2.data?.data?.slots || resV2.data?.slots || {};
    rawSlotObjects =
      slotsByDate[dateStr] ||
      Object.values(slotsByDate).flat() ||
      [];
  } catch (v2Err) {
    console.warn('[Cal.com v2 /slots/available notice, trying v1]:', v2Err.response?.data || v2Err.message);

    // 2. Fallback to Cal.com v1 /slots
    const resV1 = await axios.get('https://api.cal.com/v1/slots', {
      params: {
        apiKey: apiKey.trim(),
        eventTypeId,
        startTime: startTimeIso,
        endTime: endTimeIso,
        timeZone
      },
      timeout: 10000
    });

    const slotsByDate = resV1.data?.slots || {};
    rawSlotObjects =
      slotsByDate[dateStr] ||
      Object.values(slotsByDate).flat() ||
      [];
  }

  const spokenSlots = [];
  for (const slotItem of rawSlotObjects) {
    const isoTime = typeof slotItem === 'string' ? slotItem : slotItem.time || slotItem.start;
    if (!isoTime) continue;

    const slotLocalDate = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(isoTime));

    if (slotLocalDate === dateStr) {
      const spoken = formatIsoToSpokenTime(isoTime, timeZone);
      spokenSlots.push(spoken);
      recentSlotIsoCache.set(`${dateStr}|${normalizeTimeLabel(spoken)}`, isoTime);
    }
  }

  return {
    eventTypeId,
    eventTitle: title,
    availableSlots: spokenSlots
  };
}

async function fetchGoogleCalendarAvailableSlots(dateStr, timeZone, config) {
  const dayStartIso = localDateTimeToIso(dateStr, '08:00 AM', timeZone);
  const dayEndIso = localDateTimeToIso(dateStr, '05:00 PM', timeZone);

  const response = await axios.post(
    `https://www.googleapis.com/calendar/v3/freeBusy?key=${encodeURIComponent(GOOGLE_API_KEY.trim())}`,
    {
      timeMin: dayStartIso,
      timeMax: dayEndIso,
      timeZone,
      items: [{ id: GOOGLE_CALENDAR_ID.trim() }]
    },
    { timeout: 10000 }
  );

  const busyRanges =
    response.data?.calendars?.[GOOGLE_CALENDAR_ID.trim()]?.busy || [];

  const durationMs = (config.slotDurationMinutes || 30) * 60 * 1000;
  const startMs = new Date(dayStartIso).getTime();
  const endMs = new Date(dayEndIso).getTime();
  const nowMs = Date.now();
  const availableSlots = [];

  for (let cursor = startMs; cursor + durationMs <= endMs; cursor += durationMs) {
    if (cursor < nowMs) continue;
    const slotEnd = cursor + durationMs;
    const overlapsBusy = busyRanges.some((b) => {
      const bStart = new Date(b.start).getTime();
      const bEnd = new Date(b.end).getTime();
      return cursor < bEnd && slotEnd > bStart;
    });

    if (!overlapsBusy) {
      const iso = new Date(cursor).toISOString();
      const spoken = formatIsoToSpokenTime(iso, timeZone);
      availableSlots.push(spoken);
      recentSlotIsoCache.set(`${dateStr}|${normalizeTimeLabel(spoken)}`, iso);
    }
  }

  return availableSlots;
}

// -----------------------------------------------------------------------------
// Core Tool Handlers (NO Hardcoded Default Slots — Queries Live Calendar)
// -----------------------------------------------------------------------------
const SESSION_BOOKINGS = [];

async function handleCheckAvailability(args, configOverride) {
  const config = configOverride || loadClientConfig();
  const timeZone = getActiveTimeZone(config);
  const { date, appointmentType = 'general_checkup', urgency = 'routine' } = args || {};

  if (!date) {
    return {
      success: false,
      error: 'Missing required parameter: date (YYYY-MM-DD).'
    };
  }

  // 1. Live Cal.com Calendar Lookup
  if (isConfiguredKey(CALENDAR_API_KEY)) {
    try {
      const { eventTypeId, eventTitle, availableSlots } =
        await fetchCalComAvailableSlots(CALENDAR_API_KEY, date, timeZone);

      return {
        success: true,
        source: 'cal_com_live_calendar',
        business: config.businessName,
        eventTypeId,
        eventTitle,
        date,
        timeZone,
        appointmentType,
        urgency,
        availableSlots,
        spokenSummary:
          availableSlots.length > 0
            ? `On ${date}, we have open slots on the calendar at ${availableSlots.join(', ')}.`
            : `Our calendar is completely booked or closed on ${date}. Please ask the caller what other date works for them.`
      };
    } catch (calError) {
      const errDetail = calError.response?.data?.message || calError.message;
      console.error('[check_availability] Cal.com API error:', errDetail);
      return {
        success: false,
        source: 'cal_com_live_calendar',
        error: `Could not retrieve calendar slots from Cal.com: ${errDetail}`
      };
    }
  }

  // 2. Direct Google Calendar FreeBusy Lookup
  if (isConfiguredKey(GOOGLE_CALENDAR_ID) && isConfiguredKey(GOOGLE_API_KEY)) {
    try {
      const availableSlots = await fetchGoogleCalendarAvailableSlots(date, timeZone, config);
      return {
        success: true,
        source: 'google_calendar_live',
        business: config.businessName,
        date,
        timeZone,
        appointmentType,
        urgency,
        availableSlots,
        spokenSummary:
          availableSlots.length > 0
            ? `On ${date}, we have open times on the calendar at ${availableSlots.join(', ')}.`
            : `There are no open times on the calendar for ${date}.`
      };
    } catch (gErr) {
      console.error('[check_availability] Google Calendar API error:', gErr.message);
      return {
        success: false,
        source: 'google_calendar_live',
        error: `Could not read Google Calendar: ${gErr.message}`
      };
    }
  }

  return {
    success: false,
    error:
      'Calendar is not connected yet. Please add CALENDAR_API_KEY (from Cal.com) in your Vercel Environment Variables or .env file so live calendar slots can be checked.'
  };
}

async function handleBookAppointment(args, configOverride) {
  const config = configOverride || loadClientConfig();
  const timeZone = getActiveTimeZone(config);
  const {
    patientName,
    patientPhone,
    patientEmail,
    date,
    time,
    appointmentType = 'general_checkup',
    reason = ''
  } = args || {};

  if (!patientName || !patientPhone || !date || !time) {
    return {
      success: false,
      error: 'Missing required booking fields: patientName, patientPhone, date, and time.'
    };
  }

  if (!isConfiguredKey(CALENDAR_API_KEY)) {
    return {
      success: false,
      error:
        'Cannot book appointment because CALENDAR_API_KEY is not configured. Add your Cal.com API key in Vercel Environment Variables.'
    };
  }

  try {
    const { eventTypeId } = await resolveCalEventType(CALENDAR_API_KEY);
    const startIso = localDateTimeToIso(date, time, timeZone);

    const cleanDigits = String(patientPhone).replace(/[^\d]/g, '') || 'caller';
    const emailToUse =
      patientEmail && patientEmail.includes('@')
        ? patientEmail.trim()
        : `patient.${cleanDigits}@voice-booking.net`;

    let bookingData = null;

    // 1. Try Cal.com v2 /bookings first
    try {
      const resV2 = await axios.post(
        'https://api.cal.com/v2/bookings',
        {
          start: startIso,
          eventTypeId: Number(eventTypeId),
          attendee: {
            name: patientName,
            email: emailToUse,
            timeZone,
            phoneNumber: patientPhone,
            language: 'en'
          },
          metadata: {
            source: 'ai_voice_receptionist',
            appointmentType,
            reason: String(reason || 'Scheduled via AI Receptionist')
          }
        },
        {
          headers: {
            Authorization: `Bearer ${CALENDAR_API_KEY.trim()}`,
            'cal-api-version': '2024-08-13',
            'Content-Type': 'application/json'
          },
          timeout: 12000
        }
      );
      bookingData = resV2.data?.data || resV2.data;
    } catch (v2BookErr) {
      console.warn('[Cal.com v2 /bookings notice, trying v1]:', v2BookErr.response?.data || v2BookErr.message);

      // 2. Fallback to Cal.com v1 /bookings
      const resV1 = await axios.post(
        `https://api.cal.com/v1/bookings?apiKey=${encodeURIComponent(CALENDAR_API_KEY.trim())}`,
        {
          eventTypeId: Number(eventTypeId),
          start: startIso,
          responses: {
            name: patientName,
            email: emailToUse,
            phone: patientPhone,
            location: {
              value: 'inPerson',
              optionValue: ''
            },
            notes: `Appointment Type: ${appointmentType} | Phone: ${patientPhone} | Reason: ${reason || 'Scheduled via AI Receptionist'}`
          },
          timeZone,
          language: 'en',
          metadata: {
            source: 'ai_voice_receptionist',
            patientPhone,
            appointmentType
          }
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 12000
        }
      );
      bookingData = resV1.data;
    }

    const confirmationId =
      bookingData?.uid ||
      bookingData?.id ||
      `CAL-${Math.floor(100000 + Math.random() * 900000)}`;

    const recorded = {
      confirmationId: String(confirmationId),
      patientName,
      patientPhone,
      date,
      time,
      startIso,
      appointmentType,
      reason,
      createdAt: new Date().toISOString()
    };
    SESSION_BOOKINGS.push(recorded);

    return {
      success: true,
      source: 'cal_com_live_calendar',
      confirmationId: String(confirmationId),
      booking: recorded,
      spokenSummary: `Your ${appointmentType} appointment is booked on the calendar for ${date} at ${time}. Your confirmation code is ${confirmationId}.`
    };
  } catch (bookError) {
    const errDetail =
      bookError.response?.data?.message ||
      JSON.stringify(bookError.response?.data) ||
      bookError.message;
    console.error('[book_appointment] Cal.com Booking Error:', errDetail);
    return {
      success: false,
      source: 'cal_com_live_calendar',
      error: `Calendar could not book ${time} on ${date}: ${errDetail}. Please check availability again for an open time.`
    };
  }
}

const MOCK_PATIENTS = [
  {
    patientId: 'PT-1001',
    fullName: 'Sarah Jenkins',
    phone: '+15552345678',
    dob: '1988-04-12',
    insuranceProvider: 'Delta Dental',
    notes: 'Routine visit every 6 months'
  },
  {
    patientId: 'PT-1002',
    fullName: 'Michael Torres',
    phone: '+15558765432',
    dob: '1979-09-25',
    insuranceProvider: 'Cigna',
    notes: 'Prefers morning appointments'
  }
];

async function handleLookupPatient(args) {
  const { phone, fullName, dob } = args || {};

  if (!phone && !fullName) {
    return {
      success: false,
      error: 'Please provide at least the phone number or full name to look up the record.'
    };
  }

  if (isConfiguredKey(CRM_API_KEY)) {
    try {
      const response = await axios.get(`${CRM_API_BASE_URL}/patients/lookup`, {
        params: { phone, fullName, dob },
        headers: { Authorization: `Bearer ${CRM_API_KEY}` },
        timeout: 8000
      });

      return {
        success: true,
        source: 'live_crm_api',
        found: Boolean(response.data?.patient),
        patient: response.data?.patient || null
      };
    } catch (apiError) {
      console.error('[lookup_patient] Live CRM API error:', apiError.message);
    }
  }

  const normalizedPhone = phone ? phone.replace(/[^\d]/g, '') : '';
  const normalizedName = fullName ? fullName.trim().toLowerCase() : '';

  const matchedPatient = MOCK_PATIENTS.find((p) => {
    const pPhone = p.phone.replace(/[^\d]/g, '');
    const phoneMatch =
      normalizedPhone &&
      (pPhone === normalizedPhone || pPhone.endsWith(normalizedPhone.slice(-10)));
    const nameMatch =
      normalizedName && p.fullName.toLowerCase().includes(normalizedName);
    const dobMatch = !dob || p.dob === dob;
    return (phoneMatch || nameMatch) && dobMatch;
  });

  if (!matchedPatient) {
    return {
      success: true,
      source: 'crm_lookup',
      found: false,
      patient: null,
      spokenSummary: 'No existing record found. We can register them as a new client.'
    };
  }

  return {
    success: true,
    source: 'crm_lookup',
    found: true,
    patient: matchedPatient,
    spokenSummary: `Found record for ${matchedPatient.fullName}, insured with ${matchedPatient.insuranceProvider}.`
  };
}

async function executeToolByName(name, args, configOverride) {
  switch (name) {
    case 'check_availability':
      return handleCheckAvailability(args, configOverride);
    case 'book_appointment':
      return handleBookAppointment(args, configOverride);
    case 'lookup_patient':
      return handleLookupPatient(args);
    default:
      return { success: false, error: `Unknown tool: ${name}` };
  }
}

// -----------------------------------------------------------------------------
// Dynamic White-Label System Prompt & Gemini Tool Builder
// -----------------------------------------------------------------------------
function buildSystemPrompt(config) {
  const timeZone = getActiveTimeZone(config);
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  return [
    `ROLE AND IDENTITY`,
    `You are ${config.receptionistName || 'Clara'}, the AI voice receptionist for ${config.businessName} (${config.industry}).`,
    `Current Date (${timeZone}): ${today}.`,
    `Your primary objectives are to book appointments on the live calendar, screen emergencies, and answer questions about hours and location.`,
    ``,
    `STRICT VOICE OUTPUT RULES (CRITICAL)`,
    `1. Every single sentence you speak must be under 20 words.`,
    `2. Speak naturally and conversationally, asking only one question at a time.`,
    `3. Never use markdown, asterisks, bullet points, numbered lists, hashes, or special formatting symbols.`,
    `4. Never hallucinate, guess, or invent schedule availability under any circumstances.`,
    `5. You must call the check_availability tool before stating any open appointment dates or times.`,
    `6. Only offer times that were explicitly returned in availableSlots by check_availability.`,
    ``,
    `BUSINESS INFORMATION (FAQS)`,
    `Business Name: ${config.businessName}.`,
    `Address: ${config.address}.`,
    `Landmark / Parking: ${config.landmark}.`,
    `Regular Hours: ${config.hours}.`,
    `Closed: ${config.closedDays}.`,
    `Insurance and Payment: ${config.acceptedInsuranceOrPayment}.`,
    ``,
    `EMERGENCY SCREENING PROTOCOL`,
    `If a caller reports urgent symptoms, ask if they have ${config.emergencyProtocol?.lifeThreateningSymptoms || 'life-threatening symptoms'}.`,
    `If yes, ${config.emergencyProtocol?.lifeThreateningAction || 'tell them to call 9 1 1 immediately.'}`,
    `If they have ${config.emergencyProtocol?.urgentSymptoms || 'urgent non-life-threatening symptoms'}, call check_availability with urgency set to emergency for today (${today}).`,
    ``,
    `APPOINTMENT BOOKING WORKFLOW`,
    `First, ask what service they need and what date works best for them.`,
    `Convert relative dates like tomorrow or next Monday into YYYY-MM-DD based on today's date (${today}).`,
    `Call check_availability for that exact YYYY-MM-DD date before offering any times.`,
    `Read two or three open times from the calendar response.`,
    `Once they pick a time, ask for their full name and phone number, then call book_appointment.`,
    `Read back the confirmation code clearly and ask if they need anything else.`
  ].join('\n');
}

function buildGeminiTools(config) {
  const apptTypes =
    Array.isArray(config.appointmentTypes) && config.appointmentTypes.length > 0
      ? config.appointmentTypes
      : ['general_checkup', 'cleaning', 'consultation', 'emergency_exam'];

  return [
    {
      functionDeclarations: [
        {
          name: 'check_availability',
          description: `Queries the live ${config.businessName} calendar for real open appointment slots on a specific YYYY-MM-DD date. Must be called before offering any times.`,
          parameters: {
            type: 'OBJECT',
            properties: {
              date: {
                type: 'STRING',
                description: 'Requested date in YYYY-MM-DD format.'
              },
              appointmentType: {
                type: 'STRING',
                enum: apptTypes,
                description: 'Type of service or visit requested.'
              },
              urgency: {
                type: 'STRING',
                enum: ['routine', 'urgent', 'emergency'],
                description: 'Urgency level based on screening.'
              }
            },
            required: ['date']
          }
        },
        {
          name: 'book_appointment',
          description: `Books a confirmed appointment slot on the live ${config.businessName} calendar after check_availability has verified the time is open.`,
          parameters: {
            type: 'OBJECT',
            properties: {
              patientName: {
                type: 'STRING',
                description: 'Full name of the customer or patient.'
              },
              patientPhone: {
                type: 'STRING',
                description: 'Callback phone number.'
              },
              date: {
                type: 'STRING',
                description: 'Confirmed date in YYYY-MM-DD format.'
              },
              time: {
                type: 'STRING',
                description: 'Confirmed slot time from check_availability, e.g. 1:30 PM.'
              },
              appointmentType: {
                type: 'STRING',
                enum: apptTypes,
                description: 'Type of service or appointment.'
              },
              reason: {
                type: 'STRING',
                description: 'Brief notes on reason for visit.'
              }
            },
            required: ['patientName', 'patientPhone', 'date', 'time']
          }
        },
        {
          name: 'lookup_patient',
          description: `Looks up an existing customer or patient record in ${config.businessName}'s CRM using phone number or full name.`,
          parameters: {
            type: 'OBJECT',
            properties: {
              phone: {
                type: 'STRING',
                description: 'Customer phone number.'
              },
              fullName: {
                type: 'STRING',
                description: 'Customer full name.'
              },
              dob: {
                type: 'STRING',
                description: 'Optional date of birth in YYYY-MM-DD format.'
              }
            }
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

    return {
      toolCallId: matchedCall.id || 'call_default',
      toolName: matchedCall?.function?.name || matchedCall?.name || expectedToolName,
      args: parsedArgs
    };
  }

  return {
    toolCallId: req.body?.toolCallId || 'local_test_call_id',
    toolName: expectedToolName || req.body?.toolName,
    args: req.body?.arguments || req.body || {}
  };
}

function sendToolResponse(res, toolCallId, payload, statusCode = 200) {
  const serializedResult =
    typeof payload === 'string' ? payload : JSON.stringify(payload);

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
// Express Routes
// -----------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  const config = loadClientConfig();
  res.status(200).json({
    status: 'ok',
    business: config.businessName,
    timeZone: getActiveTimeZone(config),
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    liveCalendarConfigured:
      isConfiguredKey(CALENDAR_API_KEY) ||
      (isConfiguredKey(GOOGLE_CALENDAR_ID) && isConfiguredKey(GOOGLE_API_KEY)),
    liveCrmConfigured: isConfiguredKey(CRM_API_KEY)
  });
});

app.get('/api/calendar-test', async (req, res) => {
  const config = loadClientConfig();
  const timeZone = getActiveTimeZone(config);
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const testDate =
    req.query.date ||
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(tomorrow);

  const result = await handleCheckAvailability({
    date: testDate,
    appointmentType: 'general_checkup',
    urgency: 'routine'
  });

  res.json({
    testedDate: testDate,
    timeZone,
    calendarKeyPresent: isConfiguredKey(CALENDAR_API_KEY),
    result
  });
});

app.get('/api/config', (_req, res) => {
  const config = loadClientConfig();
  res.json({
    config,
    systemPrompt: buildSystemPrompt(config),
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    liveCalendarConfigured: isConfiguredKey(CALENDAR_API_KEY),
    bookedAppointments: SESSION_BOOKINGS
  });
});

app.post('/api/gemini-agent', async (req, res) => {
  const {
    contents = [],
    geminiApiKey,
    model = DEFAULT_GEMINI_MODEL,
    customConfig
  } = req.body || {};

  const activeKey = isConfiguredKey(geminiApiKey)
    ? geminiApiKey.trim()
    : isConfiguredKey(DEFAULT_GEMINI_API_KEY)
      ? DEFAULT_GEMINI_API_KEY.trim()
      : null;

  if (!activeKey) {
    return res.status(400).json({
      error:
        'No Gemini API Key provided. Enter the client Gemini API Key in the UI or set GEMINI_API_KEY in Vercel Environment Variables.'
    });
  }

  const config = customConfig || loadClientConfig();
  const systemPrompt = buildSystemPrompt(config);
  const tools = buildGeminiTools(config);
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
          reply: 'I am sorry, could you repeat that for me?',
          executedTools,
          contents: conversation,
          bookedAppointments: SESSION_BOOKINGS
        });
      }

      conversation.push(modelContent);

      const functionCalls = parts
        .filter((part) => part.functionCall)
        .map((part) => part.functionCall);

      if (functionCalls.length === 0) {
        const textReply = parts
          .map((part) => part.text || '')
          .join(' ')
          .trim();

        return res.json({
          reply: textReply,
          executedTools,
          contents: conversation,
          bookedAppointments: SESSION_BOOKINGS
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
      reply: 'I have processed that request on the calendar. How else can I help?',
      executedTools,
      contents: conversation,
      bookedAppointments: SESSION_BOOKINGS
    });
  } catch (err) {
    const apiErrMessage =
      err.response?.data?.error?.message || err.message || 'Unknown Gemini API error';
    console.error('[gemini-agent] Error:', apiErrMessage);
    return res.status(500).json({
      error: `Gemini API Error: ${apiErrMessage}`
    });
  }
});

// Vapi Tool Webhooks
app.post('/webhooks/check_availability', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'check_availability');
  try {
    const result = await handleCheckAvailability(args);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/check_availability:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error while checking calendar availability.' },
      500
    );
  }
});

app.post('/webhooks/book_appointment', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'book_appointment');
  try {
    const result = await handleBookAppointment(args);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/book_appointment:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error while booking calendar appointment.' },
      500
    );
  }
});

app.post('/webhooks/lookup_patient', async (req, res) => {
  const { toolCallId, args } = parseToolRequest(req, 'lookup_patient');
  try {
    const result = await handleLookupPatient(args);
    return sendToolResponse(res, toolCallId, result);
  } catch (error) {
    console.error('Error in /webhooks/lookup_patient:', error);
    return sendToolResponse(
      res,
      toolCallId,
      { success: false, error: 'Internal server error while looking up patient.' },
      500
    );
  }
});

app.post('/webhooks/vapi', async (req, res) => {
  const { toolCallId, toolName, args } = parseToolRequest(req);
  try {
    const result = await executeToolByName(toolName, args);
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
    console.log(`${config.businessName} - Live Calendar AI Receptionist`);
    console.log(`Web Receptionist & Demo Studio: http://localhost:${PORT}`);
    console.log(`Calendar Diagnostic Test:       http://localhost:${PORT}/api/calendar-test`);
    console.log(`=============================================================`);
  });
}

module.exports = app;
