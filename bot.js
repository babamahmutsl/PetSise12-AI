
from pathlib import Path

code = r'''const http = require("http");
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

const MC_ENABLED = process.env.MINECRAFT_BOT_ENABLED === "true";
const MC_HOST = process.env.MINECRAFT_HOST || "hyatuk12.aternos.me";
const MC_PORT = Number(process.env.MINECRAFT_PORT || 42737);
const MC_USERNAME = process.env.MINECRAFT_USERNAME || "PetSiseAI";
const MC_PASSWORD = process.env.MINECRAFT_PASSWORD;

const CONFIG_FILE = path.join(__dirname, "sunucu_bilgileri.json");
const MEMORY_FILE = path.join(__dirname, "memory.json");
const EXPERIENCE_LIMIT = 500;
const MAX_CHAT_LENGTH = 240;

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
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(temp, file);
}

const config = readJson(CONFIG_FILE, {});
const memory = readJson(MEMORY_FILE, {
  approved: [],
  pending: [],
  reports: [],
  experiences: [],
  playerProfiles: {},
  learnedRules: [],
  goalsCompleted: 0
});

memory.approved ||= [];
memory.pending ||= [];
memory.reports ||= [];
memory.experiences ||= [];
memory.playerProfiles ||= {};
memory.learnedRules ||= [];
memory.goalsCompleted ||= 0;

function saveMemory() {
  writeJson(MEMORY_FILE, memory);
}

function rememberExperience(type, detail, success = true, extra = {}) {
  memory.experiences.push({
    id: crypto.randomUUID(),
    type,
    detail: String(detail || "").slice(0, 500),
    success: Boolean(success),
    extra,
    createdAt: new Date().toISOString()
  });

  if (memory.experiences.length > EXPERIENCE_LIMIT) {
    memory.experiences.splice(0, memory.experiences.length - EXPERIENCE_LIMIT);
  }

  saveMemory();
}

function playerProfile(name) {
  const key = String(name || "Oyuncu").toLowerCase();
  memory.playerProfiles[key] ||= {
    name: String(name || "Oyuncu"),
    requests: 0,
    lastSeen: null,
    notes: []
  };
  memory.playerProfiles[key].lastSeen = new Date().toISOString();
  return memory.playerProfiles[key];
}

function send(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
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
    temperature: 0.35
  };

  if (jsonMode) payload.response_format = { type: "json_object" };

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error?.message || "Groq API bağlantı hatası.");
  }

  return result.choices?.[0]?.message?.content || "";
}

function knowledgeText() {
  const approved = memory.approved.slice(-80).map(item => `- ${item.text}`);
  const learned = memory.learnedRules.slice(-40).map(item => `- ${item}`);
  const experiences = memory.experiences.slice(-20).map(item =>
    `- ${item.success ? "Başarılı" : "Başarısız"} ${item.type}: ${item.detail}`
  );
  return [...approved, ...learned, ...experiences].join("\n") || "Henüz öğrenilmiş bilgi yok.";
}

function systemPrompt() {
  return `
Sen PetSiseAI adlı Türkçe Minecraft sunucu yapay zekâsısın.
Sunucu bilgileri: ${JSON.stringify(config)}
Kalıcı hafızandan bilgiler:
${knowledgeText()}

Kurallar:
- Türkçe, samimi ve kısa konuş.
- Yapmadığın işlemi yaptım deme.
- Oyunculardan şifre veya özel bilgi isteme.
- Sunucu kurallarına ve yetkilere uy.
- Hafızadaki bilgileri kullan ama emin olmadığın şeyi kesinmiş gibi söyleme.
- Minecraft sohbetine uygun cevap ver.
`;
}

async function handleChat(body) {
  const player = String(body.player || "Oyuncu").slice(0, 32);
  const message = String(body.message || "").slice(0, 2000);
  if (!message.toLowerCase().includes("petsiseai")) return { ignored: true };

  const profile = playerProfile(player);
  profile.requests++;
  saveMemory();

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
  return { success: true, id: item.id, message: "Bilgi admin onayına gönderildi." };
}

function handleApprove(body) {
  const index = memory.pending.findIndex(item => item.id === body.id);
  if (index === -1) throw new Error("Bekleyen bilgi bulunamadı.");

  const item = memory.pending.splice(index, 1)[0];
  item.status = "approved";
  item.approvedAt = new Date().toISOString();
  memory.approved.push(item);
  saveMemory();
  return { success: true, message: "Bilgi hafızaya kaydedildi." };
}

async function handleModeration(body) {
  const target = String(body.target || "").slice(0, 32);
  const evidence = String(body.evidence || "").slice(0, 3000);
  if (!target || !evidence) throw new Error("Oyuncu ve kanıt gerekli.");

  const protectedPlayers = ["bkank_kaan", "osuranta6731"];
  if (protectedPlayers.includes(target.toLowerCase())) {
    throw new Error("Kurucu ve admin hesapları korunuyor.");
  }

  const result = await askAI([
    {
      role: "system",
      content: `Sen PetSiseAI moderatörüsün. Sunucu kuralları: ${JSON.stringify(config.kurallar || [])}
Yalnızca JSON döndür: {"action":"none","reason":"...","rule":"...","evidence":"...","confidence":0.0,"durationSeconds":300}
Mute, kick ve ban yalnızca öneridir. Hiçbir cezayı kendin uygulama. Kanıtsız ceza verme.`
    },
    { role: "user", content: `Oyuncu: ${target}\nKanıt: ${evidence}` }
  ], true);

  const decision = JSON.parse(result);
  if (!["none", "warn", "mute", "kick", "ban"].includes(decision.action)) {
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
  return { success: true, report, message: "Moderasyon değerlendirmesi tamamlandı." };
}

// -------------------- MINECRAFT AI --------------------

let mcBot = null;
let mcCheckInterval = null;
let mcStarting = false;
let authSent = false;
let rtpStarted = false;
let miningActive = false;
let miningBusy = false;
let miningGeneration = 0;
let autonomousMode = true;
let currentGoal = "survival";
let followTarget = null;
let actionQueue = Promise.resolve();

const playerCooldowns = new Map();
const recentMessages = new Map();

const ORE_NAMES = [
  "coal_ore", "deepslate_coal_ore",
  "iron_ore", "deepslate_iron_ore",
  "copper_ore", "deepslate_copper_ore",
  "gold_ore", "deepslate_gold_ore",
  "redstone_ore", "deepslate_redstone_ore",
  "lapis_ore", "deepslate_lapis_ore",
  "diamond_ore", "deepslate_diamond_ore",
  "emerald_ore", "deepslate_emerald_ore"
];

const HOSTILE_NAMES = [
  "zombie", "skeleton", "creeper", "spider", "witch",
  "enderman", "drowned", "husk", "stray", "pillager",
  "cave_spider", "phantom", "slime", "magma_cube"
];

function realPlayerCount() {
  if (!mcBot) return 0;
  return Object.keys(mcBot.players || {})
    .filter(name => name.toLowerCase() !== MC_USERNAME.toLowerCase()).length;
}

function stopMining(reason = "Durduruldu") {
  miningActive = false;
  miningGeneration++;
  if (mcBot) {
    try {
      mcBot.pathfinder.stop();
      mcBot.clearControlStates();
    } catch {}
  }
  console.log("AI hareketi durduruldu:", reason);
}

function stopMinecraftBot(reason) {
  if (!mcBot) return;
  console.log("PetSiseAI ayrılıyor:", reason);
  stopMining(reason);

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

  // Aternos kuralı/isteği: gerçek oyuncu kalmayınca bot çıkar.
  if (count === 0) stopMinecraftBot("Gerçek oyuncu kalmadı.");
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
    if (!player?.uuid) continue;
    const current = String(player.uuid).replace(/-/g, "").toLowerCase();
    if (current === wanted) return username;
  }
  return null;
}

function extractPlayerMessage(bot, raw) {
  const message = cleanMessage(raw);
  for (const username of Object.keys(bot.players || {})) {
    if (username.toLowerCase() === MC_USERNAME.toLowerCase()) continue;
    const pattern = new RegExp(
      `(?:^|\\s)${escapeRegex(username)}\\s*(?::|»|>|→|-)\\s*(.+)$`, "i"
    );
    const match = message.match(pattern);
    if (match?.[1]) return { username, message: match[1].trim() };
  }
  return null;
}

function configureMovements(bot) {
  const movements = new Movements(bot);
  movements.allowParkour = false;
  movements.allow1by1towers = false;
  movements.allowSprinting = false;
  movements.dontCreateFlow = true;
  movements.dontMineUnderFallingBlock = true;
  movements.canDig = false;
  bot.pathfinder.setMovements(movements);
  if (bot.collectBlock) bot.collectBlock.movements = movements;
  console.log("Güvenli hareket ayarları yüklendi.");
}

function isSafePosition(bot, x, y, z) {
  const feet = bot.blockAt(new Vec3(x, y, z));
  const head = bot.blockAt(new Vec3(x, y + 1, z));
  const ground = bot.blockAt(new Vec3(x, y - 1, z));
  if (!feet || !head || !ground) return false;
  if (feet.boundingBox !== "empty" || head.boundingBox !== "empty") return false;
  if (ground.boundingBox !== "block") return false;

  const dangerous = [
    "water", "flowing_water", "lava", "flowing_lava",
    "fire", "soul_fire", "cactus", "magma_block", "powder_snow"
  ];
  return ![feet.name, head.name, ground.name].some(name => dangerous.includes(name));
}

function findSafeWalkPosition(bot) {
  if (!bot.entity) return null;
  const origin = bot.entity.position;
  const baseX = Math.floor(origin.x);
  const baseY = Math.floor(origin.y);
  const baseZ = Math.floor(origin.z);
  const candidates = [];

  for (let i = 0; i < 45; i++) {
    const angle = Math.random() * Math.PI * 2;
    const distance = 4 + Math.random() * 9;
    const x = Math.floor(baseX + Math.cos(angle) * distance);
    const z = Math.floor(baseZ + Math.sin(angle) * distance);

    for (const y of [baseY, baseY - 1, baseY + 1]) {
      if (isSafePosition(bot, x, y, z)) candidates.push(new Vec3(x, y, z));
    }
  }

  if (!candidates.length) return null;
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function getOreIds(bot) {
  return ORE_NAMES
    .map(name => bot.registry.blocksByName[name]?.id)
    .filter(id => typeof id === "number");
}

function findNearestOre(bot) {
  if (!bot.entity) return null;
  const ids = getOreIds(bot);
  if (!ids.length) return null;

  const positions = bot.findBlocks({
    matching: ids,
    maxDistance: 32,
    count: 25
  });

  if (!positions?.length) return null;

  const blocks = positions
    .map(position => bot.blockAt(position))
    .filter(block => block && ORE_NAMES.includes(block.name));

  blocks.sort((a, b) =>
    bot.entity.position.distanceTo(a.position) -
    bot.entity.position.distanceTo(b.position)
  );
  return blocks[0] || null;
}

function hasMiningPickaxe(bot) {
  return bot.inventory.items().some(item => /_(wooden|stone|iron|golden|diamond|netherite)_?pickaxe$/.test(item.name));
}

function getInventorySummary(bot) {
  return bot.inventory.items()
    .map(item => `${item.name} x${item.count}`)
    .join(", ") || "Envanter boş";
}

function inventoryCount(bot, suffix) {
  return bot.inventory.items()
    .filter(item => item.name.endsWith(suffix))
    .reduce((sum, item) => sum + item.count, 0);
}

async function safeExplore(bot, generation) {
  if (mcBot !== bot || !miningActive || generation !== miningGeneration) return;
  const target = findSafeWalkPosition(bot);

  if (!target) {
    console.log("Güvenli keşif noktası bulunamadı.");
    rememberExperience("keşif", "Yakında güvenli yürüyüş noktası bulunamadı.", false);
    await new Promise(resolve => setTimeout(resolve, 2500));
    return;
  }

  try {
    console.log("Keşif hedefi:", target.x, target.y, target.z);
    await bot.pathfinder.goto(new goals.GoalNear(target.x, target.y, target.z, 1));
    rememberExperience("keşif", `Güvenli bölgeye ulaştı: ${target.x}, ${target.y}, ${target.z}`, true);
  } catch (error) {
    console.log("Keşif yolu tamamlanamadı:", error.message);
    rememberExperience("keşif", error.message, false);
  }
}

async function mineOneOre(bot, block, generation) {
  if (mcBot !== bot || generation !== miningGeneration) return;
  console.log("Maden bulundu:", block.name, block.position);

  if (!hasMiningPickaxe(bot)) {
    bot.chat("Kazmam yok, madenciliğe devam edemiyorum!");
    rememberExperience("madencilik", "Kazma olmadığı için maden kazılamadı.", false);
    currentGoal = "survival";
    return;
  }

  try {
    await bot.collectBlock.collect(block);
    if (mcBot !== bot || generation !== miningGeneration) return;
    console.log("Maden toplandı:", block.name);
    console.log("Envanter:", getInventorySummary(bot));
    rememberExperience("madencilik", `${block.name} başarıyla kazıldı ve toplandı.`, true);
  } catch (error) {
    console.error("Maden kazma hatası:", error.message);
    rememberExperience("madencilik", `${block.name}: ${error.message}`, false);
  }
}

function nearestHostile(bot) {
  if (!bot.entity) return null;
  return Object.values(bot.entities || {})
    .filter(entity =>
      entity && entity.position &&
      HOSTILE_NAMES.some(name => String(entity.name || "").includes(name)) &&
      bot.entity.position.distanceTo(entity.position) < 8
    )
    .sort((a, b) =>
      bot.entity.position.distanceTo(a.position) -
      bot.entity.position.distanceTo(b.position)
    )[0] || null;
}

async function fleeFromHostile(bot, mob, generation) {
  if (!mob || !bot.entity) return;
  const here = bot.entity.position;
  const dx = here.x - mob.position.x;
  const dz = here.z - mob.position.z;
  const length = Math.max(1, Math.sqrt(dx * dx + dz * dz));
  const x = Math.floor(here.x + (dx / length) * 10);
  const z = Math.floor(here.z + (dz / length) * 10);
  const y = Math.floor(here.y);

  if (!isSafePosition(bot, x, y, z)) {
    console.log("Tehlike yakın ancak güvenli kaçış noktası bulunamadı.");
    return;
  }

  try {
    console.log("Tehlike algılandı:", mob.name, "- uzaklaşıyor.");
    await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 2));
    rememberExperience("hayatta kalma", `${mob.name} tehdidinden uzaklaştı.`, true);
  } catch (error) {
    rememberExperience("hayatta kalma", `Kaçış başarısız: ${error.message}`, false);
  }
}

async function followPlayer(bot, username) {
  const player = bot.players[username]?.entity;
  if (!player) {
    bot.chat(`${username}, seni şu anda göremiyorum.`);
    return;
  }
  try {
    await bot.pathfinder.goto(new goals.GoalFollow(player, 2));
  } catch (error) {
    console.log("Takip tamamlanamadı:", error.message);
  }
}

function botStatusText(bot) {
  const health = Math.round(bot.health || 0);
  const food = Math.round(bot.food || 0);
  return `Canım ${health}/20, açlığım ${food}/20. Hedefim: ${currentGoal}. Envanter: ${getInventorySummary(bot)}`;
}

async function autonomousStep(bot, generation) {
  if (mcBot !== bot || !miningActive || generation !== miningGeneration) return;

  // Hayatta kalma önceliği: düşük can veya yakın tehditte tehlikeden uzaklaş.
  const hostile = nearestHostile(bot);
  if (hostile) {
    await fleeFromHostile(bot, hostile, generation);
    return;
  }

  if ((bot.health ?? 20) <= 8) {
    console.log("Canım az; tehlikeli madencilik yerine güvenli konumda kalıyorum.");
    rememberExperience("hayatta kalma", "Can seviyesi düşük; keşif/madencilik ertelendi.", true);
    await new Promise(resolve => setTimeout(resolve, 4000));
    return;
  }

  if ((bot.food ?? 20) <= 6) {
    const food = bot.inventory.items().find(item =>
      /bread|cooked|apple|carrot|potato|beef|porkchop|chicken|mutton|rabbit|stew|cod|salmon/.test(item.name)
    );
    if (food) {
      try {
        await bot.equip(food, "hand");
        await bot.consume();
        rememberExperience("hayatta kalma", `${food.name} yiyerek açlığını giderdi.`, true);
      } catch (error) {
        console.log("Yemek yiyemedi:", error.message);
      }
    } else {
      console.log("Açlık seviyesi düşük ve envanterde yiyecek yok.");
      rememberExperience("hayatta kalma", "Yiyecek bulunamadı; açlık riski var.", false);
      await new Promise(resolve => setTimeout(resolve, 3000));
      return;
    }
  }

  if (followTarget) {
    await followPlayer(bot, followTarget);
    return;
  }

  if (currentGoal === "explore") {
    await safeExplore(bot, generation);
    return;
  }

  const ore = findNearestOre(bot);
  if (ore) {
    currentGoal = "mine";
    await mineOneOre(bot, ore, generation);
  } else {
    currentGoal = autonomousMode ? "explore" : "idle";
    console.log("Yakında görünen maden yok; keşif yapılıyor.");
    await safeExplore(bot, generation);
  }
}

async function miningLoop(bot, generation) {
  if (
    mcBot !== bot || !miningActive ||
    generation !== miningGeneration || miningBusy
  ) return;

  miningBusy = true;
  try {
    if (autonomousMode || currentGoal !== "idle") {
      await autonomousStep(bot, generation);
    }
  } catch (error) {
    console.error("AI karar döngüsü hatası:", error.message);
    rememberExperience("karar", error.message, false);
  } finally {
    miningBusy = false;
  }

  if (mcBot === bot && miningActive && generation === miningGeneration) {
    setTimeout(() => miningLoop(bot, generation), 2500);
  }
}

function startMining(bot) {
  if (mcBot !== bot || miningActive || !bot.entity) return;
  miningActive = true;
  const generation = ++miningGeneration;
  console.log("PetSiseAI otonom yaşam sistemi başladı!");
  console.log("Kazma:", hasMiningPickaxe(bot));
  console.log("Envanter:", getInventorySummary(bot));
  miningLoop(bot, generation);
}

function enqueueAction(fn) {
  actionQueue = actionQueue.then(fn).catch(error => {
    console.error("AI eylem kuyruğu hatası:", error.message);
  });
  return actionQueue;
}

async function decidePlayerIntent(username, message) {
  const result = await askAI([
    {
      role: "system",
      content: `Sen PetSiseAI'nin oyun içi komut yorumlayıcısısın.
Oyuncunun isteğini şu JSON şemasında sınıflandır:
{"action":"chat|mine|explore|follow|stop|resume|status|remember","target":"","reply":""}
Kurallar:
- mine: maden kazma/toplama isteği.
- explore: keşif isteği.
- follow: oyuncuyu takip etme isteği; target oyuncu adı.
- stop: hareketi ve görevleri durdur.
- resume: otonom yaşama devam et.
- status: can, açlık, envanter veya durum sorusu.
- remember: açıkça kalıcı olarak hatırlamamı istediği genel, hassas olmayan bilgi.
- chat: diğer her şey.
- Sadece JSON döndür. Eylem uydurma.`
    },
    { role: "user", content: `${username}: ${message}` }
  ], true);

  const parsed = JSON.parse(result);
  const allowed = ["chat", "mine", "explore", "follow", "stop", "resume", "status", "remember"];
  if (!allowed.includes(parsed.action)) parsed.action = "chat";
  return parsed;
}

async function executeIntent(bot, username, message, intent) {
  const profile = playerProfile(username);
  profile.requests++;

  switch (intent.action) {
    case "mine":
      followTarget = null;
      autonomousMode = true;
      currentGoal = "mine";
      startMining(bot);
      return "Tamam! Yakındaki görünen madenleri arayıp kazmaya çalışacağım. ⛏️";

    case "explore":
      followTarget = null;
      autonomousMode = true;
      currentGoal = "explore";
      startMining(bot);
      return "Keşfe çıkıyorum. Güvenli yolları tercih edeceğim. 🧭";

    case "follow":
      if (!intent.target) return "Kimi takip etmemi istiyorsun?";
      followTarget = intent.target;
      autonomousMode = true;
      currentGoal = "follow";
      startMining(bot);
      return `${intent.target} oyuncusunu takip etmeye çalışıyorum.`;

    case "stop":
      stopMining("Oyuncu isteği");
      autonomousMode = false;
      currentGoal = "idle";
      followTarget = null;
      return "Tamam, hareketimi durdurdum.";

    case "resume":
      autonomousMode = true;
      currentGoal = "survival";
      followTarget = null;
      startMining(bot);
      return "Kendi hedeflerime dönüyorum!";

    case "status":
      return botStatusText(bot);

    case "remember": {
      const safeText = message
        .replace(/petsiseai/ig, "")
        .replace(/hatırla|unutma|aklında tut|bunu kaydet/ig, "")
        .trim()
        .slice(0, 300);
      if (!safeText) return "Neyi hatırlamamı istediğini biraz daha açık söyler misin?";
      profile.notes ||= [];
      profile.notes.push(safeText);
      profile.notes = profile.notes.slice(-30);
      memory.learnedRules.push(`${username} hakkında not: ${safeText}`);
      memory.learnedRules = memory.learnedRules.slice(-100);
      rememberExperience("öğrenme", `${username} şu bilgiyi öğretti: ${safeText}`, true);
      saveMemory();
      return "Bunu kalıcı hafızama kaydettim. 🧠";
    }

    default: {
      const answer = await askAI([
        { role: "system", content: systemPrompt() },
        { role: "user", content: `${username}: ${message}` }
      ]);
      return answer;
    }
  }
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
    if (now - timestamp > 30000) recentMessages.delete(oldKey);
  }

  if (now - (playerCooldowns.get(username) || 0) < 2500) return;
  playerCooldowns.set(username, now);

  console.log(`MESAJ YAKALANDI [${source}]: ${username}: ${message}`);

  try {
    const intent = await decidePlayerIntent(username, message);
    const answer = await enqueueAction(() => executeIntent(bot, username, message, intent));
    if (mcBot !== bot || !answer) return;

    const cleanAnswer = String(answer)
      .replace(/```[\s\S]*?```/g, "")
      .replace(/[*_`#]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if (cleanAnswer) bot.chat(cleanAnswer.slice(0, MAX_CHAT_LENGTH));
    saveMemory();
  } catch (error) {
    console.error("Minecraft AI işlem hatası:", error.message);
    if (mcBot === bot) bot.chat("Şu anda isteğini yerine getiremedim. Biraz sonra tekrar deneyelim.");
  }
}

async function moveBriefly(bot, duration = 1200) {
  return new Promise(resolve => {
    if (mcBot !== bot || !bot.entity) return resolve();
    try {
      bot.setControlState("forward", true);
    } catch {
      return resolve();
    }
    setTimeout(() => {
      if (mcBot === bot) {
        try { bot.clearControlStates(); } catch {}
      }
      resolve();
    }, duration);
  });
}

async function startRTP(bot) {
  if (mcBot !== bot || rtpStarted) return;
  rtpStarted = true;

  console.log("RTP öncesi kısa hareket...");
  await moveBriefly(bot, 1200);
  if (mcBot !== bot) return;

  await new Promise(resolve => setTimeout(resolve, 2000));
  if (mcBot !== bot) return;

  const oldPosition = bot.entity.position.clone();
  console.log("RTP komutu gönderiliyor...");
  bot.chat("/rtp");

  await new Promise(resolve => setTimeout(resolve, 10000));
  if (mcBot !== bot) return;

  const distance = oldPosition.distanceTo(bot.entity.position);
  console.log("RTP sonrası konum değişimi:", distance.toFixed(2), "blok");
  console.log("RTP kontrolü tamamlandı.");
  startMining(bot);
}

function startMinecraftBot() {
  if (!MC_ENABLED) throw new Error("MINECRAFT_BOT_ENABLED true olmalı.");
  if (!MC_PASSWORD) throw new Error("MINECRAFT_PASSWORD eksik.");

  if (mcBot || mcStarting) {
    return { success: true, message: "Bot zaten çalışıyor veya bağlanıyor." };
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
      console.log("Yeniden doğdu. Otonom sisteme dönülüyor.");
      setTimeout(() => {
        if (mcBot === bot) startMining(bot);
      }, 3000);
    }

    setTimeout(() => {
      if (mcBot !== bot) return;
      checkRealPlayers();
      if (mcBot !== bot) return;

      if (!mcCheckInterval) {
        mcCheckInterval = setInterval(() => {
          if (mcBot === bot) checkRealPlayers();
        }, 30000);
      }
    }, 8000);
  });

  bot.on("death", () => {
    console.log("PetSiseAI öldü. Yeniden doğması bekleniyor.");
    stopMining("Ölüm");
    rememberExperience("hayatta kalma", "Bot öldü; yeniden doğunca devam edecek.", false);
  });

  bot.on("playerJoined", player => {
    console.log("Oyuncu katıldı:", player.username);
    playerProfile(player.username);
    saveMemory();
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

  bot.on("messagestr", (message, position) => {
    if (String(position) !== "chat") return;
    const parsed = extractPlayerMessage(bot, message);
    if (parsed) processPlayerMessage(bot, parsed.username, parsed.message, "messagestr");
  });

  bot.on("message", (jsonMsg, position, sender) => {
    let raw = "";
    try { raw = jsonMsg.toString(); } catch { raw = String(jsonMsg); }
    console.log("[HAM MESSAGE]", {
      position: String(position),
      sender: sender ? String(sender) : null,
      text: raw
    });

    if (String(position) !== "chat") return;
    const username = findPlayerByUUID(bot, sender);
    if (username) processPlayerMessage(bot, username, raw, "message-uuid");
  });

  bot.on("kicked", reason => console.log("Minecraft bot atıldı:", reason));
  bot.on("error", error => console.error("Minecraft bot hatası:", error.message));

  bot.on("end", reason => {
    console.log("Minecraft bağlantısı kapandı:", reason || "Bilinmiyor");
    stopMining("Bağlantı kapandı");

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

  return { success: true, message: "PetSiseAI Ultra bağlantısı başlatıldı." };
}

// -------------------- HTTP API --------------------

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  let pathname;
  try {
    pathname = new URL(req.url, `http://${req.headers.host || "localhost"}`)
      .pathname.replace(/\/+$/, "") || "/";
  } catch {
    return send(res, 400, { error: "Geçersiz adres." });
  }

  if (req.method === "GET" && pathname === "/health") {
    return send(res, 200, {
      online: true,
      name: "PetSiseAI Ultra",
      provider: "Groq",
      model: MODEL,
      minecraftBot: mcBot ? "connected" : "disconnected",
      mining: miningActive,
      autonomousMode,
      currentGoal,
      learnedExperiences: memory.experiences.length
    });
  }

  if (!authorized(req)) return send(res, 401, { error: "Yetkisiz erişim." });

  try {
    if (req.method === "GET" && pathname === "/bot/status") {
      return send(res, 200, {
        connected: !!mcBot,
        username: MC_USERNAME,
        realPlayers: realPlayerCount(),
        rtpStarted,
        mining: miningActive,
        miningBusy,
        autonomousMode,
        currentGoal,
        learnedExperiences: memory.experiences.length,
        completedGoals: memory.goalsCompleted
      });
    }

    if (req.method === "GET" && pathname === "/memory") {
      return send(res, 200, {
        experiences: memory.experiences.slice(-100),
        learnedRules: memory.learnedRules,
        playerProfiles: memory.playerProfiles
      });
    }

    if (req.method === "POST" && pathname === "/bot/start") {
      return send(res, 200, startMinecraftBot());
    }

    if (req.method !== "POST") {
      return send(res, 405, { error: "Bu yöntem desteklenmiyor." });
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
    } else if (pathname === "/learn") {
      const text = String(body.text || "").trim().slice(0, 500);
      if (!text) throw new Error("Öğrenilecek bilgi boş olamaz.");
      memory.learnedRules.push(text);
      memory.learnedRules = memory.learnedRules.slice(-100);
      rememberExperience("öğrenme", text, true);
      result = { success: true, message: "Bilgi kalıcı hafızaya eklendi." };
    } else {
      return send(res, 404, { error: "Adres bulunamadı." });
    }

    send(res, 200, result);
  } catch (error) {
    console.error(error);
    send(res, 400, { error: error.message });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("PetSiseAI Ultra hazır!");
  console.log("Yapay zekâ sağlayıcısı: Groq");
  console.log("Kalıcı deneyim hafızası etkin.");
  console.log(`Port: ${PORT}`);

  if (MC_ENABLED) {
    try {
      startMinecraftBot();
    } catch (error) {
      console.error("Minecraft başlatma hatası:", error.message);
    }
  } else {
    console.log("Minecraft botu devre dışı.");
  }
});
'''
path = Path("/mnt/data/bot.js")
path.write_text(code, encoding="utf-8")
print(f"Created {path} ({len(code.splitlines())} lines)")
