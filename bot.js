
/* 1. Bu değişkenleri Minecraft AI değişkenlerinin yanına ekle. */
let noPickaxeWarningSent = false;
let lastBotChatAt = 0;

/* 2. Bot mesajlarını hız sınırına al. */
function safeBotChat(bot, message) {
  if (!bot || mcBot !== bot) return;

  const now = Date.now();
  if (now - lastBotChatAt < 3000) return;

  lastBotChatAt = now;
  bot.chat(String(message).slice(0, MAX_CHAT_LENGTH));
}

/* 3. configureMovements içindeki canDig ayarını değiştir. */
// Eski: movements.canDig = false;
movements.canDig = true;

/* 4. hasMiningPickaxe fonksiyonunu tamamen değiştir. */
function hasMiningPickaxe(bot) {
  return bot.inventory.items().some(item =>
    /^(wooden|stone|iron|golden|diamond|netherite)_pickaxe$/.test(item.name)
  );
}

/* 5. mineOneOre fonksiyonunu tamamen değiştir. */
async function mineOneOre(bot, block, generation) {
  if (mcBot !== bot || generation !== miningGeneration) return;

  if (!hasMiningPickaxe(bot)) {
    if (!noPickaxeWarningSent) {
      safeBotChat(bot, "Kazmam yok. Madenciliği şimdilik duraklatıyorum.");
      noPickaxeWarningSent = true;
    }

    rememberExperience(
      "madencilik",
      "Kazma olmadığı için madencilik duraklatıldı.",
      false
    );

    currentGoal = "idle";
    stopMining("Kazma yok");
    return;
  }

  noPickaxeWarningSent = false;
  console.log("Maden bulundu:", block.name, block.position);

  try {
    await bot.collectBlock.collect(block);

    if (mcBot !== bot || generation !== miningGeneration) return;

    console.log("Maden toplandı:", block.name);
    rememberExperience("madencilik", `${block.name} başarıyla kazıldı.`, true);
  } catch (error) {
    console.error("Maden kazma hatası:", error.message);
    rememberExperience("madencilik", error.message, false);
  }
}

/* 6. startMining fonksiyonunun içine, miningActive = true
   satırından hemen önce ekle. */
noPickaxeWarningSent = false;

/* 7. Kurucu listesini değiştir. */
const protectedPlayers = ["bkankkaan", "osuranta6731"];
