import { createServer } from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import { GoogleGenAI, Type } from "@google/genai";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// In-memory clinic schedule & bookings (Pre-populated for instant demo)
const clinicSlots = {
  "General Physician": ["10:00 AM", "11:30 AM", "04:00 PM", "06:30 PM"],
  "Dentist": ["11:00 AM", "02:30 PM", "05:00 PM"],
  "Dermatologist": ["12:00 PM", "03:30 PM", "07:00 PM"],
  "Pediatrician": ["10:30 AM", "01:00 PM", "05:30 PM"]
};

const bookings = [
  { id: "MC-101", patientName: "Rahul Sharma", specialty: "General Physician", timeSlot: "09:30 AM" }
];

// Gemini Function Calling Tools
const tools = [
  {
    functionDeclarations: [
      {
        name: "checkAvailability",
        description: "Check available doctor appointment time slots for a medical specialty.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            specialty: {
              type: Type.STRING,
              description: "Doctor specialty: General Physician, Dentist, Dermatologist, or Pediatrician"
            }
          },
          required: ["specialty"]
        }
      },
      {
        name: "bookAppointment",
        description: "Book a doctor appointment for a patient and generate a confirmation ID.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            patientName: { type: Type.STRING, description: "Patient's full name" },
            specialty: { type: Type.STRING, description: "Doctor specialty" },
            timeSlot: { type: Type.STRING, description: "Preferred time slot, e.g., 11:30 AM" }
          },
          required: ["patientName", "specialty", "timeSlot"]
        }
      },
      {
        name: "lookupAppointment",
        description: "Look up an existing appointment by patient name or confirmation ID.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: { type: Type.STRING, description: "Patient name or confirmation ID like MC-101" }
          },
          required: ["query"]
        }
      }
    ]
  }
];

function executeTool(name, args) {
  if (name === "checkAvailability") {
    const key = Object.keys(clinicSlots).find(
      (k) => k.toLowerCase().includes((args.specialty || "").toLowerCase())
    ) || "General Physician";
    return { specialty: key, availableSlots: clinicSlots[key] || [] };
  }
  if (name === "bookAppointment") {
    const id = "MC-" + Math.floor(102 + Math.random() * 890);
    const record = {
      id,
      patientName: args.patientName,
      specialty: args.specialty,
      timeSlot: args.timeSlot
    };
    bookings.push(record);
    return { status: "confirmed", booking: record };
  }
  if (name === "lookupAppointment") {
    const q = (args.query || "").toLowerCase();
    const found = bookings.filter(
      (b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q)
    );
    return found.length ? { found } : { message: "No booking found with that name or ID." };
  }
  return { error: "Unknown tool" };
}

const SYSTEM_PROMPT = `
You are Maya, a warm, efficient AI receptionist at MediCare Multi-Specialty Clinic.
You are talking on a live phone call. Keep every response concise (1 to 3 short sentences), natural, and completely free of markdown symbols like *, #, or bullet points.
Match the caller's language naturally (English, Hindi, or Hinglish).
Available specialties: General Physician, Dentist, Dermatologist, and Pediatrician. Clinic hours: 9 AM to 8 PM.
Always use your tools to check real slot availability before confirming, ask for the patient's name before booking, and clearly read out the Confirmation ID once booked.
`;

async function generateAgentReply(history) {
  let response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: history,
    config: { systemInstruction: SYSTEM_PROMPT, tools }
  });

  while (response.functionCalls && response.functionCalls.length > 0) {
    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) history.push(modelContent);

    const responseParts = [];
    for (const call of response.functionCalls) {
      const result = executeTool(call.name, call.args || {});
      responseParts.push({
        functionResponse: {
          name: call.name,
          response: { result }
        }
      });
    }
    history.push({ role: "user", parts: responseParts });

    response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: history,
      config: { systemInstruction: SYSTEM_PROMPT, tools }
    });
  }

  const replyText = response.text || "Could you please repeat that?";
  history.push({ role: "model", parts: [{ text: replyText }] });
  return replyText;
}

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// 1. Primary Hackathon Route: Twilio ConversationRelay (Real-time WebSocket)
app.all(["/twiml", "//twiml"], (req, res) => {
  const host = req.headers.host;
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${host}/ws" welcomeGreeting="Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?" />
  </Connect>
</Response>`;
  res.type("text/xml").send(twiml);
});

// 2. Free Trial Backup Route (<Gather> + <Say>)
const trialSessions = new Map();
app.all(["/trial", "//trial"], async (req, res) => {
  const callSid = req.body?.CallSid || "default";
  const userSpeech = req.body?.SpeechResult;

  if (!userSpeech) {
    trialSessions.set(callSid, []);
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial" method="POST">
    <Say>Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?</Say>
  </Gather>
</Response>`);
  }

  try {
    const history = trialSessions.get(callSid) || [];
    history.push({ role: "user", parts: [{ text: userSpeech }] });
    const reply = await generateAgentReply(history);
    trialSessions.set(callSid, history);

    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial" method="POST">
    <Say>${escapeXml(reply)}</Say>
  </Gather>
</Response>`);
  } catch (err) {
    console.error("Trial Route Error:", err);
    res.type("text/xml").send(`<Response><Say>Sorry, I encountered a brief issue. Please try again.</Say></Response>`);
  }
});

// 3. Live Web Dashboard for Judges & Demo
app.get("/", (req, res) => {
  const rows = bookings
    .map(
      (b) =>
        `<tr><td><strong>${b.id}</strong></td><td>${b.patientName}</td><td>${b.specialty}</td><td>${b.timeSlot}</td></tr>`
    )
    .join("");
  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>MediCare AI Voice Receptionist</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="10" />
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 16px; background: #f8fafc; color: #0f172a; }
    .card { background: white; padding: 24px; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); margin-bottom: 20px; }
    .badge { background: #dcfce7; color: #166534; padding: 4px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th, td { text-align: left; padding: 10px; border-bottom: 1px solid #e2e8f0; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">● Live Voice Agent Active</span>
    <h1>MediCare AI — Clinic Voice Receptionist</h1>
    <p>Powered by <strong>Twilio ConversationRelay</strong> &amp; <strong>Google Gemini 2.5 Flash</strong> with real-time Function Calling.</p>
  </div>
  <div class="card">
    <h2>Live Booked Appointments (${bookings.length})</h2>
    <table>
      <thead><tr><th>ID</th><th>Patient</th><th>Specialty</th><th>Time</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</body>
</html>`);
});

// 4. WebSocket Server for Twilio ConversationRelay
const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  const history = [];
  ws.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "prompt" && msg.last) {
        history.push({ role: "user", parts: [{ text: msg.voicePrompt }] });
        const reply = await generateAgentReply(history);
        ws.send(JSON.stringify({ type: "text", token: reply, last: true }));
      }
    } catch (err) {
      console.error("WebSocket Error:", err);
    }
  });
});

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => console.log(`MediCare Voice AI running on port ${PORT}`));
}

export default server;
