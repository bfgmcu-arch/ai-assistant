# NICE Bus Long Island — Client Handoff & Deployment Playbook

This system provides a turnkey, 24/7 AI Voice and Schedule Receptionist for **NICE Bus (Nassau Inter-County Express)** in Long Island, NY.

---

## Step 1: Live Interactive Demo (Zero Setup Needed)
1. Open `public/index.html` directly in Chrome or Edge (or run `npm start` and visit `http://localhost:3000`).
2. Click any of the route buttons at the top (**n6 Hempstead Tp**, **n4 Merrick Rd**, **n20G Northern Bl**, **n22 Hillside Av**, etc.).
3. Notice how the live bus tracker immediately connects to the **nicebus.com** API and displays the live GPS countdown!
4. Click the **Microphone** or type:
   > *"When is the next n6 bus at Franklin Avenue?"*
5. The assistant says:
   > *"Please wait one moment while I look up that schedule for you."*
   and announces the exact arrival time and following bus!

---

## Step 2: Vapi Phone Setup (Deploy to Live Phone Number)

### A. Deploy Backend to Vercel (Free & Instant)
1. Push this repository to GitHub or upload to https://vercel.com.
2. In Vercel **Project Settings -> Environment Variables**, add:
   * `GEMINI_API_KEY` = *(Your Google Gemini API Key)*
   * `TWILIO_ACCOUNT_SID` = *(Optional, if using Twilio for SMS)*
   * `TWILIO_AUTH_TOKEN` = *(Optional, if using Twilio for SMS)*
   * `TWILIO_PHONE_NUMBER` = *(Optional, Twilio phone number)*
3. Deploy. You will receive a permanent HTTPS domain (e.g. `https://nice-bus-assistant.vercel.app`).

### B. Configure Vapi Assistant
1. In the Vapi Dashboard (https://vapi.ai):
   * Create a new Assistant.
   * Model: `gemini-2.5-flash` (or `gpt-4o-mini`).
   * System Prompt: Paste the content from `system_prompt.txt`.
   * First Message: *"Hello, thank you for calling NICE Bus travel information. What bus route and stop can I check for you today?"*
2. Under **Tools**, copy and paste the tools from `tools.json` and replace the server URLs with your Vercel URL:
   * `https://nice-bus-assistant.vercel.app/webhooks/lookup_next_bus`
   * `https://nice-bus-assistant.vercel.app/webhooks/search_bus_stops`
   * `https://nice-bus-assistant.vercel.app/webhooks/get_route_info`
   * `https://nice-bus-assistant.vercel.app/webhooks/send_bus_info_sms`
3. Link a phone number in Vapi (e.g. Twilio number) to the assistant.
4. Dial the number and test live!
