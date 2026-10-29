require('dotenv').config();

const path = require('path');
const fs = require('fs');
const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const CALENDAR_API_KEY = process.env.CALENDAR_API_KEY;
const CALENDAR_API_BASE_URL = process.env.CALENDAR_API_BASE_URL || 'https://api.cal.com/v1';
const CRM_API_KEY = process.env.CRM_API_KEY;
const CRM_API_BASE_URL = process.env.CRM_API_BASE_URL || 'https://api.example-dental-crm.com/v1';
const DEFAULT_GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';

// Load White-Label Client Configuration
function loadClientConfig() {
  try {
    const configPath = path.join(__dirname, 'client_config.json');
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    console.warn('Could not read client_config.json, using default fallback.', err.message);
    return {
      businessName: 'Smith Family Dental',
      industry: 'Healthcare / Dental Clinic',
      receptionistName: 'Clara',
      address: '742 Evergreen Terrace, Suite 200, Springfield',
      landmark: 'Across from Community Memorial Park',
      hours: 'Monday through Friday 8 AM to 5 PM, Saturday 9 AM to 1 PM',
      closedDays: 'Sundays and major holidays',
      acceptedInsuranceOrPayment: 'Delta Dental, Cigna, MetLife, Aetna, and major credit cards',
      appointmentTypes: ['general_checkup', 'cleaning', 'consultation', 'root_canal_or_crown', 'emergency_exam'],
      emergencyProtocol: {
        enabled: true,
        lifeThreateningSymptoms: 'trouble breathing, difficulty swallowing, uncontrolled bleeding, or high fever with swelling',
        lifeThreateningAction: 'Instruct the caller to hang up and call 9 1 1 immediately.',
        urgentSymptoms: 'severe pain, trauma, or acute swelling',
        urgentSlotLabel: '08:15 AM (Emergency Triage)'
      },
      defaultAvailableSlots: ['09:00 AM', '10:30 AM', '02:00 PM', '03:30 PM']
    };
  }
}

function isConfiguredKey(key) {
  return Boolean(
    key &&
      !key.startsWith('your_') &&
      !key.includes('placeholder') &&
      key !== 'REPLACE_ME'
  );
}

// -----------------------------------------------------------------------------
// Dynamic White-Label System Prompt & Gemini Tool Builder
// -----------------------------------------------------------------------------
function buildSystemPrompt(config) {
  const today = new Date().toISOString().split('T')[0];
  return [
    `ROLE AND IDENTITY`,
    `You are ${config.receptionistName || 'Clara'}, the AI voice receptionist for ${config.businessName} (${config.industry}).`,
    `Current Date: ${today}.`,
    `Your primary objectives are to book appointments, screen emergencies, and answer questions about hours and location.`,
    ``,
    `STRICT VOICE OUTPUT RULES (CRITICAL)`,
    `1. Every single sentence you speak must be under 20 words.`,
    `2. Speak naturally and conversationally, asking only one question at a time.`,
    `3. Never use markdown, asterisks, bullet points, numbered lists, hashes, or special formatting symbols.`,
    `4. Never hallucinate, guess, or invent schedule availability under any circumstances.`,
    `5. You must call the check_availability tool before stating any open appointment dates or times.`,
    `6. If check_availability returns no slots, apologize briefly and ask the caller for another preferred date.`,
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
    `First, ask if they are a returning client or a new client.`,
    `If returning, ask for their phone number or full name and call lookup_patient.`,
    `Next, ask what service they need and what date works best for them.`,
    `Call check_availability for that exact YYYY-MM-DD date before offering any times.`,
    `Once they pick a time, confirm their full name and phone number, then call book_appointment.`,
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
          description: `Queries the ${config.businessName} schedule for open appointment slots on a specific date. Must be called before offering any times.`,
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
          description: `Books a confirmed appointment slot at ${config.businessName} after check_availability has verified the time is open.`,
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
                description: 'Confirmed slot time, e.g., 10:30 AM.'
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
// Mock Data Store for Fallback / Demo Testing
// -----------------------------------------------------------------------------
const MOCK_PATIENTS = [
  {
    patientId: 'PT-1001',
    fullName: 'Sarah Jenkins',
    phone: '+15552345678',
    dob: '1988-04-12',
    insuranceProvider: 'Delta Dental',
    upcomingAppointment: '2026-11-04T10:00:00',
    notes: 'Routine visit every 6 months'
  },
  {
    patientId: 'PT-1002',
    fullName: 'Michael Torres',
    phone: '+15558765432',
    dob: '1979-09-25',
    insuranceProvider: 'Cigna',
    upcomingAppointment: null,
    notes: 'Prefers morning appointments'
  }
];

const MOCK_AVAILABILITY = {
  bookedAppointments: []
};

// -----------------------------------------------------------------------------
// Core Business Logic Handlers
// -----------------------------------------------------------------------------
async function handleCheckAvailability(args, configOverride) {
  const config = configOverride || loadClientConfig();
  const { date, appointmentType = 'general_checkup', urgency = 'routine' } = args || {};

  if (!date) {
    return {
      success: false,
      error: 'Missing required parameter: date (YYYY-MM-DD).'
    };
  }

  if (isConfiguredKey(CALENDAR_API_KEY)) {
    try {
      const response = await axios.get(`${CALENDAR_API_BASE_URL}/availability`, {
        params: { apiKey: CALENDAR_API_KEY, date, appointmentType, urgency },
        headers: { Authorization: `Bearer ${CALENDAR_API_KEY}` },
        timeout: 8000
      });

      return {
        success: true,
        source: 'live_calendar_api',
        date,
        appointmentType,
        availableSlots: response.data?.slots || response.data?.availableSlots || []
      };
    } catch (apiError) {
      console.error('[check_availability] Live Calendar API error, using fallback:', apiError.message);
    }
  }

  const baseSlots = config.defaultAvailableSlots || ['09:00 AM', '10:30 AM', '02:00 PM', '03:30 PM'];
  const takenTimes = MOCK_AVAILABILITY.bookedAppointments
    .filter((appt) => appt.date === date)
    .map((appt) => appt.time);

  const openSlots = baseSlots.filter((slot) => !takenTimes.includes(slot));
  const urgentLabel = config.emergencyProtocol?.urgentSlotLabel || '08:15 AM (Emergency Triage)';
  const effectiveSlots = urgency === 'emergency' ? [urgentLabel, ...openSlots] : openSlots;

  return {
    success: true,
    source: 'fallback_schedule',
    business: config.businessName,
    date,
    appointmentType,
    urgency,
    availableSlots: effectiveSlots,
    spokenSummary:
      effectiveSlots.length > 0
        ? `Available times on ${date} are ${effectiveSlots.join(', ')}.`
        : `There are no open slots on ${date}.`
  };
}

async function handleBookAppointment(args, configOverride) {
  const config = configOverride || loadClientConfig();
  const {
    patientName,
    patientPhone,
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

  if (isConfiguredKey(CALENDAR_API_KEY)) {
    try {
      const response = await axios.post(
        `${CALENDAR_API_BASE_URL}/bookings`,
        { patientName, patientPhone, date, time, appointmentType, reason },
        {
          headers: {
            Authorization: `Bearer ${CALENDAR_API_KEY}`,
            'Content-Type': 'application/json'
          },
          timeout: 8000
        }
      );

      return {
        success: true,
        source: 'live_calendar_api',
        confirmationId: response.data?.id || response.data?.confirmationId || `BK-${Date.now()}`,
        booking: response.data
      };
    } catch (apiError) {
      console.error('[book_appointment] Live Calendar API error, using fallback:', apiError.message);
    }
  }

  const alreadyBooked = MOCK_AVAILABILITY.bookedAppointments.some(
    (appt) => appt.date === date && appt.time.toLowerCase() === time.toLowerCase()
  );

  if (alreadyBooked) {
    return {
      success: false,
      source: 'fallback_schedule',
      error: `The slot at ${time} on ${date} is already booked. Please check availability for another time.`
    };
  }

  const prefix = (config.businessName || 'BIZ')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 3);
  const confirmationId = `${prefix}-${Math.floor(100000 + Math.random() * 900000)}`;

  const newBooking = {
    confirmationId,
    businessName: config.businessName,
    patientName,
    patientPhone,
    date,
    time,
    appointmentType,
    reason,
    createdAt: new Date().toISOString()
  };

  MOCK_AVAILABILITY.bookedAppointments.push(newBooking);

  return {
    success: true,
    source: 'fallback_schedule',
    confirmationId,
    booking: newBooking,
    spokenSummary: `Booked ${appointmentType} for ${patientName} on ${date} at ${time}. Confirmation code is ${confirmationId}.`
  };
}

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
      console.error('[lookup_patient] Live CRM API error, using fallback:', apiError.message);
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
      source: 'fallback_crm',
      found: false,
      patient: null,
      spokenSummary: 'No existing record found. We can register them as a new client.'
    };
  }

  return {
    success: true,
    source: 'fallback_crm',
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
// Express Routes: Config, Gemini Direct Agent, and Vapi Webhooks
// -----------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  const config = loadClientConfig();
  res.status(200).json({
    status: 'ok',
    business: config.businessName,
    industry: config.industry,
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    liveCalendarConfigured: isConfiguredKey(CALENDAR_API_KEY),
    liveCrmConfigured: isConfiguredKey(CRM_API_KEY)
  });
});

// Get active client configuration, dynamic prompt, and booked appointments
app.get('/api/config', (_req, res) => {
  const config = loadClientConfig();
  res.json({
    config,
    systemPrompt: buildSystemPrompt(config),
    geminiKeyConfigured: isConfiguredKey(DEFAULT_GEMINI_API_KEY),
    bookedAppointments: MOCK_AVAILABILITY.bookedAppointments
  });
});

// Direct Gemini API Conversational Turn with Automatic Function Calling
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
        'No Gemini API Key provided. Enter the client Gemini API Key in the UI or set GEMINI_API_KEY in .env.'
    });
  }

  const config = customConfig || loadClientConfig();
  const systemPrompt = buildSystemPrompt(config);
  const tools = buildGeminiTools(config);
  const conversation = Array.isArray(contents) ? [...contents] : [];
  const executedTools = [];

  try {
    // Up to 3 tool-call rounds so Gemini can lookup -> check_availability -> respond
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
            temperature: 0.3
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
          bookedAppointments: MOCK_AVAILABILITY.bookedAppointments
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
          bookedAppointments: MOCK_AVAILABILITY.bookedAppointments
        });
      }

      // Execute requested tools and append functionResponse parts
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
      reply: 'I have processed that request for you. How else can I help?',
      executedTools,
      contents: conversation,
      bookedAppointments: MOCK_AVAILABILITY.bookedAppointments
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
      { success: false, error: 'Internal server error while checking availability.' },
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
      { success: false, error: 'Internal server error while booking appointment.' },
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

// Start local server only when executed directly (compatible with Vercel serverless export)
if (require.main === module) {
  const config = loadClientConfig();
  app.listen(PORT, () => {
    console.log(`=============================================================`);
    console.log(`${config.businessName} - White-Label AI Receptionist`);
    console.log(`Web Receptionist & Demo Studio: http://localhost:${PORT}`);
    console.log(`Vapi Webhook Endpoints:`);
    console.log(`  POST /webhooks/check_availability`);
    console.log(`  POST /webhooks/book_appointment`);
    console.log(`  POST /webhooks/lookup_patient`);
    console.log(`  POST /webhooks/vapi`);
    console.log(`=============================================================`);
  });
}

module.exports = app;
