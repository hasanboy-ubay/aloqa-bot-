require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const { GoogleGenAI } = require('@google/genai');
const { EdgeTTS } = require('node-edge-tts');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { CallManager } = require('./callServer');

// Konfiguratsiya tekshiruvi
if (!process.env.BOT_TOKEN) {
  console.error("Xatolik: .env faylida BOT_TOKEN topilmadi!");
  process.exit(1);
}

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_ID = process.env.ADMIN_ID ? parseInt(process.env.ADMIN_ID) : 8792107785;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'Ubkh1181').replace('@', '');

// Google GenAI mijozi
let ai = null;
if (process.env.GEMINI_API_KEY) {
  ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
}

// Haqiqiy Telefon Qo'ng'iroqlari (Twilio + AI Voice) boshqaruvchisi
const callManager = new CallManager({
  ai,
  adminId: ADMIN_ID,
  sendTelegramMessage: async (chatId, text) => {
    return bot.telegram.sendMessage(chatId, text, { parse_mode: 'Markdown' });
  },
});

// .env faylini xavfsiz yangilash
function updateEnvFile(updates) {
  const envPath = path.join(__dirname, '.env');
  let lines = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8').split(/\r?\n/) : [];
  for (const [key, value] of Object.entries(updates)) {
    process.env[key] = value;
    const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (idx !== -1) {
      lines[idx] = `${key}=${value}`;
    } else {
      lines.push(`${key}=${value}`);
    }
  }
  fs.writeFileSync(envPath, lines.join('\n'), 'utf-8');
}

// Ovozli xabarni Telegramga ishonchli uzatish (Native Fetch & FormData)
async function sendTelegramVoice(chatId, audioFilePath, caption = '') {
  const token = process.env.BOT_TOKEN;
  const buf = fs.readFileSync(audioFilePath);
  const formData = new FormData();
  formData.append('chat_id', chatId.toString());
  formData.append('voice', new Blob([buf], { type: 'audio/mp3' }), 'voice.mp3');
  if (caption) {
    formData.append('caption', caption);
    formData.append('parse_mode', 'Markdown');
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendVoice`, {
    method: 'POST',
    body: formData
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || 'sendVoice xatosi');
  }
  return data;
}

// Foydalanuvchilar bazasi (users.json)
const DB_FILE = path.join(__dirname, 'users.json');

function loadUsers() {
  try {
    if (fs.existsSync(DB_FILE)) {
      return JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error("Bazani o'qishda xatolik:", e.message);
  }
  return [];
}

function saveUsers(users) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(users, null, 2), 'utf-8');
  } catch (e) {
    console.error("Bazani saqlashda xatolik:", e.message);
  }
}

function upsertUser(fromUser, phone = null) {
  const users = loadUsers();
  const existingIdx = users.findIndex(u => u.id === fromUser.id);
  const isOwner = (fromUser.id === ADMIN_ID) || (fromUser.username && fromUser.username.toLowerCase() === ADMIN_USERNAME.toLowerCase());

  const userData = {
    id: fromUser.id,
    firstName: fromUser.first_name || '',
    lastName: fromUser.last_name || '',
    username: fromUser.username || '',
    phone: phone || (existingIdx !== -1 ? users[existingIdx].phone : null),
    isOwner: isOwner,
    lastActive: new Date().toISOString()
  };

  if (existingIdx !== -1) {
    users[existingIdx] = { ...users[existingIdx], ...userData };
  } else {
    userData.joinedAt = new Date().toISOString();
    users.push(userData);
  }

  saveUsers(users);
  return userData;
}

function findUserByQuery(query) {
  const users = loadUsers();
  if (!query) return null;
  const clean = query.replace('https://t.me/', '').replace('t.me/', '').replace('@', '').trim().toLowerCase();

  return users.find(u => {
    if (u.id.toString() === clean) return true;
    if (u.username && u.username.toLowerCase() === clean) return true;
    if (u.phone && u.phone.replace(/[^0-9]/g, '') === clean.replace(/[^0-9]/g, '')) return true;
    return false;
  });
}

// Foydalanuvchilar holati (Session)
const userSessions = new Map();

function getUserSession(userId) {
  if (!userSessions.has(userId)) {
    userSessions.set(userId, {
      mode: 'translate', // 'translate', 'chat', 'support', 'summarize', 'awaiting_call_message'
      targetLang: 'uz',
      callDraft: {}
    });
  }
  return userSessions.get(userId);
}

// Jonli chat (Admin Reply mapping)
const supportReplyMap = new Map(); // adminMessageId -> userId

// 5 ta asosiy til va tabiiy inson ovozlari
const LANGUAGES = {
  uz: { name: "O'zbekcha", short: "O'zbek", flag: "🇺🇿", voice: "uz-UZ-MadinaNeural", promptName: "Uzbek" },
  zh: { name: "中文 (Xitoy)", short: "Xitoy", flag: "🇨🇳", voice: "zh-CN-XiaoxiaoNeural", promptName: "Chinese (Simplified)" },
  en: { name: "English", short: "English", flag: "🇬🇧", voice: "en-US-JennyNeural", promptName: "English" },
  ru: { name: "Русский", short: "Ruscha", flag: "🇷🇺", voice: "ru-RU-SvetlanaNeural", promptName: "Russian" },
  ar: { name: "العربية (Arab)", short: "Arab", flag: "🇸🇦", voice: "ar-SA-ZariyahNeural", promptName: "Arabic" },
};

// Mobilga to'liq moslashgan (Responsive) ixcham menyu
function getMainMenu(userId) {
  const isOwner = (userId === ADMIN_ID);
  const session = getUserSession(userId);
  const target = LANGUAGES[session.targetLang] || LANGUAGES.uz;

  if (isOwner) {
    return Markup.keyboard([
      ['📞 AI Qo\'ng\'iroq', '⚙️ Twilio'],
      [`🔄 Til: ${target.flag} ${target.short}`, '🤖 AI Suhbat'],
      ['👥 A\'zolar', '📢 E\'lon']
    ]).resize();
  }

  return Markup.keyboard([
    [`🔄 Til: ${target.flag} ${target.short}`, '🤖 AI Suhbat'],
    ['💬 Operator', '📝 Ovoz xulosa']
  ]).resize();
}

function getTargetLanguageKeyboard() {
  const buttons = Object.entries(LANGUAGES).map(([code, info]) => {
    return Markup.button.callback(`${info.flag} ${info.name}`, `set_target_${code}`);
  });
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }
  return Markup.inlineKeyboard(rows);
}

// /start buyrug'i
bot.start(async (ctx) => {
  const user = ctx.from;
  const isOwner = (user.id === ADMIN_ID);
  upsertUser(user);

  await ctx.sendChatAction('typing');

  if (isOwner) {
    const twilioState = callManager.isTwilioReady() ? '🟢 Ulangan' : '🔴 Sozlanmagan';
    const welcomeOwner = `👑 **Xush kelibsiz, Khasanboy!**\n\n` +
      `📞 **Twilio:** ${twilioState}\n\n` +
      `• **📞 AI Qo'ng'iroq** — raqamga real tel qilish\n` +
      `• **🔄 Til** — 5 tilda ovozli tarjimon\n` +
      `• **🤖 AI Suhbat** — aqlli yordamchi\n` +
      `• **👥 A'zolar / 📢 E'lon** — boshqaruv\n\n` +
      `Pastdagi menyudan tanlang 👇`;

    return ctx.reply(welcomeOwner, { parse_mode: 'Markdown', ...getMainMenu(user.id) });
  }

  const welcomeText = `👋 **Salom, ${user.first_name || 'do\'stim'}!**\n\n` +
    `• **🔄 Til** — 5 tilda ovoz/matn tarjimon\n` +
    `• **🤖 AI Suhbat** — istalgan tilda savol-javob\n` +
    `• **💬 Operator** — jonli yozishma\n` +
    `• **📝 Ovoz xulosa** — ovozdan matn olish\n\n` +
    `Ovoz yoki matn yuboring 👇`;

  await ctx.reply(welcomeText, { parse_mode: 'Markdown', ...getMainMenu(user.id) });
});

// ==========================================
// 👑 EGA (OWNER) XIZMATLARI
// ==========================================

// Ega: "AI Qo'ng'iroq"
async function openOwnerCallPrompt(ctx) {
  if (ctx.from.id !== ADMIN_ID) return;

  const session = getUserSession(ctx.from.id);
  session.mode = 'awaiting_call_target';

  await ctx.reply(
    `📞 **Qo'ng'iroq & Ovozli Xabar**\n\n` +
    `Telegram @username yoki link va gapni yozing:\n` +
    `\`@kabilovkh ga tel qil: ertaga soat 10 da majlis\`\n\n` +
    `_(Yoki oddiy raqam yozing: \`+998901234567 ...\`)_`,
    { parse_mode: 'Markdown', ...Markup.keyboard([['⬅️ Orqaga']]).resize() }
  );
}

bot.hears('📞 AI Qo\'ng\'iroq', openOwnerCallPrompt);
bot.command('call', openOwnerCallPrompt);

// Ega: Telefoniya (Twilio) holati va sozlash
bot.hears('⚙️ Twilio', async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return;

  const tunnelStatus = callManager.publicUrl ? `🟢 Faol` : `🔴 Yo'q`;
  const twilioStatus = callManager.isTwilioReady()
    ? `🟢 Ulangan (\`${process.env.TWILIO_PHONE_NUMBER}\`)`
    : `🔴 Ulanmagan`;

  const msg = `⚙️ **Twilio Sozlamalari**\n\n` +
    `• **Holat:** ${twilioStatus}\n` +
    `• **Server:** ${tunnelStatus}\n\n` +
    `3 ta kalit kerak (twilio.com):\n` +
    `1. \`Account SID\`\n` +
    `2. \`Auth Token\`\n` +
    `3. \`Phone Number\``;

  await ctx.reply(msg, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🔑 Kalitlarni kiritish', 'setup_twilio')]
    ])
  });
});

bot.action('setup_twilio', async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return;
  const session = getUserSession(ctx.from.id);
  session.mode = 'awaiting_twilio_sid';
  session.twilioDraft = {};

  await ctx.answerCbQuery();
  await ctx.reply(
    `1️⃣ **1/3:** Twilio **Account SID** ni yuboring (\`AC...\`):`,
    { parse_mode: 'Markdown', ...Markup.keyboard([['⬅️ Orqaga']]).resize() }
  );
});

// Ega: Foydalanuvchilar ro'yxati
bot.hears('👥 A\'zolar', async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return;

  const users = loadUsers();
  let text = `👥 **A'zolar: ${users.length} ta**\n\n`;
  users.slice(0, 20).forEach((u, i) => {
    const name = `${u.firstName || ''} ${u.lastName || ''}`.trim() || 'Nomsiz';
    const username = u.username ? `@${u.username}` : `ID:${u.id}`;
    const phone = u.phone ? `\n   📱 \`${u.phone}\`` : '';
    const role = u.isOwner ? '👑' : '👤';
    text += `${i + 1}. ${role} **${name}** (${username})${phone}\n`;
  });

  await ctx.reply(text, { parse_mode: 'Markdown' });
});

// Ega: Hammaga xabar (Broadcast)
bot.hears('📢 E\'lon', async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return;
  const session = getUserSession(ctx.from.id);
  session.mode = 'awaiting_broadcast';

  await ctx.reply("📢 Barcha a'zolarga yuboriladigan matn yoki ovozni yozing:", Markup.keyboard([['⬅️ Orqaga']]).resize());
});

// Orqaga / Bekor qilish
bot.hears(['⬅️ Orqaga', '⬅️ Bekor qilish', '⬅️ Bosh menyuga qaytish'], async (ctx) => {
  const session = getUserSession(ctx.from.id);
  session.mode = 'translate';
  session.callDraft = {};
  await ctx.reply("🏠 Bosh menyu:", getMainMenu(ctx.from.id));
});

// ==========================================
// 💬 A'ZOLAR UCHUN: OPERATOR BILAN JONLI CHAT
// ==========================================
bot.hears('💬 Operator', async (ctx) => {
  const session = getUserSession(ctx.from.id);
  session.mode = 'support';

  await ctx.reply(
    `💬 **Operator bilan Jonli Chat**\n\n` +
    `Matn yoki ovoz yuboring — operatorimiz (@${ADMIN_USERNAME}) shu yerda javob beradi.`,
    { parse_mode: 'Markdown', ...Markup.keyboard([['⬅️ Orqaga']]).resize() }
  );
});

// ==========================================
// 📝 OVOZDAN MATNGA VA XULOSA
// ==========================================
bot.hears('📝 Ovoz xulosa', async (ctx) => {
  const session = getUserSession(ctx.from.id);
  session.mode = 'summarize';

  await ctx.reply(
    `🎙 **Ovozdan Matn & Xulosa**\n\n` +
    `Uzun ovozli xabar yuboring — to'liq matni va qisqa xulosasini chiqarib beraman.`,
    { parse_mode: 'Markdown', ...Markup.keyboard([['⬅️ Orqaga']]).resize() }
  );
});

// Tarjimon
async function openLanguageMenu(ctx) {
  const session = getUserSession(ctx.from.id);
  session.mode = 'translate';
  const current = LANGUAGES[session.targetLang] || LANGUAGES.uz;

  await ctx.reply(
    `🎯 **Tarjima tili:** ${current.flag} ${current.name}\n\nQaysi tilga tarjima qilaylik?`,
    { parse_mode: 'Markdown', ...getTargetLanguageKeyboard() }
  );
}

bot.hears(/🔄 Til/, openLanguageMenu);
bot.command('lang', openLanguageMenu);

bot.action(/set_target_(.+)/, async (ctx) => {
  const code = ctx.match[1];
  if (LANGUAGES[code]) {
    const session = getUserSession(ctx.from.id);
    session.targetLang = code;
    session.mode = 'translate';
    await ctx.answerCbQuery(`Til: ${LANGUAGES[code].name}`);
    await ctx.reply(
      `✅ **Til:** ${LANGUAGES[code].flag} ${LANGUAGES[code].name}\n\nOvoz yoki matn yuboring — darhol tarjima qilib beraman!`,
      { parse_mode: 'Markdown', ...getMainMenu(ctx.from.id) }
    );
  }
});

// AI Yordamchi
async function openAiChat(ctx) {
  const session = getUserSession(ctx.from.id);
  session.mode = 'chat';
  await ctx.reply(
    `🤖 **AI Suhbat rejimi!**\nIstalgan tilda savol bering:`,
    { parse_mode: 'Markdown', ...getMainMenu(ctx.from.id) }
  );
}

bot.hears('🤖 AI Suhbat', openAiChat);
bot.command('chat', openAiChat);

// ==========================================
// 🎙 OVOZLI XABARLARNI QABUL QILISH
// ==========================================
bot.on(['voice', 'audio'], async (ctx) => {
  const user = ctx.from;
  const session = getUserSession(user.id);
  upsertUser(user);

  await ctx.sendChatAction('record_voice');

  // 1. Agar foydalanuvchi Live Chat (Support) rejimida bo'lsa
  if (session.mode === 'support' && user.id !== ADMIN_ID) {
    try {
      const sent = await bot.telegram.sendMessage(
        ADMIN_ID,
        `💬 **Jonli Chat:** ${user.first_name || ''} (@${user.username || user.id}) dan yangi ovozli xabar keldi:\n_(Javob berish uchun ushbu xabarga Reply qiling)_`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([[Markup.button.callback('✍️ Javob yozish', `reply_user_${user.id}`)]])
        }
      );
      supportReplyMap.set(sent.message_id, user.id);
      await bot.telegram.sendVoice(ADMIN_ID, ctx.message.voice.file_id);
      return ctx.reply("✅ Ovozli xabaringiz operatorga yetkazildi, tez orada javob beradi.");
    } catch (e) {
      console.error("Support ovoz xatosi:", e.message);
    }
  }

  // 2. Agar Ega broadcast qilayotgan bo'lsa
  if (user.id === ADMIN_ID && session.mode === 'awaiting_broadcast') {
    const users = loadUsers();
    let count = 0;
    await ctx.reply(`📢 ${users.length} ta a'zoga ovozli xabar tarqatilmoqda...`);
    for (const u of users) {
      if (u.id !== ADMIN_ID) {
        try {
          await bot.telegram.sendVoice(u.id, ctx.message.voice.file_id, {
            caption: `📢 **Bot Egasidan muhim ovozli xabar!**`
          });
          count++;
        } catch (e) {}
      }
    }
    await ctx.reply(`✅ Xabar jami ${count} ta foydalanuvchiga yetkazildi!`, getMainMenu(user.id));
    session.mode = 'translate';
    return;
  }

  // 3. Ovozni tahlil qilish (Gemini AI)
  if (!ai) return ctx.reply("⚠️ Gemini API kaliti kiritilmagan.");

  const voice = ctx.message.voice || ctx.message.audio;
  const targetInfo = LANGUAGES[session.targetLang] || LANGUAGES.uz;
  const waitMsg = await ctx.reply("🎧 Ovoz tinglanmoqda va qayta ishlanmoqda...");

  try {
    const fileLink = await ctx.telegram.getFileLink(voice.file_id);
    const response = await axios.get(fileLink.href, { responseType: 'arraybuffer' });
    const audioBuffer = Buffer.from(response.data);
    const audioBase64 = audioBuffer.toString('base64');

    // Maxsus rejim: Ovozdan matn va xulosa
    if (session.mode === 'summarize') {
      const summaryPrompt = `Transcribe this audio carefully and provide a brief summary in Uzbek.
Return JSON ONLY:
{"transcription": "Full transcribed text in original language", "summary": "Short 1-2 sentence summary in Uzbek"}`;

      const aiRes = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: [
          { role: 'user', parts: [{ text: summaryPrompt }, { inlineData: { mimeType: 'audio/ogg', data: audioBase64 } }] }
        ]
      });

      let raw = (aiRes.text || '').replace(/```json/g, '').replace(/```/g, '').trim();
      let resData = JSON.parse(raw);

      await ctx.reply(
        `📝 **To'liq transkripsiya:**\n«${resData.transcription}»\n\n📌 **Qisqacha xulosa:**\n«${resData.summary}»`,
        { parse_mode: 'Markdown' }
      );
      ctx.telegram.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
      return;
    }

    // Standart: Tarjima va Ovoz chiqarish
    const prompt = `Transcribe this speech. Detect language. Translate to ${targetInfo.promptName}.
Return JSON ONLY:
{"detected_language": "...", "original_text": "...", "translated_text": "..."}`;

    const aiResult = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: [
        { role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: 'audio/ogg', data: audioBase64 } }] }
      ]
    });

    let rawText = (aiResult.text || '').replace(/```json/g, '').replace(/```/g, '').trim();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      data = { detected_language: "Ovoz", original_text: "Ovoz eshitildi", translated_text: rawText };
    }

    await ctx.reply(
      `🗣 **Asl ovoz (${data.detected_language}):**\n«${data.original_text}»\n\n${targetInfo.flag} **${targetInfo.name} tarjimasi:**\n«${data.translated_text}»`,
      { parse_mode: 'Markdown' }
    );

    if (data.translated_text && data.translated_text.trim().length > 0) {
      const tempAudioPath = path.join(os.tmpdir(), `tts_${Date.now()}.mp3`);
      try {
        const tts = new EdgeTTS({ voice: targetInfo.voice });
        await tts.ttsPromise(data.translated_text, tempAudioPath);
        await sendTelegramVoice(ctx.from.id, tempAudioPath, `🔊 ${targetInfo.flag} ${targetInfo.name} audio tarjimasi`);
      } catch (ttsErr) {
        console.error("TTS ovoz xatosi:", ttsErr.message);
      } finally {
        if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
      }
    }

    ctx.telegram.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
  } catch (err) {
    console.error("Ovoz xatosi:", err);
    await ctx.reply(`❌ Ovozni qayta ishlashda xatolik: ${err.message}`);
  }
});

// ==========================================
// 📝 MATNLI XABARLARNI QABUL QILISH
// ==========================================
bot.on('text', async (ctx) => {
  const user = ctx.from;
  const text = ctx.message.text.trim();
  const session = getUserSession(user.id);
  upsertUser(user);

  // 1. Agar Admin "Reply" (Javob berish) orqali foydalanuvchiga yozayotgan bo'lsa
  if (user.id === ADMIN_ID && ctx.message.reply_to_message) {
    const replyMsgId = ctx.message.reply_to_message.message_id;
    const targetUserId = supportReplyMap.get(replyMsgId);

    if (targetUserId) {
      try {
        await bot.telegram.sendMessage(
          targetUserId,
          `👨‍💻 **Operator javobi:**\n\n${text}`,
          { parse_mode: 'Markdown' }
        );
        return ctx.reply(`✅ Javobingiz foydalanuvchiga yetkazildi!`);
      } catch (e) {
        return ctx.reply(`❌ Foydalanuvchiga yetkazishda xatolik: ${e.message}`);
      }
    }
  }

  // Menyudagi tugmalarni o'tkazib yuborish
  if ([
    '📞 AI Qo\'ng\'iroq', '⚙️ Twilio',
    '👥 A\'zolar', '📢 E\'lon',
    '🔄 Til', '🤖 AI Suhbat',
    '💬 Operator', '📝 Ovoz xulosa',
    '⬅️ Orqaga', '⬅️ Bekor qilish', '⬅️ Bosh menyuga qaytish'
  ].some(b => text.startsWith(b))) {
    return;
  }

  // 1.5. Twilio sozlash qadamlari (Ega uchun)
  if (user.id === ADMIN_ID && session.mode === 'awaiting_twilio_sid') {
    if (!text.startsWith('AC') || text.length < 20) {
      return ctx.reply("⚠️ Account SID `AC` bilan boshlanadi (34 belgi). Qayta kiriting yoki «⬅️ Orqaga» bosing:", { parse_mode: 'Markdown' });
    }
    session.twilioDraft = { sid: text };
    session.mode = 'awaiting_twilio_token';
    return ctx.reply("2️⃣ **2/3:** Twilio **Auth Token** ni yuboring:", { parse_mode: 'Markdown' });
  }

  if (user.id === ADMIN_ID && session.mode === 'awaiting_twilio_token') {
    if (text.length < 16) {
      return ctx.reply("⚠️ Auth Token juda qisqa ko'rinadi. Qayta tekshirib yuboring:");
    }
    session.twilioDraft.token = text;
    session.mode = 'awaiting_twilio_number';
    return ctx.reply("3️⃣ **3/3:** Twilio **Telefon raqamingizni** yuboring (`+14155552671`):", { parse_mode: 'Markdown' });
  }

  if (user.id === ADMIN_ID && session.mode === 'awaiting_twilio_number') {
    const cleanPhone = text.replace(/[^0-9+]/g, '');
    if (cleanPhone.length < 7) {
      return ctx.reply("⚠️ Raqam noto'g'ri. Masalan `+14155552671` ko'rinishida yuboring:", { parse_mode: 'Markdown' });
    }
    updateEnvFile({
      TWILIO_ACCOUNT_SID: session.twilioDraft.sid,
      TWILIO_AUTH_TOKEN: session.twilioDraft.token,
      TWILIO_PHONE_NUMBER: cleanPhone.startsWith('+') ? cleanPhone : '+' + cleanPhone,
    });
    callManager.reloadTwilioConfig();
    session.mode = 'translate';
    session.twilioDraft = {};
    return ctx.reply(
      `✅ **Twilio ulandi!**\n📞 Raqam: \`${process.env.TWILIO_PHONE_NUMBER}\`\n\nEndi «📞 AI Qo'ng'iroq» orqali real qo'ng'iroq qilishingiz mumkin!`,
      { parse_mode: 'Markdown', ...getMainMenu(user.id) }
    );
  }

  // 1.6. Admin inline tugma orqali support javob yozsa
  if (user.id === ADMIN_ID && session.mode === 'awaiting_support_reply' && session.callDraft.targetId) {
    const targetUserId = session.callDraft.targetId;
    session.mode = 'translate';
    session.callDraft = {};
    try {
      await bot.telegram.sendMessage(targetUserId, `👨‍💻 **Operator javobi:**\n\n${text}`, { parse_mode: 'Markdown' });
      return ctx.reply("✅ Javobingiz foydalanuvchiga yetkazildi!", getMainMenu(user.id));
    } catch (e) {
      return ctx.reply(`❌ Yetkazishda xatolik: ${e.message}`, getMainMenu(user.id));
    }
  }

  // 1.7. Agar Ega oldin targetni kiritib, endi aytiladigan gapni kiritayotgan bo'lsa
  if (user.id === ADMIN_ID && session.mode === 'awaiting_call_message' && session.callDraft.targetQuery) {
    const targetQuery = session.callDraft.targetQuery;
    const langCode = session.callDraft.langCode || 'uz';
    session.mode = 'translate';
    session.callDraft = {};
    return await executeOwnerCallDispatch(ctx, targetQuery, text, langCode);
  }

  // 2. Agar foydalanuvchi Live Chat (Support) da yozayotgan bo'lsa
  if (session.mode === 'support' && user.id !== ADMIN_ID) {
    try {
      const sent = await bot.telegram.sendMessage(
        ADMIN_ID,
        `💬 **Jonli Chat:** ${user.first_name || ''} (@${user.username || user.id}) dan yangi xabar:\n\n«${text}»\n\n_(Javob berish uchun ushbu xabarga Reply qiling)_`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([[Markup.button.callback('✍️ Javob yozish', `reply_user_${user.id}`)]])
        }
      );
      supportReplyMap.set(sent.message_id, user.id);
      return ctx.reply("✅ Xabaringiz operatorga yetkazildi, tez orada javob qaytaramiz!");
    } catch (e) {
      console.error("Support chat xatosi:", e.message);
    }
  }

  // 3. Agar Ega broadcast qilayotgan bo'lsa
  if (user.id === ADMIN_ID && session.mode === 'awaiting_broadcast') {
    const users = loadUsers();
    let count = 0;
    await ctx.reply(`📢 ${users.length} ta a'zoga xabar tarqatilmoqda...`);
    for (const u of users) {
      if (u.id !== ADMIN_ID) {
        try {
          await bot.telegram.sendMessage(u.id, `📢 **Bot Egasidan muhim xabar:**\n\n${text}`, { parse_mode: 'Markdown' });
          count++;
        } catch (e) {}
      }
    }
    await ctx.reply(`✅ Xabar jami ${count} ta foydalanuvchiga yetkazildi!`, getMainMenu(user.id));
    session.mode = 'translate';
    return;
  }

  // 4. Ega erkin ko'rinishda buyruq bersa: "+998901234567 ga tel qilib ..." yoki "@username ga yetkaz ..."
  if (user.id === ADMIN_ID) {
    const hasPhoneDigits = /\+?\d{7,15}/.test(text);
    const isCallCommand = session.mode === 'awaiting_call_target' ||
      hasPhoneDigits ||
      text.toLowerCase().includes('qongiroq') ||
      text.toLowerCase().includes('qo\'ng\'iroq') ||
      text.toLowerCase().includes('tel ') ||
      text.toLowerCase().includes('yetkaz') ||
      text.toLowerCase().includes('ayt') ||
      text.startsWith('/call') ||
      text.includes('t.me/') ||
      text.includes('@');

    if (isCallCommand && ai) {
      await ctx.sendChatAction('typing');
      try {
        const parsePrompt = `The bot owner wants the AI to make a real phone call or deliver a spoken message.
Analyze this text and extract:
1. "target": phone number (keep + if present), telegram username (without @), link, or user id. Null if missing.
2. "message": the exact message/goal to speak/deliver on the phone. Null if missing.
3. "lang": language code for the phone call ("uz", "en", "ru", "zh", or "ar"). Default "uz" unless the owner asks for another language (e.g., xitoycha -> "zh", ruscha -> "ru", inglizcha -> "en", arabcha -> "ar").

Owner text: "${text}"

Return JSON ONLY:
{"target": "...", "message": "...", "lang": "uz"}`;

        const parsedRes = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: parsePrompt
        });

        let raw = (parsedRes.text || '').replace(/```json/g, '').replace(/```/g, '').trim();
        let extracted = JSON.parse(raw);
        const langCode = LANGUAGES[extracted.lang] ? extracted.lang : 'uz';

        if (extracted.target && extracted.message) {
          session.mode = 'translate';
          return await executeOwnerCallDispatch(ctx, extracted.target, extracted.message, langCode);
        } else if (extracted.target && !extracted.message) {
          session.mode = 'awaiting_call_message';
          session.callDraft = { targetQuery: extracted.target, langCode };
          return await ctx.reply(
            `🎯 Raqam: **${extracted.target}**\n\nAI telefonda nima gapirsin? Gapni yozing:`,
            { parse_mode: 'Markdown', ...Markup.keyboard([['⬅️ Orqaga']]).resize() }
          );
        }
      } catch (parseErr) {
        console.log("AI buyruqni ajratishda xatolik:", parseErr.message);
      }
    }
  }

  // 5. Standart AI Suhbat yoki Tarjima
  if (!ai) return ctx.reply("⚠️ Gemini API kaliti sozlanmagan.");

  const targetInfo = LANGUAGES[session.targetLang] || LANGUAGES.uz;

  try {
    await ctx.sendChatAction('typing');

    if (session.mode === 'chat') {
      const chatPrompt = `You are an intelligent, friendly AI assistant fluent in Uzbek, English, Russian, Arabic, and Chinese.
Respond to this user message in the same language they wrote or in Uzbek if uncertain.
User message: ${text}`;

      const res = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: chatPrompt
      });
      await ctx.reply(res.text);
    } else {
      const translatePrompt = `You are a professional multi-language translator.
Translate this text into ${targetInfo.promptName}. Detect source language.
Return JSON ONLY:
{"detected_language": "Source language", "translated_text": "Translation in ${targetInfo.promptName}"}

Text:
${text}`;

      const res = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: translatePrompt
      });

      let rawText = (res.text || '').replace(/```json/g, '').replace(/```/g, '').trim();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch (e) {
        data = { detected_language: "Asl matn", translated_text: rawText };
      }

      await ctx.reply(
        `📝 **Asl matn (${data.detected_language}):**\n«${text}»\n\n${targetInfo.flag} **${targetInfo.name} tarjimasi:**\n«${data.translated_text}»`,
        { parse_mode: 'Markdown' }
      );

      // Ovoz chiqarish
      const tempAudioPath = path.join(os.tmpdir(), `tts_${Date.now()}.mp3`);
      try {
        const tts = new EdgeTTS({ voice: targetInfo.voice });
        await tts.ttsPromise(data.translated_text, tempAudioPath);
        await sendTelegramVoice(ctx.from.id, tempAudioPath, `🔊 ${targetInfo.flag} ${targetInfo.name} audio tarjimasi`);
      } catch (ttsErr) {
        console.error("TTS xatosi:", ttsErr.message);
      } finally {
        if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
      }
    }
  } catch (err) {
    console.error("Matn xatosi:", err);
    await ctx.reply(`❌ Xatolik yuz berdi: ${err.message}`);
  }
});

// ==========================================
// YORDAMCHI: EGANING AI TELEFON QO'NG'IROG'I VA XABARINI YETKAZISH
// ==========================================
async function executeOwnerCallDispatch(ctx, targetQuery, messageText, langCode = 'uz') {
  const targetUser = findUserByQuery(targetQuery);
  const langInfo = LANGUAGES[langCode] || LANGUAGES.uz;
  const cleanTarget = targetQuery.replace('https://t.me/', '').replace('t.me/', '').replace('@', '').trim();

  // Raqammi yoki Telegram @username mi?
  const digitsOnly = targetQuery.replace(/[^0-9]/g, '');
  const isRawPhone = digitsOnly.length >= 7 && !targetQuery.includes('@') && !targetQuery.includes('t.me/') && !/[a-zA-Z]/.test(cleanTarget);

  // 1-HOLAT: Telegram @username / link berilganda — DARHOL Telegram orqali ovozli xabar + 📞 tugma
  if (!isRawPhone) {
    const tempAudioPath = path.join(os.tmpdir(), `dispatch_${Date.now()}.mp3`);
    await ctx.sendChatAction('record_voice');

    try {
      const tts = new EdgeTTS({ voice: langInfo.voice });
      await tts.ttsPromise(messageText, tempAudioPath);
    } catch (e) {
      console.error("TTS xatosi:", e.message);
    }

    const callBtn = Markup.inlineKeyboard([
      [Markup.button.url(`📞 @${cleanTarget} ga Telegramdan qo'ng'iroq qilish`, `https://t.me/${cleanTarget}`)]
    ]);

    if (targetUser && targetUser.id) {
      try {
        const callAlert = `🚨 **DIQQAT: @${ADMIN_USERNAME} DAN QO'NG'IROQ VA XABAR!**\n\n«${messageText}»`;
        await bot.telegram.sendMessage(targetUser.id, callAlert, { parse_mode: 'Markdown' });
        if (fs.existsSync(tempAudioPath)) {
          await sendTelegramVoice(targetUser.id, tempAudioPath, `🔊 **Ovozli xabar**`);
        }

        await ctx.reply(
          `✅ **Yetkazildi!**\n👤 **Kimga:** @${cleanTarget}\n📝 **Gap:** «${messageText}»\n\n👇 Telegramdan qo'ng'iroq qilish uchun bosing:`,
          { parse_mode: 'Markdown', ...callBtn }
        );
      } catch (e) {
        await ctx.reply(`❌ Yuborishda xatolik: ${e.message}`, { ...callBtn, ...getMainMenu(ctx.from.id) });
      } finally {
        if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
      }
    } else {
      await ctx.reply(
        `ℹ️ **@${cleanTarget}** botga hali kirmagan.\n\n👇 To'g'ridan-to'g'ri Telegramdan qo'ng'iroq qilish va tayyor ovozli xabarni forward qilish uchun:`,
        { parse_mode: 'Markdown', ...callBtn }
      );
      if (fs.existsSync(tempAudioPath)) {
        await sendTelegramVoice(ctx.from.id, tempAudioPath, `🔊 «${messageText}»`);
        fs.unlinkSync(tempAudioPath);
      }
    }
    return;
  }

  // 2-HOLAT: Telefon raqam (+998...) berilganda — HAQIQIY AI TELEFON QO'NG'IROQ (Twilio)
  let phoneNumber = targetQuery.replace(/[^0-9+]/g, '');
  if (!phoneNumber.startsWith('+')) phoneNumber = '+' + phoneNumber;

  if (phoneNumber) {
    if (callManager.isTwilioReady()) {
      await ctx.sendChatAction('typing');
      try {
        const callInfo = await callManager.makePhoneCall({
          toNumber: phoneNumber,
          ownerInstruction: messageText,
          langCode,
          notifyChatId: ctx.from.id,
        });

        await ctx.reply(
          `📞 **AI HAQIQIY QO'NG'IROQNI BOSHLADI!**\n\n` +
          `📱 **Raqam:** \`${callInfo.toNumber}\`\n` +
          `🌐 **Til:** ${langInfo.flag} ${langInfo.name}\n` +
          `🗣 **AI birinchi gapi:**\n«${callInfo.openingLine}»\n\n` +
          `_Abonent ko'targanda AI jonli gaplashadi va savollariga javob beradi. Qo'ng'iroq tugagach sizga to'liq suhbat hisobotini yuboraman!_`,
          { parse_mode: 'Markdown', ...getMainMenu(ctx.from.id) }
        );
        return;
      } catch (callErr) {
        await ctx.reply(
          `❌ **Telefon qo'ng'iroq qilishda xatolik:**\n\`${callErr.message}\`\n\nTekshiring: raqam \`+998...\` formatidami va Twilio hisobida balans/ruxsat bormi.`,
          { parse_mode: 'Markdown', ...getMainMenu(ctx.from.id) }
        );
        return;
      }
    } else {
      // Twilio hali ulanmagan: sinov AI ovozini ko'rsatish va ulanish tugmasini berish
      await ctx.sendChatAction('record_voice');
      const openingSpeech = await callManager.prepareOpeningSpeech(messageText, langCode);
      const tempAudioPath = path.join(os.tmpdir(), `preview_${Date.now()}.mp3`);
      try {
        const tts = new EdgeTTS({ voice: langInfo.voice });
        await tts.ttsPromise(openingSpeech, tempAudioPath);

        await ctx.reply(
          `⚠️ **Haqiqiy telefon qo'ng'iroq (Twilio) hali ulanmagan!**\n\n` +
          `📱 **Tanlangan raqam:** \`${phoneNumber}\`\n` +
          `🌐 **Til:** ${langInfo.flag} ${langInfo.name}\n` +
          `🗣 **AI telefonda aytadigan gapi:**\n«${openingSpeech}»\n\n` +
          `👇 Twilio kalitlarini kiritishingiz bilan AI o'sha zahoti real qo'ng'iroqlarni boshlaydi:`,
          {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
              [Markup.button.callback('🔑 Twilio kalitlarini hozir kiritish', 'setup_twilio')]
            ])
          }
        );
        await sendTelegramVoice(ctx.from.id, tempAudioPath, `🎧 **Sinov ovoz:** AI telefonda xuddi shunday gapiradi`);
      } catch (e) {
        await ctx.reply(`⚠️ Twilio ulanmagan. Sozlash uchun «⚙️ Twilio» tugmasini bosing.`, getMainMenu(ctx.from.id));
      } finally {
        if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
      }
      return;
    }
  }
}

// Inline callback: Admindan foydalanuvchiga javob yozish
bot.action(/reply_user_(.+)/, async (ctx) => {
  if (ctx.from.id !== ADMIN_ID) return;
  const targetId = ctx.match[1];
  const session = getUserSession(ctx.from.id);
  session.mode = 'awaiting_support_reply';
  session.callDraft = { targetId: parseInt(targetId) };

  await ctx.answerCbQuery();
  await ctx.reply(
    `✍️ Foydalanuvchi (ID: ${targetId}) ga javobingizni yozing:`,
    Markup.keyboard([['⬅️ Orqaga']]).resize()
  );
});

// Xatoliklarni boshqarish
bot.catch((err, ctx) => {
  console.error(`Bot xatosi [${ctx.updateType}]:`, err.message);
});

// Server va Botni ishga tushirish
async function startApp() {
  console.log("🚀 Bot va AI Telefon Serveri ishga tushirilmoqda...");
  await callManager.startServer();

  try {
    const me = await bot.telegram.getMe();
    await bot.telegram.setMyCommands([
      { command: 'start', description: '🏠 Bosh menyu' },
      { command: 'lang', description: '🔄 Tarjima tilini tanlash' },
      { command: 'chat', description: '🤖 AI bilan suhbat' },
      { command: 'call', description: '📞 AI Telefon Qo\'ng\'iroq (Ega)' },
    ]);
    console.log(`✅ Bot @${me.username} (${me.first_name}) muvaffaqiyatli ishga tushdi va Telegramda to'liq faol!`);
    console.log(`👑 Bot Egasi: Khasanboy Kabilov (ID: ${ADMIN_ID}, @${ADMIN_USERNAME})`);
    console.log(`📞 Twilio holati: ${callManager.isTwilioReady() ? 'TAYYOR (' + process.env.TWILIO_PHONE_NUMBER + ')' : 'Kutilmoqda (Twilio kalitlari kiritilmagan)'}`);
  } catch (err) {
    console.error("Bot ma'lumotlarini olishda xatolik:", err.message);
  }

  bot.launch({ dropPendingUpdates: true });
}

startApp();

process.once('SIGINT', () => {
  callManager.stop();
  bot.stop('SIGINT');
});
process.once('SIGTERM', () => {
  callManager.stop();
  bot.stop('SIGTERM');
});
