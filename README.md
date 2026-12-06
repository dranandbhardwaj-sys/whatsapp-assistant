# WhatsApp Assistant (owner only)

Gemini-powered WhatsApp bot: text, voice notes, photos, PDFs, web search (optional) and long-term memory.
Only OWNER_NUMBER gets replies.

## Environment variables
- VERIFY_TOKEN: any random string; same value goes in Meta webhook "Verify token"
- WHATSAPP_TOKEN: permanent System User token
- APP_SECRET: Meta app secret (verifies webhook signatures)
- OWNER_NUMBER: e.g. 919162172649 (country code, no +)
- GEMINI_API_KEY
- GEMINI_MODEL (optional, default gemini-3.5-flash-lite)
- BRAVE_API_KEY (optional, enables web search)
- DATABASE_URL (optional but needed for memory to survive restarts; Postgres)

Webhook URL: https://<your-app>.koyeb.app/webhook
