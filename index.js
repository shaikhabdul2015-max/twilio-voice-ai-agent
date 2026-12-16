import { createServer } from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import { createClient } from "@supabase/supabase-js";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// Supabase Database Client
const supabase = createClient(
  process.env.SUPABASE_URL || "",
  process.env.SUPABASE_KEY || ""
);

const GEMINI_ENDPOINT =
  "https://googleapis.com";

const DEFAULT_SLOTS = {
  "General Physician": ["10:00 AM", "11:30 AM", "04:00 PM", "06:30 PM"],
  "Dentist": ["11:00 AM", "02:30 PM", "05:00 PM"],
  "Dermatologist": ["12:00 PM", "03:30 PM", "07:00 PM"],
  "Pediatrician": ["10:30 AM", "01:00 PM", "05:30 PM"],
  "Cardiologist": ["11:00 AM", "03:00 PM", "06:00 PM"]
};

const queueWaitTimes = {
  "General Physician": 10,
  "Dentist": 5,
  "Dermatologist": 10,
  "Pediatrician": 15,
  "Cardiologist": 15
};

let emergencyDelayActive = false;
let bookings = [
  {
    id: "MC-101",
    patientName: "Rahul Sharma",
    phone: "",
    specialty: "General Physician",
    timeSlot: "09:30 AM",
    symptoms: "S: Mild fever & cough (2 days) | O/P: Vitals check, hydration & rest advised",
    urgency: "Routine",
    status: "Confirmed"
  }
];
let emergencyAlerts = [];
const liveTranscripts = [];

// Load initial bookings from Supabase on startup
async function syncFromSupabase() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) return;
  try {
    const { data, error } = await supabase
      .from("appointments")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);

    if (!error && data && data.length > 0) {
      bookings = data.map((row) => ({
        id: row.id,
        patientName: row.patient_name,
        phone: row.patient_phone || "",
        specialty: row.specialty,
        timeSlot: row.slot_time,
        symptoms: row.soap_notes || "Routine Checkup",
        urgency: row.urgency || "Routine",
        status: row.status || "Confirmed"
      }));
    }
  } catch (err) {
    console.error("Supabase sync note:", err.message);
  }
}
syncFromSupabase();

// Save or Update Appointment & Patient Record in Supabase
async function saveToSupabase(booking) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) return;
  try {
    const phoneKey = booking.phone && booking.phone.trim() ? booking.phone.trim() : `WEB-${booking.id}`;
    await supabase.from("patients").upsert({
      phone: phoneKey,
      name: booking.patientName,
      medical_history: booking.symptoms
    });

    await supabase.from("appointments").upsert({
      id: booking.id,
      patient_phone: phoneKey,
      patient_name: booking.patientName,
      specialty: booking.specialty,
      slot_time: booking.timeSlot,
      soap_notes: booking.symptoms,
      urgency: booking.urgency || "Routine",
      status: booking.status
    });
  } catch (err) {
    console.error("Supabase save note:", err.message);
  }
}

// Fetch Returning Patient Memory by Caller Phone
async function getPatientMemory(callerPhone) {
  if (!callerPhone || !process.env.SUPABASE_URL) return "";
  try {
    const { data: patient } = await supabase
      .from("patients")
      .select("*, appointments(*)")
      .eq("phone", callerPhone)
      .single();

    if (patient) {
      const lastAppt = patient.appointments?.[0];
      return `\nRETURNING PATIENT DETECTED: Name is ${patient.name}. Previous Notes: ${lastAppt ? `${lastAppt.specialty} (${lastAppt.soap_notes})` : patient.medical_history || "None"}. Greet them warmly by name and ask if they are calling regarding their previous visit.`;
    }
  } catch (_) {}
  return "";
}

function escapeXml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getLiveAvailableSlots() {
  return Object.entries(DEFAULT_SLOTS)
    .map(([spec, slots]) => {
      const taken = bookings
        .filter((b) => b.specialty.toLowerCase() === spec.toLowerCase() && (b.status === "Confirmed" || b.status === "Rescheduled"))
        .map((b) => b.timeSlot.toLowerCase());
      const free = slots.filter((s) => !taken.includes(s.toLowerCase()));
      return `- ${spec} (Wait ~${queueWaitTimes[spec] || 10}m): ${free.length ? free.join(", ") : "FULLY BOOKED"}`;
    })
    .join("\n");
}

function getSlotStatusMap() {
  const map = {};
  for (const [spec, slots] of Object.entries(DEFAULT_SLOTS)) {
    const taken = bookings
      .filter((b) => b.specialty.toLowerCase() === spec.toLowerCase() && (b.status === "Confirmed" || b.status === "Rescheduled"))
      .map((b) => b.timeSlot.toLowerCase());
    map[spec] = slots.map((time) => ({ time, booked: taken.includes(time.toLowerCase()) }));
  }
  return map;
}

async function sendConfirmationSms(phone, message) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_NUMBER;
  if (!sid || !token || !from || !phone || !phone.startsWith("+")) return;

  try {
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const smsUrl = `https://twilio.com{sid}/Messages.json`;
    const body = new URLSearchParams({ To: phone, From: from, Body: message });
    await fetch(smsUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    });
  } catch (err) {
    console.error("SMS send note:", err.message);
  }
}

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

function buildSystemPrompt(patientMemory = "") {
  return `
You are Maya, an advanced, empathetic AI medical receptionist and triage assistant at MediCare Clinic.
Match the caller's language naturally (English, Hindi, or Hinglish).
Keep your spoken reply concise (1 to 3 short spoken sentences), warm, and clear.
Only offer slots currently listed as available below.
${patientMemory}

Live Clinic Specialties, Wait Times & Open Slots:
${getLiveAvailableSlots()}

Action Tags (append ONLY one tag on a new line at the very end when triggered):
1. EMERGENCY: If caller reports chest pain, severe shortness of breath, heavy bleeding, unconsciousness, or stroke signs:
[EMERGENCY: Caller | symptoms]
2. BOOKING: Once you have patient name, specialty, available time slot, and symptoms:
[BOOK: patientName | specialty | timeSlot | S: symptoms summary | O/P: brief triage prep]
3. RESCHEDULE: When rescheduling an appointment (like MC-101 or by name):
[RESCHEDULE: bookingId_or_name | newTimeSlot]
4. CANCEL: When cancelling an appointment, confirm in your reply and append:
[CANCEL: bookingId_or_name]
`;
}

async function generateAgentReply(history, callerPhone = "", patientMemory = "") {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const res = await fetch(GEMINI_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystemPrompt(patientMemory) }] },
      contents: history
    })
  });

  const data = await res.json();
  let rawReply =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "I'm sorry, could you please repeat that?";

  // Process Action Tags
  const emgMatch = rawReply.match(/\[EMERGENCY:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const bookMatch = rawReply.match(/\[BOOK:\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const reschedMatch = rawReply.match(/\[RESCHEDULE:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const cancelMatch = rawReply.match(/\[CANCEL:\s*([^\]]+)\]/i);

  if (emgMatch) {
    const time = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
    emergencyAlerts.unshift({ patientName: emgMatch[1].trim(), symptoms: emgMatch[2].trim(), time });
    if (!emergencyDelayActive) {
      emergencyDelayActive = true;
      for (const k of Object.keys(queueWaitTimes)) queueWaitTimes[k] += 15;
    }
  } else if (bookMatch) {
    const id = "MC-" + Math.floor(200 + Math.random() * 799);
    const newBooking = {
      id,
      patientName: bookMatch[1].trim(),
      phone: callerPhone,
      specialty: bookMatch[2].trim(),
      timeSlot: bookMatch[3].trim(),
      symptoms: bookMatch[4].trim(),
      urgency: /severe|high|pain|fever/i.test(bookMatch[4]) ? "Moderate" : "Routine",
      status: "Confirmed"
    };
    bookings.unshift(newBooking);
    await saveToSupabase(newBooking);
    await sendConfirmationSms(
      callerPhone,
      `MediCare AI: Token ${id} confirmed for ${newBooking.specialty} at ${newBooking.timeSlot}.`
    );
  } else if (reschedMatch) {
    const key = reschedMatch[1].trim().toLowerCase();
    const target = bookings.find((b) => b.id.toLowerCase() === key || b.patientName.toLowerCase().includes(key));
    if (target) {
      target.timeSlot = reschedMatch[2].trim();
      target.status = "Rescheduled";
      await saveToSupabase(target);
    }
  } else if (cancelMatch) {
    const key = cancelMatch[1].trim().toLowerCase();
    const target = bookings.find((b) => b.id.toLowerCase() === key || b.patientName.toLowerCase().includes(key));
    if (target) {
      target.status = "Cancelled";
      await saveToSupabase(target);
    }
  }

  const cleanReply = rawReply.replace(/\[(EMERGENCY|BOOK|RESCHEDULE|CANCEL):[^\]]+\]/gi, "").trim();
// API Endpoints for Dashboard
app.get("/api/state", (req, res) => {
  res.json({
    bookings,
    emergencyAlerts,
    emergencyDelayActive,
    queueWaitTimes,
    slotStatus: getSlotStatusMap(),
    liveTranscripts
  });
});

app.post("/api/chat", async (req, res) => {
  try {
    const { message, history = [] } = req.body;
    logTranscript("Web Caller", message);
    history.push({ role: "user", parts: [{ text: message }] });
    const reply = await generateAgentReply(history);
    res.json({ reply, history });
  } catch (err) {
    res.status(500).json({ reply: "Error connecting to Maya AI." });
  }
});

app.post("/api/resolve-emergency", (req, res) => {
  emergencyAlerts = [];
  if (emergencyDelayActive) {
    emergencyDelayActive = false;
    for (const k of Object.keys(queueWaitTimes)) queueWaitTimes[k] = Math.max(5, queueWaitTimes[k] - 15);
  }
  res.json({ ok: true });
});

app.post("/api/checkin/:id", async (req, res) => {
  const target = bookings.find((b) => b.id === req.params.id);
  if (target) {
    target.status = "Checked-In";
    await saveToSupabase(target);
  }
  res.json({ ok: true });
});

// Twilio TwiML Endpoint for ConversationRelay
app.all(["/twiml", "//twiml"], (req, res) => {
  const host = req.headers.host;
  const from = req.body?.From || "";
  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${host}/ws?from=${encodeURIComponent(from)}" voice="en-IN-NeerjaNeural" language="en-IN" welcomeGreeting="Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?" />
  </Connect>
</Response>`);
});

// Twilio Gather Fallback Endpoint (/trial)
const trialSessions = new Map();
app.all(["/trial", "//trial"], async (req, res) => {
  const callSid = req.body?.CallSid || "default";
  const callerPhone = req.body?.From || "";
  const userSpeech = req.body?.SpeechResult;

  if (!userSpeech) {
    trialSessions.set(callSid, []);
    const memory = await getPatientMemory(callerPhone);
    const greeting = memory
      ? "Welcome back to MediCare Clinic! I am Maya. How can I help you today?"
      : "Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?";
    logTranscript("Maya (AI)", greeting);

    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial">
    <Say>${escapeXml(greeting)}</Say>
  </Gather>
</Response>`);
  }

  try {
    logTranscript("Phone Caller", userSpeech);
    const history = trialSessions.get(callSid) || [];
    const memory = await getPatientMemory(callerPhone);
    history.push({ role: "user", parts: [{ text: userSpeech }] });
    const reply = await generateAgentReply(history, callerPhone, memory);
    trialSessions.set(callSid, history);

    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial">
    <Say>${escapeXml(reply)}</Say>
  </Gather>
</Response>`);
  } catch (err) {
    res.type("text/xml").send(`<Response><Say>Sorry, please try again.</Say></Response>`);
  }
});

// Smart Clinic Command Center Dashboard
app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>MediCare AI – Smart Clinic Command Center</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 0 auto; padding: 16px; background: #f1f5f9; color: #0f172a; }
    .card { background: white; padding: 20px; border-radius: 14px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); margin-bottom: 18px; }
    .badge { background: #dcfce7; color: #166534; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 700; display: inline-block; }
    h1 { margin: 10px 0 6px; font-size: 22px; }
    h2 { margin: 0 0 12px; font-size: 17px; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
    @media (max-width: 720px) { .grid-2 { grid-template-columns: 1fr; } }
    .btn { background: #0284c7; color: white; border: none; padding: 10px 15px; border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 14px; }
    .btn-mic { background: #16a34a; width: 100%; padding: 12px; font-size: 15px; }
    .btn-mic.listening { background: #dc2626; }
    .input-row { display: flex; gap: 8px; margin-top: 10px; }
    input, select { padding: 9px 11px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; width: 100%; }
    .queue-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
    .q-item { background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px; border-radius: 10px; }
    .q-time { font-size: 18px; font-weight: 800; color: #0f172a; margin-top: 4px; }
    .q-delay { color: #dc2626; }
    .alert-box { background: #fef2f2; border: 2px solid #ef4444; color: #991b1b; padding: 14px; border-radius: 10px; margin-bottom: 16px; }
    .delay-banner { background: #fffbeb; border: 1px solid #f59e0b; color: #92400e; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 560px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; }
    .status-confirmed { color: #166534; font-weight: 700; }
    .status-cancelled { color: #dc2626; font-weight: 700; }
    .msg { padding: 10px 12px; border-radius: 10px; margin-bottom: 8px; font-size: 13px; }
    .msg.caller { background: #eff6ff; border-left: 4px solid #3b82f6; }
    .msg.agent { background: #f8fafc; border-left: 4px solid #10b981; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">● Supabase Cloud DB &amp; Patient Memory Active</span>
    <h1>MediCare AI – Smart Clinic Command Center</h1>
    <p style="margin:0;color:#475569;font-size:14px;">Twilio ConversationRelay + Gemini AI + Persistent PostgreSQL Records &amp; QR OPD Slips</p>
  </div>

  <div id="emergencyContainer"></div>

  <div class="grid-2">
    <div class="card">
      <h2>🎙️ Live Voice / Text Triage Simulator</h2>
      <button id="micBtn" class="btn btn-mic" onclick="toggleMic()">🎤 Speak to Maya AI</button>
      <div class="input-row">
        <input id="chatInput" placeholder="Type symptoms or book slot..." onkeydown="if(event.key==='Enter')sendMsg()" />
        <button class="btn" onclick="sendMsg()">Send</button>
      </div>
      <div id="smsPreviewBox" style="margin-top:12px;font-size:12px;color:#0369a1;background:#f0f9ff;padding:8px 10px;border-radius:8px;"></div>
    </div>

    <div class="card">
      <h2>💬 Live Conversation Transcripts</h2>
      <div id="transcriptFeed" style="max-height:220px;overflow-y:auto;"></div>
    </div>
  </div>

  <div class="card">
    <h2>⏱️ Dynamic Doctor Wait Times &amp; Live Slots</h2>
    <div id="delayBanner"></div>
    <div id="queueGrid" class="queue-grid" style="margin-bottom:14px;"></div>
    <div id="slotsContainer" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;"></div>
  </div>

  <div class="card" style="overflow-x:auto;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap;">
      <h2 style="margin:0;">📋 Appointments &amp; AI SOAP Notes</h2>
      <select id="specialtyFilter" onchange="renderFilteredBookings()" style="width:auto;">
        <option value="ALL">All Specialties</option>
        <option value="General Physician">General Physician</option>
        <option value="Dentist">Dentist</option>
        <option value="Dermatologist">Dermatologist</option>
        <option value="Pediatrician">Pediatrician</option>
        <option value="Cardiologist">Cardiologist</option>
      </select>
    </div>
    <table>
      <thead>
        <tr><th>Token</th><th>Patient</th><th>Specialty</th><th>Slot</th><th>AI Triage &amp; SOAP</th><th>Status / Slip</th></tr>
      </thead>
      <tbody id="bookingsBody"></tbody>
    </table>
  </div>

  <script>
    let chatHistory = [];
    let recognition = null;

    function toggleMic() {
      const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRec) return alert("Speech recognition not supported in this browser.");
      const btn = document.getElementById("micBtn");
      if (recognition) {
        recognition.stop();
        recognition = null;
        btn.classList.remove("listening");
        btn.innerText = "🎤 Speak to Maya AI";
        return;
      }
      recognition = new SpeechRec();
      recognition.lang = "en-IN";
      btn.classList.add("listening");
      btn.innerText = "🛑 Listening... Tap to Stop";
      recognition.onresult = (e) => {
        document.getElementById("chatInput").value = e.results[0][0].transcript;
        sendMsg();
      };
      recognition.onend = () => {
        btn.classList.remove("listening");
        btn.innerText = "🎤 Speak to Maya AI";
        recognition = null;
      };
      recognition.start();
    }

    async function sendMsg() {
      const inp = document.getElementById("chatInput");
      const text = inp.value.trim();
      if (!text) return;
      inp.value = "";
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, history: chatHistory })
      });
      const data = await res.json();
      chatHistory = data.history || [];
      if ("speechSynthesis" in window) {
        const u = new SpeechSynthesisUtterance(data.reply);
        u.lang = "en-IN";
        window.speechSynthesis.speak(u);
      }
      refreshState();
    }

    async function refreshState() {
      try {
        const res = await fetch("/api/state");
        const s = await res.json();

