import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createLeads, type LeadDeps } from "../src/leads.ts";

async function listen(deps: LeadDeps): Promise<{ server: Server; base: string }> {
  const handle = createLeads(deps);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://leads.local");
    const ip = req.socket.remoteAddress ?? "";
    if (!(await handle(req, res, url, ip))) {
      res.writeHead(404);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { server, base: `http://127.0.0.1:${address.port}` };
}

test("заявка ГОС СЭС уходит админам в MAX", async () => {
  const sent: { userId: number; text: string }[] = [];
  const { server, base } = await listen(
    {
        ses: {
          token: "token",
          admins: [11, 22],
          send: async (userId, text) => {
            sent.push({ userId, text });
            return true;
          },
        },
    },
  );
  try {
    const response = await fetch(`${base}/api/lead/ses`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://xn----etb7amba7f.xn--p1ai" },
      body: JSON.stringify({
        phone: "+7 (900) 000-00-01",
        name: "Анна",
        plan: "Клопы",
        note: "Срочно",
        page: "https://xn----etb7amba7f.xn--p1ai/klopy.html",
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://xn----etb7amba7f.xn--p1ai");
    assert.deepEqual(sent.map((item) => item.userId), [11, 22]);
    assert.match(sent[0]?.text ?? "", /Клопы/);
    assert.match(sent[0]?.text ?? "", /гос-сэс\.рф\/klopy\.html/);
  } finally {
    server.close();
  }
});

test("портфолио: слишком быстро и затем нормальная заявка", async () => {
  const sent: string[] = [];
  const now = 1_000_000;
  const { server, base } = await listen({
    now: () => now,
    portfolio: {
      token: "token",
      admins: [7],
      send: async (_userId, text) => {
        sent.push(text);
        return true;
      },
    },
  });
  try {
    const fast = await fetch(`${base}/api/lead/portfolio`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://gcss-portfolio.ru" },
      body: JSON.stringify({ name: "Иван", phone: "+7 900 000-00-02", source: "crm", openedAt: now - 1000 }),
    });
    assert.equal(fast.status, 403);
    assert.equal(sent.length, 0);

    const response = await fetch(`${base}/api/lead/portfolio`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://gcss-portfolio.ru" },
      body: JSON.stringify({
        name: "Иван",
        phone: "+7 900 000-00-02",
        source: "crm-quiz",
        message: "Офис",
        openedAt: now - 11_000,
      }),
    });
    assert.equal(response.status, 200);
    assert.match(sent[0] ?? "", /Ответы квиза:\nОфис/);
  } finally {
    server.close();
  }
});

test("кнопка ГОС СЭС шлёт офлайн-цель на счётчик сайта", async () => {
  const sent: { text: string; callback?: string }[] = [];
  const uploaded: { clientId: string; yclid: string }[] = [];
  const notes: { notification: string; clearButtons?: boolean; text?: string }[] = [];
  const { server, base } = await listen({
    metrikaToken: "oauth",
    uploadMetrika: async (visitor) => {
      uploaded.push(visitor);
      return uploaded.length > 1;
    },
    answerCallback: async (_token, _callbackId, notification, message) => {
      notes.push({ notification, clearButtons: message?.clearButtons, text: message?.text });
      return true;
    },
    ses: {
      token: "token",
      webhookSecret: "hook",
      admins: [11],
      send: async (_userId, text, _link, callback) => {
        sent.push({ text, callback });
        return true;
      },
    },
  });
  try {
    const response = await fetch(`${base}/api/lead/ses`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://xn----etb7amba7f.xn--p1ai" },
      body: JSON.stringify({
        phone: "+7 (900) 000-00-01",
        clientId: "1234567890",
        yclid: "9876543210",
      }),
    });
    assert.equal(response.status, 200);
    const callback = sent[0]?.callback ?? "";
    assert.match(callback, /^m\.[0-9a-f]{16}\.1234567890\.9876543210$/);

    const failed = await fetch(`${base}/api/lead/ses/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_callback",
        callback: { callback_id: "cb0", payload: callback, user: { user_id: 11 } },
        message: { body: { text: "Заявка с сайта ГОС СЭС" } },
      }),
    });
    assert.equal(failed.status, 200);
    assert.equal(notes[0]?.notification, "Ошибка: Метрика не приняла цель");
    assert.equal(notes[0]?.clearButtons, false);
    assert.match(notes[0]?.text ?? "", /Ошибка: Метрика не приняла цель/);

    const click = await fetch(`${base}/api/lead/ses/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_callback",
        callback: { callback_id: "cb1", payload: callback, user: { user_id: 11 } },
        message: { body: { text: notes[0]?.text ?? "" } },
      }),
    });
    assert.equal(click.status, 200);
    assert.equal(uploaded.length, 2);
    assert.equal(notes[1]?.notification, "Отправлено в Метрику");
    assert.equal(notes[1]?.clearButtons, true);
    assert.equal(notes[1]?.text, "Заявка с сайта ГОС СЭС");

    const again = await fetch(`${base}/api/lead/ses/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_callback",
        callback: { callback_id: "cb2", payload: callback, user: { user_id: 11 } },
        message: { body: { text: "Заявка с сайта ГОС СЭС" } },
      }),
    });
    assert.equal(again.status, 200);
    assert.equal(uploaded.length, 2);
    assert.equal(notes[2]?.notification, "Уже отправлено в Метрику");
    assert.equal(notes[2]?.clearButtons, true);
  } finally {
    server.close();
  }
});

test("кнопка портфолио шлёт офлайн-цель на счётчик сайта", async () => {
  const sent: { text: string; callback?: string }[] = [];
  const uploaded: { clientId: string; yclid: string; goal: string }[] = [];
  const notes: { notification: string; clearButtons?: boolean; text?: string }[] = [];
  const now = 2_000_000;
  const { server, base } = await listen({
    now: () => now,
    portfolioMetrikaToken: "oauth",
    uploadPortfolioMetrika: async (visitor) => {
      uploaded.push(visitor);
      return true;
    },
    answerCallback: async (_token, _callbackId, notification, message) => {
      notes.push({ notification, clearButtons: message?.clearButtons, text: message?.text });
      return true;
    },
    portfolio: {
      token: "token",
      webhookSecret: "hook",
      admins: [7],
      send: async (_userId, text, _link, callback) => {
        sent.push({ text, callback });
        return true;
      },
    },
  });
  try {
    const response = await fetch(`${base}/api/lead/portfolio`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://gcss-portfolio.ru" },
      body: JSON.stringify({
        name: "Иван",
        phone: "+7 900 000-00-02",
        source: "crm",
        openedAt: now - 11_000,
        metrika: { goal: "crm-form", clientId: "1234567890", yclid: "9876543210", pageUrl: "https://gcss-portfolio.ru/" },
      }),
    });
    assert.equal(response.status, 200);
    const callback = sent[0]?.callback ?? "";
    assert.match(callback, /^p\.[0-9a-f]{16}\.crm-form\.1234567890\.9876543210$/);

    const click = await fetch(`${base}/api/lead/portfolio/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_callback",
        callback: { callback_id: "cb1", payload: callback, user: { user_id: 7 } },
        message: { body: { text: sent[0]?.text ?? "" } },
      }),
    });
    assert.equal(click.status, 200);
    assert.deepEqual(uploaded, [{ clientId: "1234567890", yclid: "9876543210", goal: "crm-form" }]);
    assert.equal(notes[0]?.notification, "Отправлено в Метрику");
    assert.equal(notes[0]?.clearButtons, true);

    const again = await fetch(`${base}/api/lead/portfolio/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_callback",
        callback: { callback_id: "cb2", payload: callback, user: { user_id: 7 } },
        message: { body: { text: sent[0]?.text ?? "" } },
      }),
    });
    assert.equal(again.status, 200);
    assert.equal(uploaded.length, 1);
    assert.equal(notes[1]?.notification, "Уже отправлено в Метрику");
  } finally {
    server.close();
  }
});

test("/myid портфолио отвечает только со своим секретом", async () => {
  const sent: { userId: number; text: string }[] = [];
  const { server, base } = await listen({
    portfolio: {
      token: "token",
      webhookSecret: "hook",
      admins: [],
      send: async (userId, text) => {
        sent.push({ userId, text });
        return true;
      },
    },
  });
  try {
    const denied = await fetch(`${base}/api/lead/portfolio/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_type: "message_created" }),
    });
    assert.equal(denied.status, 403);
    const response = await fetch(`${base}/api/lead/portfolio/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_created",
        message: { sender: { user_id: 42 }, body: { text: "/myid" } },
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(sent, [{ userId: 42, text: "42" }]);
  } finally {
    server.close();
  }
});

test("клик по телефону: дешёвая цель сразу, в MAX кнопка на дорогую", async () => {
  const sent: { text: string; callback?: string; label?: string }[] = [];
  const uploadedClick: { clientId: string; yclid: string }[] = [];
  const uploadedCall: { clientId: string; yclid: string }[] = [];
  const { server, base } = await listen({
    metrikaToken: "oauth",
    metrikaCallGoal: "ses_bot_call",
    uploadPhoneClickMetrika: async (visitor) => {
      uploadedClick.push(visitor);
      return true;
    },
    uploadCallMetrika: async (visitor) => {
      uploadedCall.push(visitor);
      return true;
    },
    answerCallback: async () => true,
    ses: {
      token: "token",
      webhookSecret: "hook",
      admins: [11],
      send: async (_userId, text, _link, callback, callbackText) => {
        sent.push({ text, callback, label: callbackText });
        return true;
      },
    },
  });
  try {
    const response = await fetch(`${base}/api/lead/ses/phone`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://xn----etb7amba7f.xn--p1ai" },
      body: JSON.stringify({
        page: "https://xn----etb7amba7f.xn--p1ai/klopy.html",
        clientId: "1234567890",
        yclid: "9876543210",
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(uploadedClick[0], { clientId: "1234567890", yclid: "9876543210" });
    assert.match(sent[0]?.text ?? "", /Клик по телефону/);
    assert.match(sent[0]?.text ?? "", /автоматически/);
    assert.equal(sent[0]?.label, "Отправить цель звонка");
    const callback = sent[0]?.callback ?? "";
    assert.match(callback, /^c\.[0-9a-f]{16}\.1234567890\.9876543210$/);

    const click = await fetch(`${base}/api/lead/ses/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-max-bot-api-secret": "hook" },
      body: JSON.stringify({
        update_type: "message_callback",
        callback: { callback_id: "cb-call", payload: callback, user: { user_id: 11 } },
        message: { body: { text: sent[0]?.text ?? "" } },
      }),
    });
    assert.equal(click.status, 200);
    assert.deepEqual(uploadedCall[0], { clientId: "1234567890", yclid: "9876543210" });
  } finally {
    server.close();
  }
});
