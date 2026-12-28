
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mineflayer = require("mineflayer");

const PORT = Number(process.env.PORT || 3000);
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const ACCESS_TOKEN = process.env.PETSISE_TOKEN;
const MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const MC_ENABLED = process.env.MINECRAFT_BOT_ENABLED === "true";
const MC_HOST = process.env.MINECRAFT_HOST || "hyatuk12.aternos.me";
const MC_PORT = Number(process.env.MINECRAFT_PORT || 42737);
const MC_USERNAME = process.env.MINECRAFT_USERNAME || "PetSiseAI";
const MC_PASSWORD = process.env.MINECRAFT_PASSWORD;

const CONFIG_FILE = path.join(__dirname, "sunucu_bilgileri.json");
const MEMORY_FILE = path.join(__dirname, "memory.json");

if (!GROQ_API_KEY || !ACCESS_TOKEN) {
  console.error("GROQ_API_KEY ve PETSISE_TOKEN gerekli!");
  process.exit(1);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
}

const config = readJson(CONFIG_FILE, {});
const memory = readJson(MEMORY_FILE, {
  approved: [],
  pending: [],
  reports: []
});

function saveMemory() {
  writeJson(MEMORY_FILE, memory);
}

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8"
  });
  res.end(JSON.stringify(data));
}

function authorized(req) {
  const token = req.headers.authorization || "";
  const expected = `Bearer ${ACCESS_TOKEN}`;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let rejected = false;

    req.on("data", chunk => {
      if (rejected) return;
      body += chunk;

      if (body.length > 20000) {
        rejected = true;
        reject(new Error("İstek çok büyük."));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (rejected) return;
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Geçersiz JSON."));
      }
    });

    req.on("error", reject);
  });
}

async function askAI(messages, jsonMode = false) {
  const payload = {
    model: MODEL,
    messages,
    temperature: 0.4
  };

  if (jsonMode) {
    payload.response_format = { type: "json_object" };
  }

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(result.error?.message || "Groq API bağlantı hatası.");
  }

  return result.choices[0].message.content;
}

function knowledgeText() {
  return memory.approved
    .slice(-100)
    .map(item => `- ${item.text}`)
    .join("\n") || "Henüz onaylanmış bilgi yok.";
}

function systemPrompt() {
  return `
Sen PetSiseAI adlı Türkçe Minecraft sunucu asistanısın.

SUNUCU BİLGİLERİ:
${JSON.stringify(config, null, 2)}

ONAYLANMIŞ ÖĞRENİLEN BİLGİLER:
${knowledgeText()}

KURALLAR:
- Türkçe ve samimi konuş.
- Bilmediğin bilgileri uydurma.
- Onaylanmamış bilgileri kesin doğru kabul etme.
- Şifre veya özel bilgi isteme.
- Gerçekleştirmediğin işlemi yaptım deme.
- Moderasyon kararlarında kanıtı dikkate al.
- Minecraft sohbetine uygun kısa cevaplar ver.
`;
}

async function handleChat(body) {
  const player = String(body.player || "Oyuncu").slice(0, 32);
  const message = String(body.message || "").slice(0, 2000);

  if (!message.toLowerCase().includes("petsiseai")) {
    return { ignored: true };
  }

  const answer = await askAI([
    { role: "system", content: systemPrompt() },
    { role: "user", content: `${player}: ${message}` }
  ]);

  return { player, answer };
}

function handleTeach(body) {
  const player = String(body.player || "Oyuncu").slice(0, 32);
  const text = String(body.text || "").trim().slice(0, 1000);

  if (!text) throw new Error("Öğretilecek bilgi boş olamaz.");

  const item = {
    id: crypto.randomUUID(),
    player,
    text,
    status: "pending",
    createdAt: new Date().toISOString()
  };

  memory.pending.push(item);
  saveMemory();

  return {
    success: true,
    id: item.id,
    message: "Bilgi admin onayına gönderildi."
  };
}

function handleApprove(body) {
  const index = memory.pending.findIndex(item => item.id === body.id);

  if (index === -1) throw new Error("Bekleyen bilgi bulunamadı.");

  const item = memory.pending.splice(index, 1)[0];
  item.status = "approved";
  item.approvedAt = new Date().toISOString();

  memory.approved.push(item);
  saveMemory();

  return {
    success: true,
    message: "Bilgi hafızaya kaydedildi."
  };
}

async function handleModeration(body) {
  const target = String(body.target || "").slice(0, 32);
  const evidence = String(body.evidence || "").slice(0, 3000);

  if (!target || !evidence) {
    throw new Error("Oyuncu ve kanıt gerekli.");
  }

  const protectedPlayers = ["bkank_kaan", "osuranta6731"];

  if (protectedPlayers.includes(target.toLowerCase())) {
    throw new Error("Kurucu ve admin hesapları korunuyor.");
  }

  const result = await askAI([
    {
      role: "system",
      content: `
Sen PetSiseAI moderatörüsün.

SUNUCU KURALLARI:
${JSON.stringify(config.kurallar || [])}

Yalnızca JSON döndür:
{
  "action": "none",
  "reason": "İşlem nedeni",
  "rule": "İhlal edilen kural",
  "evidence": "Kanıt özeti",
  "confidence": 0.0,
  "durationSeconds": 300
}

Mute, kick ve ban yalnızca öneridir.
Hiçbir cezayı kendin uygulama.
Kanıtsız ceza verme.
Belirsiz durumlarda none seç.
`
    },
    {
      role: "user",
      content: `Oyuncu: ${target}\nKanıt: ${evidence}`
    }
  ], true);

  const decision = JSON.parse(result);
  const allowed = ["none", "warn", "mute", "kick", "ban"];

  if (!allowed.includes(decision.action)) {
    throw new Error("Geçersiz moderasyon kararı.");
  }

  const report = {
    id: crypto.randomUUID(),
    target,
    decision,
    executed: false,
    createdAt: new Date().toISOString()
  };

  memory.reports.push(report);
  saveMemory();

  return {
    success: true,
    report,
    message: "Moderasyon değerlendirmesi tamamlandı."
  };
}

// ----------------------------------
// MINECRAFT BOT
// ----------------------------------

let mcBot = null;
let mcCheckInterval = null;
let mcStarting = false;
let authSent = false;

let rtpStarted = false;
let exploring = false;
let explorationTimer = null;
let explorationStopTimer = null;

const playerCooldowns = new Map();
const recentMessages = new Map();

function realPlayerCount() {
  if (!mcBot) return 0;

  return Object.keys(mcBot.players || {})
    .filter(name => name.toLowerCase() !== MC_USERNAME.toLowerCase())
    .length;
}

function stopExploration() {
  if (explorationTimer) {
    clearTimeout(explorationTimer);
    explorationTimer = null;
  }

  if (explorationStopTimer) {
    clearTimeout(explorationStopTimer);
    explorationStopTimer = null;
  }

  if (mcBot) {
    try {
      mcBot.clearControlStates();
    } catch {}
  }

  exploring = false;
}

function stopMinecraftBot(reason) {
  if (!mcBot) return;

  console.log("PetSiseAI ayrılıyor:", reason);

  stopExploration();

  if (mcCheckInterval) {
    clearInterval(mcCheckInterval);
    mcCheckInterval = null;
  }

  const currentBot = mcBot;
  mcBot = null;

  try {
    currentBot.quit(reason);
  } catch (error) {
    console.error("Bot çıkış hatası:", error.message);
  }
}

function checkRealPlayers() {
  if (!mcBot) return;

  const count = realPlayerCount();
  console.log("Gerçek oyuncu sayısı:", count);

  if (count === 0) {
    stopMinecraftBot("Gerçek oyuncu kalmadı.");
  }
}

function cleanMessage(value) {
  return String(value || "")
    .replace(/§[0-9a-fk-or]/gi, "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\*\*/g, "")
    .trim();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findPlayerByUUID(bot, sender) {
  if (!sender) return null;

  const wanted = String(sender).replace(/-/g, "").toLowerCase();

  for (const [username, player] of Object.entries(bot.players || {})) {
    if (!player || !player.uuid) continue;

    const current = String(player.uuid)
      .replace(/-/g, "")
      .toLowerCase();

    if (current === wanted) return username;
  }

  return null;
}

function extractPlayerMessage(bot, raw) {
  const message = cleanMessage(raw);
  const players = Object.keys(bot.players || {});

  for (const username of players) {
    if (username.toLowerCase() === MC_USERNAME.toLowerCase()) continue;

    const escaped = escapeRegex(username);
    const pattern = new RegExp(
      `(?:^|\\s)${escaped}\\s*(?::|»|>|→|-)\\s*(.+)$`,
      "i"
    );

    const match = message.match(pattern);

    if (match && match[1]) {
      return {
        username,
        message: match[1].trim()
      };
    }
  }

  return null;
}

// Botun kısa süre yürümesini sağlar.
// Bu hareket, sunucunun sohbet anti-spam kontrolüne yardımcı olabilir.
function moveBriefly(bot, duration = 1800) {
  return new Promise(resolve => {
    if (mcBot !== bot || !bot.entity) return resolve();

    try {
      bot.setControlState("forward", true);
    } catch {
      return resolve();
    }

    setTimeout(() => {
      if (mcBot === bot) {
        try {
          bot.clearControlStates();
        } catch {}
      }

      resolve();
    }, duration);
  });
}

// AuthMe girişinden sonra RTP komutunu gönderir.
async function startRTP(bot) {
  if (mcBot !== bot || rtpStarted) return;

  rtpStarted = true;

  console.log("AuthMe sonrası kısa hareket başlıyor...");

  await moveBriefly(bot, 1800);

  if (mcBot !== bot) return;

  await new Promise(resolve => setTimeout(resolve, 2500));

  if (mcBot !== bot) return;

  const oldPosition = bot.entity
    ? bot.entity.position.clone()
    : null;

  console.log("RTP komutu gönderiliyor...");
  bot.chat("/rtp");

  console.log("RTP komutu gönderildi. Işınlanma bekleniyor...");

  // RTP işleminin tamamlanması için bekle.
  await new Promise(resolve => setTimeout(resolve, 10000));

  if (mcBot !== bot) return;

  if (oldPosition && bot.entity) {
    const newPosition = bot.entity.position;
    const distance = oldPosition.distanceTo(newPosition);

    console.log("RTP sonrası konum değişimi:", distance.toFixed(2), "blok");
  }

  console.log("PetSiseAI keşif yürüyüşüne başlıyor!");

  startExploration(bot);
}

// RTP sonrasında rastgele yönlere yürür.
function startExploration(bot) {
  if (mcBot !== bot || exploring) return;

  exploring = true;

  function walkAgain() {
    if (mcBot !== bot || !bot.entity || !exploring) {
      stopExploration();
      return;
    }

    try {
      // Rastgele bir yöne dön.
      const yaw = Math.random() * Math.PI * 2;
      const pitch = 0;

      bot.look(yaw, pitch, true);

      // İleri yürü.
      bot.setControlState("forward", true);

      // Ara sıra koşmadan, kısa süreli keşif.
      const walkDuration = 2500 + Math.floor(Math.random() * 3500);

      explorationStopTimer = setTimeout(() => {
        if (mcBot !== bot) return;

        try {
          bot.clearControlStates();
        } catch {}

        // Biraz bekle, sonra başka yöne dön.
        explorationTimer = setTimeout(() => {
          if (mcBot === bot && exploring) {
            walkAgain();
          }
        }, 1000 + Math.floor(Math.random() * 2000));

      }, walkDuration);

    } catch (error) {
      console.error("Keşif yürüyüşü hatası:", error.message);
      stopExploration();
    }
  }

  walkAgain();
}

async function processPlayerMessage(bot, username, message, source) {
  if (mcBot !== bot || !username || !message) return;

  if (username.toLowerCase() === MC_USERNAME.toLowerCase()) return;

  message = cleanMessage(message);

  if (!message.toLowerCase().includes("petsiseai")) return;

  const now = Date.now();
  const key = `${username.toLowerCase()}:${message.toLowerCase()}`;

  if (now - (recentMessages.get(key) || 0) < 10000) return;

  recentMessages.set(key, now);

  for (const [oldKey, timestamp] of recentMessages.entries()) {
    if (now - timestamp > 30000) {
      recentMessages.delete(oldKey);
    }
  }

  const last = playerCooldowns.get(username) || 0;

  if (now - last < 8000) {
    console.log("Oyuncu bekleme süresinde:", username);
    return;
  }

  playerCooldowns.set(username, now);

  console.log(`MESAJ YAKALANDI [${source}]: ${username}: ${message}`);

  try {
    console.log("Groq API isteği gönderiliyor...");

    const result = await handleChat({
      player: username,
      message
    });

    if (mcBot !== bot || result.ignored || !result.answer) return;

    const answer = String(result.answer)
      .replace(/```[\s\S]*?```/g, "")
      .replace(/[*_`#]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if (!answer) {
      console.log("AI boş cevap döndürdü.");
      return;
    }

    console.log("AI CEVABI:", answer);

    bot.chat(answer.slice(0, 240));

    console.log("Minecraft sohbetine cevap gönderildi.");

  } catch (error) {
    console.error("Minecraft AI cevap hatası:", error.message);

    if (mcBot === bot) {
      bot.chat("Şu anda cevap veremiyorum. Biraz sonra tekrar dene.");
    }
  }
}

function startMinecraftBot() {
  if (!MC_ENABLED) {
    throw new Error("MINECRAFT_BOT_ENABLED true olmalı.");
  }

  if (!MC_PASSWORD) {
    throw new Error("MINECRAFT_PASSWORD eksik.");
  }

  if (mcBot || mcStarting) {
    return {
      success: true,
      message: "Bot zaten çalışıyor veya bağlanıyor."
    };
  }

  mcStarting = true;
  authSent = false;
  rtpStarted = false;
  exploring = false;

  console.log("PetSiseAI Minecraft'a bağlanıyor...");

  let bot;

  try {
    bot = mineflayer.createBot({
      host: MC_HOST,
      port: MC_PORT,
      username: MC_USERNAME,
      auth: "offline"
    });
  } catch (error) {
    mcStarting = false;
    throw error;
  }

  mcBot = bot;

  bot.on("login", () => {
    console.log("Minecraft sunucusuna bağlantı kuruldu.");
    mcStarting = false;
  });

  bot.on("spawn", () => {
    console.log("PetSiseAI dünyaya girdi.");

    if (!authSent) {
      authSent = true;

      setTimeout(() => {
        if (mcBot !== bot) return;

        bot.chat(`/login ${MC_PASSWORD}`);
        console.log("AuthMe giriş komutu gönderildi.");

        // AuthMe girişinden sonra RTP akışını başlat.
        setTimeout(() => {
          if (mcBot === bot) {
            startRTP(bot);
          }
        }, 5000);

      }, 2500);
    }

    setTimeout(() => {
      if (mcBot !== bot) return;

      checkRealPlayers();

      if (!mcCheckInterval) {
        mcCheckInterval = setInterval(() => {
          if (mcBot === bot) checkRealPlayers();
        }, 30000);
      }
    }, 8000);
  });

  bot.on("playerJoined", player => {
    console.log("Oyuncu katıldı:", player.username);
  });

  bot.on("playerLeft", player => {
    console.log("Oyuncu ayrıldı:", player.username);

    setTimeout(() => {
      if (mcBot === bot) checkRealPlayers();
    }, 2000);
  });

  bot.on("chat", (username, message) => {
    console.log("[HAM CHAT]", username, "=>", message);
    processPlayerMessage(bot, username, message, "chat");
  });

  bot.on("messagestr", (message, position, jsonMsg) => {
    console.log("[HAM MESSAGESTR]", {
      message: String(message),
      position: String(position),
      json: jsonMsg ? jsonMsg.toString() : null
    });

    if (String(position) !== "chat") return;

    const parsed = extractPlayerMessage(bot, message);

    if (parsed) {
      processPlayerMessage(
        bot,
        parsed.username,
        parsed.message,
        "messagestr"
      );
    }
  });

  bot.on("message", (jsonMsg, position, sender, verified) => {
    let raw = "";

    try {
      raw = jsonMsg.toString();
    } catch {
      raw = String(jsonMsg);
    }

    console.log("[HAM MESSAGE]", {
      position: String(position),
      sender: sender ? String(sender) : null,
      verified,
      text: raw
    });

    if (String(position) !== "chat") return;

    const username = findPlayerByUUID(bot, sender);

    if (!username) {
      console.log(
        "Mesaj gönderen oyuncu bulunamadı. UUID:",
        String(sender)
      );
      return;
    }

    console.log("Mesaj gönderen oyuncu:", username);

    processPlayerMessage(
      bot,
      username,
      raw,
      "message-uuid"
    );
  });

  bot.on("kicked", reason => {
    console.log("Minecraft bot atıldı:", reason);
  });

  bot.on("error", error => {
    console.error("Minecraft bot hatası:", error.message);
  });

  bot.on("end", reason => {
    console.log(
      "Minecraft bağlantısı kapandı:",
      reason || "Bilinmiyor"
    );

    stopExploration();

    if (mcCheckInterval) {
      clearInterval(mcCheckInterval);
      mcCheckInterval = null;
    }

    if (mcBot === bot) mcBot = null;

    mcStarting = false;
    authSent = false;
    rtpStarted = false;
  });

  return {
    success: true,
    message: "Minecraft bağlantısı başlatıldı."
  };
}

// ----------------------------------
// HTTP API
// ----------------------------------

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  let pathname;

  try {
    pathname = new URL(
      req.url,
      `http://${req.headers.host || "localhost"}`
    ).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return send(res, 400, { error: "Geçersiz adres." });
  }

  if (req.method === "GET" && pathname === "/health") {
    return send(res, 200, {
      online: true,
      name: "PetSiseAI",
      provider: "Groq",
      model: MODEL,
      minecraftBot: mcBot ? "connected" : "disconnected",
      exploring
    });
  }

  if (!authorized(req)) {
    return send(res, 401, { error: "Yetkisiz erişim." });
  }

  try {
    if (req.method === "GET" && pathname === "/bot/status") {
      return send(res, 200, {
        connected: !!mcBot,
        username: MC_USERNAME,
        realPlayers: realPlayerCount(),
        rtpStarted,
        exploring
      });
    }

    if (req.method === "POST" && pathname === "/bot/start") {
      return send(res, 200, startMinecraftBot());
    }

    if (req.method !== "POST") {
      return send(res, 405, {
        error: "Bu yöntem desteklenmiyor."
      });
    }

    const body = await readBody(req);
    let result;

    if (pathname === "/chat") {
      result = await handleChat(body);
    } else if (pathname === "/teach") {
      result = handleTeach(body);
    } else if (pathname === "/approve") {
      result = handleApprove(body);
    } else if (pathname === "/moderate") {
      result = await handleModeration(body);
    } else {
      return send(res, 404, {
        error: "Adres bulunamadı."
      });
    }

    send(res, 200, result);

  } catch (error) {
    console.error(error);
    send(res, 400, {
      error: error.message
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("PetSiseAI hazır!");
  console.log("Yapay zekâ sağlayıcısı: Groq");
  console.log(`Port: ${PORT}`);

  if (MC_ENABLED) {
    try {
      startMinecraftBot();
    } catch (error) {
      console.error(
        "Minecraft başlatma hatası:",
        error.message
      );
    }
  } else {
    console.log("Minecraft botu devre dışı.");
  }
});
