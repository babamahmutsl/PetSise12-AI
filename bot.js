
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.OPENAI_API_KEY;
const ACCESS_TOKEN = process.env.PETSISE_TOKEN;
const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";

// Gerçek Minecraft mute bağlantısı daha sonra kurulacak.
const MUTE_EXECUTOR_URL = process.env.MUTE_EXECUTOR_URL || "";
const MUTE_EXECUTOR_TOKEN = process.env.MUTE_EXECUTOR_TOKEN || "";

const CONFIG_FILE = path.join(__dirname, "sunucu_bilgileri.json");
const MEMORY_FILE = path.join(__dirname, "memory.json");

if (!API_KEY || !ACCESS_TOKEN) {
  console.error("OPENAI_API_KEY ve PETSISE_TOKEN gerekli!");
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

  return a.length === b.length &&
    crypto.timingSafeEqual(a, b);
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
        reject(new Error("JSON biçimi hatalı."));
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
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error?.message || "Yapay zekâ bağlantı hatası."
    );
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
Sen PetSiseAI adlı Minecraft sunucu asistanısın.

SUNUCU BİLGİLERİ:
${JSON.stringify(config, null, 2)}

ONAYLANMIŞ ÖĞRENİLEN BİLGİLER:
${knowledgeText()}

KURALLAR:
- Türkçe konuş.
- Samimi ve anlaşılır cevaplar ver.
- Bilmediğin bilgileri uydurma.
- Şifreleri ve özel bilgileri isteme.
- Onaylanmamış öğretileri kesin bilgi olarak sunma.
- Gerçekleştirmediğin işlemi yaptım deme.
- Yalnızca mesajında PetSiseAI adı geçen oyunculara cevap ver.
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
    {
      role: "user",
      content: `${player}: ${message}`
    }
  ]);

  return { player, answer };
}

function handleTeach(body) {
  const player = String(body.player || "Oyuncu").slice(0, 32);
  const text = String(body.text || "").trim().slice(0, 1000);

  if (!text) {
    throw new Error("Öğretilecek bilgi boş olamaz.");
  }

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
  const index = memory.pending.findIndex(
    item => item.id === body.id
  );

  if (index === -1) {
    throw new Error("Bekleyen bilgi bulunamadı.");
  }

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

async function executeMute(player, durationSeconds, reason) {
  if (!MUTE_EXECUTOR_URL || !MUTE_EXECUTOR_TOKEN) {
    return {
      executed: false,
      message: "Minecraft mute bağlantısı henüz kurulmadı."
    };
  }

  const response = await fetch(MUTE_EXECUTOR_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MUTE_EXECUTOR_TOKEN}`
    },
    body: JSON.stringify({
      player,
      durationSeconds,
      reason
    })
  });

  if (!response.ok) {
    throw new Error("Minecraft mute bağlantısı başarısız.");
  }

  return {
    executed: true,
    message: "Mute bağlantısı işlemi kabul etti."
  };
}

async function handleModeration(body) {
  const target = String(body.target || "").slice(0, 32);
  const evidence = String(body.evidence || "").slice(0, 3000);

  if (!target || !evidence) {
    throw new Error("Oyuncu ve kanıt gerekli.");
  }

  const protectedPlayers = [
    "bkank_kaan",
    "osuranta6731"
  ];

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

action seçenekleri:
none, warn, mute, kick, ban

YETKİLER:
- mute: PetSiseAI uygulayabilir.
- kick: Yalnızca adminlere öner.
- ban: Yalnızca adminlere öner.
- warn: Uyarı önerebilir.
- none: Kanıt yetersizse seç.

Kick ve ban asla uygulama.
Kanıt olmadan ceza verme.
durationSeconds mute süresi olsun.
Şüpheli veya belirsiz durumlarda none seç.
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

  if (
    !Number.isFinite(decision.confidence) ||
    decision.confidence < 0 ||
    decision.confidence > 1
  ) {
    throw new Error("Geçersiz güven puanı.");
  }

  let muteResult = null;

  if (decision.action === "mute" && decision.confidence >= 0.8) {
    const duration = Math.min(
      Math.max(Number(decision.durationSeconds) || 300, 60),
      3600
    );

    muteResult = await executeMute(
      target,
      duration,
      decision.reason
    );
  }

  const report = {
    id: crypto.randomUUID(),
    target,
    decision,
    muteResult,
    createdAt: new Date().toISOString()
  };

  memory.reports.push(report);
  saveMemory();

  return {
    success: true,
    report,
    message:
      decision.action === "ban" || decision.action === "kick"
        ? "Adminlere işlem önerisi oluşturuldu."
        : decision.action === "mute"
          ? muteResult?.executed
            ? "Mute işlemi bağlantıya gönderildi."
            : "Mute önerildi fakat Minecraft bağlantısı henüz yok."
          : "Moderasyon değerlendirmesi tamamlandı."
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return send(res, 200, {
      online: true,
      name: "PetSiseAI"
    });
  }

  if (!authorized(req)) {
    return send(res, 401, {
      error: "Yetkisiz erişim."
    });
  }

  try {
    const body = await readBody(req);
    let result;

    if (req.method === "POST" && req.url === "/chat") {
      result = await handleChat(body);
    } else if (req.method === "POST" && req.url === "/teach") {
      result = handleTeach(body);
    } else if (req.method === "POST" && req.url === "/approve") {
      result = handleApprove(body);
    } else if (req.method === "POST" && req.url === "/moderate") {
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
  console.log(`Port: ${PORT}`);
});
