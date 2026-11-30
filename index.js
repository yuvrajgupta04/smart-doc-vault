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
  GOOGLE_CLIENT_SECRET
} = process.env;

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const users = {};

function getRedirectUri(req) {
  return "https://" + req.get('host') + "/oauth2callback";
}

function getOAuthClient(req) {
  return new google.auth.OAuth2(
    String(GOOGLE_CLIENT_ID).trim(),
    String(GOOGLE_CLIENT_SECRET).trim(),
    getRedirectUri(req)
  );
}

app.get('/webhook', (req, res) => {
  if (req.query['hub.verify_token'] === String(VERIFY_TOKEN).trim()) {
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

app.get('/connect', (req, res) => {
  const phone = req.query.phone;
  const oauth2Client = getOAuthClient(req);
  const driveScope = "https://" + "www.googleapis" + ".com/auth/drive.file";
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [driveScope],
    state: phone
  });
  res.redirect(authUrl);
});

app.get('/oauth2callback', async (req, res) => {
  const { code, state: phone } = req.query;
  try {
    const oauth2Client = getOAuthClient(req);
    const { tokens } = await oauth2Client.getToken(code);
    users[phone] = { ...users[phone], tokens, connected: true };

    await sendWhatsAppText(
      phone,
      "🎉 *Badhai ho! Aapki Google Drive jud gayi hai.*\n\nAb aap apne kisi bhi document (Aadhaar, PAN, Marksheet, RC) ki photo ya PDF yahan bhej sakte hain—wo seedha aapki Google Drive mein surakshit save ho jayegi!"
    );
    res.send("<h2>✅ Google Drive Connected! Aap ab WhatsApp par wapas ja sakte hain.</h2>");
  } catch (err) {
    console.error("OAuth Error:", err.message);
    res.send("❌ Connection failed: " + err.message);
  }
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const entry = req.body.entry?.at(0)?.changes?.at(0)?.value;
    const message = entry?.messages?.at(0);
    if (!message) return;

    const phone = message.from;
    const userName = entry?.contacts?.at(0)?.profile?.name || "User";

    if (!users[phone]) {
      users[phone] = { name: userName, connected: false };
    }

    if (!users[phone].connected) {
      const connectLink = "https://" + req.get('host') + "/connect?phone=" + phone;
      const welcomeMsg =
        "👋 *Welcome to Smart Doc Vault!*\n\n" +
        "Apne sabhi zaroori documents (Aadhaar, PAN, Marksheet, RC) ko surakshit rakhein aur kabhi bhi sirf ek message likh kar turant payein!\n\n" +
        "🔒 *Your Privacy Comes First:*\n" +
        "✅ *Zero Server Storage:* Aapke documents hamare server par save nahi hote.\n" +
        "✅ *Direct to Your Google Drive:* Saari files seedha aapki apni Google Drive mein surakshit rehti hain.\n" +
        "✅ *Full Control:* Aap jab chahein apni Google settings se access hata sakte hain.\n\n" +
        "👇 *Shuru karne ke liye apni Google Drive connect karein:*\n" + connectLink;

      return await sendWhatsAppText(phone, welcomeMsg);
    }

    if (message.type === 'image' || message.type === 'document') {
      const mediaId = message[message.type].id;
      const caption = message[message.type].caption || "";
      await handleFileUpload(req, phone, mediaId, caption);
      return;
    }

    if (message.type === 'text') {
      await handleUserQuery(req, phone, message.text.body);
    }
  } catch (err) {
    console.error("Webhook Error:", err.message);
  }
});

async function handleFileUpload(req, phone, mediaId, caption) {
  try {
    await sendWhatsAppText(phone, "⏳ Aapke document ko aapki Google Drive mein save kiya ja raha hai...");
    const cleanToken = String(WHATSAPP_TOKEN).trim();
    const host = "https://" + "graph" + ".facebook.com";
    const mediaUrl = [host, "v25.0", mediaId].join("/");

    const mediaInfo = await axios.get(mediaUrl, {
      headers: { Authorization: "Bearer " + cleanToken }
    });

    const fileStream = await axios.get(mediaInfo.data.url, {
      responseType: 'stream',
      headers: { Authorization: "Bearer " + cleanToken }
    });

    const oauth2Client = getOAuthClient(req);
    oauth2Client.setCredentials(users[phone].tokens);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });

    const fileName = caption ? caption + "_" + Date.now() : "SmartDoc_" + Date.now();
    await drive.files.create({
      requestBody: { name: fileName, description: caption },
      media: { mimeType: mediaInfo.data.mime_type, body: fileStream.data }
    });

    await sendWhatsAppText(
      phone,
      "✅ *Saved to your Google Drive!*\n\n🔒 Security ke liye aap is chat se ye file 'Delete for Everyone' kar sakte hain—aapki Google Drive mein ye hamesha surakshit rahegi."
    );
  } catch (e) {
    console.error("Upload Error:", e.response?.data || e.message);
    await sendWhatsAppText(phone, "❌ File save karne mein dikkat aayi. Kripya dobara koshish karein.");
  }
}

async function handleUserQuery(req, phone, query) {
  try {
    const oauth2Client = getOAuthClient(req);
    oauth2Client.setCredentials(users[phone].tokens);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });

    const listRes = await drive.files.list({
      pageSize: 50,
      fields: 'files(id, name, description, webViewLink)'
    });
    const files = listRes.data.files || [];

    const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
    const prompt = "You are 'Smart Doc Vault' AI assistant. User's saved files in Google Drive: " + JSON.stringify(files) +
      ". User message: '" + query + "'. Reply politely in Hinglish. If user asks for a document, give its name and Google Drive link from the list. If user asks how many documents are saved, list them cleanly.";

    const result = await model.generateContent(prompt);
    await sendWhatsAppText(phone, result.response.text());
  } catch (e) {
    console.error("Query Error:", e.response?.data || e.message);
    await sendWhatsAppText(phone, "⚠️ Kripya pehle apni Google Drive connect karein.");
  }
}

async function sendWhatsAppText(to, text) {
  try {
    const cleanPhoneId = String(PHONE_NUMBER_ID).trim();
    const cleanToken = String(WHATSAPP_TOKEN).trim();
    const host = "https://" + "graph" + ".facebook.com";
    const url = [host, "v25.0", cleanPhoneId, "messages"].join("/");
    await axios.post(
      url,
      { messaging_product: 'whatsapp', to, text: { body: text } },
      { headers: { Authorization: "Bearer " + cleanToken } }
    );
  } catch (err) {
    console.error("Meta Full Error:", JSON.stringify(err.response?.data || err.message));
  }
}

app.get('/', (req, res) => res.send('Smart Doc Vault AI Bot is Running!'));
app.listen(process.env.PORT || 3000, () => console.log('Server started'));
