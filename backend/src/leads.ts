import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_API_HOSTS = ["https://platform-api2.max.ru", "https://platform-api.max.ru"] as const;
const MAX_SECRET_RE = /^[A-Za-z0-9_-]{5,256}$/;
const WINDOW_MS = 60_000;
const MAX_LEADS = 5;
const MIN_DWELL_MS = 10_000;
const METRIKA_COUNTER = 112716152;
const SES_METRIKA_COUNTER = 114209573;
const METRIKA_GOAL_RE = /^[a-z0-9_-]{1,40}$/i;
const GOAL_PATH = "/api/lead/portfolio/goal";
const PUBLIC_ORIGIN = "https://namaste-smolensk.ru";
const METRIKA_API = "https://api-metrika.yandex.net";
const PORTFOLIO_GOALS = ["crm-form", "crm-chat"];

const SES_ORIGINS = [
  "https://гос-сэс.рф",
  "https://www.гос-сэс.рф",
  "https://xn----etb7amba7f.xn--p1ai",
  "https://www.xn----etb7amba7f.xn--p1ai",
  "http://127.0.0.1:8765",
  "http://localhost:8765",
];

const PORTFOLIO_ORIGINS = [
  "https://gcss.ru",
  "https://www.gcss.ru",
  "https://gcss-portfolio.ru",
  "https://www.gcss-portfolio.ru",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

type Hit = { n: number; reset: number };

type MetrikaMark = { goal: string; pageUrl: string; clientId: string; yclid: string };

export type LeadBotDeps = {
  token?: string;
  webhookSecret?: string;
  admins?: number[];
  send?: (
    userId: number,
    text: string,
    link?: string,
    callback?: string,
    callbackText?: string,
  ) => Promise<boolean>;
};

export type LeadDeps = {
  now?: () => number;
  ses?: LeadBotDeps;
  portfolio?: LeadBotDeps;
  metrikaToken?: string;
  metrikaGoal?: string;
  metrikaCallGoal?: string;
  metrikaPhoneClickGoal?: string;
  portfolioMetrikaToken?: string;
  uploadMetrika?: (visitor: { clientId: string; yclid: string }) => Promise<boolean>;
  uploadCallMetrika?: (visitor: { clientId: string; yclid: string }) => Promise<boolean>;
  uploadPhoneClickMetrika?: (visitor: { clientId: string; yclid: string }) => Promise<boolean>;
  uploadPortfolioMetrika?: (visitor: { clientId: string; yclid: string; goal: string }) => Promise<boolean>;
  answerCallback?: (
    token: string,
    callbackId: string,
    notification: string,
    message?: { text: string; clearButtons: boolean },
  ) => Promise<boolean>;
};

type SesLead = {
  phone: string;
  contact: string;
  name: string;
  plan: string;
  page: string;
  note: string;
  clientId: string;
  yclid: string;
};

type SesPhoneClick = {
  page: string;
  clientId: string;
  yclid: string;
};

function ids(raw: string | undefined, override?: number[]): number[] {
  if (override) return override;
  return [...new Set(
    String(raw ?? "")
      .split(",")
      .map((item) => Number(item.trim()))
      .filter((item) => Number.isInteger(item) && item > 0),
  )];
}

function allow(hits: Map<string, Hit>, ip: string, now: number): boolean {
  const row = hits.get(ip);
  if (!row || now >= row.reset) {
    hits.set(ip, { n: 1, reset: now + WINDOW_MS });
    return true;
  }
  if (row.n >= MAX_LEADS) return false;
  row.n += 1;
  return true;
}

function cors(origin: string, allowed: string[]): Record<string, string> {
  if (!allowed.includes(origin)) return { vary: "Origin" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Accept",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

function reply(res: ServerResponse, status: number, body: unknown, extra: Record<string, string>): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  });
  res.end(JSON.stringify(body));
}

function plain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 32_768) return null;
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function parseSesPhoneClick(data: unknown): SesPhoneClick | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  const clientId = metrikaDigits(raw.clientId);
  const yclid = metrikaDigits(raw.yclid);
  if (!clientId && !yclid) return null;
  return {
    page: String(raw.page ?? "").trim().slice(0, 300),
    clientId,
    yclid,
  };
}

function parseSes(data: unknown): SesLead | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  const rawPhone = String(raw.phone ?? "").trim().slice(0, 64);
  const digitsOnly = rawPhone.replace(/\D/g, "");
  const digits = digitsOnly.startsWith("8") && digitsOnly.length === 11 ? `7${digitsOnly.slice(1)}` : digitsOnly;
  const phoneOk = digits.length === 11 && digits.startsWith("7");
  const handle = rawPhone.replace(/\s/g, "");
  const tgOk = /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/.test(handle);
  if (!phoneOk && !tgOk) return null;
  return {
    phone: phoneOk ? digits : "",
    contact: phoneOk ? "" : handle.startsWith("@") ? handle : `@${handle}`,
    name: String(raw.name ?? "").trim().slice(0, 80),
    plan: String(raw.plan ?? "").trim().slice(0, 80),
    page: String(raw.page ?? "").trim().slice(0, 300),
    note: String(raw.note ?? "").replace(/\r/g, "").trim().slice(0, 700),
    clientId: metrikaDigits(raw.clientId),
    yclid: metrikaDigits(raw.yclid),
  };
}

function metrikaDigits(value: unknown): string {
  const raw = String(value ?? "").trim();
  return /^\d{5,32}$/.test(raw) ? raw : "";
}

function sesPhoneClickText(click: SesPhoneClick): string {
  const lines = [
    "Клик по телефону на сайте ГОС СЭС",
    "Дешёвая цель в Метрике отправлена автоматически.",
    "Кнопка ниже — подтвердить качественный звонок (дорогая цель).",
  ];
  if (click.page) lines.push(`Страница: ${readablePage(click.page)}`);
  if (click.yclid) lines.push(`yclid: ${click.yclid}`);
  if (click.clientId) lines.push(`clientId: ${click.clientId}`);
  return lines.join("\n").slice(0, 4000);
}

function sesText(lead: SesLead): string {
  const lines = ["Заявка с сайта ГОС СЭС"];
  if (lead.phone) {
    const national = lead.phone.slice(1);
    lines.push(`Телефон: +7 (${national.slice(0, 3)}) ${national.slice(3, 6)}-${national.slice(6, 8)}-${national.slice(8, 10)}`);
  }
  if (lead.contact) lines.push(`Telegram: ${lead.contact}`);
  if (lead.name) lines.push(`Имя: ${lead.name}`);
  if (lead.plan) lines.push(`Услуга: ${lead.plan}`);
  if (lead.note) lines.push(lead.note);
  if (lead.page) lines.push(`Страница: ${readablePage(lead.page)}`);
  return lines.join("\n").slice(0, 4000);
}

function readablePage(page: string): string {
  let url: URL;
  try {
    url = new URL(page);
  } catch {
    return page;
  }
  const host = url.hostname
    .split(".")
    .map((label) => (label.startsWith("xn--") ? decodePunycode(label.slice(4)) : label))
    .join(".");
  let path = url.pathname;
  if (path.endsWith("/index.html")) path = `${path.slice(0, -"index.html".length)}` || "/";
  return `${url.protocol}//${host}${path}${url.search}`;
}

function decodePunycode(input: string): string {
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  const output: number[] = [];
  const delimiter = input.lastIndexOf("-");
  if (delimiter > 0) {
    for (let j = 0; j < delimiter; j += 1) output.push(input.charCodeAt(j));
  }
  let i = 0;
  let n = 128;
  let bias = 72;
  let pos = delimiter > 0 ? delimiter + 1 : 0;
  const adapt = (delta: number, numPoints: number, firstTime: boolean) => {
    let next = firstTime ? Math.floor(delta / damp) : delta >> 1;
    next += Math.floor(next / numPoints);
    let k = 0;
    while (next > ((base - tMin) * tMax) >> 1) {
      next = Math.floor(next / (base - tMin));
      k += base;
    }
    return k + Math.floor(((base - tMin + 1) * next) / (next + skew));
  };
  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (pos >= input.length) return input;
      const code = input.charCodeAt(pos);
      pos += 1;
      const digit = code >= 48 && code <= 57 ? code - 22 : code >= 65 && code <= 90 ? code - 65 : code >= 97 && code <= 122 ? code - 97 : base;
      if (digit >= base) return input;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const outLen = output.length + 1;
    bias = adapt(i - oldi, outLen, oldi === 0);
    n += Math.floor(i / outLen);
    i %= outLen;
    output.splice(i, 0, n);
    i += 1;
  }
  return String.fromCodePoint(...output);
}

function portfolioText(name: string, phone: string, source: string, message: string): string {
  const lines = ["🆕 Заявка с сайта", `Имя: ${name}`, `Телефон: ${phone}`, `Откуда: ${source}`];
  if (message) {
    lines.push("", source === "crm-quiz" ? "Ответы квиза:" : "Комментарий:", message);
  }
  return lines.join("\n").slice(0, 4000);
}

async function maxRequest(pathAndQuery: string, init: RequestInit): Promise<Response> {
  let lastError: unknown;
  for (const host of MAX_API_HOSTS) {
    try {
      return await fetch(`${host}${pathAndQuery}`, init);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("max unavailable");
}

async function sendLead(
  token: string,
  userId: number,
  text: string,
  link?: string,
  callback?: string,
  callbackText = "Отправить в Метрику",
): Promise<boolean> {
  const body: { text: string; attachments?: unknown[] } = { text };
  if (link) {
    body.attachments = [
      {
        type: "inline_keyboard",
        payload: { buttons: [[{ type: "link", text: callbackText, url: link }]] },
      },
    ];
  } else if (callback) {
    body.attachments = [
      {
        type: "inline_keyboard",
        payload: { buttons: [[{ type: "callback", text: callbackText, payload: callback }]] },
      },
    ];
  }
  const response = await maxRequest(`/messages?user_id=${encodeURIComponent(String(userId))}`, {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.ok;
}

async function subscribeLeadBot(token: string, secret: string, hook: string): Promise<void> {
  if (!MAX_SECRET_RE.test(secret)) {
    console.error("lead subscribe", hook, "bad secret");
    return;
  }
  const response = await maxRequest("/subscriptions", {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify({
      url: hook,
      update_types: ["message_created", "message_callback"],
      secret,
    }),
  });
  const raw = await response.text();
  let failed = !response.ok;
  try {
    const data = JSON.parse(raw) as { success?: boolean };
    if (data.success === false) failed = true;
  } catch {
    /* keep HTTP status */
  }
  if (failed) console.error("lead subscribe", hook, response.status, raw.slice(0, 200));
  else console.log("lead subscribe", hook, "ok");
}

export function subscribeLeads(): void {
  const bots = [
    [process.env.SES_MAX_BOT_TOKEN, process.env.SES_MAX_WEBHOOK_SECRET, process.env.SES_MAX_WEBHOOK_URL, true],
    [process.env.PORTFOLIO_MAX_BOT_TOKEN, process.env.PORTFOLIO_MAX_WEBHOOK_SECRET, process.env.PORTFOLIO_MAX_WEBHOOK_URL, false],
  ] as const;
  for (const [token, secret, hook] of bots) {
    if (!token || !secret || !hook) continue;
    void subscribeLeadBot(token, secret, hook).catch((error: unknown) => {
      console.error("lead subscribe", hook, error);
    });
  }
  void ensureSesGoal().catch((error: unknown) => {
    console.error("ses metrika goal", error);
  });
  void ensureSesCallGoal().catch((error: unknown) => {
    console.error("ses metrika call goal", error);
  });
  void ensureSesPhoneClickGoal().catch((error: unknown) => {
    console.error("ses metrika phone click goal", error);
  });
  void ensurePortfolioGoals().catch((error: unknown) => {
    console.error("portfolio metrika goal", error);
  });
}

function sesGoalName(): string {
  const goal = (process.env.SES_METRIKA_GOAL ?? "ses_bot_lead").trim();
  return METRIKA_GOAL_RE.test(goal) ? goal : "ses_bot_lead";
}

function sesCallGoalName(): string {
  const goal = (process.env.SES_METRIKA_CALL_GOAL ?? "ses_bot_call").trim();
  return METRIKA_GOAL_RE.test(goal) ? goal : "ses_bot_call";
}

function sesPhoneClickGoalName(): string {
  const goal = (process.env.SES_METRIKA_PHONE_CLICK_GOAL ?? "spasibo_kol").trim();
  return METRIKA_GOAL_RE.test(goal) ? goal : "spasibo_kol";
}

async function ensureSesGoal(): Promise<void> {
  const token = (process.env.SES_METRIKA_TOKEN ?? "").trim();
  if (!token) return;
  await ensureGoal(SES_METRIKA_COUNTER, token, sesGoalName());
}

async function ensureSesCallGoal(): Promise<void> {
  const token = (process.env.SES_METRIKA_TOKEN ?? "").trim();
  if (!token) return;
  await ensureGoal(SES_METRIKA_COUNTER, token, sesCallGoalName());
}

async function ensureSesPhoneClickGoal(): Promise<void> {
  const token = (process.env.SES_METRIKA_TOKEN ?? "").trim();
  if (!token) return;
  await ensureGoal(SES_METRIKA_COUNTER, token, sesPhoneClickGoalName());
}

async function ensurePortfolioGoals(): Promise<void> {
  const token = (process.env.PORTFOLIO_METRIKA_TOKEN ?? "").trim();
  if (!token) return;
  for (const goal of PORTFOLIO_GOALS) await ensureGoal(METRIKA_COUNTER, token, goal);
}

async function ensureGoal(counter: number, token: string, goal: string): Promise<void> {
  const headers = { Authorization: `OAuth ${token}`, "Content-Type": "application/json" };
  const listed = await fetch(`${METRIKA_API}/management/v1/counter/${counter}/goals`, { headers });
  if (listed.ok) {
    const data = (await listed.json()) as { goals?: { conditions?: { url?: string }[] }[] };
    const exists = (data.goals ?? []).some((item) => (item.conditions ?? []).some((condition) => condition.url === goal));
    if (exists) return;
  }
  const created = await fetch(`${METRIKA_API}/management/v1/counter/${counter}/goals`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      goal: {
        name: goal,
        type: "action",
        conditions: [{ type: "exact", url: goal }],
      },
    }),
  });
  if (!created.ok) {
    const body = await created.text();
    throw new Error(`goal ${created.status} ${body.slice(0, 200)}`);
  }
}

async function uploadSesGoal(clientId: string, yclid: string, token: string, goal: string): Promise<boolean> {
  return uploadOfflineGoal(SES_METRIKA_COUNTER, clientId, yclid, token, goal, "ses.csv");
}

async function uploadSesCallGoal(clientId: string, yclid: string, token: string, goal: string): Promise<boolean> {
  return uploadOfflineGoal(SES_METRIKA_COUNTER, clientId, yclid, token, goal, "ses-call.csv");
}

async function uploadSesPhoneClickGoal(
  clientId: string,
  yclid: string,
  token: string,
  goal: string,
): Promise<boolean> {
  return uploadOfflineGoal(SES_METRIKA_COUNTER, clientId, yclid, token, goal, "ses-phone-click.csv");
}

async function uploadOfflineGoal(
  counter: number,
  clientId: string,
  yclid: string,
  token: string,
  goal: string,
  fileName: string,
): Promise<boolean> {
  if (!clientId && !yclid) return false;
  const cols: string[] = [];
  const vals: string[] = [];
  if (clientId) {
    cols.push("ClientId");
    vals.push(clientId);
  }
  if (yclid) {
    cols.push("Yclid");
    vals.push(yclid);
  }
  const dateTime = Math.floor(Date.now() / 1000) - 2;
  cols.push("Target", "DateTime");
  vals.push(goal, String(dateTime));
  const type = clientId ? "CLIENT_ID" : "YCLID";
  const csv = `${cols.join(",")}\n${vals.join(",")}\n`;
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), fileName);
  const response = await fetch(
    `${METRIKA_API}/management/v1/counter/${counter}/offline_conversions/upload?client_id_type=${type}`,
    { method: "POST", headers: { Authorization: `OAuth ${token}` }, body: form },
  );
  if (!response.ok) return false;
  const raw = await response.text();
  try {
    const data = JSON.parse(raw) as { uploading?: { line_quantity?: number } };
    if (typeof data.uploading?.line_quantity === "number" && data.uploading.line_quantity < 1) return false;
  } catch {
    /* HTTP 200 already means the file was accepted */
  }
  return true;
}

async function answerCallback(
  token: string,
  callbackId: string,
  notification: string,
  message?: { text: string; clearButtons: boolean },
): Promise<boolean> {
  const body: { notification: string; message?: { text: string; attachments?: unknown[] } } = { notification };
  if (message) {
    body.message = { text: message.text };
    if (message.clearButtons) body.message.attachments = [];
  }
  const response = await maxRequest(`/answers?callback_id=${encodeURIComponent(callbackId)}`, {
    method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.ok;
}

function withLeadError(text: string, error: string): string {
  const base = text.replace(/\n\nОшибка: [^\n]*$/, "");
  return `${base}\n\nОшибка: ${error}`.slice(0, 4000);
}

function sesPayload(secret: string, clientId: string, yclid: string): string {
  const sig = createHmac("sha256", secret).update(`${clientId}\n${yclid}`).digest("hex").slice(0, 16);
  return `m.${sig}.${clientId}.${yclid}`;
}

function sesPayloadOf(secret: string, payload: string): { clientId: string; yclid: string } | null {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== "m") return null;
  const clientId = metrikaDigits(parts[2]);
  const yclid = metrikaDigits(parts[3]);
  if (!clientId && !yclid) return null;
  if (parts[2] && !clientId) return null;
  if (parts[3] && !yclid) return null;
  if (sesPayload(secret, clientId, yclid) !== payload) return null;
  return { clientId, yclid };
}

function sesCallPayload(secret: string, clientId: string, yclid: string): string {
  const sig = createHmac("sha256", secret).update(`call\n${clientId}\n${yclid}`).digest("hex").slice(0, 16);
  return `c.${sig}.${clientId}.${yclid}`;
}

function sesCallPayloadOf(secret: string, payload: string): { clientId: string; yclid: string } | null {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== "c") return null;
  const clientId = metrikaDigits(parts[2]);
  const yclid = metrikaDigits(parts[3]);
  if (!clientId && !yclid) return null;
  if (parts[2] && !clientId) return null;
  if (parts[3] && !yclid) return null;
  if (sesCallPayload(secret, clientId, yclid) !== payload) return null;
  return { clientId, yclid };
}

function portfolioPayload(secret: string, goal: string, clientId: string, yclid: string): string {
  const sig = createHmac("sha256", secret).update(`${goal}\n${clientId}\n${yclid}`).digest("hex").slice(0, 16);
  return `p.${sig}.${goal}.${clientId}.${yclid}`;
}

function portfolioPayloadOf(
  secret: string,
  payload: string,
): { goal: string; clientId: string; yclid: string } | null {
  const parts = payload.split(".");
  if (parts.length !== 5 || parts[0] !== "p") return null;
  const goal = parts[2] ?? "";
  const clientId = metrikaDigits(parts[3]);
  const yclid = metrikaDigits(parts[4]);
  if (!METRIKA_GOAL_RE.test(goal)) return null;
  if (!clientId && !yclid) return null;
  if (parts[3] && !clientId) return null;
  if (parts[4] && !yclid) return null;
  if (portfolioPayload(secret, goal, clientId, yclid) !== payload) return null;
  return { goal, clientId, yclid };
}

function callbackOf(
  update: unknown,
): { callbackId: string; payload: string; userId: number; bot: boolean; text: string } | null {
  if (!update || typeof update !== "object") return null;
  const root = update as Record<string, unknown>;
  if (root.update_type && root.update_type !== "message_callback") return null;
  const callback = root.callback;
  if (!callback || typeof callback !== "object") return null;
  const row = callback as Record<string, unknown>;
  const user = row.user;
  if (!user || typeof user !== "object") return null;
  const callbackId = String(row.callback_id ?? "").trim();
  const payload = String(row.payload ?? "");
  const userId = Number((user as Record<string, unknown>).user_id);
  const bot = (user as Record<string, unknown>).is_bot === true;
  if (!callbackId || !userId) return null;
  const message = root.message;
  const body = message && typeof message === "object" ? (message as Record<string, unknown>).body : null;
  const text = body && typeof body === "object" ? String((body as Record<string, unknown>).text ?? "") : "";
  return { callbackId, payload, userId, bot, text };
}

function markOf(raw: unknown): MetrikaMark | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const goal = String(data.goal ?? "").trim();
  if (!METRIKA_GOAL_RE.test(goal)) return null;
  return {
    goal,
    pageUrl: String(data.pageUrl ?? "").trim().slice(0, 500),
    clientId: metrikaDigits(data.clientId),
    yclid: metrikaDigits(data.yclid),
  };
}

function goalSign(secret: string, goal: string, page: string): string {
  return createHmac("sha256", secret).update(`${goal}\n${page}`).digest("hex").slice(0, 20);
}

function goalLink(secret: string, mark: MetrikaMark): string {
  const q = new URLSearchParams({ g: mark.goal, s: goalSign(secret, mark.goal, mark.pageUrl) });
  if (mark.pageUrl) q.set("p", mark.pageUrl);
  return `${PUBLIC_ORIGIN}${GOAL_PATH}?${q}`;
}

function goalPage(goal: string, page: string): string {
  const url = JSON.stringify(page || "https://gcss-portfolio.ru/");
  const name = JSON.stringify(goal);
  return `<!doctype html>
<meta charset="utf-8">
<title>Метрика</title>
<p>Отправлено в Метрику</p>
<script>
(function(m,e,t,r,i,k,a){m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};m[i].l=1*new Date();for(var j=0;j<document.scripts.length;j++){if(document.scripts[j].src===r){return}}k=e.createElement(t);a=e.getElementsByTagName(t)[0];k.async=1;k.src=r;a.parentNode.insertBefore(k,a)})(window,document,'script','https://mc.yandex.ru/metrika/tag.js?id=${METRIKA_COUNTER}','ym');
ym(${METRIKA_COUNTER},'init',{ssr:true,webvisor:true,clickmap:true,ecommerce:'dataLayer',referrer:document.referrer,url:${url},accurateTrackBounce:true,trackLinks:true});
ym(${METRIKA_COUNTER},'reachGoal',${name});
</script>`;
}

async function fanout(
  res: ServerResponse,
  corsHeaders: Record<string, string>,
  admins: number[],
  send: (userId: number, text: string, link?: string, callback?: string, callbackText?: string) => Promise<boolean>,
  text: string,
  link?: string,
  callback?: string,
  callbackText?: string,
): Promise<void> {
  for (const userId of admins) {
    try {
      if (!(await send(userId, text, link, callback, callbackText))) {
        reply(res, 502, { ok: false, error: "Max failed", code: "max_failed" }, corsHeaders);
        return;
      }
    } catch {
      reply(res, 502, { ok: false, error: "Max unavailable", code: "max_network" }, corsHeaders);
      return;
    }
  }
  reply(res, 200, { ok: true }, corsHeaders);
}

function commandOf(update: unknown): { userId: number; command: string; bot: boolean } | null {
  if (!update || typeof update !== "object") return null;
  const root = update as Record<string, unknown>;
  if (root.update_type !== "message_created") return null;
  const message = root.message;
  if (!message || typeof message !== "object") return null;
  const sender = (message as Record<string, unknown>).sender;
  const body = (message as Record<string, unknown>).body;
  if (!sender || typeof sender !== "object") return null;
  const userId = Number((sender as Record<string, unknown>).user_id);
  const bot = (sender as Record<string, unknown>).is_bot === true;
  const command = String(body && typeof body === "object" ? (body as Record<string, unknown>).text ?? "" : "")
    .trim()
    .split(/\s+/)[0]
    ?.split("@")[0]
    .toLowerCase();
  if (!userId || !command) return null;
  return { userId, command, bot };
}

export function createLeads(deps: LeadDeps = {}) {
  const now = deps.now ?? Date.now;
  const sesHits = new Map<string, Hit>();
  const sesPhoneHits = new Map<string, Hit>();
  const portfolioHits = new Map<string, Hit>();
  const sesToken = deps.ses?.token ?? process.env.SES_MAX_BOT_TOKEN ?? "";
  const portfolioToken = deps.portfolio?.token ?? process.env.PORTFOLIO_MAX_BOT_TOKEN ?? "";
  const sesSecret = deps.ses?.webhookSecret ?? process.env.SES_MAX_WEBHOOK_SECRET ?? "";
  const portfolioSecret = deps.portfolio?.webhookSecret ?? process.env.PORTFOLIO_MAX_WEBHOOK_SECRET ?? "";
  const sesAdmins = ids(process.env.SES_MAX_ADMINS, deps.ses?.admins);
  const portfolioAdmins = ids(process.env.PORTFOLIO_MAX_ADMINS, deps.portfolio?.admins);
  const metrikaToken = (deps.metrikaToken ?? process.env.SES_METRIKA_TOKEN ?? "").trim();
  const metrikaGoal = METRIKA_GOAL_RE.test((deps.metrikaGoal ?? process.env.SES_METRIKA_GOAL ?? "ses_bot_lead").trim())
    ? (deps.metrikaGoal ?? process.env.SES_METRIKA_GOAL ?? "ses_bot_lead").trim()
    : "ses_bot_lead";
  const metrikaCallGoal = METRIKA_GOAL_RE.test(
    (deps.metrikaCallGoal ?? process.env.SES_METRIKA_CALL_GOAL ?? "ses_bot_call").trim(),
  )
    ? (deps.metrikaCallGoal ?? process.env.SES_METRIKA_CALL_GOAL ?? "ses_bot_call").trim()
    : "ses_bot_call";
  const metrikaPhoneClickGoal = METRIKA_GOAL_RE.test(
    (deps.metrikaPhoneClickGoal ?? process.env.SES_METRIKA_PHONE_CLICK_GOAL ?? "spasibo_kol").trim(),
  )
    ? (deps.metrikaPhoneClickGoal ?? process.env.SES_METRIKA_PHONE_CLICK_GOAL ?? "spasibo_kol").trim()
    : "spasibo_kol";
  const portfolioMetrikaToken = (deps.portfolioMetrikaToken ?? process.env.PORTFOLIO_METRIKA_TOKEN ?? "").trim();
  const uploadMetrika =
    deps.uploadMetrika ??
    ((visitor: { clientId: string; yclid: string }) =>
      metrikaToken ? uploadSesGoal(visitor.clientId, visitor.yclid, metrikaToken, metrikaGoal) : Promise.resolve(false));
  const uploadCallMetrika =
    deps.uploadCallMetrika ??
    ((visitor: { clientId: string; yclid: string }) =>
      metrikaToken
        ? uploadSesCallGoal(visitor.clientId, visitor.yclid, metrikaToken, metrikaCallGoal)
        : Promise.resolve(false));
  const uploadPhoneClickMetrika =
    deps.uploadPhoneClickMetrika ??
    ((visitor: { clientId: string; yclid: string }) =>
      metrikaToken
        ? uploadSesPhoneClickGoal(visitor.clientId, visitor.yclid, metrikaToken, metrikaPhoneClickGoal)
        : Promise.resolve(false));
  const uploadPortfolioMetrika =
    deps.uploadPortfolioMetrika ??
    ((visitor: { clientId: string; yclid: string; goal: string }) =>
      portfolioMetrikaToken
        ? uploadOfflineGoal(METRIKA_COUNTER, visitor.clientId, visitor.yclid, portfolioMetrikaToken, visitor.goal, "portfolio.csv")
        : Promise.resolve(false));
  const replyCallback = deps.answerCallback ?? answerCallback;
  const sentMarks = new Set<string>();
  const sendSes =
    deps.ses?.send ??
    ((userId: number, text: string, link?: string, callback?: string, callbackText?: string) =>
      sendLead(sesToken, userId, text, link, callback, callbackText));
  const sendPortfolio =
    deps.portfolio?.send ??
    ((userId: number, text: string, link?: string, callback?: string, callbackText?: string) =>
      sendLead(portfolioToken, userId, text, link, callback, callbackText));

  return async function handleLeads(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ip: string,
  ): Promise<boolean> {
    const method = req.method ?? "GET";
    const ses = url.pathname === "/api/lead/ses";
    const sesPhone = url.pathname === "/api/lead/ses/phone";
    const portfolio = url.pathname === "/api/lead/portfolio";
    const sesHook = url.pathname === "/api/lead/ses/webhook";
    const portfolioHook = url.pathname === "/api/lead/portfolio/webhook";
    if (method === "GET" && url.pathname === GOAL_PATH) {
      const goal = url.searchParams.get("g") ?? "";
      const page = url.searchParams.get("p") ?? "";
      const sig = url.searchParams.get("s") ?? "";
      if (!portfolioSecret || !METRIKA_GOAL_RE.test(goal) || sig !== goalSign(portfolioSecret, goal, page)) {
        plain(res, 404, "not found");
        return true;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(goalPage(goal, page));
      return true;
    }

    if (!ses && !sesPhone && !portfolio && !sesHook && !portfolioHook) return false;

    if (sesHook || portfolioHook) {
      if (method !== "POST") return false;
      const secret = sesHook ? sesSecret : portfolioSecret;
      const token = sesHook ? sesToken : portfolioToken;
      const send = sesHook ? sendSes : sendPortfolio;
      if (!secret || req.headers["x-max-bot-api-secret"] !== secret) {
        console.error("lead webhook forbidden", url.pathname);
        plain(res, 403, "forbidden");
        return true;
      }
      const update = await readJson(req);
      const updateType = update && typeof update === "object" ? String((update as Record<string, unknown>).update_type ?? "") : "";
      console.log("lead webhook", url.pathname, updateType || "unknown");
      const pressed = callbackOf(update);
      if (pressed && !pressed.bot && token) {
        const admins = sesHook ? sesAdmins : portfolioAdmins;
        let note = "Кнопка недействительна";
        let sent = false;
        if (!admins.includes(pressed.userId)) note = "Нет доступа";
        else if (sesHook) {
          const mark = sesSecret ? sesPayloadOf(sesSecret, pressed.payload) : null;
          const callMark = !mark && sesSecret ? sesCallPayloadOf(sesSecret, pressed.payload) : null;
          if (mark) {
            const key = `ses:${mark.clientId}:${mark.yclid}`;
            if (sentMarks.has(key)) {
              note = "Уже отправлено в Метрику";
              sent = true;
            } else if (!metrikaToken && !deps.uploadMetrika) note = "Метрика не настроена";
            else {
              try {
                const ok = await uploadMetrika(mark);
                if (ok) {
                  sentMarks.add(key);
                  note = "Отправлено в Метрику";
                  sent = true;
                } else note = "Метрика не приняла цель";
              } catch {
                note = "Метрика недоступна";
              }
            }
          } else if (callMark) {
            const key = `ses-call:${callMark.clientId}:${callMark.yclid}`;
            if (sentMarks.has(key)) {
              note = "Цель звонка уже отправлена";
              sent = true;
            } else if (!metrikaToken && !deps.uploadCallMetrika) note = "Метрика не настроена";
            else {
              try {
                const ok = await uploadCallMetrika(callMark);
                if (ok) {
                  sentMarks.add(key);
                  note = "Цель звонка отправлена";
                  sent = true;
                } else note = "Метрика не приняла цель";
              } catch {
                note = "Метрика недоступна";
              }
            }
          }
        } else {
          const mark = portfolioSecret ? portfolioPayloadOf(portfolioSecret, pressed.payload) : null;
          if (mark) {
            const key = `portfolio:${mark.goal}:${mark.clientId}:${mark.yclid}`;
            if (sentMarks.has(key)) {
              note = "Уже отправлено в Метрику";
              sent = true;
            } else if (!portfolioMetrikaToken && !deps.uploadPortfolioMetrika) note = "Метрика не настроена";
            else {
              try {
                const ok = await uploadPortfolioMetrika(mark);
                if (ok) {
                  sentMarks.add(key);
                  note = "Отправлено в Метрику";
                  sent = true;
                } else note = "Метрика не приняла цель";
              } catch {
                note = "Метрика недоступна";
              }
            }
          }
        }
        const message = pressed.text
          ? { text: sent ? pressed.text.replace(/\n\nОшибка: [^\n]*$/, "") : withLeadError(pressed.text, note), clearButtons: sent }
          : undefined;
        try {
          if (!(await replyCallback(token, pressed.callbackId, sent ? note : `Ошибка: ${note}`, message))) {
            plain(res, 502, "failed");
            return true;
          }
        } catch {
          plain(res, 502, "failed");
          return true;
        }
        plain(res, 200, "ok");
        return true;
      }
      const message = commandOf(update);
      if (message && !message.bot && message.command === "/myid" && token) {
        try {
          await send(message.userId, String(message.userId));
        } catch {
          plain(res, 502, "failed");
          return true;
        }
      }
      plain(res, 200, "ok");
      return true;
    }

    const allowed = ses || sesPhone ? SES_ORIGINS : PORTFOLIO_ORIGINS;
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    const headers = cors(origin, allowed);
    if (method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return true;
    }
    if (method !== "POST") {
      reply(res, 405, { ok: false, error: "Method not allowed", code: "method_not_allowed" }, headers);
      return true;
    }

    const token = ses || sesPhone ? sesToken : portfolioToken;
    const admins = ses || sesPhone ? sesAdmins : portfolioAdmins;
    const send = ses || sesPhone ? sendSes : sendPortfolio;
    if (!token || admins.length === 0) {
      reply(res, 500, { ok: false, error: "Server misconfigured", code: "misconfigured" }, headers);
      return true;
    }

    const data = await readJson(req);
    if (data === undefined) {
      reply(res, 400, { ok: false, error: "Invalid JSON", code: "invalid_json" }, headers);
      return true;
    }

    if (ses) {
      const lead = parseSes(data);
      if (!lead) {
        reply(res, 400, { ok: false, error: "Invalid lead", code: "validation" }, headers);
        return true;
      }
      if (!allow(sesHits, ip, now())) {
        reply(res, 429, { ok: false, error: "Too many requests", code: "rate_limited" }, headers);
        return true;
      }
      const callback =
        sesSecret && (lead.clientId || lead.yclid) ? sesPayload(sesSecret, lead.clientId, lead.yclid) : undefined;
      await fanout(res, headers, admins, send, sesText(lead), undefined, callback);
      return true;
    }

    if (sesPhone) {
      const click = parseSesPhoneClick(data);
      if (!click) {
        reply(res, 400, { ok: false, error: "clientId or yclid required", code: "validation" }, headers);
        return true;
      }
      if (!allow(sesPhoneHits, ip, now())) {
        reply(res, 429, { ok: false, error: "Too many requests", code: "rate_limited" }, headers);
        return true;
      }
      const phoneClickKey = `ses-phone-click:${click.clientId}:${click.yclid}`;
      if ((click.clientId || click.yclid) && !sentMarks.has(phoneClickKey)) {
        try {
          const ok = await uploadPhoneClickMetrika({ clientId: click.clientId, yclid: click.yclid });
          if (ok) sentMarks.add(phoneClickKey);
        } catch {
          /* MAX notification still useful */
        }
      }
      const callback =
        sesSecret && (click.clientId || click.yclid)
          ? sesCallPayload(sesSecret, click.clientId, click.yclid)
          : undefined;
      await fanout(
        res,
        headers,
        admins,
        send,
        sesPhoneClickText(click),
        undefined,
        callback,
        "Отправить цель звонка",
      );
      return true;
    }

    if (!data || typeof data !== "object") {
      reply(res, 400, { ok: false, error: "Name and phone required", code: "validation" }, headers);
      return true;
    }
    const raw = data as Record<string, unknown>;
    const name = String(raw.name ?? "").trim().slice(0, 80);
    const phone = String(raw.phone ?? "").trim().slice(0, 40);
    const source = String(raw.source ?? "crm").trim().slice(0, 60);
    const message = String(raw.message ?? "").trim().slice(0, 1000);
    const openedAt = Number(raw.openedAt);
    if (!name || !phone) {
      reply(res, 400, { ok: false, error: "Name and phone required", code: "validation" }, headers);
      return true;
    }
    if (!Number.isFinite(openedAt)) {
      reply(res, 400, { ok: false, error: "openedAt required", code: "opened_at_required" }, headers);
      return true;
    }
    if (now() - openedAt < MIN_DWELL_MS) {
      reply(res, 403, { ok: false, error: "Too fast", code: "too_fast", dwellMs: now() - openedAt }, headers);
      return true;
    }
    if (!allow(portfolioHits, ip, now())) {
      reply(res, 429, { ok: false, error: "Too many requests", code: "rate_limited" }, headers);
      return true;
    }
    const mark = markOf(raw.metrika);
    const callback =
      mark && portfolioSecret && (mark.clientId || mark.yclid)
        ? portfolioPayload(portfolioSecret, mark.goal, mark.clientId, mark.yclid)
        : undefined;
    await fanout(res, headers, admins, send, portfolioText(name, phone, source, message), undefined, callback);
    return true;
  };
}
