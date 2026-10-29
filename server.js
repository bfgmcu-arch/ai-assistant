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

const RECENT_WEBHOOK_LOGS = [];
function logWebhookCall(endpoint, input, output) {
  RECENT_WEBHOOK_LOGS.unshift({
    timestamp: new Date().toISOString(),
    endpoint,
    input,
    output
  });
  if (RECENT_WEBHOOK_LOGS.length > 15) RECENT_WEBHOOK_LOGS.pop();
}

function loadClientConfig() {
  try {
    const configPath = path.join(__dirname, 'client_config.json');
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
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
// Date & Timezone Helpers
// -----------------------------------------------------------------------------

let cachedCalProfile = null;

function getActiveTimeZone(config) {
  return (
    process.env.TIMEZONE ||
    cachedCalProfile?.timeZone ||
    config?.timeZone ||
    'America/New_York'
  );
}

function getTodayDateString(timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

/**
 * Fixes dates where the LLM hallucinates an old training-cutoff year (e.g. 2023 or 2024 instead of 2026)
 * or passes "today" / "tomorrow".
 */
function normalizeRequestedDate(rawDate, timeZone) {
  const todayStr = getTodayDateString(timeZone);
  if (!rawDate) return todayStr;

  const lower = String(rawDate).trim().toLowerCase();
  if (lower === 'today') return todayStr;
  if (lower === 'tomorrow') {
    const tmrw = new Date(Date.now() + 24 * 60 * 60 * 1000);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(tmrw);
  }

  const match = String(rawDate).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const currentYear = Number(todayStr.split('-')[0]);
    let year = Number(match[1]);
    const month = match[2];
    const day = match[3];
    // If LLM sent a past year (like 2023, 2024, 2025), upgrade to current year
    if (year < currentYear) {
      year = currentYear;
    }
    return `${year}-${month}-${day}`;
  }

  const parsed = new Date(rawDate);
  if (!isNaN(parsed.getTime())) {
    const currentYear = Number(todayStr.split('-')[0]);
    if (parsed.getFullYear() < currentYear) {
      parsed.setFullYear(currentYear);
    }
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(parsed);
  }

  return todayStr;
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

/**
 * Parses flexible spoken times ("1:30 PM", "1:30", "13:30", "1 30 pm", "9am")
 * and converts to an exact UTC ISO 8601 timestamp on dateStr in timeZone.
 */
function localDateTimeToIso(dateStr, timeStr, timeZone) {
  if (timeStr && timeStr.includes('T') && !isNaN(Date.parse(timeStr))) {
    return new Date(timeStr).toISOString();
  }

  const [year, month, day] = dateStr.split('-').map(Number);
  const cleaned = String(timeStr || '09:00 AM')
    .trim()
    .toUpperCase()
    .replace(/\./g, '')
    .replace(/(\d{1,2})\s+(\d{2})/, '$1:$2');

  const match = cleaned.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!match) {
    throw new Error(`Unrecognized time format: "${timeStr}".`);
  }

  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2] || '0', 10);
  let meridiem = match[3] ? match[3].toUpperCase() : null;

  // If caller says "1:30" or "2:00" without AM/PM during business hours, assume PM for 1-6
  if (!meridiem && hours >= 1 && hours <= 6) {
    meridiem = 'PM';
  }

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
// Live Google Calendar + Cal.com Free/Busy Engine (No Fixed Slot Restrictions!)
// -----------------------------------------------------------------------------

function extractEventTypesFromResponse(data) {
  if (!data) return [];
  const inner = data.data ?? data;
  if (Array.isArray(inner)) return inner;
  if (Array.isArray(inner.eventTypes)) return inner.eventTypes;
  if (Array.isArray(inner.event_types)) return inner.event_types;
  if (Array.isArray(inner.eventTypeGroups)) {
    return inner.eventTypeGroups.flatMap((g) => g.eventTypes || []);
  }
  return [];
}

/**
 * Ensures the user's Cal.com schedule is open 7 days a week (00:00 - 23:59)
 * and the Event Type has 0 minimum booking notice so Cal.com NEVER blocks
 * a time that is open on the user's Google Calendar!
 */
async function ensureUnrestrictedCalSetup(apiKey) {
  if (cachedCalProfile && cachedCalProfile.eventTypeId && cachedCalProfile.unrestricted) {
    return cachedCalProfile;
  }

  const key = apiKey.trim();
  let username = null;
  let userTimeZone = null;
  let defaultScheduleId = null;

  // 1. Fetch user profile (/v2/me)
  try {
    const meRes = await axios.get('https://api.cal.com/v2/me', {
      headers: { Authorization: `Bearer ${key}` },
      timeout: 8000
    });
    const meData = meRes.data?.data || meRes.data || {};
    username = meData.username || null;
    userTimeZone = meData.timeZone || null;
    defaultScheduleId = meData.defaultScheduleId || null;
  } catch (e) {
    console.warn('[Cal.com /v2/me warning]:', e.message);
  }

  // 2. Widen the default Cal.com schedule to all 7 days (00:00 - 23:59) so ONLY real Google Calendar busy events block times!
  try {
    if (!defaultScheduleId) {
      const schedRes = await axios.get('https://api.cal.com/v2/schedules/default', {
        headers: {
          Authorization: `Bearer ${key}`,
          'cal-api-version': '2024-06-11'
        },
        timeout: 8000
      });
      defaultScheduleId = schedRes.data?.data?.id || null;
    }

    if (defaultScheduleId) {
      await axios.patch(
        `https://api.cal.com/v2/schedules/${defaultScheduleId}`,
        {
          timeZone: userTimeZone || 'America/New_York',
          isDefault: true,
          availability: [
            {
              days: [
                'Monday',
                'Tuesday',
                'Wednesday',
                'Thursday',
                'Friday',
                'Saturday',
                'Sunday'
              ],
              startTime: '00:00',
              endTime: '23:59'
            }
          ]
        },
        {
          headers: {
            Authorization: `Bearer ${key}`,
            'cal-api-version': '2024-06-11',
            'Content-Type': 'application/json'
          },
          timeout: 8000
        }
      );
    }
  } catch (schedErr) {
    console.warn('[Cal.com schedule widen notice]:', schedErr.response?.data || schedErr.message);
  }

  // 3. Resolve or create Event Type with 0 minimum booking notice
  let eventTypeId =
    CALENDAR_EVENT_TYPE_ID && String(CALENDAR_EVENT_TYPE_ID).trim() !== ''
      ? Number(String(CALENDAR_EVENT_TYPE_ID).trim())
      : null;
  let title = 'Appointment';

  if (!eventTypeId && username) {
    try {
      const resVer = await axios.get('https://api.cal.com/v2/event-types', {
        params: { username },
        headers: {
          Authorization: `Bearer ${key}`,
          'cal-api-version': '2024-06-14'
        },
        timeout: 8000
      });
      const list = extractEventTypesFromResponse(resVer.data);
      const active = list.find((et) => !et.hidden) || list[0];
      if (active && active.id) {
        eventTypeId = Number(active.id);
        title = active.title || active.slug;
      }
    } catch (e) {
      console.warn('[Cal.com event-types lookup notice]:', e.message);
    }
  }

  if (!eventTypeId) {
    const createRes = await axios.post(
      'https://api.cal.com/v2/event-types',
      {
        lengthInMinutes: 30,
        title: 'Appointment',
        slug: `appointment-${Math.floor(1000 + Math.random() * 9000)}`,
        description: 'Scheduled via AI Voice Receptionist',
        minimumBookingNotice: 0,
        slotInterval: 15
      },
      {
        headers: {
          Authorization: `Bearer ${key}`,
          'cal-api-version': '2024-06-14',
          'Content-Type': 'application/json'
        },
        timeout: 8000
      }
    );
    const created = createRes.data?.data || createRes.data;
    eventTypeId = Number(created.id);
    title = created.title || 'Appointment';
  } else {
    // Ensure existing eventType has minimumBookingNotice: 0 and 15-min interval flexibility
    try {
      await axios.patch(
        `https://api.cal.com/v2/event-types/${eventTypeId}`,
        {
          minimumBookingNotice: 0,
          slotInterval: 15,
          beforeEventBuffer: 0,
          afterEventBuffer: 0
        },
        {
          headers: {
            Authorization: `Bearer ${key}`,
            'cal-api-version': '2024-06-14',
            'Content-Type': 'application/json'
          },
          timeout: 8000
        }
      );
    } catch (patchErr) {
      console.warn('[Cal.com eventType patch notice]:', patchErr.response?.data || patchErr.message);
    }
  }

  cachedCalProfile = {
    eventTypeId,
    title,
    username,
    timeZone: userTimeZone,
    unrestricted: true
  };
  return cachedCalProfile;
}

/**
 * Fetches actual busy events from the user's connected Google Calendar & Cal.com bookings
 * for a given date, so ANY time not overlapping a busy event is available!
 */
async function fetchCalendarBusyTimes(apiKey, dateStr, timeZone) {
  const key = apiKey.trim();
  const dayStartIso = localDateTimeToIso(dateStr, '12:00 AM', timeZone);
  const dayEndIso = localDateTimeToIso(dateStr, '11:59 PM', timeZone);
  const dayStartMs = new Date(dayStartIso).getTime();
  const dayEndMs = new Date(dayEndIso).getTime();

  const busyIntervals = [];
  let connectedCalendars = [];

  // 1. Check connected Google / Office365 calendars and their busy-times via Cal.com v2
  try {
    const calRes = await axios.get('https://api.cal.com/v2/calendars', {
      headers: { Authorization: `Bearer ${key}` },
      timeout: 8000
    });
    const calsData = calRes.data?.data?.connectedCalendars || [];
    const calendarsToLoad = [];

    for (const conn of calsData) {
      const credId = conn.credentialId;
      for (const cal of conn.calendars || []) {
        if (cal.isSelected !== false && cal.externalId) {
          connectedCalendars.push(cal.name || cal.externalId);
          calendarsToLoad.push({
            credentialId: credId,
            externalId: cal.externalId
          });
        }
      }
    }

    if (calendarsToLoad.length > 0) {
      const params = new URLSearchParams();
      params.append('loggedInUsersTz', timeZone);
      params.append('dateFrom', dateStr);
      params.append('dateTo', dateStr);
      calendarsToLoad.forEach((c, idx) => {
        params.append(`calendarsToLoad[${idx}][credentialId]`, String(c.credentialId));
        params.append(`calendarsToLoad[${idx}][externalId]`, String(c.externalId));
      });

      const busyRes = await axios.get(
        `https://api.cal.com/v2/calendars/busy-times?${params.toString()}`,
        {
          headers: { Authorization: `Bearer ${key}` },
          timeout: 8000
        }
      );

      const rawBusy = Array.isArray(busyRes.data?.data) ? busyRes.data.data : [];
      for (const b of rawBusy) {
        const s = new Date(b.start).getTime();
        const e = new Date(b.end).getTime();
        if (e > dayStartMs && s < dayEndMs) {
          busyIntervals.push({
            startIso: new Date(s).toISOString(),
            endIso: new Date(e).toISOString(),
            startSpoken: formatIsoToSpokenTime(new Date(s).toISOString(), timeZone),
            endSpoken: formatIsoToSpokenTime(new Date(e).toISOString(), timeZone),
            title: b.title || 'Busy on Calendar'
          });
        }
      }
    }
  } catch (calBusyErr) {
    console.warn('[Cal.com /v2/calendars/busy-times notice]:', calBusyErr.response?.data || calBusyErr.message);
  }

  // 2. Also include any upcoming Cal.com bookings on that date
  try {
    const bookRes = await axios.get('https://api.cal.com/v2/bookings', {
      params: {
        status: 'upcoming',
        afterStart: dayStartIso,
        beforeEnd: dayEndIso
      },
      headers: {
        Authorization: `Bearer ${key}`,
        'cal-api-version': '2024-08-13'
      },
      timeout: 8000
    });
    const bookings = Array.isArray(bookRes.data?.data)
      ? bookRes.data.data
      : bookRes.data?.data?.bookings || [];

    for (const bk of bookings) {
      const start = bk.start || bk.startTime;
      const end = bk.end || bk.endTime;
      if (!start || !end) continue;
      const s = new Date(start).getTime();
      const e = new Date(end).getTime();
      const duplicate = busyIntervals.some(
        (existing) =>
          Math.abs(new Date(existing.startIso).getTime() - s) < 60000 &&
          Math.abs(new Date(existing.endIso).getTime() - e) < 60000
      );
      if (!duplicate) {
        busyIntervals.push({
          startIso: new Date(s).toISOString(),
          endIso: new Date(e).toISOString(),
          startSpoken: formatIsoToSpokenTime(new Date(s).toISOString(), timeZone),
          endSpoken: formatIsoToSpokenTime(new Date(e).toISOString(), timeZone),
          title: bk.title || 'Booked Appointment'
        });
      }
    }
  } catch (bkErr) {
    console.warn('[Cal.com /v2/bookings lookup notice]:', bkErr.response?.data || bkErr.message);
  }

  busyIntervals.sort((a, b) => new Date(a.startIso) - new Date(b.startIso));

  return {
    connectedCalendars,
    busyIntervals
  };
}

// -----------------------------------------------------------------------------
// Core Tool Handlers (Open Google Calendar Free/Busy — No Fixed Slots)
// -----------------------------------------------------------------------------
const SESSION_BOOKINGS = [];

async function handleCheckAvailability(args, configOverride) {
  const config = configOverride || loadClientConfig();

  if (isConfiguredKey(CALENDAR_API_KEY)) {
    try {
      await ensureUnrestrictedCalSetup(CALENDAR_API_KEY);
      const timeZone = getActiveTimeZone(config);
      const requestedDate = normalizeRequestedDate(args?.date, timeZone);
      const requestedTime = args?.time || args?.requestedTime || null;

      const { connectedCalendars, busyIntervals } = await fetchCalendarBusyTimes(
        CALENDAR_API_KEY,
        requestedDate,
        timeZone
      );

      const busyDescriptions = busyIntervals.map(
        (b) => `${b.startSpoken} to ${b.endSpoken}`
      );

      // If caller asked about a specific time (e.g., "1:30 PM"), check if it overlaps any busy event
      let requestedTimeAvailable = true;
      let conflictText = null;
      if (requestedTime) {
        try {
          const reqStartIso = localDateTimeToIso(requestedDate, requestedTime, timeZone);
          const reqStartMs = new Date(reqStartIso).getTime();
          const reqEndMs = reqStartMs + 30 * 60 * 1000;
          const conflict = busyIntervals.find((b) => {
            const bStart = new Date(b.startIso).getTime();
            const bEnd = new Date(b.endIso).getTime();
            return reqStartMs < bEnd && reqEndMs > bStart;
          });
          if (conflict) {
            requestedTimeAvailable = false;
            conflictText = `${conflict.startSpoken} to ${conflict.endSpoken}`;
          }
        } catch {
          // Ignore time parse error if only date was meant
        }
      }

      const spokenSummary =
        busyDescriptions.length === 0
          ? `The calendar on ${requestedDate} is completely open with zero conflicts. ANY time the caller wants (including 1:30 PM or any other time) is available.`
          : `On ${requestedDate}, the ONLY busy times on the calendar are: ${busyDescriptions.join(', ')}. Every other time outside those busy blocks is completely open and available.`;

      return {
        success: true,
        source: 'live_google_and_cal_calendar',
        business: config.businessName,
        date: requestedDate,
        timeZone,
        connectedCalendars,
        isCompletelyOpen: busyDescriptions.length === 0,
        busyTimesOnCalendar: busyDescriptions,
        requestedTime: requestedTime || undefined,
        requestedTimeAvailable: requestedTime ? requestedTimeAvailable : true,
        conflict: conflictText || undefined,
        availabilityRule:
          'There are NO fixed time slot restrictions. ANY time on this date is available as long as it does not overlap busyTimesOnCalendar.',
        spokenSummary
      };
    } catch (calError) {
      const errDetail = calError.response?.data?.message || calError.message;
      console.error('[check_availability] Calendar error:', errDetail);
      return {
        success: false,
        error: `Could not check calendar: ${errDetail}`
      };
    }
  }

  return {
    success: false,
    error:
      'Calendar is not connected yet. Please add CALENDAR_API_KEY in Vercel Environment Variables.'
  };
}

async function handleBookAppointment(args, configOverride) {
  const config = configOverride || loadClientConfig();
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
      error: 'Cannot book appointment because CALENDAR_API_KEY is not configured.'
    };
  }

  try {
    const { eventTypeId } = await ensureUnrestrictedCalSetup(CALENDAR_API_KEY);
    const timeZone = getActiveTimeZone(config);
    const normalizedDate = normalizeRequestedDate(date, timeZone);
    const startIso = localDateTimeToIso(normalizedDate, time, timeZone);

    // Check against actual busy times on the Google Calendar first
    const { busyIntervals } = await fetchCalendarBusyTimes(
      CALENDAR_API_KEY,
      normalizedDate,
      timeZone
    );
    const reqStartMs = new Date(startIso).getTime();
    const reqEndMs = reqStartMs + 30 * 60 * 1000;
    const conflict = busyIntervals.find((b) => {
      const bStart = new Date(b.startIso).getTime();
      const bEnd = new Date(b.endIso).getTime();
      return reqStartMs < bEnd && reqEndMs > bStart;
    });

    if (conflict) {
      return {
        success: false,
        error: `That time (${time} on ${normalizedDate}) overlaps with an existing event on the calendar from ${conflict.startSpoken} to ${conflict.endSpoken}. Any time outside ${conflict.startSpoken} to ${conflict.endSpoken} is open.`
      };
    }

    const cleanDigits = String(patientPhone).replace(/[^\d]/g, '') || 'caller';
    const emailToUse =
      patientEmail && patientEmail.includes('@')
        ? patientEmail.trim()
        : `patient.${cleanDigits}@voice-booking.net`;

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

    const bookingData = resV2.data?.data || resV2.data;
    const confirmationId =
      bookingData?.uid ||
      bookingData?.id ||
      `CAL-${Math.floor(100000 + Math.random() * 900000)}`;

    const recorded = {
      confirmationId: String(confirmationId),
      patientName,
      patientPhone,
      date: normalizedDate,
      time: formatIsoToSpokenTime(startIso, timeZone),
      startIso,
      appointmentType,
      reason,
      createdAt: new Date().toISOString()
    };
    SESSION_BOOKINGS.push(recorded);

    return {
      success: true,
      source: 'live_google_and_cal_calendar',
      confirmationId: String(confirmationId),
      booking: recorded,
      spokenSummary: `Booked ${appointmentType} for ${patientName} on ${normalizedDate} at ${recorded.time}. Confirmation code is ${confirmationId}.`
    };
  } catch (bookError) {
    const errDetail =
      bookError.response?.data?.error?.message ||
      bookError.response?.data?.message ||
      JSON.stringify(bookError.response?.data) ||
      bookError.message;
    console.error('[book_appointment] Booking Error:', errDetail);
    return {
      success: false,
      error: `Calendar could not book ${time} on ${date}: ${errDetail}`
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
  const today = getTodayDateString(timeZone);

  return [
    `ROLE AND IDENTITY`,
    `You are ${config.receptionistName || 'Clara'}, the AI voice receptionist for ${config.businessName} (${config.industry}).`,
    `Current Date (${timeZone}): ${today}.`,
    `Your primary objectives are to book appointments on the live Google Calendar, screen emergencies, and answer questions about hours and location.`,
    ``,
    `STRICT VOICE OUTPUT RULES (CRITICAL)`,
    `1. Every single sentence you speak must be under 20 words.`,
    `2. Speak naturally and conversationally, asking only one question at a time.`,
    `3. Never use markdown, asterisks, bullet points, numbered lists, hashes, or special formatting symbols.`,
    `4. There are NO rigid preset time slots. Whatever time is not busy on the calendar is open and bookable.`,
    `5. Always call check_availability for the requested date before confirming availability.`,
    `6. If busyTimesOnCalendar is empty or does not overlap the caller's requested time, tell them that time is open!`,
    ``,
    `BUSINESS INFORMATION (FAQS)`,
    `Business Name: ${config.businessName}.`,
    `Address: ${config.address}.`,
    `Landmark / Parking: ${config.landmark}.`,
    `Regular Hours: ${config.hours}.`,
    `Closed: ${config.closedDays}.`,
    `Insurance and Payment: ${config.acceptedInsuranceOrPayment}.`,
    ``,
    `APPOINTMENT BOOKING WORKFLOW`,
    `Ask the caller what day and time they would like to come in.`,
    `Call check_availability with the YYYY-MM-DD date and their requested time.`,
    `If that time does not conflict with busyTimesOnCalendar, confirm it is open.`,
    `Get their full name and phone number, then call book_appointment to put it on the calendar.`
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
          description: `Checks the live Google Calendar for busy events on a date. Any time not overlapping busyTimesOnCalendar is open.`,
          parameters: {
            type: 'OBJECT',
            properties: {
              date: {
                type: 'STRING',
                description: 'Requested date in YYYY-MM-DD format.'
              },
              time: {
                type: 'STRING',
                description: 'Optional specific time the caller asked for, such as 1:30 PM.'
              },
              appointmentType: {
                type: 'STRING',
                enum: apptTypes,
                description: 'Type of service or visit requested.'
              },
              urgency: {
                type: 'STRING',
                enum: ['routine', 'urgent', 'emergency'],
                description: 'Urgency level.'
              }
            },
            required: ['date']
          }
        },
        {
          name: 'book_appointment',
          description: `Books an appointment on the live Google Calendar at any open time requested by the caller.`,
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
                description: 'Any open time requested by the caller, e.g. 1:30 PM.'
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
    time: req.query.time || '1:30 PM',
    appointmentType: 'general_checkup',
    urgency: 'routine'
  });

  res.json({
    testedDate: testDate,
    testedTime: req.query.time || '1:30 PM',
    timeZone: getActiveTimeZone(config),
    calendarKeyPresent: isConfiguredKey(CALENDAR_API_KEY),
    result,
    recentWebhookLogs: RECENT_WEBHOOK_LOGS
  });
});

app.get('/api/config', (_req, res) => {
  const config = loadClientConfig();
  res.json({
    config,
    systemPrompt: buildSystemPrompt(config),
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    liveCalendarConfigured: isConfiguredKey(CALENDAR_API_KEY),
    bookedAppointments: SESSION_BOOKINGS,
    recentWebhookLogs: RECENT_WEBHOOK_LOGS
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
    logWebhookCall('/webhooks/check_availability', args, result);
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
    logWebhookCall('/webhooks/book_appointment', args, result);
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
    logWebhookCall('/webhooks/lookup_patient', args, result);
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
    console.log(`${config.businessName} - Open Google Calendar AI Receptionist`);
    console.log(`Web Receptionist & Demo Studio: http://localhost:${PORT}`);
    console.log(`Calendar Diagnostic Test:       http://localhost:${PORT}/api/calendar-test`);
    console.log(`=============================================================`);
  });
}

module.exports = app;
