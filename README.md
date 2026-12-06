# MediCare AI — Real-Time Voice Clinic Receptionist

An AI-powered phone receptionist built for the **Twilio Voice AI Hackathon** using **Twilio ConversationRelay**, **WebSockets**, and **Google Gemini 2.5 Flash** with Function Calling.

## Features
- **Natural Voice Conversations:** Handles incoming phone calls via Twilio ConversationRelay (`/twiml` + `/ws`).
- **Real-Time Tool Execution:** Checks doctor slot availability, books appointments with unique Confirmation IDs, and looks up existing bookings using Gemini Function Calling.
- **Bilingual Support:** Responds naturally in English or Hindi/Hinglish based on the caller.
- **Live Status Dashboard:** View real-time booked appointments on the root web page (`/`).
