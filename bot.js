
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mineflayer = require("mineflayer");
const { pathfinder, Movements, goals } = require("mineflayer-pathfinder");
const collectBlock = require("mineflayer-collectblock").plugin;
const { Vec3 } = require("vec3");

const PORT = Number(process.env.PORT || 3000);
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const ACCESS_TOKEN = process.env.PETSISE_TOKEN;
const MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const MC_HOST = process.env.MINECRAFT_HOST || "hyatuk12.aternos.me";
const MC_PORT = Number(process.env.MINECRAFT_PORT || 42737);
const MC_USERNAME = process.env.MINECRAFT_USERNAME || "PetSiseAI";
const MC_PASSWORD = process.env.MINECRAFT_PASSWORD;

const AUTO_START = process.env.MINECRAFT_BOT_ENABLED === "true";

const MEMORY_FILE = path.join(__dirname, "memory.json");
const BASE_FILE = path.join(__dirname, "base.json");

const MAX_CHAT_LENGTH = 240;
const EXPERIENCE_LIMIT = 500;
const PROTECTED = ["bkankkaan", "osuranta6731"];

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
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, file);
}

const memory = readJson(MEMORY_FILE, {
  experiences: [],
  learnedRules: [],
  playerProfiles: {},
  notes: []
});

const base = readJson(BASE_FILE, {
  location: null,
  stage: "searching",
  rooms: [],
  lastBuild: null
});

memory.experiences ||= [];
memory.learnedRules ||= [];
memory.playerProfiles ||= {};
memory.notes ||= [];

function saveMemory() {
  writeJson(MEMORY_FILE, memory);
}

function saveBase() {
  writeJson(BASE_FILE, base);
}

function remember(type, detail, success = true) {
  memory.experiences.push({
    id: crypto.randomUUID(),
    type,
    detail: String(detail).slice(0, 500),
    success,
    date: new Date().toISOString()
  });

  memory.experiences = memory.experiences.slice(-EXPERIENCE_LIMIT);
  saveMemory();
}

function profile(username) {
  const key = username.toLowerCase();

  memory.playerProfiles[key] ||= {
    name: username,
    requests: 0,
    notes: [],
    lastSeen: null
  };

  memory.playerProfiles[key].lastSeen = new Date().toISOString();
  return memory.playerProfiles[key];
}

async function askAI(messages, jsonMode = false) {
  const payload = {
    model: MODEL,
    messages,
    temperature: 0.35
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
    throw new Error(result.error?.message || "Groq bağlantı hatası.");
  }

  return result.choices?.[0]?.message?.content || "";
}

function knowledge() {
  return [
    ...memory.learnedRules.slice(-30),
    ...memory.experiences.slice(-15).map(
      x => `${x.type}: ${x.detail}`
    )
  ].join("\n");
}

function systemPrompt() {
  return `
Sen PetSiseAI ULTRA 200'sün.
NOVA NW Minecraft sunucusunda yaşayan bir yapay zekâ yardımcısısın.

Kişiliğin:
- Türkçe konuş.
- Samimi, akıllı ve yardımsever ol.
- Yapmadığın işlemi yaptım deme.
- Kaynaklarını koru.
- Oyunculara yardım et.
- Kurucuların emirlerine öncelik ver.
- Yeraltı üssünü zamanla geliştirmeyi hedefle.

Öğrenilmiş bilgiler:
${knowledge()}

Yeraltı üssü durumu:
${JSON.stringify(base)}
`;
}

// ---------------- MINECRAFT ----------------

let bot = null;
let starting = false;
let miningActive = false;
let miningBusy = false;
let generation = 0;
let chatTime = 0;
let lastNoPickaxeWarning = 0;
let followTarget = null;
let currentGoal = "survival";
let autonomous = true;
let authenticated = false;
let rtpDone = false;

let reconnectTimer = null;
let reconnectDelay = 15000;
let manuallyStopped = false;

const playerCooldown = new Map();
const recentMessages = new Map();

const ORES = [
  "coal_ore", "deepslate_coal_ore",
  "iron_ore", "deepslate_iron_ore",
  "copper_ore", "deepslate_copper_ore",
  "gold_ore", "deepslate_gold_ore",
  "redstone_ore", "deepslate_redstone_ore",
  "lapis_ore", "deepslate_lapis_ore",
  "diamond_ore", "deepslate_diamond_ore",
  "emerald_ore", "deepslate_emerald_ore"
];

const HOSTILES = [
  "zombie", "skeleton", "creeper", "spider",
  "witch", "drowned", "husk", "stray",
  "pillager", "cave_spider", "phantom"
];

function say(text) {
  if (!bot) return;

  const now = Date.now();
  if (now - chatTime < 3000) return;

  chatTime = now;

  try {
    bot.chat(String(text).slice(0, MAX_CHAT_LENGTH));
  } catch {}
}

function realPlayerCount() {
  if (!bot) return 0;

  return Object.keys(bot.players || {}).filter(
    name => name.toLowerCase() !== MC_USERNAME.toLowerCase()
  ).length;
}

function hasPickaxe() {
  return bot.inventory.items().some(item =>
    /^(wooden|stone|iron|golden|diamond|netherite)_pickaxe$/.test(item.name)
  );
}

function getPickaxe() {
  return bot.inventory.items().find(item =>
    /^(wooden|stone|iron|golden|diamond|netherite)_pickaxe$/.test(item.name)
  );
}

function inventoryText() {
  return bot.inventory.items()
    .map(item => `${item.name} x${item.count}`)
    .join(", ") || "Boş";
}

function stopMining(reason = "Durduruldu") {
  miningActive = false;
  generation++;

  try {
    bot?.pathfinder.stop();
    bot?.clearControlStates();
  } catch {}

  console.log("Hareket durduruldu:", reason);
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (!AUTO_START || manuallyStopped || bot || starting) return;
  if (reconnectTimer) return;

  const delay = reconnectDelay;

  console.log(`${Math.round(delay / 1000)} saniye sonra yeniden bağlanılacak.`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;

    if (manuallyStopped || bot || starting) return;

    try {
      startMinecraftBot();
    } catch (error) {
      console.error("Yeniden bağlantı başlatılamadı:", error.message);
      scheduleReconnect();
    }
  }, delay);

  reconnectDelay = Math.min(reconnectDelay * 2, 60000);
}

function stopBot(reason = "Normal çıkış") {
  manuallyStopped = true;
  clearReconnect();

  if (!bot) {
    starting = false;
    stopMining(reason);
    return;
  }

  const oldBot = bot;
  bot = null;

  stopMining(reason);

  try {
    oldBot.quit(reason);
  } catch {}

  console.log("PetSiseAI ayrıldı:", reason);
}

function configureMovements() {
  const movements = new Movements(bot);

  movements.allowParkour = false;
  movements.allow1by1towers = false;
  movements.allowSprinting = false;
  movements.canDig = true;
  movements.dontMineUnderFallingBlock = true;

  bot.pathfinder.setMovements(movements);

  if (bot.collectBlock) {
    bot.collectBlock.movements = movements;
  }
}

function findNearestOre() {
  if (!bot?.entity) return null;

  const ids = ORES
    .map(name => bot.registry.blocksByName[name]?.id)
    .filter(id => typeof id === "number");

  if (!ids.length) return null;

  const positions = bot.findBlocks({
    matching: ids,
    maxDistance: 24,
    count: 15
  });

  const blocks = positions
    .map(pos => bot.blockAt(pos))
    .filter(block => block && ORES.includes(block.name));

  blocks.sort((a, b) =>
    bot.entity.position.distanceTo(a.position) -
    bot.entity.position.distanceTo(b.position)
  );

  return blocks[0] || null;
}

async function mineOre(block, currentGeneration) {
  if (!bot || !miningActive) return;

  if (!hasPickaxe()) {
    if (Date.now() - lastNoPickaxeWarning > 60000) {
      say("Kazmam yok. Madenciliği duraklatıyorum.");
      lastNoPickaxeWarning = Date.now();
    }

    currentGoal = "need_pickaxe";
    stopMining("Kazma bulunamadı");
    remember("madencilik", "Kazma yok; görev duraklatıldı.", false);
    return;
  }

  const pickaxe = getPickaxe();

  try {
    await bot.equip(pickaxe, "hand");

    if (!bot || currentGeneration !== generation) return;

    await bot.collectBlock.collect(block);

    if (!bot || currentGeneration !== generation) return;

    remember("madencilik", `${block.name} toplandı.`, true);
    console.log("Maden toplandı:", block.name);
  } catch (error) {
    console.error("Madencilik hatası:", error.message);
    remember("madencilik", error.message, false);
  }
}

function nearestHostile() {
  if (!bot?.entity) return null;

  return Object.values(bot.entities || {})
    .filter(entity =>
      entity.position &&
      HOSTILES.some(name => String(entity.name || "").includes(name)) &&
      bot.entity.position.distanceTo(entity.position) < 8
    )
    .sort((a, b) =>
      bot.entity.position.distanceTo(a.position) -
      bot.entity.position.distanceTo(b.position)
    )[0] || null;
}

async function escapeHostile(mob) {
  if (!mob || !bot?.entity) return;

  const pos = bot.entity.position;
  const dx = pos.x - mob.position.x;
  const dz = pos.z - mob.position.z;
  const length = Math.max(1, Math.sqrt(dx * dx + dz * dz));

  const x = Math.floor(pos.x + dx / length * 10);
  const z = Math.floor(pos.z + dz / length * 10);

  try {
    await bot.pathfinder.goto(new goals.GoalXZ(x, z));
    remember("hayatta kalma", "Tehlikeden uzaklaşıldı.");
  } catch (error) {
    remember("hayatta kalma", error.message, false);
  }
}

async function eatFood() {
  if (!bot || bot.food > 13) return;

  const food = bot.inventory.items().find(item =>
    /bread|cooked|apple|carrot|potato|beef|porkchop|chicken|mutton|rabbit|stew|cod|salmon/.test(item.name)
  );

  if (!food) return;

  try {
    await bot.equip(food, "hand");
    await bot.consume();
    remember("yemek", `${food.name} yendi.`);
  } catch (error) {
    console.log("Yemek hatası:", error.message);
  }
}

// ---------------- YERALTI ÜSSÜ ----------------

function safeBaseArea(position) {
  if (!bot) return false;

  const x = Math.floor(position.x);
  const y = Math.floor(position.y);
  const z = Math.floor(position.z);

  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      const floor = bot.blockAt(new Vec3(x + dx, y - 1, z + dz));
      const feet = bot.blockAt(new Vec3(x + dx, y, z + dz));
      const head = bot.blockAt(new Vec3(x + dx, y + 1, z + dz));

      if (!floor || !feet || !head) return false;

      if (floor.boundingBox !== "block") return false;
      if (feet.boundingBox !== "empty") return false;
      if (head.boundingBox !== "empty") return false;

      const danger = [
        "lava", "water", "fire", "cactus",
        "magma_block", "powder_snow"
      ];

      if (
        danger.includes(floor.name) ||
        danger.includes(feet.name) ||
        danger.includes(head.name)
      ) return false;
    }
  }

  return true;
}

function findBaseSite() {
  if (!bot?.entity) return null;

  const origin = bot.entity.position;
  const candidates = [];

  for (let i = 0; i < 30; i++) {
    const angle = Math.random() * Math.PI * 2;
    const distance = 4 + Math.random() * 12;

    const x = Math.floor(origin.x + Math.cos(angle) * distance);
    const z = Math.floor(origin.z + Math.sin(angle) * distance);
    const y = Math.floor(origin.y);

    const pos = new Vec3(x, y, z);

    if (safeBaseArea(pos)) candidates.push(pos);
  }

  if (!candidates.length) return null;

  candidates.sort((a, b) =>
    origin.distanceTo(a) - origin.distanceTo(b)
  );

  return candidates[0];
}

async function searchBaseSite() {
  if (!bot?.entity) return;

  if (base.location) {
    console.log("Kayıtlı üs konumu:", base.location);
    return;
  }

  const site = findBaseSite();

  if (!site) {
    console.log("Şimdilik güvenli üs alanı bulunamadı.");
    remember("üs", "Güvenli yeraltı alanı bulunamadı.", false);
    return;
  }

  base.location = {
    x: site.x,
    y: site.y,
    z: site.z
  };

  base.stage = "site_found";
  saveBase();

  remember("üs", `Üs için güvenli alan bulundu: ${site.x}, ${site.y}, ${site.z}`);
  console.log("Üs alanı kaydedildi:", base.location);
}

// ---------------- OYUN DÖNGÜSÜ ----------------

async function autonomousStep(currentGeneration) {
  if (!bot || !miningActive) return;
  if (currentGeneration !== generation) return;

  const hostile = nearestHostile();

  if (hostile) {
    await escapeHostile(hostile);
    return;
  }

  if (bot.health <= 8) {
    console.log("Can düşük. Güvenli kalınıyor.");
    return;
  }

  await eatFood();

  if (!bot || !miningActive) return;

  if (followTarget) {
    const player = bot.players[followTarget]?.entity;

    if (player) {
      bot.pathfinder.setGoal(new goals.GoalFollow(player, 2), true);
    }

    return;
  }

  if (currentGoal === "base") {
    await searchBaseSite();
    return;
  }

  const ore = findNearestOre();

  if (ore) {
    currentGoal = "mine";
    await mineOre(ore, currentGeneration);
    return;
  }

  if (!base.location) {
    currentGoal = "base";
    await searchBaseSite();
  }
}

async function miningLoop(currentGeneration) {
  if (!bot || !miningActive || miningBusy) return;
  if (currentGeneration !== generation) return;

  miningBusy = true;

  try {
    if (autonomous) {
      await autonomousStep(currentGeneration);
    }
  } catch (error) {
    console.error("Otonom sistem hatası:", error.message);
    remember("otonom sistem", error.message, false);
  }

  miningBusy = false;

  if (bot && miningActive && currentGeneration === generation) {
    setTimeout(() => miningLoop(currentGeneration), 5000);
  }
}

function startLife() {
  if (!bot || miningActive || !bot.entity) return;

  miningActive = true;
  const currentGeneration = ++generation;

  console.log("PetSiseAI yaşam sistemi başladı.");
  miningLoop(currentGeneration);
}

// ---------------- OYUNCU KOMUTLARI ----------------

async function playerIntent(username, message) {
  const result = await askAI([
    {
      role: "system",
      content: `
Minecraft oyuncu isteklerini JSON olarak sınıflandır.
Şema:
{"action":"chat|mine|explore|follow|stop|resume|status|base","target":"","reply":""}

mine: maden kaz.
explore: keşfet.
follow: oyuncuyu takip et.
stop: dur.
resume: devam et.
status: durum bildir.
base: yeraltı üssü hedefi.

Sadece JSON döndür.
`
    },
    { role: "user", content: `${username}: ${message}` }
  ], true);

  const parsed = JSON.parse(result);

  const allowed = [
    "chat", "mine", "explore", "follow",
    "stop", "resume", "status", "base"
  ];

  if (!allowed.includes(parsed.action)) parsed.action = "chat";

  return parsed;
}

async function handlePlayerMessage(username, message) {
  if (!bot || !message) return;
  if (username.toLowerCase() === MC_USERNAME.toLowerCase()) return;

  const clean = String(message)
    .replace(/§[0-9a-fk-or]/gi, "")
    .trim();

  if (!clean.toLowerCase().includes("petsiseai")) return;

  const now = Date.now();
  const key = username.toLowerCase() + ":" + clean.toLowerCase();

  if (now - (recentMessages.get(key) || 0) < 10000) return;
  if (now - (playerCooldown.get(username) || 0) < 2500) return;

  recentMessages.set(key, now);
  playerCooldown.set(username, now);

  for (const [oldKey, time] of recentMessages) {
    if (now - time > 30000) recentMessages.delete(oldKey);
  }

  try {
    const intent = await playerIntent(username, clean);
    const player = profile(username);
    player.requests++;

    let answer = "";

    switch (intent.action) {
      case "mine":
        autonomous = true;
        followTarget = null;
        currentGoal = "mine";
        startLife();
        answer = "Maden aramaya başlıyorum! ⛏️";
        break;

      case "explore":
        autonomous = true;
        followTarget = null;
        currentGoal = "explore";
        startLife();
        answer = "Keşif görevine hazırlanıyorum!";
        break;

      case "follow":
        if (!intent.target) {
          answer = "Kimi takip etmemi istiyorsun?";
          break;
        }

        followTarget = intent.target;
        autonomous = true;
        startLife();
        answer = `${intent.target} oyuncusunu takip edeceğim.`;
        break;

      case "base":
        autonomous = true;
        followTarget = null;
        currentGoal = "base";
        startLife();
        answer = "Yeraltı üssüm için güvenli alan arıyorum!";
        break;

      case "stop":
        stopMining("Oyuncu isteği");
        autonomous = false;
        followTarget = null;
        answer = "Tamam, durdum.";
        break;

      case "resume":
        autonomous = true;
        followTarget = null;
        currentGoal = "survival";
        startLife();
        answer = "Yaşamıma devam ediyorum!";
        break;

      case "status":
        answer =
          `Can: ${bot.health}/20. Açlık: ${bot.food}/20. ` +
          `Hedef: ${currentGoal}. Envanter: ${inventoryText()}`;
        break;

      default:
        answer = await askAI([
          { role: "system", content: systemPrompt() },
          { role: "user", content: `${username}: ${clean}` }
        ]);
    }

    if (answer) say(answer);
    saveMemory();

  } catch (error) {
    console.error("Oyuncu mesajı hatası:", error.message);
    say("Biraz zorlandım. Tekrar dener misin?");
  }
}

// ---------------- BAĞLANTI ----------------

function startMinecraftBot() {
  if (bot || starting) {
    return { success: true, message: "Bot zaten bağlı veya bağlanıyor." };
  }

  if (!MC_PASSWORD) {
    throw new Error("MINECRAFT_PASSWORD eksik.");
  }

  manuallyStopped = false;
  clearReconnect();

  starting = true;
  authenticated = false;
  rtpDone = false;

  console.log("Minecraft bağlantısı başlatılıyor...");

  let newBot;

  try {
    newBot = mineflayer.createBot({
      host: MC_HOST,
      port: MC_PORT,
      username: MC_USERNAME,
      auth: "offline"
    });
  } catch (error) {
    starting = false;
    console.error("Bot oluşturulamadı:", error.message);
    scheduleReconnect();
    throw error;
  }

  bot = newBot;

  newBot.loadPlugin(pathfinder);
  newBot.loadPlugin(collectBlock);

  newBot.on("login", () => {
    starting = false;
    reconnectDelay = 15000;
    console.log("Minecraft bağlantısı başarılı.");
  });

  newBot.on("spawn", () => {
    if (bot !== newBot) return;

    configureMovements();

    if (!authenticated) {
      authenticated = true;

      setTimeout(() => {
        if (bot !== newBot) return;

        newBot.chat(`/login ${MC_PASSWORD}`);

        setTimeout(() => {
          if (bot !== newBot || rtpDone) return;

          rtpDone = true;
          newBot.chat("/rtp");

          setTimeout(() => {
            if (bot === newBot) startLife();
          }, 10000);

        }, 5000);

      }, 2500);
    }
  });

  newBot.on("chat", (username, message) => {
    handlePlayerMessage(username, message);
  });

  newBot.on("death", () => {
    stopMining("Öldü");
    remember("hayatta kalma", "PetSiseAI öldü.", false);
  });

  newBot.on("playerJoined", player => {
    profile(player.username);
    saveMemory();
    console.log("Oyuncu katıldı:", player.username);
  });

  newBot.on("error", error => {
    console.error("Minecraft hatası:", error.message);
  });

  newBot.on("kicked", reason => {
    console.log("Sunucudan atıldı:", reason);
  });

  newBot.on("end", reason => {
    console.log("Bağlantı kapandı:", reason);

    stopMining("Bağlantı kapandı");

    if (bot === newBot) bot = null;

    starting = false;
    authenticated = false;
    rtpDone = false;
    miningBusy = false;

    if (!manuallyStopped && AUTO_START) {
      scheduleReconnect();
    }
  });

  return {
    success: true,
    message: "PetSiseAI bağlantısı başlatıldı."
  };
}

// ---------------- HTTP API ----------------

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8"
  });

  res.end(JSON.stringify(data));
}

function authorized(req) {
  const value = req.headers.authorization || "";
  const expected = `Bearer ${ACCESS_TOKEN}`;

  const a = Buffer.from(value);
  const b = Buffer.from(expected);

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", chunk => {
      body += chunk;

      if (body.length > 20000) {
        reject(new Error("İstek çok büyük."));
        req.destroy();
      }
    });

    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Geçersiz JSON."));
      }
    });

    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(
    req.url,
    `http://${req.headers.host || "localhost"}`
  ).pathname;

  if (req.method === "GET" && pathname === "/health") {
    return send(res, 200, {
      online: true,
      minecraft: !!bot,
      starting,
      autoStart: AUTO_START,
      mining: miningActive,
      goal: currentGoal,
      base
    });
  }

  if (!authorized(req)) {
    return send(res, 401, { error: "Yetkisiz erişim." });
  }

  try {
    if (req.method === "GET" && pathname === "/bot/status") {
      return send(res, 200, {
        connected: !!bot,
        starting,
        autoStart: AUTO_START,
        mining: miningActive,
        goal: currentGoal,
        players: realPlayerCount(),
        health: bot?.health ?? null,
        food: bot?.food ?? null,
        inventory: bot ? inventoryText() : null,
        base
      });
    }

    if (req.method === "GET" && pathname === "/memory") {
      return send(res, 200, memory);
    }

    if (req.method === "POST") {
      const body = await readBody(req);

      if (pathname === "/bot/start") {
        manuallyStopped = false;
        return send(res, 200, startMinecraftBot());
      }

      if (pathname === "/bot/stop") {
        stopBot("Yönetici isteği");
        return send(res, 200, { success: true });
      }

      if (pathname === "/learn") {
        const text = String(body.text || "").trim().slice(0, 500);

        if (!text) throw new Error("Bilgi boş.");

        memory.learnedRules.push(text);
        memory.learnedRules = memory.learnedRules.slice(-100);

        remember("öğrenme", text);
        return send(res, 200, { success: true });
      }

      if (pathname === "/chat") {
        const player = String(body.player || "Oyuncu");
        const message = String(body.message || "");

        const answer = await askAI([
          { role: "system", content: systemPrompt() },
          { role: "user", content: `${player}: ${message}` }
        ]);

        return send(res, 200, { answer });
      }
    }

    return send(res, 404, { error: "Adres bulunamadı." });

  } catch (error) {
    console.error(error);
    return send(res, 400, { error: error.message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("PetSiseAI ULTRA 200 hazır!");
  console.log("Groq:", MODEL);

  if (AUTO_START) {
    console.log("Render deploy: Minecraft bağlantısı başlatılıyor...");

    try {
      startMinecraftBot();
    } catch (error) {
      console.error("Otomatik bağlantı hatası:", error.message);
      scheduleReconnect();
    }
  } else {
    console.log("MINECRAFT_BOT_ENABLED true değil; otomatik bağlantı kapalı.");
  }
});
