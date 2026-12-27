# 🏥 MediCare AI — Smart Clinic Command Center

**Autonomous Multilingual Voice Receptionist & Clinical Operating System**

🌐 **Live App Demo:** [https://twilio-voice-ai-agent-idd7.vercel.app](https://twilio-voice-ai-agent-idd7.vercel.app)  

---

## 🏗️ System Architecture

```mermaid
flowchart LR
    A["👤 Patient / User\n(Voice Call, Web Mic, QR Slip)"] <--> B["📞 Twilio Platform\n(ConversationRelay & SMS)"]
    B <--> C["⚙️ Node.js / Express\n(Vercel + AES-256 Vault)"]
    C <--> D["🧠 Google Gemini\n(3.5 Flash-Lite NLU & SOAP)"]
    C <--> E["🗄️ Supabase PostgreSQL\n(Live Slots & Records)"]
```

---

Built with **Twilio ConversationRelay**, **Google Gemini 3.5 Flash-Lite**, **Node.js/Express**, and **Supabase (PostgreSQL)**.

---

## 🌟 Overview
**MediCare AI** is an end-to-end clinic and hospital automation platform designed to eliminate long patient queues, language barriers at reception desks, and manual clinical documentation. Patients can speak naturally in **Marathi, Hindi, or English** to book appointments, receive instant SMS queue tokens, and access scannable QR OPD slips—while doctors get automated SOAP & HL7 FHIR clinical notes.

---

## ✨ Key Features & Latest Updates

- **🎙️ Maya AI — Multilingual Voice & Text Receptionist:**  
  Powered by **Gemini 3.5 Flash-Lite** and Web Speech API (`mr-IN` / `hi-IN` / `en-IN`), Maya AI understands patient symptoms in Marathi, Hindi, or English, checks real-time doctor availability, and books slots via natural voice or chat.
- **⏱️ Dynamic Doctor Wait Times & Auto-SMS Queue Tokens:**  
  Automatically assigns queue tokens (e.g., `Token MC-101`), triggers instant **Twilio SMS** confirmations, and updates live waiting times across departments (General Physician, Dentist, Dermatologist, Pediatrician).
- **📄 Digital OPD & Rx Sheet with Scannable QR Code:**  
  Generates a printable/PDF OPD slip containing AI triage summaries and a standard scannable QR code (`MEDICARE:TOKEN|PATIENT`) for contactless reception check-in.
- **🩺 Ambient Clinical Scribe (`Dictate Live`) + SOAP & HL7 FHIR:**  
  Listens to doctor-patient consultations and converts unstructured speech into standardized **SOAP notes**, **WHO ICD-10**, and **HL7 FHIR R4** compatible records.
- **🔐 Enterprise AES-256 Security Vault & Firewall Audit:**  
  Protects sensitive patient health records and prescriptions with **AES-256 encryption** and real-time security verification.
- **☁️ Cloud Persistence & Memory:**  
  Backed by **Supabase PostgreSQL** to maintain persistent patient history, slot bookings, and live conversation transcripts.

---

## 🛠️ Tech Stack

- **AI & NLP Engine:** Google Gemini API (`gemini-3.5-flash-lite`)
- **Voice & Telephony:** Twilio ConversationRelay, Twilio Programmable SMS, Browser SpeechRecognition & SpeechSynthesis
- **Backend:** Node.js, Express.js
- **Frontend:** HTML5, CSS3, Vanilla JavaScript (Responsive Mobile & Desktop UI)
- **Database:** Supabase (PostgreSQL)
- **Deployment:** Vercel Serverless + GitHub CI/CD

---

## ⚙️ Environment Variables

```env
GEMINI_API_KEY=your_google_gemini_api_key
TWILIO_ACCOUNT_SID=your_twilio_account_sid
TWILIO_AUTH_TOKEN=your_twilio_auth_token
TWILIO_PHONE_NUMBER=your_twilio_phone_number
SUPABASE_URL=your_supabase_project_url
SUPABASE_ANON_KEY=your_supabase_anon_key
DATABASE_URL=your_postgresql_connection_string
```

---

## 👨‍💻 Author
**Abdul Samad Niyaj Ahemad Shaikh**  
GitHub: [@shaikhabdul2015-max](https://github.com)