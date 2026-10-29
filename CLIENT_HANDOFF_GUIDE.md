# White-Label AI Receptionist — Client Handoff Playbook

This package is designed so **nothing is tied to your computer or your personal API accounts**. Every local business you sell to owns their own keys and free cloud deployment.

---

## Step 1: Live Sales Demo (Zero Setup Needed)
1. Open `public/index.html` directly in Chrome or Edge.
2. Click one of the top presets (**Dental Clinic**, **HVAC & Plumbing**, **MedSpa**, or **Law Firm**) or type the prospect's Business Name, Hours, and Address into the left panel.
3. Paste a Gemini API key into **Client Gemini API Key** and click **Speak** (or type) to demonstrate real-time appointment checking (`check_availability`), patient lookup (`lookup_patient`), and booking (`book_appointment`).

---

## Step 2: Customize for a New Client (60 Seconds)
Edit `client_config.json` with the client's details:
* `businessName`, `industry`, `receptionistName`
* `address`, `landmark`, `hours`, `closedDays`
* `appointmentTypes` and `emergencyProtocol`

*(Or click **Download Client Config & Vapi JSON** inside `public/index.html` to export their customized configuration.)*

---

## Step 3: Deploy Under the Client's Own Accounts (Zero Tie to You)

### A. Get the Client's Free Gemini API Key
1. Have the client sign in at https://aistudio.google.com/apikey with their business Google account.
2. Create an API key (`GEMINI_API_KEY`).

### B. Deploy to the Client's Free Vercel Account (No Local Server / No ngrok)
1. Create a free account for the client on https://vercel.com (included `vercel.json` configures everything automatically).
2. Import or upload this folder to Vercel.
3. In Vercel **Project Settings -> Environment Variables**, add:
   * `GEMINI_API_KEY` = *(Client's Gemini key)*
   * `CALENDAR_API_KEY` = *(Client's Cal.com / Calendar key, if used)*
   * `CRM_API_KEY` = *(Client's CRM key, if used)*
4. Deploy. Vercel gives the client a permanent HTTPS URL (e.g., `https://smith-family-dental-ai.vercel.app`):
   * **Web Voice & Chat Receptionist**: Live immediately at `https://smith-family-dental-ai.vercel.app/` (can be embedded as an `<iframe>` on their website).
   * **Vapi Phone Webhooks**: Live 24/7 at:
     * `https://smith-family-dental-ai.vercel.app/webhooks/check_availability`
     * `https://smith-family-dental-ai.vercel.app/webhooks/book_appointment`
     * `https://smith-family-dental-ai.vercel.app/webhooks/lookup_patient`
     * `https://smith-family-dental-ai.vercel.app/webhooks/vapi`

