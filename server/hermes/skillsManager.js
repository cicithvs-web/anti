/**
 * server/hermes/skillsManager.js — Pustaka Keahlian Dua Tingkat (Global + Per-Sesi).
 */

const fs = require("fs");
const path = require("path");
const { sessionWorkspacePath, SANDBOX_HOME } = require("./paths");

const GLOBAL_SKILLS_DIR = path.join(__dirname, "skills");

function getWorkspaceSkillsDir(sessionId) {
  if (!sessionId) return null;
  return path.join(sessionWorkspacePath(sessionId), ".skills");
}

function parseSkillMetadata(content, fallbackName) {
  const frontmatterMatch = String(content || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!frontmatterMatch) {
    const lines = String(content || "").split("\n").map((l) => l.trim()).filter(Boolean);
    const desc = lines[1] || `Keahlian untuk ${fallbackName}`;
    return { name: fallbackName, description: desc, body: String(content || "") };
  }
  const rawYaml = frontmatterMatch[1];
  const body = frontmatterMatch[2];
  const nameMatch = rawYaml.match(/^name:\s*(.+)$/m);
  const descMatch = rawYaml.match(/^description:\s*(.+)$/m);
  return {
    name: nameMatch ? nameMatch[1].trim() : fallbackName,
    description: descMatch ? descMatch[1].trim() : `Keahlian untuk ${fallbackName}`,
    body
  };
}

function scanSkillsFromDir(dirPath, scope = "global", sessionId = null) {
  const skillsMap = new Map();
  if (!dirPath || !fs.existsSync(dirPath)) return skillsMap;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFilePath = path.join(dirPath, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFilePath)) continue;
      try {
        const content = fs.readFileSync(skillFilePath, "utf8");
        const meta = parseSkillMetadata(content, entry.name);
        skillsMap.set(meta.name.toLowerCase(), {
          name: meta.name,
          description: meta.description,
          filePath: skillFilePath,
          scope,
          sessionId
        });
      } catch (_) {}
    }
  } catch (_) {}
  return skillsMap;
}

let cachedGlobalSkills = null;

function getSkillsMap(sessionId = null) {
  if (!cachedGlobalSkills) cachedGlobalSkills = scanSkillsFromDir(GLOBAL_SKILLS_DIR, "global");
  const combined = new Map(cachedGlobalSkills);
  if (sessionId) {
    const wsDir = getWorkspaceSkillsDir(sessionId);
    if (wsDir && fs.existsSync(wsDir)) {
      for (const [k, v] of scanSkillsFromDir(wsDir, "workspace", sessionId).entries()) {
        combined.set(k, v);
      }
    }
  }
  return combined;
}

function listSkills(sessionId = null) {
  return Array.from(getSkillsMap(sessionId).values()).map((s) => ({
    name: s.name,
    description: s.description,
    scope: s.scope || "global",
    filePath: s.filePath
  }));
}

function getSkillsPromptIndex(sessionId = null) {
  const allSkills = listSkills(sessionId);
  if (allSkills.length === 0) return "";
  const lines = [
    "Katalog Keahlian Khusus (Skills):",
    "Panggil `read_skill({ skill_name: \"...\" })` sebelum mengeksekusi tugas relevan:"
  ];
  for (const s of allSkills) {
    lines.push(`- \`${s.name}\`${s.scope === "workspace" ? " (Skill Sesi)" : ""}: ${s.description}`);
  }
  return lines.join("\n");
}

function readSkill(queryName, sessionId = null) {
  if (!queryName || typeof queryName !== "string") return "❌ Parameter 'skill_name' wajib diisi.";
  const clean = queryName.trim().toLowerCase().replace(/[^a-z0-9_\-]/g, "");
  const map = getSkillsMap(sessionId);
  if (map.has(clean)) return fs.readFileSync(map.get(clean).filePath, "utf8");
  for (const [key, val] of map.entries()) {
    if (key.includes(clean) || clean.includes(key)) return fs.readFileSync(val.filePath, "utf8");
  }
  const available = Array.from(map.keys()).join(", ");
  return `❌ Skill '${queryName}' tidak ditemukan. Skill yang tersedia: [${available}].`;
}

function saveUserSkill(sessionId, { name, description, content }) {
  if (!sessionId) throw new Error("SessionId wajib diisi.");
  const cleanName = String(name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_").replace(/_+/g, "_");
  if (!cleanName) throw new Error("Nama skill tidak valid.");
  const cleanDesc = description ? String(description).trim() : `Keahlian khusus untuk ${cleanName}`;
  const trimmed = String(content || "").trim();
  if (!trimmed) throw new Error("Konten skill wajib diisi.");

  const targetDir = path.join(getWorkspaceSkillsDir(sessionId), cleanName);
  fs.mkdirSync(targetDir, { recursive: true });
  const fileContent = trimmed.startsWith("---")
    ? trimmed
    : `---\nname: ${cleanName}\ndescription: ${cleanDesc}\n---\n\n${trimmed}\n`;
  const targetFile = path.join(targetDir, "SKILL.md");
  fs.writeFileSync(targetFile, fileContent, "utf8");

  return {
    success: true,
    name: cleanName,
    description: cleanDesc,
    filePath: targetFile,
    sandboxPath: `${SANDBOX_HOME}/.skills/${cleanName}/SKILL.md`
  };
}

module.exports = {
  parseSkillMetadata,
  listSkills,
  getSkillsPromptIndex,
  readSkill,
  saveUserSkill,
  getWorkspaceSkillsDir
};
