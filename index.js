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
      const last = patient.appointments && patient.appointments[0];
      return "\nRETURNING PATIENT: Name is " + patient.name + ". Last visit: " + (last ? last.specialty + " (" + last.soap_notes + ")" : patient.medical_history || "None") + ". Greet them warmly by name.";
    }
  } catch (e) {}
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
    const smsUrl = "https://api.twilio" + ".com/2010-04-01/Accounts/" + sid + "/Messages.json";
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
    (patientMemory || "") +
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
      systemInstruction: { parts: new Array({ text: buildSystemPrompt(patientMemory || "") }) },
      contents: history
    })
  });

  const data = await res.json();
  const rawReply = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text) || "I am sorry, please repeat that.";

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
  history.push({ role: "model", parts: new Array({ text: cleanReply }) });
  logTranscript("Maya (AI)", cleanReply);
  return cleanReply;
}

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

