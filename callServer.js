const express = require('express');
const twilio = require('twilio');
const { EdgeTTS } = require('node-edge-tts');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const AUDIO_DIR = path.join(os.tmpdir(), 'aloqa_bot_call_audio');
if (!fs.existsSync(AUDIO_DIR)) {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
}

const SPEECH_LANG_MAP = {
  uz: 'uz-UZ',
  en: 'en-US',
  ru: 'ru-RU',
  zh: 'zh-CN',
  ar: 'ar-SA',
};

const VOICE_MAP = {
  uz: 'uz-UZ-MadinaNeural',
  en: 'en-US-JennyNeural',
  ru: 'ru-RU-SvetlanaNeural',
  zh: 'zh-CN-XiaoxiaoNeural',
  ar: 'ar-SA-ZariyahNeural',
};

const LANG_NAME_MAP = {
  uz: 'Uzbek',
  en: 'English',
  ru: 'Russian',
  zh: 'Chinese',
  ar: 'Arabic',
};

class CallManager {
  constructor({ ai, adminId, sendTelegramMessage }) {
    this.ai = ai;
    this.adminId = adminId;
    this.sendTelegramMessage = sendTelegramMessage;
    this.publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '';
    this.port = parseInt(process.env.PORT || '3000', 10);
    this.callSessions = new Map();
    this.tunnelProcess = null;
    this.twilioClient = null;
    this.fromNumber = null;

    this.reloadTwilioConfig();
  }

  reloadTwilioConfig() {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_PHONE_NUMBER;

    if (sid && token && from) {
      this.twilioClient = twilio(sid.trim(), token.trim());
      this.fromNumber = from.trim();
      return true;
    }
    this.twilioClient = null;
    this.fromNumber = null;
    return false;
  }

  isTwilioReady() {
    return Boolean(this.twilioClient && this.fromNumber);
  }

  async generateAudioFile(text, langCode = 'uz') {
    const voice = VOICE_MAP[langCode] || VOICE_MAP.uz;
    const filename = `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp3`;
    const filePath = path.join(AUDIO_DIR, filename);

    const tts = new EdgeTTS({ voice });
    await tts.ttsPromise(text, filePath);
    return filename;
  }

  escapeXml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  async startServer() {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());

    // Audio fayllarni uzatish
    app.get('/audio/:filename', (req, res) => {
      const safeName = path.basename(req.params.filename);
      const filePath = path.join(AUDIO_DIR, safeName);
      if (!fs.existsSync(filePath)) {
        return res.status(404).send('Audio not found');
      }
      res.setHeader('Content-Type', 'audio/mpeg');
      fs.createReadStream(filePath).pipe(res);
    });

    // Sog'liq tekshiruvi
    app.get('/', (req, res) => {
      res.send('Aloqa Bot AI Phone Server is running.');
    });

    // 1. Qo'ng'iroqqa javob berilganda (Twilio Webhook)
    app.all('/twilio/voice/:sessionId', async (req, res) => {
      const session = this.callSessions.get(req.params.sessionId);
      const VoiceResponse = twilio.twiml.VoiceResponse;
      const twiml = new VoiceResponse();

      if (!session) {
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      const speechLang = SPEECH_LANG_MAP[session.langCode] || 'uz-UZ';
      const baseUrl = this.publicUrl;

      const gather = twiml.gather({
        input: 'speech',
        language: speechLang,
        speechTimeout: 'auto',
        timeout: 6,
        action: `${baseUrl}/twilio/gather/${session.id}`,
        method: 'POST',
      });

      gather.pause({ length: 1 });
      if (session.initialAudioFile) {
        gather.play(`${baseUrl}/audio/${session.initialAudioFile}`);
      } else {
        gather.say({ language: speechLang }, session.openingLine);
      }

      // Agar odam javob bermasa, yana bir bor kutib xayrlashish
      twiml.redirect({ method: 'POST' }, `${baseUrl}/twilio/no-input/${session.id}`);

      res.type('text/xml').send(twiml.toString());
    });

    // Foydalanuvchi jim tursa
    app.post('/twilio/no-input/:sessionId', async (req, res) => {
      const session = this.callSessions.get(req.params.sessionId);
      const VoiceResponse = twilio.twiml.VoiceResponse;
      const twiml = new VoiceResponse();

      if (!session || session.noInputCount >= 1) {
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      session.noInputCount += 1;
      const speechLang = SPEECH_LANG_MAP[session.langCode] || 'uz-UZ';
      const promptText = session.langCode === 'uz'
        ? "Alo, eshityapsizmi? Savolingiz bo'lsa bemalol ayting."
        : "Hello, can you hear me? Please go ahead if you have any questions.";

      try {
        const audioFile = await this.generateAudioFile(promptText, session.langCode);
        const gather = twiml.gather({
          input: 'speech',
          language: speechLang,
          speechTimeout: 'auto',
          timeout: 5,
          action: `${this.publicUrl}/twilio/gather/${session.id}`,
          method: 'POST',
        });
        gather.play(`${this.publicUrl}/audio/${audioFile}`);
      } catch (e) {
        twiml.hangup();
      }

      twiml.hangup();
      res.type('text/xml').send(twiml.toString());
    });

    // 2. Suhbatdosh gapirganda AI javob berishi
    app.post('/twilio/gather/:sessionId', async (req, res) => {
      const session = this.callSessions.get(req.params.sessionId);
      const VoiceResponse = twilio.twiml.VoiceResponse;
      const twiml = new VoiceResponse();

      if (!session) {
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      const userSpeech = (req.body.SpeechResult || '').trim();
      if (!userSpeech) {
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      session.history.push({ role: 'caller', text: userSpeech });
      session.turnCount += 1;

      try {
        const aiReplyObj = await this.generatePhoneReply(session, userSpeech);
        session.history.push({ role: 'ai', text: aiReplyObj.reply });

        const replyAudio = await this.generateAudioFile(aiReplyObj.reply, session.langCode);
        const speechLang = SPEECH_LANG_MAP[session.langCode] || 'uz-UZ';

        if (aiReplyObj.end_call || session.turnCount >= 8) {
          twiml.play(`${this.publicUrl}/audio/${replyAudio}`);
          twiml.hangup();
        } else {
          const gather = twiml.gather({
            input: 'speech',
            language: speechLang,
            speechTimeout: 'auto',
            timeout: 6,
            action: `${this.publicUrl}/twilio/gather/${session.id}`,
            method: 'POST',
          });
          gather.play(`${this.publicUrl}/audio/${replyAudio}`);
          twiml.hangup();
        }
      } catch (err) {
        console.error('AI phone gather error:', err.message);
        twiml.hangup();
      }

      res.type('text/xml').send(twiml.toString());
    });

    // 3. Qo'ng'iroq holati hisoboti
    app.post('/twilio/status/:sessionId', async (req, res) => {
      const session = this.callSessions.get(req.params.sessionId);
      const callStatus = req.body.CallStatus;
      const duration = req.body.CallDuration;

      if (session) {
        session.lastStatus = callStatus;
        await this.notifyOwnerCallStatus(session, callStatus, duration);
      }
      res.sendStatus(200);
    });

    await new Promise((resolve) => {
      app.listen(this.port, () => {
        console.log(`🌐 Telefon webhook serveri ${this.port}-portda ishga tushdi.`);
        resolve();
      });
    });

    // Agar PUBLIC_URL berilmagan bo'lsa, Cloudflare Tunnel ni avtomatik ishga tushirish
    if (!this.publicUrl) {
      await this.startCloudflareTunnel();
    } else {
      console.log(`🔗 Tashqi Webhook URL: ${this.publicUrl}`);
    }
  }

  async startCloudflareTunnel() {
    const cloudflaredPath = 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe';
    if (!fs.existsSync(cloudflaredPath)) {
      console.warn('⚠️ cloudflared topilmadi. Real telefon qo\'ng\'iroq uchun PUBLIC_URL kerak bo\'ladi.');
      return;
    }

    return new Promise((resolve) => {
      let resolved = false;
      this.tunnelProcess = spawn(cloudflaredPath, ['tunnel', '--url', `http://localhost:${this.port}`]);

      const onData = (chunk) => {
        const text = chunk.toString();
        const match = text.match(/https:\/\/(?!api\.)[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !resolved) {
          resolved = true;
          this.publicUrl = match[0];
          console.log(`🚇 Cloudflare Tunnel tayyor: ${this.publicUrl}`);
          resolve(this.publicUrl);
        }
      };

      this.tunnelProcess.stderr.on('data', onData);
      this.tunnelProcess.stdout.on('data', onData);

      this.tunnelProcess.on('error', (err) => {
        console.error('Cloudflared xatosi:', err.message);
        if (!resolved) {
          resolved = true;
          resolve(null);
        }
      });

      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          resolve(null);
        }
      }, 15000);
    });
  }

  async prepareOpeningSpeech(ownerInstruction, langCode) {
    const targetLangName = LANG_NAME_MAP[langCode] || 'Uzbek';
    if (!this.ai) return ownerInstruction;

    try {
      const prompt = `You are an AI phone assistant calling on behalf of Khasanboy.
Convert the owner's instruction into a natural, polite opening phone greeting and message in ${targetLangName}.
Rules:
- Keep it clear, friendly, and conversational (2-3 short sentences max).
- Sound like a real person calling on the phone (start with a greeting, mention you are Khasanboy's AI assistant, deliver the message, and ask if they have any questions or confirmation).
- Plain text ONLY, no markdown, no asterisks, no emojis.

Owner instruction: "${ownerInstruction}"`;

      const res = await this.ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
      });
      return (res.text || ownerInstruction).replace(/[*_#`]/g, '').trim();
    } catch (e) {
      return ownerInstruction;
    }
  }

  async generatePhoneReply(session, userSpeech) {
    const targetLangName = LANG_NAME_MAP[session.langCode] || 'Uzbek';
    if (!this.ai) {
      return { reply: 'Tushunarli, rahmat. Xayr!', end_call: true };
    }

    const historyText = session.history
      .map((h) => `${h.role === 'ai' ? 'AI Assistant' : 'Person on phone'}: ${h.text}`)
      .join('\n');

    const prompt = `You are Khasanboy's intelligent AI voice assistant currently on a live phone call.
Language: ${targetLangName}.
Original goal/message from Khasanboy: "${session.ownerInstruction}"

Conversation so far:
${historyText}

Respond naturally to what the person just said: "${userSpeech}"
Rules:
- Keep it very concise (1-2 sentences, suitable for a live phone call).
- Plain spoken text ONLY (no emojis, no markdown, no formatting).
- If the person says goodbye, confirms everything, or indicates the call is over, set "end_call" to true and say a polite goodbye.

Return JSON ONLY:
{"reply": "Your spoken response in ${targetLangName}", "end_call": false}`;

    const res = await this.ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: prompt,
    });

    const raw = (res.text || '').replace(/```json/g, '').replace(/```/g, '').trim();
    try {
      const parsed = JSON.parse(raw);
      return {
        reply: (parsed.reply || raw).replace(/[*_#`]/g, '').trim(),
        end_call: Boolean(parsed.end_call),
      };
    } catch (e) {
      return { reply: raw.replace(/[*_#`]/g, '').trim(), end_call: false };
    }
  }

  async makePhoneCall({ toNumber, ownerInstruction, langCode = 'uz', notifyChatId }) {
    if (!this.isTwilioReady()) {
      throw new Error('TWILIO_NOT_CONFIGURED');
    }
    if (!this.publicUrl) {
      throw new Error('PUBLIC_URL_NOT_READY');
    }

    // Raqamni E.164 formatiga keltirish
    let formattedTo = toNumber.replace(/[^0-9+]/g, '');
    if (!formattedTo.startsWith('+')) {
      formattedTo = '+' + formattedTo;
    }

    const sessionId = `cs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const openingLine = await this.prepareOpeningSpeech(ownerInstruction, langCode);
    const initialAudioFile = await this.generateAudioFile(openingLine, langCode);

    const session = {
      id: sessionId,
      toNumber: formattedTo,
      ownerInstruction,
      langCode,
      openingLine,
      initialAudioFile,
      history: [{ role: 'ai', text: openingLine }],
      turnCount: 0,
      noInputCount: 0,
      notifyChatId: notifyChatId || this.adminId,
      lastStatus: 'queued',
    };

    this.callSessions.set(sessionId, session);

    const call = await this.twilioClient.calls.create({
      to: formattedTo,
      from: this.fromNumber,
      url: `${this.publicUrl}/twilio/voice/${sessionId}`,
      statusCallback: `${this.publicUrl}/twilio/status/${sessionId}`,
      statusCallbackEvent: ['ringing', 'answered', 'completed'],
      statusCallbackMethod: 'POST',
    });

    session.callSid = call.sid;
    return { callSid: call.sid, sessionId, openingLine, toNumber: formattedTo };
  }

  async notifyOwnerCallStatus(session, status, duration) {
    if (!this.sendTelegramMessage) return;

    const statusLabels = {
      ringing: '🔔 **Telefon jiringlamoqda (Gudok ketmoqda)...**',
      'in-progress': '🟢 **Go\'shak ko\'tarildi! AI hozir gaplashmoqda...**',
      completed: '✅ **Qo\'ng\'iroq yakunlandi!**',
      busy: '🔴 **Abonent band (Busy).**',
      'no-answer': '📵 **Javob bermadi (No answer).**',
      failed: '❌ **Qo\'ng\'iroq amalga oshmadi (Raqam xato yoki tarmoq muammosi).**',
      canceled: '⚪️ **Qo\'ng\'iroq bekor qilindi.**',
    };

    const label = statusLabels[status] || `ℹ️ Holat: ${status}`;
    let msg = `📞 **AI Telefon Hisoboti (${session.toNumber})**\n${label}`;

    if (status === 'completed') {
      if (duration) msg += `\n⏱ **Davomiyligi:** ${duration} soniya`;
      if (session.history.length > 0) {
        const transcript = session.history
          .map((h) => `${h.role === 'ai' ? '🤖 AI' : '👤 Abonent'}: ${h.text}`)
          .join('\n');
        msg += `\n\n📝 **Suhbat matni:**\n${transcript}`;
      }
      // Xotiradan tozalash (1 daqiqadan keyin)
      setTimeout(() => this.callSessions.delete(session.id), 60000);
    }

    try {
      await this.sendTelegramMessage(session.notifyChatId, msg);
    } catch (e) {
      console.error('Telegram status notify error:', e.message);
    }
  }

  stop() {
    if (this.tunnelProcess) {
      this.tunnelProcess.kill();
    }
  }
}

module.exports = { CallManager };
