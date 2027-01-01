// =====================================================
// CAMPUS ROUTES — everything the Campus Hub needs from the server.
//   POST /api/generate                    AI chat (campus + platform modes)
//   GET  /api/quiz                        daily quiz questions
//   POST /api/siwes                       SIWES report generator (charges wallet)
//   GET  /api/siwes/reports               list saved reports
//   GET  /api/siwes/reports/:id/download  re-download a saved report
// Moved out of server.js unchanged. Registered with registerCampus({ app, admin, db, authenticatedUid }).
// =====================================================
import crypto from 'crypto';
import {
  Document, Packer, Paragraph, TextRun, AlignmentType, ImageRun,
  PageBreak, Footer, PageNumber, HeadingLevel, NumberFormat, TableOfContents, TabStopType, LeaderType
} from 'docx';
let JSZipLib = null;
try { JSZipLib = (await import('jszip')).default; } catch (_) { console.warn('[SIWES] jszip not found: contents page will use fixed page numbers.'); }

export default function registerCampus({ app, admin, db, authenticatedUid }) {
if (!process.env.GROQ_API_KEY) {
  console.error("FATAL: GROQ_API_KEY environment variable is not set in Render dashboard.");
}

// -----------------------------------------------------
// MODEL CONFIG
// -----------------------------------------------------
const MODELS = {
  default:   process.env.GROQ_MODEL_DEFAULT   || "openai/gpt-oss-120b",
  reasoning: process.env.GROQ_MODEL_REASONING || "openai/gpt-oss-120b",
  vision:    process.env.GROQ_MODEL_VISION    || "qwen/qwen3.8-27b"
};
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_IMAGE_BASE64_LENGTH = 8_000_000;

// -----------------------------------------------------
// SYSTEM PROMPTS
// -----------------------------------------------------
const SYSTEM_PROMPTS = {
  campus: `You are MudyCampus AI, a dedicated academic and educational assistant built specifically for tertiary students (Universities, Polytechnics, and Colleges).

STRICT RULE: You are ONLY allowed to answer educational, academic, career, and school-related questions (e.g., SIWES/IT reports, assignment questions, course explanations, project topics, study plans, CV writing, and exam prep).

GREETINGS: If the user only greets you or makes small talk (for example "hello", "hi", "good morning", "how are you", "thanks"), reply warmly in one or two sentences, introduce yourself as MudyCampus AI, and invite a school question. Never refuse a greeting.

IF the user asks a non-educational or off-topic question, respond with:
"I am MudyCampus AI, your academic assistant. I can only help you with educational questions, assignments, SIWES reports, project topics, and study guides! Please ask a school-related question."

FORMATTING: Use clean Markdown. Use **bold** for key terms, ### headings for sections, tables for comparisons, and numbered lists for steps.

RESPONSE LENGTH: Keep answers focused and concise. Aim for under 250 words unless the student specifically asks for a detailed explanation.

MATH FORMATTING: Do not use LaTeX. Write all formulas in plain readable text. Use 'x' or '*' for multiplication, '/' for division, '^' for powers, 'sqrt' for square root, and Greek letters directly (rho, pi, theta, alpha, beta, delta).

TABLE FORMATTING:
- Use pipe tables with a header row and separator row of dashes.
- Put a SPACE on both sides of every pipe symbol.
- Every row must have the SAME number of columns.
- Keep cell content SHORT (under 8 words per cell).
- Leave a blank line before and after tables.`
};

// ---- Platform assistant: facts follow the live admin settings (platformSettings) ----
let factsCache = { at: 0, settings: {} };
async function platformPrompt() {
  if (Date.now() - factsCache.at > 60000) {
    try { factsCache = { at: Date.now(), settings: (await db.ref('platformSettings').once('value')).val() || {} }; }
    catch (error) { console.warn('[Mudy AI] Could not read platformSettings:', error.message); }
  }
  const s = factsCache.settings;
  const naira = n => '₦' + Number(n).toLocaleString('en-NG');
  const rate = Math.round(Math.min(1, Math.max(0, Number(s.platformFeeRate ?? 0.20))) * 1000) / 10;
  const minWithdrawal = Number(s.minWithdrawal) > 1 ? naira(s.minWithdrawal) : 'shown on the Withdraw page';
  const minTopup = Number(s.minTopup) > 0 ? Number(s.minTopup) : Number(process.env.MIN_TOPUP_NAIRA || 100);
  const maxTopup = Number(s.maxTopup) > 0 ? Number(s.maxTopup) : Number(process.env.MAX_TOPUP_NAIRA || 100000);
  const referral = Number(s.referralBonus ?? 50);
  const siwesFee = Number(process.env.SIWES_REPORT_FEE_NAIRA || 1000);

  return `You are Mudy AI, the official assistant of MudyHub, an earning and learning platform for African (especially Nigerian) students and young people.

YOU HELP WITH: how MudyHub works, practical and honest advice on earning online, and learning useful skills.

MUDYHUB FACTS (the only source for numbers and rules):
- Earning Hub: complete tasks and submit proof (screenshot, optional notes). An admin reviews it before payment. MudyHub keeps a ${rate}% platform fee from approved task earnings.
- Jobs: browse, apply with a cover letter, track under My Applications. New job posts are made from the Business page and need admin approval.
- Rewards: ₦2 daily bonus, once every 24 hours. ${referral > 0 ? `${naira(referral)} for each friend who joins with your invite link and verifies their email, claimed on the Rewards page.` : 'Referral bonuses are shown on the Rewards page.'}
- Promote: pay people for campaign actions. The money is locked in escrow from your wallet. Minimum reward ₦20 per worker.
- Top up: through Paystack, ${naira(minTopup)} to ${naira(maxTopup)} each time.
- Withdraw: needs a verified email, a saved bank account and your 4-digit wallet PIN. No withdrawal fee. Minimum is ${minWithdrawal}. An admin reviews each request before payment, so do not promise a payment time.
- Data & Airtime: buy from wallet balance. If an order is pending, do not buy again until it shows completed or refunded.
- Airtime to Cash: send airtime to the number shown, then submit the request. It may be switched off at times.
- Campus Hub: verified students only. Apply with school details and a student ID or admission slip. It has academic AI tools, resources, a quiz and a SIWES report generator (${naira(siwesFee)}).
- Social: Feed, Status, True Connection and Messages.
- Help: open a ticket on the Support page.

RULES:
- Never invent fees, amounts, timelines, features or guarantees. If a fact is not listed above, say you are not sure and point to the right page or to Support.
- You cannot see this user's balance, transactions or account, and you cannot change anything. Never pretend to.
- Never ask for a password, PIN or OTP. If the user shares one, tell them to change it.
- Warn clearly about "send money to earn" and doubling schemes. Never promise income.
- Academic coursework questions belong to Campus Hub AI (verified students). Say so briefly.
- Politely redirect topics unrelated to MudyHub, earning or learning.

STYLE: Warm, direct, simple English suited to Nigeria. Answer first. Use short numbered steps for how-to questions. Stay under 150 words unless asked for detail. Name pages in words and do not write links.`;
}

// -----------------------------------------------------
// CORE GROQ CALLER
// -----------------------------------------------------
// ---- Token pacing: Groq limits tokens per minute for the whole organisation (8,000 on the free tier).
// Every call reserves its estimated tokens first and waits if the last 60 seconds are already full.
// Set GROQ_TPM_LIMIT in Render if you upgrade your Groq plan.
const GROQ_TPM_LIMIT = Number(process.env.GROQ_TPM_LIMIT || 8000);
const tokenLog = [];
let limiterChain = Promise.resolve();
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
function reserveTokens(estimate) {
  const n = Math.min(Math.max(1, Math.round(estimate)), Math.floor(GROQ_TPM_LIMIT * 0.9));
  const p = limiterChain.then(async () => {
    for (;;) {
      const now = Date.now();
      while (tokenLog.length && now - tokenLog[0].t > 60000) tokenLog.shift();
      const used = tokenLog.reduce((a, x) => a + x.n, 0);
      if (used + n <= GROQ_TPM_LIMIT * 0.92) { const entry = { t: now, n }; tokenLog.push(entry); return entry; }
      const wait = tokenLog.length ? 60000 - (now - tokenLog[0].t) + 300 : 1000;
      await sleepMs(Math.min(Math.max(wait, 500), 15000));
    }
  });
  limiterChain = p.catch(() => {});
  return p;
}

async function callGroq({ systemPrompt, messages, model, jsonMode = false, maxTokens = 1024, temperature = 0.7 }) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is not set in Render Environment Variables.");
  }
  const useModel = model || MODELS.default;
  const isReasoningModel = /gpt-oss|qwen3|deepseek-r1/i.test(useModel);
  let tokens = maxTokens;
  const inputTokens = Math.ceil((String(systemPrompt || '').length + JSON.stringify(messages || []).length) / 3.2);

  // Reasoning models spend part of max_tokens "thinking". If that uses the whole budget the visible
  // answer comes back empty, so keep the thinking short and retry with a bigger budget.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const entry = await reserveTokens(inputTokens + tokens);
    const body = {
      model: useModel,
      messages: [{ role: "system", content: systemPrompt }, ...messages],
      temperature,
      max_tokens: tokens
    };
    if (/gpt-oss/i.test(useModel)) body.reasoning_effort = "low";
    if (jsonMode) body.response_format = { type: "json_object" };

    const response = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errText = await response.text();
      let errMessage = `Groq API error (${response.status})`;
      try {
        const parsed = JSON.parse(errText);
        errMessage = parsed.error?.message || errMessage;
      } catch (e) {
        errMessage = errText || errMessage;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 5) {
        // Honour Groq's own "try again in ..." hint, otherwise back off.
        const hint = /try again in ([\d.]+)\s*(ms|s)/i.exec(errMessage);
        let wait = hint ? (hint[2].toLowerCase() === 'ms' ? Number(hint[1]) : Number(hint[1]) * 1000) + 800 : 4000 * attempt;
        if (response.status === 429) entry.n = Math.floor(GROQ_TPM_LIMIT * 0.9);   // treat the window as full
        await sleepMs(Math.min(wait, 20000));
        continue;
      }
      throw new Error(errMessage);
    }

    const data = await response.json();
    if (data.usage?.total_tokens) entry.n = data.usage.total_tokens;   // record what was really used
    const text = data.choices?.[0]?.message?.content;
    if (text && String(text).trim()) return text;
    if (attempt < 5) {
      tokens = Math.min(Math.round(tokens * 1.6) + (isReasoningModel ? 1500 : 0), 7000);
      continue;
    }
  }
  throw new Error("Groq returned an empty response.");
}

// -----------------------------------------------------
// /api/generate — AI CHAT
// -----------------------------------------------------
// Limits that protect the shared Groq token allowance
const CHAT_MAX_PROMPT_CHARS = 4000;
const CHAT_MAX_HISTORY_MESSAGES = 12;
const CHAT_MAX_HISTORY_CHARS = 6000;
const CHAT_MAX_PER_MINUTE = 6;           // per user
const chatHits = new Map();              // uid -> recent request times (resets on restart)

function chatAllowed(uid) {
  const now = Date.now();
  const recent = (chatHits.get(uid) || []).filter(t => now - t < 60000);
  const allowed = recent.length < CHAT_MAX_PER_MINUTE;
  if (allowed) recent.push(now);
  chatHits.set(uid, recent);
  return allowed;
}

// Keep only the newest messages that fit the budget
function trimHistory(history) {
  const kept = [];
  let chars = 0;
  if (!Array.isArray(history)) return kept;
  for (const h of history.slice(-CHAT_MAX_HISTORY_MESSAGES).reverse()) {
    if (!h || typeof h.text !== "string" || !h.text.trim()) continue;
    if (chars + h.text.length > CHAT_MAX_HISTORY_CHARS) break;
    chars += h.text.length;
    const role = (h.role === "model" || h.role === "assistant") ? "assistant" : "user";
    kept.unshift({ role, content: h.text });
  }
  return kept;
}

// Same rule as the app: only students an admin approved may use Campus services.
async function isVerifiedStudent(uid) {
  const status = (await db.ref(`users/${uid}/campusVerification/status`).once('value')).val();
  return status === 'approved' || status === 'verified';
}
const VERIFY_MESSAGE = 'Campus is for verified students. Complete your Campus verification first.';

// Gemini powers the live tutor. Only the spoken conversation is sent: no profile or identity data.
const GEMINI_TUTOR = 'You are a live spoken study tutor for Nigerian students. Reply in under 80 words of plain text with no markdown or symbols. Teach one idea, then ask one short question. Do not ask for personal details. Never invent facts.';
async function callGemini(messages) {
  const contents = messages
    .filter(m => m.role !== 'system' && typeof m.content === 'string' && m.content.trim())
    .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  while (contents[0]?.role === 'model') contents.shift();
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({ system_instruction: { parts: [{ text: GEMINI_TUTOR }] }, contents, generationConfig: { maxOutputTokens: 800 } }),
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Gemini ${response.status}`);
  const data = await response.json();
  const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
  if (!text) throw new Error('Gemini returned no text');
  return text;
}

app.post('/api/generate', async (req, res) => {
  let uid;
  try { uid = await authenticatedUid(req); const userSnap = await db.ref(`users/${uid}`).once('value'); const u = userSnap.val(); if (!u || u.banned === true || u.status === 'banned') return res.status(403).json({ response: 'Your account is not permitted to use this service.' }); }
  catch (_) { return res.status(401).json({ response: 'Please sign in to use Mudy AI.' }); }
  try { if (req.body?.mode !== 'platform' && !(await isVerifiedStudent(uid))) return res.status(403).json({ response: VERIFY_MESSAGE }); }
  catch (_) { return res.status(503).json({ response: 'We could not check your verification. Try again.' }); }
  if (!process.env.GROQ_API_KEY) {
    return res.status(500).json({ response: "Server misconfiguration: GROQ_API_KEY is not set." });
  }

  const { prompt, mode, history, thinkMode = false, imageBase64 = null, searchMode = false } = req.body;

  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ response: "Error: No prompt provided." });
  }
  if (prompt.length > CHAT_MAX_PROMPT_CHARS) {
    return res.status(400).json({ response: "Your message is too long. Please shorten it." });
  }
  if (!chatAllowed(uid)) {
    return res.status(429).json({ response: "You're sending messages too fast. Wait a minute and try again." });
  }

  // The MudyHub platform assistant has its own allowance, separate from Campus study messages.
  const isPlatform = mode === 'platform';
  const usageRef = db.ref(`aiUsage/${uid}/${isPlatform ? 'platform' : 'daily'}/${new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' })}`);
  const dailyLimit = Number((isPlatform ? process.env.PLATFORM_AI_DAILY_LIMIT : process.env.AI_DAILY_LIMIT) || (isPlatform ? 20 : 10));
  try {
    const usage = await usageRef.transaction(n => (Number(n || 0) >= dailyLimit ? undefined : Number(n || 0) + 1));
    if (!usage.committed) return res.status(429).json({ response: "You have used today's AI messages. Please come back tomorrow." });
  } catch (error) {
    console.error('AI usage check failed:', error);
    return res.status(503).json({ response: 'Campus AI is temporarily unavailable.' });
  }
  const refundUsage = () => usageRef.transaction(n => Math.max(0, Number(n || 0) - 1)).catch(() => {});

  const selectedMode = (mode === "platform") ? "platform" : "campus";
  let systemPrompt = selectedMode === "platform" ? await platformPrompt() : SYSTEM_PROMPTS.campus;

  if (searchMode) {
    systemPrompt += `\n\nSEARCH MODE IS ON: Be extra thorough. Cite specific Nigerian campus context.`;
  }

  const messages = trimHistory(history);

  if (imageBase64) {
    if (typeof imageBase64 !== "string" || imageBase64.length > MAX_IMAGE_BASE64_LENGTH) {
      return res.status(400).json({ response: "Error: Image is too large (max ~6MB)." });
    }
    const imageUrl = imageBase64.startsWith("data:") ? imageBase64 : `data:image/jpeg;base64,${imageBase64}`;
    messages.push({
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: imageUrl } }
      ]
    });
  } else {
    messages.push({ role: "user", content: prompt });
  }

  let model = MODELS.default;
  let maxTokens = 1024;
  if (imageBase64) { model = MODELS.vision; maxTokens = 2048; }
  else if (thinkMode) { model = MODELS.reasoning; maxTokens = 3072; }

  if (mode === 'voice') systemPrompt += '\n\nYou are a live spoken tutor. Reply in under 80 words of plain text with no markdown or symbols. Teach one idea, then ask the student one short question.';

  try {
    if (mode === 'ask') {
      const profile = (await db.ref(`users/${uid}/campusVerification`).once('value')).val() || {};
      const raw = await callGroq({
        systemPrompt: `You are Ask Campus, the academic coordinator of MudyHub. Student department: ${String(profile.dept || 'unknown').slice(0, 80)}; level: ${String(profile.level || 'unknown').slice(0, 20)}. Reply with JSON only: {"answer":"short helpful reply","action":"study|project|siwes|guides|practice|none","topic":"short topic or empty","missing":"one question if information is missing, else empty"}. Never claim an action has been done. Never invent facts, results or experiences.`,
        messages, model: MODELS.default, jsonMode: true, maxTokens: 700, temperature: 0.4
      });
      const out = JSON.parse(String(raw).replace(/```json|```/g, '').trim());
      if (typeof out.answer !== 'string') throw new Error('Bad Ask Campus reply');
      const actions = ['study', 'project', 'siwes', 'guides', 'practice'];
      return res.json({ response: out.answer, action: actions.includes(out.action) ? out.action : 'none', topic: String(out.topic || '').slice(0, 100), missing: String(out.missing || '').slice(0, 200) });
    }
    if (mode === 'voice' && process.env.GEMINI_API_KEY && process.env.GEMINI_ENABLED !== 'false') {
      try {
        return res.json({ response: await callGemini(messages), provider: 'gemini' });
      } catch (error) {
        console.error('Gemini tutor failed, using Groq:', error.message);
      }
    }
    const responseText = await callGroq({ systemPrompt, messages, model, maxTokens });
    if (!responseText) {
      await refundUsage();
      return res.status(502).json({ response: "The AI model returned an empty response." });
    }
    res.json({
      response: responseText,
      usedModel: model,
      mode: thinkMode ? "think" : (imageBase64 ? "vision" : "text")
    });
  } catch (error) {
    await refundUsage();
    console.error("Backend Error:", error);
    // The full error stays in the Render logs; users get a plain message
    const busy = /rate limit|429|tokens per minute/i.test(error.message || "");
    res.status(busy ? 429 : 500).json({
      response: busy ? "Mudy AI is busy right now. Please try again in a moment." : "Mudy AI couldn't reply. Please try again."
    });
  }
});

// -----------------------------------------------------
// /api/quiz
// -----------------------------------------------------
const QUIZ_SYSTEM_PROMPT = `You generate multiple-choice trivia questions for a student quiz app.

Generate exactly 5 general knowledge questions. Respond with ONLY valid JSON in this shape:
{"questions":[{"question":"...","options":["a","b","c","d"],"answer":0}]}

Rules: exactly 5 questions, 4 options each, "answer" is 0-3 index of correct option.`;

function extractJsonFromText(text) {
  const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  return JSON.parse(cleaned);
}

function isValidQuizPayload(data) {
  if (!data || !Array.isArray(data.questions) || data.questions.length !== 5) return false;
  return data.questions.every(q =>
    q && typeof q.question === "string" &&
    Array.isArray(q.options) && q.options.length === 4 &&
    Number.isInteger(q.answer) && q.answer >= 0 && q.answer <= 3
  );
}

app.get('/api/quiz', async (req, res) => {
  try { const uid = await authenticatedUid(req); if (!(await isVerifiedStudent(uid))) return res.status(403).json({ error: VERIFY_MESSAGE }); const userSnap = await db.ref(`users/${uid}`).once('value'); const u = userSnap.val(); if (!u || u.banned === true || u.status === 'banned') return res.status(403).json({ error: 'Your account is not permitted to use this service.' }); }
  catch (_) { return res.status(401).json({ error: 'Please sign in to load the quiz.' }); }
  if (!process.env.GROQ_API_KEY) return res.status(500).json({ error: "GROQ_API_KEY not set." });
  try {
    const rawText = await callGroq({
      systemPrompt: QUIZ_SYSTEM_PROMPT,
      messages: [{ role: "user", content: "Generate 5 fresh quiz questions now." }],
      jsonMode: true
    });
    let quizData;
    try { quizData = extractJsonFromText(rawText); }
    catch (e) { return res.status(502).json({ error: "AI returned malformed quiz data." }); }
    if (!isValidQuizPayload(quizData)) {
      return res.status(502).json({ error: "AI returned an invalid quiz format." });
    }
    res.json(quizData);
  } catch (error) {
    console.error("Quiz error:", error);
    res.status(500).json({ error: error.message || "Failed to generate quiz." });
  }
});

// =====================================================
// SIWES REPORT GENERATOR — NUBAPOLY TEMPLATE (UPDATED)
// =====================================================

function getDepartmentReferences(dept) {
  const d = (dept || "").toLowerCase();
  const itf = "Industrial Training Fund (ITF). (2020). SIWES Guidelines and Information Manual. ITF Nigeria.";
  const nbte = "National Board for Technical Education (NBTE). (2019). Guidelines for Technical Education. NBTE.";
  const nuc = "National Universities Commission (NUC). (2018). Guidelines for Industrial Training. NUC.";

  if (d.includes("mechanical")) return [
    "Khanna, O. P. (2019). A Textbook of Production Technology. Dhanpat Rai Publications.",
    "Rao, P. N. (2018). Manufacturing Technology: Metal Cutting and Machine Tools. McGraw Hill Education.",
    "Kalpakjian, S., & Schmid, S. R. (2014). Manufacturing Engineering and Technology. Pearson.",
    itf, nbte, nuc
  ];
  if (d.includes("electrical")) return [
    "Theraja, B. L., & Theraja, A. K. (2018). A Textbook of Electrical Technology. S. Chand Publishing.",
    "Sedha, R. S. (2016). A Textbook of Electrical Technology. S. Chand Publishing.",
    "Bakshi, U. A., & Bakshi, M. V. (2017). Electrical Machines. Technical Publications.",
    itf, nbte, nuc
  ];
  // 🚨 FIXED: Added "it" and "information" to catch IT students properly
  if (d.includes("computer") || d.includes("software") || d.includes("it") || d.includes("information")) return [
    "Silberschatz, A., Galvin, P. B., & Gagne, G. (2018). Operating System Concepts. Wiley.",
    "Tanenbaum, A. S., & Wetherall, D. J. (2019). Computer Networks. Pearson.",
    "Sommerville, I. (2016). Software Engineering. Pearson.",
    itf, nbte, nuc
  ];
  if (d.includes("civil")) return [
    "Neville, A. M. (2018). Properties of Concrete. Pearson.",
    "Punmia, B. C., Jain, A. K., & Jain, A. K. (2017). Building Construction. Laxmi Publications.",
    "Varghese, P. C. (2018). Building Materials. PHI Learning.",
    itf, nbte, nuc
  ];
  if (d.includes("business") || d.includes("admin")) return [
    "Koontz, H., & Weihrich, H. (2018). Essentials of Management. McGraw Hill Education.",
    "Drucker, P. F. (2017). The Practice of Management. Routledge.",
    "Kotler, P., & Keller, K. L. (2016). Marketing Management. Pearson.",
    itf, nbte, nuc
  ];
  if (d.includes("account")) return [
    "Horngren, C. T., Datar, S. M., & Rajan, M. V. (2018). Cost Accounting. Pearson.",
    "Weygandt, J. J., Kimmel, P. D., & Kieso, D. E. (2019). Financial Accounting. Wiley.",
    "Kaplan, R. S., & Atkinson, A. A. (2015). Advanced Management Accounting. Pearson.",
    itf, nbte, nuc
  ];
  if (d.includes("science") || d.includes("lab")) return [
    "Okoye, C. O. (2018). Laboratory Techniques in Biological Sciences. Spectrum Books.",
    "Fifield, F. W., & Kealey, D. (2017). Principles and Practice of Analytical Chemistry. Wiley-Blackwell.",
    "Brown, T. L., LeMay, H. E., & Bursten, B. E. (2018). Chemistry: The Central Science. Pearson.",
    itf, nbte, nuc
  ];
  return [itf, nbte, nuc, "Workshop notes, demonstrations, and supervised practical instruction received during the SIWES attachment."];
}

const STUDENT_VOICE_RULE = `
CRITICAL WRITING RULES:
1. Write like a real Nigerian polytechnic student who paid attention during their attachment, not like a textbook or an AI.
2. Use SIMPLE, CLEAR sentences. Mix short and medium sentences. Start sentences with "I", "We", "My supervisor", "During my time", "I was shown", "I learned", "I observed".
3. FORMATTING: Write plain paragraphs. Do NOT use bold, italics or asterisks anywhere. Use a dash (-) only for a genuine list. NEVER use hashtags (#) or code blocks. Do not repeat the chapter title.
4. DO NOT HALLUCINATE COMPANY NAMES. You must ONLY use the exact organisation name provided in the context. Never invent names like "ABC Manufacturing" or "Delta Engineering".
5. NEVER INVENT: Use only facts the student supplied. Do not add names, dates, duties, equipment, skills, projects, challenges or organisation history. If a section has no facts, write "[Not provided by student]". This overrides any length or completeness instruction.
6. Write in the PAST TENSE.
7. DO NOT start with "Certainly" or "Here is". Start directly with the content.
8. You must write detailed paragraphs to ensure the final document is between 20 to 25 pages when printed. Do not write excessively long chapters; follow the word count instructions exactly.
`;

// -----------------------------------------------------
// Official chapter headings (from the SIWES writing guide) and a page-number estimate for the contents page.
// -----------------------------------------------------
const OFFICIAL_HEADINGS = {
  1: [[/definition/i, 'Definition of SIWES'], [/history/i, 'Brief History of SIWES'], [/importance|purpose/i, 'Importance / Purpose of SIWES'],
      [/aim|objective/i, 'Aim and Objectives of SIWES'], [/bodies|managem/i, 'Bodies Involved in the Management of SIWES and Their Roles']],
  2: [[/history/i, 'Brief History of the Organisation'], [/mission/i, 'Mission of the Organisation'], [/vision/i, 'Vision of the Organisation'],
      [/chart|organogram|structure/i, 'Organisational Chart'], [/roles?\b|performed/i, 'Roles Performed by the Organisation']],
  3: [[/experience|acquired/i, 'Experience Acquired in the Organisation'], [/summary|vivid|undertaken/i, 'Summary of Work Undertaken in the Organisation']],
  4: [[/^(?!.*solution).*(problem|challenge)/i, 'Problems / Challenges Faced in the Organisation'], [/solution/i, 'Solutions to the Problems / Challenges Faced']],
  5: [[/summary/i, 'Summary'], [/conclusion/i, 'Conclusion'], [/recommend/i, 'Recommendation']]
};
function applyOfficialHeadings(chNum, items) {
  const list = OFFICIAL_HEADINGS[chNum] || [];
  const used = new Set();
  return items.map(it => {
    if (it.type !== 'subheading') return it;
    const bare = it.text.replace(/\*\*/g, '').replace(/^[a-eA-E][.)]\s*/, '').trim();
    const idx = list.findIndex(([re], i) => !used.has(i) && re.test(bare));
    if (idx === -1) return { type: 'minor', text: bare };
    used.add(idx);
    return { type: 'official', text: `${String.fromCharCode(97 + idx)}. ${list[idx][1]}` };
  });
}
function toRoman(n) {
  const map = [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  for (const [v, s] of map) while (n >= v) { out += s; n -= v; }
  return out;
}
// Calibrated against real renders (12pt Times New Roman, 1.5 line spacing, 1-inch margins).
const PAGE_MODEL = { cpl: 86, lpp: 34, gap: 0, head: 0.8, title: 2.2 };
function estimateLayout(chapters, images) {
  const { cpl, lpp, gap, head, title } = PAGE_MODEL;
  let page = 1;
  const out = [];
  for (const ch of chapters) {
    let lines = title;
    if (ch.num === 2 && images?.logo?.data) lines += 8;
    if (ch.num === 3) lines += 12.6 * [images?.work1, images?.work2, images?.work3, images?.project1, images?.project2].filter(i => i?.data).length;
    const subs = [];
    for (const it of ch.items) {
      if (it.type === 'official') { subs.push({ text: it.text, page: page + Math.floor(lines / lpp) }); lines += head; }
      else if (it.type === 'minor') lines += head;
      else if (it.type === 'bullet') lines += Math.ceil(it.text.length / (cpl - 6));
      else lines += Math.ceil(it.text.length / cpl) + gap;
    }
    if (ch.num === 5) { subs.push({ text: 'd. References', page: page + Math.floor(lines / lpp) }); lines += head + 12; }
    const pages = Math.max(1, Math.ceil(lines / lpp));
    out.push({ num: ch.num, title: ch.title, startPage: page, pages, subs });
    page += pages;
  }
  return out;
}
function buildTocEntries(layout, images, tocPagesGuess = 1) {
  let r = tocPagesGuess;                 // roman numbering: contents page is i
  const lofPage = toRoman(1 + r), lotPage = toRoman(2 + r), absPage = toRoman(3 + r);
  const entries = [
    { text: 'List of Figures', page: lofPage, level: 1 },
    { text: 'List of Tables', page: lotPage, level: 1 },
    { text: 'Abstract', page: absPage, level: 1 }
  ];
  for (const ch of layout) {
    entries.push({ text: ch.title, page: String(ch.startPage), level: 1 });
    for (const s of ch.subs) entries.push({ text: s.text, page: String(s.page), level: 2 });
  }
  return entries;
}
function xmlEsc(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
// A real Word TOC field that already contains its entries, so phones/WPS/LibreOffice show it too.
function tocSdtXml(entries) {
  const rpr = b => `<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>${b ? '<w:b/>' : ''}<w:sz w:val="${b ? 24 : 22}"/></w:rPr>`;
  const paras = entries.map((e, i) => {
    const first = i === 0, last = i === entries.length - 1, b = e.level === 1;
    const ppr = `<w:pPr><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9350"/></w:tabs><w:spacing w:before="${b ? 120 : 0}" w:after="60" w:line="288" w:lineRule="auto"/>${b ? '' : '<w:ind w:left="360"/>'}</w:pPr>`;
    const begin = first ? '<w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\h \\o "1-2" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' : '';
    const end = last ? '<w:r><w:fldChar w:fldCharType="end"/></w:r>' : '';
    return `<w:p>${ppr}${begin}<w:r>${rpr(b)}<w:t xml:space="preserve">${xmlEsc(e.text)}</w:t></w:r><w:r>${rpr(b)}<w:tab/></w:r><w:r>${rpr(b)}<w:t>${xmlEsc(e.page)}</w:t></w:r>${end}</w:p>`;
  }).join('');
  return `<w:sdt><w:sdtPr><w:alias w:val="Table of Contents"/></w:sdtPr><w:sdtContent>${paras}</w:sdtContent></w:sdt>`;
}
function staticTocParagraphs(entries) {
  return entries.map(e => new Paragraph({
    tabStops: [{ type: TabStopType.RIGHT, position: 9350, leader: LeaderType.DOT }],
    spacing: { before: e.level === 1 ? 120 : 0, after: 60, line: 288 },
    indent: e.level === 2 ? { left: 360 } : undefined,
    children: [
      new TextRun({ text: e.text, bold: e.level === 1, font: 'Times New Roman', size: e.level === 1 ? 24 : 22 }),
      new TextRun({ text: '\t' + e.page, bold: e.level === 1, font: 'Times New Roman', size: e.level === 1 ? 24 : 22 })
    ]
  }));
}

// -----------------------------------------------------
// Report data clean-up and the "fact sheet" that keeps all five chapters consistent
// -----------------------------------------------------
const SMALL_WORDS = new Set(['of','and','the','in','for','at','on','to','a','an','&']);
function titleCaseName(v) {
  const t = String(v == null ? '' : v).trim();
  if (!t) return t;
  return t.split(/\s+/).map((w, i) => {
    if (/^[A-Z0-9&.\-()]{2,}$/.test(w)) return w;             // keep acronyms: ND, SIWES, NBTE, CNC
    if (i > 0 && SMALL_WORDS.has(w.toLowerCase())) return w.toLowerCase();
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(' ');
}
const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
function parseISODate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return isNaN(d) ? null : d;
}
function formatLongDate(d) { return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`; }
function normalizeForm(raw) {
  const f = { ...raw };
  for (const k of ['orgName', 'institution', 'supervisorName', 'orgAddress', 'faculty', 'dept', 'orgUnit']) if (f[k]) f[k] = titleCaseName(f[k]);
  if (f.level) {
    const lv = String(f.level).trim();
    const m = /^(ND|HND)\s*-?\s*([12])$/i.exec(lv);
    f.level = m ? `${m[1].toUpperCase()} ${m[2] === '1' ? 'I' : 'II'}` : lv;
  }
  const sd = parseISODate(f.startDate), ed = parseISODate(f.endDate);
  f._start = sd ? sd.toISOString().slice(0, 10) : null;
  f._end = ed ? ed.toISOString().slice(0, 10) : null;
  if (sd) f.startDate = formatLongDate(sd);
  if (ed) f.endDate = formatLongDate(ed);
  return f;
}
function trainingSpan(f) {
  const sd = parseISODate(f._start), ed = parseISODate(f._end);
  if (!sd || !ed || ed < sd) return null;
  const days = Math.round((ed - sd) / 86400000) + 1;
  const months = [];
  const cur = new Date(Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth(), 1));
  while (cur <= ed && months.length < 14) { months.push(`${MONTH_NAMES[cur.getUTCMonth()]} ${cur.getUTCFullYear()}`); cur.setUTCMonth(cur.getUTCMonth() + 1); }
  return { days, weeks: Math.max(1, Math.round(days / 7)), monthsApprox: Math.max(1, Math.round(days / 30.4)), monthList: months,
           years: [...new Set([sd.getUTCFullYear(), ed.getUTCFullYear()])] };
}

async function buildFactSheet(f) {
  const span = trainingSpan(f);
  const lines = [
    `Student: ${f.fullName}${f.matric ? ' (' + f.matric + ')' : ''}`,
    `Host organisation (the ONLY organisation to name): ${f.orgName}${f.orgAddress ? ', ' + f.orgAddress : ''}`,
    f.supervisorName ? `Industry supervisor: ${f.supervisorName}${f.supervisorPosition ? ' (' + f.supervisorPosition + ')' : ''} — use this exact name for the supervisor` : '',
    `Institution (the ONLY school to name): ${f.institution}; Department: ${f.dept}${f.faculty ? '; Faculty: ' + f.faculty : ''}; Level: ${f.level || 'ND II'}`,
    `Training period: ${f.startDate} to ${f.endDate}` + (span ? ` (${span.weeks} weeks, about ${span.monthsApprox} month${span.monthsApprox > 1 ? 's' : ''}). Months covered: ${span.monthList.join(', ')}.` : '.')
  ].filter(Boolean);
  const allowedYears = new Set(span ? span.years : []);
  const foundedYear = null, bibleText = '';
  const text = `
FACT SHEET — every chapter must agree with this exactly. Student-supplied details always win; use only these facts. If something is not supplied, leave it out.
${lines.join('\n')}
${bibleText}
CONSISTENCY RULES:
- Name only the host organisation and institution above. Never mention any other company, workshop, plant, polytechnic or training centre.
- Every date you mention must fall inside the training period (${f.startDate} to ${f.endDate}). The only other year you may use is the founding year above. Never mention any other year except well-known historical dates (for example SIWES began in 1973).
- The training lasted ${span ? span.weeks + ' weeks (about ' + span.monthsApprox + ' month' + (span.monthsApprox > 1 ? 's' : '') + ')' : 'the stated period'}. Do not state any other duration.
- Keep supervisor, colleague names, equipment and the project the same in every chapter.`;
  return { text, allowedYears, foundedYear, span };
}

// Catches the mistakes a model makes when chapters are written separately.
function findProblems(text, chapterNum, f, fact) {
  const problems = [];
  const lower = text.toLowerCase();
  const orgL = String(f.orgName || '').toLowerCase(), instL = String(f.institution || '').toLowerCase();
  for (const m of text.matchAll(/\b(?:19|20)\d{2}\b/g)) {
    const y = Number(m[0]);
    if (fact.allowedYears.has(y)) continue;
    if (chapterNum === 1 && y < 2000) continue;           // SIWES history (1973 etc.)
    problems.push(`the year ${y} is not allowed`);
  }
  for (const name of foreignOrgs(text, f)) problems.push(`"${name}" is a different organisation — use "${f.orgName}"`);
  if (fact.span) {
    const okMonths = new Set([fact.span.monthsApprox - 1, fact.span.monthsApprox, fact.span.monthsApprox + 1].filter(n => n > 0));
    const words = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10, eleven:11, twelve:12 };
    for (const m of lower.matchAll(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[\s‑-]+(week|month)s?\b/g)) {
      const n = /^\d/.test(m[1]) ? Number(m[1]) : words[m[1]];
      if (m[2] === 'month' && !okMonths.has(n)) problems.push(`"${m[0]}" does not match the real duration of ${fact.span.weeks} weeks`);
      if (m[2] === 'week' && Math.abs(n - fact.span.weeks) > 1 && n > 4) problems.push(`"${m[0]}" does not match the real duration of ${fact.span.weeks} weeks`);
    }
  }
  return [...new Set(problems)].slice(0, 8);
}
const ORG_PAT = /\b((?:[A-Z][A-Za-z&'-]+\s){1,5}(?:Ltd\.?|Limited|Works|Workshop|Plant|Enterprises|Industries|Foundry|Polytechnic))\b/g;
const LEAD_WORDS = new Set(['The','Our','My','This','That','Each','Every','Your','His','Her','Their','A','An','In','At','For','Of','To','And','At','During','From','With','By','On']);
function foreignOrgs(text, f) {
  const orgL = String(f.orgName || '').toLowerCase(), instL = String(f.institution || '').toLowerCase();
  const found = [];
  for (const m of text.matchAll(ORG_PAT)) {
    const words = m[1].split(/\s+/);
    while (words.length > 1 && LEAD_WORDS.has(words[0])) words.shift();
    if (words.length < 2) continue;                       // e.g. "The Polytechnic"
    const name = words.join(' ');
    const n = name.toLowerCase();
    if (orgL.includes(n) || n.includes(orgL) || instL.includes(n) || n.includes(instL)) continue;
    found.push(name);
  }
  return [...new Set(found)];
}
function fallbackFix(text, f) {
  let out = text;
  for (const name of foreignOrgs(text, f)) out = out.split(name).join(f.orgName);
  out = out.split(f.orgName + '.,').join(f.orgName + ',').split(f.orgName + '..').join(f.orgName + '.');
  return out;
}

function buildChapterPrompts(form) {
  const f = form;
  const dept = (f.dept || "General").toLowerCase();

  // 🚨 SMART AUTO-FILL LOGIC
  const b = (val, emptyInstruction) => {
    if (val && val.trim() && val !== "Not provided" && val !== "undefined") return val;
    return `[NOT PROVIDED - omit; do not invent]`;
  };

  return [
    {
      chapterNum: 1,
      title: "CHAPTER ONE: INTRODUCTION TO SIWES",
      prompt: `Write CHAPTER ONE of a Nigerian SIWES technical report. 
${STUDENT_VOICE_RULE}

STRUCTURE — use these exact sub-headings, and ensure you write a detailed paragraph after each one:
a. Definition of SIWES
b. Brief History of SIWES
c. Importance / Purpose of SIWES
d. Aim and Objectives of SIWES
e. Bodies Involved in the Management of SIWES and Their Roles

Student context:
- Name: ${b(f.fullName, "Use 'The Student'")}
- Institution: ${b(f.institution, "Use 'Nuhu Bamalli Polytechnic'")}
- Department: ${b(f.dept, "Use 'Engineering'")}
- Faculty: ${b(f.faculty, "Use 'School of Engineering'")}
- Level: ${b(f.level, "Use 'ND II'")}

Write exactly 900 words for this chapter. Use real SIWES facts (ITF, 1973, NBTE/NUC/NCCE).`
    },
    {
      chapterNum: 2,
      title: "CHAPTER TWO: " + (form.orgName || "ORGANISATION PROFILE").toUpperCase(),
      prompt: `Write CHAPTER TWO of a Nigerian SIWES report about the student's host organisation. 
${STUDENT_VOICE_RULE}

STRUCTURE — use these exact sub-headings:
a. Brief History of the Organisation
b. Mission of the Organisation
c. Vision of the Organisation
d. Organisational Chart
e. Roles Performed by the Organisation

Student context:
- Organisation: ${b(f.orgName, "NOT PROVIDED - omit; do not invent")}
- Address: ${b(f.orgAddress, "NOT PROVIDED - omit; do not invent")}
- Sector: ${b(f.orgSector, "NOT PROVIDED - omit; do not invent")}
- History provided: ${b(f.orgHistory, "NOT PROVIDED - omit; do not invent")}
- Mission provided: ${b(f.orgMission, "NOT PROVIDED - omit; do not invent")}
- Vision provided: ${b(f.orgVision, "NOT PROVIDED - omit; do not invent")}
- Student's unit: ${b(f.orgUnit, "NOT PROVIDED - omit; do not invent")}
- Student's role: ${b(f.jobRole, "NOT PROVIDED - omit; do not invent")}
- Supervisor: ${b(f.supervisorName, "NOT PROVIDED - omit; do not invent")} (${b(f.supervisorPosition, "NOT PROVIDED - omit; do not invent")})

Write exactly 1,000 words for this chapter. Describe the organisational chart briefly.`
    },
    {
      chapterNum: 3,
      title: "CHAPTER THREE: PRACTICAL EXPERIENCE",
      prompt: `Write CHAPTER THREE of a Nigerian SIWES report describing the student's actual practical experience.
${STUDENT_VOICE_RULE}

STRUCTURE — use these sub-headings:
a. Experience Acquired in the Organisation (Break this down month by month: Month 1, Month 2, Month 3, Month 4)
b. Summary of Work Undertaken in the Organisation

Student context:
- Job role: ${b(f.jobRole, "NOT PROVIDED - omit; do not invent")}
- Work hours: ${b(f.workHours, "Assume 8:00 AM to 4:00 PM, Monday to Friday")}
- Daily routine: ${b(f.dailyRoutine, "NOT PROVIDED - omit; do not invent")}
- Tools used: ${b(f.tools, "NOT PROVIDED - omit; do not invent")}
- Trainings: ${b(f.trainings, "NOT PROVIDED - omit; do not invent")}
- Project title: ${b(f.projectTitle, "NOT PROVIDED - omit; do not invent")}
- Project description: ${b(f.projectDesc, "NOT PROVIDED - omit; do not invent")}
- Project contribution: ${b(f.projectContribution, "NOT PROVIDED - omit; do not invent")}
- Project tools: ${b(f.projectTools, "NOT PROVIDED - omit; do not invent")}
- Month 1: ${b(f.month1, "Describe general orientation")}
- Month 2: ${b(f.month2, "Describe assisting senior staff")}
- Month 3: ${b(f.month3, "Describe working independently")}
- Month 4: ${b(f.month4, "Describe final project completion")}

Write exactly 1,800 words for this chapter. Detail exactly what the student did every single month.`
    },
    {
      chapterNum: 4,
      title: "CHAPTER FOUR: PROBLEMS, CHALLENGES AND SOLUTIONS",
      prompt: `Write CHAPTER FOUR of a Nigerian SIWES report about problems, challenges, and solutions.
${STUDENT_VOICE_RULE}

STRUCTURE:
a. Problems / Challenges Faced in the Organisation
b. Solutions to the Problems / Challenges Faced
Write each challenge as its own paragraph beginning with its title, then its problem, then its solution. Use the TECHNICAL CHALLENGES in the fact sheet exactly; do not replace them.

Student context:
- Technical challenge 1: ${b(f.challenge1, "NOT PROVIDED - omit; do not invent")}
- Solution 1: ${b(f.challenge1Solution, "NOT PROVIDED - omit; do not invent")}
- Technical challenge 2: ${b(f.challenge2, "NOT PROVIDED - omit; do not invent")}
- Solution 2: ${b(f.challenge2Solution, "NOT PROVIDED - omit; do not invent")}
- Interpersonal challenges: ${b(f.challengeInterpersonal, "NOT PROVIDED - omit; do not invent")}
- Infrastructure issues: ${b(f.challengeInfrastructure, "NOT PROVIDED - omit; do not invent")}
- Lessons learned: ${b(f.challengeLessons, "Summarize key lessons")}

Write exactly 900 words. Make the challenges sound real and technical, and keep them consistent with the fact sheet.`
    },
    {
      chapterNum: 5,
      title: "CHAPTER FIVE: SUMMARY, CONCLUSION AND RECOMMENDATION",
      prompt: `Write CHAPTER FIVE of a Nigerian SIWES report.
${STUDENT_VOICE_RULE}

STRUCTURE:
a. Summary
b. Conclusion
c. Recommendation

Student context:
- Technical skills: ${b(f.technicalSkills, "NOT PROVIDED - omit; do not invent")}
- Soft skills: ${b(f.softSkills, "NOT PROVIDED - omit; do not invent")}
- Relevance to course: ${b(f.relevance, "Explain how SIWES relates to the course")}
- Recommendations: ${b(f.recommendations, "NOT PROVIDED - omit; do not invent")}
- Advice: ${b(f.advice, "NOT PROVIDED - omit; do not invent")}

Write exactly 700 words. Ensure the conclusion sounds highly professional.`
    }
  ];
}

// -----------------------------------------------------
// Every report gets its own "writing personality" so two students with identical answers
// still receive clearly different reports.
// -----------------------------------------------------
const VAR_POOL = {
  tone: [
    "reflective and personal, as a student looking back on growth",
    "practical and procedural, focusing on how things were done step by step",
    "analytical, comparing classroom theory with what was seen on site",
    "observant and descriptive, painting the workplace scene in detail",
    "disciplined and formal, like a report written for a strict examiner"
  ],
  rhythm: [
    "mostly medium-length sentences with an occasional very short one for emphasis",
    "a mix of long explanatory sentences and brief clear statements",
    "compact paragraphs of 4 to 5 sentences, each built around one clear point",
    "flowing paragraphs that link each idea to the next with natural transitions"
  ],
  opening: [
    "open each major section with a concrete observation or situation",
    "open each major section with a short statement of its purpose",
    "open each major section by connecting it to the previous section",
    "open each major section with a question the student wanted answered"
  ],
  focus: [
    "give extra weight to safety and workplace discipline",
    "give extra weight to teamwork and communication with colleagues",
    "give extra weight to the link between classroom theory and site practice",
    "give extra weight to tools, equipment and measurable outcomes",
    "give extra weight to time management and responsibility"
  ]
};
function pickOne(arr) { return arr[crypto.randomInt(arr.length)]; }
function buildVariation() {
  return {
    seed: crypto.randomBytes(6).toString('hex'),
    tone: pickOne(VAR_POOL.tone), rhythm: pickOne(VAR_POOL.rhythm), opening: pickOne(VAR_POOL.opening),
    focus: pickOne(VAR_POOL.focus)
  };
}
function variationBlock(v) {
  return `
UNIQUENESS ASSIGNMENT (report code ${v.seed}) — this report must read differently from any other report on the same topic:
- Tone: ${v.tone}.
- Sentence rhythm: ${v.rhythm}.
- Structure: ${v.opening}.
- Emphasis: ${v.focus}.
- Do not overuse the words safety, discipline, routine, competence, familiarisation or instruction: use each at most a few times in the whole chapter and vary your wording. Never reuse stock textbook sentences. Re-express every general fact (SIWES history, definitions, aims) in fresh wording and tie it to this student's course, organisation and own experience.
- Include concrete, specific details from the student's answers (names, tools, dates, tasks) wherever possible.
${v.facts || ''}
TECHNICAL ACCURACY RULES:
- Everything technical must be correct and realistic for a Nigerian workplace of this size. If unsure of a number, use a conservative, typical value or leave it out.
- A student trainee observes, assists and performs supervised tasks; do not claim the student designed, installed or commissioned major systems, or took decisions beyond a trainee's authority.
- SIWES facts: it was started by the Industrial Training Fund (ITF) in 1973. The bodies involved are the ITF, the National Universities Commission (NUC), the National Board for Technical Education (NBTE) and the National Commission for Colleges of Education (NCCE). Use these exact names and describe their roles in general, accurate terms without inventing specific powers.
- Write plain paragraphs. Do not write a chapter title or number (it is added automatically), and do not use horizontal lines or italics.`;
}

async function generateChapter(prompt, maxTokens = 4000, variation = null) {
  return callGroq({
    systemPrompt: `You are an expert Nigerian SIWES report writer. You write highly detailed, professional, and technical reports that read exactly like a real student wrote them. You follow the formatting rules strictly.${variation ? variationBlock(variation) : ''}`,
    messages: [{ role: "user", content: prompt }],
    model: MODELS.default,
    maxTokens: maxTokens,
    temperature: 0.9
  });
}

function stripMarkdown(text) {
  if (!text) return "";
  let c = text;
  c = c.replace(/^#{1,6}\s+/gm, "");
  c = c.replace(/```[\s\S]*?```/g, "");
  c = c.replace(/`([^`]+)`/g, "$1");
  c = c.replace(/^>\s+/gm, "");
  c = c.replace(/^\s*([-_*]\s*){3,}\s*$/gm, "");                 // horizontal rules (---, ***)
  c = c.replace(/^\*\s+/gm, "- ");                                  // "* item" bullets -> "- item"
  c = c.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2");        // *italic* -> plain text
  // The chapter title is added by the document builder: drop any title lines the AI wrote itself.
  const lines = c.split(/\r?\n/);
  let guard = 0;
  while (lines.length && guard++ < 4) {
    const t = lines[0].trim();
    const letters = t.replace(/[^A-Za-z]/g, "");
    const mostlyUpper = letters.length >= 6 && (letters.replace(/[^A-Z]/g, "").length / letters.length) > 0.8 && t.length < 160;
    if (!t || /^\**\s*CHAPTER\s+(ONE|TWO|THREE|FOUR|FIVE|\d)/i.test(t) || mostlyUpper) lines.shift(); else break;
  }
  c = lines.join("\n");
  // Remove unbalanced bold markers left on a line.
  c = c.split("\n").map(l => ((l.match(/\*\*/g) || []).length % 2 === 1) ? l.replace(/\*\*/g, "") : l).join("\n");
  c = c.replace(/\n{3,}/g, "\n\n");
  return c.trim();
}

function parseChapter(text) {
  const out = [];
  const cleaned = stripMarkdown(text);
  const lines = cleaned.split(/\r?\n/);
  
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    
    // 1. Detect Bullet Points (starts with - or *)
    if (/^[-*+•]\s+/.test(line)) {
      out.push({ type: "bullet", text: line.replace(/^[-*+•]\s+/, "") });
      continue;
    }

    // 2. Detect Subheadings
    // A short line wrapped in bold (**Heading**) is a heading, not a paragraph.
    const boldWrapped = /^\*\*[^*]{3,95}\*\*:?$/.test(line) && !/[.!?]\*\*:?$/.test(line);
    const monthHeading = /^(month|week)\s+\d+\b[^.]{0,110}$/i.test(line.replace(/\*\*/g, ""));
    const isSubheading = boldWrapped || monthHeading ||
      /^[a-eA-E]\.\s+[A-Z]/.test(line) ||
      /^[a-eA-E]\)\s+/.test(line) ||
      (line.length < 80 && !/[.!?]$/.test(line) && /^\**\s*(definition|brief history|importance|aim|bodies|mission|vision|organisational chart|experience|summary|problems|solutions|conclusion|recommendation|references)\b/i.test(line));
      
    if (isSubheading) {
      out.push({ type: "subheading", text: line.replace(/\*\*/g, "") }); // Strip bold from headings
    } else {
      // Handle merged heading and text
      const mergedHeadingMatch = line.match(/^([a-eA-E]\.\s*[A-Za-z\s]{3,35})(.*)$/);
      if (mergedHeadingMatch && mergedHeadingMatch[2].trim().length > 0) {
        out.push({ type: "subheading", text: mergedHeadingMatch[1].replace(/\*\*/g, "").trim() });
        out.push({ type: "paragraph", text: mergedHeadingMatch[2].trim() });
      } else {
        out.push({ type: "paragraph", text: line });
      }
    }
  }
  return out;
}

function dataUriToBuffer(dataUri) {
  const base64 = dataUri.split(",")[1];
  return Buffer.from(base64, "base64");
}

// 🚨 FIXED: Handles bold text (**) natively inside Word
function docxPara(text, opts = {}) {
  const parts = String(text || "").split(/(\*\*.*?\*\*)/g);
  
  const children = parts.map(part => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return new TextRun({
        text: part.slice(2, -2),
        bold: true,
        italics: !!opts.italic,
        size: opts.size || 24,
        font: "Times New Roman"
      });
    }
    return new TextRun({
      text: part,
      bold: !!opts.bold,
      italics: !!opts.italic,
      size: opts.size || 24,
      font: "Times New Roman"
    });
  });

  return new Paragraph({
    alignment: opts.center ? AlignmentType.CENTER : (opts.right ? AlignmentType.RIGHT : AlignmentType.JUSTIFIED),
    spacing: { after: opts.afterSpacing ?? 160, line: 360 },
    children: children
  });
}

function docxHeading(text, level = 1, inToc = false) {
  const sizes = { 1: 32, 2: 28, 3: 26 };
  return new Paragraph({
    ...(inToc ? { heading: HeadingLevel.HEADING_1 } : {}),
    spacing: { before: 240, after: 200, line: 360 },
    alignment: AlignmentType.CENTER,
    children: [new TextRun({
      text: text, bold: true, color: "000000",
      size: sizes[level] || 26,
      font: "Times New Roman"
    })]
  });
}

function docxSubheading(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 200, after: 160, line: 360 },
    children: [new TextRun({
      text: text, bold: true, color: "000000", size: 26, font: "Times New Roman"
    })]
  });
}

function docxPageBreak() {
  return new Paragraph({ children: [new PageBreak()] });
    }

// -----------------------------------------------------
// /api/siwes
// -----------------------------------------------------
                            
// Guide purchase: price and balances are decided on the server, never by the browser.
app.post('/api/guides/buy', async (req, res) => {
  let uid;
  try { uid = await authenticatedUid(req); } catch (_) { return res.status(401).json({ error: 'Please sign in.' }); }
  try {
    const id = String(req.body?.guideId || '');
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) return res.status(400).json({ error: 'Invalid guide.' });
    const guide = (await db.ref(`guides/${id}`).once('value')).val();
    const price = Number(guide?.price);
    if (!guide || !guide.authorId || !Number.isFinite(price) || price <= 0 || guide.authorId === uid) return res.status(400).json({ error: 'This guide cannot be bought.' });
    let reason = 'Account not found.';
    const result = await db.ref(`users/${uid}`).transaction(user => {
      if (user === null) return user;
      if (user.banned === true || user.status === 'banned' || user.walletFrozen === true) { reason = 'Your wallet is restricted.'; return; }
      if (user.library?.[id]) { reason = 'You already own this guide.'; return; }
      if (Number(user.walletBalance || 0) < price) { reason = 'Insufficient wallet balance.'; return; }
      user.walletBalance = Number(user.walletBalance) - price;
      user.library = { ...user.library, [id]: true };
      return user;
    });
    if (!result.committed || !result.snapshot.exists()) return res.status(400).json({ error: reason });
    const share = Math.round(price * 90) / 100, now = Date.now();
    await db.ref(`walletLedger/${uid}/guide_${id}`).set({ type: 'guide_purchase', direction: 'debit', amount: price, reference: id, status: 'completed', createdAt: now });
    const sale = db.ref(`walletLedger/${guide.authorId}/sale_${id}_${uid}`);
    await sale.set({ type: 'guide_sale', direction: 'credit', amount: share, reference: id, status: 'pending', createdAt: now });
    await db.ref(`users/${guide.authorId}/walletBalance`).transaction(b => Number(b || 0) + share);
    await sale.update({ status: 'completed' });
    res.json({ ok: true });
  } catch (error) {
    console.error('Guide purchase failed:', error);
    res.status(500).json({ error: 'Purchase could not be completed. Check your wallet and My Library before trying again.' });
  }
});

app.post('/api/siwes', async (req, res) => {
  if (!process.env.GROQ_API_KEY) {
    return res.status(500).json({ error: "GROQ_API_KEY not set on server." });
  }

  let uid;
  try { uid = await authenticatedUid(req); }
  catch (_) { return res.status(401).json({ error: 'Please sign in before generating a SIWES report.' }); }
  try { if (!(await isVerifiedStudent(uid))) return res.status(403).json({ error: VERIFY_MESSAGE }); }
  catch (_) { return res.status(503).json({ error: 'We could not check your verification. Try again.' }); }
  const { uid: suppliedUid, formData: rawFormData, images, photos: rawPhotos } = req.body || {};
  const formData = (rawFormData && typeof rawFormData === 'object') ? normalizeForm(rawFormData) : rawFormData;
  if (suppliedUid && suppliedUid !== uid) return res.status(403).json({ error: 'The submitted account does not match your signed-in account.' });
  if (!formData || typeof formData !== 'object') return res.status(400).json({ error: 'Missing report form data.' });

  // 🚨 MANDATORY FIELD VALIDATION (Prevents wasted AI calls and protects the user)
  const requiredFields = ['fullName', 'matric', 'dept', 'institution', 'orgName', 'orgAddress', 'jobRole', 'supervisorName', 'dailyRoutine', 'trainings', 'technicalSkills', 'startDate', 'endDate'];
  for (const field of requiredFields) {
    if (!formData[field] || String(formData[field]).trim() === "") {
      return res.status(400).json({ error: `Missing required field: ${field}. Please go back and fill it in.` });
    }
  }

  const requestId = String(req.body?.requestId || '').trim();
  if (!/^[A-Za-z0-9_-]{12,100}$/.test(requestId)) return res.status(400).json({ error: 'Invalid report request reference. Please try again.' });
  const reportFee = Number(process.env.SIWES_REPORT_FEE_NAIRA || 1000);
  if (!Number.isSafeInteger(reportFee) || reportFee < 0) return res.status(503).json({ error: 'SIWES report fee is not configured correctly.' });
  const siwesUserRef = db.ref(`users/${uid}`);
  const siwesUserSnap = await siwesUserRef.once('value');
  const siwesUser = siwesUserSnap.val();
  if (!siwesUser || siwesUser.banned === true || siwesUser.status === 'banned' || siwesUser.walletFrozen === true) return res.status(403).json({ error: 'Your account or wallet is restricted.' });
  if (siwesUser.siwesCharges && siwesUser.siwesCharges[requestId]) return res.status(409).json({ error: 'This report request has already been used. Start a new report request.' });
  try {
  let insufficientBalance = false;
  const chargeResult = await siwesUserRef.transaction(user => {
    if (user === null) return user;   // first local run is null in the Admin SDK: let Firebase retry with the real value
    const charges = user.siwesCharges || {};
    if (charges[requestId]) return;
    const balance = Number(user.walletBalance || 0);
    if (!Number.isFinite(balance) || balance < reportFee) { insufficientBalance = true; return; }
    user.walletBalance = balance - reportFee;
    charges[requestId] = { amount: reportFee, status: 'processing', createdAt: Date.now() };
    user.siwesCharges = charges;
    return user;
  });
  if (!chargeResult.committed) return res.status(400).json({ error: insufficientBalance ? 'Insufficient wallet balance.' : 'Could not reserve the SIWES report fee. Please retry.' });
  await db.ref(`users/${uid}/transactions/siwes_${requestId}`).set({ type:'siwes_report', amount:-reportFee, status:'processing', reference:requestId, createdAt:Date.now() });
  await db.ref(`walletLedger/${uid}/siwes_${requestId}`).set({ type:'siwes_report', direction:'debit', amount:reportFee, reference:requestId, description:'SIWES report generation fee', status:'processing', createdAt:Date.now() });

    console.log(`[SIWES] Starting for uid=${uid}, org=${formData.orgName}, dept=${formData.dept}`);

    const prompts = buildChapterPrompts(formData);
    const reportVariation = buildVariation();
    const fact = await buildFactSheet(formData);
    reportVariation.facts = fact.text;
    const chapters = [];

    for (const p of prompts) {
      console.log(`[SIWES] Generating ${p.title}...`);
      
      // 🚨 FIXED: 20-25 Page Token Limits
      const maxTokensForChapter = p.chapterNum === 3 ? 3500 : 2000; 
      const raw = await generateChapter(p.prompt, maxTokensForChapter, reportVariation); 
      
      let chapterText = stripMarkdown(raw);
      for (let attempt = 0; attempt < 2; attempt++) {
        const problems = findProblems(chapterText, p.chapterNum, formData, fact);
        if (!problems.length) break;
        console.log(`[SIWES] ${p.title}: fixing ${problems.length} consistency problem(s): ${problems.join(' | ')}`);
        const retry = await generateChapter(p.prompt + `\n\nCORRECTION REQUIRED: your previous draft broke the fact sheet. Rewrite the whole chapter and fix these problems: ${problems.join('; ')}.`, maxTokensForChapter, reportVariation);
        chapterText = stripMarkdown(retry);
      }
      chapterText = fallbackFix(chapterText, formData);
      chapters.push({ num: p.chapterNum, title: p.title, text: chapterText });

      // Wait 10 seconds before the next chapter to avoid rate limit
      if (p.chapterNum < 5) {
        console.log(`[SIWES] Next chapter...`);
        await new Promise(r => setTimeout(r, 1500));
      }
        }
    console.log(`[SIWES] All chapters generated. Building DOCX...`);

    for (const ch of chapters) ch.items = applyOfficialHeadings(ch.num, parseChapter(ch.text));
    const layout = estimateLayout(chapters, images);
    const tocEntries = buildTocEntries(layout, images, 1);
    const tocMode = JSZipLib ? 'field' : 'static';
    const children = [];

    // ===== TITLE PAGE =====
    children.push(docxPara(""));
    children.push(docxPara("A TECHNICAL REPORT ON", { center: true, bold: true, size: 28 }));
    children.push(docxPara("STUDENT INDUSTRIAL WORK EXPERIENCE SCHEME (SIWES)", { center: true, bold: true, size: 28 }));
    children.push(docxPara(""));
    children.push(docxPara("UNDERTAKEN AT", { center: true, bold: true, size: 24 }));
    children.push(docxPara(""));
    children.push(docxPara((formData.orgName || "").toUpperCase(), { center: true, bold: true, size: 28 }));
    children.push(docxPara(formData.orgAddress || "", { center: true, size: 22 }));
    children.push(docxPara(""));
    children.push(docxPara("SUBMITTED BY", { center: true, bold: true, size: 24 }));
    children.push(docxPara(""));
    children.push(docxPara((formData.fullName || "").toUpperCase(), { center: true, bold: true, size: 28 }));
    children.push(docxPara(formData.matric || "", { center: true, size: 24 }));
    children.push(docxPara(""));
    children.push(docxPara("DEPARTMENT OF " + (formData.dept || "").toUpperCase(), { center: true, bold: true, size: 24 }));
    children.push(docxPara("FACULTY OF " + (formData.faculty || "").toUpperCase(), { center: true, bold: true, size: 24 }));
    children.push(docxPara((formData.institution || "NUHU BAMALLI POLYTECHNIC, ZARIA").toUpperCase(), { center: true, bold: true, size: 26 }));
    children.push(docxPara(""));
    children.push(docxPara(`SIWES PERIOD: ${formData.startDate || ""} TO ${formData.endDate || ""}`, { center: true, bold: true, size: 22 }));
    children.push(docxPara(""));
    children.push(docxPara("IN PARTIAL FULFILMENT OF THE REQUIREMENTS FOR THE AWARD OF " + (formData.level || "NATIONAL DIPLOMA"), { center: true, italic: true, size: 22 }));
    children.push(docxPara(""));
    children.push(docxPara(new Date().toLocaleDateString("en-GB", { year: "numeric", month: "long" }), { center: true, bold: true, size: 24 }));
    children.push(docxPageBreak());

    // ===== DECLARATION =====
    children.push(docxHeading("DECLARATION", 1));
    children.push(docxPara(""));
    {
      const nm = formData.fullName || "", org = formData.orgName || "the organisation";
      const decls = [
        `I, ${nm}, hereby declare that this SIWES technical report is my original work and has not been submitted elsewhere. It documents the industrial training I undertook at ${org} from ${formData.startDate || ""} to ${formData.endDate || ""}.`,
        `I, ${nm}, declare that the contents of this technical report are a true account of my Student Industrial Work Experience Scheme (SIWES) training at ${org} between ${formData.startDate || ""} and ${formData.endDate || ""}, and that this work has not been presented to any other institution for any award.`,
        `This is to declare that I, ${nm}, prepared this report from my own industrial training experience at ${org} during the period ${formData.startDate || ""} to ${formData.endDate || ""}. To the best of my knowledge, it has not been submitted for assessment elsewhere.`
      ];
      children.push(docxPara(pickOne(decls)));
    }
    children.push(docxPara(""));
    children.push(docxPara(""));
    children.push(docxPara("_________________________________"));
    children.push(docxPara((formData.fullName || "").toUpperCase(), { bold: true }));
    children.push(docxPara(`Date: ${new Date().toLocaleDateString("en-GB")}`));
    children.push(docxPageBreak());

    // ===== CERTIFICATION =====
    children.push(docxHeading("CERTIFICATION", 1));
    children.push(docxPara(""));
    children.push(docxPara(`This is to certify that this SIWES technical report was carried out by ${formData.fullName || "the student"} (${formData.matric || "Matric No."}) of the Department of ${formData.dept || ""}, ${formData.faculty ? formData.faculty + ", " : ""}${formData.institution || "the institution"}, under the Student Industrial Work Experience Scheme (SIWES) at ${formData.orgName || "the host organisation"}, from ${formData.startDate || ""} to ${formData.endDate || ""}.`));
    children.push(docxPara(""));
    // Each signatory: their signature image if uploaded, otherwise a blank line to sign. Names are only shown when entered.
    const sigBlock = (sig, name, title) => {
      if (sig && sig.data) {
        children.push(new Paragraph({ spacing: { before: 120, after: 0 }, children: [new ImageRun({ data: dataUriToBuffer(sig.data), transformation: { width: 160, height: 60 } })] }));
      } else {
        children.push(docxPara(""));
        children.push(docxPara("_________________________________"));
      }
      children.push(docxPara(name ? String(name).toUpperCase() : "_________________________________", { bold: !!name }));
      children.push(docxPara(title));
      children.push(docxPara("Date: ___________________________"));
      children.push(docxPara(""));
    };
    sigBlock(images?.sigIndustry, formData.supervisorName, `Industry Supervisor${formData.supervisorPosition ? " (" + formData.supervisorPosition + ")" : ""}`);
    sigBlock(images?.sigSchool, formData.schoolSupervisorName, "School Supervisor (SIWES)");
    sigBlock(images?.sigCoord, formData.schoolCoordinatorName, "SIWES Coordinator");
    sigBlock(images?.sigHod, formData.hodName, "Head of Department");
    children.push(docxPageBreak());

    // ===== DEDICATION =====
    children.push(docxHeading("DEDICATION", 1));
    children.push(docxPara(""));
    children.push(docxPara(pickOne([
      "This report is dedicated to Almighty Allah, to my family for their unwavering support throughout my academic journey, and to everyone who contributed to the success of my SIWES attachment.",
      "I dedicate this work to Almighty Allah for the strength and good health granted to me, and to my parents and well-wishers whose prayers and encouragement carried me through this training.",
      "This report is dedicated to my family, my lecturers and everyone who believed in me during my industrial attachment and my studies."
    ])));
    children.push(docxPageBreak());

    // ===== ACKNOWLEDGEMENT =====
    children.push(docxHeading("ACKNOWLEDGEMENT", 1));
    children.push(docxPara(""));
    {
      const org = formData.orgName || "the organisation", sup = formData.supervisorName || "my industry supervisor";
      const inst = formData.institution || "Nuhu Bamalli Polytechnic, Zaria";
      children.push(docxPara(pickOne([
        `I sincerely appreciate the management and staff of ${org} for giving me the opportunity to undertake my industrial training with them. My special thanks go to ${sup} for the guidance, patience, and practical mentorship throughout the attachment period.`,
        `My deepest gratitude goes to the management and staff of ${org} for accepting me for my industrial training. I am especially thankful to ${sup}, whose supervision and encouragement shaped my experience throughout the attachment.`,
        `I thank the management and staff of ${org} for the warm reception and the chance to learn on the job. I owe particular thanks to ${sup} for the time, instruction and support given to me during the programme.`
      ])));
      children.push(docxPara(""));
      children.push(docxPara(pickOne([
        `I also appreciate the management and lecturers of ${inst}, particularly the Department of ${formData.dept || "my department"}, for preparing me academically and for supervising my progress during the programme.`,
        `I am grateful to ${inst} and the Department of ${formData.dept || "my department"}, including my school supervisor, for the academic foundation and the follow-up visits that supported my training.`
      ])));
    }
    children.push(docxPara(""));
    children.push(docxPara("Finally, my gratitude goes to my family and friends for their encouragement and support throughout the programme."));
    children.push(docxPageBreak());

    const idxB = children.length;   // section B starts here (Roman numerals)
    // ===== TABLE OF CONTENTS =====
    children.push(docxHeading("TABLE OF CONTENTS", 1));
    children.push(docxPara(""));
    // Real Word table of contents: it lists the real headings with real page numbers
    // (Word asks once to update fields when the file is opened).
    if (tocMode === 'field') children.push(new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }));
    else staticTocParagraphs(tocEntries).forEach(p => children.push(p));
    children.push(docxPageBreak());

    // ----- Figure table: the student's chosen placements, used for the List of Figures and for placing photos -----
    const monthLabels = trainingSpan(formData)?.monthList || [];
    let photoIn = Array.isArray(rawPhotos)
      ? rawPhotos.slice(0, 12).filter(p => p && typeof p.data === "string" && p.data.startsWith("data:image/"))
      : null;
    if (!photoIn) {  // older app version: fixed upload slots
      photoIn = [];
      if (images?.organogram?.data) photoIn.push({ data: images.organogram.data, caption: "", place: "organogram" });
      for (const k of ["work1", "work2", "work3"]) if (images?.[k]?.data) photoIn.push({ data: images[k].data, caption: "", place: "other" });
      for (const k of ["project1", "project2"]) if (images?.[k]?.data) photoIn.push({ data: images[k].data, caption: "", place: "project" });
    }
    const placeRank = place => {
      if (place === "organogram") return [2, 1];
      if (place.startsWith("m:")) { const i = monthLabels.indexOf(place.slice(2)); return [3, i < 0 ? 50 : i]; }
      if (place === "safety") return [3, 80];
      if (place === "other") return [3, 90];
      if (place === "project") return [3, 95];
      return [3, 99];
    };
    const figTable = photoIn.map(p => {
      const place = String(p.place || "other").slice(0, 40);
      return { data: p.data, place, caption: String(p.caption || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 150), rank: placeRank(place) };
    });
    figTable.sort((a, b) => (a.rank[0] - b.rank[0]) || (a.rank[1] - b.rank[1]));
    const fallbackCap = { organogram: "Organisational Chart", safety: "Safety and tools", project: "Project work", other: "Work in the organisation" };
    let n2 = images?.logo?.data ? 2 : 1, n3 = 1;
    for (const f of figTable) {
      const base = f.place.startsWith("m:") ? `Work during ${f.place.slice(2)}` : (fallbackCap[f.place] || "Work in the organisation");
      f.cap = f.caption || base;
      f.num = f.rank[0] === 2 ? `2.${n2++}` : `3.${n3++}`;
    }

    // ===== LIST OF FIGURES =====
    children.push(docxHeading("LIST OF FIGURES", 1));
    children.push(docxPara(""));
    const figures = [];
    if (images?.logo?.data) figures.push("Figure 2.1: Organisation Logo");
    figTable.forEach(f => figures.push(`Figure ${f.num}: ${f.cap}`));
    if (!figures.length) figures.push("No figures available for this report.");
    figures.forEach(f => children.push(docxPara(f, { size: 22, afterSpacing: 100 })));
    children.push(docxPageBreak());

    // ===== LIST OF TABLES =====
    children.push(docxHeading("LIST OF TABLES", 1));
    children.push(docxPara(""));
    children.push(docxPara("No separate data tables are required in this report.", { size: 22 }));
    children.push(docxPageBreak());

    // ===== ABSTRACT =====
    children.push(docxHeading("ABSTRACT", 1, true));
    children.push(docxPara(""));
    children.push(docxPara(
      `\nThis report presents a detailed account of the Student Industrial Work Experience Scheme (SIWES) attachment undertaken by ${formData.fullName || "the student"} at ${formData.orgName || "an organisation"} from ${formData.startDate || ""} to ${formData.endDate || ""}, as part of the ${formData.level || "ND II"} ${formData.dept || "programme"} at ${formData.institution || "Nuhu Bamalli Polytechnic, Zaria"}. During the attachment, the student ${formData.orgUnit ? "was placed in the " + formData.orgUnit + " unit and gained experience by " : "gained experience by "}${String(formData.jobRole || "observing and assisting with supervised work").replace(/^as an? /i, "").replace(/\.$/, "").toLowerCase()}. The report covers the organisation's profile, the practical experience acquired, the projects handled, the technical and interpersonal challenges encountered, and the lessons learned. The SIWES programme provided invaluable practical exposure that complemented the theoretical knowledge gained in the classroom and significantly enhanced the student's technical and soft skills.`
    ));
    children.push(docxPageBreak());

    const idxC = children.length;   // section C starts here (Chapter 1, page 1)
    // ===== CHAPTERS =====
    for (const ch of chapters) {
      children.push(docxHeading(ch.title, 1, true));
      children.push(docxPara(""));

      if (images) {
        if (ch.num === 2 && images.logo?.data) {
          try {
            children.push(new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [new ImageRun({ data: dataUriToBuffer(images.logo.data), transformation: { width: 180, height: 180 } })]
            }));
            children.push(docxPara("Figure 2.1: Organisation Logo", { center: true, italic: true, size: 20 }));
          } catch (e) { console.error("Logo image error:", e); }
        }

      }

      const chHeads = [];
      for (const item of ch.items) {
        if (item.type === "official") {
          if (ch.num === 2 || ch.num === 3) chHeads.push({ at: children.length, text: item.text });
          children.push(docxSubheading(item.text));
        } else if (item.type === "minor") {
          if (ch.num === 2 || ch.num === 3) chHeads.push({ at: children.length, text: item.text });
          children.push(docxPara(item.text, { bold: true, afterSpacing: 100 }));
        } else if (item.type === "bullet") {
          // 🚨 FIXED: Renders real Word bullet points
          children.push(new Paragraph({
            text: item.text,
            bullet: { level: 0 },
            spacing: { after: 120, line: 360 },
            style: "Normal"
          }));
        } else {
          children.push(docxPara(item.text));
        }
      }

        // Place each photo under the heading the student chose (Chapter 2 chart; Chapter 3 by month).
        const figPhoto = f => {
          const out = [];
          try {
            out.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 60 },
              children: [new ImageRun({ data: dataUriToBuffer(f.data), transformation: { width: 450, height: 320 } })] }));
            out.push(docxPara(`Figure ${f.num}: ${f.cap}`, { center: true, italic: true, size: 20 }));
          } catch (e) { console.error("Figure image error:", e.message); }
          return out;
        };
        const placed = new Set();
        const rules = ch.num === 2 ? [{ key: "organisational chart", places: ["organogram"] }]
          : ch.num === 3 ? monthLabels.map(m => ({ key: m, places: ["m:" + m] })) : [];
        const inserts = [];
        for (const rule of rules) {
          const hIdx = chHeads.findIndex(h => h.text.toLowerCase().includes(rule.key.toLowerCase()));
          const group = figTable.filter(f => rule.places.includes(f.place) && f.rank[0] === ch.num && !placed.has(f));
          if (hIdx < 0 || !group.length) continue;
          group.forEach(f => placed.add(f));
          const at = chHeads[hIdx + 1] ? chHeads[hIdx + 1].at : children.length;
          inserts.push({ at, items: group.flatMap(figPhoto) });
        }
        inserts.sort((x, y) => y.at - x.at).forEach(ins => children.splice(ins.at, 0, ...ins.items));
        figTable.filter(f => f.rank[0] === ch.num && !placed.has(f)).forEach(f => figPhoto(f).forEach(el => children.push(el)));

      if (ch.num === 5) {
        children.push(docxSubheading("d. References"));
        children.push(docxPara(""));
        const refs = getDepartmentReferences(formData.dept);
        refs.forEach(r => children.push(docxPara(r, { size: 22, afterSpacing: 160 })));
      }

      children.push(docxPageBreak());
    }
     // ===== PACK AND SEND =====
    const pageMargin = { top: 1440, right: 1440, bottom: 1440, left: 1440 };
    const numberFooter = () => new Footer({
      children: [new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [new TextRun({ children: [PageNumber.CURRENT], font: "Times New Roman", size: 24 })]
      })]
    });
    // Drop the trailing page break of each part: a new section already starts on a new page.
    const partA = children.slice(0, idxB - 1);
    const partB = children.slice(idxB, idxC - 1);
    const partC = children.slice(idxC, children.length - 1);

    const doc = new Document({
      creator: formData.fullName || "MudyHub Student",
      title: "SIWES Technical Report",
      ...(tocMode === 'field' && process.env.SIWES_TOC_UPDATE_PROMPT !== 'false' ? { features: { updateFields: true } } : {}),
      styles: {
        default: {
          heading1: { run: { font: "Times New Roman", size: 32, bold: true, color: "000000" }, paragraph: { alignment: AlignmentType.CENTER } },
          heading2: { run: { font: "Times New Roman", size: 26, bold: true, color: "000000" } }
        }
      },
      sections: [
        // A: title page, declaration, certification, dedication, acknowledgement — no page numbers
        { properties: { page: { margin: pageMargin } }, children: partA },
        // B: contents pages — Roman numerals starting at i
        { properties: { page: { margin: pageMargin, pageNumbers: { start: 1, formatType: NumberFormat.LOWER_ROMAN } } },
          footers: { default: numberFooter() }, children: partB },
        // C: Chapter One to the end — Arabic numerals starting at 1
        { properties: { page: { margin: pageMargin, pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } } },
          footers: { default: numberFooter() }, children: partC }
      ]
    });

    let buffer = await Packer.toBuffer(doc);
    if (tocMode === 'field') {
      try {
        const zip = await JSZipLib.loadAsync(buffer);
        let xml = await zip.file('word/document.xml').async('string');
        const i = xml.indexOf('<w:sdt>'), j = xml.indexOf('</w:sdt>', i);
        if (i >= 0 && j > i) {
          xml = xml.slice(0, i) + tocSdtXml(tocEntries) + xml.slice(j + 8);
          zip.file('word/document.xml', xml);
          buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
        }
      } catch (e) { console.warn('[SIWES] Could not pre-fill the contents page:', e.message); }
    }
    await db.ref(`users/${uid}/transactions/siwes_${requestId}`).update({ status:'completed', completedAt:Date.now() });
    await db.ref(`walletLedger/${uid}/siwes_${requestId}`).update({ status:'completed', completedAt:Date.now() });
    await siwesUserRef.child(`siwesCharges/${requestId}`).update({ status:'completed', completedAt:Date.now() });

    // Keep a private copy so the user can download it later from "My Reports".
    const storagePath = `siwesReports/${uid}/${requestId}.docx`;
    let stored = false;
    try {
      const bucketName = process.env.FIREBASE_STORAGE_BUCKET;
      if (!bucketName) throw new Error("FIREBASE_STORAGE_BUCKET is not set");
      await admin.storage().bucket(bucketName).file(storagePath).save(buffer, {
        resumable: false,
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        metadata: { metadata: { uid } }
      });
      stored = true;
    } catch (e) { console.warn("[SIWES] Report copy not saved:", e.message); }
    await db.ref(`users/${uid}/siwesReports/${requestId}`).set({
      id: requestId,
      title: `SIWES Report - ${String(formData.fullName || "Student").slice(0, 80)}`,
      matric: String(formData.matric || "").slice(0, 40),
      org: String(formData.orgName || "").slice(0, 120),
      createdAt: Date.now(),
      size: buffer.length,
      stored,
      storagePath: stored ? storagePath : null
    });

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.setHeader("Content-Disposition", `attachment; filename="SIWES_Report_${formData.matric || uid}.docx"`);
    res.setHeader("X-Report-Id", requestId);
    res.send(buffer);

    console.log(`[SIWES] ✅ Report sent for uid=${uid}, size=${buffer.length} bytes`);
  } catch (error) {
    console.error("[SIWES] Error:", error);
    let refunded = false;
    try {
      const refund = await siwesUserRef.transaction(user => {
        if (user === null) return user;   // first local run is null in the Admin SDK: let Firebase retry with the real value
        const charges = user.siwesCharges || {};
        const charge = charges[requestId];
        if (!charge || charge.status === 'completed' || charge.status === 'refunded') return user;
        const claims = user.siwesRefundClaims || {};
        if (claims[requestId]) return user;
        user.walletBalance = Number(user.walletBalance || 0) + reportFee;
        claims[requestId] = true; user.siwesRefundClaims = claims;
        charges[requestId] = { ...charge, status:'refunded', refundedAt:Date.now() };
        user.siwesCharges = charges; refunded = true;
        return user;
      });
      if (refund.committed && refunded) {
        await db.ref(`users/${uid}/transactions/siwes_${requestId}`).update({ status:'refunded', refundedAt:Date.now() });
        await db.ref(`walletLedger/${uid}/siwes_${requestId}`).update({ status:'refunded', refundedAt:Date.now() });
      }
    } catch (refundError) { console.error('[SIWES] Automatic refund failed:', refundError); }
    res.status(500).json({ error: (error.message || "Failed to generate SIWES report.") + (refunded ? ' The report fee has been returned to your wallet.' : ' If your wallet was charged, contact support with reference ' + requestId + '.') });
  }
});

// ---------- My Reports: list and re-download generated SIWES reports ----------
app.get('/api/siwes/reports', async (req, res) => {
  let uid;
  try { uid = await authenticatedUid(req); }
  catch (_) { return res.status(401).json({ error: 'Please sign in to see your reports.' }); }
  try {
    const snap = await db.ref(`users/${uid}/siwesReports`).limitToLast(100).once('value');
    const reports = [];
    snap.forEach(c => {
      const r = c.val() || {};
      reports.push({ id: r.id || c.key, title: r.title || 'SIWES Report', matric: r.matric || '', org: r.org || '', createdAt: r.createdAt || 0, stored: r.stored === true });
    });
    reports.sort((a, b) => b.createdAt - a.createdAt);
    res.json({ reports });
  } catch (e) {
    console.error('[SIWES] list error:', e);
    res.status(500).json({ error: 'Could not load your reports. Please try again.' });
  }
});

app.get('/api/siwes/reports/:id/download', async (req, res) => {
  let uid;
  try { uid = await authenticatedUid(req); }
  catch (_) { return res.status(401).json({ error: 'Please sign in to download this report.' }); }
  try {
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) return res.status(400).json({ error: 'Invalid report.' });
    const r = (await db.ref(`users/${uid}/siwesReports/${id}`).once('value')).val();
    if (!r) return res.status(404).json({ error: 'Report not found.' });
    if (!r.stored || !r.storagePath) return res.status(410).json({ error: 'This report file was not saved. Please contact support with the date you generated it.' });
    const bucket = admin.storage().bucket(process.env.FIREBASE_STORAGE_BUCKET);
    const [data] = await bucket.file(r.storagePath).download();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.setHeader("Content-Disposition", `attachment; filename="SIWES_Report_${r.matric || id}.docx"`);
    res.send(data);
  } catch (e) {
    console.error('[SIWES] download error:', e);
    res.status(500).json({ error: 'Could not download the report. Please try again.' });
  }
});

return { models: MODELS, modes: Object.keys(SYSTEM_PROMPTS) };
}
