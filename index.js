import { createServer } from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import { GoogleGenAI, Type } from "@google/genai";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Clinic Slots & Live In-Memory Database
const clinicSlots = {
  "General Physician": ["10:00 AM", "11:30 AM", "04:00 PM", "06:30 PM"],
  "Dentist": ["11:00 AM", "02:30 PM", "05:00 PM"],
  "Dermatologist": ["12:00 PM", "03:30 PM", "07:00 PM"],
  "Pediatrician": ["10:30 AM", "01:00 PM", "05:30 PM"],
  "Cardiologist": ["11:00 AM", "03:00 PM", "06:00 PM"]
};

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

// Optional SMS Confirmation via Twilio REST API (auto-activates when Twilio credentials are added)
async function sendConfirmationSms(toNumber, message) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const fromNumber = process.env.TWILIO_PHONE_NUMBER;
  if (!sid || !token || !fromNumber || !toNumber || !toNumber.startsWith("+")) return false;

  try {
    const params = new URLSearchParams({ To: toNumber, From: fromNumber, Body: message });
    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: params.toString()
    });
    return res.ok;
  } catch (err) {
    console.error("SMS Error:", err);
    return false;
  }
}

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
              description: "Doctor specialty: General Physician, Dentist, Dermatologist, Pediatrician, or Cardiologist"
            }
          },
          required: ["specialty"]
        }
      },
      {
        name: "bookAppointment",
        description: "Book a doctor appointment with patient name, specialty, time slot, and clinical brief of symptoms.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            patientName: { type: Type.STRING, description: "Patient's full name" },
            specialty: { type: Type.STRING, description: "Doctor specialty" },
            timeSlot: { type: Type.STRING, description: "Preferred time slot, e.g., 05:00 PM" },
            symptoms: { type: Type.STRING, description: "Short clinical summary of patient's symptoms or visit reason" }
          },
          required: ["patientName", "specialty", "timeSlot", "symptoms"]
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
      },
      {
        name: "modifyAppointment",
        description: "Reschedule or cancel an existing appointment by confirmation ID or patient name.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: { type: Type.STRING, description: "Patient name or confirmation ID like MC-101" },
            action: { type: Type.STRING, description: "Either 'reschedule' or 'cancel'" },
            newTimeSlot: { type: Type.STRING, description: "New time slot if rescheduling, e.g., 06:30 PM" }
          },
          required: ["query", "action"]
        }
      },
      {
        name: "triggerEmergencyTriage",
        description: "Trigger an immediate CRITICAL red alert on the clinic dashboard when a caller reports life-threatening symptoms like chest pain, difficulty breathing, severe bleeding, stroke signs, or unconsciousness.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            patientName: { type: Type.STRING, description: "Caller's name if known, otherwise 'Unknown Caller'" },
            symptoms: { type: Type.STRING, description: "Critical symptoms reported by the caller" }
          },
          required: ["symptoms"]
        }
      }
    ]
  }
];

async function executeTool(name, args, callerPhone) {
  if (name === "checkAvailability") {
    const key =
      Object.keys(clinicSlots).find((k) =>
        k.toLowerCase().includes((args.specialty || "").toLowerCase())
      ) || "General Physician";
    return { specialty: key, availableSlots: clinicSlots[key] || [] };
  }

  if (name === "bookAppointment") {
    const id = "MC-" + Math.floor(102 + Math.random() * 890);
    const record = {
      id,
      patientName: args.patientName,
      specialty: args.specialty,
      timeSlot: args.timeSlot,
      symptoms: args.symptoms || "Routine consultation",
      status: "Confirmed"
    };
    bookings.unshift(record);

    const smsSent = await sendConfirmationSms(
      callerPhone,
      `MediCare AI Confirmed: ID ${id} for ${record.patientName} with ${record.specialty} at ${record.timeSlot}.`
    );

    return { status: "confirmed", booking: record, smsSent };
  }

  if (name === "lookupAppointment") {
    const q = (args.query || "").toLowerCase();
    const found = bookings.filter(
      (b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q)
    );
    return found.length ? { found } : { message: "No booking found with that name or ID." };
  }

  if (name === "modifyAppointment") {
    const q = (args.query || "").toLowerCase();
    const booking = bookings.find(
      (b) => b.id.toLowerCase().includes(q) || b.patientName.toLowerCase().includes(q)
    );
    if (!booking) return { error: "No matching booking found to modify." };

    if ((args.action || "").toLowerCase() === "cancel") {
      booking.status = "Cancelled";
      return { status: "cancelled", booking };
    } else {
      booking.timeSlot = args.newTimeSlot || booking.timeSlot;
      booking.status = "Rescheduled";
      return { status: "rescheduled", booking };
    }
  }

  if (name === "triggerEmergencyTriage") {
    const alert = {
      id: "EMG-" + Math.floor(10 + Math.random() * 89),
      patientName: args.patientName || "Urgent Caller",
      symptoms: args.symptoms,
      time: new Date().toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Kolkata"
      })
    };
    emergencyAlerts.unshift(alert);
    return { alertTriggered: true, alert };
  }

  return { error: "Unknown tool" };
}

const SYSTEM_PROMPT = `
You are Maya, an intelligent, empathetic AI medical receptionist at MediCare Multi-Specialty Clinic.
You are speaking on a live phone call. Keep every response concise (1 to 3 short sentences), warm, natural, and completely free of markdown symbols (*, #, bullets).
Match the caller's language naturally (English, Hindi, or Hinglish).

CRITICAL EMERGENCY TRIAGE RULE:
If the caller mentions chest pain, severe shortness of breath, heavy bleeding, stroke symptoms, or unconsciousness, IMMEDIATELY call 'triggerEmergencyTriage', urge them to contact emergency services or visit the nearest ER right away, and inform them the clinic's on-call doctor has been alerted.

APPOINTMENT & CLINICAL BRIEF WORKFLOW:
- Specialties: General Physician, Dentist, Dermatologist, Pediatrician, Cardiologist.
- Always ask what symptoms or reason they are visiting for so you can prepare a brief note for the doctor, along with their full name.
- Use 'checkAvailability' before confirming a slot, 'bookAppointment' to finalize (and read out the Confirmation ID clearly), 'lookupAppointment' to check bookings, and 'modifyAppointment' to reschedule or cancel.
`;

async function generateAgentReply(history, callerPhone = "") {
  let response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: history,
    config: { systemInstruction: SYSTEM_PROMPT, tools, thinkingConfig: { thinkingBudget: 0 }, thinkingConfig: { thinkingBudget: 0 } }
  });

  while (response.functionCalls && response.functionCalls.length > 0) {
    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) history.push(modelContent);

    const responseParts = [];
    for (const call of response.functionCalls) {
      const result = await executeTool(call.name, call.args || {}, callerPhone);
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
      config: { systemInstruction: SYSTEM_PROMPT, tools, thinkingConfig: { thinkingBudget: 0 }, thinkingConfig: { thinkingBudget: 0 } }
    });
  }

  const replyText = response.text || "Could you please repeat that?";
  history.push({ role: "model", parts: [{ text: replyText }] });
  logTranscript("Maya (AI)", replyText);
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

// 1. Hackathon Primary Route: Twilio ConversationRelay (WebSocket)
app.all(["/twiml", "//twiml"], (req, res) => {
  const host = req.headers.host;
  const greeting =
    "Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?";
  logTranscript("Maya (AI)", greeting);

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${host}/ws" welcomeGreeting="${escapeXml(greeting)}" />
  </Connect>
</Response>`;
  res.type("text/xml").send(twiml);
});

// 2. Free Trial Backup Route (<Gather> + <Say>)
const trialSessions = new Map();
app.all(["/trial", "//trial"], async (req, res) => {
  const callSid = req.body?.CallSid || "default";
  const callerPhone = req.body?.To || req.body?.From || "";
  const userSpeech = req.body?.SpeechResult;

  if (!userSpeech) {
    trialSessions.set(callSid, []);
    const greeting =
      "Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?";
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
    const reply = await generateAgentReply(history, callerPhone);
    trialSessions.set(callSid, history);

    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial" method="POST">
    <Say>${escapeXml(reply)}</Say>
  </Gather>
</Response>`);
  } catch (err) {
    console.error("Trial Route Error:", err);
    res
      .type("text/xml")
      .send(`<Response><Say>Sorry, I encountered a brief issue. Please try again.</Say></Response>`);
  }
});

// 3. Live Clinical Command Center Dashboard (Auto-refreshes every 5s)
app.get("/", (req, res) => {
  const alertHtml = emergencyAlerts.length
    ? `<div class="alert-box">
        <strong>🚨 CRITICAL EMERGENCY TRIAGE ALERT (${emergencyAlerts.length})</strong>
        ${emergencyAlerts
          .map(
            (a) =>
              `<div class="alert-item">[${a.time}] <strong>${a.id} — ${a.patientName}:</strong> ${a.symptoms}</div>`
          )
          .join("")}
      </div>`
    : "";

  const rows = bookings
    .map((b) => {
      const badgeClass =
        b.status === "Cancelled"
          ? "status-cancel"
          : b.status === "Rescheduled"
          ? "status-resched"
          : "status-ok";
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

// 4. WebSocket Server for Twilio ConversationRelay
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
  server.listen(PORT, () => console.log(`MediCare AI Command Center running on port ${PORT}`));
}

export default server;
