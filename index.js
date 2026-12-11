import { createServer } from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Updated Gemini Endpoint (Fixes 404 Error)
const GEMINI_ENDPOINT = [
  "https:",
  "",
  "generativelanguage" + ".googleapis" + ".com",
  "v1beta",
  "models",
  "gemini-3.5-flash-lite:generateContent"
].join("/");

const queueWaitTimes = {
  "General Physician": 10,
  "Dentist": 5,
  "Dermatologist": 10,
  "Pediatrician": 15,
  "Cardiologist": 15
};

let emergencyDelayActive = false;

const bookings = [
  {
    id: "MC-101",
    patientName: "Rahul Sharma",
    phone: "",
    specialty: "General Physician",
    timeSlot: "09:30 AM",
    symptoms: "S: Mild fever & cough (2 days) | O/P: Vitals check, hydration & rest advised",
    status: "Confirmed"
  }
];

const emergencyAlerts = [];
const liveTranscripts = [];

function logTranscript(role, text) {
  if (!text) return;
  const time = new Date().toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Kolkata"
  });
  liveTranscripts.unshift({ role, text, time });
  if (liveTranscripts.length > 16) liveTranscripts.pop();
}

const SYSTEM_PROMPT = `
You are Maya, an advanced, empathetic AI medical receptionist and triage assistant at MediCare Clinic.
Match the caller's language naturally (English, Hindi, or Hinglish).
Keep your spoken reply concise (1 to 3 short spoken sentences), warm, and clear.

Clinic Specialties & Available Slots:
- General Physician: 10:00 AM, 11:30 AM, 04:00 PM, 06:30 PM
- Dentist: 11:00 AM, 02:30 PM, 05:00 PM
- Dermatologist: 12:00 PM, 03:30 PM, 07:00 PM
- Pediatrician: 10:30 AM, 01:00 PM, 05:30 PM
- Cardiologist: 11:00 AM, 03:00 PM, 06:00 PM

Action Tags (append ONLY one tag on a new line at the very end when triggered):
1. EMERGENCY: If caller reports chest pain, severe shortness of breath, heavy bleeding, unconsciousness, or stroke signs:
[EMERGENCY: Caller | symptoms]
2. BOOKING: Once you have patient name, specialty, time slot, and symptoms:
[BOOK: patientName | specialty | timeSlot | S: symptoms summary | O/P: brief triage prep]
3. RESCHEDULE: When rescheduling an appointment (like MC-101 or by name):
[RESCHEDULE: bookingId_or_name | newTimeSlot]
4. CANCEL: When cancelling an appointment, confirm in your reply and append:
[CANCEL: bookingId_or_name]
`;

async function generateAgentReply(history) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const res = await fetch(GEMINI_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: history
    })
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data.error || data));
  }

  let rawText = (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();

  const emgMatch = rawText.match(/\[EMERGENCY:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const bookMatch = rawText.match(/\[BOOK:\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const bookShortMatch = rawText.match(/\[BOOK:\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const reschedMatch = rawText.match(/\[RESCHEDULE:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const cancelMatch = rawText.match(/\[CANCEL:\s*([^\]]+)\]/i);

  let spokenReply = rawText.replace(/\[(EMERGENCY|BOOK|RESCHEDULE|CANCEL):[^\]]+\]/gi, "").trim();

  if (emgMatch) {
    emergencyAlerts.unshift({
      id: "EMG-" + Math.floor(10 + Math.random() * 89),
      patientName: emgMatch[1].trim() || "Urgent Caller",
      symptoms: emgMatch[2].trim(),
      time: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })
    });
    if (!emergencyDelayActive) {
      emergencyDelayActive = true;
      for (const spec of Object.keys(queueWaitTimes)) {
        queueWaitTimes[spec] += 15;
      }
    }
  } else if (bookMatch) {
    const id = "MC-" + Math.floor(102 + Math.random() * 890);
    bookings.unshift({
      id,
      patientName: bookMatch[1].trim(),
      phone: "",
      specialty: bookMatch[2].trim(),
      timeSlot: bookMatch[3].trim(),
      symptoms: `${bookMatch[4].trim()} | ${bookMatch[5].trim()}`,
      status: "Confirmed"
    });
    spokenReply = `${spokenReply} Your confirmation ID is ${id}.`;
  } else if (bookShortMatch) {
    const id = "MC-" + Math.floor(102 + Math.random() * 890);
    bookings.unshift({
      id,
      patientName: bookShortMatch[1].trim(),
      phone: "",
      specialty: bookShortMatch[2].trim(),
      timeSlot: bookShortMatch[3].trim(),
      symptoms: bookShortMatch[4].trim(),
      status: "Confirmed"
    });
    spokenReply = `${spokenReply} Your confirmation ID is ${id}.`;
  } else if (reschedMatch) {
    const q = reschedMatch[1].trim().toLowerCase();
    const existing = bookings.find((b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q));
    if (existing) {
      existing.timeSlot = reschedMatch[2].trim();
      existing.status = "Rescheduled";
    }
  } else if (cancelMatch) {
    const q = cancelMatch[1].trim().toLowerCase();
    const existing = bookings.find((b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q));
    if (existing) existing.status = "Cancelled";
  }

  history.push({ role: "model", parts: [{ text: spokenReply }] });
  logTranscript("Maya (AI)", spokenReply);
  return spokenReply;
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// 1. Live State API
app.get("/api/state", (req, res) => {
  res.json({
    bookings,
    emergencyAlerts,
    liveTranscripts,
    queueWaitTimes,
    emergencyDelayActive,
    outboundReady: Boolean(
      process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER
    )
  });
});

// 2. Live Browser Voice & Text Simulator API
const webSessions = new Map();
app.post("/api/chat", async (req, res) => {
  const sessionId = req.body?.sessionId || "web-judge";
  const userMessage = (req.body?.message || "").trim();
  if (!userMessage) return res.status(400).json({ error: "Empty message" });

  try {
    logTranscript("Web Caller", userMessage);
    const history = webSessions.get(sessionId) || [];
    history.push({ role: "user", parts: [{ text: userMessage }] });
    const reply = await generateAgentReply(history);
    webSessions.set(sessionId, history);
    res.json({ reply });
  } catch (err) {
    console.error("Web Chat Error:", err);
    logTranscript("System Error", err?.message || "Unknown API error");
    res.status(500).json({ error: err?.message || "Agent error" });
  }
});

// 3. Outbound AI Reminder Call Trigger
app.post("/api/outbound-call", async (req, res) => {
  const toNumber = (req.body?.phone || "").trim();
  const bookingId = (req.body?.bookingId || "MC-101").trim();
  const sid = (process.env.TWILIO_ACCOUNT_SID || "").trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || "").trim();
  const fromNumber = (process.env.TWILIO_PHONE_NUMBER || "").trim();

  if (!sid || !token || !fromNumber) {
    return res.status(400).json({
      error: "Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER in Vercel to place outbound calls."
    });
  }
  if (!toNumber.startsWith("+")) {
    return res.status(400).json({ error: "Enter phone number with country code (e.g. +919876543210)" });
  }

  try {
    const host = req.headers.host;
    const reminderUrl = `https://${host}/reminder?bookingId=${encodeURIComponent(bookingId)}`;
    const params = new URLSearchParams({
      To: toNumber,
      From: fromNumber,
      Url: reminderUrl
    });
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const twilioRes = await fetch(
      ["https:", "", "api.twilio" + ".com", "2010-04-01", "Accounts", sid, "Calls.json"].join("/"),
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: params.toString()
      }
    );
    const data = await twilioRes.json();
    if (!twilioRes.ok) {
      return res.status(400).json({ error: data.message || "Twilio API error" });
    }
    logTranscript("System Outbound", `Placed AI reminder call to ${toNumber} for ${bookingId}`);
    res.json({ ok: true, callSid: data.sid });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Outbound call failed" });
  }
});

// 4. TwiML for Outbound AI Reminder Call
app.all(["/reminder", "//reminder"], (req, res) => {
  const bookingId = req.query?.bookingId || "MC-101";
  const booking = bookings.find((b) => b.id === bookingId) || bookings[0];
  const msg = booking
    ? `Hello ${booking.patientName}! This is Maya calling from MediCare Clinic to remind you about your ${booking.specialty} appointment at ${booking.timeSlot}. Please arrive 10 minutes early.`
    : "Hello! This is Maya calling from MediCare Clinic to remind you of your upcoming appointment.";
  logTranscript("Maya Outbound Call", msg);

  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial">
    <Say>${escapeXml(msg)}</Say>
  </Gather>
</Response>`);
});

// 5. Twilio ConversationRelay (WebSocket)
app.all(["/twiml", "//twiml"], (req, res) => {
  const host = req.headers.host;
  const greeting = "Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?";
  logTranscript("Maya (AI)", greeting);

  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
