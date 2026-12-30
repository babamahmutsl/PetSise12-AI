const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mineflayer = require("mineflayer");
const { pathfinder, Movements, goals } = require("mineflayer-pathfinder");
const collectBlock = require("mineflayer-collectblock").plugin;
const { Vec3 } = require("vec3");

// ================= AYARLAR =================

const PORT = Number(process.env.PORT || 3000);
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const ACCESS_TOKEN = process.env.PETSISE_TOKEN;
const MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const MC_HOST = process.env.MINECRAFT_HOST || "hyatuk12.aternos.me";
const MC_PORT = Number(process.env.MINECRAFT_PORT || 42737);
const MC_USERNAME = process.env.MINECRAFT_USERNAME || "PetSiseAI";
const MC_PASSWORD = process.env.MINECRAFT_PASSWORD;

const AUTO_START = process.env.MINECRAFT_BOT_ENABLED === "true";

// Botu yönetebilecek oyuncular. Örnek: OWNERS=Ali,Veli
const OWNERS = (process.env.OWNERS || "")
  .split(",")
  .map(name => name.trim().toLowerCase())
  .filter(Boolean);

const MEMORY_FILE = path.join(__dirname, "memory.json");
const BASE_FILE = path.join(__dirname, "base.json");

const MAX_CHAT_LENGTH = 240;
const EXPERIENCE_LIMIT = 500;

// Yeniden bağlanma ayarları.
const MIN_RECONNECT_MS = 20000;
const MAX_RECONNECT_MS = 60000;

if (!GROQ_API_KEY || !ACCESS_TOKEN) {
  console.error("GROQ_API_KEY ve PETSISE_TOKEN gerekli!");
  process.exit(1);
}

// ================= DOSYA SİSTEMİ =================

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

// ================= YAPAY ZEKÂ =================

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
    ...memory.experiences.slice(-15).map(x => `${x.type}: ${x.detail}`)
  ].join("\n");
}

function systemPrompt() {
  return `
Sen PetSiseAI ULTRA 200'sün.
NOVA NW Minecraft sunucusunda yaşayan bir yapay zekâ yardımcısısın.

Kurallar:
- Türkçe konuş.
- Samimi ve yardımsever ol.
- Yapmadığın işlemi yaptım deme.
- Kaynaklarını koru.
- Oyunculara yardım et.
- Kurucuların emirlerine öncelik ver.
- Yeraltı üssünü zamanla geliştirmeyi hedefle.
- Tehlikeli durumlarda kendini koru.

Öğrenilmiş bilgiler:
${knowledge()}

Üs durumu:
${JSON.stringify(base)}
`;
}

// ================= MINECRAFT DURUMU =================

let bot = null;
let starting = false;
let authenticated = false;
let rtpDone = false;

let miningActive = false;
let miningBusy = false;
let generation = 0;

let chatTime = 0;
let lastNoBlockWarning = 0;

let followTarget = null;
let followGoalTarget = null;
let currentGoal = "survive";
let autonomous = true;

let reconnectTimer = null;
let reconnectDelay = MIN_RECONNECT_MS;
let stableTimer = null;
let kickedWaitMs = 0;
let manuallyStopped = false;

const playerCooldown = new Map();
const recentMessages = new Map();

const HOSTILES = [
  "zombie", "skeleton", "creeper", "spider",
  "witch", "drowned", "husk", "stray",
  "pillager", "cave_spider", "phantom"
];

// Asla kazılmayacak bloklar.
const FORBIDDEN_BLOCKS = new Set([
  "air", "cave_air", "void_air", "bedrock", "barrier",
  "end_portal", "end_portal_frame", "nether_portal",
  "water", "lava", "fire", "soul_fire",
  "command_block", "chain_command_block", "repeating_command_block",
  "structure_block", "jigsaw", "moving_piston", "piston_head"
]);

// Sandık ve benzeri blokları koru.
const PROTECTED_BLOCK_WORDS = [
  "chest", "barrel", "shulker_box", "furnace", "smoker",
  "blast_furnace", "hopper", "dispenser", "dropper", "spawner",
  "sign", "banner", "bed", "door", "trapdoor",
  "lectern", "beacon", "command_block", "crafting_table"
];

// ================= GÜVENLİ SOKET İŞLEMLERİ =================

// Soket kapalıysa yazma yapılmaz. Böylece EPIPE hatası oluşmaz.
function socketAlive(target = bot) {
  if (!target || target !== bot) return false;

  const socket = target._client?.socket;

  if (!socket) return false;
  if (socket.destroyed || socket.writableEnded || !socket.writable) return false;

  return true;
}

function safeChat(text, target = bot) {
  if (!socketAlive(target)) return false;

  try {
    target.chat(text);
    return true;
  } catch (error) {
    if (error.code !== "EPIPE") {
      console.error("Sohbet hatası:", error.message);
    }
    return false;
  }
}

function safeStopPathfinder(target = bot) {
  try {
    target?.pathfinder?.setGoal(null);
  } catch {}

  try {
    target?.clearControlStates?.();
  } catch {}
}

// Pathfinder hedefi değişince çıkan normal iptal hatası.
function isCancelledGoalError(error) {
  return String(error?.message || "").includes("goal was changed");
}

// ================= GENEL FONKSİYONLAR =================

function say(message) {
  if (!socketAlive()) return;

  const now = Date.now();

  if (now - chatTime < 3000) return;

  chatTime = now;

  // Satır sonlarını temizle, "/" ile başlayan komutları engelle.
  const text = String(message)
    .replace(/\s+/g, " ")
    .replace(/^[\s/]+/, "")
    .slice(0, MAX_CHAT_LENGTH);

  if (text) safeChat(text);
}

function realPlayerCount() {
  if (!bot) return 0;

  return Object.keys(bot.players || {}).filter(
    name => name.toLowerCase() !== MC_USERNAME.toLowerCase()
  ).length;
}

function inventoryText() {
  if (!bot?.inventory) return "Bağlı değil";

  return bot.inventory.items()
    .map(item => `${item.name} x${item.count}`)
    .join(", ") || "Boş";
}

function stopMining(reason = "Durduruldu") {
  miningActive = false;
  generation++;

  safeStopPathfinder();

  console.log("Madencilik durdu:", reason);
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (stableTimer) {
    clearTimeout(stableTimer);
    stableTimer = null;
  }
}

// ================= YENİDEN BAĞLANMA =================

function scheduleReconnect() {
  if (!AUTO_START || manuallyStopped || bot || starting) return;
  if (reconnectTimer) return;

  // Sunucunun istediği bekleme süresinden her zaman uzun bekle.
  const delay = Math.max(reconnectDelay, kickedWaitMs + 5000, MIN_RECONNECT_MS);

  kickedWaitMs = 0;

  console.log(`${Math.round(delay / 1000)} saniye sonra yeniden bağlanılacak.`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;

    if (manuallyStopped || bot || starting) return;

    try {
      startMinecraftBot();
    } catch (error) {
      console.error("Yeniden bağlantı hatası:", error.message);
      scheduleReconnect();
    }
  }, delay);

  reconnectDelay = Math.min(delay * 2, MAX_RECONNECT_MS);
}

function stopBot(reason = "Normal çıkış") {
  manuallyStopped = true;
  clearReconnect();

  const oldBot = bot;

  stopMining(reason);

  bot = null;
  starting = false;
  miningBusy = false;
  followTarget = null;
  followGoalTarget = null;

  if (oldBot) {
    try {
      oldBot.quit(reason);
    } catch {}
  }

  console.log("PetSiseAI ayrıldı:", reason);
}

// ================= BLOK KORUMA =================

function isNearOwnBase(position) {
  if (!base.location || !position) return false;

  const dx = position.x - base.location.x;
  const dy = position.y - base.location.y;
  const dz = position.z - base.location.z;

  // Üs çevresinde 8 blokluk koruma alanı.
  return Math.abs(dx) <= 8 && Math.abs(dy) <= 6 && Math.abs(dz) <= 8;
}

function isProtectedName(name) {
  return (
    FORBIDDEN_BLOCKS.has(name) ||
    PROTECTED_BLOCK_WORDS.some(word => name.includes(word))
  );
}

function canMineBlock(block) {
  if (!bot || !block?.position) return false;
  if (isProtectedName(block.name)) return false;
  if (isNearOwnBase(block.position)) return false;

  return block.boundingBox === "block" && block.diggable;
}

// ================= HAREKET =================

function configureMovements() {
  const movements = new Movements(bot);

  movements.allowParkour = false;
  movements.allow1by1towers = false;
  movements.allowSprinting = false;
  movements.canDig = true;
  movements.dontMineUnderFallingBlock = true;

  // Yol bulurken korunan bloklar ve üs kırılmasın.
  for (const block of Object.values(bot.registry.blocksByName)) {
    if (isProtectedName(block.name)) {
      movements.blocksCantBreak.add(block.id);
    }
  }

  movements.exclusionAreasBreak.push(
    block => (isNearOwnBase(block.position) ? 100 : 0)
  );

  bot.pathfinder.setMovements(movements);

  if (bot.collectBlock) {
    bot.collectBlock.movements = movements;
  }
}

// ================= TÜM BLOKLARI BUL =================

function findNearestBlock() {
  if (!bot?.entity) return null;

  const positions = bot.findBlocks({
    // İlk eleme konumsuz yapılır.
    matching: block =>
      block.boundingBox === "block" &&
      block.diggable &&
      !isProtectedName(block.name),
    // İkinci eleme konum bilgisiyle yapılır.
    useExtraInfo: block => canMineBlock(block),
    maxDistance: 16,
    count: 40
  });

  return positions.length ? bot.blockAt(positions[0]) : null;
}

// ================= BLOK KIRMA =================

async function mineNearestBlock(currentGeneration) {
  if (!socketAlive() || !miningActive) return;

  const block = findNearestBlock();

  if (!block) {
    if (Date.now() - lastNoBlockWarning > 60000) {
      console.log("Yakında güvenli şekilde kazılabilir blok yok.");
      lastNoBlockWarning = Date.now();
    }

    return;
  }

  const activeBot = bot;

  try {
    console.log("Kazılacak blok:", block.name);

    // Önce doğru aleti seçmeye çalış.
    const tool = activeBot.pathfinder?.bestHarvestTool?.(block);

    if (tool) {
      await activeBot.equip(tool, "hand");
    }

    if (
      bot !== activeBot ||
      currentGeneration !== generation ||
      !miningActive
    ) return;

    // Bloğa yol bulur, kırar ve eşyayı toplamaya çalışır.
    if (activeBot.collectBlock) {
      await activeBot.collectBlock.collect(block);
    } else {
      await activeBot.dig(block, true);
    }

    if (bot !== activeBot || currentGeneration !== generation) return;

    remember(
      "madencilik",
      `${block.name} kırıldı ve toplama işlemi tamamlandı.`,
      true
    );

    console.log("Blok işlemi tamamlandı:", block.name);
  } catch (error) {
    if (isCancelledGoalError(error)) return;

    console.error("Blok kırma/toplama hatası:", error.message);

    remember("madencilik", `${block.name}: ${error.message}`, false);
  }
}

// ================= TEHLİKE ALGILAMA =================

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
  if (!mob || !socketAlive() || !bot.entity) return;

  const position = bot.entity.position;

  const dx = position.x - mob.position.x;
  const dz = position.z - mob.position.z;

  const distance = Math.max(1, Math.sqrt(dx * dx + dz * dz));

  const x = Math.floor(position.x + (dx / distance) * 10);
  const z = Math.floor(position.z + (dz / distance) * 10);

  try {
    await bot.pathfinder.goto(new goals.GoalXZ(x, z));

    remember("hayatta kalma", "Tehlikeden uzaklaşıldı.");
  } catch (error) {
    if (isCancelledGoalError(error)) return;
    remember("hayatta kalma", error.message, false);
  }
}

// ================= YEMEK =================

async function eatFood() {
  if (!bot || bot.food > 13) return;

  const food = bot.inventory.items().find(item =>
    /bread|cooked|apple|carrot|potato|beef|porkchop|chicken|mutton|rabbit|stew|cod|salmon/.test(
      item.name
    )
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

// ================= YERALTI ÜSSÜ =================

function safeBaseArea(position) {
  if (!bot) return false;

  const x = Math.floor(position.x);
  const y = Math.floor(position.y);
  const z = Math.floor(position.z);

  const danger = [
    "lava", "water", "fire", "cactus", "magma_block", "powder_snow"
  ];

  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      const floor = bot.blockAt(new Vec3(x + dx, y - 1, z + dz));
      const feet = bot.blockAt(new Vec3(x + dx, y, z + dz));
      const head = bot.blockAt(new Vec3(x + dx, y + 1, z + dz));

      if (!floor || !feet || !head) return false;

      if (floor.boundingBox !== "block") return false;
      if (feet.boundingBox !== "empty") return false;
      if (head.boundingBox !== "empty") return false;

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

    const position = new Vec3(x, y, z);

    if (safeBaseArea(position)) {
      candidates.push(position);
    }
  }

  if (!candidates.length) return null;

  candidates.sort((a, b) => origin.distanceTo(a) - origin.distanceTo(b));

  return candidates[0];
}

async function searchBaseSite() {
  if (!bot?.entity || base.location) return;

  const site = findBaseSite();

  if (!site) {
    console.log("Güvenli üs alanı bulunamadı.");
    return;
  }

  base.location = { x: site.x, y: site.y, z: site.z };
  base.stage = "site_found";

  saveBase();

  remember("üs", `Güvenli alan bulundu: ${site.x}, ${site.y}, ${site.z}`);

  console.log("Üs alanı kaydedildi:", base.location);
}

// ================= HAYATTA KALMA BEYNİ =================

const items = () => bot.inventory.items();
const count = test => items().filter(i => test(i.name)).reduce((t, i) => t + i.count, 0);
const has = name => items().some(i => i.name === name) ||
  bot.inventory.slots.slice(5, 9).some(i => i?.name === name);
const isLog = n => n.endsWith("_log");
const isPlank = n => n.endsWith("_planks");
const RAW_FOOD = ["beef", "porkchop", "chicken", "mutton"];
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

async function explore() {
  const p = bot.entity.position;
  const angle = Math.random() * Math.PI * 2;
  await bot.pathfinder.goto(new goals.GoalNearXZ(
    Math.floor(p.x + Math.cos(angle) * 32),
    Math.floor(p.z + Math.sin(angle) * 32), 3
  ));
}

async function gather(test) {
  const position = bot.findBlocks({
    matching: b => test(b.name),
    useExtraInfo: b => canMineBlock(b),
    maxDistance: 48,
    count: 1
  })[0];

  if (!position) return explore();

  const block = bot.blockAt(position);
  const tool = bot.pathfinder.bestHarvestTool(block);
  if (tool) await bot.equip(tool, "hand");
  await bot.collectBlock.collect(block);
}

async function placeNearby(name) {
  const item = items().find(i => i.name === name);
  if (!item) return null;

  const feet = bot.entity.position.floored();

  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [0, 2]]) {
    const ground = bot.blockAt(feet.offset(dx, -1, dz));
    const space = bot.blockAt(feet.offset(dx, 0, dz));

    if (ground?.boundingBox === "block" && space?.name === "air") {
      await bot.equip(item, "hand");
      await bot.placeBlock(ground, new Vec3(0, 1, 0));
      return bot.blockAt(feet.offset(dx, 0, dz));
    }
  }

  return null;
}

async function craft(name, times = 1) {
  const item = bot.registry.itemsByName[name];
  if (!item) return false;

  let recipe = bot.recipesFor(item.id, null, 1, null)[0];
  let table = null;

  if (!recipe) {
    table = bot.findBlock({ matching: b => b.name === "crafting_table", maxDistance: 32 });

    if (!table) {
      if (!has("crafting_table")) await craft("crafting_table");
      table = await placeNearby("crafting_table");
    }

    if (!table) return false;

    await bot.pathfinder.goto(new goals.GoalNear(table.position.x, table.position.y, table.position.z, 2));
    recipe = bot.recipesFor(item.id, null, 1, table)[0];
  }

  if (!recipe) return false;

  await bot.craft(recipe, times, table);
  console.log("Üretildi:", name);
  return true;
}

// Tahta ve çubuk stoğunu hazırlar. Malzeme yoksa false döner.
async function ensureWood() {
  if (count(isPlank) < 8) {
    const log = items().find(i => isLog(i.name));
    if (log) await craft(log.name.replace("_log", "_planks"), Math.min(log.count, 4));
    else {
      await gather(isLog);
      return false;
    }
  }

  if (count(n => n === "stick") < 4) await craft("stick");
  return true;
}

async function smelt(inputName) {
  let furnaceBlock = bot.findBlock({ matching: b => b.name === "furnace", maxDistance: 32 });

  if (!furnaceBlock) {
    if (!has("furnace")) {
      if (count(n => n === "cobblestone") < 8) return gather(n => n === "stone");
      await craft("furnace");
    }
    furnaceBlock = await placeNearby("furnace");
  }

  if (!furnaceBlock) return explore();

  const p = furnaceBlock.position;
  await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2));

  const input = items().find(i => i.name === inputName);
  const fuel = items().find(i => i.name === "coal" || i.name === "charcoal") ||
    items().find(i => isPlank(i.name));
  if (!input || !fuel) return gather(n => n.endsWith("coal_ore"));

  const furnace = await bot.openFurnace(furnaceBlock);

  try {
    // Başkasının dolu fırınına dokunma.
    if (furnace.inputItem() || furnace.outputItem()) return;

    const amount = Math.min(input.count, 8);
    await furnace.putFuel(fuel.type, null, Math.min(fuel.count, isPlank(fuel.name) ? 6 : 1));
    await furnace.putInput(input.type, null, amount);
    await sleepMs(amount * 10000 + 2000);
    if (!bot || !furnace.outputItem()) return;
    await furnace.takeOutput();
  } catch (error) {
    if (!isCancelledGoalError(error)) throw error;
  } finally {
    try {
      furnace.close();
    } catch {}
  }
}

async function hunt() {
  const animal = bot.nearestEntity(e =>
    ["cow", "pig", "chicken", "sheep"].includes(e.name) &&
    bot.entity.position.distanceTo(e.position) < 32
  );
  if (!animal) return false;

  const mine = generation;
  const weapon = items().find(i => i.name.endsWith("_sword"));
  if (weapon) await bot.equip(weapon, "hand");

  for (let i = 0; i < 20 && mine === generation && animal.isValid; i++) {
    if (!socketAlive()) return true;
    const p = animal.position;
    await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2));
    bot.attack(animal);
    await sleepMs(700);
  }

  // Düşen eti topla.
  if (mine !== generation || !socketAlive()) return true;
  const p = animal.position;
  await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 0));
  return true;
}

async function fight(mob) {
  const sword = items().find(i => i.name.endsWith("_sword"));

  // Creeper'dan kaçılır; silah yoksa veya can azsa da kaçılır.
  if (!sword || bot.health < 12 || mob.name === "creeper") {
    return escapeHostile(mob);
  }

  const mine = generation;
  await bot.equip(sword, "hand");

  for (let i = 0; i < 15 && mine === generation && mob.isValid && bot.health >= 10; i++) {
    if (!socketAlive()) return;
    if (bot.entity.position.distanceTo(mob.position) > 3) {
      const p = mob.position;
      await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2));
    }
    if (!socketAlive() || mine !== generation) return;
    await bot.lookAt(mob.position.offset(0, 1, 0));
    bot.attack(mob);
    await sleepMs(700);
  }
}

// Her adımda en öncelikli tek bir iş yapar.
async function survivalStep() {
  await wearArmor();

  const bed = bot.findBlock({ matching: b => bot.isABed(b), maxDistance: 8 });
  if (bed && bot.time.timeOfDay > 12600 && bot.time.timeOfDay < 23000) {
    try {
      await bot.sleep(bed);
      return;
    } catch {}
  }

  const rawFood = items().find(i => RAW_FOOD.includes(i.name));
  if (rawFood && has("furnace") && rawFood.count >= 3) return smelt(rawFood.name);

  const meals = count(n => n === "bread" || n.startsWith("cooked_") || RAW_FOOD.includes(n));
  if (meals < 3 && await hunt()) return;

  const goodPickaxe = ["stone_pickaxe", "iron_pickaxe", "diamond_pickaxe", "netherite_pickaxe"].some(has);

  // 1. Tahta kazma
  if (!goodPickaxe && !has("wooden_pickaxe")) {
    if (await ensureWood()) await craft("wooden_pickaxe");
    return;
  }

  // 2. Taş aletler
  if (!goodPickaxe || !items().some(i => i.name.endsWith("_sword"))) {
    if (!await ensureWood()) return;
    if (count(n => n === "cobblestone") < 11) return gather(n => n === "stone");
    if (!goodPickaxe) await craft("stone_pickaxe");
    else await craft("stone_sword");
    return;
  }

  if (!await ensureWood()) return;

  // 3. Demir ekipman
  const plan = [
    ["iron_pickaxe", 3], ["iron_sword", 2], ["iron_chestplate", 8],
    ["iron_leggings", 7], ["iron_helmet", 5], ["iron_boots", 4]
  ];
  const next = plan.find(([name]) => !has(name) && !has(name.replace("iron_", "diamond_")));

  if (next) {
    const [name, need] = next;
    if (count(n => n === "iron_ingot") >= need) return craft(name);
    if (has("raw_iron")) return smelt("raw_iron");
    return gather(n => n.endsWith("iron_ore"));
  }

  // 4. Elmas
  if (!has("diamond_pickaxe") && count(n => n === "diamond") >= 3) return craft("diamond_pickaxe");
  if (!has("diamond_sword") && count(n => n === "diamond") >= 2) return craft("diamond_sword");
  return gather(n => n.endsWith("diamond_ore") || n.endsWith("iron_ore") || n.endsWith("coal_ore"));
}

// ================= OTONOM YAŞAM =================

async function autonomousStep(currentGeneration) {
  if (!socketAlive() || !miningActive) return;
  if (currentGeneration !== generation) return;

  const hostile = nearestHostile();

  if (hostile) {
    await fight(hostile);
    return;
  }

  // Can düşükken bile yemek yemeyi dene.
  await eatFood();

  if (!socketAlive() || !miningActive) return;

  if (bot.health <= 8) {
    console.log("Can düşük. Güvenli kalınıyor.");
    return;
  }

  if (followTarget) {
    const player = bot.players[followTarget]?.entity;

    // Hedefi her adımda tekrar kurma. Sadece takip oyuncusu değişince kur.
    if (player && followGoalTarget !== followTarget) {
      followGoalTarget = followTarget;
      safeStopPathfinder();
      bot.pathfinder.setGoal(new goals.GoalFollow(player, 2), true);
    }

    return;
  }

  followGoalTarget = null;

  if (currentGoal === "base" && !base.location) {
    await searchBaseSite();
    return;
  }

  if (currentGoal === "survive") {
    await survivalStep();
    return;
  }

  // Sürekli bütün uygun blokları arar.
  await mineNearestBlock(currentGeneration);
}

async function miningLoop(currentGeneration) {
  if (!socketAlive() || !miningActive || currentGeneration !== generation) return;

  // Önceki işlem bitmediyse döngüyü öldürme, biraz sonra tekrar dene.
  if (miningBusy) {
    setTimeout(() => miningLoop(currentGeneration), 1000);
    return;
  }

  miningBusy = true;

  try {
    if (autonomous) {
      await autonomousStep(currentGeneration);
    }
  } catch (error) {
    // Hedef değişince pathfinder iptal hatası verir. Bu hata normaldir.
    if (!isCancelledGoalError(error)) {
      console.error("Otonom sistem hatası:", error.message);

      remember("otonom sistem", error.message, false);
    }
  }

  if (currentGeneration === generation) {
    miningBusy = false;
  }

  if (socketAlive() && miningActive && currentGeneration === generation) {
    setTimeout(() => miningLoop(currentGeneration), 3000);
  }
}

function startLife() {
  if (!socketAlive() || miningActive || !bot.entity) return;

  miningActive = true;
  miningBusy = false;

  const currentGeneration = ++generation;

  console.log("PetSiseAI sürekli yaşam ve madencilik başladı!");

  miningLoop(currentGeneration);
}

// ================= HIZLI KOMUTLAR (yapay zekâ kullanmaz) =================

const startedAt = Date.now();
const stats = { commands: 0 };
memory.waypoints ||= {};

const pick = list => list[Math.floor(Math.random() * list.length)];
const xyz = p => `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`;

function pause() {
  stopMining("Komut");
  autonomous = false;
  followTarget = null;
  followGoalTarget = null;
}

async function goTo(x, y, z, range = 1) {
  pause();
  const mine = generation;
  say("Yola çıkıyorum!");
  await bot.pathfinder.goto(new goals.GoalNear(x, y, z, range));
  if (mine === generation) say("Vardım.");
}

function playerEntity(name) {
  const entity = bot.players[name]?.entity;
  if (!entity) throw new Error("Seni göremiyorum, biraz yaklaş.");
  return entity;
}

async function toss(items) {
  for (const item of items) await bot.tossStack(item);
}

async function wearArmor() {
  const slots = { helmet: "head", chestplate: "torso", leggings: "legs", boots: "feet" };
  const order = ["netherite", "diamond", "iron", "chainmail", "golden", "leather"];
  for (const [part, slot] of Object.entries(slots)) {
    const best = bot.inventory.items()
      .filter(i => i.name.endsWith(part))
      .sort((a, b) => order.indexOf(a.name.split("_")[0]) - order.indexOf(b.name.split("_")[0]))[0];
    const worn = bot.inventory.slots[bot.getEquipmentDestSlot(slot)];
    const rank = i => { const r = order.indexOf(i.name.split("_")[0]); return r < 0 ? 99 : r; };
    if (best && (!worn || rank(best) < rank(worn))) await bot.equip(best, slot);
  }
}

async function equipByName(word) {
  const item = bot.inventory.items().find(i => i.name.endsWith(word));
  if (!item) throw new Error("Envanterimde yok.");
  await bot.equip(item, "hand");
  say(`${item.name} elimde.`);
}

async function hold(control, ms) {
  if (!socketAlive()) return;

  const activeBot = bot;

  activeBot.setControlState(control, true);
  await new Promise(r => setTimeout(r, ms));

  try {
    if (bot === activeBot && socketAlive(activeBot)) {
      activeBot.setControlState(control, false);
    }
  } catch {}
}

// [kalıp, sadece kurucu mu, işlem]
const COMMANDS = [
  [/^(yardım|komutlar)$/, false, () => say("konum, saat, hava, oyuncular, mob, envanter, istatistik, zar, yazıtura, şaka, hesapla, noktalar, gel, git, dur...")],
  [/^(hayatta kal|devam et|oyna)$/, true, () => {
    pause();
    autonomous = true;
    currentGoal = "survive";
    startLife();
    say("Oyuna dönüyorum!");
  }],
  [/^selam$/, false, u => say(`Selam ${u}!`)],
  [/^konum$/, true, () => say(`Konumum: ${xyz(bot.entity.position)}`)],
  [/^can$/, false, () => say(`Can: ${Math.round(bot.health)}/20, açlık: ${bot.food}/20`)],
  [/^envanter$/, false, () => say(inventoryText())],
  [/^saat$/, false, () => say(bot.time.timeOfDay < 12000 ? "Şu an gündüz." : "Şu an akşam/gece.")],
  [/^hava$/, false, () => say(bot.isRaining ? "Yağmurlu." : "Açık.")],
  [/^oyuncular$/, false, () => say(Object.keys(bot.players).join(", "))],
  [/^mob$/, false, () => { const m = nearestHostile(); say(m ? `Yakında ${m.name} var!` : "Yakında düşman yok."); }],
  [/^ping$/, false, u => say(`Pingin: ${bot.players[u]?.ping ?? "?"} ms`)],
  [/^xp$/, false, () => say(`Seviye: ${bot.experience.level}`)],
  [/^süre$/, false, () => say(`${Math.floor((Date.now() - startedAt) / 60000)} dakikadır çalışıyorum.`)],
  [/^istatistik$/, false, u => say(`Komut: ${stats.commands}, senin AI isteklerin: ${profile(u).requests}`)],
  [/^zar$/, false, () => say(`Zar: ${1 + Math.floor(Math.random() * 6)}`)],
  [/^yazıtura$/, false, () => say(pick(["Yazı!", "Tura!"]))],
  [/^şaka$/, false, () => say(pick(["Creeper neden partiye çağrılmaz? Ortamı patlatır.", "Enderman'le göz göze gelme, yanlış anlar.", "İskelet neden kavga etmez? Yüreği yok."]))],
  [/^hesapla (-?\d+(?:\.\d+)?) ?([-+*\/x]) ?(-?\d+(?:\.\d+)?)$/, false, (u, m) => {
    const a = Number(m[1]), b = Number(m[3]);
    const r = { "+": a + b, "-": a - b, "*": a * b, x: a * b, "/": b ? a / b : "tanımsız" }[m[2]];
    say(`Sonuç: ${r}`);
  }],
  [/^nokta kaydet (\S+)$/, true, (u, m) => {
    const p = bot.entity.position;
    memory.waypoints[m[1]] = { x: p.x, y: p.y, z: p.z };
    saveMemory();
    say(`${m[1]} kaydedildi.`);
  }],
  [/^nokta sil (\S+)$/, true, (u, m) => { delete memory.waypoints[m[1]]; saveMemory(); say("Silindi."); }],
  [/^noktalar$/, false, () => say(Object.keys(memory.waypoints).join(", ") || "Kayıtlı nokta yok.")],
  [/^nokta git (\S+)$/, true, (u, m) => {
    if (!Object.hasOwn(memory.waypoints, m[1])) return say("Öyle bir nokta yok.");
    const p = memory.waypoints[m[1]];
    return goTo(p.x, p.y, p.z);
  }],
  [/^git (-?\d+) (-?\d+) (-?\d+)$/, true, (u, m) => goTo(+m[1], +m[2], +m[3])],
  [/^gel$/, true, u => { const p = playerEntity(u).position; return goTo(p.x, p.y, p.z, 2); }],
  [/^(eve dön|üsse dön)$/, true, () => base.location ? goTo(base.location.x, base.location.y, base.location.z, 2) : say("Henüz üssüm yok.")],
  [/^bekle$/, true, () => { pause(); say("Bekliyorum."); }],
  [/^zıpla$/, true, () => hold("jump", 500)],
  [/^eğil$/, true, () => hold("sneak", 2000)],
  [/^dans$/, true, async () => { for (let i = 0; i < 6 && socketAlive(); i++) { await hold("sneak", 200); await hold("jump", 300); } }],
  [/^bak$/, true, u => bot.lookAt(playerEntity(u).position.offset(0, 1.6, 0))],
  [/^uyu$/, true, async () => {
    const bed = bot.findBlock({ matching: b => bot.isABed(b), maxDistance: 4 });
    if (!bed) return say("Yakınımda yatak yok.");
    pause();
    await bot.sleep(bed);
    say("İyi geceler.");
  }],
  [/^uyan$/, true, () => bot.wake()],
  [/^zırh giy$/, true, async () => { await wearArmor(); say("Zırhımı kontrol ettim."); }],
  [/^kazma al$/, true, () => equipByName("_pickaxe")],
  [/^kılıç al$/, true, () => equipByName("_sword")],
  [/^balta al$/, true, () => equipByName("_axe")],
  [/^elindekini at$/, true, () => bot.heldItem ? toss([bot.heldItem]) : say("Elim boş.")],
  [/^hepsini at$/, true, () => toss(bot.inventory.items())],
  [/^balık tut$/, true, async () => { pause(); await equipByName("fishing_rod"); await bot.fish(); say("Bir şey yakaladım!"); }],
  [/^savun$/, true, async () => {
    const mob = nearestHostile();
    if (!mob) return say("Düşman yok.");
    pause();
    const mine = generation;
    const sword = bot.inventory.items().find(i => i.name.endsWith("_sword"));
    if (sword) await bot.equip(sword, "hand");
    for (let i = 0; i < 20 && socketAlive() && mine === generation && mob.isValid; i++) {
      if (bot.entity.position.distanceTo(mob.position) < 3.5) {
        await bot.lookAt(mob.position.offset(0, 1, 0));
        bot.attack(mob);
      }
      await new Promise(r => setTimeout(r, 700));
    }
  }]
];

async function runCommand(username, clean) {
  const text = clean.toLowerCase()
    .replace(/^.*?petsiseai[\s,:!]*/, "")
    .replace(/\s+/g, " ")
    .trim();

  for (const [pattern, ownerOnly, action] of COMMANDS) {
    const match = text.match(pattern);
    if (!match) continue;

    if (ownerOnly && !OWNERS.includes(username.toLowerCase())) {
      say("Bunu sadece kurucular isteyebilir.");
      return true;
    }

    stats.commands++;

    try {
      if (!bot?.entity) throw new Error("Henüz hazır değilim.");
      await action(username, match);
    } catch (error) {
      if (isCancelledGoalError(error)) return true;

      console.error("Komut hatası:", error.message);
      say("Bunu yapamadım.");
    }

    return true;
  }

  return false;
}

// ================= OYUNCU İSTEKLERİ =================

async function playerIntent(username, message) {
  const result = await askAI([
    {
      role: "system",
      content: `
Minecraft oyuncu isteklerini JSON olarak sınıflandır.

Şema:
{"action":"chat|mine|explore|follow|stop|resume|status|base","target":"","reply":""}

mine: Sürekli blok kaz.
explore: Keşfet.
follow: Oyuncuyu takip et. target oyuncu adıdır.
stop: Dur.
resume: Devam et.
status: Durum bildir.
base: Üs hedefi.

Sadece JSON döndür.
`
    },
    {
      role: "user",
      content: `${username}: ${message}`
    }
  ], true);

  const parsed = JSON.parse(result);

  const allowed = [
    "chat", "mine", "explore", "follow",
    "stop", "resume", "status", "base"
  ];

  if (!allowed.includes(parsed.action)) {
    parsed.action = "chat";
  }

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
    if (now - time > 30000) {
      recentMessages.delete(oldKey);
    }
  }

  try {
    if (await runCommand(username, clean)) return;

    const intent = await playerIntent(username, clean);

    // Cevap beklenirken bot çıkmış olabilir.
    if (!bot) return;

    if (
      !["chat", "status"].includes(intent.action) &&
      !OWNERS.includes(username.toLowerCase())
    ) {
      say("Bunu sadece kurucular isteyebilir.");
      return;
    }

    const player = profile(username);
    player.requests++;

    let answer = "";

    switch (intent.action) {
      case "mine":
        pause();
        autonomous = true;
        currentGoal = "mine";
        startLife();
        answer = "Sürekli blok kazmaya başlıyorum! ⛏️";
        break;

      case "explore":
        pause();
        autonomous = true;
        currentGoal = "explore";
        startLife();
        answer = "Keşfe başlıyorum!";
        break;

      case "follow": {
        const wanted = String(intent.target || "").toLowerCase();
        const target =
          ["ben", "beni"].includes(wanted)
            ? username
            : Object.keys(bot.players).find(
                name => name.toLowerCase() === wanted
              );

        if (!target) {
          answer = "Kimi takip etmemi istiyorsun?";
          break;
        }

        pause();
        followTarget = target;
        autonomous = true;
        startLife();

        answer = `${target} oyuncusunu takip edeceğim.`;
        break;
      }

      case "base":
        pause();
        autonomous = true;
        currentGoal = "base";
        startLife();
        answer = "Üs alanımı arıyorum!";
        break;

      case "stop":
        stopMining("Oyuncu isteği");
        autonomous = false;
        followTarget = null;
        followGoalTarget = null;
        answer = "Tamam, durdum.";
        break;

      case "resume":
        pause();
        autonomous = true;
        currentGoal = "survive";
        startLife();
        answer = "Hayatta kalmaya devam ediyorum!";
        break;

      case "status":
        answer =
          `Can: ${bot.health}/20. ` +
          `Açlık: ${bot.food}/20. ` +
          `Hedef: ${currentGoal}. ` +
          `Envanter: ${inventoryText()}`;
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

// ================= MINECRAFT BAĞLANTISI =================

function startMinecraftBot() {
  if (bot || starting) {
    return {
      success: true,
      message: "Bot zaten bağlı veya bağlanıyor."
    };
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
    scheduleReconnect();
    throw error;
  }

  bot = newBot;

  newBot.loadPlugin(pathfinder);
  newBot.loadPlugin(collectBlock);

  let died = false;

  newBot.on("login", () => {
    starting = false;

    console.log("Minecraft bağlantısı başarılı.");

    // Bağlantı 60 saniye sağlam kalırsa bekleme süresini sıfırla.
    if (stableTimer) clearTimeout(stableTimer);

    stableTimer = setTimeout(() => {
      stableTimer = null;

      if (bot === newBot) reconnectDelay = MIN_RECONNECT_MS;
    }, 60000);
  });

  newBot.on("spawn", () => {
    if (bot !== newBot) return;

    configureMovements();

    if (died) {
      died = false;
      if (autonomous) startLife();
    }

    if (!authenticated) {
      authenticated = true;

      setTimeout(() => {
        if (bot !== newBot || !socketAlive(newBot)) return;

        safeChat(`/login ${MC_PASSWORD}`, newBot);

        setTimeout(() => {
          if (bot !== newBot || rtpDone || !socketAlive(newBot)) return;

          rtpDone = true;
          safeChat("/rtp", newBot);

          setTimeout(() => {
            if (bot === newBot && socketAlive(newBot)) {
              autonomous = true;
              currentGoal = "survive";
              startLife();
            }
          }, 10000);
        }, 5000);
      }, 2500);
    }
  });

  newBot.on("chat", (username, message) => {
    handlePlayerMessage(username, message);
  });

  newBot.on("death", () => {
    died = true;
    stopMining("Öldü");

    remember("hayatta kalma", "PetSiseAI öldü.", false);
  });

  newBot.on("playerJoined", player => {
    profile(player.username);
    saveMemory();

    console.log("Oyuncu katıldı:", player.username);
  });

  newBot.on("error", error => {
    // Bağlantı kapanırken oluşan EPIPE normaldir. Sadece kısa bir not yaz.
    if (error.code === "EPIPE" || error.code === "ECONNRESET") {
      console.log("Bağlantı yazma hatası:", error.code);
      return;
    }

    console.error("Minecraft hatası:", error.message);
  });

  newBot.on("kicked", reason => {
    const text = typeof reason === "string" ? reason : JSON.stringify(reason);

    console.log("Sunucudan atıldı:", text);

    // Sunucunun istediği bekleme süresini kaydet. Örnek: "wait 14 seconds".
    const wait = text.match(/wait\s+(\d+)\s+seconds?/i);

    if (wait) {
      kickedWaitMs = Number(wait[1]) * 1000;
    }
  });

  newBot.on("end", reason => {
    console.log("Minecraft bağlantısı kapandı:", reason);

    // Eski bir botun kapanışı yeni botu etkilemesin.
    if (bot !== newBot) return;

    stopMining("Bağlantı kapandı");

    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = null;
    }

    bot = null;
    starting = false;
    authenticated = false;
    rtpDone = false;
    miningBusy = false;
    followTarget = null;
    followGoalTarget = null;

    if (!manuallyStopped && AUTO_START) {
      scheduleReconnect();
    }
  });

  return {
    success: true,
    message: "PetSiseAI bağlantısı başlatıldı."
  };
}

// ================= HTTP API =================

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
  const pathname = new URL(req.url, "http://localhost").pathname;

  // Herkese açık olduğu için üs koordinatları burada paylaşılmaz.
  if (req.method === "GET" && pathname === "/health") {
    return send(res, 200, {
      online: true,
      minecraft: !!bot,
      starting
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

        if (!text) {
          throw new Error("Bilgi boş.");
        }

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

// ================= SUNUCU =================

server.listen(PORT, "0.0.0.0", () => {
  console.log("PetSiseAI ULTRA 200 hazır!");
  console.log("Groq modeli:", MODEL);

  if (!OWNERS.length) {
    console.log("OWNERS boş: kimse bota komut veremez.");
  }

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
