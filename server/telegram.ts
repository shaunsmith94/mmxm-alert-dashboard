import { telegramConfigured } from "./feeds";

export async function sendTelegram(text: string): Promise<"sent" | "skipped" | "failed"> {
  if (!telegramConfigured()) return "skipped";
  const token = process.env.TELEGRAM_BOT_TOKEN!;
  const chatId = process.env.TELEGRAM_CHAT_ID!;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      console.warn("Telegram send failed", res.status, await res.text());
      return "failed";
    }
    return "sent";
  } catch (err) {
    console.warn("Telegram send error", err);
    return "failed";
  }
}
