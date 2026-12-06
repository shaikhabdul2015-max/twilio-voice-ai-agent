import { createServer } from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const bookings = [
  {
    id: "MC-101",
    patientName: "Rahul Sharma",
    specialty: "General Physician",
    timeSlot: "09:30 AM",
    symptoms: "Mild fever and seasonal cough for 2 days",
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
  if (liveTranscripts.length > 14) liveTranscripts.pop();
}

const SYSTEM_PROMPT = `
You are Maya, a warm, empathetic AI medical receptionist at MediCare Multi-Specialty Clinic on a live phone call.
Match the caller's language naturally (English, Hindi, or Hinglish).
Keep your spoken reply concise (1 to 3 short sentences), natural, and completely free of markdown symbols (*, #, bullets).

Clinic Specialties & Available Slots:
- General Physician: 10:00 AM, 11:30 AM, 04:00 PM, 06:30 PM
- Dentist: 11:00 AM, 02:30 PM, 05:00 PM
- Dermatologist: 12:00 PM, 03:30 PM, 07:00 PM
- Pediatrician: 10:30 AM, 01:00 PM, 05:30 PM
- Cardiologist: 11:00 AM, 03:00 PM, 06:00 PM

Action Tags (append ONLY ONE tag on a new line at the very end when triggered):
1. EMERGENCY: If caller reports chest pain, severe shortness of breath, heavy bleeding, stroke signs, or unconsciousness, urge immediate emergency care, say the on-call doctor is alerted, and append:
[EMERGENCY: Caller | symptoms]
2. BOOKING: Once you have patient name, specialty, time slot, and symptoms/visit reason, confirm the booking in your reply and append:
[BOOK: patientName | specialty | timeSlot | symptoms]
3. RESCHEDULE: When rescheduling an appointment (like MC-101 or by patient name), confirm in your reply and append:
[RESCHEDULE: bookingId_or_name | newTimeSlot]
4. CANCEL: When cancelling an appointment, confirm in your reply and append:
[CANCEL: bookingId_or_name]
`;

async function generateAgentReply(history) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const res = await fetch(["https:/", "generativelanguage." + "googleapis.com", "v1beta", "models", "gemini-2.5-flash:generateContent"].join("/"),"googleapis.com","v1beta","models","gemini-2.5-flash:generateContent"].join("/"),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: history,
        generationConfig: {
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    }
  );

  const data = await res.json();
  if (!res.ok) {
    throw new Error(JSON.stringify(data.error || data));
  }

  let rawText = (data.candidates?.[0]?.content?.parts?.[0]?.text || "Could you please repeat that?").trim();
  let spokenReply = rawText;

  const emgMatch = rawText.match(/\[EMERGENCY:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const bookMatch = rawText.match(/\[BOOK:\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const reschedMatch = rawText.match(/\[RESCHEDULE:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const cancelMatch = rawText.match(/\[CANCEL:\s*([^\]]+)\]/i);

  spokenReply = rawText.replace(/\[(EMERGENCY|BOOK|RESCHEDULE|CANCEL):[^\]]+\]/gi, "").trim();

  if (emgMatch) {
    emergencyAlerts.unshift({
      id: "EMG-" + Math.floor(10 + Math.random() * 89),
      patientName: emgMatch[1].trim() || "Urgent Caller",
      symptoms: emgMatch[2].trim(),
      time: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })
    });
  } else if (bookMatch) {
    const id = "MC-" + Math.floor(102 + Math.random() * 890);
    bookings.unshift({
      id,
      patientName: bookMatch[1].trim(),
      specialty: bookMatch[2].trim(),
      timeSlot: bookMatch[3].trim(),
      symptoms: bookMatch[4].trim(),
      status: "Confirmed"
    });
    spokenReply = `${spokenReply} Your confirmation ID is ${id}.`;
  } else if (reschedMatch) {
    const q = reschedMatch[1].trim().toLowerCase();
    const existing = bookings.find((b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q)) || bookings[0];
    if (existing) {
      existing.timeSlot = reschedMatch[2].trim();
      existing.status = "Rescheduled";
    }
  } else if (cancelMatch) {
    const q = cancelMatch[1].trim().toLowerCase();
    const existing = bookings.find((b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q)) || bookings[0];
    if (existing) existing.status = "Cancelled";
  }

  history.push({ role: "model", parts: [{ text: spokenReply }] });
  logTranscript("Maya (AI)", spokenReply);
  return spokenReply;
}

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

app.all(["/twiml", "//twiml"], (req, res) => {
  const host = req.headers.host;
  const greeting = "Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?";
  logTranscript("Maya (AI)", greeting);

  res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${host}/ws" welcomeGreeting="${escapeXml(greeting)}" />
  </Connect>
</Response>`);
});

const trialSessions = new Map();
app.all(["/trial", "//trial"], async (req, res) => {
  const callSid = req.body?.CallSid || "default";
  const userSpeech = req.body?.SpeechResult;

  if (!userSpeech) {
    trialSessions.set(callSid, []);
    const greeting = "Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?";
    logTranscript("Maya (AI)", greeting);

    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial" method="POST">
    <Say>${escapeXml(greeting)}</Say>
  </Gather>
</Response>`);
  }

  try {
    logTranscript("Caller", userSpeech);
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
    console.error("Trial Error:", err);
    logTranscript("System Error", err?.message || "Unknown API error");
    res.type("text/xml").send(`<Response><Say>Sorry, please try again.</Say></Response>`);
  }
});

app.get("/", (req, res) => {
  const alertHtml = emergencyAlerts.length
    ? `<div class="alert-box">
        <strong>🚨 CRITICAL EMERGENCY TRIAGE ALERT (${emergencyAlerts.length})</strong>
        ${emergencyAlerts.map((a) => `<div class="alert-item">[${a.time}] <strong>${a.id} — ${a.patientName}:</strong> ${a.symptoms}</div>`).join("")}
      </div>`
    : "";

  const rows = bookings
    .map((b) => {
      const badgeClass = b.status === "Cancelled" ? "status-cancel" : b.status === "Rescheduled" ? "status-resched" : "status-ok";
      return `<tr>
        <td><strong>${b.id}</strong></td>
        <td>${b.patientName}</td>
        <td>${b.specialty}</td>
        <td>${b.timeSlot}</td>
        <td><em>${b.symptoms}</em></td>
        <td><span class="pill ${badgeClass}">${b.status}</span></td>
      </tr>`;
    })
    .join("");

  const transcriptHtml = liveTranscripts.length
    ? liveTranscripts
        .map(
          (t) =>
            `<div class="msg ${t.role.includes("Caller") ? "caller" : "ai"}">
              <span class="meta">${t.role} • ${t.time}</span>
              <div>${t.text}</div>
            </div>`
        )
        .join("")
    : `<p class="empty">No active call transcript yet. Place a call to see live dialogue here.</p>`;

  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>MediCare AI — Smart Clinic Command Center</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="5" />
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 900px; margin: 28px auto; padding: 0 16px; background: #f1f5f9; color: #0f172a; }
    .card { background: white; padding: 22px; border-radius: 14px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); margin-bottom: 20px; }
    .badge { background: #dcfce7; color: #166534; padding: 5px 12px; border-radius: 999px; font-size: 13px; font-weight: 700; }
    h1 { margin: 12px 0 6px; font-size: 24px; }
    h2 { margin: 0 0 14px; font-size: 18px; }
    .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 16px; }
    .stat { background: #f8fafc; padding: 14px; border-radius: 10px; border: 1px solid #e2e8f0; }
    .stat-val { font-size: 22px; font-weight: 800; color: #0284c7; }
    .alert-box { background: #fef2f2; border: 2px solid #ef4444; color: #991b1b; padding: 16px; border-radius: 12px; margin-bottom: 20px; }
    .alert-item { margin-top: 8px; font-size: 15px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    th { color: #475569; font-weight: 600; }
    .pill { padding: 3px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .status-ok { background: #dcfce7; color: #166534; }
    .status-resched { background: #fef9c3; color: #854d0e; }
    .status-cancel { background: #fee2e2; color: #991b1b; }
    .msg { padding: 10px 12px; border-radius: 10px; margin-bottom: 8px; font-size: 14px; }
    .msg.caller { background: #eff6ff; border-left: 4px solid #3b82f6; }
    .msg.ai { background: #f8fafc; border-left: 4px solid #10b981; }
    .meta { font-size: 11px; font-weight: 700; color: #64748b; display: block; margin-bottom: 3px; }
    .empty { color: #64748b; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">● Live Voice Agent &amp; Triage Active</span>
    <h1>MediCare AI — Smart Clinic Voice Command Center</h1>
    <p>Powered by <strong>Twilio ConversationRelay</strong> &amp; <strong>Google Gemini 2.5 Flash</strong> (Emergency Triage, Clinical Briefs &amp; Live Transcript).</p>
    <div class="stats">
      <div class="stat"><div class="stat-val">${bookings.length}</div><div>Total Appointments</div></div>
      <div class="stat"><div class="stat-val" style="color:${emergencyAlerts.length ? "#dc2626" : "#16a34a"}">${emergencyAlerts.length}</div><div>Emergency Alerts</div></div>
      <div class="stat"><div class="stat-val">5</div><div>Clinic Specialties</div></div>
    </div>
  </div>

  ${alertHtml}

  <div class="card">
    <h2>Scheduled Appointments &amp; Doctor Clinical Briefs</h2>
    <div style="overflow-x:auto;">
      <table>
        <thead><tr><th>ID</th><th>Patient</th><th>Specialty</th><th>Time</th><th>Doctor Clinical Brief</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <h2>Live Call Transcript (Auto-Updates Every 5s)</h2>
    ${transcriptHtml}
  </div>
</body>
</html>`);
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  const history = [];
  ws.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "prompt" && msg.last) {
        logTranscript("Caller", msg.voicePrompt);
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
  server.listen(PORT, () => console.log(`MediCare AI running on port ${PORT}`));
}

export default server;
