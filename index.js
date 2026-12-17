import { createServer } from "node:http";
import path from "node:path";

import express from "express";
import { WebSocketServer } from "ws";
import { createClient } from "@supabase/supabase-js";
import "dotenv/config";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static("public"));

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
    : null;

const GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite"
];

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
  if (!supabase) return;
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
  if (!supabase) return;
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
  if (!callerPhone || !supabase) return "";
  try {
    const { data: patient } = await supabase
      .from("patients")
      .select("*, appointments(*)")
      .eq("phone", callerPhone)
      .single();

    if (patient) {
      const last = patient.appointments && patient.appointments[0];
      return (
        "\nRETURNING PATIENT: Name is " +
        patient.name +
        ". Last visit: " +
        (last
          ? last.specialty + " (" + last.soap_notes + ")"
          : patient.medical_history || "None") +
        ". Greet them warmly by name."
      );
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
        .filter(
          (b) =>
            b.specialty.toLowerCase() === spec.toLowerCase() &&
            (b.status === "Confirmed" || b.status === "Rescheduled")
        )
        .map((b) => b.timeSlot.toLowerCase());
      const free = slots.filter((s) => !taken.includes(s.toLowerCase()));
      return (
        "- " +
        spec +
        " (Wait ~" +
        (queueWaitTimes[spec] || 10) +
        "m): " +
        (free.length ? free.join(", ") : "FULLY BOOKED")
      );
    })
    .join("\n");
}

function getSlotStatusMap() {
  const map = {};
  for (const [spec, slots] of Object.entries(DEFAULT_SLOTS)) {
    const taken = bookings
      .filter(
        (b) =>
          b.specialty.toLowerCase() === spec.toLowerCase() &&
          (b.status === "Confirmed" || b.status === "Rescheduled")
      )
      .map((b) => b.timeSlot.toLowerCase());
    map[spec] = slots.map((time) => ({
      time,
      booked: taken.includes(time.toLowerCase())
    }));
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
      headers: {
        Authorization: "Basic " + auth,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    });
  } catch (e) {}
}

async function sendWhatsAppSlip(phone, booking) {
  try {
    const sid = (process.env.TWILIO_ACCOUNT_SID || "").trim();
    const token = (process.env.TWILIO_AUTH_TOKEN || "").trim();
    const waFrom = (process.env.TWILIO_WHATSAPP_NUMBER || "").trim();
    if (!sid || !token || !phone) return;

    const cleanPhone = phone.startsWith("+") ? phone : "+91" + phone.replace(/\D/g, "");
    const qrLink =
      "https://qrserver.com" +
      encodeURIComponent(booking.id);
    const msg =
      "*MediCare AI - Digital OPD Slip*\n\n" +
      "*Token:* " + booking.id + "\n" +
      "*Patient:* " + booking.patientName + "\n" +
      "*Doctor:* " + booking.specialty + "\n" +
      "*Time:* " + booking.timeSlot + "\n" +
      "*Notes:* " + booking.symptoms + "\n\n" +
      "*Your QR Pass:* " + qrLink;

    const auth = Buffer.from(sid + ":" + token).toString("base64");
    const url = "https://twilio.com" + sid + "/Messages.json";
    const body = new URLSearchParams({
      To: "whatsapp:" + cleanPhone,
      From: waFrom.startsWith("whatsapp:") ? waFrom : "whatsapp:" + (waFrom || "+14155238886"),
      Body: msg
    });

    await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Basic " + auth,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    });
  } catch (e) {
    console.error("WhatsApp Error:", e.message);
  }
}

function logTranscript(role, text) {
  if (!text) return;
  const time = new Date().toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit"
  });
  liveTranscripts.unshift({ role, text, time });
  if (liveTranscripts.length > 16) liveTranscripts.pop();
}

function buildSystemPrompt(patientMemory) {
  return (
    "You are Maya, an empathetic AI medical receptionist at MediCare Clinic. Speak concisely (1-2 short sentences), naturally, and support both English and Hindi/Hinglish based on the caller.\n" +
    (patientMemory || "") +
    "\nLive Slots:\n" +
    getLiveAvailableSlots() +
    "\nAction Tags (append ONLY one tag on a new line at end when confirmed):\n" +
    "1. [EMERGENCY: Caller | symptoms]\n" +
    "2. [BOOK: patientName | specialty | timeSlot | S: symptoms | O/P: plan]\n" +
    "3. [RESCHEDULE: bookingId_or_name | newTimeSlot]\n" +
    "4. [CANCEL: bookingId_or_name]"
  );
}

async function generateAgentReply(history, callerPhone, patientMemory) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  let data = null;

  for (const model of GEMINI_MODELS) {
    if (!apiKey) break;
    try {
      const endpoint =
        "https://googleapis.com" +
        model +
        ":generateContent?key=" +
        apiKey;

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: buildSystemPrompt(patientMemory) }] },
          contents: history
        })
      });

      data = await res.json();
      if (data && data.candidates && data.candidates[0]?.content?.parts?.[0]?.text) {
        break;
      }
    } catch (e) {}
  }

  const rawReply =
    data?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "I can help you book, reschedule, or cancel an appointment at MediCare Clinic. Which doctor would you like to see?";

  const emergMatch = rawReply.match(/\[EMERGENCY:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const bookMatch = rawReply.match(
    /\[BOOK:\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^|\]]+)\|\s*([^\]]+)\]/i
  );
  const reschedMatch = rawReply.match(/\[RESCHEDULE:\s*([^|\]]+)\|\s*([^\]]+)\]/i);
  const cancelMatch = rawReply.match(/\[CANCEL:\s*([^\]]+)\]/i);

  if (emergMatch) {
    emergencyDelayActive = true;
    for (const k of Object.keys(queueWaitTimes)) queueWaitTimes[k] += 15;
    emergencyAlerts.unshift({
      id: "EMG-" + Math.floor(100 + Math.random() * 900),
      caller: emergMatch[1].trim(),
      symptoms: emergMatch[2].trim(),
      time: new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })
    });
  } else if (bookMatch) {
    const newBooking = {
      id: "MC-" + Math.floor(102 + Math.random() * 890),
      patientName: bookMatch[1].trim(),
      phone: callerPhone || "",
      specialty: bookMatch[2].trim(),
      timeSlot: bookMatch[3].trim(),
      symptoms: bookMatch[4].trim(),
      urgency: "Routine",

