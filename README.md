# NICE Bus (Nassau County, Long Island) AI Voice & Schedule Assistant

An AI Voice & Real-Time Schedule Assistant built for **NICE Bus (Nassau Inter-County Express)** in Nassau County, Long Island, New York.

The assistant directly interfaces with the live **[nicebus.com](https://www.nicebus.com)** transit API to check bus schedules, live GPS tracking, and real-time next-bus arrivals for any bus line and stop on Long Island.

---

## Key Features

1. **"Please wait one moment" Conversational Flow**:
   - When a rider asks for a bus schedule or next arrival time (e.g., *"When is the next n6 bus at Franklin Avenue?"*), the assistant immediately replies:
     > *"Please wait one moment while I look up that schedule for you."*
   - In milliseconds, it queries the live NICE Bus website backend and announces:
     > *"The next eastbound N 6 bus toward Hempstead Transit Center will be at your stop at Franklin Avenue in approximately 7 minutes with live GPS tracking, followed by another bus in 23 minutes."*

2. **Live NICE Bus Website Integration (`nicebus.com`)**:
   - **45+ Bus Routes**: Full support for routes across Nassau County and Queens (`n1`, `n4`, `n4X`, `n6`, `n6X`, `n15`, `n16`, `n19`, `n20G`, `n20H`, `n20X`, `n21`, `n22`, `n22X`, `n23`, `n24`, `n25`, `n26`, `n27`, `n31`, `n32`, `n33`, `n35`, `n40`, `n40X`, `n41`, `n43`, `n48`, `n49`, `n54`, `n55`, `n57`, `n58`, `n70`, `n71`, `n78`, `n79`, `n80`, `ELFX`, etc.).
   - **Live GPS Tracking & Countdown**: Real-time vehicle positions, delay status, and countdown minutes (`R` real-time GPS vs `S` scheduled time).
   - **Smart Stop Matching**: Resolves street intersections, landmarks (e.g. Jamaica Bus Terminal, Hempstead TC, UBS Arena, Mineola Station, Roosevelt Field), and Stop IDs.
   - **Bidirectional Detection**: Distinguishes Eastbound / Outbound vs Westbound / Inbound and destination terminals.

3. **Multi-Channel Access**:
   - **Telephone Voice Webhook (Vapi)**: High-performance phone assistant with low latency and instant acknowledgment.
   - **Web Voice & Chat Studio**: In-browser speech-to-text (microphone) and text-to-speech audio reader in `public/index.html`.
   - **SMS Dispatch**: Texts arrival times and tracking links via Twilio or Textbelt.

---

## Quick Start (Local Run)

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Start the server**:
   ```bash
   npm start
   ```

3. **Open the Web Studio**:
   - Open your browser to `http://localhost:3000`
   - Use the live tracker on the left or talk to the voice assistant in the middle!

4. **Run a Diagnostic Test**:
   ```bash
   curl "http://localhost:3000/api/bus-test?route=n6&stop=Franklin"
   ```

---

## API & Webhook Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/api/next-bus?route=n6&stop=Franklin` | `GET` | Direct JSON endpoint for live next bus arrival countdown |
| `/api/bus-test?route=n6&stop=Franklin` | `GET` | Diagnostic health & route test endpoint |
| `/api/routes` | `GET` | Catalog of all active NICE Bus routes |
| `/api/stops?route=n6&direction=1` | `GET` | List of stops with IDs and coordinates |
| `/api/gemini-agent` | `POST` | Powers the web voice & chat assistant |
| `/webhooks/lookup_next_bus` | `POST` | Vapi phone webhook to look up schedules & arrivals |
| `/webhooks/search_bus_stops` | `POST` | Vapi webhook to search stops on a line |
| `/webhooks/get_route_info` | `POST` | Vapi webhook to fetch route corridor info |
| `/webhooks/send_bus_info_sms` | `POST` | Vapi webhook to text bus times to rider |
| `/webhooks/vapi` | `POST` | Unified Vapi function-calling webhook router |

---

## Vapi Telephone Deployment

1. Deploy this project to Vercel (or any cloud host).
2. Set `GEMINI_API_KEY` in environment variables.
3. Import `tools.json` into your Vapi assistant tools.
4. Set the Vapi Server URL to: `https://<your-deployment>.vercel.app/webhooks/lookup_next_bus`.
5. Connect your phone number (Twilio or Vonage in Vapi) and start taking rider calls!