
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mineflayer = require("mineflayer");

const { pathfinder, Movements, goals } =
  require("mineflayer-pathfinder");

const collectBlock = require("mineflayer-collectblock").plugin;
const { Vec3 } = require("vec3");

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
let miningActive = false;
let miningBusy = false;
let miningGeneration = 0;

const playerCooldowns = new Map();
const recentMessages = new Map();

const ORE_NAMES = [
  "coal_ore",
  "deepslate_coal_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore"
];

function realPlayerCount() {
  if (!mcBot) return 0;

  return Object.keys(mcBot.players || {})
    .filter(name => name.toLowerCase() !== MC_USERNAME.toLowerCase())
    .length;
}

function stopMining() {
  miningActive = false;
  miningGeneration++;

  if (mcBot) {
    try {
      mcBot.pathfinder.stop();
    } catch {}
  }
}

function stopMinecraftBot(reason) {
  if (!mcBot) return;

  console.log("PetSiseAI ayrılıyor:", reason);

  stopMining();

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

  for (const username of Object.keys(bot.players || {})) {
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

// ----------------------------------
// GÜVENLİ HAREKET
// ----------------------------------

function configureMovements(bot) {
  const movements = new Movements(bot);

  // Düşme ve tehlikeli hareket risklerini azalt.
  movements.allowParkour = false;
  movements.allow1by1towers = false;
  movements.allowSprinting = false;
  movements.dontCreateFlow = true;
  movements.dontMineUnderFallingBlock = true;

  // Yol bulurken rastgele blok kırmasın.
  movements.canDig = false;

  bot.pathfinder.setMovements(movements);

  if (bot.collectBlock) {
    bot.collectBlock.movements = movements;
  }

  console.log("Güvenli hareket ayarları yüklendi.");
}

// Güvenli zemin kontrolü.
function isSafePosition(bot, x, y, z) {
  const feet = bot.blockAt(new Vec3(x, y, z));
  const head = bot.blockAt(new Vec3(x, y + 1, z));
  const ground = bot.blockAt(new Vec3(x, y - 1, z));

  if (!feet || !head || !ground) return false;

  if (feet.boundingBox !== "empty") return false;
  if (head.boundingBox !== "empty") return false;
  if (ground.boundingBox !== "block") return false;

  const dangerous = [
    "water",
    "flowing_water",
    "lava",
    "flowing_lava",
    "fire",
    "soul_fire",
    "cactus",
    "magma_block"
  ];

  if (
    dangerous.includes(feet.name) ||
    dangerous.includes(head.name) ||
    dangerous.includes(ground.name)
  ) {
    return false;
  }

  return true;
}

// Rastgele ama güvenli bir yürüyüş noktası bul.
function findSafeWalkPosition(bot) {
  if (!bot.entity) return null;

  const origin = bot.entity.position;
  const baseX = Math.floor(origin.x);
  const baseY = Math.floor(origin.y);
  const baseZ = Math.floor(origin.z);

  const candidates = [];

  for (let i = 0; i < 35; i++) {
    const angle = Math.random() * Math.PI * 2;
    const distance = 4 + Math.random() * 10;

    const x = Math.floor(baseX + Math.cos(angle) * distance);
    const z = Math.floor(baseZ + Math.sin(angle) * distance);

    for (const y of [baseY, baseY - 1, baseY + 1]) {
      if (isSafePosition(bot, x, y, z)) {
        candidates.push(new Vec3(x, y, z));
      }
    }
  }

  if (!candidates.length) return null;

  return candidates[Math.floor(Math.random() * candidates.length)];
}

async function safeExplore(bot, generation) {
  if (
    mcBot !== bot ||
    !miningActive ||
    generation !== miningGeneration
  ) {
    return;
  }

  const target = findSafeWalkPosition(bot);

  if (!target) {
    console.log("Güvenli yürüyüş noktası bulunamadı.");
    await new Promise(resolve => setTimeout(resolve, 3000));
    return;
  }

  try {
    console.log(
      "Keşif hedefi:",
      target.x,
      target.y,
      target.z
    );

    await bot.pathfinder.goto(
      new goals.GoalNear(
        target.x,
        target.y,
        target.z,
        1
      )
    );
  } catch (error) {
    console.log("Güvenli yürüyüş iptal:", error.message);
  }
}

// ----------------------------------
// MADEN BULMA VE KAZMA
// ----------------------------------

function getOreIds(bot) {
  const ids = [];

  for (const name of ORE_NAMES) {
    const block = bot.registry.blocksByName[name];

    if (block && typeof block.id === "number") {
      ids.push(block.id);
    }
  }

  return ids;
}

function findNearestOre(bot) {
  if (!bot.entity) return null;

  const ids = getOreIds(bot);

  if (!ids.length) {
    console.log("Bu sürümde maden blokları bulunamadı.");
    return null;
  }

  const positions = bot.findBlocks({
    matching: ids,
    maxDistance: 48,
    count: 30,
    useExtraInfo: block => block && block.name
  });

  if (!positions || !positions.length) return null;

  const blocks = positions
    .map(position => bot.blockAt(position))
    .filter(block => block && ORE_NAMES.includes(block.name));

  blocks.sort((a, b) => {
    const da = bot.entity.position.distanceTo(a.position);
    const db = bot.entity.position.distanceTo(b.position);
    return da - db;
  });

  return blocks[0] || null;
}

function hasMiningPickaxe(bot) {
  return bot.inventory.items().some(item =>
    /_(pickaxe)$/.test(item.name)
  );
}

function getInventorySummary(bot) {
  return bot.inventory.items()
    .map(item => `${item.name} x${item.count}`)
    .join(", ");
}

async function mineOneOre(bot, block, generation) {
  if (mcBot !== bot || generation !== miningGeneration) return;

  console.log(
    "Maden bulundu:",
    block.name,
    block.position
  );

  if (!hasMiningPickaxe(bot)) {
    console.log("Kazma bulunamadı. Madencilik durduruluyor.");
    bot.chat("Madencilik yapamıyorum, kazmam kalmamış!");
    stopMining();
    return;
  }

  try {
    console.log("Madene doğru güvenli yol aranıyor...");

    await bot.collectBlock.collect(block);

    if (mcBot !== bot || generation !== miningGeneration) return;

    console.log("Maden toplandı:", block.name);
    console.log("Envanter:", getInventorySummary(bot));

  } catch (error) {
    console.error("Maden kazma hatası:", error.message);
  }
}

async function miningLoop(bot, generation) {
  if (
    mcBot !== bot ||
    !miningActive ||
    generation !== miningGeneration ||
    miningBusy
  ) {
    return;
  }

  miningBusy = true;

  try {
    const ore = findNearestOre(bot);

    if (ore) {
      await mineOneOre(bot, ore, generation);
    } else {
      console.log("Yakında maden yok. Güvenli keşif yapılıyor...");
      await safeExplore(bot, generation);
    }

  } catch (error) {
    console.error("Madencilik döngüsü hatası:", error.message);

  } finally {
    miningBusy = false;
  }

  if (
    mcBot === bot &&
    miningActive &&
    generation === miningGeneration
  ) {
    setTimeout(() => {
      miningLoop(bot, generation);
    }, 2000);
  }
}

function startMining(bot) {
  if (mcBot !== bot || miningActive) return;

  if (!bot.entity) {
    console.log("Bot henüz dünyada değil.");
    return;
  }

  miningActive = true;
  const generation = ++miningGeneration;

  console.log("Madencilik ve keşif sistemi başlatıldı!");
  console.log("Kazma kontrolü:", hasMiningPickaxe(bot));
  console.log("Envanter:", getInventorySummary(bot));

  miningLoop(bot, generation);
}

// ----------------------------------
// RTP
// ----------------------------------

async function moveBriefly(bot, duration = 1800) {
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

async function startRTP(bot) {
  if (mcBot !== bot || rtpStarted) return;

  rtpStarted = true;

  console.log("RTP öncesi kısa hareket...");

  await moveBriefly(bot, 1800);
  if (mcBot !== bot) return;

  await new Promise(resolve => setTimeout(resolve, 2500));
  if (mcBot !== bot) return;

  const oldPosition = bot.entity.position.clone();

  console.log("RTP komutu gönderiliyor...");
  bot.chat("/rtp");

  await new Promise(resolve => setTimeout(resolve, 10000));
  if (mcBot !== bot) return;

  const distance = oldPosition.distanceTo(bot.entity.position);

  console.log(
    "RTP sonrası konum değişimi:",
    distance.toFixed(2),
    "blok"
  );

  console.log("RTP tamamlandı. Madencilik başlatılıyor!");

  startMining(bot);
}

// ----------------------------------
// SOHBET
// ----------------------------------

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

  if (now - last < 8000) return;

  playerCooldowns.set(username, now);

  console.log(`MESAJ YAKALANDI [${source}]: ${username}: ${message}`);

  try {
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

    if (!answer) return;

    bot.chat(answer.slice(0, 240));

    console.log("AI cevabı gönderildi.");

  } catch (error) {
    console.error("Minecraft AI cevap hatası:", error.message);

    if (mcBot === bot) {
      bot.chat("Şu anda cevap veremiyorum. Biraz sonra tekrar dene.");
    }
  }
}

// ----------------------------------
// BOT BAŞLATMA
// ----------------------------------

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
  miningActive = false;
  miningBusy = false;

  console.log("PetSiseAI Minecraft'a bağlanıyor...");

  let bot;

  try {
    bot = mineflayer.createBot({
      host: MC_HOST,
      port: MC_PORT,
      username: MC_USERNAME,
      auth: "offline"
    });

    bot.loadPlugin(pathfinder);
    bot.loadPlugin(collectBlock);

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

    configureMovements(bot);

    if (!authSent) {
      authSent = true;

      setTimeout(() => {
        if (mcBot !== bot) return;

        bot.chat(`/login ${MC_PASSWORD}`);
        console.log("AuthMe giriş komutu gönderildi.");

        setTimeout(() => {
          if (mcBot === bot) startRTP(bot);
        }, 5000);

      }, 2500);

    } else if (rtpStarted) {
      // Ölüm sonrası yeniden doğarsa keşfe devam et.
      console.log("Yeniden doğdu. Madencilik yeniden başlatılıyor.");

      setTimeout(() => {
        if (mcBot === bot) startMining(bot);
      }, 3000);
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

  bot.on("death", () => {
    console.log("PetSiseAI öldü. Yeniden doğması bekleniyor.");
    stopMining();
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

    if (!username) return;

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

    stopMining();

    if (mcCheckInterval) {
      clearInterval(mcCheckInterval);
      mcCheckInterval = null;
    }

    if (mcBot === bot) mcBot = null;

    mcStarting = false;
    authSent = false;
    rtpStarted = false;
    miningBusy = false;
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
      mining: miningActive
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
        mining: miningActive,
        miningBusy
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
