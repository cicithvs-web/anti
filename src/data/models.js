// Daftar provider & fallback sebelum daftar asli diambil dari /api/models
export const PROVIDERS = [
  { id: 'agy', label: 'Antigravity' },
  { id: 'kiro', label: 'Kiro' },
  { id: 'api', label: 'API' },
];

export const DEFAULT_PROVIDER = 'agy';
export const DEFAULT_MODEL = 'gemini-3.8-flash-high';
export const DEFAULT_KIRO_MODEL = 'auto';
export const DEFAULT_API_MODEL = 'gpt-6.1-sol';
export const DEFAULT_UPLOAD_LIMITS = { files: 20, fileSizeMb: 100 };

export const MODELS = [
  { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)', desc: 'Default Antigravity' },
];

export const KIRO_MODELS = [
  { id: 'auto', name: 'Auto (Optimal)', badge: '1x Credit', desc: '1M ctx · Pilih model terbaik otomatis sesuai tugas' },
];

export const API_MODELS = [
  { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', badge: 'OpenAI', desc: 'gpt-6.1-sol' },
];
