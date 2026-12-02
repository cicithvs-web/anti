/**
 * server/hermes/tools/sequentialThinking.js — Built-in Sequential Thinking tanpa ketergantungan MCP luar.
 */

async function toolSequentialThinking(args = {}) {
  const thought = String(args.thought || "").trim();
  const num = Math.max(1, Number(args.thoughtNumber) || 1);
  const total = Math.max(num, Number(args.totalThoughts) || num);
  const next = Boolean(args.nextThoughtNeeded);
  const rev = args.isRevision ? ` (revisi langkah #${args.revisesThought || "?"})` : "";

  return JSON.stringify({
    thoughtNumber: num,
    totalThoughts: total,
    nextThoughtNeeded: next,
    status: next ? "lanjutkan ke langkah pemikiran berikutnya" : "penalaran selesai — lanjutkan ke tindakan/jawaban",
    recorded: `${num}/${total}${rev}: ${thought.slice(0, 200)}`
  });
}

module.exports = { toolSequentialThinking };
