const express = require('express');
const axios = require('axios');
const { google } = require('googleapis');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(express.json());

const {
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  VERIFY_TOKEN,
  GEMINI_API_KEY,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  SHEET_ID,
  BASE_URL
} = process.env;

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const users = {}; // Temporary session tokens (files never stored on server)

function getOAuthClient() {
  return new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    `${BASE_URL}/oauth2callback`
  );
}

// 1. WhatsApp Webhook Verification
app.get('/webhook', (req, res) => {
  if (req.query['hub.verify_token'] === VERIFY_TOKEN) {
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

// 2. Google Drive Connect Callback
app.get('/oauth2callback', async (req, res) => {
  const { code, state: phone } = req.query;
  try {
    const oauth2Client = getOAuthClient();
    const { tokens } = await oauth2Client.getToken(code);
    users[phone] = { ...users[phone], tokens, connected: true };

    await sendWhatsAppText(
      phone,
      "🎉 *Badhai ho! Aapki Google Drive jud gayi hai.*\n\nAb aap apne kisi bhi document (Aadhaar, PAN, Marksheet, RC) ki photo ya PDF yahan bhej sakte hain—wo seedha aapki Google Drive mein surakshit save ho jayegi!"
    );
    res.send("<h2>✅ Google Drive Connected! Aap ab WhatsApp par wapas ja sakte hain.</h2>");
  } catch (err) {
    res.send("❌ Connection failed. Please try again from WhatsApp.");
  }
});

// 3. Receive WhatsApp Messages
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  const entry = req.body.entry?.[0]?.changes?.[0]?.value;
  const message = entry?.messages?.[0];
  if (!message) return;

  const phone = message.from;
  const userName = entry?.contacts?.[0]?.profile?.name || "User";

  if (!users[phone]) {
    users[phone] = { name: userName, connected: false };
    logUserToSheet(userName, phone, "No");
  }

  // First time Welcome Message
  if (!users[phone].connected) {
    const oauth2Client = getOAuthClient();
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: ['https://googleapis.com'],
      state: phone
    });

    const welcomeMsg =
      `👋 *Welcome to Smart Doc Vault!*\n\n` +
      `Apne sabhi zaroori documents (Aadhaar, PAN, Marksheet, RC) ko surakshit rakhein aur kabhi bhi sirf ek message likh kar turant payein!\n\n` +
      `🔒 *Your Privacy Comes First:*\n` +
      `✅ *Zero Server Storage:* Aapke documents hamare server par save nahi hote.\n` +
      `✅ *Direct to Your Google Drive:* Saari files seedha aapki apni Google Drive mein surakshit rehti hain.\n` +
      `✅ *Full Control:* Aap jab chahein apni Google settings se access hata sakte hain.\n\n` +
      `👇 *Shuru karne ke liye apni Google Drive connect karein:*\n${authUrl}`;

    return sendWhatsAppText(phone, welcomeMsg);
  }

  // Handle Document / Image Upload -> Direct to User's Google Drive
  if (message.type === 'image' || message.type === 'document') {
    const mediaId = message[message.type].id;
    const caption = message[message.type].caption || "";
    await handleFileUpload(phone, mediaId, message.type, caption);
    return;
  }

  // Handle Text Queries with Gemini AI
  if (message.type === 'text') {
    const query = message.text.body;
    await handleUserQuery(phone, query);
  }
});

async function handleFileUpload(phone, mediaId, type, caption) {
  try {
    await sendWhatsAppText(phone, "⏳ Aapke document ko aapki Google Drive mein save kiya ja raha hai...");
    const mediaInfo = await axios.get(`https://facebook.com{mediaId}`, {
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
    });

    const fileStream = await axios.get(mediaInfo.data.url, {
      responseType: 'stream',
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
    });

    const oauth2Client = getOAuthClient();
    oauth2Client.setCredentials(users[phone].tokens);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });

    const fileName = caption ? `${caption}_${Date.now()}` : `SmartDoc_${Date.now()}`;
    await drive.files.create({
      requestBody: { name: fileName, description: caption },
      media: { mimeType: mediaInfo.data.mime_type, body: fileStream.data }
    });

    await sendWhatsAppText(
      phone,
      `✅ *Saved to your Google Drive!*\n\n🔒 Security ke liye aap is chat se ye file 'Delete for Everyone' kar sakte hain—aapki Google Drive mein ye hamesha surakshit rahegi.`
    );
  } catch (e) {
    await sendWhatsAppText(phone, "❌ File save karne mein dikkat aayi. Kripya dobara koshish karein.");
  }
}

async function handleUserQuery(phone, query) {
  try {
    const oauth2Client = getOAuthClient();
    oauth2Client.setCredentials(users[phone].tokens);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });

    const listRes = await drive.files.list({
      pageSize: 50,
      fields: 'files(id, name, description, webViewLink)'
    });
    const files = listRes.data.files || [];

    const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
    const prompt = `You are 'Smart Doc Vault' AI assistant. User's saved files in Google Drive: ${JSON.stringify(files)}.
User message: "${query}".
Reply politely in Hinglish. If user asks for a document, give its name and Google Drive link from the list. If user asks how many documents are saved, list them cleanly.`;

    const result = await model.generateContent(prompt);
    await sendWhatsAppText(phone, result.response.text());
  } catch (e) {
    await sendWhatsAppText(phone, "⚠️ Kripya pehle apni Google Drive connect karein.");
  }
}

async function logUserToSheet(name, phone, connected) {
  try {
    if (!SHEET_ID) return;
    // Logs basic user record without any document data
    console.log(`New User: ${name} | ${phone}`);
  } catch (e) {}
}

async function sendWhatsAppText(to, text) {
  await axios.post(
    `https://facebook.com{PHONE_NUMBER_ID}/messages`,
    { messaging_product: 'whatsapp', to, text: { body: text } },
    { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } }
  );
}

app.get('/', (req, res) => res.send('Smart Doc Vault AI Bot is Running!'));
app.listen(process.env.PORT || 3000, () => console.log('Server started'));
