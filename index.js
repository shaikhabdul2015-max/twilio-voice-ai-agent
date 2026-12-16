import { createServer } from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import { createClient } from "@supabase/supabase-js";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static("public"));

const supabase = createClient(
  process.env.SUPABASE_URL || "",
  process.env.SUPABASE_KEY || ""
);

const GEMINI_ENDPOINT = [
  "https:",
  "",
  "generativelanguage" + ".googleapis" + ".com",
  "v1beta",
  "models",
  "gemini-3.5-flash-lite:generateContent"
].join("/");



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
    symptoms: "S: Mild fever & cough | O/P: Vitals check & hydration advised",
    urgency: "Routine",
    status: "Confirmed"
  }
];
let emergencyAlerts = [];
const liveTranscripts = [];

async function syncFromSupabase() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) return;
  try {
    const { data, error } = await supabase
      .from("appointments")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);

    if (!error && data && data.length > 0) {
      bookings = data.map((r) => ({
        id: r.id,
        patientName: r.patient_name,
        phone: r.patient_phone || "",
        specialty: r.specialty,
        timeSlot: r.slot_time,
        symptoms: r.soap_notes || "Routine Checkup",
        urgency: r.urgency || "Routine",
        status: r.status || "Confirmed"
      }));
    }
  } catch (e) {
    console.error("Sync note:", e.message);
  }
}
syncFromSupabase();

async function saveToSupabase(b) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) return;
  try {
    const phoneKey = b.phone && b.phone.trim() ? b.phone.trim() : "WEB-" + b.id;
    await supabase.from("patients").upsert({
      phone: phoneKey,
      name: b.patientName,
      medical_history: b.symptoms
    });
    await supabase.from("appointments").upsert({
      id: b.id,
      patient_phone: phoneKey,
      patient_name: b.patientName,
      specialty: b.specialty,
      slot_time: b.timeSlot,
      soap_notes: b.symptoms,
      urgency: b.urgency || "Routine",
      status: b.status
    });
  } catch (e) {
    console.error("Save note:", e.message);
  }
}

async function getPatientMemory(callerPhone) {
  if (!callerPhone || !process.env.SUPABASE_URL) return "";
  try {
    const { data: patient } = await supabase
      .from("patients")
      .select("*, appointments(*)")
      .eq("phone", callerPhone)
      .single();

    if (patient) {
      const last = patient.appointments?.[0];
      return "\nRETURNING PATIENT: Name is " + patient.name + ". Last visit: " + (last ? last.specialty + " (" + last.soap_notes + ")" : patient.medical_history || "None") + ". Greet them warmly by name.";
    }
  } catch (_) {}
  return "";
}

function escapeXml(str) {
  return String(str || "")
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
      return "- " + spec + " (Wait ~" + (queueWaitTimes[spec] || 10) + "m): " + (free.length ? free.join(", ") : "FULLY BOOKED");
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
    const auth = Buffer.from(sid + ":" + token).toString("base64");
    const smsUrl = "https://twilio.com" + sid + "/Messages.json";
    const body = new URLSearchParams({ To: phone, From: from, Body: message });
    await fetch(smsUrl, {
      method: "POST",
      headers: { Authorization: "Basic " + auth, "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
  } catch (e) {}
}

function logTranscript(role, text) {
  if (!text) return;
  const time = new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "Asia/Kolkata" });
  liveTranscripts.unshift({ role, text, time });
  if (liveTranscripts.length > 16) liveTranscripts.pop();
}

function buildSystemPrompt(patientMemory) {
  return "You are Maya, an empathetic AI medical receptionist at MediCare Clinic. Match caller language (English, Hindi, Hinglish). Keep reply to 1-3 short spoken sentences. Only offer available slots.\n" +
    patientMemory +
    "\nLive Slots:\n" + getLiveAvailableSlots() +
    "\nAction Tags (append ONLY one tag on a new line at end when triggered):\n" +
    "1. [EMERGENCY: Caller | symptoms]\n" +
    "2. [BOOK: patientName | specialty | timeSlot | S: symptoms | O/P: triage prep]\n" +
    "3. [RESCHEDULE: bookingId_or_name | newTimeSlot]\n" +
    "4. [CANCEL: bookingId_or_name]";
}

async function generateAgentReply(history, callerPhone, patientMemory) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  const res = await fetch(GEMINI_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystemPrompt(patientMemory || "") }] },
      contents: history
    })
  });

  const data = await res.json();
  const rawReply = data?.candidates?.[0]?.content?.parts?.[0]?.text || "I am sorry, please repeat that.";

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
      phone: callerPhone || "",
      specialty: bookMatch[2].trim(),
      timeSlot: bookMatch[3].trim(),
      symptoms: bookMatch[4].trim(),
      urgency: /severe|high|pain|fever/i.test(bookMatch[4]) ? "Moderate" : "Routine",
      status: "Confirmed"
    };
    bookings.unshift(newBooking);
    await saveToSupabase(newBooking);
    await sendConfirmationSms(callerPhone, "MediCare AI: Token " + id + " confirmed for " + newBooking.specialty + " at " + newBooking.timeSlot);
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
  history.push({ role: "model", parts: [{ text: cleanReply }] });
  logTranscript("Maya (AI)", cleanReply);
  return cleanReply;
}
app.get("/api/state", async (req, res) => {
  await syncFromSupabase();
  res.json({
    bookings,
    emergencyAlerts,
    emergencyDelayActive,
    queueWaitTimes,
    slotStatus: getSlotStatusMap(),
    liveTranscripts
  });


app.post("/api/chat", async (req, res) => {
  try {
    const { message, history = [] } = req.body;
    logTranscript("Web Caller", message);
    history.push({ role: "user", parts: [{ text: message }] });
    const reply = await generateAgentReply(history, "", "");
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
  const id = req.params.id;
  const target = bookings.find((b) => b.id === id);
  if (target) {
    target.status = "Checked-In";
    await saveToSupabase(target);
  }
  if (process.env.SUPABASE_URL && process.env.SUPABASE_KEY) {
    await supabase.from("appointments").update({ status: "Checked-In" }).eq("id", id);
  }
  res.json({ ok: true });
});


app.all(["/twiml", "//twiml"], (req, res) => {
  const host = req.headers.host;
  const from = req.body?.From || "";
  res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Connect><ConversationRelay url="wss://' + host + '/ws?from=' + encodeURIComponent(from) + '" voice="en-IN-NeerjaNeural" language="en-IN" welcomeGreeting="Hello! Welcome to MediCare Clinic. I am Maya, your AI receptionist. How can I help you today?" /></Connect></Response>');
});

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
    return res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial"><Say>' + escapeXml(greeting) + '</Say></Gather></Response>');
  }

  try {
    logTranscript("Phone Caller", userSpeech);
    const history = trialSessions.get(callSid) || [];
    const memory = await getPatientMemory(callerPhone);
    history.push({ role: "user", parts: [{ text: userSpeech }] });
    const reply = await generateAgentReply(history, callerPhone, memory);
    trialSessions.set(callSid, history);
    res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="en-IN" speechTimeout="auto" action="/trial"><Say>' + escapeXml(reply) + '</Say></Gather></Response>');
  } catch (err) {
    res.type("text/xml").send("<Response><Say>Sorry, please try again.</Say></Response>");
  }
});

app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>MediCare AI – Smart Clinic Command Center</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body{font-family:system-ui,sans-serif;max-width:960px;margin:0 auto;padding:16px;background:#f1f5f9;color:#0f172a}
    .card{background:#fff;padding:20px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,.06);margin-bottom:18px}
    .badge{background:#dcfce7;color:#166534;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;display:inline-block}
    h1{margin:10px 0 6px;font-size:22px} h2{margin:0 0 12px;font-size:17px}
    .grid-2{display:grid;grid-template-columns:1fr 1fr;gap:18px} @media(max-width:720px){.grid-2{grid-template-columns:1fr}}
    .btn{background:#0284c7;color:#fff;border:none;padding:10px 15px;border-radius:8px;font-weight:700;cursor:pointer;font-size:14px}
    .btn-mic{background:#16a34a;width:100%;padding:12px;font-size:15px} .btn-mic.listening{background:#dc2626}
    .input-row{display:flex;gap:8px;margin-top:10px} input,select{padding:9px 11px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;width:100%}
    .queue-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
    .q-item{background:#f8fafc;border:1px solid #e2e8f0;padding:12px;border-radius:10px} .q-time{font-size:18px;font-weight:800;margin-top:4px} .q-delay{color:#dc2626}
    .alert-box{background:#fef2f2;border:2px solid #ef4444;color:#991b1b;padding:14px;border-radius:10px;margin-bottom:16px}
    .delay-banner{background:#fffbeb;border:1px solid #f59e0b;color:#92400e;padding:10px 12px;border-radius:8px;font-size:13px;margin-bottom:12px}
    table{width:100%;border-collapse:collapse;font-size:13px;min-width:560px} th,td{text-align:left;padding:10px 8px;border-bottom:1px solid #e2e8f0}
    .status-confirmed{color:#166534;font-weight:700} .status-cancelled{color:#dc2626;font-weight:700}
    .msg{padding:10px 12px;border-radius:10px;margin-bottom:8px;font-size:13px} .msg.caller{background:#eff6ff;border-left:4px solid #3b82f6} .msg.agent{background:#f8fafc;border-left:4px solid #10b981}
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">● Supabase Cloud DB &amp; Patient Memory Active</span>
    <h1>MediCare AI – Smart Clinic Command Center</h1>
    <p style="margin:0;color:#475569;font-size:14px">Twilio ConversationRelay + Gemini AI + PostgreSQL Records &amp; QR OPD Slips</p>
  </div>
  <div id="emergencyContainer"></div>
  <div class="grid-2">
    <div class="card">
      <h2>🎙️ Live Voice / Text Triage</h2>
      <button id="micBtn" class="btn btn-mic" onclick="toggleMic()">🎤 Speak to Maya AI</button>
      <div class="input-row">
        <input id="chatInput" placeholder="Type symptoms or book slot..." onkeydown="if(event.key==='Enter')sendMsg()">
        <button class="btn" onclick="sendMsg()">Send</button>
      </div>
      <div id="smsPreviewBox" style="margin-top:12px;font-size:12px;color:#0369a1;background:#f0f9ff;padding:8px 10px;border-radius:8px"></div>
    </div>
    <div class="card">
      <h2>💬 Live Conversation Transcripts</h2>
      <div id="transcriptFeed" style="max-height:220px;overflow-y:auto"></div>
    </div>
  </div>
  <div class="card">
    <h2>⏱️ Dynamic Doctor Wait Times &amp; Live Slots</h2>
    <div id="delayBanner"></div>
    <div id="queueGrid" class="queue-grid" style="margin-bottom:14px"></div>
    <div id="slotsContainer" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px"></div>
  </div>
  <div class="card" style="overflow-x:auto">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap">
      <h2 style="margin:0">📋 Appointments &amp; AI SOAP Notes</h2>
      <select id="specialtyFilter" onchange="renderFilteredBookings()" style="width:auto">
        <option value="ALL">All Specialties</option>
        <option value="General Physician">General Physician</option>
        <option value="Dentist">Dentist</option>
        <option value="Dermatologist">Dermatologist</option>
        <option value="Pediatrician">Pediatrician</option>
        <option value="Cardiologist">Cardiologist</option>
      </select>
    </div>
    <table>
      <thead><tr><th>Token</th><th>Patient</th><th>Specialty</th><th>Slot</th><th>AI Triage &amp; SOAP</th><th>Status / Slip</th></tr></thead>
      <tbody id="bookingsBody"></tbody>
    </table>
  </div>
  <script>
    let chatHistory = [], recognition = null;
    function toggleMic() {
      const S = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!S) return alert("Speech not supported");
      const b = document.getElementById("micBtn");
      if (recognition) { recognition.stop(); recognition = null; b.classList.remove("listening"); b.innerText = "🎤 Speak to Maya AI"; return; }
      recognition = new S(); recognition.lang = "en-IN"; b.classList.add("listening"); b.innerText = "🛑 Listening...";
      recognition.onresult = e => { document.getElementById("chatInput").value = e.results[0][0].transcript; sendMsg(); };
      recognition.onend = () => { b.classList.remove("listening"); b.innerText = "🎤 Speak to Maya AI"; recognition = null; };
      recognition.start();
    }
    async function sendMsg() {
      const i = document.getElementById("chatInput"), t = i.value.trim();
      if (!t) return;
      i.value = "";
      const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: t, history: chatHistory }) });
      const d = await r.json();
      chatHistory = d.history || [];
      if ("speechSynthesis" in window) { const u = new SpeechSynthesisUtterance(d.reply); u.lang = "en-IN"; window.speechSynthesis.speak(u); }
      refreshState();
    }
    async function resolveEmergency() { await fetch("/api/resolve-emergency", { method: "POST" }); refreshState(); }
    async function checkInPatient(id) { await fetch("/api/checkin/" + id, { method: "POST" }); refreshState(); }
    function renderFilteredBookings() {
      const all = window.latestBookings || [], c = document.getElementById("specialtyFilter")?.value || "ALL";
      const list = c === "ALL" ? all : all.filter(b => b.specialty === c);
      document.getElementById("bookingsBody").innerHTML = list.map(b => {
        const cls = b.status === "Cancelled" ? "status-cancelled" : "status-confirmed", urg = b.urgency || "Routine", col = urg === "Moderate" ? "#d97706" : "#059669";
                return '<tr><td><strong>' + b.id + '</strong></td><td>' + b.patientName + '</td><td>' + b.specialty + '</td><td>' + b.timeSlot +
          '</td><td><span style="background:' + col + '22;color:' + col + ';padding:2px 7px;border-radius:999px;font-size:11px;font-weight:700">' + urg + '</span><div style="margin-top:4px"><em>' + (b.symptoms || "Routine Checkup") + '</em></div></td><td class="' + cls + '">' + b.status +
          '<div style="margin-top:5px;display:flex;gap:4px"><button type="button" onclick="openSlip(\'' + b.id + '\')" style="background:#0f172a;color:#fff;border:none;padding:4px 8px;border-radius:5px;font-size:11px;cursor:pointer">QR Slip</button>' +
          (b.status !== "Checked-In" ? '<button type="button" onclick="checkInPatient(\'' + b.id + '\')" style="background:#0284c7;color:#fff;border:none;padding:4px 8px;border-radius:5px;font-size:11px;cursor:pointer">Check-In</button>' : '') + '</div></td></tr>';

    function openSlip(id) {
      const b = (window.latestBookings || []).find(x => x.id === id);
      if (!b) return;
      const qr = "https://api.qrserver" + ".com/v1/create-qr-code/?size=110x110&data=" + encodeURIComponent("MEDICARE:" + b.id + "|" + b.patientName);
      const w = window.open("", "_blank", "width=480,height=640");
      w.document.write('<div style="font-family:sans-serif;padding:24px;border:2px solid #0f172a;border-radius:12px;max-width:420px;margin:16px auto"><div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #cbd5e1;padding-bottom:12px"><div><h2 style="margin:0">MediCare AI Clinic</h2><p style="color:#64748b;margin:4px 0 0;font-size:13px">Digital OPD &amp; Rx Sheet</p></div><img src="' + qr + '" style="width:76px;height:76px"></div><div style="margin:14px 0;font-size:14px;line-height:1.6"><strong>Token:</strong> ' + b.id + ' | <strong>Status:</strong> ' + b.status + '<br><strong>Patient:</strong> ' + b.patientName + '<br><strong>Dept:</strong> ' + b.specialty + ' (' + b.timeSlot + ')<br><strong>SOAP:</strong> ' + b.symptoms + '</div><div style="border-top:1px dashed #94a3b8;padding-top:12px;min-height:150px"><strong>Rx (Doctor Prescription):</strong></div><button onclick="window.print()" style="margin-top:12px;width:100%;padding:10px;background:#0f172a;color:#fff;border:none;border-radius:8px;font-weight:700;cursor:pointer">🖨️ Print / Save PDF</button></div>');
    }
    async function refreshState() {
      try {
        const r = await fetch("/api/state"), s = await r.json();
        const e = document.getElementById("emergencyContainer");
        e.innerHTML = (s.emergencyAlerts && s.emergencyAlerts.length) ? '<div class="alert-box"><div style="display:flex;justify-content:space-between"><strong>🚨 EMERGENCY ALERT</strong><button class="btn" style="background:#dc2626" onclick="resolveEmergency()">Resolve</button></div>' + s.emergencyAlerts.map(a => '<div style="margin-top:6px">[' + a.time + '] <strong>' + a.patientName + '</strong> — ' + a.symptoms + '</div>').join("") + '</div>' : '';
        document.getElementById("delayBanner").innerHTML = s.emergencyDelayActive ? '<div class="delay-banner">Dynamic Queue Auto-Adjusted (+15 mins) due to emergency priority.</div>' : '';
        if (s.slotStatus) {
          document.getElementById("slotsContainer").innerHTML = Object.entries(s.slotStatus).map(([sp, l]) =>
            '<div style="background:#f8fafc;border:1px solid #e2e8f0;padding:10px;border-radius:10px"><div style="font-weight:700;font-size:14px;margin-bottom:4px">' + sp + '</div>' +
            l.map(sl => '<span style="display:inline-block;background:' + (sl.booked ? '#fee2e2' : '#dcfce7') + ';color:' + (sl.booked ? '#991b1b' : '#166534') + ';padding:4px 8px;border-radius:6px;font-size:12px;font-weight:600;margin:3px 4px 0 0">' + (sl.booked ? sl.time + ' (Booked)' : sl.time) + '</span>').join("") + '</div>'
          ).join("");
        }
        document.getElementById("queueGrid").innerHTML = Object.keys(s.queueWaitTimes).map(sp =>
          '<div class="q-item"><div style="font-size:12px;color:#475569;font-weight:700">' + sp + '</div><div class="q-time ' + (s.emergencyDelayActive ? 'q-delay' : '') + '">' + s.queueWaitTimes[sp] + ' mins</div></div>'
        ).join("");
        window.latestBookings = s.bookings || new Array();
        renderFilteredBookings();
        if (s.bookings && s.bookings.length) {
          const lb = s.bookings[0];
          document.getElementById("smsPreviewBox").innerHTML = '📱 <strong>Latest Auto-SMS to ' + lb.patientName + ':</strong> Token <strong>' + lb.id + '</strong> (' + lb.specialty + ' at ' + lb.timeSlot + ')';
        }
        if (s.liveTranscripts) {
          document.getElementById("transcriptFeed").innerHTML = s.liveTranscripts.map(t =>
            '<div class="msg ' + (t.role.includes('Caller') ? 'caller' : 'agent') + '"><strong>' + t.role + ' • ' + t.time + ':</strong> ' + t.text + '</div>'
          ).join("");
        }
      } catch (err) {}
    }
    refreshState();
    setInterval(refreshState, 3000);
  </script>
</body>
</html>`);
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  const urlParams = new URL(req.url, "http://" + req.headers.host).searchParams;
  const callerPhone = urlParams.get("from") || "";
  const history = new Array();
  let patientMemory = "";
  getPatientMemory(callerPhone).then((mem) => { patientMemory = mem; });
  ws.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "prompt" && msg.voicePrompt) {
        logTranscript("Phone Caller", msg.voicePrompt);
        history.push({ role: "user", parts: new Array({ text: msg.voicePrompt }) });
        const reply = await generateAgentReply(history, callerPhone, patientMemory);
        ws.send(JSON.stringify({ type: "text", token: reply, last: true }));
      }
    } catch (err) {}
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("MediCare AI running on port " + PORT));

