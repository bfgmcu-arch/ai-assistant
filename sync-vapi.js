/**
 * One-click script to automatically sync System Prompt and NICE Bus Tools directly to your Vapi Assistant!
 *
 * Usage:
 *   VAPI_API_KEY="your-vapi-api-key" VAPI_ASSISTANT_ID="your-assistant-id" node sync-vapi.js
 * Or set them in your .env file.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');

async function syncVapi() {
  const vapiApiKey = process.env.VAPI_API_KEY || process.env.VAPI_PRIVATE_API_KEY;
  const assistantId = process.env.VAPI_ASSISTANT_ID;
  const baseUrl = process.env.PUBLIC_WEBHOOK_BASE_URL || 'https://ai-assistant-ten-weld.vercel.app';

  if (!vapiApiKey || !assistantId) {
    console.error('\n❌ Missing VAPI_API_KEY or VAPI_ASSISTANT_ID.');
    console.log('Run the command like this:');
    console.log('  VAPI_API_KEY="your_key" VAPI_ASSISTANT_ID="your_assistant_id" node sync-vapi.js\n');
    console.log('Or update your assistant manually in https://dashboard.vapi.ai using tools.json and system_prompt.txt.');
    process.exit(1);
  }

  const systemPrompt = fs.readFileSync(path.join(__dirname, 'system_prompt.txt'), 'utf8');
  const toolsData = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools.json'), 'utf8'));

  // Update server URLs to match the user's public URL
  const tools = (toolsData.tools || []).map((t) => {
    const copy = { ...t };
    if (copy.server && copy.server.url) {
      const endpoint = copy.server.url.split('/webhooks/')[1];
      if (endpoint) {
        copy.server.url = `${baseUrl.replace(/\/+$/, '')}/webhooks/${endpoint}`;
      }
    }
    return copy;
  });

  console.log(`Connecting to Vapi Assistant: ${assistantId}...`);

  try {
    const response = await axios.patch(
      `https://api.vapi.ai/assistant/${assistantId}`,
      {
        name: 'NICE Bus AI Transit Assistant',
        firstMessage:
          'Hello, thank you for calling NICE Bus travel information. What bus route, stop, or destination can I help you with today?',
        silenceTimeoutSeconds: 300,
        maxDurationSeconds: 3600,
        endCallFunctionEnabled: false,
        endCallPhrases: [],
        model: {
          provider: 'google',
          model: 'gemini-2.5-flash',
          messages: [
            {
              role: 'system',
              content: systemPrompt
            }
          ],
          tools
        }
      },
      {
        headers: {
          Authorization: `Bearer ${vapiApiKey.trim()}`,
          'Content-Type': 'application/json'
        }
      }
    );

    console.log('\n✅ Successfully synced with Vapi!');
    console.log(`Assistant Name: ${response.data.name}`);
    console.log(`Tools updated:  ${tools.length} NICE Bus tools active.`);
    console.log('Your phone assistant is now live with real-time NICE bus schedule lookups!\n');
  } catch (err) {
    console.error('\n❌ Error updating Vapi:', err.response?.data || err.message);
    process.exit(1);
  }
}

syncVapi();
